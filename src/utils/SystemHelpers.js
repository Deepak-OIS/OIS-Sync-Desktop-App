// SystemHelpers.js - System-level helper functions
const { exec } = require("child_process");
const { Notification } = require("electron");

class SystemHelpers {
  static showNotification(title, body) {
    try {
      new Notification({ title, body }).show();
    } catch (err) {
      console.error("⚠️ Notification error:", err?.message || err);
    }
  }

  static pinFolderToQuickAccess(folderPath) {
    if (process.platform !== "win32") return;
    const escapedPath = folderPath.replace(/\\/g, "\\\\");
    const script = `
      $path = "${escapedPath}"
      (New-Object -ComObject Shell.Application).NameSpace($path).Self.InvokeVerb("Pin to Quick access")
    `;
    exec(`powershell -command "${script}"`, (err) => {
      if (err) {
      } else {
      }
    });
  }

  static setFolderIcon(folderPath, iconPath) {
    if (process.platform !== "win32") return;
    const fs = require("fs");
    const path = require("path");
    const iniPath = path.join(folderPath, "desktop.ini");
    const iconName = path.basename(iconPath);
    const iniContent = `; This file sets a custom icon for the folder\n[.ShellClassInfo]\nIconResource=${iconName},0\n`;
    try {
      // Copy icon to folder if not already there
      const destIconPath = path.join(folderPath, iconName);
      if (!fs.existsSync(destIconPath)) {
        fs.copyFileSync(iconPath, destIconPath);
      }
      fs.writeFileSync(iniPath, iniContent);
      // Set system and hidden attributes on desktop.ini and folder
      exec(`attrib +s +h "${iniPath}"`);
      exec(`attrib +s "${folderPath}"`);
    } catch (err) {
      console.warn("⚠️ Could not set folder icon:", err.message);
    }
  }
}

module.exports = SystemHelpers;