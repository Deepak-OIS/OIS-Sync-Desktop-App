// FileVersionManager.js - Handles file versioning for edited documents
const fs = require("fs");
const axios = require("axios");
const FormData = require("form-data");
const path = require('path');
const apiBase = require(path.join(__dirname, '../config/apiBase'));
const DMS_BASE = apiBase.getDmsBase();
const DocOpenLogger = require(path.join(__dirname, 'logs', 'DocOpenLogger'));
const DocumentSyncStateStore = require('./DocumentSyncStateStore');

class FileVersionManager {
  constructor(windowManager) {
    this.windowManager = windowManager;
  }

  _sendUploadStatus(channel, payload) {
    try {
      const win = this.windowManager && !this.windowManager.isWindowDestroyed()
        ? this.windowManager.getMainWindow()
        : null;
      if (win && !win.isDestroyed()) {
        win.webContents.send(channel, payload);
      }
    } catch (_) {
      // Non-critical — never let a failed IPC send break the upload flow.
    }
  }
  // ─────────────────────────────────────────────────────────────────────────────

  // Check company storage size
  async checkStorageSize(token, clientId, companyId, categoryId) {
    const url = `${DMS_BASE}/Document/CompanySize`;
    try {
      const form = new FormData();
      form.append('ClientId', clientId ? clientId.toString() : '');
      form.append('CompanyId', companyId ? companyId.toString() : '');
      form.append('CategoryId', categoryId ? categoryId.toString() : '');
      form.append('isPersonal', 'undefined');

      const headers = {
        Authorization: token,
        ...form.getHeaders()
      };

      const resp = await axios.post(url, form, {
        headers,
        timeout: 10000,
        maxContentLength: Infinity,
        maxBodyLength: Infinity
      });

      return resp.data?.totalRemainingSpace ?? null;
    } catch (err) {
      console.warn(`⚠️ Storage size check failed: ${err.message}`);
      if (err.response && err.response.data) console.warn('⚠️ Storage API response:', err.response.data);
      return null;
    }
  }

  // Upload new version file
  async uploadVersionFile(token, filePath, fileName, fileSize, clientId, companyId, categoryId, isOverwrite = false) {
    try {
      const fileBuffer = fs.readFileSync(filePath);
      const formData = new FormData();
      formData.append("files", fileBuffer, {
        filename: fileName,
        contentType: 'application/octet-stream',
        knownLength: fileSize
      });
      formData.append("CloudSlug", "Server");
      formData.append("CloudId", undefined);
      formData.append("ClientId", clientId.toString());
      formData.append("CompanyId", companyId.toString());
      formData.append("CategoryId", categoryId.toString());
      formData.append("isPersonal", undefined);
      formData.append("isoverwrite", isOverwrite ? "true" : "false");
         
      const url = `${DMS_BASE}/document/upload`;
      const response = await axios.post(url, formData, {
        headers: {
          Authorization: token,
          ...formData.getHeaders()
        },
        maxContentLength: Infinity,
        maxBodyLength: Infinity
      });
    console.log("✅ Upload Status:", response.status);
    console.log("✅ Response:", response.data);
      return {
        fileId: response.data?.id,
        fileUrl: response.data?.url,
        fileLength: response.data?.fileLength
      };
    } catch (err) {
      console.error(`❌ File upload failed: ${err.message}`);
      throw err;
    }
  }

  // Create version entry in database
  async createVersionEntry(token, documentId, uploadedFileUrl, fileSizeKb, clientId, companyId, targetVersion, isOverwrite, comments) {
    try {
      const url = `${DMS_BASE}/documentVersion`;
      const versionNum = (() => {
        const v = parseFloat(String(targetVersion));
        return isNaN(v) ? 1.0 : v;
      })();
      const payload = {
        accessType: "Desktop",
        documentId: documentId,
        url: uploadedFileUrl,
        comments: comments,
        version: versionNum,
        cloudSlug: "Server",
        clientId: clientId,
        companyId: companyId.toString(),
        documentSize: fileSizeKb,
        isoverwrite: !!isOverwrite,
        cloudId: null
      };

      const response = await axios.post(url, payload, {
        headers: {
          Authorization: token,
          "Content-Type": "application/json"
        }
      });

      return {
        versionId: response.data?.id,
        version: response.data?.version
      };
    } catch (err) {
      console.error(`❌ Version entry creation failed: ${err.message}`);
      throw err;
    }
  }

// Increment version number
  incrementVersion(currentVersion) {
    try {
      if (currentVersion === null || currentVersion === undefined || currentVersion === '') return 1.0;
      const v = parseFloat(String(currentVersion));
      if (isNaN(v)) return 1.0;
      const major = Math.floor(v);
      let minor = Math.round((v - major) * 10);
      minor = (isNaN(minor) ? 0 : minor) + 1;
      let newMajor = major;
      if (minor >= 10) {
        newMajor = major + 1;
        minor = 0;
      }
      return parseFloat(`${newMajor}.${minor}`);
    } catch (e) {
      return 1.0;
    }
  }

  // Fetch latest version from API if not available in session
  async fetchLatestDocumentVersion(token, documentId, companyId) {
    try {
      const url = `${DMS_BASE}/DocumentVersion/getversion/${documentId}`;
      const response = await axios.get(url, {
        headers: {
          Authorization: token,
          "Content-Type": "application/json"
        }
      });

      if (Array.isArray(response.data) && response.data.length > 0) {
        const currentVersionObj = response.data.find(v => v.isCurrentVersion === true);
        if (currentVersionObj && currentVersionObj.version) {
          return parseFloat(currentVersionObj.version);
        }
        const versions = response.data.map(v => parseFloat(v.version || 1.0)).sort((a, b) => b - a);
        return versions[0] || 1.0;
      }

      return 1.0;
    } catch (err) {
      console.warn(`⚠️ Could not fetch latest version: ${err.message}`);
      return 1.0;
    }
  }

  // Get session data from renderer
  async getSessionData() {
    try {
      if (!this.windowManager.isWindowDestroyed()) {
        return await this.windowManager.executeJavaScript(`
          ({
            token: localStorage.getItem('session.dmsToken'),
            companyId: localStorage.getItem('session.selectedCompanyId'),
            userData: JSON.parse(localStorage.getItem('userData') || '{}'),
            documentId: localStorage.getItem('currentDocumentId'),
            currentVersion: localStorage.getItem('currentDocumentVersion'),
            isOverwrite: localStorage.getItem('currentDocumentIsOverwrite') === 'true'
          })
        `);
      }
    } catch (err) {
      console.warn("⚠️ Could not get session data from renderer:", err.message);
    }
    return {};
  }

  // Main versioning workflow
  async handleFileVersion(
    filePath, fileName, folderId, stats, isRealDocument,
    perPathDocId   = null,
    perPathIsOverwrite = null,
    workflowOptions = {}
  ) {
    const effectiveWorkflowOptions = workflowOptions && typeof workflowOptions === 'object'
      ? workflowOptions
      : {};
    const uploadSource = effectiveWorkflowOptions.uploadSource === 'retry'
      ? 'retry'
      : 'watcher';
    const persistSessionVersion = effectiveWorkflowOptions.persistSessionVersion !== false;
    const useSessionCurrentVersion = effectiveWorkflowOptions.useSessionCurrentVersion !== false;
    const forcedIsOverwrite = typeof effectiveWorkflowOptions.forceIsOverwrite === 'boolean'
      ? effectiveWorkflowOptions.forceIsOverwrite
      : null;

    // ── Step 0: guard — skip metadata and non-document files ────────────────
    if (fileName === '.nexavault-folder-info.json' || fileName === '.nexavault-info.json' || fileName === '.nexavault-doc-state.json') {
      console.log(`⏭️ Skipping metadata file: ${fileName}`);
      return;
    }
    if (!isRealDocument) {
      console.log(`⏭️ Skipping non-document file modification: ${fileName}`);
      DocOpenLogger.logStepForDoc(
        perPathDocId ? String(perPathDocId) : null,
        'SAVE TRIGGER', 'skip',
        `File "${fileName}" is not a tracked document type — versioning skipped`
      );
      return;
    }

    // Resolve docId early so we can write every step into the active session
    const documentId = (perPathDocId !== null && perPathDocId !== undefined)
      ? String(perPathDocId)
      : null;   // may still be null; resolved properly below after session fetch

    DocOpenLogger.logStepForDoc(
      documentId,
      'SAVE TRIGGER', 'ok',
      `Ctrl+S detected → handleFileVersion called  |  file: "${fileName}"  |  size: ${stats.size} bytes  |  folderId: ${folderId}`
    );

    try {
      console.log(`✏️ Edit File is Triggered for: ${fileName} (${stats.size} bytes)`);

      // ── Step 1: read session data ────────────────────────────────────────
      DocOpenLogger.logStepForDoc(documentId, 'SESSION READ', 'ok', 'Reading token, companyId, userData from renderer localStorage');
      const sessionData = await this.getSessionData();
      const token      = sessionData?.token;
      const companyId  = sessionData?.companyId;
      const userData   = sessionData?.userData || {};
      const clientId   = userData?.userDetails?.ClientId || userData?.clientId || "CL000001";

      const resolvedDocId = (perPathDocId !== null && perPathDocId !== undefined)
        ? String(perPathDocId)
        : sessionData?.documentId;

      const isOverwrite = forcedIsOverwrite !== null
        ? forcedIsOverwrite
        : ((perPathIsOverwrite !== null && perPathIsOverwrite !== undefined)
          ? !!perPathIsOverwrite
          : !!sessionData?.isOverwrite);

      let currentVersion = useSessionCurrentVersion ? sessionData?.currentVersion : null;

      DocOpenLogger.logStepForDoc(
        resolvedDocId || documentId,
        'SESSION READ', 'ok',
        `token: ${token ? 'present' : 'MISSING'}  |  companyId: ${companyId || 'MISSING'}  |  clientId: ${clientId}  |  docId: ${resolvedDocId || 'MISSING'}  |  isOverwrite: ${isOverwrite}  |  currentVersion: ${currentVersion || '(will fetch)'}`
      );

      // ── Step 2: guard — no token / companyId ────────────────────────────
      if (!token || !companyId) {
        console.warn("⚠️ No session data available for version upload");
        DocOpenLogger.logStepForDoc(
          resolvedDocId || documentId,
          'SESSION READ', 'fail',
          `Cannot upload — ${!token ? 'auth token missing' : 'companyId missing'} in session`
        );
        return;
      }

      // ── Step 3: guard — no documentId ───────────────────────────────────
      if (!resolvedDocId) {
        console.warn(`⚠️ No documentId for ${fileName} — versioning skipped`);
        DocOpenLogger.logStepForDoc(
          null,
          'SESSION READ', 'fail',
          `Cannot upload — documentId not found for file "${fileName}". Check that the file was opened via the Open button.`
        );
        return;
      }

      // ── Notify renderer: upload starting ─────────────────────────────────
      DocumentSyncStateStore.markUploadStart({
        folderPath: path.dirname(filePath),
        docId: resolvedDocId,
        fileName,
        localFilePath: filePath,
        localStats: {
          size: Number(stats?.size) || 0,
          mtimeMs: Number(stats?.mtimeMs) || 0,
          birthtimeMs: Number(stats?.birthtimeMs) || 0
        }
      });
      this._sendUploadStatus('file-version-uploading', { docId: resolvedDocId, source: uploadSource });

      console.log(`📄 Versioning: docId=${resolvedDocId}, isOverwrite=${isOverwrite}, file=${fileName}`);

      // ── Step 4: fetch latest version (if not in session) ─────────────────
      if (!currentVersion) {
        DocOpenLogger.logStepForDoc(
          resolvedDocId,
          'VERSION FETCH', 'ok',
          `currentVersion not in session — calling GET /DocumentVersion/getversion/${resolvedDocId}`
        );
        console.log(`📡 Fetching latest version from API for docId=${resolvedDocId}...`);
        currentVersion = await this.fetchLatestDocumentVersion(token, resolvedDocId, companyId);
        console.log(`📡 Latest version from API: ${currentVersion}`);
        DocOpenLogger.logStepForDoc(
          resolvedDocId,
          'VERSION FETCH', 'ok',
          `Latest version from server: ${currentVersion}`
        );
      } else {
        DocOpenLogger.logStepForDoc(
          resolvedDocId,
          'VERSION FETCH', 'skip',
          `currentVersion already in session: ${currentVersion} — API call skipped`
        );
      }

      // ── Step 5: check company storage ────────────────────────────────────
      console.log(`📊 Checking company storage for ${companyId}...`);
      DocOpenLogger.logStepForDoc(
        resolvedDocId,
        'STORAGE CHECK', 'ok',
        `Calling POST /Document/CompanySize  |  companyId: ${companyId}  |  folderId: ${folderId}`
      );
      const remainingSpace = await this.checkStorageSize(token, clientId, companyId, folderId);
      const fileSizeKB = Math.ceil(stats.size / 1024);
      const fileSizeMB = stats.size / (1024 * 1024);
      console.log(`💾 Storage: ${remainingSpace} MB remaining, File: ${fileSizeMB.toFixed(2)} MB`);

      if (remainingSpace === null) {
        DocOpenLogger.logStepForDoc(
          resolvedDocId,
          'STORAGE CHECK', 'warn',
          `Storage API returned null — proceeding with upload anyway  |  file size: ${fileSizeMB.toFixed(2)} MB`
        );
      } else if (remainingSpace < fileSizeMB) {
        console.error(`❌ Insufficient storage: ${remainingSpace} MB < ${fileSizeMB.toFixed(2)} MB`);
        DocOpenLogger.logStepForDoc(
          resolvedDocId,
          'STORAGE CHECK', 'fail',
          `Insufficient storage — ${remainingSpace.toFixed(2)} MB remaining, file needs ${fileSizeMB.toFixed(2)} MB  |  UPLOAD ABORTED`
        );
        DocumentSyncStateStore.markUploadFailure({
          folderPath: path.dirname(filePath),
          docId: resolvedDocId,
          fileName,
          localFilePath: filePath,
          reason: `Insufficient storage — ${remainingSpace.toFixed(2)} MB remaining, file needs ${fileSizeMB.toFixed(2)} MB`,
          localStats: {
            size: Number(stats?.size) || 0,
            mtimeMs: Number(stats?.mtimeMs) || 0,
            birthtimeMs: Number(stats?.birthtimeMs) || 0
          }
        });
        this._sendUploadStatus('file-version-uploaded', { docId: resolvedDocId, success: false, source: uploadSource });
        return;
      } else {
        DocOpenLogger.logStepForDoc(
          resolvedDocId,
          'STORAGE CHECK', 'ok',
          `Storage OK — ${remainingSpace.toFixed(2)} MB remaining, file size: ${fileSizeMB.toFixed(2)} MB`
        );
      }

      // ── Step 6: upload file binary ────────────────────────────────────────
      const uploadMode = isOverwrite ? 'overwrite' : 'new version';
      console.log(`🚀 Uploading version (${uploadMode}): ${fileName}...`);
      DocOpenLogger.logStepForDoc(
        resolvedDocId,
        'FILE UPLOAD', 'ok',
        `Calling POST /document/upload  |  mode: ${uploadMode}  |  file: "${fileName}"  |  size: ${fileSizeMB.toFixed(2)} MB`
      );

      let uploadResult;
      try {
        uploadResult = await this.uploadVersionFile(
          token, filePath, fileName, stats.size,
          clientId, companyId, folderId, isOverwrite
        );
        console.log(`✅ File uploaded with ID: ${uploadResult.fileId}`);
        DocOpenLogger.logStepForDoc(
          resolvedDocId,
          'FILE UPLOAD', 'ok',
          `Upload succeeded  |  fileId: ${uploadResult.fileId}  |  fileUrl: ${uploadResult.fileUrl || '(none)'}  |  fileLength: ${uploadResult.fileLength || '(none)'}`
        );
      } catch (uploadErr) {
        DocOpenLogger.logStepForDoc(
          resolvedDocId,
          'FILE UPLOAD', 'fail',
          `POST /document/upload threw an exception — ${uploadErr && uploadErr.message ? uploadErr.message : uploadErr}`
        );
        DocOpenLogger.logErrorForDoc(resolvedDocId, 'FILE UPLOAD', uploadErr, {
          fileName,
          fileSizeMB: fileSizeMB.toFixed(2),
          companyId,
          folderId
        });
        DocumentSyncStateStore.markUploadFailure({
          folderPath: path.dirname(filePath),
          docId: resolvedDocId,
          fileName,
          localFilePath: filePath,
          reason: uploadErr && uploadErr.message ? uploadErr.message : uploadErr
        });
        this._sendUploadStatus('file-version-uploaded', { docId: resolvedDocId, success: false, source: uploadSource });
        throw uploadErr;
      }

      // ── Step 7: create version entry in DB ────────────────────────────────
      console.log(`📝 Creating version entry...`);

      if (isOverwrite) {
        DocOpenLogger.logStepForDoc(
          resolvedDocId,
          'VERSION ENTRY', 'ok',
          `Calling POST /documentVersion  |  mode: overwrite  |  version: ${currentVersion}`
        );
        let versionResult;
        try {
          versionResult = await this.createVersionEntry(
            token, resolvedDocId, uploadResult.fileUrl, fileSizeKB,
            clientId, companyId, currentVersion, true,
            'Document closed (overwrite mode)'
          );
        } catch (verErr) {
          DocOpenLogger.logStepForDoc(
            resolvedDocId,
            'VERSION ENTRY', 'fail',
            `POST /documentVersion threw an exception — ${verErr && verErr.message ? verErr.message : verErr}`
          );
          DocOpenLogger.logErrorForDoc(resolvedDocId, 'VERSION ENTRY', verErr, { resolvedDocId, mode: 'overwrite' });
          DocumentSyncStateStore.markUploadFailure({
            folderPath: path.dirname(filePath),
            docId: resolvedDocId,
            fileName,
            localFilePath: filePath,
            reason: verErr && verErr.message ? verErr.message : verErr
          });
          this._sendUploadStatus('file-version-uploaded', { docId: resolvedDocId, success: false, source: uploadSource });
          throw verErr;
        }

        console.log(`✅ Version entry created (ID: ${versionResult.versionId}, Version: ${versionResult.version})`);
        DocOpenLogger.logStepForDoc(
          resolvedDocId,
          'VERSION ENTRY', 'ok',
          `Version entry created  |  versionId: ${versionResult.versionId}  |  version: ${versionResult.version}  |  mode: overwrite`
        );

        try {
          if (persistSessionVersion && this.windowManager && !this.windowManager.isWindowDestroyed()) {
            await this.windowManager.executeJavaScript(
              `localStorage.setItem('currentDocumentVersion', '${versionResult.version}')`
            );
          }
        } catch (err) {
          console.warn('⚠️ Failed to persist currentDocumentVersion:', err?.message || err);
        }

        DocumentSyncStateStore.markUploadSuccess({
          folderPath: path.dirname(filePath),
          docId: resolvedDocId,
          fileName,
          localFilePath: filePath,
          localStats: {
            size: Number(stats?.size) || 0,
            mtimeMs: Number(stats?.mtimeMs) || 0,
            birthtimeMs: Number(stats?.birthtimeMs) || 0
          }
        });
        this._sendUploadStatus('file-version-uploaded', {
          docId: resolvedDocId,
          success: true,
          source: uploadSource,
          version: versionResult.version
        });

        return {
          success: true,
          versionId: versionResult.versionId,
          version: versionResult.version,
          fileId: uploadResult.fileId
        };
      }

      // New version path
      const nextVersion = this.incrementVersion(currentVersion);
      DocOpenLogger.logStepForDoc(
        resolvedDocId,
        'VERSION ENTRY', 'ok',
        `Calling POST /documentVersion  |  mode: new version  |  ${currentVersion} → ${nextVersion}`
      );

      let versionResult;
      try {
        versionResult = await this.createVersionEntry(
          token, resolvedDocId, uploadResult.fileUrl, fileSizeKB,
          clientId, companyId, nextVersion, false,
          'Document closed with Changes (new version uploaded)'
        );
      } catch (verErr) {
        DocOpenLogger.logStepForDoc(
          resolvedDocId,
          'VERSION ENTRY', 'fail',
          `POST /documentVersion threw an exception — ${verErr && verErr.message ? verErr.message : verErr}`
        );
        DocOpenLogger.logErrorForDoc(resolvedDocId, 'VERSION ENTRY', verErr, { resolvedDocId, nextVersion });
        DocumentSyncStateStore.markUploadFailure({
          folderPath: path.dirname(filePath),
          docId: resolvedDocId,
          fileName,
          localFilePath: filePath,
          reason: verErr && verErr.message ? verErr.message : verErr
        });
        this._sendUploadStatus('file-version-uploaded', { docId: resolvedDocId, success: false, source: uploadSource });
        throw verErr;
      }

      console.log(`✅ Version entry created (ID: ${versionResult.versionId}, Version: ${versionResult.version})`);
      DocOpenLogger.logStepForDoc(
        resolvedDocId,
        'VERSION ENTRY', 'ok',
        `Version entry created  |  versionId: ${versionResult.versionId}  |  version: ${versionResult.version}  |  mode: new version`
      );

      try {
        if (persistSessionVersion && this.windowManager && !this.windowManager.isWindowDestroyed()) {
          await this.windowManager.executeJavaScript(
            `localStorage.setItem('currentDocumentVersion', '${versionResult.version}')`
          );
        }
      } catch (err) {
        console.warn('⚠️ Failed to persist currentDocumentVersion:', err?.message || err);
      }

      DocumentSyncStateStore.markUploadSuccess({
        folderPath: path.dirname(filePath),
        docId: resolvedDocId,
        fileName,
        localFilePath: filePath,
        localStats: {
          size: Number(stats?.size) || 0,
          mtimeMs: Number(stats?.mtimeMs) || 0,
          birthtimeMs: Number(stats?.birthtimeMs) || 0
        }
      });
      this._sendUploadStatus('file-version-uploaded', {
        docId: resolvedDocId,
        success: true,
        source: uploadSource,
        version: versionResult.version
      });

      return {
        success: true,
        versionId: versionResult.versionId,
        version: versionResult.version,
        fileId: uploadResult.fileId
      };

    } catch (err) {
      console.error(`❌ Versioning failed for ${fileName}: ${err.message}`);
      if (err.response?.data) console.error("API Response:", err.response.data);

      try {
        const failedDocId = (perPathDocId !== null && perPathDocId !== undefined)
          ? String(perPathDocId)
          : null;
        if (failedDocId) {
          DocumentSyncStateStore.markUploadFailure({
            folderPath: path.dirname(filePath),
            docId: failedDocId,
            fileName,
            localFilePath: filePath,
            reason: err && err.message ? err.message : err
          });
        }
      } catch (_) { }

      // Only send the failed event if it wasn't already sent inside a specific catch above
      try {
        const docId = (perPathDocId !== null && perPathDocId !== undefined)
          ? String(perPathDocId)
          : null;
        if (docId) {
          this._sendUploadStatus('file-version-uploaded', { docId, success: false, source: uploadSource });
        }
      } catch (_) { }

      return { success: false, error: err.message };
    }
  }
}

module.exports = FileVersionManager;
