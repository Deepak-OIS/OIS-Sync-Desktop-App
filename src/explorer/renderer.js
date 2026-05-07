const path = require('path');
const axios = require('axios');
const fs = require('fs');
const { clipboard } = require('electron');
const { ipcRenderer } = require('electron');
const CookieManager = require(path.join(__dirname, '../../src/utils/CookieManager'));
const config = require(path.join(__dirname, '../../src/config/config'));
const apiBase = require(path.join(__dirname, '../../src/config/apiBase'));
const DMS_BASE = apiBase.getDmsBase();
const SSO_BASE = apiBase.getSsoBase();
const routes = require('../config/Routes');
const operationLabels = require('../../src/explorer/operationLabels.json');
const { console } = require('inspector');
// Expose base URLs globally for other modules (like add-document.js)
window.DMS_BASE = DMS_BASE;
window.SSO_BASE = SSO_BASE;
const FETCHED_CHILDREN_STORAGE_KEY = 'explorer.fetchedFolderChildren';
let kendoUi = null;

try {
  const jquery = require('jquery');
  window.$ = window.jQuery = jquery;
  const kendoModule = require('@progress/kendo-ui/kendo.grid.js');
  kendoUi = kendoModule?.default || window.kendo || null;
  if (kendoUi && !window.kendo) {
    window.kendo = kendoUi;
  }
} catch (err) {
  console.warn('⚠️ Failed to initialize Kendo UI:', err?.message || err);
}


/* -------------------------------------------------------------------------- */
/*                    🔹 DOCUMENT-OPEN ACTIVITY LOGGER                        */
/*   Thin renderer-side wrapper that forwards log calls to the main process   */
/*   via IPC so they are written to dms-doc-open-logs/doc-open-activity.log   */
/* -------------------------------------------------------------------------- */
const DocLog = (() => {
  /**
   * Start a new open-lifecycle session.
   * @returns {Promise<string>} sessionId
   */
  async function start(meta = {}) {
    try {
      const res = await ipcRenderer.invoke('doc-open-log:start', meta);
      if (res && res.sessionId) {
        console.log(`[DocLog] Session #${res.sessionId} started → ${res.logFile || ''}`);
        return String(res.sessionId);
      }
    } catch (_) {}
    return null;
  }

  /**
   * Log one lifecycle step.
   * @param {string|null} sessionId
   * @param {string} label        - e.g. 'SYNC', 'CHECK-IN'
   * @param {'ok'|'skip'|'warn'|'fail'} status
   * @param {string} detail
   */
  async function step(sessionId, label, status, detail) {
    if (!sessionId) return;
    try { await ipcRenderer.invoke('doc-open-log:step', { sessionId, label, status, detail }); }
    catch (_) {}
  }

  /**
   * Log an error block under the current step.
   * @param {string} label
   * @param {Error|object} err
   * @param {object} [extra]
   */
  async function error(label, err, extra = {}) {
    const msg    = (err && err.message) ? err.message : String(err || 'Unknown error');
    const status = (err && err.response && err.response.status) ? err.response.status : undefined;
    const body   = (err && err.response && err.response.data)
      ? JSON.stringify(err.response.data || {}).slice(0, 300)
      : undefined;
    const plain  = { message: msg, httpStatus: status, responseBody: body };
    try { await ipcRenderer.invoke('doc-open-log:error', { label, err: plain, extra }); }
    catch (_) {}
  }

  /**
   * End the session.
   * @param {string|null} sessionId
   * @param {'ok'|'fail'} overallStatus
   * @param {string} [summary]
   */
  async function end(sessionId, overallStatus = 'ok', summary = '') {
    if (!sessionId) return;
    try { await ipcRenderer.invoke('doc-open-log:end', { sessionId, overallStatus, summary }); }
    catch (_) {}
  }

  /**
   * Returns the path to the log file (for display / opening in Explorer).
   * @returns {Promise<string|null>}
   */
  async function getPath() {
    try {
      const res = await ipcRenderer.invoke('doc-open-log:get-path');
      return (res && res.logFile) ? res.logFile : null;
    } catch (_) { return null; }
  }

  return { start, step, error, end, getPath };
})();

// Load the modular Add Document modal
try {
  require('./../../src/add-documents/add-document.js');
} catch (err) {
  console.warn('⚠️ Failed to load add-document modal module:', err.message);
}
const folderContainer = document.getElementById('folderContainer');
const loading = document.getElementById('loading');
const logoutBtn = document.getElementById('logoutBtn');
const profileAvatarBtn = document.getElementById('profileAvatar');
const documentsContainer = document.getElementById('documentsContainer');
const selectedFolderName = document.getElementById('selectedFolderName');
const paginationContainer = document.getElementById('paginationContainer') || document.createElement('div');
paginationContainer.id = 'paginationContainer';
paginationContainer.className = 'pagination';
documentsContainer.after(paginationContainer);

const dropZone = document.getElementById('dropZone') || documentsContainer;
const folderSearch = document.getElementById('folderSearch');

/* -------------------------------------------------------------------------- */
/*                          🔹 PROFILE AVATAR + MENU                          */
/* -------------------------------------------------------------------------- */

let profileMenuEl = null;
let cachedUserInfo = null;
let cachedUserInfoPromise = null;

function getUserFullName(userInfo) {
  const fullName =
    userInfo?.fullName ||
    userInfo?.fullname ||
    userInfo?.FullName ||
    userInfo?.name ||
    userInfo?.userName ||
    userInfo?.username ||
    '';
  return String(fullName || '').trim();
}

function normalizeLockOwnerName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function getCurrentUserDisplayName() {
  try {
    const fromCache = getUserFullName(cachedUserInfo);
    if (fromCache) return fromCache;
  } catch (_) { }

  try {
    const stored = localStorage.getItem('session.userFullName') || '';
    if (stored) return String(stored).trim();
  } catch (_) { }

  try {
    const userData = JSON.parse(localStorage.getItem('userData') || '{}');
    const fromSession =
      getUserFullName(userData) ||
      getUserFullName(userData?.userDetails) ||
      userData?.userDetails?.Name ||
      userData?.userDetails?.fullName ||
      userData?.userDetails?.FullName ||
      userData?.userName ||
      userData?.username ||
      '';
    return String(fromSession || '').trim();
  } catch (_) {
    return '';
  }
}

function getCurrentUserId() {
  try {
    const fromCache = cachedUserInfo?.id || cachedUserInfo?.Id || cachedUserInfo?.userId || cachedUserInfo?.UserId;
    if (fromCache) return String(fromCache).trim();
  } catch (_) { }

  try {
    const stored = localStorage.getItem('session.userId') || '';
    if (stored) return String(stored).trim();
  } catch (_) { }

  try {
    const userData = JSON.parse(localStorage.getItem('userData') || '{}');
    const fromSession =
      userData?.userDetails?.userDetails?.Id ||
      userData?.userDetails?.userDetails?.id ||
      userData?.userDetails?.data?.userDetails?.Id ||
      userData?.userDetails?.data?.userDetails?.id ||
      userData?.userDetails?.Id ||
      userData?.userDetails?.id ||
      userData?.Id ||
      userData?.id ||
      userData?.userId ||
      userData?.UserId ||
      '';
    return String(fromSession || '').trim();
  } catch (_) {
    return '';
  }
}

function getCurrentUserLockCandidates() {
  const values = new Set();
  const addValue = (value) => {
    const normalized = normalizeLockOwnerName(value);
    if (normalized) values.add(normalized);
  };

  try { addValue(getCurrentUserDisplayName()); } catch (_) { }

  try {
    const userData = JSON.parse(localStorage.getItem('userData') || '{}');
    addValue(userData?.userName);
    addValue(userData?.username);
    addValue(userData?.email);
    addValue(userData?.userDetails?.userName);
    addValue(userData?.userDetails?.UserName);
    addValue(userData?.userDetails?.username);
    addValue(userData?.userDetails?.email);
  } catch (_) { }

  return values;
}

function isDocumentLockedByCurrentUser(doc) {
  if (!isDocServerCheckedOut(doc)) {
    return false;
  }
  const checkedInUserIdRaw = String(doc?.checkedInUserId || doc?.CheckedInUserId || '').trim();
  const currentUserIdRaw = String(getCurrentUserId() || '').trim();
  const checkedInUserId = checkedInUserIdRaw.toLowerCase();
  const currentUserId = currentUserIdRaw.toLowerCase();
  const result = !!checkedInUserId && !!currentUserId && checkedInUserId === currentUserId;
  return result;
}

function pickAvatarLetter(fullName) {
  const str = String(fullName || '').trim();
  if (!str) return 'U';
  const parts = str.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const first = parts[0][0] || '';
    const last = parts[parts.length - 1][0] || '';
    return (first + last).toUpperCase();
  }
  return parts[0][0].toUpperCase();
}

function setProfileAvatarLetter(letter, fullName = '') {
  if (!profileAvatarBtn) return;
  profileAvatarBtn.textContent = String(letter || 'U').toUpperCase();
  try {
    if (fullName) profileAvatarBtn.title = fullName;
  } catch (_) { }
}

function applyUserInfoToHeader(userInfo) {
  const fullName = getUserFullName(userInfo);
  const letter = pickAvatarLetter(fullName);
  setProfileAvatarLetter(letter, fullName);
}

async function getUserInfoCached(options = {}) {
  const force = options && options.force === true;
  if (!force && cachedUserInfo) return cachedUserInfo;
  if (!force && cachedUserInfoPromise) return cachedUserInfoPromise;

  const token = localStorage.getItem('session.dmsToken');
  if (!SSO_BASE) throw new Error('SSO_BASE not configured');
  if (!token) throw new Error('Token missing');

  cachedUserInfoPromise = (async () => {
    try {
      const { data } = await axios.get(`${SSO_BASE}/Common/GetUserInfo?Token=${token}`, { timeout: 10000 });
      cachedUserInfo = data;
      try {
        const fullName = getUserFullName(data);
        if (fullName) localStorage.setItem('session.userFullName', fullName);
        const userId = data?.id || data?.Id || data?.userId || data?.UserId || '';
        if (userId) localStorage.setItem('session.userId', String(userId).trim());
      } catch (_) { }
      return cachedUserInfo;
    } finally {
      // Always clear the in-flight promise so a transient failure can be retried.
      cachedUserInfoPromise = null;
    }
  })();

  return cachedUserInfoPromise;
}

function hideProfileMenu() {
  try {
    if (profileMenuEl) profileMenuEl.style.display = 'none';
  } catch (_) { }
}

function ensureProfileMenu() {
  if (profileMenuEl) return profileMenuEl;

  const menu = document.createElement('div');
  menu.id = 'profileMenu';
  menu.className = 'profile-menu';
  menu.style.display = 'none';

  const nameEl = document.createElement('div');
  nameEl.id = 'profileMenuName';
  nameEl.className = 'profile-menu-name';
  nameEl.textContent = 'User';

  const divider = document.createElement('div');
  divider.className = 'profile-menu-divider';

  const logoutBtnEl = document.createElement('button');
  logoutBtnEl.type = 'button';
  logoutBtnEl.id = 'profileMenuLogout';
  logoutBtnEl.className = 'profile-menu-logout';
  logoutBtnEl.textContent = 'Logout';
  logoutBtnEl.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    hideProfileMenu();
    try {
      performLogout();
    } catch (err) {
      console.warn('Logout failed:', err?.message || err);
    }
  });

  menu.addEventListener('click', (e) => {
    // Prevent menu clicks from bubbling to document handler.
    e.stopPropagation();
  });

  menu.appendChild(nameEl);
  menu.appendChild(divider);
  menu.appendChild(logoutBtnEl);

  document.body.appendChild(menu);
  profileMenuEl = menu;

  document.addEventListener('click', (e) => {
    if (!profileMenuEl) return;
    if (profileMenuEl.style.display === 'none') return;
    const t = e.target;
    if (profileAvatarBtn && (t === profileAvatarBtn || profileAvatarBtn.contains(t))) return;
    if (t && profileMenuEl.contains(t)) return;
    hideProfileMenu();
  });
  window.addEventListener('blur', hideProfileMenu);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hideProfileMenu();
  });
  window.addEventListener('resize', hideProfileMenu);
  window.addEventListener('scroll', hideProfileMenu, true);

  return profileMenuEl;
}

function showProfileMenuNearAvatar() {
  if (!profileAvatarBtn) return;
  const menu = ensureProfileMenu();

  // Fill the menu name from cache or localStorage.
  let fullName = '';
  try {
    fullName = getUserFullName(cachedUserInfo) || localStorage.getItem('session.userFullName') || '';
  } catch (_) { }
  const nameEl = menu.querySelector('#profileMenuName');
  if (nameEl) nameEl.textContent = fullName || 'User';

  menu.style.display = 'block';
  menu.style.left = '0px';
  menu.style.top = '0px';

  // Position after display so offsetWidth is available.
  const rect = profileAvatarBtn.getBoundingClientRect();
  const margin = 8;
  const menuW = menu.offsetWidth || 220;
  const menuH = menu.offsetHeight || 80;

  let left = rect.right - menuW;
  let top = rect.bottom + margin;
  left = Math.max(margin, Math.min(left, window.innerWidth - menuW - margin));
  top = Math.max(margin, Math.min(top, window.innerHeight - menuH - margin));

  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

function toggleProfileMenu() {
  if (!profileAvatarBtn) return;
  const menu = ensureProfileMenu();
  const isOpen = menu.style.display !== 'none';
  if (isOpen) {
    hideProfileMenu();
  } else {
    showProfileMenuNearAvatar();
  }
}

try {
  // Initial placeholder until user info loads.
  setProfileAvatarLetter('U');
  profileAvatarBtn?.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    // Try to hydrate the menu name on first open.
    try {
      const info = await getUserInfoCached();
      applyUserInfoToHeader(info);
    } catch (_) { }
    toggleProfileMenu();
  });
} catch (_) { }

/* -------------------------------------------------------------------------- */
/*                      🔹 FOLDER CONTEXT MENU (OPEN PATH)                    */
/* -------------------------------------------------------------------------- */

let folderContextMenuEl = null;
let folderContextMenuFolder = null;

function hideFolderContextMenu() {
  try {
    if (folderContextMenuEl) {
      folderContextMenuEl.style.display = 'none';
    }
  } catch (_) { }
  folderContextMenuFolder = null;
}

function ensureFolderContextMenu() {
  if (folderContextMenuEl) return folderContextMenuEl;

  const menu = document.createElement('div');
  menu.id = 'folderContextMenu';
  menu.style.cssText = [
    'position: fixed',
    'display: none',
    'min-width: 150px',
    'background: #ffffff',
    'border: 1px solid #e0e0e0',
    'border-radius: 4px',
    'padding: 4px 0',
    'font-size: 13px',
    'font-family: Segoe UI, Arial, sans-serif',
    'z-index: 10000',
    'box-shadow: 0 2px 8px rgba(0,0,0,0.12)'
  ].join(';');

  const item = document.createElement('div');
  item.innerHTML = '📂 Open File Location';
  item.style.cssText = [
    'padding: 6px 10px',
    'cursor: pointer',
    'user-select: none',
    'display: flex',
    'align-items: center',
    'gap: 6px'
  ].join(';');

  item.addEventListener('mouseenter', () => {
    item.style.background = '#f5f5f5';
  });

  item.addEventListener('mouseleave', () => {
    item.style.background = 'transparent';
  });

  item.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const folder = folderContextMenuFolder;
    hideFolderContextMenu();
    if (!folder) return;

    try {
      await openLocalSyncedFolderLocation(folder);
    } catch (err) {
      console.error('Failed to open folder location:', err);
      alert(`❌ Failed to open folder location\n\n${err?.message || err}`);
    }
  });

  menu.appendChild(item);
  document.body.appendChild(menu);
  folderContextMenuEl = menu;

  document.addEventListener('click', hideFolderContextMenu);
  window.addEventListener('blur', hideFolderContextMenu);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hideFolderContextMenu();
  });

  return folderContextMenuEl;
}

async function openLocalSyncedFolderLocation(folder) {
  if (!folder) throw new Error('Folder not provided');

  // Permission: root is allowed; non-root requires permission.
  const isRootFolder = folder.parentId == null || folder.parentId === null;
  if (!isRootFolder) {
    const hasPermission = folder.permission === true || folder.hasPermission === true;
    if (!hasPermission) {
      throw new Error('Access denied: no permission for this folder');
    }
  }

  // Get local sync dir (cached or via IPC)
  let localSyncDir = window.localSyncDir || null;
  try {
    if (!localSyncDir && window.electronAPI && typeof window.electronAPI.getLocalSyncDir === 'function') {
      localSyncDir = await window.electronAPI.getLocalSyncDir();
    } else if (!localSyncDir && typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
      localSyncDir = await ipcRenderer.invoke('get-local-sync-dir');
    }
  } catch (err) {
    console.warn('openLocalSyncedFolderLocation: failed to obtain localSyncDir', err);
  }

  if (!localSyncDir) {
    throw new Error('Local sync directory not available');
  }

  const companyId = localStorage.getItem('session.selectedCompanyId') || '';
  let companyName = '';
  try {
    const companyDropdown = document.getElementById('companyDropdown');
    if (companyDropdown && companyDropdown.selectedIndex >= 0) {
      companyName = companyDropdown.options[companyDropdown.selectedIndex].text || '';
    }
  } catch (_) { }
  if (!companyName) companyName = localStorage.getItem('session.selectedCompanyName') || '';
  if (!companyName && companyId) companyName = `Company_${companyId}`;

  const sanitizeCompany = (s) => (s || '').toString().replace(/[<>:"\/\\|?*]/g, '_');
  const companyFolder = sanitizeCompany(`${companyName}_${companyId}`);

  let folderPath = path.join(localSyncDir, companyFolder);

  if (!isRootFolder) {
    // Ask main process for the exact local path of this folder id (if it's already synced)
    let exactLocalPath = null;
    try {
      if (window.electronAPI && typeof window.electronAPI.invoke === 'function') {
        exactLocalPath = await window.electronAPI.invoke('find-folder-locally', folder.id);
      } else if (typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
        exactLocalPath = await ipcRenderer.invoke('find-folder-locally', folder.id);
      }
    } catch (_) { exactLocalPath = null; }

    if (exactLocalPath && typeof exactLocalPath === 'string') {
      folderPath = exactLocalPath;
    } else {
      // Ensure the folder structure exists locally (create it if missing)
      const syncResult = await syncFolderToLocal(folder);
      if (!syncResult || syncResult.success !== true) {
        throw new Error(syncResult?.error || 'Failed to sync folder locally');
      }
      if (syncResult.path) folderPath = syncResult.path;
    }

    // If we still don't have a path, derive it via the same breadcrumb logic used for syncing
    if (!folderPath || folderPath === path.join(localSyncDir, companyFolder)) {
      const folderHierarchy = buildBreadcrumbs(folder);
      const hierarchyPath = (folderHierarchy || '').replace(/ › /g, path.sep);
      folderPath = path.join(localSyncDir, companyFolder, hierarchyPath);
    }
  }

  let res = null;
  if (window.electronAPI && typeof window.electronAPI.invoke === 'function') {
    res = await window.electronAPI.invoke('open-local-folder', folderPath);
  } else if (typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
    res = await ipcRenderer.invoke('open-local-folder', folderPath);
  } else {
    throw new Error('IPC bridge not available');
  }

  if (!res || res.success !== true) {
    throw new Error(res?.error || 'Failed to open folder');
  }
  return true;
}

// Right-click on folder labels: show context menu
// try {
//   folderContainer?.addEventListener('contextmenu', (e) => {
//     try {
//       const label = e.target && e.target.closest ? e.target.closest('.folder-label') : null;
//       if (!label) return;

//       // Ignore right-click on action icons (download/refresh) to avoid surprising behavior
//       const clickedAction = e.target && e.target.closest ? e.target.closest('.folder-label-actions') : null;
//       if (clickedAction) return;

//       const raw = label.dataset && label.dataset.folderJson ? label.dataset.folderJson : '';
//       if (!raw) return;
//       let folder = null;
//       try { folder = JSON.parse(raw); } catch (_) { folder = null; }
//       if (!folder) return;

//       e.preventDefault();
//       e.stopPropagation();

//       folderContextMenuFolder = folder;
//       const menu = ensureFolderContextMenu();

//       const x = Math.min(window.innerWidth - 10, Math.max(0, Number(e.clientX) || 0));
//       const y = Math.min(window.innerHeight - 10, Math.max(0, Number(e.clientY) || 0));
//       menu.style.left = `${x}px`;
//       menu.style.top = `${y}px`;
//       menu.style.display = 'block';
//     } catch (err) {
//       console.warn('Folder context menu failed:', err?.message || err);
//     }
//   });
// } catch (_) { }

// ============ PERMISSION MANAGEMENT ============
// ============ OIS SYNC PERMISSIONS ============
const oisSyncPermission = {
  downloadZip: false,
  foldersOnly: false,
  foldersWithFiles: false,
  folderMigration: false,
  aiMetaTag: false
};

/**
 * Fetch & update OIS-Sync permissions
 * @returns {Promise<typeof oisSyncPermission>}
 */
async function checkOisSyncPermissions() {
  // Reset permissions
  Object.assign(oisSyncPermission, {
    downloadZip: false,
    foldersOnly: false,
    foldersWithFiles: false,
    folderMigration: false,
    aiMetaTag: false
  });

  try {
    if (!SSO_BASE) throw new Error('SSO_BASE not configured');

    const token = localStorage.getItem('session.dmsToken');
    const companyId = localStorage.getItem('session.selectedCompanyId');
    if (!token || !companyId) throw new Error('Token or Company missing');

    // ---------- User Info ----------
    const userInfo = await getUserInfoCached();
    // Also update header avatar with the latest full name.
    try {
      applyUserInfoToHeader(userInfo);
    } catch (_) { }

    if (!userInfo?.id || !userInfo?.roleIdList?.length) {
      throw new Error('Invalid user info');
    }

    const roleParams = userInfo.roleIdList.map(id => `roleIds=${id}`).join('&');
    const permissionUrl =
      `${SSO_BASE}/RolePermission/GetRolePermission` +
      `?applicationId=${userInfo.applicationList?.[0] ?? 1}` +
      `&companyId=${companyId}` +
      `&userid=${userInfo.id}` +
      `&${roleParams}`;

    // ---------- Permission API ----------
    const { data } = await axios.get(permissionUrl, {
      headers: { Authorization: token },
      timeout: 10000
    });

    const myFolders = data?.webResponse?.find(
      m => m.menuName === 'My Folders'
    );

    if (!myFolders?.operation) {
      console.warn('⚠️ My Folders permissions not found');
      return oisSyncPermission;
    }

    // ---------- Map Permissions ----------
    const map = {
      'OIS-Sync Folder Download Zip': 'downloadZip',
      'OIS-Sync Folders Only': 'foldersOnly',
      'OIS-Sync Folders With Files': 'foldersWithFiles',
      'OIS-Sync Migration': 'folderMigration',
      'AI-MetaTag': 'aiMetaTag'
    };

    myFolders.operation.forEach(op => {
      if (map[op.operationName]) {
        oisSyncPermission[map[op.operationName]] = op.status === true;
      }
    });


    return oisSyncPermission;

  } catch (err) {
    console.warn('OIS-Sync permission error:', err.message || err);
    return oisSyncPermission;
  }
}

// ============ OFFLINE STATE MANAGEMENT ============
let isAppOffline = false;
let offlineNotificationBar = null;

/**
 * Initialize offline detection and UI
 */
function initializeOfflineDetection() {
  // Listen for offline-state-changed from main process
  ipcRenderer.on('offline-state-changed', (_, data) => {
    const { isOnline } = data;

    isAppOffline = !isOnline;
    updateOfflineUI(isOnline);
  });

  // Listen for app-went-offline event
  ipcRenderer.on('app-went-offline', (_, data) => {

    isAppOffline = true;
    updateOfflineUI(false);
    showOfflineNotification('No Internet Connection', data.message, 'warning');
  });

  // Listen for app-went-online event
  ipcRenderer.on('app-went-online', (_, data) => {

    isAppOffline = false;
    updateOfflineUI(true);
    showOfflineNotification('Connection Restored', data.message, 'success');
  });

  // Check initial offline status on page load
  checkOfflineStatus();
}

/**
 * Check current offline status from main process
 */
async function checkOfflineStatus() {
  try {
    const status = await ipcRenderer.invoke('get-offline-status');

    isAppOffline = !status.isOnline;
    updateOfflineUI(status.isOnline);
  } catch (err) {
    console.warn('Failed to check offline status:', err);
  }
}

/**
 * Update UI based on offline state
 */
function updateOfflineUI(isOnline) {
  // Display notification but don't disable UI elements
  // Users can still interact with the app even offline

}

/**
 * Show temporary offline notification
 */
function showOfflineNotification(title, message, type = 'info', options = {}) {
  // Remove existing notification if present
  if (offlineNotificationBar) {
    offlineNotificationBar.remove();
    offlineNotificationBar = null;
  }

  const isAttachmentToast = options.variant === 'attachment';
  const requestedHideDelay = Number(options.duration);
  const bannerBackground = type === 'warning' ? '#ff6b6b' : type === 'success' ? '#51cf66' : '#4dabf7';
  const accentColor = type === 'warning' ? '#f97316' : type === 'success' ? '#16a34a' : '#2563eb';
  const softAccentBackground = type === 'warning' ? '#fff7ed' : type === 'success' ? '#f0fdf4' : '#eff6ff';

  const notificationBar = document.createElement('div');
  notificationBar.className = `offline-notification offline-${type}${isAttachmentToast ? ' offline-attachment-toast' : ''}`;
  notificationBar.style.cssText = isAttachmentToast
    ? `
      position: fixed;
      top: 18px;
      left: 18px;
      right: auto;
      width: min(320px, calc(100vw - 36px));
      background: rgba(255, 255, 255, 0.97);
      color: #0f172a;
      padding: 12px 14px;
      border-radius: 14px;
      z-index: 9999;
      box-shadow: 0 18px 40px rgba(15, 23, 42, 0.16);
      border: 1px solid rgba(148, 163, 184, 0.28);
      display: flex;
      align-items: flex-start;
      gap: 12px;
      animation: slideDown 0.25s ease;
      backdrop-filter: blur(10px);
    `
    : `
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      background: ${bannerBackground};
      color: white;
      padding: 1px 15px;
      text-align: center;
      z-index: 9999;
      font-weight: 500;
      box-shadow: 0 2px 8px rgba(0,0,0,0.15);
      animation: slideDown 0.3s ease;
    `;

  if (isAttachmentToast) {
    const iconWrap = document.createElement('div');
    iconWrap.setAttribute('aria-hidden', 'true');
    iconWrap.style.cssText = `
      flex-shrink: 0;
      width: 34px;
      height: 34px;
      border-radius: 10px;
      display: flex;
      align-items: center;
      justify-content: center;
      background: ${softAccentBackground};
      color: ${accentColor};
    `;
    iconWrap.innerHTML = `
      <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M21.44 11.05 12.95 19.54a5.5 5.5 0 0 1-7.78-7.78l8.49-8.48a3.5 3.5 0 1 1 4.95 4.95l-8.49 8.49a1.5 1.5 0 0 1-2.12-2.13l7.07-7.07" />
      </svg>
    `;

    const contentWrap = document.createElement('div');
    contentWrap.style.cssText = `
      display: flex;
      flex-direction: column;
      gap: 3px;
      min-width: 0;
    `;

    const titleEl = document.createElement('div');
    titleEl.style.cssText = `
      font-size: 13px;
      font-weight: 700;
      line-height: 1.25;
      color: #0f172a;
    `;
    titleEl.textContent = `${title}:`;

    const messageEl = document.createElement('div');
    messageEl.style.cssText = `
      font-size: 12px;
      line-height: 1.45;
      color: #475569;
      word-break: break-word;
    `;
    messageEl.textContent = message;

    contentWrap.appendChild(titleEl);
    contentWrap.appendChild(messageEl);
    notificationBar.appendChild(iconWrap);
    notificationBar.appendChild(contentWrap);
  } else {
    const titleEl = document.createElement('strong');
    titleEl.textContent = `${title}: `;
    notificationBar.appendChild(titleEl);
    notificationBar.appendChild(document.createTextNode(message));
  }

  document.body.insertBefore(notificationBar, document.body.firstChild);
  offlineNotificationBar = notificationBar;

  const hideDelay = Number.isFinite(requestedHideDelay) && requestedHideDelay > 0
    ? requestedHideDelay
    : (type === 'success' ? (isAttachmentToast ? 3200 : 3000) : 0);

  if (hideDelay > 0) {
    setTimeout(() => {
      if (offlineNotificationBar !== notificationBar) {
        return;
      }

      if (isAttachmentToast) {
        notificationBar.style.transition = 'opacity 0.22s ease, transform 0.22s ease';
        notificationBar.style.opacity = '0';
        notificationBar.style.transform = 'translateY(-10px)';
        setTimeout(() => {
          if (offlineNotificationBar === notificationBar) {
            notificationBar.remove();
            offlineNotificationBar = null;
          }
        }, 220);
        return;
      }

      notificationBar.style.animation = 'slideUp 0.3s ease';
      setTimeout(() => {
        if (offlineNotificationBar === notificationBar) {
          notificationBar.remove();
          offlineNotificationBar = null;
        }
      }, 300);
    }, hideDelay);
  }
}

/* -------------------------------------------------------------------------- */
/*                 🔹 SIGNALR DELETE NOTIFICATION (REFRESH)                  */
/* -------------------------------------------------------------------------- */

let signalrNotificationBar = null;

function showSignalRNotification(message) {
  try {
    const msg = message
      ? String(message)
      : 'Changes detected. Please refresh to see the latest updates.';

    if (!signalrNotificationBar) {
      const bar = document.createElement('div');
      bar.id = 'signalr-notification-bar';
      bar.style.cssText = `
        position: fixed;
        top: 12px;
        left: 50%;
        transform: translateX(-50%) translateY(-20px);
        background: #ffffff;
        color: #1f2937;
        padding: 10px 14px;
        z-index: 10000;
        font-size: 14px;
        font-weight: 500;
        border-radius: 10px;
        box-shadow: 0 8px 24px rgba(0,0,0,0.12);
        display: flex;
        align-items: center;
        gap: 12px;
        min-width: 320px;
        max-width: 560px;
        opacity: 0;
        transition: all 0.25s ease;
      `;

      const icon = document.createElement('div');
      icon.innerHTML = '🔔';
      icon.style.fontSize = '16px';

      const text = document.createElement('div');
      text.id = 'signalr-notification-text';
      text.style.cssText = `
        flex: 1;
        line-height: 1.4;
      `;
      text.textContent = msg;

      const refreshBtn = document.createElement('button');
      refreshBtn.textContent = 'Refresh';
      refreshBtn.style.cssText = `
        background: #2563eb;
        color: #ffffff;
        border: none;
        border-radius: 8px;
        padding: 6px 14px;
        font-size: 13px;
        cursor: pointer;
        transition: background 0.2s;
      `;
      refreshBtn.onmouseenter = () => refreshBtn.style.background = '#1d4ed8';
      refreshBtn.onmouseleave = () => refreshBtn.style.background = '#2563eb';

      refreshBtn.onclick = async () => {
        try {
          if (typeof window.refreshFolderTree === 'function') {
            await window.refreshFolderTree();
          }
        } finally {
          hideNotification();
        }
      };

      const closeBtn = document.createElement('span');
      closeBtn.innerHTML = '&times;';
      closeBtn.style.cssText = `
        cursor: pointer;
        font-size: 18px;
        color: #6b7280;
        padding-left: 4px;
      `;
      closeBtn.onclick = hideNotification;

      bar.append(icon, text, refreshBtn, closeBtn);
      document.body.appendChild(bar);

      signalrNotificationBar = bar;

      // Animate in
      requestAnimationFrame(() => {
        bar.style.opacity = '1';
        bar.style.transform = 'translateX(-50%) translateY(0)';
      });
    } else {
      const text = document.getElementById('signalr-notification-text');
      if (text) text.textContent = msg;
    }
  } catch (err) {
    console.warn('SignalR notification error:', err);
  }
}

function hideNotification() {
  if (!signalrNotificationBar) return;

  signalrNotificationBar.style.opacity = '0';
  signalrNotificationBar.style.transform = 'translateX(-50%) translateY(-20px)';

  setTimeout(() => {
    signalrNotificationBar?.remove();
    signalrNotificationBar = null;
  }, 200);
}


ipcRenderer.on('signalr-notification', (_evt, data) => {
  try {
    const msg = data?.message || '';
    if (!msg) return;
    showSignalRNotification(msg);
  } catch (_) { }
});

/**
 * Safe API call wrapper that checks offline status
 */
async function makeAPICall(axiosPromise, fallbackMessage = 'Operation requires internet connection') {
  if (isAppOffline) {
    throw new Error(fallbackMessage);
  }

  try {
    return await axiosPromise;
  } catch (err) {
    // Check if error is due to network (might have gone offline during request)
    if (err.message === 'Network Error' || err.code === 'ENOTFOUND' || !navigator.onLine) {
      isAppOffline = true;
      updateOfflineUI(false);
      showOfflineNotification('Connection Lost', 'Request failed. Please check your internet connection.', 'warning');
      throw new Error(fallbackMessage);
    }
    throw err;
  }
}
let allFolders = [];
let currentFolder = null;
let currentPage = 1;
let activeSearchQuery      = '';   // document-name free-text
let activeCreateDateString = '';   // "DD/MM/YYYY HH:mm:ss - DD/MM/YYYY HH:mm:ss" (UTC)
// Track the document currently shown in the details modal
let currentDocIdForDetails = null;
const _docLogSessionByDocId = new Map();
const closedDocsPendingCheckout = new Set();
const closedDocsKeepEditEnabled = new Set();
// Track overwrite/new-version choice per opened doc so we can pass flag to CheckIn/Out + version upload
const openedDocIsOverwriteById = new Map();
const activeUploadingDocIds = new Set();
const GRID_PENDING_CHECKOUT_TITLE = 'Document is closed locally. Click the lock in Access to check out.';

/**
 * Show overwrite vs upload-new modal for MS Office + PDF files.
 * @param {string} docId
 * @param {string} fileName
 * @returns {Promise<boolean>} true => overwrite, false => upload new version
 */
function showVersionChoiceModal(docId, fileName) {
  return new Promise((resolve) => {
    const modal = document.getElementById('versionChoiceModal');
    const titleEl = document.getElementById('versionChoiceTitle');
    const overwriteBtn = document.getElementById('versionOverwriteBtn');
    const uploadBtn = document.getElementById('versionUploadBtn');
    const closeBtn = document.getElementById('closeVersionChoice');

    if (!modal || !overwriteBtn || !uploadBtn) {
      resolve({ cancelled: true });
      return;
    }

    // Default text update (best-effort)
    try {
      // if (titleEl) {
      //   const safeName = (fileName || '').toString();
      //   titleEl.textContent = safeName ? `Document - "${safeName}"` : 'Document';
      // }
      if (titleEl) {
        const safeName = (fileName || '').toString();
        const formattedName = truncateFileName(safeName, 30);
        titleEl.textContent = safeName ? `"${formattedName}"` : 'Unknown Document';
        titleEl.title = safeName;
      }
    } catch (_) { /* ignore */ }

    modal.classList.remove('hidden');

    const cleanup = () => {
      modal.classList.add('hidden');
      try { overwriteBtn.removeEventListener('click', onOverwrite); } catch (_) { }
      try { uploadBtn.removeEventListener('click', onUploadNew); } catch (_) { }
      try { if (closeBtn) closeBtn.removeEventListener('click', onClose); } catch (_) { }
      try { modal.removeEventListener('click', onBackdropClick); } catch (_) { }
    };

    const onOverwrite = () => {
      cleanup();
      resolve({ cancelled: false, isOverwrite: true });
    };

    const onUploadNew = () => {
      cleanup();
      resolve({ cancelled: false, isOverwrite: false });
    };

    const onClose = () => {
      // Close/X button: user cancelled - don't open file
      cleanup();
      resolve({ cancelled: true });
    };

    const onBackdropClick = (e) => {
      if (e.target === modal) onClose();
    };

    overwriteBtn.addEventListener('click', onOverwrite);
    uploadBtn.addEventListener('click', onUploadNew);
    if (closeBtn) closeBtn.addEventListener('click', onClose);
    modal.addEventListener('click', onBackdropClick);
  });
}

function showConflictResolutionModal(docId, fileName) {
  return new Promise((resolve) => {
    const modal = document.getElementById('conflictResolutionModal');
    const titleEl = document.getElementById('conflictResolutionTitle');
    const keepMyVersionBtn = document.getElementById('conflictKeepMyVersionBtn');
    const keepServerVersionBtn = document.getElementById('conflictKeepServerVersionBtn');
    const saveNewCopyBtn = document.getElementById('conflictSaveNewCopyBtn');
    const closeBtn = document.getElementById('closeConflictResolution');

    if (!modal || !keepMyVersionBtn || !keepServerVersionBtn || !saveNewCopyBtn) {
      resolve({ cancelled: true, action: '' });
      return;
    }

    try {
      if (titleEl) {
        const safeName = (fileName || '').toString();
        const formattedName = truncateFileName(safeName, 34);
        titleEl.textContent = safeName ? `"${formattedName}"` : 'Unknown Document';
        titleEl.title = safeName;
      }
    } catch (_) { }

    modal.classList.remove('hidden');

    const cleanup = () => {
      modal.classList.add('hidden');
      try { keepMyVersionBtn.removeEventListener('click', onKeepMyVersion); } catch (_) { }
      try { keepServerVersionBtn.removeEventListener('click', onKeepServerVersion); } catch (_) { }
      try { saveNewCopyBtn.removeEventListener('click', onSaveNewCopy); } catch (_) { }
      try { if (closeBtn) closeBtn.removeEventListener('click', onClose); } catch (_) { }
      try { modal.removeEventListener('click', onBackdropClick); } catch (_) { }
    };

    const onKeepMyVersion = () => {
      cleanup();
      resolve({ cancelled: false, action: 'keep-local' });
    };

    const onKeepServerVersion = () => {
      cleanup();
      resolve({ cancelled: false, action: 'keep-server' });
    };

    const onSaveNewCopy = () => {
      cleanup();
      resolve({ cancelled: false, action: 'save-new-copy' });
    };

    const onClose = () => {
      cleanup();
      resolve({ cancelled: true, action: '' });
    };

    const onBackdropClick = (e) => {
      if (e.target === modal) onClose();
    };

    keepMyVersionBtn.addEventListener('click', onKeepMyVersion);
    keepServerVersionBtn.addEventListener('click', onKeepServerVersion);
    saveNewCopyBtn.addEventListener('click', onSaveNewCopy);
    if (closeBtn) closeBtn.addEventListener('click', onClose);
    modal.addEventListener('click', onBackdropClick);
  });
}

function truncateFileName(name, maxLength = 30) {
  if (!name || name.length <= maxLength) return name;

  const extIndex = name.lastIndexOf('.');
  const ext = extIndex !== -1 ? name.substring(extIndex) : '';
  const base = extIndex !== -1 ? name.substring(0, extIndex) : name;

  const keepStart = Math.ceil((maxLength - ext.length - 3) / 2);
  const keepEnd = Math.floor((maxLength - ext.length - 3) / 2);

  return base.substring(0, keepStart) + '...' + base.substring(base.length - keepEnd) + ext;
}
function getGridRowViewButton(docId) {
  try {
    const id = docId === undefined || docId === null ? '' : String(docId);
    if (!id) return null;
    const row = document.querySelector(`tr.document-item-row[data-doc-id="${id}"]`);
    if (!row) return null;
    return row.querySelector('.view-btn');
  } catch (_) {
    return null;
  }
}

function getGridRowLockIcon(docId) {
  try {
    const id = docId === undefined || docId === null ? '' : String(docId);
    if (!id) return null;
    const row = document.querySelector(`tr.document-item-row[data-doc-id="${id}"]`);
    if (!row) return null;
    return row.querySelector('.open-lock-icon');
  } catch (_) {
    return null;
  }
}

function getGridRowRetryButton(docId) {
  try {
    const id = docId === undefined || docId === null ? '' : String(docId);
    if (!id) return null;
    const row = document.querySelector(`tr.document-item-row[data-doc-id="${id}"]`);
    if (!row) return null;
    return row.querySelector('.action-retry-btn');
  } catch (_) {
    return null;
  }
}

function getGridRowClearButton(docId) {
  try {
    const id = docId === undefined || docId === null ? '' : String(docId);
    if (!id) return null;
    const row = document.querySelector(`tr.document-item-row[data-doc-id="${id}"]`);
    if (!row) return null;
    return row.querySelector('.action-clear-btn');
  } catch (_) {
    return null;
  }
}

function getGridRowStatusBadge(docId) {
  try {
    const id = docId === undefined || docId === null ? '' : String(docId);
    if (!id) return null;
    const row = document.querySelector(`tr.document-item-row[data-doc-id="${id}"]`);
    if (!row) return null;
    return row.querySelector('.doc-status-badge');
  } catch (_) {
    return null;
  }
}

function getGridRowSyncStatus(docId) {
  try {
    const id = docId === undefined || docId === null ? '' : String(docId);
    if (!id) return null;
    const row = document.querySelector(`tr.document-item-row[data-doc-id="${id}"]`);
    if (!row) return null;
    return row.querySelector('.sync-status');
  } catch (_) {
    return null;
  }
}

function setGridRowSyncStatusState(docId, options = {}) {
  const badge = getGridRowStatusBadge(docId);
  const statusEl = getGridRowSyncStatus(docId);
  if (!statusEl) return;

  const visible = options.visible === true;

  if (badge) {
    badge.style.display = visible ? 'none' : 'inline-flex';
  }

  if (!visible) {
    statusEl.style.display = 'none';
    statusEl.textContent = '';
    statusEl.className = 'sync-status kendo-row-status';
    return;
  }

  statusEl.style.display = 'inline-flex';
  statusEl.textContent = String(options.text || '');
  statusEl.className = `sync-status kendo-row-status${options.state ? ` ${options.state}` : ''}`;
}

function setGridRowRetryButtonState(docId, status, title = '') {
  const btn = getGridRowRetryButton(docId);
  if (!btn) return;

  const normalizedStatus = normalizeGridSyncStatus(status);
  const isEnabled = normalizedStatus === GRID_SYNC_STATUS.FAILED;
  let nextTitle = title || 'Retry upload';

  if (!isEnabled) {
    if (normalizedStatus === GRID_SYNC_STATUS.UPLOADING) {
      nextTitle = title || 'Upload in progress';
    } else if (normalizedStatus === GRID_SYNC_STATUS.SYNCING) {
      nextTitle = title || 'Sync in progress';
    } else {
      nextTitle = 'Retry is available only when upload status is Failed';
    }
  }

  btn.disabled = !isEnabled;
  btn.title = nextTitle;
  btn.style.cursor = isEnabled ? 'pointer' : 'not-allowed';
  btn.style.opacity = isEnabled ? '1' : '0.45';
}

function setGridRowClearButtonState(docId, status) {
  const btn = getGridRowClearButton(docId);
  if (!btn) return;

  const normalizedStatus = normalizeGridSyncStatus(status);
  const isEnabled = normalizedStatus === GRID_SYNC_STATUS.SYNCED;
  const nextTitle = isEnabled
    ? 'Clear local copy'
    : 'Delete is available only when status is Synced';

  btn.disabled = !isEnabled;
  btn.title = nextTitle;
  btn.style.cursor = isEnabled ? 'pointer' : 'not-allowed';
  btn.style.opacity = isEnabled ? '1' : '0.45';
}

const GRID_SYNC_STATUS = {
  NOT_SYNCED: 'not_synced',
  SYNCED: 'synced',
  SYNCING: 'syncing',
  UPLOADING: 'uploading',
  FAILED: 'failed',
  CONFLICT: 'conflict'
};

function normalizeGridSyncStatus(value) {
  switch (String(value || '').trim().toLowerCase()) {
    case GRID_SYNC_STATUS.SYNCED:
      return GRID_SYNC_STATUS.SYNCED;
    case GRID_SYNC_STATUS.SYNCING:
      return GRID_SYNC_STATUS.SYNCING;
    case GRID_SYNC_STATUS.UPLOADING:
      return GRID_SYNC_STATUS.UPLOADING;
    case GRID_SYNC_STATUS.FAILED:
      return GRID_SYNC_STATUS.FAILED;
    case GRID_SYNC_STATUS.CONFLICT:
      return GRID_SYNC_STATUS.CONFLICT;
    case GRID_SYNC_STATUS.NOT_SYNCED:
    default:
      return GRID_SYNC_STATUS.NOT_SYNCED;
  }
}

function getGridSyncStatusMeta(status, title = '') {
  const normalized = normalizeGridSyncStatus(status);
  switch (normalized) {
    case GRID_SYNC_STATUS.SYNCED:
      return {
        status: normalized,
        label: 'Synced',
        title: title || 'Local file and server file are aligned',
        badgeClass: 'status-synced synced-badge',
        rowClass: ''
      };
    case GRID_SYNC_STATUS.SYNCING:
      return {
        status: normalized,
        label: 'Syncing',
        title: title || 'Downloading latest server copy to the synced folder',
        badgeClass: 'status-uploading',
        rowClass: 'uploading-row'
      };
    case GRID_SYNC_STATUS.UPLOADING:
      return {
        status: normalized,
        label: 'Uploading',
        title: title || 'Document changes are currently uploading to the server',
        badgeClass: 'status-uploading',
        rowClass: 'uploading-row'
      };
    case GRID_SYNC_STATUS.FAILED:
      return {
        status: normalized,
        label: 'Failed',
        title: title || 'Local document changes failed to upload to the server',
        badgeClass: 'status-failed',
        rowClass: 'failed-row'
      };
    case GRID_SYNC_STATUS.CONFLICT:
      return {
        status: normalized,
        label: 'Conflict',
        title: title || 'The local file and server file are different',
        badgeClass: 'status-conflict',
        rowClass: 'conflict-row'
      };
    case GRID_SYNC_STATUS.NOT_SYNCED:
    default:
      return {
        status: GRID_SYNC_STATUS.NOT_SYNCED,
        label: 'Not Synced',
        title: title || 'The local file is not available in the synced folder',
        badgeClass: 'status-not-synced',
        rowClass: 'not-synced-row'
      };
  }
}

function buildDocumentGridStatusCellHtml(doc) {
  const syncMeta = getGridSyncStatusMeta(doc?._syncState?.status, doc?._syncState?.title);
  return `
      <td class="doc-status-cell" style="padding:8px 10px;text-align:center;">
        <span class="doc-status-badge ${syncMeta.badgeClass}" title="${escapeHtml(syncMeta.title)}" style="display:inline-flex;align-items:center;justify-content:center;">${escapeHtml(syncMeta.label)}</span>
        <span class="sync-status kendo-row-status" style="display:none;"></span>
      </td>
  `;
}

function applyGridRowStatusClass(row, status) {
  if (!row || !row.classList) return;
  row.classList.remove('uploading-row', 'failed-row', 'conflict-row', 'not-synced-row');
  const meta = getGridSyncStatusMeta(status);
  if (meta.rowClass) row.classList.add(meta.rowClass);
}

function setGridRowComputedStatusState(docId, status, title = '') {
  const id = docId === undefined || docId === null ? '' : String(docId);
  if (!id) return;

  const row = document.querySelector(`tr.document-item-row[data-doc-id="${CSS.escape(id)}"]`);
  const badge = getGridRowStatusBadge(id);
  const statusEl = getGridRowSyncStatus(id);
  const meta = getGridSyncStatusMeta(status, title);

  if (row) applyGridRowStatusClass(row, meta.status);
  if (badge) {
    badge.className = `doc-status-badge ${meta.badgeClass}`;
    badge.textContent = meta.label;
    badge.title = meta.title;
    badge.style.display = 'inline-flex';
  }
  if (statusEl) {
    statusEl.style.display = 'none';
    statusEl.textContent = '';
    statusEl.className = 'sync-status kendo-row-status';
  }
  setGridRowRetryButtonState(id, meta.status, meta.status === GRID_SYNC_STATUS.FAILED
    ? 'Retry upload'
    : meta.title);
  setGridRowClearButtonState(id, meta.status);

  if (currentPageDocMap.has(id)) {
    const existing = currentPageDocMap.get(id) || {};
    currentPageDocMap.set(id, Object.assign({}, existing, {
      _syncState: {
        ...(existing._syncState || {}),
        status: meta.status,
        label: meta.label,
        title: meta.title
      }
    }));
  }
}

function getCurrentFolderLocalPathForStatus(folder = currentFolder) {
  try {
    const fromSelected = selectedFolderName?.dataset?.localSyncFolderPath;
    if (typeof fromSelected === 'string' && fromSelected.trim()) {
      return fromSelected.trim();
    }
  } catch (_) { }

  try {
    const fromDom = resolveFolderLocalPathFromDom(folder);
    if (fromDom) return fromDom;
  } catch (_) { }

  return '';
}

async function hydrateDocumentSyncStateForDocs(folder, docs) {
  const sourceDocs = Array.isArray(docs) ? docs : [];
  if (sourceDocs.length === 0) return sourceDocs;

  const folderPath = getCurrentFolderLocalPathForStatus(folder);
  if (!folderPath) {
    return sourceDocs.map((doc) => Object.assign({}, doc, {
      _syncState: {
        status: GRID_SYNC_STATUS.NOT_SYNCED,
        label: 'Not Synced',
        title: 'The local folder is not available for this document'
      }
    }));
  }

  const payloadDocs = sourceDocs.map((doc) => {
    const fileName = getDocumentFileName(doc, doc?.name || doc?.documentName || '');
    const safeFileName = String(fileName || '').replace(/[<>:"/\\|?*]/g, '_');
    return {
      id: doc?.id,
      name: fileName,
      modifiedDate: doc?.modifiedDate || '',
      version: doc?.version ?? null,
      localFilePath: safeFileName ? path.join(folderPath, safeFileName) : ''
    };
  });

  try {
    let response = null;
    if (window.electronAPI && typeof window.electronAPI.invoke === 'function') {
      response = await window.electronAPI.invoke('get-document-sync-statuses', {
        folderPath,
        docs: payloadDocs,
        activeUploads: Array.from(activeUploadingDocIds)
      });
    } else if (typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
      response = await ipcRenderer.invoke('get-document-sync-statuses', {
        folderPath,
        docs: payloadDocs,
        activeUploads: Array.from(activeUploadingDocIds)
      });
    }

    const statuses = response && response.success && response.statuses ? response.statuses : {};
    return sourceDocs.map((doc) => {
      const docId = doc?.id === undefined || doc?.id === null ? '' : String(doc.id);
      const syncState = statuses[docId] || {
        status: GRID_SYNC_STATUS.NOT_SYNCED,
        label: 'Not Synced',
        title: 'The local file is not available in the synced folder'
      };
      return Object.assign({}, doc, { _syncState: syncState });
    });
  } catch (err) {
    console.warn('Failed to hydrate document sync state:', err);
    return sourceDocs.map((doc) => Object.assign({}, doc, {
      _syncState: {
        status: GRID_SYNC_STATUS.NOT_SYNCED,
        label: 'Not Synced',
        title: 'Unable to resolve local sync status'
      }
    }));
  }
}

async function refreshGridDocumentSyncStatuses(docIds = null) {
  const targetIds = Array.isArray(docIds)
    ? new Set(docIds.map((value) => String(value)))
    : null;
  const docs = Array.from(currentPageDocMap.values()).filter((doc) => {
    if (!targetIds) return true;
    const docId = doc?.id === undefined || doc?.id === null ? '' : String(doc.id);
    return targetIds.has(docId);
  });

  if (!docs.length) return;

  const hydratedDocs = await hydrateDocumentSyncStateForDocs(currentFolder, docs);
  hydratedDocs.forEach((doc) => {
    const docId = doc?.id === undefined || doc?.id === null ? '' : String(doc.id);
    if (!docId) return;
    currentPageDocMap.set(docId, doc);
    setGridRowComputedStatusState(docId, doc?._syncState?.status, doc?._syncState?.title);
  });
}

async function refreshGridDocumentSyncStatus(docId) {
  const id = docId === undefined || docId === null ? '' : String(docId);
  if (!id || !currentPageDocMap.has(id)) return;
  await refreshGridDocumentSyncStatuses([id]);
}

async function refreshGridDocumentSyncStatusWithFallback(docId, fallbackStatus = GRID_SYNC_STATUS.NOT_SYNCED, fallbackTitle = '') {
  const id = docId === undefined || docId === null ? '' : String(docId);
  if (!id) return;

  try {
    await refreshGridDocumentSyncStatus(id);
  } catch (_) {
    setGridRowComputedStatusState(id, fallbackStatus, fallbackTitle);
  }
}

function isDocumentConflictStatus(doc) {
  return normalizeGridSyncStatus(doc?._syncState?.status) === GRID_SYNC_STATUS.CONFLICT;
}

function isDocumentFailedStatus(doc) {
  return normalizeGridSyncStatus(doc?._syncState?.status) === GRID_SYNC_STATUS.FAILED;
}

async function resolveConflictDocumentChoice(doc, folderFallback, choice) {
  const docIdStr = doc?.id === undefined || doc?.id === null ? '' : String(doc.id);
  if (!docIdStr || !choice || choice.cancelled) return;

  const _sid = _docLogSessionByDocId.get(docIdStr) || null;
  if (choice.action === 'keep-server') {
    const previousStatus = normalizeGridSyncStatus(doc?._syncState?.status);
    const previousTitle = doc?._syncState?.title || 'The local file is not available in the synced folder';
    await DocLog.step(_sid, 'CONFLICT MODAL', 'ok', 'Conflict action selected: Keep Server Version').catch(() => {});
    setGridOpenButtonBusy(docIdStr, true, { busyText: 'Syncing...' });
    setGridRowComputedStatusState(docIdStr, GRID_SYNC_STATUS.SYNCING, 'Downloading latest server copy to the synced folder');

    try {
      const syncResult = await syncDocumentLocalCopy(doc, folderFallback, { overwrite: true });
      if (!syncResult || syncResult.success !== true) {
        setGridOpenButtonBusy(docIdStr, false);
        await refreshGridDocumentSyncStatusWithFallback(docIdStr, previousStatus, previousTitle);
        alert('Unable to replace the local file with the server version: ' + (syncResult?.error || 'Unknown error'));
        return;
      }

      setGridRowComputedStatusState(docIdStr, GRID_SYNC_STATUS.SYNCED, 'Local file is aligned with the latest saved server version');
      refreshGridDocumentSyncStatus(docIdStr).catch(() => {});
      setGridOpenButtonBusy(docIdStr, false);
    } catch (err) {
      setGridOpenButtonBusy(docIdStr, false);
      await refreshGridDocumentSyncStatusWithFallback(docIdStr, previousStatus, previousTitle);
      console.error('resolveConflictDocumentChoice keep-server sync failed:', err);
      alert('Unable to replace the local file with the server version: ' + (err?.message || 'Unknown error'));
      return;
    }

    return openFilePreview(doc, {
      skipVersionChoice: true,
      forcedIsOverwrite: false,
      modeSourceLabel: 'Keep Server Version'
    });
  }

  if (choice.action === 'keep-local') {
    await DocLog.step(_sid, 'CONFLICT MODAL', 'ok', 'Conflict action selected: Keep My Version').catch(() => {});
    return openFilePreview(doc, {
      skipVersionChoice: true,
      forcedIsOverwrite: true,
      modeSourceLabel: 'Keep My Version'
    });
  }

  await DocLog.step(_sid, 'CONFLICT MODAL', 'ok', 'Conflict action selected: Save as New Copy').catch(() => {});
  return openFilePreview(doc, {
    skipVersionChoice: true,
    forcedIsOverwrite: false,
    modeSourceLabel: 'Save as New Copy'
  });
}

function restoreGridOpenButtonContent(btn) {
  if (!btn) return;

  if (btn.dataset._origHtml !== undefined) {
    btn.innerHTML = btn.dataset._origHtml;
    return;
  }

  if (btn.classList.contains('action-icon-btn')) {
    return;
  }

  btn.textContent = (btn.dataset._origText || 'Open');
}

function setGridRowLockIconState(docId, isLocked, title, canCheckOut) {
  const icon = getGridRowLockIcon(docId);
  if (!icon) return;

  const resolvedCanCheckOut = isLocked
    ? (canCheckOut === undefined ? icon.dataset.checkoutAllowed === '1' : !!canCheckOut)
    : false;

  icon.dataset.locked = isLocked ? '1' : '0';
  icon.dataset.checkoutAllowed = resolvedCanCheckOut ? '1' : '0';
  icon.innerHTML = getKendoLockIconMarkup(isLocked);
  icon.style.display = isLocked ? 'inline-flex' : 'none';
  icon.style.cursor = resolvedCanCheckOut ? 'pointer' : 'default';
  icon.title = title || (isLocked ? 'Document opened by another user' : 'Document is unlocked');
  icon.setAttribute('aria-label', icon.title);
}

function setGridOpenButtonBusy(docId, isBusy, options = {}) {
  const btn = getGridRowViewButton(docId);
  if (!btn) return;

  const busyText = options.busyText || 'Opening...';
  const isIconButton = btn.classList.contains('action-icon-btn');
  if (isBusy) {
    if (btn.dataset._origText === undefined) btn.dataset._origText = btn.textContent || 'Open';
    if (btn.dataset._origHtml === undefined) btn.dataset._origHtml = btn.innerHTML || '';
    if (btn.dataset._origTitle === undefined) btn.dataset._origTitle = btn.title || '';
    if (btn.dataset._origDisabled === undefined) btn.dataset._origDisabled = btn.disabled ? '1' : '0';
    if (btn.dataset._origCursor === undefined) btn.dataset._origCursor = btn.style.cursor || '';
    if (btn.dataset._origOpacity === undefined) btn.dataset._origOpacity = btn.style.opacity || '';

    btn.disabled = true;
    if (!isIconButton) btn.textContent = busyText;
    btn.title = 'Please wait...';
    btn.style.cursor = 'wait';
    btn.style.opacity = '0.7';

    if (options.statusText) {
      setGridRowSyncStatusState(docId, {
        visible: true,
        text: options.statusText,
        state: options.statusState || 'pending'
      });
    }
    return;
  }

  // If this document is locked (checked-in), keep disabled.
  if (btn.dataset._locked === '1') {
    btn.disabled = true;
    restoreGridOpenButtonContent(btn);
    btn.title = btn.dataset._origTitle || btn.title || ('Document opened by ' + getCurrentUserDisplayName());
    btn.style.cursor = 'not-allowed';
    btn.style.opacity = '0.6';
    return;
  }

  // Restore previous state.
  const origDisabled = btn.dataset._origDisabled === '1';
  btn.disabled = origDisabled;
  restoreGridOpenButtonContent(btn);
  btn.title = (btn.dataset._origTitle || btn.title || 'Edit document');
  btn.style.cursor = btn.dataset._origCursor || (origDisabled ? 'not-allowed' : 'pointer');
  btn.style.opacity = btn.dataset._origOpacity || (origDisabled ? '0.6' : '1');
}

function lockGridOpenButtonUntilCheckout(docId, title) {
  const btn = getGridRowViewButton(docId);
  if (!btn) return;
  btn.dataset._locked = '1';
  btn.disabled = true;
  btn.style.cursor = 'not-allowed';
  btn.style.opacity = '0.6';
  if (title) btn.title = String(title);

  setGridRowLockIconState(
    docId,
    true,
    title || ('Opened by ' + getCurrentUserDisplayName()),
    true
  );
}

function unlockGridOpenButton(docId) {
  const btn = getGridRowViewButton(docId);
  if (!btn) return;
  btn.dataset._locked = '0';
  // Restore from original state captured when we first made it busy.
  setGridOpenButtonBusy(docId, false);
  // Force enabled if it was locked.
  btn.disabled = false;
  btn.style.cursor = 'pointer';
  btn.style.opacity = '1';
  btn.title = 'Edit document';

  setGridRowLockIconState(docId, false, 'Document is unlocked', false);
}

function updateCurrentPageDocLockState(docId, isLocked, checkedInBy = '', checkedInUserId = '') {
  const key = docId === undefined || docId === null ? '' : String(docId);
  if (!key || !currentPageDocMap.has(key)) return;

  if (!isLocked) {
    closedDocsKeepEditEnabled.delete(key);
  }

  const existing = currentPageDocMap.get(key) || {};
  currentPageDocMap.set(key, Object.assign({}, existing, {
    isCheckedIn: isLocked ? 1 : 0,
    checkedInBy: isLocked ? checkedInBy : '',
    checkedInUserId: isLocked ? checkedInUserId : ''
  }));
}

function updateCurrentPageDocVersionState(docId, version) {
  const key = docId === undefined || docId === null ? '' : String(docId);
  const normalizedVersion = version === undefined || version === null ? '' : String(version).trim();
  if (!key || !normalizedVersion) return;

  if (currentPageDocMap.has(key)) {
    const existing = currentPageDocMap.get(key) || {};
    currentPageDocMap.set(key, Object.assign({}, existing, {
      version: normalizedVersion
    }));
  }

  try {
    const row = document.querySelector(`tr.document-item-row[data-doc-id="${CSS.escape(key)}"]`);
    const badge = row ? row.querySelector('.doc-version-badge') : null;
    if (badge) {
      badge.textContent = `V${normalizedVersion}`;
      badge.title = 'Document version';
    }
  } catch (_) { }

  try {
    const viewItems = currentDocumentsGrid?.dataSource?.view?.() || [];
    viewItems.forEach((item) => {
      const itemId = item?.id === undefined || item?.id === null ? '' : String(item.id);
      if (itemId !== key) return;
      if (typeof item.set === 'function') {
        item.set('version', normalizedVersion);
      } else {
        item.version = normalizedVersion;
      }
    });
  } catch (_) { }
}

function getFailedStatusMessageForDoc(docId, fallbackMessage = 'Local document changes failed to upload to the server') {
  const key = docId === undefined || docId === null ? '' : String(docId);
  if (!key) return fallbackMessage;

  const currentDoc = currentPageDocMap.get(key) || null;
  const currentTitle = currentDoc?._syncState?.title;
  const currentStatus = normalizeGridSyncStatus(currentDoc?._syncState?.status);

  if (currentStatus === GRID_SYNC_STATUS.FAILED && currentTitle) {
    return currentTitle;
  }

  return fallbackMessage;
}
// Track which documents have had their version history loaded
const versionLoadedForDoc = {};
// Track which documents have had their audit history loaded
const auditLoadedForDoc = {};
// Track which documents have had their shared-to list loaded
const sharedLoadedForDoc = {};
// Track which documents have had their linked list loaded
const linkedLoadedForDoc = {};

/* -------------------------------------------------------------------------- */
/*                     🔹 FILE UPLOAD RESTRICTIONS CONFIG                     */
/* -------------------------------------------------------------------------- */
// Allow all file types EXCEPT .exe (executable files)
const RESTRICTED_EXTENSIONS = ['exe'];

/**
 * Check if a file extension is allowed for upload
 * @param {string} filename - The filename to check
 * @returns {boolean} - True if allowed, false otherwise
 */
function isFileExtensionAllowed(filename) {
  const ext = filename.split('.').pop().toLowerCase();
  return !RESTRICTED_EXTENSIONS.includes(ext);
}

/**
 * Get restricted extensions list
 * @returns {string} - Comma-separated list of restricted extensions
 */
function getRestrictedExtensionsText() {
  return RESTRICTED_EXTENSIONS.map(ext => `.${ext}`).join(', ');
}

/**
 * Format bytes into human-readable string
 * @param {number} bytes
 */
function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(Math.abs(bytes)) / Math.log(k));
  const value = bytes / Math.pow(k, i);
  return `${Math.round(value * 100) / 100} ${sizes[i]}`;
}

function getDocumentFileName(doc, fallbackName = '') {
  const primaryName = String(
    doc?.name || doc?.documentName || doc?.fileName || fallbackName || ''
  ).trim();

  if (getFileExtension(primaryName)) {
    return primaryName;
  }

  const fallbackExt = [
    doc?.url,
    doc?.originalUrl,
    doc?.documentUrl,
    doc?.fileUrl,
    doc?.fileName,
    doc?.documentName
  ]
    .map((value) => getFileExtension(value))
    .find(Boolean);

  if (primaryName && fallbackExt) {
    return `${primaryName}.${fallbackExt}`;
  }

  if (primaryName) {
    return primaryName;
  }

  const fallbackId = doc?.id ? `document_${doc.id}` : 'document';
  return fallbackExt ? `${fallbackId}.${fallbackExt}` : fallbackId;
}

/* -------------------------------------------------------------------------- */
/*                            🔹 SESSION HANDLING                             */
/* -------------------------------------------------------------------------- */

ipcRenderer.on('session-data', (_, data) => {
  // Session changed; user-info cache may be stale.
  cachedUserInfo = null;
  cachedUserInfoPromise = null;
  localStorage.setItem('userData', JSON.stringify(data));
  handleSessionLoad(data);
});

// Listen for file-closed event from main process and keep the document locked
// until the user explicitly checks it out from the Access column.
ipcRenderer.on('file-closed', async (_, { docId, localFilePath }) => {
  try {
    if (docId) {
      const docIdStr = docId === undefined || docId === null ? '' : String(docId);
      const _sid = _docLogSessionByDocId.get(docIdStr) || null;
      const checkedInBy = getCurrentUserDisplayName();
      const checkedInUserId = getCurrentUserId();
      const keepEditEnabled = shouldKeepEditEnabledAfterClose(docIdStr);

      closedDocsPendingCheckout.add(docIdStr);
      updateCurrentPageDocLockState(docIdStr, true, checkedInBy, checkedInUserId);

      if (keepEditEnabled) {
        if (!activeUploadingDocIds.has(docIdStr)) {
          syncGridOpenButtonToDocumentState(docIdStr);
        }
      } else {
        lockGridOpenButtonUntilCheckout(docIdStr, GRID_PENDING_CHECKOUT_TITLE);
      }

      refreshGridDocumentSyncStatus(docIdStr).catch(() => {});

      await DocLog.step(
        _sid,
        'FILE CLOSED',
        'ok',
        keepEditEnabled
          ? `Local file closed${localFilePath ? `: ${localFilePath}` : ''} — edit remains enabled because the document is already checked out by you`
          : `Local file closed${localFilePath ? `: ${localFilePath}` : ''} — waiting for manual checkout from Access column`
      );
    }
  } catch (err) {
    console.error('❌ Error handling file-closed event:', err);
  }
});

/**
 * Show 'Uploading...' in the Status column while a version upload is in progress.
 * The edit/open button stays disabled because the document is still checked out.
 */
ipcRenderer.on('file-version-uploading', (_evt, { docId, source }) => {
  try {
    if (!docId) return;
    const docIdStr = String(docId);
    const uploadSource = String(source || 'watcher').toLowerCase();
    const isRetryUpload = uploadSource === 'retry';
    activeUploadingDocIds.add(docIdStr);
    // Log upload start
    const _sid = _docLogSessionByDocId.get(docIdStr) || null;
    DocLog.step(
      _sid,
      'UPLOAD START',
      'ok',
      isRetryUpload
        ? 'Manual retry started — uploading failed document as a new version'
        : 'User saved — uploading new version to server'
    ).catch(() => {});

    setGridRowComputedStatusState(
      docIdStr,
      GRID_SYNC_STATUS.UPLOADING,
      isRetryUpload
        ? 'Retrying failed upload as a new version'
        : 'Document changes are currently uploading to the server'
    );

    if (isRetryUpload) {
      setGridOpenButtonBusy(docIdStr, true, { busyText: 'Retrying...' });
      return;
    }

    const btn = getGridRowViewButton(docIdStr);
    if (btn) {
      btn.title = 'Saving new version to server…';
      btn.style.opacity = '0.7';
      btn.disabled = true;
    }

    // Also update the lock icon tooltip so it's clear what's happening.
    const icon = getGridRowLockIcon(docIdStr);
    if (icon) icon.title = 'Uploading new version…';
  } catch (_) { }
});

/**
 * Restore the locked-open state after the upload finishes.
 * Status messages are shown in the Status column instead of the Actions column.
 */
ipcRenderer.on('file-version-uploaded', (_evt, { docId, success, source, version }) => {
  try {
    if (!docId) return;
    const docIdStr = String(docId);
    const uploadSource = String(source || 'watcher').toLowerCase();
    const isRetryUpload = uploadSource === 'retry';
    activeUploadingDocIds.delete(docIdStr);
    const _sid = _docLogSessionByDocId.get(docIdStr) || null;

    if (success && version !== undefined && version !== null && String(version).trim()) {
      updateCurrentPageDocVersionState(docIdStr, version);
    }

    if (!success) {
      // Log upload failure
      DocLog.step(
        _sid,
        'UPLOAD DONE',
        'fail',
        isRetryUpload
          ? 'Retry upload to server failed'
          : 'Version upload to server FAILED — document remains locked until manual checkout'
      ).catch(() => {});
    } else {
      // Log upload success
      DocLog.step(
        _sid,
        'UPLOAD DONE',
        'ok',
        isRetryUpload
          ? 'Retry upload completed successfully'
          : 'New version uploaded to server successfully'
      ).catch(() => {});
    }
    const btn = getGridRowViewButton(docIdStr);
    const icon = getGridRowLockIcon(docIdStr);
    const hasLocalCloseSignal = closedDocsPendingCheckout.has(docIdStr);
    const keepEditEnabled = hasLocalCloseSignal && shouldKeepEditEnabledAfterClose(docIdStr);

    if (isRetryUpload) {
      setGridOpenButtonBusy(docIdStr, false);

      if (!success) {
        refreshGridDocumentSyncStatus(docIdStr).catch(() => {
          setGridRowComputedStatusState(docIdStr, GRID_SYNC_STATUS.FAILED, getFailedStatusMessageForDoc(docIdStr));
        });
        return;
      }

      setGridRowComputedStatusState(docIdStr, GRID_SYNC_STATUS.SYNCED, 'Local file is aligned with the latest saved server version');
      refreshGridDocumentSyncStatus(docIdStr).catch(() => {});
      return;
    }

    if (!success) {
      if (keepEditEnabled) {
        syncGridOpenButtonToDocumentState(docIdStr);
      } else if (hasLocalCloseSignal) {
        lockGridOpenButtonUntilCheckout(docIdStr, GRID_PENDING_CHECKOUT_TITLE);
      } else if (btn) {
        btn.title = 'Version upload failed — file is still open';
        btn.style.opacity = '0.7';
        btn.disabled = true;
      }

      setGridRowComputedStatusState(docIdStr, GRID_SYNC_STATUS.FAILED, 'Local document changes failed to upload to the server');

      return;
    }

    if (keepEditEnabled) {
      syncGridOpenButtonToDocumentState(docIdStr);
    } else if (hasLocalCloseSignal) {
      lockGridOpenButtonUntilCheckout(docIdStr, GRID_PENDING_CHECKOUT_TITLE);
    } else if (btn) {
      // Success — restore locked-open appearance
      btn.title = 'Document is open — waiting for file to close';
      btn.style.opacity = '0.6';
      btn.disabled = true;
    }

    // Update lock icon tooltip
    if (icon && !hasLocalCloseSignal) icon.title = 'Opened by ' + getCurrentUserDisplayName();

    setGridRowComputedStatusState(docIdStr, GRID_SYNC_STATUS.SYNCED, 'Local file is aligned with the latest saved server version');

    // --- Update grid row: Last Modified Date & Last Modified By (local temporary values)
    try {
      const row = document.querySelector(`tr.document-item-row[data-doc-id="${docIdStr}"]`);
      if (row) {
        const now = new Date();
        const formattedNow = formatDateTime(now);

        // Determine full name of current user (best-effort: cachedUserInfo -> session -> userData)
        let fullName = '';
        try {
          fullName = getUserFullName(cachedUserInfo) || localStorage.getItem('session.userFullName') || '';
        } catch (_) { fullName = ''; }
        if (!fullName) {
          try {
            const ud = JSON.parse(localStorage.getItem('userData') || '{}');
            fullName = getUserFullName(ud) || ud?.userDetails?.Name || ud?.userDetails?.fullName || '';
          } catch (_) { fullName = ''; }
        }

        const modifiedDateCell = row.querySelector('.doc-modified-date-cell');
        const modifiedByCell = row.querySelector('.doc-modified-by-cell');

        if (modifiedDateCell) {
          modifiedDateCell.textContent = formattedNow;
          modifiedDateCell.title = formattedNow;
        }
        if (modifiedByCell) {
          modifiedByCell.textContent = fullName || '--';
        }

        if (!modifiedDateCell || !modifiedByCell) {
          // Fallback: try to detect header indexes and update by nth-child
          const table = row.closest('table');
          if (table) {
            const ths = Array.from(table.querySelectorAll('th'));
            let modDateIdx = -1; let modByIdx = -1;
            ths.forEach((th, i) => {
              const txt = (th.textContent || '').toLowerCase();
              if (txt.includes('modified date')) modDateIdx = i;
              if (txt.includes('modified by')) modByIdx = i;
            });
            if (modDateIdx !== -1) {
              const cell = row.querySelector(`td:nth-child(${modDateIdx + 1})`);
              if (cell) { cell.textContent = formattedNow; cell.title = formattedNow; }
            }
            if (modByIdx !== -1) {
              const cell = row.querySelector(`td:nth-child(${modByIdx + 1})`);
              if (cell) cell.textContent = fullName || '--';
            }
          }
        }

        try { row.dataset.modifiedDate = now.toISOString(); row.dataset.modifiedBy = fullName || ''; } catch (_) { }
      }
    } catch (uiErr) {
      console.warn('Failed to update modified columns after upload:', uiErr);
    }
  } catch (_) { }
});

async function loadSession() {
  try {
    const data = await ipcRenderer.invoke('get-session-data');
    if (!data) {
      console.warn('Session expired — redirecting to login.');

      // If this is an Outlook popup window, redirect the popup itself to the
      // login page (preserving the Outlook params) so the user can log in and
      // then continue attaching — without touching the main window at all.
      const _isOutlookPopup = window.outlookMode &&
        (new URLSearchParams(window.location.search).get('outlookPopup') === '1');
      if (_isOutlookPopup) {
        try {
          const _curParams = new URLSearchParams(window.location.search);
          const _loginUrl = new URL('../login/login.html', window.location.href);
          _loginUrl.searchParams.set('outlookPopup', '1');
          const _sub = _curParams.get('outlookEmailSubject');
          if (_sub) _loginUrl.searchParams.set('outlookEmailSubject', _sub);
          window.location.href = _loginUrl.toString();
        } catch (_e) {
          window.location.href = '../login/login.html?outlookPopup=1';
        }
        return;
      }

      try {
        await ipcRenderer.invoke('logout-perform');
      } catch (_) {
        ipcRenderer.send('logout');
      }
      return;
    }
    // Session refreshed; clear cached user info so it can be re-hydrated.
    cachedUserInfo = null;
    cachedUserInfoPromise = null;
    localStorage.setItem('userData', JSON.stringify(data));
    handleSessionLoad(data);
  } catch (err) {
  }
}

function handleSessionLoad(data) {
  const userInfoEl = document.getElementById('userInfo');
  if (userInfoEl) userInfoEl.textContent = `Welcome, ${data.userDetails?.Name || 'User'} 👋`;
  // Best-effort restore of avatar letter from stored full name.
  try {
    const fullName = localStorage.getItem('session.userFullName') || '';
    if (fullName) setProfileAvatarLetter(pickAvatarLetter(fullName), fullName);
  } catch (_) { }
}

/* -------------------------------------------------------------------------- */
/*                        🔹 LOAD COMPANIES + SELECT                          */
/* -------------------------------------------------------------------------- */

async function loadCompanies() {
  const companyDropdown = document.getElementById('companyDropdown');
  companyDropdown.innerHTML = '<option>Loading...</option>';

  try {
    const token = localStorage.getItem('session.dmsToken');
    const appId = localStorage.getItem('session.dmsAppId');
    const userData = JSON.parse(localStorage.getItem('userData'));
    const userId =
      userData?.userDetails?.userDetails?.Id ||
      userData?.userDetails?.data?.userDetails?.Id ||
      userData?.userDetails?.Id;

    try {
      if (userId) localStorage.setItem('session.userId', String(userId).trim());
    } catch (_) { }

    if (!token || !userId) {
      companyDropdown.innerHTML = '<option>Session expired — login again</option>';
      return;
    }

    const baseUrl = config.get('UMM_SERVICE_URL');
    const apiUrl = `${baseUrl}${routes.UMM_GetCompaniesAppByUser}/${userId}?appId=${appId}`;

    const res = await axios.get(apiUrl, { headers: { Authorization: token } });
    const companies = res.data?.data || [];

    companyDropdown.innerHTML = '';

    if (!companies.length) {
      companyDropdown.innerHTML = '<option>No companies found</option>';
      return;
    }

    companies.forEach(item => {
      const c = item.company;
      const opt = document.createElement('option');
      opt.value = c.companyId;
      opt.textContent = c.name;
      companyDropdown.appendChild(opt);
    });

    // 🔹 Check if a company was previously selected
    const savedCompanyId = localStorage.getItem('session.selectedCompanyId');
    let selectedCompany = null;

    if (savedCompanyId) {
      // Try to find the previously selected company (compare as strings to avoid type mismatch)
      selectedCompany = companies.find(x => String(x.company.companyId) === String(savedCompanyId));

    }

    // If no saved company or it's not found, use the default company
    if (!selectedCompany) {
      selectedCompany = companies.find(x => x.isDefault) || companies[0];
    }

    const companyId = selectedCompany.company.companyId;
    const ClientId = selectedCompany.company.clientId;
    const companyName = selectedCompany.company.name;

    localStorage.setItem('session.selectedCompanyId', companyId);
    localStorage.setItem('session.selectedCompanyName', companyName);
    localStorage.setItem('session.clientid', ClientId);
    companyDropdown.value = companyId;



    // Load folders for the selected company
    await loadFolders(companyId);

    // Set up company change handler (only add once to avoid duplicate listeners)
    // Remove any previous listeners by cloning the element
    const newDropdown = companyDropdown.cloneNode(true);
    companyDropdown.parentElement.replaceChild(newDropdown, companyDropdown);
    const updatedDropdown = document.getElementById('companyDropdown');

    // Ensure the replaced dropdown reflects the selected company visually
    try {
      updatedDropdown.value = companyId;
      const optToSelect = Array.from(updatedDropdown.options).find(o => String(o.value) === String(companyId));
      if (optToSelect) optToSelect.selected = true;
    } catch (e) {
      console.warn('Could not set selected option on updated dropdown:', e);
    }

    updatedDropdown.addEventListener('change', async (e) => {
      const selectedId = e.target.value;
      const name = e.target.options[e.target.selectedIndex].text;


      localStorage.setItem('session.selectedCompanyId', selectedId);
      localStorage.setItem('session.selectedCompanyName', name);

      // Reset UI state
      documentsContainer.innerHTML = '<p>🔄 Loading folders...</p>';
      selectedFolderName.textContent = 'Select a folder to upload document';
      folderContainer.innerHTML = '';
      folderContainer.style.opacity = '0.5';
      paginationContainer.innerHTML = '';

      // Reset current state
      currentFolder = null;
      currentFolderDocs = [];
      currentPage = 1;
      try { localStorage.removeItem(FETCHED_CHILDREN_STORAGE_KEY); } catch (_) { }
      // Re-check permission for new company
      // oisSyncZipPermission = false;
      try {
        await checkOisSyncPermissions();

      } catch (err) {
        console.warn('⚠️ Failed to update oisSyncZipPermission after company change:', err);
      }

      // Load folders for new company
      await loadFolders(selectedId);

      // Reset documents display
      documentsContainer.innerHTML = '<p>No documents to display.</p>';
    });

  } catch (err) {
    console.error('❌ Error loading companies:', err);
    companyDropdown.innerHTML = '<option>Error loading companies</option>';

    // Add retry button
    const retryBtn = document.createElement('button');
    retryBtn.textContent = '🔄 Retry Loading Companies';
    retryBtn.style.margin = '10px';
    retryBtn.style.padding = '8px 12px';
    retryBtn.onclick = () => {
      retryBtn.remove();
      loadCompanies();
    };
    companyDropdown.parentElement.appendChild(retryBtn);
  }
}

/* -------------------------------------------------------------------------- */
/*                          🔹 LOAD FOLDERS (RECURSIVE)                       */
/* -------------------------------------------------------------------------- */

// Persist expanded state so refreshes (e.g., after uploads) keep the same open nodes.
const EXPANDED_FOLDERS_STORAGE_KEY = 'explorer.expandedFolderIds';

function readExpandedFolderIdsFromStorage() {
  try {
    const raw = localStorage.getItem(EXPANDED_FOLDERS_STORAGE_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return new Set();
    return new Set(arr.map(x => String(x)).filter(Boolean));
  } catch (_) {
    return new Set();
  }
}

let expandedFolderIds = readExpandedFolderIdsFromStorage();

function persistExpandedFolderIds() {
  try {
    localStorage.setItem(EXPANDED_FOLDERS_STORAGE_KEY, JSON.stringify(Array.from(expandedFolderIds)));
  } catch (_) {
    // ignore
  }
}

function snapshotExpandedFolderIdsFromDom(maxCount = 200) {
  const next = new Set();
  try {
    const nodes = folderContainer ? folderContainer.querySelectorAll('.folder-node') : [];
    for (const node of nodes) {
      if (next.size >= maxCount) break;
      const nameEl = node.querySelector(':scope > .folder-label .folder-name');
      const id = nameEl?.getAttribute('data-folder-id');
      if (!id) continue;
      const subUl = node.querySelector(':scope > ul.folder-tree');
      const isExpanded = !!(subUl && subUl.style.display === 'block');
      if (isExpanded) next.add(String(id));
    }
  } catch (_) {
    // ignore
  }
  return next;
}

function setFolderExpanded(folderId, isExpanded) {
  const id = folderId === undefined || folderId === null ? '' : String(folderId);
  if (!id) return;
  if (isExpanded) expandedFolderIds.add(id);
  else expandedFolderIds.delete(id);
  persistExpandedFolderIds();
}

function waitMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function expandFolderIfPresent(folderId, options = {}) {
  const id = folderId === undefined || folderId === null ? '' : String(folderId);
  if (!id) return false;

  const timeoutMs = Math.max(500, Number(options.timeoutMs) || 8000);
  const t0 = Date.now();

  const folderNameEl = document.querySelector(`.folder-name[data-folder-id="${CSS.escape(id)}"]`);
  if (!folderNameEl) return false;

  const folderNode = folderNameEl.closest('.folder-node');
  if (!folderNode) return false;

  const toggleIcon = folderNode.querySelector(':scope > .folder-label .toggle-icon');
  if (!toggleIcon || !toggleIcon.textContent) return false;

  // Already expanded?
  const existingSubUl = folderNode.querySelector(':scope > ul.folder-tree');
  if (existingSubUl && existingSubUl.style.display === 'block') return true;

  // Kick expansion (this may lazily fetch children)
  try { toggleIcon.click(); } catch (_) { return false; }

  // Wait for API loading (if any) + subtree render
  while (Date.now() - t0 < timeoutMs) {
    const loading = folderNode.dataset.loadingChildren === '1';
    const subUl = folderNode.querySelector(':scope > ul.folder-tree');
    const expandedNow = !!(subUl && subUl.style.display === 'block');
    if (!loading && expandedNow) return true;
    if (!loading && !subUl && (toggleIcon.textContent === '' || toggleIcon.textContent === '▶')) return false;
    await waitMs(60);
  }
  return false;
}

async function restoreExpandedFoldersFromState(options = {}) {
  const maxPasses = Math.max(1, Number(options.maxPasses) || (expandedFolderIds.size + 3));
  if (!expandedFolderIds || expandedFolderIds.size === 0) return;

  // Try to expand from top to bottom. Nodes not yet in DOM will be retried after parents expand.
  for (let pass = 0; pass < maxPasses; pass++) {
    let progressed = 0;
    for (const id of Array.from(expandedFolderIds)) {
      // eslint-disable-next-line no-await-in-loop
      const ok = await expandFolderIfPresent(id, { timeoutMs: 6000 });
      if (ok) progressed++;
    }
    if (progressed === 0) break;
  }
}

function buildUserMyFolderLeftPath(companyId, level, parentId) {
  const params = new URLSearchParams();
  params.set('companyId', String(companyId));
  if (level !== undefined && level !== null) params.set('level', String(level));
  // If parentId is null/undefined, omit it from the query entirely.
  if (parentId !== undefined && parentId !== null) params.set('parentId', String(parentId));
  return `Category/user-myfolder-left?${params.toString()}`;
}

async function fetchUserMyFolderLeft(companyId, level, parentId) {
  const token = localStorage.getItem('session.dmsToken');
  if (!token) throw new Error('Authorization token missing.');

  const apiUrl = config.getApiUrl(buildUserMyFolderLeftPath(companyId, level, parentId));
  const res = await axios.get(apiUrl, { headers: { Authorization: token } });
  const payload = res?.data;
  let folders = payload?.data ?? payload;
  if (!Array.isArray(folders) && Array.isArray(payload)) folders = payload;
  if (!Array.isArray(folders)) folders = [];
  if (parentId !== undefined && parentId !== null) {
    const parentIdStr = String(parentId);
    const wrapper = folders.find(f => f && (String(f.id ?? f.categoryId ?? '') === parentIdStr));
    if (wrapper && (Array.isArray(wrapper.children) || Array.isArray(wrapper.Children))) {
      const wrapperChildren = wrapper.children || wrapper.Children;
      folders = Array.isArray(wrapperChildren) ? wrapperChildren : [];
    }
  }

  return folders;
}

async function loadFolders(companyId) {
  loading.style.display = 'block';
  folderContainer.style.display = 'none'; // Hide container while loading

  try {
    // Initial load: level=2, parentId=null (as requested)
    allFolders = await fetchUserMyFolderLeft(companyId, 4, null);
    // Store folder tree data globally for search navigation
    window.folderTreeData = allFolders;


    // Clear previous content
    folderContainer.innerHTML = '';

    if (!allFolders.length) {
      folderContainer.innerHTML = '<p>No folders found.</p>';
      folderContainer.style.display = 'block';
      return;
    }

    // Build and append the tree
    const tree = buildFolderTree(allFolders);
    folderContainer.appendChild(tree);

    // Restore previously expanded nodes before restoring selection.
    // This is important because deeper folders are loaded lazily only when parents are expanded.
    try {
      await restoreExpandedFoldersFromState({ maxPasses: 30 });
    } catch (_) { }

    // Force a reflow to ensure rendering
    folderContainer.offsetHeight;

    // Show the container with animation
    folderContainer.style.display = 'block';
    folderContainer.style.opacity = '0';
    folderContainer.style.transition = 'opacity 0.3s ease';

    // Trigger fade-in effect
    setTimeout(() => {
      folderContainer.style.opacity = '1';
    }, 10);

    // Initialize folder search functionality
    initializeFolderSearch();

    // Restore previously selected folder if available
    try {
      const lastFolderId = localStorage.getItem('explorer.selectedFolderId');
      if (lastFolderId) {
        // Use expandAndSelectFolder to properly expand parent folders and select
        if (typeof window.expandAndSelectFolder === 'function') {
          setTimeout(() => {
            window.expandAndSelectFolder(lastFolderId).then(success => {
            });
          }, 100); // Small delay to ensure DOM is ready
        } else {
          // Fallback to old method
          const targetFolder = findFolderById(lastFolderId);
          if (targetFolder) {
            const node = folderContainer.querySelector(`.folder-name[data-folder-id="${lastFolderId}"]`);
            if (node && typeof node.click === 'function') {
              node.click();
            } else {
              showFolderDocuments(targetFolder);
            }
          }
        }
      }
    } catch (restoreErr) {
      console.warn('Failed to restore last folder selection:', restoreErr);
    }




  } catch (err) {
    console.error('❌ Failed to load folders:', err);
    folderContainer.innerHTML = `<p>❌ Failed to load folders: ${err.message}</p>`;
    folderContainer.style.display = 'block';
  } finally {
    loading.style.display = 'none';
  }
}

/**
 * Refresh folder tree and restore previously selected folder
 * Called after successful folder creation or other tree modifications
 */
window.refreshFolderTree = async function (options = {}) {
  try {
    const previouslySelectedFolderId = currentFolder?.id;
    const companyId = localStorage.getItem('session.selectedCompanyId');

    // Snapshot expanded state from current DOM before changing the tree.
    try {
      expandedFolderIds = snapshotExpandedFolderIdsFromDom();
      persistExpandedFolderIds();
    } catch (_) { }

    if (!companyId) {
      console.warn('⚠️ No company ID found for refresh');
      return;
    }

    const targetFolderId = options && options.targetFolderId ? String(options.targetFolderId) : null;
    const forceFull = options && options.forceFullReload === true;

    // If caller requested a targeted refresh for a specific folder, try to update only that node.
    if (targetFolderId && !forceFull) {
      try {
        // Find the folder name element in DOM; if not present, fall back to full reload.
        const folderNameEl = document.querySelector(`.folder-name[data-folder-id="${CSS.escape(targetFolderId)}"]`);
        if (!folderNameEl) {
          // Node not present (maybe tree not materialized) — fall back to full reload
          try { localStorage.removeItem(FETCHED_CHILDREN_STORAGE_KEY); } catch (_) { }
          await loadFolders(companyId);
        } else {
          const folderNode = folderNameEl.closest('.folder-node');
          if (!folderNode) {
            try { localStorage.removeItem(FETCHED_CHILDREN_STORAGE_KEY); } catch (_) { }
            await loadFolders(companyId);
          } else {
            // Fetch only this folder's immediate children from API
            let children = [];
            try {
              children = await fetchUserMyFolderLeft(companyId, 2, targetFolderId);
              // Persist fetched children so future expands are fast
              persistFetchedChildren(targetFolderId, Array.isArray(children) ? children : []);
            } catch (err) {
              console.warn('⚠️ Failed to fetch children for targeted refresh:', err?.message || err);
              // On failure, fall back to full reload so UI isn't inconsistent
              try { localStorage.removeItem(FETCHED_CHILDREN_STORAGE_KEY); } catch (_) { }
              await loadFolders(companyId);
              // Restore expanded state and selection below
              try { await restoreExpandedFoldersFromState({ maxPasses: 30 }); } catch (_) { }
              if (previouslySelectedFolderId) {
                setTimeout(() => {
                  try {
                    const el = document.querySelector(`.folder-name[data-folder-id="${CSS.escape(String(previouslySelectedFolderId))}"]`);
                    const label = el ? el.closest('.folder-label') : null;
                    if (label && typeof label.click === 'function') {
                      label.click();
                    } else if (typeof window.expandAndSelectFolder === 'function') {
                      window.expandAndSelectFolder(previouslySelectedFolderId);
                    }
                  } catch (_) { }
                }, 250);
              }
              return;
            }

            // Update in-memory tree data
            try {
              const folderObj = findFolderById(targetFolderId);
              if (folderObj) {
                folderObj.children = Array.isArray(children) ? children : [];
                folderObj.__childrenLoaded = true;
              }
            } catch (_) { }

            // Update DOM: replace or append child subtree
            try {
              const existingSubUl = folderNode.querySelector(':scope > ul.folder-tree');
              const parentLocalPath = folderNode.querySelector(':scope > .folder-label')?.dataset?.localPath || null;

              // Compute depth as number of ancestor .folder-node elements (approximate)
              let depth = 0;
              try {
                let p = folderNode;
                while (p && (p = p.parentElement ? p.parentElement.closest('.folder-node') : null)) {
                  depth++;
                }
              } catch (_) { depth = 0; }

              const newSubUl = buildFolderTree(Array.isArray(children) ? children : [], false, depth + 1, parentLocalPath);
              newSubUl.style.display = 'block';
              if (existingSubUl) {
                existingSubUl.replaceWith(newSubUl);
              } else {
                folderNode.appendChild(newSubUl);
              }

              // Ensure UI shows expanded state
              const toggleIcon = folderNode.querySelector(':scope > .folder-label .toggle-icon');
              if (toggleIcon) toggleIcon.textContent = '▼';
              setFolderExpanded(targetFolderId, true);
            } catch (domErr) {
              console.warn('⚠️ Failed to update folder subtree in DOM:', domErr?.message || domErr);
              try { localStorage.removeItem(FETCHED_CHILDREN_STORAGE_KEY); } catch (_) { }
              await loadFolders(companyId);
            }
          }
        }

        // Re-apply expansions and restore selection if needed
        try { await restoreExpandedFoldersFromState({ maxPasses: 30 }); } catch (_) { }
        if (previouslySelectedFolderId) {
          setTimeout(() => {
            try {
              const el = document.querySelector(`.folder-name[data-folder-id="${CSS.escape(String(previouslySelectedFolderId))}"]`);
              const label = el ? el.closest('.folder-label') : null;
              if (label && typeof label.click === 'function') {
                label.click();
              } else if (typeof window.expandAndSelectFolder === 'function') {
                window.expandAndSelectFolder(previouslySelectedFolderId);
              }
            } catch (_) { }
          }, 250);
        }

        return;
      } catch (err) {
        console.warn('⚠️ Targeted refresh failed, falling back to full reload:', err?.message || err);
        try { localStorage.removeItem(FETCHED_CHILDREN_STORAGE_KEY); } catch (_) { }
        await loadFolders(companyId);
      }
    }

    // Default: full reload (clear per-folder cache and load everything)
    try { localStorage.removeItem(FETCHED_CHILDREN_STORAGE_KEY); } catch (_) { }
    await loadFolders(companyId);

    // Re-apply expanded nodes after reload
    try {
      await restoreExpandedFoldersFromState({ maxPasses: 30 });
    } catch (_) { }

    // Restore previously selected folder if available
    if (previouslySelectedFolderId) {
      setTimeout(() => {
        try {
          const el = document.querySelector(`.folder-name[data-folder-id="${CSS.escape(String(previouslySelectedFolderId))}"]`);
          const label = el ? el.closest('.folder-label') : null;
          if (label && typeof label.click === 'function') {
            label.click();
          } else if (typeof window.expandAndSelectFolder === 'function') {
            window.expandAndSelectFolder(previouslySelectedFolderId);
          } else {
            console.warn('⚠️ Could not restore selection after refresh');
          }
        } catch (e) {
          console.warn('⚠️ Could not restore selection after refresh', e);
        }
      }, 250);
    }
  } catch (err) {
    console.error('❌ Error refreshing folder tree:', err);
  }
};

/* -------------------------------------------------------------------------- */
/*                        🔹 FOLDER SEARCH FUNCTIONALITY                      */
/* -------------------------------------------------------------------------- */

function initializeFolderSearch() {
  if (!folderSearch) return;

  // Add clear search functionality
  const clearSearchBtn = document.createElement('button');
  clearSearchBtn.innerHTML = '✖';
  clearSearchBtn.className = 'clear-search-btn';
  clearSearchBtn.title = 'Clear search';
  clearSearchBtn.style.display = 'none';

  // Insert clear button after search input
  folderSearch.parentElement.style.position = 'relative';
  folderSearch.parentElement.appendChild(clearSearchBtn);

  clearSearchBtn.addEventListener('click', () => {
    folderSearch.value = '';
    filterFolders('');
    clearSearchBtn.style.display = 'none';
  });

  folderSearch.addEventListener('input', (e) => {
    const searchTerm = e.target.value.toLowerCase().trim();

    // Show/hide clear button
    clearSearchBtn.style.display = searchTerm ? 'block' : 'none';

    filterFolders(searchTerm);
  });

  // Add placeholder text
  folderSearch.placeholder = '🔍 Search folders...';
}

function filterFolders(searchTerm) {
  const allFolderLabels = document.querySelectorAll('.folder-label');
  const allFolderNodes = document.querySelectorAll('.folder-node');

  // Reset all folders first
  allFolderNodes.forEach(node => {
    node.style.display = 'block';
    const folderNameEl = node.querySelector('.folder-name');
    if (folderNameEl) {
      folderNameEl.classList.remove('highlight');
    }
  });

  if (!searchTerm) {
    // Show all folders when search is empty, reset to default state
    allFolderNodes.forEach(node => {
      const subUl = node.querySelector('.folder-tree');
      if (subUl) {
        const isRootLevel = !node.parentElement.closest('.folder-node');
        subUl.style.display = isRootLevel ? 'block' : 'none';

        // Reset toggle icons
        const toggleIcon = node.querySelector('.toggle-icon');
        if (toggleIcon && toggleIcon.textContent) {
          toggleIcon.textContent = isRootLevel ? '▼' : '▶';
        }
      }
    });
    return;
  }

  // Find all matching folders
  const matchingNodes = [];
  allFolderLabels.forEach(label => {
    const folderNameEl = label.querySelector('.folder-name');
    const folderName = folderNameEl.textContent.toLowerCase();
    const folderNode = label.closest('.folder-node');

    if (folderName.includes(searchTerm)) {
      matchingNodes.push(folderNode);
      folderNameEl.classList.add('highlight');
    }
  });

  // Hide all folders first
  allFolderNodes.forEach(node => {
    node.style.display = 'none';
  });

  // Show matching folders and all their ancestors
  matchingNodes.forEach(matchingNode => {
    showFolderAndAncestors(matchingNode);
  });
}

function showFolderAndAncestors(folderNode) {
  if (!folderNode) return;

  // Show this folder
  folderNode.style.display = 'block';

  // Show and expand all parent folders
  let parent = folderNode.parentElement;
  while (parent) {
    if (parent.classList.contains('folder-tree')) {
      parent.style.display = 'block';

      // Find the parent folder node and show it
      const parentFolderNode = parent.parentElement;
      if (parentFolderNode && parentFolderNode.classList.contains('folder-node')) {
        parentFolderNode.style.display = 'block';

        // Update toggle icon to show expanded state
        const toggleIcon = parentFolderNode.querySelector('.toggle-icon');
        if (toggleIcon && toggleIcon.textContent) {
          toggleIcon.textContent = '▼';
        }
      }
    }
    parent = parent.parentElement;
  }
}

function expandParentFolders(folderNode) {
  let parent = folderNode.parentElement;

  while (parent) {
    if (parent.classList.contains('folder-tree')) {
      parent.style.display = 'block';

      // Find the toggle icon in the parent folder and update it to show expanded state
      const parentNode = parent.parentElement;
      if (parentNode && parentNode.classList.contains('folder-node')) {
        parentNode.style.display = 'block'; // Ensure parent node is visible
        const toggleIcon = parentNode.querySelector('.toggle-icon');
        if (toggleIcon && toggleIcon.textContent) {
          toggleIcon.textContent = '▼'; // Down arrow when expanded
        }
      }
    }
    parent = parent.parentElement;
  }
}

function persistFetchedChildren(folderId, children) {
  try {
    const raw = localStorage.getItem(FETCHED_CHILDREN_STORAGE_KEY);
    const store = raw ? JSON.parse(raw) : {};
    store[String(folderId)] = children;
    localStorage.setItem(FETCHED_CHILDREN_STORAGE_KEY, JSON.stringify(store));
  } catch (_) { }
}

function readFetchedChildren(folderId) {
  try {
    const raw = localStorage.getItem(FETCHED_CHILDREN_STORAGE_KEY);
    if (!raw) return null;
    const store = JSON.parse(raw);
    const children = store[String(folderId)];
    return Array.isArray(children) ? children : null;
  } catch (_) {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/*                        🔹 BUILD FOLDER TREE STRUCTURE                      */
/* -------------------------------------------------------------------------- */

function buildFolderTree(folders, isRootLevel = true, depth = 0, parentLocalPath = null) {
  const ul = document.createElement('ul');
  ul.className = 'folder-tree';

  if (!folders || !Array.isArray(folders)) {
    console.warn('⚠️ Invalid folders data provided to buildFolderTree');
    return ul;
  }

  folders.forEach(async (folder) => {
    if (!folder || typeof folder !== 'object') {
      console.warn('⚠️ Invalid folder object:', folder);
      return;
    }

    const li = document.createElement('li');
    li.className = 'folder-node';

    const childrenList = folder.children || folder.Children;
    const hasChildren = Array.isArray(childrenList) && childrenList.length > 0;

    // API optimization: only show toggle when userFolderPermissions.isChild === true
    // (fallback to legacy heuristics only when isChild info is not present)
    let hasIsChildInfo = false;
    let isChildPermission = false;
    const perm = folder.userFolderPermissions;
    if (perm && typeof perm === 'object') {
      if (Array.isArray(perm)) {
        hasIsChildInfo = perm.some(p => p && (p.isChild !== undefined || p.IsChild !== undefined));
        isChildPermission = perm.some(p => p && (p.isChild === true || p.IsChild === true));
      } else {
        hasIsChildInfo = (perm.isChild !== undefined || perm.IsChild !== undefined);
        isChildPermission = (perm.isChild === true || perm.IsChild === true);
      }
    }

    const legacyCanHaveChildren = !!(
      hasChildren ||
      folder.hasChildren === true ||
      folder.hasChild === true ||
      folder.childCount > 0 ||
      folder.childrenCount > 0 ||
      folder.totalChildren > 0 ||
      folder.isLeaf === false
    );

    const canHaveChildren = hasIsChildInfo ? isChildPermission : legacyCanHaveChildren;
    const folderName = folder.name || folder.categoryName || 'Unnamed Folder';
    const folderId = folder.id || folder.categoryId;
    const isRootFolder = folder.parentId == null || folder.parentId === null || folder.parentId === "00000000-0000-0000-0000-000000000000";
    const hasPermission = isRootFolder ? true : (folder.permission === true || folder.hasPermission === true);
    const isDirectChildOfRoot = depth === 1;

    // --- Folder label container ---
    const folderLabel = document.createElement('div');
    folderLabel.className = `folder-label ${isRootFolder ? 'root-folder' : ''} ${!hasPermission ? 'disabled' : ''}`;
    folderLabel.dataset.folderJson = JSON.stringify(folder);
    folderLabel.style.display = 'flex';
    folderLabel.style.alignItems = 'center';
    // Layout is handled by CSS (keeps action icons from causing overflow on hover)
    const companyName = document.getElementById('companyDropdown')?.selectedOptions[0]?.text || '';
    const companyId = localStorage.getItem('session.selectedCompanyId') || '';
    const sanitize = (s) => (s || '').replace(/[<>:"/\\|?*]/g, '_');
    const localSyncDir = await window.electronAPI.getLocalSyncDir();

    const companySlug = sanitize(`${companyName}_${companyId}`);
    // Prefer path from parent + name so nested rows stay correct even when API
    // parentId / Children vs children breaks buildBreadcrumbs().
    let folderPath;
    if (parentLocalPath) {
      folderPath = path.join(parentLocalPath, sanitize(folderName));
    } else {
      const hierarchy = buildBreadcrumbs(folder);
      const segments = hierarchy.split(' › ').map(s => sanitize(s.trim())).filter(Boolean);
      folderPath = path.join(localSyncDir, companySlug, ...segments);
    }

    folderLabel.dataset.localPath = folderPath;
    // --- Left: icons and name ---
    const leftContainer = document.createElement('span');
    leftContainer.className = 'folder-label-left';
    leftContainer.style.display = 'flex';
    leftContainer.style.alignItems = 'center';

    const toggleIcon = document.createElement('span');
    toggleIcon.className = 'toggle-icon';
    const willBeExpanded = isRootLevel;
    toggleIcon.textContent = canHaveChildren ? (willBeExpanded ? '▼' : '▶') : '';

    const folderIcon = document.createElement('span');
    folderIcon.className = 'folder-icon';
    if (isRootFolder) {
      folderIcon.innerHTML = `<img src="../../assets/blue-folder.png" class="folder-svg-icon" alt="root folder">`;
    } else if (hasPermission && isDirectChildOfRoot) {
      folderIcon.innerHTML = `<img src="../../assets/green.svg" class="folder-svg-icon" alt="folder">`;
    } else {
      folderIcon.textContent = hasPermission ? '📁' : '🔒';
    }

    const folderNameSpan = document.createElement('span');
    folderNameSpan.className = 'folder-name';
    folderNameSpan.textContent = folderName;
    folderNameSpan.title = hasPermission ? folderName : `${folderName} (No Permission)`;
    folderNameSpan.setAttribute('data-folder-id', folderId);

    leftContainer.appendChild(toggleIcon);
    leftContainer.appendChild(folderIcon);
    leftContainer.appendChild(folderNameSpan);

    // --- Right: download icon ---
    const downloadIcon = document.createElement('span');
    downloadIcon.className = 'folder-download-icon';
    downloadIcon.title = 'Download this folder';
    downloadIcon.innerHTML = '<svg width="16" height="16" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M10 3V13M10 13L6 9M10 13L14 9" stroke="#4dabf7" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><rect x="3" y="15" width="14" height="2" rx="1" fill="#4dabf7"/></svg>';
    downloadIcon.style.cursor = 'pointer';
    downloadIcon.style.marginLeft = '8px';
    downloadIcon.style.verticalAlign = 'middle';
    downloadIcon.style.display = 'none'; // Always hidden by default, shown only on hover if permission
    downloadIcon.addEventListener('click', async (e) => {
      e.stopPropagation();

      // Safety check: Don't allow download if folder has no permission
      if (!hasPermission) {
        alert('❌ Access Denied\n\nYou don\'t have permission to download this folder.');
        return;
      }

      // --- Sync folder with files first, then download as zip to Downloads ---
      try {
        // Show loader at the start
        showLoader();

        const folderName = folder.name || folder.categoryName || 'Folder';
        // showOfflineNotification('Syncing Folder', `Syncing "${folderName}" with files before download...`, 'info');
        showOfflineNotification('Preparing ZIP', `Please wait while "${folderName}" is being compressed into a ZIP file.`, 'info');
        // Step 1: Sync folder with files (this will create folder structure and download all files)
        const syncResult = await syncFolderWithFiles(folder);

        if (!syncResult.success || !syncResult.path) {
          hideLoader();
          showOfflineNotification('Download Failed', `Failed to sync folder: ${syncResult.error || 'Unknown error'}`, 'warning');
          alert(`❌ Download Failed\n\nFailed to sync folder: ${syncResult.error || 'Unknown error'}`);
          return;
        }

        const localFolderPath = syncResult.path;

        // Verify folder exists after sync
        if (!fs.existsSync(localFolderPath)) {
          hideLoader();
          showOfflineNotification('Download Failed', 'Folder not found locally after sync.', 'warning');
          alert('❌ Download Failed\n\nFolder not found locally after sync.');
          return;
        }

        // Step 2: Get list of allowed folder IDs (with permission) for ZIP filtering
        const allowedFolderIds = syncResult.allowedFolderIds ||
          (syncResult.foldersWithPermission ? syncResult.foldersWithPermission.map(f => String(f.id || f.categoryId)) : null);

        // Step 3: Ask main process to zip and download (only folders with permission)
        showOfflineNotification('Preparing ZIP', `Please wait while "${folderName}" is being compressed into a ZIP file.`, 'info');



        let res = null;
        if (window.electronAPI && window.electronAPI.invoke) {
          res = await window.electronAPI.invoke('zip-and-download-folder', localFolderPath, folderName, allowedFolderIds);
        } else if (typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
          res = await ipcRenderer.invoke('zip-and-download-folder', localFolderPath, folderName, allowedFolderIds);
        } else {
          hideLoader();
          showOfflineNotification('Download Failed', 'IPC bridge not available', 'warning');
          alert('❌ Download Failed\n\nIPC bridge not available');
          return;
        }

        // Hide loader and show success message
        hideLoader();

        if (res && res.success) {
          const filesMsg = syncResult.filesSynced !== undefined ? ` (${syncResult.filesSynced} files)` : '';
          showOfflineNotification('Download Completed', `"${folderName}" has been downloaded as a ZIP file.`, 'success');
          alert(`✅ Download Successful\n\n"${folderName}" has been downloaded as a ZIP file.`);
        } else {
          showOfflineNotification('Download Failed', res && res.error ? res.error : 'Unknown error', 'warning');
          alert(`❌ Download Failed\n\n${res && res.error ? res.error : 'Unknown error'}`);
        }
      } catch (err) {
        hideLoader();
        showOfflineNotification('Download Failed', err.message || 'Unknown error', 'warning');
        alert(`❌ Download Failed\n\n${err.message || 'Unknown error'}`);
        console.error('Download error:', err);
      }
    });

    // --- Right: container for action icons (download/refresh) ---
    const rightContainer = document.createElement('span');
    rightContainer.className = 'folder-label-actions';
    rightContainer.style.display = 'inline-flex';
    rightContainer.style.alignItems = 'center';
    rightContainer.style.gap = '8px';

    // Root folders get a refresh icon at the right end
    let refreshIcon = null;
    if (isRootFolder) {
      refreshIcon = document.createElement('span');
      refreshIcon.className = 'folder-refresh-icon';
      refreshIcon.title = 'Refresh folders';
      refreshIcon.style.cursor = 'pointer';
      refreshIcon.style.display = 'inline-flex';
      refreshIcon.style.alignItems = 'center';
      refreshIcon.style.verticalAlign = 'middle';
      refreshIcon.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M21 12a9 9 0 1 1-2.64-6.36" stroke="#4dabf7" stroke-width="2" stroke-linecap="round"/><path d="M21 3v6h-6" stroke="#4dabf7" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      refreshIcon.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          showLoader();
          if (typeof window.refreshFolderTree === 'function') {
            await window.refreshFolderTree();
          } else {
            const companyId = localStorage.getItem('session.selectedCompanyId');
            if (companyId) await loadFolders(companyId);
          }
          try { showOfflineNotification('Refreshed', 'Folder tree updated.', 'success'); } catch (_) { }
        } catch (err) {
          console.error('❌ Refresh folder tree failed:', err);
          try { showOfflineNotification('Refresh Failed', err?.message || 'Unknown error', 'warning'); } catch (_) { }
        } finally {
          try { hideLoader(); } catch (_) { }
        }
      });
    }

    // Order for root folders: Download (shows on hover) then Refresh
    rightContainer.appendChild(downloadIcon);
    if (refreshIcon) rightContainer.appendChild(refreshIcon);

    // Show/hide download icon on hover (only if has permission)
    folderLabel.addEventListener('mouseenter', () => {
      // Only show download icon if folder has permission and OIS-Sync Zip allowed
      if (hasPermission && oisSyncPermission.downloadZip) {
        // downloadIcon.style.display = 'inline-flex';
        downloadIcon.style.display = 'none';
      }
      //  if (hasPermission) {
      //     downloadIcon.style.display = 'inline-flex';
      //   }

    });
    folderLabel.addEventListener('mouseleave', () => {
      downloadIcon.style.display = 'none';
    });

    folderLabel.appendChild(leftContainer);
    folderLabel.appendChild(rightContainer);

    li.appendChild(folderLabel);

    // Toggle expand/collapse. For deeper levels, lazily load children on expand.
    if (canHaveChildren) {
      toggleIcon.addEventListener('click', async (e) => {
        e.stopPropagation();

        // Direct child subtree for this node (if already rendered)
        const existingSubUl = li.querySelector(':scope > ul.folder-tree');
        const isCurrentlyExpanded = !!(existingSubUl && existingSubUl.style.display === 'block');

        // Collapse: just hide
        if (isCurrentlyExpanded) {
          existingSubUl.style.display = 'none';
          toggleIcon.textContent = '▶';
          setFolderExpanded(folderId, false);
          return;
        }

        // Expand: Only call API if children not already loaded
        if (!folderId) return;
        if (li.dataset.loadingChildren === '1') return;

        if (!folder.__childrenLoaded && Array.isArray(folder.children) && folder.children.length > 0) {
          folder.__childrenLoaded = true;
          try { folderLabel.dataset.folderJson = JSON.stringify(folder); } catch (_) { }
        }
        // If children are already loaded (from previous expand), just show/hide
        if (folder.__childrenLoaded === true && Array.isArray(folder.children)) {
          // If no children, hide toggle
          if (folder.children.length === 0) {
            toggleIcon.textContent = '';
            if (existingSubUl) existingSubUl.remove();
            setFolderExpanded(folderId, false);
            return;
          }
          // Show cached children
          const newSubUl = buildFolderTree(folder.children, false, depth + 1, folderPath);
          newSubUl.style.display = 'block';
          if (existingSubUl) {
            existingSubUl.replaceWith(newSubUl);
          } else {
            li.appendChild(newSubUl);
          }
          toggleIcon.textContent = '▼';
          setFolderExpanded(folderId, true);
          return;
        }

        // Not loaded yet: fetch from API
        let children = [];
        try {
          li.dataset.loadingChildren = '1';
          toggleIcon.textContent = '⏳';

          const companyId = localStorage.getItem('session.selectedCompanyId');
          if (!companyId) throw new Error('Company ID missing.');

          // ── OPTIMIZATION: Use persisted children if available (avoids re-fetching on page refresh) ──
          const cachedChildren = readFetchedChildren(folderId);
          if (cachedChildren) {
            children = cachedChildren;
          } else {
            children = await fetchUserMyFolderLeft(companyId, 2, folderId);
            // Persist so subsequent page loads skip this API call
            persistFetchedChildren(folderId, Array.isArray(children) ? children : []);
          }
          folder.children = Array.isArray(children) ? children : [];
          folder.__childrenLoaded = true;
          folderLabel.dataset.folderJson = JSON.stringify(folder);
        } catch (err) {
          console.warn('⚠️ Failed to load child folders:', err?.message || err);
          toggleIcon.textContent = '▶';
          return;
        } finally {
          li.dataset.loadingChildren = '0';
        }

        const finalChildren = folder.children || [];
        if (!Array.isArray(finalChildren) || finalChildren.length === 0) {
          toggleIcon.textContent = '';
          if (existingSubUl) existingSubUl.remove();
          setFolderExpanded(folderId, false);
          return;
        }

        const newSubUl = buildFolderTree(finalChildren, false, depth + 1, folderPath);
        newSubUl.style.display = 'block';
        if (existingSubUl) {
          existingSubUl.replaceWith(newSubUl);
        } else {
          li.appendChild(newSubUl);
        }
        toggleIcon.textContent = '▼';
        setFolderExpanded(folderId, true);
      });
    }

    if (!isRootFolder && folderId && hasPermission) {
      folderLabel.style.cursor = 'pointer';
      folderLabel.addEventListener('click', async (e) => {
        if (e.target.classList.contains('toggle-icon') || e.target.classList.contains('folder-download-icon')) {
          return;
        }
        e.stopPropagation();
        document.querySelectorAll('.folder-label.selected').forEach(el => {
          el.classList.remove('selected');
        });

        folderLabel.classList.add('selected');

        const folderExistsLocally = await isFolderExistsLocally(folder);

        if (!folderExistsLocally) {
          const syncResult = await syncFolderToLocal(folder, folderLabel.dataset.localPath);
          if (!syncResult?.success) {
            console.warn('Folder structure sync failed:', syncResult?.error || 'Unknown error');
          }
        } else {
        }

        await showFolderDocuments(folder);
      });
    } else if (!isRootFolder && !hasPermission) {
      folderLabel.style.cursor = 'not-allowed';
      folderLabel.addEventListener('click', (e) => {
        if (!e.target.classList.contains('toggle-icon') && !e.target.classList.contains('folder-download-icon')) {
          e.stopPropagation();
          alert(`❌ Access denied: You don't have permission to access "${folderName}"`);
        }
      });
    } else {
      folderLabel.style.cursor = 'default';
    }

    if (hasChildren) {
      const subUl = buildFolderTree(childrenList, false, depth + 1, folderPath);
      const shouldShowChildren = isRootLevel;
      subUl.style.display = shouldShowChildren ? 'block' : 'none';
      li.appendChild(subUl);
    }

    ul.appendChild(li);
  });

  return ul;
}
// Safely invoke "sync-folders" through whichever IPC bridge is available.
// This avoids an uncaught TypeError when `window.electron` isn't exposed.
(async () => {
  try {
    // Derive a best-effort company name
    const companyDropdown = document.getElementById('companyDropdown');
    const currentCompanyName = companyDropdown
      ? (companyDropdown.options[companyDropdown.selectedIndex]?.text || '')
      : (localStorage.getItem('session.selectedCompanyName') || '');

    // Validate company name before proceeding - prevent UnknownCompany folder creation
    if (!currentCompanyName || currentCompanyName.trim() === '') {
      console.warn('⚠️ sync-folders: No company name available, skipping folder sync to prevent UnknownCompany folder creation');
      console.warn('   This usually happens when folder sync is attempted before company selection or after logout');
      return;
    }

    const companyId = localStorage.getItem('session.selectedCompanyId') || '';
    const args = [allFolders, currentCompanyName, companyId];

    // Prefer the context-exposed electron API (preload) if present
    if (window.electronAPI && typeof window.electronAPI.invoke === 'function') {
      const res = await window.electronAPI.invoke('sync-folders', ...args);
      return;
    }

    // Older code may expose `window.electron`
    if (window.electron && typeof window.electron.invoke === 'function') {
      const res = await window.electron.invoke('sync-folders', ...args);
      return;
    }

    // Fallback to ipcRenderer.invoke if available
    if (typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
      const res = await ipcRenderer.invoke('sync-folders', ...args);
      return;
    }

    // Last resort: send a fire-and-forget message
    if (typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.send === 'function') {
      ipcRenderer.send('sync-folders', ...args);
      return;
    }
  } catch (err) {
    console.error('❌ Sync folders invocation failed:', err);
  }
})();

/* -------------------------------------------------------------------------- */
/*                       🔹 SHOW DOCUMENTS (with Pagination)                  */
/* -------------------------------------------------------------------------- */
let currentFolderDocs = [];
let currentFolderSpace = 0;
// Entries per page for pagination. Persisted in localStorage so user preference remains.
let pageSize = parseInt(localStorage.getItem('explorer.pageSize'), 10) || 10;
let currentDocumentsGrid = null;
let currentPageDocMap = new Map();
const SHOW_KENDO_SELECTION_COLUMN = false;
const KENDO_LOCK_ICON_SVG = `
  <svg viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
    <rect x="3.25" y="7" width="9.5" height="6.25" rx="1.35" stroke="currentColor" stroke-width="1.4" />
    <path d="M5.5 7V5.35a2.5 2.5 0 0 1 5 0V7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
  </svg>`;

function getKendoLockIconMarkup(isLocked) {
  return isLocked ? KENDO_LOCK_ICON_SVG : '';
}

function getDocumentLockStateMeta(doc) {
  const isLocked = isDocServerCheckedOut(doc);
  const checkedInBy = String(doc?.checkedInBy || '').trim();
  const canCheckOut = isLocked && isDocumentLockedByCurrentUser(doc);
  const lockedTitle = canCheckOut
    ? 'Document checked out by you. Click the lock to check in.'
    : (checkedInBy ? `Document checked out by ${checkedInBy}` : 'Document checked out by another user');

  return {
    isLocked,
    canCheckOut,
    iconMarkup: getKendoLockIconMarkup(isLocked),
    title: isLocked ? lockedTitle : 'Document is unlocked'
  };
}

function getLocalDocumentEditOverride(docId) {
  const key = docId === undefined || docId === null ? '' : String(docId);
  if (!key) return null;

  const hasClosedSignal = closedDocsPendingCheckout.has(key);
  const hasActiveLocalSession = _docLogSessionByDocId.has(key);

  if (hasActiveLocalSession && !hasClosedSignal) {
    return {
      canEdit: false,
      title: 'Document is open for editing. Close the document before editing again.'
    };
  }

  if (hasClosedSignal && !shouldKeepEditEnabledAfterClose(key)) {
    return {
      canEdit: false,
      title: GRID_PENDING_CHECKOUT_TITLE
    };
  }

  return null;
}

function getDocumentEditStateMeta(doc) {
  const docAllowDownload = doc?.isAllowDownload !== false;
  const lockState = getDocumentLockStateMeta(doc);
  const localEditOverride = getLocalDocumentEditOverride(doc?.id);
  const canEdit = !localEditOverride && docAllowDownload && (!lockState.isLocked || lockState.canCheckOut);

  let title = 'Edit document';
  if (!docAllowDownload) {
    title = 'Download not allowed';
  } else if (localEditOverride) {
    title = localEditOverride.title;
  } else if (lockState.isLocked && !lockState.canCheckOut) {
    title = doc?.checkedInBy
      ? `Document opened by ${doc.checkedInBy}`
      : 'Document opened by another user';
  }

  return {
    canEdit,
    title,
    lockState
  };
}

function shouldKeepEditEnabledAfterClose(docId) {
  const key = docId === undefined || docId === null ? '' : String(docId);
  return !!key && closedDocsKeepEditEnabled.has(key);
}

function syncGridOpenButtonToDocumentState(docId) {
  const key = docId === undefined || docId === null ? '' : String(docId);
  if (!key) return;

  const btn = getGridRowViewButton(key);
  const doc = currentPageDocMap.get(key) || null;
  if (!btn || !doc) return;

  const editState = getDocumentEditStateMeta(doc);
  const lockState = editState.lockState || getDocumentLockStateMeta(doc);

  btn.dataset._locked = '0';
  btn.disabled = !editState.canEdit;
  btn.style.cursor = editState.canEdit ? 'pointer' : 'not-allowed';
  btn.style.opacity = editState.canEdit ? '1' : '0.6';
  btn.title = editState.title;

  setGridRowLockIconState(key, lockState.isLocked, lockState.title, lockState.canCheckOut);
}

function buildKendoLockStateCellHtml(doc) {
  const docId = escapeHtml(doc?.id || '');
  const lockState = getDocumentLockStateMeta(doc);

  return `
      <td class="doc-lock-state-cell" style="padding:8px 10px;width:110px;min-width:110px;text-align:center;">
        <button type="button" class="open-lock-icon lock-state-btn" data-doc-id="${docId}" data-locked="${lockState.isLocked ? '1' : '0'}" data-checkout-allowed="${lockState.canCheckOut ? '1' : '0'}" title="${escapeHtml(lockState.title)}" aria-label="${escapeHtml(lockState.title)}" style="display:${lockState.isLocked ? 'inline-flex' : 'none'};cursor:${lockState.canCheckOut ? 'pointer' : 'default'};">${lockState.iconMarkup}</button>
      </td>
  `;
}

function buildKendoSelectionCellHtml(docId, docAllowDownload) {
  if (!SHOW_KENDO_SELECTION_COLUMN) return '';

  return `
      <td style="padding:8px 6px;width:40px;min-width:40px;">
        <input type="checkbox" class="row-select" data-doc-id="${docId}" ${docAllowDownload ? '' : 'disabled'} />
      </td>
  `;
}

function appendKendoUploadLeadingCells(row, options = {}) {
  if (!row) return;

  const lockTd = document.createElement('td');
  lockTd.className = 'doc-lock-state-cell';
  lockTd.style.padding = options.padding || '10px';
  lockTd.style.width = '110px';
  lockTd.style.minWidth = '110px';
  lockTd.style.textAlign = 'center';

  const lockIcon = document.createElement('button');
  lockIcon.type = 'button';
  lockIcon.className = 'open-lock-icon lock-state-btn';
  lockIcon.dataset.locked = options.locked ? '1' : '0';
  lockIcon.dataset.checkoutAllowed = options.canCheckOut ? '1' : '0';
  lockIcon.style.display = options.locked ? 'inline-flex' : 'none';
  lockIcon.style.cursor = options.canCheckOut ? 'pointer' : 'default';
  lockIcon.title = options.lockTitle || '';
  lockIcon.setAttribute('aria-label', options.lockTitle || 'Document lock state');
  lockIcon.innerHTML = options.locked ? getKendoLockIconMarkup(true) : '';
  lockTd.appendChild(lockIcon);
  row.appendChild(lockTd);

  if (!SHOW_KENDO_SELECTION_COLUMN) return;

  const selectTd = document.createElement('td');
  selectTd.style.padding = options.padding || '10px';

  if (options.withCheckbox) {
    const rowCheckbox = document.createElement('input');
    rowCheckbox.type = 'checkbox';
    rowCheckbox.className = 'row-select';
    rowCheckbox.disabled = options.disabled !== false;
    selectTd.appendChild(rowCheckbox);
  }

  row.appendChild(selectTd);
}

function getDocumentsGridTable() {
  if (!documentsContainer) return null;
  return documentsContainer.querySelector('.documents-table, .k-grid-content table');
}

function getFolderIdForApi(folder) {
  return folder?.id ?? folder?.categoryId ?? null;
}

function getFolderDocumentUploadPermission(folder) {
  let isAllowDocumentUpload = true;

  if (
    folder &&
    folder.userFolderPermissions &&
    Array.isArray(folder.userFolderPermissions) &&
    folder.userFolderPermissions.length > 0
  ) {
    const permissions = folder.userFolderPermissions[0];
    if (permissions && typeof permissions.isAllowDocumentUpload !== 'undefined') {
      isAllowDocumentUpload = permissions.isAllowDocumentUpload === true;
    }
  }

  return isAllowDocumentUpload;
}

function parseDocumentServerTotal(response, docsCount, skip, requestedPageSize) {
  let total = null;

  try {
    const xp = response?.headers?.['x-pagination'] || response?.headers?.['X-Pagination'];
    if (xp) {
      const parsed = typeof xp === 'string' ? JSON.parse(xp) : xp;
      total = parsed && (parsed.totalCount || parsed.total || parsed.totalRecords || parsed.count) || null;
    }
  } catch (hdrErr) {
    console.warn('Failed to parse X-Pagination header:', hdrErr);
  }

  const data = response?.data;
  if (!total && data && typeof data === 'object') {
    total = data.total || data.totalCount || data.recordsTotal || data.count || null;
    if (!total && data.meta) total = data.meta.total || data.meta.totalCount || null;
    if (!total && data.pagination) total = data.pagination.total || data.pagination.totalCount || null;
  }

  if (typeof total !== 'number' || !isFinite(total)) {
    total = docsCount < requestedPageSize ? skip + docsCount : skip + docsCount + 1;
  }

  return total;
}

async function fetchFolderDocumentsPage(
  folder,
  page = 1,
  requestedPageSize = pageSize,
  orderBy = 'createdDate desc',
  options = {}
) {
  const token = localStorage.getItem('session.dmsToken');
  const folderIdForApi = getFolderIdForApi(folder);
  const companyId = localStorage.getItem('session.selectedCompanyId');
  const userData = JSON.parse(localStorage.getItem('userData') || '{}');
  const clientId = userData?.userDetails?.ClientId || userData?.clientId || 'CL000001';
  const coreAppId = localStorage.getItem('session.dmsAppId');

  if (!token || !folderIdForApi) throw new Error('Missing folder or token info');

  const safePageSize = Math.max(1, Number(requestedPageSize) || pageSize || 10);
  const safePage = Math.max(1, Number(page) || 1);
  const skip = (safePage - 1) * safePageSize;

  // Explicit options take priority, then module-level state
  const searchQuery = options.searchQuery !== undefined
    ? options.searchQuery : activeSearchQuery;
  const createDateString = options.createDateString !== undefined
    ? options.createDateString : activeCreateDateString;

  const apiUrl = `${DMS_BASE}/DocumentLibraries`;
  const params = new URLSearchParams({
    Fields: '',
    OrderBy: orderBy,
    CreateDateString: createDateString,
    PageSize: safePageSize,
    Skip: skip,
    SearchQuery: searchQuery,
    categoryId: folderIdForApi,
    name: '',
    metaTags: '',
    id: '',
    Phase: 'MyFolders',
    documentType: '',
    companyId: companyId,
    clientId: clientId,
    extension: '',
    coreApplicationId: coreAppId
  });

  const response = await axios.get(`${apiUrl}?${params.toString()}`, {
    headers: { Authorization: token }
  });

  const responseData = response.data;
  const docs = Array.isArray(responseData?.data)
    ? responseData.data
    : Array.isArray(responseData) ? responseData : [];
  const total = parseDocumentServerTotal(response, docs.length, skip, safePageSize);

  return { docs, total, page: safePage, pageSize: safePageSize, skip };
}

function isDocServerCheckedOut(doc) {
  return !!(doc && (doc.isCheckedIn === 1 || doc.isCheckedIn === '1' || doc.isCheckedIn === true));
}

function buildDocumentGridRowHtml(doc) {
  const _isOutlookMode = window.outlookMode || document.body.classList.contains('outlook-mode');
  const docId = escapeHtml(doc?.id || '');
  const categoryId = escapeHtml(doc?.categoryId || '');
  const docNameRaw = doc?.name || doc?.documentName || 'Unnamed Document';
  const docName = escapeHtml(docNameRaw);
  const ext = getFileExtension(doc?.url || doc?.name || '');
  const iconPath = escapeHtml(getFileIcon(ext));
  const createdText = formatDateTime(doc?.createdDate);
  const createdTitle = escapeHtml(createdText);
  const createdBy = escapeHtml(doc?.createdBy || '');
  const modifiedRaw = doc?.modifiedDate ? formatDateTime(doc.modifiedDate) : '';
  const modifiedText = !modifiedRaw || modifiedRaw === createdText ? '--' : modifiedRaw;
  const modifiedTitle = escapeHtml(modifiedText);
  const modifiedBy = escapeHtml(doc?.modifiedBy || '--');
  const editState = getDocumentEditStateMeta(doc);
  const viewAllowed = editState.canEdit;
  const buttonTitle = editState.title;
  const lockState = editState.lockState;
  const isDuplicate = !!(doc?.isDuplicate || doc?.duplicate);
  // In Outlook mode, skip Lock and Status cells (their columns are also removed from the grid)
  const lockStateCellHtml = _isOutlookMode ? '' : buildKendoLockStateCellHtml(doc);
  const selectionCellHtml = buildKendoSelectionCellHtml(docId, doc?.isAllowDownload !== false);
  const syncMeta = getGridSyncStatusMeta(doc?._syncState?.status, doc?._syncState?.title);
  const statusCellHtml = _isOutlookMode ? '' : buildDocumentGridStatusCellHtml(doc);
  const retryEnabled = syncMeta.status === GRID_SYNC_STATUS.FAILED;
  const retryTitle = retryEnabled
    ? 'Retry upload'
    : 'Retry is available only when upload status is Failed';
  const clearEnabled = syncMeta.status === GRID_SYNC_STATUS.SYNCED;
  const clearTitle = clearEnabled
    ? 'Clear local copy'
    : 'Delete is available only when status is Synced';

  const versionDisplay = escapeHtml(doc?.version ? `V${doc.version}` : '--');

  return `
    <tr class="document-item-row${isDuplicate ? ' duplicate' : ''}${syncMeta.rowClass ? ` ${syncMeta.rowClass}` : ''}" data-uid="${escapeHtml(doc?.uid || '')}" data-doc-id="${docId}" data-category-id="${categoryId}">
      ${lockStateCellHtml}
      ${selectionCellHtml}
      <td class="doc-actions" style="padding:8px 10px;">
        <div class="doc-actions-inner">
          <button class="action-icon-btn action-view-btn" data-doc-id="${docId}" title="View document">
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" fill="currentColor" viewBox="0 0 16 16"><path d="M16 8s-3-5.5-8-5.5S0 8 0 8s3 5.5 8 5.5S16 8 16 8M1.173 8a13 13 0 0 1 1.66-2.043C4.12 4.668 5.88 3.5 8 3.5s3.879 1.168 5.168 2.457A13 13 0 0 1 14.828 8q-.086.13-.195.288c-.335.48-.83 1.12-1.465 1.755C11.879 11.332 10.119 12.5 8 12.5s-3.879-1.168-5.168-2.457A13 13 0 0 1 1.172 8z"/><path d="M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5M4.5 8a3.5 3.5 0 1 1 7 0 3.5 3.5 0 0 1-7 0"/></svg>
          </button>
          ${_isOutlookMode ? '' : `
          <button class="view-btn action-icon-btn action-edit-btn" data-doc-id="${docId}" title="${escapeHtml(buttonTitle)}" style="cursor:${viewAllowed ? 'pointer' : 'not-allowed'};opacity:${viewAllowed ? '1' : '0.6'};" ${viewAllowed ? '' : 'disabled'}>
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" fill="currentColor" viewBox="0 0 16 16"><path d="M12.146.146a.5.5 0 0 1 .708 0l3 3a.5.5 0 0 1 0 .708l-10 10a.5.5 0 0 1-.168.11l-5 2a.5.5 0 0 1-.65-.65l2-5a.5.5 0 0 1 .11-.168zM11.207 2.5 13.5 4.793 14.793 3.5 12.5 1.207zm1.586 3L10.5 3.207 4 9.707V10h.5a.5.5 0 0 1 .5.5v.5h.5a.5.5 0 0 1 .5.5v.5h.293zm-9.761 5.175-.106.106-1.528 3.821 3.821-1.528.106-.106A.5.5 0 0 1 5 12.5V12h-.5a.5.5 0 0 1-.5-.5V11h-.5a.5.5 0 0 1-.468-.325z"/></svg>
          </button>
          <button class="action-icon-btn action-retry-btn" data-doc-id="${docId}" title="${escapeHtml(retryTitle)}" style="cursor:${retryEnabled ? 'pointer' : 'not-allowed'};opacity:${retryEnabled ? '1' : '0.45'};" ${retryEnabled ? '' : 'disabled'}>
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" fill="currentColor" viewBox="0 0 16 16"><path fill-rule="evenodd" d="M8 3a5 5 0 1 0 4.546 2.914.5.5 0 0 1 .908-.417A6 6 0 1 1 8 2z"/><path d="M8 4.466V.534a.25.25 0 0 1 .41-.192l2.36 1.966c.12.1.12.284 0 .384L8.41 4.658A.25.25 0 0 1 8 4.466"/></svg>
          </button>
          <button class="action-icon-btn action-clear-btn" data-doc-id="${docId}" title="${escapeHtml(clearTitle)}" style="cursor:${clearEnabled ? 'pointer' : 'not-allowed'};opacity:${clearEnabled ? '1' : '0.45'};" ${clearEnabled ? '' : 'disabled'}>
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" fill="currentColor" viewBox="0 0 16 16"><path d="M2.5 1a1 1 0 0 0-1 1v1a1 1 0 0 0 1 1H3v9a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2V4h.5a1 1 0 0 0 1-1V2a1 1 0 0 0-1-1H10a1 1 0 0 0-1-1H7a1 1 0 0 0-1 1zm3 4a.5.5 0 0 1 .5.5v7a.5.5 0 0 1-1 0v-7a.5.5 0 0 1 .5-.5M8 5a.5.5 0 0 1 .5.5v7a.5.5 0 0 1-1 0v-7A.5.5 0 0 1 8 5m3 .5v7a.5.5 0 0 1-1 0v-7a.5.5 0 0 1 1 0"/></svg>
          </button>`}
          ${_isOutlookMode ? `<button class="action-icon-btn action-attach-btn" data-doc-id="${docId}" title="Attach to Outlook email" style="color:#0078d4;display:inline-flex;align-items:center;justify-content:center;">
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/></svg>
          </button>` : ''}
        </div>
        <div class="row-controls"></div>
      </td>
      <td class="doc-name-cell" style="padding:8px 10px;">
        <div style="display:flex;align-items:center;gap:8px;">
          <img src="${iconPath}" width="22" height="22" style="object-fit:contain;" />
          <span class="doc-name${isDuplicate ? ' duplicate' : ''}" data-doc-id="${docId}" title="${docName}" style="cursor:pointer;color:#2f80ed;text-decoration:underline;">${docName}</span>
        </div>
      </td>
      <td class="doc-version-cell" style="padding:8px 10px;text-align:center;">
        <span class="doc-version-badge" title="Document version">${versionDisplay}</span>
      </td>
      ${statusCellHtml}
      <td class="doc-uploaded-date-cell" style="padding:8px 10px;" title="${createdTitle}">${escapeHtml(createdText)}</td>
      <td class="doc-uploaded-by-cell" style="padding:8px 10px;">${createdBy}</td>
      <td class="doc-modified-date-cell" style="padding:8px 10px;" title="${modifiedTitle}">${escapeHtml(modifiedText)}</td>
      <td class="doc-modified-by-cell" style="padding:8px 10px;">${modifiedBy}</td>
    </tr>
  `;
}

function updateDocumentGridSelectionState(gridRoot, bulkSyncBtn) {
  if (!gridRoot) return;

  const enabledCheckboxes = Array.from(gridRoot.querySelectorAll('.row-select:not(:disabled)'));
  const checkedCheckboxes = enabledCheckboxes.filter((checkbox) => checkbox.checked);
  const selectAllEl = gridRoot.querySelector('#selectAllDocs');

  if (selectAllEl) {
    selectAllEl.disabled = enabledCheckboxes.length === 0;
    selectAllEl.checked = enabledCheckboxes.length > 0 && checkedCheckboxes.length === enabledCheckboxes.length;
  }

  if (bulkSyncBtn) {
    const anyChecked = checkedCheckboxes.length > 0;
    bulkSyncBtn.disabled = !anyChecked;
    bulkSyncBtn.style.cursor = anyChecked ? 'pointer' : 'not-allowed';
    bulkSyncBtn.style.opacity = anyChecked ? '1' : '0.6';
  }
}

function bindDocumentGridInteractions(grid, folder, bulkSyncBtn) {
  if (!grid || !grid.wrapper) return;

  const gridRoot = grid.wrapper[0];
  const $gridWrapper = grid.wrapper;

  $gridWrapper.off('.documentsGrid');

  $gridWrapper.on('click.documentsGrid', '.doc-name[data-doc-id]', function (e) {
    e.stopPropagation();
    const docId = this.getAttribute('data-doc-id');
    if (docId) showDocumentDetails(docId);
  });

  $gridWrapper.on('click.documentsGrid', '.view-btn[data-doc-id]', async function (e) {
    e.stopPropagation();
    if (this.disabled) return;
    const docId = this.getAttribute('data-doc-id');
    const doc = currentPageDocMap.get(String(docId || ''));
    if (doc) await handleGridDocumentOpen(doc, folder);
  });

  $gridWrapper.on('click.documentsGrid', '.open-lock-icon[data-doc-id]', function (e) {
    e.stopPropagation();
    if (this.getAttribute('data-locked') !== '1') return;
    const docId = this.getAttribute('data-doc-id');
    if (docId) requestDocumentCheckOut(docId);
  });

  // Eye / view-details button
  // $gridWrapper.on('click.documentsGrid', '.action-view-btn[data-doc-id]', async function (e) {
  //   e.stopPropagation();
  //   const docId = this.getAttribute('data-doc-id');
  //   if (!docId) return;
  //   const doc = currentPageDocMap.get(String(docId));
  //   if (!doc || !doc.name) return;
  //   try {
  //     await addDocumentOpenAuditTrail(docId, doc.version);
  //     await openDocumentPreviewWindow(docId, doc.name);
  //   } catch (err) {
  //     console.error('[Preview] Failed to open document preview:', err);
  //     alert('Unable to open document preview right now. Please try again.');
  //   }
  // });

  $gridWrapper.on('click.documentsGrid', '.action-view-btn[data-doc-id]', async function (e) {
    e.stopPropagation();
    const docId = this.getAttribute('data-doc-id');
    if (!docId) return;
    const doc = currentPageDocMap.get(String(docId));
    if (!doc || !doc.name) return;
    try {
      await addDocumentOpenAuditTrail(docId, doc.version);
      await openDocumentPreviewWindow(docId, doc.name, { docMeta: doc });
    } catch (err) {
      console.error('[Preview] Failed to open document preview:', err);
      alert('Unable to open document preview right now. Please try again.');
    }
  });

  // Retry sync button
  $gridWrapper.on('click.documentsGrid', '.action-retry-btn[data-doc-id]', function (e) {
    e.stopPropagation();
    if (this.disabled) return;
    const docId = this.getAttribute('data-doc-id');
    const doc = currentPageDocMap.get(String(docId || ''));
    if (doc) {
      retryFailedDocumentUpload(doc);
    }
  });

  // Clear local copy button
  $gridWrapper.on('click.documentsGrid', '.action-clear-btn[data-doc-id]', function (e) {
    e.stopPropagation();
    if (this.disabled) return;
    const docId = this.getAttribute('data-doc-id');
    const doc = currentPageDocMap.get(String(docId || ''));
    if (doc) clearLocalDocumentCopy(doc);
  });

  // ── Outlook Attach button (only active in Outlook mode) ─────────────────
  if (window.outlookMode || document.body.classList.contains('outlook-mode')) {
    $gridWrapper.on('click.documentsGrid', '.action-attach-btn[data-doc-id]', async function (e) {
      e.stopPropagation();
      if (this.disabled) return;
      const docId = this.getAttribute('data-doc-id');
      const doc   = currentPageDocMap.get(String(docId || ''));
      if (doc) await handleOutlookAttach(doc);
    });
  }

  $gridWrapper.on('change.documentsGrid', '#selectAllDocs', function () {
    const isChecked = !!this.checked;
    Array.from(gridRoot.querySelectorAll('.row-select:not(:disabled)')).forEach((checkbox) => {
      checkbox.checked = isChecked;
    });
    updateDocumentGridSelectionState(gridRoot, bulkSyncBtn);
  });

  $gridWrapper.on('change.documentsGrid', '.row-select', function () {
    updateDocumentGridSelectionState(gridRoot, bulkSyncBtn);
  });

  if (bulkSyncBtn) {
    bulkSyncBtn.onclick = async () => {
      const selectedIds = Array.from(gridRoot.querySelectorAll('.row-select:checked'))
        .map((input) => input.dataset.docId)
        .filter(Boolean);

      if (!selectedIds.length) return;

      bulkSyncBtn.disabled = true;
      bulkSyncBtn.innerHTML = '⏳ Syncing...';

      const token = localStorage.getItem('session.dmsToken');
      const dmsBaseUrl = DMS_BASE;
      const documentsToSync = selectedIds
        .map((id) => {
          const doc = currentPageDocMap.get(String(id));
          if (!doc) return null;
          return {
            id: doc.id,
            name: getDocumentFileName(doc),
            url: doc.url || doc.fileUrl || doc.documentUrl || '',
            downloadUrl: `${dmsBaseUrl}/document/${doc.id}/download?isVersion=false`,
            modifiedDate: doc.modifiedDate || '',
            version: doc.version ?? null
          };
        })
        .filter(Boolean);

      try {
        const syncData = {
          token,
          folderId: getFolderIdForApi(folder),
          folderName: folder.name || folder.categoryName || '',
          documents: documentsToSync,
          overwrite: true
        };

        const res = await ipcRenderer.invoke('sync-documents', syncData);

        for (const id of selectedIds) {
          const row = gridRoot.querySelector(`tr.document-item-row[data-doc-id="${id}"]`);
          if (!row) continue;

          const checkbox = row.querySelector('.row-select');

          if (checkbox) checkbox.checked = false;
        }

        await refreshGridDocumentSyncStatuses(selectedIds);
      } catch (err) {
        console.error('Bulk sync error:', err);
        await refreshGridDocumentSyncStatuses(selectedIds);
      } finally {
        bulkSyncBtn.innerHTML = bulkSyncBtn._origHtml || '🔁 Sync Selected';
        updateDocumentGridSelectionState(gridRoot, bulkSyncBtn);
      }
    };
  }

  updateDocumentGridSelectionState(gridRoot, bulkSyncBtn);
}

/* -------------------------------------------------------------------------- */
/*              🔹 EXCEL READ-ONLY DOWNLOAD TOAST                             */
/* -------------------------------------------------------------------------- */
let _excelDlToast = null;
let _excelDlToastDocId = '';

function ensureExcelDownloadToastStyles() {
  if (document.getElementById('excelDlToastStyle')) return;

  const style = document.createElement('style');
  style.id = 'excelDlToastStyle';
  style.textContent = `
    @keyframes excelDlBarMove {
      0% { transform: translateX(-115%); }
      100% { transform: translateX(250%); }
    }
  `;
  document.head.appendChild(style);
}

function showExcelDownloadToast(fileName, docId = '') {
  if (_excelDlToast) return; // already shown

  ensureExcelDownloadToastStyles();

  const toast = document.createElement('div');
  toast.id = 'excelDlToast';
  toast.style.cssText = `
    position: fixed;
    bottom: 28px;
    right: 28px;
    z-index: 99999;
    background: linear-gradient(180deg, #1f2d3d 0%, #16212d 100%);
    color: #fff;
    padding: 16px 18px;
    border-radius: 12px;
    border: 1px solid rgba(255,255,255,0.08);
    box-shadow: 0 6px 24px rgba(0,0,0,0.22);
    display: flex;
    flex-direction: column;
    gap: 8px;
    font-size: 13px;
    font-weight: 500;
    min-width: 300px;
    max-width: 400px;
    opacity: 0;
    transform: translateY(12px);
    transition: opacity 0.22s ease, transform 0.22s ease;
    pointer-events: none;
  `;

  const header = document.createElement('div');
  header.style.cssText = `display:flex; align-items:center; justify-content:space-between; gap:12px;`;

  const label = document.createElement('div');
  label.id = 'excelDlToastLabel';
  label.textContent = 'Downloading file for viewing…';
  label.style.cssText = `font-size:13px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;`;

  const percent = document.createElement('div');
  percent.id = 'excelDlToastPercent';
  percent.textContent = 'Downloading';
  percent.style.cssText = `font-size:11px; font-weight:600; color:#93c5fd; flex-shrink:0;`;

  header.appendChild(label);
  header.appendChild(percent);

  const sub = document.createElement('div');
  sub.id = 'excelDlToastSub';
  // Truncate long file names
  const displayName = fileName && fileName.length > 36
    ? fileName.slice(0, 33) + '…'
    : (fileName || '');
  sub.textContent = displayName;
  sub.style.cssText = `
    font-size:11px; color:rgba(255,255,255,0.68);
    white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
  `;

  const progressTrack = document.createElement('div');
  progressTrack.style.cssText = `
    position: relative;
    overflow: hidden;
    width: 100%;
    height: 7px;
    border-radius: 999px;
    background: rgba(255,255,255,0.12);
    box-shadow: inset 0 1px 2px rgba(0,0,0,0.22);
  `;

  const progressFill = document.createElement('div');
  progressFill.id = 'excelDlToastBar';
  progressFill.style.cssText = `
    position: absolute;
    inset: 0 auto 0 0;
    width: 38%;
    border-radius: inherit;
    background: linear-gradient(90deg, #60a5fa 0%, #38bdf8 45%, #22d3ee 100%);
    box-shadow: 0 0 12px rgba(56,189,248,0.35);
    transform: translateX(-115%);
    animation: excelDlBarMove 1.2s ease-in-out infinite;
  `;
  progressTrack.appendChild(progressFill);

  toast.appendChild(header);
  toast.appendChild(sub);
  toast.appendChild(progressTrack);
  document.body.appendChild(toast);
  _excelDlToast = toast;
  _excelDlToastDocId = docId === undefined || docId === null ? '' : String(docId);

  // Animate in
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      toast.style.opacity = '1';
      toast.style.transform = 'translateY(0)';
    });
  });
}

function updateExcelDownloadToast(options = {}) {
  if (!_excelDlToast) return;

  const next = (options && typeof options === 'object')
    ? options
    : { fileName: String(options || '') };

  const label = document.getElementById('excelDlToastLabel');
  const sub = document.getElementById('excelDlToastSub');
  const percent = document.getElementById('excelDlToastPercent');
  const bar = document.getElementById('excelDlToastBar');
  const state = String(next.state || '');
  const rawProgress = next.progress;
  const progress = rawProgress === undefined || rawProgress === null || rawProgress === ''
    ? Number.NaN
    : Number(rawProgress);
  const hasProgress = Number.isFinite(progress);

  if (label && next.label) label.textContent = next.label;
  if (sub && next.fileName) sub.textContent = next.fileName;

  if (percent) {
    if (state === 'success') percent.textContent = '100%';
    else if (state === 'error') percent.textContent = 'Failed';
    else if (hasProgress) percent.textContent = `${Math.max(0, Math.min(100, Math.round(progress)))}%`;
    else percent.textContent = 'Downloading';
  }

  if (!bar) return;

  if (state === 'success') {
    bar.style.animation = 'none';
    bar.style.transform = 'none';
    bar.style.width = '100%';
    bar.style.background = 'linear-gradient(90deg, #34d399 0%, #4ade80 100%)';
    bar.style.boxShadow = '0 0 12px rgba(74,222,128,0.35)';
    return;
  }

  if (state === 'error') {
    bar.style.animation = 'none';
    bar.style.transform = 'none';
    bar.style.width = '100%';
    bar.style.background = 'linear-gradient(90deg, #f87171 0%, #fb7185 100%)';
    bar.style.boxShadow = '0 0 12px rgba(248,113,113,0.28)';
    return;
  }

  if (hasProgress) {
    const clamped = Math.max(6, Math.min(100, Math.round(progress)));
    bar.style.animation = 'none';
    bar.style.transform = 'none';
    bar.style.width = `${clamped}%`;
    bar.style.background = 'linear-gradient(90deg, #60a5fa 0%, #38bdf8 45%, #22d3ee 100%)';
    bar.style.boxShadow = '0 0 12px rgba(56,189,248,0.35)';
    return;
  }

  bar.style.width = '38%';
  bar.style.transform = 'translateX(-115%)';
  bar.style.animation = 'excelDlBarMove 1.2s ease-in-out infinite';
  bar.style.background = 'linear-gradient(90deg, #60a5fa 0%, #38bdf8 45%, #22d3ee 100%)';
  bar.style.boxShadow = '0 0 12px rgba(56,189,248,0.35)';
}

function hideExcelDownloadToast(success = true) {
  if (!_excelDlToast) return;
  const toast = _excelDlToast;

  updateExcelDownloadToast({
    label: success ? 'Opening in read-only mode…' : 'Failed to open file',
    state: success ? 'success' : 'error'
  });

  const sub = document.getElementById('excelDlToastSub');
  if (sub) {
    sub.style.color = success ? 'rgba(187,247,208,0.9)' : 'rgba(254,202,202,0.9)';
  }

  // Fade out after short delay
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(12px)';
    setTimeout(() => {
      try { toast.remove(); } catch (_) {}
      _excelDlToast = null;
      _excelDlToastDocId = '';
    }, 250);
  }, success ? 1800 : 3000);
}

ipcRenderer.on('excel-readonly-download-progress', (_evt, data) => {
  try {
    const progressDocId = data?.docId === undefined || data?.docId === null
      ? ''
      : String(data.docId);
    if (!_excelDlToast || !_excelDlToastDocId || progressDocId !== _excelDlToastDocId) return;

    const progressValue = data?.percent === undefined || data?.percent === null
      ? Number.NaN
      : Number(data.percent);

    updateExcelDownloadToast({
      label: 'Downloading file for viewing…',
      progress: Number.isFinite(progressValue) ? progressValue : null
    });
  } catch (_) { }
});
/**
 * openDocumentPreviewWindow
 * ──────────────────────────────────────────────────────
 * PDF  → ipcRenderer.invoke('open-pdf-preview', ...) → main process window
 *         loading the PDF URL directly.
 * All other types → window.open() → preview.html
 */

// const _PREV_MS_OFFICE  = ['doc','docx','xls','xlsx','ppt','pptx','odt','ods','odp','csv','rtf'];
const _PREV_MS_OFFICE = ['doc','docx','xls','xlsx','ppt','pptx','odt','ods','odp','rtf'];
const _PREV_INLINE     = ['txt','log','htm','html'];
const _PREV_VIDEO_EXTS = ['mp4','webm','ogv','mov','m4v','mkv','avi','wmv','flv','3gp'];
const _PREV_AUDIO_EXTS = ['mp3','wav','ogg','aac','flac','m4a','wma','opus'];
const _PREV_IMAGE_EXTS = ['jpg','jpeg','png','gif','svg','bmp','webp','tiff','tif'];
const _PREV_VIDEO_MIME = {
  mp4:'video/mp4',webm:'video/webm',ogv:'video/ogg',mov:'video/quicktime',
  m4v:'video/mp4',mkv:'video/x-matroska',avi:'video/x-msvideo',
  wmv:'video/x-ms-wmv',flv:'video/x-flv','3gp':'video/3gpp'
};
const _PREV_AUDIO_MIME = {
  mp3:'audio/mpeg',wav:'audio/wav',ogg:'audio/ogg',aac:'audio/aac',
  flac:'audio/flac',m4a:'audio/mp4',wma:'audio/x-ms-wma',opus:'audio/opus'
};

async function getDocumentPreviewToken(docId) {
  const token = localStorage.getItem('session.dmsToken');
  if (!token) throw new Error('Authorization token missing');

  const apiUrl = `${DMS_BASE}/documentToken/${docId}/token`;
  const { data } = await axios.get(apiUrl, {
    headers: { Authorization: token }
  });

  if (typeof data === 'string' && data.trim()) return data.trim();

  const previewToken = data?.token || Object.values(data || {}).find((value) => {
    return typeof value === 'string' && value.trim();
  });

  if (!previewToken) throw new Error('Document token missing from response');
  return String(previewToken).trim();
}

async function addDocumentOpenAuditTrail(docId, version) {
  const token = localStorage.getItem('session.dmsToken');
  if (!token || !docId) return;

  const clientId = localStorage.getItem('session.clientid') || localStorage.getItem('session.clientId') || null;
  const companyId = localStorage.getItem('session.selectedCompanyId') || localStorage.getItem('session.companyId') || null;
  const payload = {
    documentId: docId,
    operationName: '47',
    body: version == null ? '' : String(version),
    clientId,
    companyId: companyId ? Number(companyId) : null,
    isDesktopApp:true   
  };

  try {
    await axios.post(`${DMS_BASE}/documentAuditTrail`, payload, {
      headers: {
        Authorization: token,
        'Content-Type': 'application/json'
      }
    });
  } catch (err) {
    console.warn('[AuditTrail] Failed to add open-document trail:', err?.message || err);
  }
}

async function openDocumentPreviewWindow(docId, fileName, options = {}) {
  console.log('[Preview] openDocumentPreviewWindow called with:', { docId, fileName, options });
  if (!docId || !fileName) { console.error('[Preview] docId and fileName are required'); return; }

  const previewOptions = (options && typeof options === 'object') ? options : {};
  const dmsBase   = previewOptions.dmsBase || window.DMS_BASE || '';
  const ext       = (fileName || '').split('.').pop().toLowerCase().trim();
  const viewUrl   = `${dmsBase}/Document/${docId}/view?isVersion=false`;
  let dlUrl       = `${dmsBase}/document/${docId}/download?isVersion=false`;
  let officeUrl   = '';
  const isDebug   = !!previewOptions.debug;

  // ── Large Excel check (Office Online limit is ~25 MB) ──────────────────────
  const OFFICE_ONLINE_MAX_KB = 25 * 1024; // 25 MB in KB
  const EXCEL_EXTS = new Set(['xls', 'xlsx']);
  const docMeta = previewOptions.docMeta || null;
  const docSizeKb = docMeta && typeof docMeta.documentSize === 'number' ? docMeta.documentSize : 0;
  const isLargeExcel = EXCEL_EXTS.has(ext) && docSizeKb > OFFICE_ONLINE_MAX_KB;

  if (isLargeExcel) {
    console.log(`[Preview] Large Excel detected (${docSizeKb} KB > ${OFFICE_ONLINE_MAX_KB} KB) — opening locally in read-only mode`);
    showExcelDownloadToast(fileName, docId);
    try {
      const token = localStorage.getItem('session.dmsToken');
      const result = await ipcRenderer.invoke('open-excel-readonly', {
        docId,
        fileName,
        downloadUrl: dlUrl,
        token
      });
    if (!result || !result.success) {
      hideExcelDownloadToast(false);
      alert(`Unable to open large Excel file:\n\n${result && result.error ? result.error : 'Unknown error'}`);
    } else {
      hideExcelDownloadToast(true);
    }
    } catch (err) {
      console.error('[Preview] open-excel-readonly failed:', err);
      hideExcelDownloadToast(false);
      alert(`Failed to open Excel file: ${err && err.message ? err.message : err}`);
    }
    return;
  }
  // ── End large Excel check ──────────────────────────────────────────────────

  let strategy = 'none', src = '', mime = '';
  if      (ext === 'pdf')                    { strategy = 'pdf'; }
  else if (ext === 'csv') {
  strategy = 'csv';
  src = viewUrl;
}
  else if (_PREV_MS_OFFICE.includes(ext))    {
    const officeToken = await getDocumentPreviewToken(docId);
    dlUrl = `${dmsBase}/document/${docId}/download?token=${encodeURIComponent(officeToken)}&isVersion=false`;
    officeUrl = `https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(dlUrl)}`;
    strategy = 'office';
    src = officeUrl;
  }
  else if (_PREV_INLINE.includes(ext))       { strategy = 'inline';  src  = viewUrl;   }
  else if (_PREV_VIDEO_EXTS.includes(ext))   { strategy = 'video';   mime = _PREV_VIDEO_MIME[ext] || ''; }
  else if (_PREV_AUDIO_EXTS.includes(ext))   { strategy = 'audio';   mime = _PREV_AUDIO_MIME[ext] || ''; }
  else if (_PREV_IMAGE_EXTS.includes(ext))   { strategy = 'image'; }

  console.log('[Preview] strategy:', strategy);

  const previewPagePath = (typeof __dirname !== 'undefined')
    ? require('path').join(__dirname, 'preview.html')
    : './preview.html';

  const previewFileUrl = previewPagePath.startsWith('/')
    ? `file://${previewPagePath}`
    : `file:///${previewPagePath.replace(/\\/g, '/')}`;

  const qs = new URLSearchParams({
    strategy, ext,
    name : encodeURIComponent(fileName),
    view : encodeURIComponent(viewUrl),
    dl   : encodeURIComponent(dlUrl),
    mime : encodeURIComponent(mime),
    src  : encodeURIComponent(src),
    debug: isDebug ? '1' : '0'
  });

  const fullUrl = `${previewFileUrl}?${qs.toString()}`;
  console.log('[Preview] fullUrl:', fullUrl);

  /* ── PDF: must go through main process ── */
  if (strategy === 'pdf') {
    try {
      const { ipcRenderer } = require('electron');
      ipcRenderer
        .invoke('open-pdf-preview', { pdfUrl: viewUrl, fileName })
        .then(function(res) {
          console.log('[Preview] open-pdf-preview result:', res);
          if (res && res.success === false) {
            console.warn('[Preview] IPC failed, fallback to direct PDF window.open:', res.error);
            _openViaWindowOpen(viewUrl);
          }
        })
        .catch(function(err) {
          console.warn('[Preview] IPC threw, fallback to direct PDF window.open:', err && err.message ? err.message : err);
          _openViaWindowOpen(viewUrl);
        });
    } catch (e) {
      console.warn('[Preview] ipcRenderer unavailable, fallback to direct PDF window.open:', e && e.message ? e.message : e);
      _openViaWindowOpen(viewUrl);
    }
    return;
  }

  _openViaWindowOpen(fullUrl);
}

function _openViaWindowOpen(fullUrl) {
  const win = window.open(fullUrl, '_blank', 'width=1200,height=800,scrollbars=yes,resizable=yes');
  if (!win) { alert('Preview could not open. Please allow popups for this site.'); }
  else win.focus();
}


function calculateDocumentsGridHeight() {
  try {
    const containerRect = documentsContainer.getBoundingClientRect();
    return Math.max(280, window.innerHeight - containerRect.top - 16);
  } catch (_) {
    return 520;
  }
}

// ── Reload grid from page 1 with current filter state ──
function _applyFiltersAndReload(folder) {
  const bar = document.querySelector('.docs-filter-bar');
  if (bar && typeof bar._updateChips === 'function') bar._updateChips();

  if (currentDocumentsGrid) {
    try {
      currentDocumentsGrid.dataSource.query({
        page: 1,
        pageSize: currentDocumentsGrid.dataSource.pageSize() || pageSize,
        sort: currentDocumentsGrid.dataSource.sort() || []
      });
    } catch (_) { showFolderDocuments(folder, 1); }
  } else {
    showFolderDocuments(folder, 1);
  }
}

async function refreshCurrentSelectedFolderTable() {
  const targetFolder = currentFolder || null;
  if (!targetFolder) return;

  const bar = document.querySelector('.docs-filter-bar');
  if (bar && typeof bar._updateChips === 'function') bar._updateChips();

  if (currentDocumentsGrid && currentDocumentsGrid.dataSource) {
    try {
      currentDocumentsGrid.dataSource.query({
        page: currentDocumentsGrid.dataSource.page() || currentPage || 1,
        pageSize: currentDocumentsGrid.dataSource.pageSize() || pageSize,
        sort: currentDocumentsGrid.dataSource.sort() || []
      });
      return;
    } catch (_) { }
  }

  await showFolderDocuments(targetFolder, currentPage || 1);
}

// ── Build a removable chip ──
function _makeChip(text, onRemove) {
  const chip = document.createElement('span');
  chip.className = 'filter-chip';
  chip.textContent = text;
  const x = document.createElement('button');
  x.className = 'filter-chip-x';
  x.innerHTML = '&times;';
  x.title = 'Remove filter';
  x.addEventListener('click', (e) => { e.stopPropagation(); onRemove(); });
  chip.appendChild(x);
  return chip;
}

// ── Date format helpers ──
function _pad2(value) {
  return String(value).padStart(2, '0');
}

function _isoToDmy(iso) {          // YYYY-MM-DD → DD/MM/YYYY
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}
function _dmyToIso(dmy) {          // DD/MM/YYYY → YYYY-MM-DD
  if (!dmy) return '';
  const [d, m, y] = dmy.split('/');
  return `${y}-${m}-${d}`;
}
function _formatLocalIsoDate(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';

  return `${date.getFullYear()}-${_pad2(date.getMonth() + 1)}-${_pad2(date.getDate())}`;
}

function _formatLocalDateTime(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';

  return `${_pad2(date.getDate())}/${_pad2(date.getMonth() + 1)}/${date.getFullYear()} ` +
    `${_pad2(date.getHours())}:${_pad2(date.getMinutes())}:${_pad2(date.getSeconds())}`;
}

function _formatUtcDateTime(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';

  return `${_pad2(date.getUTCDate())}/${_pad2(date.getUTCMonth() + 1)}/${date.getUTCFullYear()} ` +
    `${_pad2(date.getUTCHours())}:${_pad2(date.getUTCMinutes())}:${_pad2(date.getUTCSeconds())}`;
}

function _buildLocalBoundaryDateFromIso(iso, boundary = 'start') {
  const isoValue = String(iso || '').trim();
  const match = isoValue.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const isEndBoundary = boundary === 'end';
  const date = new Date(
    year,
    month - 1,
    day,
    isEndBoundary ? 23 : 0,
    isEndBoundary ? 59 : 0,
    isEndBoundary ? 59 : 0
  );

  if (
    Number.isNaN(date.getTime()) ||
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }

  return date;
}

function _parseUtcDateTimeParts(dateText, timeText = '00:00:00') {
  const dateMatch = String(dateText || '').trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  const timeMatch = String(timeText || '').trim().match(/^(\d{2}):(\d{2}):(\d{2})$/);
  if (!dateMatch || !timeMatch) return null;

  const day = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const year = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const second = Number(timeMatch[3]);

  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return null;
  }

  return date;
}

function _buildCreateDateStringUtcRange(startIso, endIso) {
  const startLocal = _buildLocalBoundaryDateFromIso(startIso, 'start');
  const endLocal = _buildLocalBoundaryDateFromIso(endIso, 'end');
  if (!startLocal || !endLocal) return '';

  return `${_formatUtcDateTime(startLocal)} - ${_formatUtcDateTime(endLocal)}`;
}

function _parseCreateDateStringRange(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;

  const match = raw.match(
    /^(\d{2}\/\d{2}\/\d{4})(?:\s+(\d{2}:\d{2}:\d{2}))?\s*-\s*(\d{2}\/\d{2}\/\d{4})(?:\s+(\d{2}:\d{2}:\d{2}))?$/
  );
  if (!match) return null;

  const startDateText = match[1];
  const startTimeText = match[2] || '';
  const endDateText = match[3];
  const endTimeText = match[4] || '';
  const startUtcDate = _parseUtcDateTimeParts(startDateText, startTimeText || '00:00:00');
  const endUtcDate = _parseUtcDateTimeParts(endDateText, endTimeText || '00:00:00');

  return {
    startDateText,
    startTimeText,
    endDateText,
    endTimeText,
    startIso: startUtcDate ? _formatLocalIsoDate(startUtcDate) : _dmyToIso(startDateText),
    endIso: endUtcDate ? _formatLocalIsoDate(endUtcDate) : _dmyToIso(endDateText),
    startLocalText: startUtcDate ? _formatLocalDateTime(startUtcDate) : `${startDateText}${startTimeText ? ` ${startTimeText}` : ''}`,
    endLocalText: endUtcDate ? _formatLocalDateTime(endUtcDate) : `${endDateText}${endTimeText ? ` ${endTimeText}` : ''}`
  };
}

const STATUS_LEGEND_INFO_ICON_SVG = `
  <svg viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
    <circle cx="8" cy="8" r="6.25" stroke="currentColor" stroke-width="1.5" />
    <path d="M8 7.1V11" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
    <circle cx="8" cy="4.8" r="0.9" fill="currentColor" />
  </svg>`;

function buildDocumentsStatusLegend() {
  const legend = document.createElement('div');
  legend.className = 'filter-status-legend';

  const tooltipId = 'documentsStatusLegendCard';
  const sections = [
    {
      title: 'Lock Indicators',
      items: [
        {
          type: 'lock',
          variant: 'self',
          description: 'Document is checked out by you.'
        },
        {
          type: 'lock',
          variant: 'other',
          description: 'Document is checked out by another user.'
        }
      ]
    },
    {
      title: 'Status Badges',
      items: [
        {
          type: 'status',
          status: GRID_SYNC_STATUS.NOT_SYNCED,
          description: 'The document is not available in the local folder.'
        },
        {
          type: 'status',
          status: GRID_SYNC_STATUS.SYNCED,
          description: 'The document is successfully synced, and both the local and server versions are the same.'
        },
        {
          type: 'status',
          status: GRID_SYNC_STATUS.FAILED,
          description: 'The document could not be saved to the server after editing. A retry option is available.'
        },
        {
          type: 'status',
          status: GRID_SYNC_STATUS.CONFLICT,
          description: 'The local and server versions are different.'
        }
      ]
    }
  ];

  const sectionsHtml = sections.map((section) => {
    const itemsHtml = section.items.map((item) => {
      let indicatorHtml = '';

      if (item.type === 'lock') {
        indicatorHtml = `<span class="status-legend-lock-swatch" data-variant="${item.variant}">${KENDO_LOCK_ICON_SVG}</span>`;
      } else {
        const meta = getGridSyncStatusMeta(item.status);
        indicatorHtml = `<span class="doc-status-badge ${meta.badgeClass}">${escapeHtml(meta.label)}</span>`;
      }

      return `
        <div class="status-legend-item">
          <div class="status-legend-indicator">${indicatorHtml}</div>
          <div class="status-legend-copy">
            <div class="status-legend-description">${escapeHtml(item.description)}</div>
          </div>
        </div>`;
    }).join('');

    return `
      <section class="status-legend-section">
        <div class="status-legend-section-title">${escapeHtml(section.title)}</div>
        ${itemsHtml}
      </section>`;
  }).join('');

  legend.innerHTML = `
    <button type="button" class="status-legend-trigger" aria-label="Status badge details" aria-describedby="${tooltipId}" title="Status details">
      ${STATUS_LEGEND_INFO_ICON_SVG}
    </button>
    <div id="${tooltipId}" class="status-legend-card" role="tooltip">
      <div class="status-legend-card-title">Status Details</div>
      <div class="status-legend-card-subtitle">Lock indicators and Status badges used in the document table.</div>
      ${sectionsHtml}
    </div>`;

  return legend;
}

function buildFilterBar(folder) {
  const bar = document.createElement('div');
  bar.className = 'docs-filter-bar';

  /* ── Document Name ── */
  const nameWrap      = document.createElement('div');
  nameWrap.className  = 'filter-field';
  const nameLabel     = document.createElement('label');
  nameLabel.className = 'filter-label';
  nameLabel.textContent = 'Document Name';
  const nameInputWrap = document.createElement('div');
  nameInputWrap.className = 'filter-input-wrap';
  const nameInput     = document.createElement('input');
  nameInput.type        = 'text';
  nameInput.className   = 'filter-input';
  nameInput.placeholder = 'Search by name…';
  nameInput.value       = activeSearchQuery;
  const nameClear     = document.createElement('button');
  nameClear.className = 'filter-clear-btn';
  nameClear.title     = 'Clear name filter';
  nameClear.innerHTML = '&times;';
  nameClear.style.display = activeSearchQuery ? 'flex' : 'none';
  nameInputWrap.appendChild(nameInput);
  nameInputWrap.appendChild(nameClear);
  nameWrap.appendChild(nameLabel);
  nameWrap.appendChild(nameInputWrap);

  let nameDebounceTimer = null;
  nameInput.addEventListener('input', () => {
    const val = nameInput.value.trim();
    nameClear.style.display = val ? 'flex' : 'none';
    clearTimeout(nameDebounceTimer);
    const delay = val.length === 0 ? 0 : (val.length < 3 ? null : 500);
    if (delay === null) return;       // wait until 3+ chars
    nameDebounceTimer = setTimeout(() => {
      activeSearchQuery = val;
      _applyFiltersAndReload(folder);
    }, delay);
  });
  nameClear.addEventListener('click', () => {
    nameInput.value = '';
    nameClear.style.display = 'none';
    activeSearchQuery = '';
    _applyFiltersAndReload(folder);
  });

  /* ── Uploaded Date range ── */
  const dateWrap      = document.createElement('div');
  dateWrap.className  = 'filter-field';
  const dateLabel     = document.createElement('label');
  dateLabel.className = 'filter-label';
  dateLabel.textContent = 'Uploaded Date';
  const dateInputWrap = document.createElement('div');
  dateInputWrap.className = 'filter-input-wrap filter-date-wrap';
  const startInput    = document.createElement('input');
  startInput.type     = 'date';
  startInput.className = 'filter-input filter-date-input';
  startInput.title    = 'Start date';
  const dateSep       = document.createElement('span');
  dateSep.className   = 'filter-date-sep';
  dateSep.textContent = '→';
  const endInput      = document.createElement('input');
  endInput.type       = 'date';
  endInput.className  = 'filter-input filter-date-input';
  endInput.title      = 'End date';
  const dateClear     = document.createElement('button');
  dateClear.className = 'filter-clear-btn';
  dateClear.title     = 'Clear date filter';
  dateClear.innerHTML = '&times;';
  dateClear.style.display = 'none';
  dateInputWrap.appendChild(startInput);
  dateInputWrap.appendChild(dateSep);
  dateInputWrap.appendChild(endInput);
  dateInputWrap.appendChild(dateClear);
  dateWrap.appendChild(dateLabel);
  dateWrap.appendChild(dateInputWrap);

  // Restore active date range
  if (activeCreateDateString) {
    const parsedRange = _parseCreateDateStringRange(activeCreateDateString);
    if (parsedRange) {
      startInput.value = parsedRange.startIso;
      endInput.value   = parsedRange.endIso;
      dateClear.style.display = 'flex';
    }
  }

  function _clearDateFilterValidation() {
    endInput.setCustomValidity('');
  }

  function _parseCompleteIsoDate(value) {
    return _buildLocalBoundaryDateFromIso(value, 'start');
  }

  function _tryApplyDateFilter(options = {}) {
    const reportInvalidRange = options.reportInvalidRange === true;
    const allowFocusedEndValidation = options.allowFocusedEndValidation === true;
    if (!allowFocusedEndValidation && document.activeElement === endInput) return;
    const s = startInput.value;
    const e = endInput.value;

    if (!s && !e) {
      _clearDateFilterValidation();
      activeCreateDateString  = '';
      dateClear.style.display = 'none';
      _applyFiltersAndReload(folder);
      return;
    }

    _clearDateFilterValidation();
    dateClear.style.display = (s || e) ? 'flex' : 'none';

    const startDate = _parseCompleteIsoDate(s);
    const endDate = _buildLocalBoundaryDateFromIso(e, 'end');
    if (!startDate || !endDate) return;

    if (!allowFocusedEndValidation && document.activeElement === endInput) return;

    if (s && e) {
      if (startDate.getTime() > endDate.getTime()) {
        endInput.setCustomValidity('End date must be ≥ start date');
        if (reportInvalidRange) endInput.reportValidity();
        return;
      }

      activeCreateDateString  = _buildCreateDateStringUtcRange(s, e);
      dateClear.style.display = 'flex';
      _applyFiltersAndReload(folder);
    }
  }

  function _handleDateInputTyping() {
    _clearDateFilterValidation();
    dateClear.style.display = (startInput.value || endInput.value) ? 'flex' : 'none';
  }

  startInput.addEventListener('input',  _handleDateInputTyping);
  endInput.addEventListener('input',    _handleDateInputTyping);
  startInput.addEventListener('change', (e) => {
    if (e.relatedTarget === dateClear) return;
    _tryApplyDateFilter();
  });
  endInput.addEventListener('change',   () => _tryApplyDateFilter({ allowFocusedEndValidation: true }));
  endInput.addEventListener('blur', (e) => {
    if (e.relatedTarget === dateClear) return;
    _tryApplyDateFilter({ reportInvalidRange: true, allowFocusedEndValidation: true });
  });
  dateClear.addEventListener('click', () => {
    _clearDateFilterValidation();
    startInput.value        = '';
    endInput.value          = '';
    activeCreateDateString  = '';
    dateClear.style.display = 'none';
    _applyFiltersAndReload(folder);
  });

  /* ── Chips row ── */
  const chipsRow    = document.createElement('div');
  chipsRow.className = 'filter-chips-row';
  chipsRow.id       = 'filterChipsRow';

  const fieldsRow   = document.createElement('div');
  fieldsRow.className = 'filter-fields-row';
  fieldsRow.appendChild(nameWrap);
  fieldsRow.appendChild(dateWrap);
  fieldsRow.appendChild(buildDocumentsStatusLegend());
  bar.appendChild(fieldsRow);
  bar.appendChild(chipsRow);

  function _updateChips() {
    chipsRow.innerHTML = '';
    if (activeSearchQuery) {
      chipsRow.appendChild(_makeChip(`Name: "${activeSearchQuery}"`, () => {
        nameInput.value = '';
        nameClear.style.display = 'none';
        activeSearchQuery = '';
        _applyFiltersAndReload(folder);
      }));
    }
    if (activeCreateDateString) {
      const parsedRange = _parseCreateDateStringRange(activeCreateDateString);
      const chipText = parsedRange
        ? `Date: ${_isoToDmy(parsedRange.startIso)} → ${_isoToDmy(parsedRange.endIso)}`
        : `Date: ${activeCreateDateString}`;

      chipsRow.appendChild(_makeChip(chipText, () => {
        startInput.value        = '';
        endInput.value          = '';
        activeCreateDateString  = '';
        dateClear.style.display = 'none';
        _applyFiltersAndReload(folder);
      }));
    }
    if (chipsRow.querySelectorAll('.filter-chip').length > 1) {
      const clearAll = document.createElement('button');
      clearAll.className   = 'filter-chip filter-chip-clear-all';
      clearAll.textContent = 'Clear all';
      clearAll.addEventListener('click', () => {
        nameInput.value = '';   nameClear.style.display = 'none';
        startInput.value = '';  endInput.value = '';
        activeSearchQuery = '';  activeCreateDateString = '';
        dateClear.style.display = 'none';
        _applyFiltersAndReload(folder);
      });
      chipsRow.appendChild(clearAll);
    }
    chipsRow.style.display = chipsRow.querySelectorAll('.filter-chip').length ? 'flex' : 'none';
  }

  bar._updateChips = _updateChips;
  _updateChips();
  return bar;
}

function renderKendoDocumentsGrid(folder, initialPageResult, bulkSyncBtn) {
  if (!kendoUi || !window.jQuery) {
    documentsContainer.innerHTML = '<p>⚠️ Kendo Grid is not available in this renderer.</p>';
    paginationContainer.innerHTML = '';
    currentDocumentsGrid = null;
    hideLoader();
    return;
  }

  try {
    if (currentDocumentsGrid && typeof currentDocumentsGrid.destroy === 'function') {
      currentDocumentsGrid.destroy();
    }
  } catch (_) { }

  currentDocumentsGrid = null;
  paginationContainer.innerHTML = '';

  const documentsCard = document.createElement('div');
  documentsCard.className = 'documents-card documents-kendo-card';

  // ── FILTER BAR ──
  const filterBar = buildFilterBar(folder);
  documentsCard.appendChild(filterBar);
  // ── END FILTER BAR ──

  const gridHost = document.createElement('div');
  gridHost.id = 'documentsKendoGrid';
  gridHost.className = 'documents-kendo-grid';

  documentsCard.appendChild(gridHost);
  documentsContainer.innerHTML = '';
  documentsContainer.appendChild(documentsCard);

  let cachedInitialPage = {
    docs: Array.isArray(initialPageResult?.docs) ? initialPageResult.docs : [],
    total: typeof initialPageResult?.total === 'number' ? initialPageResult.total : 0,
    page: initialPageResult?.page || 1,
    pageSize: initialPageResult?.pageSize || pageSize,
    orderBy: 'createdDate desc'
  };

  const grid = window.jQuery(gridHost).kendoGrid({
    height: calculateDocumentsGridHeight(),
    scrollable: true,
    sortable: { mode: 'single', allowUnsort: false },
    resizable: true,
    noRecords: {
      template: function () {
        return '<div class="documents-grid-empty">No documents found in this folder.</div>';
      }
    },
    pageable: {
      refresh: false,
      pageSizes: [10, 20, 30, 50, 100],
      buttonCount: 5,
      info: true,
      messages: {
        display: '{0}-{1} of {2}',
        empty: '0-0 of 0',
        itemsPerPage: 'Items Per Page :',
        page: 'Page',
        of: 'of {0}'
      }
    },
    columns: [
      ...(!(window.outlookMode || document.body.classList.contains('outlook-mode'))
        ? [{ field: '_lockState', title: 'Lock', width: 50, sortable: false }]
        : []),
      ...(SHOW_KENDO_SELECTION_COLUMN
        ? [{ field: '_select', title: '', width: 40, sortable: false, headerTemplate: '<input type="checkbox" id="selectAllDocs" />' }]
        : []),
      { field: '_actions', title: 'Actions', width: (window.outlookMode || document.body.classList.contains('outlook-mode')) ? 100 : 160, sortable: false },
      { field: 'name', title: 'Document Name', width: 190 },
      { field: 'version', title: 'Version', width: 80, sortable: false },
      ...(!(window.outlookMode || document.body.classList.contains('outlook-mode'))
        ? [{ field: '_status', title: 'Status', width: 110, sortable: false }]
        : []),
      { field: 'createdDate', title: 'Uploaded Date', width: 150 },
      { field: 'createdBy', title: 'Uploaded By', width: 125, sortable: true },
      { field: 'modifiedDate', title: 'Modified Date', width: 150 },
      { field: 'modifiedBy', title: 'Modified By', width: 125, sortable: true },
    ],
    rowTemplate: function (dataItem) {
      return buildDocumentGridRowHtml(dataItem);
    },
    altRowTemplate: function (dataItem) {
      return buildDocumentGridRowHtml(dataItem);
    },
    dataSource: new kendoUi.data.DataSource({
      serverPaging: true,
      serverSorting: true,
      page: cachedInitialPage.page,
      pageSize: cachedInitialPage.pageSize,
      transport: {
        read: async function (options) {
          const requestedPageSize = Math.max(1, Number(options?.data?.take) || pageSize || 10);
          const requestedSkip = Math.max(0, Number(options?.data?.skip) || 0);
          const requestedPage = Math.floor(requestedSkip / requestedPageSize) + 1;

          const sortArray = Array.isArray(options?.data?.sort) ? options.data.sort : [];
          const _sortFieldMap = { name: 'name', createdDate: 'createdDate', createdBy: 'createdBy', modifiedDate: 'modifiedDate', modifiedBy: 'modifiedBy' };
          const _sortDesc = sortArray[0];
          const orderBy = _sortDesc
            ? `${_sortFieldMap[_sortDesc.field] || 'createdDate'} ${_sortDesc.dir === 'desc' ? 'desc' : 'asc'}`
            : 'createdDate desc';

          currentPage = requestedPage;
          pageSize = requestedPageSize;

          try {
            localStorage.setItem('explorer.pageSize', pageSize);
          } catch (_) { }

          showLoader();

          try {
            let result = null;
            if (
              cachedInitialPage &&
              cachedInitialPage.page === requestedPage &&
              cachedInitialPage.pageSize === requestedPageSize &&
              cachedInitialPage.orderBy === orderBy
            ) {
              result = cachedInitialPage;
              cachedInitialPage = null;
            } else {
              result = await fetchFolderDocumentsPage(
                folder,
                requestedPage,
                requestedPageSize,
                orderBy,
                { searchQuery: activeSearchQuery, createDateString: activeCreateDateString }
              );
            }

            result.docs = await hydrateDocumentSyncStateForDocs(folder, result.docs || []);

            currentPageDocMap = new Map((result.docs || []).map((doc) => [
              String(doc.id),
              Object.assign({}, doc, { isCheckedIn: doc.isCheckedIn })
            ]));

            options.success({
              data: result.docs || [],
              total: typeof result.total === 'number' ? result.total : 0
            });
          } catch (err) {
            console.error('Failed to load documents for Kendo Grid:', err);
            options.error(err);
            documentsContainer.innerHTML = `<p>❌ Failed to load documents: ${escapeHtml(err?.message || 'Unknown error')}</p>`;
            hideLoader();
          }
        }
      },
      schema: {
        data: 'data',
        total: 'total'
      }
    }),
    dataBound: function (e) {
      currentDocumentsGrid = e.sender;
      currentPage = e.sender.dataSource.page() || 1;
      pageSize = e.sender.dataSource.pageSize() || pageSize;

      try {
        localStorage.setItem('explorer.pageSize', pageSize);
      } catch (_) { }

      const gridRoot = e.sender.wrapper[0];
      Array.from(gridRoot.querySelectorAll('tr.document-item-row')).forEach((row) => {
        const docId = String(row.dataset.docId || '');
        const doc = currentPageDocMap.get(docId);
        const viewBtn = row.querySelector('.view-btn');

        if (viewBtn) {
          viewBtn.dataset._locked = isDocServerCheckedOut(doc) ? '1' : '0';
        }

        setGridRowComputedStatusState(docId, doc?._syncState?.status, doc?._syncState?.title);

        if (doc) {
          try {
            enableInlineRename(row, doc, getFolderIdForApi(folder));
          } catch (err) {
            console.warn('Inline rename init failed for grid row', err);
          }
        }
      });

      bindDocumentGridInteractions(e.sender, folder, bulkSyncBtn);
      updateDocumentGridSelectionState(gridRoot, bulkSyncBtn);
      hideLoader();
    }
  }).data('kendoGrid');

  currentDocumentsGrid = grid;
  bindDocumentGridInteractions(grid, folder, bulkSyncBtn);

  function adjustDocumentsGridHeight() {
    try {
      // Total available height from the top of documentsContainer
      // down to the bottom of the viewport.
      const containerRect = documentsContainer.getBoundingClientRect();
      const available = Math.max(280, window.innerHeight - containerRect.top - 16);
  
      // Measure the filter bar's current rendered height (includes
      // chips row when it is visible).
      const filterBarH = (filterBar && filterBar.offsetHeight) ? filterBar.offsetHeight : 0;
  
      // The card gets the full available height.
      documentsCard.style.height = available + 'px';
  
      // The Kendo grid host fills what's left after the filter bar.
      // CSS flex handles this automatically once min-height:0 is set,
      // but we also set an explicit pixel height as a Kendo fallback
      // because kendoGrid.resize() needs a concrete number.
      const gridHeight = Math.max(200, available - filterBarH);
      gridHost.style.height = gridHeight + 'px';
  
      if (currentDocumentsGrid && currentDocumentsGrid.wrapper) {
        currentDocumentsGrid.wrapper.height(gridHeight);
        try { currentDocumentsGrid.resize(); } catch (_) {}
      }
    } catch (err) {
      console.warn('adjustDocumentsGridHeight failed:', err);
    }
  }

  window._dmsAdjustDocsCardRef = adjustDocumentsGridHeight;
  // Add the resize listener only once across all grid renders
  if (!window._dmsAdjustDocsCardListenerAdded) {
    window.addEventListener('resize', () => {
      try {
        if (typeof window._dmsAdjustDocsCardRef === 'function') {
          window._dmsAdjustDocsCardRef();
        }
      } catch (e) {
        console.warn('resize adjust handler failed', e);
      }
    });
    window._dmsAdjustDocsCardListenerAdded = true;
  }


// Watch the filter bar for height changes (chips row toggling).
// Re-run the height adjuster whenever its DOM subtree mutates.
if (filterBar) {
  if (window._dmsFilterBarObserver) {
    try { window._dmsFilterBarObserver.disconnect(); } catch (_) { }
  }
  window._dmsFilterBarObserver = new MutationObserver(() => {
    try {
      if (typeof window._dmsAdjustDocsCardRef === 'function') {
        // Small rAF delay so the browser has committed the new height
        requestAnimationFrame(window._dmsAdjustDocsCardRef);
      }
    } catch (_) { }
  });
  window._dmsFilterBarObserver.observe(filterBar, {
    attributes: true,       // catches display:flex / display:none on chips row
    childList: true,        // catches chip elements being added/removed
    subtree: true,
    attributeFilter: ['style', 'class']
  });
}

// Initial sizing pass — defer so Kendo has fully rendered
setTimeout(() => {
  try { adjustDocumentsGridHeight(); } catch (_) { }
}, 50);
}

/* -------------------------------------------------------------------------- */
/*                             🔹 BREADCRUMB HELPERS                          */
/* -------------------------------------------------------------------------- */

const EMPTY_GUID = '00000000-0000-0000-0000-000000000000';

function hasResolvableParentId(parentId) {
  if (parentId == null || parentId === '') return false;
  return String(parentId).toLowerCase() !== EMPTY_GUID;
}

function buildBreadcrumbs(folder) {
  if (!folder) return 'Select a folder to upload document';

  const breadcrumbs = [];
  let currentFolder = folder;
  const maxDepth = 50; // Prevent infinite loops
  let depth = 0;

  // Build the path by traversing up the hierarchy
  while (currentFolder && depth < maxDepth) {
    const folderName = currentFolder.name || currentFolder.categoryName || 'Unnamed Folder';
    breadcrumbs.unshift({
      name: folderName,
      folder: currentFolder
    });

    // Find parent folder in allFolders array
    if (hasResolvableParentId(currentFolder.parentId)) {
      currentFolder = findFolderById(currentFolder.parentId);
    } else {
      currentFolder = null;
    }
    depth++;
  }

  // Join with breadcrumb separator
  return breadcrumbs.map(b => b.name).join(' › ');
}

function buildClickableBreadcrumbs(folder) {
  if (!folder) {
    selectedFolderName.textContent = 'Select a folder to upload document';
    try { delete selectedFolderName.dataset.fullBreadcrumbs; } catch (_) { }
    try { delete selectedFolderName.dataset.localSyncFolderPath; } catch (_) { }
    return;
  }

  const breadcrumbs = [];
  let currentFolder = folder;
  const maxDepth = 50; // Prevent infinite loops
  let depth = 0;

  // Build the path by traversing up the hierarchy
  while (currentFolder && depth < maxDepth) {
    const folderName = currentFolder.name || currentFolder.categoryName || 'Unnamed Folder';
    breadcrumbs.unshift({
      name: folderName,
      folder: currentFolder
    });

    // Find parent folder in allFolders array
    if (hasResolvableParentId(currentFolder.parentId)) {
      currentFolder = findFolderById(currentFolder.parentId);
    } else {
      currentFolder = null;
    }
    depth++;
  }

  // Clear previous content
  selectedFolderName.innerHTML = '';

  // Persist full breadcrumb segments for non-UI consumers (e.g., openFilePreview).
  // This avoids using collapsed UI text like "..." when the breadcrumb is truncated.
  try {
    selectedFolderName.dataset.fullBreadcrumbs = JSON.stringify(breadcrumbs.map(b => b && b.name).filter(Boolean));
  } catch (_) { }

  // Determine if we need to collapse breadcrumbs with ellipsis
  const MAX_VISIBLE_BREADCRUMBS = 4; // Show first + ellipsis + last when more than this
  const shouldCollapse = breadcrumbs.length > MAX_VISIBLE_BREADCRUMBS;

  if (shouldCollapse) {
    // Show: First folder › ... › Last few folders
    const firstBreadcrumb = breadcrumbs[0];
    const lastBreadcrumbs = breadcrumbs.slice(-2); // Show last 2 folders
    const hiddenBreadcrumbs = breadcrumbs.slice(1, -2); // All middle folders

    // Add first folder
    appendBreadcrumbItem(firstBreadcrumb, 0, breadcrumbs.length);

    // Add separator
    appendSeparator();

    // Add ellipsis dropdown for hidden folders
    if (hiddenBreadcrumbs.length > 0) {
      appendEllipsisDropdown(hiddenBreadcrumbs);
      appendSeparator();
    }

    // Add last folders
    lastBreadcrumbs.forEach((breadcrumb, index) => {
      appendBreadcrumbItem(breadcrumb, breadcrumbs.length - 2 + index, breadcrumbs.length);
      if (index < lastBreadcrumbs.length - 1) {
        appendSeparator();
      }
    });

  } else {
    // Show all breadcrumbs normally when path is short
    breadcrumbs.forEach((breadcrumb, index) => {
      appendBreadcrumbItem(breadcrumb, index, breadcrumbs.length);
      if (index < breadcrumbs.length - 1) {
        appendSeparator();
      }
    });
  }

  // Helper: Append a breadcrumb item
  function appendBreadcrumbItem(breadcrumb, index, totalCount) {
    const span = document.createElement('span');
    span.className = 'breadcrumb-item';
    span.textContent = breadcrumb.name;

    const isCurrentFolder = index === totalCount - 1;
    const isRootFolder = breadcrumb.folder.parentId == null;

    if (!isCurrentFolder && !isRootFolder) {
      span.className += ' clickable';
      span.title = `Navigate to ${breadcrumb.name}`;
      span.addEventListener('click', async () => {
        await showFolderDocuments(breadcrumb.folder, 1);

        // Update folder selection in UI
        document.querySelectorAll('.folder-label.selected').forEach(el => {
          el.classList.remove('selected');
        });

        // Find and select the folder in the tree
        const folderLabels = document.querySelectorAll('.folder-label');
        folderLabels.forEach(label => {
          const folderNameEl = label.querySelector('.folder-name');
          if (folderNameEl && folderNameEl.textContent === breadcrumb.name) {
            label.classList.add('selected');
          }
        });
      });
    } else if (isCurrentFolder) {
      span.className += ' current';
    } else if (isRootFolder) {
      span.className += ' root-folder';
      span.title = 'Root folder (not navigable)';
    }

    selectedFolderName.appendChild(span);
  }

  // Helper: Append separator
  function appendSeparator() {
    const separator = document.createElement('span');
    separator.className = 'breadcrumb-separator';
    separator.textContent = ' › ';
    selectedFolderName.appendChild(separator);
  }

  // Helper: Append ellipsis with dropdown menu
  function appendEllipsisDropdown(hiddenBreadcrumbs) {
    const ellipsisContainer = document.createElement('span');
    ellipsisContainer.className = 'breadcrumb-ellipsis-container';
    ellipsisContainer.style.position = 'relative';
    ellipsisContainer.style.display = 'inline-block';

    const ellipsisBtn = document.createElement('span');
    ellipsisBtn.className = 'breadcrumb-ellipsis breadcrumb-item clickable';
    ellipsisBtn.textContent = '...';
    ellipsisBtn.title = 'Show hidden folders';
    ellipsisBtn.style.cursor = 'pointer';
    ellipsisBtn.style.padding = '0 4px';
    ellipsisBtn.style.fontWeight = 'bold';

    const dropdown = document.createElement('div');
    dropdown.className = 'breadcrumb-dropdown';

    // Initially hide the dropdown
    dropdown.style.position = 'absolute';
    dropdown.style.top = '100%';
    dropdown.style.left = '0';
    dropdown.style.background = 'white';
    dropdown.style.border = '1px solid #ddd';
    dropdown.style.borderRadius = '6px';
    dropdown.style.boxShadow = '0 4px 12px rgba(0,0,0,0.15)';
    dropdown.style.minWidth = '220px';
    dropdown.style.maxHeight = '320px';
    dropdown.style.overflowY = 'auto';
    dropdown.style.zIndex = '10000';
    dropdown.style.marginTop = '8px';
    dropdown.style.padding = '4px 0';
    dropdown.style.display = 'none';
    dropdown.style.visibility = 'hidden';

    // Populate dropdown with hidden folders
    hiddenBreadcrumbs.forEach((breadcrumb) => {
      const dropdownItem = document.createElement('div');
      dropdownItem.className = 'breadcrumb-dropdown-item';
      dropdownItem.textContent = breadcrumb.name;
      dropdownItem.title = breadcrumb.name; // Show full name on hover
      dropdownItem.style.cssText = `
        padding: 10px 16px;
        cursor: pointer;
        transition: background-color 0.2s;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        font-size: 14px;
        color: #333;
      `;

      dropdownItem.addEventListener('mouseenter', () => {
        dropdownItem.style.backgroundColor = '#f5f5f5';
      });

      dropdownItem.addEventListener('mouseleave', () => {
        dropdownItem.style.backgroundColor = 'transparent';
      });

      dropdownItem.addEventListener('click', async (e) => {
        e.stopPropagation();
        // Close dropdown
        dropdown.style.display = 'none';
        dropdown.style.visibility = 'hidden';

        // Navigate to folder
        await showFolderDocuments(breadcrumb.folder, 1);

        // Update folder selection in UI
        document.querySelectorAll('.folder-label.selected').forEach(el => {
          el.classList.remove('selected');
        });

        const folderLabels = document.querySelectorAll('.folder-label');
        folderLabels.forEach(label => {
          const folderNameEl = label.querySelector('.folder-name');
          if (folderNameEl && folderNameEl.textContent === breadcrumb.name) {
            label.classList.add('selected');
          }
        });
      });

      dropdown.appendChild(dropdownItem);
    });

    // Toggle dropdown on ellipsis click
    ellipsisBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();

      const isCurrentlyVisible = dropdown.style.visibility === 'visible';

      // Close all other dropdowns first
      document.querySelectorAll('.breadcrumb-dropdown').forEach(d => {
        d.style.display = 'none';
        d.style.visibility = 'hidden';
      });

      // Toggle this dropdown (opposite of current state)
      if (isCurrentlyVisible) {
        dropdown.style.display = 'none';
        dropdown.style.visibility = 'hidden';
      } else {
        dropdown.style.display = 'block';
        dropdown.style.visibility = 'visible';
      }

    });

    // Close dropdown when clicking outside (use setTimeout to avoid same-click interference)
    setTimeout(() => {
      const closeDropdown = (e) => {
        if (!ellipsisContainer.contains(e.target)) {
          if (dropdown.style.visibility === 'visible') {
            dropdown.style.display = 'none';
            dropdown.style.visibility = 'hidden';
          }
        }
      };

      document.addEventListener('click', closeDropdown);

      // Store reference to remove listener if needed
      ellipsisContainer._closeHandler = closeDropdown;
    }, 100);

    ellipsisContainer.appendChild(ellipsisBtn);
    ellipsisContainer.appendChild(dropdown);
    selectedFolderName.appendChild(ellipsisContainer);
  }
}

function folderIdsEqual(a, b) {
  if (a == null || b == null) return false;
  return String(a) === String(b);
}

function findFolderById(folderId) {
  if (folderId == null || folderId === '' || !allFolders) return null;

  function searchInFolders(folders) {
    if (!Array.isArray(folders)) return null;

    for (const folder of folders) {
      if (!folder) continue;
      if (folderIdsEqual(folder.id, folderId) || folderIdsEqual(folder.categoryId, folderId)) {
        return folder;
      }
      const kids = folder.children || folder.Children;
      if (Array.isArray(kids) && kids.length > 0) {
        const found = searchInFolders(kids);
        if (found) return found;
      }
    }
    return null;
  }

  return searchInFolders(allFolders);
}

/**
 * Check if a folder exists in the local sync directory using folder ID
 * @param {object} folder - The folder object
 * @returns {Promise<boolean>} - True if folder exists locally, false otherwise
 */
async function isFolderExistsLocally(folder) {
  try {
    const fid = folder?.id ?? folder?.categoryId;
    if (!folder || fid == null || fid === '') return false;

    // Use IPC to check if folder exists locally via FileSystemManager
    let localFolderPath = null;

    if (window.electronAPI && typeof window.electronAPI.invoke === 'function') {
      localFolderPath = await window.electronAPI.invoke('find-folder-locally', fid);
    } else if (typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
      localFolderPath = await ipcRenderer.invoke('find-folder-locally', fid);
    }

    const exists = !!localFolderPath;
    const folderName = folder.name || folder.categoryName || 'Unknown';

    return exists;
  } catch (err) {
    console.error('❌ Error checking folder existence:', err);
    return false;
  }
}

/**
 * Sync newly-fetched lazy children under a known parent local path.
 *
 * @param {Array}  folders         - Children returned by fetchUserMyFolderLeft
 * @param {string} parentLocalPath - The absolute local path of the PARENT folder
 *                                   (read from folderLabel.dataset or computed
 *                                    when the parent was originally synced)
 */
async function syncFolderChildrenToLocal(folders, parentLocalPath) {
  if (!Array.isArray(folders) || folders.length === 0) return;
  if (!parentLocalPath) {
    console.warn('⚠️ syncFolderChildrenToLocal: no parentLocalPath provided — skipping');
    return;
  }

  const companyId = localStorage.getItem('session.selectedCompanyId') || '';

  for (const folder of folders) {
    if (!folder || !folder.id) continue;

    try {
      // Ask main process to create  <parentLocalPath>/<folderName>/  and write metadata
      const result = await window.electronAPI.invoke(
        'sync-folder-under-path',
        {
          parentPath: parentLocalPath,
          folderName: folder.name || folder.categoryName || folder.id,
          folderId: folder.id,
          companyId: companyId
        }
      );

      if (result && result.success) {
        // Store the returned local path back onto the folder object so that
        // nested children can use it as their own parentLocalPath later.
        folder.__localPath = result.folderPath;
      }

      // Recurse for already-loaded sub-children (rare but possible)
      const kids = folder.children || folder.Children;
      if (Array.isArray(kids) && kids.length && folder.__localPath) {
        await syncFolderChildrenToLocal(kids, folder.__localPath);
      }

    } catch (err) {
      console.warn(`⚠️ syncFolderChildrenToLocal: failed for "${folder.name}"`, err?.message || err);
    }
  }
}
/**
 * Sync a folder to local machine by creating its structure
 * Uses the folder hierarchy to build the correct path dynamically
 * @param {object} folder - The folder object to sync
 * @param {string} [datasetLocalPath] - Absolute path from tree row (preferred when set)
 * @returns {Promise<{success: boolean, path?: string, error?: string}>}
 */
async function syncFolderToLocal(folder, datasetLocalPath) {
  try {
    const folderId = folder?.id ?? folder?.categoryId;
    if (!folder || folderId == null || folderId === '') {
      return { success: false, error: 'Folder object or ID is invalid' };
    }

    // Get company info from localStorage (which has the correct values)
    const companyName = localStorage.getItem('session.selectedCompanyName') || 'Company';
    const companyId = localStorage.getItem('session.selectedCompanyId') || '';
    const sanitize = (s) => (s || '').replace(/[<>:"/\\|?*]/g, '_');
    const companySlug = sanitize(`${companyName}_${companyId}`);

    let folderHierarchy = buildBreadcrumbs(folder);

    if (datasetLocalPath && typeof datasetLocalPath === 'string') {
      try {
        let localSyncDir = null;
        if (window.electronAPI && typeof window.electronAPI.getLocalSyncDir === 'function') {
          localSyncDir = await window.electronAPI.getLocalSyncDir();
        } else if (typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
          localSyncDir = await ipcRenderer.invoke('get-local-sync-dir');
        }
        if (localSyncDir) {
          const baseDir = path.join(localSyncDir, companySlug);
          const rel = path.relative(baseDir, datasetLocalPath);
          if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
            folderHierarchy = rel.split(path.sep).join(' › ');
          }
        }
      } catch (_) { /* keep breadcrumb hierarchy */ }
    }

    // Use IPC to sync folder via FileSystemManager with hierarchy info
    let syncResult = null;

    if (window.electronAPI && typeof window.electronAPI.invoke === 'function') {
      syncResult = await window.electronAPI.invoke('sync-single-folder', folder, companyName, companyId, folderHierarchy);
    } else if (typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
      syncResult = await ipcRenderer.invoke('sync-single-folder', folder, companyName, companyId, folderHierarchy);
    }

    if (!syncResult) {
      return { success: false, error: 'Failed to invoke sync IPC' };
    }

    const folderName = folder.name || folder.categoryName || 'Unknown';
    return syncResult;
  } catch (err) {
    console.error('❌ Error syncing folder:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Find a folder by ID in the folder tree (recursive search)
 * @param {string|number} folderId - The folder ID to find
 * @param {array} folders - Array of folders to search in
 * @returns {object|null} - The found folder object or null
 */
function findFolderByIdInTree(folderId, folders) {
  if (!folders || !Array.isArray(folders)) return null;

  for (const folder of folders) {
    if (!folder) continue;
    if (folderIdsEqual(folder.id, folderId) || folderIdsEqual(folder.categoryId, folderId)) {
      return folder;
    }
    const kids = folder.children || folder.Children;
    if (Array.isArray(kids) && kids.length > 0) {
      const found = findFolderByIdInTree(folderId, kids);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Check if a folder has permission
 * @param {object} folder - The folder object
 * @returns {boolean} - True if folder has permission, false otherwise
 */
function folderHasPermission(folder) {
  if (!folder) return false;
  // Root folders always have permission
  if (folder.parentId == null || folder.parentId === null) return true;
  // Check permission flags
  return folder.permission === true || folder.hasPermission === true;
}

/**
 * Recursively collect all child folders from a folder object
 * If children are not in the folder object, tries to find them from global folder tree data
 * Only includes folders that have permission
 * @param {object} folder - The folder object
 * @param {array} result - Array to collect all folders (passed by reference)
 * @param {set} processedIds - Set of processed folder IDs to avoid duplicates
 * @returns {array} - Array of all folders including parent and all children (with permission only)
 */
function collectAllChildFolders(folder, result = [], processedIds = new Set()) {
  if (!folder || !folder.id) return result;

  const folderId = folder.id || folder.categoryId;
  if (!folderId || processedIds.has(folderId)) return result;

  // Check if folder has permission - skip if no permission
  if (!folderHasPermission(folder)) {
    return result; // Don't add this folder or process its children
  }

  // Mark as processed
  processedIds.add(folderId);

  // Add current folder to result (only if it has permission)
  result.push(folder);

  // Get children - first try from folder object, then from global tree data
  let children = folder.children || folder.Children || [];

  // If no children in folder object, try to find from global tree data
  if ((!children || children.length === 0) && window.folderTreeData) {
    const fullFolder = findFolderByIdInTree(folderId, window.folderTreeData);
    if (fullFolder) {
      children = fullFolder.children || fullFolder.Children || [];
    }
  }

  // Recursively process children (only those with permission will be added)
  if (Array.isArray(children) && children.length > 0) {
    for (const child of children) {
      // Check permission before processing child
      if (folderHasPermission(child)) {
        collectAllChildFolders(child, result, processedIds);
      } else {
      }
    }
  }

  return result;
}

/**
 * Sync a single folder's files (helper function)
 * @param {object} folder - The folder object to sync files for
 * @param {string} token - Authentication token
 * @param {string} companyId - Company ID
 * @param {string} clientId - Client ID
 * @param {string} coreAppId - Core Application ID
 * @returns {Promise<{success: boolean, filesSynced?: number, error?: string}>}
 */
async function syncSingleFolderFiles(folder, token, companyId, clientId, coreAppId) {
  try {
    const folderName = folder.name || folder.categoryName || 'Unknown';

    // Fetch all documents in the folder
    const pageSize = 1000;
    const apiUrl = `${DMS_BASE}/DocumentLibraries`;
    const params = new URLSearchParams({
      Fields: '',
      OrderBy: 'CreatedDate desc',
      CreateDateString: '',
      PageSize: pageSize,
      Skip: 0,
      SearchQuery: '',
      categoryId: folder.id,
      name: '',
      metaTags: '',
      id: '',
      Phase: 'MyFolders',
      documentType: '',
      companyId: companyId,
      clientId: clientId,
      extension: '',
      coreApplicationId: coreAppId
    });

    const res = await axios.get(`${apiUrl}?${params.toString()}`, {
      headers: { Authorization: token }
    });

    const data = res.data;
    const docs = data?.data || data || [];

    if (!Array.isArray(docs) || docs.length === 0) {
      return { success: true, filesSynced: 0 };
    }

    // Sync all documents
    const dmsBaseUrl = DMS_BASE;
    const documentsToSync = docs.map(doc => ({
      id: doc.id,
      name: getDocumentFileName(doc),
      url: doc.url || doc.fileUrl || doc.documentUrl || '',
      downloadUrl: `${dmsBaseUrl}/document/${doc.id}/download?isVersion=false`,
      modifiedDate: doc.modifiedDate || '',
      version: doc.version ?? null
    }));

    const syncData = {
      token,
      folderId: folder.id,
      folderName: folderName,
      documents: documentsToSync,
      overwrite: true
    };

    let syncDocumentsResult = null;
    if (window.electronAPI && typeof window.electronAPI.invoke === 'function') {
      syncDocumentsResult = await window.electronAPI.invoke('sync-documents', syncData);
    } else if (typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
      syncDocumentsResult = await ipcRenderer.invoke('sync-documents', syncData);
    }

    if (!syncDocumentsResult) {
      return { success: false, error: 'Failed to invoke sync-documents IPC' };
    }

    if (syncDocumentsResult.success) {
      const filesSynced = syncDocumentsResult.downloadedCount || documentsToSync.length;
      return { success: true, filesSynced: filesSynced };
    } else {
      return { success: false, error: syncDocumentsResult.error || 'Unknown error' };
    }
  } catch (err) {
    return { success: false, error: err.message || 'Unknown error' };
  }
}

/**
 * Sync a folder with all its files and all child folders recursively
 * First syncs the folder structure, then fetches and syncs all documents from parent and all children
 * @param {object} folder - The folder object to sync
 * @returns {Promise<{success: boolean, path?: string, error?: string, filesSynced?: number}>}
 */
async function syncFolderWithFiles(folder) {
  try {
    if (!folder || !folder.id) {
      return { success: false, error: 'Folder object or ID is invalid' };
    }

    const folderName = folder.name || folder.categoryName || 'Unknown';
    // Step 1: Collect all folders (parent + all children recursively) - only with permission
    const allFolders = collectAllChildFolders(folder);
    // Extract folder IDs that have permission for ZIP filtering
    const allowedFolderIds = allFolders.map(f => String(f.id || f.categoryId)).filter(Boolean);
    // Step 2: Sync folder structure for all folders first (only folders with permission)
    const folderSyncResults = [];
    for (const f of allFolders) {
      // Double-check permission before syncing (safety check)
      if (!folderHasPermission(f)) {
        continue;
      }

      const syncResult = await syncFolderToLocal(f);
      folderSyncResults.push({ folder: f, syncResult: syncResult });
      if (!syncResult.success) {
        console.warn(`⚠️ Failed to sync folder structure for "${f.name || f.categoryName}": ${syncResult.error}`);
      }
    }

    // Get the main folder's path (first folder in the list)
    const mainFolderPath = folderSyncResults[0]?.syncResult?.path;
    if (!mainFolderPath) {
      return { success: false, error: 'Failed to sync main folder structure' };
    }

    // Step 3: Sync files for all folders (parent + children)
    const token = localStorage.getItem('session.dmsToken');
    const companyId = localStorage.getItem('session.selectedCompanyId');
    const userData = JSON.parse(localStorage.getItem('userData') || '{}');
    const clientId = userData?.userDetails?.ClientId || userData?.clientId || 'CL000001';
    const coreAppId = localStorage.getItem('session.dmsAppId');

    if (!token) {
      return { success: false, error: 'No authentication token available' };
    }

    let totalFilesSynced = 0;
    const syncErrors = [];

    // Sync files for each folder (parent and all children) - only folders with permission
    for (const f of allFolders) {
      // Double-check permission before syncing files (safety check)
      if (!folderHasPermission(f)) {
        continue;
      }

      const fName = f.name || f.categoryName || 'Unknown';
      const fileSyncResult = await syncSingleFolderFiles(f, token, companyId, clientId, coreAppId);

      if (fileSyncResult.success) {
        totalFilesSynced += fileSyncResult.filesSynced || 0;
      } else {
        const errorMsg = `Failed to sync files for "${fName}": ${fileSyncResult.error}`;
        console.warn(`⚠️ ${errorMsg}`);
        syncErrors.push(errorMsg);
      }
    }

    if (syncErrors.length > 0 && totalFilesSynced === 0) {
      // If all failed, return error
      return {
        success: false,
        error: `Failed to sync files: ${syncErrors.join('; ')}`,
        path: mainFolderPath
      };
    }

    return {
      success: true,
      path: mainFolderPath,
      filesSynced: totalFilesSynced,
      allowedFolderIds: allowedFolderIds, // Return allowed folder IDs for ZIP filtering
      errors: syncErrors.length > 0 ? syncErrors : undefined
    };
  } catch (err) {
    console.error('❌ Error syncing folder with files:', err);
    return { success: false, error: err.message };
  }
}

let loaderAutoHideTimer = null;

function showLoader(timeoutMs = 30000) {
  const loader = document.getElementById('page-loader');
  if (!loader) return;
  loader.style.display = 'flex';

  // Failsafe: never leave the UI permanently blocked
  try { if (loaderAutoHideTimer) clearTimeout(loaderAutoHideTimer); } catch (_) { }
  loaderAutoHideTimer = setTimeout(() => {
    console.warn('⚠️ Loader auto-hidden (timeout)');
    hideLoader();
  }, timeoutMs);
}

function hideLoader() {
  const loader = document.getElementById('page-loader');
  if (loader) loader.style.display = 'none';
  try { if (loaderAutoHideTimer) clearTimeout(loaderAutoHideTimer); } catch (_) { }
  loaderAutoHideTimer = null;
}

// Emergency escape hatch if something gets stuck
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') hideLoader();
});

/** Absolute local path for the folder row in the tree (matches dataset.localPath). */
function resolveFolderLocalPathFromDom(folder) {
  const fid = folder?.id ?? folder?.categoryId;
  if (fid == null || fid === '') return '';
  try {
    let el = null;
    try {
      el = document.querySelector(`.folder-name[data-folder-id="${CSS.escape(String(fid))}"]`);
    } catch (_) {
      el = document.querySelector(`.folder-name[data-folder-id="${fid}"]`);
    }
    const label = el && el.closest('.folder-label');
    const lp = label && label.dataset ? label.dataset.localPath : '';
    return typeof lp === 'string' ? lp : '';
  } catch (_) {
    return '';
  }
}

async function showFolderDocuments(folder, page = 1) {
  showLoader();
  try {
    currentFolder = folder;
    // Reset filters when navigating to a new folder
    activeSearchQuery      = '';
    activeCreateDateString = '';
    buildClickableBreadcrumbs(folder);
    try {
      const lp = resolveFolderLocalPathFromDom(folder);
      if (lp && selectedFolderName) {
        selectedFolderName.dataset.localSyncFolderPath = lp;
      } else if (selectedFolderName) {
        try { delete selectedFolderName.dataset.localSyncFolderPath; } catch (_) { }
      }
    } catch (_) { }
    // documentsContainer.innerHTML = '<p>📄 Loading documents...</p>';
    // Obtain local sync directory from main process (if available)
    try {
      let localSyncDir = null;
      if (window.electronAPI && typeof window.electronAPI.getLocalSyncDir === 'function') {
        localSyncDir = await window.electronAPI.getLocalSyncDir();
      } else if (typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
        // fallback when preload isn't present
        localSyncDir = await ipcRenderer.invoke('get-local-sync-dir');
      }

      if (localSyncDir) {
        // Optionally expose globally for other renderer code
        window.localSyncDir = localSyncDir;
      } else {
        console.warn('⚠️ Local sync directory not available from main process');
      }
    } catch (err) {
      console.warn('⚠️ Failed to obtain local sync directory:', err);
    }

    const token = localStorage.getItem('session.dmsToken');
    const companyId = localStorage.getItem('session.selectedCompanyId');
    const userData = JSON.parse(localStorage.getItem('userData'));
    const clientId = userData?.userDetails?.ClientId || userData?.clientId || 'CL000001';
    const coreAppId = localStorage.getItem('session.dmsAppId');

    if (!token || !(folder?.id ?? folder?.categoryId)) {
      documentsContainer.innerHTML = '<p>⚠️ Missing folder or token info</p>';
      hideLoader();
      return;
    }

    const folderIdForApi = folder.id ?? folder.categoryId;

    try {
      const folderSpaceApi = `${DMS_BASE}/Document/Folderspace/${folderIdForApi}`;
      const res = await axios.get(folderSpaceApi, { headers: { Authorization: token } });
      currentFolderDocs = (res.data?.documentList || []).map(n => n.toLowerCase());
      const rawSpace = res.data?.space || 0; // API returns KB
      // Convert KB -> bytes
      const spaceInBytes = Number(rawSpace) * 1024;
      currentFolderSpace = isFinite(spaceInBytes) ? spaceInBytes : 0;
    } catch (fsErr) {
      currentFolderDocs = [];
      currentFolderSpace = 0;
    }

    const initialPageResult = await fetchFolderDocumentsPage(folder, page, pageSize);
    const isAllowDownload = true;
    const isAllowDocumentUpload = getFolderDocumentUploadPermission(folder);
    // Create upload button early (needed for both docs and no-docs cases)
    const bulkControls = document.createElement('div');
    bulkControls.className = 'bulk-controls';

    const bulkSyncBtn = document.createElement('button');
    bulkSyncBtn.id = 'bulkSyncBtn';
    bulkSyncBtn.disabled = true;
    bulkSyncBtn.className = 'bulk-sync-btn';
    bulkSyncBtn.style.display = 'inline-flex';
    bulkSyncBtn.style.alignItems = 'center';
    bulkSyncBtn.style.gap = '8px';
    bulkSyncBtn.style.padding = '6px 10px';
    bulkSyncBtn.style.border = '1px solid #2f80ed';
    bulkSyncBtn.style.background = '#2f80ed';
    bulkSyncBtn.style.color = '#fff';
    bulkSyncBtn.style.borderRadius = '6px';
    bulkSyncBtn.style.cursor = 'not-allowed';
    bulkSyncBtn.style.opacity = '0.6';
    bulkSyncBtn.innerHTML = '<span style="font-size:14px">🔁</span><span style="font-weight:600; margin-left:4px">Multiple Sync</span>';
    bulkSyncBtn.style.display = 'none';
    // keep original HTML so we can restore after changing during action
    bulkControls.appendChild(bulkSyncBtn);
    // Upload File button + hidden input (opens file picker and uses same upload flow as drag-drop)
    const uploadFileBtn = document.createElement('button');
    uploadFileBtn.id = 'uploadFileBtn';
    uploadFileBtn.className = 'upload-file-btn';
    uploadFileBtn.title = 'Upload File';
    uploadFileBtn.innerHTML = '<span style="font-size:14px">📤</span><span style="font-weight:600; margin-left:4px">Upload File</span>';

    // Apply permission to button immediately; also hide in Outlook mode
    uploadFileBtn.style.display = (isAllowDocumentUpload && !(window.outlookMode || document.body.classList.contains('outlook-mode'))) ? 'inline-block' : 'none';

    // Hidden file input used by Upload File button
    const hiddenFileInput = document.createElement('input');
    hiddenFileInput.type = 'file';
    hiddenFileInput.multiple = true;
    hiddenFileInput.className = 'hidden-file-input';
    hiddenFileInput.accept = '*/*';

    // Wire up upload button to open the modular modal
    uploadFileBtn.addEventListener('click', () => {
      if (!currentFolder?.id) {
        alert('⚠️ Select a folder before uploading.');
        return;
      }
      if (!currentFolderSpace || currentFolderSpace <= 0) {
        alert(`⚠️ Insufficient storage. Available: ${formatBytes(currentFolderSpace || 0)}.`);
        return;
      }
      // Try to use the new modular modal if available
      if (window.AddDocumentModal && typeof window.AddDocumentModal.openAddDocumentModal === 'function') {
        try {
          // pass currentFolderSpace so modal can pre-check available storage
          window.AddDocumentModal.openAddDocumentModal(currentFolder, currentFolderSpace, oisSyncPermission);
          return;
        } catch (e) {
          console.warn('Modular modal failed, using fallback', e);
        }
      }
      // Fallback: open file picker directly (should not reach here if modal module is loaded)
      hiddenFileInput.value = null;
      hiddenFileInput.click();
    });

    // When user selects files via picker, reuse the drop logic
    hiddenFileInput.addEventListener('change', async (evt) => {
      const files = Array.from(evt.target.files || []);

      // Get metadata from hidden input
      let filesMetadata = [];
      try {
        const metadataJson = evt.target.dataset.filesMetadata;
        if (metadataJson) {
          filesMetadata = JSON.parse(metadataJson);
        }
      } catch (err) {
        console.warn('Failed to parse files metadata:', err);
      }

      // Get selected storage
      const selectedStorage = evt.target.dataset.selectedStorage || 'server';

      // Build metadata buckets so duplicate file selections (same name+size) map correctly
      // to distinct per-row metadata (e.g., Doc-v1 vs Doc-v2).
      const metaBuckets = new Map();
      if (Array.isArray(filesMetadata)) {
        for (const m of filesMetadata) {
          if (!m || !m.fileName) continue;
          const sizeKey = (m.fileSize === undefined || m.fileSize === null) ? '' : String(m.fileSize);
          const bucketKey = `${m.fileName}::${sizeKey}`;
          if (!metaBuckets.has(bucketKey)) metaBuckets.set(bucketKey, []);
          metaBuckets.get(bucketKey).push(m);
        }
      }

      const takeMetaForFile = (file) => {
        if (!file) return {};
        const sizeKey = (file.size === undefined || file.size === null) ? '' : String(file.size);
        const bucketKey = `${file.name}::${sizeKey}`;
        const bucket = metaBuckets.get(bucketKey);
        if (bucket && bucket.length) return bucket.shift();

        // Fallback: try name-only bucket if sizes were not captured for some reason
        const nameOnlyKey = `${file.name}::`;
        const bucket2 = metaBuckets.get(nameOnlyKey);
        if (bucket2 && bucket2.length) return bucket2.shift();

        // Last resort: previous behavior (can be ambiguous for duplicates)
        return (Array.isArray(filesMetadata)
          ? (filesMetadata.find(m => m && (m.fileName === file.name || m.documentName === file.name)) || {})
          : {});
      };

      // Check against available folder space (currentFolderSpace is expected to be in bytes)
      try {
        const available = Number(currentFolderSpace) || 0;
        if (available <= 0) {
          alert(`⚠️ Insufficient storage. Available: ${formatBytes(available)}.`);
          return;
        }

        // Filter files by extension (reject only .exe files)
      } catch (spaceErr) {
        console.warn('Could not validate folder space before upload:', spaceErr);
      }
      // Notify modal that upload is starting
      if (window.AddDocumentModal && typeof window.AddDocumentModal.onUploadStart === 'function') {
        window.AddDocumentModal.onUploadStart();
      }

      // close modal (if open) once user has chosen files
      try {
        if (window.AddDocumentModal && typeof window.AddDocumentModal.closeAddDocumentModal === 'function') {
          window.AddDocumentModal.closeAddDocumentModal();
        }
      } catch (e) { /* ignore */ }
      if (!files.length) {
        try {
          if (window.AddDocumentModal && typeof window.AddDocumentModal.onUploadComplete === 'function') {
            window.AddDocumentModal.onUploadComplete(false);
          }
        } catch (_) { }
        return;
      }

      const rejectedFiles = [];
      const validFiles = [];

      // Filter files by extension (reject only .exe files)
      for (const file of files) {
        if (isFileExtensionAllowed(file.name)) {
          validFiles.push(file);
        } else {
          rejectedFiles.push(file.name);
        }
      }

      // Now validate sizes: per-file and cumulative against available space
      const availableBytes = Number(currentFolderSpace) || 0;
      const oversizedFiles = [];
      let totalSize = 0;
      for (const f of validFiles) {
        totalSize += f.size || 0;
        if (f.size > availableBytes) oversizedFiles.push(f.name);
      }

      if (oversizedFiles.length > 0) {
        alert(`⚠️ Upload blocked. The following file(s) exceed available folder space (${formatBytes(availableBytes)}):\n\n${oversizedFiles.join('\n')}`);
        try {
          if (window.AddDocumentModal && typeof window.AddDocumentModal.onUploadComplete === 'function') {
            window.AddDocumentModal.onUploadComplete(false);
          }
        } catch (_) { }
        return;
      }

      if (totalSize > availableBytes) {
        alert(`⚠️ Upload blocked. Combined selected files size (${formatBytes(totalSize)}) exceeds available folder space (${formatBytes(availableBytes)}).`);
        try {
          if (window.AddDocumentModal && typeof window.AddDocumentModal.onUploadComplete === 'function') {
            window.AddDocumentModal.onUploadComplete(false);
          }
        } catch (_) { }
        return;
      }

      // Show alert if any files were rejected
      if (rejectedFiles.length > 0) {
        alert(`⚠️ The following files were rejected (restricted file type):\n\n${rejectedFiles.join('\n')}\n\nRestricted extensions:\n${getRestrictedExtensionsText()}`);
      }

      if (validFiles.length === 0) {
        try {
          if (window.AddDocumentModal && typeof window.AddDocumentModal.onUploadComplete === 'function') {
            window.AddDocumentModal.onUploadComplete(false);
          }
        } catch (_) { }
        return; // No valid files to upload
      }

      // Pre-resolve metadata + duplicate status so we can initialize toast totals correctly.
      const resolvedItems = validFiles.map((file) => {
        const fileName = file.name;
        const fileMeta = takeMetaForFile(file) || {};
        const resolvedName = (fileMeta && fileMeta.documentName) ? fileMeta.documentName : fileName;
        const isDuplicate = currentFolderDocs.includes(resolvedName.toLowerCase());
        return { file, fileMeta, resolvedName, isDuplicate };
      });

      const autoUploadTotal = resolvedItems.filter(x => !x.isDuplicate).length;
      pendingUploadFiles = validFiles;
      uploadInProgressCount = 0;  // Reset counter
      totalUploadCount = autoUploadTotal;  // Count only actual uploads (duplicates require rename)
      filesOnlyToastStart(autoUploadTotal);

      for (let i = 0; i < resolvedItems.length; i++) {
        const { file, fileMeta, resolvedName, isDuplicate } = resolvedItems[i];

        const table = getDocumentsGridTable();
        if (table) {
          const tbody = table.querySelector('tbody') || table.appendChild(document.createElement('tbody'));
          const tr = document.createElement('tr');
          tr.className = 'document-item-row uploading-row';
          tr.dataset.temp = 'true';
          appendKendoUploadLeadingCells(tr);
          const nameTd = document.createElement('td');
          nameTd.style.padding = '10px';
          const nameSpan = document.createElement('span');
          nameSpan.className = `doc-name ${isDuplicate ? 'duplicate' : ''}`;
          nameSpan.title = resolvedName;
          nameSpan.textContent = resolvedName;
          nameTd.appendChild(nameSpan);
          const dateTd = document.createElement('td');
          dateTd.style.padding = '10px';
          const now = new Date();
          let gbFormat = now.toLocaleDateString('en-GB', {
            day: '2-digit',
            month: 'short',
            year: 'numeric'
          }).replace(',', '');
          const [day, month, year] = gbFormat.split(' ');
          const formattedDate = `${month} ${day}, ${year}`;
          dateTd.textContent = formattedDate;
          const byTd = document.createElement('td');
          byTd.style.padding = '10px';
          byTd.textContent = '';
          const modifiedDateTd = document.createElement('td');
          modifiedDateTd.style.padding = '10px';
          modifiedDateTd.textContent = formattedDate;
          const modifiedByTd = document.createElement('td');
          modifiedByTd.style.padding = '10px';
          modifiedByTd.textContent = '';
          const actionsTd = document.createElement('td');
          actionsTd.style.padding = '10px';
          actionsTd.className = 'doc-actions';
          const viewBtn = document.createElement('button');
          viewBtn.className = 'view-btn';
          viewBtn.textContent = 'Open';
          const statusSpan = document.createElement('span');
          statusSpan.className = 'sync-status kendo-row-status';
          statusSpan.style.display = 'inline-block';
          statusSpan.textContent = isDuplicate ? '❌ Duplicate name' : '⏳ Queued...';
          actionsTd.appendChild(viewBtn);
          actionsTd.appendChild(statusSpan);
          tr.appendChild(nameTd);
          tr.appendChild(dateTd);
          tr.appendChild(byTd);
          tr.appendChild(modifiedDateTd);
          tr.appendChild(modifiedByTd);
          tr.appendChild(actionsTd);
          if (tbody.firstChild) tbody.insertBefore(tr, tbody.firstChild);
          else tbody.appendChild(tr);

          if (isDuplicate) enableInlineRename(tr, file, currentFolder.id, true);
          else uploadDocumentToDMS(currentFolder.id, file, tr, 1, selectedStorage, fileMeta);
        } else {
          const div = document.createElement('div');
          div.className = 'document-item syncing';
          div.innerHTML = `
            <span class="doc-name ${isDuplicate ? 'duplicate' : ''}" title="${resolvedName}">
              ${resolvedName}
            </span>
            <span class="sync-status">${isDuplicate ? '❌ Duplicate name' : '⏳ Queued...'}</span>
          `;

          if (isDuplicate) enableInlineRename(div, file, currentFolder.id, true);
          else uploadDocumentToDMS(currentFolder.id, file, div, 1, selectedStorage, fileMeta);

          documentsContainer.prepend(div);
        }
      }

      // If everything is a duplicate, there is no actual upload job to track; release modal state.
      if (autoUploadTotal === 0) {
        try {
          if (window.AddDocumentModal && typeof window.AddDocumentModal.onUploadComplete === 'function') {
            window.AddDocumentModal.onUploadComplete(false);
          }
        } catch (_) { }
      }
    });

    // Add upload controls to bulkControls (upload button first, then sync button)
    bulkControls.insertBefore(uploadFileBtn, bulkControls.firstChild);
    bulkControls.appendChild(hiddenFileInput);
    bulkSyncBtn._origHtml = bulkSyncBtn.innerHTML;

    // Place breadcrumb on the left and bulk controls (Upload / Sync) on the right
    // Create a top bar container if it doesn't already exist
    let topBar = document.getElementById('documentsTopBar');
    if (!topBar) {
      topBar = document.createElement('div');
      topBar.id = 'documentsTopBar';
      topBar.className = 'documents-topbar';
      // Insert topBar into the DOM above documentsContainer
      if (documentsContainer && documentsContainer.parentElement) {
        documentsContainer.parentElement.insertBefore(topBar, documentsContainer);
      }
    }

    // Left area holds the breadcrumb (reuse existing `selectedFolderName` element)
    let leftArea = topBar.querySelector('.topbar-left');
    if (!leftArea) {
      leftArea = document.createElement('div');
      leftArea.className = 'topbar-left';
      topBar.appendChild(leftArea);
    }

    // Right area holds the buttons
    let rightArea = topBar.querySelector('.topbar-right');
    if (!rightArea) {
      rightArea = document.createElement('div');
      rightArea.className = 'topbar-right';
      topBar.appendChild(rightArea);
    }

    // Move the existing heading element into the left area
    try {
      if (selectedFolderName && leftArea !== selectedFolderName.parentElement) {
        leftArea.appendChild(selectedFolderName);
      }
    } catch (e) {
      // ignore DOM move errors
    }

    // Remove any previous bulk-controls to avoid duplicates when re-rendering
    try {
      const existing = rightArea.querySelectorAll('.bulk-controls');
      existing.forEach(el => el.remove());
    } catch (e) {
      // ignore
    }

    // Append controls to right area
    rightArea.appendChild(bulkControls);

    currentPageDocMap = new Map((initialPageResult.docs || []).map((doc) => [
      String(doc.id),
      Object.assign({}, doc, { isCheckedIn: doc.isCheckedIn })
    ]));
    renderKendoDocumentsGrid(folder, initialPageResult, bulkSyncBtn);
    return;

    documentsContainer.innerHTML = '';

    if (!docs.length) {
      hideLoader();

      documentsContainer.innerHTML = `
        <div class="no-documents-card">
            <div class="no-documents-icon">📄</div>
            <h2 class="no-documents-title">Documents</h2>
            <p class="no-documents-text">No documents found in this folder.</p>
            <p class="no-documents-subtext">Please select another folder to view documents.</p>
        </div>
      `;

      paginationContainer.innerHTML = '';
      return;
    }

    // Create card container with responsive dimensions (dynamic height)
    const documentsCard = document.createElement('div');
    documentsCard.className = 'documents-card';
    documentsCard.style.display = 'flex';
    documentsCard.style.flexDirection = 'column';
    documentsCard.style.width = '100%';
    documentsCard.style.border = '1px solid #e0e0e0';
    documentsCard.style.borderRadius = '8px';
    documentsCard.style.overflow = 'hidden';
    documentsCard.style.backgroundColor = '#fff';
    documentsCard.style.boxShadow = '0 1px 3px rgba(0, 0, 0, 0.1)';

    // Card Header (Fixed) - Contains table columns
    const cardHeader = document.createElement('div');
    cardHeader.className = 'documents-card-header';
    cardHeader.style.display = 'flex';
    cardHeader.style.alignItems = 'stretch';
    cardHeader.style.padding = '0px';
    cardHeader.style.borderBottom = '1px solid #e0e0e0';
    cardHeader.style.backgroundColor = '#f7f9fb';
    cardHeader.style.flexShrink = 0;
    cardHeader.style.width = '100%';
    cardHeader.style.overflow = 'hidden';

    // Create header as a table to match column widths
    const headerTable = document.createElement('table');
    headerTable.style.width = '100%';
    headerTable.style.borderCollapse = 'collapse';
    headerTable.style.margin = '0';
    headerTable.style.padding = '0';
    headerTable.style.tableLayout = 'fixed';

    const headerThead = document.createElement('thead');
    const headerRow = document.createElement('tr');

    // First column: select-all checkbox (40px width)
    const selectAllTh = document.createElement('th');
    selectAllTh.style.textAlign = 'left';
    selectAllTh.style.padding = '8px 6px';
    selectAllTh.style.borderBottom = 'none';
    selectAllTh.style.background = 'transparent';
    selectAllTh.style.width = '40px';
    selectAllTh.style.minWidth = '40px';
    const selectAllInput = document.createElement('input');
    selectAllInput.type = 'checkbox';
    selectAllInput.id = 'selectAllDocs';
    selectAllInput.disabled = !isAllowDownload;
    selectAllTh.appendChild(selectAllInput);
    headerRow.appendChild(selectAllTh);

    // const headers = ['Document Name', 'Uploaded Date', 'Uploaded By', 'Last Modified Date', 'Last Modified By', 'Sync Status', 'Actions'];
    const headers = ['Document Name', 'Uploaded Date', 'Uploaded By', 'Last Modified Date', 'Last Modified By', 'Actions'];
    headers.forEach(h => {
      const th = document.createElement('th');
      th.textContent = h;
      th.style.textAlign = 'left';
      th.style.padding = '8px 10px';
      th.style.borderBottom = 'none';
      th.style.background = 'transparent';
      th.style.fontSize = '12px';
      th.style.fontWeight = '600';
      th.style.color = '#333';
      th.style.whiteSpace = 'nowrap';
      th.style.overflow = 'hidden';
      th.style.textOverflow = 'ellipsis';
      headerRow.appendChild(th);
    });
    headerThead.appendChild(headerRow);
    headerTable.appendChild(headerThead);
    cardHeader.appendChild(headerTable);

    // Card Body (Scrollable) - Contains table rows
    const cardBody = document.createElement('div');
    cardBody.className = 'documents-card-body';
    cardBody.style.flex = '1';
    cardBody.style.overflowY = 'auto';
    cardBody.style.overflowX = 'hidden';
    cardBody.style.width = '100%';

    // Render documents as a table inside scrollable body
    const table = document.createElement('table');
    table.className = 'documents-table';
    table.style.width = '100%';
    table.style.borderCollapse = 'collapse';
    table.style.margin = '0';
    table.style.padding = '0';
    table.style.tableLayout = 'fixed';

    // Table body (rows only, no header)
    const tbody = document.createElement('tbody');
    const docMap = new Map();

    for (const doc of docs) {
      docMap.set(String(doc.id), Object.assign({}, doc, { isCheckedIn: doc.isCheckedIn }));
      const tr = document.createElement('tr');
      tr.className = 'document-item-row';
      tr.setAttribute('data-doc-id', doc.id);
      tr.dataset.docId = doc.id || '';
      tr.dataset.categoryId = doc.categoryId || '';

      // Checkbox cell
      const selectTd = document.createElement('td');
      selectTd.style.padding = '8px 6px';
      selectTd.style.width = '40px';
      selectTd.style.minWidth = '40px';
      const rowCheckbox = document.createElement('input');
      rowCheckbox.type = 'checkbox';
      rowCheckbox.className = 'row-select';
      rowCheckbox.dataset.docId = doc.id || '';
      const docAllowDownloadCheckbox = doc?.isAllowDownload !== false;
      rowCheckbox.disabled = !docAllowDownloadCheckbox;
      selectTd.appendChild(rowCheckbox);
      tr.appendChild(selectTd);

      // DocName + Icon cell
      const nameTd = document.createElement("td");
      nameTd.style.padding = "8px 10px";
      const nameWrapper = document.createElement("div");
      nameWrapper.style.display = "flex";
      nameWrapper.style.alignItems = "center";
      nameWrapper.style.gap = "8px";

      const docName = doc.name || doc.documentName || "Unnamed Document";
      const getext = doc.url || doc.name || '';
      const ext = getFileExtension(getext);
      const iconPath = getFileIcon(ext);

      const iconImg = document.createElement("img");
      iconImg.src = iconPath;
      iconImg.width = 22;
      iconImg.height = 22;
      iconImg.style.objectFit = "contain";

      const nameSpan = document.createElement("span");
      nameSpan.className = "doc-name";
      nameSpan.title = docName;
      nameSpan.textContent = docName;
      nameSpan.style.cursor = 'pointer';
      nameSpan.style.color = '#2f80ed';
      nameSpan.style.textDecoration = 'underline';
      nameSpan.addEventListener('click', (e) => {
        e.stopPropagation();
        if (doc.id) {
          showDocumentDetails(doc.id);
        } else {
          console.warn('Document ID not available');
        }
      });

      nameWrapper.appendChild(iconImg);
      nameWrapper.appendChild(nameSpan);
      nameTd.appendChild(nameWrapper);

      // CreatedDate cell
      const dateTd = document.createElement('td');
      dateTd.style.padding = '8px 10px';
      // dateTd.textContent = formatDate(doc.createdDate);
      dateTd.textContent = formatDateTime(doc.createdDate);
      dateTd.title = formatDateTime(doc.createdDate);

      // CreatedBy cell
      const byTd = document.createElement('td');
      byTd.style.padding = '8px 10px';
      byTd.textContent = doc.createdBy || '';

      // Modified Date cell
      // const modifiedDateTd = document.createElement('td');
      // modifiedDateTd.style.padding = '8px 10px';
      // modifiedDateTd.textContent = doc.modifiedDate ? formatDateTime(doc.modifiedDate)  : '';
      // modifiedDateTd.title = doc.modifiedDate ? formatDateTime(doc.modifiedDate): '';

      // Modified Date cell
      const modifiedDateTd = document.createElement('td');
      modifiedDateTd.style.padding = '8px 10px';

      const created = formatDateTime(doc.createdDate);
      const modified = doc.modifiedDate ? formatDateTime(doc.modifiedDate) : '';

      if (!modified || created === modified) {
        modifiedDateTd.textContent = '--';
        modifiedDateTd.title = '--';
      } else {
        modifiedDateTd.textContent = modified;
        modifiedDateTd.title = modified;
      }

      // Modified By cell
      const modifiedByTd = document.createElement('td');
      modifiedByTd.style.padding = '8px 10px';
      modifiedByTd.textContent = doc.modifiedBy || '--';

      // SyncStatus cell
      // const statusTd = document.createElement('td');
      // statusTd.style.padding = '8px 10px';
      // const statusSpan = document.createElement('span');
      // statusSpan.className = 'sync-status';
      // statusSpan.style.display = 'none';

      // const syncNowBtn = document.createElement('button');
      // syncNowBtn.className = 'sync-now-btn';
      // syncNowBtn.style.marginLeft = '8px';
      // syncNowBtn.style.display = 'inline-flex';
      // syncNowBtn.style.alignItems = 'center';
      // syncNowBtn.style.gap = '6px';
      // syncNowBtn.style.padding = '6px 10px';
      // syncNowBtn.style.border = '1px solid #d0d7de';
      // syncNowBtn.style.background = '#ffffff';
      // syncNowBtn.style.borderRadius = '6px';
      // const docAllowDownload = doc?.isAllowDownload !== false;
      // syncNowBtn.style.cursor = !docAllowDownload ? 'not-allowed' : 'pointer';
      // syncNowBtn.style.fontSize = '13px';
      // syncNowBtn.style.opacity = !docAllowDownload ? '0.6' : '1';
      // syncNowBtn.disabled = !docAllowDownload;
      // syncNowBtn.innerHTML = '<span class="btn-icon">🔁</span><span class="btn-label">Sync</span>';
      // syncNowBtn.title = !docAllowDownload ? 'Download not allowed' : 'Download this document to local sync folder';

      // syncNowBtn.onclick = async () => {
      //   try {
      //     syncNowBtn.disabled = true;
      //     syncNowBtn.style.display = 'none';
      //     statusSpan.style.display = 'inline-block';
      //     statusSpan.textContent = '⏳ Syncing...';

      //     const dmsBaseUrl = DMS_BASE;
      //     const downloadUrl = `${dmsBaseUrl}/document/${doc.id}/download?isVersion=false`;
      //     const token = localStorage.getItem('session.dmsToken');
      //     const syncData = {
      //       token,
      //       folderId: folder.id,
      //       folderName: folder.name || folder.categoryName || '',
      //       documents: [{ id: doc.id, name: doc.name || doc.documentName || '', downloadUrl }],
      //       overwrite: true // allow overwriting existing local file
      //     };

      //     const res = await ipcRenderer.invoke('sync-documents', syncData);
      //     if (res && res.success) {
      //       statusSpan.textContent = '✅ Synced';
      //       statusSpan.className = 'sync-status success';

      //       try {
      //         const row = syncNowBtn.closest('tr.document-item-row');
      //         if (row) {
      //           const cb = row.querySelector('.row-select');
      //           if (cb) cb.checked = false;

      //           const tableEl = row.closest('table') || document.querySelector('.documents-table');
      //           const selectAllEl = document.getElementById('selectAllDocs');
      //           const bulkBtnEl = document.getElementById('bulkSyncBtn');

      //           if (tableEl) {
      //             const allCheckboxes = Array.from(tableEl.querySelectorAll('.row-select'));
      //             const checkedCount = tableEl.querySelectorAll('.row-select:checked').length;
      //             if (selectAllEl) selectAllEl.checked = allCheckboxes.length > 0 && allCheckboxes.every(x => x.checked);
      //             if (bulkBtnEl) bulkBtnEl.disabled = checkedCount === 0;
      //           } else {
      //             const all = Array.from(document.querySelectorAll('.row-select'));
      //             if (selectAllEl) selectAllEl.checked = all.length > 0 && all.every(x => x.checked);
      //             if (bulkBtnEl) bulkBtnEl.disabled = document.querySelectorAll('.row-select:checked').length === 0;
      //           }
      //         }
      //       } catch (uiErr) {
      //         console.warn('Failed to update checkbox state after sync', uiErr);
      //       }

      //       setTimeout(() => {
      //         statusSpan.style.display = 'none';
      //         syncNowBtn.disabled = false;
      //         syncNowBtn.style.display = 'inline-flex';
      //         statusSpan.className = 'sync-status';
      //       }, 5000);
      //     } else {
      //       statusSpan.textContent = '❌ Sync failed';
      //       statusSpan.className = 'sync-status error';
      //       syncNowBtn.disabled = false;
      //       syncNowBtn.style.display = 'inline-flex';
      //       console.error('Sync failed:', res && res.error ? res.error : res);
      //     }
      //   } catch (err) {
      //     statusSpan.textContent = '❌ Sync error';
      //     statusSpan.className = 'sync-status error';
      //     syncNowBtn.disabled = false;
      //     syncNowBtn.style.display = 'inline-flex';
      //     console.error('Sync error:', err);
      //   }
      // };

      // statusTd.appendChild(statusSpan);
      // statusTd.appendChild(syncNowBtn);

      // Actions cell
      const actionsTd = document.createElement('td');
      actionsTd.style.padding = '8px 10px';
      actionsTd.className = 'doc-actions';

      const viewBtn = document.createElement('button');
      viewBtn.className = 'view-btn';
      viewBtn.textContent = 'Open';
      const editState = getDocumentEditStateMeta(doc);
      const viewAllowed = editState.canEdit;
      viewBtn.disabled = !viewAllowed;
      viewBtn.style.cursor = viewAllowed ? 'pointer' : 'not-allowed';
      viewBtn.style.opacity = viewAllowed ? '1' : '0.6';
      viewBtn.title = editState.title;
      if (viewAllowed) {
        viewBtn.onclick = () => handleGridDocumentOpen(doc, folder);
      }

      // Lock icon (shown while the file is open, hidden otherwise)
      const lockIcon = document.createElement('span');
      lockIcon.className = 'open-lock-icon';
      const lockMeta = getDocumentLockStateMeta(doc);
      lockIcon.dataset.docId = doc.id || '';
      lockIcon.dataset.locked = serverChecked ? '1' : '0';
      lockIcon.dataset.checkoutAllowed = lockMeta.canCheckOut ? '1' : '0';
      lockIcon.textContent = '🔒';
      lockIcon.title = lockMeta.title;
      lockIcon.style.display = serverChecked ? 'inline-flex' : 'none';
      lockIcon.style.color = '#000';
      lockIcon.style.marginLeft = '8px';
      lockIcon.style.fontSize = '15px';
      lockIcon.style.userSelect = 'none';
      lockIcon.style.marginBottom = '3px';
      lockIcon.style.cursor = lockMeta.canCheckOut ? 'pointer' : 'default';

      if (lockMeta.canCheckOut) {
        lockIcon.onclick = (event) => {
          event.stopPropagation();
          requestDocumentCheckOut(doc.id);
        };
      }

      // If server says checked-in, keep the row locked.
      if (serverChecked) {
        try { viewBtn.dataset._locked = '1'; } catch (_) { }
      }

      const controlsDiv = document.createElement('div');
      controlsDiv.className = 'row-controls';

      actionsTd.appendChild(viewBtn);
      actionsTd.appendChild(lockIcon);
      actionsTd.appendChild(controlsDiv);

      tr.appendChild(nameTd);
      tr.appendChild(dateTd);
      tr.appendChild(byTd);
      tr.appendChild(modifiedDateTd);
      tr.appendChild(modifiedByTd);
      // tr.appendChild(statusTd);
      tr.appendChild(actionsTd);

      tbody.appendChild(tr);
      try {
        enableInlineRename(tr, doc, folder.id);
      } catch (er) {
        console.warn('Inline rename init failed for table row', er);
      }

      if (doc.isDuplicate || doc.duplicate) {
        nameSpan.classList.add('duplicate');
        tr.classList.add('duplicate');
      }
    }

    table.appendChild(tbody);

    // Append table to scrollable body
    cardBody.appendChild(table);

    // Card Footer (Fixed) - Contains pagination controls
    const cardFooter = document.createElement('div');
    cardFooter.className = 'documents-card-footer';
    cardFooter.id = 'documentsCardFooter';
    cardFooter.style.display = 'flex';
    cardFooter.style.alignItems = 'center';
    cardFooter.style.justifyContent = 'center';
    cardFooter.style.padding = '1px 1px';
    cardFooter.style.borderTop = '1px solid #e0e0e0';
    cardFooter.style.backgroundColor = '#f7f9fb';
    cardFooter.style.flexShrink = 0; // Prevent shrinking
    cardFooter.style.width = '100%';
    cardFooter.style.minHeight = '50px';

    // Assemble card: header + body + footer
    documentsCard.appendChild(cardHeader);
    documentsCard.appendChild(cardBody);
    documentsCard.appendChild(cardFooter);

    // Clear and append card to container
    documentsContainer.innerHTML = '';
    documentsContainer.appendChild(documentsCard);

    // Helper: adjust documents card height so footer (pagination) remains visible
    function adjustDocumentsCardHeight() {
      try {
        const containerRect = documentsContainer.getBoundingClientRect();
        // Height available below the top of the documents container to the bottom of the viewport
        const availableViewportHeight = window.innerHeight - containerRect.top - 16; // small bottom padding

        // Calculate heights of header & footer to reserve space
        const headerH = cardHeader ? cardHeader.getBoundingClientRect().height : 0;
        const footerH = cardFooter ? cardFooter.getBoundingClientRect().height : 52;

        // Final height for the card: available viewport minus any header/footer already inside the card
        const finalHeight = Math.max(280, availableViewportHeight);
        documentsCard.style.height = finalHeight + 'px';

        // Ensure cardBody remains scrollable and footer is always visible
        cardBody.style.flex = '1 1 auto';
        cardBody.style.overflowY = 'auto';
        cardBody.style.overflowX = 'hidden';
      } catch (err) {
        console.warn('adjustDocumentsCardHeight failed:', err);
      }
    }

    // Keep a single global resize listener and update a reference to the current adjuster
    window._dmsAdjustDocsCardRef = adjustDocumentsCardHeight;
    if (!window._dmsAdjustDocsCardListenerAdded) {
      window.addEventListener('resize', () => {
        try {
          if (typeof window._dmsAdjustDocsCardRef === 'function') window._dmsAdjustDocsCardRef();
        } catch (e) {
          console.warn('resize adjust handler failed', e);
        }
      });
      window._dmsAdjustDocsCardListenerAdded = true;
    }

    // Run adjustment after painting to ensure measurements are correct
    setTimeout(() => {
      try { adjustDocumentsCardHeight(); } catch (e) { /* ignore */ }
    }, 50);

    // Wire up select-all, per-row checkbox handlers and bulk sync
    try {
      const selectAllEl = document.getElementById('selectAllDocs');
      const getEnabledCheckboxes = () => {
        return Array.from(table.querySelectorAll('.row-select:not(:disabled)'));
      };
      const updateHeaderCheckboxState = () => {
        const enabledCheckboxes = getEnabledCheckboxes();
        selectAllEl.disabled = enabledCheckboxes.length === 0;
      };
      const updateBulkBtnState = () => {
        const anyChecked = table.querySelectorAll('.row-select:checked').length > 0;
        bulkSyncBtn.disabled = !anyChecked;
        bulkSyncBtn.style.cursor = anyChecked ? 'pointer' : 'not-allowed';
        bulkSyncBtn.style.opacity = anyChecked ? '1' : '0.6';
      };
      updateHeaderCheckboxState();

      selectAllEl.addEventListener('change', () => {
        const checked = !!selectAllEl.checked;
        getEnabledCheckboxes().forEach(cb => { cb.checked = checked; });
        updateBulkBtnState();
      });

      table.querySelectorAll('.row-select').forEach(cb => {
        cb.addEventListener('change', () => {
          const enabledCheckboxes = getEnabledCheckboxes();
          const checkedCheckboxes = enabledCheckboxes.filter(x => x.checked);
          selectAllEl.checked = enabledCheckboxes.length > 0 && checkedCheckboxes.length === enabledCheckboxes.length;
          updateBulkBtnState();
        });
      });

      bulkSyncBtn.addEventListener('click', async () => {
        const selectedIds = Array.from(table.querySelectorAll('.row-select:checked')).map(i => i.dataset.docId).filter(Boolean);
        if (!selectedIds.length) return;
        bulkSyncBtn.disabled = true;
        bulkSyncBtn.innerHTML = '⏳ Syncing...';

        const token = localStorage.getItem('session.dmsToken');
        const dmsBaseUrl = DMS_BASE;
        const documentsToSync = selectedIds.map(id => {
          const d = docMap.get(String(id));
          return {
            id: d.id,
            name: getDocumentFileName(d),
            url: d.url || d.fileUrl || d.documentUrl || '',
            downloadUrl: `${dmsBaseUrl}/document/${d.id}/download?isVersion=false`
          };
        });

        try {
          for (const id of selectedIds) {
            const row = table.querySelector(`tr.document-item-row[data-doc-id="${id}"]`);
            if (row) {
              const statusSpan = row.querySelector('.sync-status');
              const rowBtn = row.querySelector('.sync-now-btn');
              if (statusSpan) {
                statusSpan.style.display = 'inline-block';
                statusSpan.textContent = '⏳ Syncing...';
              }
              if (rowBtn) {
                rowBtn.disabled = true;
                rowBtn.style.display = 'none';
              }
            }
          }
          const syncData = {
            token,
            folderId: folder.id,
            folderName: folder.name || folder.categoryName || '',
            documents: documentsToSync,
            overwrite: true // allow overwriting existing local files for bulk sync
          };

          const res = await ipcRenderer.invoke('sync-documents', syncData);

          for (const id of selectedIds) {
            const row = table.querySelector(`tr.document-item-row[data-doc-id="${id}"]`);
            if (row) {
              const statusSpan = row.querySelector('.sync-status');
              const rowBtn = row.querySelector('.sync-now-btn');
              if (statusSpan) {
                statusSpan.style.display = 'inline-block';
                if (res && res.success) {
                  statusSpan.textContent = '✅ Synced';
                  statusSpan.className = 'sync-status success';
                } else {
                  statusSpan.textContent = '❌ Sync failed';
                  statusSpan.className = 'sync-status error';
                }
              }

              const cb = row.querySelector('.row-select');
              if (cb) cb.checked = false;

              try {
                const tableEl = row.closest('table') || document.querySelector('.documents-table');
                const selectAllEl = tableEl ? tableEl.querySelector('#selectAllDocs') : null;
                if (tableEl && selectAllEl) {
                  const allCheckboxes = Array.from(tableEl.querySelectorAll('.row-select'));
                  selectAllEl.checked = allCheckboxes.length > 0 && allCheckboxes.every(x => x.checked);
                }
              } catch (e) {
                console.warn('Failed to update header checkbox after bulk uncheck', e);
              }

              setTimeout(() => {
                if (statusSpan) {
                  statusSpan.style.display = 'none';
                  statusSpan.className = 'sync-status';
                }
                if (rowBtn) {
                  rowBtn.style.display = 'inline-flex';
                  rowBtn.disabled = false;
                }
              }, 5000);
            }
          }
        } catch (err) {
          console.error('Bulk sync error:', err);
          for (const id of selectedIds) {
            const row = table.querySelector(`tr.document-item-row[data-doc-id="${id}"]`);
            if (row) {
              const statusSpan = row.querySelector('.sync-status');
              statusSpan.textContent = '❌ Sync error';
              statusSpan.className = 'sync-status error';
            }
          }
        } finally {
          bulkSyncBtn.innerHTML = bulkSyncBtn._origHtml || '🔁 Sync Selected';
          updateBulkBtnState();
        }
      });
    } catch (e) {
      console.warn('Bulk sync wiring failed:', e);
    }

    // Reuse existing pagination controls
    renderPaginationControls(folder, page, docs.length, serverTotal);
  } catch (err) {
    documentsContainer.innerHTML = `<p>❌ Failed to load documents: ${err.message}</p>`;
  }
  hideLoader();
}

function getFileExtension(filename = "") {
  const normalized = String(filename || '').split(/[?#]/)[0];
  const baseName = path.basename(normalized);
  const ext = path.extname(baseName);
  return ext ? ext.slice(1).toLowerCase() : '';
}

function getFileIcon(ext) {

  const map = {
    /* Documents */
    pdf: "../../assets/doc-types-img/pdf.png",

    doc: "../../assets/doc-types-img/word.svg",
    docx: "../../assets/doc-types-img/word.svg",

    xls: "../../assets/doc-types-img/excel.svg",
    xlsx: "../../assets/doc-types-img/excel.svg",
    csv: "../../assets/doc-types-img/excel.svg",

    ppt: "../../assets/doc-types-img/ppt.svg",
    pptx: "../../assets/doc-types-img/ppt.svg",

    txt: "../../assets/doc-types-img/text-2.svg",
    log: "../../assets/doc-types-img/text-2.svg",

    /* Archives */
    zip: "../../assets/doc-types-img/zip-folder.png",
    rar: "../../assets/doc-types-img/zip-folder.png",
    "7z": "../../assets/doc-types-img/zip-folder.png",
    tar: "../../assets/doc-types-img/zip-folder.png",
    gz: "../../assets/doc-types-img/zip-folder.png",

    /* Video */
    mp4: "../../assets/doc-types-img/mp4.svg",
    avi: "../../assets/doc-types-img/mp4.svg",
    mov: "../../assets/doc-types-img/mp4.svg",
    mkv: "../../assets/doc-types-img/mp4.svg",
    wmv: "../../assets/doc-types-img/mp4.svg",
    webm: "../../assets/doc-types-img/mp4.svg",
    flv: "../../assets/doc-types-img/mp4.svg",
    m4v: "../../assets/doc-types-img/mp4.svg",
    "3gp": "../../assets/doc-types-img/mp4.svg",

    /* Audio */
    mp3: "../../assets/doc-types-img/mp3.svg",
    wav: "../../assets/doc-types-img/mp3.svg",
    ogg: "../../assets/doc-types-img/mp3.svg",
    aac: "../../assets/doc-types-img/mp3.svg",
    flac: "../../assets/doc-types-img/mp3.svg",
    m4a: "../../assets/doc-types-img/mp3.svg",
    wma: "../../assets/doc-types-img/mp3.svg",
    opus: "../../assets/doc-types-img/mp3.svg",

    /* Images */
    jpg: "../../assets/doc-types-img/img.png",
    jpeg: "../../assets/doc-types-img/img.png",
    png: "../../assets/doc-types-img/img.png",
    gif: "../../assets/doc-types-img/img.png",
    svg: "../../assets/doc-types-img/img.png",
    bmp: "../../assets/doc-types-img/img.png",
    webp: "../../assets/doc-types-img/img.png",
    tiff: "../../assets/doc-types-img/img.png",

    /* Database / Scripts */
    sql: "../../assets/doc-types-img/sql.png",

    /* Data / Code */
    json: "../../assets/doc-types-img/json.png",
    xml: "../../assets/doc-types-img/json.png",
    js: "../../assets/doc-types-img/json.png",
    ts: "../../assets/doc-types-img/json.png",
    html: "../../assets/doc-types-img/json.png",
    css: "../../assets/doc-types-img/json.png",
  };

  return map[ext?.toLowerCase()] || "../../assets/doc-types-img/unknown-file.png";
}

/* -------------------------------------------------------------------------- */
/*                 🔹 SYNC-THEN-OPEN (Open triggers sync first)              */
/* -------------------------------------------------------------------------- */

function resolveFolderIdForDoc(doc, folderFallback) {
  return (
    folderFallback?.id ||
    folderFallback?.categoryId ||
    doc?.categoryId ||
    doc?.CategoryId ||
    doc?.category ||
    doc?.folderId ||
    doc?.FolderId ||
    doc?.folderID ||
    (typeof currentFolder !== 'undefined' && currentFolder ? (currentFolder.id || currentFolder.categoryId) : null) ||
    null
  );
}

function resolveFolderNameForDoc(doc, folderFallback) {
  return (
    folderFallback?.name ||
    folderFallback?.categoryName ||
    folderFallback?.CategoryName ||
    doc?.categoryName ||
    doc?.CategoryName ||
    (typeof currentFolder !== 'undefined' && currentFolder ? (currentFolder.name || currentFolder.categoryName) : '') ||
    ''
  );
}

async function syncDocumentLocalCopy(doc, folderFallback, options = {}) {
  const docId = doc?.id;
  const token = localStorage.getItem('session.dmsToken');
  const folderId = resolveFolderIdForDoc(doc, folderFallback);
  const folderName = resolveFolderNameForDoc(doc, folderFallback);
  const docName = doc?.name || doc?.documentName || '';

  if (!docId || !token || !folderId) {
    return {
      success: false,
      error: !docId ? 'Document id missing' : (!token ? 'Authorization token missing' : 'Folder context missing')
    };
  }

  const downloadUrl = `${DMS_BASE}/document/${docId}/download?isVersion=false`;
  const syncData = {
    token,
    folderId,
    folderName,
    documents: [{
      id: docId,
      name: getDocumentFileName(doc, docName),
      url: doc?.url || doc?.fileUrl || doc?.documentUrl || '',
      downloadUrl,
      modifiedDate: doc?.modifiedDate || '',
      version: doc?.version ?? null
    }],
    overwrite: options.overwrite !== false
  };

  if (window.electronAPI && typeof window.electronAPI.invoke === 'function') {
    return await window.electronAPI.invoke('sync-documents', syncData);
  }
  if (typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
    return await ipcRenderer.invoke('sync-documents', syncData);
  }
  return { success: false, error: 'IPC bridge not available for sync' };
}

async function handleGridDocumentOpen(doc, folderFallback) {
  const docIdStr = doc?.id === undefined || doc?.id === null ? '' : String(doc.id);
  const status = normalizeGridSyncStatus(doc?._syncState?.status);
  const fileName = getDocumentFileName(doc, doc?.name || doc?.documentName || '');

  if (status === GRID_SYNC_STATUS.CONFLICT) {
    const choice = await showConflictResolutionModal(docIdStr, fileName);
    if (choice.cancelled) return;
    return resolveConflictDocumentChoice(doc, folderFallback, choice);
  }

  if (status === GRID_SYNC_STATUS.FAILED) {
    return openFilePreview(doc);
  }

  if (status === GRID_SYNC_STATUS.SYNCED) {
    return openFilePreview(doc);
  }

  return syncThenOpenDocument(doc, folderFallback);
}

async function syncThenOpenDocument(doc, folderFallback) {
  const docId = doc?.id;
  if (!docId) {
    // No id means we cannot download; fall back to existing behavior.
    return openFilePreview(doc);
  }

  // ── Start activity log session ─────────────────────────────────────────────
  const fileName   = doc?.name || doc?.documentName || '';
  const fileExt    = (() => { try { return (fileName.split('.').pop() || '').toLowerCase(); } catch(_){ return ''; } })();
  const _logSessId = await DocLog.start({
    fileName,
    docId: String(docId),
    fileExt
    // isOverwrite is not yet known here; openFilePreview will update the log
  });
  if (_logSessId) _docLogSessionByDocId.set(String(docId), _logSessId);
  // ─────────────────────────────────────────────────────────────────────────
  const previousStatus = normalizeGridSyncStatus(doc?._syncState?.status);
  const previousTitle = doc?._syncState?.title || 'The local file is not available in the synced folder';

  // If offline, skip sync attempt and just try to open from local cache.
  try {
    if (isAppOffline || (typeof navigator !== 'undefined' && navigator && navigator.onLine === false)) {
      await DocLog.step(_logSessId, 'SYNC', 'skip', 'App is offline — skipping server sync, opening from local cache');
      return openFilePreview(doc);
    }
  } catch (_) { }

  const docIdStr = String(docId);
  try {
    setGridOpenButtonBusy(docIdStr, true, { busyText: 'Syncing...' });

    const token = localStorage.getItem('session.dmsToken');
    const folderId = resolveFolderIdForDoc(doc, folderFallback);

    if (!token || !folderId) {
      // We cannot sync without auth/folder context; try opening as-is.
      await DocLog.step(_logSessId, 'SYNC', 'skip', `Missing ${!token ? 'auth token' : 'folder context'} — skipping sync, opening as-is`);
      setGridOpenButtonBusy(docIdStr, false);
      return openFilePreview(doc);
    }

    setGridRowComputedStatusState(docIdStr, GRID_SYNC_STATUS.SYNCING, 'Downloading latest server copy to the synced folder');

    const res = await syncDocumentLocalCopy(doc, folderFallback, { overwrite: true });
    if (!res || res.success !== true) {
      console.warn('syncThenOpenDocument: sync failed', res);
      await DocLog.step(_logSessId, 'SYNC', 'warn', `Download failed (${res && res.error ? res.error : 'unknown reason'}) — attempting to open local copy`);
      // Restore and fall back to open attempt (may still succeed if file already exists locally).
      setGridOpenButtonBusy(docIdStr, false);
      await refreshGridDocumentSyncStatusWithFallback(docIdStr, previousStatus, previousTitle);
      return openFilePreview(doc);
    }
    await DocLog.step(_logSessId, 'SYNC', 'ok', `File downloaded from server successfully`);
    setGridRowComputedStatusState(docIdStr, GRID_SYNC_STATUS.SYNCED, 'Local file is aligned with the latest saved server version');
    refreshGridDocumentSyncStatus(docIdStr).catch(() => {});
    // Sync succeeded; let openFilePreview handle the open/check-in/locking lifecycle.
    setGridOpenButtonBusy(docIdStr, false);
    return openFilePreview(doc);
  } catch (err) {
    console.error('syncThenOpenDocument error:', err);
    await DocLog.step(_logSessId, 'SYNC', 'fail', `Sync threw an exception — ${err && err.message ? err.message : err}`);
    await DocLog.error('SYNC', err);
    try {
      setGridOpenButtonBusy(String(docId), false);
    } catch (_) { }
    await refreshGridDocumentSyncStatusWithFallback(docIdStr, previousStatus, previousTitle);
    return openFilePreview(doc);
  }
}


/* -------------------------------------------------------------------------- */
/*                       🔹 CHECK-IN API HELPER FUNCTION                      */
/* -------------------------------------------------------------------------- */

/**
 * Call the CheckIn API to update document status when file is successfully opened
 * @param {string} docId - The document ID
 * @returns {Promise<boolean>} - Returns true if checkIn succeeded, false otherwise
 */
async function callCheckInAPI(docId, isOverwrite = false) {
  return callDocumentCheckStateAPI(docId, 'checkIn', isOverwrite);
}

async function callDocumentCheckStateAPI(docId, action, isOverwrite = false, options = {}) {
  const normalizedAction = String(action || '').trim();
  const lowerAction = normalizedAction.toLowerCase();
  const isCheckOutAction = lowerAction === 'checkout';
  const actionLabel = isCheckOutAction ? 'CheckOut' : 'CheckIn';
  const logLabel = isCheckOutAction ? 'CHECK-OUT' : 'CHECK-IN';

  if (!docId) {
    console.warn(`⚠️ ${actionLabel}: Document ID is missing`);
    return false;
  }

  const _sid = _docLogSessionByDocId.get(String(docId)) || null;
  try {
    const token = localStorage.getItem('session.dmsToken');
    if (!token) {
      console.warn(`⚠️ ${actionLabel}: Authorization token missing`);
      await DocLog.step(_sid, logLabel, 'fail', 'Skipped — authorization token is missing from session');
      return false;
    }

    const checkStateUrl = `${DMS_BASE}/Document/CheckIn`;
    const payload = {
      id: docId,
      action: normalizedAction,
      isoverwrite: !!isOverwrite
    };
    const response = await axios.post(checkStateUrl, payload, {
      headers: {
        Authorization: token,
        'Content-Type': 'application/json'
      }
    });

    if (response.status === 200 || response.status === 201) {
      const respData = response.data;
      if (respData.statusCode === 400) {
        const warningMessage = respData.messages || `${actionLabel} failed with statusCode 400`;
        const warningDetail = respData.message || respData.messages || 'unknown reason';
        await DocLog.step(_sid, logLabel, 'warn', `${actionLabel} API responded with statusCode 400 — ${warningDetail}`);
        if (options.suppressAlert !== true) {
          alert(`⚠️ Warning: ${warningMessage}`);
          await refreshCurrentSelectedFolderTable();
        }
        return { success: false, error: warningMessage, action: normalizedAction };
      }

      const responseAction = (respData && respData.action) ? String(respData.action) : normalizedAction;
      await DocLog.step(_sid, logLabel, 'ok', `API responded — action: ${responseAction}  (HTTP ${response.status})`);
      return respData;
    }

    await DocLog.step(_sid, logLabel, 'warn', `Unexpected HTTP ${response.status} from ${actionLabel} API`);
    return null;
  } catch (err) {
    await DocLog.step(_sid, logLabel, 'fail', `API call threw an exception — ${err && err.message ? err.message : err}`);
    await DocLog.error(logLabel, err, { docId });
    return false;
  }
}

function isBlockingCheckStateFailure(response) {
  return !!(response && response.success === false);
}

/**
 * Call the CheckOut API to update document status when file is closed
 * @param {string} docId - The document ID
 * @returns {Promise<boolean>} - Returns true if checkOut succeeded, false otherwise
 */
async function callCheckOutAPI(docId, isOverwrite = false, options = {}) {
  return callDocumentCheckStateAPI(docId, 'checkOut', isOverwrite, options);
}

async function resolveLocalDocumentPath(doc) {
  const fileName = getDocumentFileName(doc);
  const fileExt = getFileExtension(doc?.url || fileName || '');
  if (!fileName) {
    return { fileName: '', fileExt: '', filePath: '', error: 'Cannot resolve file name' };
  }

  let localSyncDir = window.localSyncDir || null;
  try {
    if (!localSyncDir && window.electronAPI && typeof window.electronAPI.getLocalSyncDir === 'function') {
      localSyncDir = await window.electronAPI.getLocalSyncDir();
    } else if (!localSyncDir && typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
      localSyncDir = await ipcRenderer.invoke('get-local-sync-dir');
    }
  } catch (err) {
    console.warn('resolveLocalDocumentPath: failed to obtain localSyncDir', err);
  }

  if (!localSyncDir) {
    return { fileName, fileExt, filePath: '', error: 'Local sync directory not available' };
  }

  const companyId = localStorage.getItem('session.selectedCompanyId') || '';
  let companyName = '';
  try {
    const companyDropdown = document.getElementById('companyDropdown');
    if (companyDropdown && companyDropdown.selectedIndex >= 0) {
      companyName = companyDropdown.options[companyDropdown.selectedIndex].text || '';
    }
  } catch (err) {
    console.warn('Failed to get company name from dropdown:', err);
  }

  if (!companyName) {
    companyName = localStorage.getItem('session.selectedCompanyName') || '';
  }

  if (!companyName && companyId) {
    companyName = `Company_${companyId}`;
  }

  const sanitize = (value) => (value || '').toString().replace(/[<>:"\/\\|?*]/g, '_');
  const companyFolder = sanitize(`${companyName}_${companyId}`);
  const safeFileName = sanitize(fileName);

  const breadcrumbElForPath = document.getElementById('selectedFolderName');
  const domSyncFolderPath =
    breadcrumbElForPath &&
    typeof breadcrumbElForPath.dataset.localSyncFolderPath === 'string'
      ? breadcrumbElForPath.dataset.localSyncFolderPath.trim()
      : '';

  let filePath = '';
  if (domSyncFolderPath) {
    filePath = path.join(domSyncFolderPath, safeFileName);
  }

  let folderSegments = [];
  try {
    const breadcrumbEl = document.getElementById('selectedFolderName');
    if (breadcrumbEl) {
      let items = [];

      try {
        const raw = breadcrumbEl.dataset && breadcrumbEl.dataset.fullBreadcrumbs;
        if (raw) {
          const arr = JSON.parse(raw);
          if (Array.isArray(arr)) items = arr.map((item) => (item || '').toString().trim()).filter(Boolean);
        }
      } catch (_) { }

      if (!items.length) {
        items = Array.from(breadcrumbEl.querySelectorAll('.breadcrumb-item'))
          .filter((el) => {
            try {
              if (!el) return false;
              if (el.classList && el.classList.contains('breadcrumb-ellipsis')) return false;
              const text = (el.textContent || '').trim();
              if (!text) return false;
              return text !== '...' && text !== '…';
            } catch (_) {
              return false;
            }
          })
          .map((el) => (el.textContent || '').trim())
          .filter(Boolean);
      }

      if (items.length) folderSegments = items.map(sanitize);
    }
  } catch (err) {
    console.warn('resolveLocalDocumentPath: breadcrumb read failed', err);
  }

  if (!folderSegments || folderSegments.length === 0) {
    const categoryId = doc?.categoryId || doc?.category || doc?.folderId || null;
    let folderObj = null;
    if (categoryId) folderObj = findFolderById(categoryId);
    if (!folderObj && currentFolder) folderObj = currentFolder;

    if (folderObj) {
      const segs = [];
      let cur = folderObj;
      let depth = 0;
      while (cur && depth < 50) {
        const name = cur.name || cur.categoryName || cur.CategoryName || `Folder_${cur.id || cur.CategoryId || ''}`;
        segs.unshift(sanitize(name));
        if (hasResolvableParentId(cur.parentId)) cur = findFolderById(cur.parentId);
        else cur = null;
        depth++;
      }
      folderSegments = segs;
    }
  }

  if (!filePath) {
    const parts = [localSyncDir, companyFolder, ...folderSegments, safeFileName].filter(Boolean);
    filePath = path.join(...parts);
  }

  return { fileName, fileExt, filePath, localSyncDir };
}

async function clearLocalDocumentCopy(doc) {
  const docIdStr = doc?.id === undefined || doc?.id === null ? '' : String(doc.id);
  const fileName = getDocumentFileName(doc, 'this document');

  if (!confirm(`Are you sure you want to delete the local copy of "${fileName}"?`)) {
    return;
  }

  try {
    const resolved = await resolveLocalDocumentPath(doc);
    if (!resolved.filePath) {
      throw new Error(resolved.error || 'Local file path could not be resolved');
    }

    let result = null;
    if (window.electronAPI && typeof window.electronAPI.invoke === 'function') {
      result = await window.electronAPI.invoke('delete-local-file', resolved.filePath);
    } else if (typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
      result = await ipcRenderer.invoke('delete-local-file', resolved.filePath);
    } else {
      throw new Error('No IPC bridge available for local file deletion');
    }

    if (!result || result.success !== true) {
      throw new Error(result && result.error ? result.error : 'Failed to delete local file');
    }

    await refreshGridDocumentSyncStatus(docIdStr).catch(() => {
      setGridRowComputedStatusState(docIdStr, GRID_SYNC_STATUS.NOT_SYNCED, 'The local file is not available in the synced folder');
    });
  } catch (err) {
    console.error('clearLocalDocumentCopy failed:', err);
    alert('Unable to delete the local copy: ' + (err && err.message ? err.message : err));
  }
}

async function retryFailedDocumentUpload(doc) {
  const docIdStr = doc?.id === undefined || doc?.id === null ? '' : String(doc.id);
  if (!docIdStr) return;

  const currentDoc = currentPageDocMap.get(docIdStr) || doc;
  const currentStatus = normalizeGridSyncStatus(currentDoc?._syncState?.status);
  if (currentStatus !== GRID_SYNC_STATUS.FAILED) return;
  if (activeUploadingDocIds.has(docIdStr)) return;

  try {
    const resolved = await resolveLocalDocumentPath(currentDoc);
    if (!resolved || !resolved.filePath) {
      throw new Error(resolved?.error || 'Local file path could not be resolved');
    }

    activeUploadingDocIds.add(docIdStr);
    setGridRowComputedStatusState(docIdStr, GRID_SYNC_STATUS.UPLOADING, 'Retrying failed upload as a new version');
    setGridOpenButtonBusy(docIdStr, true, { busyText: 'Retrying...' });

    let result = null;
    if (window.electronAPI && typeof window.electronAPI.invoke === 'function') {
      result = await window.electronAPI.invoke('retry-document-version-upload', {
        docId: docIdStr,
        filePath: resolved.filePath
      });
    } else if (typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
      result = await ipcRenderer.invoke('retry-document-version-upload', {
        docId: docIdStr,
        filePath: resolved.filePath
      });
    } else {
      throw new Error('No IPC bridge available for retry upload');
    }

    if (!result || result.success !== true) {
      throw new Error(result && result.error ? result.error : 'Retry upload failed');
    }

    await refreshGridDocumentSyncStatus(docIdStr).catch(() => {});
  } catch (err) {
    activeUploadingDocIds.delete(docIdStr);
    setGridOpenButtonBusy(docIdStr, false);
    const fallbackMessage = err && err.message ? err.message : String(err);
    await refreshGridDocumentSyncStatus(docIdStr).catch(() => {
      setGridRowComputedStatusState(docIdStr, GRID_SYNC_STATUS.FAILED, getFailedStatusMessageForDoc(docIdStr, fallbackMessage));
    });
    alert(getFailedStatusMessageForDoc(docIdStr, fallbackMessage));
  }
}

async function requestDocumentCheckOut(docId) {
  const docIdStr = docId === undefined || docId === null ? '' : String(docId);
  if (!docIdStr) return;

  const icon = getGridRowLockIcon(docIdStr);
  const doc = currentPageDocMap.get(docIdStr) || null;
  const hasLocalCloseSignal = closedDocsPendingCheckout.has(docIdStr);
  const hasActiveLocalSession = _docLogSessionByDocId.has(docIdStr);
  const checkoutAllowed = icon
    ? icon.dataset.checkoutAllowed === '1'
    : !!(doc && getDocumentLockStateMeta(doc).canCheckOut);

  if (!checkoutAllowed) {
    const owner = String(doc?.checkedInBy || '').trim();
    alert(owner
      ? `This document is currently opened by ${owner}.`
      : 'This document cannot be checked out from this session.');
    return;
  }

  if (hasActiveLocalSession && !hasLocalCloseSignal) {
    alert('Close the document before checking it out.');
    return;
  }

  if (!confirm('Do you want to check in the document?')) {
    return;
  }

  const previousPointerEvents = icon ? icon.style.pointerEvents : '';
  const previousOpacity = icon ? icon.style.opacity : '';

  if (icon) {
    icon.style.pointerEvents = 'none';
    icon.style.opacity = '0.6';
  }

  try {
    const isOverwrite =
      openedDocIsOverwriteById.has(docIdStr)
        ? openedDocIsOverwriteById.get(docIdStr)
        : (localStorage.getItem('currentDocumentIsOverwrite') === 'true');

    const _sid = _docLogSessionByDocId.get(docIdStr) || null;
    await DocLog.step(_sid, 'CHECK-OUT REQUEST', 'ok', 'User confirmed manual checkout from Access column');

    const result = await callCheckOutAPI(docIdStr, !!isOverwrite);
    if (!result) {
      throw new Error('CheckIn API returned no result');
    }

    unlockGridOpenButton(docIdStr);
    closedDocsPendingCheckout.delete(docIdStr);
    updateCurrentPageDocLockState(docIdStr, false, '', '');

    try {
      openedDocIsOverwriteById.delete(docIdStr);
      if (localStorage.getItem('currentDocumentId') === docIdStr) {
        localStorage.setItem('currentDocumentIsOverwrite', 'false');
      }
    } catch (_) { }

    await DocLog.step(_sid, 'CHECK-OUT REQUEST', 'ok', 'Manual checkout completed successfully');
    await DocLog.end(_sid, 'ok', 'Document lifecycle completed after manual checkout');
    _docLogSessionByDocId.delete(docIdStr);

    await refreshGridDocumentSyncStatus(docIdStr).catch(() => {});
  } catch (err) {
    console.error('requestDocumentCheckOut failed:', err);
    alert('Unable to check in the document: ' + (err && err.message ? err.message : err));
  } finally {
    if (icon) {
      icon.style.pointerEvents = previousPointerEvents;
      icon.style.opacity = previousOpacity;
    }
  }
}

// Open a document from the local sync tree. Builds path from:
// localSyncDir / <CompanyName>_<CompanyId> / <breadcrumb path> / <filename>
async function openFilePreview(doc, options = {}) {
  try {
    const resolvedDocPath = await resolveLocalDocumentPath(doc);
    const fileName = resolvedDocPath.fileName;
    const fileExt = resolvedDocPath.fileExt;
    const filePath = resolvedDocPath.filePath;
    if (!fileName) {
      alert('Cannot open file: missing file name');
      return;
    }
    if (!filePath) {
      alert(resolvedDocPath.error || 'Local sync directory not available');
      return;
    }
    // Store documentId in localStorage for versioning when user edits
    if (doc.id) {
      localStorage.setItem('currentDocumentId', doc.id);
    }

    const docId = doc.id;
    const logOpenFailure = async (details) => {
      try {
        if (typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
          await ipcRenderer.invoke('log-file-open-failure', details);
        }
      } catch (_) { }
    };

    const docIdStr = docId === undefined || docId === null ? '' : String(docId);
    // ── Ensure an activity-log session exists for this docId ──────────────────
    // If openFilePreview is called directly (PDF path, or no docId from grid),
    // create the session here so every code path is covered.
    if (docIdStr) closedDocsPendingCheckout.delete(docIdStr);
    if (docIdStr && !_docLogSessionByDocId.has(docIdStr)) {
      const _autoSessId = await DocLog.start({
        fileName,
        docId: docIdStr,
        fileExt: (fileExt || '').toString().toLowerCase(),
        filePath
      });
      if (_autoSessId) _docLogSessionByDocId.set(docIdStr, _autoSessId);
    } else if (docIdStr) {
      // Update log with local filePath now that we have it
      const _existingSid = _docLogSessionByDocId.get(docIdStr);
      await DocLog.step(_existingSid, 'FILE PATH', 'ok', `Local path resolved: ${filePath}`);
    }
    // ─────────────────────────────────────────────────────────────────────────

    // Default overwrite choice (used by FileVersionManager on next save/version upload)
    if (docIdStr) {
      localStorage.setItem('currentDocumentIsOverwrite', 'false');
      try { openedDocIsOverwriteById.delete(docIdStr); } catch (_) { }
    }

    const skipVersionChoice = options && options.skipVersionChoice === true;
    const forcedIsOverwrite = options && typeof options.forcedIsOverwrite === 'boolean'
      ? options.forcedIsOverwrite
      : null;
    const modeSourceLabel = options && options.modeSourceLabel ? String(options.modeSourceLabel) : '';

    // Prompt overwrite/new-version choice for MS Office + PDF before open/redirect
    let versionChoiceResult = { cancelled: false, isOverwrite: false };
    try {
      if (skipVersionChoice && forcedIsOverwrite !== null) {
        versionChoiceResult = { cancelled: false, isOverwrite: !!forcedIsOverwrite };
      } else {
        const ext = (fileExt || '').toString().toLowerCase();
        const officeExts = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv']);
        const shouldPrompt = !!docIdStr && (ext === 'pdf' || officeExts.has(ext));
        if (shouldPrompt) {
          versionChoiceResult = await showVersionChoiceModal(docIdStr, fileName);
        }
      }
    } catch (e) {
      // If modal fails for any reason, fall back to "upload new version" behavior.
      versionChoiceResult = { cancelled: false, isOverwrite: false };
    }

    // If user cancelled the version choice modal (clicked X), don't open the file
    if (versionChoiceResult.cancelled) {
        const _sidCancelled = _docLogSessionByDocId.get(docIdStr) || null;
        await DocLog.step(_sidCancelled, 'VERSION MODAL', 'skip', 'User cancelled the save-mode dialog — open aborted');
        await DocLog.end(_sidCancelled, 'fail', 'Open cancelled by user');
        _docLogSessionByDocId.delete(docIdStr);
      hideLoader();
      return;
    }

    const isOverwriteChoice = versionChoiceResult.isOverwrite !== undefined ? versionChoiceResult.isOverwrite : false;

    if (docIdStr) {
      openedDocIsOverwriteById.set(docIdStr, !!isOverwriteChoice);
      localStorage.setItem('currentDocumentIsOverwrite', isOverwriteChoice ? 'true' : 'false');
      // Now we know the save mode — log it
      const _sidMode = _docLogSessionByDocId.get(docIdStr) || null;
      const modeLabel = isOverwriteChoice ? 'Overwrite existing version' : 'Upload as new version';
      const resolvedLabel = modeSourceLabel ? `${modeSourceLabel} -> ${modeLabel}` : modeLabel;
      await DocLog.step(_sidMode, 'VERSION MODAL', 'ok', `Save mode selected: ${resolvedLabel}`);
    }

    let preOpenCheckInResponse = null;
    let didApplyPreOpenCheckIn = false;

    const clearPendingOpenState = () => {
      if (!docIdStr) return;
      try { openedDocIsOverwriteById.delete(docIdStr); } catch (_) { }
      try { localStorage.setItem('currentDocumentIsOverwrite', 'false'); } catch (_) { }
    };

    const keepEditEnabledAfterClose = !!getDocumentLockStateMeta(doc).canCheckOut;

    const markDocumentOpenedByCurrentUser = () => {
      if (!docIdStr || !didApplyPreOpenCheckIn) return;
      closedDocsKeepEditEnabled.add(docIdStr);
      const btn = getGridRowViewButton(docIdStr);
      if (btn) btn.title = 'Document opened by ' + getCurrentUserDisplayName();
      updateCurrentPageDocLockState(docIdStr, true, getCurrentUserDisplayName(), getCurrentUserId());
      setGridRowLockIconState(docIdStr, true, 'Document opened by you. Click the lock to check out.', true);
    };

    const rollbackPreOpenCheckIn = async (reason) => {
      if (!docIdStr) return;
      if (!didApplyPreOpenCheckIn) {
        clearPendingOpenState();
        return;
      }

      const _sidRollback = _docLogSessionByDocId.get(docIdStr) || null;
      try {
        const rollbackResp = await callCheckOutAPI(docId, isOverwriteChoice, { suppressAlert: true });
        const rollbackAction = (rollbackResp && rollbackResp.action) ? String(rollbackResp.action).toLowerCase() : '';
        if (rollbackAction === 'checkout') {
          await DocLog.step(_sidRollback, 'CHECK-OUT ROLLBACK', 'ok', reason || 'Rolled back pre-open CheckIn after open failure');
        } else {
          await DocLog.step(_sidRollback, 'CHECK-OUT ROLLBACK', 'warn', reason || 'Rollback after pre-open CheckIn did not confirm checkOut');
        }
      } catch (rollbackErr) {
        await DocLog.step(_sidRollback, 'CHECK-OUT ROLLBACK', 'warn', `Rollback after pre-open CheckIn failed — ${rollbackErr && rollbackErr.message ? rollbackErr.message : rollbackErr}`);
      } finally {
        didApplyPreOpenCheckIn = false;
        clearPendingOpenState();
      }
    };

    const ensureCheckInBeforeOpen = async () => {
      if (!docIdStr) return true;

      try {
        preOpenCheckInResponse = await callCheckInAPI(docId, isOverwriteChoice);
      } catch (checkErr) {
        console.warn('CheckIn API call failed (non-blocking):', checkErr);
        preOpenCheckInResponse = false;
      }

      if (isBlockingCheckStateFailure(preOpenCheckInResponse)) {
        const _sidBlocked = _docLogSessionByDocId.get(docIdStr) || null;
        await DocLog.step(_sidBlocked, 'FILE OPEN', 'skip', `Open aborted because CheckIn returned a blocking warning — ${preOpenCheckInResponse.error || 'unknown reason'}`);
        await DocLog.end(_sidBlocked, 'fail', 'Open aborted by CheckIn warning');
        _docLogSessionByDocId.delete(docIdStr);
        clearPendingOpenState();
        hideLoader();
        return false;
      }

      const checkInAction = (preOpenCheckInResponse && preOpenCheckInResponse.action)
        ? String(preOpenCheckInResponse.action).toLowerCase()
        : '';
      didApplyPreOpenCheckIn = checkInAction === 'checkin';
      return true;
    };

    // If PDF, load PDF viewer in current window
    if (fileExt === 'pdf') {
      try {
        // Show loader while checking file and preparing to open PDF
        showLoader();

        // Check if file exists before proceeding
        let fileExists = false;
        try {
          if (window.electronAPI && typeof window.electronAPI.fileExists === 'function') {
            fileExists = await window.electronAPI.fileExists(filePath);
          } else if (typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
            fileExists = await ipcRenderer.invoke('file-exists', filePath);
          }
        } catch (checkErr) {
          console.warn('File existence check failed:', checkErr);
          fileExists = false;
        }

        // If file doesn't exist, show alert and hide loader
        if (!fileExists) {
          hideLoader();
          await logOpenFailure({
            source: 'openFilePreview',
            fileExt,
            docId,
            fileName,
            filePath,
            reason: 'File does not exist before PDF viewer redirect'
          });
          const _sidNoFile = docIdStr ? (_docLogSessionByDocId.get(docIdStr) || null) : null;
          await DocLog.step(_sidNoFile, 'FILE OPEN', 'fail', `PDF file not found at local path — please sync and retry`);
          await DocLog.end(_sidNoFile, 'fail', 'Aborted — local file missing');
          _docLogSessionByDocId.delete(docIdStr);
          alert('Unable to open file: Please sync the file and try again.');
          return;
        }

        const canOpenPdf = await ensureCheckInBeforeOpen();
        if (!canOpenPdf) {
          return;
        }

        // Store PDF info in sessionStorage
        // Enrich context so Angular viewer can call APIs directly when saving
        const userData = JSON.parse(localStorage.getItem('userData') || '{}');
        const clientId = userData?.userDetails?.ClientId || userData?.clientId || 'CL000001';
        const token = localStorage.getItem('session.dmsToken') || '';
        const companyId = localStorage.getItem('session.selectedCompanyId') || '';
        // Resolve folderId robustly
        let folderId = doc.categoryId || doc.CategoryId || doc.category || doc.folderId || doc.FolderId || doc.folderID || '';
        if (!folderId) {
          try {
            const crumb = document.getElementById('selectedFolderName');
            const attrId = crumb && crumb.getAttribute('data-folder-id');
            if (attrId) folderId = attrId;
          } catch (_) { /* ignore */ }
        }
        if (!folderId && typeof currentFolder !== 'undefined' && currentFolder) {
          folderId = currentFolder.id || currentFolder.categoryId || '';
        }
        const currentVersion = localStorage.getItem('currentDocumentVersion') || '';
        // Persist currentDocumentId as extra fallback
        if (docId) localStorage.setItem('currentDocumentId', docId);
        sessionStorage.setItem('pdfViewerContext', JSON.stringify({
          filePath: filePath,
          docId: docId,
          fileName: fileName,
          returnUrl: window.location.href,
          dmsBase: (typeof DMS_BASE !== 'undefined' && DMS_BASE) ? DMS_BASE : '',
          token,
          companyId,
          clientId,
          folderId,
          currentVersion,
          isOverwrite: isOverwriteChoice
        }));

        markDocumentOpenedByCurrentUser();

        const _sidPdf = docIdStr ? (_docLogSessionByDocId.get(docIdStr) || null) : null;
        await DocLog.step(_sidPdf, 'FILE OPEN', 'ok', 'Redirecting to PDF viewer — document remains locked until manual checkout from explorer');

        // Redirect to Angular PDF Viewer (same window - preserves sessionStorage)
        window.location.href = '../../src/pdf-viewer/dist/pdf-viewer/index.html';
        return;
      } catch (err) {
        console.error('Failed to load PDF viewer:', err);
        hideLoader();
        await logOpenFailure({
          source: 'openFilePreview',
          fileExt,
          docId,
          fileName,
          filePath,
          reason: 'Failed to load PDF viewer',
          error: {
            message: err && err.message,
            stack: err && err.stack
          }
        });
        const _sidPdfErr = docIdStr ? (_docLogSessionByDocId.get(docIdStr) || null) : null;
        await DocLog.step(_sidPdfErr, 'FILE OPEN', 'fail', `PDF viewer failed to load — ${err && err.message ? err.message : err}`);
        await DocLog.error('FILE OPEN', err, { docId, filePath });
        await DocLog.end(_sidPdfErr, 'fail', 'PDF viewer failed to open');
        _docLogSessionByDocId.delete(docIdStr);
        alert('Unable to open PDF viewer');
        return;
      }
    }

    if (docIdStr) setGridOpenButtonBusy(docIdStr, true, { busyText: 'Opening...' });

    const canOpenLocalFile = await ensureCheckInBeforeOpen();
    if (!canOpenLocalFile) {
      if (docIdStr) setGridOpenButtonBusy(docIdStr, false);
      return;
    }

    // Ask main to open it
    try {
      if (window.electronAPI && typeof window.electronAPI.openLocalFile === 'function') {
        const res = await window.electronAPI.openLocalFile(filePath, docId, isOverwriteChoice);
        if (!res || !res.success) {
          console.warn('openLocalFile failed:', res);
          await logOpenFailure({
            source: 'openFilePreview',
            fileExt,
            docId,
            fileName,
            filePath,
            reason: 'window.electronAPI.openLocalFile failed',
            result: res
          });
          const _sidFail = docIdStr ? (_docLogSessionByDocId.get(docIdStr) || null) : null;
          await DocLog.step(_sidFail, 'FILE OPEN', 'fail', `OS shell failed to open file — ${res && res.error ? res.error : 'unknown'}`);
          await rollbackPreOpenCheckIn('Rolled back pre-open CheckIn because local file launch failed');
          await DocLog.end(_sidFail, 'fail', 'OS could not open the file');
          _docLogSessionByDocId.delete(docIdStr);
          alert('Unable to open file: ' + (res && res.error ? res.error : 'unknown'));
          if (docIdStr) setGridOpenButtonBusy(docIdStr, false);
          return;
        }

        const _sidOpen = docIdStr ? (_docLogSessionByDocId.get(docIdStr) || null) : null;
        await DocLog.step(_sidOpen, 'FILE OPEN', 'ok', `OS shell opened the file successfully (electronAPI.openLocalFile)`);

        // Keep editing disabled until the user explicitly checks out from Access.
        if (docIdStr) {
          if (keepEditEnabledAfterClose) {
            closedDocsKeepEditEnabled.add(docIdStr);
          } else {
            closedDocsKeepEditEnabled.delete(docIdStr);
          }
          lockGridOpenButtonUntilCheckout(docIdStr, 'Document is open for editing. Click the lock in Access to check out.');
          setGridOpenButtonBusy(docIdStr, false);
        }

        markDocumentOpenedByCurrentUser();
        return;
      }
      if (typeof ipcRenderer !== 'undefined' && typeof ipcRenderer.invoke === 'function') {
        console.log('Invoking open-local-file with path:', filePath);
        const res = await ipcRenderer.invoke('open-local-file', filePath, docId, isOverwriteChoice);
        if (!res || !res.success) {
          console.warn('open-local-file failed:', res);
          await logOpenFailure({
            source: 'openFilePreview',
            fileExt,
            docId,
            fileName,
            filePath,
            reason: 'ipcRenderer.invoke(open-local-file) failed',
            result: res
          });
          const _sidFail2 = docIdStr ? (_docLogSessionByDocId.get(docIdStr) || null) : null;
          await DocLog.step(_sidFail2, 'FILE OPEN', 'fail', `OS shell failed to open file — ${res && res.error ? res.error : 'unknown'} — please sync and retry`);
          await rollbackPreOpenCheckIn('Rolled back pre-open CheckIn because IPC file launch failed');
          await DocLog.end(_sidFail2, 'fail', 'OS could not open the file');
          _docLogSessionByDocId.delete(docIdStr);
          // alert('Unable to open file: ' + (res && res.error ? res.error : 'unknown'));
          alert('Unable to open file: Please sync the file and try again.');
          if (docIdStr) setGridOpenButtonBusy(docIdStr, false);
          return;
        }
        const _sidOpen2 = docIdStr ? (_docLogSessionByDocId.get(docIdStr) || null) : null;
        await DocLog.step(_sidOpen2, 'FILE OPEN', 'ok', `OS shell opened the file successfully (ipcRenderer.invoke)`);
        // Keep editing disabled until the user explicitly checks out from Access.
        if (docIdStr) {
          if (keepEditEnabledAfterClose) {
            closedDocsKeepEditEnabled.add(docIdStr);
          } else {
            closedDocsKeepEditEnabled.delete(docIdStr);
          }
          lockGridOpenButtonUntilCheckout(docIdStr, 'Document is open for editing. Click the lock in Access to check out.');
          setGridOpenButtonBusy(docIdStr, false);
        }

        markDocumentOpenedByCurrentUser();
        return;
      }
      const _sidNoMethod = docIdStr ? (_docLogSessionByDocId.get(docIdStr) || null) : null;
      await DocLog.step(_sidNoMethod, 'FILE OPEN', 'fail', 'No IPC method available to open local files (electronAPI and ipcRenderer both unavailable)');
      await rollbackPreOpenCheckIn('Rolled back pre-open CheckIn because no IPC bridge was available');
      await DocLog.end(_sidNoMethod, 'fail', 'Cannot open file — no IPC bridge available');
      _docLogSessionByDocId.delete(docIdStr);

      alert('No available method to open local files');
      if (docIdStr) setGridOpenButtonBusy(docIdStr, false);
    } catch (err) {
      console.error('openFilePreview error:', err);
      const _sidErr = docIdStr ? (_docLogSessionByDocId.get(docIdStr) || null) : null;
      await DocLog.step(_sidErr, 'FILE OPEN', 'fail', `Exception thrown — ${err && err.message ? err.message : err}`);
      await DocLog.error('FILE OPEN', err, { docId, filePath });
      await rollbackPreOpenCheckIn('Rolled back pre-open CheckIn because opening the local file threw an exception');
      await DocLog.end(_sidErr, 'fail', 'Unexpected error during file open');
      _docLogSessionByDocId.delete(docIdStr);
      alert('Failed to open file: ' + (err && err.message ? err.message : err));
      if (docIdStr) setGridOpenButtonBusy(docIdStr, false);
    }
  } catch (err) {
    console.error('openFilePreview fatal error:', err);
    alert('Failed to open file');
  }
}

function formatDate(dateValue) {
  if (!dateValue) return 'N/A';

  const date = new Date(dateValue);

  return date
    .toLocaleDateString('en-GB', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric'
    })
    .replace(/\//g, '-');
}

function formatDateTime(dateValue) {
  if (!dateValue) return 'N/A';

  const date = new Date(dateValue);

  return date
    .toLocaleString('en-GB', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    })
    .replace(',', '')
    .replace(/\//g, '-')
    .toUpperCase();
}

function formatAuthorDateTime(dateValue) {
  if (!dateValue) return 'N/A';

  const date = new Date(dateValue);

  return date
    .toLocaleString('en-GB', {
      timeZone: 'UTC',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    })
    .replace(',', '')
    .replace(/\//g, '-')
    .toUpperCase();
}

/* -------------------------------------------------------------------------- */
/* 🔹 DOCUMENT DETAILS MODAL */
/* -------------------------------------------------------------------------- */

async function showDocumentDetails(docId) {
  const docDetailsModal = document.getElementById('documentDetailsModal');
  const docDetailsBody = document.getElementById('docDetailsBody');

  if (!docDetailsModal) {
    console.error('Document details modal not found');
    return;
  }

  try {
    resetDocumentDetailsModal();
    docDetailsBody.innerHTML = '<div class="loading">Loading document details...</div>';
    docDetailsModal.classList.remove('hidden');

    // Fetch document details from API
    const token = localStorage.getItem('session.dmsToken');
    if (!token) {
      throw new Error('Authorization token missing');
    }

    const apiUrl = `${DMS_BASE}/DocumentData/${docId}`;
    const response = await axios.get(apiUrl, {
      headers: {
        Authorization: token
      }
    });

    const doc = response.data;
    if (!doc) {
      throw new Error('No document data received');
    }

    // Format the response data for display
    const docName = doc.name || doc.documentName || 'N/A';
    const folderName = doc.categoryName || 'N/A';
    const docNumber = doc.documentNumber || 'N/A';
    const createdDate = formatDateTime(doc.createdDate);
    // const modifiedDate = formatDateTime(doc.modifiedDate);
    const modifiedDateRaw = doc.modifiedDate ? formatDateTime(doc.modifiedDate) : '';
    const modifiedDate = (!modifiedDateRaw || createdDate === modifiedDateRaw) ? '--' : modifiedDateRaw;
    const modifiedByName = doc.modifiedByName || 'N/A';
    const storage = (doc.cloudSlug || 'N/A');
    const docType = doc.documentType || doc.docType || 'N/A';
    const classificationType = doc.classificationtype || 'N/A';
    const documentSizeKb = Number(doc.documentSize) || 0;
    const docSize = documentSizeKb > 0 ? formatFileSize(documentSizeKb * 1024) : 'N/A';
    const metaTags = doc.documentMetaDatas && doc.documentMetaDatas.length > 0 ?
      doc.documentMetaDatas.map(m => m.metatag || m.name || 'Unknown').join(', ') : 'None';
    const description = doc.description || 'No description';
    const userName = doc.userName || '';
    const createdByAuthorName = doc.createdByAuthorName || '';
    const createdAuthorDate = formatDateTime(doc.createdAuthorDate);

    // Build details HTML
    const detailsHTML = `
            <div class="doc-detail-item">
                <div class="doc-detail-label">Document Name</div>
                <div class="doc-detail-value">${escapeHtml(docName)}</div>
            </div>
            <div class="doc-detail-item">
                <div class="doc-detail-label">Folder Name</div>
                <div class="doc-detail-value">${escapeHtml(folderName)}</div>
            </div>
            <div class="doc-detail-item">
                <div class="doc-detail-label">Document Number</div>
                <div class="doc-detail-value ${docNumber === 'N/A' ? 'empty' : ''}">${escapeHtml(docNumber)}</div>
            </div>
            <div class="doc-detail-item">
                <div class="doc-detail-label">Document Size</div>
                <div class="doc-detail-value">${escapeHtml(docSize)}</div>
            </div>
            <div class="doc-detail-item">
                <div class="doc-detail-label">Storage</div>
                <div class="doc-detail-value">${escapeHtml(storage)}</div>
            </div>
            <div class="doc-detail-item">
                <div class="doc-detail-label">Document Type</div>
                <div class="doc-detail-value">${escapeHtml(docType)}</div>
            </div>
            <div class="doc-detail-item">
                <div class="doc-detail-label">Uploaded By</div>
                <div class="doc-detail-value">${escapeHtml(userName)}</div>
            </div>
            <div class="doc-detail-item">
                <div class="doc-detail-label">Uploaded Date</div>
                <div class="doc-detail-value">${escapeHtml(createdDate)}</div>
            </div>
            <div class="doc-detail-item">
                <div class="doc-detail-label">Modified By</div>
                <div class="doc-detail-value">${escapeHtml(modifiedByName)}</div>
            </div>
            <div class="doc-detail-item">
                <div class="doc-detail-label">Modified Date</div>
                <div class="doc-detail-value">${escapeHtml(modifiedDate)}</div>
            </div>
            <div class="doc-detail-item">
                <div class="doc-detail-label">File Author Name</div>
                <div class="doc-detail-value">${escapeHtml(createdByAuthorName)}</div>
            </div>
            <div class="doc-detail-item">
                <div class="doc-detail-label">File Created Date</div>
                <div class="doc-detail-value">${escapeHtml(createdAuthorDate)}</div>
            </div>
            <div class="doc-detail-item">
                <div class="doc-detail-label">Classification Type</div>
                <div class="doc-detail-value ${classificationType === 'N/A' ? 'empty' : ''}">${escapeHtml(classificationType)}</div>
            </div>
            <div class="doc-detail-item">
                <div class="doc-detail-label">Meta Tags</div>
                <div class="doc-detail-value ${metaTags === 'None' ? 'empty' : ''}">${escapeHtml(metaTags)}</div>
            </div>
            <div class="doc-detail-item full-width">
                <div class="doc-detail-label">Description</div>
                <div class="doc-detail-value">${escapeHtml(description)}</div>
            </div>
        `;

    currentDocIdForDetails = docId;
    localStorage.setItem('currentDocumentId', docId);
    try {
      const versionUrl = `${DMS_BASE}/DocumentVersion/getversion/${docId}`;
      const versionResponse = await axios.get(versionUrl, {
        headers: { Authorization: token }
      });
      let latestVersion = 1.0;
      if (Array.isArray(versionResponse.data) && versionResponse.data.length > 0) {
        const currentVersionObj = versionResponse.data.find(v => v.isCurrentVersion === true);
        if (currentVersionObj && currentVersionObj.version) {
          latestVersion = parseFloat(currentVersionObj.version);
        } else {
          const versions = versionResponse.data.map(v => parseFloat(v.version || 1.0)).sort((a, b) => b - a);
          latestVersion = versions[0] || 1.0;
        }
      }
      localStorage.setItem('currentDocumentVersion', latestVersion.toString());
    } catch (versionErr) {
      localStorage.setItem('currentDocumentVersion', '1.0');
    }

    docDetailsBody.innerHTML = `<div class="doc-detail-grid">${detailsHTML}</div>`;

  } catch (err) {
    console.error('Failed to fetch document details:', err);
    docDetailsBody.innerHTML = `
            <div style="color: #d32f2f; padding: 20px; background: #ffebee; border-radius: 8px;">
                <strong>Error loading document details:</strong><br/>
                ${escapeHtml(err.message || 'Unknown error')}
            </div>
        `;
  }
}

/**
/* -------------------------------------------------------------------------- */
/* 🔹 DOCUMENT DETAILS MODAL RESET FUNCTION */
/* -------------------------------------------------------------------------- */

function resetDocumentDetailsModal() {
  // Reset current document ID
  currentDocIdForDetails = null;

  // Reset all loaded flags
  for (const key in versionLoadedForDoc) {
    delete versionLoadedForDoc[key];
  }
  for (const key in auditLoadedForDoc) {
    delete auditLoadedForDoc[key];
  }
  for (const key in sharedLoadedForDoc) {
    delete sharedLoadedForDoc[key];
  }
  for (const key in linkedLoadedForDoc) {
    delete linkedLoadedForDoc[key];
  }

  // Reset tab content to initial state
  const tabsToReset = ['version-tab', 'audit-tab', 'shared-tab', 'linked-tab'];

  tabsToReset.forEach(tabId => {
    const tabEl = document.getElementById(tabId);
    if (tabEl) {
      // For version and audit tabs, restore placeholder content
      if (tabId === 'version-tab') {
        tabEl.innerHTML = '<div class="version-history-placeholder"><p>Version History information will be available soon.</p></div>';
      } else if (tabId === 'audit-tab') {
        tabEl.innerHTML = '<div class="audit-trail-placeholder"><p>Audit trail information will be available soon.</p></div>';
      } else if (tabId === 'shared-tab') {
        // For shared tab, reset to loading state but preserve table structure
        tabEl.innerHTML = `
          <div id="sharedBody" class="doc-details-body">
            <div class="loading">Loading shared list...</div>
            <div class="shared-container" style="display:none;">
              <table class="shared-table" aria-describedby="shared-list">
                <thead>
                  <tr>
                    <th>Type</th>
                    <th>Allow Download</th>
                    <th>Email</th>
                    <th>Start Date</th>
                    <th>End Date</th>
                    <th>Created By</th>
                  </tr>
                </thead>
                <tbody id="sharedTbody"></tbody>
              </table>
            </div>
          </div>
        `;
      } else if (tabId === 'linked-tab') {
        // For linked tab, reset to loading state but preserve table structure
        tabEl.innerHTML = `
          <div id="linkedBody" class="doc-details-body">
            <div class="loading">Loading linked documents...</div>
            <div class="linked-container" style="display:none;">
              <table class="linked-table" aria-describedby="linked-list">
                <thead>
                  <tr>
                    <th>Link Name</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody id="linkedTbody"></tbody>
              </table>
            </div>
          </div>
        `;
      }
    }
  });

  // Reset active tab to details
  document.querySelectorAll('.doc-tab-btn').forEach(b => b.classList.remove('active'));
  document.querySelectorAll('.doc-tab-content').forEach(content => content.classList.remove('active'));

  const detailsBtn = document.querySelector('.doc-tab-btn[data-tab="details"]');
  const detailsContent = document.getElementById('details-tab');

  if (detailsBtn) detailsBtn.classList.add('active');
  if (detailsContent) detailsContent.classList.add('active');

  // Clear session storage
  try {
    sessionStorage.removeItem('docDetailsActiveTab');
  } catch (e) {
    // Ignore
  }
}

// Called from the page when a details-tab change occurs (e.g. user clicked 'version')
window.handleDocTabChange = async function (tabName) {
  try {
    if (!tabName) return;
    if (tabName === 'version') {
      // Ensure we have a current doc id
      const docId = currentDocIdForDetails;
      const versionTabEl = document.getElementById('version-tab');
      if (!versionTabEl) return;

      // If versions already loaded for this doc, do nothing
      if (docId && versionLoadedForDoc[docId]) return;

      // Show loading state
      versionTabEl.innerHTML = `<div style="padding:18px;">Loading version history...</div>`;

      // Attempt to fetch version history - best-effort endpoint
      try {
        const token = localStorage.getItem('session.dmsToken');
        if (!token || !docId) {
          versionTabEl.innerHTML = `<div style="padding:18px;color:#666">No version history available.</div>`;
          return;
        }

        // Use documented version-history API: /api/documentversion/{documentId}/{clientId}/{companyId}
        const clientId = localStorage.getItem('session.clientid') || localStorage.getItem('session.clientId') || '';
        const companyId = localStorage.getItem('session.selectedCompanyId') || localStorage.getItem('session.companyId') || '';
        const apiUrl = `${DMS_BASE}/documentversion/${docId}/${clientId}/${companyId}`;
        const resp = await axios.get(apiUrl, { headers: { Authorization: token } });
        const versions = Array.isArray(resp.data) ? resp.data : (resp.data && resp.data.data) || [];

        if (!versions || versions.length === 0) {
          versionTabEl.innerHTML = `<div style="padding:18px;color:#666">No version history found for this document.</div>`;
        } else {
          // Render versions in a table with the requested columns
          const table = document.createElement('table');
          table.className = 'version-history-table';

          const thead = document.createElement('thead');
          thead.className = 'version-history-thead';
          thead.innerHTML = `
            <tr>
              <th>Modified Date</th>
              <th>Operation</th>
              <th>User</th>
              <th>Version</th>
              <th>Comments</th>
            </tr>
          `;
          table.appendChild(thead);

          const tbody = document.createElement('tbody');
          tbody.className = 'version-history-tbody';

          versions.forEach((v, idx) => {
            const tr = document.createElement('tr');

            let modDate = '';
            if (v.modifiedDate) {
              modDate = formatDateTime(v.modifiedDate);
              // const date = new Date(v.modifiedDate);
              // modDate = date.toLocaleDateString('en-US', {
              //   month: 'short',
              //   day: '2-digit',
              //   year: 'numeric'
              // }) + ' ' + date.toLocaleTimeString('en-US', {
              //   hour: '2-digit',
              //   minute: '2-digit',
              //   hour12: true
              // });
            }

            const operation = v.isoverwrite ? "Document has been overwritten" : "New version uploaded";
            const user = v.createdByUser || v.userName || v.modifiedBy || '';
            const versionNum = v.version || v.versionNumber || (idx + 1);
            const versionDisplay = `V${versionNum}`;
            const comments = v.comments || '';

            const td = (content) => {
              const td = document.createElement('td');
              td.className = 'version-history-td';
              td.innerHTML = content || '';
              return td;
            };

            tr.appendChild(td(escapeHtml(modDate)));
            tr.appendChild(td(escapeHtml(operation)));
            tr.appendChild(td(escapeHtml(user)));
            tr.appendChild(td(escapeHtml(versionDisplay)));
            tr.appendChild(td(escapeHtml(comments)));

            tbody.appendChild(tr);
          });

          table.appendChild(tbody);

          versionTabEl.innerHTML = '';
          versionTabEl.style.padding = '12px';
          versionTabEl.appendChild(table);
        }

        if (docId) versionLoadedForDoc[docId] = true;
      } catch (err) {
        console.warn('Version history load failed:', err);
        versionTabEl.innerHTML = `<div style="padding:18px;color:#666">Unable to load version history.</div>`;
      }
    } else if (tabName === 'audit') {
      // Audit trail tab
      const docId = currentDocIdForDetails;
      const auditTabEl = document.getElementById('audit-tab');
      if (!auditTabEl) return;

      // If audit already loaded for this doc, skip
      if (docId && auditLoadedForDoc[docId]) return;

      auditTabEl.innerHTML = `<div style="padding:18px;">Loading audit trail...</div>`;

      try {
        const token = localStorage.getItem('session.dmsToken');
        if (!token || !docId) {
          auditTabEl.innerHTML = `<div style="padding:18px;color:#666">No audit data available.</div>`;
          return;
        }

        const companyId = localStorage.getItem('session.selectedCompanyId') || localStorage.getItem('session.companyId') || '';
        // Build audit API URL. Keep query params similar to documented example.
        const params = new URLSearchParams({
          Fields: '',
          OrderBy: 'createdDate desc',
          PageSize: '50',
          Skip: '0',
          SearchQuery: '',
          categoryId: '',
          name: '',
          id: docId,
          createdBy: '',
          documentid: docId,
          companyId: companyId
        });

        const apiUrl = `${DMS_BASE}/documentAuditTrail?${params.toString()}`;
        const resp = await axios.get(apiUrl, { headers: { Authorization: token } });
        const audits = Array.isArray(resp.data) ? resp.data : (resp.data && resp.data.data) || [];

        if (!audits || audits.length === 0) {
          auditTabEl.innerHTML = `<div style="padding:18px;color:#666">No audit records found for this document.</div>`;
        } else {
          const table = document.createElement('table');
          table.className = 'audit-table';

          const thead = document.createElement('thead');
          thead.className = 'audit-thead';
          thead.innerHTML = `
            <tr>
              <th>Folder Name</th>
              <th>Document Name</th>
              <th>Action</th>
              <th>Action Date</th>
              <th>Action By</th>
               <th>Platform</th>
              <th>Assigned User</th>
              <th>Assigned Role</th>
            </tr>
          `;
          table.appendChild(thead);

          const tbody = document.createElement('tbody');
          tbody.className = 'audit-tbody';

          audits.forEach((a, idx) => {
            const tr = document.createElement('tr');

            // Format actioned date same as version table
            let actionedDate = '';
            if (a.createdDate) {
              actionedDate = formatDateTime(a.createdDate);
              // const d = new Date(a.createdDate);
              // actionedDate = d.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' }) + ' ' + d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
            }

            const folderName = a.categoryName || a.folderName || '';
            const documentName = a.documentName || a.documentName || a.documentName || '';
            let version = "";

            // Get readable text from your JSON
            const actionText = operationLabels[a.operationName] || a.operationName || "";

            // Extract version number from body (example: V1.0)
            let versionNum = "";
            if (a.body) {
              const match = String(a.body).match(/v?\s*([0-9]+(\.[0-9]+)?)/i);
              versionNum = match && match[1] ? `V${match[1]}` : a.body;
            }
            if (a.operationName == 'Updated') {
              version = `${actionText}`;
            }
            else { version = `${actionText} ${versionNum}`.trim(); }

            const actionBy = a.createdBy || a.permissionUser || '--';
            const type = a.type || '--';
            const permissionUser = a.permissionUser || '--';
            const permissionRole = a.permissionRole || '--';

            const td = (content) => {
              const td = document.createElement('td');
              td.className = 'audit-td';
              td.innerHTML = content || '';
              return td;
            };

            tr.appendChild(td(escapeHtml(folderName)));
            tr.appendChild(td(escapeHtml(documentName)));
            tr.appendChild(td(escapeHtml(version)));
            tr.appendChild(td(escapeHtml(actionedDate)));
            tr.appendChild(td(escapeHtml(actionBy)));
            tr.appendChild(td(escapeHtml(type)));
            tr.appendChild(td(escapeHtml(permissionUser)));
            tr.appendChild(td(escapeHtml(permissionRole)));

            tbody.appendChild(tr);
          });

          table.appendChild(tbody);
          auditTabEl.innerHTML = '';
          auditTabEl.style.padding = '12px';
          auditTabEl.appendChild(table);
        }

        if (docId) auditLoadedForDoc[docId] = true;
      } catch (err) {
        console.warn('Audit history load failed:', err);
        auditTabEl.innerHTML = `<div style="padding:18px;color:#666">Unable to load audit trail.</div>`;
      }
    } else if (tabName === 'shared') {
      const docId = currentDocIdForDetails;
      const sharedTabEl = document.getElementById('shared-tab');
      if (!sharedTabEl) return;

      if (docId && sharedLoadedForDoc[docId]) return;

      const sharedBody = document.getElementById('sharedBody');
      const sharedContainer = sharedBody ? sharedBody.querySelector('.shared-container') : null;
      const sharedTbody = document.getElementById('sharedTbody');

      if (sharedBody) {
        const loadingEl = sharedBody.querySelector('.loading');
        if (loadingEl) loadingEl.style.display = 'flex';
        if (sharedContainer) sharedContainer.style.display = 'none';
        // remove any previous inline empty-message
        const prevMsg = sharedBody.querySelector('.empty-message'); if (prevMsg) prevMsg.remove();
      }

      try {
        const token = localStorage.getItem('session.dmsToken');
        if (!token || !docId) {
          if (sharedBody) {
            const loadingEl = sharedBody.querySelector('.loading'); if (loadingEl) loadingEl.style.display = 'none';
            if (sharedContainer) sharedContainer.style.display = 'none';
            const empty = document.createElement('div'); empty.className = 'empty-message'; empty.style.padding = '18px'; empty.style.color = '#666';
            empty.textContent = 'No shared information available.';
            sharedBody.appendChild(empty);
          }
          return;
        }

        const clientId = localStorage.getItem('session.clientid') || localStorage.getItem('session.clientId') || '';
        const companyId = localStorage.getItem('session.selectedCompanyId') || localStorage.getItem('session.companyId') || '';
        const apiUrl = `${DMS_BASE}/DocumentRolePermission/${docId}/${companyId}/${clientId}`;

        const resp = await axios.get(apiUrl, { headers: { Authorization: token } });
        const items = Array.isArray(resp.data) ? resp.data : (resp.data && resp.data.data) || [];

        if (!items || items.length === 0) {
          if (sharedBody) {
            const loadingEl = sharedBody.querySelector('.loading'); if (loadingEl) loadingEl.style.display = 'none';
            if (sharedContainer) sharedContainer.style.display = 'none';
            const empty = document.createElement('div'); empty.className = 'empty-message'; empty.style.padding = '18px'; empty.style.color = '#666';
            empty.textContent = 'No shared entries found for this document.';
            sharedBody.appendChild(empty);
          }
        } else {
          // Clear existing rows
          if (sharedTbody) sharedTbody.innerHTML = '';

          items.forEach(it => {
            const tr = document.createElement('tr');

            const typeTd = document.createElement('td');
            typeTd.textContent = it.type || '';

            const allowTd = document.createElement('td');
            allowTd.textContent = it.isAllowDownload ? 'Yes' : 'No';
            allowTd.className = it.isAllowDownload ? 'shared-yes' : 'shared-no';

            const nameTd = document.createElement('td');
            nameTd.textContent = it.user || (it.role && it.role.name) || '';

            const emailTd = document.createElement('td');
            emailTd.textContent = it.email || '';

            const startTd = document.createElement('td');
            startTd.textContent = it.startDate ? (new Date(it.startDate)).toLocaleDateString() : '';

            const endTd = document.createElement('td');
            endTd.textContent = it.endDate ? (new Date(it.endDate)).toLocaleDateString() : '';

            const createdByTd = document.createElement('td');
            const createdName = ((it.createdbyFirstName || '') + ' ' + (it.createdbyLastName || '')).trim();
            createdByTd.textContent = createdName || it.createdby || '';

            tr.appendChild(typeTd);
            tr.appendChild(allowTd);
            tr.appendChild(nameTd);
            tr.appendChild(emailTd);
            tr.appendChild(startTd);
            tr.appendChild(endTd);
            tr.appendChild(createdByTd);

            if (sharedTbody) sharedTbody.appendChild(tr);
          });

          if (sharedBody) {
            // hide loading, show container
            const loadingEl = sharedBody.querySelector('.loading');
            if (loadingEl) loadingEl.style.display = 'none';
            if (sharedContainer) sharedContainer.style.display = 'block';
            // remove any empty-message if present
            const prevMsg = sharedBody.querySelector('.empty-message'); if (prevMsg) prevMsg.remove();
          }

          if (docId) sharedLoadedForDoc[docId] = true;
        }

      } catch (err) {
        console.error('Failed to load shared-to list:', err);
        if (sharedBody) {
          const loadingEl = sharedBody.querySelector('.loading'); if (loadingEl) loadingEl.style.display = 'none';
          if (sharedContainer) sharedContainer.style.display = 'none';
          const errEl = document.createElement('div'); errEl.style.color = '#d32f2f'; errEl.style.padding = '12px'; errEl.style.background = '#ffebee'; errEl.style.borderRadius = '6px';
          errEl.textContent = 'Error loading shared list.';
          sharedBody.appendChild(errEl);
        }
      }
    } else if (tabName === 'linked') {
      const docId = currentDocIdForDetails;
      const linkedTabEl = document.getElementById('linked-tab');
      if (!linkedTabEl) return;

      if (docId && linkedLoadedForDoc[docId]) return;

      const linkedBody = document.getElementById('linkedBody');
      const linkedContainer = linkedBody ? linkedBody.querySelector('.linked-container') : null;
      const linkedTbody = document.getElementById('linkedTbody');

      if (linkedBody) {
        const l = linkedBody.querySelector('.loading'); if (l) l.style.display = 'flex';
        if (linkedContainer) linkedContainer.style.display = 'none';
        const prev = linkedBody.querySelector('.empty-message'); if (prev) prev.remove();
      }

      try {
        const token = localStorage.getItem('session.dmsToken');
        if (!token || !docId) {
          if (linkedBody) {
            const loadingEl = linkedBody.querySelector('.loading'); if (loadingEl) loadingEl.style.display = 'none';
            if (linkedContainer) linkedContainer.style.display = 'none';
            const empty = document.createElement('div'); empty.className = 'empty-message'; empty.style.padding = '18px'; empty.style.color = '#666';
            empty.textContent = 'No linked information available.';
            linkedBody.appendChild(empty);
          }
          return;
        }

        const apiUrl = `${DMS_BASE}/LinkDocuments/linkid/${docId}`;
        const resp = await axios.get(apiUrl, { headers: { Authorization: token } });
        const items = Array.isArray(resp.data) ? resp.data : (resp.data && resp.data.data) || [];

        if (!items || items.length === 0) {
          if (linkedBody) {
            const loadingEl = linkedBody.querySelector('.loading'); if (loadingEl) loadingEl.style.display = 'none';
            if (linkedContainer) linkedContainer.style.display = 'none';
            const empty = document.createElement('div'); empty.className = 'empty-message'; empty.style.padding = '18px'; empty.style.color = '#666';
            empty.textContent = 'No linked entries found for this document.';
            linkedBody.appendChild(empty);
          }
        } else {
          if (linkedTbody) linkedTbody.innerHTML = '';

          items.forEach(it => {
            const tr = document.createElement('tr');

            const nameTd = document.createElement('td');
            nameTd.textContent = it.linkName || '';

            const actionTd = document.createElement('td');
            const btn = document.createElement('button');
            btn.className = 'linked-action-btn';
            btn.textContent = 'Edit document';
            btn.addEventListener('click', () => {
              try { if (typeof window.showLinkedDocs === 'function') window.showLinkedDocs(it.linkId || it.linkId, it.linkName || 'Linked Documents'); } catch (e) { console.warn(e); }
            });
            actionTd.appendChild(btn);

            tr.appendChild(nameTd);
            tr.appendChild(actionTd);

            if (linkedTbody) linkedTbody.appendChild(tr);
          });

          if (linkedBody) {
            const loadingEl = linkedBody.querySelector('.loading'); if (loadingEl) loadingEl.style.display = 'none';
            if (linkedContainer) linkedContainer.style.display = 'block';
            const prev = linkedBody.querySelector('.empty-message'); if (prev) prev.remove();
          }

          if (docId) linkedLoadedForDoc[docId] = true;
        }

      } catch (err) {
        console.error('Failed to load linked list:', err);
        if (linkedBody) {
          const loadingEl = linkedBody.querySelector('.loading'); if (loadingEl) loadingEl.style.display = 'none';
          if (linkedContainer) linkedContainer.style.display = 'none';
          const errEl = document.createElement('div'); errEl.style.color = '#d32f2f'; errEl.style.padding = '12px'; errEl.style.background = '#ffebee'; errEl.style.borderRadius = '6px';
          errEl.textContent = 'Error loading linked list.';
          linkedBody.appendChild(errEl);
        }
      }
    }
  } catch (e) {
    console.warn('handleDocTabChange error:', e);
  }
};
// Show linked documents for a given linkId in a modal
window.showLinkedDocs = async function (linkId, linkName) {
  try {
    const modal = document.getElementById('linkedDocsModal');
    const body = document.getElementById('linkedDocsBody');
    const title = document.getElementById('linkedDocsTitle');
    if (title) title.textContent = linkName || 'Linked Documents';
    if (body) body.innerHTML = '<div class="loading">Loading linked documents...</div>';
    if (modal) modal.classList.remove('hidden');

    const token = localStorage.getItem('session.dmsToken');
    if (!token || !linkId) {
      if (body) body.innerHTML = `<div style="padding:18px;color:#666">No linked documents available.</div>`;
      return;
    }

    const clientId = localStorage.getItem('session.clientid') || localStorage.getItem('session.clientId') || '';
    const companyId = localStorage.getItem('session.selectedCompanyId') || localStorage.getItem('session.companyId') || '';
    const apiUrl = `${DMS_BASE}/LinkDocuments/fetch/${linkId}/${clientId}/${companyId}`;

    const resp = await axios.get(apiUrl, { headers: { Authorization: token } });
    const items = Array.isArray(resp.data) ? resp.data : (resp.data && resp.data.data) || [];

    if (!items || items.length === 0) {
      if (body) body.innerHTML = `<div style="padding:18px;color:#666">No linked documents found for this link.</div>`;
      return;
    }

    // render list of linked document names
    const ul = document.createElement('ul');
    ul.style.padding = '8px 14px';
    items.forEach(it => {
      const li = document.createElement('li');
      li.textContent = it.documentName || it.url || it.documentId || 'Unnamed Document';
      ul.appendChild(li);
    });
    if (body) { body.innerHTML = ''; body.appendChild(ul); }

  } catch (err) {
    console.error('showLinkedDocs error:', err);
    const body = document.getElementById('linkedDocsBody');
    if (body) body.innerHTML = `<div style="color:#d32f2f; padding: 12px; background: #ffebee; border-radius: 6px;">Unable to load linked documents.</div>`;
  }
};

/**
 * Format file size in human-readable format (bytes to KB, MB, GB)
 */
function formatFileSize(bytes) {
  if (!bytes || bytes === 0) return '0 Bytes';

  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));

  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

/**
 * Escape HTML special characters to prevent XSS
 */
function escapeHtml(text) {
  if (!text) return '';

  const div = document.createElement('div');
  div.textContent = String(text);
  return div.innerHTML;
}


/* -------------------------------------------------------------------------- */
/*                             🔹 PAGINATION UI                               */
/* -------------------------------------------------------------------------- */
function renderPaginationControls(folder, currentPage, currentCount, totalCount) {
  // Try to append to card footer first, fallback to paginationContainer
  const cardFooter = document.getElementById('documentsCardFooter');
  const targetContainer = cardFooter || paginationContainer;

  targetContainer.innerHTML = '';

  const wrapper = document.createElement('div');
  wrapper.className = 'pagination-wrapper';
  wrapper.style.display = 'flex';
  wrapper.style.justifyContent = 'end';
  wrapper.style.width = '100%';

  /* ---------- BUTTONS ---------- */
  const firstBtn = document.createElement('button');
  firstBtn.className = 'pagination-btn pagination-icon-btn';
  firstBtn.innerHTML = '⏮️';
  firstBtn.title = 'First';
  firstBtn.disabled = currentPage === 1;
  firstBtn.onclick = () => showFolderDocuments(folder, 1);

  const prevBtn = document.createElement('button');
  prevBtn.className = 'pagination-btn pagination-icon-btn';
  prevBtn.innerHTML = '⬅️';
  prevBtn.title = 'Previous';
  prevBtn.disabled = currentPage === 1;
  prevBtn.onclick = () => showFolderDocuments(folder, Math.max(1, currentPage - 1));

  const nextBtn = document.createElement('button');
  nextBtn.className = 'pagination-btn pagination-icon-btn';
  nextBtn.innerHTML = '➡️';
  nextBtn.title = 'Next';

  const lastBtn = document.createElement('button');
  lastBtn.className = 'pagination-btn pagination-icon-btn';
  lastBtn.innerHTML = '⏭️';
  lastBtn.title = 'Last';

  /* ---------- ENTRIES SELECT ---------- */
  const entriesSelect = document.createElement('select');
  entriesSelect.className = 'entries-select';
  [10, 20, 30, 50, 100].forEach(n => {
    const opt = document.createElement('option');
    opt.value = n;
    opt.textContent = `${n}`;
    if (n === pageSize) opt.selected = true;
    entriesSelect.appendChild(opt);
  });
  entriesSelect.addEventListener('change', () => {
    pageSize = parseInt(entriesSelect.value, 10);
    localStorage.setItem('explorer.pageSize', pageSize);
    showFolderDocuments(folder, 1);
  });

  /* ---------- RANGE LABEL ---------- */
  const startIndex = (currentPage - 1) * pageSize + 1;
  const endIndex = (currentPage - 1) * pageSize + currentCount;
  const totalKnown = totalCount ?? endIndex;

  const rangeLabel = document.createElement('span');
  rangeLabel.className = 'range-label';
  rangeLabel.textContent = `${startIndex}-${endIndex} of ${totalKnown}`;

  /* ---------- PAGE INFO ---------- */
  const pageInfo = document.createElement('span');
  pageInfo.className = 'page-info';
  pageInfo.textContent = `Page ${currentPage}`;

  /* ---------- ENABLE/DISABLE NEXT/LAST ---------- */
  if (typeof totalCount === 'number') {
    nextBtn.disabled = currentPage * pageSize >= totalCount;
    const lastPage = Math.ceil(totalCount / pageSize);
    lastBtn.disabled = currentPage >= lastPage;
    lastBtn.onclick = () => showFolderDocuments(folder, lastPage);
  } else {
    nextBtn.disabled = currentCount < pageSize;
    lastBtn.disabled = true;
  }
  nextBtn.onclick = () => showFolderDocuments(folder, currentPage + 1);

  /* ---------- FINAL ORDER (As You Requested) ---------- */
  const row = document.createElement('div');
  row.className = 'pagination-row';
  row.style.display = 'flex';
  row.style.alignItems = 'center';
  row.style.gap = '12px';
  row.style.flexWrap = 'wrap';
  row.style.paddingLeft = '10px';

  row.append(
    createLabel("Items Per Page : "),
    entriesSelect,
    rangeLabel,
    firstBtn,
    prevBtn,
    pageInfo,
    nextBtn,
    lastBtn
  );

  wrapper.append(row);
  targetContainer.append(wrapper);

  function createLabel(text) {
    const span = document.createElement('span');
    span.textContent = text;
    span.className = "items-label";
    span.style.fontSize = '13px';
    return span;
  }
}


/* -------------------------------------------------------------------------- */
/*                          🔹 DRAG & DROP UPLOAD (Enhanced)                  */
/* -------------------------------------------------------------------------- */

dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('drag-over');
});
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));

let pendingUploadFiles = [];
let uploadInProgressCount = 0;  // Track number of uploads in progress
let totalUploadCount = 0;       // Track total number of uploads queue

// Files Only mode (Add Document modal) uploads are triggered via the hidden input change handler.
// Keep a small scoped set of counters so we can update the existing upload toast UI with done/total.
let filesOnlyToastActive = false;
let filesOnlyToastDone = 0;
let filesOnlyToastFailed = 0;
let filesOnlyToastTotal = 0;

function filesOnlyToastStart(total) {
  filesOnlyToastTotal = Math.max(0, Number(total) || 0);
  filesOnlyToastDone = 0;
  filesOnlyToastFailed = 0;
  filesOnlyToastActive = filesOnlyToastTotal > 0;
  try {
    if (filesOnlyToastActive && window.AddDocumentModal && typeof window.AddDocumentModal.filesOnlyUploadToastStart === 'function') {
      window.AddDocumentModal.filesOnlyUploadToastStart(filesOnlyToastTotal);
    }
  } catch (_) { }
}

function filesOnlyToastMarkFileFinished(success) {
  if (!filesOnlyToastActive) return;

  filesOnlyToastDone = Math.min(filesOnlyToastTotal, (Number(filesOnlyToastDone) || 0) + 1);
  if (!success) filesOnlyToastFailed = (Number(filesOnlyToastFailed) || 0) + 1;

  try {
    if (window.AddDocumentModal && typeof window.AddDocumentModal.filesOnlyUploadToastUpdate === 'function') {
      window.AddDocumentModal.filesOnlyUploadToastUpdate(filesOnlyToastDone, filesOnlyToastTotal, filesOnlyToastFailed);
    }
  } catch (_) { }

  if (filesOnlyToastDone >= filesOnlyToastTotal) {
    try {
      if (window.AddDocumentModal && typeof window.AddDocumentModal.filesOnlyUploadToastComplete === 'function') {
        window.AddDocumentModal.filesOnlyUploadToastComplete(filesOnlyToastDone, filesOnlyToastTotal, filesOnlyToastFailed);
      }
    } catch (_) { }
    filesOnlyToastActive = false;
  }
}
dropZone.addEventListener('drop', async (e) => {
  e.preventDefault();
  dropZone.classList.remove('drag-over');

  if (!currentFolder?.id) {
    alert('⚠️ Select a folder before uploading.');
    return;
  }

  // Check upload permission before allowing drop
  let isAllowDocumentUpload = true;
  if (currentFolder && currentFolder.userFolderPermissions && Array.isArray(currentFolder.userFolderPermissions)) {
    const permissions = currentFolder.userFolderPermissions[0];
    if (permissions) {
      isAllowDocumentUpload = permissions.isAllowDocumentUpload !== false;
    }
  }

  if (!isAllowDocumentUpload) {
    alert('❌ You do not have permission to upload documents in this folder.');
    return;
  }

  if (currentFolderSpace <= 0) {
    alert('⚠️ Folder has no available space.');
    return;
  }

  // Support dropping folders: expand directories into their contained files.
  const rawFiles = Array.from(e.dataTransfer.files);
  const files = await expandFileLikesToFiles(rawFiles);
  const rejectedFiles = [];
  const validFiles = [];

  // Filter files by extension (reject only .exe files)
  for (const file of files) {
    if (isFileExtensionAllowed(file.name)) {
      validFiles.push(file);
    } else {
      rejectedFiles.push(file.name);
    }
  }

  // Show alert if any files were rejected
  if (rejectedFiles.length > 0) {
    alert(`⚠️ The following files were rejected (restricted file type):\n\n${rejectedFiles.join('\n')}\n\nRestricted extensions:\n${getRestrictedExtensionsText()}`);
  } if (validFiles.length === 0) {
    return; // No valid files to upload
  }

  // If the Add Document modal is available, open it and show these files instead of uploading directly
  try {
    const modal = window.AddDocumentModal;
    if (modal && typeof modal.openAddDocumentModal === 'function') {
      modal.openAddDocumentModal(currentFolder, currentFolderSpace, oisSyncPermission);

      // Load files into modal via its own selection handler (updates header counts too)
      if (typeof modal.loadExternalFiles === 'function') {
        modal.loadExternalFiles(validFiles, { replace: true });
      }

      return; // modal will handle upload flow
    }
  } catch (err) {
    console.warn('Failed to open Add Document modal for drop:', err);
  }

  pendingUploadFiles = validFiles;

  for (const file of validFiles) {
    const fileName = file.name;
    const isDuplicate = currentFolderDocs.includes(fileName.toLowerCase());
    // If a documents table is visible, insert a row there; otherwise fallback to upload DIV
    const table = getDocumentsGridTable();
    if (table) {
      const tbody = table.querySelector('tbody') || table.appendChild(document.createElement('tbody'));
      const tr = document.createElement('tr');
      tr.className = 'document-item-row uploading-row';
      tr.dataset.temp = 'true';
      appendKendoUploadLeadingCells(tr);
      // Name cell
      const nameTd = document.createElement('td');
      nameTd.style.padding = '10px';
      const nameSpan = document.createElement('span');
      nameSpan.className = `doc-name ${isDuplicate ? 'duplicate' : ''}`;
      nameSpan.title = fileName;
      nameSpan.textContent = fileName;
      nameTd.appendChild(nameSpan);

      const nowText = formatDateTime(new Date());
      const dateTd = document.createElement('td');
      dateTd.style.padding = '10px';
      dateTd.textContent = nowText;
      dateTd.title = nowText;

      // CreatedBy cell
      const byTd = document.createElement('td');
      byTd.style.padding = '10px';
      byTd.textContent = '';

      const modifiedDateTd = document.createElement('td');
      modifiedDateTd.style.padding = '10px';
      modifiedDateTd.textContent = nowText;
      modifiedDateTd.title = nowText;

      const modifiedByTd = document.createElement('td');
      modifiedByTd.style.padding = '10px';
      modifiedByTd.textContent = '';

      // Actions cell
      const actionsTd = document.createElement('td');
      actionsTd.style.padding = '10px';
      actionsTd.className = 'doc-actions';
      const viewBtn = document.createElement('button');
      viewBtn.className = 'view-btn';
      viewBtn.textContent = 'Open';
      const statusSpan = document.createElement('span');
      statusSpan.className = 'sync-status kendo-row-status';
      statusSpan.style.display = 'inline-block';
      statusSpan.textContent = isDuplicate ? '❌ Duplicate name' : '⏳ Queued...';
      actionsTd.appendChild(viewBtn);
      actionsTd.appendChild(statusSpan);
      tr.appendChild(nameTd);
      tr.appendChild(dateTd);
      tr.appendChild(byTd);
      tr.appendChild(modifiedDateTd);
      tr.appendChild(modifiedByTd);
      tr.appendChild(actionsTd);

      // Insert at top
      if (tbody.firstChild) tbody.insertBefore(tr, tbody.firstChild);
      else tbody.appendChild(tr);

      if (isDuplicate) enableInlineRename(tr, file, currentFolder.id, true);
      else uploadDocumentToDMS(currentFolder.id, file, tr, 1, 'server', {});
    } else {
      const div = document.createElement('div');
      div.className = 'document-item syncing';
      div.innerHTML = `
        <span class="doc-name ${isDuplicate ? 'duplicate' : ''}" title="${fileName}">
          ${fileName}
        </span>
        <span class="sync-status">${isDuplicate ? '❌ Duplicate name' : '⏳ Queued...'}</span>
      `;

      if (isDuplicate) enableInlineRename(div, file, currentFolder.id, true);
      else uploadDocumentToDMS(currentFolder.id, file, div, 1, 'server', {}); documentsContainer.prepend(div);
    }
  }
});

/* -------------------------------------------------------------------------- */
/*                        🔹 INLINE RENAME ON DUPLICATE                       */
/* -------------------------------------------------------------------------- */
function enableInlineRename(fileDiv, file, folderId, openNow = false) {
  const nameSpan = fileDiv.querySelector('.doc-name');
  const statusSpan = fileDiv.querySelector('.sync-status');

  if (!nameSpan) return;

  nameSpan.addEventListener('dblclick', () => {
    const oldName = nameSpan.textContent.trim();
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'inline-rename';
    input.value = oldName;

    // If this doc is rendered in a table row, replace only the name TD contents
    const nameTd = nameSpan.closest('td') || nameSpan.parentElement;
    if (nameTd && nameTd.tagName && nameTd.tagName.toLowerCase() === 'td') {
      nameTd._prevNameHtml = nameTd.innerHTML;
      nameTd.innerHTML = '';
      input.style.width = '95%';
      nameTd.appendChild(input);
      input.focus();
      input.select();
    } else {
      nameSpan.replaceWith(input);
      input.focus();
      input.select();
    }

    const restoreInput = (newName) => {
      const newSpan = document.createElement('span');
      newSpan.className = 'doc-name';
      newSpan.textContent = newName;
      if (nameTd && nameTd.tagName && nameTd.tagName.toLowerCase() === 'td') {
        nameTd.innerHTML = '';
        nameTd.appendChild(newSpan);
      } else {
        input.replaceWith(newSpan);
      }
      return newSpan;
    };

    const saveRename = async () => {
      const newName = input.value.trim();
      if (!newName) {
        if (statusSpan) statusSpan.textContent = '⚠️ Name cannot be empty';
        // restore previous content
        if (nameTd && nameTd._prevNameHtml) nameTd.innerHTML = nameTd._prevNameHtml;
        return;
      }

      if (currentFolderDocs.includes(newName.toLowerCase())) {
        if (statusSpan) statusSpan.textContent = 'Name already exists';
        return;
      }

      // Replace input with new span in the name cell only
      const newSpan = restoreInput(newName);

      // If `file` is a server document (has an `id`), this is a metadata rename — update UI only
      const isServerDoc = file && typeof file === 'object' && !!file.id;
      if (isServerDoc) {
        if (statusSpan) statusSpan.textContent = '✅ Renamed';
        try { file.name = newName; } catch (e) { }
        // Optionally call rename API here
        return;
      }

      // Otherwise it's a File from upload; proceed to upload with new name
      if (statusSpan) statusSpan.textContent = '⏫ Uploading...';
      try {
        const renamedFile = new File([file], newName, { type: file.type });
        // Pass renamed documentName so upload uses the new name
        await uploadDocumentToDMS(folderId, renamedFile, fileDiv, 1, 'server', { documentName: newName });
      } catch (err) {
        console.error('Rename upload failed', err);
      }
    };

    input.addEventListener('blur', saveRename);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') saveRename();
      if (e.key === 'Escape') {
        // cancel and restore
        if (nameTd && nameTd._prevNameHtml) nameTd.innerHTML = nameTd._prevNameHtml;
        else if (input.parentElement) input.parentElement.replaceChild(nameSpan, input);
      }
    });
  });

  // If requested, open the inline editor immediately (simulate double-click)
  if (openNow) {
    try {
      nameSpan.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    } catch (e) {
      console.warn('Auto-open inline rename failed', e);
    }
  }
}


async function uploadDocumentToDMS(folderId, file, uiElement, attempt = 1, selectedStorage = 'server', fileMeta = {}) {
  const token = localStorage.getItem('session.dmsToken');
  const apiUrl = `${DMS_BASE}/Document/uploadSave`;
  const UPLOAD_SAVE_TIMEOUT_MS = 0;
  const companyId = localStorage.getItem('session.selectedCompanyId');
  const userData = JSON.parse(localStorage.getItem('userData'));
  const clientId = userData?.userDetails?.ClientId || userData?.clientId || 'CL000001';
  const categoryId = folderId;
  const statusEl = uiElement.querySelector('.sync-status');

  const setStatus = (text, cls = '') => {
    statusEl.textContent = text;
    statusEl.className = `sync-status ${cls}`;
  };
  // Increment in-progress counter when starting first attempt
  if (attempt === 1) {
    uploadInProgressCount++;
  }
  try {
    setStatus(`⏫ Uploading... (Attempt ${attempt})`, 'uploading');


    const fileName = file.name;
    const documentSize = file.size;
    const extension = fileName.substring(fileName.lastIndexOf('.') + 1) || '';

    // Build form data with metadata
    const formData = new FormData();
    formData.append('files', file);
    formData.append('accessType', 'Desktop');
    const resolvedName = fileMeta.documentName || fileName;
    formData.append('name', resolvedName);
    formData.append('url', resolvedName);
    formData.append('documentSize', documentSize);
    formData.append('extension', extension);
    formData.append('cloudSlug', selectedStorage === 'cloud' ? 'Google' : selectedStorage === 'azure' ? 'Blob' : selectedStorage === 'dropbox' ? 'Dropbox' : 'Server');
    formData.append('categoryId', categoryId);

    // Build documentMetaDatas in expected API format: [{ id:'', documentId:'', metatag: 'name1,name2' }]
    let metatagString = '';
    if (fileMeta) {
      if (fileMeta.tagNamesString && typeof fileMeta.tagNamesString === 'string') {
        metatagString = fileMeta.tagNamesString;
      } else if (fileMeta.tagNames && Array.isArray(fileMeta.tagNames)) {
        metatagString = fileMeta.tagNames.join(',');
      } else if (fileMeta.tags && Array.isArray(fileMeta.tags)) {
        // Fallback: join whatever is present (ids or names)
        metatagString = fileMeta.tags.join(',');
      }
    }
    const metaPayload = [{ id: '', documentId: '', metatag: metatagString }];
    formData.append('documentMetaDatas', JSON.stringify(metaPayload));

    formData.append('documentType', 'Desktop Sync');
    formData.append('doc_Type', fileMeta.documentType || 'Non-Confidential');
    formData.append('companyId', companyId);
    formData.append('clientId', clientId);
    formData.append('isPersonal', false);
    formData.append('folderId', folderId);
    formData.append('description', fileMeta.description || '');

    const { data } = await axios.post(apiUrl, formData, {
      headers: {
        Authorization: token,
        'Content-Type': 'multipart/form-data'
      },
      timeout: UPLOAD_SAVE_TIMEOUT_MS,
      onUploadProgress: (e) => {
        const percent = Math.round((e.loaded * 100) / e.total);
        setStatus(`⏫ ${percent}%`, 'uploading');
      },
    });

    // Avoid applying layout classes intended for DIVs onto table rows.
    if (uiElement && uiElement.tagName && uiElement.tagName.toLowerCase() === 'tr') {
      uiElement.classList.remove('uploading-file');
      uiElement.classList.remove('uploading-row');
      uiElement.classList.add('synced-row');
      const statusEl2 = uiElement.querySelector('.sync-status');
      if (statusEl2) {
        statusEl2.textContent = '✅ Uploaded';
        statusEl2.className = 'sync-status success';
      }
    } else {
      uiElement.className = 'document-item synced';
    }

    // Refresh the table to reflect the new file when upload succeeds
    try {
      if (currentFolder && currentFolder.id) {
        await showFolderDocuments(currentFolder, 1);
      }
    } catch (refreshErr) {
      console.warn('Post-upload refresh failed:', refreshErr);
    }

    // Files Only batch toast progress
    filesOnlyToastMarkFileFinished(true);

    // Check if all uploads are complete
    uploadInProgressCount--;
    if (uploadInProgressCount === 0 && totalUploadCount > 0) {
      // Notify modal that all uploads are done
      if (window.AddDocumentModal && typeof window.AddDocumentModal.onUploadComplete === 'function') {
        window.AddDocumentModal.onUploadComplete(true);
      }
      totalUploadCount = 0;
    }

  } catch (err) {

    if (attempt < 3 && !isNameConflict(err)) {
      setStatus(`🔁 Retrying... (${attempt + 1}/3)`, 'retrying');
      await new Promise((r) => setTimeout(r, 3000));
      return uploadDocumentToDMS(folderId, file, uiElement, attempt + 1, selectedStorage, fileMeta);
    }

    if (uiElement && uiElement.tagName && uiElement.tagName.toLowerCase() === 'tr') {
      uiElement.classList.remove('uploading-file');
      uiElement.classList.remove('uploading-row');
      uiElement.classList.add('failed-row');
      const statusEl2 = uiElement.querySelector('.sync-status');
      if (statusEl2) {
        statusEl2.textContent = '❌ Upload failed';
        statusEl2.className = 'sync-status error';
      }
    } else {
      uiElement.className = 'document-item failed';
    }
    // setStatus('❌ Upload failed', 'error');
    // Decrement counter on final failure (after all retries exhausted)
    uploadInProgressCount--;

    // Files Only batch toast progress
    filesOnlyToastMarkFileFinished(false);
    if (uploadInProgressCount === 0 && totalUploadCount > 0) {
      if (window.AddDocumentModal && typeof window.AddDocumentModal.onUploadComplete === 'function') {
        window.AddDocumentModal.onUploadComplete(true);
      }
      totalUploadCount = 0;
    }

    addRetryAndRenameOptions(folderId, file, uiElement);
  }
}


function isNameConflict(err) {
  const msg = err?.response?.data?.message?.toLowerCase() || err.message.toLowerCase();
  return msg.includes('duplicate') || msg.includes('exists') || msg.includes('name');
}

function addRetryAndRenameOptions(folderId, file, uiElement) {

  const oldControls = uiElement.querySelector('.retry-controls');
  if (oldControls) oldControls.remove();

  const controls = document.createElement('div');
  controls.className = 'retry-controls';

  const retryBtn = document.createElement('button');
  retryBtn.className = 'retry-btn';
  retryBtn.textContent = 'Retry';
  retryBtn.onclick = async () => {
    retryBtn.disabled = true;
    // retryBtn.textContent = 'Retrying...';
    await uploadDocumentToDMS(folderId, file, uiElement, 1, 'server', {});
    controls.remove();
  };

  // Requirement: remove Rename button
  controls.append(retryBtn);
  // If uiElement is a table row, append controls into its actions cell to avoid invalid DOM
  if (uiElement && uiElement.tagName && uiElement.tagName.toLowerCase() === 'tr') {
    const actionsCell = uiElement.querySelector('.doc-actions');
    if (actionsCell) actionsCell.appendChild(controls);
    else {
      // fallback: append to last cell
      const tds = uiElement.querySelectorAll('td');
      if (tds && tds.length) tds[tds.length - 1].appendChild(controls);
      else uiElement.appendChild(controls);
    }
  } else {
    uiElement.appendChild(controls);
  }
}


function setStatusInline(uiElement, text, cls) {
  const statusEl = uiElement.querySelector('.sync-status');
  if (statusEl) {
    statusEl.textContent = text;
    statusEl.className = `sync-status ${cls}`;
  }
}



/* -------------------------------------------------------------------------- */
/*                                🔹 LOGOUT                                   */
/* -------------------------------------------------------------------------- */

logoutBtn?.addEventListener('click', () => {
  performLogout();
});

function performLogout() {
  (async () => {
    try {
      let confirmMessage = 'Are you sure you want to logout?';

      try {
        const outlookInfo = (window.electronAPI && typeof window.electronAPI.getOutlookMode === 'function')
          ? await window.electronAPI.getOutlookMode()
          : null;
        const isOutlookMode = !!(window.outlookMode || document.body.classList.contains('outlook-mode') || outlookInfo?.isOutlookMode);
        const attachedCount = Number(outlookInfo?.attachedCount || 0);

        if (isOutlookMode && attachedCount > 0) {
          const fileLabel = attachedCount === 1 ? 'file' : 'files';
          confirmMessage = `You have ${attachedCount} selected ${fileLabel} for Outlook attachment. Logging out will clear them, cancel Outlook mode, and return you to normal login. Continue?`;
        } else if (isOutlookMode) {
          confirmMessage = 'Logging out will cancel Outlook mode and return you to normal login. Continue?';
        }
      } catch (_) { }

      if (!confirm(confirmMessage)) return;

      // Ensure any stuck overlay doesn't block the logout flow
      try { hideLoader(); } catch (_) { }

      // Clear local storage to prevent stale company/folder context after logout
      try {
        localStorage.removeItem('session.selectedCompanyName');
        localStorage.removeItem('session.selectedCompanyId');
        localStorage.removeItem('currentDocumentId');
        localStorage.removeItem('currentDocumentVersion');
        localStorage.removeItem(FETCHED_CHILDREN_STORAGE_KEY);
      } catch (err) {
        console.warn('⚠️ Failed to clear localStorage:', err.message);
      }

      // Prefer invoke() so we can await and handle failure
      showLoader(15000);
      const res = await ipcRenderer.invoke('logout-perform');
      if (res && res.success === false) {
        console.warn('⚠️ logout-perform reported failure:', res.error);
        ipcRenderer.send('logout');
      }
    } catch (err) {
      console.warn('⚠️ logout-perform invoke failed, falling back to send:', err?.message || err);
      ipcRenderer.send('logout');

      // Last-resort: if IPC is broken, navigate to login page directly
      setTimeout(() => {
        try {
          if (window.location && window.location.pathname && window.location.pathname.includes('explorer')) {
            window.location.href = '../login/login.html';
          }
        } catch (_) { }
      }, 1500);
    }
  })();
}


// check point
ipcRenderer.on('sync-refresh', async () => {
  try {
    await loadSession();
    try {
      const info = await getUserInfoCached({ force: true });
      applyUserInfoToHeader(info);
    } catch (_) { }
    await loadCompanies();
  } catch (err) {
    console.error('❌ Refresh after sync failed:', err);
  }
});
/* -------------------------------------------------------------------------- */
/*                                🔹 INIT APP                                 */
/* -------------------------------------------------------------------------- */

async function initExplorerApp() {
  initializeOfflineDetection();

  // Runtime Outlook invoke (from a second app launch) should switch the
  // existing explorer session into attach mode.
  try {
    if (!window.__outlookInvokeListenerBound && window.electronAPI && typeof window.electronAPI.onOutlookInvoke === 'function') {
      window.__outlookInvokeListenerBound = true;
      window.electronAPI.onOutlookInvoke(async (payload) => {
        const wasOutlookMode = !!window.outlookMode || document.body.classList.contains('outlook-mode');
        window.outlookMode = !!(payload && payload.isOutlookMode);
        window.outlookEmailSubject = (payload && payload.emailSubject) || '';

        if (window.outlookMode) {
          document.body.classList.add('outlook-mode');
          _injectOutlookModeBanner();

          // Existing grid HTML/events were rendered without Attach actions.
          // Requery only the current folder grid so we keep app state intact.
          if (!wasOutlookMode) {
            try {
              await refreshCurrentSelectedFolderTable();
            } catch (_) { }
          }
        } else {
          document.body.classList.remove('outlook-mode');
          try {
            const banner = document.getElementById('outlookModeBanner');
            if (banner && banner.parentNode) banner.parentNode.removeChild(banner);
          } catch (_) { }

          // Remove attach-only controls from current grid when exiting mode.
          if (wasOutlookMode) {
            try {
              await refreshCurrentSelectedFolderTable();
            } catch (_) { }
          }
        }
      });
    }
  } catch (_) { }

  // ── Outlook Attach Mode detection ─────────────────────────────────────
  window.outlookMode = false;
  window.outlookEmailSubject = '';
  // Check if this window was opened as an Outlook popup (URL param set by main process)
  try {
    const _urlParams = new URLSearchParams(window.location.search);
    if (_urlParams.get('outlookPopup') === '1') {
      window.outlookMode = true;
      const _rawSubject = _urlParams.get('outlookEmailSubject');
      window.outlookEmailSubject = _rawSubject ? decodeURIComponent(_rawSubject) : '';
    }
  } catch (_) { }
  // Fallback: check IPC (startup --outlook-invoke global mode)
  if (!window.outlookMode) {
    try {
      if (window.electronAPI && typeof window.electronAPI.getOutlookMode === 'function') {
        const outlookInfo = await window.electronAPI.getOutlookMode();
        window.outlookMode = !!(outlookInfo && outlookInfo.isOutlookMode);
        window.outlookEmailSubject = (outlookInfo && outlookInfo.emailSubject) || '';
      }
    } catch (_) { }
  }

  if (window.outlookMode) {
    document.body.classList.add('outlook-mode');
    // Inject Outlook Attach Mode banner into the page
    _injectOutlookModeBanner();
  }
  // ─────────────────────────────────────────────────────────────

  try {
    await loadSession();
    // Populate profile avatar as early as possible.
    try {
      const info = await getUserInfoCached();
      applyUserInfoToHeader(info);
    } catch (_) { }
    await loadCompanies();
    await checkOisSyncPermissions();
  } catch (err) {
    console.error('❌ App initialization failed:', err);
  }
}

/* -------------------------------------------------------------------------- */
/*               🔹 OUTLOOK ATTACH MODE — BANNER + HANDLER                   */
/* -------------------------------------------------------------------------- */

/** Inject a fixed banner at the top of the body when in Outlook attach mode. */
function _injectOutlookModeBanner() {
  const existingBanner = document.getElementById('outlookModeBanner');
  if (existingBanner) {
    const existingSubject = existingBanner.querySelector('.outlook-banner-subject');
    const nextSubject = window.outlookEmailSubject
      ? `Email: ${window.outlookEmailSubject}`
      : '';

    if (nextSubject) {
      if (existingSubject) {
        existingSubject.innerHTML = `Email: <em>${escapeHtml(window.outlookEmailSubject)}</em>`;
      } else {
        const left = existingBanner.querySelector('.outlook-banner-left');
        if (left) {
          const span = document.createElement('span');
          span.className = 'outlook-banner-subject';
          span.innerHTML = `Email: <em>${escapeHtml(window.outlookEmailSubject)}</em>`;
          left.appendChild(span);
        }
      }
    } else if (existingSubject) {
      existingSubject.remove();
    }

    return;
  }

  const banner = document.createElement('div');
  banner.id = 'outlookModeBanner';
  banner.className = 'outlook-mode-banner';

  const subjectText = window.outlookEmailSubject
    ? `<span class="outlook-banner-subject">Email: <em>${escapeHtml(window.outlookEmailSubject)}</em></span>`
    : '';

  banner.innerHTML = `
    <div class="outlook-banner-left">
      <svg class="outlook-banner-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/>
      </svg>
      <span class="outlook-banner-text"><strong>Outlook Attach Mode</strong> — Browse folders and click <strong>Attach</strong> on any document.</span>
      ${subjectText}
    </div>
    <div class="outlook-banner-actions">
      <button id="outlookDoneBtn" class="outlook-done-btn" title="Finalise and close this window">
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
        Done &amp; Close
      </button>
    </div>`;

  // Insert before the first child of body (above the header)
  document.body.insertBefore(banner, document.body.firstChild);

  // ── Wire Done & Close button ─────────────────────────────────────────────
  const doneBtn = document.getElementById('outlookDoneBtn');
  if (doneBtn) {
    doneBtn.addEventListener('click', async () => {
      doneBtn.disabled = true;
      doneBtn.textContent = 'Closing...';
      try {
        if (window.electronAPI && typeof window.electronAPI.outlookDone === 'function') {
          const res = await window.electronAPI.outlookDone();
          if (!res || res.success !== true) {
            throw new Error((res && res.error) ? res.error : 'Failed to finalize Outlook attachment session');
          }
          // For popup windows the main process closes the window after a short delay;
          // nothing more to do here. For legacy (startup) mode the banner stays hidden.
        }
      } catch (err) {
        console.error('[Outlook] outlookDone failed:', err);
        doneBtn.disabled = false;
        doneBtn.innerHTML = `
          <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
          Done &amp; Close`;
        try {
          showOfflineNotification('Outlook Attach Error', err && err.message ? err.message : 'Unable to finish attachment flow', 'warning', { duration: 5000 });
        } catch (_) { }
      }
    });
  }
}

/** Update the queued-file count shown in the banner (if a counter span exists). */
function _updateOutlookBannerCount() {
  // Intentionally lightweight – just refreshes IPC-based count if needed in future.
}

/**
 * Called when the user clicks the Attach button on a Kendo grid row.
 * Downloads the file to a temp folder via the main process and queues it.
 */
async function handleOutlookAttach(doc) {
  if (!doc) return;
  const docId   = String(doc.id || '');
  const fileName = getDocumentFileName(doc) || 'document';
  const token   = localStorage.getItem('session.dmsToken');
  const downloadUrl = `${DMS_BASE}/document/${docId}/download?isVersion=false`;

  // Locate the attach button to give visual feedback
  const btn = document.querySelector(`.action-attach-btn[data-doc-id="${docId}"]`);
  if (btn) {
    btn.disabled = true;
    btn.setAttribute('title', 'Attaching…');
    btn.style.opacity = '0.6';
  }

  try {
    const result = await window.electronAPI.attachDocumentToOutlook({ docId, fileName, downloadUrl, token });

    if (result && result.success) {
      // Show green checkmark feedback
      if (btn) {
        btn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
        btn.style.color = '#27ae60';
        btn.style.opacity = '1';
        btn.setAttribute('title', 'Attached ✓');
        // Keep disabled so user can't double-attach
      }
      try {
        showOfflineNotification('Queued for Attachment', `"${fileName}" will be attached to the email.`, 'success', { variant: 'attachment' });
      } catch (_) { }
    } else {
      const errMsg = (result && result.error) ? result.error : 'Unknown error';
      if (btn) {
        btn.disabled = false;
        btn.style.opacity = '1';
        btn.setAttribute('title', 'Attach to Outlook email');
      }
      try {
        showOfflineNotification('Attach Failed', errMsg, 'warning');
      } catch (_) { alert('Attach failed: ' + errMsg); }
    }
  } catch (err) {
    console.error('[Outlook] handleOutlookAttach error:', err);
    if (btn) {
      btn.disabled = false;
      btn.style.opacity = '1';
      btn.setAttribute('title', 'Attach to Outlook email');
    }
    try {
      showOfflineNotification('Attach Error', err.message || 'Unknown error', 'warning');
    } catch (_) { alert('Attach error: ' + (err.message || err)); }
  }
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', initExplorerApp, { once: true });
} else {
  initExplorerApp();
}


// Helper: create a browser File from a local path (reads file into memory)
function fileFromPath(filePath) {
  try {
    const buffer = fs.readFileSync(filePath);
    const name = require('path').basename(filePath);
    const type = 'application/octet-stream';
    try {
      return new File([buffer], name, { type });
    } catch (e) {
      const blob = new Blob([buffer], { type });
      blob.name = name;
      return blob;
    }
  } catch (err) {
    console.error('Failed to read clipboard file path:', filePath, err);
    return null;
  }
}

// Expand dropped/pasted folders into contained files (recursive).
// This preserves existing behavior for normal file drops/pastes.
function isDirectoryPath(p) {
  try {
    return !!p && fs.existsSync(p) && fs.lstatSync(p).isDirectory();
  } catch (_) {
    return false;
  }
}

async function collectFilePathsRecursively(rootDir) {
  const results = [];
  const stack = [rootDir];

  while (stack.length) {
    const currentDir = stack.pop();
    let dirents = null;
    try {
      if (fs.promises && typeof fs.promises.readdir === 'function') {
        dirents = await fs.promises.readdir(currentDir, { withFileTypes: true });
      }
    } catch (_) {
      dirents = null;
    }

    if (Array.isArray(dirents)) {
      for (const d of dirents) {
        const fullPath = path.join(currentDir, d.name);
        if (d.isDirectory()) {
          stack.push(fullPath);
        } else if (d.isFile()) {
          results.push(fullPath);
        }
      }
      continue;
    }

    // Fallback: synchronous directory walk
    let names = [];
    try {
      names = fs.readdirSync(currentDir);
    } catch (_) {
      names = [];
    }
    for (const name of names) {
      const fullPath = path.join(currentDir, name);
      try {
        const st = fs.lstatSync(fullPath);
        if (st.isDirectory()) {
          stack.push(fullPath);
        } else if (st.isFile()) {
          results.push(fullPath);
        }
      } catch (_) {
        // skip unreadable entries
      }
    }
  }

  return results;
}

async function expandFileLikesToFiles(fileLikes) {
  const out = [];
  const list = Array.isArray(fileLikes) ? fileLikes : [];

  for (const f of list) {
    const possiblePath = (f && typeof f.path === 'string') ? f.path : null;
    if (possiblePath && isDirectoryPath(possiblePath)) {
      const filePaths = await collectFilePathsRecursively(possiblePath);
      for (const fp of filePaths) {
        const fileObj = fileFromPath(fp);
        if (fileObj) out.push(fileObj);
      }
    } else {
      out.push(f);
    }
  }

  return out;
}

async function expandPathsToFiles(pathsArray) {
  const out = [];
  const pathsList = Array.isArray(pathsArray) ? pathsArray : [];

  for (const p of pathsList) {
    if (!p || typeof p !== 'string') continue;
    if (isDirectoryPath(p)) {
      const filePaths = await collectFilePathsRecursively(p);
      for (const fp of filePaths) {
        const fileObj = fileFromPath(fp);
        if (fileObj) out.push(fileObj);
      }
    } else {
      const fileObj = fileFromPath(p);
      if (fileObj) out.push(fileObj);
    }
  }

  return out;
}

async function handlePastedFiles(filesArray) {
  // If folders were pasted/dropped as file-like entries, expand them into files.
  try {
    filesArray = await expandFileLikesToFiles(filesArray);
  } catch (e) {
    console.warn('Failed to expand pasted folders:', e);
  }

  if (!currentFolder?.id) {
    alert('⚠️ Select a folder before uploading.');
    return;
  }

  // Check upload permission before allowing paste
  let isAllowDocumentUpload = true;
  if (currentFolder && currentFolder.userFolderPermissions && Array.isArray(currentFolder.userFolderPermissions)) {
    const permissions = currentFolder.userFolderPermissions[0];
    if (permissions) {
      isAllowDocumentUpload = permissions.isAllowDocumentUpload !== false;
    }
  }

  if (!isAllowDocumentUpload) {
    alert('❌ You do not have permission to upload documents in this folder.');
    return;
  }

  if (currentFolderSpace <= 0) {
    alert('⚠️ Folder has no available space.');
    return;
  }

  const rejectedFiles = [];
  const validFiles = [];

  for (const f of filesArray) {
    const name = f.name || (f.path && require('path').basename(f.path)) || '';
    if (!name) continue;
    if (!isFileExtensionAllowed(name)) {
      rejectedFiles.push(name);
    } else {
      validFiles.push(f);
    }
  }

  if (rejectedFiles.length > 0) {
    alert(`⚠️ The following files were rejected (restricted file type):\n\n${rejectedFiles.join('\n')}\n\nRestricted extensions:\n${getRestrictedExtensionsText()}`);
  }

  if (validFiles.length === 0) return;

  // If the Add Document modal is available, open it and show these pasted files instead of uploading directly
  try {
    const modal = window.AddDocumentModal;
    if (modal && typeof modal.openAddDocumentModal === 'function') {
      modal.openAddDocumentModal(currentFolder, currentFolderSpace, oisSyncPermission);

      // Load files into modal via its own selection handler (updates header counts too)
      if (typeof modal.loadExternalFiles === 'function') {
        modal.loadExternalFiles(validFiles, { replace: true });
      }

      return;
    }
  } catch (err) {
    console.warn('Failed to open Add Document modal for pasted files:', err);
  }

  pendingUploadFiles = validFiles;

  for (const file of validFiles) {
    const table = getDocumentsGridTable();
    if (table) {
      let tbody = table.querySelector('tbody');
      if (!tbody) {
        tbody = document.createElement('tbody');
        table.appendChild(tbody);
      }

      const tr = document.createElement('tr');
      tr.className = 'document-item-row';
      tr.dataset.categoryId = currentFolder?.id || '';

      appendKendoUploadLeadingCells(tr, { withCheckbox: true, disabled: true });

      // Name cell (icon + name)
      const nameTd = document.createElement('td');
      nameTd.style.padding = '10px';
      const nameWrapper = document.createElement('div');
      nameWrapper.style.display = 'flex';
      nameWrapper.style.alignItems = 'center';
      nameWrapper.style.gap = '8px';

      const nameSpan = document.createElement('span');
      nameSpan.className = 'doc-name';
      nameSpan.textContent = file.name || (file.path && require('path').basename(file.path)) || 'Unnamed';
      nameSpan.title = nameSpan.textContent;
      nameSpan.style.cursor = 'default';

      nameWrapper.appendChild(nameSpan);
      nameTd.appendChild(nameWrapper);
      tr.appendChild(nameTd);

      // CreatedDate cell (placeholder)
      const nowText = formatDateTime(new Date());
      const dateTd = document.createElement('td');
      dateTd.style.padding = '10px';
      dateTd.textContent = nowText;
      dateTd.title = nowText;
      tr.appendChild(dateTd);

      // CreatedBy cell (placeholder)
      const byTd = document.createElement('td');
      byTd.style.padding = '10px';
      byTd.textContent = '';
      tr.appendChild(byTd);

      const modifiedDateTd = document.createElement('td');
      modifiedDateTd.style.padding = '10px';
      modifiedDateTd.textContent = nowText;
      modifiedDateTd.title = nowText;
      tr.appendChild(modifiedDateTd);

      const modifiedByTd = document.createElement('td');
      modifiedByTd.style.padding = '10px';
      modifiedByTd.textContent = '';
      tr.appendChild(modifiedByTd);

      // Status cell lives inside actions so the placeholder row matches grid columns
      const statusSpan = document.createElement('span');
      statusSpan.className = 'sync-status kendo-row-status';
      statusSpan.style.display = 'inline-block';
      statusSpan.textContent = '⏫ Preparing...';

      // Actions cell
      const actionsTd = document.createElement('td');
      actionsTd.style.padding = '10px';
      actionsTd.className = 'doc-actions';
      actionsTd.appendChild(statusSpan);
      tr.appendChild(actionsTd);

      if (tbody.firstChild) tbody.insertBefore(tr, tbody.firstChild);
      else tbody.appendChild(tr);

      const fileNameLower = (file.name || '').toLowerCase();
      if (currentFolderDocs.includes(fileNameLower)) {
        enableInlineRename(tr, file, currentFolder.id, true);
      } else {
        try {
          await uploadDocumentToDMS(currentFolder.id, file, tr, 1, 'server', {});
        } catch (err) {
          console.warn('Paste upload failed for', file.name, err);
        }
      }

    } else {
      const uiElement = document.createElement('div');
      uiElement.className = 'paste-upload-item';
      const statusSpan = document.createElement('span');
      statusSpan.className = 'sync-status';
      statusSpan.textContent = '⏫ Preparing...';
      uiElement.appendChild(statusSpan);
      documentsContainer.prepend(uiElement);

      try {
        const isDuplicate = currentFolderDocs.includes((file.name || '').toLowerCase());
        if (isDuplicate) {
          enableInlineRename(uiElement, file, currentFolder.id, true);
        } else {
          await uploadDocumentToDMS(currentFolder.id, file, uiElement, 1, 'server', {});
        }
      } catch (err) {
        console.warn('Paste upload failed (fallback) for', file.name, err);
      }
    }
  }
}

// Convert clipboard text that might contain file paths (file:// or plain paths) into paths array
function parsePathsFromClipboardText(txt) {
  if (!txt) return [];
  const lines = txt.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const paths = lines.map(l => {
    if (l.startsWith('file:///')) {
      try {
        const url = new URL(l);
        return url.pathname.replace(/^\//, '');
      } catch (e) {
        return l.replace('file://', '');
      }
    }
    return l;
  }).filter(p => fs.existsSync(p));
  return paths;
}

function shouldIgnoreDropZonePasteTarget(target) {
  if (!target || typeof target.closest !== 'function') return false;

  const editableHost = target.closest('input, textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]');
  if (!editableHost) return false;

  if (editableHost.isContentEditable) return true;

  const tagName = String(editableHost.tagName || '').toLowerCase();
  if (tagName === 'textarea') return true;

  if (tagName === 'input') {
    const inputType = String(editableHost.type || 'text').toLowerCase();
    return !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color'].includes(inputType);
  }

  return false;
}

// Paste listener
dropZone.addEventListener('paste', async (e) => {
  try {
    if (shouldIgnoreDropZonePasteTarget(e.target)) return;

    e.preventDefault();

    // 1) If clipboardData has files (best-case)
    const clipboardFiles = (e.clipboardData && e.clipboardData.files && e.clipboardData.files.length)
      ? Array.from(e.clipboardData.files)
      : [];

    if (clipboardFiles.length) {
      await handlePastedFiles(clipboardFiles);
      return;
    }

    // 2) Try async navigator.clipboard (if available) for ClipboardItems
    if (navigator.clipboard && navigator.clipboard.read) {
      try {
        const items = await navigator.clipboard.read();
        const filesFromItems = [];
        for (const item of items) {
          for (const type of item.types) {
            if (type.startsWith('image/') || type === 'application/octet-stream' || type === 'text/plain') {
              try {
                const blob = await item.getType(type);
                // blob may not have a name; give a fallback
                const name = blob.name || (`pasted-${Date.now()}`);
                const file = new File([blob], name, { type: blob.type || 'application/octet-stream' });
                filesFromItems.push(file);
              } catch (inner) {
                // ignore type if can't read
              }
            }
          }
        }
        if (filesFromItems.length) {
          await handlePastedFiles(filesFromItems);
          return;
        }
      } catch (navErr) {
        // ignore navigator.clipboard read errors
      }
    }

    // 3) Fallback: use Electron clipboard to read text and parse file paths
    try {
      // Windows Explorer copy often surfaces as text/uri-list (file:///...)
      const text = clipboard.readText() || clipboard.read('text/uri-list') || '';
      const paths = parsePathsFromClipboardText(text);
      if (paths.length) {
        const fileObjs = await expandPathsToFiles(paths);
        if (fileObjs.length) {
          await handlePastedFiles(fileObjs);
          return;
        }
      }
    } catch (clipErr) {
      console.warn('Electron clipboard fallback failed', clipErr);
    }

    // 4) If all else fails, inform user
    alert('No files found on clipboard. Try copying files (Ctrl+C) from File Explorer, then paste here (Ctrl+V).');
  } catch (err) {
    console.error('Paste handler error:', err);
  }
});


/**
 * Expands the folder tree and selects the specified folder
 * @param {string} folderId - The ID of the folder to select
 * @returns {Promise} - Resolves when folder is fully expanded and selected
 */
window.expandAndSelectFolder = function (folderId) {
  return new Promise(async (resolve) => {
    try {
      if (!folderId) {
        resolve(false);
        return;
      }

      const id = String(folderId);

      // If the folder isn't yet in the DOM (lazy loading), try to restore expansions first.
      // This helps after refreshFolderTree() where only root level is initially loaded.
      for (let attempt = 0; attempt < 6; attempt++) {
        const folderNameElement = document.querySelector(`.folder-name[data-folder-id="${CSS.escape(id)}"]`);
        if (folderNameElement) {
          const folderLabel = folderNameElement.closest('.folder-label');

          document.querySelectorAll('.folder-label').forEach(label => label.classList.remove('selected'));
          if (folderLabel) {
            folderLabel.classList.add('selected');
            try { folderLabel.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (_) { }
            if (folderLabel.style.cursor === 'pointer') {
              setTimeout(() => {
                try { folderLabel.click(); } catch (_) { }
              }, 50);
            }
            resolve(true);
            return;
          }
          break;
        }

        // eslint-disable-next-line no-await-in-loop
        await restoreExpandedFoldersFromState({ maxPasses: 10 });
        // eslint-disable-next-line no-await-in-loop
        await waitMs(120);
      }

      console.warn(`Folder with ID ${id} not found in the tree`);
      resolve(false);
    } catch (e) {
      console.warn('expandAndSelectFolder failed:', e);
      resolve(false);
    }
  });
};

/**
 * Highlights a document in the documents grid
 * @param {string} documentId - The ID of the document to highlight
 */
function clearDocumentRowHighlights(exceptRow = null) {
  document.querySelectorAll('tr.document-item-row.highlighted-document, tr.document-item-row.search-highlight').forEach(row => {
    if (row !== exceptRow) {
      row.classList.remove('highlighted-document', 'search-highlight', 'initial-highlight');
    }
  });
}

window.highlightDocumentInGrid = function (documentId) {
  if (!documentId) {
    console.warn('No document ID provided');
    return;
  }

  // Find and highlight the target row
  const documentRow = document.querySelector(`tr[data-doc-id="${documentId}"]`);
  if (documentRow) {
    clearDocumentRowHighlights(documentRow);
    documentRow.classList.add('highlighted-document', 'search-highlight', 'initial-highlight');
    documentRow.scrollIntoView({
      behavior: 'smooth',
      block: 'nearest'
    });

    // Remove the initial highlight animation class after it completes
    setTimeout(() => {
      documentRow.classList.remove('initial-highlight');
    }, 2000);
  } else {
    console.warn(`Document with ID ${documentId} not found in the grid`);
  }
};

// Add click handler to highlight clicked row
document.addEventListener('click', (e) => {
  const clickedRow = e.target.closest('tr.document-item-row');
  if (clickedRow) {
    const docId = clickedRow.getAttribute('data-doc-id');
    if (docId) {
      clearDocumentRowHighlights(clickedRow);
      clickedRow.classList.add('highlighted-document', 'search-highlight');
    }
  }
});


/* ===== SIMPLE DOCUMENT NAVIGATION ===== */
async function findAndHighlightDocument(docId, docName, folderData) {
  try {
    // Check if folderData is just an ID or full object
    let folderObject;
    if (typeof folderData === 'string') {
      // It's just a folderId string
      folderObject = {
        id: folderData,
        name: 'Unknown Folder'
      };
    } else {
      // It's already a folder object
      folderObject = folderData;
    }
    // Use your existing logic but pass folderObject instead of folderData.id
    if (currentFolder && currentFolder.id === folderObject.id) {
      const docElement = document.querySelector(`[data-doc-id="${docId}"]`);
      if (docElement) {
        setTimeout(() => {
          highlightDocument(docId);
        }, 500);
        return true;
      }
    }

    // Call loadFolderWithDocumentSearch with full folder object
    await loadFolderWithDocumentSearch(folderObject, docName, docId);
    return true;

  } catch (error) {
    console.error('Document navigation error:', error);
    return false;
  }
}

async function loadFolderWithDocumentSearch(folderObject, docName, docId) {
  showLoader();

  try {
    const token = localStorage.getItem('session.dmsToken');
    const companyId = localStorage.getItem('session.selectedCompanyId');
    const userData = JSON.parse(localStorage.getItem('userData'));
    const clientId = userData?.userDetails?.ClientId || userData?.clientId || 'CL000001';
    const coreAppId = localStorage.getItem('session.dmsAppId');
    const folderId = folderObject.id;
    // STEP 1: Search for the document to get its exact data
    const searchUrl = `${DMS_BASE}/DocumentLibraries`;
    const searchParams = new URLSearchParams({
      Fields: '',
      OrderBy: 'CreatedDate desc',
      CreateDateString: '',
      PageSize: 1, // Get just this one document
      Skip: 0,
      SearchQuery: '',
      categoryId: folderId,
      name: docName, // ← CRITICAL: Search by document name
      metaTags: '',
      id: '',
      Phase: 'MyFolders',
      documentType: '',
      companyId: companyId,
      clientId: clientId,
      extension: '',
      coreApplicationId: coreAppId
    });

    const searchResponse = await axios.get(`${searchUrl}?${searchParams.toString()}`, {
      headers: { Authorization: token }
    });

    const foundDoc = searchResponse.data?.data?.[0] || searchResponse.data?.[0];

    if (foundDoc) {
      // STEP 2: Load ALL documents in folder to find position
      const allParams = new URLSearchParams({
        Fields: '',
        OrderBy: 'CreatedDate desc',
        CreateDateString: '',
        PageSize: 1000, // Get many to find position
        Skip: 0,
        SearchQuery: '',
        categoryId: folderId,
        name: '', // Empty to get all
        metaTags: '',
        id: '',
        Phase: 'MyFolders',
        documentType: '',
        companyId: companyId,
        clientId: clientId,
        extension: '',
        coreApplicationId: coreAppId
      });

      const allResponse = await axios.get(`${searchUrl}?${allParams.toString()}`, {
        headers: { Authorization: token }
      });

      const allDocs = allResponse.data?.data || allResponse.data || [];

      // Find position of our document
      const position = allDocs.findIndex(doc => String(doc.id) === String(docId));

      if (position !== -1) {
        // Calculate which page (10 documents per page)
        const pageSize = 10;
        const targetPage = Math.floor(position / pageSize) + 1;
        // STEP 3: Load the correct page
        await showFolderDocuments(folderObject, targetPage);

        // STEP 4: Highlight after loading
        setTimeout(() => {
          highlightDocument(docId);
        }, 500);

      } else {
        // Document not found in all docs, just show first page
        console.warn('Document not found in all documents list');
        await showFolderDocuments(folderObject, targetPage);
      }
    } else {
      // Document not found by search, show first page
      console.warn('Document not found by search');
      await showFolderDocuments(folderObject, targetPage);
    }

  } catch (error) {
    console.error('Error in document search:', error);
    // Fallback to normal folder view
    await showFolderDocuments(folderObject, targetPage);
  } finally {
    hideLoader();
  }
}

function highlightDocument(docId) {
  const docElement = document.querySelector(`[data-doc-id="${docId}"]`);
  if (docElement) {
    clearDocumentRowHighlights(docElement);
    docElement.classList.add('search-highlight', 'highlighted-document', 'initial-highlight');

    // Scroll to it
    docElement.scrollIntoView({
      behavior: 'smooth',
      block: 'center'
    });

    setTimeout(() => {
      docElement.classList.remove('initial-highlight');
    }, 2000);

    return true;
  } else {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/*                        🔹 RESIZABLE TABLE COLUMNS                          */
/* -------------------------------------------------------------------------- */

function makeTableColumnsResizable(tableEl) {
  if (!tableEl) return;
  if (tableEl.__resizableInitialized) return;
  tableEl.__resizableInitialized = true;

  const allThs = Array.from(tableEl.querySelectorAll('thead th'));
  if (!allThs.length) return;

  allThs.forEach((th, colIndex) => {
    th.style.position = 'relative';
    th.style.userSelect = 'none';

    const handle = document.createElement('div');
    handle.className = 'col-resize-handle';
    handle.style.cssText = `
      position: absolute;
      right: 0;
      top: 0;
      bottom: 0;
      width: 6px;
      cursor: col-resize;
      z-index: 10;
      background: transparent;
    `;
    handle.addEventListener('mouseenter', () => {
      if (!handle._dragging) handle.classList.add('col-resize-hover');
    });
    handle.addEventListener('mouseleave', () => {
      if (!handle._dragging) handle.classList.remove('col-resize-hover');
    });

    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();

      handle._dragging = true;
      handle.classList.add('col-resize-active');
      handle.classList.remove('col-resize-hover');

      const startX = e.clientX;
      const startWidth = th.offsetWidth;

      const card = tableEl.closest('.documents-card');
      const headerTable = card ? card.querySelector('.documents-card-header table') : null;
      const bodyTable = card ? card.querySelector('.documents-card-body .documents-table') : null;

      const onMouseMove = (moveEvent) => {
        const newWidth = Math.max(60, startWidth + (moveEvent.clientX - startX));

        // Resize the dragged <th>
        th.style.width = newWidth + 'px';
        th.style.minWidth = newWidth + 'px';

        const isHeaderTable = tableEl === headerTable;
        const syncTable = isHeaderTable ? bodyTable : headerTable;

        if (syncTable) {
          let syncCells = Array.from(syncTable.querySelectorAll('thead th'));
          if (!syncCells.length) {
            const allRows = Array.from(syncTable.querySelectorAll('tbody tr'));
            allRows.forEach((row) => {
              const td = row.querySelectorAll('td')[colIndex];
              if (td) {
                td.style.width = newWidth + 'px';
                td.style.minWidth = newWidth + 'px';
              }
            });
            return;
          }
          const cell = syncCells[colIndex];
          if (cell) {
            cell.style.width = newWidth + 'px';
            cell.style.minWidth = newWidth + 'px';
          }
        }
      };

      const onMouseUp = () => {
        handle._dragging = false;
        handle.classList.remove('col-resize-active');
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
      };

      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', onMouseUp);
    });

    th.appendChild(handle);
  });
}

function initColumnResizeObserver() {
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1) continue;

        const tables = node.querySelectorAll ? [
          ...node.querySelectorAll('.documents-card-header table'),
          ...node.querySelectorAll('.documents-card-body .documents-table'),
        ] : [];

        if (node.classList && node.classList.contains('documents-table')) {
          tables.push(node);
        }

        tables.forEach((t) => makeTableColumnsResizable(t));
      }
    }
  });

  observer.observe(document.body, { childList: true, subtree: true });
}

// Boot
initColumnResizeObserver();

// Make function globally available for search.js
window.findAndHighlightDocument = findAndHighlightDocument;
window.highlightDocumentInGrid = highlightDocument;
window.findFolderById = findFolderById;

/* -------------------------------------------------------------------------- */
/*                    🔹 MIGRATION PROGRESS MANAGER (GLOBAL)                 */
/* -------------------------------------------------------------------------- */
window.MigrationProgressManager = {
  connection: null,
  activeProgressId: null,
  _inited: false,

  init() {
    if (this._inited) return;
    this._inited = true;

    const banner = document.getElementById('migrationTaskIndicator');
    const closeBtn = document.getElementById('closeMigrationStatus');
    const popup = document.getElementById('migrationStatusPopup');

    if (banner) {
      banner.style.cursor = 'pointer'; // Ensure pointer cursor for the banner
      banner.addEventListener('click', () => {
        if (popup) {
          popup.classList.remove('hidden');
        }
      });
    }

    if (closeBtn) {
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (popup) popup.classList.add('hidden');
      });
    }
  },

  async startTracking(progressId) {
    if (!progressId) return;
    this.activeProgressId = progressId;
    this.init(); // ensure listeners are on

    const banner = document.getElementById('migrationTaskIndicator');
    const bar = document.getElementById('migrationBannerBar');
    const headerPercent = document.getElementById('migrationBannerPercent');
    const mspBar = document.getElementById('mspProgressBar');
    const mspText = document.getElementById('mspStatusText');
    const mspPercent = document.getElementById('mspPercent');
    const popup = document.getElementById('migrationStatusPopup');

    if (banner) banner.classList.remove('hidden');
    if (bar) bar.style.width = '0%';
    if (headerPercent) headerPercent.textContent = '0%';
    if (mspBar) mspBar.style.width = '0%';
    if (mspText) mspText.textContent = "Processing...";
    if (mspPercent) mspPercent.textContent = '0%';
    
    // Auto-show popup when starting a new migration
    if (popup) popup.classList.remove('hidden');

    try {
      const signalR = require('@microsoft/signalr');
      let dmsBase = String(window.DMS_BASE || '').trim();
      if (!dmsBase) {
        dmsBase = localStorage.getItem('DMS_API_BASE_URL') || '';
      }
      dmsBase = dmsBase.replace(/\/+$/, '');
      if (/\/api$/i.test(dmsBase)) {
        dmsBase = dmsBase.replace(/\/api$/i, '');
      }
      const hubUrl = dmsBase.replace(/\/+$/, '') + '/hub/notifications';
      const token = localStorage.getItem('session.dmsToken') || localStorage.getItem('dmsToken');

      if (this.connection) {
        await this.connection.stop();
      }

      this.connection = new signalR.HubConnectionBuilder()
        .withUrl(hubUrl, {
          headers: { Authorization: token },
          transport: signalR.HttpTransportType.WebSockets | signalR.HttpTransportType.LongPolling
        })
        .withAutomaticReconnect()
        .build();

      await this.connection.start();
      console.log("✅ Background Migration Tracker connected for:", progressId);

      // Join group
      await this.connection.invoke("JoinGroup", progressId);

      this.connection.on("ReceiveProgress", (data) => {
        console.log("📩 Background Progress Update:", data);
        if (data && data.status === "Completed") {
          this.onComplete();
        } else if (data && data.status === "Error") {
          this.onError(data.message);
        } else if (data && data.percent !== undefined) {
          const p = Math.max(0, Math.min(100, Math.round(data.percent)));
          this.updateDetailedUI(p, data.message || "Processing", 
            data.processedFolders, data.totalFolders, 
            data.processedFiles, data.totalFiles);
        }
      });

    } catch (err) {
      console.error("❌ Migration Tracker Setup Failed:", err);
    }
  },

  updateDetailedUI(percent, message, pFolders, tFolders, pFiles, tFiles) {
    const bar = document.getElementById('migrationBannerBar');
    const headerPercent = document.getElementById('migrationBannerPercent');
    const mspBar = document.getElementById('mspProgressBar');
    const mspPercent = document.getElementById('mspPercent');
    const mspText = document.getElementById('mspStatusText');

    const p = percent + '%';
    if (bar) { bar.style.animation = 'none'; bar.style.width = p; }
    if (headerPercent) headerPercent.textContent = p;
    
    if (mspBar) { mspBar.style.animation = 'none'; mspBar.style.width = p; }
    if (mspPercent) mspPercent.textContent = p;
    
    if (mspText) {
      // Show Processing, Folders and Files count
      const foldTxt = (tFolders !== undefined) ? `<br>Folders: ${pFolders || 0}/${tFolders || 0}` : '';
      const fileTxt = (tFiles !== undefined) ? `<br>Files: ${pFiles || 0}/${tFiles || 0}` : '';
      mspText.innerHTML = `Processing${foldTxt}${fileTxt}`;
    }
  },

  onComplete() {
    const banner = document.getElementById('migrationTaskIndicator');
    const bar = document.getElementById('migrationBannerBar');
    const headerPercent = document.getElementById('migrationBannerPercent');
    const mspBar = document.getElementById('mspProgressBar');
    const text = banner?.querySelector('.migration-banner-text');
    const mspText = document.getElementById('mspStatusText');
    const mspPercent = document.getElementById('mspPercent');
    const popup = document.getElementById('migrationStatusPopup');

    console.log("🎉 Background Migration Completed!");

    // Show popup on completion as requested
    if (popup) popup.classList.remove('hidden');

    // Restore visual completion indicators
    if (bar) { bar.style.animation = 'none'; bar.style.width = '100%'; bar.style.background = '#4caf50'; }
    if (headerPercent) headerPercent.textContent = "100%";
    if (mspBar) { mspBar.style.width = '100%'; mspBar.style.background = '#4caf50'; }
    if (text) text.textContent = "Migration Completed!";
    if (mspText) mspText.textContent = "Migration Successful!";
    if (mspPercent) mspPercent.textContent = "100%";

    setTimeout(() => {
      if (banner) banner.classList.add('hidden');
      if (popup) popup.classList.add('hidden');
      if (this.connection) {
        this.connection.stop();
        this.connection = null;
      }
    }, 10000); 
  },

  onError(msg) {
    const banner = document.getElementById('migrationTaskIndicator');
    const bar = document.getElementById('migrationBannerBar');
    const mspBar = document.getElementById('mspProgressBar');
    const text = banner?.querySelector('.migration-banner-text');
    const mspText = document.getElementById('mspStatusText');
    const mspPercent = document.getElementById('mspPercent');
    const popup = document.getElementById('migrationStatusPopup');

    // Show popup on error
    if (popup) popup.classList.remove('hidden');

    if (bar) { bar.style.animation = 'none'; bar.style.width = '100%'; bar.style.background = '#f44336'; }
    if (mspBar) { mspBar.style.width = '100%'; mspBar.style.background = '#f44336'; }
    if (text) text.textContent = "Migration Failed!";
    if (mspText) mspText.textContent = "Error: " + (msg || "Failed");
    if (mspPercent) mspPercent.textContent = "Error";

    alert(`❌ Migration Error: ${msg || 'Unknown error'}`);

    setTimeout(() => {
      if (banner) banner.classList.add('hidden');
      if (popup) popup.classList.add('hidden');
      if (this.connection) {
        this.connection.stop();
        this.connection = null;
      }
    }, 15000);
  }
};

try { window.MigrationProgressManager.init(); } catch (_) { }