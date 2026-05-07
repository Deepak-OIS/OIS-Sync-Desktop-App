const path = require('path');
const axios = require('axios');

function resolveDmsBase() {
  let apiBase = (typeof window !== 'undefined' && window.DMS_BASE) ? window.DMS_BASE : null;
  if (!apiBase) {
    try {
      const config = require(path.join(__dirname, '../config/apiBase'));
      apiBase = config.getDmsBase();
    } catch (_) {
      // ignore
    }
  }
  if (apiBase) apiBase = String(apiBase).replace(/\/+$/, '');
  return apiBase || null;
}

function safeGetConfigValue(key) {
  try {
    const config = require(path.join(__dirname, '../config/config'));
    return config && typeof config.get === 'function' ? config.get(key) : undefined;
  } catch (_) {
    return undefined;
  }
}

function normalizeEmailList(value) {
  if (!value) return '';
  if (Array.isArray(value)) {
    return value
      .map(v => String(v || '').trim())
      .filter(Boolean)
      .join(', ');
  }
  const raw = String(value);
  const parts = raw.split(/[;,\n\r]+/g).map(s => s.trim()).filter(Boolean);
  return parts.length ? parts.join(', ') : raw.trim();
}

function resolveMigrationFailureEmailTo(options = {}) {
  const direct = normalizeEmailList(options && options.to);
  if (direct) return direct;

  const fromEnv = (
    process.env.MIGRATION_FAILURE_EMAIL_TO ||
    process.env.OISSYNC_MIGRATION_FAILURE_EMAIL_TO ||
    process.env.OIS_SYNC_MIGRATION_FAILURE_EMAIL_TO
  );
  if (fromEnv && String(fromEnv).trim()) return normalizeEmailList(fromEnv);

  const fromCfg = (
    safeGetConfigValue('MIGRATION_FAILURE_EMAIL_TO') ||
    safeGetConfigValue('OISSYNC_MIGRATION_FAILURE_EMAIL_TO') ||
    safeGetConfigValue('OIS_SYNC_MIGRATION_FAILURE_EMAIL_TO')
  );
  if (fromCfg && String(fromCfg).trim()) return normalizeEmailList(fromCfg);

  return '';
}

function resolveMigrationFailureEmailCc(options = {}) {
  const direct = normalizeEmailList(options && (options.cc || options.CC));
  if (direct) return direct;

  const fromEnv = (
    process.env.MIGRATION_FAILURE_EMAIL_CC ||
    process.env.OISSYNC_MIGRATION_FAILURE_EMAIL_CC ||
    process.env.OIS_SYNC_MIGRATION_FAILURE_EMAIL_CC
  );
  if (fromEnv && String(fromEnv).trim()) return normalizeEmailList(fromEnv);

  const fromCfg = (
    safeGetConfigValue('MIGRATION_FAILURE_EMAIL_CC') ||
    safeGetConfigValue('OISSYNC_MIGRATION_FAILURE_EMAIL_CC') ||
    safeGetConfigValue('OIS_SYNC_MIGRATION_FAILURE_EMAIL_CC')
  );
  if (fromCfg && String(fromCfg).trim()) return normalizeEmailList(fromCfg);

  return '';
}

function resolveMigrationReportEmailTo(options = {}) {
  const direct = normalizeEmailList(options && options.to);
  if (direct) return direct;

  const fromEnv = (
    process.env.MIGRATION_REPORT_EMAIL_TO ||
    process.env.OISSYNC_MIGRATION_REPORT_EMAIL_TO ||
    process.env.OIS_SYNC_MIGRATION_REPORT_EMAIL_TO
  );
  if (fromEnv && String(fromEnv).trim()) return normalizeEmailList(fromEnv);

  const fromCfg = (
    safeGetConfigValue('MIGRATION_REPORT_EMAIL_TO') ||
    safeGetConfigValue('OISSYNC_MIGRATION_REPORT_EMAIL_TO') ||
    safeGetConfigValue('OIS_SYNC_MIGRATION_REPORT_EMAIL_TO')
  );
  if (fromCfg && String(fromCfg).trim()) return normalizeEmailList(fromCfg);

  return resolveMigrationFailureEmailTo(options);
}

function resolveMigrationReportEmailCc(options = {}) {
  const direct = normalizeEmailList(options && (options.cc || options.CC));
  if (direct) return direct;

  const fromEnv = (
    process.env.MIGRATION_REPORT_EMAIL_CC ||
    process.env.OISSYNC_MIGRATION_REPORT_EMAIL_CC ||
    process.env.OIS_SYNC_MIGRATION_REPORT_EMAIL_CC
  );
  if (fromEnv && String(fromEnv).trim()) return normalizeEmailList(fromEnv);

  const fromCfg = (
    safeGetConfigValue('MIGRATION_REPORT_EMAIL_CC') ||
    safeGetConfigValue('OISSYNC_MIGRATION_REPORT_EMAIL_CC') ||
    safeGetConfigValue('OIS_SYNC_MIGRATION_REPORT_EMAIL_CC')
  );
  if (fromCfg && String(fromCfg).trim()) return normalizeEmailList(fromCfg);

  // If a report-specific CC isn't set, fall back to failure CC.
  return resolveMigrationFailureEmailCc(options);
}

/**
 * Fetch SMTP settings (default only) from API.
 * Endpoint: {apiBase}/EmailSMTPSetting?companyId={companyId}&clientId={clientId}
 */
async function fetchDefaultEmailSmtpSetting(companyId, clientId, options = {}) {
  try {
    const token = options.token || (typeof localStorage !== 'undefined' ? localStorage.getItem('session.dmsToken') : null);
    if (!token) return null;

    const apiBase = options.apiBase || resolveDmsBase();
    if (!apiBase) return null;

    const cid = Number(companyId) || 0;
    const clid = (clientId || '').toString();
    if (!cid || !clid) return null;

    const url = `${apiBase}/EmailSMTPSetting?companyId=${encodeURIComponent(String(cid))}&clientId=${encodeURIComponent(clid)}`;
    const resp = await axios.get(url, { headers: { Authorization: token } });
    const list = Array.isArray(resp?.data) ? resp.data : [];
    const def = list.find(x => x && x.isDefault === true);
    return def || null;
  } catch (_) {
    return null;
  }
}

function computeMigrationFailureCounts(items) {
  const arr = Array.isArray(items) ? items : [];
  let folderFailed = 0;
  let fileFailed = 0;
  for (const it of arr) {
    const t = (it && it.type) ? String(it.type).toLowerCase() : 'file';
    if (t === 'folder' || t === 'directory') folderFailed++;
    else fileFailed++;
  }
  return { folderFailed, fileFailed, totalFailed: folderFailed + fileFailed };
}

function pad2(n) {
  const x = Math.max(0, Number(n) || 0);
  return x < 10 ? `0${x}` : String(x);
}

function formatExecutionTime(dt = new Date()) {
  try {
    const d = dt instanceof Date ? dt : new Date(dt);
    if (isNaN(d.getTime())) return new Date().toISOString();
    const day = pad2(d.getDate());
    const month = pad2(d.getMonth() + 1);
    const year = String(d.getFullYear());

    let hours = d.getHours();
    const minutes = pad2(d.getMinutes());
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12;
    if (hours === 0) hours = 12;
    const hh = pad2(hours);

    return `${day}-${month}-${year}, ${hh}:${minutes} ${ampm}`;
  } catch (_) {
    return new Date().toISOString();
  }
}

function buildMigrationReportText(options = {}) {
  const contextRaw = (options.contextDisplay || options.context || '').toString().trim();
  const context = contextRaw || 'Upload Failed';
  const executionTime = formatExecutionTime(options.executedAt || new Date());
  const targetFolderName = (options.folderName || '').toString().trim();

  const totals = options.reportCounts || options.counts || {};
  const totalFolders = Math.max(0, Number(totals.totalFoldersProcessed ?? totals.totalFolders) || 0);
  const totalFiles = Math.max(0, Number(totals.totalFilesProcessed ?? totals.totalFiles) || 0);
  const successfulFolders = Math.max(0, Number(totals.successfulFolders ?? totals.foldersSuccess) || 0);
  const successfulFiles = Math.max(0, Number(totals.successfulFiles ?? totals.filesSuccess) || 0);
  const failedFolders = Math.max(0, Number(totals.failedFolders ?? totals.foldersFailed) || 0);
  const failedFiles = Math.max(0, Number(totals.failedFiles ?? totals.filesFailed) || 0);

  const hasFailures = (failedFolders + failedFiles) > 0;
  const closingLine = hasFailures
    ? 'Kindly review the failed file uploads and take the necessary corrective actions.'
    : 'Migration completed successfully. No failed uploads detected.';

  // Create properly formatted plain text with explicit line breaks
  return [
    'Hi Team,',
    '',
    'Please find below the OIS Sync migration report for the recent upload operation.',
    '',
    'Migration Details',
    'Migration Context: ' + context,
    'Execution Time: ' + executionTime,
    'Target Folder: ' + targetFolderName,
    '',
    'Migration Report Summary',
    'Category          Total Processed     Successful     Failed',
    '------------------------------------------------------------',
    `Folders           ${totalFolders.toString().padStart(5)}               ${successfulFolders.toString().padStart(5)}            ${failedFolders.toString().padStart(5)}`,
    `Files             ${totalFiles.toString().padStart(5)}               ${successfulFiles.toString().padStart(5)}            ${failedFiles.toString().padStart(5)}`,
    '------------------------------------------------------------',
    '',
    closingLine,
    '',
    'Thanks & Regards,',
    'Office Infosystems LLC Team'
  ].join('\n');
}

function buildMigrationReportHTML(options = {}) {
  const contextRaw = (options.contextDisplay || options.context || '').toString().trim();
  const context = contextRaw || 'Upload Failed';
  const executionTime = formatExecutionTime(options.executedAt || new Date());
  const targetFolderName = (options.folderName || '').toString().trim();

  const totals = options.reportCounts || options.counts || {};
  const totalFolders = Math.max(0, Number(totals.totalFoldersProcessed ?? totals.totalFolders) || 0);
  const totalFiles = Math.max(0, Number(totals.totalFilesProcessed ?? totals.totalFiles) || 0);
  const successfulFolders = Math.max(0, Number(totals.successfulFolders ?? totals.foldersSuccess) || 0);
  const successfulFiles = Math.max(0, Number(totals.successfulFiles ?? totals.filesSuccess) || 0);
  const failedFolders = Math.max(0, Number(totals.failedFolders ?? totals.foldersFailed) || 0);
  const failedFiles = Math.max(0, Number(totals.failedFiles ?? totals.filesFailed) || 0);

  const hasFailures = (failedFolders + failedFiles) > 0;
  const closingLine = hasFailures
    ? 'Kindly review the failed file uploads and take the necessary corrective actions.'
    : 'Migration completed successfully. No failed uploads detected.';

  // HTML with explicit line breaks using <br> tags
  return `
<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
</head>
<body style="font-family: Arial, sans-serif; line-height: 1.6;">
    <p>Hi Team,</p>
    <p>Please find below the <strong>OIS Sync migration report</strong> for the recent upload operation.</p>
    
    <p><strong>Migration Details</strong><br>
    Migration Context: ${context}<br>
    Execution Time: ${executionTime}<br>
    Target Folder: ${targetFolderName}</p>
    
    <p><strong>Migration Report Summary</strong></p>
    <table border="1" cellpadding="10" cellspacing="0" style="border-collapse: collapse; margin: 10px 0;">
        <tr style="background-color: #f2f2f2;">
            <th style="text-align: left; padding: 10px;">Category</th>
            <th style="padding: 10px;">Total Processed</th>
            <th style="padding: 10px;">Successful</th>
            <th style="padding: 10px;">Failed</th>
        </tr>
        <tr>
            <td style="text-align: left; padding: 10px;"><strong>Folders</strong></td>
            <td style="padding: 10px; text-align: center;">${totalFolders}</td>
            <td style="padding: 10px; text-align: center;">${successfulFolders}</td>
            <td style="padding: 10px; text-align: center;">${failedFolders}</td>
        </tr>
        <tr>
            <td style="text-align: left; padding: 10px;"><strong>Files</strong></td>
            <td style="padding: 10px; text-align: center;">${totalFiles}</td>
            <td style="padding: 10px; text-align: center;">${successfulFiles}</td>
            <td style="padding: 10px; text-align: center;">${failedFiles}</td>
        </tr>
    </table>
    
    <p>${closingLine}</p>
    
    <p>Thanks &amp; Regards,<br>
    <strong>Office Infosystems LLC Team</strong></p>
</body>
</html>`;
}

async function sendMigrationFailureEmailIfPossible(failedItems, options = {}) {
  try {
    const overrides = options && options.failureCounts ? options.failureCounts : null;
    const counts = overrides
      ? {
        folderFailed: Math.max(0, Number(overrides.folderFailed) || 0),
        fileFailed: Math.max(0, Number(overrides.fileFailed) || 0)
      }
      : computeMigrationFailureCounts(failedItems);

    const folderFailed = Math.max(0, Number(counts.folderFailed) || 0);
    const fileFailed = Math.max(0, Number(counts.fileFailed) || 0);
    const totalFailed = folderFailed + fileFailed;
    if (totalFailed <= 0) return { success: false, skipped: true, reason: 'No failures' };

    const to = resolveMigrationFailureEmailTo(options);
    if (!to) return { success: false, skipped: true, reason: 'No TO address configured' };

    const cc = resolveMigrationFailureEmailCc(options);

    const userData = (() => {
      try { return JSON.parse((typeof localStorage !== 'undefined' ? localStorage.getItem('userData') : null) || 'null'); } catch (_) { return null; }
    })();

    const companyId = Number((typeof localStorage !== 'undefined' ? localStorage.getItem('session.selectedCompanyId') : null)) || Number(options.companyId) || 0;
    const clientId = (userData?.userDetails?.ClientId || userData?.clientId || options.clientId || 'CL000001').toString();

    const smtp = await fetchDefaultEmailSmtpSetting(companyId, clientId, options);
    if (!smtp) return { success: false, skipped: true, reason: 'No default SMTP config' };

    const folderId = (options.folderId || '').toString();
    const folderName = (options.folderName || '').toString();
    const subject = options.subject || `OIS Sync Migration Report - ${folderName} - Failures Detected`;

    // Prefer explicit report counts (passed by caller). If missing, derive from totals/failures.
    const reportCounts = (() => {
      if (options.reportCounts && typeof options.reportCounts === 'object') {
        return options.reportCounts;
      }

      const totalFoldersProcessed = Math.max(0, Number(options.totalFoldersProcessed) || 0);
      const totalFilesProcessed = Math.max(0, Number(options.totalFilesProcessed) || 0);

      // For backwards compatibility, use failureCounts as failed*.
      const failedFolders = folderFailed;
      const failedFiles = fileFailed;

      const successfulFolders = Math.max(0, totalFoldersProcessed - failedFolders);
      const successfulFiles = Math.max(0, totalFilesProcessed - failedFiles);

      return {
        totalFoldersProcessed,
        totalFilesProcessed,
        successfulFolders,
        successfulFiles,
        failedFolders,
        failedFiles
      };
    })();

    const contextDisplay = (options.contextDisplay || options.context || '').toString().trim() || (options.context ? String(options.context) : 'Upload Failed');
    
    // Generate both text and HTML versions
    const text = buildMigrationReportText({
      contextDisplay,
      executedAt: options.executedAt || new Date(),
      folderName: folderName,
      reportCounts
    });

    const html = buildMigrationReportHTML({
      contextDisplay,
      executedAt: options.executedAt || new Date(),
      folderName: folderName,
      reportCounts
    });
    const { ipcRenderer } = require('electron');

    const payload = {
      smtp: {
        host: smtp.host,
        userName: smtp.userName,
        password: smtp.password,
        isEnableSSL: smtp.isEnableSSL,
        port: smtp.port
      },
      mail: {
        to,
        cc,
        subject,
        text,
        html
      }
    };

    return await ipcRenderer.invoke('email:send-smtp', payload);
  } catch (e) {
    console.error('Error sending migration failure email:', e);
    return { success: false, error: (e && (e.message || String(e))) || 'Unknown error' };
  }
}

// Send a report email even when there are NO failures (success case).
// Uses the same report template so recipients see consistent tables.
async function sendMigrationReportEmailIfPossible(options = {}) {
  try {
    const to = resolveMigrationReportEmailTo(options);
    if (!to) return { success: false, skipped: true, reason: 'No TO address configured' };

    const cc = resolveMigrationReportEmailCc(options);

    const userData = (() => {
      try { return JSON.parse((typeof localStorage !== 'undefined' ? localStorage.getItem('userData') : null) || 'null'); } catch (_) { return null; }
    })();

    const token = options.token || (typeof localStorage !== 'undefined' ? localStorage.getItem('session.dmsToken') : null);

    const companyId = Number((typeof localStorage !== 'undefined' ? localStorage.getItem('session.selectedCompanyId') : null)) || Number(options.companyId) || 0;
    const clientId = (userData?.userDetails?.ClientId || userData?.clientId || options.clientId || 'CL000001').toString();

    const smtp = await fetchDefaultEmailSmtpSetting(companyId, clientId, { token, apiBase: options.apiBase });
    if (!smtp) return { success: false, skipped: true, reason: 'No default SMTP config' };

    const folderName = (options.folderName || '').toString();
    const contextDisplay = (options.contextDisplay || options.context || '').toString().trim() || 'Migration Completed';

    const reportCounts = (options.reportCounts && typeof options.reportCounts === 'object') ? options.reportCounts : {
      totalFoldersProcessed: Math.max(0, Number(options.totalFoldersProcessed) || 0),
      totalFilesProcessed: Math.max(0, Number(options.totalFilesProcessed) || 0),
      successfulFolders: Math.max(0, Number(options.successfulFolders) || 0),
      successfulFiles: Math.max(0, Number(options.successfulFiles) || 0),
      failedFolders: Math.max(0, Number(options.failedFolders) || 0),
      failedFiles: Math.max(0, Number(options.failedFiles) || 0)
    };

    const subject = options.subject || `OIS Sync Migration Report - ${folderName} - Completed`;

    const text = buildMigrationReportText({
      contextDisplay,
      executedAt: options.executedAt || new Date(),
      folderName,
      reportCounts
    });

    const html = buildMigrationReportHTML({
      contextDisplay,
      executedAt: options.executedAt || new Date(),
      folderName,
      reportCounts
    });

    const { ipcRenderer } = require('electron');
    const payload = {
      smtp: {
        host: smtp.host,
        userName: smtp.userName,
        password: smtp.password,
        isEnableSSL: smtp.isEnableSSL,
        port: smtp.port
      },
      mail: {
        to,
        cc,
        subject,
        text,
        html
      }
    };

    return await ipcRenderer.invoke('email:send-smtp', payload);
  } catch (e) {
    console.error('Error sending migration report email:', e);
    return { success: false, error: (e && (e.message || String(e))) || 'Unknown error' };
  }
}

module.exports = {
  fetchDefaultEmailSmtpSetting,
  sendMigrationFailureEmailIfPossible,
  sendMigrationReportEmailIfPossible,
  resolveMigrationFailureEmailTo,
  resolveMigrationFailureEmailCc,
  resolveMigrationReportEmailTo,
  resolveMigrationReportEmailCc,
  buildMigrationReportText,
  buildMigrationReportHTML
};