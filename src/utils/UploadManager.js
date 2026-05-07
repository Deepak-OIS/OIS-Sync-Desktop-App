// UploadManager.js - Handles file uploads and upload queue management
const fs = require("fs");
const path = require("path");
const { app, Notification } = require("electron");
const axios = require("axios");
const FormData = require("form-data");
const apiBase = require(path.join(__dirname, '../config/apiBase'));
const DMS_BASE = apiBase.getDmsBase();
const { v4: uuidv4 } = require("uuid");
const crypto = require("crypto");

const CHUNK_SIZE = 1024 * 1024 * 5; // 5MB chunks (increased from 1MB)
const CHUNK_THRESHOLD = 1024 * 1024 * 20; // 20MB threshold (increased from 10MB)
const MAX_CONCURRENT_CHUNKS = 6; // slightly lower concurrency with larger chunks

class UploadManager {
  constructor(windowManager) {
    this.windowManager = windowManager;
    this.uploadQueue = [];
    this.pendingUploads = new Map();
    this.loadUploadQueue();
  }

  showNotification(title, body) {
    try {
      new Notification({ title, body }).show();
    } catch (err) {
      console.error("⚠️ Notification error:", err?.message || err);
    }
  }

  loadUploadQueue() {
    try {
      const queueFile = path.join(app.getPath("userData"), "upload-queue.json");
      if (fs.existsSync(queueFile)) {
        const data = fs.readFileSync(queueFile, 'utf8');
        this.uploadQueue = JSON.parse(data) || [];
      }
    } catch (err) {
      this.uploadQueue = [];
    }
  }

  saveUploadQueue() {
    try {
      const queueFile = path.join(app.getPath("userData"), "upload-queue.json");
      fs.writeFileSync(queueFile, JSON.stringify(this.uploadQueue, null, 2));
    } catch (err) {
    }
  }

  addToUploadQueue(filePath, folderId, folderPath) {
    const fileName = path.basename(filePath);
    const queueItem = {
      id: Date.now() + Math.random(), // Unique ID
      filePath: filePath,
      folderId: folderId,
      folderPath: folderPath,
      fileName: fileName,
      addedAt: new Date().toISOString(),
      attempts: 0,
      maxAttempts: 3
    };

    // Check if file already in queue
    const existingIndex = this.uploadQueue.findIndex(item =>
      item.filePath === filePath && item.folderId === folderId
    );

    if (existingIndex >= 0) {
      return;
    }

    this.uploadQueue.push(queueItem);
    this.saveUploadQueue();
    this.showNotification("File Queued", `${fileName} will upload when online`);
  }

  async processUploadQueue() {
    if (this.uploadQueue.length === 0) {
      return;
    }
    this.showNotification("Processing Queue", `Uploading ${this.uploadQueue.length} queued files`);

    const itemsToProcess = [...this.uploadQueue];
    let successCount = 0;
    let failCount = 0;

    for (const item of itemsToProcess) {
      try {
        // Check if file still exists
        if (!fs.existsSync(item.filePath)) {
          this.removeFromQueue(item.id);
          continue;
        }
        const success = await this.uploadFileToFolder(item.filePath, item.folderId, item.folderPath, true);

        if (success) {
          successCount++;
          this.removeFromQueue(item.id);
        } else {
          item.attempts++;
          if (item.attempts >= item.maxAttempts) {
            failCount++;
            this.removeFromQueue(item.id);
          } else {
          }
        }
      } catch (err) {
        item.attempts++;
        if (item.attempts >= item.maxAttempts) {
          failCount++;
          this.removeFromQueue(item.id);
        }
      }

      // Small delay removed to speed up bulk uploads
    }

    this.saveUploadQueue();

    if (successCount > 0 || failCount > 0) {
      this.showNotification("Queue Processed",
        `✅ ${successCount} uploaded, ❌ ${failCount} failed`);
    }
  }

  removeFromQueue(itemId) {
    const index = this.uploadQueue.findIndex(item => item.id === itemId);
    if (index >= 0) {
      this.uploadQueue.splice(index, 1);
    }
  }

  async uploadFileToFolder(filePath, folderId, folderPath, isQueuedUpload = false) {
    try {
      const fileName = path.basename(filePath);
      // Skip uploading metadata files (internal use only)
      if (fileName === '.nexavault-folder-info.json' || fileName === '.nexavault-info.json' || fileName === '.nexavault-doc-state.json') {
        return true; // Return success to avoid queuing
      }
      // Get data from renderer (token, company, etc.)
      let localData = {};
      if (!this.windowManager.isWindowDestroyed()) {
        try {
          localData = await this.windowManager.executeJavaScript(`
            ({
              token: localStorage.getItem('session.dmsToken'),
              companyId: localStorage.getItem('session.selectedCompanyId'),
              coreAppId: localStorage.getItem('session.dmsAppId'),
              userData: JSON.parse(localStorage.getItem('userData') || '{}')
            })
          `);
        } catch (err) {
          console.warn("⚠️ Could not get data from renderer:", err.message);
        }
      }

      const token = localData?.token;
      const companyId = localData?.companyId;
      const coreAppId = localData?.coreAppId;
      const userData = localData?.userData || {};
      const clientId =
        userData?.userDetails?.ClientId ||
        userData?.clientId ||
        "CL000001";

      if (!token || !folderId || !companyId) {
        if (!isQueuedUpload) {
          this.addToUploadQueue(filePath, folderId, folderPath);
          return false;
        } else {
          return false;
        }
      }
      // Use file stream instead of reading as buffer to avoid memory issues with large files
      const fileStats = fs.statSync(filePath);

      // Function to attempt upload with a given filename
      const attemptUpload = async (uploadFileName) => {
        const formData = new FormData();

        // Metadata first - helps backend parsers bind command objects before processing large files
        formData.append("name", uploadFileName);
        formData.append("url", uploadFileName);
        formData.append("documentSize", fileStats.size.toString());
        formData.append("extension", path.extname(uploadFileName).substring(1));
        formData.append("cloudSlug", "Server");
        formData.append("categoryId", folderId.toString());
        formData.append("documentMetaDatas", JSON.stringify([]));
        formData.append("documentType", "Non-Confidential");
        formData.append("doc_Type", "Non-Confidential");
        formData.append("companyId", companyId.toString());
        formData.append("clientId", clientId.toString());
        formData.append("isPersonal", "false");
        formData.append("folderId", folderId.toString());

        // File stream last
        formData.append("files", fs.createReadStream(filePath), {
          filename: uploadFileName,
          contentType: 'application/octet-stream',
          knownLength: fileStats.size
        });

        const uploadUrl = `${DMS_BASE}/Document/uploadSave`;

        const rawHeaders = formData.getHeaders();
        const headers = {
          'Authorization': token,
          ...rawHeaders
        };

        // Add Content-Length if possible to avoid chunked encoding issues
        try {
          const length = formData.getLengthSync();
          if (length) {
            headers['Content-Length'] = length;
          }
        } catch (e) {
          // If sync length check fails, let axios handle it
        }

        return await axios.post(uploadUrl, formData, {
          headers: headers,
          maxContentLength: Infinity,
          maxBodyLength: Infinity,
        });
      };

      // Try to upload with original filename first
      try {
        if (fileStats.size > CHUNK_THRESHOLD) {
          await this.uploadFileInChunks(filePath, folderId, companyId, clientId, token, fileName);
        } else {
          await attemptUpload(fileName);
        }
        this.showNotification("File Uploaded", `${fileName} uploaded to DMS`);
      } catch (error) {
        // If we get a 409 conflict error, try with a timestamped filename
        if (error.response?.status === 409) {
        } else {
          throw error;
        }
      }

      // Notify renderer about successful upload for UI refresh
      this.windowManager.sendToRenderer('file-uploaded', {
        folderId: folderId,
        fileName: fileName,
        success: true
      });

      return true;
    } catch (error) {
      // Check if it's a network error and queue for later
      const isNetworkError = error.code === 'ENOTFOUND' ||
        error.code === 'ECONNREFUSED' ||
        error.code === 'ETIMEDOUT' ||
        error.message.includes('Network Error') ||
        error.message.includes('timeout') ||
        error.response?.status >= 500;

      if (isNetworkError && !isQueuedUpload) {
        this.addToUploadQueue(filePath, folderId, folderPath);
      } else {
        this.showNotification("Upload Failed", `Failed to upload ${path.basename(filePath)}: ${error.response?.status === 409 ? 'File conflict - check DMS' : error.message}`);
      }

      return false;
    }
  }

  getQueueLength() {
    return this.uploadQueue.length;
  }

  clearQueue() {
    this.uploadQueue = [];
    this.saveUploadQueue();
    this.pendingUploads.clear();
  }

  isPending(fileKey) {
    return this.pendingUploads.has(fileKey);
  }

  setPending(fileKey, value) {
    if (value) {
      this.pendingUploads.set(fileKey, true);
    } else {
      this.pendingUploads.delete(fileKey);
    }
  }

  /**
   * Helper to upload large files in chunks
   */
  async uploadFileInChunks(filePath, folderId, companyId, clientId, token, fileName) {
    const fileStats = fs.statSync(filePath);
    const totalChunks = Math.ceil(fileStats.size / CHUNK_SIZE);
    const fileId = uuidv4();

    // High-performance sliding worker pool for parallel async uploads
    const queue = Array.from({ length: totalChunks }, (_, i) => i);
    const workers = Array.from({ length: Math.min(MAX_CONCURRENT_CHUNKS, totalChunks) }, async () => {
      while (queue.length > 0) {
        const idx = queue.shift();
        await this.uploadChunk(filePath, idx, totalChunks, fileId, folderId, companyId, clientId, token, fileName);
      }
    });
    await Promise.all(workers);
  }

  async uploadChunk(filePath, chunkIndex, totalChunks, fileId, folderId, companyId, clientId, token, fileName) {
    const start = chunkIndex * CHUNK_SIZE;
    const end = Math.min(start + CHUNK_SIZE, fs.statSync(filePath).size);
    const chunkLength = end - start;

    const formData = new FormData();
    // Calculate checksum for chunk into Buffer
    let checksum = '';
    const fd = fs.openSync(filePath, 'r');
    let chunkData;
    try {
      chunkData = Buffer.alloc(chunkLength);
      fs.readSync(fd, chunkData, 0, chunkLength, start);
      checksum = crypto.createHash('md5').update(chunkData).digest('hex');
    } catch (_) {
    } finally {
      fs.closeSync(fd);
    }

    // Metadata first
    formData.append("isChunked", "true");
    formData.append("fileId", fileId);
    formData.append("chunkIndex", chunkIndex.toString());
    formData.append("totalChunks", totalChunks.toString());
    formData.append("checksum", checksum);
    formData.append("name", fileName);
    formData.append("url", fileName);
    formData.append("documentSize", fs.statSync(filePath).size.toString());
    formData.append("extension", path.extname(fileName).substring(1));
    formData.append("cloudSlug", "Server");
    formData.append("categoryId", folderId.toString());
    formData.append("documentMetaDatas", JSON.stringify([]));
    formData.append("documentType", "Non-Confidential");
    formData.append("doc_Type", "Non-Confidential");
    formData.append("companyId", companyId.toString());
    formData.append("clientId", clientId.toString());
    formData.append("isPersonal", "false");
    formData.append("folderId", folderId.toString());

    // File chunk last - critical for many backend parsers to bind form values first
    formData.append("files", chunkData, {
      filename: fileName,
      contentType: 'application/octet-stream',
      knownLength: chunkLength
    });

    const uploadUrl = `${DMS_BASE}/Document/upload/sync`;

    const rawHeaders = formData.getHeaders();
    const headers = {
      'Authorization': token,
      ...rawHeaders
    };

    // Add Content-Length if possible to avoid chunked encoding issues
    try {
      const length = formData.getLengthSync();
      if (length) {
        headers['Content-Length'] = length;
      }
    } catch (e) {
      // If sync length check fails, let axios handle it
    }

    return await axios.post(uploadUrl, formData, {
      headers: headers,
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
    });
  }
}

module.exports = UploadManager;