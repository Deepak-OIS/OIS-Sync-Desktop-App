// ZipHelper.js - Utility to zip a folder and save to Downloads
const fs = require('fs');
const path = require('path');
const archiver = require('archiver');

/**
 * Check if a folder has permission by reading its metadata file
 * @param {string} dirPath - Directory path to check
 * @param {Set} allowedFolderIds - Set of allowed folder IDs (with permission)
 * @param {string} rootFolderPath - Root folder path (to identify root folder)
 * @returns {boolean} - True if folder has permission, false otherwise
 */
function folderHasPermissionFromMetadata(dirPath, allowedFolderIds, rootFolderPath) {
  if (!allowedFolderIds || allowedFolderIds.size === 0) {
    // If no allowed IDs provided, include all folders (backward compatibility)
    return true;
  }
  
  // If this is the root folder (the folder being zipped), always include it
  if (dirPath === rootFolderPath) {
    return true;
  }
  
  // Check metadata files
  const metadataFiles = ['.nexavault-folder-info.json', '.nexavault-info.json'];
  
  for (const metadataFile of metadataFiles) {
    const metadataPath = path.join(dirPath, metadataFile);
    if (fs.existsSync(metadataPath)) {
      try {
        const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
        const folderId = metadata.folderId || metadata.FolderId || metadata.id;
        if (folderId && allowedFolderIds.has(String(folderId))) {
          return true; // Folder has permission
        }
      } catch (err) {
        // If metadata file is invalid, skip it
        console.warn(`⚠️ Failed to read metadata file ${metadataPath}:`, err.message);
      }
    }
  }
  
  // If no metadata file found or folder ID not in allowed list, exclude it
  return false; // No permission if not in allowed list
}

/**
 * Recursively add files and directories to archive, excluding metadata files
 * Only includes folders that have permission (are in allowedFolderIds set)
 * Ensures empty directories are also included in the ZIP
 * @param {string} dirPath - Directory path to process
 * @param {object} archive - Archiver instance
 * @param {string} basePath - Base path for relative paths in archive
 * @param {Set} allowedFolderIds - Set of allowed folder IDs (with permission)
 * @param {string} rootFolderPath - Root folder path (to identify root folder)
 * @returns {boolean} - Returns true if directory has valid content (non-metadata), false if empty
 */
function addFilesToArchive(dirPath, archive, basePath = '', allowedFolderIds = null, rootFolderPath = null) {
  const files = fs.readdirSync(dirPath);
  let hasValidContent = false; // Track if directory has any valid content (non-metadata)
  
  // Use rootFolderPath if provided, otherwise use dirPath as root
  const rootPath = rootFolderPath || dirPath;
  
  for (const file of files) {
    const filePath = path.join(dirPath, file);
    const relativePath = basePath ? path.join(basePath, file) : file;
    const stat = fs.statSync(filePath);
    
    // Skip metadata files
    if (file === '.nexavault-folder-info.json' || file === '.nexavault-info.json' || file === '.nexavault-doc-state.json') {
      continue;
    }
    
    if (stat.isDirectory()) {
      // Check if this folder has permission before including it
      if (allowedFolderIds && !folderHasPermissionFromMetadata(filePath, allowedFolderIds, rootPath)) {
        continue; // Skip this folder and don't process its contents
      }
      
      // Recursively process subdirectory
      const subHasContent = addFilesToArchive(filePath, archive, relativePath, allowedFolderIds, rootPath);
      
      // If subdirectory is empty (only had metadata files), explicitly add it as empty directory
      if (!subHasContent) {
        // Add empty directory by appending null with directory path ending in /
        archive.append(null, { name: relativePath + '/' });
      }
      
      hasValidContent = true; // Found at least one valid directory
    } else {
      // Add file to archive
      archive.file(filePath, { name: relativePath });
      hasValidContent = true; // Found at least one file
    }
  }
  
  // Return whether this directory has valid content
  return hasValidContent;
}

/**
 * Zips a folder and saves it to the given destination path.
 * Excludes metadata files (.nexavault-folder-info.json and .nexavault-info.json)
 * Only includes folders that have permission (are in allowedFolderIds array)
 * Includes empty directories in the ZIP
 * @param {string} folderPath - Absolute path to the folder to zip
 * @param {string} zipPath - Absolute path for the output zip file
 * @param {array} allowedFolderIds - Optional array of allowed folder IDs (with permission)
 * @returns {Promise<string>} - Resolves with zipPath on success
 */
function zipFolder(folderPath, zipPath, allowedFolderIds = null) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 9 } });

    output.on('close', () => resolve(zipPath));
    output.on('error', err => reject(err));
    archive.on('error', err => reject(err));

    archive.pipe(output);
    
    // Convert allowedFolderIds array to Set for faster lookup
    const allowedIdsSet = allowedFolderIds && Array.isArray(allowedFolderIds) 
      ? new Set(allowedFolderIds.map(id => String(id))) 
      : null;
    
    // Recursively add files and directories, excluding metadata files
    // Only include folders that have permission (are in allowedFolderIds)
    // This will also handle empty directories
    // Pass rootFolderPath so root folder is always included
    addFilesToArchive(folderPath, archive, '', allowedIdsSet, folderPath);
    
    archive.finalize();
  });
}

module.exports = { zipFolder };
