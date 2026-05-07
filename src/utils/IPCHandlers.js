// IPCHandlers.js - Handles all IPC communication between main and renderer processes
const { ipcMain, dialog, app, safeStorage } = require("electron");
const fs = require("fs");
const os = require("os");
const path = require("path");
const OfflineManager = require("./OfflineManager");
const nodemailer = require('nodemailer');
const DocUpdateLogger = require('./logs/DocUpdateLogger');
const DocumentSyncStateStore = require('./DocumentSyncStateStore');

class IPCHandlers {
  constructor(syncManager, uploadManager, fileSystemManager, windowManager, fileWatcherManager, notificationWatcherManager, trayManager) {
    this.syncManager = syncManager;
    this.uploadManager = uploadManager;
    this.fileSystemManager = fileSystemManager;
    this.windowManager = windowManager;
    this.fileWatcherManager = fileWatcherManager;
    this.notificationWatcherManager = notificationWatcherManager;
    this.trayManager = trayManager;
    this.setupHandlers();
  }

  getFolderIdFromLocalMetadata(filePath) {
    const normalizedFilePath = filePath && typeof filePath === 'string' ? filePath.trim() : '';
    if (!normalizedFilePath) return '';

    const folderPath = path.dirname(normalizedFilePath);
    const metadataFiles = [
      path.join(folderPath, '.nexavault-info.json'),
      path.join(folderPath, '.nexavault-folder-info.json')
    ];

    for (const metadataFile of metadataFiles) {
      if (!fs.existsSync(metadataFile)) continue;

      try {
        const metadata = JSON.parse(fs.readFileSync(metadataFile, 'utf8'));
        const folderId = metadata?.folderId ?? metadata?.categoryId ?? metadata?.id ?? '';
        if (folderId !== undefined && folderId !== null && String(folderId).trim()) {
          return String(folderId).trim();
        }
      } catch (_) {
        // Ignore malformed metadata and continue checking the next candidate.
      }
    }

    return '';
  }

  isRetryableFailedUpload(folderPath, docId) {
    const normalizedFolderPath = folderPath && typeof folderPath === 'string' ? folderPath.trim() : '';
    const normalizedDocId = docId === undefined || docId === null ? '' : String(docId).trim();
    if (!normalizedFolderPath || !normalizedDocId) return false;

    const entry = DocumentSyncStateStore.getDocumentEntry(normalizedFolderPath, normalizedDocId) || null;
    return !!(entry && entry.statusHint === DocumentSyncStateStore.STATUS.FAILED && entry.lastFailureAt);
  }

  clearTempDir(folderName) {
    const tempDir = path.join(os.tmpdir(), folderName);
    if (!fs.existsSync(tempDir)) return { success: true, removedCount: 0, tempDir };

    let removedCount = 0;
    const entries = fs.readdirSync(tempDir);

    for (const entry of entries) {
      const entryPath = path.join(tempDir, entry);
      try {
        fs.rmSync(entryPath, { recursive: true, force: true });
        removedCount++;
      } catch (err) {
        console.warn(`⚠️ Failed to remove ${folderName} entry: ${entryPath}`, err?.message || err);
      }
    }

    return { success: true, removedCount, tempDir };
  }

  setupHandlers() {
    // ============ OFFLINE STATUS HANDLERS ============
    
    // Check current online/offline status
    ipcMain.handle("get-offline-status", async () => {
      return OfflineManager.getStatus();
    });

    // Force a connectivity check
    ipcMain.handle("check-internet-connection", async () => {
      const isOnline = await OfflineManager.checkInternetConnection();
      return { isOnline, timestamp: new Date().toISOString() };
    });

    // Renderer asks to get session data
    ipcMain.handle("get-session-data", async () => {
      return this.syncManager.getSessionData() || null;
    });

    ipcMain.handle('get-document-sync-statuses', async (_event, payload) => {
      try {
        const folderPath = payload && typeof payload.folderPath === 'string' ? payload.folderPath.trim() : '';
        const docs = Array.isArray(payload?.docs) ? payload.docs : [];
        const activeUploads = Array.isArray(payload?.activeUploads) ? payload.activeUploads : [];

        if (!folderPath) {
          return { success: true, statuses: {} };
        }

        const statuses = {};
        for (const doc of docs) {
          const docId = doc && (doc.id || doc.documentId || doc.DocumentId);
          const normalizedDocId = docId === undefined || docId === null ? '' : String(docId);
          if (!normalizedDocId) continue;

          const localFilePath = doc?.localFilePath && typeof doc.localFilePath === 'string'
            ? doc.localFilePath
            : DocumentSyncStateStore.resolveLocalFilePath(
              folderPath,
              { localFilePath: doc?.localFilePath || '', fileName: doc?.name || doc?.documentName || doc?.fileName || '' },
              doc?.name || doc?.documentName || doc?.fileName || ''
            );

          const result = DocumentSyncStateStore.computeDocumentStatus({
            folderPath,
            doc,
            localFilePath,
            activeUploads,
            persist: true
          });

          statuses[normalizedDocId] = {
            status: result.status,
            label: result.label,
            title: result.title,
            filePath: result.filePath,
            fileExists: result.fileExists
          };
        }

        return { success: true, statuses };
      } catch (err) {
        return { success: false, error: err?.message || String(err), statuses: {} };
      }
    });

    ipcMain.handle('retry-document-version-upload', async (_event, payload) => {
      try {
        const docId = payload?.docId === undefined || payload?.docId === null
          ? ''
          : String(payload.docId).trim();
        const filePath = payload?.filePath && typeof payload.filePath === 'string'
          ? payload.filePath.trim()
          : '';

        if (!docId || !filePath) {
          return { success: false, error: 'docId and filePath are required for retry upload' };
        }

        if (!fs.existsSync(filePath)) {
          return { success: false, error: 'Local file not found for retry upload' };
        }

        const stats = fs.statSync(filePath);
        if (!stats || typeof stats.isFile !== 'function' || !stats.isFile()) {
          return { success: false, error: 'Retry target is not a file' };
        }

        const folderPath = path.dirname(filePath);
        if (!this.isRetryableFailedUpload(folderPath, docId)) {
          return { success: false, error: 'Retry is only available when the document status is Failed' };
        }

        const folderId = this.getFolderIdFromLocalMetadata(filePath);
        if (!folderId) {
          return { success: false, error: 'Folder metadata not found for retry upload' };
        }

        const fileName = path.basename(filePath);
        const fileExt = path.extname(fileName).slice(1).toLowerCase();
        const allowedExts = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'pdf', 'txt', 'rtf', 'odt', 'ods', 'odp', 'csv']);
        if (!allowedExts.has(fileExt)) {
          return { success: false, error: 'Retry is supported only for tracked document types' };
        }

        const versionManager = this.fileWatcherManager?.fileVersionManager;
        if (!versionManager || typeof versionManager.handleFileVersion !== 'function') {
          return { success: false, error: 'Version manager is not available for retry upload' };
        }

        const result = await versionManager.handleFileVersion(
          filePath,
          fileName,
          folderId,
          {
            size: Number(stats.size) || 0,
            mtimeMs: Number(stats.mtimeMs) || 0,
            birthtimeMs: Number(stats.birthtimeMs) || 0
          },
          true,
          docId,
          false,
          {
            uploadSource: 'retry',
            useSessionCurrentVersion: false,
            persistSessionVersion: false,
            forceIsOverwrite: false
          }
        );

        if (result && result.success === true) {
          return { success: true, result };
        }

        return {
          success: false,
          error: result && result.error ? result.error : 'Retry upload failed',
          result
        };
      } catch (err) {
        return { success: false, error: err?.message || String(err) };
      }
    });

    // ============ EMAIL (SMTP) ============
    // Renderer passes SMTP settings (fetched from API) and mail content.
    // This keeps SMTP auth out of renderer-side node modules and avoids browser SMTP limitations.
    ipcMain.handle('email:send-smtp', async (_event, payload) => {
      try {
        const smtp = payload?.smtp || null;
        const mail = payload?.mail || null;

        const host = smtp?.host ? String(smtp.host) : '';
        const user = smtp?.userName ? String(smtp.userName) : '';
        const pass = smtp?.password ? String(smtp.password) : '';
        const port = Number(smtp?.port) || 0;
        const isEnableSSL = !!smtp?.isEnableSSL;

        const to = mail?.to ? String(mail.to) : '';
        const cc = mail?.cc ? String(mail.cc) : '';
        const bcc = mail?.bcc ? String(mail.bcc) : '';
        const subject = mail?.subject ? String(mail.subject) : '';
        const text = mail?.text ? String(mail.text) : '';
        const html = mail?.html ? String(mail.html) : undefined;

        if (!host || !user || !pass || !port) {
          return { success: false, error: 'Missing SMTP settings (host/userName/password/port)' };
        }
        if (!to || !subject || (!text && !html)) {
          return { success: false, error: 'Missing mail fields (to/subject/text|html)' };
        }

        // For port 587: use STARTTLS (secure=false, requireTLS=true)
        // For port 465: SMTPS (secure=true)
        const secure = port === 465;
        const transporter = nodemailer.createTransport({
          host,
          port,
          secure,
          requireTLS: !secure && isEnableSSL,
          auth: { user, pass }
        });

        const from = mail?.from ? String(mail.from) : user;
        const info = await transporter.sendMail({
          from,
          to,
          cc: cc || undefined,
          bcc: bcc || undefined,
          subject,
          text,
          html
        });

        return { success: true, messageId: info?.messageId || null };
      } catch (err) {
        const msg = err?.message || String(err);
        console.error('❌ email:send-smtp failed:', msg);
        return { success: false, error: msg };
      }
    });

    // ============ REMEMBER ME (PERSISTED, OS-ENCRYPTED) ============
    // Stored in main process so it persists across logout, because logout clears renderer storage.
    const rememberMeFilePath = path.join(app.getPath('userData'), 'remember-me.json');

    const isRememberMeEncryptionAvailable = () => {
      try {
        return !!safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable();
      } catch (_) {
        return false;
      }
    };

    const encryptRememberMeString = (plainText) => {
      if (!plainText) return '';
      if (!isRememberMeEncryptionAvailable()) return '';
      try {
        return safeStorage.encryptString(String(plainText)).toString('base64');
      } catch (_) {
        return '';
      }
    };

    const decryptRememberMeString = (base64CipherText) => {
      if (!base64CipherText) return '';
      if (!isRememberMeEncryptionAvailable()) return '';
      try {
        return safeStorage.decryptString(Buffer.from(String(base64CipherText), 'base64'));
      } catch (_) {
        return '';
      }
    };

    const clearRememberMeFile = () => {
      try {
        if (fs.existsSync(rememberMeFilePath)) fs.unlinkSync(rememberMeFilePath);
      } catch (_) {
        // ignore
      }
    };

    ipcMain.handle('remember-me:clear', async () => {
      clearRememberMeFile();
      return { success: true };
    });

    ipcMain.handle('remember-me:save', async (_event, payload) => {
      try {
        const remember = !!payload?.remember;
        if (!remember) {
          clearRememberMeFile();
          return { success: true, cleared: true, encryptionAvailable: isRememberMeEncryptionAvailable() };
        }

        const mode = payload?.mode || 'email';
        const identifier = payload?.identifier || '';
        const password = payload?.password || '';

        const dataToStore = {
          remember: true,
          mode,
          identifierEnc: encryptRememberMeString(identifier),
          passwordEnc: encryptRememberMeString(password),
          ts: Date.now(),
          encryptionAvailable: isRememberMeEncryptionAvailable()
        };

        // If encryption isn't available, do not store secrets.
        if (!dataToStore.encryptionAvailable) {
          dataToStore.identifierEnc = '';
          dataToStore.passwordEnc = '';
        }

        fs.writeFileSync(rememberMeFilePath, JSON.stringify(dataToStore, null, 2), 'utf8');
        return { success: true, encryptionAvailable: dataToStore.encryptionAvailable };
      } catch (err) {
        console.error('❌ remember-me:save failed:', err?.message || err);
        return { success: false, error: err?.message || String(err), encryptionAvailable: isRememberMeEncryptionAvailable() };
      }
    });

    ipcMain.handle('remember-me:load', async () => {
      try {
        if (!fs.existsSync(rememberMeFilePath)) {
          return { success: true, found: false, encryptionAvailable: isRememberMeEncryptionAvailable() };
        }

        const raw = fs.readFileSync(rememberMeFilePath, 'utf8');
        const parsed = JSON.parse(raw);

        if (!parsed || parsed.remember !== true) {
          return { success: true, found: false, encryptionAvailable: isRememberMeEncryptionAvailable() };
        }

        const mode = parsed.mode || 'email';
        const identifier = decryptRememberMeString(parsed.identifierEnc);
        const password = decryptRememberMeString(parsed.passwordEnc);

        return {
          success: true,
          found: true,
          encryptionAvailable: isRememberMeEncryptionAvailable(),
          data: { remember: true, mode, identifier, password }
        };
      } catch (err) {
        console.error('❌ remember-me:load failed:', err?.message || err);
        return { success: false, error: err?.message || String(err), encryptionAvailable: isRememberMeEncryptionAvailable() };
      }
    });

    // Renderer invokes general sync-folders (invoke style) — create folders from payload
    ipcMain.handle("sync-folders", async (event, allFolders, currentCompanyName, companyId) => {
      return await this.syncManager.createFoldersFromPayload(allFolders, currentCompanyName, companyId);
    });

    // Renderer sends set-sync-folder (send style)
    ipcMain.on("set-sync-folder", async (event, payload) => {
      try {
        if (!payload) {
          console.warn("⚠️ set-sync-folder called with no payload");
          return;
        }

        // If payload is an object with folders => create local folders
        if (payload.folders && Array.isArray(payload.folders)) {
          const companyName = payload.companyName;
          
          // Validate company name - reject if missing to prevent UnknownCompany folder creation
          if (!companyName || companyName.trim() === '') {
            console.error('❌ set-sync-folder: Company name is required but missing!');
            console.error('   This usually happens when folder operations execute without proper session context.');
            console.error('   Rejecting operation to prevent UnknownCompany folder creation.');
            return { success: false, error: 'Company name is required for folder sync operations' };
          }
          
          const companyId = payload.companyId != null && payload.companyId !== '' ? String(payload.companyId) : '';
          const safeCompany = `${companyName}_${companyId}`.replace(/[<>:"/\\|?*]/g, '_');
          const baseDir = path.join(this.fileSystemManager.getLocalSyncDir(), safeCompany);
          
          if (!fs.existsSync(baseDir)) {
            fs.mkdirSync(baseDir, { recursive: true });
          }

          this.fileSystemManager.createTreeStructure(payload.folders, baseDir, companyName, companyId);
          console.log(`✅ Folder sync completed for ${payload.folders.length} folders at ${baseDir}`);
          return;
        }

        // Otherwise if payload looks like a folderId, set currentSyncFolderId
        if (typeof payload === "string" || typeof payload === "number") {
          this.syncManager.setCurrentSyncFolderId(payload);
          console.log("📁 currentSyncFolderId set to:", payload);
          
          // Update tray menu to reflect the change
          if (this.trayManager) {
            this.trayManager.refresh();
          }
          
          // optionally start sync
          this.syncManager.tryStartSync();
          return;
        }

        console.warn("⚠️ set-sync-folder received unrecognized payload shape:", payload);
      } catch (err) {
        console.error("❌ Error during set-sync-folder handler:", err?.message || err);
      }
    });

    // Renderer invokes sync-documents (invoke style) — download documents for a specific folder
    ipcMain.handle("sync-documents", async (event, syncData) => {
      return await this.syncManager.syncDocuments(syncData);
    });

    const performLogout = async () => {
      console.log("🚪 Logout request received");

      // If the app is currently serving an Outlook attach session, cancel that
      // session on logout so the add-in can stop waiting and the next login is normal mode.
      try {
        if (global.outlookMode) {
          const outputFile = typeof global.outlookOutputFile === 'string' ? global.outlookOutputFile : '';
          const resultAlreadyWritten = !!global.outlookResultWritten;

          if (outputFile && !resultAlreadyWritten) {
            const cancelPayload = {
              files: [],
              count: 0,
              cancelled: true,
              reason: 'logout',
              timestamp: Date.now()
            };
            fs.writeFileSync(outputFile, JSON.stringify(cancelPayload, null, 2), 'utf8');
            global.outlookResultWritten = true;
            console.log('📨 Outlook attach session cancelled during logout');
          }

          global.outlookMode = false;
          global.outlookOutputFile = '';
          global.outlookEmailSubject = '';
          global.outlookAttachedFiles = [];
          global.outlookResultWritten = false;
        }
      } catch (outlookErr) {
        console.warn('⚠️ Failed to reset Outlook mode during logout:', outlookErr?.message || outlookErr);
      }

      // Clear session data and stop watchers
      this.syncManager.clearSessionData();
      this.fileWatcherManager.stopFileWatcher();
      try {
        if (this.notificationWatcherManager && typeof this.notificationWatcherManager.stop === 'function') {
          await this.notificationWatcherManager.stop();
        }
      } catch (e) {
        console.warn('⚠️ Failed to stop NotificationWatcherManager during logout:', e?.message || e);
      }
      this.uploadManager.clearQueue();

      // Redirect to login page
      if (!this.windowManager.isWindowDestroyed()) {
        console.log("🔄 Clearing renderer data and redirecting to login");

        try {
          await this.windowManager.clearStorageData();
          console.log("🗑️ Cleared all storage data");
        } catch (err) {
          console.warn("⚠️ Error clearing storage:", err.message);
        }

        // Force navigation to login page
        await this.windowManager.loadFile(this.windowManager.getLoginPath());
        console.log("✅ Redirected to login page");

        // Show the window if it was hidden
        this.windowManager.showWindow();
        try { this.windowManager.getMainWindow()?.focus(); } catch (_) { }
      }

      // Update tray menu to reflect logout state
      if (this.trayManager) {
        this.trayManager.refresh();
      }

      console.log("✅ Logout completed successfully");
      return { success: true };
    };

    // Handle logout request from renderer (fire-and-forget)
    ipcMain.on("logout", async () => {
      try {
        await performLogout();
      } catch (err) {
        console.error("❌ Logout error:", err?.message || err);

        // Fallback: force reload login page even if there was an error
        try {
          if (!this.windowManager.isWindowDestroyed()) {
            await this.windowManager.loadFile(this.windowManager.getLoginPath());
            this.windowManager.showWindow();
          }
        } catch (fallbackErr) {
          console.error("❌ Fallback login redirect failed:", fallbackErr.message);
        }
      }
    });

    // Handle logout request from renderer (invoke/await style)
    ipcMain.handle("logout-perform", async () => {
      try {
        return await performLogout();
      } catch (err) {
        console.error("❌ Logout-perform error:", err?.message || err);
        return { success: false, error: err?.message || String(err) };
      }
    });

    // login-success: cache session and navigate quickly to Explorer.
    // Any heavy post-login work is done in the background to avoid UI delay.
    ipcMain.on("login-success", async (event, sessionData) => {
      try {
        console.log("✅ login-success received in main");
        this.syncManager.setSessionData(sessionData);
        // ── Outlook popup login ────────────────────────────────────────────
        // If login-success was sent from a popup window (not the main window),
        // load explorer.html?outlookPopup=1 in THAT window instead of
        // navigating the main window.  The normal flow below is skipped.
        try {
          const { BrowserWindow } = require('electron');
          const { pathToFileURL } = require('url');
          const path = require('path');
          const senderWindow = BrowserWindow.fromWebContents(event.sender);
          const mainWindow = this.windowManager.getMainWindow();
          const isPopupLogin = senderWindow && mainWindow &&
            !senderWindow.isDestroyed() && !mainWindow.isDestroyed() &&
            senderWindow.id !== mainWindow.id;
          if (isPopupLogin) {
            console.log('[Outlook] Popup login-success — loading explorer in popup window');
            const explorerHtml = path.join(__dirname, '..', 'explorer', 'explorer.html');
            const explorerUrl = pathToFileURL(explorerHtml);
            explorerUrl.searchParams.set('outlookPopup', '1');
            // Restore email subject from the popup's stored window title or URL
            try {
              const currentUrl = senderWindow.webContents.getURL();
              const currentParams = new URL(currentUrl).searchParams;
              const sub = currentParams.get('outlookEmailSubject');
              if (sub) explorerUrl.searchParams.set('outlookEmailSubject', sub);
            } catch (_) {}
            senderWindow.loadURL(explorerUrl.toString());
            senderWindow.webContents.once('did-finish-load', () => {
              try { senderWindow.webContents.send('session-data', sessionData); } catch (_) {}
            });
            // Still run background tasks (file watcher, sync, etc.)
            if (this.trayManager) { try { this.trayManager.refresh(); } catch (_) {} }
            setImmediate(async () => {
              try { this.uploadManager.loadUploadQueue(); } catch (_) {}
              try { await this.fileSystemManager.createUserMyFolderStructureFromSession(sessionData); } catch (_) {}
              try { this.fileWatcherManager.startFileWatcher(); } catch (_) {}
            });
            return; // skip normal main-window navigation below
          }
        } catch (_) {}
        // ─────────────────────────────────────────────────────────────────
        try {
          const folders = ['OIS_Outlook_Attach', 'OIS_Sync_View'];
          let totalRemoved = 0;

          folders.forEach(folder => {
            const result = this.clearTempDir(folder);
            totalRemoved += result.removedCount;
          });

          if (totalRemoved > 0) {
            console.log(`🧹 Cleared ${totalRemoved} temp files from all folders`);
          }

        } catch (err) {
          console.warn('⚠️ Cleanup failed:', err?.message || err);
        }

        // Update tray menu to reflect login state
        if (this.trayManager) {
          this.trayManager.refresh();
        }

        // Navigate to Explorer ASAP
        if (!this.windowManager.isWindowDestroyed()) {
          this.windowManager.loadFile(this.windowManager.getExplorerPath());
          this.windowManager.getMainWindow().webContents.once("did-finish-load", () => {
            this.windowManager.sendToRenderer("session-data", sessionData);
            console.log("📡 Session data sent to renderer");
          });
        }

        // Heavy tasks in background (do not block navigation)
        setImmediate(async () => {
          try {
            // Load upload queue from previous session
            this.uploadManager.loadUploadQueue();

            // Create folder structure from server data (if token & companies present)
            await this.fileSystemManager.createUserMyFolderStructureFromSession(sessionData);

            // Start file watcher for auto-upload
            DocUpdateLogger.logStep(null, 'WATCHER INIT', 'ok',
              `[IPCHandlers] Requesting file watcher start — watchDir: ${this.fileWatcherManager.localSyncDir || '(unknown)'}`);

            this.fileWatcherManager.startFileWatcher();

            // Immediate status check — catches any synchronous startup failure
            (() => {
              try {
                const s = this.fileWatcherManager.getWatcherStatus();
                if (s.error) {
                  console.error(`❌ [IPCHandlers] File watcher startup error: ${s.error}`);
                  DocUpdateLogger.logStep(null, 'WATCHER FAIL', 'fail',
                    `[IPCHandlers] Watcher reported an error immediately after start: ${s.error}`);
                } else {
                  console.log(`📡 [IPCHandlers] File watcher started — waiting for ready event (watchDir: ${s.watchDir})`);
                  DocUpdateLogger.logStep(null, 'WATCHER STARTING', 'ok',
                    `[IPCHandlers] Watcher initializing — watchDir: ${s.watchDir}`);
                }
              } catch (e) {
                console.warn(`⚠️ [IPCHandlers] Could not read watcher status after start: ${e?.message || e}`);
                DocUpdateLogger.logError('WATCHER-STATUS-CHECK', e, { step: 'immediate-post-start' });
              }
            })();

            // Deferred check — confirms whether the watcher became fully ready
            setTimeout(() => {
              try {
                const s = this.fileWatcherManager.getWatcherStatus();
                if (s.running && s.ready) {
                  console.log(`✅ [IPCHandlers] File watcher confirmed ACTIVE (watchDir: ${s.watchDir})`);
                  DocUpdateLogger.logStep(null, 'WATCHER CONFIRMED', 'ok',
                    `[IPCHandlers] Watcher confirmed active — watchDir: ${s.watchDir}, openFiles: ${s.openFileCount}`);
                } else if (s.error) {
                  console.error(`❌ [IPCHandlers] File watcher FAILED after 5 s — error: ${s.error}`);
                  DocUpdateLogger.logStep(null, 'WATCHER FAILED', 'fail',
                    `[IPCHandlers] Watcher NOT running after 5 s — error: ${s.error}`);
                } else {
                  console.warn(`⚠️ [IPCHandlers] File watcher not yet ready after 5 s (watchDir: ${s.watchDir})`);
                  DocUpdateLogger.logStep(null, 'WATCHER PENDING', 'warn',
                    `[IPCHandlers] Watcher not yet ready after 5 s — watchDir: ${s.watchDir}`);
                }
              } catch (e) {
                console.warn(`⚠️ [IPCHandlers] Deferred watcher status check failed: ${e?.message || e}`);
                DocUpdateLogger.logError('WATCHER-STATUS-CHECK', e, { step: 'deferred-5s' });
              }
            }, 5000);

            // Start SignalR notifications watcher for server-side changes (delete/rename)
            try {
              if (this.notificationWatcherManager && typeof this.notificationWatcherManager.start === 'function') {
                await this.notificationWatcherManager.start(sessionData);
                // Optional debug status
                try {
                  const v = String(process?.env?.OIS_SYNC_SIGNALR_DEBUG || '').trim().toLowerCase();
                  const debug = v === '1' || v === 'true' || v === 'yes' || v === 'on';
                  if (debug && typeof this.notificationWatcherManager.getStatus === 'function') {
                    const st = this.notificationWatcherManager.getStatus();
                    console.log('📡 IPCHandlers: NotificationWatcherManager status =', st);
                  }
                } catch (_) {}
              }
            } catch (err) {
              console.warn('⚠️ NotificationWatcherManager failed to start:', err?.message || err);
            }

            // Try to start sync after small delay (after explorer is already shown)
            setTimeout(() => {
              try { this.syncManager.tryStartSync(); } catch (_) { }
            }, 1000);

            // Process any queued uploads from when app was offline
            setTimeout(async () => {
              try { await this.uploadManager.processUploadQueue(); } catch (_) { }
            }, 3000);
          } catch (err) {
            console.error("❌ Post-login background work failed:", err?.message || err);
          }
        });
      } catch (err) {
        console.error("❌ login-success handler error:", err?.message || err);
      }
    });

    // Allow renderer to ask main to open an external URL (used by Open Web button)
    ipcMain.handle('open-external', async (event, url) => {
      try {
        const { shell } = require('electron');
        if (!url) return { success: false, error: 'No URL provided' };
        await shell.openExternal(url);
        return { success: true };
      } catch (err) {
        console.error('❌ open-external failed:', err?.message || err);
        return { success: false, error: err?.message || String(err) };
      }
    });

    // Find if a folder exists locally by folder ID
    ipcMain.handle('find-folder-locally', async (event, folderId) => {
      try {
        if (!folderId) {
          console.warn('⚠️ find-folder-locally called with no folderId');
          return null;
        }
        
        console.log(`🔍 Searching for folder ID: ${folderId}`);
        const folderPath = this.fileSystemManager.findTargetFolderPath(folderId);
        
        if (folderPath) {
          console.log(`✅ Found folder locally: ${folderPath}`);
          return folderPath;
        } else {
          console.log(`❌ Folder ID ${folderId} not found locally`);
          return null;
        }
      } catch (err) {
        console.error('❌ find-folder-locally error:', err?.message || err);
        return null;
      }
    });

    // Sync a single folder to local by creating its structure
    // Uses dynamic hierarchy path building (same as login process)
    ipcMain.handle('sync-single-folder', async (event, folder, companyName, companyId, folderHierarchy) => {
      try {
        const resolvedFolderId = folder?.id ?? folder?.categoryId;
        if (!folder || resolvedFolderId == null || resolvedFolderId === '') {
          return { success: false, error: 'Folder object or ID is invalid' };
        }

        // Use provided company info or fallback
        const finalCompanyName = companyName || 'Company';
        const finalCompanyId = companyId || '';
        
        const folderName = folder.name || folder.categoryName || `Folder_${resolvedFolderId}`;
        console.log(`📁 Syncing folder "${folderName}" with hierarchy: ${folderHierarchy}`);
        
        // Create safe company prefix: "CompanyName_CompanyId"
        const safeCompany = `${finalCompanyName}_${finalCompanyId}`.replace(/[<>:"/\\|?*]/g, '_');
        
        // Build complete path: OIS Sync/Company_ID/Path/To/Folder
        const baseDir = path.join(this.fileSystemManager.getLocalSyncDir(), safeCompany);
        
        // Replace breadcrumb separators with actual path separators to build dynamic hierarchy
        const hierarchyPath = folderHierarchy.replace(/ › /g, path.sep);
        const fullFolderPath = path.join(baseDir, hierarchyPath);

        console.log(`📁 Full folder path: ${fullFolderPath}`);

        // Create the entire folder hierarchy dynamically
        if (!fs.existsSync(fullFolderPath)) {
          fs.mkdirSync(fullFolderPath, { recursive: true });
          console.log(`📁 Created dynamic folder hierarchy: ${fullFolderPath}`);
        }

        // Write metadata file for the folder to identify it later
        const metadata = {
          folderId: resolvedFolderId,
          folderName: folderName,
          companyId: finalCompanyId,
          hierarchyPath: folderHierarchy,
          createdAt: new Date().toISOString(),
        };
        
        try {
          fs.writeFileSync(
            path.join(fullFolderPath, ".nexavault-folder-info.json"),
            JSON.stringify(metadata, null, 2)
          );
          console.log(`📝 Metadata written for folder "${folderName}"`);
        } catch (metaErr) {
          console.warn(`⚠️ Failed to write metadata: ${metaErr.message}`);
        }

        // Return the created folder path
        console.log(`✅ Folder "${folderName}" synced to: ${fullFolderPath}`);
        return { success: true, path: fullFolderPath };
      } catch (err) {
        console.error('❌ sync-single-folder error:', err?.message || err);
        return { success: false, error: err?.message || String(err) };
      }
    });

    // Handle folder/file selection dialog for upload modal
    ipcMain.handle('select-path', async (event, mode) => {
      try {
        console.log(`📂 select-path called with mode: ${mode}`);
        
        // Configure dialog options based on mode
        const dialogOptions = {
          title: mode === 'FOLDERS_ONLY' ? 'Select Folder' : 'Select Files or Folders',
          properties: []
        };

        if (mode === 'FOLDERS_ONLY') {
          // Allow selecting multiple folders for bulk upload/scan scenarios.
          dialogOptions.properties = ['openDirectory', 'multiSelections'];
        } else {
          // Default to files and folders
          dialogOptions.properties = ['openFile', 'openDirectory', 'multiSelections'];
        }

        // Show dialog and return result
        const result = await dialog.showOpenDialog(dialogOptions);
        
        if (result.canceled) {
          console.log('📂 Selection cancelled');
          return { canceled: true, filePaths: [] };
        }

        console.log(`✅ Selected paths:`, result.filePaths);
        return { canceled: false, filePaths: result.filePaths };
      } catch (err) {
        console.error('❌ select-path error:', err?.message || err);
        return { canceled: true, filePaths: [], error: err?.message || String(err) };
      }
    });

    ipcMain.handle('get-watcher-status', async () => {
      return this.fileWatcherManager.getWatcherStatus();
    });
  }
}

module.exports = IPCHandlers;