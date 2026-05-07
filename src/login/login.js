const { ipcRenderer } = require('electron');
const config = require('../config/config');
const routes = require('../config/Routes');
const { encryptValueSixteen } = require('../utils/Encryption');
const ApiService = require('../utils/ApiService');

// ── Outlook Attach Mode — show informational banner when OIS Sync was
//    launched directly by the Outlook add-in, or when the popup redirected
//    here because the session had expired. ──────────────────────────────────
(async () => {
  try {
    // URL param is set when explorer.html redirected the popup to login.html
    const _loginParams = new URLSearchParams(window.location.search);
    const _isOutlookPopupPage = _loginParams.get('outlookPopup') === '1';

    // IPC check covers both fresh-start (global outlookMode) and popup-redirect
    const modeInfo = await ipcRenderer.invoke('outlook-get-mode');
    if (!modeInfo || (!modeInfo.isOutlookMode && !_isOutlookPopupPage)) return;

    const banner = document.createElement('div');
    banner.id = 'outlookLoginBanner';
    banner.style.cssText = [
      'background:linear-gradient(135deg,#0078d4,#005a9e)',
      'color:#fff',
      'padding:11px 20px',
      'font-size:13px',
      'font-family:Segoe UI,sans-serif',
      'display:flex',
      'align-items:center',
      'justify-content:center',
      'gap:8px',
      'box-shadow:0 2px 8px rgba(0,0,0,0.2)',
      'position:sticky',
      'top:0',
      'z-index:1000',
      'flex-shrink:0'
    ].join(';');

    // Subject: prefer IPC (has decoded value), fall back to URL param
    const _rawSubject = (modeInfo && modeInfo.emailSubject)
      || decodeURIComponent(_loginParams.get('outlookEmailSubject') || '');
    const subject = _rawSubject
      ? ` &mdash; <em>${String(_rawSubject).replace(/</g, '&lt;').replace(/>/g, '&gt;')}</em>`
      : '';

    banner.innerHTML = `
      <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24"
           fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"
           stroke-linejoin="round" style="flex-shrink:0;">
        <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/>
      </svg>
      <span><strong>Outlook Attach Mode</strong> &mdash; Log in to select and attach documents to your email${subject}</span>`;

    document.body.insertBefore(banner, document.body.firstChild);
  } catch (_) {}
})();
// ─────────────────────────────────────────────────────────────────────────────

function setAppVersionInFooter() {
  const versionEl = document.getElementById('appVersion');
  if (!versionEl) return;

  let version = null;

  // Prefer an explicitly-configured version from env/* config.
  try {
    const configured = (config && typeof config.get === 'function') ? config.get('APP_VERSION') : null;
    if (configured && typeof config.getVersion === 'function') {
      version = config.getVersion();
    }
  } catch (_) { }

  // Fall back to package.json version (useful in dev/build flows).
  if (!version) {
    try {
      // login.js is at src/login/login.js -> ../../package.json
      const pkg = require('../../package.json');
      if (pkg && pkg.version) version = String(pkg.version);
    } catch (_) { }
  }

  // Last resort: config.getVersion default.
  if (!version) {
    try {
      if (config && typeof config.getVersion === 'function') version = config.getVersion();
    } catch (_) { }
  }

  if (version) versionEl.textContent = version;
}

setAppVersionInFooter();
 document.getElementById("year").textContent = new Date().getFullYear();
const emailTab = document.getElementById('emailTab');
const userIdTab = document.getElementById('userIdTab');
const mobileTab = document.getElementById('mobileTab');
// const qrTab = document.getElementById('qrTab');
const loginForm = document.getElementById('loginForm');
const qrSection = document.getElementById('qrSection');
// Non-blocking message area (avoid window.alert which can cause focus/click issues in Electron)
const loginMessage = document.getElementById('loginMessage');

const emailInputGroup = document.getElementById('emailInputGroup');
const userIdInputGroup = document.getElementById('userIdInputGroup');
const mobileInputGroup = document.getElementById('mobileInputGroup');
const rememberMeCheckbox = document.getElementById('rememberMe');

let activeLoginMode = 'email';
let defaultPasswordEyeSvgInnerHtml = null;
let rememberedCache = null; // { remember, mode, identifier, password }

function getIdentifierFieldIdForMode(mode) {
  if (mode === 'email') return 'email';
  if (mode === 'userId') return 'userId';
  if (mode === 'mobile') return 'mobile';
  return 'email';
}

function applyRememberedToModeIfAvailable(mode) {
  try {
    if (!rememberMeCheckbox?.checked) return;
    if (!rememberedCache?.remember) return;
    if (!rememberedCache?.password) return;
    if ((rememberedCache?.mode || 'email') !== mode) return;

    const passwordInputEl = document.getElementById('password');
    const identifierFieldId = getIdentifierFieldIdForMode(mode);
    const identifierInputEl = document.getElementById(identifierFieldId);

    // Only set identifier if the field is empty (don't override user edits)
    if (identifierInputEl && !(identifierInputEl.value || '').trim() && rememberedCache?.identifier) {
      identifierInputEl.value = rememberedCache.identifier;
    }

    // Refill password if it's empty (we clear it on tab switch)
    if (passwordInputEl && !(passwordInputEl.value || '').trim()) {
      passwordInputEl.value = rememberedCache.password;
      passwordInputEl.type = 'password';
    }
  } catch (_) { }
}

// ------------------------------ Remember Me ------------------------------
// NOTE: Logout clears renderer storage data in main process, so we persist Remember Me
// in the MAIN process via IPC handlers (see IPCHandlers.js). This works for:
// 1) App close/open
// 2) Logout -> login screen

async function rememberMeClear() {
  try {
    return await ipcRenderer.invoke('remember-me:clear');
  } catch (_) {
    return { success: false };
  }
}

async function rememberMeLoad() {
  try {
    return await ipcRenderer.invoke('remember-me:load');
  } catch (e) {
    return { success: false, error: e?.message || String(e) };
  }
}

async function rememberMeSave({ remember, mode, identifier, password }) {
  try {
    return await ipcRenderer.invoke('remember-me:save', { remember, mode, identifier, password });
  } catch (e) {
    return { success: false, error: e?.message || String(e) };
  }
}

function resetCommonFieldsOnTabSwitch() {
  const passwordInputEl = document.getElementById('password');
  const captchaInputEl = document.getElementById('captchaInput');
  const passwordToggleSvg = document.querySelector('#passwordToggle svg');

  // Clear password on tab switches, but keep masked state.
  // If Remember Me is checked, we'll re-apply it for the remembered mode.
  try {
    if (passwordInputEl) {
      passwordInputEl.value = '';
      passwordInputEl.type = 'password';
    }
  } catch (_) { }

  // Restore eye icon to default (whatever the HTML started with)
  try {
    if (defaultPasswordEyeSvgInnerHtml === null && passwordToggleSvg) {
      defaultPasswordEyeSvgInnerHtml = passwordToggleSvg.innerHTML;
    }
    if (passwordToggleSvg && defaultPasswordEyeSvgInnerHtml) {
      passwordToggleSvg.innerHTML = defaultPasswordEyeSvgInnerHtml;
    }
  } catch (_) { }

  // Clear captcha entry and generate a new captcha
  try { if (captchaInputEl) captchaInputEl.value = ''; } catch (_) { }
  try { refreshCaptchaCode(); } catch (_) { }
}

function setInlineFieldError(fieldId, message) {
  const inputEl = document.getElementById(fieldId);
  const errorEl = document.getElementById(`${fieldId}Error`);

  if (errorEl) errorEl.textContent = message || '';
  if (inputEl) {
    inputEl.classList.toggle('input-error', !!message);
  }
}

function clearAllInlineErrors() {
  setInlineFieldError('email', '');
  setInlineFieldError('userId', '');
  setInlineFieldError('mobile', '');
}

function validateIdentifierByMode(mode, identifier) {
  const trimmed = (identifier || '').trim();
  if (!trimmed) return { ok: false, message: 'This field is required.' };

  if (mode === 'userId') {
    const userIdPattern = /^[A-Za-z0-9]{3,20}$/;
    if (!userIdPattern.test(trimmed)) {
      return { ok: false, message: 'Please enter a valid User ID (alphanumeric, 3-20 characters).' };
    }
  }

  if (mode === 'mobile') {
    const mobilePattern = /^[0-9]{7,15}$/;
    if (!mobilePattern.test(trimmed)) {
      return { ok: false, message: 'Please enter a valid mobile number.' };
    }
  }

  if (mode === 'email') {
    // Basic email validation (avoid over-strict RFC parsing)
    const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailPattern.test(trimmed)) {
      return { ok: false, message: 'Please enter a valid email address.' };
    }
  }

  return { ok: true };
}

function validateAndShowInlineErrorForActiveIdentifier() {
  const mode = getActiveMode();
  const identifier = getActiveIdentifier();

  clearAllInlineErrors();
  const result = validateIdentifierByMode(mode, identifier);
  if (!result.ok) {
    const fieldId = mode === 'email' ? 'email' : mode === 'userId' ? 'userId' : 'mobile';
    setInlineFieldError(fieldId, result.message);
  }
  return result;
}

function setActiveLoginMode(mode) {
  // mode: 'email' | 'userId' | 'mobile'
  activeLoginMode = mode || 'email';
  const emailInputEl = document.getElementById('email');
  const userIdInputEl = document.getElementById('userId');
  const mobileInputEl = document.getElementById('mobile');

  // Tabs active state
  try { emailTab?.classList.toggle('active', mode === 'email'); } catch (_) { }
  try { userIdTab?.classList.toggle('active', mode === 'userId'); } catch (_) { }
  try { mobileTab?.classList.toggle('active', mode === 'mobile'); } catch (_) { }

  // Show/hide groups
  try { emailInputGroup?.classList.toggle('hidden', mode !== 'email'); } catch (_) { }
  try { userIdInputGroup?.classList.toggle('hidden', mode !== 'userId'); } catch (_) { }
  try { mobileInputGroup?.classList.toggle('hidden', mode !== 'mobile'); } catch (_) { }

  // Required flags (only active identifier is required)
  try { if (emailInputEl) emailInputEl.required = mode === 'email'; } catch (_) { }
  try { if (userIdInputEl) userIdInputEl.required = mode === 'userId'; } catch (_) { }
  try { if (mobileInputEl) mobileInputEl.required = mode === 'mobile'; } catch (_) { }

  // Clear any inline errors
  clearAllInlineErrors();

  // Focus the active input
  setTimeout(() => {
    try {
      if (mode === 'email') emailInputEl?.focus();
      if (mode === 'userId') userIdInputEl?.focus();
      if (mode === 'mobile') mobileInputEl?.focus();
    } catch (_) { }
  }, 0);
}

function getActiveIdentifier() {
  const emailInputEl = document.getElementById('email');
  const userIdInputEl = document.getElementById('userId');
  const mobileInputEl = document.getElementById('mobile');

  if (emailTab?.classList.contains('active')) return (emailInputEl?.value || '').trim();
  if (userIdTab?.classList.contains('active')) return (userIdInputEl?.value || '').trim();
  if (mobileTab?.classList.contains('active')) return (mobileInputEl?.value || '').trim();

  // Default fallback
  return (emailInputEl?.value || '').trim();
}

function getActiveMode() {
  if (emailTab?.classList.contains('active')) return 'email';
  if (userIdTab?.classList.contains('active')) return 'userId';
  if (mobileTab?.classList.contains('active')) return 'mobile';
  return activeLoginMode || 'email';
}

function showLoginMessage(message, type = 'info') {
  if (!loginMessage) return;
  loginMessage.textContent = message || '';
  loginMessage.classList.remove('hidden', 'info', 'error');
  loginMessage.classList.add(type === 'error' ? 'error' : 'info');
}

function clearLoginMessage() {
  if (!loginMessage) return;
  loginMessage.textContent = '';
  loginMessage.classList.add('hidden');
  loginMessage.classList.remove('info', 'error');
}

function setLoginUIState({ busyText = null, isBusy = false, isError = false } = {}) {
  const emailInputEl = document.getElementById('email');
  const passwordInputEl = document.getElementById('password');
  const captchaInputEl = document.getElementById('captchaInput');
  const passwordToggleEl = document.getElementById('passwordToggle');
  const loginBtn = loginForm?.querySelector('.login-btn');

  // Never disable text inputs (users should be able to correct values even while requests are pending)
  try { if (emailInputEl) emailInputEl.disabled = false; } catch (_) { }
  try { if (passwordInputEl) passwordInputEl.disabled = false; } catch (_) { }
  try { if (captchaInputEl) captchaInputEl.disabled = false; } catch (_) { }
  try { if (passwordToggleEl) passwordToggleEl.disabled = false; } catch (_) { }
  try { if (refreshCaptcha) refreshCaptcha.disabled = false; } catch (_) { }

  if (loginBtn) {
    loginBtn.disabled = !!isBusy;
    if (busyText) loginBtn.textContent = busyText;
    if (!isBusy && !busyText) loginBtn.textContent = 'Log In';
    loginBtn.style.background = isError
      ? 'linear-gradient(90deg, #dc3545, #e74c3c)'
      : 'linear-gradient(90deg, #0057b8, #84c225)';
  }
}

// CAPTCHA functionality
const captchaCode = document.getElementById('captchaCode');
const captchaInput = document.getElementById('captchaInput');
const refreshCaptcha = document.getElementById('refreshCaptcha');

let currentCaptchaId = null; // Store the CAPTCHA ID for validation

async function generateCaptchaFromAPI() {
  try {
    const apiUrl = `${config.get('UMM_SERVICE_URL')}${routes.UMM_GENERATE_CAPTCHA}`;
    
    const response = await fetch(apiUrl, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        // Add any required authentication headers if needed
      }
    });

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const data = await response.json();
    
    // Handle the specific API response format
    currentCaptchaId = data.captchaId;
    
    if (data.imageBase64) {
      // Display the base64 image
      captchaCode.innerHTML = `<img src="${data.imageBase64}" alt="CAPTCHA" style="max-width: 150px; height: 40px;border-radius: 4px;">`;
    } else {
      throw new Error('No imageBase64 found in API response');
    }
    
    captchaInput.value = '';
    
    
    return data;
    
  } catch (error) {
    console.error('Error generating CAPTCHA:', error);
   
  }
}

async function validateCaptchaWithAPI(userInput) {
  try {
    if (!currentCaptchaId) {
      return false;
    }
    const apiUrl = `${config.get('UMM_SERVICE_URL')}${routes.UMM_VALIDATE_CAPTCHA}`;
    
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: currentCaptchaId,
        captchaCode: userInput,
    
      })
    });

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const data = await response.json();
    
    // Handle the specific API response format
    return data.success === true;
    
  } catch (error) {
    console.error('Error validating CAPTCHA:', error);
    return false;
  }
}

async function authenticateUser(email, password) {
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
        encryptedPayload: encryptedData // Wrap encrypted data in an object
      })
    });

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const data = await response.json();
    
    
    // Handle the response structure you provided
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

async function getUserDetails(token,userinfo) {
  try {
    const getuserdetail = `${config.get('UMM_SERVICE_URL')}${routes.UMM_GET_USER_DETAILS}`;

    const response = await fetch(getuserdetail, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `${token}`, 
        'Userinfo': `${userinfo}`
      }
    });

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const data = await response.json();
    
    
    return {
      success: true,
      data: data
    };
    
  } catch (error) {
    console.error('Error fetching user details:', error);
    return {
      success: false,
      message: 'Failed to fetch user details: ' + error.message,
      data: null
    };
  }
}

function fallbackValidation(userInput) {
  // Local validation fallback - compare with text content
  const captchaText = captchaCode.textContent || captchaCode.innerText;
  return userInput === captchaText;
}

async function refreshCaptchaCode() {
  // Show loading state
  captchaCode.textContent = 'Loading...';
  refreshCaptcha.disabled = true;
  
  try {
    await generateCaptchaFromAPI();
  } finally {
    refreshCaptcha.disabled = false;
  }
}

// Initialize with API CAPTCHA or generate new one
refreshCaptcha.addEventListener('click', refreshCaptchaCode);

// Initialize CAPTCHA on page load
document.addEventListener('DOMContentLoaded', async () => {
  
  clearLoginMessage();
  setLoginUIState({ isBusy: false, isError: false });
  try {
    const passwordToggleSvg = document.querySelector('#passwordToggle svg');
    if (passwordToggleSvg) defaultPasswordEyeSvgInnerHtml = passwordToggleSvg.innerHTML;
  } catch (_) { }

  // Restore Remember Me (mode + identifier + password) if present (from main)
  const loadResult = await rememberMeLoad();
  const remembered = loadResult?.data || null;
  rememberedCache = remembered;
  const initialMode = remembered?.mode || 'email';
  setActiveLoginMode(initialMode);
  try {
    if (rememberMeCheckbox) rememberMeCheckbox.checked = !!remembered?.remember;
  } catch (_) { }
  try {
    if (remembered?.identifier) {
      if (initialMode === 'email') document.getElementById('email').value = remembered.identifier;
      if (initialMode === 'userId') document.getElementById('userId').value = remembered.identifier;
      if (initialMode === 'mobile') document.getElementById('mobile').value = remembered.identifier;
    }
  } catch (_) { }
  try {
    if (remembered?.password) {
      document.getElementById('password').value = remembered.password;
    }
  } catch (_) { }

  // If user checked Remember Me but OS encryption isn't available, warn once.
  if (remembered?.remember && loadResult && loadResult.encryptionAvailable === false) {
    showLoginMessage('Remember me is not available on this device (secure storage unavailable).', 'error');
  }

  await generateCaptchaFromAPI();

  // If user manually disables Remember Me, clear the stored credentials immediately.
  try {
    rememberMeCheckbox?.addEventListener('change', async () => {
      if (!rememberMeCheckbox.checked) {
        await rememberMeClear();
        rememberedCache = null;
      }
    });
  } catch (_) { }

  // Input hygiene
  const userIdInputEl = document.getElementById('userId');
  const mobileInputEl = document.getElementById('mobile');
  const emailInputEl = document.getElementById('email');

  emailInputEl?.addEventListener('input', () => {
    // Live validation, but only for active mode
    if (getActiveMode() === 'email') validateAndShowInlineErrorForActiveIdentifier();
  });
  userIdInputEl?.addEventListener('input', () => {
    try {
      const next = (userIdInputEl.value || '').replace(/[^A-Za-z0-9]/g, '');
      if (next !== userIdInputEl.value) userIdInputEl.value = next;
    } catch (_) { }
    if (getActiveMode() === 'userId') validateAndShowInlineErrorForActiveIdentifier();
  });
  mobileInputEl?.addEventListener('input', () => {
    try {
      const next = (mobileInputEl.value || '').replace(/\D/g, '');
      if (next !== mobileInputEl.value) mobileInputEl.value = next;
    } catch (_) { }
    if (getActiveMode() === 'mobile') validateAndShowInlineErrorForActiveIdentifier();
  });
});

// Extra safety: when window regains focus (common after logout), re-enable UI
window.addEventListener('focus', () => {
  setLoginUIState({ isBusy: false, isError: false });
});

emailTab.addEventListener('click', () => {
  clearLoginMessage();
  clearAllInlineErrors();
  resetCommonFieldsOnTabSwitch();
  setActiveLoginMode('email');
  applyRememberedToModeIfAvailable('email');
  try { loginForm?.classList.remove('hidden'); } catch (_) { }
  try { qrSection?.classList.add('hidden'); } catch (_) { }
});

userIdTab?.addEventListener('click', () => {
  clearLoginMessage();
  clearAllInlineErrors();
  resetCommonFieldsOnTabSwitch();
  setActiveLoginMode('userId');
  applyRememberedToModeIfAvailable('userId');
  try { loginForm?.classList.remove('hidden'); } catch (_) { }
  try { qrSection?.classList.add('hidden'); } catch (_) { }
});

mobileTab?.addEventListener('click', () => {
  clearLoginMessage();
  clearAllInlineErrors();
  resetCommonFieldsOnTabSwitch();
  setActiveLoginMode('mobile');
  applyRememberedToModeIfAvailable('mobile');
  try { loginForm?.classList.remove('hidden'); } catch (_) { }
  try { qrSection?.classList.add('hidden'); } catch (_) { }
});

// qrTab.addEventListener('click', () => {
//   qrTab.classList.add('active');
//   emailTab.classList.remove('active');
//   loginForm.classList.add('hidden');
//   qrSection.classList.remove('hidden');
// });

// Login form submit
loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();

  clearLoginMessage();

  const identifier = getActiveIdentifier();
  const mode = getActiveMode();
  const password = document.getElementById('password').value.trim();
  const captchaUserInput = captchaInput.value.trim();
  const loginBtn = loginForm.querySelector('.login-btn');
  const shouldRemember = !!rememberMeCheckbox?.checked;

  // If user opted out, clear stored credentials immediately.
  if (!shouldRemember) {
    await rememberMeClear();
  }

  const identifierValidation = validateAndShowInlineErrorForActiveIdentifier();
  if (!identifierValidation.ok) {
    resetLoginButton(loginBtn, true);
    return;
  }

  setLoginUIState({ isBusy: true, busyText: 'Validating CAPTCHA...', isError: false });

  try {
    // Step 1: CAPTCHA validation
    const isCaptchaValid = await validateCaptchaWithAPI(captchaUserInput);
    if (!isCaptchaValid) {
      showLoginMessage('Invalid CAPTCHA code. Please try again.', 'error');
      await refreshCaptchaCode();
      resetLoginButton(loginBtn);
      try { captchaInput?.focus(); } catch (_) { }
      return;
    }

    // Step 2: User authentication
    setLoginUIState({ isBusy: true, busyText: 'Authenticating...', isError: false });
    const authResult = await authenticateUser(identifier, password);

    if (!authResult.success) {
      showLoginMessage(`Login failed: ${authResult.message}`, 'error');
      await refreshCaptchaCode();
      resetLoginButton(loginBtn, true);
      try { document.getElementById('password')?.focus(); } catch (_) { }
      return;
    }

    // Save credentials only after a successful authentication.
    await rememberMeSave({ remember: shouldRemember, mode, identifier, password });
    rememberedCache = shouldRemember ? { remember: true, mode, identifier, password } : null;

    setLoginUIState({ isBusy: true, busyText: 'Fetching user details...', isError: false });
    loginBtn.style.background = 'linear-gradient(90deg, #28a745, #84c225)';
    

    const token = authResult.data.response?.table?.[0]?.token || authResult.data.token;
    const userinfo = authResult.data;

    if (!token) throw new Error('Token missing in authentication response');

    // Step 3: Fetch user details
    const userDetailsResult = await ApiService.getUserDetails(token, userinfo.encryptedJson);

    if (userDetailsResult.success) {
      loginBtn.textContent = 'Success! Opening OIS Sync...';
      
      // Let the UI paint the updated button state, then notify main to navigate.
      try {
        await new Promise((resolve) => requestAnimationFrame(() => resolve()));
      } catch (_) { }

      // Send exactly once (main process will navigate to Explorer)
      ipcRenderer.send('login-success', {
        authData: authResult.data,
        userDetails: userDetailsResult.data
      });
    } else {
      throw new Error(userDetailsResult.message || 'Failed to fetch user details');
    }

  } catch (error) {
    console.error('❌ Login process error:', error);
    showLoginMessage('An error occurred during login. Please try again.', 'error');
    await refreshCaptchaCode();
    resetLoginButton(loginBtn, true);
    try { document.getElementById('email')?.focus(); } catch (_) { }
  }
});

function resetLoginButton(btn, isError = false) {
  btn.textContent = 'Log In';
  btn.disabled = false;
  btn.style.background = isError
    ? 'linear-gradient(90deg, #dc3545, #e74c3c)'
    : 'linear-gradient(90deg, #0057b8, #84c225)';
  setTimeout(() => {
    btn.style.background = 'linear-gradient(90deg, #0057b8, #84c225)';
  }, 2000);

  // Ensure the whole form stays interactive after any error state
  setLoginUIState({ isBusy: false, isError: false });
}