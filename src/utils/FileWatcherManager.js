// FileWatcherManager.js - Handles file watching and auto-upload functionality
const chokidar = require("chokidar");
const fs = require("fs");
const path = require("path");
const FileVersionManager = require("./FileVersionManager");
const DocumentSyncStateStore = require('./DocumentSyncStateStore');
const DocUpdateLogger = require('./logs/DocUpdateLogger');
const DocOpenLogger = require('./logs/DocOpenLogger');
// ─── Document lifecycle states ────────────────────────────────────────────────
// idle     : file is not being tracked (default)
// syncing  : app is writing the file from server → local (suppress ALL watcher events)
// open     : file has been opened by OS shell, user is viewing (allow version upload on modify)
// editing  : user has made at least one modification since open (watcher saw a 'change')
// closed   : OS has released the file lock (notify renderer and wait for manual checkout)
// ─────────────────────────────────────────────────────────────────────────────

// Minimum milliseconds a file must have been open before close-detection is
// allowed to fire.  Office apps (Excel, Word, PowerPoint) briefly release and
// re-acquire the file handle during their own initialisation — without this
// guard the monitor mistakes that transient release for "user closed the file",
// triggering an immediate close event before the app has
// even finished opening the document.
const MIN_OPEN_DURATION_MS = 8000; // 8 seconds — covers Office startup latency

// How many consecutive "accessible" ticks must follow a "locked" tick before
// we accept that the file is truly closed.  One tick = 1 000 ms (monitor interval).
// 3 ticks × 1 s = file must be unlockable for 3 straight seconds after the
// minimum open duration has passed.
const CLOSE_CONFIRM_TICKS = 3;

class FileWatcherManager {
  constructor(localSyncDir, uploadManager) {
    this.localSyncDir = localSyncDir;
    this.uploadManager = uploadManager;
    this.fileWatcher = null;
    this.fileVersionManager = new FileVersionManager(uploadManager.windowManager);

    // Map<normalizedPath, { docId, isOverwrite, openTime, lastAccessTime, isAccessible,
    //                        closeDetectedTime?, closeConfirmTicks? }>
    this.openedFiles = new Map();

    this.fileAccessMonitor = null;
    this._closeInProgressDocIds = new Set();

    // ── Lifecycle state machine ───────────────────────────────────────────────
    // Map<normalizedPath, 'idle' | 'syncing' | 'open' | 'editing' | 'closed'>
    this._docState = new Map();

    // Pending/scheduled version uploads (mostly for Office delay window).
    // Map<normalizedPath, { timer: Timeout|null, run: Function|null, promise: Promise|null }>
    this._pendingVersionTasks = new Map();

    // Best-effort retries for deleting Office-locked files after close.
    // Map<normalizedPath, { attempts: number, timer: Timeout|null }>
    this._deleteRetry = new Map();

    // Legacy internalWriteSkips kept ONLY for the 'syncing' phase (download suppression).
    this.internalWriteSkips = new Map();
  }

  // ─── State helpers ───────────────────────────────────────────────────────────

  _getState(filePath) {
    return this._docState.get(this._normalizePath(filePath)) || 'idle';
  }

  _setState(filePath, state) {
    const key = this._normalizePath(filePath);
    if (!key) return;
    this._docState.set(key, state);
  }

  _clearState(filePath) {
    const key = this._normalizePath(filePath);
    if (key) this._docState.delete(key);
    this.internalWriteSkips.delete(key);
  }

  // ─── Utilities ───────────────────────────────────────────────────────────────

  _isTrackedAsOpen(filePath) {
    try {
      if (!filePath) return false;
      if (this.openedFiles.has(filePath)) return true;
      const key = this._normalizePath(filePath);
      if (!key) return false;
      for (const [p] of this.openedFiles.entries()) {
        if (this._normalizePath(p) === key) return true;
      }
      return false;
    } catch (err) {
      console.warn(`⚠️ [FWM] _isTrackedAsOpen error: ${err && err.message ? err.message : err}`);
      DocUpdateLogger.logError('WATCHER-UTIL', err, { fn: '_isTrackedAsOpen', filePath });
      return false;
    }
  }

  // Like _isTrackedAsOpen but returns the record itself (normalized path match).
  // Needed because openedFiles is keyed by raw path, which may differ in case/slashes
  // from the path chokidar delivers to handleFileChange.
  _getOpenedFileRecord(filePath) {
    try {
      if (!filePath) return null;
      const direct = this.openedFiles.get(filePath);
      if (direct) return direct;
      const key = this._normalizePath(filePath);
      if (!key) return null;
      for (const [p, rec] of this.openedFiles.entries()) {
        if (this._normalizePath(p) === key) return rec;
      }
      return null;
    } catch (err) {
      console.warn(`⚠️ [FWM] _getOpenedFileRecord error: ${err && err.message ? err.message : err}`);
      DocUpdateLogger.logError('WATCHER-UTIL', err, { fn: '_getOpenedFileRecord', filePath });
      return null;
    }
  }

  _normalizePath(p) {
    if (!p) return '';
    try {
      const n = path.normalize(String(p));
      return process.platform === 'win32' ? n.toLowerCase() : n;
    } catch (err) {
      console.warn(`⚠️ [FWM] _normalizePath error for "${p}": ${err && err.message ? err.message : err}`);
      DocUpdateLogger.logError('WATCHER-UTIL', err, { fn: '_normalizePath', path: p });
      return process.platform === 'win32' ? String(p).toLowerCase() : String(p);
    }
  }

  _getPendingTask(filePath) {
    const key = this._normalizePath(filePath);
    if (!key) return null;
    return this._pendingVersionTasks.get(key) || null;
  }

  _setPendingTask(filePath, task) {
    const key = this._normalizePath(filePath);
    if (!key) return;
    this._pendingVersionTasks.set(key, task);
  }

  _clearPendingTask(filePath) {
    const key = this._normalizePath(filePath);
    if (!key) return;
    const t = this._pendingVersionTasks.get(key);
    if (t && t.timer) {
      try { clearTimeout(t.timer); } catch (err) {
        console.warn(`⚠️ [FWM] _clearPendingTask: clearTimeout failed: ${err && err.message ? err.message : err}`);
        DocUpdateLogger.logError('CLEAR-PENDING-TASK', err, { filePath });
      }
    }
    this._pendingVersionTasks.delete(key);
  }

  _shouldRetryDeleteError(err) {
    const code = err && err.code ? String(err.code) : '';
    return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
  }

  _scheduleDeleteRetry(filePath, docId, err) {
    const key = this._normalizePath(filePath);
    if (!key) return;

    const existing = this._deleteRetry.get(key) || { attempts: 0, timer: null };
    if (existing.timer) return;

    const attempts = (existing.attempts || 0) + 1;
    existing.attempts = attempts;

    const delay = Math.min(5000, Math.round(500 * Math.pow(1.6, attempts - 1)));

    if (attempts > 10) {
      this._deleteRetry.delete(key);
      console.error(`❌ Giving up deleting local file after retries (DocID: ${docId}): ${filePath} — ${err?.message || err}`);
      return;
    }

    existing.timer = setTimeout(() => {
      existing.timer = null;
      this._deleteRetry.set(key, existing);
      this._deleteLocalFile(filePath, docId);
    }, delay);

    this._deleteRetry.set(key, existing);
  }

  async _flushAndWaitPendingVersionTasksForDocId(docId, maxWaitMs = 30000) {
    const docKey = docId === undefined || docId === null ? '' : String(docId);
    if (!docKey) return;

    const paths = [];
    try {
      for (const [p, rec] of this.openedFiles.entries()) {
        if (rec && String(rec.docId) === docKey) paths.push(p);
      }
    } catch (err) {
      console.warn(`⚠️ [FWM] _flushAndWait: error iterating openedFiles for DocID ${docKey}: ${err && err.message ? err.message : err}`);
      DocUpdateLogger.logErrorForDoc(docKey, 'FLUSH-WAIT', err, { step: 'iterate-openedFiles' });
    }

    const start = Date.now();

    for (const p of paths) {
      const t = this._getPendingTask(p);
      if (t && t.timer && typeof t.run === 'function') {
        try { clearTimeout(t.timer); } catch (err) {
          console.warn(`⚠️ [FWM] _flushAndWait: clearTimeout failed for DocID ${docKey}: ${err && err.message ? err.message : err}`);
          DocUpdateLogger.logErrorForDoc(docKey, 'FLUSH-WAIT', err, { step: 'clearTimeout' });
        }
        t.timer = null;
        try {
          t.promise = Promise.resolve().then(() => t.run());
        } catch (e) {
          console.warn(`⚠️ [FWM] _flushAndWait: failed to schedule pending run for DocID ${docKey}: ${e && e.message ? e.message : e}`);
          DocUpdateLogger.logErrorForDoc(docKey, 'FLUSH-WAIT', e, { step: 'schedule-pending-run' });
          t.promise = Promise.reject(e);
        }
        this._setPendingTask(p, t);
      }
    }

    while (Date.now() - start < maxWaitMs) {
      const promises = [];
      for (const p of paths) {
        const t = this._getPendingTask(p);
        if (t && t.promise && typeof t.promise.then === 'function') {
          promises.push(t.promise.catch(() => null));
        }
      }
      if (promises.length === 0) return;
      await Promise.race([
        Promise.all(promises),
        new Promise((resolve) => setTimeout(resolve, 250))
      ]);
    }

    console.warn(`⚠️ Timed out waiting for version upload before close finalization (DocID: ${docKey}). Proceeding to unlock tracking only.`);
  }

  ignoreNextChanges(filePath, { ttlMs = 20000, count = 5, reason = 'sync-download' } = {}) {
    const key = this._normalizePath(filePath);
    if (!key) return;

    const now = Date.now();
    const expiresAt = now + Math.max(1000, Number(ttlMs) || 0);
    const remainingSkips = Math.max(1, Number(count) || 1);

    const existing = this.internalWriteSkips.get(key);
    if (existing) {
      existing.expiresAt = Math.max(existing.expiresAt || 0, expiresAt);
      existing.remainingSkips = Math.max(existing.remainingSkips || 0, remainingSkips);
      existing.reason = reason;
    } else {
      this.internalWriteSkips.set(key, { expiresAt, remainingSkips, reason });
    }

    this._setState(filePath, 'syncing');
  }

  // ─── Open / close tracking ───────────────────────────────────────────────────

  // trackFileOpened(filePath, docId, isOverwrite = false) {
  //   const key = this._normalizePath(filePath);
  //   this.internalWriteSkips.delete(key);
  //   this.openedFiles.set(filePath, {
  //     docId,
  //     isOverwrite: !!isOverwrite,
  //     openTime: Date.now(),
  //     lastAccessTime: Date.now(),
  //     isAccessible: true,
  //     closeConfirmTicks: 0,
  //     uploadSucceeded: null
  //   });
  //   this._setState(filePath, 'open');

  //   // ── NEW: log that watcher is now tracking this file ──────────────────
  //   const docIdStr = docId === undefined || docId === null ? null : String(docId);
  //   DocOpenLogger.logStepForDoc(
  //     docIdStr,
  //     'WATCHER TRACK', 'ok',
  //     `File registered in openedFiles map — state=open  |  path: ${filePath}  |  isOverwrite: ${!!isOverwrite}`
  //   );
  //   // ─────────────────────────────────────────────────────────────────────

  //   console.log(`📂 File opened and tracked - DocID: ${docId}, isOverwrite: ${isOverwrite}, Path: ${filePath}`);
  //   this.startFileAccessMonitor();
  // }

  trackFileOpened(filePath, docId, isOverwrite = false) {
    DocOpenLogger.logStepForDoc(
      docId == null ? null : String(docId),
      'TRACK FILE OPENED',
      'ok',
      `Invoked trackFileOpened with path: ${filePath}, isOverwrite: ${!!isOverwrite}`
    );
  try {
    const key = this._normalizePath(filePath);
    this.internalWriteSkips.delete(key);
    this.openedFiles.set(filePath, {
      docId,
      isOverwrite: !!isOverwrite,
      openTime: Date.now(),
      lastAccessTime: Date.now(),
      isAccessible: true,
      closeConfirmTicks: 0,
      uploadSucceeded: null
    });

    this._setState(filePath, 'open');

    // ✅ Simple try-catch for DocOpen log
    try {
      const docIdStr = docId == null ? null : String(docId);

      DocOpenLogger.logStepForDoc(
        docIdStr,
        'WATCHER TRACK',
        'ok',
        `File registered in openedFiles map | path: ${filePath}`
      );
    } catch (e) {
      console.warn('DocOpenLogger error:', e?.message || e);
    }

    console.log(`📂 File opened - DocID: ${docId}, Path: ${filePath}`);

    this.startFileAccessMonitor();

  } catch (err) {
    console.error('trackFileOpened error:', err?.message || err);

    DocOpenLogger.logStepForDoc(
      docId == null ? null : String(docId),
      'WATCHER TRACK',
      'error',
      err?.message || err
    );
  }
}

  async handleFileClose(filePath) {
    const fileRecord = this.openedFiles.get(filePath);
    if (!fileRecord) return;

    const { docId } = fileRecord;
    console.log(`🔒 File closed - DocID: ${docId}, Path: ${filePath}`);

    const docKey = docId === undefined || docId === null ? '' : String(docId);
    if (docKey && this._closeInProgressDocIds.has(docKey)) {
      this.openedFiles.delete(filePath);
      this._clearState(filePath);
      return;
    }

    if (docKey) this._closeInProgressDocIds.add(docKey);

    this._setState(filePath, 'closed');

    try {
      if (docId !== undefined && docId !== null) {
        await this._flushAndWaitPendingVersionTasksForDocId(docId, 30000);
      }
    } catch (err) {
      console.warn(`⚠️ Failed while waiting for version upload (DocID: ${docId}):`, err?.message || err);
    }

    try {
      if (fileRecord.uploadSucceeded === true && docId !== undefined && docId !== null) {
        DocumentSyncStateStore.markLocalFileSnapshot({
          folderPath: path.dirname(filePath),
          docId,
          fileName: path.basename(filePath),
          localFilePath: filePath
        });
      }
    } catch (err) {
      console.warn(`⚠️ Failed to persist final local file stats after close (DocID: ${docId}):`, err?.message || err);
    }

    const trackedPaths = [];
    try {
      for (const [p, rec] of this.openedFiles.entries()) {
        if (rec && String(rec.docId) === String(docId)) {
          trackedPaths.push(p);
        }
      }
    } catch (err) {
      console.warn(`⚠️ [FWM] handleFileClose: error iterating openedFiles for DocID ${docId}: ${err && err.message ? err.message : err}`);
      DocUpdateLogger.logErrorForDoc(docId, 'CLOSE-CLEANUP', err, { step: 'iterate-openedFiles' });
      trackedPaths.push(filePath);
    }

    if (trackedPaths.length === 0 && filePath) {
      trackedPaths.push(filePath);
    }

    console.log(`🧹 Close cleanup paths (DocID: ${docId}) count=${trackedPaths.length}:`, trackedPaths);

    for (const p of trackedPaths) {
      this.openedFiles.delete(p);
      this._clearState(p);
    }

    if (docKey) this._closeInProgressDocIds.delete(docKey);

    if (typeof this.onFileClose === 'function') {
      await this.onFileClose(filePath, docId);
    }
  }

  _deleteLocalFile(filePath, docId = null) {
    try {
      if (!filePath || typeof filePath !== 'string') return;

      const base = path.basename(filePath);
      if (base === '.nexavault-folder-info.json' || base === '.nexavault-info.json' || base === '.nexavault-doc-state.json') {
        console.log(`⏭️ Skipping metadata file deletion: ${filePath}`);
        return;
      }

      if (!fs.existsSync(filePath)) {
        console.log(`ℹ️ Local file already gone (DocID: ${docId}): ${filePath}`);
        try { this._deleteRetry.delete(this._normalizePath(filePath)); } catch (err) {
          console.warn(`⚠️ [FWM] Failed to clear delete-retry entry (already-gone): ${err && err.message ? err.message : err}`);
          DocUpdateLogger.logError('FILE-DELETE', err, { docId, step: 'clear-retry-already-gone', filePath });
        }
        return;
      }

      fs.unlinkSync(filePath);
      console.log(`🗑️ Deleted local file after close (DocID: ${docId}): ${filePath}`);
      try { this._deleteRetry.delete(this._normalizePath(filePath)); } catch (err) {
        console.warn(`⚠️ [FWM] Failed to clear delete-retry entry after delete: ${err && err.message ? err.message : err}`);
        DocUpdateLogger.logError('FILE-DELETE', err, { docId, step: 'clear-retry-after-delete', filePath });
      }

    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      if (this._shouldRetryDeleteError(err)) {
        console.warn(`⚠️ Delete blocked (will retry) (DocID: ${docId}): ${filePath} — ${msg}`);
        this._scheduleDeleteRetry(filePath, docId, err);
        return;
      }
      console.error(`❌ Failed to delete local file (DocID: ${docId}): ${filePath} — ${msg}`);
    }
  }

  // ─── File access monitor (close detection) ──────────────────────────────────

  startFileAccessMonitor() {
    if (this.fileAccessMonitor) return;

    this.fileAccessMonitor = setInterval(() => {
    DocUpdateLogger.logStep(null, 'FILE ACCESS MONITOR TICK', 'ok', `Opened files count: ${this.openedFiles.size}`);
    try {
      if (this.openedFiles.size === 0) {
        clearInterval(this.fileAccessMonitor);
        this.fileAccessMonitor = null;
        return;
      }

      for (const [filePath, fileRecord] of this.openedFiles.entries()) {
        try {
          // ── FIX: minimum open duration guard ─────────────────────────────
          // Office apps (Excel, Word, PowerPoint) briefly release the file
          // handle during their own startup. Do not even attempt close-
          // detection until the file has been open for MIN_OPEN_DURATION_MS.
          const openDuration = Date.now() - (fileRecord.openTime || 0);
          if (openDuration < MIN_OPEN_DURATION_MS) {
            // Reset any close state that may have been set before the guard
            // was reached (defensive — shouldn't normally be set this early).
            fileRecord.isAccessible = true;
            fileRecord.closeDetectedTime = null;
            fileRecord.closeConfirmTicks = 0;
            continue; // skip this file entirely this tick
          }
          // ── END FIX ──────────────────────────────────────────────────────

          if (process.platform === 'win32') {
            let canOpen = false;
            try {
              const fileHandle = fs.openSync(filePath, 'r+');
              fs.closeSync(fileHandle);
              canOpen = true;
            } catch (_) {
              canOpen = false;
            }

            if (canOpen) {
              // File handle is currently acquirable (app may have released it).
              // ── FIX: require CLOSE_CONFIRM_TICKS consecutive unlocked ticks
              //    before treating this as a genuine close.  This prevents the
              //    brief handle-release during Office startup from triggering
              //    a false close.
              fileRecord.closeConfirmTicks = (fileRecord.closeConfirmTicks || 0) + 1;

              if (fileRecord.closeConfirmTicks >= CLOSE_CONFIRM_TICKS) {
                // Confirmed closed — finalize close tracking and notify renderer.
                console.log(`🔒 Close confirmed after ${fileRecord.closeConfirmTicks} ticks (DocID: ${fileRecord.docId}): ${filePath}`);
                this.handleFileClose(filePath);
              } else {
                console.log(`⏳ Close tick ${fileRecord.closeConfirmTicks}/${CLOSE_CONFIRM_TICKS} (DocID: ${fileRecord.docId}): ${filePath}`);
              }
            } else {
              // File is still locked by the application — reset the counter.
              // Any single "still locked" tick resets back to zero so we only
              // fire after CLOSE_CONFIRM_TICKS *consecutive* unlocked ticks.
              if ((fileRecord.closeConfirmTicks || 0) > 0) {
                console.log(`🔄 File re-locked, resetting close counter (DocID: ${fileRecord.docId}): ${filePath}`);
              }
              fileRecord.closeConfirmTicks = 0;
              fileRecord.isAccessible = false;
            }
          } else {
            // macOS / Linux: use atime heuristic (unchanged)
            const stats = fs.statSync(filePath);
            if (stats.atime && stats.atime.getTime() < fileRecord.lastAccessTime) {
              if (!fileRecord.closeDetectedTime) {
                fileRecord.closeDetectedTime = Date.now();
              } else if (Date.now() - fileRecord.closeDetectedTime > 2000) {
                this.handleFileClose(filePath);
              }
            } else {
              fileRecord.lastAccessTime = stats.atime?.getTime() || Date.now();
              fileRecord.closeDetectedTime = null;
            }
          }
        } catch (err) {
          // Unexpected error reading the file — don't count it as a close tick.
          console.warn(`⚠️ [FWM] File access monitor tick error (DocID: ${fileRecord && fileRecord.docId}): ${filePath} — ${err && err.message ? err.message : err}`);
          DocUpdateLogger.logErrorForDoc(fileRecord && fileRecord.docId, 'MONITOR-TICK', err, { filePath });
          fileRecord.closeConfirmTicks = 0;
          fileRecord.lastAccessTime = Date.now();
        }
      }
      }
      catch (err) {
        // Unexpected error iterating the map itself
        console.error(`❌ [FWM] fileAccessMonitor interval crashed: ${err?.message || err}`);
        DocUpdateLogger.logError('MONITOR-INTERVAL', err, { step: 'interval-crash' });
      }
    }, 1000);
  }

  stopFileAccessMonitor() {
    if (this.fileAccessMonitor) {
      clearInterval(this.fileAccessMonitor);
      this.fileAccessMonitor = null;
    }
  }

  // ─── File edit handler ───────────────────────────────────────────────────────

  async handleFileEdit(filePath, folderId, folderPath, fileName, stats, isRealDocument,
    perPathDocId = null, perPathIsOverwrite = false) {
    return await this.fileVersionManager.handleFileVersion(
      filePath, fileName, folderId, stats, isRealDocument,
      perPathDocId, perPathIsOverwrite
    );
  }

  // ─── Watcher ─────────────────────────────────────────────────────────────────

  // startFileWatcher() {
  //   if (this.fileWatcher) {
  //     this.fileWatcher.close();
  //   }

  //   this.fileWatcher = chokidar.watch(this.localSyncDir, {
  //     ignored: [
  //       '**/.*',
  //       '**/.nexavault-*',
  //       '**/Thumbs.db',
  //       '**/Desktop.ini',
  //       '**/~$*',
  //       '**/~WR*',
  //       '**/~DF*',
  //       '**/*.tmp',
  //       '**/*.temp',
  //       '**/~*',
  //       '**/*.crdownload',
  //       '**/*.part'
  //     ],
  //     ignoreInitial: true,
  //     persistent: true,
  //     followSymlinks: false
  //   });

  //   this.fileWatcher.on('add',    async (filePath) => { await this.handleFileChange(filePath, 'added'); });
  //   this.fileWatcher.on('change', async (filePath) => { await this.handleFileChange(filePath, 'modified'); });
  //   this.fileWatcher.on('error',  (error) => { console.error(`❌ File watcher error: ${error}`); });

  //   console.log("✅ File watcher started successfully");
  // }

  startFileWatcher() {
  try {
    if (this.fileWatcher) {
      this.fileWatcher.close();
    }
    this._watcherError = null;
    this._watcherReady = false;

    DocUpdateLogger.logStep(null, 'WATCHER START', 'ok',
      `Attempting to start file watcher — dir: ${this.localSyncDir}`);

    this.fileWatcher = chokidar.watch(this.localSyncDir, {
      ignored: [
        '**/.*',
        '**/.nexavault-*',
        '**/Thumbs.db',
        '**/Desktop.ini',
        '**/~$*',
        '**/~WR*',
        '**/~DF*',
        '**/*.tmp',
        '**/*.temp',
        '**/~*',
        '**/*.crdownload',
        '**/*.part'
      ],
      ignoreInitial: true,
      persistent: true,
      followSymlinks: false
    });

    this.fileWatcher.on('add',    async (filePath) => {
      try { await this.handleFileChange(filePath, 'added'); }
      catch (err) { DocUpdateLogger.logError('WATCHER-ADD-HANDLER', err, { filePath }); }
    });
    this.fileWatcher.on('change', async (filePath) => {
      try { await this.handleFileChange(filePath, 'modified'); }
      catch (err) { DocUpdateLogger.logError('WATCHER-CHANGE-HANDLER', err, { filePath }); }
    });
    this.fileWatcher.on('error', (error) => {
      this._watcherError = error;
      console.error(`❌ [FWM] File watcher error: ${error}`);
      DocUpdateLogger.logError('WATCHER-ERROR', error, { watchDir: this.localSyncDir });
    });
    this.fileWatcher.on('ready', () => {
      this._watcherReady = true;
      console.log(`✅ [FWM] File watcher READY — ${this.localSyncDir}`);
       DocUpdateLogger.logStep(null, 'WATCHER READY', 'ok',
        `File watcher is active and scanning — dir: ${this.localSyncDir}`);
    });

  } catch (err) {
    this._watcherError = err;
    this.fileWatcher = null;
    console.error(`❌ [FWM] startFileWatcher failed: ${err?.message || err}`);
    DocUpdateLogger.logError('WATCHER-START', err, { watchDir: this.localSyncDir });
  }
}

  async handleFileChange(filePath, changeType) {
    DocUpdateLogger.logStep(null, 'FILE CHANGE DETECTED', 'ok',
      `Watcher event: '${changeType}' — path: ${filePath}`
    );
   try {
    const normKey = this._normalizePath(filePath);
    const state = this._getState(filePath);

    if (state === 'syncing') {
      const skip = this.internalWriteSkips.get(normKey);
      if (skip) {
        const now = Date.now();
        if (skip.expiresAt && now <= skip.expiresAt && skip.remainingSkips > 0) {
          skip.remainingSkips -= 1;
          if (skip.remainingSkips <= 0) this.internalWriteSkips.delete(normKey);
          console.log(`⏭️ Skipping watcher event during sync (state=syncing): ${filePath}`);
          return;
        }
        this.internalWriteSkips.delete(normKey);
      }
      // Skip window has expired. If the file is already tracked as open it means
      // trackFileOpened() was called but the state was never advanced out of
      // 'syncing' (race / shell.openPath error path). Auto-recover so saves work.
      if (this._isTrackedAsOpen(filePath)) {
        console.log(`🔄 [FWM] Stale 'syncing' state auto-recovered for tracked open file: ${filePath}`);
        this._setState(filePath, 'open');
        // fall through to handle this event normally
      } else {
        console.log(`⏭️ Skipping watcher event (state=syncing, no skip entry): ${filePath}`);
        return;
      }
    }

    if (state === 'closed') {
      console.log(`⏭️ Skipping watcher event after file closed/deleted: ${filePath}`);
      return;
    }

    const fileName = path.basename(filePath);

    if (
      fileName === '.nexavault-doc-state.json' ||
      fileName === '.nexavault-info.json' ||
      fileName === '.nexavault-folder-info.json'
    ) {
      return;
    }

    const isTemporaryFile =
      fileName.startsWith('~') ||
      fileName.includes('.tmp') ||
      fileName.includes('.temp') ||
      fileName.startsWith('~$') ||
      fileName.match(/^~WR[A-Z0-9]+\.tmp$/i) ||
      fileName.match(/^~DF[A-Z0-9]+\.tmp$/i);

    const isOfficeHexTemp = (!path.extname(fileName) && /^[a-f0-9]{6,16}$/i.test(fileName));

    if (isTemporaryFile || isOfficeHexTemp) {
      console.log(`⏭️ Skipping temporary file: ${fileName}`);
      return;
    }

    const fileKey = `${filePath}_${changeType}`;
    if (this.uploadManager.isPending(fileKey)) {
      console.log(`⏭️ Already processing ${changeType} for: ${fileName}`);
      return;
    }

    const allowedExts = ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'pdf', 'txt', 'rtf', 'odt', 'ods', 'odp', 'csv'];
    const isRealDocument = new RegExp(`\\.(${allowedExts.join('|')})$`, 'i').test(fileName);

    const folderPath = path.dirname(filePath);
    const metadataFile1 = path.join(folderPath, '.nexavault-info.json');
    const metadataFile2 = path.join(folderPath, '.nexavault-folder-info.json');

    let folderId = null;
    for (const mf of [metadataFile1, metadataFile2]) {
      if (fs.existsSync(mf)) {
        try {
          const meta = JSON.parse(fs.readFileSync(mf, 'utf8'));
          folderId = meta.folderId;
          break;
        } catch (err) { console.warn(`⚠️ [FWM] Failed to read metadata file ${mf}: ${err && err.message ? err.message : err}`); }
      }
    }

    if (!folderId) {
      console.warn(`⚠️ No folder ID found for: ${filePath}`);
      return;
    }

    if (changeType === 'modified' ||
        (changeType === 'added' && (state === 'open' || state === 'editing'))) {
      if (state === 'open' || state === 'editing') {
        if (state === 'open') {
          this._setState(filePath, 'editing');
          console.log(`✏️ File entered editing state: ${fileName}`);
        }

        const fileRecord = this._getOpenedFileRecord(filePath) || {};
        const perPathDocId = fileRecord.docId !== undefined ? fileRecord.docId : null;
        const perPathIsOverwrite = fileRecord.isOverwrite !== undefined ? fileRecord.isOverwrite : false;

        // ── NEW: log save detection BEFORE debounce ───────────────────────
        DocOpenLogger.logStepForDoc(
          perPathDocId ? String(perPathDocId) : null,
          'SAVE DETECTED', 'ok',
          `chokidar fired '${changeType}' — state=${state}  |  file: "${fileName}"  |  isOverwrite: ${perPathIsOverwrite}  |  debounce: ${fileName.match(/\.(docx?|xlsx?|pptx?)$/i) ? 3000 : 1000}ms`
        );
        // ─────────────────────────────────────────────────────────────────

        // ── Start a doc-update-activity-log session for this save event ──────
        const updateSessionId = DocUpdateLogger.startUpdate({
          fileName,
          docId: perPathDocId,
          changeType,
          state: this._getState(filePath),
          filePath
        });

        this.uploadManager.setPending(fileKey, true);
        const delay = fileName.match(/\.(docx?|xlsx?|pptx?)$/i) ? 3000 : 1000;

        const run = async () => {
          let updateOutcome = 'ok';
          try {
            if (!fs.existsSync(filePath)) {
              DocUpdateLogger.logStep(updateSessionId, 'UPLOAD SKIP', 'skip', 'File no longer exists on disk');
              updateOutcome = 'skip';
              return;
            }
            const stats = fs.statSync(filePath);
            if (stats.size === 0) {
              DocUpdateLogger.logStep(updateSessionId, 'UPLOAD SKIP', 'skip', 'File is empty (size=0)');
              updateOutcome = 'skip';
              return;
            }
            console.log(`✏️ Version upload for: ${fileName} (DocID: ${perPathDocId}, overwrite: ${perPathIsOverwrite})`);
            DocUpdateLogger.logStep(updateSessionId, 'UPLOAD START', 'ok', `Debounce elapsed — uploading version (DocID: ${perPathDocId}, overwrite: ${perPathIsOverwrite})`);
            const result = await this.handleFileEdit(
              filePath, folderId, folderPath, fileName, stats, isRealDocument,
              perPathDocId, perPathIsOverwrite
            );
            // Record whether the upload succeeded so handleFileClose can decide
            // whether to delete the local copy.
            const rec = this._getOpenedFileRecord(filePath);
            if (rec) {
              if (result && result.success === true) {
                rec.uploadSucceeded = true;
                console.log(`✅ Upload recorded as succeeded for local-delete gate (DocID: ${perPathDocId})`);
                DocUpdateLogger.logStep(updateSessionId, 'UPLOAD DONE', 'ok', `Version uploaded successfully (DocID: ${perPathDocId})`);
              } else if (result !== undefined) {
                // handleFileVersion returned an explicit failure object
                rec.uploadSucceeded = false;
                console.warn(`⚠️ Upload recorded as failed for local-delete gate (DocID: ${perPathDocId})`);
                DocUpdateLogger.logStep(updateSessionId, 'UPLOAD FAIL', 'fail', `Upload returned failure (DocID: ${perPathDocId})`);
                updateOutcome = 'fail';
              } else {
                // result === undefined means the call was skipped (metadata/non-doc/no token);
                // leave uploadSucceeded as null so the file is also kept.
                DocUpdateLogger.logStep(updateSessionId, 'UPLOAD SKIP', 'skip', 'Upload skipped — no auth token or non-document file');
                updateOutcome = 'skip';
              }
            }
          } catch (err) {
            console.error(`❌ Version upload error: ${err.message}`);
            DocUpdateLogger.logError('VERSION-UPLOAD', err, { filePath, docId: perPathDocId });
            // Mark as failed so the local file is kept
            const rec = this._getOpenedFileRecord(filePath);
            if (rec) rec.uploadSucceeded = false;
            updateOutcome = 'fail';
          } finally {
            this.uploadManager.setPending(fileKey, false);
            this._clearPendingTask(filePath);
            DocUpdateLogger.endUpdate(updateSessionId, updateOutcome === 'fail' ? 'fail' : 'ok');
          }
        };

        const timer = setTimeout(() => {
          const t = this._getPendingTask(filePath) || { timer: null, run: null, promise: null };
          t.timer = null;
          t.run = run;
          try {
            t.promise = Promise.resolve().then(() => run());
          } catch (e) {
            console.warn(`⚠️ [FWM] Failed to schedule version upload task for: ${fileName} — ${e && e.message ? e.message : e}`);
            DocUpdateLogger.logErrorForDoc(perPathDocId, 'SCHEDULE-UPLOAD', e, { fileName });
            t.promise = Promise.reject(e);
          }
          this._setPendingTask(filePath, t);
        }, delay);

        this._setPendingTask(filePath, { timer, run, promise: null });
        return;
      }
    }

    if (changeType === 'added') {
      this.uploadManager.setPending(fileKey, true);
      const delay = fileName.match(/\.(docx?|xlsx?|pptx?)$/i) ? 3000 : 1000;

      setTimeout(async () => {
        try {
          if (!fs.existsSync(filePath)) {
            console.log(`⏭️ File no longer exists (likely temporary): ${fileName}`);
            return;
          }
          const stats = fs.statSync(filePath);
          if (stats.size === 0) {
            console.log(`⏭️ Skipping empty file: ${fileName}`);
            return;
          }
          console.log(`🚀 Uploading new file: ${fileName} (${stats.size} bytes)`);
          await this.uploadManager.uploadFileToFolder(filePath, folderId, folderPath);
        } catch (err) {
          console.error(`❌ Error uploading new file: ${err.message}`);
        } finally {
          this.uploadManager.setPending(fileKey, false);
        }
      }, delay);
      return;
    }

    console.log(`⏭️ Unhandled changeType '${changeType}' for: ${fileName}`);
   } catch (err) {
     console.error(`❌ [FWM] handleFileChange unhandled error (${changeType}): ${filePath} — ${err?.message || err}`);
     DocUpdateLogger.logError('HANDLE-CHANGE', err, { filePath, changeType });
   }
  }

  stopFileWatcher() {
    if (this.fileWatcher) {
      try { this.fileWatcher.close(); } catch (_) {}
      this.fileWatcher = null;
      this._watcherReady = false;
      console.log("🛑 File watcher stopped");
      DocUpdateLogger.logStep(null, 'WATCHER STOP', 'ok',
        `File watcher stopped — dir: ${this.localSyncDir}`);
    }
    this.stopFileAccessMonitor();
  }
  isWatcherRunning() {
    return !!(this.fileWatcher && this._watcherReady && !this._watcherError);
  }

  getWatcherStatus() {
    return {
      running: this.isWatcherRunning(),
      ready: !!this._watcherReady,
      error: this._watcherError ? (this._watcherError.message || String(this._watcherError)) : null,
      watchDir: this.localSyncDir,
      openFileCount: this.openedFiles.size,
    };
  }
}

module.exports = FileWatcherManager;