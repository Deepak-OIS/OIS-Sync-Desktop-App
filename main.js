// main.js - Main entry point for DMS Desktop Client
const { app, ipcMain,Menu, BrowserWindow } = require("electron");

if (typeof app.setName === 'function') {
  app.setName('OIS Sync');
}

// Import utility classes
const WindowManager = require("./src/utils/WindowManager");
const TrayManager = require("./src/utils/TrayManager");
const FileSystemManager = require("./src/utils/FileSystemManager");
const UploadManager = require("./src/utils/UploadManager");
const FileWatcherManager = require("./src/utils/FileWatcherManager");
const NotificationWatcherManager = require("./src/utils/NotificationWatcherManager");
const SyncManager = require("./src/utils/SyncManager");
const IPCHandlers = require("./src/utils/IPCHandlers");
const SystemHelpers = require("./src/utils/SystemHelpers");
const OfflineManager = require("./src/utils/OfflineManager");
// --- Zip Helper ---
const ZipHelper = require('./src/utils/ZipHelper');
const os = require('os');
const crypto = require('crypto');

/* -------------------------------------------------------------------------- */
/*                    🔹 OUTLOOK INVOKE — CLI ARG PARSING                     */
/* -------------------------------------------------------------------------- */

/**
 * Parse --outlook-invoke, --output-file and --email-subject from argv.
 * Supports both  --key=value  and  --key value  styles.
 */
function parseOutlookArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const result = { isOutlookMode: false, outputFile: '', emailSubject: '' };

  const normalizeKey = (raw) => String(raw || '')
    .replace(/^--?/, '')
    .replace(/^\//, '')
    .trim()
    .toLowerCase()
    .replace(/[_\-\s]/g, '');

  const stripQuotes = (value) => String(value || '').trim().replace(/^"|"$/g, '');

  const assignKnownKey = (key, value) => {
    const k = normalizeKey(key);
    const v = stripQuotes(value);
    if (!k) return false;

    if (k === 'outlookinvoke') {
      result.isOutlookMode = true;
      return true;
    }

    if (k === 'outputfile') {
      result.outputFile = v;
      return true;
    }

    if (k === 'emailsubject') {
      result.emailSubject = v;
      return true;
    }

    return false;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i] || '');

    // Support URL/protocol style payloads where params are encoded in one arg.
    try {
      const protoIdx = arg.indexOf('://');
      const queryIdx = arg.indexOf('?');
      if (protoIdx > -1 && queryIdx > -1) {
        result.isOutlookMode = true;
        const qs = new URLSearchParams(arg.slice(queryIdx + 1));
        const outFile = qs.get('output-file') || qs.get('outputFile') || qs.get('output_file');
        const subject = qs.get('email-subject') || qs.get('emailSubject') || qs.get('email_subject');
        if (outFile && !result.outputFile) result.outputFile = stripQuotes(decodeURIComponent(outFile));
        if (subject && !result.emailSubject) result.emailSubject = stripQuotes(decodeURIComponent(subject));
      }
    } catch (_) { }

    // Support --key=value, /key=value, --key value, /key value, and flags.
    if (arg.startsWith('--') || arg.startsWith('/')) {
      const eqIndex = arg.indexOf('=');
      if (eqIndex > -1) {
        const rawKey = arg.slice(0, eqIndex);
        const rawValue = arg.slice(eqIndex + 1);
        assignKnownKey(rawKey, rawValue);
      } else {
        const consumedAsFlag = assignKnownKey(arg, '');
        if (!consumedAsFlag && args[i + 1] && !String(args[i + 1]).startsWith('--') && !String(args[i + 1]).startsWith('/')) {
          if (assignKnownKey(arg, args[i + 1])) {
            i += 1;
          }
        }
      }
    }
  }

  if (result.outputFile) {
    try {
      result.outputFile = require('path').normalize(result.outputFile);
    } catch (_) { }
  }

  return result;
}

function applyOutlookArgs(parsedArgs, source = 'startup') {
  const parsed = parsedArgs || { isOutlookMode: false, outputFile: '', emailSubject: '' };
  if (!parsed.isOutlookMode) {
    if (source === 'startup') {
      global.outlookMode = false;
    }
    return;
  }

  global.outlookMode = true;
  global.outlookOutputFile = parsed.outputFile || '';
  global.outlookEmailSubject = parsed.emailSubject || '';
  global.outlookAttachedFiles = []; // fresh list for each invoke session
  global.outlookResultWritten = false;

  console.log(
    `[Outlook] Attach mode applied from ${source}. Output file:`,
    global.outlookOutputFile,
    'Subject:',
    global.outlookEmailSubject || '(none)'
  );
}

function focusExistingMainWindow() {
  const candidate =
    (windowManager && typeof windowManager.getMainWindow === 'function' && windowManager.getMainWindow()) ||
    BrowserWindow.getAllWindows()[0];
  if (!candidate || candidate.isDestroyed()) return null;

  try {
    if (candidate.isMinimized()) candidate.restore();
    candidate.show();
    candidate.focus();
  } catch (_) { }
  return candidate;
}

// Parse immediately so globals are set before app.whenReady fires
const _outlookArgs = parseOutlookArgs(process.argv);
applyOutlookArgs(_outlookArgs, 'startup');

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const parsed = parseOutlookArgs(argv);
    if (parsed.isOutlookMode && !parsed.outputFile) {
      console.warn('[Outlook] second-instance invoke missing output file. argv:', argv);
    }

    if (parsed.isOutlookMode) {
      // Open a dedicated popup window in Outlook mode.
      // The existing main window remains in normal mode.
      createOutlookPopupWindow(parsed);
    } else {
      // Non-Outlook second instance: just focus the existing window.
      focusExistingMainWindow();
    }
  });
}

/** Write the outlook result JSON file. Safe to call multiple times (idempotent). */
function writeOutlookResultFile() {
  if (!global.outlookMode || !global.outlookOutputFile || global.outlookResultWritten) return;
  try {
    const files = Array.isArray(global.outlookAttachedFiles) ? global.outlookAttachedFiles : [];
    const result = {
      files,
      count: files.length,
      timestamp: Date.now()
    };
    const fsSync = require('fs');
    fsSync.writeFileSync(global.outlookOutputFile, JSON.stringify(result, null, 2), 'utf8');
    global.outlookResultWritten = true;
    console.log('[Outlook] Result file written:', global.outlookOutputFile, '— files:', result.count);
  } catch (err) {
    console.error('[Outlook] Failed to write result file:', err.message);
  }
}

function writeOutlookCancelledResultFile(reason = 'cancelled') {
  if (!global.outlookMode || !global.outlookOutputFile || global.outlookResultWritten) return;
  try {
    const result = {
      files: [],
      count: 0,
      cancelled: true,
      reason,
      timestamp: Date.now()
    };
    const fsSync = require('fs');
    fsSync.writeFileSync(global.outlookOutputFile, JSON.stringify(result, null, 2), 'utf8');
    global.outlookResultWritten = true;
    console.log('[Outlook] Cancel result file written:', global.outlookOutputFile, 'reason:', reason);
  } catch (err) {
    console.error('[Outlook] Failed to write cancel result file:', err.message);
  }
}

function clearOutlookModeState() {
  global.outlookMode = false;
  global.outlookOutputFile = '';
  global.outlookEmailSubject = '';
  global.outlookAttachedFiles = [];
  global.outlookResultWritten = false;
}

/* -------------------------------------------------------------------------- */
/*          🔹 OUTLOOK POPUP WINDOW — per-window state map                    */
/* -------------------------------------------------------------------------- */

// Maps webContents.id → { outputFile, emailSubject, attachedFiles, resultWritten }
const outlookWindowMap = new Map();

/**
 * Open a dedicated Outlook Attach Mode popup window.
 * The existing main window stays in normal mode.
 */
function createOutlookPopupWindow(outlookArgs) {
  try {
    const explorerHtml = path.join(__dirname, 'src', 'explorer', 'explorer.html');
    const explorerUrl = pathToFileURL(explorerHtml);
    explorerUrl.searchParams.set('outlookPopup', '1');
    if (outlookArgs && outlookArgs.emailSubject) {
      explorerUrl.searchParams.set('outlookEmailSubject', encodeURIComponent(outlookArgs.emailSubject));
    }

    const popup = new BrowserWindow({
      width: 1200,
      height: 820,
      minWidth: 900,
      minHeight: 600,
      title: 'OIS Sync – Attach to Email',
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        nodeIntegration: true,
        contextIsolation: false,
        webSecurity: false,
        sandbox: false
      }
    });

    const winState = {
      outputFile: (outlookArgs && outlookArgs.outputFile) || '',
      emailSubject: (outlookArgs && outlookArgs.emailSubject) || '',
      attachedFiles: [],
      resultWritten: false
    };
    const popupWcId = popup.webContents.id;   // capture before 'closed' fires
    outlookWindowMap.set(popupWcId, winState);

    popup.once('ready-to-show', () => {
      try { popup.show(); popup.focus(); } catch (_) {}
    });

    popup.on('closed', () => {
      const state = outlookWindowMap.get(popupWcId);
      if (state && !state.resultWritten && state.outputFile) {
        try {
          const result = { files: [], count: 0, cancelled: true, reason: 'window-closed', timestamp: Date.now() };
          fs.writeFileSync(state.outputFile, JSON.stringify(result, null, 2), 'utf8');
        } catch (_) {}
      }
      outlookWindowMap.delete(popupWcId);
    });

    popup.loadURL(explorerUrl.toString());
    console.log('[Outlook] Popup window created for Outlook attach mode.');
    return popup;
  } catch (err) {
    console.error('[Outlook] Failed to create popup window:', err);
    return null;
  }
}

function notifyRendererOutlookMode(payload = {}) {
  try {
    const mainWindow = focusExistingMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('outlook-invoke', payload);
    }
  } catch (_) { }
}

// Safety net: write result file even if user closes the window directly
app.on('before-quit', () => {
  writeOutlookResultFile();
});

// IPC: Zip a folder and save to Downloads
ipcMain.handle('zip-and-download-folder', async (_event, folderAbsPath, folderName, allowedFolderIds) => {
  try {
    if (!folderAbsPath || !fs.existsSync(folderAbsPath)) {
      return { success: false, error: 'Folder does not exist' };
    }
    // Get Downloads path
    const downloadsPath = app.getPath('downloads');
    // Ensure unique zip name
    let baseName = folderName || path.basename(folderAbsPath);
    let zipName = baseName + '.zip';
    let zipPath = path.join(downloadsPath, zipName);
    let i = 1;
    while (fs.existsSync(zipPath)) {
      zipName = `${baseName} (${i++}).zip`;
      zipPath = path.join(downloadsPath, zipName);
    }
    await ZipHelper.zipFolder(folderAbsPath, zipPath, allowedFolderIds);
    return { success: true, zipPath };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Initialize managers
let windowManager;
let trayManager;
let fileSystemManager;
let uploadManager;
let fileWatcherManager;
let notificationWatcherManager;
let syncManager;
let ipcHandlers;

const path = require('path');
const { pathToFileURL } = require('url');
const fs = require('fs');
const apiBase = require(path.join(__dirname, 'src', 'config', 'apiBase'));
const config = require(path.join(__dirname, 'src', 'config', 'config'));
const DocumentSyncStateStore = require(path.join(__dirname, 'src', 'utils', 'DocumentSyncStateStore'));

let fileOpenFailureLogFilePath = null;
let migrationLogManager = null;

const FILE_OPEN_LOG_DIR_NAME = 'dms-file-open-logs';

function resolveFileOpenFailureLogFilePath() {
  if (fileOpenFailureLogFilePath) return fileOpenFailureLogFilePath;

  try {
    if (!migrationLogManager) {
      migrationLogManager = require(path.join(__dirname, 'src', 'utils', 'logs', 'migrationLogManager'));
    }
    const res = migrationLogManager && typeof migrationLogManager.getMigrationLogs === 'function'
      ? migrationLogManager.getMigrationLogs({ dirName: FILE_OPEN_LOG_DIR_NAME })
      : null;
    if (res && res.success && res.logsDir) {
      fileOpenFailureLogFilePath = path.join(res.logsDir, 'file-open-failures.log');
      return fileOpenFailureLogFilePath;
    }
  } catch (_) { }

  // Fallbacks
  const candidates = [];
  try { candidates.push(path.join(app.getPath('userData'), 'logs')); } catch (_) { }
  try {
    const homeDir = os.homedir && os.homedir();
    if (homeDir) candidates.push(path.join(homeDir, 'OIS Sync', 'logs'));
  } catch (_) { }
  try { candidates.push(path.join(os.tmpdir(), 'OIS Sync', 'logs')); } catch (_) { }

  for (const dir of candidates) {
    try {
      if (!dir) continue;
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, '.__oissync_write_test');
      fs.writeFileSync(probe, 'ok');
      try { fs.unlinkSync(probe); } catch (_) { }
      fileOpenFailureLogFilePath = path.join(dir, 'file-open-failures.log');
      return fileOpenFailureLogFilePath;
    } catch (_) { }
  }

  fileOpenFailureLogFilePath = path.join(os.tmpdir(), 'file-open-failures.log');
  return fileOpenFailureLogFilePath;
}

function appendFileOpenFailureLog(entry) {
  try {
    const logFilePath = resolveFileOpenFailureLogFilePath();
    fs.mkdirSync(path.dirname(logFilePath), { recursive: true });

    const payload = {
      ts: new Date().toISOString(),
      appName: (typeof app.getName === 'function') ? app.getName() : undefined,
      appVersion: (typeof app.getVersion === 'function') ? app.getVersion() : undefined,
      platform: process.platform,
      electron: process.versions && process.versions.electron,
      node: process.versions && process.versions.node,
      ...entry
    };

    fs.appendFileSync(logFilePath, JSON.stringify(payload) + '\n', 'utf8');
  } catch (_) {
    // Never let logging break app flows.
  }
}

/* -------------------------------------------------------------------------- */
/*                    Windows MAX_PATH mitigation (Excel)                     */
/* -------------------------------------------------------------------------- */

// Many Windows apps (notably Office) still fail when the *displayed* path is
// near/over 260 chars, even if the OS supports long paths. To avoid breaking
// edits/sync, we do NOT copy to temp; instead we open the same file via a
// short directory junction alias under %TEMP%.
const WIN_SHELL_OPEN_PATH_THRESHOLD = 248; // leave headroom for shell/app quirks

function isWindowsLongPathRisk(p) {
  return process.platform === 'win32' && typeof p === 'string' && p.length >= WIN_SHELL_OPEN_PATH_THRESHOLD;
}

function sha1Short(text, len = 10) {
  try {
    return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, len);
  } catch (_) {
    return String(Date.now());
  }
}

function ensureShortPathJunctionBaseDir() {
  const base = path.join(os.tmpdir(), 'DMS_Vault_ShortPath');
  try { fs.mkdirSync(base, { recursive: true }); } catch (_) { }
  return base;
}

function ensureDirJunction(targetDir) {
  if (process.platform !== 'win32') return null;
  if (!targetDir || typeof targetDir !== 'string') return null;

  const absTarget = path.resolve(targetDir);
  const base = ensureShortPathJunctionBaseDir();
  const linkDir = path.join(base, sha1Short(absTarget));

  try {
    if (fs.existsSync(linkDir)) return linkDir;
  } catch (_) { /* ignore */ }

  try {
    // 'junction' does not require admin privileges on Windows.
    fs.symlinkSync(absTarget, linkDir, 'junction');
    return linkDir;
  } catch (e) {
    // If it already exists (race) or cannot be created, just fail gracefully.
    try {
      if (fs.existsSync(linkDir)) return linkDir;
    } catch (_) { }
    return null;
  }
}

function buildShortAliasPathForFile(filePath) {
  if (process.platform !== 'win32') return null;
  if (!filePath || typeof filePath !== 'string') return null;
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const linkDir = ensureDirJunction(dir);
  if (!linkDir) return null;
  const shortPath = path.join(linkDir, base);
  try {
    return fs.existsSync(shortPath) ? shortPath : null;
  } catch (_) {
    return null;
  }
}

function buildShortAliasPathForFolder(folderPath) {
  if (process.platform !== 'win32') return null;
  if (!folderPath || typeof folderPath !== 'string') return null;
  const linkDir = ensureDirJunction(folderPath);
  if (!linkDir) return null;
  try {
    return fs.existsSync(linkDir) ? linkDir : null;
  } catch (_) {
    return null;
  }
}

function initFileOpenFailureLog() {
  try {
    const logFilePath = resolveFileOpenFailureLogFilePath();
    appendFileOpenFailureLog({ event: 'file-open-log-initialized', logFilePath });
    console.log('[FileOpenLog] file-open-failures.log at:', logFilePath);
  } catch (_) { }
}

// Keep a reference to the PDF viewer window so we can reuse it
let pdfViewerWindow = null;

// Initialize the application
function initializeApp() {
  // Initialize core managers
  windowManager = new WindowManager();
  fileSystemManager = new FileSystemManager();
  uploadManager = new UploadManager(windowManager);
  fileWatcherManager = new FileWatcherManager(
    fileSystemManager.getLocalSyncDir(),
    uploadManager
  );
  notificationWatcherManager = new NotificationWatcherManager({
    fileSystemManager,
    windowManager,
    fileWatcherManager
  });
  syncManager = new SyncManager(windowManager, fileSystemManager, fileWatcherManager);
  
  // Notify the renderer when a tracked document is closed so the UI can keep it
  // locked until the user explicitly checks it out from the Access column.
  fileWatcherManager.onFileClose = async (filePath, docId) => {
    try {
      const mainWindow = windowManager.getMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('file-closed', { docId, localFilePath: filePath });
      }
    } catch (err) {
      console.error('Error sending file-closed event:', err);
    }
  };
  
  // Initialize tray manager (depends on other managers)
  trayManager = new TrayManager(windowManager, syncManager, uploadManager);
  
  // Initialize IPC handlers (depends on all managers)
  ipcHandlers = new IPCHandlers(
    syncManager,
    uploadManager,
    fileSystemManager,
    windowManager,
    fileWatcherManager,
    notificationWatcherManager,
    trayManager
  );
  
  // Create main window and tray
  windowManager.createMainWindow();
  trayManager.createTray();
  
  // Initialize offline detection (pass mainWindow to OfflineManager)
  const mainWindow = windowManager.getMainWindow();
  if (mainWindow) {
    OfflineManager.initialize(mainWindow);
  }
  
  // Handle offline events from OfflineManager
  OfflineManager.onOffline(() => {
    const mainWindow = windowManager.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('app-went-offline', {
        message: 'Please check your network and try again.',
        timestamp: new Date().toISOString()
      });
    }
  });

  OfflineManager.onOnline(() => {
    const mainWindow = windowManager.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('app-went-online', {
        message: 'Internet connection restored.',
        timestamp: new Date().toISOString()
      });
    }
  });
  
  // Pin folder to Quick Access on Windows
  SystemHelpers.pinFolderToQuickAccess(fileSystemManager.getLocalSyncDir());
  // Set custom folder icon (logo.ico)
  try {
    const path = require('path');
    const iconPath = path.join(__dirname, 'assets', 'logo.ico');
    SystemHelpers.setFolderIcon(fileSystemManager.getLocalSyncDir(), iconPath);
  } catch (err) {
    console.warn('Could not set folder icon:', err.message);
  }
}

// ------------------------------ App lifecycle ------------------------------
// Helper function to register all global shortcuts
function registerGlobalShortcuts() {
  const { globalShortcut } = require('electron');
  
  // Unregister all shortcuts first to avoid duplicates
  globalShortcut.unregisterAll();
  
  // Reload page
  globalShortcut.register('CmdOrCtrl+R', () => {
    const mainWindow = windowManager?.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.reload();
      } catch (e) {
        console.error('Failed to reload mainWindow via shortcut:', e);
      }
    } else {
      console.warn('CmdOrCtrl+R: mainWindow not available');
    }
  });
  
  // Toggle developer tools
  globalShortcut.register('CmdOrCtrl+Shift+I', () => {
    const mainWindow = windowManager?.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.webContents.toggleDevTools();
      } catch (e) {
        console.error('Failed to toggle DevTools via shortcut:', e);
      }
    } else {
      console.warn('CmdOrCtrl+Shift+I: mainWindow not available');
    }
  });
  
  // Toggle developer tools (F12)
  globalShortcut.register('F12', () => {
    const mainWindow = windowManager?.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.webContents.toggleDevTools();
      } catch (e) {
        console.error('Failed to toggle DevTools via F12:', e);
      }
    } else {
      console.warn('F12: mainWindow not available');
    }
  });
  
  // Zoom in (Ctrl+Equal)
  // Centralized zoom handlers (use helpers so multiple accelerators can call same logic)
  const doZoomIn = () => {
    const mainWindow = windowManager?.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      const newZoom = Math.min(mainWindow.webContents.zoomFactor + 0.1, 3);
      mainWindow.webContents.zoomFactor = newZoom;
    }
  };

  const doZoomOut = () => {
    const mainWindow = windowManager?.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      const newZoom = Math.max(mainWindow.webContents.zoomFactor - 0.1, 0.5);
      mainWindow.webContents.zoomFactor = newZoom;
    }
  };

  const doZoomReset = () => {
    const mainWindow = windowManager?.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.zoomFactor = 1;
    }
  };

  // Register multiple accelerators to support different keyboard layouts/platforms
  const zoomInKeys = ['CmdOrCtrl+Equal', 'CmdOrCtrl+Shift+Equal', 'CmdOrCtrl+Plus', 'CommandOrControl+Plus'];
  zoomInKeys.forEach(k => {
    try { globalShortcut.register(k, doZoomIn); } catch (e) { /* ignore unsupported accelerator */ }
  });

  const zoomOutKeys = ['CmdOrCtrl+Minus', 'CommandOrControl+-', 'CmdOrCtrl+-'];
  zoomOutKeys.forEach(k => {
    try { globalShortcut.register(k, doZoomOut); } catch (e) { /* ignore unsupported accelerator */ }
  });

  const resetKeys = ['CmdOrCtrl+0', 'CommandOrControl+0'];
  resetKeys.forEach(k => {
    try { globalShortcut.register(k, doZoomReset); } catch (e) { /* ignore unsupported accelerator */ }
  });
}

// Re-register shortcuts when a BrowserWindow gains focus — helps when windows are recreated
app.on('browser-window-focus', () => {
  try {
    registerGlobalShortcuts();
  } catch (e) {
    console.error('Error re-registering global shortcuts on focus:', e);
  }
});


app.whenReady().then(() => {
  if (process.platform === "win32") {
    app.setAppUserModelId("com.nexavault.desktop");
  }
  initFileOpenFailureLog();
  // Hide all menus (File, Edit, Window, Help) in all modes
  Menu.setApplicationMenu(null);
  
  // Validate required base URLs before initializing the app
  try {
    const dmsBase = apiBase.getDmsBase();
    const ssoBase = apiBase.getSsoBase();
    const missing = [];
    if (!dmsBase) missing.push('DMS (DMS_SERVICE_URL or API_BASE_URL)');
    if (!ssoBase) missing.push('SSO (SSO_SERVICE_URL or API_BASE_URL)');
    if (missing.length > 0) {
      const { dialog } = require('electron');
      const envName = config.get && config.get('ENVIRONMENT') ? config.get('ENVIRONMENT') : (config.env || process.env.NODE_ENV || 'local');
      const msg = `Missing required base URL(s): ${missing.join(', ')}.\nPlease add them to env/${envName}.json or env/active.json before running. The app will now exit.`;
      try { dialog.showErrorBox('Configuration error', msg); } catch (e) { console.error(msg); }
      app.exit(1);
      return;
    }
  } catch (err) {
    console.error('Failed to validate base URLs:', err);
    // If validation code itself fails, continue with initialization so developer can see logs.
  }

  initializeApp();
  registerGlobalShortcuts();
  // Expose local sync directory to renderer via IPC
  try {
    ipcMain.handle('get-local-sync-dir', async () => {
      try {
        return fileSystemManager ? fileSystemManager.getLocalSyncDir() : null;
      } catch (err) {
        console.error('Failed to get local sync dir:', err);
        return null;
      }
    });
  } catch (err) {
    console.warn('Could not register IPC handler get-local-sync-dir:', err);
  }

  // Check if a file exists
  try {
    ipcMain.handle('file-exists', async (_event, filePath) => {
      try {
        if (!filePath || typeof filePath !== 'string') return false;
        return fs.existsSync(filePath);
      } catch (err) {
        console.warn('Failed to check file existence:', err);
        return false;
      }
    });
  } catch (err) {
    console.warn('Could not register IPC handler file-exists:', err);
  }

  // Delete a local synced file (called by renderer as a safety net if needed)
  try {
    ipcMain.handle('delete-local-file', async (_event, filePath) => {
      try {
        if (!filePath || typeof filePath !== 'string') {
          return { success: false, error: 'Invalid filePath' };
        }

        const exists = fs.existsSync(filePath);
        if (!exists) {
          // Already gone — treat as success
          return { success: true, alreadyGone: true };
        }

        // Suppress the watcher event the deletion will trigger
        if (fileWatcherManager) {
          fileWatcherManager.ignoreNextChanges(filePath, {
            ttlMs: 5000,
            count: 3,
            reason: 'post-close-delete'
          });
        }

        fs.unlinkSync(filePath);
        DocumentSyncStateStore.markLocalFileRemovedByPath(filePath);
        console.log(`🗑️ Deleted local file via IPC: ${filePath}`);
        return { success: true };
      } catch (err) {
        console.error('Failed to delete local file:', err);
        return { success: false, error: err.message || String(err) };
      }
    });
  } catch (err) {
    console.warn('Could not register IPC handler delete-local-file:', err);
  }
  // Delete local synced PDF file when user leaves the PDF viewer
  try {
    ipcMain.handle('delete-pdf-local-file', async (_event, { filePath, fileName }) => {
      const results = { syncFile: null, tempFiles: [] };

      // ── 1. Delete the primary synced file ────────────────────────────────
      if (filePath && typeof filePath === 'string') {
        try {
          if (fs.existsSync(filePath)) {
            // Suppress watcher event so it isn't treated as a user edit
            if (fileWatcherManager) {
              fileWatcherManager.ignoreNextChanges(filePath, {
                ttlMs: 5000,
                count: 3,
                reason: 'pdf-viewer-close'
              });
            }
            fs.unlinkSync(filePath);
            results.syncFile = { deleted: true, path: filePath };
            console.log(`🗑️ Deleted synced PDF: ${filePath}`);
          } else {
            results.syncFile = { deleted: false, reason: 'not found', path: filePath };
            console.log(`ℹ️ Synced PDF already gone: ${filePath}`);
          }
        } catch (err) {
          results.syncFile = { deleted: false, error: err.message, path: filePath };
          console.warn(`⚠️ Could not delete synced PDF: ${filePath}`, err.message);
        }
      }

      // ── 2. Delete temp copies (e.g. annotated-<ts>-<fileName>) ──────────
      if (fileName && typeof fileName === 'string') {
        const safeFileName = path.basename(fileName);
        const tempDir = app.getPath('temp');

        try {
          const entries = fs.readdirSync(tempDir);
          for (const entry of entries) {
            // Match files like: annotated-1712345678-report.pdf
            if (entry.endsWith(safeFileName)) {
              const tempPath = path.join(tempDir, entry);
              try {
                fs.unlinkSync(tempPath);
                results.tempFiles.push({ deleted: true, path: tempPath });
                console.log(`🗑️ Deleted temp PDF copy: ${tempPath}`);
              } catch (err) {
                results.tempFiles.push({ deleted: false, error: err.message, path: tempPath });
                console.warn(`⚠️ Could not delete temp PDF: ${tempPath}`, err.message);
              }
            }
          }
        } catch (err) {
          console.warn('⚠️ Could not scan temp dir for PDF copies:', err.message);
        }
      }

      return { success: true, results };
    });
  } catch (err) {
    console.warn('Could not register IPC handler delete-pdf-local-file:', err);
  }
  // Allow renderer to ask main to open a local file path with the OS default
  try {
    ipcMain.handle('open-local-file', async (_event, filePath, docId, isOverwrite) => {
      try {
        const { shell } = require('electron');
        if (!filePath || typeof filePath !== 'string') {
          appendFileOpenFailureLog({ event: 'open-local-file', docId, filePath, reason: 'Invalid filePath' });
          return { success: false, error: 'Invalid filePath' };
        }

        const exists = fs.existsSync(filePath);
        if (!exists) {
          appendFileOpenFailureLog({ event: 'open-local-file', docId, filePath, exists: false, reason: 'File does not exist' });
          return { success: false, error: 'File does not exist', path: filePath };
        }

        // Diagnostics: stat + access + ability to open for read
        let statInfo = null;
        try {
          const st = fs.statSync(filePath);
          statInfo = { size: st.size, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs, isFile: st.isFile() };
        } catch (e) {
          statInfo = { statError: e && e.message ? e.message : String(e) };
        }

        let accessReadOk = true;
        let accessReadError = null;
        try {
          fs.accessSync(filePath, fs.constants.R_OK);
        } catch (e) {
          accessReadOk = false;
          accessReadError = { code: e && e.code, message: e && e.message, stack: e && e.stack };
        }

        let openReadOk = true;
        let openReadError = null;
        try {
          const fd = fs.openSync(filePath, 'r');
          try { fs.closeSync(fd); } catch (_) { }
        } catch (e) {
          openReadOk = false;
          openReadError = { code: e && e.code, message: e && e.message, stack: e && e.stack };
        }
        
        // Windows: if path is near/over MAX_PATH, prefer opening via a short junction alias.
        const candidatePaths = [];
        const shortAlias = isWindowsLongPathRisk(filePath) ? buildShortAliasPathForFile(filePath) : null;
        if (shortAlias && shortAlias !== filePath) candidatePaths.push(shortAlias);
        candidatePaths.push(filePath);

        const shellErrors = [];
        for (const p of candidatePaths) {
          const res = await shell.openPath(p);
          if (!res) {
            if (docId !== null && docId !== undefined && fileWatcherManager) {
              fileWatcherManager.trackFileOpened(p, docId, !!isOverwrite);
              if (p !== filePath) {
                fileWatcherManager.trackFileOpened(filePath, docId, !!isOverwrite);
              }
            }
            return { success: true, openedPath: p, originalPath: filePath, usedShortPath: p !== filePath };
          }
          shellErrors.push({ path: p, error: res });
        }

        appendFileOpenFailureLog({
          event: 'open-local-file',
          docId,
          filePath,
          exists: true,
          stat: statInfo,
          accessReadOk,
          accessReadError,
          openReadOk,
          openReadError,
          shellOpenPathError: shellErrors && shellErrors.length ? shellErrors[0].error : 'Unknown error',
          shellOpenPathErrors: shellErrors,
          windowsLongPathRisk: isWindowsLongPathRisk(filePath),
          shortAlias
        });
        // return { success: false, error: (shellErrors && shellErrors.length ? shellErrors[0].error : 'Failed to open file') };
        return { success: false, error: (shellErrors.length ? shellErrors[0].error : 'Failed to open file') };
      } catch (err) {
        console.error('Failed to open local file:', err);
        appendFileOpenFailureLog({
          event: 'open-local-file',
          docId,
          filePath,
          exception: { code: err && err.code, message: err && err.message, stack: err && err.stack }
        });
        return { success: false, error: err.message || err };
      }
    });
  } catch (err) {
    console.warn('Could not register IPC handler open-local-file:', err);
  }

  // Allow renderer to ask main to open a local folder path in the OS file explorer
  try {
    ipcMain.handle('open-local-folder', async (_event, folderPath) => {
      try {
        const { shell } = require('electron');
        if (!folderPath || typeof folderPath !== 'string') {
          return { success: false, error: 'Invalid folderPath' };
        }

        const exists = fs.existsSync(folderPath);
        if (!exists) {
          return { success: false, error: 'Folder does not exist', path: folderPath };
        }

        const candidatePaths = [];
        const shortAlias = isWindowsLongPathRisk(folderPath) ? buildShortAliasPathForFolder(folderPath) : null;
        if (shortAlias && shortAlias !== folderPath) candidatePaths.push(shortAlias);
        candidatePaths.push(folderPath);

        const shellErrors = [];
        for (const p of candidatePaths) {
          // shell.openPath opens both files and folders. We call it with the folder path.
          const res = await shell.openPath(p);
          if (!res) {
            return { success: true, path: p, originalPath: folderPath, usedShortPath: p !== folderPath };
          }
          shellErrors.push({ path: p, error: res });
        }

        return { success: false, error: (shellErrors && shellErrors.length ? shellErrors[0].error : 'Failed to open folder'), path: folderPath };
      } catch (err) {
        console.error('Failed to open local folder:', err);
        return { success: false, error: err.message || err, path: folderPath };
      }
    });
  } catch (err) {
    console.warn('Could not register IPC handler open-local-folder:', err);
  }

  // ── PDF Preview Window (for the Eye-button viewer) ────────────────────────
  // Opened via ipcRenderer.invoke('open-pdf-preview', { pdfUrl, fileName }).
  //
  // Load the PDF URL directly in a dedicated BrowserWindow instead of loading a
  // file:// wrapper page with a nested iframe. The wrapper approach required
  // webSecurity:false and produced intermittent grey/blank previews on Windows.
  try {
    ipcMain.handle('open-pdf-preview', async (_event, opts) => {
      try {
        const pdfUrl = opts && opts.pdfUrl ? String(opts.pdfUrl) : '';
        const previewUrl = opts && opts.previewUrl ? String(opts.previewUrl) : '';
        const fileName = opts && opts.fileName ? String(opts.fileName) : 'Document Preview';
        const targetUrl = pdfUrl || previewUrl;
        const useLegacyWrapper = !pdfUrl && !!previewUrl;

        if (!targetUrl) {
          console.error('[IPC:open-pdf-preview] pdfUrl or previewUrl is required');
          return { success: false, error: 'pdfUrl or previewUrl is required' };
        }

        console.log('[IPC:open-pdf-preview] Creating window for:', targetUrl);

        const previewWin = new BrowserWindow({
          width : 1200,
          height: 800,
          title : fileName,
          show  : false,             // avoid white flash — show on ready-to-show
          autoHideMenuBar: true,
          backgroundColor: '#5c5c5c',
          webPreferences: useLegacyWrapper
            ? {
                plugins         : true,
                webSecurity     : false,
                nodeIntegration : false,
                contextIsolation: true,
                sandbox         : false
              }
            : {
                plugins         : true,
                nodeIntegration : false,
                contextIsolation: true,
                sandbox         : false
              }
        });

        previewWin.webContents.on('page-title-updated', (event) => {
          event.preventDefault();
          previewWin.setTitle(fileName);
        });

        previewWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

        previewWin.once('ready-to-show', () => {
          previewWin.show();
          console.log('[IPC:open-pdf-preview] Window shown');
        });

        previewWin.webContents.on('did-fail-load', (_e, code, desc, url) => {
          console.error('[IPC:open-pdf-preview] did-fail-load:', code, desc, url);
        });

        previewWin.webContents.on('did-finish-load', () => {
          console.log('[IPC:open-pdf-preview] did-finish-load');
        });

        await previewWin.loadURL(targetUrl);
        return { success: true, mode: useLegacyWrapper ? 'legacy-wrapper' : 'direct-pdf-url' };

      } catch (err) {
        console.error('[IPC:open-pdf-preview] Error:', err);
        return { success: false, error: err && err.message ? err.message : String(err) };
      }
    });
  } catch (err) {
    console.warn('Could not register IPC handler open-pdf-preview:', err);
  }
  // ── Document-Open Activity Logger ─────────────────────────────────────────
  // The renderer calls doc-open-log:* to write structured lifecycle entries to
  //   <logDir>/dms-doc-open-logs/doc-open-activity.log
  try {
    const DocOpenLogger = require(path.join(__dirname, 'src', 'utils', 'logs', 'DocOpenLogger'));

    ipcMain.handle('doc-open-log:start', (_event, meta) => {
      try { return { success: true, sessionId: DocOpenLogger.startSession(meta || {}), logFile: DocOpenLogger.getLogFilePath() }; }
      catch (e) { return { success: false, error: e && e.message ? e.message : String(e) }; }
    });

    ipcMain.handle('doc-open-log:step', (_event, { sessionId, label, status, detail }) => {
      try { DocOpenLogger.logStep(sessionId, label, status, detail); return { success: true }; }
      catch (e) { return { success: false, error: e && e.message ? e.message : String(e) }; }
    });

    ipcMain.handle('doc-open-log:error', (_event, { label, err, extra }) => {
      try { DocOpenLogger.logError(label, err || {}, extra || {}); return { success: true }; }
      catch (e) { return { success: false, error: e && e.message ? e.message : String(e) }; }
    });

    ipcMain.handle('doc-open-log:end', (_event, { sessionId, overallStatus, summary }) => {
      try { DocOpenLogger.endSession(sessionId, overallStatus || 'ok', summary || ''); return { success: true }; }
      catch (e) { return { success: false, error: e && e.message ? e.message : String(e) }; }
    });

    ipcMain.handle('doc-open-log:get-path', () => {
      try { return { success: true, logFile: DocOpenLogger.getLogFilePath(), logDir: DocOpenLogger.resolveLogDir() }; }
      catch (e) { return { success: false, error: e && e.message ? e.message : String(e) }; }
    });
  } catch (err) {
    console.warn('Could not register IPC handler doc-open-log:', err);
  }

  // Renderer can log failures for flows that don't hit open-local-file (or for extra context)
  try {
    ipcMain.handle('log-file-open-failure', async (_event, details) => {
      try {
        const safe = (details && typeof details === 'object') ? details : { message: String(details) };
        appendFileOpenFailureLog({ event: 'renderer-file-open-failure', ...safe });
        return { success: true, path: resolveFileOpenFailureLogFilePath() };
      } catch (e) {
        return { success: false, error: e && e.message ? e.message : String(e) };
      }
    });
  } catch (err) {
    console.warn('Could not register IPC handler log-file-open-failure:', err);
  }

  // Discoverability helpers
  try {
    ipcMain.handle('get-file-open-log-path', async () => {
      try {
        return { success: true, path: resolveFileOpenFailureLogFilePath() };
      } catch (e) {
        return { success: false, error: e && e.message ? e.message : String(e) };
      }
    });
  } catch (err) {
    console.warn('Could not register IPC handler get-file-open-log-path:', err);
  }

  try {
    ipcMain.handle('open-file-open-log-folder', async () => {
      try {
        const { shell } = require('electron');
        const logFilePath = resolveFileOpenFailureLogFilePath();
        const logDir = path.dirname(logFilePath);
        await shell.openPath(logDir);
        return { success: true, dir: logDir };
      } catch (e) {
        return { success: false, error: e && e.message ? e.message : String(e) };
      }
    });
  } catch (err) {
    console.warn('Could not register IPC handler open-file-open-log-folder:', err);
  }

  // Open PDF files inside an internal viewer window (Angular app placeholder)
  try {
    ipcMain.handle('open-pdf-viewer', async (_event, filePath, docId, contextData) => {
      if (!filePath || typeof filePath !== 'string') {
        return { success: false, error: 'Invalid filePath' };
      }
      if (!fs.existsSync(filePath)) {
        return { success: false, error: 'File does not exist', path: filePath };
      }

      // Reuse existing PDF window if possible
      if (pdfViewerWindow && !pdfViewerWindow.isDestroyed()) {
        pdfViewerWindow.webContents.send('pdf-open', { filePath, docId });
        pdfViewerWindow.focus();
        return { success: true, reused: true };
      }

      const viewerHtml = path.join(__dirname, 'src', 'pdf-viewer', 'dist', 'pdf-viewer', 'index.html');
      const url = pathToFileURL(viewerHtml);
      url.searchParams.set('filePath', filePath);
      if (docId) url.searchParams.set('docId', docId);
      if (contextData) {
        url.searchParams.set('context', encodeURIComponent(JSON.stringify(contextData)));
      }

      pdfViewerWindow = new BrowserWindow({
        width: 1100,
        height: 800,
        title: 'PDF Viewer',
        show: false,
        webPreferences: {
          preload: path.join(__dirname, 'pdf-preload.js'),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: false
        }
      });

      pdfViewerWindow.once('ready-to-show', () => pdfViewerWindow.show());
      pdfViewerWindow.on('closed', () => { pdfViewerWindow = null; });

      await pdfViewerWindow.loadURL(url.toString());
      return { success: true, reused: false };
    });
  } catch (err) {
    console.warn('Could not register IPC handler open-pdf-viewer:', err);
  }

  // Upload annotated PDF bytes using existing FileVersionManager (avoids renderer-side upload duplication)
  try {
    ipcMain.handle('upload-annotated-version', async (_event, payload) => {
      const {
        fileName,
        buffer,
        folderId,
        docId,
        token,
        clientId,
        companyId,
        currentVersion
      } = payload || {};

      if (!fileWatcherManager || !fileWatcherManager.fileVersionManager) {
        return { success: false, error: 'Version manager not ready' };
      }

      if (!token || !docId || !companyId) {
        return { success: false, error: 'Missing token, docId, or companyId' };
      }

      const safeName = fileName || 'annotated_document.pdf';
      const tempPath = path.join(app.getPath('temp'), `annotated-${Date.now()}-${safeName}`);

      try {
        const fileBuffer = Buffer.from(buffer || []);
        fs.writeFileSync(tempPath, fileBuffer);
        const stats = fs.statSync(tempPath);

        const fvm = fileWatcherManager.fileVersionManager;

        // Optional storage check
        const remaining = await fvm.checkStorageSize(token, clientId, companyId, folderId);
        if (remaining !== null) {
          const fileSizeMB = stats.size / (1024 * 1024);
          if (remaining < fileSizeMB) {
            fs.unlinkSync(tempPath);
            return { success: false, error: 'Insufficient storage space' };
          }
        }

        // Upload annotated file
        const uploadRes = await fvm.uploadVersionFile(
          token,
          tempPath,
          safeName,
          stats.size,
          clientId,
          companyId,
          folderId,
          false
        );

        const nextVersion = fvm.incrementVersion(currentVersion);

        // Create version entry
        const versionRes = await fvm.createVersionEntry(
          token,
          docId,
          uploadRes.fileUrl,
          stats.size / (1024 * 1024),
          clientId,
          companyId,
          nextVersion,
          false,
          'File has been Edited via OIS Sync'
        );

        fs.unlinkSync(tempPath);

        return {
          success: true,
          versionId: versionRes.versionId,
          version: versionRes.version,
          fileId: uploadRes.fileId
        };
      } catch (err) {
        try { fs.unlinkSync(tempPath); } catch (_e) { /* ignore */ }
        console.error('upload-annotated-version failed:', err);
        return { success: false, error: err && err.message ? err.message : String(err) };
      }
    });
  } catch (err) {
    console.warn('Could not register IPC handler upload-annotated-version:', err);
  }
  // ── Large Excel: download to temp View. folder and open read-only ─────────
try {
  ipcMain.handle('open-excel-readonly', async (_event, { docId, fileName, downloadUrl, token }) => {
    const https  = require('https');
    const http   = require('http');
    const { shell } = require('electron');

    try {
      if (!docId || !fileName || !downloadUrl || !token) {
        return { success: false, error: 'Missing required parameters (docId, fileName, downloadUrl, token)' };
      }

      // ── 1. Build a dedicated temp "View." directory ──────────────────────
      const viewTmpDir = path.join(os.tmpdir(), 'OIS_Sync_View');
      try { fs.mkdirSync(viewTmpDir, { recursive: true }); } catch (_) {}

      // ── FIX #2: Embed docId in the filename so same-named files from
      //    different folders never collide in the temp directory.
      //    e.g.  "30mb (1)__e66f590d.xlsx"
      const safeBase    = fileName.replace(/[<>:"/\\|?*]/g, '_');
      const extDot      = safeBase.lastIndexOf('.');
      const nameNoExt   = extDot !== -1 ? safeBase.slice(0, extDot)  : safeBase;
      const nameExt     = extDot !== -1 ? safeBase.slice(extDot)      : '';
      const shortId     = String(docId).replace(/-/g, '').slice(0, 8); // first 8 hex chars
      const uniqueName  = `${nameNoExt}__${shortId}${nameExt}`;
      const destPath    = path.join(viewTmpDir, uniqueName);

      // ── FIX #1: If the file already exists (from a previous view),
      //    restore its write permission so we can overwrite it cleanly,
      //    then re-download to get the latest server copy.
      if (fs.existsSync(destPath)) {
        try {
          fs.chmodSync(destPath, 0o666);   // restore write permission
          console.log(`[ExcelReadOnly] Removed read-only flag for re-download: ${destPath}`);
        } catch (chmodErr) {
          console.warn('[ExcelReadOnly] Could not restore write permission before re-download:', chmodErr.message);
          // If we still can't write, rename the old file out of the way so
          // the download can proceed to a fresh path.
          try {
            const stalePath = destPath + '.old_' + Date.now();
            fs.renameSync(destPath, stalePath);
            console.log(`[ExcelReadOnly] Moved stale file to: ${stalePath}`);
          } catch (renameErr) {
            console.warn('[ExcelReadOnly] Could not move stale file either:', renameErr.message);
            return {
              success: false,
              error: `Cannot overwrite existing temp file (it may be open in Excel). Please close the file and try again.\nPath: ${destPath}`
            };
          }
        }
      }

      // ── 2. Download the file ─────────────────────────────────────────────
      console.log(`[ExcelReadOnly] Downloading "${fileName}" to: ${destPath}`);

      const sendExcelDownloadProgress = (payload = {}) => {
        try {
          if (_event && _event.sender && !_event.sender.isDestroyed()) {
            _event.sender.send('excel-readonly-download-progress', Object.assign({ docId }, payload));
          }
        } catch (_) { }
      };

      await new Promise((resolve, reject) => {
        const doDownload = (url, redirectsLeft) => {
          const parsedUrl = new URL(url);
          const transport = parsedUrl.protocol === 'https:' ? https : http;

          const req = transport.get(url, { headers: { Authorization: token } }, (res) => {
            // Follow redirects
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
              if (redirectsLeft <= 0) return reject(new Error('Too many redirects'));
              res.resume(); // drain response
              return doDownload(res.headers.location, redirectsLeft - 1);
            }

            if (res.statusCode !== 200) {
              res.resume();
              return reject(new Error(`Server returned HTTP ${res.statusCode}`));
            }

            const totalBytesHeader = res.headers['content-length'];
            const totalBytes = totalBytesHeader ? Number.parseInt(totalBytesHeader, 10) : 0;
            let downloadedBytes = 0;
            let lastPercentSent = -1;
            let lastSentAt = 0;

            const emitProgress = (force = false) => {
              const hasTotalBytes = Number.isFinite(totalBytes) && totalBytes > 0;
              const percent = hasTotalBytes
                ? Math.max(0, Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)))
                : null;

              if (!force && !hasTotalBytes) return;

              const now = Date.now();
              if (!force && percent === lastPercentSent && now - lastSentAt < 150) return;

              lastPercentSent = percent;
              lastSentAt = now;
              sendExcelDownloadProgress({
                downloadedBytes,
                totalBytes: hasTotalBytes ? totalBytes : null,
                percent
              });
            };

            emitProgress(true);
            res.on('data', (chunk) => {
              downloadedBytes += chunk.length;
              emitProgress();
            });

            const out = fs.createWriteStream(destPath);
            res.pipe(out);
            out.on('finish', () => {
              if (Number.isFinite(totalBytes) && totalBytes > 0) {
                downloadedBytes = totalBytes;
              }
              emitProgress(true);
              out.close();
              resolve();
            });
            out.on('error', (err) => { reject(err); });
          });

          req.on('error', reject);
          req.setTimeout(120000, () => {
            req.destroy();
            reject(new Error('Download timed out after 120 s'));
          });
        };

        doDownload(downloadUrl, 5);
      });

      // ── 3. Verify the file landed on disk ────────────────────────────────
      if (!fs.existsSync(destPath)) {
        return { success: false, error: 'Downloaded file not found on disk after download' };
      }

      const stat = fs.statSync(destPath);
      console.log(`[ExcelReadOnly] Downloaded ${stat.size} bytes → ${destPath}`);

      // ── 4. Make the file read-only so Excel opens in Protected View ───────
      try {
        fs.chmodSync(destPath, stat.mode & ~0o222);
        console.log(`[ExcelReadOnly] Set read-only on: ${destPath}`);
      } catch (chmodErr) {
        console.warn('[ExcelReadOnly] Could not set read-only flag (non-fatal):', chmodErr.message);
      }

      // ── 5. Open with the OS default application ───────────────────────────
      const shellError = await shell.openPath(destPath);
      if (shellError) {
        return { success: false, error: `OS could not open file: ${shellError}`, path: destPath };
      }

      console.log(`[ExcelReadOnly] Opened read-only: ${destPath}`);
      return { success: true, path: destPath };

    } catch (err) {
      console.error('[ExcelReadOnly] Error:', err);

      // ── User-friendly error for the "file is open in Excel" case ─────────
      const isLocked = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
      const userMsg  = isLocked
        ? `The file appears to be open in another application (e.g. Excel).\nPlease close it and click View again.\n\nDetails: ${err.message}`
        : (err && err.message ? err.message : String(err));

      return { success: false, error: userMsg };
    }
  });
} catch (err) {
  console.warn('Could not register IPC handler open-excel-readonly:', err);
}
// ── End large Excel read-only handler ─────────────────────────────────────

  /* -------------------------------------------------------------------------- */
  /*                   🔹 OUTLOOK INTEGRATION — IPC HANDLERS                   */
  /* -------------------------------------------------------------------------- */

  // 1. Renderer queries whether we are in Outlook attachment mode
  try {
    ipcMain.handle('outlook-get-mode', (event) => {
      // Check per-popup-window state first
      const winState = outlookWindowMap.get(event.sender.id);
      if (winState) {
        return {
          isOutlookMode: true,
          emailSubject:  winState.emailSubject || '',
          outputFile:    winState.outputFile   || '',
          attachedCount: winState.attachedFiles.length
        };
      }
      // Legacy: startup --outlook-invoke global state
      return {
        isOutlookMode:  !!global.outlookMode,
        emailSubject:   global.outlookEmailSubject  || '',
        outputFile:     global.outlookOutputFile    || '',
        attachedCount:  Array.isArray(global.outlookAttachedFiles) ? global.outlookAttachedFiles.length : 0
      };
    });
  } catch (err) {
    console.warn('Could not register IPC handler outlook-get-mode:', err);
  }

  // 2. Renderer asks main to download a document and queue it for Outlook attachment
  try {
    ipcMain.handle('outlook-attach-document', async (event, { docId, fileName, downloadUrl, token }) => {
      const https = require('https');
      const http  = require('http');

      try {
        if (!docId || !fileName || !downloadUrl || !token) {
          return { success: false, error: 'Missing required parameters (docId, fileName, downloadUrl, token)' };
        }

        // Resolve which attached-files list to use (per-popup or global legacy)
        const winState = outlookWindowMap.get(event.sender.id);
        const attachedList = winState ? winState.attachedFiles : (global.outlookAttachedFiles || (global.outlookAttachedFiles = []));

        // Build a dedicated temp dir for Outlook attachments
        const attachTmpDir = path.join(os.tmpdir(), 'OIS_Outlook_Attach');
        try { fs.mkdirSync(attachTmpDir, { recursive: true }); } catch (_) {}

        // Save using only the original file name (sanitized for Windows).
        const safeBase   = fileName.replace(/[<>:"/\\|?*]/g, '_');
        const destPath   = path.join(attachTmpDir, safeBase);

        // If file already queued for this doc, skip re-download
        const alreadyQueued = attachedList.includes(destPath);
        if (!alreadyQueued) {
          // Download using the same redirect-following strategy as open-excel-readonly
          console.log(`[OutlookAttach] Downloading "${fileName}" → ${destPath}`);
          await new Promise((resolve, reject) => {
            const doDownload = (url, redirectsLeft) => {
              const parsedUrl = new URL(url);
              const transport = parsedUrl.protocol === 'https:' ? https : http;
              const req = transport.get(url, { headers: { Authorization: token } }, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                  if (redirectsLeft <= 0) return reject(new Error('Too many redirects'));
                  res.resume();
                  return doDownload(res.headers.location, redirectsLeft - 1);
                }
                if (res.statusCode !== 200) {
                  res.resume();
                  return reject(new Error(`Server returned HTTP ${res.statusCode}`));
                }
                const out = fs.createWriteStream(destPath);
                res.pipe(out);
                out.on('finish', () => { out.close(); resolve(); });
                out.on('error', reject);
              });
              req.on('error', reject);
              req.setTimeout(120000, () => { req.destroy(); reject(new Error('Download timed out')); });
            };
            doDownload(downloadUrl, 5);
          });

          if (!fs.existsSync(destPath)) {
            return { success: false, error: 'Downloaded file not found on disk after download' };
          }

          attachedList.push(destPath);
          console.log(`[OutlookAttach] Queued: ${destPath}  (total: ${attachedList.length})`);
        } else {
          console.log(`[OutlookAttach] Already queued: ${destPath}`);
        }

        return { success: true, filePath: destPath, fileName };
      } catch (err) {
        console.error('[OutlookAttach] Error:', err.message);
        return { success: false, error: err.message || String(err) };
      }
    });
  } catch (err) {
    console.warn('Could not register IPC handler outlook-attach-document:', err);
  }

  // 3. Renderer calls this when user clicks "Done & Close"
  try {
    ipcMain.handle('outlook-done', async (event) => {
      // ── Popup window path ────────────────────────────────────────────────
      const winState = outlookWindowMap.get(event.sender.id);
      if (winState) {
        const attachedCount = winState.attachedFiles.length;
        if (attachedCount < 1) {
          return { success: false, error: 'No file has been attached yet. Please click Attach on at least one document.' };
        }
        // Write result file if output path was provided
        if (winState.outputFile && !winState.resultWritten) {
          try {
            const result = { files: winState.attachedFiles, count: winState.attachedFiles.length, timestamp: Date.now() };
            fs.writeFileSync(winState.outputFile, JSON.stringify(result, null, 2), 'utf8');
            winState.resultWritten = true;
            console.log('[Outlook] Popup result written:', winState.outputFile, '— files:', result.count);
          } catch (err) {
            console.error('[Outlook] Failed to write popup result file:', err.message);
            return { success: false, error: err.message };
          }
        }
        // Close the popup window
        try {
          const win = BrowserWindow.fromWebContents(event.sender);
          if (win && !win.isDestroyed()) {
            // Give renderer a moment to receive the success response before destroying
            setTimeout(() => { try { win.close(); } catch (_) {} }, 200);
          }
        } catch (_) {}
        return { success: true, modeExited: true, attachedCount, popup: true };
      }

      // ── Legacy: global startup --outlook-invoke path ──────────────────────
      if (!global.outlookOutputFile) {
        return { success: false, error: 'Missing output file for Outlook result. Please retry from Outlook Add-in.' };
      }

      const attachedCount = Array.isArray(global.outlookAttachedFiles) ? global.outlookAttachedFiles.length : 0;
      if (attachedCount < 1) {
        return { success: false, error: 'No file has been attached yet. Please click Attach on at least one document.' };
      }

      writeOutlookResultFile();

      // Keep app alive; just exit Outlook attach mode and return to normal UI.
      clearOutlookModeState();
      notifyRendererOutlookMode({
        isOutlookMode: false,
        emailSubject: '',
        outputFile: '',
        invokedAt: Date.now()
      });

      return { success: true, modeExited: true, attachedCount };
    });
  } catch (err) {
    console.warn('Could not register IPC handler outlook-done:', err);
  }

  // ── outlook-cancel-popup ─────────────────────────────────────────────────
  // Called by the renderer when the user is not logged in and the popup should
  // close cleanly.  Writes a cancelled result file (if applicable) and closes
  // the popup window without going through the normal "Done" flow.
  try {
    ipcMain.handle('outlook-cancel-popup', async (event, { reason } = {}) => {
      const winState = outlookWindowMap.get(event.sender.id);
      if (winState && !winState.resultWritten && winState.outputFile) {
        try {
          const result = {
            files: [],
            count: 0,
            cancelled: true,
            reason: reason || 'not-logged-in',
            timestamp: Date.now()
          };
          fs.writeFileSync(winState.outputFile, JSON.stringify(result, null, 2), 'utf8');
          winState.resultWritten = true;
        } catch (_) {}
      }
      // Also handle legacy global-mode cancel (fresh-start Outlook mode)
      if (!winState && global.outlookMode && global.outlookOutputFile && !global.outlookResultWritten) {
        try {
          const result = {
            files: [],
            count: 0,
            cancelled: true,
            reason: reason || 'not-logged-in',
            timestamp: Date.now()
          };
          fs.writeFileSync(global.outlookOutputFile, JSON.stringify(result, null, 2), 'utf8');
          global.outlookResultWritten = true;
        } catch (_) {}
      }
      try {
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win && !win.isDestroyed()) {
          setTimeout(() => { try { win.close(); } catch (_) {} }, 300);
        }
      } catch (_) {}
      return { success: true };
    });
  } catch (err) {
    console.warn('Could not register IPC handler outlook-cancel-popup:', err);
  }

});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    if (fileWatcherManager) {
      fileWatcherManager.stopFileWatcher(); // Clean up file watcher
    }
    // Clean up offline manager
    if (OfflineManager) {
      OfflineManager.cleanup();
    }
    app.quit();
  }
});

app.on("activate", () => {
  if (!windowManager || windowManager.isWindowDestroyed()) {
    initializeApp();
  }else {
    // Re-register shortcuts when app activates
    registerGlobalShortcuts();
  }
});
