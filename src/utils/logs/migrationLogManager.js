const fs = require('fs');
const path = require('path');
const os = require('os');

/**
 * Get all migration log files
 * @param {Object} options - Configuration options
 * @returns {Object} Result with log files information
 */
function getMigrationLogs(options = {}) {
  const dirName = (options.dirName || 'dms-migration-logs').toString();

  function buildCandidateDirs() {
    const candidates = [];

    // Optional override
    try {
      const overrideBase = options.baseDir || process.env.OISSYNC_LOG_DIR || process.env.OIS_SYNC_LOG_DIR;
      if (overrideBase) {
        candidates.push(path.join(String(overrideBase), dirName));
      }
    } catch (_) { }

    // Installed app directory (preferred)
    try {
      if (process && process.resourcesPath) {
        const installDir = path.resolve(process.resourcesPath, '..');
        candidates.push(path.join(installDir, 'logs', dirName));
        candidates.push(path.join(installDir, dirName));
      }
    } catch (_) { }

    try {
      if (process && process.execPath) {
        const exeDir = path.dirname(process.execPath);
        candidates.push(path.join(exeDir, 'logs', dirName));
        candidates.push(path.join(exeDir, dirName));
      }
    } catch (_) { }

    // User-writable fallback
    try {
      const homeDir = os.homedir && os.homedir();
      if (homeDir) {
        candidates.push(path.join(homeDir, 'OIS Sync', 'logs', dirName));
        candidates.push(path.join(homeDir, 'OIS Sync', dirName));
      }
    } catch (_) { }

    // Legacy/default fallback
    try {
      candidates.push(path.join(os.tmpdir(), dirName));
    } catch (_) { }

    // Remove duplicates while preserving order
    return [...new Set(candidates.filter(Boolean))];
  }

  function listLogsInDir(logsDir) {
    // Create directory if it doesn't exist
    fs.mkdirSync(logsDir, { recursive: true });

    const files = fs.readdirSync(logsDir);
    const logFiles = files
      .filter(file => file.endsWith('.log'))
      .map(file => {
        const filePath = path.join(logsDir, file);
        const stats = fs.statSync(filePath);
        return {
          fileName: file,
          filePath: filePath,
          size: stats.size,
          created: stats.birthtime,
          modified: stats.mtime,
          fullPath: filePath
        };
      })
      .sort((a, b) => b.modified.getTime() - a.modified.getTime());

    return { logsDir, logFiles };
  }

  let logsDir = null;
  const candidates = buildCandidateDirs();
  
  try {
    // Prefer a dir that already contains logs (so older Temp logs still show up).
    let selected = null;
    for (const candidate of candidates) {
      try {
        if (!fs.existsSync(candidate)) continue;
        const { logFiles } = listLogsInDir(candidate);
        if (logFiles.length > 0) {
          selected = candidate;
          break;
        }
      } catch (_) { }
    }

    // Otherwise, pick the first writable candidate and create it.
    if (!selected) {
      for (const candidate of candidates) {
        try {
          fs.mkdirSync(candidate, { recursive: true });
          const probe = path.join(candidate, '.__oissync_write_test');
          fs.writeFileSync(probe, 'ok');
          try { fs.unlinkSync(probe); } catch (_) { }
          selected = candidate;
          break;
        } catch (_) { }
      }
    }

    logsDir = selected || path.join(os.tmpdir(), dirName);

    const { logFiles } = listLogsInDir(logsDir);
    
    return {
      success: true,
      logsDir: logsDir,
      logFiles: logFiles,
      totalFiles: logFiles.length
    };
  } catch (error) {
    console.error('Error getting migration logs:', error);
    return {
      success: false,
      error: error.message,
      logsDir: logsDir,
      logFiles: [],
      totalFiles: 0
    };
  }
}

/**
 * Read content from a specific migration log file
 * @param {string} logPath - Path to the log file
 * @param {Object} options - Reading options
 * @returns {Object} Result with log content
 */
function readMigrationLog(logPath, options = {}) {
  const {
    maxLines = 1000,        // Maximum lines to return
    fromLine = 1,          // Start from line number (1-indexed)
    tail = false,          // If true, read from end of file
    searchTerm = null,     // Optional search term to filter lines
    levelFilter = null     // Optional filter by log level ['INFO', 'WARN', 'ERROR']
  } = options;
  
  try {
    // Check if file exists
    if (!fs.existsSync(logPath)) {
      return {
        success: false,
        error: 'Log file does not exist',
        filePath: logPath
      };
    }
    
    // Read the entire file
    const content = fs.readFileSync(logPath, 'utf8');
    const lines = content.split(/\r?\n/).filter(line => line.trim() !== '');
    
    // Apply filters
    let filteredLines = lines;
    
    // Filter by search term
    if (searchTerm) {
      const searchLower = searchTerm.toLowerCase();
      filteredLines = filteredLines.filter(line => 
        line.toLowerCase().includes(searchLower)
      );
    }
    
    // Filter by log level
    if (levelFilter) {
      const levelUpper = levelFilter.toUpperCase();
      filteredLines = filteredLines.filter(line => 
        line.includes(`[${levelUpper}]`)
      );
    }
    
    // Calculate total lines
    const totalLines = filteredLines.length;
    
    // Determine which lines to return
    let startIdx, endIdx;
    
    if (tail) {
      // Get last N lines
      startIdx = Math.max(0, totalLines - maxLines);
      endIdx = totalLines;
    } else {
      // Get lines from specific position
      startIdx = Math.max(0, fromLine - 1);
      endIdx = Math.min(totalLines, startIdx + maxLines);
    }
    
    const slicedLines = filteredLines.slice(startIdx, endIdx);
    
    return {
      success: true,
      filePath: logPath,
      totalLines: totalLines,
      lines: slicedLines,
      startLine: startIdx + 1,
      endLine: endIdx,
      hasMore: endIdx < totalLines,
      stats: {
        infoCount: lines.filter(l => l.includes('[INFO]')).length,
        warnCount: lines.filter(l => l.includes('[WARN]')).length,
        errorCount: lines.filter(l => l.includes('[ERROR]')).length
      }
    };
  } catch (error) {
    console.error('Error reading migration log:', error);
    return {
      success: false,
      error: error.message,
      filePath: logPath
    };
  }
}

/**
 * Get the latest migration log file
 * @param {Object} options - Configuration options
 * @returns {Object} Result with latest log file and content
 */
function getLatestMigrationLog(options = {}) {
  const result = getMigrationLogs(options);
  
  if (!result.success || result.logFiles.length === 0) {
    return {
      success: false,
      error: 'No migration logs found',
      logsDir: result.logsDir
    };
  }
  
  // Get the latest log file
  const latestLog = result.logFiles[0];
  const logContent = readMigrationLog(latestLog.filePath, options);
  
  return {
    success: true,
    logFile: latestLog,
    content: logContent,
    logsDir: result.logsDir
  };
}

/**
 * Search across all migration logs for a specific term
 * @param {string} searchTerm - Term to search for
 * @param {Object} options - Configuration options
 * @returns {Object} Search results
 */
function searchMigrationLogs(searchTerm, options = {}) {
  const result = getMigrationLogs(options);
  
  if (!result.success) {
    return result;
  }
  
  const searchResults = [];
  const searchLower = searchTerm.toLowerCase();
  
  // Search through each log file
  for (const logFile of result.logFiles) {
    try {
      const content = fs.readFileSync(logFile.filePath, 'utf8');
      const lines = content.split(/\r?\n/);
      
      // Find matching lines
      const matches = lines
        .map((line, index) => ({
          line: line,
          lineNumber: index + 1,
          matches: line.toLowerCase().includes(searchLower)
        }))
        .filter(item => item.matches);
      
      if (matches.length > 0) {
        searchResults.push({
          logFile: logFile,
          matchCount: matches.length,
          matches: matches.slice(0, 10), // Limit matches per file
          totalLines: lines.length
        });
      }
    } catch (error) {
      console.error(`Error searching log file ${logFile.fileName}:`, error);
    }
  }
  
  return {
    success: true,
    searchTerm: searchTerm,
    totalFilesSearched: result.logFiles.length,
    filesWithMatches: searchResults.length,
    searchResults: searchResults,
    logsDir: result.logsDir
  };
}

/**
 * Clear migration logs based on specified criteria
 * @param {Object} options - Clear options
 * @returns {Object} Result of clear operation
 */
function clearMigrationLogs(options = {}) {
  const {
    olderThanDays = null,    // Clear logs older than X days
    keepLatest = null,       // Keep only the latest N logs
    all = false              // Clear all logs
  } = options;
  
  const result = getMigrationLogs(options);
  
  if (!result.success) {
    return result;
  }
  
  let filesToDelete = [];
  
  if (all) {
    // Delete all log files
    filesToDelete = result.logFiles;
  } else if (olderThanDays) {
    // Delete logs older than specified days
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - olderThanDays);
    
    filesToDelete = result.logFiles.filter(logFile => 
      new Date(logFile.modified) < cutoffDate
    );
  } else if (keepLatest !== null) {
    // Keep only the latest N logs
    const keepCount = Math.max(0, keepLatest);
    if (keepCount < result.logFiles.length) {
      filesToDelete = result.logFiles.slice(keepCount);
    }
  } else {
    // Default: delete all
    filesToDelete = result.logFiles;
  }
  
  // Delete the files
  const deletedFiles = [];
  const failedDeletes = [];
  
  for (const logFile of filesToDelete) {
    try {
      fs.unlinkSync(logFile.filePath);
      deletedFiles.push(logFile.fileName);
    } catch (error) {
      failedDeletes.push({
        fileName: logFile.fileName,
        error: error.message
      });
    }
  }
  
  return {
    success: failedDeletes.length === 0,
    logsDir: result.logsDir,
    totalDeleted: deletedFiles.length,
    deletedFiles: deletedFiles,
    failedDeletes: failedDeletes,
    remainingFiles: result.logFiles.length - deletedFiles.length
  };
}

/**
 * Get statistics about migration logs
 * @param {Object} options - Configuration options
 * @returns {Object} Statistics about migration logs
 */
function getMigrationLogStats(options = {}) {
  const result = getMigrationLogs(options);
  
  if (!result.success) {
    return result;
  }
  
  let totalSize = 0;
  let totalLines = 0;
  let totalInfo = 0;
  let totalWarn = 0;
  let totalError = 0;
  
  // Analyze each log file
  for (const logFile of result.logFiles) {
    try {
      const stats = fs.statSync(logFile.filePath);
      totalSize += stats.size;
      
      // Read file for log level counts
      const content = fs.readFileSync(logFile.filePath, 'utf8');
      const lines = content.split(/\r?\n/).filter(line => line.trim() !== '');
      totalLines += lines.length;
      totalInfo += lines.filter(l => l.includes('[INFO]')).length;
      totalWarn += lines.filter(l => l.includes('[WARN]')).length;
      totalError += lines.filter(l => l.includes('[ERROR]')).length;
    } catch (error) {
      console.error(`Error analyzing log file ${logFile.fileName}:`, error);
    }
  }
  
  return {
    success: true,
    logsDir: result.logsDir,
    stats: {
      totalFiles: result.logFiles.length,
      totalSize: totalSize,
      totalSizeFormatted: formatBytes(totalSize),
      totalLines: totalLines,
      infoCount: totalInfo,
      warnCount: totalWarn,
      errorCount: totalError,
      oldestLog: result.logFiles.length > 0 ? 
        result.logFiles[result.logFiles.length - 1].modified : null,
      newestLog: result.logFiles.length > 0 ? 
        result.logFiles[0].modified : null
    },
    logFiles: result.logFiles.map(file => ({
      name: file.fileName,
      size: file.size,
      sizeFormatted: formatBytes(file.size),
      modified: file.modified
    }))
  };
}

/**
 * Helper function to format file sizes
 * @param {number} bytes - Size in bytes
 * @param {number} decimals - Number of decimal places
 * @returns {string} Formatted size string
 */
function formatBytes(bytes, decimals = 2) {
  if (bytes === 0) return '0 Bytes';
  
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

/**
 * Create a migration run logger instance
 * @param {Object} options - Logger options
 * @returns {Object} Logger API
 */
function createMigrationRunLogger(options = {}) {
  const enabled = options.enabled !== false;
  const writeToFile = options.writeToFile !== false;
  const prefix = options.prefix || 'Migration';
  const dirName = (options.dirName || 'dms-migration-logs').toString();
  const fileNamePrefix = (options.fileNamePrefix || 'adm-migration').toString();

  const ts = (() => {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  })();

  let logFilePath = null;
  let writeChain = Promise.resolve();

  try {
    if (enabled && writeToFile) {
      const dir = path.join(os.tmpdir(), dirName);
      try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { }
      logFilePath = path.join(dir, `${fileNamePrefix}-${ts}.log`);
    }
  } catch (_) {
    logFilePath = null;
  }

  function fmtLine(level, args) {
    const t = new Date().toISOString();
    const msg = args.map(a => {
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch (_) { return String(a); }
    }).join(' ');
    return `[${t}] [${prefix}] [${level}] ${msg}`;
  }

  function enqueueWrite(line) {
    if (!logFilePath) return;
    try {
      writeChain = writeChain
        .then(() => fs.promises.appendFile(logFilePath, line + os.EOL))
        .catch(() => { /* ignore file logging errors */ });
    } catch (_) { }
  }

  const api = {
    enabled,
    filePath: logFilePath,
    log: (...args) => {
      if (!enabled) return;
      const line = fmtLine('INFO', args);
      enqueueWrite(line);
    },
    warn: (...args) => {
      if (!enabled) return;
      const line = fmtLine('WARN', args);
      console.warn(line);
      enqueueWrite(line);
    },
    error: (...args) => {
      if (!enabled) return;
      const line = fmtLine('ERROR', args);
      console.error(line);
      enqueueWrite(line);
    },
    flush: async () => {
      try { await writeChain; } catch (_) { }
    }
  };

  if (enabled && logFilePath) {
    api.log('Log file:', logFilePath);
  }
  return api;
}

// Export all functions
module.exports = {
  createMigrationRunLogger,
  getMigrationLogs,
  readMigrationLog,
  getLatestMigrationLog,
  searchMigrationLogs,
  clearMigrationLogs,
  getMigrationLogStats,
  formatBytes
};