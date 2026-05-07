const path = require('path');
const config = require(path.join(__dirname, 'config'));

function normalize(url) {
  if (!url) return url;
  return url.replace(/\/+$/, '');
}

function getDmsBase() {
  const cfg = config.get('DMS_SERVICE_URL') || config.get('API_BASE_URL');
  if (cfg) return normalize(cfg);
  if (config.get && config.get('DEBUG')) {
    try { console.warn('[apiBase] getDmsBase: no DMS_SERVICE_URL or API_BASE_URL configured.'); } catch (e) {}
  }
  return null;
}

function getSsoBase() {
  const cfg = config.get('UMM_SERVICE_URL') || config.get('SSO_SERVICE_URL') || config.get('API_BASE_URL');
  if (cfg) return normalize(cfg);

  if (config.get && config.get('DEBUG')) {
    try { console.warn('[apiBase] getSsoBase: no UMM_SERVICE_URL, SSO_SERVICE_URL or API_BASE_URL configured.'); } catch (e) {}
  }
  return null;
}

module.exports = {
  getDmsBase,
  getSsoBase
};
