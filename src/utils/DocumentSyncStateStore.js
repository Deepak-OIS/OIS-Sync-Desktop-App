const fs = require('fs');
const path = require('path');

const STATE_FILE_NAME = '.nexavault-doc-state.json';
const SERVER_CONFIRMATION_SETTLE_WINDOW_MS = 15000;
const STATUS = {
  NOT_SYNCED: 'not_synced',
  SYNCED: 'synced',
  UPLOADING: 'uploading',
  FAILED: 'failed',
  CONFLICT: 'conflict'
};

function safeJsonParse(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function toMillis(value) {
  if (!value) return null;
  const millis = new Date(value).getTime();
  return Number.isFinite(millis) ? millis : null;
}

function approxEqual(a, b, tolerance = 0) {
  if (!Number.isFinite(Number(a)) || !Number.isFinite(Number(b))) return false;
  return Math.abs(Number(a) - Number(b)) <= tolerance;
}

function normalizeDocId(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function normalizeFolderPath(folderPath) {
  return folderPath && typeof folderPath === 'string' ? folderPath.trim() : '';
}

function sanitizeFileName(fileName) {
  return String(fileName || '').replace(/[<>:"/\\|?*]/g, '_');
}

function formatFailedReasonForDisplay(reason) {
  const rawReason = String(reason || '').trim();
  if (!rawReason) {
    return 'Local document changes failed to upload to the server';
  }

  const normalizedReason = rawReason.toLowerCase();
  const isNetworkError =
    normalizedReason.includes('getaddrinfo enotfound') ||
    normalizedReason.includes('enotfound') ||
    normalizedReason.includes('econnrefused') ||
    normalizedReason.includes('etimedout') ||
    normalizedReason.includes('network error') ||
    normalizedReason.includes('timeout') ||
    normalizedReason.includes('eai_again') ||
    normalizedReason.includes('socket hang up');

  if (isNetworkError) {
    return 'Network error. Please check your internet connection and retry.';
  }

  return rawReason;
}

class DocumentSyncStateStore {
  static STATE_FILE_NAME = STATE_FILE_NAME;

  static STATUS = STATUS;

  static getManifestPath(folderPath) {
    const normalized = normalizeFolderPath(folderPath);
    if (!normalized) return '';
    return path.join(normalized, STATE_FILE_NAME);
  }

  static readFolderState(folderPath) {
    const manifestPath = this.getManifestPath(folderPath);
    if (!manifestPath || !fs.existsSync(manifestPath)) {
      return { documents: {} };
    }

    try {
      const raw = fs.readFileSync(manifestPath, 'utf8');
      const parsed = safeJsonParse(raw, { documents: {} });
      if (!parsed || typeof parsed !== 'object') {
        return { documents: {} };
      }
      if (!parsed.documents || typeof parsed.documents !== 'object') {
        parsed.documents = {};
      }
      return parsed;
    } catch (_) {
      return { documents: {} };
    }
  }

  static writeFolderState(folderPath, state) {
    const manifestPath = this.getManifestPath(folderPath);
    const normalized = normalizeFolderPath(folderPath);
    if (!manifestPath || !normalized) return false;

    try {
      fs.mkdirSync(normalized, { recursive: true });
      const nextState = state && typeof state === 'object' ? state : { documents: {} };
      if (!nextState.documents || typeof nextState.documents !== 'object') {
        nextState.documents = {};
      }
      fs.writeFileSync(manifestPath, JSON.stringify(nextState, null, 2), 'utf8');
      return true;
    } catch (_) {
      return false;
    }
  }

  static withFolderState(folderPath, updater) {
    const normalized = normalizeFolderPath(folderPath);
    if (!normalized || typeof updater !== 'function') return null;

    const current = this.readFolderState(normalized);
    const next = updater(current) || current;
    this.writeFolderState(normalized, next);
    return next;
  }

  static getDocumentEntry(folderPath, docId) {
    const normalizedDocId = normalizeDocId(docId);
    if (!normalizedDocId) return null;
    const state = this.readFolderState(folderPath);
    return state.documents[normalizedDocId] || null;
  }

  static upsertDocumentEntry(folderPath, docId, patch = {}) {
    const normalizedDocId = normalizeDocId(docId);
    if (!normalizedDocId) return null;

    let updatedEntry = null;
    this.withFolderState(folderPath, (state) => {
      const existing = state.documents[normalizedDocId] || { docId: normalizedDocId, createdAt: new Date().toISOString() };
      updatedEntry = {
        ...existing,
        ...patch,
        docId: normalizedDocId,
        updatedAt: new Date().toISOString()
      };
      state.documents[normalizedDocId] = updatedEntry;
      return state;
    });
    return updatedEntry;
  }

  static removeDocumentEntry(folderPath, docId) {
    const normalizedDocId = normalizeDocId(docId);
    if (!normalizedDocId) return null;

    let removedEntry = null;
    this.withFolderState(folderPath, (state) => {
      const entries = state.documents || {};
      if (!entries[normalizedDocId]) return state;

      removedEntry = entries[normalizedDocId] || null;
      delete entries[normalizedDocId];
      state.documents = entries;
      return state;
    });
    return removedEntry;
  }

  static removeDocumentEntryByPath(filePath) {
    if (!filePath || typeof filePath !== 'string') return null;

    const folderPath = path.dirname(filePath);
    const normalizedTarget = path.resolve(filePath);
    let removedEntry = null;

    this.withFolderState(folderPath, (state) => {
      const entries = state.documents || {};
      const targetId = Object.keys(entries).find((docId) => {
        const entry = entries[docId] || {};
        const entryPath = this.resolveLocalFilePath(folderPath, entry, entry.fileName || '');
        return entryPath && path.resolve(entryPath) === normalizedTarget;
      });

      if (!targetId) return state;

      removedEntry = entries[targetId] || null;
      delete entries[targetId];
      state.documents = entries;
      return state;
    });

    return removedEntry;
  }

  static resolveLocalFilePath(folderPath, entry = {}, fallbackFileName = '') {
    const normalizedFolderPath = normalizeFolderPath(folderPath);
    const explicitPath = entry && typeof entry.localFilePath === 'string' ? entry.localFilePath.trim() : '';
    if (explicitPath) return explicitPath;

    const fileName = entry && entry.fileName ? entry.fileName : fallbackFileName;
    if (!normalizedFolderPath || !fileName) return '';
    return path.join(normalizedFolderPath, sanitizeFileName(fileName));
  }

  static getLocalFileStats(filePath) {
    if (!filePath || typeof filePath !== 'string') return null;
    try {
      if (!fs.existsSync(filePath)) return null;
      const stats = fs.statSync(filePath);
      if (!stats || typeof stats.isFile !== 'function' || !stats.isFile()) return null;
      return {
        size: Number(stats.size) || 0,
        mtimeMs: Number(stats.mtimeMs) || 0,
        birthtimeMs: Number(stats.birthtimeMs) || 0
      };
    } catch (_) {
      return null;
    }
  }

  static clearTransientState(entry = {}) {
    return {
      ...entry,
      failedReason: '',
      lastFailureAt: '',
      conflictReason: '',
      conflictServerModifiedAt: '',
      conflictDetectedAt: '',
      preUploadServerModifiedAt: '',
      awaitingServerConfirmation: false
    };
  }

  static markDownloadSuccess({ folderPath, doc = {}, localFilePath = '', localStats = null }) {
    const docId = normalizeDocId(doc.id || doc.documentId || doc.DocumentId);
    if (!docId) return null;

    const fileName = doc.name || doc.documentName || doc.fileName || '';
    const stats = localStats || this.getLocalFileStats(localFilePath);
    return this.upsertDocumentEntry(folderPath, docId, {
      fileName,
      localFilePath: localFilePath || this.resolveLocalFilePath(folderPath, { fileName }, fileName),
      statusHint: STATUS.SYNCED,
      lastKnownServerModifiedAt: doc.modifiedDate || doc.serverModifiedAt || '',
      lastKnownServerVersion: doc.version ?? null,
      lastSuccessfulLocalMtimeMs: stats ? stats.mtimeMs : null,
      lastSuccessfulLocalSize: stats ? stats.size : null,
      lastDownloadAt: new Date().toISOString(),
      lastSyncedAt: new Date().toISOString(),
      ...this.clearTransientState({})
    });
  }

  static markUploadStart({ folderPath, docId, fileName = '', localFilePath = '', localStats = null }) {
    const normalizedDocId = normalizeDocId(docId);
    if (!normalizedDocId) return null;

    const stats = localStats || this.getLocalFileStats(localFilePath);
    return this.upsertDocumentEntry(folderPath, normalizedDocId, {
      fileName,
      localFilePath,
      statusHint: STATUS.UPLOADING,
      lastUploadStartedAt: new Date().toISOString(),
      lastUploadLocalMtimeMs: stats ? stats.mtimeMs : null,
      lastUploadLocalSize: stats ? stats.size : null
    });
  }

static markUploadSuccess({ folderPath, docId, fileName = '', localFilePath = '', localStats = null }) {
  const normalizedDocId = normalizeDocId(docId);
  if (!normalizedDocId) return null;

  const stats = localStats || this.getLocalFileStats(localFilePath);
  const existingEntry = this.getDocumentEntry(folderPath, normalizedDocId) || {};
  const preUploadServerModifiedAt =
    existingEntry.conflictServerModifiedAt ||
    existingEntry.lastKnownServerModifiedAt ||
    '';

  // DEBUG
  // console.log(`[DocumentSyncStateStore] markUploadSuccess — docId: ${normalizedDocId}, file: ${fileName}`);
  // console.log(`[DocumentSyncStateStore]   stats: mtimeMs=${stats?.mtimeMs}, size=${stats?.size}`);
  // console.log(`[DocumentSyncStateStore]   localFilePath: ${localFilePath}`);
  // console.log(`[DocumentSyncStateStore]   preUploadServerModifiedAt: ${preUploadServerModifiedAt}`);

  return this.upsertDocumentEntry(folderPath, normalizedDocId, {
    ...this.clearTransientState({}),
    fileName,
    localFilePath,
    statusHint: STATUS.SYNCED,
    awaitingServerConfirmation: true,
    preUploadServerModifiedAt,
    lastUploadFinishedAt: new Date().toISOString(),
    lastUploadLocalMtimeMs: stats ? stats.mtimeMs : null,
    lastUploadLocalSize: stats ? stats.size : null,
    // ── FIX: anchor local baseline so localMatchesBaseline=true after
    //    server timestamp propagates and awaitingServerConfirmation clears.
    lastSuccessfulLocalMtimeMs: stats ? stats.mtimeMs : null,
    lastSuccessfulLocalSize: stats ? stats.size : null,
    // ── FIX: wipe all conflict fields so computeDocumentStatus does not
    //    re-enter the conflict branch while waiting for server confirmation.
    conflictReason: '',
    conflictServerModifiedAt: '',
    conflictDetectedAt: '',
    failedReason: '',
    lastFailureAt: ''
  });
}

  static markLocalFileSnapshot({ folderPath, docId, fileName = '', localFilePath = '', localStats = null }) {
    const normalizedDocId = normalizeDocId(docId);
    if (!normalizedDocId) return null;

    const stats = localStats || this.getLocalFileStats(localFilePath);
    if (!stats) return null;

    const existing = this.getDocumentEntry(folderPath, normalizedDocId) || {};
    return this.upsertDocumentEntry(folderPath, normalizedDocId, {
      fileName: fileName || existing.fileName || '',
      localFilePath: localFilePath || existing.localFilePath || '',
      statusHint: existing.statusHint === STATUS.FAILED ? STATUS.FAILED : STATUS.SYNCED,
      lastSuccessfulLocalMtimeMs: stats.mtimeMs,
      lastSuccessfulLocalSize: stats.size,
      lastUploadLocalMtimeMs: stats.mtimeMs,
      lastUploadLocalSize: stats.size
    });
  }

  static markUploadFailure({ folderPath, docId, fileName = '', localFilePath = '', reason = '', localStats = null }) {
    const normalizedDocId = normalizeDocId(docId);
    if (!normalizedDocId) return null;

    const stats = localStats || this.getLocalFileStats(localFilePath);
    return this.upsertDocumentEntry(folderPath, normalizedDocId, {
      fileName,
      localFilePath,
      statusHint: STATUS.FAILED,
      lastFailureAt: new Date().toISOString(),
      failedReason: String(reason || 'Upload failed'),
      awaitingServerConfirmation: false,
      lastUploadLocalMtimeMs: stats ? stats.mtimeMs : null,
      lastUploadLocalSize: stats ? stats.size : null
    });
  }

  static markLocalFileRemovedByPath(filePath) {
    if (!filePath || typeof filePath !== 'string') return null;

    const folderPath = path.dirname(filePath);
    const normalizedTarget = path.resolve(filePath);
    let updated = null;
    this.withFolderState(folderPath, (state) => {
      const entries = state.documents || {};
      const targetId = Object.keys(entries).find((docId) => {
        const entry = entries[docId] || {};
        const entryPath = this.resolveLocalFilePath(folderPath, entry, entry.fileName || '');
        return entryPath && path.resolve(entryPath) === normalizedTarget;
      });

      if (targetId) {
        updated = {
          ...(entries[targetId] || {}),
          statusHint: STATUS.NOT_SYNCED,
          localFilePath: normalizedTarget,
          updatedAt: new Date().toISOString(),
          awaitingServerConfirmation: false,
          failedReason: '',
          lastFailureAt: '',
          conflictReason: '',
          conflictServerModifiedAt: '',
          conflictDetectedAt: ''
        };
        entries[targetId] = updated;
      }

      state.documents = entries;
      return state;
    });
    return updated;
  }

  static syncStatusLabel(status) {
    switch (status) {
      case STATUS.SYNCED:
        return 'Synced';
      case STATUS.UPLOADING:
        return 'Uploading';
      case STATUS.FAILED:
        return 'Failed';
      case STATUS.CONFLICT:
        return 'Conflict';
      case STATUS.NOT_SYNCED:
      default:
        return 'Not Synced';
    }
  }

  static computeDocumentStatus({ folderPath, doc = {}, localFilePath = '', activeUploads = null, persist = true }) {

    const normalizedFolderPath = normalizeFolderPath(folderPath);
    const docId = normalizeDocId(doc.id || doc.documentId || doc.DocumentId);
    const fileName = doc.name || doc.documentName || doc.fileName || '';

    const activeUploadSet = activeUploads instanceof Set
      ? activeUploads
      : new Set(Array.isArray(activeUploads) ? activeUploads.map(v => String(v)) : []);

    if (!normalizedFolderPath || !docId) {
      // console.warn(`[DocSync] ❌ Invalid input`);
      return {
        status: STATUS.NOT_SYNCED,
        label: this.syncStatusLabel(STATUS.NOT_SYNCED),
        title: 'Local file path is unavailable',
        filePath: localFilePath || '',
        fileExists: false,
        stats: null,
        entry: null
      };
    }

    const state = this.readFolderState(normalizedFolderPath);
    const existingEntry = state.documents[docId] || {};

    const resolvedFilePath = localFilePath ||
      this.resolveLocalFilePath(normalizedFolderPath, existingEntry, fileName);

    const stats = this.getLocalFileStats(resolvedFilePath);
    const fileExists = !!stats;

    const providedServerModifiedAt = doc.modifiedDate || doc.serverModifiedAt || '';
    const currentServerModifiedAt = providedServerModifiedAt || existingEntry.lastKnownServerModifiedAt || '';
    const currentServerMs = toMillis(currentServerModifiedAt);
    const baselineServerMs = toMillis(existingEntry.lastKnownServerModifiedAt);

    const currentServerVersion = doc.version ?? existingEntry.lastKnownServerVersion ?? null;
    const baselineServerVersion = existingEntry.lastKnownServerVersion ?? null;
    const preUploadServerMs = toMillis(existingEntry.preUploadServerModifiedAt);
    const lastUploadFinishedMs = toMillis(existingEntry.lastUploadFinishedAt);

    const hasProvidedServerTimestamp = Number.isFinite(toMillis(providedServerModifiedAt));
    const hasCurrentServerTimestamp = Number.isFinite(currentServerMs);
    const hasBaselineServerTimestamp = Number.isFinite(baselineServerMs);
    const hasCurrentServerVersion =
      currentServerVersion !== null &&
      currentServerVersion !== undefined &&
      currentServerVersion !== '';
    const hasBaselineServerVersion =
      baselineServerVersion !== null &&
      baselineServerVersion !== undefined &&
      baselineServerVersion !== '';
    const hasLastUploadFinishedTimestamp = Number.isFinite(lastUploadFinishedMs);

    const localMatchesBaseline =
      fileExists &&
      approxEqual(existingEntry.lastSuccessfulLocalMtimeMs, stats?.mtimeMs) &&
      Number(existingEntry.lastSuccessfulLocalSize) === Number(stats?.size);

    const versionMatchesBaseline =
      hasCurrentServerVersion &&
      hasBaselineServerVersion &&
      String(currentServerVersion) === String(baselineServerVersion);

    const serverTimestampChanged =
      hasProvidedServerTimestamp &&
      (!hasBaselineServerTimestamp || toMillis(providedServerModifiedAt) !== baselineServerMs);

    const serverVersionChanged =
      hasCurrentServerVersion &&
      (
        !hasBaselineServerVersion ||
        String(currentServerVersion) !== String(baselineServerVersion)
      );
    const matchesPreUploadServerTimestamp =
      hasProvidedServerTimestamp &&
      Number.isFinite(preUploadServerMs) &&
      currentServerMs === preUploadServerMs;
    const serverTimestampExceededSettleWindow =
      hasProvidedServerTimestamp &&
      hasLastUploadFinishedTimestamp &&
      (currentServerMs - lastUploadFinishedMs) > SERVER_CONFIRMATION_SETTLE_WINDOW_MS;
    const serverTimestampDriftedFromLocalSnapshot =
      hasProvidedServerTimestamp &&
      Number.isFinite(Number(existingEntry.lastSuccessfulLocalMtimeMs)) &&
      !approxEqual(currentServerMs, existingEntry.lastSuccessfulLocalMtimeMs, SERVER_CONFIRMATION_SETTLE_WINDOW_MS);

    let nextStatus = STATUS.NOT_SYNCED;
    let title = 'Local file is not available in the synced folder';

    let nextPatch = {
      fileName,
      localFilePath: resolvedFilePath,
      lastKnownServerVersion: currentServerVersion,
      lastComputedAt: new Date().toISOString()
    };

    // 🔹 START LOG
    // console.log(`\n[DocSync] ───────── START ─────────`);
    // console.log(`[DocSync] docId=${docId}, file=${fileName}`);
    // console.log(`[DocSync] fileExists=${fileExists}`);

    // console.log(`[DocSync] ── LOCAL`);
    // console.log(`[DocSync] lastMtime=${existingEntry.lastSuccessfulLocalMtimeMs}`);
    // console.log(`[DocSync] currentMtime=${stats?.mtimeMs}`);
    // console.log(`[DocSync] size=${stats?.size}`);
    // console.log(`[DocSync] localMatchesBaseline=${localMatchesBaseline}`);

    // console.log(`[DocSync] ── SERVER`);
    // console.log(`[DocSync] baselineServerMs=${baselineServerMs}`);
    // console.log(`[DocSync] currentServerMs=${currentServerMs}`);
    // console.log(`[DocSync] hasProvidedServerTimestamp=${hasProvidedServerTimestamp}`);
    // console.log(`[DocSync] hasCurrentServerTimestamp=${hasCurrentServerTimestamp}`);
    // console.log(`[DocSync] matchesPreUploadServerTimestamp=${matchesPreUploadServerTimestamp}`);
    // console.log(`[DocSync] serverTimestampChanged=${serverTimestampChanged}`);
    // console.log(`[DocSync] serverVersionChanged=${serverVersionChanged}`);
    // console.log(`[DocSync] versionMatchesBaseline=${versionMatchesBaseline}`);

    // console.log(`[DocSync] awaitingServerConfirmation=${existingEntry.awaitingServerConfirmation}`);

    // 🔹 LOGIC

    if (!fileExists) {

      // console.log(`[DocSync] STATUS → NOT_SYNCED`);
      nextStatus = STATUS.NOT_SYNCED;

      nextPatch = {
        ...nextPatch,
        statusHint: STATUS.NOT_SYNCED,
        awaitingServerConfirmation: false
      };

    } else if (activeUploadSet.has(docId)) {

      // console.log(`[DocSync] STATUS → UPLOADING`);
      nextStatus = STATUS.UPLOADING;
      title = 'Uploading...';

      nextPatch = {
        ...nextPatch,
        statusHint: STATUS.UPLOADING,
        lastUploadLocalMtimeMs: stats.mtimeMs,
        lastUploadLocalSize: stats.size
      };

    } else if (existingEntry.statusHint === STATUS.FAILED && existingEntry.lastFailureAt) {

      // console.warn(`[DocSync] STATUS → FAILED`);
      // console.warn(`[DocSync] Reason=${existingEntry.failedReason}`);
      nextStatus = STATUS.FAILED;
      title = formatFailedReasonForDisplay(existingEntry.failedReason);

      nextPatch = {
        ...nextPatch,
        statusHint: STATUS.FAILED
      };

    } else if (existingEntry.awaitingServerConfirmation) {

      const serverConfirmationObserved = serverTimestampChanged || serverVersionChanged;
      const requiresTimestampFollowUp =
        serverVersionChanged &&
        hasBaselineServerTimestamp &&
        !serverTimestampChanged;
      const requiresPreUploadTimestampFollowUp = matchesPreUploadServerTimestamp;
      const serverConfirmationComplete =
        serverConfirmationObserved &&
        !requiresTimestampFollowUp &&
        !requiresPreUploadTimestampFollowUp;
      const localChangedWhileAwaiting = !localMatchesBaseline;
      const serverChangedWellAfterUpload =
        serverTimestampChanged &&
        !requiresPreUploadTimestampFollowUp &&
        (
          serverTimestampExceededSettleWindow ||
          (!hasLastUploadFinishedTimestamp && serverTimestampDriftedFromLocalSnapshot)
        );
      const conflictDetectedWhileAwaiting =
        localChangedWhileAwaiting ||
        (!localChangedWhileAwaiting && serverChangedWellAfterUpload);
      const shouldPersistProvidedServerTimestamp =
        hasProvidedServerTimestamp &&
        !requiresPreUploadTimestampFollowUp &&
        !conflictDetectedWhileAwaiting;

      // console.log(`[DocSync] STATUS → AWAITING_CONFIRMATION`);
      // console.log(`[DocSync] serverConfirmationObserved=${serverConfirmationObserved}`);
      // console.log(`[DocSync] requiresTimestampFollowUp=${requiresTimestampFollowUp}`);
      // console.log(`[DocSync] requiresPreUploadTimestampFollowUp=${requiresPreUploadTimestampFollowUp}`);
      // console.log(`[DocSync] serverConfirmationComplete=${serverConfirmationComplete}`);
      // console.log(`[DocSync] localChangedWhileAwaiting=${localChangedWhileAwaiting}`);
      // console.log(`[DocSync] serverChangedWellAfterUpload=${serverChangedWellAfterUpload}`);
      // console.log(`[DocSync] will write lastKnownServerModifiedAt=${shouldPersistProvidedServerTimestamp ? providedServerModifiedAt : (existingEntry.lastKnownServerModifiedAt || '')}`);

      if (conflictDetectedWhileAwaiting) {
        nextStatus = STATUS.CONFLICT;
        if (localChangedWhileAwaiting) {
          title = serverConfirmationObserved ? 'Both changed' : 'Local file changed';
        } else {
          title = 'Server file changed';
        }
      } else {
        nextStatus = STATUS.SYNCED;
        title = 'Synced';
      }

      nextPatch = {
        ...nextPatch,
        statusHint: conflictDetectedWhileAwaiting ? STATUS.CONFLICT : STATUS.SYNCED,
        awaitingServerConfirmation: conflictDetectedWhileAwaiting ? false : !serverConfirmationComplete,
        lastSuccessfulLocalMtimeMs: existingEntry.lastSuccessfulLocalMtimeMs ?? null,
        lastSuccessfulLocalSize: existingEntry.lastSuccessfulLocalSize ?? null,
        lastKnownServerModifiedAt: shouldPersistProvidedServerTimestamp
          ? providedServerModifiedAt
          : (existingEntry.lastKnownServerModifiedAt || ''),
        lastKnownServerVersion: currentServerVersion ?? existingEntry.lastKnownServerVersion ?? null,
        preUploadServerModifiedAt: (serverConfirmationComplete || conflictDetectedWhileAwaiting)
          ? ''
          : (existingEntry.preUploadServerModifiedAt || ''),
        lastSyncedAt: (!conflictDetectedWhileAwaiting && serverConfirmationComplete)
          ? new Date().toISOString()
          : (existingEntry.lastSyncedAt || ''),
        conflictReason: conflictDetectedWhileAwaiting ? title : '',
        conflictServerModifiedAt: conflictDetectedWhileAwaiting ? currentServerModifiedAt : '',
        conflictDetectedAt: conflictDetectedWhileAwaiting ? new Date().toISOString() : '',
        failedReason: '',
        lastFailureAt: ''
      };

    } else if (!hasBaselineServerTimestamp && hasCurrentServerTimestamp) {

      // console.log(`[DocSync] STATUS → SYNCED (first time)`);
      nextStatus = STATUS.SYNCED;
      title = 'Local file is aligned with the latest saved server version';

      nextPatch = {
        ...nextPatch,
        statusHint: STATUS.SYNCED,
        lastKnownServerModifiedAt: currentServerModifiedAt,
        lastKnownServerVersion: currentServerVersion ?? existingEntry.lastKnownServerVersion ?? null,
        conflictReason: '',
        conflictServerModifiedAt: '',
        conflictDetectedAt: '',
        failedReason: '',
        lastFailureAt: ''
      };

    } else if (
      hasBaselineServerTimestamp &&
      hasCurrentServerTimestamp &&
      baselineServerMs === currentServerMs &&
      localMatchesBaseline
    ) {

      // console.log(`[DocSync] STATUS → SYNCED (perfect match)`);
      nextStatus = STATUS.SYNCED;
      title = 'Local file is aligned with the latest saved server version';

      nextPatch = {
        ...nextPatch,
        statusHint: STATUS.SYNCED,
        lastKnownServerModifiedAt: currentServerModifiedAt,
        lastKnownServerVersion: currentServerVersion ?? existingEntry.lastKnownServerVersion ?? null,
        conflictReason: '',
        conflictServerModifiedAt: '',
        conflictDetectedAt: '',
        failedReason: '',
        lastFailureAt: ''
      };

    } else if (!hasCurrentServerTimestamp && versionMatchesBaseline && localMatchesBaseline) {

      // console.log(`[DocSync] STATUS → SYNCED (version fallback)`);
      nextStatus = STATUS.SYNCED;
      title = 'Local file is aligned with the latest saved server version';

      nextPatch = {
        ...nextPatch,
        statusHint: STATUS.SYNCED,
        lastKnownServerVersion: currentServerVersion ?? existingEntry.lastKnownServerVersion ?? null,
        conflictReason: '',
        conflictServerModifiedAt: '',
        conflictDetectedAt: '',
        failedReason: '',
        lastFailureAt: ''
      };

    } else {

      // console.warn(`\n[DocSync] ⚠️ CONFLICT DETECTED`);
      // console.warn(`[DocSync] localMatchesBaseline=${localMatchesBaseline}`);
      // console.warn(`[DocSync] baselineServerMs=${baselineServerMs}`);
      // console.warn(`[DocSync] currentServerMs=${currentServerMs}`);
      // console.warn(`[DocSync] lastMtime=${existingEntry.lastSuccessfulLocalMtimeMs}`);
      // console.warn(`[DocSync] currentMtime=${stats?.mtimeMs}`);
      // console.warn(`[DocSync] size=${stats?.size}`);

      nextStatus = STATUS.CONFLICT;

      if (!localMatchesBaseline && baselineServerMs === currentServerMs) {
        title = 'Local file changed';
      } else if (localMatchesBaseline && baselineServerMs !== currentServerMs) {
        title = 'Server file changed';
      } else {
        title = 'Both changed';
      }

      nextPatch = {
        ...nextPatch,
        statusHint: STATUS.CONFLICT,
        conflictReason: title,
        conflictServerModifiedAt: currentServerModifiedAt,
        conflictDetectedAt: new Date().toISOString()
      };
    }

    let entry = { ...existingEntry, ...nextPatch };

    if (persist) {
      entry = this.upsertDocumentEntry(normalizedFolderPath, docId, nextPatch) || entry;
    }

    // 🔹 FINAL LOG
    // console.log(`\n[DocSync] ✅ FINAL STATUS → ${nextStatus}`);
    // console.log(`[DocSync] Title=${title}`);
    // console.log(`[DocSync] Path=${resolvedFilePath}`);
    // console.log(`[DocSync] ───────── END ─────────\n`);

    return {
      status: nextStatus,
      label: this.syncStatusLabel(nextStatus),
      title,
      filePath: resolvedFilePath,
      fileExists,
      stats,
      entry
    };
  }
}

module.exports = DocumentSyncStateStore;