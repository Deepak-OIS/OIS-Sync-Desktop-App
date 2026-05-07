// preload.js
const { contextBridge, ipcRenderer } = require('electron');
const path = require('path');
const apiBase = require(path.join(__dirname, 'src', 'config', 'apiBase'));

// Global 401 handler (fetch + axios). Installs once per renderer.
try {
  const { installUnauthorizedHandlers } = require(path.join(__dirname, 'src', 'utils', 'UnauthorizedHandler'));
  installUnauthorizedHandlers({ ipcRenderer });
} catch (e) {
  console.warn('⚠️ Failed to install 401 handler:', e?.message || e);
}

// Check if contextIsolation is enabled before using contextBridge
const { nodeIntegration } = require('electron').ipcRenderer.send;

try {
  contextBridge.exposeInMainWorld('electronAPI', {
    sendLoginSuccess: (data) => ipcRenderer.send('login-success', data),
    onSessionData: (callback) => ipcRenderer.on('session-data', (event, data) => callback(data)),
    getSessionData: () => ipcRenderer.invoke('get-session-data'),
    logout: () => ipcRenderer.send('logout'),
    setSyncFolder: (payload) => ipcRenderer.send('set-sync-folder', payload),
    getLocalSyncDir: () => ipcRenderer.invoke('get-local-sync-dir'),
    openLocalFile: (filePath, docId, isOverwrite) =>
      ipcRenderer.invoke('open-local-file', filePath, docId, isOverwrite),
    invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
    // ── Outlook Integration ──────────────────────────────────────────────────
    getOutlookMode:           ()        => ipcRenderer.invoke('outlook-get-mode'),
    attachDocumentToOutlook:  (payload) => ipcRenderer.invoke('outlook-attach-document', payload),
    outlookDone:              ()        => ipcRenderer.invoke('outlook-done'),
    outlookCancelPopup:       (payload) => ipcRenderer.invoke('outlook-cancel-popup', payload),
    onOutlookInvoke:          (callback) => {
      const handler = (_event, payload) => {
        try { if (typeof callback === 'function') callback(payload || {}); } catch (_) { }
      };
      ipcRenderer.on('outlook-invoke', handler);
      return () => ipcRenderer.removeListener('outlook-invoke', handler);
    }
  });

  contextBridge.exposeInMainWorld('apiBase', {
    getDmsBase: () => {
      try { return apiBase.getDmsBase(); } catch (e) { return null; }
    },
    getSsoBase: () => {
      try { return apiBase.getSsoBase(); } catch (e) { return null; }
    }
  });
} catch (error) {
  console.warn('ℹ️ contextBridge not available (contextIsolation: false) - using direct access instead');
  
  if (typeof window !== 'undefined') {
    window.electronAPI = {
      sendLoginSuccess: (data) => ipcRenderer.send('login-success', data),
      onSessionData: (callback) => ipcRenderer.on('session-data', (event, data) => callback(data)),
      getSessionData: () => ipcRenderer.invoke('get-session-data'),
      logout: () => ipcRenderer.send('logout'),
      setSyncFolder: (payload) => ipcRenderer.send('set-sync-folder', payload),
      getLocalSyncDir: () => ipcRenderer.invoke('get-local-sync-dir'),
      openLocalFile: (filePath, docId, isOverwrite) =>
        ipcRenderer.invoke('open-local-file', filePath, docId, isOverwrite),
      invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
      // ── Outlook Integration ────────────────────────────────────────────────
      getOutlookMode:           ()        => ipcRenderer.invoke('outlook-get-mode'),
      attachDocumentToOutlook:  (payload) => ipcRenderer.invoke('outlook-attach-document', payload),
      outlookDone:              ()        => ipcRenderer.invoke('outlook-done'),
      outlookCancelPopup:       (payload) => ipcRenderer.invoke('outlook-cancel-popup', payload),
      onOutlookInvoke:          (callback) => {
        const handler = (_event, payload) => {
          try { if (typeof callback === 'function') callback(payload || {}); } catch (_) { }
        };
        ipcRenderer.on('outlook-invoke', handler);
        return () => ipcRenderer.removeListener('outlook-invoke', handler);
      }
    };

    window.apiBase = {
      getDmsBase: () => {
        try { return apiBase.getDmsBase(); } catch (e) { return null; }
      },
      getSsoBase: () => {
        try { return apiBase.getSsoBase(); } catch (e) { return null; }
      }
    };
  }
}