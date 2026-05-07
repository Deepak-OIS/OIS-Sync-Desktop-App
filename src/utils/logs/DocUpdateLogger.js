// DocUpdateLogger.js
// Writes a human-readable document save/upload lifecycle log.
// One UPDATE session is created each time a Ctrl+S / file change is detected.
// Log file: <logDir>/dms-doc-update-logs/doc-update-activity.log
//
// Log format (plain text, UTF-8):
//  ──────────────────────────────────────────────────────────────────
//  [2026-04-13 14:35:18]  UPDATE #3 — Document Save / Upload Lifecycle
//  File      : Invoice_April.xlsx
//  Doc ID    : d7e91abc-1234-...
//  Event     : modified  (state=editing)
//  ──────────────────────────────────────────────────────────────────
//  14:35:18  ✅ UPLOAD START  Debounce elapsed — uploading version (DocID: 42, overwrite: false)
//  14:35:20  ✅ UPLOAD DONE   Version uploaded successfully (DocID: 42)
//  ══════════════════════════════════════════════════════════════════
//

'use strict';

const fs   = require('fs');
const path = require('path');
const os   = require('os');

// ─── Constants ───────────────────────────────────────────────────────────────

const LOG_DIR_NAME  = 'dms-doc-update-logs';
const LOG_FILE_NAME = 'doc-update-activity.log';

// ─── Module-level state ──────────────────────────────────────────────────────

let _resolvedLogDir = null;
let _sessionCounter = 0;

// Map<docIdString, sessionId> — lets catch-block helpers write into the correct
// ongoing session using only a docId, without needing the sessionId directly.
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
      const probe = path.join(dir, '.write-test');
      fs.writeFileSync(probe, '1', 'utf8');
      fs.unlinkSync(probe);
      _resolvedLogDir = dir;
      return dir;
    } catch (_) {}
  }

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
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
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
  return '❌'; // 'fail' or anything else
}

function _pad(label, width = 14) {
  return String(label).padEnd(width, ' ');
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Start a new update session block in the log.
 * Called when a Ctrl+S / file change event is detected for a tracked open file.
 * Returns a sessionId to pass to subsequent calls for this save event.
 *
 * @param {object} meta
 * @param {string}  meta.fileName
 * @param {*}       meta.docId
 * @param {string}  meta.changeType   e.g. 'modified' | 'added'
 * @param {string}  [meta.state]      current file state e.g. 'open' | 'editing'
 * @param {string}  [meta.filePath]
 * @returns {string} sessionId
 */
function startUpdate(meta = {}) {
  _sessionCounter += 1;
  const sessionId  = String(_sessionCounter);
  const fileName   = meta.fileName  || '(unknown)';
  const docId      = meta.docId !== undefined && meta.docId !== null ? String(meta.docId) : '(none)';
  const changeType = meta.changeType || 'modified';
  const state      = meta.state      || '';

  if (docId && docId !== '(none)') {
    _sessionByDocId.set(docId, sessionId);
  }

  const header =
    `\n${DIV_THIN}` +
    `[${_ts()}]  UPDATE #${sessionId} — Document Save / Upload Lifecycle\n` +
    `File      : ${fileName}\n` +
    `Doc ID    : ${docId}\n` +
    `Event     : ${changeType}${state ? `  (state=${state})` : ''}\n` +
    (meta.filePath ? `Local Path: ${meta.filePath}\n` : '') +
    DIV_THIN;

  _append(header);
  return sessionId;
}

/**
 * Write a lifecycle step line.
 *
 * @param {string|null} sessionId  - returned by startUpdate(); null writes without session context
 * @param {string} label           - step label e.g. 'UPLOAD START', 'UPLOAD DONE', 'UPLOAD FAIL'
 * @param {'ok'|'skip'|'warn'|'fail'} status
 * @param {string} detail          - human-readable detail
 */
function logStep(sessionId, label, status, detail) {
  const line = `  ${_time()}  ${_icon(status)} ${_pad(label)} ${detail}\n`;
  _append(line);
}

/**
 * Write a lifecycle step using a docId directly (useful from catch blocks where
 * the sessionId is not easily in scope but docId is).
 */
function logStepForDoc(docId, label, status, detail) {
  const sid = docId != null ? (_sessionByDocId.get(String(docId)) || null) : null;
  logStep(sid, label, status, detail);
}

/**
 * Close the update session block.
 *
 * @param {string} sessionId
 * @param {'ok'|'fail'} overallStatus
 * @param {string} [summary]
 */
function endUpdate(sessionId, overallStatus = 'ok', summary = '') {
  const icon        = overallStatus === 'ok' ? '✅' : '❌';
  const summaryLine = summary ? `  ${_time()}  ${icon} ${_pad('UPDATE END')} ${summary}\n` : '';
  _append(`${summaryLine}${DIV_THICK}`);

  // Remove docId → sessionId mapping for this session
  for (const [docId, sid] of _sessionByDocId.entries()) {
    if (sid === sessionId) _sessionByDocId.delete(docId);
  }
}

/**
 * Write a standalone error detail block.
 * Used in catch blocks where no sessionId context is available.
 *
 * @param {string} label    - step/function that failed e.g. 'VERSION-UPLOAD', 'MONITOR-TICK'
 * @param {Error|object} err
 * @param {object} [extra]  - additional key/value pairs to dump (e.g. { filePath, docId })
 */
function logError(label, err, extra = {}) {
  let block = `\n  [${_ts()}] ❌ ERROR — ${label}\n`;
  block    += `       ${'─'.repeat(56)}\n`;

  const msg    = (err && err.message) ? err.message : String(err || 'Unknown error');
  const code   = (err && err.code)    ? err.code    : null;
  const status = (err && err.response && err.response.status) ? err.response.status : null;
  const body   = (err && err.response && err.response.data)
    ? JSON.stringify(err.response.data).slice(0, 300)
    : null;

  block += `       Message    : ${msg}\n`;
  if (code)   block += `       Error Code : ${code}\n`;
  if (status) block += `       HTTP Status: ${status}\n`;
  if (body)   block += `       Response   : ${body}\n`;

  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null) {
      block += `       ${String(k).padEnd(12)}: ${JSON.stringify(v)}\n`;
    }
  }

  block += `       ${'─'.repeat(56)}\n`;
  _append(block);
}

/**
 * Write an error block using a docId directly.
 * Looks up the current session for that docId (if any) and prepends context.
 *
 * @param {*} docId
 * @param {string} label
 * @param {Error|object} err
 * @param {object} [extra]
 */
function logErrorForDoc(docId, label, err, extra = {}) {
  const docIdStr = docId !== undefined && docId !== null ? String(docId) : null;
  logError(label, err, { docId: docIdStr, ...extra });
}

/**
 * Returns the absolute path to the log file (for display / opening in explorer).
 */
function getLogFilePath() {
  return resolveLogFilePath();
}

// ─── Exports ─────────────────────────────────────────────────────────────────

module.exports = {
  startUpdate,
  logStep,
  logStepForDoc,
  logError,
  logErrorForDoc,
  endUpdate,
  getLogFilePath,
  resolveLogDir,
};
