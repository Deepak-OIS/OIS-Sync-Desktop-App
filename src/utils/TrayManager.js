// TrayManager.js - Handles system tray functionality
const { Tray, Menu, nativeImage, app, shell, dialog  } = require("electron");
const path = require("path");

class TrayManager {
  constructor(windowManager, syncManager, uploadManager) {
    this.tray = null;
    this.windowManager = windowManager;
    this.syncManager = syncManager;
    this.uploadManager = uploadManager;
    this.localSyncDir = path.join(app.getPath("home"), "OIS Sync");
  }

  createTray() {
    const trayIconPath = path.join(__dirname, "..", "..", "assets", "logo.png");
    const icon = nativeImage.createFromPath(trayIconPath);
    this.tray = new Tray(icon);
    this.updateTrayMenu();
    this.tray.setToolTip("OIS Sync DMS");
    this.tray.on("double-click", () => {
      this.windowManager.showWindow();
    });
  }

  updateTrayMenu() {
    const syncFolderLabel = this.syncManager.getCurrentSyncFolderId() ? 
      `Sync Folder: ${this.syncManager.getCurrentSyncFolderId()}` : 
      "Sync: No Folder Selected";
    
    const queueLabel = this.uploadManager.getQueueLength() > 0 ? 
      `📋 ${this.uploadManager.getQueueLength()} files queued` : 
      "📋 No pending uploads";
    
    const isEnabled = !!this.syncManager.getCurrentSyncFolderId() && !!this.syncManager.getSessionData();
    
    const contextMenu = Menu.buildFromTemplate([
      {
        label: "View Online",
        click: async () => {
          try {
            const session = this.syncManager.getSessionData();
            if (!session) {
              dialog.showMessageBox({
                  type: "warning",
                  title: "No Session",
                  message: "No session found. Please log in.",
                  buttons: ["OK"]
                });
              return this.windowManager.showWindow();
            }
            let dmsUrl = session.dmsAppURL || null;
            let token = session.dmsToken || null;
            if (!dmsUrl) {
              try {
                const storedUrl = await this.windowManager.executeJavaScript(
                  `localStorage.getItem('session.dmsAppURL')`
                );
                if (storedUrl) dmsUrl = storedUrl.replace(/"/g, "");
              } catch { }
            }

            if (!token) {
              try {
                const storedToken = await this.windowManager.executeJavaScript(
                  `localStorage.getItem('session.dmsToken')`
                );
                if (storedToken) token = storedToken.replace(/"/g, "");
              } catch { }
            }
            if (!dmsUrl) return this.windowManager.showWindow();
            let finalUrl = dmsUrl;
            try {
              const urlObj = new URL(dmsUrl);
              if (!urlObj.searchParams.get("Token") && token) {
                urlObj.searchParams.set("Token", token);
                finalUrl = urlObj.toString();
              }
            } catch (err) {
              // Warn about invalid URL format
            }
            await shell.openExternal(finalUrl);
          } catch (err) {
            this.windowManager.showWindow();
          }
        }
      },
      { type: "separator" },
      {
        label: "Logout",
        click: async () => {
          await this.handleTrayLogout();
        },
      },
      {
        label: "Close",
        click: () => {
          app.isQuiting = true;
          app.quit();
        },
      },
    ]);

    if (this.tray) this.tray.setContextMenu(contextMenu);
  }

  async handleTrayLogout() {
    try {
      // Clear session data and stop watchers
      this.syncManager.clearSessionData();
      this.uploadManager.clearQueue();
      
      // Clear renderer storage if window exists
      if (!this.windowManager.isWindowDestroyed()) {
        try {
          await this.windowManager.clearStorageData();
        } catch (err) {
          console.warn("⚠️ Tray: Error clearing storage:", err.message);
        }
        
        await this.windowManager.loadFile(this.windowManager.getLoginPath());
        this.windowManager.showWindow();
        try { this.windowManager.getMainWindow()?.focus(); } catch (_) { }
      }
      
      this.updateTrayMenu();
    } catch (err) {
      console.error("❌ Tray logout error:", err?.message || err);
    }
  }

  getTray() {
    return this.tray;
  }

  // Public method to update tray menu from outside
  refresh() {
    this.updateTrayMenu();
  }
}

module.exports = TrayManager;