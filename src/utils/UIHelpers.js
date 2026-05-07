/**
 * UI Helper utility for common UI operations and DOM manipulations
 * Centralizes UI-related functions for better code organization
 */
class UIHelpers {
  /**
   * Button state management for loading, success, and error states
   */
  static ButtonStates = {
    NORMAL: 'normal',
    LOADING: 'loading',
    SUCCESS: 'success',
    ERROR: 'error'
  };

  /**
   * Update button state with text and styling
   * @param {HTMLElement} button - The button element
   * @param {string} state - Button state (normal, loading, success, error)
   * @param {string} text - Button text
   * @param {Object} options - Additional options
   */
  static updateButtonState(button, state, text, options = {}) {
    if (!button) return;

    button.textContent = text;

    switch (state) {
      case this.ButtonStates.NORMAL:
        button.disabled = false;
        button.style.background = options.normalColor || 'linear-gradient(90deg, #0057b8, #84c225)';
        break;
        
      case this.ButtonStates.LOADING:
        button.disabled = true;
        button.style.background = options.loadingColor || 'linear-gradient(90deg, #6c757d, #adb5bd)';
        break;
        
      case this.ButtonStates.SUCCESS:
        button.disabled = false;
        button.style.background = options.successColor || 'linear-gradient(90deg, #28a745, #84c225)';
        break;
        
      case this.ButtonStates.ERROR:
        button.disabled = false;
        button.style.background = options.errorColor || 'linear-gradient(90deg, #dc3545, #e74c3c)';
        
        // Auto-reset to normal state after specified time
        if (options.autoReset !== false) {
          setTimeout(() => {
            this.updateButtonState(button, this.ButtonStates.NORMAL, options.resetText || 'Log In');
          }, options.resetDelay || 2000);
        }
        break;
    }
  }

  /**
   * Show/hide elements with optional animation
   * @param {HTMLElement} element - Element to show/hide
   * @param {boolean} show - True to show, false to hide
   * @param {string} hiddenClass - CSS class for hidden state (default: 'hidden')
   */
  static toggleElement(element, show, hiddenClass = 'hidden') {
    if (!element) return;

    if (show) {
      element.classList.remove(hiddenClass);
    } else {
      element.classList.add(hiddenClass);
    }
  }

  /**
   * Switch between tabs
   * @param {HTMLElement} activeTab - Tab to activate
   * @param {HTMLElement} inactiveTab - Tab to deactivate
   * @param {HTMLElement} activeContent - Content to show
   * @param {HTMLElement} inactiveContent - Content to hide
   * @param {string} activeClass - CSS class for active state (default: 'active')
   * @param {string} hiddenClass - CSS class for hidden state (default: 'hidden')
   */
  static switchTabs(activeTab, inactiveTab, activeContent, inactiveContent, activeClass = 'active', hiddenClass = 'hidden') {
    // Update tab states
    if (activeTab) activeTab.classList.add(activeClass);
    if (inactiveTab) inactiveTab.classList.remove(activeClass);
    
    // Update content visibility
    this.toggleElement(activeContent, true, hiddenClass);
    this.toggleElement(inactiveContent, false, hiddenClass);
  }

  /**
   * Display CAPTCHA image
   * @param {HTMLElement} container - Container element for CAPTCHA
   * @param {string} imageBase64 - Base64 image data
   * @param {Object} options - Styling options
   */
  static displayCaptcha(container, imageBase64, options = {}) {
    if (!container || !imageBase64) return;

    const style = `
      max-width: ${options.maxWidth || '150px'};
      height: ${options.height || '40px'};
      border: ${options.border || '1px solid #ccc'};
      border-radius: ${options.borderRadius || '4px'};
    `;

    container.innerHTML = `<img src="${imageBase64}" alt="CAPTCHA" style="${style}">`;
  }

  /**
   * Show loading state for CAPTCHA
   * @param {HTMLElement} container - Container element
   * @param {HTMLElement} refreshButton - Refresh button element
   * @param {string} loadingText - Loading text (default: 'Loading...')
   */
  static showCaptchaLoading(container, refreshButton, loadingText = 'Loading...') {
    if (container) container.textContent = loadingText;
    if (refreshButton) refreshButton.disabled = true;
  }

  /**
   * Hide loading state for CAPTCHA
   * @param {HTMLElement} refreshButton - Refresh button element
   */
  static hideCaptchaLoading(refreshButton) {
    if (refreshButton) refreshButton.disabled = false;
  }

  /**
   * Clear input field value
   * @param {HTMLElement} input - Input element
   */
  static clearInput(input) {
    if (input) input.value = '';
  }

  /**
   * Get trimmed input value
   * @param {HTMLElement} input - Input element
   * @returns {string} Trimmed input value
   */
  static getInputValue(input) {
    return input ? input.value.trim() : '';
  }

  /**
   * Show alert message (can be extended to use custom modal)
   * @param {string} message - Message to display
   * @param {string} type - Alert type (info, success, warning, error)
   */
  static showAlert(message, type = 'info') {
    // For now using browser alert, can be extended to use custom modals
    alert(message);
  }

  /**
   * Add event listener with error handling
   * @param {HTMLElement} element - Element to attach listener to
   * @param {string} event - Event type
   * @param {Function} handler - Event handler function
   * @param {Object} options - Event listener options
   */
  static addEventListenerSafe(element, event, handler, options = {}) {
    if (!element || !handler) return;

    try {
      element.addEventListener(event, handler, options);
    } catch (error) {
      console.error(`Error adding event listener for ${event}:`, error);
    }
  }

  /**
   * Validate form inputs
   * @param {Object} inputs - Object with input elements and their validation rules
   * @returns {Object} Validation result with isValid boolean and errors array
   */
  static validateInputs(inputs) {
    const errors = [];
    
    for (const [fieldName, config] of Object.entries(inputs)) {
      const { element, required = false, minLength = 0, pattern = null } = config;
      const value = this.getInputValue(element);
      
      if (required && !value) {
        errors.push(`${fieldName} is required`);
        continue;
      }
      
      if (value && minLength > 0 && value.length < minLength) {
        errors.push(`${fieldName} must be at least ${minLength} characters`);
      }
      
      if (value && pattern && !pattern.test(value)) {
        errors.push(`${fieldName} format is invalid`);
      }
    }
    
    return {
      isValid: errors.length === 0,
      errors
    };
  }

  /**
   * Debounce function for performance optimization
   * @param {Function} func - Function to debounce
   * @param {number} wait - Wait time in milliseconds
   * @returns {Function} Debounced function
   */
  static debounce(func, wait) {
    let timeout;
    return function executedFunction(...args) {
      const later = () => {
        clearTimeout(timeout);
        func(...args);
      };
      clearTimeout(timeout);
      timeout = setTimeout(later, wait);
    };
  }
}

module.exports = UIHelpers;