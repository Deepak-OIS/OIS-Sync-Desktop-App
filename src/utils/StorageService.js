// src/utils/StorageService.js

/**
 * StorageService (LocalStorage-based)
 * Works in Electron renderer (browser) environment.
 * Provides simple get/set/remove methods for session storage.
 */

class StorageService {
  // Save data
  static setSync(key, value) {
    try {
      const serializedValue = typeof value === 'string' ? value : JSON.stringify(value);
      localStorage.setItem(key, serializedValue);
    } catch (err) {
      console.error('Error saving to localStorage:', err);
    }
  }

  // Retrieve data
  static getSync(key) {
    try {
      const value = localStorage.getItem(key);
      try {
        return JSON.parse(value);
      } catch {
        return value; // plain string
      }
    } catch (err) {
      console.error('Error reading from localStorage:', err);
      return null;
    }
  }

  // Remove a key
  static removeSync(key) {
    try {
      localStorage.removeItem(key);
    } catch (err) {
      console.error('Error removing from localStorage:', err);
    }
  }

  // Clear all stored data
  static clear() {
    try {
      localStorage.clear();
    } catch (err) {
      console.error('Error clearing localStorage:', err);
    }
  }

  // Save full user session
  static setUserSession(sessionData) {
    this.setSync('userSession', sessionData);
  }

  // Get saved user session
  static getUserSession() {
    return this.getSync('userSession');
  }
}

module.exports = StorageService;
