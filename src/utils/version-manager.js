const fs = require('fs');
const path = require('path');

class VersionManager {
  constructor() {
    this.envDir = path.join(__dirname, '..', '..', 'env');
    this.packageJsonPath = path.join(__dirname, '..', '..', 'package.json');
  }

  // Update version in all environment files
  updateAllEnvironments(newVersion, buildNumber = null) {
    const environments = ['local', 'staging', 'production'];
    const releaseDate = new Date().toISOString().split('T')[0];
    
    environments.forEach(env => {
      this.updateEnvironmentVersion(env, newVersion, buildNumber, releaseDate);
    });

    // Also update package.json
    this.updatePackageVersion(newVersion);
  }

  // Update version in specific environment
  updateEnvironmentVersion(environment, version, buildNumber = null, releaseDate = null) {
    const filePath = path.join(this.envDir, `${environment}.json`);
    
    if (!fs.existsSync(filePath)) {
      return;
    }

    try {
      const config = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      
      // Update version info
      config.APP_VERSION = version;
      config.RELEASE_DATE = releaseDate || new Date().toISOString().split('T')[0];
      
      if (buildNumber) {
        config.APP_BUILD = `${environment}-build-${buildNumber}`;
      }

      // Add environment suffix for non-production
      if (environment !== 'production' && !version.includes('-')) {
        config.APP_VERSION = `${version}-${environment}`;
      }

      fs.writeFileSync(filePath, JSON.stringify(config, null, 2));
      
    } catch (error) {
      console.error(`❌ Error updating ${environment} environment:`, error);
    }
  }

  // Update package.json version
  updatePackageVersion(version) {
    try {
      const packageJson = JSON.parse(fs.readFileSync(this.packageJsonPath, 'utf8'));
      packageJson.version = version;
      fs.writeFileSync(this.packageJsonPath, JSON.stringify(packageJson, null, 2));
    } catch (error) {
      console.error('❌ Error updating package.json:', error);
    }
  }

  // Get current versions from all environments
  getAllVersions() {
    const environments = ['local', 'staging', 'production'];
    const versions = {};

    environments.forEach(env => {
      const filePath = path.join(this.envDir, `${env}.json`);
      if (fs.existsSync(filePath)) {
        try {
          const config = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          versions[env] = {
            version: config.APP_VERSION,
            build: config.APP_BUILD,
            releaseDate: config.RELEASE_DATE
          };
        } catch (error) {
          versions[env] = { error: error.message };
        }
      }
    });

    return versions;
  }

  // Display current versions
  displayVersions() {
    const versions = this.getAllVersions();
    Object.keys(versions).forEach(env => {
      const envData = versions[env];
    });
  }

  // Increment version (patch, minor, major)
  incrementVersion(type = 'patch') {
    try {
      const packageJson = JSON.parse(fs.readFileSync(this.packageJsonPath, 'utf8'));
      const currentVersion = packageJson.version;
      const [major, minor, patch] = currentVersion.split('.').map(Number);
      
      let newVersion;
      switch (type) {
        case 'major':
          newVersion = `${major + 1}.0.0`;
          break;
        case 'minor':
          newVersion = `${major}.${minor + 1}.0`;
          break;
        case 'patch':
        default:
          newVersion = `${major}.${minor}.${patch + 1}`;
          break;
      }

      this.updateAllEnvironments(newVersion, String(Date.now()).slice(-6));
      return newVersion;
      
    } catch (error) {
      return null;
    }
  }
}

// CLI usage
if (require.main === module) {
  const versionManager = new VersionManager();
  const args = process.argv.slice(2);
  
  if (args.length === 0) {
    versionManager.displayVersions();
  } else {
    const command = args[0];
    
    switch (command) {
      case 'show':
        versionManager.displayVersions();
        break;
        
      case 'update':
        if (args[1]) {
          const buildNumber = args[2] || null;
          versionManager.updateAllEnvironments(args[1], buildNumber);
        } else {
          console.log();
        }
        break;
        
      case 'increment':
        const type = args[1] || 'patch';
        const newVersion = versionManager.incrementVersion(type);
        if (newVersion) {
          console.log();
        }
        break;
        
      default:
    }
  }
}

module.exports = VersionManager;