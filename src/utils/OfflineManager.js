/**
 * OfflineManager.js - Handles offline/online state detection and management
 * Provides centralized offline handling for the Electron app
 */

const { app, BrowserWindow } = require('electron');
const axios = require('axios');

class OfflineManager {
  constructor() {
    // Don't reference 'navigator' in Node.js context (main process)
    // It's only available in renderer (browser) context
    this.isOnline = true; // Default to true, will be set correctly after initialization
    this.offlineListeners = [];
    this.onlineListeners = [];
    this.mainWindow = null;
    this.checkIntervalId = null;
  }

  /**
   * Initialize offline detection (call from main process)
   * @param {BrowserWindow} mainWindow - Reference to main BrowserWindow
   */
  initialize(mainWindow) {
    this.mainWindow = mainWindow;

    // Listen to online/offline events from renderer
    if (mainWindow && mainWindow.webContents) {
      mainWindow.webContents.on('did-finish-load', () => {
        console.log('📡 OfflineManager initialized for renderer');
        this.checkInternetConnection();
      });
    }

    // Periodic check every 5 seconds when offline, every 30 seconds when online
    this.startPeriodicCheck();

    console.log('✅ OfflineManager initialized');
  }

  /**
   * Start periodic internet connectivity check
   */
  startPeriodicCheck() {
    this.checkIntervalId = setInterval(() => {
      this.checkInternetConnection();
    }, this.isOnline ? 30000 : 5000);
  }

  /**
   * Stop periodic check
   */
  stopPeriodicCheck() {
    if (this.checkIntervalId) {
      clearInterval(this.checkIntervalId);
      this.checkIntervalId = null;
    }
  }

  /**
   * Check internet connectivity by pinging a reliable endpoint
   * @returns {Promise<boolean>} - True if online, false if offline
   */
  async checkInternetConnection() {
    try {
      // Try multiple strategies to detect internet
      const isConnected = await Promise.race([
        this.pingServer(),
        this.checkDNS(),
        new Promise((_, reject) => 
          setTimeout(() => reject(new Error('timeout')), 5000)
        )
      ]);

      const wasOnline = this.isOnline;
      this.isOnline = isConnected;

      // Notify if state changed
      if (wasOnline !== this.isOnline) {
        console.log(`🌐 Internet state changed: ${this.isOnline ? 'ONLINE' : 'OFFLINE'}`);
        this.notifyStateChange(this.isOnline);
      }

      return this.isOnline;
    } catch (err) {
      const wasOnline = this.isOnline;
      this.isOnline = false;

      if (wasOnline !== this.isOnline) {
        console.log('📴 No internet connection detected');
        this.notifyStateChange(false);
      }

      return false;
    }
  }

  /**
   * Ping a reliable server (Google DNS over HTTPS)
   */
  async pingServer() {
    try {
      const response = await axios.get('https://www.google.com/generate_204', {
        timeout: 3000,
        validateStatus: (status) => status === 204 || status === 200
      });
      return response.status === 204 || response.status === 200;
    } catch (err) {
      return false;
    }
  }

  /**
   * Alternative: Check DNS resolution
   */
  async checkDNS() {
    try {
      const dns = require('dns').promises;
      await dns.resolve4('google.com');
      return true;
    } catch (err) {
      return false;
    }
  }

  /**
   * Notify renderer of online/offline state change
   */
  notifyStateChange(isOnline) {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send('offline-state-changed', {
        isOnline,
        timestamp: new Date().toISOString()
      });
    }

    // Trigger registered listeners
    if (isOnline) {
      this.onlineListeners.forEach(cb => {
        try { cb(); } catch (e) { console.warn('Online listener error:', e); }
      });
    } else {
      this.offlineListeners.forEach(cb => {
        try { cb(); } catch (e) { console.warn('Offline listener error:', e); }
      });
    }
  }

  /**
   * Register callback for offline event
   */
  onOffline(callback) {
    if (typeof callback === 'function') {
      this.offlineListeners.push(callback);
    }
  }

  /**
   * Register callback for online event
   */
  onOnline(callback) {
    if (typeof callback === 'function') {
      this.onlineListeners.push(callback);
    }
  }

  /**
   * Get current online status
   */
  getStatus() {
    return {
      isOnline: this.isOnline,
      timestamp: new Date().toISOString()
    };
  }

  /**
   * Cleanup on app quit
   */
  cleanup() {
    this.stopPeriodicCheck();
    this.offlineListeners = [];
    this.onlineListeners = [];
  }
}

module.exports = new OfflineManager();
