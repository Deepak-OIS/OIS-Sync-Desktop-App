/**
 * Simple Cookie Manager for session storage (no expiry)
 */
class CookieManager {
  
  /**
   * Set a session cookie (no expiry)
   * @param {string} key - Cookie name
   * @param {any} value - Cookie value
   */
  static set(key, value) {
    try {
      const cookieValue = typeof value === 'object' ? JSON.stringify(value) : value;
      document.cookie = `${key}=${encodeURIComponent(cookieValue)};path=/`;
      return true;
    } catch (error) {
      console.error('Error setting cookie:', error);
      return false;
    }
  }

  /**
   * Get a cookie value by key
   * @param {string} key - Cookie name
   * @returns {any} - Cookie value
   */
  static get(key) {
    try {
      const nameEQ = key + "=";
      const ca = document.cookie.split(';');
      
      for (let i = 0; i < ca.length; i++) {
        let c = ca[i];
        while (c.charAt(0) === ' ') c = c.substring(1, c.length);
        
        if (c.indexOf(nameEQ) === 0) {
          const value = decodeURIComponent(c.substring(nameEQ.length, c.length));
          
          // Try to parse as JSON
          try {
            return JSON.parse(value);
          } catch {
            return value;
          }
        }
      }
      return null;
    } catch (error) {
      console.error('Error getting cookie:', error);
      return null;
    }
  }

  /**
   * Remove a specific cookie
   * @param {string} key - Cookie name
   */
  static remove(key) {
    try {
      document.cookie = `${key}=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/`;
      return true;
    } catch (error) {
      console.error('Error removing cookie:', error);
      return false;
    }
  }

  /**
   * Clear all cookies
   */
  static clearAll() {
    try {
      const cookies = document.cookie.split(";");
      let count = 0;
      
      for (let i = 0; i < cookies.length; i++) {
        const cookie = cookies[i];
        const eqPos = cookie.indexOf("=");
        const name = eqPos > -1 ? cookie.substr(0, eqPos).trim() : cookie.trim();
        
        if (name) {
          document.cookie = `${name}=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/`;
          count++;
        }
      }
      return true;
    } catch (error) {
      console.error('Error clearing cookies:', error);
      return false;
    }
  }
}

module.exports = CookieManager;