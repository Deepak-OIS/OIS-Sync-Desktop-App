// DocOpenLogger.js
// Writes a clean, human-readable document-open lifecycle log.
// One log SESSION is created each time the user clicks "Open" on a document.
// Each session gets a sequential session counter and is written to:
//   <logDir>/doc-open-activity.log
//
// Log format (plain text, UTF-8):
//  ──────────────────────────────────────────────────────────────────
//  [2026-04-13 14:32:01]  SESSION #5 ─ Document Open Lifecycle
//  File      : Invoice_April.docx
//  Doc ID    : d7e91abc-1234-...
//  ──────────────────────────────────────────────────────────────────
//  14:32:01  ✅ SYNC          File downloaded from server (overwrite=true)
//  14:32:02  ✅ FILE OPEN     OS shell opened the file successfully
//  14:32:02  ✅ CHECK-IN      API responded – action: checkIn  (HTTP 200)
//  14:35:18  ✅ UPLOAD START  User saved — uploading new version to server
//  14:35:20  ✅ UPLOAD DONE   Version 1.1 created  (fileId: abc123)
//  14:35:20  ✅ CHECK-OUT     API responded – action: checkOut (HTTP 200)
//  14:35:20  ✅ SESSION END   File closed and local copy deleted
//  ══════════════════════════════════════════════════════════════════
//

'use strict';

const fs   = require('fs');
const path = require('path');
const os   = require('os');

// ─── Constants ───────────────────────────────────────────────────────────────

const LOG_DIR_NAME  = 'dms-doc-open-logs';
const LOG_FILE_NAME = 'doc-open-activity.log';

// ─── Module-level state ──────────────────────────────────────────────────────

let _resolvedLogDir  = null;
let _sessionCounter  = 0;            // incremented per Open click

// Map<docIdString, sessionId> — lets FileVersionManager (main process) write
// into the correct ongoing session without needing the sessionId directly.
const _sessionByDocId = new Map();

// ─── Path resolution ─────────────────────────────────────────────────────────

function resolveLogDir() {
  if (_resolvedLogDir) return _resolvedLogDir;

  const candidates = [];

  try {
    const override = process.env.OISSYNC_LOG_DIR || process.env.OIS_SYNC_LOG_DIR;
    if (override) candidates.push(path.join(String(override), LOG_DIR_NAME));
  } catch (_) {}

  try {
    if (process.resourcesPath) {
      const installDir = path.resolve(process.resourcesPath, '..');
      candidates.push(path.join(installDir, 'logs', LOG_DIR_NAME));
    }
  } catch (_) {}

  try {
    if (process.execPath) {
      const exeDir = path.dirname(process.execPath);
      candidates.push(path.join(exeDir, 'logs', LOG_DIR_NAME));
    }
  } catch (_) {}

  try {
    const homeDir = os.homedir && os.homedir();
    if (homeDir) candidates.push(path.join(homeDir, 'OIS Sync', 'logs', LOG_DIR_NAME));
  } catch (_) {}

  // Writable fallback
  candidates.push(path.join(os.tmpdir(), LOG_DIR_NAME));

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      // Quick write-test
      const probe = path.join(dir, '.write-test');
      fs.writeFileSync(probe, '1', 'utf8');
      fs.unlinkSync(probe);
      _resolvedLogDir = dir;
      return dir;
    } catch (_) {}
  }

  // Should never reach here
  return os.tmpdir();
}

function resolveLogFilePath() {
  return path.join(resolveLogDir(), LOG_FILE_NAME);
}

// ─── Low-level write ─────────────────────────────────────────────────────────

function _append(text) {
  try {
    const logFile = resolveLogFilePath();
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, text, 'utf8');
  } catch (_) {
    // Never let logging break app flows.
  }
}

// ─── Formatting helpers ──────────────────────────────────────────────────────

function _ts() {
  const d = new Date();
  const pad = (n, l = 2) => String(n).padStart(l, '0');
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function _time() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const DIV_THICK = '══════════════════════════════════════════════════════════════════\n';
const DIV_THIN  = '──────────────────────────────────────────────────────────────────\n';

function _icon(status) {
  if (status === 'ok')   return '✅';
  if (status === 'skip') return '⏭️ ';
  if (status === 'warn') return '⚠️ ';
  return '❌';   // 'fail'
}

function _pad(label, width = 12) {
  return label.padEnd(width, ' ');
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Start a new session block in the log.
 * Returns a sessionId string to pass to all subsequent calls for this open.
 *
 * @param {object} meta
 * @param {string} meta.fileName
 * @param {string} meta.docId
 * @param {string} meta.fileExt
 * @param {boolean} meta.isOverwrite
 * @param {string} [meta.filePath]
 * @returns {string} sessionId
 */
function startSession(meta = {}) {
  _sessionCounter += 1;
  const sessionId = String(_sessionCounter);
  const fileName  = meta.fileName || '(unknown)';
  const docId     = meta.docId    || '(none)';
  const fileExt   = meta.fileExt  || '';
  const mode      = meta.isOverwrite ? 'Overwrite existing version' : 'Upload as new version';

  // Track docId → sessionId so main-process code can look up by docId
  if (docId && docId !== '(none)') {
    _sessionByDocId.set(String(docId), sessionId);
  }

  const header =
    `\n${DIV_THIN}` +
    `[${_ts()}]  SESSION #${sessionId} ─ Document Open Lifecycle\n` +
    `File      : ${fileName}${fileExt ? ` (${fileExt.toUpperCase()})` : ''}\n` +
    `Doc ID    : ${docId}\n` +
    // `Save Mode : ${mode}\n` +
    (meta.filePath ? `Local Path: ${meta.filePath}\n` : '') +
    `${DIV_THIN}`;

  _append(header);
  return sessionId;
}

/**
 * Write a lifecycle step line.
 *
 * @param {string} sessionId   - returned by startSession()
 * @param {string} label       - step label  e.g. 'SYNC', 'CHECK-IN', 'UPLOAD START'
 * @param {'ok'|'skip'|'warn'|'fail'} status
 * @param {string} detail      - human-readable detail
 */
function logStep(sessionId, label, status, detail) {
  const line = `  ${_time()}  ${_icon(status)} ${_pad(label)} ${detail}\n`;
  _append(line);
}

/**
 * Close the session block.
 *
 * @param {string} sessionId
 * @param {'ok'|'fail'} overallStatus
 * @param {string} [summary]
 */
function endSession(sessionId, overallStatus = 'ok', summary = '') {
  const icon    = overallStatus === 'ok' ? '✅' : '❌';
  const summaryLine = summary ? `  ${_time()}  ${icon} ${_pad('SESSION END')} ${summary}\n` : '';
  _append(`${summaryLine}${DIV_THICK}`);

  // Remove docId → sessionId mapping(s) for this sessionId
  for (const [docId, sid] of _sessionByDocId.entries()) {
    if (sid === sessionId) _sessionByDocId.delete(docId);
  }
}

/**
 * Write a lifecycle step using a docId directly (for use from the main process
 * where the sessionId is not easily accessible, e.g. FileVersionManager).
 *
 * @param {string} docId
 * @param {string} label
 * @param {'ok'|'skip'|'warn'|'fail'} status
 * @param {string} detail
 */
function logStepForDoc(docId, label, status, detail) {
  const sid = docId ? (_sessionByDocId.get(String(docId)) || null) : null;
  logStep(sid, label, status, detail);
}

/**
 * Write an error block using a docId directly.
 *
 * @param {string} docId
 * @param {string} label
 * @param {Error|object} err
 * @param {object} [extra]
 */
function logErrorForDoc(docId, label, err, extra = {}) {
  logError(label, err, extra);
}

/**
 * Write a standalone error detail block (multi-line) into the current session.
 * Called when a step fails and we want to dump the full error.
 *
 * @param {string} label    - step that failed (e.g. 'CHECK-IN')
 * @param {Error|object} err
 * @param {object} [extra]  - additional key/value pairs to dump
 */
function logError(label, err, extra = {}) {
  let block = `       ${'─'.repeat(58)}\n`;
  block    += `       ERROR in ${label}\n`;

  const msg    = (err && err.message) ? err.message : String(err || 'Unknown error');
  const status = (err && err.response && err.response.status) ? err.response.status : null;
  const body   = (err && err.response && err.response.data)
    ? JSON.stringify(err.response.data).slice(0, 300)
    : null;

  block += `       Message    : ${msg}\n`;
  if (status) block += `       HTTP Status: ${status}\n`;
  if (body)   block += `       Response   : ${body}\n`;

  for (const [k, v] of Object.entries(extra)) {
    block += `       ${String(k).padEnd(12)}: ${JSON.stringify(v)}\n`;
  }

  block += `       ${'─'.repeat(58)}\n`;
  _append(block);
}

/**
 * Returns the absolute path to the log file (for display to user / opening in explorer).
 */
function getLogFilePath() {
  return resolveLogFilePath();
}

// ─── Exports ─────────────────────────────────────────────────────────────────

module.exports = {
  startSession,
  logStep,
  logStepForDoc,
  logError,
  logErrorForDoc,
  endSession,
  getLogFilePath,
  resolveLogDir
};
