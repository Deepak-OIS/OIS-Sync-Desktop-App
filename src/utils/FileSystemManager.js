// FileSystemManager.js - Handles file system operations and folder structure creation
const fs = require("fs");
const path = require("path");
const { app } = require("electron");
const axios = require("axios");
const apiBase = require(path.join(__dirname, '../config/apiBase'));

class FileSystemManager {
  constructor() {
    this.localSyncDir = path.join(app.getPath("home"), "OIS Sync");
    this.initializeLocalSyncDir();
  }

  initializeLocalSyncDir() {
    if (!fs.existsSync(this.localSyncDir)) {
      fs.mkdirSync(this.localSyncDir, { recursive: true });
    }
    console.log("🏠 Home Path:", app.getPath("home"));
    console.log("📁 Expected Sync Directory:", this.localSyncDir);
  }

  getLocalSyncDir() {
    return this.localSyncDir;
  }

  async buildLocalFolderTree(folders, parentPath, companyId) {
    for (const folder of folders) {
      // Support variations in casing from API
      const folderName =
        folder.CategoryName || folder.FolderName || folder.Name || 
        folder.categoryName || folder.name || `Folder_${folder.CategoryId || folder.FolderId || folder.id || 'X'}`;
      const safeFolderName = folderName.replace(/[<>:"/\\|?*]/g, "_");
      const folderPath = path.join(parentPath, safeFolderName);

      if (!fs.existsSync(folderPath)) {
        fs.mkdirSync(folderPath, { recursive: true });
        console.log(`📁 Created: ${folderPath}`);
      }

      // Write small metadata file
      const metadata = {
        folderId: folder.CategoryId || folder.FolderId || folder.id || null,
        folderName,
        companyId,
        createdAt: new Date().toISOString(),
      };
      try {
        fs.writeFileSync(path.join(folderPath, ".nexavault-folder-info.json"), JSON.stringify(metadata, null, 2));
      } catch (err) {
        console.warn("⚠️ could not write metadata:", err.message);
      }

      // Recurse children - support children / Children / children array shapes
      const children = folder.children || folder.Children || folder.childs || [];
      if (Array.isArray(children) && children.length > 0) {
        await this.buildLocalFolderTree(children, folderPath, companyId);
      }
    }
  }

  async createUserMyFolderStructureFromSession(sessionData) {
    try {
      console.log("🏗️ createUserMyFolderStructureFromSession start");
      // Try several common shapes for token & company list
      const token =
        sessionData?.userDetails?.data?.dmsToken ||
        sessionData?.userDetails?.dmsToken ||
        sessionData?.dmsToken ||
        sessionData?.token ||
        sessionData?.accessToken;

      const companyList =
        sessionData?.userDetails?.data?.companyList ||
        sessionData?.userDetails?.companyList ||
        sessionData?.companyList ||
        sessionData?.companies ||
        [];

      if (!token) {
        console.warn("⚠️ DMS token missing in sessionData - skipping server fetch");
        return;
      }
      if (!Array.isArray(companyList) || companyList.length === 0) {
        console.warn("⚠️ companyList empty in sessionData - skipping server fetch");
        return;
      }

      const dmsBaseUrl = apiBase.getDmsBase();

      for (const c of companyList) {
        const companyId = c.company.companyId || c.companyId || c.id;
        const companyName = c.company.name || c.companyName || c.name || `Company_${companyId}`;
        const folderSafeName = `${companyName}_${companyId}`.replace(/[<>:"/\\|?*]/g, "_");
        const companyFolderPath = path.join(this.localSyncDir, folderSafeName);

        if (!fs.existsSync(companyFolderPath)) fs.mkdirSync(companyFolderPath, { recursive: true });

        console.log(`🏢 Fetching folders for ${companyName} (${companyId})`);
        try {
          const url = `${dmsBaseUrl}/Category/user-myfolder-left?companyId=${companyId}&level=2`;
          const resp = await axios.get(url, { headers: { Authorization: token } });
          const data = resp.data || resp.data?.data || [];
          const folders = Array.isArray(data) ? data : (data?.data || []);
          if (!folders || !folders.length) {
            console.warn(`⚠️ No folders returned for ${companyName}`);
            continue;
          }
          await this.buildLocalFolderTree(folders, companyFolderPath, companyId);
          console.log(`✅ Created local tree for ${companyName}`);
        } catch (err) {
          console.warn(`⚠️ Failed to fetch/create folders for ${companyName}:`, err.message || err);
        }
      }
      console.log("✅ createUserMyFolderStructureFromSession finished");
    } catch (err) {
      console.error("❌ createUserMyFolderStructureFromSession error:", err?.message || err);
    }
  }

  findTargetFolderPath(targetFolderId) {
    const findInDirectory = (dir, targetFolderId) => {
      if (!fs.existsSync(dir)) return null;
      
      try {
        const items = fs.readdirSync(dir, { withFileTypes: true });
        
        for (const item of items) {
          if (item.isDirectory()) {
            const itemPath = path.join(dir, item.name);
            
            // Check for both types of metadata files
            const metadataFile1 = path.join(itemPath, ".nexavault-folder-info.json");
            const metadataFile2 = path.join(itemPath, ".nexavault-info.json");
            
            // Check if this folder has metadata matching our target
            for (const metadataFile of [metadataFile1, metadataFile2]) {
              if (fs.existsSync(metadataFile)) {
                try {
                  const metadata = JSON.parse(fs.readFileSync(metadataFile, 'utf8'));
                  if (metadata.folderId == targetFolderId) { // Use == for flexible comparison
                    console.log(`🎯 Found target folder: ${itemPath}`);
                    return itemPath;
                  }
                } catch (err) {
                  console.warn(`⚠️ Could not read metadata for ${itemPath}:`, err.message);
                }
              }
            }
            
            // Recursively search subdirectories
            const found = findInDirectory(itemPath, targetFolderId);
            if (found) return found;
          }
        }
      } catch (err) {
        console.warn(`⚠️ Error scanning directory ${dir}:`, err.message);
      }
      
      return null;
    };

    return findInDirectory(this.localSyncDir, targetFolderId);
  }

  createFallbackFolder(folderId, folderName) {
    const fallbackFolderName = `SyncFolder_${folderId}`;
    const targetPath = path.join(this.localSyncDir, "SyncedDocuments", fallbackFolderName);
    
    if (!fs.existsSync(targetPath)) {
      fs.mkdirSync(targetPath, { recursive: true });
      console.log(`📁 Created fallback download folder: ${targetPath}`);
      
      // Write metadata for future reference
      const metadata = {
        folderId: folderId,
        folderName: folderName || fallbackFolderName,
        createdAt: new Date().toISOString(),
        note: "Fallback folder created during document sync"
      };
      fs.writeFileSync(path.join(targetPath, ".nexavault-info.json"), JSON.stringify(metadata, null, 2));
    }
    
    return targetPath;
  }

  createTreeStructure(folders, parentPath, companyName = "", companyId = "") {
    const createTree = (folders, parent) => {
      for (const f of folders) {
        if (!f || typeof f !== "object") continue;
        const displayName =
          f.CategoryName || f.name || f.categoryName || `Folder_${f.CategoryId || f.id || f.categoryId || "X"}`;
        const safe = displayName.replace(/[<>:"/\\|?*]/g, "_");
        const p = path.join(parent, safe);
        if (!fs.existsSync(p)) {
          fs.mkdirSync(p, { recursive: true });
          console.log("📁 Created:", p);
        }

        const folderId = f.id ?? f.CategoryId ?? f.FolderId ?? f.categoryId ?? null;
        const metadata = {
          folderId,
          folderName: displayName,
          companyId: companyId || undefined,
          companyName: companyName || undefined,
          hierarchyPath: displayName,
          createdAt: new Date().toISOString(),
        };

        // Always write so existing dirs (e.g. mkdir from elsewhere) still get metadata.
        try {
          fs.writeFileSync(
            path.join(p, ".nexavault-folder-info.json"),
            JSON.stringify(metadata, null, 2)
          );
        } catch (err) {
          console.warn("⚠️ could not write .nexavault-folder-info.json:", p, err.message);
        }

        const children = f.children || f.Children || [];
        if (Array.isArray(children) && children.length) createTree(children, p);
      }
    };
    createTree(folders, parentPath);
  }
}

module.exports = FileSystemManager;