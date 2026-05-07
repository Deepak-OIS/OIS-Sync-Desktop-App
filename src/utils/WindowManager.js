// WindowManager.js - Handles main window creation and management
const { BrowserWindow, screen } = require("electron");
const path = require("path");

class WindowManager {
  constructor() {
    this.mainWindow = null;
    this.explorerPath = path.join(__dirname, "..", "explorer", "explorer.html");
    this.loginPath = path.join(__dirname, "..", "login", "login.html");
  }

  createMainWindow() {
    const { width, height } = screen.getPrimaryDisplay().workAreaSize;

    // Target design size: treat 1366x697 as 100% (initial load)
    const targetWidth = 1366;
    const targetHeight = 697;
    const initialWidth = Math.min(targetWidth, width);
    const initialHeight = Math.min(targetHeight, height);

    this.mainWindow = new BrowserWindow({
      width: initialWidth,
      height: initialHeight,
      show: false,
      icon: path.join(__dirname, "..", "..", "assets", "logo.png"),
      webPreferences: {
        preload: path.join(__dirname, "..", "..", "preload.js"),
        nodeIntegration: true,
        contextIsolation: false,
        webSecurity: false ,
      },
    });

    try { this.mainWindow.center(); } catch (_) { }

    this.mainWindow.loadFile(this.loginPath);
    this.mainWindow.once("ready-to-show", () => {
      try {
        if (this.mainWindow && !this.mainWindow.isDestroyed()) {
          this.mainWindow.maximize();
        }
      } catch (_) { }
      this.mainWindow.show();
    });

    // Ensure the initial zoom is 100% on every fresh load
    try {
      this.mainWindow.webContents.on('did-finish-load', () => {
        try {
          if (this.mainWindow && !this.mainWindow.isDestroyed()) {
            this.mainWindow.webContents.zoomLevel = 0;
          }
        } catch (_) { }
      });
    } catch (_) { }

    // Window-level keyboard fallback: handle common developer shortcuts when window is focused
    try {
      this.mainWindow.webContents.on('before-input-event', (event, input) => {
        try {
          const key = input.key || '';
          const ctrl = !!input.control || !!input.meta;
          const shift = !!input.shift;

          // Ctrl/Cmd+R -> reload
          if (ctrl && !shift && (key === 'r' || key === 'R')) {
            event.preventDefault();
            if (this.mainWindow && !this.mainWindow.isDestroyed()) this.mainWindow.reload();
            return;
          }

          // Ctrl/Cmd+Shift+I -> toggle devtools
          if (ctrl && shift && (key === 'I' || key === 'i')) {
            event.preventDefault();
            if (this.mainWindow && !this.mainWindow.isDestroyed()) this.mainWindow.webContents.toggleDevTools();
            return;
          }

          // F12 -> toggle devtools
          if (key === 'F12') {
            event.preventDefault();
            if (this.mainWindow && !this.mainWindow.isDestroyed()) this.mainWindow.webContents.toggleDevTools();
            return;
          }

          // Ctrl/Cmd++ -> zoom in
          if (ctrl && !shift && (key === '+' || key === '=')) {
            event.preventDefault();
            if (this.mainWindow && !this.mainWindow.isDestroyed()) {
              const currentZoom = this.mainWindow.webContents.zoomLevel;
              this.mainWindow.webContents.zoomLevel = currentZoom + 0.1;
            }
            return;
          }

          // Ctrl/Cmd+- -> zoom out
          if (ctrl && !shift && (key === '-' || key === '_')) {
            event.preventDefault();
            if (this.mainWindow && !this.mainWindow.isDestroyed()) {
              const currentZoom = this.mainWindow.webContents.zoomLevel;
              this.mainWindow.webContents.zoomLevel = currentZoom - 0.1;
            }
            return;
          }

          // Ctrl/Cmd+0 -> reset zoom to 100%
          if (ctrl && !shift && (key === '0')) {
            event.preventDefault();
            if (this.mainWindow && !this.mainWindow.isDestroyed()) {
              this.mainWindow.webContents.zoomLevel = 0;
            }
            return;
          }
        } catch (err) {
          console.warn('Error in before-input-event handler:', err);
        }
      });
    } catch (err) {
      console.warn('Could not attach before-input-event handler:', err);
    }

    // Helpful during development, remove if you don't want devtools popping
    // this.mainWindow.webContents.openDevTools({ mode: "detach" });

    this.mainWindow.on("close", (e) => {
      // minimize to tray instead of quitting
      const { app } = require("electron");
      if (!app.isQuiting) {
        e.preventDefault();
        this.mainWindow.hide();
      }
    });

    return this.mainWindow;
  }

  getMainWindow() {
    return this.mainWindow;
  }

  getExplorerPath() {
    return this.explorerPath;
  }

  getLoginPath() {
    return this.loginPath;
  }

  showWindow() {
    if (this.mainWindow) {
      this.mainWindow.show();
    }
  }

  hideWindow() {
    if (this.mainWindow) {
      this.mainWindow.hide();
    }
  }

  isWindowDestroyed() {
    return !this.mainWindow || this.mainWindow.isDestroyed();
  }

  async loadFile(filePath) {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      await this.mainWindow.loadFile(filePath);
      try {
        this.mainWindow.show();
      } catch (_) { }

      try {
        this.mainWindow.setFocusable(true);
      } catch (_) { }

      try {
        this.mainWindow.focus();
      } catch (_) { }

      try {
        this.mainWindow.webContents.focus();
      } catch (_) { }
    }
  }

  async clearStorageData() {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      await this.mainWindow.webContents.session.clearStorageData({
        storages: ['cookies', 'localstorage', 'sessionstorage', 'cachestorage']
      });
    }
  }

  sendToRenderer(channel, data) {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(channel, data);
    }
  }

  async executeJavaScript(script) {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      return await this.mainWindow.webContents.executeJavaScript(script);
    }
    return null;
  }
}

module.exports = WindowManager;