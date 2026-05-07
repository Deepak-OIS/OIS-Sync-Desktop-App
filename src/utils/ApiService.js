const config = require('../config/config');
const routes = require('../config/Routes');
const { encryptValueSixteen } = require('./Encryption');
const StorageService = require('./StorageService');

/**
 * API Service utility for handling all API operations
 * Centralizes API calls for CAPTCHA, authentication, and user details
 */
class ApiService {
  /**
   * Generate CAPTCHA from API
   * @returns {Promise<Object>} CAPTCHA data with captchaId and imageBase64
   */
  static async generateCaptcha() {
    try {
      const apiUrl = `${config.get('UMM_SERVICE_URL')}${routes.UMM_GENERATE_CAPTCHA}`;
      
      const response = await fetch(apiUrl, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        }
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const data = await response.json();
      
      if (!data.imageBase64) {
        throw new Error('No imageBase64 found in API response');
      }
      return data;
      
    } catch (error) {
      console.error('Error generating CAPTCHA:', error);
      throw error;
    }
  }

  /**
   * Validate CAPTCHA with API
   * @param {string} captchaId - The CAPTCHA ID
   * @param {string} userInput - User's CAPTCHA input
   * @returns {Promise<boolean>} True if CAPTCHA is valid
   */
  static async validateCaptcha(captchaId, userInput) {
    try {
      const apiUrl = `${config.get('UMM_SERVICE_URL')}${routes.UMM_VALIDATE_CAPTCHA}`;
      
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: captchaId,
          captchaCode: userInput,
        })
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const data = await response.json();
      return data.success === true;
      
    } catch (error) {
      console.error('Error validating CAPTCHA:', error);
      throw error;
    }
  }

  /**
   * Authenticate user with email and password
   * @param {string} email - User's email
   * @param {string} password - User's password
   * @returns {Promise<Object>} Authentication result
   */
  static async authenticateUser(email, password) {
    try {
      const loginApiUrl = `${config.get('UMM_SERVICE_URL')}${routes.get_emp_details}`;
      
      // Create the payload object to encrypt
      const payload = {
        User_ID: email,
        Pwd: password,
        calltype: 'loginaction',
        ApplicationName: 'GM'
      };
      
      // Encrypt the payload
      const encryptedData = encryptValueSixteen(JSON.stringify(payload));
      const response = await fetch(loginApiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          encryptedPayload: encryptedData
        })
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const data = await response.json();
      // Handle the response structure
      if (data.response && data.response.table && data.response.table.length > 0) {
        const result = data.response.table[0];
        return {
          success: result.successflag === 1,
          message: result.responsemessage,
          data: data
        };
      }
      
      // Fallback response structure
      return {
        success: false,
        message: 'Invalid response format',
        data: data
      };
      
    } catch (error) {
      console.error('Error authenticating user:', error);
      return {
        success: false,
        message: 'Authentication failed: ' + error.message,
        data: null
      };
    }
  }

  /**
   * Get user details using token
   * @param {string} token - Authentication token
   * @param {string} userinfo - Encrypted user info
   * @returns {Promise<Object>} User details result with application list
   */
  static async getUserDetails(token, userinfo) {
    try {
      const getUserDetailUrl = `${config.get('UMM_SERVICE_URL')}${routes.UMM_GET_USER_DETAILS}`;
      const response = await fetch(getUserDetailUrl, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `${token}`,
          'Userinfo': `${userinfo}`
        }
      });

      if (!response.ok) throw new Error(`HTTP error — ${response.status}`);

      const data = await response.json();
      if (!data?.Id) {
        return { success: true, data: { userDetails: data, applicationList: [] } };
      }

      // Fetch Application List
      const appListUrl = `${config.get('UMM_SERVICE_URL')}${routes.SSO_GET_APPLICATION_LIST}?UserId=${data.Id}`;
      const appListResponse = await fetch(appListUrl, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `${token}`,
          'Userinfo': `${userinfo}`
        }
      });

      if (!appListResponse.ok)
        throw new Error(`Failed to fetch application list — ${appListResponse.status}`);

      const appListData = await appListResponse.json();
      const dmsApp = appListData.find(app => app.Code === 'DMS' || app.Code === 'OISVault' || app.Code === 'Vault');
      if (!dmsApp) {
        console.warn('⚠️ No DMS app found in application list');
        return { success: true, data: { userDetails: data, applicationList: appListData } };
      }
      // Fetch DMS App URL
      const dmsAppId = dmsApp.ApplicationId;
      // const dmsUrl = `${config.get('UMM_SERVICE_URL')}${routes.UMM_GET_APP_URL}?appId=${dmsAppId}`;
      const dmsUrl = `${config.get('UMM_SERVICE_URL')}${routes.UMM_GET_APP_URL}?appId=${dmsAppId}&currentToken=${token}`;
      const dmsResponse = await fetch(dmsUrl, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `${token}`,
          'Userinfo': `${userinfo}`
        }
      });

      if (!dmsResponse.ok)
        throw new Error(`Failed to fetch DMS App URL — ${dmsResponse.status}`);

      const dmsData = await dmsResponse.json();
      const url = new URL(dmsData.appURL || '');
      const dmsToken = url.searchParams.get('Token');
   const companyUrl = `${config.get('UMM_SERVICE_URL')}${routes.UMM_GetCompaniesAppByUser}/${data.Id}?appId=${dmsAppId}`;
       const companyResponse = await fetch(companyUrl, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `${token}`,
        'Userinfo': `${userinfo}`
      }
    });

      if (!companyResponse.ok)
      throw new Error(`Failed to fetch company list — ${companyResponse.status}`);

     const companyData = await companyResponse.json();

      // Store data in local storage
      const userDetailsPayload = {
        userDetails: data,
        dmsToken,
        dmsAppURL: dmsData.appURL,
        dmsAppId,
        companyList: companyData.data || [],
        applicationList: appListData
      };

      if (dmsToken) {
        StorageService.setSync('session.dmsToken', dmsToken);
        StorageService.setSync('session.dmsAppURL', dmsData.appURL);
        StorageService.setSync('session.dmsAppId', dmsAppId);
        StorageService.setSync('session.companyList', companyData.data || []);

        // Keep existing behavior of caching a session object in renderer storage
        // (main-process navigation is triggered from login.js via IPC)
        const sessionDataForStorage = {
          authData: userinfo,
          userDetails: userDetailsPayload
        };
        StorageService.setUserSession(sessionDataForStorage);
      } else {
        console.warn('⚠️ DMS Token not found in app URL');
      }

      return { success: true, data: userDetailsPayload };
    } catch (error) {
      console.error('❌ Error fetching user details:', error);
      return { success: false, message: error.message, data: null };
    }
  }
}

module.exports = ApiService;