const fs = require('fs');
const path = require('path');

class ConfigManager {
  constructor() {
    this.env = this.readActiveEnv() || process.env.NODE_ENV || 'local';
    // this.env = process.env.NODE_ENV || 'production';
    this.config = this.loadConfig();
  }

  getEnvDirCandidates() {
    const candidates = [];
    try {
      if (process && process.resourcesPath) {
        candidates.push(path.join(process.resourcesPath, 'env'));
      }
    } catch (e) {}
    candidates.push(path.join(__dirname, '..', '..', 'env'));
    return [...new Set(candidates)];
  }

  resolveEnvPath(fileName) {
    for (const envDir of this.getEnvDirCandidates()) {
      const candidate = path.join(envDir, fileName);
      if (fs.existsSync(candidate)) return candidate;
    }
    const fallbackDir = this.getEnvDirCandidates()[0] || path.join(__dirname, '..', '..', 'env');
    return path.join(fallbackDir, fileName);
  }

  readActiveEnv() {
    try {
      const activePath = this.resolveEnvPath('active.json');
      if (!fs.existsSync(activePath)) return null;
      const raw = fs.readFileSync(activePath, 'utf8').trim();
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (obj && (obj.NODE_ENV || obj.env)) {
        return obj.NODE_ENV || obj.env;
      }
      return null;
    } catch (err) {
      // Non-fatal: fall back to environment variable
      return null;
    }
  }

  loadConfig() {
    try {
      const configPath = this.resolveEnvPath(`${this.env}.json`);
      const singleEnvsPath = this.resolveEnvPath('environments.json');

      // 1) Prefer a dedicated per-environment file (env/{env}.json)
      if (fs.existsSync(configPath)) {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        return config;
      }

      // 2) Next, support a single environments.json containing multiple envs
      if (fs.existsSync(singleEnvsPath)) {
        const all = JSON.parse(fs.readFileSync(singleEnvsPath, 'utf8')) || {};
        const common = (all.common && typeof all.common === 'object') ? all.common : {};
        const envCfg = all[this.env];
        if (envCfg && typeof envCfg === 'object') {
          // Merge common + envCfg (envCfg wins). Normalize known keys.
          const merged = Object.assign({}, common, envCfg);
          if (merged.DMS && !merged.DMS_SERVICE_URL) merged.DMS_SERVICE_URL = merged.DMS;
          if (merged.SSO && !merged.SSO_SERVICE_URL) merged.SSO_SERVICE_URL = merged.SSO;
          merged.ENVIRONMENT = this.env;
          // ...existing code...
          return merged;
        }
        console.warn(`environments.json found but no entry for '${this.env}': ${singleEnvsPath}. Falling back to local.json`);
      }

      // 3) Fall back to local.json (existing behavior)
      const fallbackPath = this.resolveEnvPath('local.json');
      if (fs.existsSync(fallbackPath)) {
        const config = JSON.parse(fs.readFileSync(fallbackPath, 'utf8'));
        return config;
      }

      throw new Error('No configuration file found');
    } catch (error) {
      console.error('❌ Error loading configuration:', error);
      throw error;
    }
  }

  get(key) {
    return this.config[key];
  }

  getApiUrl(endpoint = '') {
    const baseUrl = this.config.DMS_SERVICE_URL || this.config.API_BASE_URL;
    return endpoint ? `${baseUrl}${endpoint}` : baseUrl;
  }

  getHeaders() {
    return {
      'Authorization': this.config.AUTH_TOKEN,
      'Content-Type': 'application/json',
    };
  }

  isProduction() {
    return this.env === 'production';
  }

  isDevelopment() {
    return this.env === 'local' || this.env === 'development';
  }

  isStaging() {
    return this.env === 'staging';
  }

  // Version management methods
  getVersion() {
    return this.config.APP_VERSION || '1.0.0';
  }

  getBuild() {
    return this.config.APP_BUILD || 'unknown-build';
  }

  getApiVersion() {
    return this.config.API_VERSION || 'v1';
  }

  getReleaseDate() {
    return this.config.RELEASE_DATE || new Date().toISOString().split('T')[0];
  }

  getFullVersionInfo() {
    return {
      version: this.getVersion(),
      build: this.getBuild(),
      apiVersion: this.getApiVersion(),
      releaseDate: this.getReleaseDate(),
      environment: this.config.ENVIRONMENT
    };
  }

  displayVersionInfo() {
    const versionInfo = this.getFullVersionInfo();
    return versionInfo;
  }
}

module.exports = new ConfigManager();