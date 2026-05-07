// NotificationWatcherManager.js - Listens to SignalR hub notifications and syncs local OIS Sync folder
const fs = require('fs');
const path = require('path');
const apiBase = require(path.join(__dirname, '../config/apiBase'));
const DocumentSyncStateStore = require('./DocumentSyncStateStore');

let signalR = null;

function safeJsonParse(raw) {
  try {
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function sanitizeFileOrFolderName(name) {
  const n = name == null ? '' : String(name);
  // Keep behavior consistent with existing download/upload code.
  return n.replace(/[<>:"/\\|?*]/g, '_');
}

function isProbablyGuid(val) {
  const s = val == null ? '' : String(val);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

class NotificationWatcherManager {
  constructor({ fileSystemManager, windowManager, fileWatcherManager } = {}) {
    this.fileSystemManager = fileSystemManager;
    this.windowManager = windowManager;
    this.fileWatcherManager = fileWatcherManager;

    this.connection = null;
    this.started = false;

    this.retryQueue = new Map(); // key: absPath, value: { type, payload, attempts }
    this.retryTimer = null;

    this.statusTimer = null;

    this.lastToken = null;
    this.lastHubUrl = null;

    this.debug = (() => {
      try {
        const v = String(process?.env?.OIS_SYNC_SIGNALR_DEBUG || '').trim().toLowerCase();
        return v === '1' || v === 'true' || v === 'yes' || v === 'on';
      } catch (_) {
        return false;
      }
    })();
  }

  _debugLog(...args) {
    if (this.debug) console.log(...args);
  }

  _sendUiNotification(message, details = {}) {
    try {
      const win = this.windowManager?.getMainWindow?.();
      if (!win || win.isDestroyed()) return;
      win.webContents.send('signalr-notification', {
        message: message ? String(message) : '',
        ts: new Date().toISOString(),
        ...details,
      });
    } catch (_) {
      // ignore
    }
  }

  getStatus() {
    try {
      const state = this.connection ? String(this.connection.state) : 'disconnected';
      return {
        started: !!this.started,
        hubUrl: this.lastHubUrl || '',
        state,
      };
    } catch (_) {
      return { started: !!this.started, hubUrl: this.lastHubUrl || '', state: 'unknown' };
    }
  }

  async start(sessionData) {
    // Idempotent start
    if (this.started) {
      return;
    }

    const hubUrl = this._getHubUrl();
    const token = await this._resolveDmsToken(sessionData);

    this._debugLog('📡 NotificationWatcher: hub url =', hubUrl || '(empty)');
    this._debugLog('📡 NotificationWatcher: token present =', !!(token && String(token).trim()));

    if (!hubUrl) {
      console.warn('⚠️ NotificationWatcher: DMS base URL missing; skipping SignalR start');
      return;
    }

    if (!token || !String(token).trim()) {
      console.warn('⚠️ NotificationWatcher: DMS token missing; skipping SignalR start');
      return;
    }

    this.lastToken = String(token);
    this.lastHubUrl = hubUrl;

    // Lazy require so app still runs even if dependency isn't installed yet.
    if (!signalR) {
      try {
        signalR = require('@microsoft/signalr');
      } catch (err) {
        console.error('❌ NotificationWatcher: missing dependency @microsoft/signalr. Run: npm i @microsoft/signalr');
        throw err;
      }
    }

    await this._connect();

    this.started = true;
    this._startRetryLoop();
    if (this.debug) this._startStatusLoop();
  }

  async stop() {
    this.started = false;

    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }

    if (this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
    this.retryQueue.clear();

    try {
      if (this.connection) {
        await this.connection.stop();
      }
    } catch (err) {
      console.warn('⚠️ NotificationWatcher: stop() failed:', err?.message || err);
    } finally {
      this.connection = null;
    }
  }

  async restart(sessionData) {
    await this.stop();
    await this.start(sessionData);
  }

  _getHubUrl() {
    try {
      const dmsBaseRaw = apiBase.getDmsBase();
      if (!dmsBaseRaw) return '';
      let dmsBase = String(dmsBaseRaw).trim().replace(/\/+$/, '');
      if (/\/api$/i.test(dmsBase)) {
        dmsBase = dmsBase.replace(/\/api$/i, '');
      }

      const hubUrl = dmsBase.replace(/\/+$/, '') + '/hub/notifications';
      return hubUrl;
    } catch (_) {
      return '';
    }
  }

  async _resolveDmsToken(sessionData) {
    const fromSession =
      sessionData?.userDetails?.data?.dmsToken ||
      sessionData?.userDetails?.dmsToken ||
      sessionData?.dmsToken ||
      sessionData?.token ||
      sessionData?.accessToken ||
      sessionData?.authData?.dmsToken;

    if (fromSession) return String(fromSession);

    // Fallback: try to read from renderer localStorage via WindowManager (same pattern as SyncManager).
    if (this.windowManager && !this.windowManager.isWindowDestroyed()) {
      try {
        const stored = await this.windowManager.executeJavaScript(`localStorage.getItem('session.dmsToken')`);
        if (stored) return String(stored).replace(/^"|"$/g, '');
      } catch (_) {
        // ignore
      }
    }

    return '';
  }

  async _connect() {
    const hubUrl = this.lastHubUrl;
    const token = this.lastToken;

    this._debugLog('📡 NotificationWatcher: connecting...');
    this._debugLog('   hubUrl:', hubUrl);

    // If there's an old connection object around, stop it before rebuilding.
    try {
      if (this.connection) {
        await this.connection.stop();
      }
    } catch (_) {
      // ignore
    }

    // Build the connection. In Electron(main)/Node we can send custom headers.
    const connection = new signalR.HubConnectionBuilder()
      .withUrl(hubUrl, {
        headers: {
          // Your API uses raw token in Authorization header.
          Authorization: token
        },
        // Allow fallback if WebSockets is blocked.
        transport: signalR.HttpTransportType.WebSockets | signalR.HttpTransportType.LongPolling
      })
      .withAutomaticReconnect([0, 2000, 10000, 30000])
      .configureLogging(signalR.LogLevel.Warning)
      .build();

    connection.onclose((err) => {
      if (err) console.warn('⚠️ NotificationWatcher: connection closed:', err?.message || err);
      else console.warn('⚠️ NotificationWatcher: connection closed');
    });

    connection.onreconnecting((err) => {
      console.warn('⚠️ NotificationWatcher: reconnecting...', err?.message || err || '');
    });

    connection.onreconnected((connectionId) => {
      console.log('✅ NotificationWatcher: reconnected. connectionId =', connectionId || '(n/a)');
    });

    // Folder events
    connection.on('folderDeleted', async (payload) => {
      await this._handleFolderDeleted(payload);
    });

    connection.on('folderRenamed', async (payload) => {
      await this._handleFolderRenamed(payload);
    });

    // Document/file events
    connection.on('documentDeleted', async (payload) => {
      await this._handleDocumentDeleted(payload);
    });

    connection.on('documentRenamed', async (payload) => {
      await this._handleDocumentRenamed(payload);
    });

    try {
      await connection.start();
      console.log('✅ NotificationWatcher: connected to hub. state =', connection.state);
    } catch (err) {
      console.error('❌ NotificationWatcher: failed to connect:', err?.message || err);
      // If initial connect fails, AutomaticReconnect doesn't help until a connection starts at least once.
      // So we do a best-effort retry loop.
      setTimeout(async () => {
        try {
          if (!this.started) return;
          if (this.connection !== connection) return;
          console.warn('📡 NotificationWatcher: retrying connection...');
          await connection.start();
          console.log('✅ NotificationWatcher: connected to hub (after retry). state =', connection.state);
        } catch (e) {
          console.error('❌ NotificationWatcher: retry failed:', e?.message || e);
        }
      }, 10000);
    }

    this.connection = connection;
  }

  _startRetryLoop() {
    if (this.retryTimer) return;

    this.retryTimer = setInterval(async () => {
      if (this.retryQueue.size === 0) return;

      for (const [absPath, item] of Array.from(this.retryQueue.entries())) {
        if (!item || !absPath) {
          this.retryQueue.delete(absPath);
          continue;
        }

        const attempts = Number(item.attempts) || 0;
        if (attempts >= 10) {
          console.warn('⚠️ NotificationWatcher: giving up after retries:', absPath);
          this.retryQueue.delete(absPath);
          continue;
        }

        // If file is currently opened/locked, keep waiting.
        if (item.type === 'file' && this._isPathOpenInWatcher(absPath)) {
          item.attempts = attempts + 1;
          continue;
        }

        try {
          if (item.op === 'unlink') {
            if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
          } else if (item.op === 'rm') {
            if (fs.existsSync(absPath)) fs.rmSync(absPath, { recursive: true, force: true });
          } else if (item.op === 'rename') {
            if (fs.existsSync(item.from) && !fs.existsSync(item.to)) {
              fs.renameSync(item.from, item.to);
            }
          }

          if (item.op === 'unlink' && item.type === 'file') {
            this._clearDocumentSyncState({
              folderPath: item.folderPath,
              docId: item.docId,
              filePath: item.filePath || absPath
            });
          }

          this.retryQueue.delete(absPath);
        } catch (err) {
          item.attempts = attempts + 1;
        }
      }
    }, 30000);
  }

  _startStatusLoop() {
    if (this.statusTimer) return;

    // Log connectivity state occasionally (helps diagnose auth/network issues)
    this.statusTimer = setInterval(() => {
      if (!this.started) return;
      const state = this.connection ? String(this.connection.state) : 'disconnected';
      if (state !== 'Connected') {
        console.warn('📡 NotificationWatcher: hub state =', state, '| url =', this.lastHubUrl || '(unknown)');
      }
    }, 60000);
  }

  _isPathOpenInWatcher(absPath) {
    try {
      const fw = this.fileWatcherManager;
      if (!fw || !fw.openedFiles || typeof fw.openedFiles.has !== 'function') return false;
      return fw.openedFiles.has(absPath);
    } catch (_) {
      return false;
    }
  }

  _isSafeInsideLocalSyncDir(targetPath) {
    try {
      const root = this.fileSystemManager?.getLocalSyncDir?.();
      if (!root) return false;
      const rootResolved = path.resolve(root) + path.sep;
      const targetResolved = path.resolve(targetPath);
      return targetResolved.startsWith(rootResolved);
    } catch (_) {
      return false;
    }
  }

  _readFolderMetadata(folderPath) {
    try {
      const a = path.join(folderPath, '.nexavault-folder-info.json');
      const b = path.join(folderPath, '.nexavault-info.json');
      const candidate = fs.existsSync(a) ? a : (fs.existsSync(b) ? b : '');
      if (!candidate) return null;
      const raw = fs.readFileSync(candidate, 'utf8');
      return safeJsonParse(raw);
    } catch (_) {
      return null;
    }
  }

  _clearDocumentSyncState({ folderPath = '', docId = '', filePath = '' } = {}) {
    try {
      const removedById = folderPath && docId
        ? DocumentSyncStateStore.removeDocumentEntry(folderPath, docId)
        : null;

      if (removedById) return removedById;

      if (filePath) {
        return DocumentSyncStateStore.removeDocumentEntryByPath(filePath);
      }
    } catch (_) {
      // Ignore manifest cleanup failures so delete handling can continue.
    }

    return null;
  }

  _findFolderPathById(folderId, companyId) {
    if (!folderId || !this.fileSystemManager) return '';

    const found = this.fileSystemManager.findTargetFolderPath(folderId);
    if (!found) return '';

    // Extra safety: if companyId provided, verify it matches metadata.
    if (companyId !== undefined && companyId !== null) {
      const meta = this._readFolderMetadata(found);
      if (meta && meta.companyId !== undefined && meta.companyId !== null) {
        if (String(meta.companyId) !== String(companyId)) return '';
      }
    }

    return found;
  }

  async _handleFolderDeleted(payload) {
    try {
      const folderId = payload?.id;
      const companyId = payload?.companyId;
      if (!folderId) return;

      // UI banner (tree refresh)
      const folderName = payload?.name || payload?.folderName || '';
      this._sendUiNotification(
        folderName
          ? `Folder deleted on server: ${folderName}. Click Refresh to update.`
          : 'Folder deleted on server. Click Refresh to update.',
        { action: 'deleted', type: 'folder', id: folderId, companyId }
      );

      const folderPath = this._findFolderPathById(folderId, companyId);
      if (!folderPath) return;
      if (!this._isSafeInsideLocalSyncDir(folderPath)) return;

      try {
        fs.rmSync(folderPath, { recursive: true, force: true });
        console.log('🗑️ Folder deleted locally:', folderPath);
      } catch (err) {
        console.warn('⚠️ Folder delete failed, will retry:', err?.message || err);
        this.retryQueue.set(folderPath, { op: 'rm', type: 'folder', attempts: 0 });
      }
    } catch (err) {
      console.warn('⚠️ NotificationWatcher folderDeleted handler failed:', err?.message || err);
    }
  }

  async _handleFolderRenamed(payload) {
    try {
      const folderId = payload?.id;
      const companyId = payload?.companyId;
      const newName = payload?.newName;
      if (!folderId || !newName) return;

      // UI banner (tree refresh)
      const oldName = payload?.oldName || '';
      this._sendUiNotification(
        oldName
          ? `Folder renamed on server: ${oldName} → ${newName}. Click Refresh to update.`
          : `Folder renamed on server: ${newName}. Click Refresh to update.`,
        { action: 'renamed', type: 'folder', id: folderId, companyId, oldName, newName }
      );

      const folderPath = this._findFolderPathById(folderId, companyId);
      if (!folderPath) return;
      if (!this._isSafeInsideLocalSyncDir(folderPath)) return;

      const parentDir = path.dirname(folderPath);
      const desired = sanitizeFileOrFolderName(newName);
      if (!desired) return;

      let target = path.join(parentDir, desired);

      // Avoid collisions.
      if (fs.existsSync(target)) {
        let i = 1;
        while (fs.existsSync(`${target} (${i})`)) i++;
        target = `${target} (${i})`;
      }

      try {
        fs.renameSync(folderPath, target);
        console.log('✏️ Folder renamed locally:', folderPath, '=>', target);
      } catch (err) {
        console.warn('⚠️ Folder rename failed, will retry:', err?.message || err);
        this.retryQueue.set(target, { op: 'rename', type: 'folder', from: folderPath, to: target, attempts: 0 });
      }
    } catch (err) {
      console.warn('⚠️ NotificationWatcher folderRenamed handler failed:', err?.message || err);
    }
  }

  async _handleDocumentDeleted(payload) {
    try {
      const folderId = payload?.folderId;
      const docId = payload?.id;
      const name = payload?.name;
      const companyId = payload?.companyId;
      if (!folderId || !name) return;

      // UI banner (tree refresh)
      this._sendUiNotification(
        `Document deleted on Vault: ${name}. Click Refresh to update.`,
        { action: 'deleted', type: 'file', folderId, name, companyId, id: payload?.id }
      );

      const folderPath = this._findFolderPathById(folderId, companyId);
      if (!folderPath) return;
      if (!this._isSafeInsideLocalSyncDir(folderPath)) return;

      const safeName = sanitizeFileOrFolderName(name);
      if (!safeName) return;
      const filePath = path.join(folderPath, safeName);
      if (!this._isSafeInsideLocalSyncDir(filePath)) return;

      if (this._isPathOpenInWatcher(filePath)) {
        this.retryQueue.set(filePath, {
          op: 'unlink',
          type: 'file',
          attempts: 0,
          folderPath,
          docId,
          filePath
        });
        return;
      }

      try {
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          console.log('🗑️ Document deleted locally:', filePath);
        }

        this._clearDocumentSyncState({ folderPath, docId, filePath });
      } catch (err) {
        console.warn('⚠️ Document delete failed, will retry:', err?.message || err);
        this.retryQueue.set(filePath, {
          op: 'unlink',
          type: 'file',
          attempts: 0,
          folderPath,
          docId,
          filePath
        });
      }
    } catch (err) {
      console.warn('⚠️ NotificationWatcher documentDeleted handler failed:', err?.message || err);
    }
  }

  async _handleDocumentRenamed(payload) {
    try {
      const folderId = payload?.folderId;
      const companyId = payload?.companyId;
      const oldName = payload?.oldName;
      const newName = payload?.newName;
      if (!folderId || !oldName || !newName) return;

      // UI banner (tree refresh)
      this._sendUiNotification(
        `Document renamed on Vault: ${oldName} → ${newName}. Click Refresh to update.`,
        { action: 'renamed', type: 'file', folderId, companyId, oldName, newName, id: payload?.id }
      );

      const folderPath = this._findFolderPathById(folderId, companyId);
      if (!folderPath) return;
      if (!this._isSafeInsideLocalSyncDir(folderPath)) return;

      const from = path.join(folderPath, sanitizeFileOrFolderName(oldName));
      const to = path.join(folderPath, sanitizeFileOrFolderName(newName));

      if (!this._isSafeInsideLocalSyncDir(from) || !this._isSafeInsideLocalSyncDir(to)) return;

      // If not present locally (not yet synced), ignore.
      if (!fs.existsSync(from)) return;

      // If file is currently opened/locked, defer.
      if (this._isPathOpenInWatcher(from)) {
        this.retryQueue.set(from, { op: 'rename', type: 'file', from, to, attempts: 0 });
        return;
      }

      // Avoid overwriting existing file.
      if (fs.existsSync(to)) return;

      try {
        fs.renameSync(from, to);
        console.log('✏️ Document renamed locally:', from, '=>', to);
      } catch (err) {
        console.warn('⚠️ Document rename failed, will retry:', err?.message || err);
        this.retryQueue.set(from, { op: 'rename', type: 'file', from, to, attempts: 0 });
      }
    } catch (err) {
      console.warn('⚠️ NotificationWatcher documentRenamed handler failed:', err?.message || err);
    }
  }
}

module.exports = NotificationWatcherManager;
