const StorageService = require('./StorageService');
const ApiService = require('./ApiService');

/**
 * Authentication Service utility for handling user authentication and session management
 * Centralizes all auth-related operations and user session handling
 */
class AuthService {
  /**
   * Perform complete user authentication process
   * @param {string} email - User's email
   * @param {string} password - User's password
   * @returns {Promise<Object>} Complete authentication result with user details
   */
  static async login(email, password) {
    try {
      // Step 1: Authenticate user
      const authResult = await ApiService.authenticateUser(email, password);
      
      if (!authResult.success) {
        return authResult;
      }

      // Step 2: Get user details using the token
      const token = authResult.data.response?.table?.[0]?.token || authResult.data.token;
      const userinfo = authResult.data;
      
      if (token) {
        const userDetailsResult = await ApiService.getUserDetails(token, userinfo.encryptedJson);
        
        if (userDetailsResult.success) {
          // Store user session data
          this.storeUserSession(token, userDetailsResult.data, authResult.data);
          
          return {
            success: true,
            message: 'Login successful',
            authData: authResult.data,
            userDetails: userDetailsResult.data
          };
        } else {
          console.error('Failed to fetch user details:', userDetailsResult.message);
          // Still proceed with login even if user details fail
          return {
            success: true,
            message: 'Login successful (partial user data)',
            authData: authResult.data,
            userDetails: null
          };
        }
      } else {
        console.warn('No token found in auth response');
        return {
          success: true,
          message: 'Login successful (no token)',
          authData: authResult.data,
          userDetails: null
        };
      }
      
    } catch (error) {
      console.error('Login process error:', error);
      return {
        success: false,
        message: 'Login failed: ' + error.message,
        authData: null,
        userDetails: null
      };
    }
  }

  /**
   * Store user session data in StorageService
   * @param {string} token - Authentication token
   * @param {Object} userData - User details data
   * @param {Object} authData - Auth response data
   */
  static storeUserSession(token, userData, authData) {
    try {
      const sessionData = {
        authData: authData,
        userDetails: {
          data: userData
        }
      };
      
      StorageService.setUserSession(sessionData);
    } catch (error) {
      console.error('Error storing user session:', error);
    }
  }

  /**
   * Get current user session data
   * @returns {Object} Current user session information
   */
  static getCurrentUser() {
    return StorageService.getUserInfo();
  }

  /**
   * Check if user is currently logged in
   * @returns {boolean} True if user is logged in
   */
  static isLoggedIn() {
    return StorageService.isLoggedIn();
  }

  /**
   * Get user's authentication token
   * @returns {string|null} Authentication token or null if not logged in
   */
  static getAuthToken() {
    return StorageService.getAuthToken();
  }

  /**
   * Get user's basic info for quick access
   * @returns {Object|null} Basic user info or null if not logged in
   */
  static getUserInfo() {
    if (!this.isLoggedIn()) {
      return null;
    }
    return StorageService.getUserInfo();
  }

  /**
   * Logout user and clear all session data
   * @returns {boolean} True if logout successful
   */
  static logout() {
    try {
      StorageService.clearSession();
      return true;
    } catch (error) {
      console.error('Error during logout:', error);
      return false;
    }
  }

  /**
   * Refresh user session if needed
   * @returns {Promise<boolean>} True if refresh successful
   */
  static async refreshSession() {
    try {
      return StorageService.isLoggedIn();
    } catch (error) {
      console.error('Error refreshing session:', error);
      return false;
    }
  }
}

module.exports = AuthService;