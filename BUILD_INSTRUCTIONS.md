# OIS Sync - Build Instructions

## Prerequisites

### For Windows Builds
- Node.js 16+ 
- npm or yarn
- Windows 10/11

### For macOS Builds
- macOS 10.15+ (Catalina or newer)
- Node.js 16+
- npm or yarn
- Xcode Command Line Tools

### For Linux Builds
- Ubuntu 18.04+ / CentOS 7+ / Similar Linux distribution
- Node.js 16+
- npm or yarn

## Setup

1. Clone the repository
2. Install dependencies:
   ```bash
   npm install
   ```

## Build Commands

### Development
```bash
# Start in development mode
npm run dev

# Start with specific environment
npm run start:local
npm run start:staging
npm run start:prod
```

### Production Builds

#### Windows Only
```bash
npm run build:win
# Creates installer in dist/ folder
```

#### macOS Only  
```bash
npm run build:mac
# Creates .dmg and .zip files in dist/ folder
# Supports both Intel (x64) and Apple Silicon (arm64)
```

#### Linux Only
```bash
npm run build:linux
# Creates .AppImage and .deb files in dist/ folder
```

#### All Platforms
```bash
npm run build:all
# Builds for Windows, macOS, and Linux
```

## macOS Specific Requirements

### Icon File
You need to create a `.icns` file for macOS:
- Convert your `assets/logo.png` to `assets/logo.icns`
- Use tools like:
  - Image2icon (Mac App Store)
  - Online converters
  - Command line: `iconutil` (built into macOS)

### Code Signing (Optional but Recommended)
For distribution outside the Mac App Store:
1. Get an Apple Developer ID certificate
2. Update package.json with your certificate info:
   ```json
   "mac": {
     "identity": "Developer ID Application: Your Name (TEAM_ID)"
   }
   ```

### Notarization (Required for Gatekeeper)
For apps distributed outside Mac App Store:
```bash
# After building, notarize with Apple
npm install -g electron-notarize
# Follow Apple's notarization process
```

## Output Files

### Windows
- `dist/OISSync Setup 1.0.0.exe` - NSIS installer

### macOS
- `dist/NexaVault-1.0.0.dmg` - Disk image for distribution
- `dist/NexaVault-1.0.0-mac.zip` - Zip archive
- Universal build supports both Intel and Apple Silicon Macs

### Linux
- `dist/NexaVault-1.0.0.AppImage` - Portable application
- `dist/nexavault_1.0.0_amd64.deb` - Debian package

## Platform-Specific Features

### Windows
- Auto-launch on startup
- System tray integration
- Quick Access folder pinning

### macOS  
- Dock integration
- Native notifications
- Finder integration
- Retina display support

### Linux
- System tray (where supported)
- Native notifications
- Desktop integration

## Troubleshooting

### macOS Build Issues
1. **Icon not found**: Create `assets/logo.icns` from your PNG
2. **Signing errors**: Remove signing config if not code signing
3. **Permission errors**: Ensure entitlements.mac.plist exists

### Windows Build Issues  
1. **Icon issues**: Ensure `assets/logo.png` exists and is square
2. **NSIS errors**: Check Windows-specific build config

### General Issues
1. **Node version**: Ensure Node.js 16+ is installed
2. **Dependencies**: Run `npm install` or `npm ci` for clean install
3. **Disk space**: Ensure adequate disk space for builds (2GB+ recommended)

## Environment Variables

Set these before building if needed:
```bash
# Skip code signing on macOS
export CSC_IDENTITY_AUTO_DISCOVERY=false

# Build for specific architecture only
export npm_config_target_arch=x64
# or
export npm_config_target_arch=arm64
```