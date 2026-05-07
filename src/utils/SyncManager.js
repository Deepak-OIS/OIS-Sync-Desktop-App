// SyncManager.js - Handles document synchronization and session management
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const { Notification } = require("electron");
const apiBase = require(path.join(__dirname, '../config/apiBase'));
const DocumentSyncStateStore = require('./DocumentSyncStateStore');

function getFileExtension(fileName = "") {
  const normalized = String(fileName || '').split(/[?#]/)[0];
  const baseName = path.basename(normalized);
  const ext = path.extname(baseName);
  return ext ? ext.slice(1).toLowerCase() : "";
}

function getDocumentLocalFileName(doc = {}) {
  const primaryName = String(
    doc.name || doc.DocumentName || doc.documentName || doc.fileName || doc.FileName || ''
  ).trim();

  if (getFileExtension(primaryName)) {
    return primaryName;
  }

  const fallbackExt = [
    doc.url,
    doc.originalUrl,
    doc.documentUrl,
    doc.fileUrl,
    doc.fileName,
    doc.FileName
  ]
    .map((value) => getFileExtension(value))
    .find(Boolean);

  if (primaryName && fallbackExt) {
    return `${primaryName}.${fallbackExt}`;
  }

  if (primaryName) {
    return primaryName;
  }

  const fallbackId = doc.id ? `document_${doc.id}` : 'document';
  return fallbackExt ? `${fallbackId}.${fallbackExt}` : fallbackId;
}

class SyncManager {
  constructor(windowManager, fileSystemManager, fileWatcherManager = null) {
    this.windowManager = windowManager;
    this.fileSystemManager = fileSystemManager;
    this.fileWatcherManager = fileWatcherManager;
    this.sessionDataCache = null;
    this.currentSyncFolderId = null;
    this.syncInProgress = false;
  }

  showNotification(title, body) {
    try {
      new Notification({ title, body }).show();
    } catch (err) {
      console.error("⚠️ Notification error:", err?.message || err);
    }
  }

  setSessionData(sessionData) {
    this.sessionDataCache = sessionData;
  }

  getSessionData() {
    return this.sessionDataCache;
  }

  setCurrentSyncFolderId(folderId) {
    this.currentSyncFolderId = folderId;
  }

  getCurrentSyncFolderId() {
    return this.currentSyncFolderId;
  }

  clearSessionData() {
    this.sessionDataCache = null;
    this.currentSyncFolderId = null;
  }

  tryStartSync() {
    // Only start sync if we have the required data
    if (this.currentSyncFolderId && this.sessionDataCache) {
      this.startSyncProcess();
    } else {
    }
  }

  async startSyncProcess() {
    if (this.syncInProgress) {
      return;
    }
    if (this.windowManager.isWindowDestroyed()) {
      console.error("❌ Main window not available");
      return;
    }

    this.syncInProgress = true;
    this.showNotification("Sync Started", "Fetching folder documents...");

    try {
      const localData = await this.windowManager.executeJavaScript(`
        ({
          token: localStorage.getItem('session.dmsToken'),
          companyId: localStorage.getItem('session.selectedCompanyId'),
          coreAppId: localStorage.getItem('session.dmsAppId'),
          userData: JSON.parse(localStorage.getItem('userData') || '{}')
        })
      `);

      const token = localData?.token;
      const companyId = localData?.companyId;
      const coreAppId = localData?.coreAppId;
      const userData = localData?.userData || {};
      const clientId = userData?.userDetails?.ClientId || userData?.clientId || "CL000001";

      if (!token || !companyId || !clientId || !this.currentSyncFolderId) {
        console.error("❌ Missing required sync info:", { token, companyId, clientId, currentSyncFolderId: this.currentSyncFolderId });
        this.showNotification("Sync Error", "Missing folder or authentication data");
        this.syncInProgress = false;
        return;
      }

      const dmsBaseUrl = apiBase.getDmsBase();

      // Folder space
      let folderSpace = 0;
      try {
        const folderSpaceApi = `${dmsBaseUrl}/Document/Folderspace/${this.currentSyncFolderId}`;
        const res = await axios.get(folderSpaceApi, { headers: { Authorization: token } });
        folderSpace = res.data?.space || 0;
         
      } catch (err) {
        console.warn("⚠️ Folder space API failed:", err.message || err);
      }

      // Document list
      const params = new URLSearchParams({
        Fields: "",
        OrderBy: "CreatedDate desc",
        PageSize: 10,
        Skip: 0,
        SearchQuery: "",
        categoryId: this.currentSyncFolderId,
        Phase: "MyFolders",
        companyId,
        clientId,
        coreApplicationId: coreAppId,
      });

      const listUrl = `${dmsBaseUrl}/DocumentLibraries?${params}`;
      const { data } = await axios.get(listUrl, { headers: { Authorization: token } });
      const docs = data || [];

       

      // Find the target folder path based on currentSyncFolderId
      let targetDownloadPath = this.fileSystemManager.findTargetFolderPath(this.currentSyncFolderId);
      
      if (!targetDownloadPath) {
        console.warn(`⚠️ Could not find folder with ID ${this.currentSyncFolderId}, creating fallback folder`);
        // targetDownloadPath = this.fileSystemManager.createFallbackFolder(this.currentSyncFolderId, `SyncFolder_${this.currentSyncFolderId}`);
      }

       

      // Download documents to the correct folder
      let downloadedCount = 0;
      let skippedCount = 0;
      let overwrittenCount = 0;
      let errorCount = 0;

      for (const doc of data) {
        try {
          const fileName = getDocumentLocalFileName(doc);
          if (!fileName) {
            console.warn(`⚠️ Skipping document with no name: ${JSON.stringify(doc)}`);
            skippedCount++;
            continue;
          }

          // Sanitize filename to prevent path issues
          const safeFileName = fileName.replace(/[<>:"/\\|?*]/g, "_");
          const filePath = path.join(targetDownloadPath, safeFileName);
          
          // Skip if file already exists with same size (basic deduplication)
          if (fs.existsSync(filePath)) {
             
            skippedCount++;
            continue;
          }

           
          
          const downloadUrl = `${dmsBaseUrl}/document/${doc.id}/download?isVersion=false`;
          const response = await axios.get(downloadUrl, { 
            headers: { Authorization: token }, 
            responseType: "arraybuffer",
            timeout: 30000 // 30 second timeout
          });

          // Prevent file watcher from uploading this server->local download back to the server.
          try {
            if (this.fileWatcherManager && typeof this.fileWatcherManager.ignoreNextChanges === 'function') {
              this.fileWatcherManager.ignoreNextChanges(filePath, { ttlMs: 30000, count: 3, reason: 'sync-download' });
            }
          } catch (_) { }
          
          fs.writeFileSync(filePath, response.data);
          DocumentSyncStateStore.markDownloadSuccess({
            folderPath: targetDownloadPath,
            doc,
            localFilePath: filePath
          });
          downloadedCount++;
           
          
        } catch (err) {
          console.error(`❌ Failed to download: ${doc.name || doc.DocumentName || 'Unknown'}`, err.response?.status, err.message || err);
          errorCount++;
          
          // If it's a 500 error, log more details
          if (err.response?.status === 500) {
            console.error(`🔍 Document details:`, {
              id: doc.id,
              name: doc.name || doc.DocumentName,
              downloadUrl: `${dmsBaseUrl}/document/${doc.id}/download?isVersion=false`
            });
          }
        }
      }

      const downloadSummary = `Downloaded: ${downloadedCount}, Skipped: ${skippedCount}, Errors: ${errorCount}`;
       

      this.windowManager.sendToRenderer("sync-complete", { 
        success: true, 
        folderId: this.currentSyncFolderId, 
        totalDocuments: docs.length, 
        folderSpace, 
        documents: docs,
        downloadStats: {
          downloaded: downloadedCount,
          skipped: skippedCount,
          errors: errorCount
        }
      });

      this.showNotification("Sync Complete", `${downloadSummary} from ${docs.length} documents`);
    } catch (err) {
      console.error("❌ Sync failed:", err?.message || err);
      this.showNotification("Sync Failed", err?.message || String(err));
    } finally {
      this.syncInProgress = false;
    }
  }

  async syncDocuments(syncData) {
    try {
       

      if (!syncData.documents || !Array.isArray(syncData.documents) || !syncData.documents.length) {
        return { success: false, error: "No documents to sync." };
      }

      if (!syncData.token) {
        return { success: false, error: "No authentication token provided." };
      }

      // Find the appropriate folder path in the local sync directory
      let targetFolderPath = this.fileSystemManager.findTargetFolderPath(syncData.folderId);
      
      if (!targetFolderPath) {
        console.warn(`⚠️ Could not find folder with ID ${syncData.folderId} in local structure`);
        // targetFolderPath = this.fileSystemManager.createFallbackFolder(syncData.folderId, syncData.folderName);
      }

       

      let downloadedCount = 0;
      let skippedCount = 0;
      let overwrittenCount = 0;
      let errorCount = 0;

      // Download each document
      for (const doc of syncData.documents) {
        try {
          const fileName = getDocumentLocalFileName(doc);
          // sanitize filename
          const safeFileName = String(fileName).replace(/[<>:\"/\\|?*]/g, "_");
          const filePath = path.join(targetFolderPath, safeFileName);
          const shouldOverwrite = syncData && syncData.overwrite === true;

          // If file exists and we are not overwriting, skip
          if (fs.existsSync(filePath) && !shouldOverwrite) {
             
            skippedCount++;
            continue;
          }
          const response = await axios.get(doc.downloadUrl, {
            headers: { Authorization: syncData.token },
            responseType: "arraybuffer"
          });

          // Prevent file watcher from uploading this server->local download back to the server.
          try {
            if (this.fileWatcherManager && typeof this.fileWatcherManager.ignoreNextChanges === 'function') {
              this.fileWatcherManager.ignoreNextChanges(filePath, { ttlMs: 30000, count: 3, reason: 'sync-download' });
            }
          } catch (_) { }

          fs.writeFileSync(filePath, response.data);
          DocumentSyncStateStore.markDownloadSuccess({
            folderPath: targetFolderPath,
            doc,
            localFilePath: filePath
          });
          if (fs.existsSync(filePath) && shouldOverwrite) {
            overwrittenCount++;
             
          } else {
            downloadedCount++;
             
          }
          
        } catch (err) {
          console.error(`❌ Failed to download ${doc.name}:`, err.message);
          errorCount++;
        }
      }
      const message = `Downloaded ${downloadedCount} documents, overwritten ${overwrittenCount}, skipped ${skippedCount}, failed ${errorCount}`;

      return {
        success: true,
        message,
        stats: {
          downloaded: downloadedCount,
          overwritten: overwrittenCount,
          skipped: skippedCount,
          errors: errorCount,
          total: syncData.documents.length
        }
      };

    } catch (err) {
      console.error("❌ sync-documents failed:", err?.message || err);
      return { success: false, error: err?.message || String(err) };
    }
  }

  async createFoldersFromPayload(allFolders, currentCompanyName, companyId = "") {
    try {
       

      if (!Array.isArray(allFolders) || !allFolders.length) {
        return { success: false, error: "No folders to sync." };
      }

      // Match explorer renderer: OIS Sync/<CompanyName>_<companyId>/...
      const name = currentCompanyName || "-";
      const idPart = companyId != null && companyId !== "" ? String(companyId) : "";
      const companySlug = `${name}_${idPart}`.replace(/[<>:"/\\|?*]/g, "_");
      const companyPath = path.join(this.fileSystemManager.getLocalSyncDir(), companySlug);
      
      if (!fs.existsSync(companyPath)) {
        fs.mkdirSync(companyPath, { recursive: true });
      }

      this.fileSystemManager.createTreeStructure(allFolders, companyPath, currentCompanyName, companyId);

      return { success: true, path: companyPath };
    } catch (err) {
      console.error("❌ sync-folders failed:", err?.message || err);
      return { success: false, error: err?.message || String(err) };
    }
  }
}

module.exports = SyncManager;