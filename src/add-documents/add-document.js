(function () {
  try {
    const path = require('path');
    const fs = require('fs');
    const os = require('os');
    const { spawn } = require('child_process');
    const axios = require('axios');
    const { v4: uuidv4 } = require('uuid');
    const crypto = require('crypto');
    const root = path.join(__dirname);

    // Migration email (folders-migration only)
    const { sendMigrationFailureEmailIfPossible, sendMigrationReportEmailIfPossible } = require('../utils/MigrationFailureEmailService');
    // Retry handler for transient 401/503 errors during bulk uploads.
    // Retries up to 4 times with exponential backoff before triggering logout.
    const { withUploadRetry, setUploadRetryActive } = require('../utils/UploadRetryHandler');

    // Configuration
    const RESTRICTED_EXTENSIONS = ['exe'];
    const AVAILABLE_TAGS = [
      { tagName: 'Finance', tagId: '1', selected: false, removable: false },
      { tagName: 'Legal', tagId: '2', selected: false, removable: false },
      { tagName: 'Human Resources', tagId: '3', selected: false, removable: false },
      { tagName: 'Operations', tagId: '4', selected: false, removable: false },
      { tagName: 'Sales', tagId: '5', selected: false, removable: false },
      { tagName: 'IT', tagId: '6', selected: false, removable: false },
      { tagName: 'Marketing', tagId: '7', selected: false, removable: false }
    ];
    let selectedFiles = [];
    let selectedStorage = 'server'; // Default to server
    let markupEnsured = false;
    let storageSettings = null;
    let currentFolderSpace = 0; // in bytes
    let uploadInProgress = false; // Track if upload is in progress
    let currentFolderName = ''; // Track current folder name
    let currentFolderDocNames = []; // list of existing document names in current folder (lowercased)
    let currentFolder = null; // Store current folder object with id and all properties
    let currentFolderPath = null; // Store folderPath from API for reuse
    let currentFolderPathLoadPromise = null; // In-flight loader for folderPath

    // folders-with-files: per-folder doc-name cache for pre-upload duplicate checks
    // folderId -> { namesSet: Set<string>, fetchedAt: number }
    const folderDocNamesCache = new Map();
    const folderDocNamesInFlight = new Map();

    async function fetchFolderDocNamesLowerSet(folderId) {
      const key = String(folderId || '').trim();
      if (!key) return new Set();

      const cached = folderDocNamesCache.get(key);
      if (cached && cached.namesSet instanceof Set) {
        return cached.namesSet;
      }

      const inflight = folderDocNamesInFlight.get(key);
      if (inflight) {
        return await inflight;
      }

      const p = (async () => {
        try {
          const token = localStorage.getItem('session.dmsToken');
          if (!token) return new Set();

          const apiBase = resolveDmsBase();
          if (!apiBase) return new Set();

          const folderSpaceApi = `${apiBase}/Document/Folderspace/${key}`;
          const res = await axios.get(folderSpaceApi, { headers: { Authorization: token } });
          const list = res?.data?.documentList || [];
          const names = Array.isArray(list)
            ? list.map(n => (n || '').toString().trim().toLowerCase()).filter(Boolean)
            : [];
          const set = new Set(names);
          folderDocNamesCache.set(key, { namesSet: set, fetchedAt: Date.now() });
          return set;
        } catch (e) {
          console.warn('⚠️ Failed to fetch folder doc list for pre-upload check:', e?.message || e);
          const empty = new Set();
          // Cache empty on error to avoid hammering the API per file.
          folderDocNamesCache.set(key, { namesSet: empty, fetchedAt: Date.now() });
          return empty;
        } finally {
          folderDocNamesInFlight.delete(key);
        }
      })();

      folderDocNamesInFlight.set(key, p);
      return await p;
    }
    // Fetch and store folderPath for a folder
    async function fetchAndStoreFolderPath(folderId, companyId, clientId) {
      const job = (async () => {
        try {
          const apiBase = resolveDmsBase();
          if (!apiBase) {
            console.error('❌ Unable to determine API base URL');
            currentFolderPath = null;
            return null;
          }
          const token = localStorage.getItem('session.dmsToken');
          const apiUrl = `${apiBase}/Category/return-folder-path`;
          const payload = {
            parentFolderId: folderId || '',
            companyId: companyId || '',
            clientId: clientId || ''
          };
          const response = await axios.post(apiUrl, payload, { headers: { Authorization: token } });
          if (Array.isArray(response.data) && response.data.length > 0) {
            currentFolderPath = response.data[0].folderPath || null;
          } else {
            currentFolderPath = null;
          }
          return currentFolderPath;
        } catch (e) {
          currentFolderPath = null;
          console.error('Failed to fetch folderPath:', e);
          return null;
        }
      })();

      currentFolderPathLoadPromise = job;
      return job;
    }

    let markAllConfidential = false; // Track if all files should be marked as confidential
    let selectedFilesMeta = {}; // metadata keyed by file key

    function ensureFileInstanceId(file) {
      if (!file) return;
      try {
        if (file.__admInstanceId) return;
        const id = uuidv4();
        try {
          Object.defineProperty(file, '__admInstanceId', {
            value: id,
            enumerable: false,
            configurable: true
          });
        } catch (_) {
          // Fallback when defineProperty isn't allowed
          file.__admInstanceId = id;
        }
      } catch (_) { }
    }
    let aiSuggestedTagsByFile = {}; // Track AI-suggested tags by file key (not yet selected)
    let aiErrorFileKeys = new Set(); // Track files that failed AI tagging (error 400)
    let aiPermissionDeniedFileKeys = new Set(); // Track files with permission denied
    let aiPermissionCached = null; // Cache permission check result (true/false/null)
    let aiMetaTagPermission = null;
    let currentEditingFileIndex = null; // Track which file is being edited
    let currentFileTagStates = {}; // Track tag states for currently editing file
    let allAvailableTags = [...AVAILABLE_TAGS]; // Copy of available tags (including custom ones)
    let uploadMode = 'folders-with-files'; // 'files' | 'folders' | 'folders-with-files'
    let selectedFolderTree = null; // Store folder tree structure for folders-only mode (can exist even with no files)

    // Large folder support: avoid blocking UI while rendering/stating tens of thousands of files
    let bulkScannerStatsInProgress = false;
    let scannerStatsJobId = 0;
    let fileListRenderToken = 0;

    // Selected Files table pagination (renderer-side for performance)
    const FILE_TABLE_PAGE_SIZE = 50;
    let fileTablePageIndex = 0;
    let fileTableLastTotal = 0;

    // Scanner lazy paging (Folders With Files): load only visible pages into selectedFiles.
    // This avoids building a 50k+ flat list up-front; remaining files are materialized on-demand.
    let scannerLazyPager = null; // { diskRootPath, rootNode, rootName, stack, done, totalFiles }
    let scannerLazyPagerBusy = false;

    // Tree rendering guardrails: showing every file node in the tree can freeze the renderer.
    // For large scans we fallback to folders-only tree and show files in the table.
    const MAX_TREE_NODES_WITH_FILES = 9000; // folders + files
    const MAX_TREE_FILES_WITH_FILES = 3500; // file nodes

    // Folder structure tree visibility: disabled by default to skip expensive DOM rendering
    // for large scans (100k+ folders). User enables via "Show Structure" checkbox.
    let showStructureTree = false;

    // Header counts: show how many files/folders are in the current selection.
    let selectionCountsSourceNode = null; // root node used only for counting (may include files even if upload tree is folders-only)
    let selectionCountsJobId = 0;

    //#region Folder Migration Start
    let migrationTreeCache = null; // Cached payload loaded from src/config/output.json: { rootPath, structure }
    let migrationTreeLoadPromise = null; // In-flight loader to avoid duplicate reads
    const DEFAULT_MIGRATION_OUTPUT_JSON_PATH = path.join(__dirname, '../config/output.json'); // default (dev)
    let migrationOutputJsonPath = DEFAULT_MIGRATION_OUTPUT_JSON_PATH;
    // True only after running folder_scanner.exe in this renderer session.
    // Used to avoid deleting the default/sample output.json unless we actually generated it.
    let migrationOutputJsonIsGenerated = false;
    let migrationSelectedDiskRootPath = null; // Folder user chose/dropped for the last Migration scan
    let migrationSelectedDiskRootPaths = null; // Array of disk roots when scanning multiple folders in Migration

    // Migration: total size calculation (for available-space validation)
    let migrationSizeCalcInProgress = false;
    let migrationSizeCalcJobId = 0;
    let migrationSizeCache = new Map(); // fullPath(lowercased) -> bytes

    // Migration: failures grid state (for Retry Now)
    const MIGRATION_FAILURES_PAGE_SIZE = 50;
    const migrationFailuresState = {
      items: [],
      jsonPath: null,
      retryInProgress: false,
      handlersWired: false,
      pageIndex: 0,
      lastLoadedFolderId: null,
      lastLoadedAt: 0
    };

    // Upload (non-migration) failures grid state (for Retry Now)
    const uploadFailuresState = {
      items: [],
      retryInProgress: false,
      pageIndex: 0
    };

    function getActiveFailuresState() {
      return uploadMode === 'folders-migration' ? migrationFailuresState : uploadFailuresState;
    }

    function getFailuresTitleBase() {
      return uploadMode === 'folders-migration' ? 'Migration Failures' : 'Upload Failures';
    }

    function setFailuresHeaderText(titleBase, count) {
      try {
        let el = document.getElementById('admMigrationFailuresTitle');
        if (!el) {
          el = document.querySelector('#admMigrationFailures .adm-migration-failures-header h4')
            || document.querySelector('#admMigrationFailures .adm-migration-failures-header .adm-file-list-title');
        }
        if (!el) return;
        const n = Number(count) || 0;
        const t = titleBase ? String(titleBase) : 'Upload Failures';
        el.textContent = n > 0 ? `${t} (${n})` : t;
      } catch (_) { }
    }

    function clearUploadFailuresState() {
      uploadFailuresState.items = [];
      uploadFailuresState.retryInProgress = false;
      uploadFailuresState.pageIndex = 0;
      // Do not hide if migration is currently active.
      if (uploadMode !== 'folders-migration') {
        try { hideMigrationFailuresGrid(); } catch (_) { }
        try { setFailuresHeaderText('Upload Failures', 0); } catch (_) { }
      }
      try {
        const tbody = document.getElementById('admMigrationFailuresBody');
        if (tbody && uploadMode !== 'folders-migration') tbody.innerHTML = '';
      } catch (_) { }
      try {
        const pager = document.getElementById('admMigrationFailuresPager');
        if (pager && uploadMode !== 'folders-migration') pager.style.display = 'none';
      } catch (_) { }
    }

    function clampUploadFailuresPageIndex(totalItems) {
      const total = Math.max(0, Number(totalItems) || 0);
      const totalPages = Math.max(1, Math.ceil(total / MIGRATION_FAILURES_PAGE_SIZE));
      const idx = Math.max(0, Math.min(Number(uploadFailuresState.pageIndex) || 0, totalPages - 1));
      uploadFailuresState.pageIndex = idx;
      return { total, totalPages, pageIndex: idx };
    }

    function renderUploadFailuresPager(totalItems) {
      try {
        const els = getMigrationFailuresPagerEls();
        if (!els.wrap) return;

        const total = Math.max(0, Number(totalItems) || 0);
        const totalPages = Math.ceil(total / MIGRATION_FAILURES_PAGE_SIZE);
        if (!total || totalPages <= 1) {
          els.wrap.style.display = 'none';
          uploadFailuresState.pageIndex = 0;
          return;
        }

        const clamped = clampUploadFailuresPageIndex(total);
        const pageIndex = clamped.pageIndex;

        els.wrap.style.display = '';

        if (els.info) {
          const start = pageIndex * MIGRATION_FAILURES_PAGE_SIZE + 1;
          const end = Math.min(total, (pageIndex + 1) * MIGRATION_FAILURES_PAGE_SIZE);
          els.info.textContent = `${start}-${end} of ${total}`;
        }

        if (els.prev) els.prev.disabled = pageIndex <= 0;
        if (els.next) els.next.disabled = pageIndex >= (totalPages - 1);
        if (els.first) els.first.style.display = totalPages > 2 ? '' : 'none';
        if (els.last) els.last.style.display = totalPages > 2 ? '' : 'none';
        if (els.first) els.first.disabled = pageIndex <= 0;
        if (els.last) els.last.disabled = pageIndex >= (totalPages - 1);
      } catch (_) { }
    }

    function renderUploadFailuresGrid(items) {
      try {
        ensureMigrationFailuresUiWired();

        const wrap = document.getElementById('admMigrationFailures');
        const tbody = document.getElementById('admMigrationFailuresBody');
        const btn = document.getElementById('admMigrationRetryNow');
        const fileList = document.getElementById('admFileList');
        if (!wrap || !tbody) return;

        if (uploadMode === 'folders-migration' || !items || items.length === 0) {
          // For migration, the migration renderer owns this area.
          if (uploadMode !== 'folders-migration') {
            wrap.style.display = 'none';
            tbody.innerHTML = '';
            if (btn) {
              btn.disabled = true;
              btn.style.display = 'none';
            }
            setFailuresHeaderText('Upload Failures', 0);
            renderUploadFailuresPager(0);
            try {
              const choose = document.getElementById('admChoose');
              if (choose) {
                choose.textContent = 'Upload';
                choose.title = 'Upload';
                choose.setAttribute('aria-label', 'Upload');
                // If we previously disabled Choose while failures were visible, re-sync it now.
                try {
                  choose.disabled = false;
                  checkTotalSizeAndToggleChoose();
                } catch (_) { }
              }
            } catch (_) { }

            // Restore Selected Files grid when failures UI is hidden.
            if (fileList && selectedFiles && selectedFiles.length > 0) {
              try { updateFileListDisplay(selectedFiles); } catch (_) { }
            }
          }
          return;
        }

        wrap.style.display = 'block';
        if (btn) {
          btn.style.display = '';
          btn.disabled = !!uploadFailuresState.retryInProgress;
        }

        // Requirement (folders-with-files): when Upload Failures grid is visible,
        // hide the Selected Files grid to avoid confusion.
        if (uploadMode === 'folders-with-files' && fileList) {
          fileList.style.display = 'none';
        }

        setFailuresHeaderText('Upload Failures', items.length);

        try {
          const choose = document.getElementById('admChoose');
          if (choose) {
            if (uploadMode === 'folders-with-files') {
              // Requirement: in folders-with-files we already have a dedicated Retry Now button,
              // so do not repurpose the primary Upload button.
              choose.textContent = 'Upload';
              choose.title = 'Upload';
              choose.setAttribute('aria-label', 'Upload');
              choose.disabled = true;
            } else {
              choose.textContent = 'Retry Now';
              choose.title = 'Retry Now';
              choose.setAttribute('aria-label', 'Retry Now');
            }
          }
        } catch (_) { }

        renderUploadFailuresPager(items.length);
        const clamped = clampUploadFailuresPageIndex(items.length);
        const startIdx = clamped.pageIndex * MIGRATION_FAILURES_PAGE_SIZE;
        const pageItems = items.slice(startIdx, startIdx + MIGRATION_FAILURES_PAGE_SIZE);

        const getDisplayErrorText = (value) => {
          const t = normalizeErrorMessage(value);
          return t || '';
        };

        const rows = pageItems.map((it) => {
          const typeRaw = (it && it.type) ? String(it.type) : 'File';
          const type = typeRaw;
          const name = (it && (it.fileName || it.folderName || it.name)) ? String(it.fileName || it.folderName || it.name) : 'Unknown';
          const p = (it && (it.diskPath || it.path || it.folderPathKey)) ? String(it.diskPath || it.path || it.folderPathKey) : '';
          const err = getDisplayErrorText(it && it.error);
          return `
            <tr>
              <td>${escapeHtmlSafe(type)}</td>
              <td title="${escapeHtmlSafe(name)}">${escapeHtmlSafe(name)}</td>
              <td class="adm-migration-fail-path" title="${escapeHtmlSafe(p)}">${escapeHtmlSafe(p)}</td>
              <td class="adm-migration-fail-error" title="${escapeHtmlSafe(err)}">${escapeHtmlSafe(err)}</td>
            </tr>
          `;
        }).join('');

        tbody.innerHTML = rows;
      } catch (e) {
        console.warn('Failed to render upload failures grid', e);
      }
    }

    function showUploadFailuresGrid(items) {
      uploadFailuresState.items = Array.isArray(items) ? items.slice() : [];
      renderUploadFailuresGrid(uploadFailuresState.items);
    }

    function normalizeRelPath(p) {
      if (!p) return '';
      return String(p).replace(/\\/g, '/');
    }

    // ---------------------------------------------------------------------
    // Error normalization
    // ---------------------------------------------------------------------
    function normalizeErrorMessage(err) {
      const MAX_LEN = 2000;

      const truncate = (s) => {
        const str = (s == null) ? '' : String(s);
        if (str.length <= MAX_LEN) return str;
        return str.slice(0, MAX_LEN - 1) + '…';
      };

      const tryParseJson = (s) => {
        try {
          return JSON.parse(s);
        } catch (_) {
          return null;
        }
      };

      const flattenArray = (arr) => {
        const parts = [];
        for (const v of (arr || [])) {
          const t = normalizeErrorMessage(v);
          if (t) parts.push(t);
        }
        return parts.join('; ');
      };

      const looksLikeAxios = (e) => {
        try {
          return !!(e && (e.isAxiosError || e.response || e.request) && (e.config || e.response || e.request));
        } catch (_) {
          return false;
        }
      };

      if (err == null) return '';

      // Handle strings that are actually JSON arrays, sometimes wrapped like (['msg'])
      if (typeof err === 'string') {
        let s = err.trim();
        if (!s) return '';

        if (s.startsWith('(') && s.endsWith(')')) {
          const inner = s.slice(1, -1).trim();
          if (inner.startsWith('[') && inner.endsWith(']')) s = inner;
        }

        // If the server returned a JSON-encoded array/object as a string, parse it.
        if ((s.startsWith('[') && s.endsWith(']')) || (s.startsWith('{') && s.endsWith('}'))) {
          const parsed = tryParseJson(s);
          if (parsed != null) {
            const nested = normalizeErrorMessage(parsed);
            return truncate(nested || s);
          }
        }

        // If the string is itself a JSON string, try parsing once.
        if (s.startsWith('"') && s.endsWith('"')) {
          const parsed = tryParseJson(s);
          if (parsed != null) {
            const nested = normalizeErrorMessage(parsed);
            return truncate(nested || String(parsed));
          }
        }

        return truncate(s);
      }

      if (Array.isArray(err)) {
        return truncate(flattenArray(err));
      }

      if (typeof err === 'object') {
        // Axios-style errors: surface response payload first, otherwise network/transport.
        if (looksLikeAxios(err)) {
          const status = err && err.response ? err.response.status : null;
          const statusText = err && err.response ? err.response.statusText : null;
          const data = err && err.response ? err.response.data : null;

          const fromData = normalizeErrorMessage(data);
          if (fromData) {
            if (status) {
              const st = statusText ? ` ${String(statusText).trim()}` : '';
              return truncate(`${status}${st}: ${fromData}`);
            }
            return truncate(fromData);
          }

          const code = err && err.code ? String(err.code) : '';
          const msg = err && err.message ? String(err.message) : '';
          const base = msg || (err && err.request ? 'No response from server' : 'Network error');
          const withCode = code ? `${base} (${code})` : base;
          return truncate(withCode);
        }

        // Common server error shapes
        if (err.message) {
          const m = normalizeErrorMessage(err.message);
          if (m) return truncate(m);
        }

        if (err.error) {
          const m = normalizeErrorMessage(err.error);
          if (m) return truncate(m);
        }

        if (err.errors) {
          const m = normalizeErrorMessage(err.errors);
          if (m) return truncate(m);
        }

        // Fall back to stringifying the object (best-effort)
        try {
          return truncate(JSON.stringify(err));
        } catch (_) {
          return truncate(String(err));
        }
      }

      return truncate(String(err));
    }

    function getFileFolderPathKeyFromFile(file) {
      try {
        if (!file) return '';
        if (file.folderPathKey) return String(file.folderPathKey);
        if (file.webkitRelativePath) {
          const normalized = normalizeRelPath(file.webkitRelativePath);
          const parts = normalized.split('/');
          parts.pop();
          return parts.filter(Boolean).join('/');
        }
      } catch (_) { }
      return '';
    }

    function findFolderNodeByPathKey(nodes, folderPathKey) {
      const key = String(folderPathKey || '').trim();
      if (!key) return null;
      const stack = [];
      const roots = Array.isArray(nodes) ? nodes : [];
      for (let i = roots.length - 1; i >= 0; i--) {
        stack.push({ node: roots[i], parentPath: '' });
      }
      while (stack.length) {
        const { node, parentPath } = stack.pop();
        if (!node) continue;
        const t = (node.type || '').toString().toLowerCase();
        const isDir = t === 'folder' || t === 'directory';
        const isRoot = t === 'root';
        const name = (node.name || '').toString();
        const currentPath = isDir ? (parentPath ? `${parentPath}/${name}` : name) : parentPath;
        if (isDir && currentPath === key) return node;
        const kids = Array.isArray(node.children) ? node.children : [];
        if (kids.length) {
          const nextParent = (isDir ? currentPath : parentPath);
          for (let i = kids.length - 1; i >= 0; i--) {
            stack.push({ node: kids[i], parentPath: nextParent });
          }
        }
      }
      return null;
    }

    async function retryUploadFailuresNow() {
      if (uploadMode === 'folders-migration') return;
      if (uploadFailuresState.retryInProgress) return;

      const items = Array.isArray(uploadFailuresState.items) ? uploadFailuresState.items.slice() : [];
      if (!items.length) return;

      // Snapshot retry scope counts (so we can show a clear outcome: resolved vs remaining).
      const countFailureTypesFromItems = (arr) => {
        let folderFailed = 0;
        let fileFailed = 0;
        for (const it of (arr || [])) {
          const t = (it && it.type) ? String(it.type).toLowerCase() : '';
          if (t === 'folder' || t === 'directory') {
            folderFailed++;
          } else {
            fileFailed++;
          }
        }
        return { folderFailed, fileFailed };
      };
      const retryStartCounts = countFailureTypesFromItems(items);

      uploadFailuresState.retryInProgress = true;
      renderUploadFailuresGrid(uploadFailuresState.items);

      try {
        try { setModalBusy(true); } catch (_) { }

        // Retry toast context: progress is based on failures remaining vs original totals.
        try {
          uploadToastContext.mode = 'retry';
          uploadToastContext.baseFoldersTotal = Math.max(0, Number(uploadFolderCreateTotal) || uploadToastContext.baseFoldersTotal || 0);
          uploadToastContext.baseFilesTotal = Math.max(0, Number(uploadFileTotal) || uploadToastContext.baseFilesTotal || 0);
        } catch (_) { }

        let retriedOk = 0;
        let retriedFailed = 0;
        let retriedSkipped = 0;

        updateUploadToastConcurrent('Retrying failed uploads…', '');
        const filesMetadata = getFilesMetadata();

        // For Folders With Files, we need the original folder tree + file buckets to recreate subtrees.
        let retryFolderTree = null;
        let retryFilesByFolder = null;
        let retryPendingUploads = null;
        let retryFileKeySet = null;
        if (uploadMode === 'folders-with-files') {
          try {
            retryFolderTree = selectedFolderTree;
            if (!retryFolderTree && selectedFiles && selectedFiles.length > 0) {
              retryFolderTree = buildTreeFromFilePaths(selectedFiles);
            }
          } catch (_) {
            retryFolderTree = null;
          }

          retryFilesByFolder = {};
          try {
            for (const file of (selectedFiles || [])) {
              const folderKey = getFileFolderPathKeyFromFile(file);
              if (!retryFilesByFolder[folderKey]) retryFilesByFolder[folderKey] = [];
              retryFilesByFolder[folderKey].push(file);
            }
          } catch (_) { }

          // Only upload files that are currently in the failures list (prevents re-uploading successes).
          retryFileKeySet = new Set();
          try {
            for (const it2 of (uploadFailuresState.items || [])) {
              const t = (it2 && it2.type) ? String(it2.type).toLowerCase() : '';
              if (t !== 'file') continue;
              if (it2 && it2.fileRef) {
                retryFileKeySet.add(String(fileKey(it2.fileRef)));
              }
            }
          } catch (_) { }

          retryPendingUploads = [];
        }

        // Retry folders first (shallow-to-deep) to maximize chances for later file retries.
        const depthOf = (it) => {
          const p = (it && (it.folderPathKey || it.path || it.diskPath)) ? String(it.folderPathKey || it.path || it.diskPath) : '';
          if (!p) return 0;
          return p.split('/').filter(Boolean).length;
        };
        items.sort((a, b) => {
          const at = (a && a.type) ? String(a.type).toLowerCase() : '';
          const bt = (b && b.type) ? String(b.type).toLowerCase() : '';
          const aIsFolder = at === 'folder' || at === 'directory';
          const bIsFolder = bt === 'folder' || bt === 'directory';
          if (aIsFolder !== bIsFolder) return aIsFolder ? -1 : 1;
          return depthOf(a) - depthOf(b);
        });

        for (let idx = 0; idx < items.length; idx++) {
          const it = items[idx];
          const itType = (it && it.type) ? String(it.type).toLowerCase() : 'file';

          try {
            if (itType === 'folder' || itType === 'directory') {
              const folderName = it && (it.folderName || it.name) ? String(it.folderName || it.name) : '';
              const parentFolderId = it && it.parentFolderId ? String(it.parentFolderId) : null;
              const folderPathKey = it && it.folderPathKey ? String(it.folderPathKey) : folderName;

              // Blocked descendants are for visibility only; retry happens via their nearest actionable ancestor.
              if (!parentFolderId) {
                continue;
              }

              if (!folderName || !parentFolderId) {
                retriedSkipped++;
                it.error = it.error || 'Missing folder name or parent folder id';
              } else {
                // Best-effort reconstruct folder options (same logic as createFoldersRecursively)
                try {
                  if (currentFolderPathLoadPromise) await currentFolderPathLoadPromise;
                } catch (_) { }
                const folderSettingsMenuApi = ensureAdmFolderSettingsMenuApi();
                const setting = (folderSettingsMenuApi && typeof folderSettingsMenuApi.getSettingForFolderId === 'function')
                  ? folderSettingsMenuApi.getSettingForFolderId(folderPathKey)
                  : (window.__admFolderSettings && window.__admFolderSettings[folderPathKey]) || { encryption: false, enablePath: true, customPath: '' };

                const relParts = String(folderPathKey || '').split('/').filter(Boolean);
                const generatedFolderPath = currentFolderPath ? path.join(currentFolderPath, ...relParts) : '';
                const customPathValue = (setting.customPath || '').toString().trim();

                const folderOptions = {
                  IsEncryption: !!setting.encryption,
                  isEnableFolderPath: !!setting.enablePath,
                  folderPath: (!!setting.enablePath && !customPathValue) ? generatedFolderPath : undefined,
                  customPath: (setting.customPath || '').toString()
                };

                let newFolderId = null;
                try {
                  const resp = await createFolderApi(folderName, parentFolderId, folderOptions);
                  newFolderId = resp?.id || resp?.categoryId || resp?.data?.id;
                } catch (eCreate) {
                  // Requirement: 409 duplicate/already exists should be treated as skipped/resolved, not failed.
                  const sc = (eCreate && (eCreate.statusCode || eCreate.originalError?.statusCode || eCreate.originalError?.response?.status || eCreate.response?.status))
                    ? Number(eCreate.statusCode || eCreate.originalError?.statusCode || eCreate.originalError?.response?.status || eCreate.response?.status)
                    : null;
                  if (sc === 409) {
                    try {
                      const existing = await fetchExistingFolderByName(folderName, parentFolderId);
                      if (existing && existing.id) {
                        newFolderId = String(existing.id);
                      }
                    } catch (_) { }
                    if (!newFolderId) {
                      throw eCreate;
                    }
                    retriedSkipped++;
                  } else {
                    throw eCreate;
                  }
                }

                if (!newFolderId) {
                  throw new Error('Folder created but no id returned');
                }
                if (newFolderId && retriedSkipped === 0) {
                  // If we didn't increment skipped above, count as OK.
                  retriedOk++;
                }
                uploadFailuresState.items = (uploadFailuresState.items || []).filter(x => x !== it);

                // If this was a parent folder failure in Folders With Files, recreate its full subtree and upload blocked files.
                if (uploadMode === 'folders-with-files' && retryFolderTree && retryFilesByFolder && retryPendingUploads && retryFileKeySet) {
                  const prefix = String(folderPathKey || '').trim();
                  try {
                    // Remove previously-added blocked descendant rows for this prefix to avoid duplicates.
                    uploadFailuresState.items = (uploadFailuresState.items || []).filter(x => !(x && x.blockedBy && String(x.blockedBy) === prefix));
                  } catch (_) { }

                  const node = findFolderNodeByPathKey(retryFolderTree, prefix);
                  const onFolderCreatedRetry = (folderId, createdFolderPath) => {
                    const key = String(createdFolderPath || '');
                    const files = retryFilesByFolder[key] || [];
                    if (!files.length) return;

                    const toUpload = files.filter(f => {
                      try {
                        return retryFileKeySet.has(String(fileKey(f)));
                      } catch (_) {
                        return false;
                      }
                    });

                    if (!toUpload.length) return;

                    const batchPromise = Promise.all(toUpload.map(async (fileObj) => {
                      try {
                        const result = await uploadFileToFolder(fileObj, String(folderId), filesMetadata, '/Document/uploadSaveChunk');
                        // Success/duplicate: remove from failure set + state.
                        try { retryFileKeySet.delete(String(fileKey(fileObj))); } catch (_) { }
                        uploadFailuresState.items = (uploadFailuresState.items || []).filter(x => !(x && x.type && String(x.type).toLowerCase() === 'file' && x.fileRef === fileObj));
                        return result;
                      } catch (e) {
                        const errMsg = (e && (e.message || String(e))) || 'Unknown error';
                        // If there isn't already a failure item for this file, add one.
                        const exists = (uploadFailuresState.items || []).some(x => x && x.type && String(x.type).toLowerCase() === 'file' && x.fileRef === fileObj);
                        if (!exists) {
                          uploadFailuresState.items.push({
                            type: 'File',
                            fileName: (fileObj && fileObj.name) ? String(fileObj.name) : 'Unknown',
                            folderId: String(folderId),
                            folderPathKey: key,
                            path: (fileObj && fileObj.webkitRelativePath) ? String(fileObj.webkitRelativePath) : key,
                            fileRef: fileObj,
                            endpoint: '/Document/uploadSaveChunk',
                            error: errMsg
                          });
                        }
                        throw e;
                      }
                    }));

                    retryPendingUploads.push(batchPromise);
                  };

                  // Upload files directly under this folder (if any) then create descendants.
                  try { onFolderCreatedRetry(String(newFolderId), prefix); } catch (_) { }

                  if (node && Array.isArray(node.children) && node.children.length) {
                    await createFoldersRecursively(node.children, String(newFolderId), {}, prefix, onFolderCreatedRetry, {
                      continueOnError: true,
                      onFolderCreateFailed: (p2) => {
                        try {
                          const childName = p2 && p2.folderName ? String(p2.folderName) : 'Unknown';
                          const childPath = p2 && p2.folderPathKey ? String(p2.folderPathKey) : childName;
                          uploadFailuresState.items.push({
                            type: 'Folder',
                            folderName: childName,
                            folderPathKey: childPath,
                            parentFolderId: p2 && p2.parentFolderId ? String(p2.parentFolderId) : String(newFolderId),
                            error: p2 && p2.error ? String(p2.error) : 'Failed to create folder'
                          });
                        } catch (_) { }
                      }
                    });
                  }

                  try {
                    if (retryPendingUploads.length) {
                      await Promise.all(retryPendingUploads);
                      retryPendingUploads.length = 0;
                    }
                  } catch (_) {
                    // individual upload failures are already recorded in state
                  }

                  // After processing the subtree, remove any still-blocked descendant rows under this prefix.
                  try {
                    uploadFailuresState.items = (uploadFailuresState.items || []).filter(x => !(x && x.blockedBy && String(x.blockedBy) === prefix));
                  } catch (_) { }
                }

                // Optional: if this failure item captured a hook, invoke it (e.g., upload files for that folder).
                try {
                  if (it && typeof it.onCreated === 'function') {
                    it.onCreated(String(newFolderId), folderPathKey);
                  }
                } catch (_) { }
              }
            } else {
              const fileRef = it && it.fileRef ? it.fileRef : null;
              // IMPORTANT: In Folders With Files, never fall back to the selected/root folder when folderId is missing.
              // Blocked descendant file rows (folderId=null) must only be uploaded after their respective folder is created.
              const folderId = it && it.folderId
                ? String(it.folderId)
                : (uploadMode === 'files' && currentFolder && currentFolder.id ? String(currentFolder.id) : null);
              const endpoint = it && it.endpoint ? String(it.endpoint) : '/Document/uploadSaveChunk';
              // Blocked descendants (no folderId yet) are for visibility only; they are handled when their parent folder is retried.
              if (!fileRef) {
                continue;
              }

              // If this item is a "blocked" row (added for visibility) or missing folderId in folders-with-files,
              // skip it here to avoid uploading into the wrong folder.
              if (uploadMode === 'folders-with-files') {
                if (!folderId) {
                  continue;
                }
                if (it && it.blockedBy) {
                  continue;
                }
              }

              if (!folderId) {
                retriedSkipped++;
                it.error = it.error || 'Missing destination folder id';
                continue;
              }

              {
                const result = await uploadFileToFolder(fileRef, folderId, filesMetadata, endpoint);
                if (result && result.duplicate === true) {
                  retriedSkipped++;
                } else {
                  retriedOk++;
                }
                uploadFailuresState.items = (uploadFailuresState.items || []).filter(x => x !== it);
              }
            }
          } catch (e) {
            retriedFailed++;
            const msg = normalizeErrorMessage(e) || 'Unknown error';
            it.error = msg;
          } finally {
            const done = idx + 1;
            updateUploadToastConcurrent('Retrying failed uploads…', '');
            renderUploadFailuresGrid(uploadFailuresState.items);
            if (done % 10 === 0) {
              try { await new Promise(r => setTimeout(r, 0)); } catch (_) { }
            }
          }
        }

        // Clear, stable completion message.
        // IMPORTANT: cancel any pending RAF-based concurrent updates that might overwrite the final summary.
        try {
          if (uploadToastConcurrentRaf) {
            cancelAnimationFrame(uploadToastConcurrentRaf);
            uploadToastConcurrentRaf = null;
          }
          uploadToastConcurrentPending = null;
        } catch (_) { }

        try {
          const remaining = countFailureTypesFromItems(uploadFailuresState.items);
          const remainingTotal = (Number(remaining.folderFailed) || 0) + (Number(remaining.fileFailed) || 0);
          const title = remainingTotal === 0 ? 'Retry Success' : 'Retry Failed';
          showUploadToastOutcomeBreakdown(title, {
            foldersTotal: Math.max(0, Number(retryStartCounts.folderFailed) || 0),
            filesTotal: Math.max(0, Number(retryStartCounts.fileFailed) || 0)
          }, {
            folderFailed: Math.max(0, Number(remaining.folderFailed) || 0),
            fileFailed: Math.max(0, Number(remaining.fileFailed) || 0)
          });
        } catch (_) { }

        if (!uploadFailuresState.items.length) {
          hideMigrationFailuresGrid();
        }
      } finally {
        uploadFailuresState.retryInProgress = false;
        renderUploadFailuresGrid(uploadFailuresState.items);
        try { setModalBusy(false); } catch (_) { }
        try { uploadToastContext.mode = 'idle'; } catch (_) { }
      }
    }

    function renderActiveFailuresGrid() {
      if (uploadMode === 'folders-migration') {
        renderMigrationFailuresGrid(migrationFailuresState.items);
      } else {
        renderUploadFailuresGrid(uploadFailuresState.items);
      }
    }

    function getMigrationFailuresPagerEls() {
      try {
        return {
          wrap: document.getElementById('admMigrationFailuresPager'),
          first: document.getElementById('admMigrationFailPagerFirst'),
          prev: document.getElementById('admMigrationFailPagerPrev'),
          info: document.getElementById('admMigrationFailPagerInfo'),
          next: document.getElementById('admMigrationFailPagerNext'),
          last: document.getElementById('admMigrationFailPagerLast')
        };
      } catch (_) {
        return { wrap: null, first: null, prev: null, info: null, next: null, last: null };
      }
    }

    function clampMigrationFailuresPageIndex(totalItems) {
      const total = Math.max(0, Number(totalItems) || 0);
      const totalPages = Math.max(1, Math.ceil(total / MIGRATION_FAILURES_PAGE_SIZE));
      const idx = Math.max(0, Math.min(Number(migrationFailuresState.pageIndex) || 0, totalPages - 1));
      migrationFailuresState.pageIndex = idx;
      return { total, totalPages, pageIndex: idx };
    }

    function renderMigrationFailuresPager(totalItems) {
      try {
        const els = getMigrationFailuresPagerEls();
        if (!els.wrap) return;

        const total = Math.max(0, Number(totalItems) || 0);
        const totalPages = Math.ceil(total / MIGRATION_FAILURES_PAGE_SIZE);
        if (!total || totalPages <= 1) {
          els.wrap.style.display = 'none';
          migrationFailuresState.pageIndex = 0;
          return;
        }

        const clamped = clampMigrationFailuresPageIndex(total);
        const pageIndex = clamped.pageIndex;

        els.wrap.style.display = '';

        if (els.info) {
          const start = pageIndex * MIGRATION_FAILURES_PAGE_SIZE + 1;
          const end = Math.min(total, (pageIndex + 1) * MIGRATION_FAILURES_PAGE_SIZE);
          els.info.textContent = `${start}-${end} of ${total}`;
        }

        if (els.prev) els.prev.disabled = pageIndex <= 0;
        if (els.next) els.next.disabled = pageIndex >= (totalPages - 1);

        // Keep these consistent with Selected Files pager (present but often hidden)
        if (els.first) els.first.style.display = totalPages > 2 ? '' : 'none';
        if (els.last) els.last.style.display = totalPages > 2 ? '' : 'none';
        if (els.first) els.first.disabled = pageIndex <= 0;
        if (els.last) els.last.disabled = pageIndex >= (totalPages - 1);
      } catch (_) { }
    }

    function setMigrationFailuresHeaderCount(count) {
      try {
        // Prefer explicit id, but fall back to the header <h4> inside the failures grid
        // because in some builds the modal markup is injected by ensureMarkup().
        let el = document.getElementById('admMigrationFailuresTitle');
        if (!el) {
          el = document.querySelector('#admMigrationFailures .adm-migration-failures-header h4')
            || document.querySelector('#admMigrationFailures .adm-migration-failures-header .adm-file-list-title');
        }
        if (!el) return;
        const n = Number(count) || 0;
        el.textContent = n > 0 ? `Migration Failures (${n})` : 'Migration Failures';
      } catch (_) { }
    }

    function getMigrationLogCandidateDirs(dirName = 'dms-migration-logs') {
      const candidates = [];

      try {
        const overrideBase = process.env.OISSYNC_LOG_DIR || process.env.OIS_SYNC_LOG_DIR;
        if (overrideBase) {
          candidates.push(path.join(String(overrideBase), String(dirName)));
        }
      } catch (_) { }

      try {
        if (process && process.resourcesPath) {
          const installDir = path.resolve(process.resourcesPath, '..');
          candidates.push(path.join(installDir, 'logs', String(dirName)));
          candidates.push(path.join(installDir, String(dirName)));
        }
      } catch (_) { }

      try {
        if (process && process.execPath) {
          const exeDir = path.dirname(process.execPath);
          candidates.push(path.join(exeDir, 'logs', String(dirName)));
          candidates.push(path.join(exeDir, String(dirName)));
        }
      } catch (_) { }

      try {
        const homeDir = os.homedir && os.homedir();
        if (homeDir) {
          candidates.push(path.join(homeDir, 'OIS Sync', 'logs', String(dirName)));
          candidates.push(path.join(homeDir, 'OIS Sync', String(dirName)));
        }
      } catch (_) { }

      try {
        candidates.push(path.join(os.tmpdir(), String(dirName)));
      } catch (_) { }

      // De-dup while preserving order
      const seen = new Set();
      return candidates.filter((d) => {
        const k = String(d || '').toLowerCase();
        if (!k || seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    }

    function safeReadJsonFileSync(filePath) {
      try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const text = (raw || '').replace(/^\uFEFF/, '').trim();
        return JSON.parse(text);
      } catch (_) {
        return null;
      }
    }

    function findLatestMigrationFailuresJsonForFolder(folderId, options = {}) {
      const targetFolderId = folderId ? String(folderId) : '';
      if (!targetFolderId) return null;

      const maxScanFiles = Number(options.maxScanFiles) || 40;
      const dirs = getMigrationLogCandidateDirs('dms-migration-logs');

      const allCandidates = [];
      for (const dir of dirs) {
        try {
          if (!dir || !fs.existsSync(dir)) continue;
          const st = fs.statSync(dir);
          if (!st || !st.isDirectory()) continue;

          const names = fs.readdirSync(dir);
          for (const name of names) {
            if (!name || typeof name !== 'string') continue;
            if (!/\-failures\.json$/i.test(name)) continue;
            const full = path.join(dir, name);
            try {
              const fst = fs.statSync(full);
              if (!fst || !fst.isFile()) continue;
              allCandidates.push({ path: full, mtimeMs: fst.mtimeMs || 0 });
            } catch (_) { }
          }
        } catch (_) { }
      }

      allCandidates.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));

      let scanned = 0;
      for (const c of allCandidates) {
        if (scanned >= maxScanFiles) break;
        scanned++;

        const payload = safeReadJsonFileSync(c.path);
        if (!payload || payload.mode !== 'folders-migration') continue;
        const payloadFolderId = payload.targetFolderId != null ? String(payload.targetFolderId) : '';
        if (payloadFolderId !== targetFolderId) continue;

        const failures = Array.isArray(payload.failures) ? payload.failures : [];
        return { jsonPath: c.path, failures };
      }

      return null;
    }

    function cleanupMigrationFailuresFilesForFolder(folderId, options = {}) {
      const targetFolderId = folderId ? String(folderId) : '';
      if (!targetFolderId) return 0;

      const maxScanFiles = Number(options.maxScanFiles) || 120;
      const dirs = getMigrationLogCandidateDirs('dms-migration-logs');
      let removed = 0;
      let scanned = 0;

      for (const dir of dirs) {
        if (scanned >= maxScanFiles) break;
        try {
          if (!dir || !fs.existsSync(dir)) continue;
          const st = fs.statSync(dir);
          if (!st || !st.isDirectory()) continue;

          const names = fs.readdirSync(dir);
          for (const name of names) {
            if (scanned >= maxScanFiles) break;
            if (!name || typeof name !== 'string') continue;
            if (!/\-failures\.json$/i.test(name)) continue;

            const full = path.join(dir, name);
            scanned++;
            const payload = safeReadJsonFileSync(full);
            if (!payload || payload.mode !== 'folders-migration') continue;
            const payloadFolderId = payload.targetFolderId != null ? String(payload.targetFolderId) : '';
            if (payloadFolderId !== targetFolderId) continue;

            try {
              fs.unlinkSync(full);
              removed++;
            } catch (_) { }
          }
        } catch (_) { }
      }
      return removed;
    }

    function maybeRestoreMigrationFailuresForFolder(folderId, options = {}) {
      const fid = folderId ? String(folderId) : '';
      if (!fid) return false;

      // Throttle repeated scans while user toggles UI.
      const now = Date.now();
      if (migrationFailuresState.lastLoadedFolderId === fid && (now - (migrationFailuresState.lastLoadedAt || 0)) < 1500) {
        return Array.isArray(migrationFailuresState.items) && migrationFailuresState.items.length > 0;
      }
      migrationFailuresState.lastLoadedFolderId = fid;
      migrationFailuresState.lastLoadedAt = now;

      const found = findLatestMigrationFailuresJsonForFolder(fid, options);
      if (!found || !Array.isArray(found.failures) || found.failures.length === 0) return false;

      migrationFailuresState.items = found.failures.slice();
      migrationFailuresState.jsonPath = found.jsonPath;
      return true;
    }

    function ensureMigrationFailuresUiWired() {
      if (migrationFailuresState.handlersWired) return;
      try {
        const btn = document.getElementById('admMigrationRetryNow');
        if (!btn) return;

        const pager = getMigrationFailuresPagerEls();

        migrationFailuresState.handlersWired = true;
        btn.addEventListener('click', async () => {
          if (uploadMode === 'folders-migration') {
            await retryMigrationFailuresNow();
          } else {
            await retryUploadFailuresNow();
          }
        });

        const goTo = (pageIndex) => {
          const st = getActiveFailuresState();
          st.pageIndex = Math.max(0, Number(pageIndex) || 0);
          renderActiveFailuresGrid();
        };

        if (pager.prev) {
          pager.prev.addEventListener('click', () => {
            const st = getActiveFailuresState();
            if (st && st.retryInProgress) return;
            goTo((Number(st.pageIndex) || 0) - 1);
          });
        }
        if (pager.next) {
          pager.next.addEventListener('click', () => {
            const st = getActiveFailuresState();
            if (st && st.retryInProgress) return;
            goTo((Number(st.pageIndex) || 0) + 1);
          });
        }
        if (pager.first) {
          pager.first.addEventListener('click', () => {
            const st = getActiveFailuresState();
            if (st && st.retryInProgress) return;
            goTo(0);
          });
        }
        if (pager.last) {
          pager.last.addEventListener('click', () => {
            const st = getActiveFailuresState();
            if (st && st.retryInProgress) return;
            const list = st && Array.isArray(st.items) ? st.items : [];
            const total = list.length;
            const pages = Math.max(1, Math.ceil(total / MIGRATION_FAILURES_PAGE_SIZE));
            goTo(pages - 1);
          });
        }
      } catch (_) { }
    }

    function hideMigrationFailuresGrid() {
      try {
        const wrap = document.getElementById('admMigrationFailures');
        if (wrap) wrap.style.display = 'none';
      } catch (_) { }

      // When the failures UI is hidden, the primary action should go back to Upload.
      try {
        const choose = document.getElementById('admChoose');
        if (choose) {
          choose.textContent = 'Upload';
          choose.title = 'Upload';
          choose.setAttribute('aria-label', 'Upload');
        }
      } catch (_) { }
    }

    function clearMigrationFailuresState() {
      migrationFailuresState.items = [];
      migrationFailuresState.jsonPath = null;
      migrationFailuresState.retryInProgress = false;
      migrationFailuresState.pageIndex = 0;
      hideMigrationFailuresGrid();
      setMigrationFailuresHeaderCount(0);
      try {
        const tbody = document.getElementById('admMigrationFailuresBody');
        if (tbody) tbody.innerHTML = '';
      } catch (_) { }
      try {
        const pager = document.getElementById('admMigrationFailuresPager');
        if (pager) pager.style.display = 'none';
      } catch (_) { }
      try {
        const btn = document.getElementById('admMigrationRetryNow');
        if (btn) btn.disabled = false;
      } catch (_) { }
    }

    function renderMigrationFailuresGrid(items) {
      try {
        // Ensure retry handler is wired even when we restore failures on reopen.
        ensureMigrationFailuresUiWired();

        const wrap = document.getElementById('admMigrationFailures');
        const tbody = document.getElementById('admMigrationFailuresBody');
        const btn = document.getElementById('admMigrationRetryNow');
        if (!wrap || !tbody) return;

        if (uploadMode !== 'folders-migration' || !items || items.length === 0) {
          wrap.style.display = 'none';
          tbody.innerHTML = '';
          if (btn) {
            btn.disabled = true;
            btn.style.display = 'none';
          }
          setMigrationFailuresHeaderCount(0);
          renderMigrationFailuresPager(0);

          // No failures to retry: primary action is Upload.
          try {
            const choose = document.getElementById('admChoose');
            if (choose) {
              choose.textContent = 'Upload';
              choose.title = 'Upload';
              choose.setAttribute('aria-label', 'Upload');
            }
          } catch (_) { }
          return;
        }

        wrap.style.display = 'block';
        if (btn) {
          btn.style.display = '';
          btn.disabled = !!migrationFailuresState.retryInProgress;
        }
        setMigrationFailuresHeaderCount(items.length);

        // Failures exist: align primary action label with Retry.
        try {
          const choose = document.getElementById('admChoose');
          if (choose) {
            choose.textContent = 'Retry Now';
            choose.title = 'Retry Now';
            choose.setAttribute('aria-label', 'Retry Now');
          }
        } catch (_) { }

        // Pager + slice rendering (avoid rendering thousands of rows at once)
        renderMigrationFailuresPager(items.length);
        const clamped = clampMigrationFailuresPageIndex(items.length);
        const startIdx = clamped.pageIndex * MIGRATION_FAILURES_PAGE_SIZE;
        const pageItems = items.slice(startIdx, startIdx + MIGRATION_FAILURES_PAGE_SIZE);

        const rows = pageItems.map((it) => {
          const type = (it && it.type) ? String(it.type) : 'File';
          const name = (it && it.fileName) ? String(it.fileName) : 'Unknown';
          const p = (it && (it.diskPath || it.path)) ? String(it.diskPath || it.path) : '';
          const err = (it && it.error) ? String(it.error) : '';
          return `
            <tr>
              <td>${escapeHtmlSafe(type)}</td>
              <td title="${escapeHtmlSafe(name)}">${escapeHtmlSafe(name)}</td>
              <td class="adm-migration-fail-path" title="${escapeHtmlSafe(p)}">${escapeHtmlSafe(p)}</td>
              <td class="adm-migration-fail-error" title="${escapeHtmlSafe(err)}">${escapeHtmlSafe(err)}</td>
            </tr>
          `;
        }).join('');

        tbody.innerHTML = rows;
      } catch (e) {
        console.warn('Failed to render migration failures grid', e);
      }
    }

    function showMigrationFailuresGrid(items, jsonPath) {
      ensureMigrationFailuresUiWired();
      migrationFailuresState.items = Array.isArray(items) ? items.slice() : [];
      migrationFailuresState.jsonPath = jsonPath || null;
      renderMigrationFailuresGrid(migrationFailuresState.items);
    }

    async function persistMigrationFailuresJsonFromState(context, logger) {
      try {
        const remaining = Array.isArray(migrationFailuresState.items) ? migrationFailuresState.items : [];
        const jsonPath = migrationFailuresState.jsonPath;
        if (!jsonPath) return null;

        if (!remaining.length) {
          try { await fs.promises.unlink(jsonPath); } catch (_) { }
          migrationFailuresState.jsonPath = null;
          return null;
        }

        const payload = {
          schemaVersion: 1,
          mode: 'folders-migration',
          createdAt: new Date().toISOString(),
          context: context || '',
          targetFolderId: (currentFolder && currentFolder.id) || null,
          targetFolderName: (currentFolder && currentFolder.name) || null,
          totalFailures: remaining.length,
          failures: remaining
        };
        await fs.promises.writeFile(jsonPath, JSON.stringify(payload, null, 2), 'utf8');
        try { logger && logger.log && logger.log('Updated failures JSON:', jsonPath, 'Remaining:', remaining.length); } catch (_) { }
        return jsonPath;
      } catch (e) {
        try { logger && logger.warn && logger.warn('Failed to update failures JSON:', e && (e.message || String(e))); } catch (_) { }
        return null;
      }
    }

    async function retryMigrationFailuresNow() {
      if (uploadMode !== 'folders-migration') return;
      if (migrationFailuresState.retryInProgress) return;

      const items = Array.isArray(migrationFailuresState.items) ? migrationFailuresState.items.slice() : [];
      if (!items.length) return;

      migrationFailuresState.retryInProgress = true;
      renderMigrationFailuresGrid(migrationFailuresState.items);

      const retryLogger = createMigrationRunLogger({
        enabled: true,
        writeToFile: true,
        prefix: 'MigrationRetry',
        dirName: 'dms-migration-logs',
        fileNamePrefix: 'adm-migration-retry'
      });

      try {
        try { setModalBusy(true); } catch (_) { }

        let retriedOk = 0;
        let retriedFailed = 0;
        let retriedSkipped = 0;

        updateUploadToastConcurrent('Retrying failed uploads…', `0/${items.length}`);
        const filesMetadata = getFilesMetadata();

        for (let idx = 0; idx < items.length; idx++) {
          const it = items[idx];
          const itType = (it && it.type) ? String(it.type).toLowerCase() : 'file';
          if (itType === 'folder' || itType === 'directory') {
            retriedSkipped++;
            it.error = it.error || 'Folder creation failed; please rerun Migration scan/upload';
            continue;
          }
          const diskPath = it && (it.diskPath || it.path) ? String(it.diskPath || it.path) : '';
          const fileName = it && it.fileName ? String(it.fileName) : (diskPath ? path.basename(diskPath) : 'Unknown');
          const folderId = it && it.folderId ? String(it.folderId) : null;
          const endpoint = it && it.endpoint ? String(it.endpoint) : '/Document/migrate-Doc';

          if (!folderId) {
            retriedSkipped++;
            it.error = it.error || 'Folder creation failed; please rerun Migration scan/upload';
            continue;
          }
          if (!diskPath || !fs.existsSync(diskPath)) {
            retriedFailed++;
            it.error = 'File not found on disk';
            continue;
          }

          const fileEntry = {
            name: fileName,
            path: diskPath,
            webkitRelativePath: it && it.webkitRelativePath ? String(it.webkitRelativePath) : fileName
          };

          try {
            const result = await uploadFileToFolder(fileEntry, folderId, filesMetadata, endpoint);
            if (result && result.duplicate === true) {
              retriedSkipped++;
            } else {
              retriedOk++;
            }

            // Remove from state on success/duplicate
            migrationFailuresState.items = (migrationFailuresState.items || []).filter(x => x !== it);
          } catch (e) {
            retriedFailed++;
            const msg = (e && (e.message || String(e))) || 'Unknown error';
            it.error = msg;
            try { retryLogger.error('Retry failed:', { fileName, diskPath, folderId, message: msg }); } catch (_) { }
          } finally {
            const done = idx + 1;
            updateUploadToastConcurrent('Retrying failed uploads…', `${done}/${items.length} | Success: ${retriedOk} | Failed: ${retriedFailed} | Skipped: ${retriedSkipped}`);
            renderMigrationFailuresGrid(migrationFailuresState.items);
            if (done % 10 === 0) {
              try { await new Promise(r => setTimeout(r, 0)); } catch (_) { }
            }
          }
        }

        await persistMigrationFailuresJsonFromState('Retry Now finished', retryLogger);

        if (!migrationFailuresState.items.length) {
          // Retry succeeded for all items: remove any persisted failures snapshots for this folder
          // so reopening the modal doesn't show stale failures.
          try {
            const fid = (currentFolder && currentFolder.id) || null;
            if (fid) cleanupMigrationFailuresFilesForFolder(fid);
          } catch (_) { }

          hideMigrationFailuresGrid();
          try {
            showUploadToastSummary('Retry completed', { filesDone: retriedOk, filesTotal: retriedOk + retriedFailed + retriedSkipped }, 'All failed files retried');
          } catch (_) { }
        } else {
          try {
            showUploadToastSummary('Retry completed', { filesDone: retriedOk, filesTotal: retriedOk + retriedFailed + retriedSkipped }, `${migrationFailuresState.items.length} file(s) still failed`);
          } catch (_) { }
        }
      } finally {
        migrationFailuresState.retryInProgress = false;
        renderMigrationFailuresGrid(migrationFailuresState.items);
        try { await retryLogger.flush(); } catch (_) { }
        try { setModalBusy(false); } catch (_) { }
      }
    }

    // ---------------------------------------------------------------------
    // Migration: optional debug logging + progress bar
    // ---------------------------------------------------------------------
    // Enable debug logs in DevTools: localStorage.setItem('migrationDebug', '1')
    function isMigrationDebugEnabled() {
      try {
        const v = localStorage.getItem('migrationDebug');
        if (v === null || v === undefined || v === '') return false;
        return v === '1' || String(v).toLowerCase() === 'true' || String(v).toLowerCase() === 'yes';
      } catch (_) {
        return false;
      }
    }

    function migrationLog(...args) {
      if (!isMigrationDebugEnabled()) return;
      void args;
    }

    function formatCount(n) {
      const v = Number(n) || 0;
      try {
        return new Intl.NumberFormat(undefined).format(v);
      } catch (_) {
        return String(v);
      }
    }

    function formatBytes(bytes, decimals = 2) {
      const v = Number(bytes) || 0;
      if (v === 0) return '0 B';
      const k = 1024;
      const dm = decimals < 0 ? 0 : decimals;
      const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
      const i = Math.floor(Math.log(v) / Math.log(k));
      return parseFloat((v / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
    }

    function setHeaderSelectionCountsText(text) {
      try {
        const el = document.getElementById('admSelectionCounts');
        if (!el) return;
        if (!text) {
          el.textContent = '';
          el.style.display = 'none';
          return;
        }
        el.textContent = text;
        el.style.display = 'inline';
      } catch (_) { }
    }

    function setHeaderSelectionCounts(files, folders) {
      const f = Math.max(0, Number(files) || 0);
      const d = Math.max(0, Number(folders) || 0);
      // Mode-specific display rules:
      // - Files Only: show only file count
      // - Folders Only: show only folder count
      // - Folders with Files + Migration: show both
      if (uploadMode === 'files') {
        setHeaderSelectionCountsText(`(${formatCount(f)} Files)`);
        return;
      }
      if (uploadMode === 'folders') {
        setHeaderSelectionCountsText(`(${formatCount(d)} Folders)`);
        return;
      }
      setHeaderSelectionCountsText(`(${formatCount(f)} Files, ${formatCount(d)} Folders)`);
    }

    function computeFolderCountFromFileList(files) {
      // Use relative folder paths when available (webkitRelativePath), otherwise assume files-only selection.
      const set = new Set();
      for (const f of (files || [])) {
        const rel = (f && (f.webkitRelativePath || f.path)) ? String(f.webkitRelativePath || f.path) : '';
        if (!rel) continue;
        const parts = rel.split(/\\|\//).filter(Boolean);
        if (parts.length <= 1) continue;
        // Count unique folders along the chain, excluding the file name.
        let acc = '';
        for (let i = 0; i < parts.length - 1; i++) {
          acc = acc ? `${acc}/${parts[i]}` : parts[i];
          set.add(acc);
        }
      }
      return set.size;
    }

    async function countTreeFilesFoldersAsync(rootNode, jobId, options = {}) {
      const result = { files: 0, folders: 0 };
      if (!rootNode) return result;

      // Header counts should match upload totals.
      // Our upload folder totals include the selected root folder (when it's a real folder node).
      const includeRoot = options && options.includeRoot !== undefined ? !!options.includeRoot : true;
      if (includeRoot) {
        const rt = rootNode.type;
        if (rt === 'folder' || rt === 'directory') result.folders++;
        if (rt === 'file') result.files++;
      }

      const stack = [];
      const children = Array.isArray(rootNode.children) ? rootNode.children : [];
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);

      const yieldEvery = 5000;
      let processed = 0;
      while (stack.length) {
        if (jobId !== selectionCountsJobId) return null; // canceled
        const node = stack.pop();
        if (!node) continue;

        const t = node.type;
        const isDir = t === 'folder' || t === 'directory';
        const isFile = t === 'file';
        if (isDir) result.folders++;
        if (isFile) result.files++;

        const kids = Array.isArray(node.children) ? node.children : [];
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);

        processed++;
        if (processed % yieldEvery === 0) {
          await new Promise(r => setTimeout(r, 0));
        }
      }
      return result;
    }

    function updateHeaderCountsFromTree(rootNode) {
      selectionCountsSourceNode = rootNode || null;
      const jobId = ++selectionCountsJobId;
      setHeaderSelectionCountsText('(Counting...)');
      (async () => {
        const res = await countTreeFilesFoldersAsync(rootNode, jobId, { includeRoot: true });
        if (!res || jobId !== selectionCountsJobId) return;
        setHeaderSelectionCounts(res.files, res.folders);
      })();
    }

    function updateHeaderCountsFromFiles(files) {
      // Only use file list-based counts when we don't have a tree source.
      if (selectionCountsSourceNode) return;
      const fileCount = Array.isArray(files) ? files.length : 0;
      // Files Only mode: user requested to not show folder count.
      if (uploadMode === 'files') {
        setHeaderSelectionCounts(fileCount, 0);
        return;
      }
      const folderCount = computeFolderCountFromFileList(files);
      setHeaderSelectionCounts(fileCount, folderCount);
    }

    let migrationProgressTimer = null;
    function setMigrationProgress(visible, percent, text) {
      try {
        const wrap = document.getElementById('admUploadProgress');
        const fill = document.getElementById('admProgressFill');
        const txt = document.getElementById('admProgressText');
        if (!wrap || !fill || !txt) return;

        // Freeze the modal while progress is running (< 100%).
        try {
          const p = (typeof percent === 'number' && isFinite(percent)) ? percent : null;
          setModalBusy(!!visible && p !== null && p < 100);
        } catch (_) { }

        wrap.style.display = visible ? 'block' : 'none';
        if (typeof percent === 'number' && isFinite(percent)) {
          const p = Math.max(0, Math.min(100, Math.round(percent)));
          fill.style.transform = `scaleX(${p / 100})`;
          txt.textContent = text ? `${text} (${p}%)` : `${p}%`;
        } else {
          // Indeterminate: keep text only
          try { fill.style.transform = 'scaleX(0)'; } catch (_) { }
          txt.textContent = text ? String(text) : '';
        }
      } catch (_) { }
    }

    // ---------------------------------------------------------------------
    // Upload progress toast (bottom-right): shows counts like 123/50000
    // ---------------------------------------------------------------------
    let uploadToastHideTimer = null;
    const uploadToastState = {
      phase: '',
      done: 0,
      total: 0,
      subtext: ''
    };

    // Toast context: keeps totals stable across Retry Now and controls whether
    // toast progress is based on upload counters (upload run) or failures remaining (retry run).
    const uploadToastContext = {
      mode: 'idle', // 'idle' | 'upload' | 'retry'
      baseFoldersTotal: 0,
      baseFilesTotal: 0
    };

    function isUploadToastTerminalTitle(title) {
      const t = (title || '').toString().trim().toLowerCase();
      if (!t) return false;
      return (
        t === 'upload success' ||
        t === 'upload failed' ||
        t === 'migration completed' ||
        t === 'migration failed' ||
        t === 'folder creation failed'
      );
    }

    function getActiveFailureCounts(options = {}) {
      // Counts failures shown in the active failures grid.
      // NOTE: includes "blocked" descendant rows when present.
      try {
        const st = (typeof getActiveFailuresState === 'function') ? getActiveFailuresState() : null;
        const items = (st && Array.isArray(st.items)) ? st.items : [];
        const blockedOnly = options && options.blockedOnly === true;
        let folderFailed = 0;
        let fileFailed = 0;
        for (const it of items) {
          if (!it) continue;
          const isBlocked = !!it.blockedBy;
          if (blockedOnly && !isBlocked) continue;
          const t = (it.type || '').toString().toLowerCase();
          if (t === 'folder' || t === 'directory') folderFailed++;
          else if (t === 'file') fileFailed++;
        }
        return { folderFailed, fileFailed };
      } catch (_) {
        return { folderFailed: 0, fileFailed: 0 };
      }
    }

    function clampCountPair(done, total) {
      const t = Math.max(0, Number(total) || 0);
      const d = Math.max(0, Number(done) || 0);
      return { done: Math.min(Math.max(0, d), t), total: t };
    }

    const uploadActiveBytesMap = new Map();
    let uploadBytesCompleted = 0;

    function resetUploadBytesTracking() {
      uploadActiveBytesMap.clear();
      uploadBytesCompleted = 0;
      uploadBytesDone = 0;
      uploadBytesTotal = 0;
    }

    function computeToastProgressSnapshot(options = {}) {
      // Upload mode: show processed (attempted + blocked) so % reaches completion.
      // Retry mode: show resolved = total - remainingFailed.
      try {
        const mode = (options.mode || uploadToastContext.mode || 'idle').toString();

        const foldersTotal = Math.max(0, Number(options.foldersTotal !== undefined ? options.foldersTotal : (uploadToastContext.baseFoldersTotal || uploadFolderCreateTotal || 0)) || 0);
        const filesTotal = Math.max(0, Number(options.filesTotal !== undefined ? options.filesTotal : (uploadToastContext.baseFilesTotal || uploadFileTotal || 0)) || 0);

        const failuresAll = getActiveFailureCounts();
        const blockedOnly = getActiveFailureCounts({ blockedOnly: true });

        let foldersDone = 0;
        let filesDone = 0;

        if (mode === 'retry') {
          // Progress is based on how many failures are remaining.
          foldersDone = foldersTotal > 0 ? Math.max(0, foldersTotal - failuresAll.folderFailed) : 0;
          filesDone = filesTotal > 0 ? Math.max(0, filesTotal - failuresAll.fileFailed) : 0;
        } else {
          // Upload run: foldersDone should include failed+blocked (they are decided).
          foldersDone = Math.max(0, Number(uploadFolderCreateDone) || 0) + failuresAll.folderFailed;
          // Upload run: uploadFileDone counts attempted uploads; add only blocked files (not attempted).
          filesDone = Math.max(0, Number(uploadFileDone) || 0) + blockedOnly.fileFailed;
        }

        const f = clampCountPair(foldersDone, foldersTotal);
        const fi = clampCountPair(filesDone, filesTotal);
        const denom = (f.total + fi.total);
        let pct = denom > 0 ? Math.floor(((f.done + fi.done) / denom) * 100) : undefined;

        // For migration mode, don't show 0% if we haven't received any 'done' items yet.
        // This avoids looking "stuck" if the connection is still establishing.
        if (mode === 'migration' && (!f.done && !fi.done)) {
          pct = undefined;
        }

        const subtext = (failuresAll.folderFailed > 0 || failuresAll.fileFailed > 0)
          ? `Folders failed: ${failuresAll.folderFailed} | Files failed: ${failuresAll.fileFailed}`
          : '';

        // Calculate combined bytes done from completed + active
        let activeBytes = 0;
        for (const v of uploadActiveBytesMap.values()) activeBytes += (Number(v) || 0);
        uploadBytesDone = uploadBytesCompleted + activeBytes;

        return {
          mode,
          foldersDone: f.done,
          foldersTotal: f.total,
          filesDone: fi.done,
          filesTotal: fi.total,
          bytesDone: uploadBytesDone,
          bytesTotal: uploadBytesTotal,
          percentage: (typeof pct === 'number' && isFinite(pct)) ? Math.max(0, Math.min(100, pct)) : undefined,
          failureSubtext: subtext
        };
      } catch (_) {
        return { mode: 'idle', foldersDone: 0, foldersTotal: 0, filesDone: 0, filesTotal: 0, bytesDone: 0, bytesTotal: 0, percentage: undefined, failureSubtext: '' };
      }
    }

    function ensureUploadToastEl() {
      let el = document.getElementById('admUploadToast');
      if (el) return el;
      el = document.createElement('div');
      el.id = 'admUploadToast';
      el.className = 'adm-upload-toast';
      el.innerHTML = `
        <div class="adm-upload-toast-header">
          <div class="adm-upload-toast-title" id="admUploadToastTitle">Uploading…</div>
          <button type="button" class="adm-upload-toast-close" id="admUploadToastClose" aria-label="Close">×</button>
        </div>
        <p class="adm-upload-toast-line" id="admUploadToastLine1"></p>
        <p class="adm-upload-toast-line" id="admUploadToastLine2"></p>
        <p class="adm-upload-toast-current" id="admUploadToastCurrentFile" style="display:none"></p>
        <div class="adm-upload-toast-sub" id="admUploadToastSub"></div>
        <div class="adm-upload-toast-progress" id="admUploadToastProgress" style="display:none">
          <div class="adm-upload-toast-fill" id="admUploadToastFill"></div>
        </div>
      `;
      document.body.appendChild(el);

      // Wire close button once
      try {
        const btn = document.getElementById('admUploadToastClose');
        if (btn) {
          btn.onclick = () => {
            try { hideUploadToast(0); } catch (_) { }
          };
        }
      } catch (_) { }

      return el;
    }

    let uploadToastCurrentFileLastText = '';

    // Track concurrent uploads so the toast can show a stable "current file".
    // Policy: show the FIRST still-active file, and append (+N more) when multiple are active.
    const uploadToastActiveFileMap = new Map(); // key -> displayName
    const uploadToastActiveFileQueue = []; // keys in start order

    function getUploadToastFileKey(file) {
      try {
        if (!file) return '';
        const name = (file && file.name) ? String(file.name) : '';
        const size = (file && typeof file.size === 'number') ? String(file.size) : '0';
        const p = (file && (file.webkitRelativePath || file.path || file.fullPath || file.filePath)) ? String(file.webkitRelativePath || file.path || file.fullPath || file.filePath) : '';
        const stable = `${name}::${size}::${p}`;
        return stable.toLowerCase();
      } catch (_) {
        return '';
      }
    }

    function setUploadToastCurrentFile(fileName) {
      try {
        const el = document.getElementById('admUploadToastCurrentFile');
        if (!el) return;
        const name = (fileName === undefined || fileName === null) ? '' : String(fileName || '').trim();
        const txt = name ? `Current file: ${name}` : '';
        if (txt === uploadToastCurrentFileLastText) return;
        uploadToastCurrentFileLastText = txt;

        // Clean up text for display: if it's "Current file: filename.ext (size)", keep it.
        el.textContent = txt;
        el.style.display = txt ? 'block' : 'none';
      } catch (_) { }
    }

    function clearUploadToastCurrentFile() {
      try {
        uploadToastCurrentFileLastText = '';
        const el = document.getElementById('admUploadToastCurrentFile');
        if (!el) return;
        el.textContent = '';
        el.style.display = 'none';
      } catch (_) { }
    }

    function updateUploadToastCurrentFileFromActive() {
      try {
        const firstKey = uploadToastActiveFileQueue.length ? uploadToastActiveFileQueue[0] : '';
        if (!firstKey) {
          clearUploadToastCurrentFile();
          return;
        }
        const data = uploadToastActiveFileMap.get(firstKey);
        const firstName = data ? (data.name + (data.size || '')) : '';
        const extra = Math.max(0, uploadToastActiveFileQueue.length - 1);
        const label = extra > 0 ? `${firstName} (+${extra} more)` : firstName;
        setUploadToastCurrentFile(label);
      } catch (_) { }
    }

    function trackUploadToastFileStart(file) {
      try {
        const key = getUploadToastFileKey(file);
        const name = (file && file.name) ? String(file.name) : '';
        if (!key || !name) return;
        if (!uploadToastActiveFileMap.has(key)) {
          const sizeStr = (file && (file.size || file.fileSize)) ? ` (${formatBytes(file.size || file.fileSize)})` : '';
          uploadToastActiveFileMap.set(key, { name, size: sizeStr });
          uploadToastActiveFileQueue.push(key);
        }
        updateUploadToastCurrentFileFromActive();
      } catch (_) { }
    }

    function trackUploadToastFileEnd(file) {
      try {
        const key = getUploadToastFileKey(file);
        if (!key) return;
        if (!uploadToastActiveFileMap.has(key)) return;
        uploadToastActiveFileMap.delete(key);
        const idx = uploadToastActiveFileQueue.indexOf(key);
        if (idx >= 0) uploadToastActiveFileQueue.splice(idx, 1);
        updateUploadToastCurrentFileFromActive();
      } catch (_) { }
    }

    function resetUploadToastActiveFiles() {
      try {
        uploadToastActiveFileMap.clear();
        uploadToastActiveFileQueue.length = 0;
        clearUploadToastCurrentFile();
      } catch (_) { }
    }

    function setUploadToastLines(line1Text, line2Text, subtext) {
      try {
        const line1 = document.getElementById('admUploadToastLine1');
        const line2 = document.getElementById('admUploadToastLine2');
        const sub = document.getElementById('admUploadToastSub');

        const t1 = (line1Text || '').toString();
        const t2 = (line2Text || '').toString();
        if (line1) {
          line1.textContent = t1;
          line1.style.display = t1 ? 'block' : 'none';
        }
        if (line2) {
          line2.textContent = t2;
          line2.style.display = t2 ? 'block' : 'none';
        }
        if (sub) {
          const s = (subtext || '').toString();
          sub.textContent = s;
          sub.classList.toggle('is-empty', !s);
        }
      } catch (_) { }
    }

    function showUploadToast(phase, done, total, subtext = '') {
      try {
        if (uploadToastHideTimer) {
          clearTimeout(uploadToastHideTimer);
          uploadToastHideTimer = null;
        }
        const el = ensureUploadToastEl();
        const title = document.getElementById('admUploadToastTitle');
        // Lines are handled by setUploadToastLines()

        uploadToastState.phase = phase || '';
        uploadToastState.done = Math.max(0, Number(done) || 0);
        uploadToastState.total = Math.max(0, Number(total) || 0);
        uploadToastState.subtext = subtext || '';

        if (title) title.textContent = phase || 'Uploading…';
        const primary = (uploadToastState.total > 0) ? `${uploadToastState.done}/${uploadToastState.total}` : '';
        setUploadToastLines(primary, '', uploadToastState.subtext);

        const isTerminal = isUploadToastTerminalTitle(phase);
        if (isTerminal) {
          uploadToastUserClosed = false;
        }
        if (!uploadToastUserClosed || isTerminal) {
          el.classList.add('is-visible');
        }
      } catch (_) { }
    }

    function showUploadToastSummary(summaryTitle, counts = {}, subtext = '') {
      // Final summary: show both folder + file counts in the toast.
      try {
        const el = ensureUploadToastEl();
        const title = document.getElementById('admUploadToastTitle');

        const fDone = Math.max(0, Number(counts.foldersDone) || 0);
        const fTot = Math.max(0, Number(counts.foldersTotal) || 0);
        const fiDone = Math.max(0, Number(counts.filesDone) || 0);
        const fiTot = Math.max(0, Number(counts.filesTotal) || 0);

        const subTextToShow = (subtext === undefined || subtext === null) ? '' : String(subtext || '');
        const hasFailures = !!(subTextToShow && subTextToShow.trim());

        // Terminal failures: hide processed counts for clarity. In-progress: show counts + failures line.
        const isTerminal = isUploadToastTerminalTitle(summaryTitle);

        if (isTerminal) {
          resetUploadToastActiveFiles();
        }

        // When progress reaches 100% and the title is still an in-progress label,
        // switch to "Upload Success" so the user sees completion immediately.
        let effectiveTitle = summaryTitle || 'Uploading…';
        const pctRounded = (typeof counts.percentage === 'number' && isFinite(counts.percentage))
          ? Math.max(0, Math.min(100, Math.round(counts.percentage)))
          : -1;
        if (!isTerminal && pctRounded >= 100 && /^(Uploading|Migrating)/i.test(effectiveTitle)) {
          effectiveTitle = effectiveTitle.replace(/^Uploading/i, 'Upload Success').replace(/^Migrating/i, 'Migration Completed');
        }
        const pctForTitle = (!isTerminal && pctRounded >= 0 && pctRounded < 100)
          ? ` (${pctRounded}%)`
          : '';
        const showCounts = !(isTerminal && hasFailures);
        const sizeInfo = (showCounts && counts.bytesTotal > 0)
          ? ` (${formatBytes(counts.bytesDone)} / ${formatBytes(counts.bytesTotal)})`
          : '';
        if (title) {
          // Requirement: remove counts from title (keep them below/banner)
          title.textContent = effectiveTitle + pctForTitle;
        }
        // Requirement: for migrations, only show percentage in the toast.
        // Detailed counts are kept in the top banner for clarity.
        const isMigration = (uploadToastContext.mode === 'migration' || effectiveTitle.toLowerCase().includes('migrat'));
        const l1 = (!isMigration && showCounts && fTot > 0) ? `Folders: ${fDone}/${fTot}` : '';
        const l2 = (!isMigration && showCounts && fiTot > 0) ? `Files: ${fiDone}/${fiTot}` : '';

        setUploadToastLines(l1, l2, subTextToShow);

        // Keep state in sync so other updaters can preserve non-empty subtext.
        uploadToastState.phase = summaryTitle || uploadToastState.phase || 'Completed';
        uploadToastState.subtext = subTextToShow;

        // Show/hide progress bar (hide for terminal failures)
        const progWrap = document.getElementById('admUploadToastProgress');
        const progFill = document.getElementById('admUploadToastFill');
        if (progWrap && progFill) {
          if (showCounts && typeof counts.percentage === 'number') {
            progWrap.style.display = 'block';
            progFill.style.width = Math.min(100, Math.max(0, counts.percentage)) + '%';
          } else {
            progWrap.style.display = 'none';
          }
        }

        el.classList.add('is-visible');
      } catch (_) { }
    }

    function showUploadToastOutcomeBreakdown(summaryTitle, totals = {}, failures = {}, successes = {}) {
      // Terminal summary: show explicit success vs failed split per type.
      // Requirement: keep it understandable; do not show generic "Completed with X failed".
      try {
        const el = ensureUploadToastEl();
        const title = document.getElementById('admUploadToastTitle');

        // Terminal summary: clear current file + active-tracking.
        resetUploadToastActiveFiles();

        const fTot = Math.max(0, Number(totals.foldersTotal) || 0);
        const fiTot = Math.max(0, Number(totals.filesTotal) || 0);
        const fFail = Math.max(0, Number(failures.folderFailed) || 0);
        const fiFail = Math.max(0, Number(failures.fileFailed) || 0);
        const fOk = (typeof successes.foldersSuccess === 'number' && isFinite(successes.foldersSuccess))
          ? Math.max(0, Number(successes.foldersSuccess) || 0)
          : Math.max(0, fTot - fFail);
        const fiOk = (typeof successes.filesSuccess === 'number' && isFinite(successes.filesSuccess))
          ? Math.max(0, Number(successes.filesSuccess) || 0)
          : Math.max(0, fiTot - fiFail);

        if (title) title.textContent = (summaryTitle || 'Upload completed').toString();

        const line1 = `Folders success: ${fOk} | Files success: ${fiOk}`;
        const line2 = (fFail > 0 || fiFail > 0) ? `Folders failed: ${fFail} | Files failed: ${fiFail}` : '';
        setUploadToastLines(line1, line2, '');

        // Hide progress bar for terminal summaries
        const progWrap = document.getElementById('admUploadToastProgress');
        if (progWrap) progWrap.style.display = 'none';

        uploadToastState.phase = summaryTitle || uploadToastState.phase || 'Completed';
        uploadToastState.subtext = '';
        el.classList.add('is-visible');
      } catch (_) { }
    }

    function updateUploadToast(done, total, subtext) {
      try {
        showUploadToast(uploadToastState.phase, done, total, subtext !== undefined ? subtext : uploadToastState.subtext);
      } catch (_) { }
    }

    // Concurrent (folders + files) progress updater to avoid toast "phase" flicker.
    // Used by modes that create folders and upload/migrate files simultaneously.
    // Also: prevent subtext (e.g. "Failed: X | Skipped: Y") from flickering when
    // folder creation updates call this frequently with empty subtext.
    let uploadToastConcurrentRaf = null;
    let uploadToastConcurrentPending = null;
    function updateUploadToastConcurrent(title, subtext) {
      try {
        const incomingTitle = (title === undefined || title === null) ? '' : String(title || '');

        // If we already finished and we're idle, ignore late progress updates.
        try {
          if ((uploadToastContext.mode || 'idle') === 'idle' && isUploadToastTerminalTitle(uploadToastState.phase)) {
            return;
          }
        } catch (_) { }

        // Requirement: toast should only show structured counts + failure summary.
        const snap = computeToastProgressSnapshot();
        uploadToastConcurrentPending = {
          title: incomingTitle || (uploadToastConcurrentPending && uploadToastConcurrentPending.title) || uploadToastState.phase || 'Uploading…',
          counts: {
            foldersDone: snap.foldersDone,
            foldersTotal: snap.foldersTotal,
            filesDone: snap.filesDone,
            filesTotal: snap.filesTotal,
            percentage: snap.percentage
          },
          subtext: snap.failureSubtext || ''
        };

        if (uploadToastConcurrentRaf) return;
        uploadToastConcurrentRaf = requestAnimationFrame(() => {
          uploadToastConcurrentRaf = null;
          const pending = uploadToastConcurrentPending;
          uploadToastConcurrentPending = null;
          if (!pending) return;

          showUploadToastSummary(pending.title || 'Uploading…', pending.counts || {
            foldersDone: 0,
            foldersTotal: 0,
            filesDone: 0,
            filesTotal: 0
          }, pending.subtext || '');
        });
      } catch (_) { }
    }

    function showFilesOnlyUploadToastProgress(filesDone, filesTotal, failCount = 0) {
      try {
        const done = Math.max(0, Number(filesDone) || 0);
        const total = Math.max(0, Number(filesTotal) || 0);
        const failed = Math.max(0, Number(failCount) || 0);
        const pct = total > 0 ? Math.floor((Math.min(done, total) / total) * 100) : undefined;
        const sub = failed > 0 ? `Files failed: ${failed}` : '';
        showUploadToastSummary('Uploading…', {
          foldersDone: 0,
          foldersTotal: 0,
          filesDone: done,
          filesTotal: total,
          percentage: (typeof pct === 'number' && isFinite(pct)) ? Math.max(0, Math.min(100, pct)) : undefined
        }, sub);
      } catch (_) { }
    }

    function showFilesOnlyUploadToastComplete(filesDone, filesTotal, failCount = 0) {
      try {
        const done = Math.max(0, Number(filesDone) || 0);
        const total = Math.max(0, Number(filesTotal) || 0);
        const failed = Math.max(0, Number(failCount) || 0);
        const title = failed > 0 ? 'Upload Failed' : 'Upload Success';
        showUploadToastOutcomeBreakdown(title, {
          foldersTotal: 0,
          filesTotal: total
        }, {
          folderFailed: 0,
          fileFailed: failed
        }, {
          foldersSuccess: 0,
          filesSuccess: done
        });
      } catch (_) { }
    }

    function hideUploadToast(delayMs = 1200) {
      try {
        const el = document.getElementById('admUploadToast');
        if (!el) return;
        if (uploadToastHideTimer) {
          clearTimeout(uploadToastHideTimer);
          uploadToastHideTimer = null;
        }
        uploadToastHideTimer = setTimeout(() => {
          try { el.classList.remove('is-visible'); } catch (_) { }
        }, Math.max(0, Number(delayMs) || 0));
      } catch (_) { }
    }

    async function flushUiPaint() {
      // Ensure DOM updates are painted before any blocking alert() call.
      try { await new Promise(r => setTimeout(r, 0)); } catch (_) { }
      try {
        if (typeof requestAnimationFrame === 'function') {
          await new Promise(r => requestAnimationFrame(() => r()));
        }
      } catch (_) { }
    }

    function countFoldersInTree(nodes, maxNodes = 3000000) {
      // Count folder/directory nodes. Used for folder creation progress.
      if (!nodes) return 0;
      const stack = Array.isArray(nodes) ? nodes.slice() : [nodes];
      let folders = 0;
      let seen = 0;
      while (stack.length) {
        const n = stack.pop();
        if (!n) continue;
        seen++;
        if (seen >= maxNodes) return folders;
        const t = n.type;
        if (t === 'folder' || t === 'directory') folders++;
        const kids = Array.isArray(n.children) ? n.children : [];
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }
      return folders;
    }

    let uploadFolderCreateDone = 0;
    let uploadFolderCreateTotal = 0;
    let uploadFileDone = 0;
    let uploadFileTotal = 0;
    let uploadBytesDone = 0;
    let uploadBytesTotal = 0;

    function setModalBusy(isBusy) {
      try {
        const modal = document.getElementById('addDocumentModal');
        const blocker = document.getElementById('admBusyBlocker');
        if (!modal || !blocker) return;

        if (isBusy) {
          modal.classList.add('adm-busy');
          blocker.style.display = 'block';

          // Block stray drops/clicks landing on the blocker.
          if (!blocker._admBusyHandlersBound) {
            blocker.addEventListener('click', (e) => { try { e.preventDefault(); e.stopPropagation(); } catch (_) { } }, true);
            blocker.addEventListener('dragover', (e) => { try { e.preventDefault(); e.stopPropagation(); } catch (_) { } }, true);
            blocker.addEventListener('drop', (e) => { try { e.preventDefault(); e.stopPropagation(); } catch (_) { } }, true);
            blocker._admBusyHandlersBound = true;
          }

          // Disable all controls except Close + Clear.
          const controls = modal.querySelectorAll('input, button, select, textarea');
          controls.forEach((el) => {
            if (!el || !el.id) {
              try { el.disabled = true; } catch (_) { }
              return;
            }
            if (el.id === 'admClose' || el.id === 'admClear') return;
            try { el.disabled = true; } catch (_) { }
          });
        } else {
          modal.classList.remove('adm-busy');
          blocker.style.display = 'none';

          // Re-enable controls. (We keep permissions/space constraints enforced elsewhere.)
          const controls = modal.querySelectorAll('input, button, select, textarea');
          controls.forEach((el) => {
            if (!el) return;
            if (el.id === 'admClose' || el.id === 'admClear') return;
            // Never blindly re-enable Upload: it must respect space/duplicate/calc blockers.
            if (el.id === 'admChoose') return;
            try { el.disabled = false; } catch (_) { }
          });

          // Re-apply any global blockers that should keep Upload disabled.
          try { checkTotalSizeAndToggleChoose(); } catch (_) { }
          try { syncChooseDisabledState(); } catch (_) { }
        }
      } catch (_) { }
    }

    function startMigrationIndeterminateProgress(text, options = {}) {
      // Smooth, monotonic progress (never decreases) for operations where true % is unknown.
      // Default caps at 9% so later steps (10%, 35%, ...) won't cause a visible drop.
      stopMigrationProgress(false);
      const label = text || 'Migration: scanning...';
      const startPct = Math.max(0, Math.min(99, Number(options.startPct ?? 1)));
      const maxPct = Math.max(startPct, Math.min(99, Number(options.maxPct ?? 9)));
      const intervalMs = Math.max(80, Number(options.intervalMs ?? 140));
      const step = Math.max(1, Number(options.step ?? 1));

      let p = startPct;
      setMigrationProgress(true, p, label);

      migrationProgressTimer = setInterval(() => {
        p = Math.min(maxPct, p + step);
        setMigrationProgress(true, p, label);
        // Keep updating the label even after reaching max.
      }, intervalMs);
    }

    function stopMigrationProgress(hide = true) {
      if (migrationProgressTimer) {
        try { clearInterval(migrationProgressTimer); } catch (_) { }
        migrationProgressTimer = null;
      }
      if (hide) setMigrationProgress(false, 0, '');
    }

    function resetMigrationCache() {
      migrationTreeCache = null;
      migrationTreeLoadPromise = null;
    }

    function resetScannerLazyPager() {
      scannerLazyPager = null;
      scannerLazyPagerBusy = false;
    }

    function cleanupGeneratedMigrationOutputJson() {
      if (!migrationOutputJsonIsGenerated) return;

      const outputPath = migrationOutputJsonPath;
      try {
        if (outputPath && fs.existsSync(outputPath)) {
          fs.unlinkSync(outputPath);
          migrationLog('Cleanup: deleted output.json at:', outputPath);
        }
      } catch (e) {
        // Non-fatal: file may be in use or already removed.
        console.warn('Cleanup: failed to delete output.json:', outputPath, e);
      } finally {
        migrationOutputJsonPath = DEFAULT_MIGRATION_OUTPUT_JSON_PATH;
        migrationOutputJsonIsGenerated = false;
        migrationSelectedDiskRootPath = null;
        resetMigrationCache();
      }
    }

    function isFoldersOnlyMode(mode) {
      return mode === 'folders' || mode === 'folders-migration';
    }

    // ---------------------------------------------------------------------
    // Migration: lightweight persistent logger (console + optional file)
    // ---------------------------------------------------------------------
    function createMigrationRunLogger(options = {}) {
      const enabled = options.enabled !== false;
      const writeToFile = options.writeToFile !== false;
      const prefix = options.prefix || 'Migration';
      const dirName = (options.dirName || 'dms-migration-logs').toString();
      const fileNamePrefix = (options.fileNamePrefix || 'adm-migration').toString();

      function tryGetWritableDir(candidateDirs) {
        for (const d of (candidateDirs || [])) {
          if (!d) continue;
          try {
            fs.mkdirSync(d, { recursive: true });
            // Best-effort write test (W_OK can be misleading on Windows/ACLs)
            const probe = path.join(d, '.__oissync_write_test');
            fs.writeFileSync(probe, 'ok');
            try { fs.unlinkSync(probe); } catch (_) { }
            return d;
          } catch (_) { }
        }
        return null;
      }

      function resolvePreferredLogDir() {
        // Requirement: prefer saving logs under installed OIS Sync folder.
        // Note: some installs (e.g. Program Files) may be non-writable; fall back safely.
        const candidates = [];

        // Allow an override (useful for locked-down installs).
        try {
          const overrideBase = options.baseDir || process.env.OISSYNC_LOG_DIR || process.env.OIS_SYNC_LOG_DIR;
          if (overrideBase) {
            candidates.push(path.join(String(overrideBase), dirName));
          }
        } catch (_) { }

        // Packaged apps: process.resourcesPath is typically "<installDir>\\resources".
        try {
          if (process && process.resourcesPath) {
            const installDir = path.resolve(process.resourcesPath, '..');
            candidates.push(path.join(installDir, 'logs', dirName));
            candidates.push(path.join(installDir, dirName));
          }
        } catch (_) { }

        // Fallback: directory containing the running executable.
        try {
          if (process && process.execPath) {
            const exeDir = path.dirname(process.execPath);
            candidates.push(path.join(exeDir, 'logs', dirName));
            candidates.push(path.join(exeDir, dirName));
          }
        } catch (_) { }

        // User-writable fallback: keep logs out of Temp when install dir is not writable.
        try {
          const homeDir = os.homedir && os.homedir();
          if (homeDir) {
            candidates.push(path.join(homeDir, 'OIS Sync', 'logs', dirName));
            candidates.push(path.join(homeDir, 'OIS Sync', dirName));
          }
        } catch (_) { }

        // Last resort: Temp
        try {
          candidates.push(path.join(os.tmpdir(), dirName));
        } catch (_) { }

        return tryGetWritableDir(candidates);
      }

      const ts = (() => {
        const d = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
      })();

      let logFilePath = null;
      let logDirPath = null;
      let writeChain = Promise.resolve();

      try {
        if (enabled && writeToFile) {
          const dir = resolvePreferredLogDir();
          if (dir) {
            logDirPath = dir;
            logFilePath = path.join(dir, `${fileNamePrefix}-${ts}.log`);
          }
        }
      } catch (_) {
        logFilePath = null;
        logDirPath = null;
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
        dirPath: logDirPath,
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




    async function loadMigrationTreeFromOutputJson() {
      if (migrationTreeCache) return migrationTreeCache;
      if (migrationTreeLoadPromise) return migrationTreeLoadPromise;

      const outputPath = migrationOutputJsonPath;
      migrationTreeLoadPromise = (async () => {
        migrationLog('Loading output.json from:', outputPath);
        // Parse JSON in a worker thread to avoid freezing the main UI thread.
        // For 100k+ folders/files the JSON file can be 10-50 MB; JSON.parse on the
        // main thread causes a 3-10 second unresponsive-UI freeze. Worker thread fixes that.
        let parsed = null;
        try {
          const { Worker, isMainThread } = require('worker_threads');
          if (isMainThread) {
            parsed = await new Promise((resolve, reject) => {
              const workerCode = `
                const { parentPort, workerData } = require('worker_threads');
                const fs = require('fs');
                try {
                  const raw = fs.readFileSync(workerData.path, 'utf8');
                  const text = raw.replace(/^\\uFEFF/, '').trim();
                  parentPort.postMessage({ ok: true, data: JSON.parse(text) });
                } catch (e) {
                  parentPort.postMessage({ ok: false, err: e.message });
                }
              `;
              const w = new Worker(workerCode, { eval: true, workerData: { path: outputPath } });
              w.on('message', (m) => {
                try { w.terminate(); } catch (_) { }
                if (m.ok) resolve(m.data);
                else reject(new Error(m.err || 'Worker JSON parse failed'));
              });
              w.on('error', (e) => {
                try { w.terminate(); } catch (_) { }
                reject(e);
              });
            });
          }
        } catch (workerErr) {
          migrationLog('Worker JSON parse unavailable, falling back to main-thread parse:', workerErr && workerErr.message);
        }

        // Fallback: parse on main thread (blocks UI but never fails)
        if (!parsed) {
          const rawText = await fs.promises.readFile(outputPath, 'utf8');
          const text = (rawText || '').replace(/^\uFEFF/, '').trim();
          parsed = JSON.parse(text);
        }
        if (Array.isArray(parsed)) {
          migrationTreeCache = { rootPath: null, structure: parsed };
          migrationLog('Parsed output.json (array). Top-level nodes:', parsed.length);
          return migrationTreeCache;
        }

        const structure = (parsed && Array.isArray(parsed.structure)) ? parsed.structure : null;
        if (!structure) {
          throw new Error('Invalid output.json format. Expected an array or { structure: [] }.');
        }
        const rootPath = parsed && parsed.root_path ? String(parsed.root_path) : null;
        migrationTreeCache = { rootPath, structure };
        migrationLog('Parsed output.json (object). root_path:', rootPath, 'top-level nodes:', structure.length);
        return migrationTreeCache;
      })();

      try {
        return await migrationTreeLoadPromise;
      } finally {
        migrationTreeLoadPromise = null;
      }
    }

    function getWritableMigrationOutputDir() {
      // Prefer repo config dir in dev (so existing logic still works)
      const configDir = path.join(__dirname, '../config');
      try {
        fs.accessSync(configDir, fs.constants.W_OK);
        migrationLog('Writable output dir:', configDir);
        return configDir;
      } catch (_) {
        // Packaged apps can't write inside asar. Use temp.
        const tmpDir = path.join(os.tmpdir(), 'oissync-migration');
        try { fs.mkdirSync(tmpDir, { recursive: true }); } catch (_) { }
        migrationLog('Writable output dir (temp fallback):', tmpDir);
        return tmpDir;
      }
    }

    function resolveFolderScannerExePath() {
      const exeName = 'folder_scanner.exe';
      const candidates = [];

      // Packaged (electron-builder extraResources -> process.resourcesPath)
      if (process && process.resourcesPath) {
        candidates.push(path.join(process.resourcesPath, 'tools', exeName));
      }

      // Dev: place under assets/tools/folder_scanner.exe
      candidates.push(path.join(__dirname, '..', '..', 'assets', 'tools', exeName));
      // Dev fallback: project root
      candidates.push(path.join(process.cwd(), exeName));

      migrationLog('Resolving folder_scanner.exe. Candidates:', candidates);

      for (const p of candidates) {
        try {
          if (fs.existsSync(p)) {
            migrationLog('Found folder_scanner.exe at:', p);
            return p;
          }
        } catch (_) { }
      }
      migrationLog('folder_scanner.exe not found.');
      return null;
    }

    // Compute a progress percentage (1–88) from a raw scanned item count.
    // Uses a log10 scale so small counts register visible movement and large
    // counts (100k+) still approach the cap without ever reaching 90.
    function computeScanProgressPct(count) {
      const MAX_EXPECTED = 300000; // 300k items → cap
      if (!count || count <= 0) return 1;
      const pct = 88 * Math.log10(count + 1) / Math.log10(MAX_EXPECTED + 1);
      return Math.max(1, Math.min(88, Math.round(pct)));
    }

    async function runFolderScanner(folderPath, options) {
      migrationLog('Step 1: Starting scan for folder:', folderPath);
      const exePath = resolveFolderScannerExePath();
      if (!exePath) {
        throw new Error('folder_scanner.exe not found. Place it in assets/tools/folder_scanner.exe (dev) or package via extraResources (prod).');
      }

      const outputDir = getWritableMigrationOutputDir();
      // Pass -f only when files are needed (folders-only mode skips files → dramatically smaller JSON)
      const includeFiles = (options && options.includeFiles === false) ? false : true;
      const args = includeFiles ? [folderPath, '-f'] : [folderPath];
      // Optional real-time progress callback: onProgress(itemCount)
      const onProgress = (options && typeof options.onProgress === 'function') ? options.onProgress : null;

      migrationLog('Step 2: Spawning scanner', { exePath, args, cwd: outputDir });

      await new Promise((resolve, reject) => {
        const child = spawn(exePath, args, {
          cwd: outputDir,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        });

        migrationLog('Step 3: Scanner process started. PID:', child && child.pid);

        let stderr = '';
        let stderrBuf = '';
        child.stdout.on('data', (d) => {
          // Keep console light: scanner can be very noisy.
          const s = d.toString();
          void s;
        });

        child.stderr.on('data', (d) => {
          const chunk = d.toString();
          stderr += chunk;

          if (onProgress) {
            // Buffer chunks and process complete lines to avoid partial PROGRESS tokens
            stderrBuf += chunk;
            let nl;
            while ((nl = stderrBuf.indexOf('\n')) !== -1) {
              const line = stderrBuf.slice(0, nl).trim();
              stderrBuf = stderrBuf.slice(nl + 1);
              // Expected format: "PROGRESS:12345"
              const m = line.match(/^PROGRESS:(\d+)$/);
              if (m) {
                try { onProgress(parseInt(m[1], 10)); } catch (_) { }
              }
            }
          }
        });

        child.on('error', (err) => reject(err));
        child.on('close', (code) => {
          migrationLog('Step 4: Scanner exited with code:', code);
          if (code === 0) return resolve();
          reject(new Error((stderr || '').trim() || `folder_scanner.exe exited with code ${code}`));
        });
      });

      migrationOutputJsonPath = path.join(outputDir, 'output.json');
      migrationOutputJsonIsGenerated = true;
      resetMigrationCache();
      migrationLog('Step 5: output.json path set to:', migrationOutputJsonPath);
      return migrationOutputJsonPath;
    }

    // ---------------------------------------------------------------------
    // Session keep-alive while generating folder structures
    // Requirement: if folder-structure generation takes > 10 minutes,
    // call a lightweight dummy API every 10 minutes to maintain session.
    // Preferred dummy API: /FileStorageSetting/serverstorage/{clientId}/{companyId}
    // Non-blocking: never awaited, never throws.
    // ---------------------------------------------------------------------
    const FOLDER_TREE_KEEP_ALIVE_MS = 10 * 60 * 1000;
    const FOLDER_TREE_KEEP_ALIVE_INITIAL_DELAY_MS = 9 * 60 * 1000;
    let folderTreeKeepAliveStopper = null;

    function resolveSessionCompanyAndClientIds() {
      try {
        const companyId = localStorage.getItem('session.selectedCompanyId') ||
          localStorage.getItem('session.companyId') ||
          '';
        const clientId = localStorage.getItem('session.clientid') ||
          localStorage.getItem('session.clientId') ||
          '';
        return {
          companyId: companyId ? String(companyId) : '',
          clientId: clientId ? String(clientId) : ''
        };
      } catch (_) {
        return { companyId: '', clientId: '' };
      }
    }

    function pingSessionKeepAlive(companyId, clientId) {
      try {
        const token = localStorage.getItem('session.dmsToken');
        if (!token) return;
        const apiBase = resolveDmsBase();
        if (!apiBase) return;
        if (!companyId || !clientId) return;

        const endpoint = `/FileStorageSetting/serverstorage/${clientId}/${companyId}`;
        const url = `${apiBase}${endpoint}`;

        // Fire-and-forget; do not block folder generation.
        axios.get(url, {
          headers: { Authorization: token },
          timeout: 10000
        }).catch(() => { /* ignore */ });
      } catch (_) {
        // ignore
      }
    }

    function startFolderTreeSessionKeepAlive() {
      try {
        // Ensure only one keep-alive is running at a time.
        if (typeof folderTreeKeepAliveStopper === 'function') {
          try { folderTreeKeepAliveStopper(); } catch (_) { }
        }

        // Only relevant for folder-structure modes.
        if (uploadMode === 'files') {
          folderTreeKeepAliveStopper = null;
          return () => { };
        }

        const { companyId, clientId } = resolveSessionCompanyAndClientIds();
        if (!companyId || !clientId) {
          folderTreeKeepAliveStopper = null;
          return () => { };
        }

        let intervalId = null;
        const timeoutId = setTimeout(() => {
          // First keep-alive ping at 9 minutes (buffer), then every 10 minutes.
          pingSessionKeepAlive(companyId, clientId);
          intervalId = setInterval(() => {
            pingSessionKeepAlive(companyId, clientId);
          }, FOLDER_TREE_KEEP_ALIVE_MS);
        }, FOLDER_TREE_KEEP_ALIVE_INITIAL_DELAY_MS);

        const stop = () => {
          try { clearTimeout(timeoutId); } catch (_) { }
          try { if (intervalId) clearInterval(intervalId); } catch (_) { }
        };

        folderTreeKeepAliveStopper = stop;
        return stop;
      } catch (_) {
        folderTreeKeepAliveStopper = null;
        return () => { };
      }
    }

    async function scanAndShowMigrationTree(folderPath) {
      const msgDiv = document.getElementById('admValidationMessages');

      const stopKeepAlive = startFolderTreeSessionKeepAlive();

      try {
        migrationSelectedDiskRootPath = folderPath;
        // Real-time scan progress: onProgress fires for every 500 items from folder_scanner.exe stderr.
        try { stopMigrationProgress(false); } catch (_) { }
        setMigrationProgress(true, 1, 'Scanning files and folders… Please wait');
        migrationLog('UI: scanAndShowMigrationTree() started');

        if (msgDiv) { msgDiv.innerHTML = ''; msgDiv.style.display = 'none'; }

        await runFolderScanner(folderPath, {
          onProgress: (count) => {
            try {
              setMigrationProgress(true, computeScanProgressPct(count),
                `Scanning… ${formatCount(count)} items found`);
            } catch (_) { }
          }
        });
        try { stopMigrationProgress(false); } catch (_) { }

        // Progress is driven by structure generation (JSON load + render)
        await showMigrationTree();
        migrationLog('UI: scanAndShowMigrationTree() completed');
      } catch (e) {
        console.warn('Migration scan failed', e);
        stopMigrationProgress(true);
        if (msgDiv) {
          msgDiv.style.display = 'block';
          msgDiv.innerHTML = `<div class="adm-validation-message">Migration scan failed: ${escapeHtmlSafe(e.message || e)}</div>`;
        }
      } finally {
        try { stopKeepAlive(); } catch (_) { }
        // Ensure legacy spinner stays hidden for this flow.
        try {
          const loader = document.getElementById('admLoader');
          if (loader) loader.style.display = 'none';
        } catch (_) { }
      }
    }

    async function scanAndShowMigrationTreeMulti(folderPaths) {
      const msgDiv = document.getElementById('admValidationMessages');
      // Start keep-alive only when we actually have work to do.
      let stopKeepAlive = null;

      try {
        const raw = Array.isArray(folderPaths) ? folderPaths : [];
        const seen = new Set();
        const paths = raw
          .map(p => (p || '').toString())
          .filter(Boolean)
          .filter(p => {
            const k = p.toLowerCase();
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
          });

        if (!paths.length) return;

        stopKeepAlive = startFolderTreeSessionKeepAlive();

        migrationSelectedDiskRootPaths = paths;
        migrationSelectedDiskRootPath = paths[0] || null;

        try { stopMigrationProgress(false); } catch (_) { }
        setMigrationProgress(true, 1, `Scanning ${paths.length} folder(s)… Please wait`);

        if (msgDiv) { msgDiv.innerHTML = ''; msgDiv.style.display = 'none'; }

        resetSelectionForNewFolder();

        const rootNodes = [];
        for (let i = 0; i < paths.length; i++) {
          const p = paths[i];
          try { setMigrationProgress(true, 1, `Scanning folder ${i + 1}/${paths.length}… Please wait`); } catch (_) { }

          await runFolderScanner(p, {
            onProgress: (count) => {
              try {
                const label = paths.length > 1
                  ? `Scanning ${i + 1}/${paths.length}… ${formatCount(count)} items`
                  : `Scanning… ${formatCount(count)} items found`;
                setMigrationProgress(true, computeScanProgressPct(count), label);
              } catch (_) { }
            }
          });
          const payload = await loadMigrationTreeFromOutputJson();

          const diskRoot = (payload && payload.rootPath) ? payload.rootPath : p;
          const rootName = getRootFolderDisplayName(diskRoot) || path.basename(p) || 'Root';

          rootNodes.push({
            type: 'directory',
            name: rootName,
            children: Array.isArray(payload && payload.structure) ? payload.structure : [],
            _diskRootPath: diskRoot
          });
        }

        const countsRoot = { type: 'directory', name: 'Multiple Folders', children: rootNodes };
        updateHeaderCountsFromTree(countsRoot);

        selectedFolderTree = rootNodes;

        const folderCount = countFoldersUpTo(countsRoot, 1001);
        const showFilesInTree = folderCount <= 1000;

        try { setMigrationProgress(true, 70, 'Rendering folder structure'); } catch (_) { }
        showFolderStructureReady(rootNodes, {
          showFiles: showFilesInTree,
          defaultCollapsed: folderCount > 1000,
          lazyFiles: folderCount > 1000,
          showSettings: true
        });

        try { checkTotalSizeAndToggleChoose(); } catch (_) { }

        try {
          setMigrationProgress(true, 100, 'Ready');
          setTimeout(() => stopMigrationProgress(true), 600);
        } catch (_) { }
      } catch (e) {
        console.warn('Migration multi-scan failed', e);
        stopMigrationProgress(true);
        if (msgDiv) {
          msgDiv.style.display = 'block';
          msgDiv.innerHTML = `<div class="adm-validation-message">Migration scan failed: ${escapeHtmlSafe(e.message || e)}</div>`;
        }
      } finally {
        try { if (typeof stopKeepAlive === 'function') stopKeepAlive(); } catch (_) { }
        try {
          const loader = document.getElementById('admLoader');
          if (loader) loader.style.display = 'none';
        } catch (_) { }
      }
    }

    // ---------------------------------------------------------------------
    // Scanner-based folder loading (Folders Only / Folders With Files)
    // Uses folder_scanner.exe but does NOT read file bytes during scan.
    // ---------------------------------------------------------------------
    function collectFileEntriesFromScannerTree(diskRootPath, rootNode) {
      // IMPORTANT: Do not stat files here. For very large folders, synchronous stats freeze the renderer.
      // We'll fill size/mtime asynchronously after the UI becomes responsive.
      const out = [];
      if (!diskRootPath || !rootNode) return out;

      const rootName = String(rootNode.name || '').trim() || path.basename(diskRootPath) || 'Root';

      const stack = [];
      const children = Array.isArray(rootNode.children) ? rootNode.children : [];
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({ node: children[i], relParts: [] });
      }

      while (stack.length) {
        const { node, relParts } = stack.pop();
        if (!node) continue;

        const t = node.type;
        const isDir = t === 'folder' || t === 'directory';
        const isFile = t === 'file';

        if (isDir) {
          const nextRel = relParts.concat([node.name || '']);
          const kids = Array.isArray(node.children) ? node.children : [];
          for (let i = kids.length - 1; i >= 0; i--) {
            stack.push({ node: kids[i], relParts: nextRel });
          }
          continue;
        }

        if (!isFile) continue;

        const fileName = node.name || 'Unnamed';
        const fullPath = path.join(diskRootPath, ...relParts, fileName);
        const relWebPath = path.join(rootName, ...relParts, fileName);

        // Preserve Created/Owner from output.json (folder_scanner.exe) so we can pass it to uploadSave.
        const normalizeCreatedDateForUpload = (v) => {
          if (v === null || v === undefined) return '';
          if (v instanceof Date && !isNaN(v.getTime())) return v.toISOString();
          const s = String(v).trim();
          if (!s) return '';
          // Common folder_scanner.exe format: "YYYY-MM-DD HH:mm:ss"
          if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return s.replace(' ', 'T');
          return s;
        };

        const ownerRaw = node && (node.owner ?? node.Owner ?? node.createdBy ?? node.author);
        const createdRaw = node && (node.created ?? node.CreatedDate ?? node.createdDate ?? node.created_at);
        const ownerNorm = ownerRaw ? String(ownerRaw).trim() : '';
        const createdNorm = normalizeCreatedDateForUpload(createdRaw);

        // If the scanner already provided size/mtime, use it to avoid expensive fs.stat on every file.
        const sizeFromNode = Number(
          (node && (node.size ?? node.fileSize ?? node.bytes ?? node.length))
        );
        const mtimeFromNode = Number(
          (node && (node.mtimeMs ?? node.lastModified ?? node.modifiedMs ?? node.mtime ?? node.modified))
        );
        const hasSize = Number.isFinite(sizeFromNode) && sizeFromNode >= 0;
        const hasMtime = Number.isFinite(mtimeFromNode) && mtimeFromNode > 0;

        out.push({
          name: fileName,
          size: hasSize ? sizeFromNode : 0,
          type: 'application/octet-stream',
          lastModified: hasMtime ? mtimeFromNode : 0,
          webkitRelativePath: relWebPath,
          path: fullPath,
          owner: ownerNorm,
          created: createdNorm,
          _needsStat: !(hasSize && hasMtime)
        });
      }

      return out;
    }

    function countFilesInScannerTree(rootNode, maxNodes = 5000000) {
      // Fast-ish synchronous count for pager total.
      // For extremely large trees, cap traversal to avoid freezing; pager will still work sequentially.
      let files = 0;
      if (!rootNode) return files;
      const stack = [rootNode];
      let nodes = 0;
      while (stack.length) {
        const node = stack.pop();
        if (!node) continue;
        nodes++;
        if (nodes >= maxNodes) return files;
        const t = node.type;
        if (t === 'file') {
          const nm = (node && node.name) ? String(node.name) : '';
          if (!nm || isFileExtensionAllowed(nm)) files++;
        }
        const kids = Array.isArray(node.children) ? node.children : [];
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }
      return files;
    }

    function initScannerLazyPager(diskRootPath, rootNode) {
      if (!diskRootPath || !rootNode) return null;
      const rootName = String(rootNode.name || '').trim() || path.basename(diskRootPath) || 'Root';
      const children = Array.isArray(rootNode.children) ? rootNode.children : [];
      const stack = [];
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({ node: children[i], relParts: [] });
      }
      return {
        diskRootPath,
        rootNode,
        rootName,
        stack,
        done: false,
        totalFiles: Math.max(0, Number(countFilesInScannerTree(rootNode)) || 0)
      };
    }

    function initScannerLazyPagerMulti(pagers) {
      const arr = Array.isArray(pagers) ? pagers.filter(Boolean) : [];
      const totalFiles = arr.reduce((s, p) => s + (Number(p && p.totalFiles) || 0), 0);
      return {
        multi: true,
        pagers: arr,
        index: 0,
        done: arr.length === 0,
        totalFiles: Math.max(0, totalFiles)
      };
    }

    function takeScannerLazyNextFilesFromPager(pager, maxCount) {
      if (!pager || pager.done) return [];
      const out = [];

      while (pager.stack.length && out.length < maxCount) {
        const { node, relParts } = pager.stack.pop();
        if (!node) continue;

        const t = node.type;
        const isDir = t === 'folder' || t === 'directory';
        const isFile = t === 'file';

        if (isDir) {
          const nextRel = relParts.concat([node.name || '']);
          const kids = Array.isArray(node.children) ? node.children : [];
          for (let i = kids.length - 1; i >= 0; i--) {
            pager.stack.push({ node: kids[i], relParts: nextRel });
          }
          continue;
        }

        if (!isFile) continue;

        const fileName = node.name || 'Unnamed';
        if (fileName && !isFileExtensionAllowed(fileName)) continue;

        const fullPath = path.join(pager.diskRootPath, ...relParts, fileName);
        const relWebPath = path.join(pager.rootName, ...relParts, fileName);

        // Preserve Created/Owner from output.json (folder_scanner.exe) so we can pass it to uploadSave.
        const normalizeCreatedDateForUpload = (v) => {
          if (v === null || v === undefined) return '';
          if (v instanceof Date && !isNaN(v.getTime())) return v.toISOString();
          const s = String(v).trim();
          if (!s) return '';
          if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return s.replace(' ', 'T');
          return s;
        };

        const ownerRaw = node && (node.owner ?? node.Owner ?? node.createdBy ?? node.author);
        const createdRaw = node && (node.created ?? node.CreatedDate ?? node.createdDate ?? node.created_at);
        const ownerNorm = ownerRaw ? String(ownerRaw).trim() : '';
        const createdNorm = normalizeCreatedDateForUpload(createdRaw);

        const sizeFromNode = Number((node && (node.size ?? node.fileSize ?? node.bytes ?? node.length)));
        const mtimeFromNode = Number((node && (node.mtimeMs ?? node.lastModified ?? node.modifiedMs ?? node.mtime ?? node.modified)));
        const hasSize = Number.isFinite(sizeFromNode) && sizeFromNode >= 0;
        const hasMtime = Number.isFinite(mtimeFromNode) && mtimeFromNode > 0;

        out.push({
          name: fileName,
          size: hasSize ? sizeFromNode : 0,
          type: 'application/octet-stream',
          lastModified: hasMtime ? mtimeFromNode : 0,
          webkitRelativePath: relWebPath,
          path: fullPath,
          owner: ownerNorm,
          created: createdNorm,
          _needsStat: !(hasSize && hasMtime)
        });
      }

      if (!pager.stack.length) pager.done = true;
      return out;
    }

    function takeScannerLazyNextFiles(maxCount) {
      const pager = scannerLazyPager;
      if (!pager || pager.done) return [];

      if (pager.multi) {
        const out = [];
        while (out.length < maxCount && pager.index < pager.pagers.length) {
          const p = pager.pagers[pager.index];
          const batch = takeScannerLazyNextFilesFromPager(p, maxCount - out.length);
          if (batch && batch.length) out.push(...batch);
          if (p && p.done) pager.index++;
          if ((!batch || !batch.length) && p && !p.done) break;
        }
        if (pager.index >= pager.pagers.length) pager.done = true;
        return out;
      }

      return takeScannerLazyNextFilesFromPager(pager, maxCount);
    }

    async function scanAndShowScannerTreeMulti(folderPaths, mode) {
      const msgDiv = document.getElementById('admValidationMessages');
      const raw = Array.isArray(folderPaths) ? folderPaths : [];
      const seen = new Set();
      const paths = raw
        .map(p => (p || '').toString())
        .filter(Boolean)
        .filter(p => {
          const k = p.toLowerCase();
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });

      if (!paths.length) return;
      // Keep session alive while scanning/building large folder structures.
      let stopKeepAlive = null;

      try {
        stopKeepAlive = startFolderTreeSessionKeepAlive();
        try { stopMigrationProgress(false); } catch (_) { }
        setMigrationProgress(true, 1, `Scanning ${paths.length} folder(s)… Please wait`);
        if (msgDiv) { msgDiv.innerHTML = ''; msgDiv.style.display = 'none'; }

        resetSelectionForNewFolder();

        const rootNodes = [];
        const pagers = [];

        for (let i = 0; i < paths.length; i++) {
          const p = paths[i];
          try { setMigrationProgress(true, 1, `Scanning folder ${i + 1}/${paths.length}… Please wait`); } catch (_) { }
          // Folders-only mode: skip -f so scanner doesn't enumerate file metadata → much smaller JSON
          await runFolderScanner(p, {
            includeFiles: mode !== 'folders',
            onProgress: (count) => {
              try {
                const label = paths.length > 1
                  ? `Scanning ${i + 1}/${paths.length}… ${formatCount(count)} items`
                  : `Scanning… ${formatCount(count)} items found`;
                setMigrationProgress(true, computeScanProgressPct(count), label);
              } catch (_) { }
            }
          });
          const payload = await loadMigrationTreeFromOutputJson();
          const structure = (payload && Array.isArray(payload.structure)) ? payload.structure : [];
          const rootName = path.basename(p) || getRootFolderDisplayName(payload && payload.rootPath) || 'Root';
          const rootNode = { type: 'directory', name: rootName, children: structure };
          rootNodes.push(rootNode);

          if (mode === 'folders-with-files') {
            pagers.push(initScannerLazyPager(p, rootNode));
          }
        }

        const countsRoot = { type: 'directory', name: 'Multiple Folders', children: rootNodes };
        updateHeaderCountsFromTree(countsRoot);

        if (mode === 'folders') {
          const foldersOnly = extractFoldersOnlyTree(rootNodes);
          selectedFolderTree = foldersOnly;
          showFolderStructureReady(foldersOnly, { showFiles: false });
          selectedFiles = [];
          const fileList = document.getElementById('admFileList');
          if (fileList) fileList.style.display = 'none';
          try { setMigrationProgress(true, 100, 'Ready'); setTimeout(() => stopMigrationProgress(true), 600); } catch (_) { }
          return;
        }

        selectedFolderTree = rootNodes;

        const folderCount = countFoldersUpTo(countsRoot, 1001);
        const showFilesInTree = folderCount <= 1000;
        showFolderStructureReady(rootNodes, {
          showFiles: showFilesInTree,
          defaultCollapsed: folderCount > 1000,
          lazyFiles: folderCount > 1000
        });

        resetScannerLazyPager();
        scannerLazyPager = initScannerLazyPagerMulti(pagers);

        const firstBatch = takeScannerLazyNextFiles(FILE_TABLE_PAGE_SIZE);
        if (firstBatch.length) {
          setTimeout(() => {
            try { handleFileSelection(firstBatch, { skipSpaceValidation: true }); } catch (e) {
              console.warn('Failed to populate first page after multi-scan:', e);
            } finally {
              try { setMigrationProgress(true, 100, 'Ready'); setTimeout(() => stopMigrationProgress(true), 400); } catch (_) { }
            }
          }, 0);
        } else {
          try { setMigrationProgress(true, 100, 'Ready'); setTimeout(() => stopMigrationProgress(true), 400); } catch (_) { }
        }
      } catch (e) {
        stopMigrationProgress(true);
        console.error('Multi scanner-based load failed:', e);
        if (msgDiv) {
          msgDiv.style.display = 'block';
          msgDiv.innerHTML = `<div class="adm-validation-message">Scan failed: ${escapeHtmlSafe(e.message || e)}</div>`;
        }
        throw e;
      } finally {
        try { if (typeof stopKeepAlive === 'function') stopKeepAlive(); } catch (_) { }
      }
    }

    function getEffectivePagerTotal() {
      if (scannerLazyPager && scannerLazyPager.totalFiles > 0) return scannerLazyPager.totalFiles;
      return (selectedFiles && selectedFiles.length) ? selectedFiles.length : 0;
    }

    async function ensureScannerFilesLoadedForPage(pageIndex, options = {}) {
      const pager = scannerLazyPager;
      if (!pager || pager.done) return;

      const idx = Math.max(0, Number(pageIndex) || 0);
      const required = (idx + 1) * FILE_TABLE_PAGE_SIZE;
      if ((selectedFiles || []).length >= required) return;
      if (scannerLazyPagerBusy) return;
      scannerLazyPagerBusy = true;

      const showProgress = options.showProgress !== false;
      try {
        if (showProgress) {
          try { setMigrationProgress(true, 70, 'Loading files…'); } catch (_) { }
        }

        // Load sequentially, one page at a time, until we have enough entries.
        while (!pager.done && (selectedFiles || []).length < required) {
          const batch = takeScannerLazyNextFiles(FILE_TABLE_PAGE_SIZE);
          if (!batch.length) break;
          // Skip space validation here: sizes may not be known yet and we validate at upload time.
          handleFileSelection(batch, { suppressUi: true, skipSpaceValidation: true });
          await new Promise(r => setTimeout(r, 0));
        }
      } finally {
        scannerLazyPagerBusy = false;
        if (showProgress) {
          try {
            setMigrationProgress(true, 100, 'Ready');
            setTimeout(() => stopMigrationProgress(true), 400);
          } catch (_) { }
        }
      }
    }

    async function materializeAllScannerFilesAndStatsIfNeeded() {
      const pager = scannerLazyPager;
      if (!pager) return;

      // 1) Materialize all remaining files into selectedFiles
      try { setMigrationProgress(true, 70, 'Preparing upload: loading file list…'); } catch (_) { }
      while (!pager.done) {
        const batch = takeScannerLazyNextFiles(FILE_TABLE_PAGE_SIZE);
        if (!batch.length) break;
        handleFileSelection(batch, { suppressUi: true, skipSpaceValidation: true });
        await new Promise(r => setTimeout(r, 0));
      }

      // 2) Compute file stats for accurate size validations (only for entries needing stat)
      try { setMigrationProgress(true, 78, 'Preparing upload: generating file details…'); } catch (_) { }
      const jobId = ++scannerStatsJobId;
      await populateScannerFileStatsAsync(selectedFiles, jobId, {
        // prioritize first visible page
        priorityRanges: [[0, FILE_TABLE_PAGE_SIZE - 1]],
        concurrency: 16,
        yieldEvery: 120
      });

      // 3) Space validation (now accurate)
      try { checkTotalSizeAndToggleChoose(); } catch (_) { }

      const totalSelected = (selectedFiles || []).reduce((s, f) => s + ((f && f.size) ? f.size : 0), 0);
      const available = Number(currentFolderSpace) || 0;
      if (available > 0 && totalSelected > available) {
        throw new Error(`Selected files exceed available space. Selected: ${formatFileSize(totalSelected)}, Available: ${formatFileSize(available)}.`);
      }

      try {
        setMigrationProgress(true, 100, 'Ready');
        setTimeout(() => stopMigrationProgress(true), 500);
      } catch (_) { }
    }

    function extractFoldersOnlyTreeWithRoot(rootNode) {
      if (!rootNode) return [];
      const root = {
        type: rootNode.type || 'directory',
        name: rootNode.name || 'Root',
        children: []
      };
      const kids = Array.isArray(rootNode.children) ? rootNode.children : [];
      root.children = extractFoldersOnlyTree(kids);
      return [root];
    }

    function estimateTreeCounts(rootNode, maxNodes = 20000) {
      const counts = { nodes: 0, files: 0, folders: 0, truncated: false };
      if (!rootNode) return counts;

      const stack = [rootNode];
      while (stack.length) {
        const node = stack.pop();
        if (!node) continue;

        counts.nodes++;
        const t = node.type;
        const isDir = t === 'folder' || t === 'directory';
        const isFile = t === 'file';
        if (isDir) counts.folders++;
        if (isFile) counts.files++;

        if (counts.nodes >= maxNodes) {
          counts.truncated = true;
          break;
        }

        const kids = Array.isArray(node.children) ? node.children : [];
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }

      return counts;
    }

    function countFoldersUpTo(rootNode, limit = 1001) {
      if (!rootNode) return 0;
      let count = 0;
      const stack = [rootNode];
      while (stack.length) {
        const node = stack.pop();
        if (!node) continue;

        const t = node.type;
        const isDir = t === 'folder' || t === 'directory';
        if (isDir) {
          count++;
          if (count >= limit) return count;
        }

        const kids = Array.isArray(node.children) ? node.children : [];
        for (let i = kids.length - 1; i >= 0; i--) {
          stack.push(kids[i]);
        }
      }

      return count;
    }

    async function populateScannerFileStatsAsync(fileEntries, jobId, options = {}) {
      if (!Array.isArray(fileEntries) || fileEntries.length === 0) return;

      // Disable Choose until we have reliable total size.
      bulkScannerStatsInProgress = true;
      try { checkTotalSizeAndToggleChoose(); } catch (_) { }

      const concurrency = Math.max(2, Math.min(32, Number(options.concurrency ?? 16)));
      const yieldEvery = Math.max(10, Number(options.yieldEvery ?? 80));
      const priorityRanges = Array.isArray(options.priorityRanges) ? options.priorityRanges : [];

      // Build a work queue of indices that still need stat.
      const needs = [];
      for (let i = 0; i < fileEntries.length; i++) {
        const entry = fileEntries[i];
        if (entry && entry.path && entry._needsStat !== false) needs.push(i);
      }

      // If nothing needs stat (scanner already provided details), we're done.
      if (needs.length === 0) {
        bulkScannerStatsInProgress = false;
        try { checkTotalSizeAndToggleChoose(); } catch (_) { }
        return;
      }

      // Prioritize visible page indices first (if provided).
      const prioritySet = new Set();
      for (const r of priorityRanges) {
        if (!Array.isArray(r) || r.length < 2) continue;
        const a = Math.max(0, Number(r[0]) || 0);
        const b = Math.max(0, Number(r[1]) || 0);
        const start = Math.min(a, b);
        const end = Math.max(a, b);
        for (let i = start; i <= end; i++) prioritySet.add(i);
      }

      const prioritized = [];
      const rest = [];
      for (const idx of needs) {
        (prioritySet.has(idx) ? prioritized : rest).push(idx);
      }
      const queue = prioritized.concat(rest);

      let processed = 0;
      const totalToStat = queue.length;
      const startPct = 78;
      const endPct = 95;

      const updateProgress = () => {
        try {
          const pct = startPct + Math.floor((processed / Math.max(1, totalToStat)) * (endPct - startPct));
          const label = totalToStat >= 2000
            ? `Generating file details (${processed}/${totalToStat})`
            : 'Generating file details';
          setMigrationProgress(true, Math.min(endPct, Math.max(startPct, pct)), label);
        } catch (_) { }
      };

      let cursor = 0;
      const worker = async () => {
        while (true) {
          if (jobId !== scannerStatsJobId) return; // canceled by new selection
          const my = cursor;
          cursor++;
          if (my >= queue.length) return;

          const i = queue[my];
          const entry = fileEntries[i];
          if (!entry || !entry.path || entry._needsStat === false) {
            processed++;
            continue;
          }

          try {
            const st = await fs.promises.stat(entry.path);
            if (st && st.isFile && st.isFile()) {
              entry.size = st.size || 0;
              entry.lastModified = st.mtimeMs || 0;
            }
          } catch (_) {
            // Missing file / permission / transient errors: keep size as 0
          } finally {
            entry._needsStat = false;
          }

          processed++;

          if (processed % yieldEvery === 0) {
            updateProgress();
            await new Promise(r => setTimeout(r, 0));
          }
        }
      };

      updateProgress();
      await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
      updateProgress();
    }

    async function scanAndShowScannerTree(folderPath, mode) {
      const msgDiv = document.getElementById('admValidationMessages');

      const stopKeepAlive = startFolderTreeSessionKeepAlive();
      try {
        // Real-time scan progress: onProgress fires for every 500 items from folder_scanner.exe stderr.
        try { stopMigrationProgress(false); } catch (_) { }
        setMigrationProgress(true, 1, 'Scanning files and folders… Please wait');
        if (msgDiv) { msgDiv.innerHTML = ''; msgDiv.style.display = 'none'; }

        // Folders-only mode: skip -f so scanner doesn't enumerate file metadata → much smaller JSON
        await runFolderScanner(folderPath, {
          includeFiles: mode !== 'folders',
          onProgress: (count) => {
            try {
              setMigrationProgress(true, computeScanProgressPct(count),
                `Scanning… ${formatCount(count)} items found`);
            } catch (_) { }
          }
        });
        try { stopMigrationProgress(false); } catch (_) { }

        setMigrationProgress(true, 10, 'Loading folder structure');

        const payload = await loadMigrationTreeFromOutputJson();
        try {
          if (payload && payload.rootPath) migrationSelectedDiskRootPath = payload.rootPath;
        } catch (_) { }
        setMigrationProgress(true, 35, 'Building folder structure');
        const structure = (payload && Array.isArray(payload.structure)) ? payload.structure : [];
        const rootName = path.basename(folderPath) || getRootFolderDisplayName(payload && payload.rootPath) || 'Root';

        const rootNode = {
          type: 'directory',
          name: rootName,
          children: structure
        };

        // Reset previous selection first (this also clears any prior count jobs)
        resetSelectionForNewFolder(); // Reset selection for new folder

        // Header counts (async, non-blocking)
        updateHeaderCountsFromTree(rootNode);

        if (mode === 'folders') {
          setMigrationProgress(true, 70, 'Rendering folder structure');
          const foldersOnly = extractFoldersOnlyTree([rootNode]);
          selectedFolderTree = foldersOnly;
          showFolderStructureReady(foldersOnly, { showFiles: false });
          selectedFiles = [];
          const fileList = document.getElementById('admFileList');
          if (fileList) fileList.style.display = 'none';

          setMigrationProgress(true, 100, 'Ready');
          setTimeout(() => stopMigrationProgress(true), 600);
        } else {
          // folders-with-files
          selectedFolderTree = [rootNode];

          setMigrationProgress(true, 60, 'Rendering folder structure');

          // Optimization: if folder count > 1000, don't render file nodes in the tree.
          // Still show files in the table (handled below).
          const folderCount = countFoldersUpTo(rootNode, 1001);
          const showFilesInTree = folderCount <= 1000;
          showFolderStructureReady([rootNode], {
            showFiles: showFilesInTree,
            defaultCollapsed: folderCount > 1000,
            lazyFiles: folderCount > 1000
          });

          setMigrationProgress(true, 70, 'Preparing file list');

          // Lazy-load files: materialize only the first page (50) now, and load remaining pages on demand.
          resetScannerLazyPager();
          scannerLazyPager = initScannerLazyPager(folderPath, rootNode);

          const firstBatch = takeScannerLazyNextFiles(FILE_TABLE_PAGE_SIZE);
          if (firstBatch.length) {
            setTimeout(() => {
              try {
                // Skip space validation initially (sizes may be unknown); validate at upload time.
                handleFileSelection(firstBatch, { skipSpaceValidation: true });
              } catch (e) {
                console.warn('Failed to populate first page after scan:', e);
              } finally {
                try {
                  setMigrationProgress(true, 100, 'Ready');
                  setTimeout(() => stopMigrationProgress(true), 400);
                } catch (_) { }
              }
            }, 0);
          } else {
            setMigrationProgress(true, 100, 'Ready');
            setTimeout(() => stopMigrationProgress(true), 400);
          }
        }
      } catch (e) {
        stopMigrationProgress(true);
        console.error('Scanner-based load failed:', e);
        if (msgDiv) {
          msgDiv.style.display = 'block';
          msgDiv.innerHTML = `<div class="adm-validation-message">Scan failed: ${escapeHtmlSafe(e.message || e)}</div>`;
        }
        throw e;
      } finally {
        try { stopKeepAlive(); } catch (_) { }
      }
    }

    function getRootFolderDisplayName(rootPath) {
      if (!rootPath) return 'Root';
      try {
        const cleaned = String(rootPath).replace(/[\\/]+$/, '');
        const base = path.basename(cleaned);
        return base || cleaned || 'Root';
      } catch (_) {
        return String(rootPath);
      }
    }

    function escapeHtmlSafe(value) {
      const s = (value === null || value === undefined) ? '' : String(value);
      if (typeof escapeHtml === 'function') return escapeHtml(s);
      return s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function ensureAdmFolderSettingsMenuApi() {
      try {
        if (window.__admFolderSettingsMenuApi && typeof window.__admFolderSettingsMenuApi.showFolderSettingsMenu === 'function') {
          return window.__admFolderSettingsMenuApi;
        }

        // Persisted settings map: folderNodeId (path) -> { encryption: bool, enablePath: bool, customPath: string }
        const folderSettings = window.__admFolderSettings || {};
        window.__admFolderSettings = folderSettings;
        // Default (initial) folder configuration: Encryption OFF, Folder Path ON
        const DEFAULT_FOLDER_SETTING = { encryption: false, enablePath: true, customPath: '' };

        // Context menu DOM (idempotent)
        let contextMenu = document.getElementById('admFolderSettingsMenu');
        if (!contextMenu) {
          contextMenu = document.createElement('div');
          contextMenu.id = 'admFolderSettingsMenu';
          contextMenu.style.position = 'fixed';
          contextMenu.style.zIndex = 10001;
          contextMenu.style.background = '#fff';
          contextMenu.style.border = '1px solid #dcdcdc';
          contextMenu.style.borderRadius = '8px';
          contextMenu.style.boxShadow = '0 4px 16px rgba(0,0,0,0.18)';
          contextMenu.style.padding = '8px 0';
          contextMenu.style.minWidth = '240px';
          contextMenu.style.display = 'none';
          contextMenu.innerHTML = `
            <div id="admMenuHeaderWrap" class="adm-folder-menu-header" style="padding:8px 12px 8px 18px;font-weight:600;font-size:13px;color:#222;border-bottom:1px solid #eee;display:none;align-items:center;justify-content:space-between;gap:10px;">
              <div id="admMenuHeaderText" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>
              <button id="admMenuCloseBtn" type="button" title="Close" aria-label="Close" class="adm-btn-close" onmouseover="this.style.background='#f3f4f6';this.style.color='#111827';" onmouseout="this.style.background='transparent';this.style.color='#6b7280';">✕</button>
            </div>
            <div id="admMenuEncryption" class="adm-folder-menu-item" style="padding:8px 18px;cursor:pointer;display:flex;align-items:center;gap:8px;">
              <input type="checkbox" id="admMenuEncryptionChk" style="margin-right:8px;"/>
              <span>Enable Encryption</span>
            </div>
            <div id="admMenuFolderPath" class="adm-folder-menu-item" style="padding:8px 18px;cursor:pointer;display:flex;align-items:center;gap:8px;">
              <input type="checkbox" id="admMenuFolderPathChk" checked style="margin-right:8px;"/>
              <span>Enable Folder Path</span>
            </div>
            <div id="admMenuFolderPathInputWrap" style="display:none;padding:0 15px 8px 20px;flex-direction:column;gap:6px;">
              <input id="admMenuFolderPathInput" type="text" class="adm-input" style="margin-bottom:4px;" maxlength="200" placeholder="Enter folder path..."/>
              <div id="admMenuFolderPathError" style="display:none;color:#c33;font-size:12px;margin-top:-4px;">Folder path is required</div>
              <div style="display:flex;gap:8px;justify-content:flex-end;">
                <button id="admMenuFolderPathCancel" class="adm-btn adm-btn-clear" type="button" style="padding:5px 10px;">Clear</button>
                <button id="admMenuFolderPathSave" class="adm-btn adm-btn-primary" type="button" style="padding:5px 10px;">Save</button>
              </div>
            </div>
          `;
          document.body.appendChild(contextMenu);
        }

        // Hide menu on click outside (currently disabled by requirement)
        window.__admFolderMenuOutsideCloseEnabled = false;
        if (!contextMenu._outsideClickHandlerAttached) {
          document.addEventListener('mousedown', (e) => {
            if (!window.__admFolderMenuOutsideCloseEnabled) return;
            if (contextMenu.style.display === 'none') return;
            if (!contextMenu.contains(e.target)) contextMenu.style.display = 'none';
          });
          contextMenu._outsideClickHandlerAttached = true;
        }

        const getSettingForFolderId = (folderId) => {
          const existing = folderSettings[folderId];
          if (!existing) return { ...DEFAULT_FOLDER_SETTING };
          const enc = (typeof existing.encryption === 'boolean') ? existing.encryption : DEFAULT_FOLDER_SETTING.encryption;
          const ep = (typeof existing.enablePath === 'boolean') ? existing.enablePath : DEFAULT_FOLDER_SETTING.enablePath;
          return {
            encryption: enc,
            enablePath: ep,
            customPath: (existing.customPath || '').toString()
          };
        };

        const applySettingPatch = (targetFolderIds, patch) => {
          (targetFolderIds || []).forEach((folderId) => {
            const prev = getSettingForFolderId(folderId);
            folderSettings[folderId] = { ...prev, ...patch };
          });
        };

        const computeAggregateState = (targetFolderIds) => {
          const ids = (targetFolderIds || []).filter(Boolean);
          if (ids.length === 0) return { ...DEFAULT_FOLDER_SETTING, _mixedEncryption: false, _mixedEnablePath: false, _mixedCustomPath: false };

          const settingsList = ids.map(getSettingForFolderId);
          const first = settingsList[0];
          const allEncryptionSame = settingsList.every(s => s.encryption === first.encryption);
          const allEnablePathSame = settingsList.every(s => s.enablePath === first.enablePath);
          const allCustomPathSame = settingsList.every(s => (s.customPath || '') === (first.customPath || ''));

          return {
            encryption: first.encryption,
            enablePath: first.enablePath,
            customPath: first.customPath,
            _mixedEncryption: !allEncryptionSame,
            _mixedEnablePath: !allEnablePathSame,
            _mixedCustomPath: !allCustomPathSame
          };
        };

        const showFolderSettingsMenu = ({ anchorRect, headerText, targetFolderIds, defaultPathSegments }) => {
          const menuHeaderWrap = document.getElementById('admMenuHeaderWrap');
          const menuHeaderText = document.getElementById('admMenuHeaderText');
          const menuCloseBtn = document.getElementById('admMenuCloseBtn');
          const encryptionDiv = document.getElementById('admMenuEncryption');
          const encryptionChk = document.getElementById('admMenuEncryptionChk');
          const folderPathDiv = document.getElementById('admMenuFolderPath');
          const folderPathChk = document.getElementById('admMenuFolderPathChk');
          const inputWrap = document.getElementById('admMenuFolderPathInputWrap');
          const pathInput = document.getElementById('admMenuFolderPathInput');
          const pathError = document.getElementById('admMenuFolderPathError');
          const pathCancelBtn = document.getElementById('admMenuFolderPathCancel');
          const pathSaveBtn = document.getElementById('admMenuFolderPathSave');

          if (!encryptionChk || !folderPathChk || !inputWrap || !pathInput || !pathCancelBtn || !pathSaveBtn) return;

          // Position menu
          contextMenu.style.display = 'block';
          contextMenu.style.top = (anchorRect.bottom + 4) + 'px';
          contextMenu.style.left = (anchorRect.left - 10) + 'px';

          // Header
          if (menuHeaderText && menuHeaderWrap) {
            menuHeaderText.textContent = headerText || '';
            menuHeaderWrap.style.display = 'flex';
          }

          // No info row: base path is shown via the existing textbox when enabled.

          // Clear any previous error
          if (pathError) pathError.style.display = 'none';

          const closeMenu = () => {
            contextMenu.style.display = 'none';
          };

          if (menuCloseBtn) {
            menuCloseBtn.onclick = (ev) => {
              ev.stopPropagation();
              closeMenu();
            };
          }

          const agg = computeAggregateState(targetFolderIds);
          const isAutoBindAllowed = () => uploadMode === 'folders' || uploadMode === 'folders-with-files' || uploadMode === 'folders-migration';
          const getSingleTargetFolderId = () => {
            const ids = (targetFolderIds || []).filter(Boolean);
            return ids.length === 1 ? String(ids[0]) : '';
          };
          const computeDefaultPathForSegments = (segments) => {
            if (!isAutoBindAllowed()) return '';
            if (!currentFolderPath) return '';
            const parts = Array.isArray(segments) ? segments.map(s => String(s || '').trim()).filter(Boolean) : [];
            if (!parts.length) return '';
            return path.join(currentFolderPath, ...parts);
          };
          const computeDefaultPathForFolderId = (folderId) => {
            if (!isAutoBindAllowed()) return '';
            if (!currentFolderPath) return '';
            const safe = String(folderId || '').replace(/^[\\/]+/, '');
            const parts = safe.split('/').map(s => s.trim()).filter(Boolean);
            if (!parts.length) return '';
            return path.join(currentFolderPath, ...parts);
          };
          const tryAutofillPathInput = () => {
            if (!folderPathChk.checked) return;
            const currentVal = (pathInput.value || '').toString().trim();
            if (currentVal) return;

            const singleId = getSingleTargetFolderId();
            let def = '';
            if (singleId) {
              def = computeDefaultPathForFolderId(singleId);
            } else if (defaultPathSegments && Array.isArray(defaultPathSegments) && defaultPathSegments.length) {
              def = computeDefaultPathForSegments(defaultPathSegments);
            }
            if (def) pathInput.value = def;
          };

          // Encryption checkbox state (supports mixed state)
          encryptionChk.indeterminate = !!agg._mixedEncryption;
          encryptionChk.checked = !!agg.encryption;

          // Folder path checkbox state (supports mixed state)
          folderPathChk.indeterminate = !!agg._mixedEnablePath;
          folderPathChk.checked = !!agg.enablePath;

          // Input state
          pathInput.value = agg._mixedCustomPath ? '' : (agg.customPath || '');
          inputWrap.style.display = folderPathChk.checked ? 'flex' : 'none';

          // Auto-bind default path when enabled (single folder OR global base path)
          if (folderPathChk.checked && !agg._mixedCustomPath && !(agg.customPath || '').toString().trim()) {
            tryAutofillPathInput();
            if (!currentFolderPath && currentFolderPathLoadPromise) {
              currentFolderPathLoadPromise.then(() => {
                try { tryAutofillPathInput(); } catch (_) { }
              });
            }
          }

          // Allow Enter key to act like Save
          pathInput.onkeydown = (ev) => {
            if (ev.key === 'Enter') {
              ev.preventDefault();
              pathSaveBtn.click();
            }
          };

          if (encryptionDiv) {
            encryptionDiv.onclick = (ev) => {
              if (ev.target === encryptionChk) {
                setTimeout(() => {
                  encryptionChk.indeterminate = false;
                  applySettingPatch(targetFolderIds, { encryption: encryptionChk.checked });
                }, 0);
              } else {
                ev.stopPropagation();
                encryptionChk.indeterminate = false;
                encryptionChk.checked = !encryptionChk.checked;
                applySettingPatch(targetFolderIds, { encryption: encryptionChk.checked });
              }
            };
          }

          if (folderPathDiv) {
            folderPathDiv.onclick = (ev) => {
              const onEnableChanged = () => {
                applySettingPatch(targetFolderIds, { enablePath: folderPathChk.checked });
                inputWrap.style.display = folderPathChk.checked ? 'flex' : 'none';
                if (!folderPathChk.checked && pathError) pathError.style.display = 'none';

                // If user just enabled, auto-fill default path (single folder only)
                if (folderPathChk.checked) {
                  tryAutofillPathInput();
                  if (!currentFolderPath && currentFolderPathLoadPromise) {
                    currentFolderPathLoadPromise.then(() => {
                      try { tryAutofillPathInput(); } catch (_) { }
                    });
                  }
                }
              };

              if (ev.target === folderPathChk) {
                setTimeout(() => {
                  folderPathChk.indeterminate = false;
                  onEnableChanged();
                }, 0);
              } else {
                ev.stopPropagation();
                folderPathChk.indeterminate = false;
                folderPathChk.checked = !folderPathChk.checked;
                onEnableChanged();
              }
            };
          }

          pathCancelBtn.onclick = (ev) => {
            ev.stopPropagation();
            folderPathChk.indeterminate = false;
            folderPathChk.checked = false;
            applySettingPatch(targetFolderIds, { enablePath: false });
            inputWrap.style.display = 'none';
            if (pathError) pathError.style.display = 'none';
          };

          pathSaveBtn.onclick = (ev) => {
            ev.stopPropagation();
            const newPath = (pathInput.value || '').toString().trim();
            if (folderPathChk.checked && !newPath) {
              if (pathError) pathError.style.display = 'block';
              inputWrap.style.display = 'flex';
              pathInput.focus();
              return;
            }

            if (pathError) pathError.style.display = 'none';
            applySettingPatch(targetFolderIds, { customPath: newPath });
            inputWrap.style.display = 'none';
          };
        };

        const api = { showFolderSettingsMenu, getSettingForFolderId, applySettingPatch, computeAggregateState };
        window.__admFolderSettingsMenuApi = api;
        return api;
      } catch (e) {
        console.warn('Failed to init folder settings menu', e);
        const noop = { showFolderSettingsMenu: () => { }, getSettingForFolderId: () => ({}), applySettingPatch: () => { }, computeAggregateState: () => ({}) };
        window.__admFolderSettingsMenuApi = noop;
        return noop;
      }
    }

    function renderFolderTreeHtml(nodes, options = { showFiles: true }) {
      try {
        const section = document.getElementById('admFolderTree');
        const container = document.getElementById('admFolderTreeContainer');
        const dropZone = document.getElementById('admDropZone');
        const selectMode = document.getElementById('admSelectMode');
        if (!section || !container) return;

        const folderSettingsMenuApi = ensureAdmFolderSettingsMenuApi();
        const allFolderIds = [];

        const list = Array.isArray(nodes) ? nodes : [];
        const showFiles = !(options && options.showFiles === false);
        const defaultCollapsed = !!(options && options.defaultCollapsed);
        const lazyFiles = !!(options && options.lazyFiles);
        // Folder Configuration should be available for Migration too.
        const showSettings = !(options && options.showSettings === false);

        function getNodeById(nodeId) {
          try {
            const parts = String(nodeId || '')
              .split('-')
              .map(x => parseInt(x, 10))
              .filter(n => Number.isFinite(n));
            if (!parts.length) return null;
            let cur = list[parts[0]];
            for (let i = 1; i < parts.length; i++) {
              if (!cur || !Array.isArray(cur.children)) return null;
              cur = cur.children[parts[i]];
            }
            return cur || null;
          } catch (_) {
            return null;
          }
        }

        function buildFileLiElement(fileNode) {
          const li = document.createElement('li');
          const row = document.createElement('div');
          row.className = 'adm-tree-item';
          const toggle = document.createElement('span');
          toggle.className = 'adm-tree-toggle';
          const icon = document.createElement('span');
          icon.className = 'adm-tree-icon';
          icon.textContent = '📄';
          const name = document.createElement('span');
          name.className = 'adm-tree-name file';
          name.textContent = (fileNode && fileNode.name) ? String(fileNode.name) : 'Unnamed';
          row.appendChild(toggle);
          row.appendChild(icon);
          row.appendChild(name);
          li.appendChild(row);
          return li;
        }

        function ensureLazyFilesForFolderLi(li) {
          try {
            if (!lazyFiles) return;
            if (!li || li.dataset.lazyFilesDone === '1') return;
            const nodeId = li.dataset.nodeId;
            if (!nodeId) return;

            const node = getNodeById(nodeId);
            if (!node) return;

            const childWrap = li.querySelector('.adm-tree-children');
            const childUl = childWrap ? childWrap.querySelector('ul.adm-tree') : null;
            if (!childUl) return;

            const kids = Array.isArray(node.children) ? node.children : [];
            if (!kids.length) {
              li.dataset.lazyFilesDone = '1';
              return;
            }

            // Map existing folder children <li>s by their data-node-id
            const existingById = new Map();
            Array.from(childUl.children || []).forEach(el => {
              if (el && el.dataset && el.dataset.nodeId) existingById.set(el.dataset.nodeId, el);
            });

            const frag = document.createDocumentFragment();
            for (let i = 0; i < kids.length; i++) {
              const child = kids[i];
              if (!child) continue;
              const ct = child.type;
              const isDir = ct === 'folder' || ct === 'directory';
              const isFile = ct === 'file';
              if (isDir) {
                const childId = `${nodeId}-${i}`;
                const existing = existingById.get(childId);
                if (existing) frag.appendChild(existing);
              } else if (isFile) {
                frag.appendChild(buildFileLiElement(child));
              }
            }

            childUl.innerHTML = '';
            childUl.appendChild(frag);
            li.dataset.lazyFilesDone = '1';
          } catch (e) {
            console.warn('Lazy file injection failed', e);
          }
        }


        // lazyTree: for very large trees, only render root-level nodes upfront.
        // Children of collapsed nodes are injected on demand when the user expands them.
        // This prevents building 100k+ DOM elements at once (which freezes the browser).
        const lazyTree = defaultCollapsed; // active whenever tree starts collapsed

        // ensureLazyChildrenForLi: inject immediate children of a lazy folder node on first expand
        function ensureLazyChildrenForLi(li) {
          try {
            if (!li || li.dataset.lazyTreeDone === '1') return;
            const nodeId = li.dataset.nodeId;
            const folderIdBase = li.dataset.folderId || '';
            if (!nodeId) { li.dataset.lazyTreeDone = '1'; return; }

            const node = getNodeById(nodeId);
            if (!node) { li.dataset.lazyTreeDone = '1'; return; }

            const childWrap = li.querySelector('.adm-tree-children');
            const childUl = childWrap ? childWrap.querySelector('ul.adm-tree') : null;
            if (!childUl) { li.dataset.lazyTreeDone = '1'; return; }

            const kids = Array.isArray(node.children) ? node.children : [];
            const childParts = [];
            for (let ci = 0; ci < kids.length; ci++) {
              const child = kids[ci];
              if (!child) continue;
              const ct = child.type;
              const isDirC = ct === 'folder' || ct === 'directory';
              const isFileC = ct === 'file';
              if (!showFiles && isFileC) continue;

              const childId = `${nodeId}-${ci}`;
              const rawNm = child.name || 'Unnamed';
              const escapedNm = escapeHtmlSafe(rawNm);
              const cFolderId = isDirC ? (folderIdBase ? `${folderIdBase}/${rawNm}` : rawNm) : '';
              const cFolderIdAttr = escapeHtmlSafe(cFolderId);
              if (isDirC) allFolderIds.push(cFolderId);

              const cKids = isDirC && Array.isArray(child.children) ? child.children : [];
              if (isDirC && cKids.length) {
                childParts.push(
                  '<li class="adm-tree-has-children adm-tree-collapsed" data-node-id="', childId,
                  '" data-folder-id="', cFolderIdAttr, '">',
                  '<div class="adm-tree-item">',
                  '<span class="adm-tree-toggle is-folder">▸</span>',
                  '<span class="adm-tree-icon">📁</span>',
                  '<span class="adm-tree-name">', escapedNm, '</span>',
                  (showSettings ? '<span class="adm-tree-settings-icon" title="Folder Configuration" data-folder-id="' + cFolderIdAttr + '">⚙️</span>' : ''),
                  '</div><div class="adm-tree-children"><ul class="adm-tree"></ul></div></li>'
                );
              } else if (isDirC) {
                childParts.push(
                  '<li data-node-id="', childId, '" data-folder-id="', cFolderIdAttr, '">',
                  '<div class="adm-tree-item">',
                  '<span class="adm-tree-toggle is-folder"></span>',
                  '<span class="adm-tree-icon">📁</span>',
                  '<span class="adm-tree-name">', escapedNm, '</span>',
                  (showSettings ? '<span class="adm-tree-settings-icon" title="Folder Configuration" data-folder-id="' + cFolderIdAttr + '">⚙️</span>' : ''),
                  '</div></li>'
                );
              } else if (isFileC && showFiles) {
                childParts.push(
                  '<li><div class="adm-tree-item">',
                  '<span class="adm-tree-toggle"></span>',
                  '<span class="adm-tree-icon">📄</span>',
                  '<span class="adm-tree-name file">', escapedNm, '</span>',
                  '</div></li>'
                );
              }
            }
            childUl.innerHTML = childParts.join('');
            li.dataset.lazyTreeDone = '1';
          } catch (e) {
            console.warn('Lazy tree children injection failed', e);
          }
        }

        const parts = [];
        parts.push('<ul class="adm-tree">');
        const stack = [{ nodes: list, idx: 0, tail: '</ul>', parentId: '', parentFolderId: '', depth: 0 }];

        while (stack.length) {
          const frame = stack[stack.length - 1];
          if (frame.idx >= frame.nodes.length) {
            parts.push(frame.tail);
            stack.pop();
            continue;
          }

          const localIdx = frame.idx++;
          const nodeId = frame.parentId ? `${frame.parentId}-${localIdx}` : `${localIdx}`;
          const node = frame.nodes[localIdx];
          if (!node) continue;

          const nodeType = node.type;
          const isFolder = nodeType === 'folder' || nodeType === 'directory';
          const isFile = nodeType === 'file';
          if (!showFiles && isFile) continue;

          const rawName = (node.name || 'Unnamed');
          const name = escapeHtmlSafe(rawName);
          const children = Array.isArray(node.children) ? node.children : [];
          const folderId = isFolder ? (frame.parentFolderId ? `${frame.parentFolderId}/${rawName}` : `${rawName}`) : '';
          if (isFolder) allFolderIds.push(folderId);
          const folderIdAttr = isFolder ? escapeHtmlSafe(folderId) : '';
          // lazyTree: depth >= 1 means it's not a root-level node → emit placeholder only
          const useLazy = lazyTree && (frame.depth || 0) >= 1;
          if (isFolder && children.length) {
            parts.push(
              '<li class="adm-tree-has-children', (defaultCollapsed ? ' adm-tree-collapsed' : ''), '" data-node-id="', nodeId, '" data-folder-id="', folderIdAttr, '">',
              '<div class="adm-tree-item">',
              '<span class="adm-tree-toggle is-folder">', (defaultCollapsed ? '▸' : '▾'), '</span>',
              '<span class="adm-tree-icon">📁</span>',
              '<span class="adm-tree-name">', name, '</span>',
              (showSettings ? '<span class="adm-tree-settings-icon" title="Folder Configuration" data-folder-id="' + folderIdAttr + '">⚙️</span>' : ''),
              '</div>',
              '<div class="adm-tree-children"><ul class="adm-tree">'
            );
            if (useLazy) {
              parts.push('</ul></div></li>');
            } else {
              stack.push({ nodes: children, idx: 0, tail: '</ul></div></li>', parentId: nodeId, parentFolderId: folderId, depth: (frame.depth || 0) + 1 });
            }
          } else {
            const icon = isFolder ? '📁' : '📄';
            parts.push(
              '<li data-node-id="', nodeId, '"', (isFolder ? ' data-folder-id="' + folderIdAttr + '"' : ''), '>',
              '<div class="adm-tree-item">',
              '<span class="adm-tree-toggle', (isFolder ? ' is-folder' : ''), '"></span>',
              '<span class="adm-tree-icon">', icon, '</span>',
              '<span class="adm-tree-name', (isFile ? ' file' : ''), '">', name, '</span>',
              (showSettings && isFolder ? '<span class="adm-tree-settings-icon" title="Folder Configuration" data-folder-id="' + folderIdAttr + '">⚙️</span>' : ''),
              '</div>',
              '</li>'
            );
          }
        }

        container.innerHTML = parts.join('');
        section.style.display = 'block';
        if (dropZone) dropZone.style.display = 'none';
        if (selectMode) selectMode.style.display = 'block';

        // Delegated settings + toggle + lazy files + lazy tree children
        container.onclick = (e) => {
          const settingsEl = (showSettings && e.target && e.target.closest) ? e.target.closest('.adm-tree-settings-icon') : null;
          if (showSettings && settingsEl && container.contains(settingsEl)) {
            e.stopPropagation();
            const rect = settingsEl.getBoundingClientRect();
            const folderId = (settingsEl.dataset && settingsEl.dataset.folderId) ? String(settingsEl.dataset.folderId) : '';
            const row = settingsEl.closest('.adm-tree-item');
            const nameEl = row ? row.querySelector('.adm-tree-name') : null;
            const headerText = nameEl ? String(nameEl.textContent || '') : '';
            folderSettingsMenuApi.showFolderSettingsMenu({
              anchorRect: rect,
              headerText: headerText || 'Folder',
              targetFolderIds: folderId ? [folderId] : []
            });
            return;
          }

          const row = e.target && e.target.closest ? e.target.closest('.adm-tree-item') : null;
          if (!row || !container.contains(row)) return;
          const li = row.closest('li');
          if (!li || !li.classList.contains('adm-tree-has-children')) return;
          // Inject lazy tree children before first expand
          if (lazyTree && li.dataset.lazyTreeDone !== '1' && li.classList.contains('adm-tree-collapsed')) {
            ensureLazyChildrenForLi(li);
          }
          // If this folder is already expanded in lazy mode, first click should load files (not collapse)
          if (lazyFiles && !li.classList.contains('adm-tree-collapsed') && li.dataset.lazyFilesDone !== '1') {
            ensureLazyFilesForFolderLi(li);
            return;
          }

          const collapsed = li.classList.toggle('adm-tree-collapsed');
          const t = row.querySelector('.adm-tree-toggle');
          if (t) t.textContent = collapsed ? '▸' : '▾';
          if (!collapsed) ensureLazyFilesForFolderLi(li);
        };

        // Global folder settings: apply to all rendered folders
        const globalSettingsBtn = document.getElementById('admGlobalFolderSettings');
        if (globalSettingsBtn) {
          globalSettingsBtn.style.display = showSettings ? '' : 'none';
          globalSettingsBtn.onclick = showSettings ? (ev) => {
            ev.stopPropagation();
            const rect = globalSettingsBtn.getBoundingClientRect();
            // Compute a common root folder (e.g., "Documents") for default path
            const ids = (allFolderIds || []).filter(Boolean).map(String);
            const split = (s) => String(s || '').split('/').map(x => x.trim()).filter(Boolean);
            let common = [];
            if (ids.length > 0) {
              common = split(ids[0]);
              for (let i = 1; i < ids.length && common.length; i++) {
                const parts = split(ids[i]);
                let j = 0;
                while (j < common.length && j < parts.length && common[j] === parts[j]) j++;
                common = common.slice(0, j);
              }
            }

            folderSettingsMenuApi.showFolderSettingsMenu({
              anchorRect: rect,
              headerText: 'All Folders',
              targetFolderIds: allFolderIds,
              defaultPathSegments: common
            });
          } : null;
        }

        // Expand/Collapse all
        const expandAll = document.getElementById('admExpandAllTree');
        const collapseAll = document.getElementById('admCollapseAllTree');
        if (expandAll) expandAll.onclick = () => toggleAll(false);
        if (collapseAll) collapseAll.onclick = () => toggleAll(true);

        function toggleAll(collapse) {
          const lis = container.querySelectorAll('li.adm-tree-has-children');
          lis.forEach(li => {
            if (collapse) li.classList.add('adm-tree-collapsed');
            else li.classList.remove('adm-tree-collapsed');
            const t = li.querySelector('.adm-tree-toggle');
            if (t) t.textContent = collapse ? '▸' : '▾';
          });
        }
      } catch (e) {
        console.warn('Failed to render folder tree (HTML)', e);
      }
    }

    // -----------------------------------------------------------------------
    // Show Structure tree helpers
    // -----------------------------------------------------------------------

    // Called after a scan completes. If showStructureTree is true, render the
    // tree immediately; otherwise show the section with a lightweight placeholder
    // so the checkbox is always visible without the expensive DOM build.
    function showFolderStructureReady(nodes, options) {
      try {
        const section = document.getElementById('admFolderTree');
        const container = document.getElementById('admFolderTreeContainer');
        const dropZone = document.getElementById('admDropZone');
        const selectMode = document.getElementById('admSelectMode');
        if (!section || !container) return;

        if (dropZone) dropZone.style.display = 'none';
        if (selectMode) selectMode.style.display = 'block';
        section.style.display = 'block';

        if (showStructureTree) {
          renderFolderTreeHtml(nodes, options);
        } else {
          container.innerHTML = '<p class="adm-tree-placeholder" style="margin:12px 14px;color:#666;font-size:13px;">Structure scanned. Enable <strong>Show Structure</strong> to view the folder tree.</p>';
        }

        // Sync checkbox UI state
        try {
          const chk = document.getElementById('admShowStructureChk');
          if (chk) chk.checked = showStructureTree;
        } catch (_) { }
      } catch (e) {
        console.warn('showFolderStructureReady error', e);
      }
    }

    // Called when the "Show Structure" checkbox changes.
    function handleShowStructureChange(checked) {
      showStructureTree = !!checked;

      if (!showStructureTree) {
        // Clear the tree to free DOM memory
        const container = document.getElementById('admFolderTreeContainer');
        if (container) container.innerHTML = '<p class="adm-tree-placeholder" style="margin:12px 14px;color:#666;font-size:13px;">Structure scanned. Enable <strong>Show Structure</strong> to view the folder tree.</p>';
        return;
      }

      // Render the tree from the already-loaded selection
      if (!selectedFolderTree || !selectedFolderTree.length) return;

      const roots = selectedFolderTree;
      const countsRoot = roots.length === 1 ? roots[0] : { type: 'directory', name: '', children: roots };
      const folderCount = countFoldersUpTo(countsRoot, 2001);
      const deflate = folderCount > 2000;
      const opts = {
        showFiles: uploadMode !== 'folders',
        defaultCollapsed: deflate,
        lazyFiles: deflate,
        showSettings: (uploadMode === 'folders-migration' || uploadMode === 'folders-with-files' || uploadMode === 'folders')
      };
      renderFolderTreeHtml(roots, opts);
    }

    function extractFoldersOnlyTree(nodes) {
      const out = [];
      const stack = [];

      const pushChildren = (srcChildren, dstChildren) => {
        if (!Array.isArray(srcChildren) || !srcChildren.length) return;
        stack.push({ src: srcChildren, dst: dstChildren });
      };

      pushChildren(nodes, out);

      while (stack.length) {
        const { src, dst } = stack.pop();
        for (const node of (src || [])) {
          if (!node) continue;
          const t = node.type;
          const isDir = t === 'folder' || t === 'directory';
          if (!isDir) continue;
          const newNode = { type: t, name: node.name || 'Unnamed', children: [] };
          dst.push(newNode);
          if (Array.isArray(node.children) && node.children.length) {
            pushChildren(node.children, newNode.children);
          }
        }
      }

      return out;
    }

    async function showMigrationTree() {
      // const loader = document.getElementById('admLoader');
      const msgDiv = document.getElementById('admValidationMessages');
      try {
        // if (loader) loader.style.display = 'flex';
        if (msgDiv) { msgDiv.innerHTML = ''; msgDiv.style.display = 'none'; }

        // Progress is based on structure generation (not scanning)
        try { setMigrationProgress(true, 10, 'Loading folder structure'); } catch (_) { }

        const payload = await loadMigrationTreeFromOutputJson();
        try { setMigrationProgress(true, 45, 'Building folder structure'); } catch (_) { }
        const rootName = getRootFolderDisplayName(payload.rootPath);
        migrationLog('Rendering tree. Root:', rootName);
        const rootNode = {
          type: 'directory',
          name: rootName,
          children: Array.isArray(payload.structure) ? payload.structure : [],
          _diskRootPath: payload.rootPath || migrationSelectedDiskRootPath || null
        };

        // Header counts (async, non-blocking)
        updateHeaderCountsFromTree(rootNode);

        // Keep files in the preview tree for Migration mode; include root folder as top-level
        selectedFolderTree = [rootNode];

        // Optimization: if folder count > 1000, don't render file nodes in the tree.
        const folderCount = countFoldersUpTo(rootNode, 1001);
        const showFilesInTree = folderCount <= 1000;

        try { setMigrationProgress(true, 70, 'Rendering folder structure'); } catch (_) { }
        showFolderStructureReady([rootNode], {
          showFiles: showFilesInTree,
          defaultCollapsed: folderCount > 1000,
          lazyFiles: folderCount > 1000,
          showSettings: true
        });

        // Space validation for Migration mode.
        // If sizes are missing in output.json, compute via fs.stat asynchronously.
        try {
          const quick = sumBytesFromMigrationTree(rootNode);
          if (quick.missingCount > 0 && migrationSelectedDiskRootPath) {
            // Fire-and-forget; while running, Upload stays disabled via checkTotalSizeAndToggleChoose().
            ensureMigrationFileSizesAsync(rootNode, migrationSelectedDiskRootPath)
              .catch(() => { })
              .finally(() => {
                migrationSizeCalcInProgress = false;
                bulkScannerStatsInProgress = false;
                try { checkTotalSizeAndToggleChoose(); } catch (_) { }
              });
          }
          checkTotalSizeAndToggleChoose();
        } catch (_) { }

        try {
          setMigrationProgress(true, 100, 'Ready');
          setTimeout(() => stopMigrationProgress(true), 600);
        } catch (_) { }
      } catch (e) {
        console.warn('Failed to load migration tree from output.json', e);
        selectedFolderTree = null;
        try {
          const treeSection = document.getElementById('admFolderTree');
          const treeContainer = document.getElementById('admFolderTreeContainer');
          if (treeSection) treeSection.style.display = 'none';
          if (treeContainer) treeContainer.innerHTML = '';
        } catch (_) { }

        if (msgDiv) {
          msgDiv.style.display = 'block';
          msgDiv.innerHTML = '<div class="adm-validation-message">Failed to load Migration folder structure from output.json.</div>';
        }
      } finally {
        // if (loader) loader.style.display = 'none';
      }
    }
    //#endregion Folder Migration End

    // ---------------------------------------------------------------------
    // Root Path prompt (Folders Only / Folders With Files / Migration)
    // ---------------------------------------------------------------------
    function promptForRootPath(initialPath) {
      return new Promise((resolve) => {
        const overlay = document.getElementById('admRootPathOverlay');
        const input = document.getElementById('admRootPathInput');
        const okBtn = document.getElementById('admRootPathOk');
        const cancelBtn = document.getElementById('admRootPathCancel');
        const closeBtn = document.getElementById('admRootPathClose');
        const err = document.getElementById('admRootPathError');

        if (!overlay || !input || !okBtn || !cancelBtn) {
          // Fallback to native prompt if markup isn't available
          const v = window.prompt('Root Path', initialPath || '');
          const out = (v || '').trim();
          resolve(out ? out : null);
          return;
        }

        const cleanup = () => {
          try {
            overlay.style.display = 'none';
            overlay.setAttribute('aria-hidden', 'true');
            okBtn.onclick = null;
            cancelBtn.onclick = null;
            if (closeBtn) closeBtn.onclick = null;
            input.onkeydown = null;
          } catch (_) { }
        };

        const showError = (message) => {
          if (!err) return;
          err.style.display = 'block';
          err.innerHTML = `<div class="adm-validation-message">${escapeHtmlSafe(message)}</div>`;
        };

        const hideError = () => {
          if (!err) return;
          err.style.display = 'none';
          err.innerHTML = '';
        };

        const finish = (value) => {
          cleanup();
          resolve(value);
        };

        hideError();
        input.value = initialPath || '';
        overlay.style.display = 'flex';
        overlay.setAttribute('aria-hidden', 'false');
        try {
          input.focus();
          input.select();
        } catch (_) { }

        okBtn.onclick = () => {
          const v = String(input.value || '').trim();
          if (!v) {
            showError('Please enter a valid root path.');
            return;
          }
          finish(v);
        };

        const cancel = () => finish(null);
        cancelBtn.onclick = cancel;
        if (closeBtn) closeBtn.onclick = cancel;

        input.onkeydown = (ev) => {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            okBtn.click();
          } else if (ev.key === 'Escape') {
            ev.preventDefault();
            cancel();
          }
        };
      });
    }

    // Inject HTML and CSS once
    function ensureMarkup() {
      if (markupEnsured || document.getElementById('addDocumentModalOverlay')) {
        return;
      }

      try {
        const htmlPath = path.join(root, 'add-document.html');
        const cssPath = path.join(root, 'add-document.css');
        let html = '<div></div>';

        try {
          html = fs.readFileSync(htmlPath, 'utf8');
        } catch (e) {
          console.warn('add-document.html not found', e);
        }

        const div = document.createElement('div');
        div.innerHTML = html;
        document.body.appendChild(div.firstElementChild);

        // Inject CSS
        try {
          const css = fs.readFileSync(cssPath, 'utf8');
          const style = document.createElement('style');
          style.setAttribute('data-source', 'add-document.css');
          style.textContent = css;
          document.head.appendChild(style);
        } catch (e) {
          const hasRelative = files.some(f => !!f.webkitRelativePath);
          if (hasRelative) {
            // New folder via Upload button: clear previous selection
            resetSelectionForNewFolder();
            try {
              const treeFromPaths = buildTreeFromFilePaths(files);
              if (treeFromPaths && treeFromPaths.length) renderFolderTree(treeFromPaths);
            } catch (_) { }
          }
          console.warn('add-document.css not found', e);
        }

        markupEnsured = true;
      } catch (e) {
        console.error('Failed to ensure add-document markup', e);
      }
    }

    /**
     * Check if file extension is allowed (not in restricted list)
     */
    function isFileExtensionAllowed(filename) {
      const ext = filename.split('.').pop().toLowerCase();
      return !RESTRICTED_EXTENSIONS.includes(ext);
    }

    /**
     * Get restricted extensions as text
     */
    function getRestrictedExtensionsText() {
      return RESTRICTED_EXTENSIONS.map(ext => `.${ext}`).join(', ');
    }

    /**
     * Resolve DMS base URL (reusable helper)
     * @returns {string|null} - The DMS base URL or null if not available
     */
    function resolveDmsBase() {
      let apiBase = window.DMS_BASE;
      if (!apiBase) {
        try {
          const config = require(path.join(__dirname, '../config/apiBase'));
          apiBase = config.getDmsBase();
        } catch (e) {
          console.warn('⚠️ Unable to resolve DMS base from config/apiBase', e);
        }
      }
      if (apiBase) {
        apiBase = apiBase.replace(/\/+$/, ''); // Remove trailing slashes
      }
      return apiBase || null;
    }

    /**
     * Resolve SSO base URL (reusable helper)
     * @returns {string|null} - The SSO base URL or null if not available
     */
    function resolveSsoBase() {
      let ssoBase = (typeof window !== 'undefined' && window.SSO_BASE) ? window.SSO_BASE : null;
      if (!ssoBase) {
        try {
          const apiBase = require(path.join(__dirname, '../config/apiBase'));
          ssoBase = apiBase.getSsoBase();
        } catch (e) {
          console.warn('⚠️ Unable to resolve SSO base from config/apiBase', e);
        }
      }
      if (ssoBase) {
        ssoBase = ssoBase.replace(/\/+$/, ''); // Remove trailing slashes
      }
      return ssoBase || null;
    }

    /**
     * Fetch storage settings from API
     */
    async function fetchStorageSettings(companyId, clientId) {
      try {
        const token = localStorage.getItem('session.dmsToken');
        if (!token) {
          console.warn('⚠️ No auth token available for storage settings');
          return null;
        }

        // Get the base URL from config (should be loaded by renderer.js)
        const apiBase = resolveDmsBase();
        if (!apiBase) {
          console.error('❌ Unable to determine API base URL');
          return null;
        }

        const endpoint = `/FileStorageSetting/serverstorage/${clientId}/${companyId}`;
        const fullUrl = `${apiBase}${endpoint}`;
        void fullUrl;

        const response = await axios.get(fullUrl, {
          headers: { Authorization: token }
        });

        if (response.data) {
          storageSettings = response.data;
          return storageSettings;
        }
      } catch (err) {
        console.warn('⚠️ Failed to fetch storage settings:', err.message);
        // Use default settings if API fails
        storageSettings = {
          isServer: true,
          isCloud: false,
          isDropbox: false,
          isAzure: false
        };
      }
      return storageSettings;
    }

    /**
     * Fetch existing document names in the target folder from server (FolderSpace API)
     * Populates `currentFolderDocNames` as lowercased names for duplicate checks.
     */
    async function fetchExistingFolderDocs(folderId) {
      try {
        const token = localStorage.getItem('session.dmsToken');
        if (!token) {
          console.warn('⚠️ No auth token available for folder docs fetch');
          currentFolderDocNames = [];
          return currentFolderDocNames;
        }

        // Use global DMS base if available
        let apiBase = window.DMS_BASE;
        if (!apiBase) {
          try {
            const config = require(path.join(__dirname, '../config/apiBase'));
            apiBase = config.getDmsBase();
          } catch (e) {
            console.warn('⚠️ Unable to resolve DMS base for folder docs API', e);
          }
        }

        if (!apiBase) {
          currentFolderDocNames = [];
          return currentFolderDocNames;
        }

        const folderSpaceApi = `${apiBase}/Document/Folderspace/${folderId}`;
        const res = await axios.get(folderSpaceApi, { headers: { Authorization: token } });
        const list = res?.data?.documentList || [];
        currentFolderDocNames = Array.isArray(list) ? list.map(n => (n || '').toString().toLowerCase()) : [];
        return currentFolderDocNames;
      } catch (err) {
        console.warn('⚠️ Failed to fetch existing folder docs for duplicate check:', err.message || err);
        currentFolderDocNames = [];
        return currentFolderDocNames;
      }
    }

    /**
     * Check if user has permission to use AI-MetaTag feature
     * Calls GetUserInfo API first to get roleIds and applicationId, then checks role permissions
     * Results are cached to avoid multiple API calls per session
     * @returns {Promise<Boolean>} - true if user has AI-MetaTag permission, false otherwise
     */
    async function checkAIMetaTagPermission() {
      // Use modal-provided permission if set
      if (aiMetaTagPermission !== null) {
        aiPermissionCached = aiMetaTagPermission;
        return aiMetaTagPermission;
      }
      // Return cached result if already checked
      if (aiPermissionCached !== null) {
        return aiPermissionCached;
      }

      try {
        // Get SSO token - try multiple storage locations
        let ssoToken = localStorage.getItem('session.dmsToken');

        // If not found, try extracting from userData or use DMS token as fallback
        if (!ssoToken) {
          // Try to get from session storage or parse from URL if available
          const urlParams = new URLSearchParams(window.location.search);
          ssoToken = urlParams.get('token') || localStorage.getItem('token');
        }

        if (!ssoToken) {
          console.warn('⚠️ SSO token not found - using cached user data for permission check');
          // Fallback: try to get user info from localStorage and check permissions
          const userData = JSON.parse(localStorage.getItem('userData') || '{}');
          const userDetails = userData?.userDetails?.userDetails || userData?.userDetails?.data?.userDetails;

          if (!userDetails) {
            console.warn('⚠️ Cannot find user details for permission check');
            aiPermissionCached = false;
            return false;
          }

          // Extract from userData (already available)
          const userId = userDetails.Id || userDetails.id;
          const roleIds = userDetails.roleIdList || [];
          const applicationId = userDetails.applicationList?.[0] || 1;
          const clientId = userDetails.clientId;

          if (!userId || !roleIds.length) {
            console.warn('⚠️ Missing userId or roleIds from cached user data');
            aiPermissionCached = false;
            return false;
          }

          // Check role permission and cache result
          aiPermissionCached = await checkRolePermission(userId, roleIds, applicationId, clientId);
          return aiPermissionCached;
        }

        // STEP 1: Get user info from SSO API if needed (not folder creation)
        // (Assume SSO token is valid and user info is available)
        const userData = JSON.parse(localStorage.getItem('userData') || '{}');
        const userDetails = userData?.userDetails?.userDetails || userData?.userDetails?.data?.userDetails;

        if (!userDetails) {
          console.warn('⚠️ Cannot find user details for permission check');
          aiPermissionCached = false;
          return false;
        }

        const userId = userDetails.Id || userDetails.id;
        const roleIds = userDetails.roleIdList || [];
        const applicationId = userDetails.applicationList?.[0] || 1;
        const companyId = localStorage.getItem('session.selectedCompanyId') || userDetails.companyId || 'N/A';

        if (!userId || !roleIds.length) {
          console.warn('⚠️ Missing userId or roleIds from user info');
          aiPermissionCached = false;
          return false;
        }
        // Check and cache role permission result
        aiPermissionCached = await checkRolePermission(userId, roleIds, applicationId, companyId);
        return aiPermissionCached;
      } catch (err) {
        console.warn('⚠️ Failed to check AI-MetaTag permission:', err.message || err);
        aiPermissionCached = false; // Cache the failure
        return false; // Default to deny on error
      }
    }

    /**
     * Helper: Check role permissions for AI-MetaTag operation
     */
    async function checkRolePermission(userId, roleIds, applicationId, companyId) {
      try {
        // STEP 2: Get role permissions from permission API
        const roleIdParams = roleIds.map(rid => `roleIds=${rid}`).join('&');

        // Resolve SSO base (reuse same resolution strategy)
        const ssoBase = resolveSsoBase();
        if (!ssoBase) {
          console.warn('⚠️ SSO base URL not configured (window.SSO_BASE / config/apiBase.getSsoBase()). Cannot check role permissions.');
          return false;
        }

        const permissionUrl = `${ssoBase}/RolePermission/GetRolePermission?applicationId=${applicationId}&companyId=${companyId}&${roleIdParams}&userid=${userId}`;
        const token = localStorage.getItem('session.dmsToken');
        const permResponse = await axios.get(permissionUrl, {
          headers: { Authorization: token },
          timeout: 10000
        });

        // Check if webResponse contains "My Folders" menu with "AI-MetaTag" operation
        const permissions = permResponse?.data?.webResponse || [];
        const myFoldersMenu = permissions.find(m => m.menuName === 'My Folders');

        if (!myFoldersMenu) {
          console.warn('⚠️ "My Folders" menu not found in permissions');
          return false;
        }
        // Check if AI-MetaTag operation exists and is enabled
        const aiMetaTagOp = myFoldersMenu.operation?.find(op => op.operationName === 'AI-MetaTag');
        const hasPermission = aiMetaTagOp?.status === true;
        return hasPermission;
      } catch (err) {
        return false;
      }
    }

    /**
     * Call AI API to extract meta tags from a file
     * Permission check is done in triggerAITaggingForFiles() before this function is called
     * @param {File} file - The file to analyze
     * @returns {Promise<Array>} - Array of suggested tags [{ term, confidence }, ...]
     */
    async function fetchAIMetaTags(file) {
      const fileKey_ = fileKey(file);
      const loadingElement = document.querySelector(`[data-file-key="${fileKey_}"] .ai-tagging-status`);
      try {
        const AI_API_BASE = 'https://ai.nexaois.com:4433/related-terms';
        const userData = JSON.parse(localStorage.getItem('userData'));
        const userId = userData?.userDetails?.userDetails?.Id;

        // Update loading state
        if (loadingElement) {
          loadingElement.textContent = '⏳';
          loadingElement.title = 'Processing...';
        }

        const formData = new FormData();
        formData.append('file', file);
        formData.append('userId', userId);
        const response = await axios.post(`${AI_API_BASE}`, formData, {
          headers: { 'Content-Type': 'multipart/form-data' },
          timeout: 30000
        });

        const suggestedTags = response?.data?.related_terms || [];
        aiErrorFileKeys.delete(fileKey_);
        return suggestedTags;
      } catch (err) {
        console.warn(`⚠️ AI tagging failed for ${file.name}:`, err.message || err);

        // Handle CORS error
        if (err.code === 'ERR_NETWORK' || err.message?.includes('Network Error') ||
          (err.response === undefined && !navigator.onLine)) {
          console.warn('🔒 CORS or Network Error - AI tagging not available');
          if (loadingElement) {
            loadingElement.textContent = '🔒';
            loadingElement.title = 'AI Tagging unavailable (CORS/Network)';
          }
        }
        // Handle 400 error
        else if (err.response?.status === 400) {
          console.warn(`❌ AI API returned 400 for ${file.name}`);
          if (loadingElement) {
            loadingElement.textContent = '❌';
            loadingElement.title = 'AI Tagging failed (Bad Request)';
          }
          aiErrorFileKeys.add(fileKey_);
        }
        // Handle other errors
        else {
          if (loadingElement) {
            loadingElement.textContent = '⚠️';
            loadingElement.title = `AI Tagging failed: ${err.message || 'Unknown error'}`;
          }
          aiErrorFileKeys.add(fileKey_);
        }

        return [];
      }
    }

    /**
     * Update radio button visibility based on storage settings
     */
    function updateStorageOptions(settings) {
      if (!settings) {
        console.warn('⚠️ No storage settings available');
        return;
      }

      const storageMap = {
        'server': settings.isServer,
        'cloud': settings.isCloud,
        'azure': settings.isAzure,
        'dropbox': settings.isDropbox
      };

      const radios = document.querySelectorAll('input[name="storageType"]');
      let enabledCount = 0;
      let firstEnabledValue = null;

      radios.forEach(radio => {
        const storageType = radio.value;
        const isEnabled = storageMap[storageType] === true;

        const label = radio.closest('.adm-radio-label');
        if (label) {
          if (isEnabled) {
            // Show enabled options
            label.style.display = 'flex';
            label.style.opacity = '1';
            label.style.cursor = 'pointer';
            radio.disabled = false;
            enabledCount++;
            if (!firstEnabledValue) firstEnabledValue = storageType;
          } else {
            // Hide disabled options completely
            label.style.display = 'none';
            radio.disabled = true;
          }
        }
      });

      // Set first enabled option as selected
      if (firstEnabledValue) {
        selectedStorage = firstEnabledValue;
        document.querySelector(`input[name="storageType"][value="${firstEnabledValue}"]`).checked = true;
      }
    }

    /**
     * Get restricted extensions as text
     */
    function getRestrictedExtensionsText() {
      return RESTRICTED_EXTENSIONS.map(ext => `.${ext}`).join(', ');
    }

    /**
     * Format file size for display
     */
    function formatFileSize(bytes) {
      if (bytes === 0) return '0 B';
      const k = 1024;
      const sizes = ['B', 'KB', 'MB', 'GB'];
      const i = Math.floor(Math.log(bytes) / Math.log(k));
      return Math.round((bytes / Math.pow(k, i)) * 100) / 100 + ' ' + sizes[i];
    }

    function syncChooseDisabledState() {
      try {
        const chooseBtn = document.getElementById('admChoose');
        if (!chooseBtn) return;

        const footerWarn = document.getElementById('admFooterSpaceWarning');

        function setFooterSpaceWarningVisible(totalSelected, available, hasCalcBlocker) {
          if (!footerWarn) return;
          if (hasCalcBlocker) {
            footerWarn.style.display = 'none';
            footerWarn.innerHTML = '';
            return;
          }

          // Footer-left is reserved ONLY for the "Selected files exceed available space" banner.
          if (available > 0 && totalSelected > available) {
            const html = `<strong>⚠️ Selected files exceed available space.</strong> Selected: ${formatFileSize(totalSelected)}, Available: ${formatFileSize(available)}.`;
            if (footerWarn.innerHTML !== html) footerWarn.innerHTML = html;
            footerWarn.style.display = 'block';
          } else {
            footerWarn.style.display = 'none';
            footerWarn.innerHTML = '';
          }
        }

        const msgDiv = document.getElementById('admValidationMessages');
        const hasMsgBlocker = !!(msgDiv && (
          msgDiv.querySelector('.adm-space-warning') ||
          msgDiv.querySelector('.adm-space-reject') ||
          msgDiv.querySelector('.adm-space-calc') ||
          msgDiv.querySelector('.adm-duplicate-message')
        ));

        const hasCalcBlocker = !!(bulkScannerStatsInProgress || migrationSizeCalcInProgress);

        // Recompute space constraint directly so the button can't be re-enabled
        // just because the warning DOM was temporarily cleared/repainted.
        let totalSelected = 0;
        try {
          if (isMigrationMode() && selectedFolderTree && selectedFolderTree.length) {
            totalSelected = sumBytesFromMigrationTree(selectedFolderTree[0]).totalBytes;
          } else {
            totalSelected = (selectedFiles || []).reduce((s, f) => s + ((f && f.size) ? f.size : 0), 0);
          }
        } catch (_) {
          totalSelected = 0;
        }

        const available = Number(currentFolderSpace) || 0;
        const hasSpaceBlocker = (available <= 0) || (available > 0 && totalSelected > available);

        setFooterSpaceWarningVisible(totalSelected, available, hasCalcBlocker);

        chooseBtn.disabled = hasCalcBlocker || hasMsgBlocker || hasSpaceBlocker;
      } catch (_) { }
    }

    function isMigrationMode() {
      return uploadMode === 'folders-migration';
    }

    function sumBytesFromMigrationTree(rootNode) {
      // Best-effort total: uses node.size/fileSize/bytes if present; otherwise uses migrationSizeCache.
      // Returns { totalBytes, missingCount }.
      const out = { totalBytes: 0, missingCount: 0 };
      if (!rootNode) return out;

      const diskRootPath = migrationSelectedDiskRootPath;
      const stack = [];
      const kids = Array.isArray(rootNode.children) ? rootNode.children : [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push({ node: kids[i], relParts: [] });

      while (stack.length) {
        const { node, relParts } = stack.pop();
        if (!node) continue;

        const t = node.type;
        const isDir = t === 'folder' || t === 'directory';
        const isFile = t === 'file';

        if (isDir) {
          const nextRel = relParts.concat([node.name || '']);
          const children = Array.isArray(node.children) ? node.children : [];
          for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], relParts: nextRel });
          continue;
        }
        if (!isFile) continue;

        const sizeFromNode = Number(node && (node.size ?? node.fileSize ?? node.bytes ?? node.length));
        if (Number.isFinite(sizeFromNode) && sizeFromNode >= 0) {
          out.totalBytes += sizeFromNode;
          continue;
        }

        if (diskRootPath) {
          const fullPath = path.join(diskRootPath, ...relParts, node.name || '');
          const key = String(fullPath || '').toLowerCase();
          if (migrationSizeCache.has(key)) {
            out.totalBytes += Number(migrationSizeCache.get(key)) || 0;
          } else {
            out.missingCount++;
          }
        } else {
          out.missingCount++;
        }
      }

      return out;
    }

    async function ensureMigrationFileSizesAsync(rootNode, diskRootPath) {
      if (!rootNode || !diskRootPath) return;

      const myJobId = ++migrationSizeCalcJobId;
      migrationSizeCalcInProgress = true;
      // Reuse the existing flag so the UI shows the "calculating" message.
      bulkScannerStatsInProgress = true;
      try { checkTotalSizeAndToggleChoose(); } catch (_) { }

      try {
        const missingPaths = [];
        const stack = [];
        const kids = Array.isArray(rootNode.children) ? rootNode.children : [];
        for (let i = kids.length - 1; i >= 0; i--) stack.push({ node: kids[i], relParts: [] });

        while (stack.length) {
          const { node, relParts } = stack.pop();
          if (!node) continue;
          const t = node.type;
          const isDir = t === 'folder' || t === 'directory';
          const isFile = t === 'file';
          if (isDir) {
            const nextRel = relParts.concat([node.name || '']);
            const children = Array.isArray(node.children) ? node.children : [];
            for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], relParts: nextRel });
            continue;
          }
          if (!isFile) continue;

          const sizeFromNode = Number(node && (node.size ?? node.fileSize ?? node.bytes ?? node.length));
          if (Number.isFinite(sizeFromNode) && sizeFromNode >= 0) continue;

          const fullPath = path.join(diskRootPath, ...relParts, node.name || '');
          const key = String(fullPath || '').toLowerCase();
          if (!migrationSizeCache.has(key)) missingPaths.push(fullPath);
        }

        if (missingPaths.length === 0) return;

        const concurrency = 16;
        let cursor = 0;
        let done = 0;
        const total = missingPaths.length;

        const updateProgress = () => {
          try {
            const pct = 78 + Math.floor((done / Math.max(1, total)) * 17);
            setMigrationProgress(true, Math.min(95, Math.max(78, pct)), `Preparing migration: calculating file sizes (${done}/${total})`);
          } catch (_) { }
        };

        updateProgress();

        const workers = new Array(concurrency).fill(0).map(async () => {
          while (true) {
            if (myJobId !== migrationSizeCalcJobId) return;
            const idx = cursor++;
            if (idx >= total) return;

            const p = missingPaths[idx];
            try {
              const st = await fs.promises.stat(p);
              migrationSizeCache.set(String(p).toLowerCase(), (st && st.isFile()) ? (Number(st.size) || 0) : 0);
            } catch (_) {
              migrationSizeCache.set(String(p).toLowerCase(), 0);
            } finally {
              done++;
              if (done % 60 === 0) {
                updateProgress();
                await new Promise(r => setTimeout(r, 0));
              }
            }
          }
        });

        await Promise.all(workers);
        updateProgress();
      } finally {
        migrationSizeCalcInProgress = false;
        if (isMigrationMode()) bulkScannerStatsInProgress = false;
        try { checkTotalSizeAndToggleChoose(); } catch (_) { }
      }
    }

    async function ensureMigrationSpaceValidationReady() {
      if (!isMigrationMode()) return;
      if (!selectedFolderTree || !selectedFolderTree.length) return;

      // Ensure we know the disk root path for stat-based sizing if output.json omitted sizes.
      try {
        const payload = await loadMigrationTreeFromOutputJson();
        if (payload && payload.rootPath) migrationSelectedDiskRootPath = payload.rootPath;
      } catch (_) { }

      const defaultDiskRootPath = migrationSelectedDiskRootPath;
      let totalSelected = 0;

      for (const rootNode of selectedFolderTree) {
        if (!rootNode) continue;
        const diskRootPath = rootNode._diskRootPath || defaultDiskRootPath;
        const quick = sumBytesFromMigrationTree(rootNode);
        if (quick.missingCount > 0 && diskRootPath) {
          await ensureMigrationFileSizesAsync(rootNode, diskRootPath);
        }
        totalSelected += sumBytesFromMigrationTree(rootNode).totalBytes;
      }

      try { checkTotalSizeAndToggleChoose(); } catch (_) { }
      const available = Number(currentFolderSpace) || 0;
      if (available > 0 && totalSelected > available) {
        throw new Error(`Selected files exceed available space. Selected: ${formatFileSize(totalSelected)}, Available: ${formatFileSize(available)}.`);
      }
    }

    /**
     * Validate files
     * @returns {Object} { validFiles, rejectedFiles }
     */
    function validateFiles(files, options = {}) {
      const validFiles = [];
      const rejectedFiles = [];
      const enforceSelectionNameUniqueness =
        (uploadMode === 'files') && (options.enforceSelectionNameUniqueness !== false);

      const selectedNameSet = new Set();
      if (enforceSelectionNameUniqueness) {
        try {
          for (const f of (selectedFiles || [])) {
            if (!f) continue;
            const n = (typeof getResolvedDocumentName === 'function')
              ? getResolvedDocumentName(f)
              : (f.name || '');
            const key = (n || '').toString().trim().toLowerCase();
            if (key) selectedNameSet.add(key);
          }
        } catch (_) { }
      }

      for (const file of files) {
        const fileName = (file && file.name) ? String(file.name) : '';
        const normalizedName = fileName.trim().toLowerCase();

        if (!isFileExtensionAllowed(fileName)) {
          rejectedFiles.push({
            name: fileName,
            reason: `Restricted extension: .${fileName.split('.').pop().toLowerCase()}`
          });
          continue;
        }

        if (enforceSelectionNameUniqueness && normalizedName && selectedNameSet.has(normalizedName)) {
          rejectedFiles.push({
            name: fileName,
            reason: 'Duplicate file name already selected'
          });
          continue;
        }

        if (enforceSelectionNameUniqueness && normalizedName) {
          selectedNameSet.add(normalizedName);
        }

        validFiles.push(file);
      }

      return { validFiles, rejectedFiles };
    }

    /**
     * Check total size of selected files vs available folder space and update UI state.
     * Disables the Choose button when insufficient space.
     */
    function checkTotalSizeAndToggleChoose() {
      try {
        const chooseBtn = document.getElementById('admChoose');
        const msgDiv = document.getElementById('admValidationMessages');
        if (!chooseBtn) return;

        // Remove previous calc-specific message
        if (msgDiv) {
          const prevCalc = msgDiv.querySelector('.adm-space-calc');
          if (prevCalc) prevCalc.remove();
        }

        const totalSelected = (() => {
          if (isMigrationMode() && selectedFolderTree && selectedFolderTree.length) {
            return sumBytesFromMigrationTree(selectedFolderTree[0]).totalBytes;
          }
          return (selectedFiles || []).reduce((s, f) => s + (f.size || 0), 0);
        })();

        // Remove previous space-related message (main validation box)
        if (msgDiv) {
          const prev = msgDiv.querySelector('.adm-space-warning');
          if (prev) prev.remove();
        }

        if (currentFolderSpace <= 0) {
          // No space available
          if (chooseBtn) chooseBtn.disabled = true;
          if (msgDiv) {
            const warn = document.createElement('div');
            warn.className = 'adm-validation-message adm-space-warning';
            warn.style.color = '#b25300';
            warn.innerHTML = `<strong>⚠️ Insufficient storage.</strong> Available: ${formatFileSize(currentFolderSpace)}.`;
            msgDiv.appendChild(warn);
            msgDiv.style.display = 'block';
          }
          syncChooseDisabledState();
          return;
        }

        // When scanning very large folders, we may still be computing file sizes in the background.
        // Disable Choose until we have reliable totals.
        if (bulkScannerStatsInProgress || migrationSizeCalcInProgress) {
          chooseBtn.disabled = true;
          // if (msgDiv) {
          //   const info = document.createElement('div');
          //   info.className = 'adm-validation-message adm-space-calc';
          //   info.style.color = '#2f80ed';
          //   info.textContent = isMigrationMode()
          //     ? 'Preparing migration: calculating file sizes...'
          //     : 'Preparing large folder: calculating file sizes...';
          //   msgDiv.appendChild(info);
          //   msgDiv.style.display = 'block';
          // }
          syncChooseDisabledState();
          return;
        }

        if (totalSelected > currentFolderSpace) {
          if (chooseBtn) chooseBtn.disabled = true;
          // Do not duplicate this message in the main validation box;
          // it is rendered in the modal footer-left via syncChooseDisabledState().
          syncChooseDisabledState();
        } else {
          // Space is OK. Enable only if no other blockers (e.g., duplicates) are present.
          // If no other validation messages exist (apart from space-info), hide if empty
          if (msgDiv) {
            // Remove space warnings if present
            const prevWarn = msgDiv.querySelector('.adm-space-warning');
            if (prevWarn) prevWarn.remove();
            // If only space-info remains, keep it displayed; if no children, hide
            if (!msgDiv.querySelector('.adm-validation-message') && !msgDiv.querySelector('.adm-space-info')) {
              msgDiv.style.display = 'none';
            }
            syncChooseDisabledState();
          } else {
            chooseBtn.disabled = false;
          }
        }
      } catch (e) {
        console.warn('Failed to check total size and toggle choose', e);
      }
    }

    function clampPageIndexForTotal(total) {
      const t = Math.max(0, Number(total) || 0);
      const pageCount = Math.max(1, Math.ceil(t / FILE_TABLE_PAGE_SIZE));
      fileTablePageIndex = Math.max(0, Math.min(pageCount - 1, fileTablePageIndex));
      return pageCount;
    }

    function updatePagerUi(total) {
      try {
        const pager = document.getElementById('admFileListPager');
        const btnFirst = document.getElementById('admPagerFirst');
        const btnPrev = document.getElementById('admPagerPrev');
        const btnNext = document.getElementById('admPagerNext');
        const btnLast = document.getElementById('admPagerLast');
        const info = document.getElementById('admPagerInfo');
        if (!pager || !btnFirst || !btnPrev || !btnNext || !btnLast || !info) return;

        const t = Math.max(0, Number(total) || 0);
        const pageCount = clampPageIndexForTotal(t);
        const show = t > FILE_TABLE_PAGE_SIZE;
        pager.style.display = show ? 'flex' : 'none';

        const isFirst = fileTablePageIndex <= 0;
        const isLast = fileTablePageIndex >= pageCount - 1;
        btnFirst.disabled = !show || isFirst;
        btnPrev.disabled = !show || isFirst;
        btnNext.disabled = !show || isLast;
        btnLast.disabled = !show || isLast;

        const start = t === 0 ? 0 : (fileTablePageIndex * FILE_TABLE_PAGE_SIZE) + 1;
        const end = Math.min(t, (fileTablePageIndex + 1) * FILE_TABLE_PAGE_SIZE);
        // info.textContent = t === 0 ? '' : `Page ${fileTablePageIndex + 1}/${pageCount} · ${start}-${end} / ${t}`;
        info.textContent = t === 0 ? '' : `Page ${start}-${end} / ${t}`;
      } catch (_) { }
    }

    function wirePagerHandlersOnce() {
      try {
        const btnFirst = document.getElementById('admPagerFirst');
        const btnPrev = document.getElementById('admPagerPrev');
        const btnNext = document.getElementById('admPagerNext');
        const btnLast = document.getElementById('admPagerLast');
        if (!btnFirst || !btnPrev || !btnNext || !btnLast) return;
        if (btnFirst._admPagerBound) return;

        const gotoPage = async (pageIdx) => {
          const target = Math.max(0, Number(pageIdx) || 0);
          try {
            await ensureScannerFilesLoadedForPage(target, { showProgress: true });
          } catch (e) {
            console.warn('Paging load failed:', e);
          }
          fileTablePageIndex = target;
          try { updateFileListDisplay(selectedFiles); } catch (_) { }
        };

        btnFirst.addEventListener('click', () => { gotoPage(0); });
        btnPrev.addEventListener('click', () => { gotoPage(Math.max(0, fileTablePageIndex - 1)); });
        btnNext.addEventListener('click', () => { gotoPage(fileTablePageIndex + 1); });
        btnLast.addEventListener('click', async () => {
          const total = getEffectivePagerTotal();
          const pageCount = Math.max(1, Math.ceil(total / FILE_TABLE_PAGE_SIZE));
          await gotoPage(pageCount - 1);
        });

        btnFirst._admPagerBound = true;
      } catch (_) { }
    }

    function scrollAddDocumentModalToTopSmooth() {
      try {
        // Primary scroll container is the modal body.
        const modal = document.getElementById('addDocumentModal');
        const body = modal ? modal.querySelector('.adm-body') : null;
        const target = body || modal || document.scrollingElement;
        if (!target) return;

        if (typeof target.scrollTo === 'function') {
          target.scrollTo({ top: 0, behavior: 'smooth' });
        } else {
          target.scrollTop = 0;
        }
      } catch (_) { }
    }

    function ensureDelegatedFileTableActions(tbody) {
      if (!tbody || tbody._admDelegatedActionsBound) return;
      tbody.addEventListener('click', (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('button.adm-action-btn') : null;
        if (!btn || !tbody.contains(btn)) return;
        const idx = parseInt(btn.dataset.index || '', 10);
        if (!isFinite(idx)) return;

        if (btn.classList.contains('adm-edit-btn')) {
          scrollAddDocumentModalToTopSmooth();
          openFileInfo(idx);
          return;
        }

        if (btn.classList.contains('adm-delete-btn')) {
          selectedFiles.splice(idx, 1);
          try {
            if (scannerLazyPager && typeof scannerLazyPager.totalFiles === 'number' && scannerLazyPager.totalFiles > 0) {
              scannerLazyPager.totalFiles = Math.max(0, scannerLazyPager.totalFiles - 1);
            }
          } catch (_) { }
          // Keep page in range after delete
          clampPageIndexForTotal(getEffectivePagerTotal());
          updateFileListDisplay(selectedFiles);
          updateValidationMessages([]);
        }
      });
      tbody._admDelegatedActionsBound = true;
    }

    function computeDuplicateIndexSetAcrossSelection() {
      // Requirement: duplicate checks apply only in 'Files Only' mode.
      if (uploadMode !== 'files') return new Set();

      const existing = new Set((window.currentFolderDocs || currentFolderDocNames || []).map(n => (n || '').toString().toLowerCase()));
      const dupIdx = new Set();
      if (!selectedFiles || selectedFiles.length === 0) return dupIdx;

      // 1) Duplicates against existing folder documents
      for (let i = 0; i < selectedFiles.length; i++) {
        const f = selectedFiles[i];
        const effectiveName = f ? getResolvedDocumentName(f) : '';
        if (existing.has((effectiveName || '').toLowerCase())) dupIdx.add(i);
      }

      // 2) Duplicates within the current selection (important for rename collisions)
      const nameToIdx = new Map();
      for (let i = 0; i < selectedFiles.length; i++) {
        const f = selectedFiles[i];
        const effectiveName = f ? getResolvedDocumentName(f) : '';
        const key = (effectiveName || '').toString().trim().toLowerCase();
        if (!key) continue;
        if (!nameToIdx.has(key)) nameToIdx.set(key, []);
        nameToIdx.get(key).push(i);
      }
      for (const idxs of nameToIdx.values()) {
        if (idxs.length > 1) {
          idxs.forEach(i => dupIdx.add(i));
        }
      }

      return dupIdx;
    }

    function renderFileTablePage(files, tbody, options = {}) {
      const showFolderPathCol = !!options.showFolderPathCol;
      const commonBaseSegments = Array.isArray(options.commonBaseSegments) ? options.commonBaseSegments : [];
      const pmod = require('path');

      const total = Math.max(0, Number(options.totalOverride ?? (Array.isArray(files) ? files.length : 0)) || 0);
      const pageCount = clampPageIndexForTotal(total);
      updatePagerUi(total);

      const startIndex = fileTablePageIndex * FILE_TABLE_PAGE_SIZE;
      const endIndex = Math.min(total, startIndex + FILE_TABLE_PAGE_SIZE);

      tbody.innerHTML = '';
      const frag = document.createDocumentFragment();

      // Duplicate indicators for current page only, but choose button must respect all.
      const dupIdxSet = computeDuplicateIndexSetAcrossSelection();

      for (let index = startIndex; index < endIndex; index++) {
        const file = files[index];
        if (!file) continue;
        const tr = document.createElement('tr');
        tr.dataset.index = index;

        if (showFolderPathCol) {
          const pathTd = document.createElement('td');
          pathTd.className = 'adm-file-folder-path';
          let relDir = '';
          if (file && file.webkitRelativePath) {
            relDir = pmod.dirname(file.webkitRelativePath).replace(/^[\\\/]+/, '');
            if (relDir === '.' || relDir === '') relDir = '';
          } else if (file && file.path) {
            const fullDirParts = pmod.dirname(file.path).split(/[\\\/]+/).filter(Boolean);
            const relParts = fullDirParts.slice(commonBaseSegments.length);
            relDir = relParts.join('/');
          }
          const fullDisplay = relDir || '—';
          let truncated = fullDisplay;
          if (relDir) {
            const segs = relDir.split('/').filter(Boolean);
            if (segs.length > 2) truncated = `${segs[0]}/…/${segs[segs.length - 1]}`;
          }
          pathTd.textContent = truncated;
          pathTd.title = fullDisplay;
          tr.appendChild(pathTd);
        }

        const nameTd = document.createElement('td');
        nameTd.className = 'adm-file-name';
        nameTd.title = (file && file.name) || '';

        const dupIcon = document.createElement('span');
        dupIcon.className = 'adm-duplicate-icon';
        dupIcon.style.marginRight = '2px';
        dupIcon.style.display = dupIdxSet.has(index) ? 'inline-block' : 'none';
        dupIcon.title = 'Duplicate file name in selected folder. Rename or remove this file to proceed.';
        dupIcon.textContent = '⚠️';

        const resolvedName = file ? getResolvedDocumentName(file) : '';
        nameTd.appendChild(dupIcon);
        nameTd.appendChild(document.createTextNode(resolvedName));

        const confTd = document.createElement('td');
        confTd.className = 'adm-file-confidential';
        const badge = document.createElement('span');
        badge.className = `adm-confidential-badge ${markAllConfidential ? 'yes' : 'no'}`;
        badge.textContent = markAllConfidential ? 'Confidential' : 'Non-confidential';
        confTd.appendChild(badge);

        const tagsTd = document.createElement('td');
        tagsTd.className = 'adm-file-tags';
        tagsTd.title = 'N/A';

        const fk = file ? fileKey(file) : '';
        const aiSuggestions = (fk && aiSuggestedTagsByFile[fk]) ? aiSuggestedTagsByFile[fk] : [];
        const hasError = fk ? aiErrorFileKeys.has(fk) : false;
        const isPermissionDenied = fk ? aiPermissionDeniedFileKeys.has(fk) : false;

        if (aiSuggestions && aiSuggestions.length > 0) {
          const tagNames = aiSuggestions.map(t => t.term).join(', ');
          tagsTd.textContent = tagNames;
          tagsTd.title = `${tagNames}`;
          tagsTd.style.color = '#2f80ed';
          const aiBadge = document.createElement('span');
          aiBadge.textContent = '🤖';
          aiBadge.style.marginLeft = '6px';
          aiBadge.title = 'Auto-suggested by AI';
          tagsTd.appendChild(aiBadge);
        } else if (hasError || isPermissionDenied) {
          tagsTd.textContent = '—';
          const reason = isPermissionDenied ? 'AI-MetaTag permission not granted' : 'AI tagging unavailable for this file type';
          tagsTd.title = reason;
        } else {
          const spinner = document.createElement('span');
          spinner.style.display = 'inline-block';
          spinner.style.fontSize = '14px';
          spinner.textContent = '—';
          tagsTd.appendChild(spinner);
        }

        const descTd = document.createElement('td');
        descTd.className = 'adm-file-description';
        const fileDesc = (fk && selectedFilesMeta[fk]) ? (selectedFilesMeta[fk].description || '') : '';
        descTd.title = fileDesc || 'No description';
        descTd.textContent = fileDesc || '—';

        const actionTd = document.createElement('td');
        actionTd.className = 'adm-file-actions';

        const editBtn = document.createElement('button');
        editBtn.className = 'adm-action-btn adm-edit-btn';
        editBtn.title = 'Edit file metadata';
        editBtn.innerHTML = '✏️';
        editBtn.type = 'button';
        editBtn.dataset.index = String(index);

        const deleteBtn = document.createElement('button');
        deleteBtn.className = 'adm-action-btn adm-delete-btn';
        deleteBtn.title = 'Remove file';
        deleteBtn.innerHTML = '🗑️';
        deleteBtn.type = 'button';
        deleteBtn.dataset.index = String(index);

        actionTd.appendChild(editBtn);
        actionTd.appendChild(deleteBtn);

        tr.appendChild(nameTd);
        tr.appendChild(confTd);
        tr.appendChild(tagsTd);
        tr.appendChild(descTd);
        tr.appendChild(actionTd);

        if (dupIdxSet.has(index)) tr.classList.add('adm-duplicate-row');
        frag.appendChild(tr);
      }

      tbody.appendChild(frag);

      // Ensure Choose is disabled if any duplicates exist (across ALL pages)
      try {
        const chooseBtn = document.getElementById('admChoose');
        if (chooseBtn && dupIdxSet.size > 0) chooseBtn.disabled = true;
        else try { checkTotalSizeAndToggleChoose(); } catch (_) { }
      } catch (_) { }

      // Update validation message for duplicates (global)
      try { checkForDuplicates(); } catch (_) { }

      return pageCount;
    }

    /**
     * Update file list display with table format
     */
    function updateFileListDisplay(files) {
      const fileList = document.getElementById('admFileList');
      const tbody = document.getElementById('admFilesTableBody');
      const dropZone = document.getElementById('admDropZone');
      const folderTree = document.getElementById('admFolderTree');
      const selectMode = document.getElementById('admSelectMode');
      const thFolderPath = document.getElementById('admThFolderPath');

      if (!files.length) {
        fileList.style.display = 'none';
        // Show drop zone only if no folder tree is visible
        if (dropZone) {
          const folderVisible = folderTree && folderTree.style.display !== 'none';
          dropZone.style.display = folderVisible ? 'none' : 'block';
        }
        // Always show Selection Mode
        if (selectMode) {
          selectMode.style.display = 'block';
        }
        return;
      }

      // Ensure pager handlers are wired once markup exists.
      wirePagerHandlersOnce();

      fileList.style.display = 'block';
      ensureDelegatedFileTableActions(tbody);
      // In 'Files Only' mode, keep the drop zone visible
      if (dropZone) {
        const shouldHideDropZone = uploadMode !== 'files';
        dropZone.style.display = shouldHideDropZone ? 'none' : 'block';
      }
      // Always show Selection Mode
      if (selectMode) selectMode.style.display = 'block';

      // Toggle Folder Path column header visibility based on mode
      const showFolderPathCol = uploadMode === 'folders-with-files';
      if (thFolderPath) thFolderPath.style.display = showFolderPathCol ? 'table-cell' : 'none';

      // Reset to first page when transitioning from empty -> non-empty.
      try {
        if (fileTableLastTotal === 0 && files.length > 0) fileTablePageIndex = 0;
      } catch (_) { }

      const effectiveTotal = getEffectivePagerTotal();

      // Clamp page index against effective total (scanner total may be larger than currently loaded list).
      clampPageIndexForTotal(effectiveTotal);

      // Pre-compute a common base directory (for files without webkitRelativePath)
      let commonBaseSegments = [];
      if (showFolderPathCol) {
        const dirSegmentsList = files.map(f => {
          const fullPath = (f.webkitRelativePath && f.webkitRelativePath.replace(/^[\\\/]+/, '')) || (f.path || '');
          const withoutFile = fullPath ? (fullPath.includes('/') || fullPath.includes('\\') ? fullPath : '') : '';
          const dirPath = withoutFile ? require('path').dirname(fullPath) : '';
          const parts = (dirPath || '').toString().split(/[\\\/]+/).filter(Boolean);
          return parts;
        });
        if (dirSegmentsList.length > 0) {
          commonBaseSegments = dirSegmentsList[0].slice();
          for (let i = 1; i < dirSegmentsList.length; i++) {
            const segs = dirSegmentsList[i];
            let j = 0;
            while (j < commonBaseSegments.length && j < segs.length && commonBaseSegments[j] === segs[j]) j++;
            commonBaseSegments = commonBaseSegments.slice(0, j);
            if (commonBaseSegments.length === 0) break;
          }
        }
      }

      renderFileTablePage(files, tbody, { showFolderPathCol, commonBaseSegments, totalOverride: effectiveTotal });

      fileTableLastTotal = effectiveTotal;
    }

    function updateFileListDisplayChunked(files, els) {
      const fileList = els && els.fileList;
      const tbody = els && els.tbody;
      const dropZone = els && els.dropZone;
      const folderTree = els && els.folderTree;
      const selectMode = els && els.selectMode;
      const thFolderPath = els && els.thFolderPath;
      if (!tbody || !fileList) return;

      const token = ++fileListRenderToken;

      fileList.style.display = 'block';
      if (dropZone) {
        const shouldHideDropZone = uploadMode !== 'files';
        dropZone.style.display = shouldHideDropZone ? 'none' : 'block';
      }
      if (selectMode) selectMode.style.display = 'block';

      const showFolderPathCol = uploadMode === 'folders-with-files';
      if (thFolderPath) thFolderPath.style.display = showFolderPathCol ? 'table-cell' : 'none';

      // Compute a common base directory (for entries without webkitRelativePath)
      const pmod = require('path');
      let commonBaseSegments = [];
      if (showFolderPathCol) {
        let common = null;
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          const fullPath = (f && f.webkitRelativePath && f.webkitRelativePath.replace(/^[\\\/]+/, '')) || (f && f.path) || '';
          const dirPath = fullPath ? pmod.dirname(fullPath) : '';
          const parts = (dirPath || '').toString().split(/[\\\/]+/).filter(Boolean);
          if (common === null) {
            common = parts;
          } else {
            let j = 0;
            while (j < common.length && j < parts.length && common[j] === parts[j]) j++;
            common = common.slice(0, j);
            if (common.length === 0) break;
          }
        }
        commonBaseSegments = common || [];
      }

      // Delegated actions (avoid 2 listeners per row for 40k+ rows)
      if (!tbody._admDelegatedActionsBound) {
        tbody.addEventListener('click', (e) => {
          const btn = e.target && e.target.closest ? e.target.closest('button.adm-action-btn') : null;
          if (!btn || !tbody.contains(btn)) return;
          const idx = parseInt(btn.dataset.index || '', 10);
          if (!isFinite(idx)) return;

          if (btn.classList.contains('adm-edit-btn')) {
            scrollAddDocumentModalToTopSmooth();
            openFileInfo(idx);
            return;
          }

          if (btn.classList.contains('adm-delete-btn')) {
            selectedFiles.splice(idx, 1);
            updateFileListDisplay(selectedFiles);
            updateValidationMessages([]);
          }
        });
        tbody._admDelegatedActionsBound = true;
      }

      tbody.innerHTML = '';

      const chunkSize = 300;
      let startIndex = 0;

      const renderChunk = () => {
        if (token !== fileListRenderToken) return; // canceled
        const end = Math.min(files.length, startIndex + chunkSize);
        const frag = document.createDocumentFragment();

        for (let index = startIndex; index < end; index++) {
          const file = files[index];
          const tr = document.createElement('tr');
          tr.dataset.index = index;

          if (showFolderPathCol) {
            const pathTd = document.createElement('td');
            pathTd.className = 'adm-file-folder-path';
            let relDir = '';
            if (file && file.webkitRelativePath) {
              relDir = pmod.dirname(file.webkitRelativePath).replace(/^[\\\/]+/, '');
              if (relDir === '.' || relDir === '') relDir = '';
            } else if (file && file.path) {
              const fullDirParts = pmod.dirname(file.path).split(/[\\\/]+/).filter(Boolean);
              const relParts = fullDirParts.slice(commonBaseSegments.length);
              relDir = relParts.join('/');
            }
            const fullDisplay = relDir || '—';
            let truncated = fullDisplay;
            if (relDir) {
              const segs = relDir.split('/').filter(Boolean);
              if (segs.length > 2) truncated = `${segs[0]}/…/${segs[segs.length - 1]}`;
            }
            pathTd.textContent = truncated;
            pathTd.title = fullDisplay;
            tr.appendChild(pathTd);
          }

          const nameTd = document.createElement('td');
          nameTd.className = 'adm-file-name';
          nameTd.title = (file && file.name) || '';
          // const resolvedName = (file && selectedFilesMeta[fileKey(file)] && selectedFilesMeta[fileKey(file)].name) || (file && file.name) || '';
          // nameTd.textContent = resolvedName;

          const dupIcon = document.createElement('span');
          dupIcon.className = 'adm-duplicate-icon';
          dupIcon.style.marginRight = '2px';
          dupIcon.style.display = 'none';
          dupIcon.title = 'Duplicate file name in selected folder. Rename or remove this file to proceed.';
          dupIcon.textContent = '⚠️';
          const resolvedName = (selectedFilesMeta[fileKey(file)] && selectedFilesMeta[fileKey(file)].name) || file.name;
          nameTd.appendChild(dupIcon);
          nameTd.appendChild(document.createTextNode(resolvedName));

          const confTd = document.createElement('td');
          confTd.className = 'adm-file-confidential';
          const badge = document.createElement('span');
          badge.className = `adm-confidential-badge ${markAllConfidential ? 'yes' : 'no'}`;
          badge.textContent = markAllConfidential ? 'Confidential' : 'Non-confidential';
          confTd.appendChild(badge);

          const tagsTd = document.createElement('td');
          tagsTd.className = 'adm-file-tags';
          tagsTd.title = 'N/A';

          const fk = fileKey(file);
          const aiSuggestions = aiSuggestedTagsByFile[fk] || [];
          const hasError = aiErrorFileKeys.has(fk);
          const isPermissionDenied = aiPermissionDeniedFileKeys.has(fk);

          if (aiSuggestions.length > 0) {
            const tagNames = aiSuggestions.map(t => t.term).join(', ');
            tagsTd.textContent = tagNames;
            tagsTd.title = `${tagNames}`;
            tagsTd.style.color = '#2f80ed';
            const aiBadge = document.createElement('span');
            aiBadge.textContent = '🤖';
            aiBadge.style.marginLeft = '6px';
            aiBadge.title = 'Auto-suggested by AI';
            tagsTd.appendChild(aiBadge);
          } else if (hasError || isPermissionDenied) {
            tagsTd.textContent = '—';
            const reason = isPermissionDenied ? 'AI-MetaTag permission not granted' : 'AI tagging unavailable for this file type';
            tagsTd.title = reason;
          } else {
            const spinner = document.createElement('span');
            spinner.style.display = 'inline-block';
            spinner.style.fontSize = '14px';
            spinner.textContent = '—';
            tagsTd.appendChild(spinner);
          }

          const descTd = document.createElement('td');
          descTd.className = 'adm-file-description';
          const fileDesc = (selectedFilesMeta[fk] || {}).description || '';
          descTd.title = fileDesc || 'No description';
          descTd.textContent = fileDesc || '—';

          const actionTd = document.createElement('td');
          actionTd.className = 'adm-file-actions';

          const editBtn = document.createElement('button');
          editBtn.className = 'adm-action-btn adm-edit-btn';
          editBtn.title = 'Edit file metadata';
          editBtn.innerHTML = '✏️';
          editBtn.type = 'button';
          editBtn.dataset.index = String(index);

          const deleteBtn = document.createElement('button');
          deleteBtn.className = 'adm-action-btn adm-delete-btn';
          deleteBtn.title = 'Remove file';
          deleteBtn.innerHTML = '🗑️';
          deleteBtn.type = 'button';
          deleteBtn.dataset.index = String(index);

          actionTd.appendChild(editBtn);
          actionTd.appendChild(deleteBtn);

          tr.appendChild(nameTd);
          tr.appendChild(confTd);
          tr.appendChild(tagsTd);
          tr.appendChild(descTd);
          tr.appendChild(actionTd);
          frag.appendChild(tr);
        }

        tbody.appendChild(frag);
        startIndex = end;

        if (startIndex < files.length) {
          if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(renderChunk);
          } else {
            setTimeout(renderChunk, 0);
          }
        } else {
          // After rendering all rows, check duplicates.
          try { checkForDuplicates(); } catch (_) { }
        }
      };

      renderChunk();
    }

    /**
     * Return the effective document name for a file (metadata name override or original file name)
     */
    function getResolvedDocumentName(file) {
      return (selectedFilesMeta[fileKey(file)] && selectedFilesMeta[fileKey(file)].name) || file.name;
    }

    /**
     * Check for duplicate names against the current folder's document list and update UI accordingly.
     * Disables the Choose/Upload button when duplicates exist.
     */
    function checkForDuplicates() {
      if (uploadMode !== 'files') {
        try {
          const tbody = document.getElementById('admFilesTableBody');
          if (tbody) {
            const rows = Array.from(tbody.querySelectorAll('tr'));
            rows.forEach(row => {
              row.classList.remove('adm-duplicate-row');
              const nameCell = row.querySelector('.adm-file-name');
              const dupIcon = nameCell && nameCell.querySelector('.adm-duplicate-icon');
              if (dupIcon) dupIcon.style.display = 'none';
            });
          }
        } catch (_) { }

        try {
          const msgDiv = document.getElementById('admValidationMessages');
          if (msgDiv) {
            const existingDupMsg = msgDiv.querySelector('.adm-duplicate-message');
            if (existingDupMsg) existingDupMsg.remove();
            // If the container only had a duplicate message, allow it to hide.
            if (!msgDiv.querySelector('.adm-validation-message')) {
              msgDiv.style.display = 'none';
            }
          }
        } catch (_) { }

        // Re-evaluate upload button based on other blockers (space, stats calc, etc.)
        try { checkTotalSizeAndToggleChoose(); } catch (_) { }
        try { syncChooseDisabledState(); } catch (_) { }
        return [];
      }

      // Compute duplicates across ALL selected files (not just visible page)
      const duplicates = [];
      const dupIdxSet = computeDuplicateIndexSetAcrossSelection();
      const seenNames = new Set();
      for (let i = 0; i < (selectedFiles || []).length; i++) {
        if (!dupIdxSet.has(i)) continue;
        const file = selectedFiles[i];
        const effectiveName = file ? getResolvedDocumentName(file) : '';
        const key = (effectiveName || '').toString().trim().toLowerCase();
        if (!key || seenNames.has(key)) continue;
        seenNames.add(key);
        duplicates.push({ index: i, name: effectiveName });
      }

      // Update only currently rendered rows (page) for icons/highlight
      const tbody = document.getElementById('admFilesTableBody');
      if (tbody) {
        const rows = Array.from(tbody.querySelectorAll('tr'));
        rows.forEach(row => {
          const idx = parseInt(row.dataset.index, 10);
          const nameCell = row.querySelector('.adm-file-name');
          const dupIcon = nameCell && nameCell.querySelector('.adm-duplicate-icon');
          const isDup = dupIdxSet.has(idx);
          if (isDup) {
            if (dupIcon) dupIcon.style.display = 'inline-block';
            row.classList.add('adm-duplicate-row');
          } else {
            if (dupIcon) dupIcon.style.display = 'none';
            row.classList.remove('adm-duplicate-row');
          }
        });
      }

      // Update validation area with duplicate message if any
      const msgDiv = document.getElementById('admValidationMessages');
      if (!msgDiv) return duplicates;

      // Remove previous duplicate-specific message first
      const existingDupMsg = msgDiv.querySelector('.adm-duplicate-message');
      if (existingDupMsg) existingDupMsg.remove();

      const chooseBtn = document.getElementById('admChoose');

      if (duplicates.length > 0) {
        // Ensure validation container is visible
        msgDiv.style.display = 'block';
        const dupMsg = document.createElement('div');
        dupMsg.className = 'adm-validation-message adm-duplicate-message';
        dupMsg.style.color = '#b25300';
        dupMsg.innerHTML = `<strong>⚠️ Duplicate file name(s) detected:</strong> ${duplicates.map(d => escapeHtml(d.name)).join(', ')}. Rename or remove them to enable upload.`;
        msgDiv.insertBefore(dupMsg, msgDiv.firstChild);
        if (chooseBtn) chooseBtn.disabled = true;
      } else {
        // If no other validation messages present, hide container
        // But keep existing rejection messages if any (updateValidationMessages manages that)
        // If there are no child messages, hide it
        if (!msgDiv.querySelector('.adm-validation-message')) {
          msgDiv.style.display = 'none';
        }
        // Do not override other blockers (space checks, size calc, etc.).
        try { checkTotalSizeAndToggleChoose(); } catch (_) { }
        try { syncChooseDisabledState(); } catch (_) { }
      }

      return duplicates;
    }

    /**
     * Open file information panel for given index
     */
    function openFileInfo(index) {
      const file = selectedFiles[index];
      if (!file) return;

      currentEditingFileIndex = index;

      // Ensure markup exists
      ensureMarkup();

      const panel = document.getElementById('admFileInfo');
      const mainColumns = document.querySelector('.adm-main-columns');
      const nameInput = document.getElementById('admInfoFileName');
      const folderPath = document.getElementById('admInfoFolderPath');
      const desc = document.getElementById('admInfoDescription');
      const docTypeRadios = document.getElementsByName('admDocType');

      // Populate fields
      nameInput.value = file.name || '';
      folderPath.textContent = currentFolderName || '';
      desc.value = (selectedFilesMeta[fileKey(file)] || {}).description || '';

      // Files Only: still prefetch filesystem metadata for API payload
      try {
        if (uploadMode === 'files') {
          ensureFilesOnlyFileSystemMeta([file]);
        }
      } catch (_) { }

      // set document type
      const meta = selectedFilesMeta[fileKey(file)] || {};
      const type = meta.documentType || (markAllConfidential ? 'confidential' : 'non-confidential');
      for (const r of docTypeRadios) {
        r.checked = (r.value === type);
      }

      // Show panel and adjust columns
      panel.style.display = 'block';
      if (mainColumns) {
        mainColumns.classList.add('adm-file-info-open');
      }

      // Wire close button
      const closeBtn = document.getElementById('admFileInfoClose');
      closeBtn.onclick = () => closeFileInfo(index);

      // Wire save on input change (update metadata live)
      nameInput.oninput = (e) => {
        // store rename in metadata (doesn't change actual File object)
        selectedFilesMeta[fileKey(file)] = selectedFilesMeta[fileKey(file)] || {};
        selectedFilesMeta[fileKey(file)].name = e.target.value;
        // Update table display immediately
        const cell = document.querySelector(`#admFilesTableBody tr[data-index="${index}"] .adm-file-name`);
        if (cell) {
          // Keep the duplicate icon element (first child), replace the remaining text.
          const icon = cell.querySelector('.adm-duplicate-icon');
          // Clear all nodes, then re-add icon + text.
          cell.innerHTML = '';
          if (icon) cell.appendChild(icon);
          cell.appendChild(document.createTextNode(e.target.value || ''));
        }
        // After rename, re-run duplicate check to update UI and validation
        try { checkForDuplicates(); } catch (err) { console.warn('Duplicate check failed', err); }
      };

      desc.oninput = (e) => {
        selectedFilesMeta[fileKey(file)] = selectedFilesMeta[fileKey(file)] || {};
        selectedFilesMeta[fileKey(file)].description = e.target.value;
        // Update table display immediately
        const descCell = document.querySelector(`#admFilesTableBody tr[data-index="${index}"] .adm-file-description`);
        if (descCell) {
          descCell.textContent = e.target.value || '—';
          descCell.title = e.target.value || 'No description';
        }
      };

      for (const r of docTypeRadios) {
        r.onchange = (e) => {
          selectedFilesMeta[fileKey(file)] = selectedFilesMeta[fileKey(file)] || {};
          selectedFilesMeta[fileKey(file)].documentType = e.target.value;
          // Update badge in table
          const badgeEl = document.querySelector(`#admFilesTableBody tr[data-index="${index}"] .adm-confidential-badge`);
          if (badgeEl) {
            if (e.target.value === 'confidential') {
              badgeEl.className = 'adm-confidential-badge yes';
              badgeEl.textContent = 'Confidential';
            } else {
              badgeEl.className = 'adm-confidential-badge no';
              badgeEl.textContent = 'Non-confidential';
            }
          }
        };
      }

      // Add Tag button and tag menu setup
      setupTagMenu(index);

      // Display selected tags as chips
      displaySelectedTags(index);
    }

    /**
     * Setup tag menu for the given file index
     * Note: Cleans up old listeners to prevent stacking on modal reopen
     */
    function setupTagMenu(fileIndex) {
      const file = selectedFiles[fileIndex];
      if (!file) return;

      const fileKey_ = fileKey(file);
      const addTagBtn = document.getElementById('admAddTagBtn');
      const tagMenuOverlay = document.getElementById('admTagMenuOverlay');
      const tagMenu = document.getElementById('admTagMenu');
      const cancelBtn = document.getElementById('admTagMenuCancel');
      const submitBtn = document.getElementById('admTagMenuSubmit');
      const closeBtn = tagMenu.querySelector('.adm-close-tag-menu');
      const customTagInput = document.getElementById('admCustomTagInput');
      const addCustomTagBtn = document.getElementById('admAddCustomTagBtn');
      const tagSearchInput = document.getElementById('admTagSearchInput');

      // Initialize tag states from metadata if not already done
      if (!currentFileTagStates[fileKey_]) {
        const meta = selectedFilesMeta[fileKey_] || {};
        currentFileTagStates[fileKey_] = meta.tags ? [...meta.tags] : [];
      }

      // Remove old overlay listeners if they exist
      if (tagMenuOverlay._prevOverlayClickHandler) {
        tagMenuOverlay.removeEventListener('click', tagMenuOverlay._prevOverlayClickHandler);
      }

      // Show tag menu when Add Tag button is clicked
      addTagBtn.onclick = () => {
        // Reset custom tag input
        customTagInput.value = '';

        // Populate available tags checkboxes
        renderAvailableTags(fileKey_);

        // Show menu overlay
        tagMenuOverlay.style.display = 'flex';
        // Reset search input
        tagSearchInput.value = '';
        // Focus on Search input
        setTimeout(() => tagSearchInput.focus(), 100);
      };

      // Close menu on overlay click (outside the menu)
      const handleOverlayClick = (e) => {
        if (e.target === tagMenuOverlay) {
          tagMenuOverlay.style.display = 'none';
        }
      };
      tagMenuOverlay.addEventListener('click', handleOverlayClick);
      tagMenuOverlay._prevOverlayClickHandler = handleOverlayClick;

      // Close menu on close button
      closeBtn.onclick = () => {
        tagMenuOverlay.style.display = 'none';
      };

      // Close menu on cancel button
      cancelBtn.onclick = () => {
        tagMenuOverlay.style.display = 'none';
        // Reset current tag states (discard changes)
        const meta = selectedFilesMeta[fileKey_] || {};
        currentFileTagStates[fileKey_] = meta.tags ? [...meta.tags] : [];
      };

      // Remove old search handler if it exists
      if (tagSearchInput._prevSearchHandler) {
        tagSearchInput.removeEventListener('input', tagSearchInput._prevSearchHandler);
      }

      // Handle tag search
      const handleTagSearch = (e) => {
        const searchValue = e.target.value.toLowerCase();
        const tagCheckboxes = document.querySelectorAll('.adm-tag-checkbox');

        tagCheckboxes.forEach(checkbox => {
          const label = checkbox.querySelector('label').textContent.toLowerCase();
          checkbox.style.display = label.includes(searchValue) ? 'flex' : 'none';
        });
      };
      tagSearchInput.addEventListener('input', handleTagSearch);
      tagSearchInput._prevSearchHandler = handleTagSearch;

      // Handle custom tag addition
      // addCustomTagBtn.onclick = () => {
      //   const tagName = customTagInput.value.trim();
      //   if (!tagName) {
      //     alert('Please enter a tag name');
      //     return;
      //   }

      //   // Check if tag already exists in allAvailableTags
      //   const tagExists = allAvailableTags.some(t => t.tagName.toLowerCase() === tagName.toLowerCase());
      //   if (tagExists) {
      //     alert('This tag already exists');
      //     customTagInput.value = '';
      //     return;
      //   }

      //   // Create new custom tag
      //   const newTag = {
      //     tagName,
      //     tagId: 'custom_' + Date.now(),
      //     selected: true,
      //     removable: true
      //   };

      //   // Add to all available tags
      //   allAvailableTags.push(newTag);

      //   // Add to current selection
      //   const currentSelected = currentFileTagStates[fileKey_] || [];
      //   currentSelected.push(newTag.tagId);
      //   currentFileTagStates[fileKey_] = currentSelected;

      //   // Re-render tags list
      //   renderAvailableTags(fileKey_);

      //   // Clear input
      //   customTagInput.value = '';
      //   customTagInput.focus();
      // };

      addCustomTagBtn.onclick = () => {
        const tagName = customTagInput.value.trim();
        if (!tagName) {
          alert('Please enter a tag name');
          return;
        }

        const fileLocalTagId = 'local_' + fileKey_ + '_' + Date.now();
        const currentSelected = currentFileTagStates[fileKey_] || [];
        const localTagDefs = (selectedFilesMeta[fileKey_] && selectedFilesMeta[fileKey_]._localTags) || [];
        const alreadySelected = currentSelected.some(tid => {
          const masterTag = allAvailableTags.find(t => String(t.tagId) === String(tid));
          if (masterTag) return masterTag.tagName.toLowerCase() === tagName.toLowerCase();
          const localTag = localTagDefs.find(t => String(t.tagId) === String(tid));
          return localTag && localTag.tagName.toLowerCase() === tagName.toLowerCase();
        });

        if (alreadySelected) {
          alert('This tag is already added to this file');
          customTagInput.value = '';
          return;
        }

        selectedFilesMeta[fileKey_] = selectedFilesMeta[fileKey_] || {};
        selectedFilesMeta[fileKey_]._localTags = selectedFilesMeta[fileKey_]._localTags || [];
        selectedFilesMeta[fileKey_]._localTags.push({ tagId: fileLocalTagId, tagName: tagName });

        currentSelected.push(fileLocalTagId);
        currentFileTagStates[fileKey_] = currentSelected;
        selectedFilesMeta[fileKey_].tags = [...currentSelected];

        tagMenuOverlay.style.display = 'none';
        displaySelectedTags(fileIndex);
        updateFileTagsDisplay(fileIndex);

        // Clear input
        customTagInput.value = '';
      };

      // Remove old keypress handler if it exists
      if (customTagInput._prevKeypressHandler) {
        customTagInput.removeEventListener('keypress', customTagInput._prevKeypressHandler);
      }

      // Allow Enter key to add custom tag
      const handleKeypress = (e) => {
        if (e.key === 'Enter') {
          addCustomTagBtn.click();
        }
      };
      customTagInput.addEventListener('keypress', handleKeypress);
      customTagInput._prevKeypressHandler = handleKeypress;

      // Submit selected tags
      submitBtn.onclick = () => {
        // Store selected tags in metadata
        selectedFilesMeta[fileKey_] = selectedFilesMeta[fileKey_] || {};
        selectedFilesMeta[fileKey_].tags = [...currentFileTagStates[fileKey_]];

        // Close menu
        tagMenuOverlay.style.display = 'none';

        // Display updated chips
        displaySelectedTags(fileIndex);

        // Update table display
        updateFileTagsDisplay(fileIndex);


      };
    }

    /**
     * Render available tags with checkboxes
     */
    function renderAvailableTags(fileKey_) {
      const tagsList = document.getElementById('admAvailableTagsList');
      tagsList.innerHTML = '';

      const selectedTagIds = currentFileTagStates[fileKey_] || [];

      allAvailableTags.forEach(tag => {
        const div = document.createElement('div');
        div.className = 'adm-tag-checkbox';

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.id = `tag-${tag.tagId}`;
        checkbox.checked = selectedTagIds.includes(tag.tagId);

        const label = document.createElement('label');
        label.htmlFor = `tag-${tag.tagId}`;
        label.textContent = tag.tagName;

        div.appendChild(checkbox);
        div.appendChild(label);

        checkbox.addEventListener('change', (e) => {
          if (e.target.checked) {
            if (!selectedTagIds.includes(tag.tagId)) {
              selectedTagIds.push(tag.tagId);
            }
          } else {
            const idx = selectedTagIds.indexOf(tag.tagId);
            if (idx > -1) {
              selectedTagIds.splice(idx, 1);
            }
          }
          currentFileTagStates[fileKey_] = selectedTagIds;
        });

        tagsList.appendChild(div);
      });
    }

    /**
     * Display selected tags as chips
     */
    function displaySelectedTags(fileIndex) {
      const file = selectedFiles[fileIndex];
      if (!file) return;

      const fileKey_ = fileKey(file);
      const container = document.getElementById('admSelectedTagsContainer');
      container.innerHTML = '';

      const selectedTagIds = currentFileTagStates[fileKey_] || [];

      if (selectedTagIds.length === 0) {
        return;
      }

      // selectedTagIds.forEach(tagId => {
      //   const tag = allAvailableTags.find(t => t.tagId === tagId);
      //   if (!tag) return;
      selectedTagIds.forEach(tagId => {
        const localTagDefs = (selectedFilesMeta[fileKey_] && selectedFilesMeta[fileKey_]._localTags) || [];
        const tag = allAvailableTags.find(t => t.tagId === tagId)
          || localTagDefs.find(t => t.tagId === tagId);
        if (!tag) return;

        const chip = document.createElement('div');
        chip.className = 'adm-tag-chip';

        const tagName = document.createElement('span');
        tagName.textContent = tag.tagName;

        const removeBtn = document.createElement('button');
        removeBtn.className = 'adm-tag-chip-remove';
        removeBtn.type = 'button';
        removeBtn.textContent = '✕';
        removeBtn.title = 'Remove tag';

        removeBtn.onclick = () => {
          const idx = selectedTagIds.indexOf(tagId);
          if (idx > -1) {
            selectedTagIds.splice(idx, 1);
          }
          currentFileTagStates[fileKey_] = selectedTagIds;

          // Update display
          displaySelectedTags(fileIndex);

          // Update metadata
          selectedFilesMeta[fileKey_] = selectedFilesMeta[fileKey_] || {};
          selectedFilesMeta[fileKey_].tags = [...selectedTagIds];
        };

        chip.appendChild(tagName);
        chip.appendChild(removeBtn);
        container.appendChild(chip);
      });
    }

    /**
     * Update file tags display in table
     */
    function updateFileTagsDisplay(fileIndex) {
      const file = selectedFiles[fileIndex];
      if (!file) return;

      const fileKey_ = fileKey(file);
      const selectedTagIds = currentFileTagStates[fileKey_] || [];

      if (selectedTagIds.length === 0) {
        const tagCell = document.querySelector(`#admFilesTableBody tr[data-index="${fileIndex}"] .adm-file-tags`);
        if (tagCell) {
          tagCell.textContent = 'N/A';
          tagCell.title = 'N/A';
        }
        return;
      }

      // const tagNames = selectedTagIds
      //   .map(tagId => allAvailableTags.find(t => t.tagId === tagId)?.tagName)
      //   .filter(Boolean)
      //   .join(', ');

      // const tagCell = document.querySelector(`#admFilesTableBody tr[data-index="${fileIndex}"] .adm-file-tags`);

      const _localTagDefsForDisplay = (selectedFilesMeta[fileKey_] && selectedFilesMeta[fileKey_]._localTags) || [];
      const tagNames = selectedTagIds
        .map(tagId => {
          const master = allAvailableTags.find(t => t.tagId === tagId);
          if (master) return master.tagName;
          const local = _localTagDefsForDisplay.find(t => t.tagId === tagId);
          return local ? local.tagName : null;
        })
        .filter(Boolean)
        .join(', ');

      const tagCell = document.querySelector(`#admFilesTableBody tr[data-index="${fileIndex}"] .adm-file-tags`);
      if (tagCell) {
        tagCell.textContent = tagNames;
        tagCell.title = tagNames;
      }
    }

    function fileKey(file) {
      if (!file) return '';
      const instanceId = (file && file.__admInstanceId) ? String(file.__admInstanceId) : '';
      const name = (file && file.name) ? String(file.name) : '';
      const size = (file && typeof file.size === 'number') ? String(file.size) : '0';
      const rel = (file && file.webkitRelativePath) ? String(file.webkitRelativePath) : '';
      const p = (file && typeof file.path === 'string') ? String(file.path) : '';
      const extra = rel || p;
      const stable = extra ? `${name}::${size}::${extra}` : `${name}::${size}`;
      return instanceId ? `${instanceId}::${stable}` : stable;
    }

    // ---------------------------------------------------------------------
    // Files Only: local file properties (Created Date + Author/Owner)
    // ---------------------------------------------------------------------
    const FILES_ONLY_FS_META_CONCURRENCY = 2;
    let filesOnlyFsMetaQueue = [];
    let filesOnlyFsMetaInFlight = 0;

    function escapePowerShellSingleQuotedLiteral(value) {
      return String(value || '').replace(/'/g, "''");
    }

    function formatDateTimeForDisplay(value) {
      try {
        if (!value) return '—';
        const d = (value instanceof Date) ? value : new Date(value);
        if (isNaN(d.getTime())) return '—';
        return d.toLocaleString();
      } catch (_) {
        return '—';
      }
    }

    function normalizeWindowsOwnerDisplayName(owner) {
      try {
        const raw = String(owner || '').trim();
        if (!raw) return null;
        // Common formats:
        // - DOMAIN\User
        // - COMPUTER\User
        // - AzureAD\User
        // - User@domain.com
        // - S-1-5-...
        const backslashParts = raw.split('\\').filter(Boolean);
        const candidate = backslashParts.length ? backslashParts[backslashParts.length - 1] : raw;
        return candidate.trim() || null;
      } catch (_) {
        return null;
      }
    }

    function getWindowsFileOwner(filePath, options = {}) {
      return new Promise((resolve) => {
        try {
          if (!filePath || process.platform !== 'win32') return resolve(null);
          const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : 4500;
          const lit = escapePowerShellSingleQuotedLiteral(filePath);
          const cmd = `(Get-Acl -LiteralPath '${lit}').Owner`;

          const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd], {
            windowsHide: true
          });

          let out = '';
          child.stdout.on('data', (d) => { out += d.toString(); });
          child.stderr.on('data', () => { /* ignore */ });

          const timer = setTimeout(() => {
            try { child.kill(); } catch (_) { }
            resolve(null);
          }, timeoutMs);

          child.on('error', () => {
            clearTimeout(timer);
            resolve(null);
          });

          child.on('close', () => {
            clearTimeout(timer);
            const owner = String(out || '').trim();
            resolve(normalizeWindowsOwnerDisplayName(owner) || null);
          });
        } catch (_) {
          resolve(null);
        }
      });
    }

    function getWindowsFileAuthorFromProperties(filePath, options = {}) {
      return new Promise((resolve) => {
        try {
          if (!filePath || process.platform !== 'win32') return resolve(null);
          const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : 6000;
          const lit = escapePowerShellSingleQuotedLiteral(filePath);

          // Use Windows Property System via Shell COM to read the file's "Author" field.
          // This is different from NTFS Owner and is often present for Office docs, PDFs, etc.
          const cmd = `
            $ErrorActionPreference = 'SilentlyContinue';
            $p = '${lit}';
            $dir = [System.IO.Path]::GetDirectoryName($p);
            $name = [System.IO.Path]::GetFileName($p);
            $sh = New-Object -ComObject Shell.Application;
            $folder = $sh.NameSpace($dir);
            if ($folder -eq $null) { return }
            $item = $folder.ParseName($name);
            if ($item -eq $null) { return }
            $a = $item.ExtendedProperty('System.Author');
            if ($a -is [System.Array]) { $a -join '; ' } else { $a }
          `.replace(/\r?\n/g, ' ');

          const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd], {
            windowsHide: true
          });

          let out = '';
          child.stdout.on('data', (d) => { out += d.toString(); });
          child.stderr.on('data', () => { /* ignore */ });

          const timer = setTimeout(() => {
            try { child.kill(); } catch (_) { }
            resolve(null);
          }, timeoutMs);

          child.on('error', () => {
            clearTimeout(timer);
            resolve(null);
          });

          child.on('close', () => {
            clearTimeout(timer);
            const author = String(out || '').trim();
            resolve(author ? author : null);
          });
        } catch (_) {
          resolve(null);
        }
      });
    }

    function isMsOfficeDocumentFileName(fileNameOrPath) {
      try {
        const s = String(fileNameOrPath || '').trim();
        if (!s) return false;
        const ext = path.extname(s).replace('.', '').toLowerCase();
        if (!ext) return false;
        // Word
        if (['doc', 'docx', 'docm', 'dot', 'dotx', 'dotm'].includes(ext)) return true;
        // Excel
        if (['xls', 'xlsx', 'xlsm', 'xlsb', 'xlt', 'xltx', 'xltm'].includes(ext)) return true;
        // PowerPoint
        if (['ppt', 'pptx', 'pptm', 'pot', 'potx', 'potm'].includes(ext)) return true;
        return false;
      } catch (_) {
        return false;
      }
    }

    function parseDateFromPowerShellOutput(value) {
      try {
        const s = String(value || '').trim();
        if (!s) return null;

        const d = new Date(s);
        if (isNaN(d.getTime())) return null;

        return new Date(Date.UTC(
          d.getFullYear(),
          d.getMonth(),
          d.getDate(),
          d.getHours(),
          d.getMinutes(),
          d.getSeconds(),
          d.getMilliseconds()
        ));
      } catch (_) {
        return null;
      }
    }

    function getWindowsFileContentCreatedDateFromProperties(filePath, options = {}) {
      return new Promise((resolve) => {
        try {
          if (!filePath || process.platform !== 'win32') return resolve(null);
          const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : 6500;
          const lit = escapePowerShellSingleQuotedLiteral(filePath);

          // Windows Explorer "Details" field "Content created" typically maps to System.Document.DateCreated.
          // We try a small set of likely property keys and emit an ISO-8601 string when possible.
          const cmd = `
            $ErrorActionPreference = 'SilentlyContinue';
            $p = '${lit}';
            $dir = [System.IO.Path]::GetDirectoryName($p);
            $name = [System.IO.Path]::GetFileName($p);
            $sh = New-Object -ComObject Shell.Application;
            $folder = $sh.NameSpace($dir);
            if ($folder -eq $null) { return }
            $item = $folder.ParseName($name);
            if ($item -eq $null) { return }
            $keys = @('System.Document.DateCreated','System.Document.DateSaved','System.DateCreated');
            foreach ($k in $keys) {
              $v = $item.ExtendedProperty($k);
              if ($v -ne $null -and [string]$v -ne '') {
                try {
                  $d = [DateTime]$v;
                  $d.ToUniversalTime().ToString('o');
                } catch {
                  [string]$v;
                }
                break;
              }
            }
          `.replace(/\r?\n/g, ' ');

          const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd], {
            windowsHide: true
          });

          let out = '';
          child.stdout.on('data', (d) => { out += d.toString(); });
          child.stderr.on('data', () => { /* ignore */ });

          const timer = setTimeout(() => {
            try { child.kill(); } catch (_) { }
            resolve(null);
          }, timeoutMs);

          child.on('error', () => {
            clearTimeout(timer);
            resolve(null);
          });

          child.on('close', () => {
            clearTimeout(timer);
            const s = String(out || '').trim();
            resolve(s ? s : null);
          });
        } catch (_) {
          resolve(null);
        }
      });
    }

    async function getPreferredCreatedDateForFilesOnly(filePath) {
      try {
        if (!filePath) return null;

        // MS Office docs: prefer "Content created" (document metadata), fallback to filesystem created.
        if (isMsOfficeDocumentFileName(filePath)) {
          const contentCreatedRaw = await getWindowsFileContentCreatedDateFromProperties(filePath);
          const parsed = parseDateFromPowerShellOutput(contentCreatedRaw);
          if (parsed) return parsed;
        }

        // Default: filesystem created (General -> Created)
        return await getFileCreatedDateFromDisk(filePath);
      } catch (_) {
        return await getFileCreatedDateFromDisk(filePath);
      }
    }

    async function getFileCreatedDateFromDisk(filePath) {
      try {
        if (!filePath) return null;
        const st = await fs.promises.stat(filePath);
        return st && st.birthtime ? st.birthtime : null;
      } catch (_) {
        return null;
      }
    }

    function drainFilesOnlyFsMetaQueue() {
      if (uploadMode !== 'files') return;
      while (filesOnlyFsMetaInFlight < FILES_ONLY_FS_META_CONCURRENCY && filesOnlyFsMetaQueue.length > 0) {
        const file = filesOnlyFsMetaQueue.shift();
        filesOnlyFsMetaInFlight++;

        (async () => {
          const key = fileKey(file);
          selectedFilesMeta[key] = selectedFilesMeta[key] || {};

          const filePath = (file && typeof file.path === 'string') ? file.path : null;
          if (!filePath) {
            selectedFilesMeta[key].fsMetaLoading = false;
            selectedFilesMeta[key].fsMetaDone = true;
            return;
          }

          const created = await getPreferredCreatedDateForFilesOnly(filePath);
          if (created) {
            selectedFilesMeta[key].fsCreatedAt = created.toISOString();
          }

          const authorProp = await getWindowsFileAuthorFromProperties(filePath);
          if (authorProp) {
            selectedFilesMeta[key].fsAuthorName = authorProp;
          }

          const owner = await getWindowsFileOwner(filePath);
          if (owner) {
            selectedFilesMeta[key].fsOwner = owner;
          }

          selectedFilesMeta[key].fsMetaDone = true;
          selectedFilesMeta[key].fsMetaLoading = false;
        })()
          .catch(() => {
            try {
              const key = fileKey(file);
              selectedFilesMeta[key] = selectedFilesMeta[key] || {};
              selectedFilesMeta[key].fsMetaDone = true;
              selectedFilesMeta[key].fsMetaLoading = false;
            } catch (_) { }
          })
          .finally(() => {
            filesOnlyFsMetaInFlight--;
            drainFilesOnlyFsMetaQueue();
          });
      }
    }

    function ensureFilesOnlyFileSystemMeta(files) {
      try {
        if (uploadMode !== 'files') return;
        if (!Array.isArray(files) || files.length === 0) return;

        for (const file of files) {
          const key = fileKey(file);
          selectedFilesMeta[key] = selectedFilesMeta[key] || {};

          if (selectedFilesMeta[key].fsMetaDone || selectedFilesMeta[key].fsMetaLoading) continue;
          selectedFilesMeta[key].fsMetaLoading = true;
          filesOnlyFsMetaQueue.push(file);
        }

        drainFilesOnlyFsMetaQueue();
      } catch (_) { }
    }

    function closeFileInfo(index) {
      const panel = document.getElementById('admFileInfo');
      const mainColumns = document.querySelector('.adm-main-columns');
      if (!panel) return;
      panel.style.display = 'none';
      if (mainColumns) {
        mainColumns.classList.remove('adm-file-info-open');
      }
      try {
        if (currentEditingFileIndex === index) currentEditingFileIndex = null;
      } catch (_) { }
      // optional: reflect any metadata changes already applied live
    }

    /**
     * Display validation messages
     */
    function updateValidationMessages(rejectedFiles) {
      const msgDiv = document.getElementById('admValidationMessages');

      if (!msgDiv) return;

      // Remove previous rejection block (but keep space/duplicate/calc warnings)
      try {
        const prev = msgDiv.querySelector('.adm-rejection-block');
        if (prev) prev.remove();
      } catch (_) { }

      // Remove previous space-reject markers
      try {
        const prevSpaceRejects = Array.from(msgDiv.querySelectorAll('.adm-space-reject'));
        prevSpaceRejects.forEach(n => n.remove());
      } catch (_) { }

      if (!rejectedFiles.length) {
        // Hide only if no other messages exist
        if (!msgDiv.querySelector('.adm-validation-message')) {
          msgDiv.style.display = 'none';
        }
        syncChooseDisabledState();
        return;
      }

      msgDiv.style.display = 'block';

      const block = document.createElement('div');
      block.className = 'adm-rejection-block';

      const header = document.createElement('div');
      header.className = 'adm-validation-message';
      header.innerHTML = '<strong>⚠️ The following files were rejected:</strong>';
      block.appendChild(header);

      rejectedFiles.forEach(file => {
        const msg = document.createElement('div');
        msg.className = 'adm-validation-message';
        msg.textContent = `• ${file.name} (${file.reason})`;

        // If a rejection reason indicates space issues, treat it as a blocker.
        const reason = (file && file.reason) ? String(file.reason) : '';
        if (/exceed\s+available\s+(folder\s+)?space/i.test(reason) || /insufficient\s+(folder\s+)?space/i.test(reason)) {
          msg.classList.add('adm-space-reject');
          msg.style.color = '#b25300';
        }

        block.appendChild(msg);
      });

      const info = document.createElement('div');
      info.className = 'adm-validation-message';
      info.textContent = `Restricted extensions: ${getRestrictedExtensionsText()}`;
      block.appendChild(info);

      msgDiv.appendChild(block);
      syncChooseDisabledState();
    }

    /**
     * Open the modal
     */
    function openAddDocumentModal(folder, folderSpace, oisSyncPermission) {
      oisSyncPermission = oisSyncPermission || {};
      const foldersOnlyAllowed = !!oisSyncPermission.foldersOnly;
      const foldersWithFilesAllowed = !!oisSyncPermission.foldersWithFiles;
      const migrationAllowed = !!oisSyncPermission.folderMigration;
      // Set AI meta tag permission from permission object if present
      if (typeof oisSyncPermission.aiMetaTag === 'boolean') {
        aiMetaTagPermission = oisSyncPermission.aiMetaTag;
        aiPermissionCached = aiMetaTagPermission;
      } else {
        aiMetaTagPermission = null;
        aiPermissionCached = null;
      }
      // Prevent opening modal while upload is in progress
      if (uploadInProgress) {
        return;
      }

      ensureMarkup();
      try { clearUploadFailuresState(); } catch (_) { }
      const overlay = document.getElementById('addDocumentModalOverlay');
      if (!overlay) return;
      try {
        const selectMode = document.getElementById('admSelectMode');
        if (selectMode) {
          // Folders Only
          const radioFoldersOnly = selectMode.querySelector('input[name="admUploadMode"][value="folders"]');
          const labelFoldersOnly = radioFoldersOnly ? radioFoldersOnly.closest('label') : null;
          if (radioFoldersOnly && labelFoldersOnly) {
            if (foldersOnlyAllowed) {
              labelFoldersOnly.style.display = '';
              radioFoldersOnly.disabled = false;
            } else {
              labelFoldersOnly.style.display = 'none';
              radioFoldersOnly.disabled = true;
            }
          }
          // Folders With Files
          const radioFoldersWithFiles = selectMode.querySelector('input[name="admUploadMode"][value="folders-with-files"]');
          const labelFoldersWithFiles = radioFoldersWithFiles ? radioFoldersWithFiles.closest('label') : null;
          if (radioFoldersWithFiles && labelFoldersWithFiles) {
            if (foldersWithFilesAllowed) {
              labelFoldersWithFiles.style.display = '';
              radioFoldersWithFiles.disabled = false;
            } else {
              labelFoldersWithFiles.style.display = 'none';
              radioFoldersWithFiles.disabled = true;
            }
          }
          // Folders Migration
          const radioMigration = selectMode.querySelector('input[name="admUploadMode"][value="folders-migration"]');
          const labelMigration = radioMigration ? radioMigration.closest('label') : null;
          if (radioMigration && labelMigration) {
            if (migrationAllowed) {
              labelMigration.style.display = '';
              radioMigration.disabled = false;
            } else {
              labelMigration.style.display = 'none';
              radioMigration.disabled = true;
            }
          }
          // Files Only (always show and enable)
          const radioFiles = selectMode.querySelector('input[name="admUploadMode"][value="files"]');
          const labelFiles = radioFiles ? radioFiles.closest('label') : null;
          if (labelFiles && radioFiles) {
            labelFiles.style.display = '';
            radioFiles.disabled = false;
          }
          // Always show the selection mode
          selectMode.style.display = 'block';
        }
      } catch (_) { }

      // Reset folder tree preview each time modal opens
      try {
        const treeSection = document.getElementById('admFolderTree');
        const treeContainer = document.getElementById('admFolderTreeContainer');
        if (treeSection) treeSection.style.display = 'none';
        if (treeContainer) treeContainer.innerHTML = '';
      } catch (_) { }

      // Store current folder object globally for access throughout the file
      currentFolder = folder;
      // Store current folder name for display in table
      currentFolderName = folder && (folder.name || folder.categoryName) || 'Select a folder';

      // Restore Migration failures for this same folderId (if any)
      // If pending failures exist, default the Selection Mode to Migration so the grid is visible.
      let shouldDefaultToMigration = false;
      try {
        const fid = folder && folder.id ? String(folder.id) : '';
        if (fid) {
          // TEMPORARY: Disable restore-on-open for Migration failures grid.
          // This prevents the Migration Failures table from being restored/shown
          // automatically when reopening the modal for the same folder.
          // const restored = maybeRestoreMigrationFailuresForFolder(fid);
          // shouldDefaultToMigration = !!restored && (migrationAllowed === true);
          shouldDefaultToMigration = false;
        }
      } catch (_) { }

      // Set default upload mode: normally 'files', but if we have pending Migration failures for this folder, switch to 'folders-migration'.
      try {
        const desired = shouldDefaultToMigration ? 'folders-migration' : 'files';
        const radios = document.querySelectorAll('input[name="admUploadMode"]');
        radios.forEach(radio => {
          radio.checked = (radio.value === desired);
        });
        uploadMode = desired;
      } catch (_) { }

      // Accept folder space (in bytes) passed from renderer; fallback to 0
      currentFolderSpace = Number(folderSpace) || 0;

      // Only show space info when insufficient - don't show when space is available
      try {
        const msgDiv = document.getElementById('admValidationMessages');
        if (msgDiv) {
          let spaceInfo = msgDiv.querySelector('.adm-space-info');

          if (currentFolderSpace <= 0) {
            // Show space info only when insufficient
            if (!spaceInfo) {
              spaceInfo = document.createElement('div');
              spaceInfo.className = 'adm-validation-message adm-space-info';
              msgDiv.insertBefore(spaceInfo, msgDiv.firstChild);
            }
            spaceInfo.textContent = `Available folder space: ${formatFileSize(currentFolderSpace)}`;
            msgDiv.style.display = 'block';
          } else {
            // Hide space info when sufficient space
            if (spaceInfo) {
              spaceInfo.remove();
            }
          }
        }
      } catch (e) {
        // ignore
      }

      // Capture current folder document names for duplicate checks. Prefer live server list (FolderSpace API),
      // fallback to explorer-provided `window.currentFolderDocs` or folder.documentList.
      (async () => {
        // Try getting from server first
        if (folder && folder.id) {
          await fetchExistingFolderDocs(folder.id);
        }

        // If still empty, fall back to global variable set by explorer
        if ((!currentFolderDocNames || currentFolderDocNames.length === 0) && window.currentFolderDocs && Array.isArray(window.currentFolderDocs)) {
          currentFolderDocNames = window.currentFolderDocs.slice();
        }

        // Final fallback: use folder.documentList if present
        if ((!currentFolderDocNames || currentFolderDocNames.length === 0) && folder && folder.documentList && Array.isArray(folder.documentList)) {
          currentFolderDocNames = folder.documentList.slice();
        }

        // Ensure normalized lowercased array
        currentFolderDocNames = (currentFolderDocNames || []).map(n => (n || '').toString().toLowerCase());

        // Run duplicate check after we have the list
        try { checkForDuplicates(); } catch (e) { /* ignore */ }
      })();

      // Update breadcrumb
      const breadcrumb = document.getElementById('admBreadcrumb');

      if (breadcrumb) {
        const raw = (window.buildBreadcrumbs ? window.buildBreadcrumbs(folder) : currentFolderName) || 'Select a folder';
        const parts = String(raw).split('›').map(s => s.trim()).filter(Boolean);
        if (parts.length > 1) {
          const safeHead = parts.slice(0, -1).map(p => escapeHtml(p)).join(' <span class="adm-breadcrumb-sep">›</span> ');
          const safeLast = escapeHtml(parts[parts.length - 1]);
          breadcrumb.innerHTML = `${safeHead} <span class="adm-breadcrumb-sep">›</span> <span class="adm-breadcrumb-current">${safeLast}</span>`;
        } else {
          breadcrumb.innerHTML = `<span class="adm-breadcrumb-current">${escapeHtml(parts[0] || 'Select a folder')}</span>`;
        }
      }

      // Reset state on first open only - DON'T clear on reopening
      // Only reset if no files are currently selected (first open scenario)
      if (selectedFiles.length === 0) {
        selectedStorage = 'server'; // Reset to default only on first open
      }

      // Run duplicate check right away (in case files are already present)
      try { checkForDuplicates(); } catch (e) { /* ignore */ }

      uploadInProgress = false; // Reset upload flag when opening modal
      updateFileListDisplay(selectedFiles); // Display any previously selected files
      updateValidationMessages([]);

      // Show overlay
      overlay.style.display = 'flex';

      // Fetch storage settings and update radio buttons
      (async () => {
        try {
          const userData = JSON.parse(localStorage.getItem('userData') || '{}');
          const companyId = localStorage.getItem('session.selectedCompanyId') || 'N/A';
          const clientId = userData?.userDetails?.ClientId || userData?.clientId || 'CL000001';

          await fetchStorageSettings(companyId, clientId);
          await fetchAndStoreFolderPath(folder.id, companyId, clientId);
          updateStorageOptions(storageSettings);
        } catch (err) {
          console.warn('⚠️ Failed to load storage settings:', err);
          // Continue with default settings
          storageSettings = {
            isServer: true,
            isCloud: false,
            isDropbox: false,
            isAzure: false
          };
          updateStorageOptions(storageSettings);
        }
      })();

      // Setup event handlers
      setupDropZoneHandlers();
      setupButtonHandlers(folder);
      setupStorageRadioHandlers();
      setupUploadModeHandlers();
      setupConfidentialCheckbox();
      setupShowStructureCheckbox();
      // Ensure choose button and space validations reflect current state
      try { checkTotalSizeAndToggleChoose(); } catch (e) { /* ignore */ }
    }

    /**
     * Setup Upload Mode radios
     */
    function setupUploadModeHandlers() {
      const radios = document.querySelectorAll('input[name="admUploadMode"]');
      if (!radios.length) return;
      // Initialize current state from checked radio
      const checked = Array.from(radios).find(r => r.checked);
      uploadMode = checked ? checked.value : 'folders-with-files';
      applyUploadModeUi();

      radios.forEach(r => {
        r.addEventListener('change', (e) => {
          if (!e.target.checked) return;
          uploadMode = e.target.value;
          // When changing selection mode, reset any previously selected files/tree
          // to avoid mismatched UI/state across modes.
          if ((selectedFiles || []).length > 0 || document.getElementById('admFolderTree')?.style.display !== 'none') {
            resetSelectionForNewFolder();
          }

          const treeSection = document.getElementById('admFolderTree');
          const treeContainer = document.getElementById('admFolderTreeContainer');
          if (treeSection) treeSection.style.display = 'none';
          if (treeContainer) treeContainer.innerHTML = '';
          const dropZone = document.getElementById('admDropZone');
          if (dropZone) dropZone.style.display = 'block';

          var menuIds = ['admFolderSettingsMenu', 'admGlobalFolderSettingsMenu'];
          menuIds.forEach(function (id) {
            var menu = document.getElementById(id);
            if (menu) {
              // Hide menu if open
              if (menu.style.display !== 'none') {
                menu.style.display = 'none';
              }
              // Reset checkboxes and input if present
              var encChk = menu.querySelector('#admMenuEncryptionChk');
              if (encChk) {
                encChk.checked = true;
                encChk.indeterminate = false;
              }
              var pathChk = menu.querySelector('#admMenuFolderPathChk');
              if (pathChk) {
                pathChk.checked = false;
                pathChk.indeterminate = false;
              }
              var pathInput = menu.querySelector('#admMenuFolderPathInput');
              if (pathInput) {
                pathInput.value = '';
              }
              var inputWrap = menu.querySelector('#admMenuFolderPathInputWrap');
              if (inputWrap) {
                inputWrap.style.display = 'none';
              }
              var pathError = menu.querySelector('#admMenuFolderPathError');
              if (pathError) {
                pathError.style.display = 'none';
              }
            }
          });

          applyUploadModeUi();
          // Re-render file list so Folder Path column visibility and values update
          try { updateFileListDisplay(selectedFiles); } catch (_) { }
          // Migration mode
          if (uploadMode === 'folders-migration') {
            try {
              resetSelectionForNewFolder();
              const treeSection = document.getElementById('admFolderTree');
              const treeContainer = document.getElementById('admFolderTreeContainer');
              if (treeSection) treeSection.style.display = 'none';
              if (treeContainer) treeContainer.innerHTML = '';
              const dropZone = document.getElementById('admDropZone');
              if (dropZone) dropZone.style.display = 'block';
            } catch (_) { }
          }
        });
      });
    }

    function applyUploadModeUi() {
      // In folders mode, hide the file list if empty
      const fileList = document.getElementById('admFileList');
      // Keep Folder Configuration available for all folder-based modes (including Migration)
      if (isFoldersOnlyMode(uploadMode)) {
        if (fileList) fileList.style.display = 'none';
      } else {
        // Show/hide based on selected files handled in updateFileListDisplay
        if ((selectedFiles || []).length > 0) {
          if (fileList) fileList.style.display = 'block';
        }
      }

      // Migration failures grid should only show in Migration mode.
      // If switching back into Migration, attempt to restore failures for this folderId.
      if (uploadMode !== 'folders-migration') {
        hideMigrationFailuresGrid();
        setMigrationFailuresHeaderCount(0);
      } else {
        // TEMPORARY: Disable restore-on-switch for Migration failures grid.
        // If you want to restore failures again later, uncomment the block below.
        // try {
        //   if ((!migrationFailuresState.items || migrationFailuresState.items.length === 0) && currentFolder && currentFolder.id) {
        //     maybeRestoreMigrationFailuresForFolder(currentFolder.id);
        //   }
        // } catch (_) { }
        renderMigrationFailuresGrid(migrationFailuresState.items);
      }
    }

    /**
     * Setup confidential checkbox handler
     */
    function setupConfidentialCheckbox() {
      const checkbox = document.getElementById('admMarkAllConfidential');
      if (!checkbox) return;

      checkbox.addEventListener('change', (e) => {
        markAllConfidential = e.target.checked;
        // Update table display
        updateFileListDisplay(selectedFiles);
      });
    }

    /**
    * Setup "Show Structure" checkbox – controls whether the folder tree is rendered.
    * Default is unchecked (off) to skip the expensive DOM build for large scans.
    */
    function setupShowStructureCheckbox() {
      const chk = document.getElementById('admShowStructureChk');
      if (!chk) return;
      chk.checked = showStructureTree;
      chk.addEventListener('change', (e) => {
        handleShowStructureChange(e.target.checked);
      });
    }
    /**
     * Setup drag-drop zone handlers
     * Note: Cleans up old handlers before adding new ones to prevent duplicates on modal reopen
     */
    function setupDropZoneHandlers() {
      const dropZone = document.getElementById('admDropZone');
      if (!dropZone) return;

      // Store handlers on dropZone object so we can remove them later
      function preventDefaults(e) {
        e.preventDefault();
        e.stopPropagation();
      }

      // Handler for dragenter/dragover - add drag-over class
      const handleDragEnter = () => {
        dropZone.classList.add('drag-over');
      };

      // Handler for dragleave/drop - remove drag-over class
      const handleDragLeave = () => {
        dropZone.classList.remove('drag-over');
      };

      // Handler for drop event (supports files and folders)
      const handleDrop = async (e) => {
        const dt = e.dataTransfer;

        // FILES ONLY MODE: On Windows/Electron, relying on the DataTransferItem entry traversal
        // (webkitGetAsEntry) can sometimes collapse multi-file drops into a single file.
        // Prefer the plain file list and augment with DataTransferItem.getAsFile() when present.
        if (uploadMode === 'files') {
          try {
            const dropped = [];
            const seen = new Set();

            const pushFile = (f) => {
              if (!f) return;
              const p = (f && typeof f.path === 'string' && f.path) ? String(f.path) : '';
              const n = (f && f.name) ? String(f.name) : '';
              const key = `${(p || n).toLowerCase()}|${Number(f.size) || 0}|${Number(f.lastModified) || 0}`;
              if (seen.has(key)) return;
              seen.add(key);
              dropped.push(f);
            };

            try {
              for (const f of Array.from(dt.files || [])) pushFile(f);
            } catch (_) { }

            try {
              for (const it of Array.from(dt.items || [])) {
                if (!it || it.kind !== 'file' || typeof it.getAsFile !== 'function') continue;
                const f = it.getAsFile();
                pushFile(f);
              }
            } catch (_) { }

            if (dropped.length) {
              handleFileSelection(dropped);
              return;
            }
          } catch (err) {
            console.warn('Files-only drop parse failed, continuing with legacy flow:', err);
          }
        }
        // MIGRATION MODE: on any drop, infer a folder path and run the external scanner
        if (uploadMode === 'folders-migration') {
          try {
            const files = Array.from(dt.files || []);
            if (!files.length) {
              alert('Please drop a folder (or a file inside the folder).');
              return;
            }

            const folders = [];
            const folderSet = new Set();
            for (const f of files) {
              let p = f && f.path ? String(f.path) : '';
              if (!p) continue;
              try {
                const st = fs.existsSync(p) ? fs.statSync(p) : null;
                if (st && st.isFile && st.isFile()) p = path.dirname(p);
              } catch (_) { }

              const k = p.toLowerCase();
              if (!folderSet.has(k)) {
                folderSet.add(k);
                folders.push(p);
              }
            }

            if (!folders.length) {
              const firstPath = files[0].path || files[0].webkitRelativePath || '';
              console.warn('Migration drop: could not resolve folder path from drop', firstPath);
              alert('Unable to detect folder path from drop. Please use Choose/Click to select folder.');
              return;
            }

            // Prompt once per folder to keep the existing behavior (allows user to adjust root path)
            const chosenRoots = [];
            for (const fp of folders) {
              const chosenRootPath = await promptForRootPath(fp);
              if (!chosenRootPath) continue;
              chosenRoots.push(chosenRootPath);
            }
            if (!chosenRoots.length) return;

            await scanAndShowMigrationTreeMulti(chosenRoots);
          } catch (err) {
            console.error('Migration drop failed:', err);
            alert('Migration failed: ' + (err.message || err));
          }
          return;
        }

        // FOLDERS / FOLDERS-WITH-FILES: use external scanner (fast) instead of JS recursion
        if (uploadMode === 'folders' || uploadMode === 'folders-with-files') {
          try {
            const files = Array.from(dt.files || []);
            if (!files.length) {
              alert('Please drop a folder (or a file inside the folder).');
              return;
            }

            const folders = [];
            const folderSet = new Set();
            for (const f of files) {
              let p = f && f.path ? String(f.path) : '';
              if (!p) continue;
              try {
                const st = fs.existsSync(p) ? fs.statSync(p) : null;
                if (st && st.isFile && st.isFile()) p = path.dirname(p);
              } catch (_) { }
              const k = p.toLowerCase();
              if (!folderSet.has(k)) {
                folderSet.add(k);
                folders.push(p);
              }
            }

            if (!folders.length) {
              alert('Unable to detect folder path from drop. Please click to choose a folder.');
              return;
            }

            const chosenRoots = [];
            for (const fp of folders) {
              const chosenRootPath = await promptForRootPath(fp);
              if (!chosenRootPath) continue;
              chosenRoots.push(chosenRootPath);
            }
            if (!chosenRoots.length) return;

            if (chosenRoots.length === 1) {
              await scanAndShowScannerTree(chosenRoots[0], uploadMode);
            } else {
              await scanAndShowScannerTreeMulti(chosenRoots, uploadMode);
            }
          } catch (err) {
            console.error('Scanner drop failed:', err);
            alert('Folder scan failed: ' + (err.message || err));
          }
          return;
        }

        // Prefer DataTransferItem API for directory traversal
        const items = Array.from(dt.items || []);
        const hasItems = items.length > 0;

        if (hasItems) {
          try {
            const { files, tree } = await readDroppedItems(items);
            if (uploadMode === 'folders') {
              if (tree && tree.length) {
                resetSelectionForNewFolder();
                renderFolderTree(tree, { showFiles: false });
                // Store folder tree structure (IMPORTANT: for empty folders)
                selectedFolderTree = tree;
                // Add files to selectedFiles (needed for upload button to work)
                if (files && files.length) {
                  selectedFiles = files;
                }
                // Ensure file list hidden
                const fileList = document.getElementById('admFileList');
                if (fileList) fileList.style.display = 'none';
              } else {
                // Show validation message for wrong drop
                try {
                  const msgDiv = document.getElementById('admValidationMessages');
                  if (msgDiv) {
                    msgDiv.style.display = 'block';
                    msgDiv.innerHTML = '<div class="adm-validation-message">Please drop a folder in "Folders Only" mode.</div>';
                  }
                } catch (_) { }
              }
            } else if (uploadMode === 'files') {
              // Ignore rendering tree; accept only files
              if (files && files.length) handleFileSelection(files);
            } else {
              // folders-with-files
              if (tree && tree.length) {
                resetSelectionForNewFolder();
                renderFolderTree(tree, { showFiles: true });
                // Store folder tree structure (IMPORTANT: for empty folders)
                selectedFolderTree = tree;
              }
              if (files && files.length) handleFileSelection(files);
            }
            return;
          } catch (err) {
            console.warn('Folder drop parse failed, falling back to files:', err);
          }
        }

        // Fallback to plain files (Electron provides file paths)
        const files = Array.from(dt.files || []);
        if (files.length) {
          try {
            const treeFromPaths = buildTreeFromFilePaths(files);
            if (uploadMode === 'folders') {
              if (treeFromPaths && treeFromPaths.length) {
                resetSelectionForNewFolder();
                renderFolderTree(treeFromPaths, { showFiles: false });
                // Store folder tree structure (IMPORTANT: for empty folders)
                selectedFolderTree = treeFromPaths;
                selectedFiles = files;
                const fileList = document.getElementById('admFileList');
                if (fileList) fileList.style.display = 'none';
              }
            } else if (uploadMode === 'files') {
              // do not render tree
              handleFileSelection(files);
            } else {
              // folders-with-files
              if (treeFromPaths && treeFromPaths.length) {
                renderFolderTree(treeFromPaths, { showFiles: true });
                // Store folder tree structure (IMPORTANT: for empty folders)
                selectedFolderTree = treeFromPaths;
              }
              handleFileSelection(files);
            }
          } catch (_) {
            if (uploadMode !== 'folders') handleFileSelection(files);
          }
        }
      };

      // Handler for click to open file picker
      const handleDropZoneClick = async () => {
        // ====================================================================
        // FOLDERS ONLY or FOLDERS WITH FILES MODE: Use Electron's native dialog (handles empty folders!)
        // ====================================================================
        if (uploadMode === 'folders' || uploadMode === 'folders-with-files' || uploadMode === 'folders-migration') {
          try {
            // Use Electron's dialog via IPC to select folder
            const { ipcRenderer } = require('electron');
            const result = await ipcRenderer.invoke('select-path', 'FOLDERS_ONLY');

            if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
              return;
            }

            const folderPaths = Array.isArray(result.filePaths) ? result.filePaths : [];
            if (!folderPaths.length) return;

            // Prompt root path per folder (keeps current UX contract)
            const chosenRoots = [];
            for (const fp of folderPaths) {
              const chosenRootPath = await promptForRootPath(fp);
              if (!chosenRootPath) continue;
              chosenRoots.push(chosenRootPath);
            }
            if (!chosenRoots.length) return;

            // MIGRATION MODE: use external scanner instead of slow JS recursion
            if (uploadMode === 'folders-migration') {
              if (chosenRoots.length === 1) {
                resetSelectionForNewFolder();
                await scanAndShowMigrationTree(chosenRoots[0]);
              } else {
                await scanAndShowMigrationTreeMulti(chosenRoots);
              }
              return;
            }

            if (uploadMode === 'folders' || uploadMode === 'folders-with-files') {
              if (chosenRoots.length === 1) {
                await scanAndShowScannerTree(chosenRoots[0], uploadMode);
              } else {
                await scanAndShowScannerTreeMulti(chosenRoots, uploadMode);
              }
              return;
            }

            // Read folder contents recursively using Node.js fs
            const fs = require('fs');
            const path = require('path');

            // Get the selected folder name first (needed for webkitRelativePath)
            const selectedFolderName = path.basename(folderPath);

            const readFolderRecursive = (dirPath, basePath = '') => {
              const files = [];
              const tree = [];

              try {
                const entries = fs.readdirSync(dirPath, { withFileTypes: true });

                for (const entry of entries) {
                  const fullPath = path.join(dirPath, entry.name);
                  const relativePath = basePath ? path.join(basePath, entry.name) : entry.name;

                  if (entry.isDirectory()) {
                    // Recursively read subdirectory
                    const subResult = readFolderRecursive(fullPath, relativePath);

                    // Create folder node
                    const folderNode = {
                      type: 'folder',
                      name: entry.name,
                      children: subResult.tree,
                      isEmpty: subResult.tree.length === 0
                    };

                    tree.push(folderNode);
                    files.push(...subResult.files);

                    if (subResult.tree.length === 0) {
                    }
                  } else if (entry.isFile()) {
                    // Create File object
                    const stats = fs.statSync(fullPath);
                    const fileObj = new File([fs.readFileSync(fullPath)], entry.name, {
                      type: 'application/octet-stream',
                      lastModified: stats.mtimeMs
                    });

                    // Add webkitRelativePath property (include root folder name)
                    const fullRelativePath = path.join(selectedFolderName, relativePath);
                    Object.defineProperty(fileObj, 'webkitRelativePath', {
                      value: fullRelativePath,
                      writable: false,
                      enumerable: true,
                      configurable: true
                    });

                    files.push(fileObj);

                    // Add file node to tree
                    tree.push({
                      type: 'file',
                      name: entry.name
                    });
                  }
                }
              } catch (err) {
                console.error(`Error reading directory ${dirPath}:`, err);
              }

              return { files, tree };
            };

            // Read the selected folder
            const result2 = readFolderRecursive(folderPath);

            // Wrap the tree in a root folder node to include the selected folder itself
            const rootFolderNode = {
              type: 'folder',
              name: selectedFolderName,
              children: result2.tree,
              isEmpty: result2.tree.length === 0 && result2.files.length === 0
            };

            // Reset previous selection
            resetSelectionForNewFolder();

            // Clear validation messages
            const msgDiv = document.getElementById('admValidationMessages');
            if (msgDiv) msgDiv.style.display = 'none';

            // Store folder tree structure (IMPORTANT: wrapped in root folder node)
            selectedFolderTree = [rootFolderNode];

            // Header counts (async, non-blocking)
            try { updateHeaderCountsFromTree(rootFolderNode); } catch (_) { }

            // Render folder tree based on mode
            if (uploadMode === 'folders') {
              // Folders Only mode: Hide files in tree view
              renderFolderTree([rootFolderNode], { showFiles: false });

              // Hide file list table
              const fileList = document.getElementById('admFileList');
              if (fileList) fileList.style.display = 'none';

              // Store files (even though we won't display them in folders-only mode)
              selectedFiles = result2.files;
            } else if (uploadMode === 'folders-with-files') {
              // Folders With Files mode: Show files in tree AND in table
              renderFolderTree([rootFolderNode], { showFiles: true });

              // Show files in the file list table for editing metadata
              // Use handleFileSelection to validate and display files
              if (result2.files.length > 0) {
                handleFileSelection(result2.files);
              }
            }

          } catch (err) {
            console.error('❌ Error selecting folder:', err);
            alert('Failed to select folder: ' + err.message);
          }
          return;
        }

        // ====================================================================
        // FILES ONLY MODE: Use HTML file input (no folder structure needed)
        // ====================================================================
        const fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.multiple = true;
        fileInput.accept = '*/*';
        fileInput.style.display = 'none';

        const handleFileChange = (e) => {
          const files = Array.from(e.target.files || []);
          handleFileSelection(files);
          fileInput.removeEventListener('change', handleFileChange);
        };

        fileInput.addEventListener('change', handleFileChange);
        document.body.appendChild(fileInput);
        fileInput.click();
        document.body.removeChild(fileInput);
      };

      // Remove old handlers if they exist
      if (dropZone._prevHandlers) {
        ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
          dropZone.removeEventListener(eventName, dropZone._prevHandlers.preventDefaults, false);
        });
        ['dragenter', 'dragover'].forEach(eventName => {
          dropZone.removeEventListener(eventName, dropZone._prevHandlers.handleDragEnter, false);
        });
        ['dragleave', 'drop'].forEach(eventName => {
          dropZone.removeEventListener(eventName, dropZone._prevHandlers.handleDragLeave, false);
        });
        dropZone.removeEventListener('drop', dropZone._prevHandlers.handleDrop, false);
        dropZone.removeEventListener('click', dropZone._prevHandlers.handleDropZoneClick);
      }

      // Add new handlers
      ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
        dropZone.addEventListener(eventName, preventDefaults, false);
      });

      ['dragenter', 'dragover'].forEach(eventName => {
        dropZone.addEventListener(eventName, handleDragEnter, false);
      });

      ['dragleave', 'drop'].forEach(eventName => {
        dropZone.addEventListener(eventName, handleDragLeave, false);
      });

      dropZone.addEventListener('drop', handleDrop, false);
      dropZone.addEventListener('click', handleDropZoneClick);

      // Store handlers for cleanup on next setup
      dropZone._prevHandlers = {
        preventDefaults,
        handleDragEnter,
        handleDragLeave,
        handleDrop,
        handleDropZoneClick
      };
    }

    /**
     * Clear current selection and related UI when user selects a new folder
     */
    function resetSelectionForNewFolder() {
      try {
        fileListRenderToken++;
        scannerStatsJobId++;
        bulkScannerStatsInProgress = false;
        migrationSizeCalcInProgress = false;
        migrationSizeCalcJobId++;
        try { if (migrationSizeCache && typeof migrationSizeCache.clear === 'function') migrationSizeCache.clear(); } catch (_) { }
        resetScannerLazyPager();
        migrationSelectedDiskRootPaths = null;
        selectedFiles = [];
        selectedFilesMeta = {};
        try { filesOnlyFsMetaQueue = []; } catch (_) { }
        currentFileTagStates = {};
        currentEditingFileIndex = null;
        aiSuggestedTagsByFile = {};
        selectedFolderTree = null; // Clear stored folder tree
        selectionCountsSourceNode = null;
        selectionCountsJobId++;
        setHeaderSelectionCountsText('');
        if (aiErrorFileKeys && typeof aiErrorFileKeys.clear === 'function') aiErrorFileKeys.clear();
        if (aiPermissionDeniedFileKeys && typeof aiPermissionDeniedFileKeys.clear === 'function') aiPermissionDeniedFileKeys.clear();

        // Reset show-structure checkbox to unchecked (default off) for new selection
        showStructureTree = false;
        try {
          const chk = document.getElementById('admShowStructureChk');
          if (chk) chk.checked = false;
        } catch (_) { }

        // Clear UI table and messages
        const tbody = document.getElementById('admFilesTableBody');
        if (tbody) tbody.innerHTML = '';
        updateFileListDisplay([]);
        updateValidationMessages([]);

        // Hide file info if open
        const fileInfo = document.getElementById('admFileInfo');
        const mainColumns = document.querySelector('.adm-main-columns');
        if (fileInfo) fileInfo.style.display = 'none';
        if (mainColumns) mainColumns.classList.remove('adm-file-info-open');

        // Clear migration failures grid/state
        clearMigrationFailuresState();

        // Clear upload failures grid/state (non-migration)
        try { clearUploadFailuresState(); } catch (_) { }

        // Re-evaluate choose button state
        try { checkTotalSizeAndToggleChoose(); } catch (_) { }
      } catch (e) {
        console.warn('Failed to reset selection for new folder', e);
      }
    }

    /**
     * Read dropped items (supports folders) using webkitGetAsEntry API.
     * Returns a flat files list and a tree model for rendering.
     * Reconstructs webkitRelativePath for each file to maintain folder structure.
     */
    async function readDroppedItems(items) {
      const roots = [];
      const files = [];

      // Helper to promisify FileEntry.file
      const fileFromEntry = (fileEntry) => new Promise((resolve, reject) => {
        try { fileEntry.file(resolve, reject); } catch (e) { reject(e); }
      });

      // Read all entries from a directory (handle chunked reads)
      const readAllEntries = (dirEntry) => new Promise((resolve, reject) => {
        try {
          const reader = dirEntry.createReader();
          const entries = [];
          const readBatch = () => {
            reader.readEntries(async (batch) => {
              if (!batch.length) {
                resolve(entries);
              } else {
                entries.push(...batch);
                readBatch();
              }
            }, reject);
          };
          readBatch();
        } catch (e) { reject(e); }
      });

      const traverse = async (entry, pathPrefix = '') => {
        if (!entry) return null;
        if (entry.isFile) {
          try {
            const file = await fileFromEntry(entry);
            // Reconstruct webkitRelativePath to maintain folder structure
            const relativePath = pathPrefix ? `${pathPrefix}/${entry.name}` : entry.name;

            // Create a new File object with webkitRelativePath property
            Object.defineProperty(file, 'webkitRelativePath', {
              value: relativePath,
              writable: false,
              enumerable: true,
              configurable: true
            });

            files.push(file);
            return { type: 'file', name: entry.name };
          } catch (_) {
            return null;
          }
        }
        if (entry.isDirectory) {
          const dirNode = { type: 'folder', name: entry.name, children: [] };
          const newPathPrefix = pathPrefix ? `${pathPrefix}/${entry.name}` : entry.name;
          try {
            const children = await readAllEntries(entry);
            for (const child of children) {
              const node = await traverse(child, newPathPrefix);
              if (node) dirNode.children.push(node);
            }
          } catch (_) { }
          return dirNode;
        }
        return null;
      };

      for (const it of items) {
        if (typeof it.webkitGetAsEntry !== 'function') continue;
        const entry = it.webkitGetAsEntry();
        if (!entry) continue;
        const node = await traverse(entry);
        if (node) roots.push(node);
      }

      return { files, tree: roots };
    }

    /**
     * Build a simple tree from File list paths (Electron provides file.path)
     */
    function buildTreeFromFilePaths(fileList) {
      const rootMap = new Map();

      // Normalize path segments for Windows
      const splitPath = (p) => (p || '').toString().split(/\\|\//).filter(Boolean);

      for (const f of fileList) {
        // Prefer relative path from chosen folder when available
        const fullPath = f.webkitRelativePath || f.path || f.name;
        const parts = splitPath(fullPath);
        if (!parts.length) continue;

        // Build nested maps
        let cursor = rootMap;
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          const isLast = i === parts.length - 1;
          if (!cursor.has(part)) {
            cursor.set(part, isLast ? { __file: true } : new Map());
          }
          const next = cursor.get(part);
          if (isLast) {
            cursor.set(part, { __file: true });
          } else if (next instanceof Map) {
            cursor = next;
          } else {
            const m = new Map();
            cursor.set(part, m);
            cursor = m;
          }
        }
      }

      const mapToNodes = (m) => {
        const arr = [];
        for (const [name, val] of m.entries()) {
          if (val === null) continue;
          if (val && val.__file) {
            arr.push({ type: 'file', name });
          } else if (val instanceof Map) {
            arr.push({ type: 'folder', name, children: mapToNodes(val) });
          }
        }
        return arr;
      };

      return mapToNodes(rootMap);
    }

    /**
     * Render a collapsible tree into the preview container
     */
    function renderFolderTree(nodes, options = { showFiles: true }) {
      // --- Folder Settings State ---
      // Map: folderNodeId (unique path) -> { encryption: bool, enablePath: bool, customPath: string }
      let folderSettings = window.__admFolderSettings || {};
      window.__admFolderSettings = folderSettings;

      // Default (initial) folder configuration: Encryption OFF, Folder Path ON
      const DEFAULT_FOLDER_SETTING = { encryption: false, enablePath: true, customPath: '' };

      // Helper to get unique folder node id (path from root)
      function getFolderNodeId(node, parentPath = '') {
        return parentPath ? parentPath + '/' + node.name : node.name;
      }

      // Mini modal for custom folder path input
      // (No longer needed: mini modal for custom folder path)

      try {
        const section = document.getElementById('admFolderTree');
        const container = document.getElementById('admFolderTreeContainer');
        const dropZone = document.getElementById('admDropZone');
        const selectMode = document.getElementById('admSelectMode');
        const globalSettingsBtn = document.getElementById('admGlobalFolderSettings');
        if (!section || !container) return;

        // --- Contextual menu ---
        let contextMenu = document.getElementById('admFolderSettingsMenu');
        if (!contextMenu) {
          contextMenu = document.createElement('div');
          contextMenu.id = 'admFolderSettingsMenu';
          contextMenu.style.position = 'fixed';
          contextMenu.style.zIndex = 10001;
          contextMenu.style.background = '#fff';
          contextMenu.style.border = '1px solid #dcdcdc';
          contextMenu.style.borderRadius = '8px';
          contextMenu.style.boxShadow = '0 4px 16px rgba(0,0,0,0.18)';
          contextMenu.style.padding = '5px 0';
          contextMenu.style.minWidth = '300px';
          contextMenu.style.display = 'none';
          contextMenu.innerHTML = `
            <div id="admMenuHeaderWrap" class="adm-folder-menu-header" style="padding:8px 12px 8px 18px;font-weight:600;font-size:13px;color:#222;border-bottom:1px solid #eee;display:none;align-items:center;justify-content:space-between;gap:10px;">
              <div id="admMenuHeaderText" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>
              <button id="admMenuCloseBtn" type="button" title="Close" aria-label="Close" class="adm-btn-close" onmouseover="this.style.background='#f3f4f6';this.style.color='#111827';" onmouseout="this.style.background='transparent';this.style.color='#6b7280';">✕</button>
            </div>
            <div id="admMenuEncryption" class="adm-folder-menu-item" style="padding:8px 18px;cursor:pointer;display:flex;align-items:center;gap:8px;">
              <input type="checkbox" id="admMenuEncryptionChk" style="margin-right:8px;"/>
              <span>Enable Encryption</span>
            </div>
            <div id="admMenuFolderPath" class="adm-folder-menu-item" style="padding:8px 18px;cursor:pointer;display:flex;align-items:center;gap:8px;">
              <input type="checkbox" id="admMenuFolderPathChk" checked style="margin-right:8px;"/>
              <span>Enable Folder Path</span>
            </div>
            <div id="admMenuFolderPathInputWrap" style="display:none;padding:0 15px 8px 20px;flex-direction:column;gap:6px;">
              <input id="admMenuFolderPathInput" type="text" class="adm-input" style="margin-bottom:4px;" maxlength="200" placeholder="Enter folder path..."/>
              <div id="admMenuFolderPathError" style="display:none;color:#c33;font-size:12px;margin-top:-4px;">Folder path is required</div>
              <div style="display:flex;gap:8px;justify-content:flex-end;">
                <button id="admMenuFolderPathCancel" class="adm-btn adm-btn-clear" type="button" style="padding:5px 10px;">Clear</button>
                <button id="admMenuFolderPathSave" class="adm-btn adm-btn-primary" type="button" style="padding:5px 10px;">Save</button>
              </div>
            </div>
          `;
          document.body.appendChild(contextMenu);
        }

        // Hide menu on click outside
        // Requirement: prevent auto-close on outside click.
        window.__admFolderMenuOutsideCloseEnabled = false;
        if (!contextMenu._outsideClickHandlerAttached) {
          document.addEventListener('mousedown', (e) => {
            if (!window.__admFolderMenuOutsideCloseEnabled) return;
            if (contextMenu.style.display === 'none') return;
            if (!contextMenu.contains(e.target)) contextMenu.style.display = 'none';
          });
          contextMenu._outsideClickHandlerAttached = true;
        }

        const getSettingForFolderId = (folderId) => {
          const existing = folderSettings[folderId];
          if (!existing) return { ...DEFAULT_FOLDER_SETTING };
          const enc = (typeof existing.encryption === 'boolean') ? existing.encryption : DEFAULT_FOLDER_SETTING.encryption;
          const ep = (typeof existing.enablePath === 'boolean') ? existing.enablePath : DEFAULT_FOLDER_SETTING.enablePath;
          return {
            encryption: enc,
            enablePath: ep,
            customPath: (existing.customPath || '').toString()
          };
        };

        const applySettingPatch = (targetFolderIds, patch) => {
          (targetFolderIds || []).forEach((folderId) => {
            const prev = getSettingForFolderId(folderId);
            folderSettings[folderId] = { ...prev, ...patch };
          });
        };

        const computeAggregateState = (targetFolderIds) => {
          const ids = (targetFolderIds || []).filter(Boolean);
          if (ids.length === 0) return { ...DEFAULT_FOLDER_SETTING, _mixedEncryption: false, _mixedEnablePath: false, _mixedCustomPath: false };

          const settingsList = ids.map(getSettingForFolderId);
          const first = settingsList[0];

          const allEncryptionSame = settingsList.every(s => s.encryption === first.encryption);
          const allEnablePathSame = settingsList.every(s => s.enablePath === first.enablePath);
          const allCustomPathSame = settingsList.every(s => (s.customPath || '') === (first.customPath || ''));

          return {
            encryption: first.encryption,
            enablePath: first.enablePath,
            customPath: first.customPath,
            _mixedEncryption: !allEncryptionSame,
            _mixedEnablePath: !allEnablePathSame,
            _mixedCustomPath: !allCustomPathSame
          };
        };

        const showFolderSettingsMenu = ({ anchorRect, headerText, targetFolderIds }) => {
          const menuHeaderWrap = document.getElementById('admMenuHeaderWrap');
          const menuHeaderText = document.getElementById('admMenuHeaderText');
          const menuCloseBtn = document.getElementById('admMenuCloseBtn');
          const encryptionDiv = document.getElementById('admMenuEncryption');
          const encryptionChk = document.getElementById('admMenuEncryptionChk');
          const folderPathDiv = document.getElementById('admMenuFolderPath');
          const folderPathChk = document.getElementById('admMenuFolderPathChk');
          const inputWrap = document.getElementById('admMenuFolderPathInputWrap');
          const pathInput = document.getElementById('admMenuFolderPathInput');
          const pathError = document.getElementById('admMenuFolderPathError');
          const pathCancelBtn = document.getElementById('admMenuFolderPathCancel');
          const pathSaveBtn = document.getElementById('admMenuFolderPathSave');

          if (!encryptionChk || !folderPathChk || !inputWrap || !pathInput || !pathCancelBtn || !pathSaveBtn) return;

          // Position menu
          contextMenu.style.display = 'block';
          contextMenu.style.top = (anchorRect.bottom + 4) + 'px';
          contextMenu.style.left = (anchorRect.left - 10) + 'px';

          // Header
          if (menuHeaderText && menuHeaderWrap) {
            menuHeaderText.textContent = headerText || '';
            menuHeaderWrap.style.display = 'flex';
          }

          // Clear any previous error
          if (pathError) pathError.style.display = 'none';

          const closeMenu = () => {
            // If Enable Folder Path is checked but path is empty, uncheck it (and persist)
            // const currentPath = (pathInput.value || '').toString().trim();
            // if (folderPathChk.checked && !currentPath) {
            //   folderPathChk.indeterminate = false;
            //   folderPathChk.checked = false;
            //   applySettingPatch(targetFolderIds, { enablePath: false });
            //   inputWrap.style.display = 'none';
            //   if (pathError) pathError.style.display = 'none';
            // }
            contextMenu.style.display = 'none';
          };

          if (menuCloseBtn) {
            menuCloseBtn.onclick = (ev) => {
              ev.stopPropagation();
              closeMenu();
            };
          }

          const agg = computeAggregateState(targetFolderIds);

          // Encryption checkbox state (supports mixed state)
          encryptionChk.indeterminate = !!agg._mixedEncryption;
          encryptionChk.checked = !!agg.encryption;

          // Folder path checkbox state (supports mixed state)
          folderPathChk.indeterminate = !!agg._mixedEnablePath;
          folderPathChk.checked = !!agg.enablePath;

          // Input state
          pathInput.value = agg._mixedCustomPath ? '' : (agg.customPath || '');
          inputWrap.style.display = folderPathChk.checked ? 'flex' : 'none';

          // Allow Enter key to act like Save
          pathInput.onkeydown = (ev) => {
            if (ev.key === 'Enter') {
              ev.preventDefault();
              pathSaveBtn.click();
            }
          };

          // Wire toggles (allow native checkbox click)
          if (encryptionDiv) {
            encryptionDiv.onclick = (ev) => {
              if (ev.target === encryptionChk) {
                setTimeout(() => {
                  encryptionChk.indeterminate = false;
                  applySettingPatch(targetFolderIds, { encryption: encryptionChk.checked });
                }, 0);
              } else {
                ev.stopPropagation();
                encryptionChk.indeterminate = false;
                encryptionChk.checked = !encryptionChk.checked;
                applySettingPatch(targetFolderIds, { encryption: encryptionChk.checked });
              }
            };
          }

          if (folderPathDiv) {
            folderPathDiv.onclick = (ev) => {
              if (ev.target === folderPathChk) {
                setTimeout(() => {
                  folderPathChk.indeterminate = false;
                  applySettingPatch(targetFolderIds, { enablePath: folderPathChk.checked });
                  inputWrap.style.display = folderPathChk.checked ? 'flex' : 'none';
                  if (!folderPathChk.checked && pathError) pathError.style.display = 'none';
                }, 0);
              } else {
                ev.stopPropagation();
                folderPathChk.indeterminate = false;
                folderPathChk.checked = !folderPathChk.checked;
                applySettingPatch(targetFolderIds, { enablePath: folderPathChk.checked });
                inputWrap.style.display = folderPathChk.checked ? 'flex' : 'none';
                if (!folderPathChk.checked && pathError) pathError.style.display = 'none';
              }
            };
          }

          pathCancelBtn.onclick = (ev) => {
            ev.stopPropagation();
            // Disable folder path for all targets
            folderPathChk.indeterminate = false;
            folderPathChk.checked = false;
            applySettingPatch(targetFolderIds, { enablePath: false });
            inputWrap.style.display = 'none';
            if (pathError) pathError.style.display = 'none';
          };

          pathSaveBtn.onclick = (ev) => {
            ev.stopPropagation();
            const newPath = (pathInput.value || '').toString().trim();
            // Required validation: if enabled but empty, show error and keep menu open
            if (folderPathChk.checked && !newPath) {
              if (pathError) pathError.style.display = 'block';
              inputWrap.style.display = 'flex';
              pathInput.focus();
              return;
            }

            if (pathError) pathError.style.display = 'none';
            // Save custom path for all targets
            applySettingPatch(targetFolderIds, { customPath: newPath });
            inputWrap.style.display = 'none';
          };
        };

        // Track all folder IDs currently rendered (for global settings)
        const allFolderIds = [];

        // --- Build tree ---
        const build = (list, parentPath = '') => {
          const ul = document.createElement('ul');
          ul.className = 'adm-tree';
          list.forEach(node => {
            if (options && options.showFiles === false && node.type === 'file') return;
            const li = document.createElement('li');
            const row = document.createElement('div');
            row.className = 'adm-tree-item';

            const toggle = document.createElement('span');
            toggle.className = 'adm-tree-toggle' + (node.type === 'folder' ? ' is-folder' : '');
            toggle.textContent = node.type === 'folder' ? '▾' : '';

            const icon = document.createElement('span');
            icon.className = 'adm-tree-icon';
            icon.textContent = node.type === 'folder' ? '📁' : '📄';

            const name = document.createElement('span');
            name.className = 'adm-tree-name' + (node.type === 'file' ? ' file' : '');
            name.textContent = node.name;

            row.appendChild(toggle);
            row.appendChild(icon);
            row.appendChild(name);

            // --- Settings icon for folders ---
            if (node.type === 'folder') {
              const folderId = getFolderNodeId(node, parentPath);
              allFolderIds.push(folderId);

              const settingsIcon = document.createElement('span');
              settingsIcon.className = 'adm-tree-settings-icon';
              settingsIcon.title = 'Folder Configuration';
              settingsIcon.textContent = '⚙️';
              // settingsIcon.innerHTML = '<svg width="16" height="16" viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="8" stroke="#888" stroke-width="2"/><circle cx="10" cy="10" r="3" fill="#888"/></svg>';
              settingsIcon.style.display = 'none';
              settingsIcon.style.marginLeft = '8px';
              settingsIcon.style.cursor = 'pointer';
              row.appendChild(settingsIcon);

              // Show icon on hover
              row.addEventListener('mouseenter', () => { settingsIcon.style.display = 'inline-block'; });
              row.addEventListener('mouseleave', () => { settingsIcon.style.display = 'none'; });

              // Context menu logic
              settingsIcon.onclick = (e) => {
                e.stopPropagation();
                const rect = settingsIcon.getBoundingClientRect();
                showFolderSettingsMenu({
                  anchorRect: rect,
                  headerText: node.name || '',
                  targetFolderIds: [folderId]
                });
              };
            }

            li.appendChild(row);

            if (node.type === 'folder' && Array.isArray(node.children)) {
              const childWrap = document.createElement('div');
              childWrap.className = 'adm-tree-children';
              childWrap.appendChild(build(node.children, getFolderNodeId(node, parentPath)));
              li.appendChild(childWrap);

              // Toggle collapse
              row.addEventListener('click', () => {
                const collapsed = li.classList.toggle('adm-tree-collapsed');
                toggle.textContent = collapsed ? '▸' : '▾';
              });
            } else {
              toggle.textContent = '';
            }

            ul.appendChild(li);
          });
          return ul;
        };

        container.innerHTML = '';
        container.appendChild(build(nodes));
        section.style.display = 'block';
        if (dropZone) dropZone.style.display = 'none';
        if (selectMode) selectMode.style.display = 'block';

        // Global folder settings: open the same context menu but apply to all folders
        if (globalSettingsBtn) {
          globalSettingsBtn.onclick = (ev) => {
            ev.stopPropagation();
            const rect = globalSettingsBtn.getBoundingClientRect();
            showFolderSettingsMenu({
              anchorRect: rect,
              headerText: 'All Folders',
              targetFolderIds: allFolderIds
            });
          };
        }

        // Expand/collapse all
        const expandAll = document.getElementById('admExpandAllTree');
        const collapseAll = document.getElementById('admCollapseAllTree');
        if (expandAll) expandAll.onclick = () => toggleAll(false);
        if (collapseAll) collapseAll.onclick = () => toggleAll(true);

        function toggleAll(collapse) {
          const lis = container.querySelectorAll('li');
          lis.forEach(li => {
            const isFolder = !!li.querySelector('.adm-tree-children');
            if (!isFolder) return;
            if (collapse) li.classList.add('adm-tree-collapsed');
            else li.classList.remove('adm-tree-collapsed');
            const t = li.querySelector('.adm-tree-toggle');
            if (t) t.textContent = collapse ? '▸' : '▾';
          });
        }
      } catch (e) {
        console.warn('Failed to render folder tree', e);
      }
    }

    /**
      * Throttle function for scroll events
    */
    function throttle(func, limit) {
      let inThrottle;
      return function () {
        const args = arguments;
        const context = this;
        if (!inThrottle) {
          func.apply(context, args);
          inThrottle = true;
          setTimeout(() => inThrottle = false, limit);
        }
      };
    }

    /**
     * Trigger AI tagging for a list of files
     * This function is called both from handleFileSelection() and from renderer.js (drag & drop/copy-paste)
     * @param {Array<File>} filesToTag - Array of File objects to tag
     */
    function triggerAITaggingForFiles(filesToTag) {
      if (!Array.isArray(filesToTag) || filesToTag.length === 0) return;
      if (uploadMode !== 'files') return;

      filesToTag.forEach((file) => {
        (async () => {
          const fileKey_ = fileKey(file);

          // CHECK PERMISSION FIRST before showing loader
          const hasPermission = await checkAIMetaTagPermission();
          if (!hasPermission) {
            console.warn(`⚠️ User does not have AI-MetaTag permission - marking ${file.name} as denied (no loader)`);
            // Mark as permission denied (will display "—" instead of loader)
            aiPermissionDeniedFileKeys.add(fileKey_);
            // Clear any previous error flags for this file
            aiErrorFileKeys.delete(fileKey_);
            // Update table immediately without loader
            updateFileListDisplay(selectedFiles);
            return; // Exit early, don't call fetchAIMetaTags
          }

          // Clear permission denied flag if we reach here (permission granted)
          aiPermissionDeniedFileKeys.delete(fileKey_);

          // Permission granted - show loader now (before calling AI API)
          updateFileListDisplay(selectedFiles);
          // Now fetch AI tags (loader will be visible during this time)
          // Scanner mode uses lightweight file entries; convert to a real File for AI.
          let aiFile = file;
          try {
            const isRealFile = (typeof File !== 'undefined' && aiFile instanceof File);
            if (!isRealFile) {
              const diskPath = aiFile && typeof aiFile.path === 'string' ? aiFile.path : null;
              if (!diskPath) throw new Error('No disk path for AI tagging');
              const st = fs.statSync(diskPath);
              const buf = fs.readFileSync(diskPath);
              aiFile = new File([buf], aiFile.name || path.basename(diskPath), {
                type: 'application/octet-stream',
                lastModified: st.mtimeMs
              });
              if (file && file.webkitRelativePath) {
                Object.defineProperty(aiFile, 'webkitRelativePath', {
                  value: file.webkitRelativePath,
                  writable: false,
                  enumerable: true,
                  configurable: true
                });
              }
              Object.defineProperty(aiFile, 'path', {
                value: diskPath,
                writable: false,
                enumerable: true,
                configurable: true
              });
            }
          } catch (convErr) {
            console.warn('⚠️ AI tagging skipped (file conversion failed):', convErr);
            aiErrorFileKeys.add(fileKey_);
            updateFileListDisplay(selectedFiles);
            return;
          }

          // Now fetch AI tags (loader will be visible during this time)
          const aiTags = await fetchAIMetaTags(file);

          if (aiTags.length > 0) {
            aiSuggestedTagsByFile[fileKey_] = aiTags;

            // Auto-apply AI tags to metadata
            const currentTags = currentFileTagStates[fileKey_] || [];
            const newTagIds = aiTags.map(aiTag => {
              // Check if this term already exists in allAvailableTags
              let existingTag = allAvailableTags.find(t => t.tagName.toLowerCase() === aiTag.term.toLowerCase());
              if (!existingTag) {
                // Create new tag from AI suggestion
                existingTag = {
                  tagName: aiTag.term,
                  tagId: 'ai_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9),
                  selected: true,
                  removable: true
                };
                allAvailableTags.push(existingTag);
              }
              return existingTag.tagId;
            });

            // Add to current selection (avoid duplicates)
            newTagIds.forEach(tid => {
              if (!currentTags.includes(tid)) currentTags.push(tid);
            });
            currentFileTagStates[fileKey_] = currentTags;

            // Update metadata
            selectedFilesMeta[fileKey_] = selectedFilesMeta[fileKey_] || {};
            selectedFilesMeta[fileKey_].tags = [...currentTags];
          }

          // Re-render the table after AI fetch completes (success or error)
          // This hides the loader and shows tags (or "—" on error)
          updateFileListDisplay(selectedFiles);
        })();
      });
    }

    /**
     * Handle file selection (from drop or file picker)
     * Adds new files to existing selection instead of replacing
     */
    function handleFileSelection(files, options = {}) {
      const { validFiles, rejectedFiles } = validateFiles(files, {
        enforceSelectionNameUniqueness: options.enforceSelectionNameUniqueness
      });
      try {
        for (const f of validFiles) ensureFileInstanceId(f);
      } catch (_) { }

      const suppressUi = !!options.suppressUi;
      const skipSpaceValidation = !!options.skipSpaceValidation;

      // Validate against currentFolderSpace
      const available = Number(currentFolderSpace) || 0;

      if (skipSpaceValidation) {
        // In scanner lazy mode, many entries may not have size yet (0). We validate total size later.
        selectedFiles = selectedFiles.concat(validFiles);
        try {
          if (uploadMode === 'files') ensureFilesOnlyFileSystemMeta(validFiles);
        } catch (_) { }
        if (!suppressUi) {
          updateFileListDisplay(selectedFiles);
          updateValidationMessages(rejectedFiles);
          updateHeaderCountsFromFiles(selectedFiles);
          checkTotalSizeAndToggleChoose();
        }
        return;
      }

      // If no available space, don't add new files; show the shared space warning banner.
      if (available <= 0) {
        updateValidationMessages(rejectedFiles);
        checkTotalSizeAndToggleChoose();
        return;
      }

      // Reject files that individually exceed available space
      const acceptedFiles = [];
      for (const f of validFiles) {
        // Do not reject due to space; keep the file in the selection and rely on the
        // unified banner + disabled Upload to guide the user.
        acceptedFiles.push(f);
      }

      // Add acceptedFiles even if the combined total exceeds available.
      // Space warning + Upload disable will guide the user to remove files or pick another folder.
      selectedFiles = selectedFiles.concat(acceptedFiles);

      // Files Only: fetch disk-created-date and owner/author metadata asynchronously
      try {
        if (uploadMode === 'files') ensureFilesOnlyFileSystemMeta(acceptedFiles);
      } catch (_) { }

      // update UI
      if (!suppressUi) {
        updateFileListDisplay(selectedFiles);
        updateValidationMessages(rejectedFiles);
      }

      // Header counts (files-only mode or generic file selection)
      if (!suppressUi) updateHeaderCountsFromFiles(selectedFiles);

      // Call AI tagging for each newly accepted file asynchronously (don't block UI)
      if (!suppressUi) triggerAITaggingForFiles(acceptedFiles);

      // Re-evaluate size constraints for chosen button
      if (!suppressUi) checkTotalSizeAndToggleChoose();
    }

    // Allow other screens (Explorer drag&drop / paste) to load files into the modal.
    // This uses the same internal flow as the modal's file picker so header counts,
    // validations, and AI tagging behave consistently.
    function loadExternalFilesIntoModal(files, options = {}) {
      try {
        const replace = options && options.replace !== false;
        ensureMarkup();

        // Force Files Only mode for externally provided file lists.
        uploadMode = 'files';
        try {
          const r = document.querySelector('input[name="admUploadMode"][value="files"]');
          if (r) r.checked = true;
        } catch (_) { }

        if (replace) {
          resetSelectionForNewFolder();
        }

        applyUploadModeUi();
        handleFileSelection(Array.isArray(files) ? files : []);
      } catch (e) {
        console.warn('Failed to load external files into modal', e);
      }
    }

    /**
     * Create a folder using Category API
     * @param {string} folderName - Name of the folder to create
     * @param {string} parentFolderId - Parent folder ID where this folder will be created
     * @returns {Promise<Object>} - API response with created folder details including new folder ID
     */

    /**
     * Create a folder for migration (skips duplicates instead of failing)
     * @param {string} folderName - Name of the folder to create
     * @param {string} parentFolderId - Parent folder ID where this folder will be created
     * @returns {Promise<Object>} - API response with created folder details including new folder ID
     */
    async function createFolderToInsertMigration(folderName, parentFolderId, folderOptions = {}) {
      try {
        const userData = JSON.parse(localStorage.getItem('userData') || '{}');
        const companyName = localStorage.getItem('session.selectedCompanyName');
        const clientId = localStorage.getItem('session.clientid');
        const companyIdRaw = localStorage.getItem('session.selectedCompanyId') || userData?.userDetails?.companyId || userData?.companyId;
        const companyIdNum = isNaN(Number(companyIdRaw)) ? companyIdRaw : Number(companyIdRaw);

        // Get permissions from current folder
        const perms = (currentFolder && currentFolder.userFolderPermissions && currentFolder.userFolderPermissions[0])
          ? currentFolder.userFolderPermissions[0]
          : {};

        const user = userData?.userDetails?.data?.userDetails || userData?.userDetails?.userDetails || userData?.userDetails || userData || {};
        const createdById = currentFolder?.createdBy || userData?.userDetails?.Id || userData?.userDetails?.userId || null;
        const createdByName = user?.FullName || null;

        const isEnableFolderPath = folderOptions?.isEnableFolderPath === true;
        let isEncryption = folderOptions?.IsEncryption === false ? false : (folderOptions?.IsEncryption === true ? true : (folderOptions?.isEncryption === false ? false : true));

        // Migration requirement: Category API must send IsEncryption as false
        if (uploadMode === 'folders-migration') {
          isEncryption = false;
        }

        const folderPathValue = (folderOptions?.folderPath || folderOptions?.customPath || '').toString().trim();

        const payload = {
          categoryCompanyLocations: [{ clientId: clientId, companyId: companyIdNum }],
          CategoryId: null,
          clientId: clientId,
          companyId: String(companyIdNum),
          Component: 'Add',
          id: parentFolderId,
          isRoot: false,
          name: folderName,
          parentId: parentFolderId,
          isEnableFolderPath: isEnableFolderPath,
          IsEncryption: isEncryption,
          Test: {
            allowDocumentUploadWithSubfolder: perms.allowDocumentUploadWithSubfolder !== undefined ? perms.allowDocumentUploadWithSubfolder : true,
            categoryCompanyLocations: [{ clientId: clientId, companyId: companyIdNum }],
            categoryId: '',
            createdBy: createdById,
            createdBy_Name: createdByName,
            createdByUserName: createdByName,
            description: null,
            effectivePermission: false,
            expandable: true,
            id: parentFolderId,
            isAllowDocumentUpload: perms.isAllowDocumentUpload !== undefined ? perms.isAllowDocumentUpload : true,
            isAllowFolderCreate: perms.isAllowSubFOlderCreate !== undefined ? perms.isAllowSubFOlderCreate : true,
            isAllowShare: perms.isAllowShare !== undefined ? perms.isAllowShare : true,
            isAllowSubFOlderCreate: perms.isAllowSubFOlderCreate !== undefined ? perms.isAllowSubFOlderCreate : true,
            isFolderDocumentNumbering: perms.isFolderDocumentNumbering || null,
            isFolderShared: perms.isFolderShared || null,
            isShareAllDocuments: perms.isShareAllDocuments !== undefined ? perms.isShareAllDocuments : true,
            isShareSubFolder: perms.isShareSubFolder !== undefined ? perms.isShareSubFolder : true,
            isTimeBound: perms.isTimeBound !== undefined ? perms.isTimeBound : true,
            level: 0,
            name: companyName,
            parentId: null,
            role: '',
            roleNames: perms.roleNames || '',
            shareAllDocumentWithSubfolder: perms.shareAllDocumentWithSubfolder !== undefined ? perms.shareAllDocumentWithSubfolder : true,
            userNames: null
          }
        };

        if (isEnableFolderPath && folderPathValue) {
          payload.folderPath = folderPathValue;
        }

        const addCategory = require('./addCategoryService');

        const userInfo = {
          Id: createdById,
          FullName: createdByName
        };

        const request = {
          Name: folderName,
          ParentId: parentFolderId,
          Description: null,
          FolderSource: null,
          IsEnableFolderPath: isEnableFolderPath,
          IsEncryption: isEncryption,
          FolderPath: folderPathValue,
          ShowFolderRoot: payload.isRoot,
          ClientId: clientId,
          CompanyId: companyIdNum,
          level: 0,
          CategoryType: null,
          isMobile: false,
          CategoryCompanyLocations: payload.categoryCompanyLocations
        };


        const isTimeoutLike = (msg) => {
          const s = String(msg || '');
          return /\bETIMEOUT\b/i.test(s) || /Timeout:\s*Request failed to complete/i.test(s);
        };

        const sleep = (ms) => new Promise(r => setTimeout(r, ms));

        const callAddCategory = async () => {
          if (typeof addCategory === 'function') {
            return await addCategory(request, userInfo);
          }
          if (addCategory && typeof addCategory.addCategory === 'function') {
            return await addCategory.addCategory(request, userInfo);
          }
          throw new Error('addCategory is not a function or does not export addCategory');
        };

        // Migration can create tens of thousands of folders; under load MSSQL can intermittently timeout.
        // Retry a few times on timeout-like failures to improve reliability.
        let response;
        const maxAttempts = 3;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          response = await callAddCategory();
          const msg = (response && response.messages && response.messages[0]) ? response.messages[0] : '';
          const shouldRetry = response && response.statusCode === 500 && isTimeoutLike(msg);
          if (!shouldRetry) break;
          const backoffMs = 750 * Math.pow(2, attempt - 1);
          console.warn(`⏳ Migration folder create timeout. Retrying ${attempt}/${maxAttempts} in ${backoffMs}ms:`, folderName);
          await sleep(backoffMs);
        }

        // ✅ MODIFIED: Check for duplicate folder error (statusCode 400 with duplicate message)
        if (response && response.statusCode === 400 && response.messages &&
          response.messages.some(msg => msg.includes('already contains') || msg.includes('duplicate') || msg.includes('already exists'))) {


          // Try to get the existing folder ID by querying for the duplicate
          try {
            // We need to fetch the existing folder ID
            const { fetchExistingFolderId } = require('./addCategoryService');
            const existingFolderResponse = await fetchExistingFolderId(folderName, parentFolderId);

            if (existingFolderResponse && existingFolderResponse.id) {
              return {
                id: existingFolderResponse.id,
                name: folderName,
                duplicate: true,
                message: `Folder "${folderName}" already exists, using existing folder`
              };
            }
          } catch (fetchError) {
            console.warn(`⚠️ Could not fetch existing folder ID for "${folderName}":`, fetchError);
          }

          // If we can't get the ID, return a special response indicating duplicate
          return {
            id: null,
            name: folderName,
            duplicate: true,
            message: response.messages[0] || 'Folder already exists'
          };
        }

        // ✅ Still check for other serious errors
        if (response && (response.statusCode === 500 || response.statusCode >= 400)) {
          // API returned a success response with an error status code
          let errorMessage = `Failed to create folder "${folderName}"`;

          if (response.messages && Array.isArray(response.messages) && response.messages.length > 0) {
            errorMessage = response.messages.join('\n');
          } else if (response.message) {
            errorMessage = response.message;
          } else if (response.error) {
            errorMessage = response.error;
          }

          console.warn(`⚠️ Folder creation returned error status ${response.statusCode}:`, errorMessage);

          // For migration, we should skip the folder but continue
          return {
            id: null,
            name: folderName,
            error: true,
            message: errorMessage,
            statusCode: response.statusCode
          };
        }

        // Check for other error indicators in the response
        if (response && response.id === null && response.messages && response.messages.length > 0) {
          // Even if statusCode is not set, but id is null and there are messages, it's likely an error
          const errorMessage = response.messages.join('\n');
          console.warn(`⚠️ Folder creation failed:`, errorMessage);

          return {
            id: null,
            name: folderName,
            error: true,
            message: errorMessage
          };
        }

        // Check for empty/null id which indicates failure
        if (!response || (response.id === null || response.id === undefined)) {
          const errorMessage = `Folder "${folderName}" was not created - no folder ID returned`;
          console.warn(`⚠️ Folder creation failed - no ID returned:`, response);

          return {
            id: null,
            name: folderName,
            error: true,
            message: errorMessage
          };
        }

        return response;
      } catch (error) {
        console.error(`❌ Error creating folder ${folderName}:`, error);

        // Extract detailed error message
        let errorMessage = `Error creating folder "${folderName}"`;

        if (error.message && error.message !== errorMessage) {
          errorMessage = error.message;
        } else if (error.originalResponse) {
          const data = error.originalResponse;
          if (data.messages && Array.isArray(data.messages) && data.messages.length > 0) {
            errorMessage = data.messages.join('\n');
          } else if (data.message) {
            errorMessage = data.message;
          } else if (data.error) {
            errorMessage = data.error;
          }
        } else if (error.response && error.response.data) {
          const data = error.response.data;
          if (data.messages && Array.isArray(data.messages) && data.messages.length > 0) {
            errorMessage = data.messages.join('\n');
          } else if (data.message) {
            errorMessage = data.message;
          } else if (data.error) {
            errorMessage = data.error;
          }
        }

        // For migration, don't throw - return an error object instead
        console.warn(`⚠️ Continuing migration despite folder creation error for "${folderName}": ${errorMessage}`);

        return {
          id: null,
          name: folderName,
          error: true,
          message: errorMessage,
          originalError: error
        };
      }
    }

    async function createFolderApi(folderName, parentFolderId, folderOptions = {}) {
      try {
        const userData = JSON.parse(localStorage.getItem('userData') || '{}');
        const companyName = localStorage.getItem('session.selectedCompanyName');
        const clientId = localStorage.getItem('session.clientid');
        const companyIdRaw = localStorage.getItem('session.selectedCompanyId') || userData?.userDetails?.companyId || userData?.companyId;
        const companyIdNum = isNaN(Number(companyIdRaw)) ? companyIdRaw : Number(companyIdRaw);

        // Get permissions from current folder
        const perms = (currentFolder && currentFolder.userFolderPermissions && currentFolder.userFolderPermissions[0])
          ? currentFolder.userFolderPermissions[0]
          : {};

        const user = userData?.userDetails?.data?.userDetails || userData?.userDetails?.userDetails || userData?.userDetails || userData || {};
        const createdById = currentFolder?.createdBy || userData?.userDetails?.Id || userData?.userDetails?.userId || null;
        const createdByName = user?.FullName || null;

        const isEnableFolderPath = folderOptions?.isEnableFolderPath === true;
        let isEncryption = folderOptions?.IsEncryption === false ? false : (folderOptions?.IsEncryption === true ? true : (folderOptions?.isEncryption === false ? false : true));
        // Migration requirement: Category API must send IsEncryption as false
        if (uploadMode === 'folders-migration') {
          isEncryption = false;
        }
        const folderPathValue = (folderOptions?.folderPath || folderOptions?.customPath || '').toString().trim();

        const payload = {
          categoryCompanyLocations: [{ clientId: clientId, companyId: companyIdNum }],
          CategoryId: null,
          clientId: clientId,
          companyId: String(companyIdNum),
          Component: 'Add',
          id: parentFolderId,
          isRoot: false,
          name: folderName,
          parentId: parentFolderId,
          isEnableFolderPath: isEnableFolderPath,
          IsEncryption: isEncryption,
          Test: {
            allowDocumentUploadWithSubfolder: perms.allowDocumentUploadWithSubfolder !== undefined ? perms.allowDocumentUploadWithSubfolder : true,
            categoryCompanyLocations: [{ clientId: clientId, companyId: companyIdNum }],
            categoryId: '',
            createdBy: createdById,
            createdBy_Name: createdByName,
            createdByUserName: createdByName,
            description: null,
            effectivePermission: false,
            expandable: true,
            id: parentFolderId,
            isAllowDocumentUpload: perms.isAllowDocumentUpload !== undefined ? perms.isAllowDocumentUpload : true,
            isAllowFolderCreate: perms.isAllowSubFOlderCreate !== undefined ? perms.isAllowSubFOlderCreate : true,
            isAllowShare: perms.isAllowShare !== undefined ? perms.isAllowShare : true,
            isAllowSubFOlderCreate: perms.isAllowSubFOlderCreate !== undefined ? perms.isAllowSubFOlderCreate : true,
            isFolderDocumentNumbering: perms.isFolderDocumentNumbering || null,
            isFolderShared: perms.isFolderShared || null,
            isShareAllDocuments: perms.isShareAllDocuments !== undefined ? perms.isShareAllDocuments : true,
            isShareSubFolder: perms.isShareSubFolder !== undefined ? perms.isShareSubFolder : true,
            isTimeBound: perms.isTimeBound !== undefined ? perms.isTimeBound : true,
            level: 0,
            name: companyName,
            parentId: null,
            role: '',
            roleNames: perms.roleNames || '',
            shareAllDocumentWithSubfolder: perms.shareAllDocumentWithSubfolder !== undefined ? perms.shareAllDocumentWithSubfolder : true,
            userNames: null
          }
        };

        // Only send folderPath when explicitly enabled and non-empty
        if (isEnableFolderPath && folderPathValue) {
          payload.folderPath = folderPathValue;
        }

        const apiBase = resolveDmsBase();
        if (!apiBase) {
          throw new Error('API base URL not configured');
        }

        const apiUrl = `${apiBase}/Category`;
        const token = localStorage.getItem('session.dmsToken') || '';

        const response = await axios.post(apiUrl, payload, { headers: { Authorization: token } });
        const responseData = response.data;

        // Check if response contains error status (API returns 200 but with error statusCode in body)
        if (responseData && (responseData.statusCode >= 400 || responseData.statusCode < 0)) {
          const errorMessage = (responseData.messages && Array.isArray(responseData.messages) && responseData.messages.length > 0)
            ? responseData.messages.join('\n')
            : responseData.message || `API returned status code ${responseData.statusCode}`;

          const error = new Error(errorMessage);
          error.apiResponse = responseData; // Attach full response data
          error.statusCode = responseData.statusCode;
          error.messages = responseData.messages || [];
          throw error;
        }

        return responseData;
      } catch (error) {
        console.error(`❌ Failed to create folder ${folderName}:`, error);

        // Extract detailed error message from API response
        let errorMessage = `Failed to create folder "${folderName}"`;
        let apiResponse = null;
        let statusCode = null;
        let messages = [];

        // Check for attached API response (from 400+ status codes in body)
        if (error.apiResponse) {
          apiResponse = error.apiResponse;
          statusCode = error.statusCode || error.apiResponse.statusCode;
          messages = error.messages || error.apiResponse.messages || [];
          if (messages && Array.isArray(messages) && messages.length > 0) {
            errorMessage = messages.join('\n');
          }
        }
        // Check for Axios error response
        else if (error.response && error.response.data) {
          const data = error.response.data;
          apiResponse = data;
          statusCode = error.response.status;
          messages = data.messages || [];

          // Check for messages array (API error format)
          if (data.messages && Array.isArray(data.messages) && data.messages.length > 0) {
            errorMessage = data.messages.join('\n');
          }
          // Fallback to other common error formats
          else if (data.message) {
            errorMessage = data.message;
          }
          else if (data.error) {
            errorMessage = data.error;
          }
        }

        // Create enhanced error with extracted message and response data
        const enhancedError = new Error(errorMessage);
        enhancedError.originalError = error;
        enhancedError.folderName = folderName;
        enhancedError.apiResponse = apiResponse;
        enhancedError.statusCode = statusCode;
        enhancedError.messages = messages;
        throw enhancedError;
      }
    }

    /**
     * Helper: Fetch an existing folder by name and parent ID (for 409 conflict handling)
     * Calls backend API endpoint to query folder details
     */
    async function fetchExistingFolderByName(folderName, parentFolderId) {
      try {
        const apiBase = resolveDmsBase();
        if (!apiBase) {
          console.warn('⚠️ Cannot resolve API base URL');
          return null;
        }

        const token = localStorage.getItem('session.dmsToken') || '';
        const userData = JSON.parse(localStorage.getItem('userData') || '{}');
        const companyId = localStorage.getItem('session.selectedCompanyId') || userData?.userDetails?.companyId;
        const clientId = localStorage.getItem('session.clientid') || '';

        // Call dedicated API endpoint to fetch folder by name and parent
        const apiUrl = `${apiBase}/Category/GetFolderByNameAndParent`;
        const payload = {
          folderName: String(folderName || ''),
          parentFolderId: String(parentFolderId || ''),
          companyId: String(companyId || ''),
          clientId: String(clientId || '')
        };

        const response = await axios.post(apiUrl, payload, {
          headers: { Authorization: token }
        });

        if (response && response.data) {
          // Check for success status
          if (response.data.statusCode === 200 && response.data.folder && response.data.folder.id) {
            console.log(`✓ Found existing folder: ${response.data.folder.name} (ID: ${response.data.folder.id})`);
            return response.data.folder;
          } else if (response.data.statusCode === 404) {
            console.log(`ℹ️ Folder "${folderName}" not found`);
            return null;
          }
        }

        return null;
      } catch (err) {
        console.warn(`⚠️ Error fetching existing folder "${folderName}":`, err.message || err);
        return null;
      }
    }

    /**
     * Recursively create folder structure
     * @param {Array} folderTree - Array of folder tree nodes
     * @param {string} parentFolderId - Parent folder ID to create folders under
     * @param {Object} folderPathMap - Map to track folder paths to their IDs (for file uploads)
     * @param {string} parentPath - Current parent path (for building full paths)
     * @returns {Promise<Object>} - Map of folder paths to their IDs
     */
    async function createFoldersRecursively(folderTree, parentFolderId, folderPathMap = {}, parentPath = '', onFolderCreated = null, options = null) {
      const opts = options || null;
      if (opts && typeof opts._createdCount !== 'number') opts._createdCount = 0;

      const notifyFolderCreateFailed = (payload) => {
        try {
          if (opts && typeof opts.onFolderCreateFailed === 'function') {
            opts.onFolderCreateFailed(payload);
          }
        } catch (_) { }
      };

      for (const node of folderTree) {
        // Check for both 'folder' and 'directory' types (different sources use different naming)
        if (node.type === 'folder' || node.type === 'directory') {
          try {
            // If folderPath generation is enabled, wait for base path to load (best-effort).
            try {
              if (currentFolderPathLoadPromise) await currentFolderPathLoadPromise;
            } catch (_) { }

            // Resolve folder options from settings map (supports both per-folder and global applied settings)
            const folderNodeId = parentPath ? `${parentPath}/${node.name}` : node.name;
            const folderSettingsMenuApi = ensureAdmFolderSettingsMenuApi();
            const setting = (folderSettingsMenuApi && typeof folderSettingsMenuApi.getSettingForFolderId === 'function')
              ? folderSettingsMenuApi.getSettingForFolderId(folderNodeId)
              : (window.__admFolderSettings && window.__admFolderSettings[folderNodeId]) || { encryption: false, enablePath: true, customPath: '' };

            // Build full relative path for this folder (used for generated folderPath)
            const currentPath = parentPath ? `${parentPath}/${node.name}` : node.name;
            const relParts = String(currentPath || '').split('/').filter(Boolean);
            const generatedFolderPath = currentFolderPath ? path.join(currentFolderPath, ...relParts) : '';
            const customPathValue = (setting.customPath || '').toString().trim();

            const folderOptions = {
              IsEncryption: !!setting.encryption,
              isEnableFolderPath: !!setting.enablePath,
              // When Enable Folder Path is ON and no custom path is provided, send generated base+relative path.
              folderPath: (!!setting.enablePath && !customPathValue) ? generatedFolderPath : undefined,
              customPath: (setting.customPath || '').toString()
            };

            // Create the folder
            const response = await createFolderApi(node.name, parentFolderId, folderOptions);

            if (opts) {
              opts._createdCount++;
              const logEvery = Math.max(1, Number(opts.logEvery) || 250);
              const yieldEvery = Math.max(1, Number(opts.yieldEvery) || 60);
              if (opts.logger) {
                try {
                  opts.logger.log(`Success: folder creation ${opts._createdCount} (path: ${parentPath ? parentPath + '/' : ''}${node.name})`);
                } catch (_) { }
              }
              if (opts.yieldEvery && opts._createdCount % yieldEvery === 0) {
                // Let the renderer breathe on huge folder structures.
                try { await new Promise(r => setTimeout(r, 0)); } catch (_) { }
              }
            }

            // Toast: folder creation progress
            try {
              if (uploadFolderCreateTotal > 0) {
                uploadFolderCreateDone++;
                if (opts && opts.toastMode === 'concurrent') {
                  // Do not overwrite existing subtext (e.g., Failed/Skipped counts) with empty values.
                  updateUploadToastConcurrent((opts.toastTitle || 'Uploading…').toString(), opts.toastSubtext);
                } else {
                  showUploadToast('Creating folders', uploadFolderCreateDone, uploadFolderCreateTotal);
                }
              }
            } catch (_) { }

            // Extract the new folder ID from response
            // Adjust this based on your API response structure
            const newFolderId = response?.id || response?.categoryId || response?.data?.id;
            if (!newFolderId) {
              console.warn(`⚠️ Could not extract folder ID from response for: ${node.name}`);
              notifyFolderCreateFailed({
                type: 'folder',
                folderName: node && node.name,
                folderPathKey: currentPath,
                parentFolderId,
                parentPath,
                error: 'Folder created but no id returned by API.'
              });
              if (opts && opts.continueOnError) {
                continue;
              }
              throw new Error('Folder created but no id returned by API');
            }

            // Store folder path to ID mapping
            folderPathMap[currentPath] = newFolderId;


            // If this folder has children, create them recursively using the new folder ID
            if (node.children && node.children.length > 0) {
              await createFoldersRecursively(node.children, newFolderId, folderPathMap, currentPath, onFolderCreated, opts);
            }

            // Trigger callback if provided (e.g. to start uploading files for this folder immediately)
            if (typeof onFolderCreated === 'function') {
              try {
                onFolderCreated(newFolderId, currentPath);
              } catch (e) {
                console.error('Error in onFolderCreated callback:', e);
              }
            }
          } catch (error) {
            console.error(`❌ Failed to create folder "${node.name}":`, error);
            // Extract statusCode and messages from error or API response
            const statusCodeRaw = error.statusCode || (error.response && error.response.status) || (error.apiResponse && error.apiResponse.statusCode) || 'Unknown';
            const messages = error.messages || (error.apiResponse && error.apiResponse.messages) || [];
            const apiResponse = error.apiResponse || (error.response && error.response.data) || null;
            const statusCodeNum = (() => {
              const n = Number(statusCodeRaw);
              if (!Number.isNaN(n) && n > 0) return n;
              const n2 = Number(apiResponse && apiResponse.statusCode);
              if (!Number.isNaN(n2) && n2 > 0) return n2;
              return null;
            })();

            const currentPath = parentPath ? `${parentPath}/${node.name}` : node.name;

            // Check if this is a 409 (duplicate/already exists) error
            const is409Duplicate = statusCodeNum === 409 ||
              (statusCodeNum === 400 && messages && messages.some(msg => {
                const t = (msg || '').toString().toLowerCase();
                return t.includes('already contains') || t.includes('duplicate') || t.includes('already exists');
              }));

            // If it's a 409, extract the existing folder ID and use it for children
            let existingFolderId = is409Duplicate ? (apiResponse && (apiResponse.id || apiResponse.categoryId || apiResponse.data?.id)) : null;
            if (is409Duplicate && !existingFolderId) {
              try {
                const existingFolder = await fetchExistingFolderByName(node && node.name, parentFolderId);
                if (existingFolder && existingFolder.id) {
                  existingFolderId = String(existingFolder.id);
                }
              } catch (_) { }
            }

            if (existingFolderId) {
              // Toast/progress: count duplicates as processed so % reaches 100%.
              try {
                if (uploadFolderCreateTotal > 0) {
                  uploadFolderCreateDone++;
                  if (opts && opts.toastMode === 'concurrent') {
                    updateUploadToastConcurrent((opts.toastTitle || 'Uploading…').toString(), opts.toastSubtext);
                  }
                }
              } catch (_) { }

              // 409 error with existing folder ID - use it for children creation
              if (opts && opts.logger) {
                try {
                  opts.logger.log(`Using Existing: folder "${node.name}" (path: ${currentPath})`);
                } catch (_) { }
              }
              // Store existing folder ID in the path map so file uploads use this ID
              folderPathMap[currentPath] = existingFolderId;

              // Trigger callback for file uploads using the existing folder ID
              if (typeof onFolderCreated === 'function') {
                try {
                  onFolderCreated(existingFolderId, currentPath);
                } catch (e) {
                  console.error('Error in onFolderCreated callback for existing folder:', e);
                }
              }

              // Create children using the existing folder ID as parent
              if (node.children && node.children.length > 0) {
                try {
                  await createFoldersRecursively(node.children, existingFolderId, folderPathMap, currentPath, onFolderCreated, opts);
                } catch (childError) {
                  console.error(`❌ Failed to create children of existing folder "${node.name}":`, childError);
                  try {
                    if (opts && opts.logger && typeof opts.logger.error === 'function') {
                      opts.logger.error(`Failed to create children of existing folder "${node.name}"`, {
                        folderName: node && node.name,
                        existingId: existingFolderId,
                        message: childError && (childError.message || String(childError))
                      });
                    }
                  } catch (_) { }
                }
              }

              // Continue to next sibling folder - don't mark as complete failure, we're using the existing folder
              continue;
            }

            notifyFolderCreateFailed({
              statusCode: statusCodeNum || statusCodeRaw,
              type: 'folder',
              folderName: node && node.name,
              folderPathKey: currentPath,
              parentFolderId,
              parentPath,
              error: (error && (error.message || String(error))) || 'Unknown error',
              messages: messages,
              apiResponse: apiResponse
            });

            if (opts && opts.logger) {
              try {
                const errDetail = (error && (error.message || String(error))) || 'Unknown error';
                opts.logger.log(`Rejected: folder "${node.name}" creation failed (path: ${currentPath}) - Error: ${errDetail}`);
              } catch (_) { }
            }
            try {
              if (opts && opts.logger && typeof opts.logger.error === 'function') {
                opts.logger.error(`Failed to create folder "${node.name}"`, {
                  parentFolderId,
                  parentPath,
                  folderName: node && node.name,
                  message: error && (error.message || String(error))
                });
              }
            } catch (_) { }

            if (opts && opts.continueOnError) {
              // Skip this folder but still create its children with the current parent (not this failed folder)
              // This flattens the tree at the failure point
              if (node.children && node.children.length > 0) {
                try {
                  await createFoldersRecursively(node.children, parentFolderId, folderPathMap, parentPath, onFolderCreated, opts);
                } catch (childError) {
                  console.error(`❌ Failed to create children of skipped folder "${node.name}":`, childError);
                  try {
                    if (opts && opts.logger && typeof opts.logger.error === 'function') {
                      opts.logger.error(`Failed to create children of skipped folder "${node.name}"`, {
                        folderName: node && node.name,
                        message: childError && (childError.message || String(childError))
                      });
                    }
                  } catch (_) { }
                }
              }
              continue;
            }
            throw new Error(`Failed to create folder "${node.name}": ${error.message}`);
          }
        } else {
          // Some scanners wrap the tree in a synthetic root node (e.g., type: 'root').
          // Don't create a folder for it, but do recurse into its children.
          if (node && Array.isArray(node.children) && node.children.length > 0) {
            await createFoldersRecursively(node.children, parentFolderId, folderPathMap, parentPath, onFolderCreated, opts);
          }
        }
      }

      return folderPathMap;
    }

    async function createFoldersRecursivelyOnlyInsertMigration(folderTree, parentFolderId, folderPathMap = {}, parentPath = '', onFolderCreated = null, options = null) {
      const opts = options || null;
      if (opts && typeof opts._createdCount !== 'number') opts._createdCount = 0;

      const notifyFolderCreateFailed = (payload) => {
        try {
          if (opts && typeof opts.onFolderCreateFailed === 'function') {
            opts.onFolderCreateFailed(payload);
          }
        } catch (_) { }
      };

      for (const node of folderTree) {
        // Check for both 'folder' and 'directory' types (different sources use different naming)
        if (node.type === 'folder' || node.type === 'directory') {
          try {
            // If folderPath generation is enabled, wait for base path to load (best-effort).
            try {
              if (currentFolderPathLoadPromise) await currentFolderPathLoadPromise;
            } catch (_) { }

            // Resolve folder options from settings map (supports both per-folder and global applied settings)
            const folderNodeId = parentPath ? `${parentPath}/${node.name}` : node.name;
            const folderSettingsMenuApi = ensureAdmFolderSettingsMenuApi();
            const setting = (folderSettingsMenuApi && typeof folderSettingsMenuApi.getSettingForFolderId === 'function')
              ? folderSettingsMenuApi.getSettingForFolderId(folderNodeId)
              : (window.__admFolderSettings && window.__admFolderSettings[folderNodeId]) || { encryption: false, enablePath: true, customPath: '' };

            // Build full relative path for this folder (used for generated folderPath)
            const currentPath = parentPath ? `${parentPath}/${node.name}` : node.name;
            const relParts = String(currentPath || '').split('/').filter(Boolean);
            const generatedFolderPath = currentFolderPath ? path.join(currentFolderPath, ...relParts) : '';
            const customPathValue = (setting.customPath || '').toString().trim();

            const folderOptions = {
              IsEncryption: !!setting.encryption,
              isEnableFolderPath: !!setting.enablePath,
              // When Enable Folder Path is ON and no custom path is provided, send generated base+relative path.
              folderPath: (!!setting.enablePath && !customPathValue) ? generatedFolderPath : undefined,
              customPath: (setting.customPath || '').toString()
            };

            // Create the folder
            const response = await createFolderToInsertMigration(node.name, parentFolderId, folderOptions);
            let newFolderId = null;

            if (response && response.id) {
              // Folder was created or found successfully
              newFolderId = response.id;
            } else if (response && response.duplicate === true) {
              // Folder already exists - we need to find its ID
              const { findFolderByNameAndParent } = require('./addCategoryService');
              // Try to find existing folder ID
              // You might need to implement a function to search for folder by name and parent
              const existingFolder = await findFolderByNameAndParent(node.name, parentFolderId);
              if (existingFolder && existingFolder.id) {
                newFolderId = existingFolder.id;
              } else {
                console.warn(`❌ Could not find existing folder ID for duplicate "${node.name}", skipping...`);
                notifyFolderCreateFailed({
                  type: 'folder',
                  folderName: node && node.name,
                  folderPathKey: (parentPath ? `${parentPath}/${node.name}` : node.name),
                  parentFolderId,
                  error: `Folder already exists but its ID could not be resolved (duplicate).`
                });
                continue; // Skip this folder
              }
            } else if (response && response.error === true) {
              // Other error occurred, but we continue
              console.warn(`⚠️ Error creating folder "${node.name}": ${response.message || 'Unknown error'}. Skipping...`);
              notifyFolderCreateFailed({
                type: 'folder',
                folderName: node && node.name,
                folderPathKey: (parentPath ? `${parentPath}/${node.name}` : node.name),
                parentFolderId,
                error: (response && (response.message || response.error || response.messages)) ? String(response.message || response.error || response.messages) : 'Unknown error'
              });
              continue;
            }

            if (!newFolderId) {
              console.warn(`⚠️ No folder ID obtained for: ${node.name}, skipping...`);
              notifyFolderCreateFailed({
                type: 'folder',
                folderName: node && node.name,
                folderPathKey: (parentPath ? `${parentPath}/${node.name}` : node.name),
                parentFolderId,
                error: 'No folder ID obtained from folder create response.'
              });
              continue;
            }


            if (opts) {
              opts._createdCount++;
              const logEvery = Math.max(1, Number(opts.logEvery) || 250);
              const yieldEvery = Math.max(1, Number(opts.yieldEvery) || 60);
              if (opts.logger && (opts._createdCount === 1 || opts._createdCount % logEvery === 0)) {
                try {
                  opts.logger.log(`Folder created ${opts._createdCount} (sample path: ${parentPath ? parentPath + '/' : ''}${node.name})`);
                } catch (_) { }
              }
              if (opts.yieldEvery && opts._createdCount % yieldEvery === 0) {
                // Let the renderer breathe on huge folder structures.
                try { await new Promise(r => setTimeout(r, 0)); } catch (_) { }
              }
            }

            // Toast: folder creation progress
            try {
              if (uploadFolderCreateTotal > 0) {
                uploadFolderCreateDone++;
                if (opts && opts.toastMode === 'concurrent') {
                  // Do not overwrite existing subtext (e.g., Failed/Skipped counts) with empty values.
                  updateUploadToastConcurrent((opts.toastTitle || 'Uploading…').toString(), opts.toastSubtext);
                } else {
                  showUploadToast('Creating folders', uploadFolderCreateDone, uploadFolderCreateTotal);
                }
              }
            } catch (_) { }

            // Extract the new folder ID from response
            // Adjust this based on your API response structure
            // const newFolderId = response?.id || response?.categoryId || response?.data?.id;
            // if (!newFolderId) {
            //   console.warn(`⚠️ Could not extract folder ID from response for: ${node.name}`);
            //   continue;
            // }

            // Store folder path to ID mapping
            folderPathMap[currentPath] = newFolderId;


            // If this folder has children, create them recursively using the new folder ID
            if (node.children && node.children.length > 0) {
              await createFoldersRecursivelyOnlyInsertMigration(node.children, newFolderId, folderPathMap, currentPath, onFolderCreated, opts);
            }

            // Trigger callback if provided (e.g. to start uploading files for this folder immediately)
            if (typeof onFolderCreated === 'function') {
              try {
                onFolderCreated(newFolderId, currentPath);
              } catch (e) {
                console.error('Error in onFolderCreated callback:', e);
              }
            }
          } catch (error) {
            console.error(`❌ Failed to create folder "${node.name}":`, error);

            // Extract statusCode and messages from error or API response
            const statusCode = error.statusCode || (error.response && error.response.status) || (error.apiResponse && error.apiResponse.statusCode) || 'Unknown';
            const messages = error.messages || (error.apiResponse && error.apiResponse.messages) || [];
            const apiResponse = error.apiResponse || (error.response && error.response.data) || null;
            const currentPath = parentPath ? `${parentPath}/${node.name}` : node.name;

            // Check if this is a 409 (duplicate/already exists) error
            const is409Duplicate = statusCode === 409 ||
              (statusCode === 400 && messages && messages.some(msg =>
                msg.includes('already contains') ||
                msg.includes('duplicate') ||
                msg.includes('already exists')));

            // If it's a 409, extract the existing folder ID and use it for children
            const existingFolderId = is409Duplicate ? (apiResponse && apiResponse.id) : null;

            if (existingFolderId) {
              // 409 error with existing folder ID - use it for children creation
              console.log(`✅ Using existing folder "${node.name}" with ID: ${existingFolderId} (from 409 response, migration)`);

              // Store existing folder ID in the path map so file migrations use this ID
              folderPathMap[currentPath] = existingFolderId;

              // Notify about the duplicate (for logging/UI)
              notifyFolderCreateFailed({
                statusCode: statusCode,
                type: 'folder',
                folderName: node && node.name,
                folderPathKey: currentPath,
                parentFolderId,
                parentPath,
                id: existingFolderId, // Include the existing ID
                error: (error && (error.message || String(error))) || 'Folder already exists',
                messages: messages,
                apiResponse: apiResponse
              });

              // Trigger callback for file migrations using the existing folder ID
              if (typeof onFolderCreated === 'function') {
                try {
                  onFolderCreated(existingFolderId, currentPath);
                } catch (e) {
                  console.error('Error in onFolderCreated callback for existing folder (migration):', e);
                }
              }

              // Create children using the existing folder ID as parent
              if (node.children && node.children.length > 0) {
                try {
                  await createFoldersRecursivelyOnlyInsertMigration(node.children, existingFolderId, folderPathMap, currentPath, onFolderCreated, opts);
                } catch (childError) {
                  console.error(`❌ Failed to create children of existing folder "${node.name}" (migration):`, childError);
                  try {
                    if (opts && opts.logger && typeof opts.logger.error === 'function') {
                      opts.logger.error(`Failed to create children of existing folder "${node.name}"`, {
                        folderName: node && node.name,
                        existingId: existingFolderId,
                        message: childError && (childError.message || String(childError))
                      });
                    }
                  } catch (_) { }
                }
              }

              // Don't throw - we're using the existing folder
              continue;
            }

            // For non-409 errors, fail as normal
            notifyFolderCreateFailed({
              statusCode: statusCode,
              type: 'folder',
              folderName: node && node.name,
              folderPathKey: currentPath,
              parentFolderId,
              error: (error && (error.message || String(error))) || 'Unknown error',
              messages: messages,
              apiResponse: apiResponse
            });
            try {
              if (opts && opts.logger && typeof opts.logger.error === 'function') {
                opts.logger.error(`Failed to create folder "${node.name}"`, {
                  parentFolderId,
                  parentPath,
                  folderName: node && node.name,
                  message: error && (error.message || String(error))
                });
              }
            } catch (_) { }
            throw new Error(`Failed to create folder "${node.name}": ${error.message}`);
          }
        } else {
          // Some scanners wrap the tree in a synthetic root node (e.g., type: 'root').
          // Don't create a folder for it, but do recurse into its children.
          if (node && Array.isArray(node.children) && node.children.length > 0) {
            await createFoldersRecursivelyOnlyInsertMigration(node.children, parentFolderId, folderPathMap, parentPath, onFolderCreated, opts);
          }
        }
      }

      return folderPathMap;
    }



    /**
       * Handle upload for 'Folders Only' mode
       * This function will be called when user selects 'Folders Only' and clicks Upload
       */
    async function handleFoldersUpload(folder) {
      try {
        // Reset failures state for this run
        try { clearUploadFailuresState(); } catch (_) { }
        const failedItems = [];

        // Use globally stored currentFolder if available, fallback to passed folder parameter
        const targetFolder = currentFolder || folder;
        const targetFolderId = targetFolder?.id;

        if (!targetFolderId) {
          throw new Error('No target folder ID available for upload');
        }

        // Use stored folder tree (exists even for empty folders)
        let folderTree = selectedFolderTree;

        // Fallback: build from files if tree not stored (for backwards compatibility)
        if (!folderTree && selectedFiles && selectedFiles.length > 0) {
          folderTree = buildTreeFromFilePaths(selectedFiles);
        }

        if (!folderTree || folderTree.length === 0) {
          throw new Error('No folder structure selected. Please select a folder first.');
        }

        // Toast: folder creation progress
        uploadFolderCreateDone = 0;
        uploadFolderCreateTotal = countFoldersInTree(folderTree);
        showUploadToast('Creating folders', 0, uploadFolderCreateTotal);

        // Show loader while creating folders
        const loader = document.getElementById('admLoader');
        if (loader) {
          loader.style.display = 'flex';
        }

        try { setModalBusy(true); } catch (_) { }

        const runLogger = createMigrationRunLogger({
          enabled: true, writeToFile: true, prefix: 'FoldersOnly',
          dirName: 'dms-upload-logs', fileNamePrefix: 'adm-folders-only'
        });
        runLogger.log('Starting Folders Only upload...');

        // Create folders recursively starting from the target folder
        const folderPathMap = await createFoldersRecursively(folderTree, targetFolderId, {}, '', null, {
          continueOnError: true,
          logger: runLogger,
          onFolderCreateFailed: (p) => {
            try {
              failedItems.push({
                type: 'Folder',
                folderName: p && p.folderName ? String(p.folderName) : 'Unknown',
                folderPathKey: p && p.folderPathKey ? String(p.folderPathKey) : '',
                parentFolderId: p && p.parentFolderId ? String(p.parentFolderId) : null,
                error: p && p.error ? String(p.error) : 'Failed to create folder'
              });
            } catch (_) { }
          }
        });

        // Hide loader after success
        const loader2 = document.getElementById('admLoader');
        if (loader2) {
          loader2.style.display = 'none';
        }

        try { setModalBusy(false); } catch (_) { }

        // Completion toast: consistent success vs failed breakdown.
        try {
          const total = Math.max(0, Number(uploadFolderCreateTotal) || 0);
          const failed = Math.max(0, Number(failedItems.length) || 0);
          const ok = Math.max(0, total - failed);
          const title = failed > 0 ? 'Upload Failed' : 'Upload Success';
          showUploadToastOutcomeBreakdown(title, {
            foldersTotal: total,
            filesTotal: 0
          }, {
            folderFailed: failed,
            fileFailed: 0
          }, {
            foldersSuccess: ok,
            filesSuccess: 0
          });
        } catch (_) { }

        // If any folders failed, show failures grid and keep modal open for Retry Now.
        if (failedItems.length > 0) {
          try {
            showUploadFailuresGrid(failedItems);
          } catch (_) { }

          if (window.AddDocumentModal && window.AddDocumentModal.onUploadComplete) {
            window.AddDocumentModal.onUploadComplete(false);
          }

          // Do not close modal
          try { uploadInProgress = false; } catch (_) { }
          return false;
        }

        // Let the toast paint the final count before alert() blocks rendering.
        await flushUiPaint();

        alert(`✅ Success!\n\nFolder structure created successfully under: ${targetFolder.name || 'Selected Folder'}`);
        try { await runLogger.flush(); } catch (_) { }

        // Mark upload as complete
        if (window.AddDocumentModal && window.AddDocumentModal.onUploadComplete) {
          window.AddDocumentModal.onUploadComplete(true);
        }

        // Close modal after success
        closeAddDocumentModal();

        try { uploadInProgress = false; } catch (_) { }

        // Refresh folder tree if renderer has the function
        if (typeof window.refreshFolderTree === 'function') {
          window.refreshFolderTree({ targetFolderId: (typeof targetFolder !== "undefined" && targetFolder && targetFolder.id) ? targetFolder.id : ((typeof currentFolder !== "undefined" && currentFolder && currentFolder.id) ? currentFolder.id : (typeof targetFolderId !== "undefined" && targetFolderId ? targetFolderId : null)) });
        }

        return true;
      } catch (error) {
        // Hide loader on error
        const loader3 = document.getElementById('admLoader');
        if (loader3) {
          loader3.style.display = 'none';
        }

        console.error('❌ Folders upload failed:', error);
        alert('Internal Server Error: Folders migration failed. Please check logs for details.');
        migrationRunManager.writeError('Folders Migration Global Error:', error);

        if (window.AddDocumentModal && window.AddDocumentModal.onUploadComplete) {
          window.AddDocumentModal.onUploadComplete(false);
        }

        try { uploadInProgress = false; } catch (_) { }
        try { setModalBusy(false); } catch (_) { }

        return false;
      }
    }

    /**
     * Handle upload for 'Files Only' mode (existing functionality)
     * This function wraps the existing upload logic
     */
    async function handleFilesUpload(folder) {
      try {
        // Reset failures state for this run
        try { clearUploadFailuresState(); } catch (_) { }
        try { setUploadRetryActive(true); } catch (_) { }
        const runLogger = createMigrationRunLogger({
          enabled: true,
          writeToFile: true,
          prefix: 'FilesOnly',
          dirName: 'dms-upload-logs',
          fileNamePrefix: 'adm-files-only'
        });

        const failedItems = [];
        const targetFolder = currentFolder || folder;
        const targetFolderId = targetFolder?.id;
        if (!targetFolderId) throw new Error('No target folder ID available for upload');

        if (!selectedFiles || selectedFiles.length === 0) {
          throw new Error('No files selected');
        }

        const filesMetadata = getFilesMetadata();

        // Track uploaded files to prevent duplicates
        const uploadedFileKeys = new Set();

        // Show loader and disable UI while uploading.
        const loader = document.getElementById('admLoader');
        if (loader) loader.style.display = 'flex';
        try { setModalBusy(true); } catch (_) { }

        try { resetUploadBytesTracking(); } catch (_) { }
        uploadFileDone = 0;
        uploadFileTotal = selectedFiles.length;
        uploadBytesTotal = selectedFiles.reduce((s, f) => s + (Number(f?.size) || 0), 0);
        let failCount = 0;
        let skippedCount = 0;

        try {
          showFilesOnlyUploadToastProgress(0, uploadFileTotal, 0);
        } catch (_) { }

        try { resetUploadToastActiveFiles(); } catch (_) { }

        // Process uploads in parallel batches.
        // Files < 20MB are uploaded 6 in parallel.
        // Files >= 20MB (chunked) are serialized using a semaphore to avoid backend assembly races.
        const CONCURRENCY_LIMIT = 6;
        let nextFileIndex = 0;

        // Chunked-upload semaphore: the backend assembles chunks server-side and
        // has a race condition when multiple large files assemble simultaneously.
        // MAX_CONCURRENT_CHUNKED = 1 ensures we ONLY upload one chunked file at a time.
        let activeChunkedUploads = 0;
        const MAX_CONCURRENT_CHUNKED = 1;
        const chunkedWaiters = [];

        function acquireChunkedSlot() {
          if (activeChunkedUploads < MAX_CONCURRENT_CHUNKED) {
            activeChunkedUploads++;
            return Promise.resolve();
          }
          return new Promise(resolve => chunkedWaiters.push(resolve));
        }

        function releaseChunkedSlot() {
          if (chunkedWaiters.length > 0) {
            const next = chunkedWaiters.shift();
            next();
          } else {
            activeChunkedUploads--;
          }
        }

        async function uploadWorker() {
          while (nextFileIndex < selectedFiles.length) {
            const i = nextFileIndex++;
            const file = selectedFiles[i];

            // Skip if this file has already been uploaded
            const fileUniqueKey = `${file.name}::${file.size}`;
            if (uploadedFileKeys.has(fileUniqueKey)) {
              console.warn(`⚠️ Duplicate file skipped: ${file.name}`);
              uploadFileDone++;
              skippedCount++;
              continue;
            }
            uploadedFileKeys.add(fileUniqueKey);

            try {
              try { trackUploadToastFileStart(file); } catch (_) { }

              const isChunkedFile = (file.size || 0) > ADM_CHUNK_THRESHOLD;
              if (isChunkedFile) await acquireChunkedSlot();

              let result;
              try {
                result = await uploadFileToFolder(file, String(targetFolderId), filesMetadata, '/Document/uploadSaveChunk', (loaded) => {
                  try {
                    const key = getUploadToastFileKey(file);
                    if (key) {
                      uploadActiveBytesMap.set(key, loaded);
                      updateUploadToastConcurrent('Uploading…', '');
                    }
                  } catch (_) { }
                });
              } finally {
                if (isChunkedFile) releaseChunkedSlot();
              }
              const isResultSuccess = result && (result.success || result.statusCode === 200 || result.id || result.DocumentUrl);
              const isDuplicate = result && (result.skipped || result.duplicate);

              if (isResultSuccess) {
                if (isDuplicate) {
                  skippedCount++;
                  try {
                    runLogger.log(`Skipped: file already exists - ${file && file.name}`);
                  } catch (_) { }
                } else {
                  try {
                    runLogger.log(`Success: file uploaded - ${file && file.name}`);
                  } catch (_) { }
                }
              } else {
                throw new Error('Upload failed: server did not return a success response.');
              }
            } catch (e) {
              failCount++;
              const diskPath = (file && (file.path || file.fullPath || file.filePath || file.webkitRelativePath)) || '';
              const errMsg = normalizeErrorMessage(e) || 'Unknown error';
              failedItems.push({
                type: 'File',
                fileName: (file && file.name) ? String(file.name) : 'Unknown',
                diskPath: diskPath,
                path: diskPath,
                folderId: String(targetFolderId),
                endpoint: '/Document/uploadSaveChunk',
                fileRef: file,
                error: errMsg
              });

              try {
                runLogger.log(`Rejected: file upload failed - ${file && file.name} - Error: ${errMsg}`);
              } catch (_) { }
            } finally {
              try { trackUploadToastFileEnd(file); } catch (_) { }
              const key = getUploadToastFileKey(file);
              if (key) {
                uploadActiveBytesMap.delete(key);
                uploadBytesCompleted += (Number(file?.size) || 0);
              }
              uploadFileDone++;
              try {
                showFilesOnlyUploadToastProgress(uploadFileDone, uploadFileTotal, failCount, skippedCount);
              } catch (_) { }
            }
          }
        }

        // Start workers
        const workers = [];
        const workerCount = Math.min(CONCURRENCY_LIMIT, selectedFiles.length);
        for (let w = 0; w < workerCount; w++) {
          workers.push(uploadWorker());
        }
        await Promise.all(workers);


        try {
          showFilesOnlyUploadToastComplete(uploadFileTotal - failCount - skippedCount, uploadFileTotal, failCount, skippedCount);
        } catch (_) { }

        try { await runLogger.flush(); } catch (_) { }

        // Hide loader and re-enable UI
        try { if (loader) loader.style.display = 'none'; } catch (_) { }
        try { setModalBusy(false); } catch (_) { }

        // Mark upload as finished for modal state/guards
        try { uploadInProgress = false; } catch (_) { }

        if (failedItems.length > 0) {
          try { showUploadFailuresGrid(failedItems); } catch (_) { }
          if (window.AddDocumentModal && window.AddDocumentModal.onUploadComplete) {
            window.AddDocumentModal.onUploadComplete(false);
          }
          return false;
        }

        // Success
        if (window.AddDocumentModal && window.AddDocumentModal.onUploadComplete) {
          window.AddDocumentModal.onUploadComplete(true);
        }

        // Refresh folder tree/documents view if available (targeted refresh)
        if (typeof window.refreshFolderTree === 'function') {
          window.refreshFolderTree({ targetFolderId: (typeof currentFolder !== "undefined" && currentFolder && currentFolder.id) ? currentFolder.id : (typeof targetFolder !== "undefined" && targetFolder && targetFolder.id ? targetFolder.id : (typeof targetFolderId !== "undefined" && targetFolderId ? targetFolderId : null)) });
        }

        closeAddDocumentModal();
        return true;
      } catch (error) {
        console.error('❌ Files upload failed:', error);
        alert('Internal Server Error: Files migration failed. Please check logs for details.');
        migrationRunManager.writeError('Files Migration Global Error:', error);

        try {
          const loader = document.getElementById('admLoader');
          if (loader) loader.style.display = 'none';
        } catch (_) { }
        try { setModalBusy(false); } catch (_) { }
        try { uploadInProgress = false; } catch (_) { }

        if (window.AddDocumentModal && window.AddDocumentModal.onUploadComplete) {
          window.AddDocumentModal.onUploadComplete(false);
        }
        return false;
      }
    }

    /**
     * Handle upload for 'Folders With Files' mode
     * Creates folder structure first, then uploads files to their respective folders
     */
    /**
     * Handle upload for 'Folders With Files' mode
     * Creates folder structure first, then uploads files to their respective folders
     */
    async function handleFoldersWithFilesUpload(folder) {
      try {
        // Reset failures state for this run
        try { clearUploadFailuresState(); } catch (_) { }
        try { setUploadRetryActive(true); } catch (_) { }
        // Ensure per-run freshness for duplicate checks.
        // (Within a run, per-folder results are still cached to avoid repeated calls.)
        try {
          folderDocNamesCache.clear();
          folderDocNamesInFlight.clear();
        } catch (_) { }
        const failedItems = [];

        // Keep uploadFailuresState in sync during this run so toast failure counts are correct.
        const pushFailureItem = (it) => {
          try {
            failedItems.push(it);
            // Do not render the grid here; just keep counts/state current.
            uploadFailuresState.items = failedItems;
          } catch (_) { }
        };

        const runLogger = createMigrationRunLogger({
          enabled: true,
          writeToFile: true,
          prefix: 'FoldersWithFiles',
          dirName: 'dms-upload-logs',
          fileNamePrefix: 'adm-folders-with-files'
        });
        const t0 = Date.now();
        runLogger.log('Starting Folders With Files upload...');
        runLogger.log('Target folder:', (currentFolder || folder) && ((currentFolder || folder).name || (currentFolder || folder).id || (currentFolder || folder)));

        // Use globally stored currentFolder if available
        const targetFolder = currentFolder || folder;
        const targetFolderId = targetFolder?.id;

        if (!targetFolderId) {
          throw new Error('No target folder ID available for upload');
        }
        // Build folder tree from selected files
        let folderTree = selectedFolderTree;

        // Fallback: build from files if tree not stored
        if (!folderTree && selectedFiles && selectedFiles.length > 0) {
          folderTree = buildTreeFromFilePaths(selectedFiles);
        }

        if (!folderTree || folderTree.length === 0) {
          throw new Error('No folder structure found in selected files');
        }

        // Get file metadata
        const filesMetadata = getFilesMetadata();

        // Group files by their folder path
        const filesByFolder = {};
        const uploadedFileKeys = new Set(); // Track uploaded files to prevent duplicates

        for (const file of selectedFiles) {
          // Get folder path from webkitRelativePath
          let folderPath = '';

          if (file.webkitRelativePath) {
            const normalizedPath = file.webkitRelativePath.replace(/\\/g, '/');
            const pathParts = normalizedPath.split('/');
            pathParts.pop(); // Remove filename
            folderPath = pathParts.join('/');
          } else {
            console.warn(`   ⚠️ No webkitRelativePath found for ${file.name}`);
          }

          if (!filesByFolder[folderPath]) {
            filesByFolder[folderPath] = [];
          }

          // Create unique key for this file to prevent duplicate uploads
          const fileUniqueKey = `${folderPath}::${file.name}::${file.size}`;
          if (!uploadedFileKeys.has(fileUniqueKey)) {
            uploadedFileKeys.add(fileUniqueKey);
            filesByFolder[folderPath].push(file);
          } else {
            console.warn(`⚠️ Duplicate file detected and skipped: ${file.name} in ${folderPath || 'root'}`);
          }
        }

        try {
          const folderKeys = Object.keys(filesByFolder);
          runLogger.log('Grouped files by folder path. Folder buckets:', folderKeys.length);
        } catch (_) { }

        // Now that we know the actual grouped upload list, set the correct total.
        uploadFileTotal = Object.values(filesByFolder).reduce((s, arr) => s + (Array.isArray(arr) ? arr.length : 0), 0);
        uploadBytesTotal = Object.values(filesByFolder).reduce((s, arr) => s + (Array.isArray(arr) ? arr.reduce((sub, f) => sub + (Number(f?.size) || 0), 0) : 0), 0);

        // Reset progress counters for this run
        try { resetUploadBytesTracking(); } catch (_) { }
        uploadFileDone = 0;

        // Toast: folder creation progress
        uploadFolderCreateDone = 0;
        uploadFolderCreateTotal = countFoldersInTree(folderTree);

        runLogger.log('Total folders to create:', uploadFolderCreateTotal);
        runLogger.log('Total files to upload:', uploadFileTotal);

        // Toast context for this run
        try {
          uploadToastContext.mode = 'upload';
          uploadToastContext.baseFoldersTotal = Math.max(0, Number(uploadFolderCreateTotal) || 0);
          uploadToastContext.baseFilesTotal = Math.max(0, Number(uploadFileTotal) || 0);
        } catch (_) { }

        // Keep the modal open for this mode; close only after completion.
        // Show loader and disable UI while uploading.
        const loader = document.getElementById('admLoader');
        if (loader) loader.style.display = 'flex';
        try { setModalBusy(true); } catch (_) { }

        // Show initial combined toast (folders + files)
        updateUploadToastConcurrent('Uploading…', '');

        try { resetUploadToastActiveFiles(); } catch (_) { }

        // Track stats for the background process
        let successCount = 0;
        let failCount = 0;
        let skippedCount = 0;
        const uploadedFileKeysSet = new Set(); // Track uploaded files to prevent duplicates
        const errors = [];
        const allUploadPromises = [];
        let processedFiles = 0;
        const logEveryFiles = 200;

        // Determine root folder ID (the created folder corresponding to the scanned root node)
        // We'll resolve this *after* root creation or if we already have it.
        // Actually, for "Folders with Files", the root files go to the targetFolderId usually,
        // unless the tree *itself* has a single root folder that contains everything.
        // The previous logic used `rootFolderId` derived from `folderPathMap` which is populated during recursion.

        // We need a stable reference to the root folder ID logic.
        // In the recursive flow, we don't know the root ID until it's created.
        // But files at the "root" of the drop (empty folder path) should go to `targetFolderId` (the user selected folder).

        // Global concurrency control for "Folders With Files" mode
        let activeUploads = 0;
        const uploadQueue = [];
        const MAX_CONCURRENT_UPLOADS = 6;

        // Chunked-upload semaphore: the backend assembles chunks server-side and
        // has a race condition when multiple large files assemble simultaneously.
        // MAX_CONCURRENT_CHUNKED = 2 balances throughput vs collision risk.
        // (Was 6 = data loss; 1 = safe but slow; 2 = safe and ~2x faster for large batches)
        let activeChunkedUploads = 0;
        const MAX_CONCURRENT_CHUNKED = 1; // MUST be 1: backend assembly is not thread-safe
        const chunkedWaiters = []; // resolve callbacks waiting for a chunked slot

        function acquireChunkedSlot() {
          if (activeChunkedUploads < MAX_CONCURRENT_CHUNKED) {
            activeChunkedUploads++;
            return Promise.resolve();
          }
          return new Promise(resolve => chunkedWaiters.push(resolve));
        }

        function releaseChunkedSlot() {
          if (chunkedWaiters.length > 0) {
            const next = chunkedWaiters.shift();
            next(); // pass the slot directly to the next waiter
          } else {
            activeChunkedUploads--;
          }
        }

        async function processUploadQueue() {
          if (activeUploads >= MAX_CONCURRENT_UPLOADS || uploadQueue.length === 0) return;


          activeUploads++;
          const task = uploadQueue.shift();
          const { file, newFolderId, createdFolderPath } = task;

          // Create unique key for file deduplication
          const fileUniqueKey = `${createdFolderPath}::${file.name}::${file.size}`;

          // Skip if already uploaded
          if (uploadedFileKeysSet.has(fileUniqueKey)) {
            console.warn(`⚠️ Duplicate file skipped in upload: ${file.name}`);
            uploadFileDone++;
            skippedCount++;
            activeUploads--;
            processUploadQueue();
            return;
          }
          uploadedFileKeysSet.add(fileUniqueKey);

          try {
            try { trackUploadToastFileStart(file); } catch (_) { }

            // For large files, serialize assembly to avoid backend race condition.
            const isChunkedFile = (file.size || 0) > ADM_CHUNK_THRESHOLD;
            if (isChunkedFile) await acquireChunkedSlot();

            let result;
            try {
              result = await uploadFileToFolder(file, newFolderId, filesMetadata, '/Document/uploadSaveChunk', (loaded) => {
                try {
                  const key = getUploadToastFileKey(file);
                  if (key) {
                    uploadActiveBytesMap.set(key, loaded);
                    updateUploadToastConcurrent('Uploading…', '');
                  }
                } catch (_) { }
              });
            } finally {
              if (isChunkedFile) releaseChunkedSlot();
            }

            // Check if document was skipped (duplicate)
            const isResultSuccess = result && (result.success || result.statusCode === 200 || result.id || result.DocumentUrl);
            const isDuplicate = result && (result.skipped || result.duplicate);

            if (isResultSuccess) {
              if (isDuplicate) {
                skippedCount++;
                try {
                  runLogger.log(`Skipped: file already exists - ${file && file.name} (in ${createdFolderPath || 'root'})`);
                } catch (_) { }
              } else {
                successCount++;
                try {
                  runLogger.log(`Success: file uploaded - ${file && file.name} (in ${createdFolderPath || 'root'})`);
                } catch (_) { }
              }
            } else {
              throw new Error('Upload failed: server did not return a success response.');
            }
          } catch (error) {
            failCount++;
            const failedPath = (file && (file.path || file.fullPath || file.filePath || file.webkitRelativePath)) || '';
            const errMsg = normalizeErrorMessage(error) || 'Unknown error';
            try {
              runLogger.log(`Rejected: file upload failed - ${file && file.name} (in ${createdFolderPath || 'root'}) - Error: ${errMsg}`);
            } catch (_) { }
            errors.push({ file: (file && file.name) ? file.name : 'Unknown', path: failedPath, error: errMsg });
            try {
              const failureItem = {
                type: 'File',
                fileName: (file && file.name) ? String(file.name) : 'Unknown',
                folderPathKey: String(createdFolderPath || ''),
                diskPath: (file && file.path) ? String(file.path) : failedPath,
                path: (file && file.webkitRelativePath) ? String(file.webkitRelativePath) : failedPath,
                folderId: String(newFolderId),
                endpoint: '/Document/uploadSaveChunk',
                fileRef: file,
                error: errMsg
              };
              pushFailureItem(failureItem);
            } catch (_) { }
            try {
              runLogger.error('Upload failed:', {
                name: file && file.name,
                path: failedPath,
                folderPath: createdFolderPath,
                folderId: newFolderId,
                message: errMsg
              });
            } catch (_) { }
          } finally {
            try { trackUploadToastFileEnd(file); } catch (_) { }
            const key = getUploadToastFileKey(file);
            if (key) {
              uploadActiveBytesMap.delete(key);
              uploadBytesCompleted += (Number(file?.size) || 0);
            }
            uploadFileDone++;
            processedFiles++;
            if (processedFiles === 1 || processedFiles % logEveryFiles === 0) {
              try {
                runLogger.log(`Progress: files ${uploadFileDone}/${uploadFileTotal} | folders ${uploadFolderCreateDone}/${uploadFolderCreateTotal} | success=${successCount} failed=${failCount} skipped=${skippedCount}`);
              } catch (_) { }
            }
            try {
              const sub = failCount ? `Errors: ${failCount}` : '';
              updateUploadToastConcurrent('Uploading…', sub);
            } catch (_) { }

            activeUploads--;
            processUploadQueue();
          }
        }

        // Callback to trigger file uploads for a specific folder path
        const onFolderCreated = (newFolderId, createdFolderPath) => {
          const folderFiles = filesByFolder[createdFolderPath];
          if (folderFiles && folderFiles.length > 0) {
            try {
              runLogger.log(`Adding batch to queue: ${folderFiles.length} file(s) -> ${createdFolderPath || 'root'} (folderId=${newFolderId})`);
            } catch (_) { }

            // Add all files from this folder to the global queue
            folderFiles.forEach(file => {
              uploadQueue.push({ file, newFolderId, createdFolderPath });
            });

            // Try to start processing workers
            for (let i = 0; i < MAX_CONCURRENT_UPLOADS; i++) {
              processUploadQueue();
            }
          }
        };


        // Start the recursive creation process (which will trigger callbacks)
        // Note: files at the "root" (filesByFolder['']) need to be handled too.
        // If the folderTree has a root folder that effectively *is* the container for filesByFolder[''], 
        // then `createFoldersRecursively` will handle it.
        // BUT if the user dropped files *mixed* with folders at the top level, 
        // `createFoldersRecursively` only handles the *folders*.
        // The files at the very top level (folderPath === '') should be uploaded to `targetFolderId` immediately.

        if (filesByFolder[''] && filesByFolder[''].length > 0) {
          onFolderCreated(targetFolderId, '');
        }

        // Run folder creation
        // Helper: when a parent folder fails, show all descendant folders/files as blocked in the grid.
        const addBlockedDescendantsForFailedFolder = (failedPathKey) => {
          const prefix = String(failedPathKey || '').trim();
          if (!prefix) return;

          const seen = new Set();
          const pushItem = (obj) => {
            try {
              const k = `${String(obj.type || '')}::${String(obj.folderPathKey || obj.path || '')}::${String(obj.fileName || obj.folderName || '')}`.toLowerCase();
              if (seen.has(k)) return;
              seen.add(k);
              pushFailureItem(obj);
              // Note: Don't push to uploadFailuresState - deduplicate before showing grid
            } catch (_) { }
          };

          // Blocked folders: walk the subtree under the failed folder node.
          const node = findFolderNodeByPathKey(folderTree, prefix);
          if (node && Array.isArray(node.children) && node.children.length) {
            const stack = [];
            for (let i = node.children.length - 1; i >= 0; i--) {
              stack.push({ n: node.children[i], parent: prefix });
            }
            while (stack.length) {
              const { n, parent } = stack.pop();
              if (!n) continue;
              const t = (n.type || '').toString().toLowerCase();
              const isDir = t === 'folder' || t === 'directory';
              const isRoot = t === 'root';
              const name = (n.name || '').toString();
              const p = isDir ? (parent ? `${parent}/${name}` : name) : parent;
              if (isDir) {
                pushItem({
                  type: 'Folder',
                  folderName: name || 'Unknown',
                  folderPathKey: p,
                  parentFolderId: null,
                  blockedBy: prefix,
                  error: 'Blocked: parent folder creation failed'
                });
              }
              const kids = Array.isArray(n.children) ? n.children : [];
              if (kids.length) {
                const nextParent = isDir ? p : parent;
                for (let i = kids.length - 1; i >= 0; i--) {
                  stack.push({ n: kids[i], parent: nextParent });
                }
              }
            }
          }

          // Blocked files: add all files whose folder path is under this prefix.
          try {
            const keys = Object.keys(filesByFolder || {});
            for (const k of keys) {
              if (!k) continue;
              if (k === prefix || k.startsWith(prefix + '/')) {
                const arr = filesByFolder[k] || [];
                for (const f of arr) {
                  pushItem({
                    type: 'File',
                    fileName: (f && f.name) ? String(f.name) : 'Unknown',
                    folderId: null,
                    folderPathKey: k,
                    path: (f && f.webkitRelativePath) ? String(f.webkitRelativePath) : k,
                    fileRef: f,
                    blockedBy: prefix,
                    error: 'Blocked: parent folder creation failed'
                  });
                }
              }
            }
          } catch (_) { }
        };

        await createFoldersRecursively(folderTree, targetFolderId, {}, '', onFolderCreated, {
          logger: runLogger,
          logEvery: 250,
          yieldEvery: 60,
          toastMode: 'concurrent',
          toastTitle: 'Uploading…',
          continueOnError: true,
          onFolderCreateFailed: (p) => {
            try {
              console.log('Folder creation failed callback:', p);
              console.log('  → statusCode:', p?.statusCode);
              console.log('  → messages:', p?.messages);
              console.log('  → apiResponse:', p?.apiResponse);

              const folderName = p && p.folderName ? String(p.folderName) : 'Unknown';
              const folderPathKey = p && p.folderPathKey ? String(p.folderPathKey) : folderName;
              const statusCodeRaw = p?.statusCode || (p?.apiResponse?.statusCode);
              const statusCodeNum = (() => {
                const n = Number(statusCodeRaw);
                if (!Number.isNaN(n) && n > 0) return n;
                const n2 = Number(p?.apiResponse?.statusCode);
                if (!Number.isNaN(n2) && n2 > 0) return n2;
                return null;
              })();
              const messages = p?.messages || (p?.apiResponse?.messages) || [];
              const apiResponse = p?.apiResponse || null;

              // Check if this is a 409 (duplicate/already exists) error
              const is409Duplicate = statusCodeNum === 409 ||
                (statusCodeNum === 400 && messages && messages.some(msg => {
                  const t = (msg || '').toString().toLowerCase();
                  return t.includes('already contains') || t.includes('duplicate') || t.includes('already exists');
                }));

              // If it's a 409, check if the ID is in the response already
              if (is409Duplicate) {
                // Try to get ID from apiResponse first (the 409 response includes the folder object)
                const existingFolderId = (apiResponse && apiResponse.id) || (p && p.id);

                if (existingFolderId) {
                  // ✅ SUCCESS: We have the existing folder ID - this is NOT a failure
                  console.log(`✅ Using existing folder "${folderName}" with ID: ${existingFolderId} (from 409 response)`);
                  // Use the existing folder ID to upload files and create children
                  try { onFolderCreated(existingFolderId, folderPathKey); } catch (e) { console.error('Error triggering uploads for existing folder:', e); }
                  return; // ✅ Don't mark as failed - we successfully recovered and will continue processing
                }

                // ❌ FAILURE: 409 detected but no ID in response - can't proceed
                // Mark as failure with blocked descendants immediately, then attempt async recovery
                const failureItem = {
                  type: 'Folder',
                  folderName,
                  folderPathKey,
                  parentFolderId: p && p.parentFolderId ? String(p.parentFolderId) : null,
                  statusCode: statusCodeNum || statusCodeRaw,
                  messages: messages,
                  apiResponse: apiResponse,
                  error: 'Folder already exists but could not be accessed (no ID in response)',
                  onCreated: (newId, createdPath) => {
                    try { onFolderCreated(String(newId), String(createdPath || folderPathKey)); } catch (_) { }
                  }
                };
                pushFailureItem(failureItem);
                // Note: Don't push to uploadFailuresState - deduplicate before showing grid

                // Mark all descendants as blocked immediately
                try { addBlockedDescendantsForFailedFolder(folderPathKey); } catch (_) { }

                // Attempt async recovery (best-effort, non-blocking)
                try {
                  (async () => {
                    try {
                      const existingFolder = await fetchExistingFolderByName(folderName, p?.parentFolderId);
                      if (existingFolder && existingFolder.id) {
                        console.log(`✅ Found existing folder "${folderName}" with ID: ${existingFolder.id} (async recovery)`);
                        // Use the existing folder ID to upload files and create children
                        try { onFolderCreated(existingFolder.id, folderPathKey); } catch (e) { console.error('Error triggering uploads for existing folder:', e); }
                      } else {
                        console.warn(`⚠️ Could not find existing folder "${folderName}" despite 409 error`);
                      }
                    } catch (fetchErr) {
                      console.warn(`⚠️ Error fetching existing folder "${folderName}" (async):`, fetchErr.message || fetchErr);
                    }
                  })();
                } catch (e) {
                  console.error('Error starting async fetch for 409 duplicate:', e);
                }
              } else {
                // For non-409 errors, mark as failure and block descendants IMMEDIATELY
                const failureItem = {
                  type: 'Folder',
                  folderName,
                  folderPathKey,
                  parentFolderId: p && p.parentFolderId ? String(p.parentFolderId) : null,
                  statusCode: statusCodeNum || statusCodeRaw,
                  messages: messages,
                  apiResponse: apiResponse,
                  error: p && p.error ? String(p.error) : 'Failed to create folder',
                  onCreated: (newId, createdPath) => {
                    try { onFolderCreated(String(newId), String(createdPath || folderPathKey)); } catch (_) { }
                  }
                };
                pushFailureItem(failureItem);
                // Note: Don't push to uploadFailuresState - deduplicate before showing grid

                // Add blocked descendants IMMEDIATELY so the grid includes all children
                try { addBlockedDescendantsForFailedFolder(folderPathKey); } catch (_) { }
              }
            } catch (_) { }
          }
        });

        // Fix: Wait for all triggered file uploads to complete by monitoring the queue and active count
        while (activeUploads > 0 || uploadQueue.length > 0) {
          await new Promise(r => setTimeout(r, 200));
        }

        // Deduplicate failedItems before showing in grid
        const deduplicatedFailedItems = [];
        const seenKey = new Set();
        for (const item of failedItems) {
          if (item && item.type === 'File') {
            // Create unique key for file failures: file path + folder + error message
            const key = `${String(item.fileName || '')}::${String(item.folderPathKey || '')}::${String(item.error || '')}`.toLowerCase();
            if (!seenKey.has(key)) {
              seenKey.add(key);
              deduplicatedFailedItems.push(item);
            }
          } else if (item && item.type === 'Folder') {
            // For folders, create unique key differently
            const key = `${String(item.folderName || '')}::${String(item.folderPathKey || '')}`.toLowerCase();
            if (!seenKey.has(key)) {
              seenKey.add(key);
              deduplicatedFailedItems.push(item);
            }
          } else {
            deduplicatedFailedItems.push(item);
          }
        }

        const folderFailCount = deduplicatedFailedItems.filter(x => x && String(x.type || '').toLowerCase() === 'folder').length;
        runLogger.log('Folders With Files upload completed. Success:', successCount, 'Failed:', failCount, 'Skipped:', skippedCount, 'FolderCreateFailed:', folderFailCount, 'Elapsed ms:', Date.now() - t0);
        try { await runLogger.flush(); } catch (_) { }

        // Final completion logic
        const completedFolderFailed = deduplicatedFailedItems.filter(x => x && String(x.type || '').toLowerCase() === 'folder').length;
        const completedFileFailed = deduplicatedFailedItems.filter(x => x && String(x.type || '').toLowerCase() === 'file').length;
        const totalFailureCount = (completedFolderFailed || 0) + (completedFileFailed || 0);

        try {
          const fTot = Math.max(0, Number(uploadFolderCreateTotal) || 0);
          const fiTot = Math.max(0, Number(uploadFileTotal) || 0);
          const title = totalFailureCount > 0 ? 'Upload Failed' : 'Upload Success';
          // Success count should include skipped duplicates (409), since they are not failures.
          const filesSuccess = Math.max(0, fiTot - (completedFileFailed || 0));
          showUploadToastOutcomeBreakdown(title, {
            foldersTotal: fTot,
            filesTotal: fiTot
          }, {
            folderFailed: completedFolderFailed,
            fileFailed: completedFileFailed
          }, {
            filesSuccess: filesSuccess
          });
        } catch (_) { }

        await flushUiPaint();

        // Hide loader and re-enable UI
        try { if (loader) loader.style.display = 'none'; } catch (_) { }
        try { setModalBusy(false); } catch (_) { }

        // Show failures grid (if any) and keep modal open for Retry Now - use deduplicated list
        if (deduplicatedFailedItems.length > 0) {
          try { showUploadFailuresGrid(deduplicatedFailedItems); } catch (_) { }
        }

        // Close modal only after completion (success only)
        if (window.AddDocumentModal && window.AddDocumentModal.onUploadComplete) {
          window.AddDocumentModal.onUploadComplete(totalFailureCount === 0);
        }

        if (totalFailureCount === 0) {
          closeAddDocumentModal();
        }

        // Mark upload as finished for modal state/guards
        try { uploadInProgress = false; } catch (_) { }

        // Refresh folder tree if needed
        if (typeof window.refreshFolderTree === 'function') {
          window.refreshFolderTree({ targetFolderId: (typeof currentFolder !== "undefined" && currentFolder && currentFolder.id) ? currentFolder.id : (typeof targetFolder !== "undefined" && targetFolder && targetFolder.id ? targetFolder.id : (typeof targetFolderId !== "undefined" && targetFolderId ? targetFolderId : null)) });
        }

        return totalFailureCount === 0;

      } catch (error) {
        // Modal stays open in this mode; unblock UI and show error.
        console.error('❌ Folders With Files upload failed:', error);
        try {
          const runLogger = createMigrationRunLogger({
            enabled: true,
            writeToFile: true,
            prefix: 'FoldersWithFiles',
            dirName: 'dms-upload-logs',
            fileNamePrefix: 'adm-folders-with-files'
          });
          runLogger.error('Folders With Files upload failed:', error && (error.message || String(error)));
          await runLogger.flush();
        } catch (_) { }
        let errorMsg = error.message || 'Unknown error occurred';
        try {
          showUploadToastSummary('Upload failed', { foldersDone: 0, foldersTotal: 0, filesDone: 0, filesTotal: 0 }, errorMsg);
        } catch (_) { }

        try {
          const loader = document.getElementById('admLoader');
          if (loader) loader.style.display = 'none';
        } catch (_) { }
        try { setModalBusy(false); } catch (_) { }

        try { uploadInProgress = false; } catch (_) { }

        return false;
      }
    }

    async function handleFoldersMigrationUpload(folder) {
      const loader = document.getElementById('admLoader');
      const CompanyId = localStorage.getItem('session.selectedCompanyId') || localStorage.getItem('companyId') || '';

      try {
        if (loader) loader.style.display = 'flex';
        try { setModalBusy(true); } catch (_) { }

        const targetFolder = currentFolder || folder;
        const targetFolderId = targetFolder?.id;
        if (!targetFolderId) {
          throw new Error('No target folder ID available for migration upload');
        }

        const folderTree = selectedFolderTree;
        if (!folderTree || folderTree.length === 0) {
          throw new Error('Migration folder structure is not loaded.');
        }

        // updateUploadToastConcurrent('Generating Migration Payload…', '');

        const jsonFileName = `${targetFolderId}.json`;
        const payloadStr = JSON.stringify(folderTree, null, 2);

        // Check if we're in node environment
        const isRenderer = typeof window !== 'undefined';
        const FormDataCtor = isRenderer ? window.FormData : require('form-data');
        const formData = new FormDataCtor();

        // Convert to Buffer or Blob based on environment to be sent via FormData
        if (isRenderer && window.FormData === FormDataCtor) {
          const blob = new Blob([payloadStr], { type: 'application/json' });
          const fileObj = new File([blob], jsonFileName, { type: 'application/json' });
          formData.append('file', fileObj);
        } else {
          const blobBuffer = Buffer.from(payloadStr, 'utf8');
          formData.append('file', blobBuffer, jsonFileName);
        }

        const countFoldersAndFiles = (nodes) => {
          let folders = 0;
          let files = 0;
          if (!nodes) return { folders, files };
          const items = Array.isArray(nodes) ? nodes : [nodes];
          items.forEach(node => {
            const type = (node.type || '').toLowerCase();
            if (type === 'folder' || type === 'directory' || type === 'root') {
              if (type !== 'root') folders++;
            } else {
              files++;
            }
            if (node.children && Array.isArray(node.children)) {
              const res = countFoldersAndFiles(node.children);
              folders += res.folders;
              files += res.files;
            }
          });
          return { folders, files };
        };
        const counts = countFoldersAndFiles(folderTree);
        const totalItemsCount = counts.folders + counts.files;
        console.log('📊 True total items:', totalItemsCount, ' (Folders:', counts.folders, ' Files:', counts.files, ')');

        formData.append('companyId', String(CompanyId));
        formData.append('folderId', String(targetFolderId));
        formData.append('totalCount', String(totalItemsCount));
        formData.append('totalFolders', String(counts.folders));
        formData.append('totalFiles', String(counts.files));

        // updateUploadToastConcurrent('Sending to server…', '');

        const token = localStorage.getItem('session.dmsToken') || localStorage.getItem('dmsToken');
        if (!token) throw new Error('No authentication token available');
        const dmsApiBaseUrl = resolveDmsBase() || (window.config && window.config.DMS_API_BASE_URL) || localStorage.getItem('DMS_API_BASE_URL') || '';

        const axios = require('axios');
        let headers = {
          'Authorization': token
        };
        if (formData.getHeaders) {
          headers = { ...headers, ...formData.getHeaders() };
        }

        const endpoint = `${dmsApiBaseUrl}/upload-folder-structure`;
        console.log('Sending migration payload to:', endpoint);

        const response = await axios.post(endpoint, formData, {
          headers: headers,
          maxContentLength: Infinity,
          maxBodyLength: Infinity
        });

        if (response.status !== 200 && response.status !== 201) {
          throw new Error('Failed to upload folder structure: ' + JSON.stringify(response.data));
        }

        const progressId = response.data?.progressId;
        const isAlreadyDone = response.data?.isCompleted || response.data?.success || false;

        if (progressId && !isAlreadyDone) {
          uploadToastContext.mode = 'migration';
          uploadFolderCreateTotal = counts.folders;
          uploadFileTotal = counts.files;
          uploadFolderCreateDone = 0;
          uploadFileDone = 0;

          // updateUploadToastConcurrent('Migration sent successfully. Running in background...', '');

          // Success: Handover to global MigrationProgressManager and close modal
          if (window.MigrationProgressManager) {
            window.MigrationProgressManager.startTracking(progressId);
          }
          setTimeout(() => { closeAddDocumentModal(); }, 1000);
          return true;
        }

        // If no progressId is returned, or if it says it's already done
        /*
        if (typeof window.showMigrationBackgroundToastComplete === 'function') {
          window.showMigrationBackgroundToastComplete(true);
        } else {
          updateUploadToastConcurrent('Migration Success', '');
        }
        */

        setTimeout(() => {
          if (loader) loader.style.display = 'none';
          if (window.AddDocumentModal && window.AddDocumentModal.onUploadComplete) {
            window.AddDocumentModal.onUploadComplete(true);
          }
          closeAddDocumentModal();
        }, 1500);

        return true;
      } catch (error) {
        console.error('Migration failed:', error);
        if (loader) loader.style.display = 'none';
        try { setModalBusy(false); } catch (_) { }

        const errorMessage = error.message || String(error);
        // Requirement: Don't show the exact error on front end just show Internal Server Error
        alert(`❌ Error: Migration failed\n\nInternal Server Error`);

        // Excat error write in the log file
        try {
          const runLogger = createMigrationRunLogger({
            enabled: true, writeToFile: true, prefix: 'MigrationError',
            dirName: 'dms-upload-logs', fileNamePrefix: 'migration-error'
          });
          runLogger.error('Migration failed with exact error:', errorMessage);
          if (error.stack) runLogger.error('Stack trace:', error.stack);
          await runLogger.flush();
        } catch (_) { }

        if (window.AddDocumentModal && window.AddDocumentModal.onUploadComplete) {
          window.AddDocumentModal.onUploadComplete(false);
        }

        return false;
      } finally {
        try { uploadInProgress = false; } catch (_) { }
      }
    }
    function buildFilesFromMigrationTree(diskRootPath, rootNode) {
      const out = [];
      if (!diskRootPath || !rootNode) return out;
      const rootName = String(rootNode.name || '').trim() || 'Root';

      const normalizeOwnerName = (v) => {
        try {
          const raw = String(v || '').trim();
          if (!raw) return '';
          // Common formats: DOMAIN\User, COMPUTER\User
          const parts = raw.split('\\').filter(Boolean);
          return (parts.length ? parts[parts.length - 1] : raw).trim();
        } catch (_) {
          return '';
        }
      };

      const normalizeCreatedDate = (v) => {
        if (v === null || v === undefined) return '';
        if (v instanceof Date && !isNaN(v.getTime())) return v.toISOString();
        const s = String(v).trim();
        if (!s) return '';
        // Common scanner format: "YYYY-MM-DD HH:mm:ss". Convert to ISO-like "YYYY-MM-DDTHH:mm:ss".
        if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return s.replace(' ', 'T');
        return s;
      };

      const stack = [];
      const children = Array.isArray(rootNode.children) ? rootNode.children : [];
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({ node: children[i], relParts: [] });
      }

      while (stack.length) {
        const { node, relParts } = stack.pop();
        if (!node) continue;

        const t = node.type;
        const isDir = t === 'folder' || t === 'directory';
        const isFile = t === 'file';

        if (isDir) {
          const nextRel = relParts.concat([node.name || '']);
          const kids = Array.isArray(node.children) ? node.children : [];
          for (let i = kids.length - 1; i >= 0; i--) {
            stack.push({ node: kids[i], relParts: nextRel });
          }
          continue;
        }

        if (!isFile) continue;

        const fileName = node.name || 'Unnamed';
        const fullPath = path.join(diskRootPath, ...relParts, fileName);
        try {
          if (!fs.existsSync(fullPath)) {
            console.warn('⚠️ Migration: file not found on disk:', fullPath);
            continue;
          }

          const stats = fs.statSync(fullPath);
          if (!stats.isFile()) continue;

          // Lightweight entry: defer reading bytes until upload.
          const fileObj = {
            name: fileName,
            path: fullPath,
            size: stats.size,
            lastModified: stats.mtimeMs,
            webkitRelativePath: [rootName, ...relParts, fileName].filter(Boolean).join('/')
          };

          // Preserve CreatedDate from output.json for /Document/migrate-Doc
          try {
            const createdRaw = node && (node.created || node.CreatedDate || node.createdDate || node.created_at);
            const createdNorm = normalizeCreatedDate(createdRaw);
            if (createdNorm) {
              fileObj._migrationCreatedDate = createdNorm;
            }
          } catch (_) { }

          // Preserve Owner/Author from output.json for Migration
          try {
            const ownerRaw = node && (node.owner || node.Owner || node.createdBy || node.created_by);
            const ownerNorm = normalizeOwnerName(ownerRaw);
            if (ownerNorm) {
              fileObj._migrationOwner = ownerNorm;
            }
          } catch (_) { }

          out.push(fileObj);
        } catch (e) {
          console.warn('⚠️ Migration: failed to read file:', fullPath, e);
        }
      }

      return out;
    }

    /**
     * Upload a single file to a folder using uploadSave API
     * @param {File} file - File to upload
     * @param {string} folderId - Folder ID to upload to
     * @param {Object} filesMetadata - Metadata for all files
     * @returns {Promise<Object>} - API response
     */
    async function uploadFileToFolder(file, folderId, filesMetadata, apiPath = '/Document/uploadSaveChunk', onProgress = null) {
      try {
        const token = localStorage.getItem('session.dmsToken');
        const userData = JSON.parse(localStorage.getItem('userData'));
        const companyId = localStorage.getItem('session.selectedCompanyId');
        const clientId = userData?.userDetails?.ClientId || userData?.clientId || 'CL000001';

        if (!token) {
          throw new Error('No authentication token available');
        }

        const metaList = Array.isArray(filesMetadata) ? filesMetadata : [];
        const wantedKey = fileKey(file);
        const metadata = metaList.find(m => m && m.fileKey && String(m.fileKey) === String(wantedKey))
          || metaList.find(m => m && m.fileName === file.name && Number(m.fileSize) === Number(file.size))
          || {};

        const isMigration = String(apiPath || '').toLowerCase().includes('/document/migrate-doc');
        const isUploadSave = String(apiPath || '').toLowerCase().includes('/document/uploadSaveChunk');

        // folders-with-files + uploadSave: pre-check if document already exists in destination folder.
        // If it exists, skip without calling upload/save API.
        if (!isMigration && isUploadSave && uploadMode === 'folders-with-files') {
          const effectiveName = String((metadata && (metadata.name || metadata.documentName)) || (file && file.name) || '').trim();
          if (effectiveName) {
            try {
              const namesSet = await fetchFolderDocNamesLowerSet(folderId);
              if (namesSet && namesSet.has(effectiveName.toLowerCase())) {
                return {
                  success: true,
                  skipped: true,
                  duplicate: true,
                  message: `Document "${effectiveName}" already exists. Skipped.`,
                  statusCode: 200
                };
              }
            } catch (e) {
              // Non-blocking: if pre-check fails, proceed to upload.
              console.warn('⚠️ Pre-upload duplicate check failed; continuing with upload:', e?.message || e);
            }
          }
        }

        // For migration, we need to send to addDocument service instead
        if (isMigration) {
          return await handleMigrationUpload(file, folderId, metadata, userData, companyId, clientId, token);
        }

        // Original non-migration upload logic (uploadSave endpoint)
        const result = await handleStandardUpload(file, folderId, metadata, userData, companyId, clientId, token, apiPath, onProgress);

        // Update cache so subsequent files in the same run see the newly uploaded name.
        if (isUploadSave && uploadMode === 'folders-with-files') {
          try {
            const effectiveName = String((metadata && (metadata.name || metadata.documentName)) || (file && file.name) || '').trim();
            if (effectiveName && result && result.success && result.duplicate !== true && result.skipped !== true) {
              const key = String(folderId || '').trim();
              if (key) {
                const entry = folderDocNamesCache.get(key);
                const set = (entry && entry.namesSet instanceof Set) ? entry.namesSet : new Set();
                set.add(effectiveName.toLowerCase());
                folderDocNamesCache.set(key, { namesSet: set, fetchedAt: (entry && entry.fetchedAt) ? entry.fetchedAt : Date.now() });
              }
            }
          } catch (_) { }
        }

        return result;

      } catch (error) {
        console.error('Upload error:', error);
        const msg = normalizeErrorMessage(error) || (error && (error.message || String(error))) || 'Unknown error';

        // Treat HTTP 409 (duplicate) as skipped so the next process continues.
        try {
          const status = error?.statusCode || error?.response?.status || error?.apiResponse?.statusCode;
          if (Number(status) === 409) {
            return {
              success: true,
              skipped: true,
              duplicate: true,
              message: `Document "${(file && file.name) || 'Unknown'}" already exists. Skipped.`,
              statusCode: 200
            };
          }
        } catch (_) { }

        // Check if this is a "Document already exists" error - treat as skip, not failure
        const isDuplicateError = msg && (msg.includes('Document already exists') || msg.includes('already contains') || msg.includes('duplicate'));
        if (isDuplicateError) {
          // Return a skipped result instead of throwing
          return {
            success: true,
            skipped: true,
            duplicate: true,
            message: `Document "${(file && file.name) || 'Unknown'}" already exists. Skipped.`,
            statusCode: 200
          };
        }

        throw new Error(msg);
      }
    }
    const { addDocument } = require('./addDocumentService'); // Import the service

    // Helper function to read file as Buffer in browser/Electron

    async function handleMigrationUpload(file, folderId, metadata, userData, companyId, clientId, token) {
      try {
        const isRealFile = (typeof File !== 'undefined' && file instanceof File);
        const diskPath = (!isRealFile && file && typeof file.path === 'string') ? file.path : null;
        let diskStats = null;
        if (diskPath) {
          try { diskStats = fs.statSync(diskPath); } catch (_) { diskStats = null; }
        }
        const { checkDocumentExists } = require('../utils/checkDocumentExists/checkDocumentExists'); // Import the function
        // Check if document already exists before processing
        const documentExists = await checkDocumentExists(file.name, folderId, clientId, companyId, token);
        if (documentExists && documentExists.exists) {
          return {
            success: true,
            duplicate: true,
            message: `Document "${file.name}" already exists. Skipped.`,
            statusCode: 200
          };
        }

        // Determine file data - read as Buffer for Node.js
        let fileData = null;
        if (isRealFile) {
          // In browser/Electron environment
          fileData = await readFileAsBuffer(file);
        } else if (diskPath) {
          // Read from disk path (Node.js)
          fileData = await fs.promises.readFile(diskPath);
        }

        // Determine file size in bytes
        const fileSize = (file && file.size) || (diskStats && diskStats.size) || 0;

        const documentSizeKb = (() => {
          const bytes = Number((file && file.size) || (diskStats && diskStats.size) || 0) || 0;
          if (bytes <= 0) return 0;
          return Math.ceil(bytes / 1024);
        })();

        let createdDateToSend = '';
        try {
          createdDateToSend = (file && (file._migrationCreatedDate || file.createdDate || file.created)) || '';
          createdDateToSend = String(createdDateToSend || '').trim();
        } catch (_) {
          createdDateToSend = '';
        }

        let createdByAuthorNameToSend = '';
        try {
          createdByAuthorNameToSend = (file && (file._migrationOwner || file.owner)) || metadata?.CreatedByAuthorName || metadata?.createdByAuthorName || '';
          createdByAuthorNameToSend = String(createdByAuthorNameToSend || '').trim();
          if (createdByAuthorNameToSend.includes('\\')) {
            const parts = createdByAuthorNameToSend.split('\\').filter(Boolean);
            createdByAuthorNameToSend = (parts.length ? parts[parts.length - 1] : createdByAuthorNameToSend).trim();
          }
        } catch (_) {
          createdByAuthorNameToSend = '';
        }
        console.log('Migrate auth:', { createdByAuthorNameToSend, createdDateToSend });
        // Build the addDocument request payload
        const metatagValue = (metadata.tagNamesString && String(metadata.tagNamesString).trim())
          || (Array.isArray(metadata.tagNames) ? metadata.tagNames.filter(Boolean).join(',') : '')
          || (Array.isArray(metadata.tags) ? metadata.tags.filter(Boolean).join(',') : '');

        const requestPayload = {
          Id: uuidv4(),
          Name: metadata.name || metadata.documentName || file.name || path.basename(diskPath) || '',
          Url: file.name || path.basename(diskPath) || '',
          DocumentSize: documentSizeKb,
          FileData: '',
          FilePath: diskPath || '',
          CategoryId: folderId,
          CompanyId: parseInt(companyId) || 0,
          ClientId: clientId,
          DocumentType: metadata.documentType || 'Desktop Sync',
          Doc_Type: metadata.docType || 'Non-Confidential',
          CloudSlug: 'Server',
          Description: metadata.description || '',
          AccessType: 'Desktop',
          IsPersonal: false,
          DocumentMetaDatas: [{
            Id: '',
            DocumentId: '',
            Metatag: metatagValue || ''
          }],
          CreatedDate: new Date().toISOString(),
          CreatedByAuthorName: createdByAuthorNameToSend,
          CreatedAuthorDate: createdDateToSend || new Date().toISOString()
        };

        const userId = userData?.userDetails?.userDetails?.Id || userData?.id || '00000000-0000-0000-0000-000000000000';
        // Get user info from localStorage
        const userInfo = {
          Id: userId || '',
          Name: userData?.userDetails?.userDetails?.Name || userData?.name || ''
        };

        // Call the addDocument service DIRECTLY
        const result = await withUploadRetry(
          () => addDocument(requestPayload, userInfo),
          {
            onRetry: (attempt, delayMs, err) => {
              console.warn(
                `[Migration] Upload retry ${attempt}/4 for "${file.name}" in ${delayMs}ms — ` +
                `${err && err.message ? err.message : err}`
              );
            }
          }
        );

        if (result.success) {
          return result;
        } else if (result.duplicate) {
          // Document was a duplicate, skip it
          return {
            success: true,
            duplicate: true,
            message: result.messages?.[0] || 'Document already exists',
            statusCode: 200
          };
        } else {
          throw new Error(result.messages?.[0] || 'Migration upload failed');
        }

      } catch (error) {
        console.error('❌ Migration upload error:', error);
        throw error;
      }
    }

    function readFileAsBuffer(file) {
      if (typeof window === 'undefined') {
        // Node.js environment
        return fs.promises.readFile(file.path || file);
      } else {
        // Browser/Electron environment
        return new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => {
            const arrayBuffer = reader.result;
            const buffer = Buffer.from(arrayBuffer);
            resolve(buffer);
          };
          reader.onerror = reject;
          reader.readAsArrayBuffer(file);
        });
      }
    }

    // Constants for Chunked Upload
    const ADM_CHUNK_SIZE = 1024 * 1024 * 20; // 20MB chunks for maximum throughput
    const ADM_CHUNK_THRESHOLD = 1024 * 1024 * 20; // Use chunking for files > 20MB
    const ADM_SINGLE_CONCURRENCY_THRESHOLD = 1024 * 1024 * 20; // Use sequential upload for all chunked files to avoid backend assembly issues
    const ADM_MAX_CONCURRENT_CHUNKS = 8; // Increased: files are now serial, so max out per-file chunk throughput

    // Original handleStandardUpload function (your existing uploadSave logic)
    async function handleStandardUpload(file, folderId, metadata, userData, companyId, clientId, token, apiPath, onProgress) {
      const UPLOAD_SAVE_TIMEOUT_MS = 0;
      const isRenderer = typeof window !== 'undefined';
      const FormDataCtor = isRenderer ? window.FormData : require('form-data');
      const formData = new FormDataCtor();

      // Helper to handle both window.FormData and Node.js form-data
      const appendToForm = (key, val) => {
        if (isRenderer) formData.append(key, val);
        else formData.append(key, String(val));
      };

      let uploadFile = file;
      let fileStream = null;
      let fileSize = 0;
      let fileName = metadata.name || metadata.documentName || (file && file.name) || '';

      try {
        const isFileObj = (typeof File !== 'undefined' && uploadFile instanceof File);
        const p = uploadFile && typeof uploadFile.path === 'string' ? uploadFile.path : null;

        if (p && fs.existsSync(p)) {
          // Use Buffer from disk - safest for Axios in renderer
          const st = fs.statSync(p);
          fileSize = st.size;
          fileStream = fs.readFileSync(p);
          if (!fileName) fileName = path.basename(p);
        } else if (isFileObj) {
          // Fallback for browser-selected files (less frequent in this app)
          fileSize = uploadFile.size;
          // We still have to convert to buffer because standard File doesn't easily stream in Node's form-data
          const arrayBuffer = await uploadFile.arrayBuffer();
          fileStream = Buffer.from(arrayBuffer);
        } else {
          throw new Error('Unable to resolve file source for upload');
        }


        const normalizeCreatedAuthorDateForUpload = (v) => {
          try {
            if (!v) return '';
            const d = new Date(v);
            if (isNaN(d.getTime())) return '';
            return d.toISOString();
          } catch {
            return '';
          }
        };

        const resolveCreatedAuthorFieldsForUpload = async (srcFile) => {
          try {
            const mode = String(uploadMode || '');
            const isFilesOnly = mode === 'files';
            const isFoldersWithFiles = mode === 'folders-with-files';

            if (!isFilesOnly && !isFoldersWithFiles) {
              return { authorName: '', authorDate: '' };
            }

            if (isFoldersWithFiles) {
              const authorName = normalizeWindowsOwnerDisplayName(srcFile && (srcFile.owner || srcFile._scannerOwner || srcFile.fsOwner || srcFile._fsOwner))
                || String((srcFile && (srcFile.owner || srcFile._scannerOwner || srcFile.fsOwner || srcFile._fsOwner)) || '').trim();
              const authorDate = normalizeCreatedAuthorDateForUpload(srcFile && (srcFile.created || srcFile._scannerCreated || srcFile.createdDate || srcFile._fsCreatedAt));
              return { authorName: authorName || '', authorDate: authorDate || '' };
            }

            // Files Only: ensure we have meta; if not present, resolve now.
            const p = srcFile && typeof srcFile.path === 'string' ? srcFile.path : null;
            const key = fileKey(srcFile);
            selectedFilesMeta[key] = selectedFilesMeta[key] || {};
            const meta = selectedFilesMeta[key];

            if (p) {
              if (!meta.fsCreatedAt) {
                const d = await getPreferredCreatedDateForFilesOnly(p);
                if (d) meta.fsCreatedAt = d.toISOString();
              }
              if (!meta.fsAuthorName) {
                const authorProp = await getWindowsFileAuthorFromProperties(p, { timeoutMs: 6000 });
                if (authorProp) meta.fsAuthorName = authorProp;
              }
              if (!meta.fsOwner) {
                const owner = await getWindowsFileOwner(p, { timeoutMs: 4500 });
                if (owner) meta.fsOwner = owner;
              }
            }

            const authorName = (
              normalizeWindowsOwnerDisplayName(meta.fsAuthorName) || String(meta.fsAuthorName || '').trim()
              || normalizeWindowsOwnerDisplayName(meta.fsOwner) || String(meta.fsOwner || '').trim()
            );
            const authorDate = normalizeCreatedAuthorDateForUpload(meta.fsCreatedAt);
            return { authorName: authorName || '', authorDate: authorDate || '' };
          } catch (_) {
            return { authorName: '', authorDate: '' };
          }
        };

        // Extract author metadata early so it's available for both standard and chunked uploads
        const { authorName, authorDate } = await resolveCreatedAuthorFieldsForUpload(file);
        metadata.createdByAuthorName = authorName || '';
        metadata.createdAuthorDate = authorDate || '';

        // Check if we should use chunked upload
        if (fileSize > ADM_CHUNK_THRESHOLD) {
          return await handleChunkedUpload(file, fileSize, fileName, folderId, metadata, userData, companyId, clientId, token, onProgress);
        }
      } catch (convErr) {
        console.error('Upload file source resolution failed:', convErr);
        throw convErr;
      }

      appendToForm('accessType', 'Desktop');
      appendToForm('name', fileName);
      appendToForm('url', fileName);
      appendToForm('documentSize', fileSize);
      appendToForm('extension', fileName.split('.').pop().toLowerCase());
      appendToForm('cloudSlug', selectedStorage === 'cloud' ? 'Google' : selectedStorage === 'azure' ? 'Blob' : selectedStorage === 'dropbox' ? 'Dropbox' : 'Server');
      appendToForm('categoryId', folderId);
      appendToForm('documentType', 'Desktop Sync');
      appendToForm('doc_Type', metadata.documentType || 'Non-Confidential');
      appendToForm('companyId', companyId);
      appendToForm('clientId', clientId);
      appendToForm('isPersonal', 'false');
      appendToForm('folderId', folderId);
      appendToForm('description', metadata.description || '');


      // Use pre-resolved metadata
      appendToForm('createdByAuthorName', metadata.createdByAuthorName || '');
      appendToForm('createdAuthorDate', metadata.createdAuthorDate || '');

      // Add document metadata tags as single-entry comma-separated string
      const metatagValue = (metadata.tagNamesString && String(metadata.tagNamesString).trim())
        || (Array.isArray(metadata.tagNames) ? metadata.tagNames.filter(Boolean).join(',') : '')
        || (Array.isArray(metadata.tags) ? metadata.tags.filter(Boolean).join(',') : '');

      const documentMetaDatas = [{
        id: '',
        documentId: '',
        metatag: metatagValue || ''
      }];

      appendToForm('documentMetaDatas', JSON.stringify(documentMetaDatas));


      // Binary file data should be last for some backend parsers
      if (isRenderer) {
        formData.append('files', new window.Blob([fileStream]), fileName);
      } else {
        formData.append('files', fileStream, { filename: fileName, contentType: 'application/octet-stream' });
      }

      const apiUrl = `${resolveDmsBase()}${apiPath}`;
      const headers = { 'Authorization': token };

      if (!isRenderer && typeof formData.getHeaders === 'function') {
        Object.assign(headers, formData.getHeaders());
      }

      const response = await withUploadRetry(
        () => axios.post(apiUrl, formData, {
          headers: headers,
          timeout: UPLOAD_SAVE_TIMEOUT_MS,
          maxContentLength: Infinity,
          maxBodyLength: Infinity,
          onUploadProgress: (progressEvent) => {
            if (onProgress && progressEvent.total) {
              onProgress(progressEvent.loaded);
            }
          }
        }),
        {
          onRetry: (attempt, delayMs, err) => {
            console.warn(`[Upload] HTTP ${err?.response?.status || '?'} — retry ${attempt}/4`);
          }
        }
      );

      // Check if document already exists (duplicate)
      const isDuplicateError = response.data?.messages && Array.isArray(response.data.messages) &&
        response.data.messages.some(msg =>
          msg && (msg.toLowerCase().includes('already exists') ||
            msg.toLowerCase().includes('duplicate') ||
            msg.toLowerCase().includes('already contains')));

      if (isDuplicateError) {
        // Return skipped status for duplicate documents
        return {
          success: true,
          skipped: true,
          duplicate: true,
          statusCode: 200,
          message: response.data?.messages?.[0] || 'Document already exists'
        };
      }

      const isSuccess = (response.status === 200 || response.data?.statusCode === 200) &&
        (response.data?.success !== false);

      if (isSuccess) {
        return response.data;
      } else {
        const errorDetail = response.data?.message || (response.data?.messages && response.data.messages[0]) || 'Upload failed';
        console.error('❌ Upload failed - backend error:', errorDetail);
        throw new Error(errorDetail);
      }
    }

    /**
     * Handle chunked upload for large files
     */
    async function handleChunkedUpload(file, fileSize, fileName, folderId, metadata, userData, companyId, clientId, token, onProgress) {
      const totalChunks = Math.ceil(fileSize / ADM_CHUNK_SIZE);
      const fileId = uuidv4();
      const NodeFormData = require('form-data');
      const apiUrl = `${resolveDmsBase()}/Document/uploadSaveChunk`;

      const metatagValue = (metadata.tagNamesString && String(metadata.tagNamesString).trim())
        || (Array.isArray(metadata.tagNames) ? metadata.tagNames.filter(Boolean).join(',') : '')
        || (Array.isArray(metadata.tags) ? metadata.tags.filter(Boolean).join(',') : '');

      const documentMetaDatas = [{
        id: '',
        documentId: '',
        metatag: metatagValue || ''
      }];

      let uploadedBytes = 0;

      const uploadChunk = async (chunkIndex, fileHandle) => {
        const start = chunkIndex * ADM_CHUNK_SIZE;
        const end = Math.min(start + ADM_CHUNK_SIZE, fileSize);
        const chunkLength = end - start;

        // Read chunk from disk or File object into Buffer
        let chunkData;
        const p = file && typeof file.path === 'string' ? file.path : null;
        if (fileHandle) {
          chunkData = Buffer.alloc(chunkLength);
          await fileHandle.read(chunkData, 0, chunkLength, start);
        } else if (p && fs.existsSync(p)) {
          // Fallback if no handle (should not happen with current logic)
          chunkData = await fs.promises.readFile(p);
          chunkData = chunkData.slice(start, end);
        } else {
          const blob = file.slice(start, end);
          const arrayBuffer = await blob.arrayBuffer();
          chunkData = Buffer.from(arrayBuffer);
        }

        // Calculate checksum for chunk
        let checksum = '';
        try {
          checksum = crypto.createHash('md5').update(chunkData).digest('hex');
        } catch (_) { }

        const isRenderer = typeof window !== 'undefined';
        const FormDataCtor = isRenderer ? window.FormData : require('form-data');
        const formData = new FormDataCtor();

        // Metadata first
        const appendToForm = (key, val) => {
          if (isRenderer) formData.append(key, val);
          else formData.append(key, String(val));
        };

        appendToForm('isChunked', 'true');
        appendToForm('fileId', fileId);
        appendToForm('chunkIndex', chunkIndex.toString());
        appendToForm('totalChunks', totalChunks.toString());
        appendToForm('checksum', checksum);
        appendToForm('accessType', 'Desktop');
        appendToForm('name', fileName);
        appendToForm('url', fileName);
        appendToForm('documentSize', fileSize);
        appendToForm('extension', fileName.split('.').pop().toLowerCase());
        appendToForm('cloudSlug', selectedStorage === 'cloud' ? 'Google' : selectedStorage === 'azure' ? 'Blob' : selectedStorage === 'dropbox' ? 'Dropbox' : 'Server');
        appendToForm('categoryId', folderId);
        appendToForm('documentType', 'Desktop Sync');
        appendToForm('doc_Type', metadata.documentType || 'Non-Confidential');
        appendToForm('companyId', companyId);
        appendToForm('clientId', clientId);
        appendToForm('isPersonal', 'false');
        appendToForm('folderId', folderId);
        appendToForm('description', metadata.description || '');
        appendToForm('createdByAuthorName', metadata.createdByAuthorName || '');
        appendToForm('createdAuthorDate', metadata.createdAuthorDate || '');
        appendToForm('documentMetaDatas', JSON.stringify(documentMetaDatas));

        // File chunk last
        if (isRenderer) {
          formData.append('files', new window.Blob([chunkData]), fileName);
        } else {
          formData.append('files', chunkData, { filename: fileName, contentType: 'application/octet-stream', knownLength: chunkLength });
        }

        const headers = { 'Authorization': token };
        if (!isRenderer && typeof formData.getHeaders === 'function') {
          Object.assign(headers, formData.getHeaders());
        }

        const response = await withUploadRetry(
          () => axios.post(apiUrl, formData, {
            headers: headers,
            maxContentLength: Infinity,
            maxBodyLength: Infinity,
          }),
          {
            onRetry: (attempt, delayMs, err) => {
              console.warn(`[Chunk ${chunkIndex}] Retry ${attempt}/4`);
            }
          }
        );

        uploadedBytes += chunkLength;
        if (onProgress) {
          onProgress(uploadedBytes);
        }

        return response.data;
      };

      let lastResponse = null;
      let fileHandle = null;

      try {
        const p = file && typeof file.path === 'string' ? file.path : null;
        if (p && fs.existsSync(p)) {
          fileHandle = await fs.promises.open(p, 'r');
        }

        // High-performance Async Upload (Worker Pool / Sliding Window)
        // For large files (e.g. 80MB+), we use single concurrency to avoid backend assembly race conditions.
        const currentMaxConcurrency = fileSize >= ADM_SINGLE_CONCURRENCY_THRESHOLD ? 1 : ADM_MAX_CONCURRENT_CHUNKS;
        const queue = Array.from({ length: totalChunks }, (_, i) => i);
        const workers = Array.from({ length: Math.min(currentMaxConcurrency, totalChunks) }, async () => {
          while (queue.length > 0) {
            const idx = queue.shift();
            const res = await uploadChunk(idx, fileHandle);

            // Critical Fix: The chunk that triggers assembly in the backend returns the actual file object.
            // We must find and return THAT response, not just the last index piece.
            const data = res?.data || res;
            const isFinalResult = data && (data.id || data.DocumentUrl || data.documentUrl);
            const isAssembling = data?.message?.includes('assembly');

            if (isFinalResult) {
              lastResponse = res;
            } else if (isAssembling && (!lastResponse || !lastResponse.id)) {
              lastResponse = res;
            } else if (!lastResponse || idx === totalChunks - 1) {
              if (!lastResponse || !lastResponse.id) lastResponse = res;
            }
          }
        });
        await Promise.all(workers);
      } finally {
        if (fileHandle) {
          try { await fileHandle.close(); } catch (_) { }
        }
      }

      // Final Validation: Ensure all chunks were delivered and the server accepted them.
      // The backend may return an assembly/processing message without an `id` (async assembly),
      // so we accept: explicit id/url, status 200, success flag, or assembly-in-progress messages.
      // We only throw on a genuinely null/error response.
      const finalData = lastResponse?.data || lastResponse;
      const hasId = finalData && (finalData.id || finalData.DocumentUrl || finalData.documentUrl);
      const isDuplicate = finalData && (finalData.duplicate || finalData.skipped);
      const hasStatus200 = finalData && (finalData.statusCode === 200 || finalData.success === true);
      const isAssemblyMsg = finalData && finalData.message &&
        /(assembl|processing|already started|uploadedC|chunk received)/i.test(String(finalData.message));
      const isErrorCode = finalData && finalData.statusCode && Number(finalData.statusCode) >= 400;

      if (!lastResponse) {
        console.error('❌ Chunked upload: no response received from server for any chunk.');
        throw new Error('Chunked upload failed: server did not respond to any chunk.');
      }

      if (isErrorCode) {
        const msg = (finalData.messages && finalData.messages[0]) || finalData.message || `Server error ${finalData.statusCode}`;
        console.error('❌ Chunked upload: server returned error code:', finalData.statusCode, msg);
        throw new Error(msg);
      }

      if (!hasId && !isDuplicate && !hasStatus200 && !isAssemblyMsg) {
        console.warn('⚠️ Chunked upload: no document ID in final response, treating as success. Response:', lastResponse);
      }

      // Always normalize the return to include success:true so callers (handleFilesUpload,
      // handleFoldersWithFilesUpload) can reliably detect success without needing id/DocumentUrl.
      // Assembly responses don't carry an id — the backend saves asynchronously.
      if (isDuplicate) {
        return { success: true, skipped: true, duplicate: true, statusCode: 200 };
      }
      const returnId = finalData && (finalData.id || finalData.DocumentUrl || finalData.documentUrl);
      return {
        success: true,
        statusCode: 200,
        ...(returnId ? { id: finalData.id, DocumentUrl: finalData.DocumentUrl || finalData.documentUrl } : {}),
        _raw: lastResponse
      };
    }

    // Helper function to generate file key
    function fileKey(file) {
      if (!file) return '';

      // Prefer the per-addition instance id (set in handleFileSelection).
      // This avoids reusing metadata (like renamed name) when the same file is added again.
      const instanceId = file.__admInstanceId ? String(file.__admInstanceId) : '';

      const pathPart = file.path ? String(file.path) : '';
      const namePart = file.name ? String(file.name) : '';
      const sizePart = (typeof file.size === 'number') ? String(file.size) : '0';
      const stable = pathPart ? `${pathPart}:${sizePart}` : (namePart ? `${namePart}:${sizePart}` : JSON.stringify(file));

      return instanceId ? `${instanceId}::${stable}` : stable;
    }

    /**
     * Setup button handlers
     * Note: Uses onclick assignment (not addEventListener) to prevent duplicate handlers on modal reopen
     */
    function setupButtonHandlers(folder) {
      const choose = document.getElementById('admChoose');
      const clearBtn = document.getElementById('admClear');
      const cancel = document.getElementById('admCancel');
      const closeBtn = document.getElementById('admClose');

      const confirmAbandonMigrationFailuresIfVisible = (actionLabel) => {
        try {
          if (uploadMode !== 'folders-migration') return true;
          if (!migrationFailuresState || !Array.isArray(migrationFailuresState.items) || migrationFailuresState.items.length === 0) return true;
          const wrap = document.getElementById('admMigrationFailures');
          if (!wrap) return true;
          const visible = (wrap.style && wrap.style.display !== 'none') && (wrap.offsetParent !== null);
          if (!visible) return true;

          const verb = actionLabel ? String(actionLabel) : 'continue';
          const msg = `Migration failures are pending.\n\nAre you sure you want to ${verb} without retrying now?`;
          // OK = proceed, Cancel = stay in modal.
          return window.confirm(msg);
        } catch (_) {
          return true;
        }
      };

      const closeModal = () => closeAddDocumentModal();

      // Reset handlers to prevent duplicates when modal reopens
      if (cancel) {
        cancel.onclick = null; // Clear any previous handler
        cancel.onclick = closeModal;
      }

      if (closeBtn) {
        closeBtn.onclick = null; // Clear any previous handler
        closeBtn.onclick = () => {
          if (!confirmAbandonMigrationFailuresIfVisible('close')) return;
          closeModal();
        };
      }

      // Clear button: reset files, tags, tree and show drop zone
      if (clearBtn) {
        clearBtn.onclick = null;
        clearBtn.onclick = () => {
          if (!confirmAbandonMigrationFailuresIfVisible('clear')) return;
          // Stop any scanner/migration progress UI
          try { stopMigrationProgress(true); } catch (_) { }

          // Delete scanner-generated output.json (if any)
          try { cleanupGeneratedMigrationOutputJson(); } catch (_) { }

          // Clear selection state
          resetSelectionForNewFolder();

          // Hide folder tree and clear it
          const treeSection = document.getElementById('admFolderTree');
          const treeContainer = document.getElementById('admFolderTreeContainer');
          if (treeSection) treeSection.style.display = 'none';
          if (treeContainer) treeContainer.innerHTML = '';

          // Uncheck mark all confidential
          const markAll = document.getElementById('admMarkAllConfidential');
          if (markAll) markAll.checked = false;
          markAllConfidential = false;

          // Show drop zone again
          const dropZone = document.getElementById('admDropZone');
          if (dropZone) dropZone.style.display = 'block';

          // Show selection mode again
          const selectMode = document.getElementById('admSelectMode');
          if (selectMode) selectMode.style.display = 'block';

          // Set Selection Mode to 'Files Only' after clear
          try {
            const filesRadio = document.querySelector('input[name="admUploadMode"][value="files"]');
            const radios = document.querySelectorAll('input[name="admUploadMode"]');
            if (filesRadio) {
              filesRadio.checked = true;
              radios.forEach(r => { if (r !== filesRadio) r.checked = false; });
              uploadMode = 'files';
              applyUploadModeUi();
            }
          } catch (_) { }

          // Clear validation messages and hide container
          const msgDiv = document.getElementById('admValidationMessages');
          if (msgDiv) { msgDiv.innerHTML = ''; msgDiv.style.display = 'none'; }
        };
      }

      if (choose) {
        choose.onclick = null; // Clear any previous handler
        choose.onclick = async () => {
          // Migration mode: allow testing by loading folder structure directly from output.json.
          // If not loaded yet, try to load it now (no drop/scan required).
          if (uploadMode === 'folders-migration' && !selectedFolderTree) {
            try { await showMigrationTree(); } catch (_) { }
            if (!selectedFolderTree) {
              alert('Migration folder structure is not loaded. For testing, ensure src/config/output.json exists and contains a valid payload (root_path + structure). You can also drop/choose a folder to scan.');
              return;
            }
          }
          // Open file picker only if no files AND no folder tree selected (for empty folders)
          if (!selectedFiles.length && !selectedFolderTree) {
            // Open file picker if no files selected
            const fileInput = document.createElement('input');
            fileInput.type = 'file';
            fileInput.multiple = true;
            fileInput.accept = '*/*';
            fileInput.style.display = 'none';
            // Allow selecting folders in folders mode
            try {
              if (isFoldersOnlyMode(uploadMode) || uploadMode === 'folders-with-files') {
                fileInput.setAttribute('webkitdirectory', '');
              }
            } catch (_) { }

            // Create handler function that removes itself after use
            const handleFileChange = (e) => {
              const files = Array.from(e.target.files || []);
              const hasRelative = files.some(f => !!f.webkitRelativePath);

              if (isFoldersOnlyMode(uploadMode)) {
                // Reset UI before rendering new tree
                if (hasRelative) {
                  resetSelectionForNewFolder();
                  try {
                    const treeFromPaths = buildTreeFromFilePaths(files);
                    if (treeFromPaths && treeFromPaths.length) {
                      renderFolderTree(treeFromPaths, { showFiles: false });
                    }
                  } catch (_) { }
                }
                // Store files for upload
                selectedFiles = files;
                // Hide file list in folders mode
                const fileList = document.getElementById('admFileList');
                if (fileList) fileList.style.display = 'none';
              } else if (uploadMode === 'files') {
                // Files only mode
                handleFileSelection(files);
              } else {
                // Folders with files mode
                if (hasRelative) {
                  resetSelectionForNewFolder();
                  try {
                    const treeFromPaths = buildTreeFromFilePaths(files);
                    if (treeFromPaths && treeFromPaths.length) {
                      renderFolderTree(treeFromPaths, { showFiles: true });
                    }
                  } catch (_) { }
                }
                handleFileSelection(files);
              }
              // Clean up after selection
              fileInput.removeEventListener('change', handleFileChange);
            };

            fileInput.addEventListener('change', handleFileChange);
            document.body.appendChild(fileInput);
            fileInput.click();
            document.body.removeChild(fileInput);
            return;
          }

          // Prevent upload if already in progress
          if (uploadInProgress) {
            alert('Upload already in progress. Please wait...');
            return;
          }

          // If Upload Failures are visible for non-migration modes, the primary action is Retry Now.
          try {
            if (uploadMode !== 'folders-migration'
              && uploadFailuresState
              && Array.isArray(uploadFailuresState.items)
              && uploadFailuresState.items.length > 0) {
              await retryUploadFailuresNow();
              return;
            }
          } catch (_) { }

          // Global pre-flight: if UI already indicates a blocker (space/duplicates/calc), do not proceed.
          try {
            checkTotalSizeAndToggleChoose();
            syncChooseDisabledState();
          } catch (_) { }
          try {
            if (choose.disabled) {
              // If the disable is caused by space constraints, show a clear message.
              let totalSelected = 0;
              try {
                if (isMigrationMode() && selectedFolderTree && selectedFolderTree.length) {
                  totalSelected = sumBytesFromMigrationTree(selectedFolderTree[0]).totalBytes;
                } else {
                  totalSelected = (selectedFiles || []).reduce((s, f) => s + ((f && f.size) ? f.size : 0), 0);
                }
              } catch (_) {
                totalSelected = 0;
              }
              const available = Number(currentFolderSpace) || 0;
              if (available > 0 && totalSelected > available) {
                alert('Selected files exceed available space. Please remove files or choose a different folder.');
              } else if (available <= 0) {
                alert('Insufficient storage. Please choose a different folder.');
              }
              return;
            }
          } catch (_) { }

          // Migration mode: ensure space validation is computed/enforced before proceeding.
          if (uploadMode === 'folders-migration') {
            try {
              await ensureMigrationSpaceValidationReady();
            } catch (e) {
              try { stopMigrationProgress(true); } catch (_) { }
              try { checkTotalSizeAndToggleChoose(); } catch (_) { }
              try { syncChooseDisabledState(); } catch (_) { }
              alert(e && e.message ? e.message : String(e));
              return;
            } finally {
              migrationSizeCalcInProgress = false;
              bulkScannerStatsInProgress = false;
              try { checkTotalSizeAndToggleChoose(); } catch (_) { }
              try { syncChooseDisabledState(); } catch (_) { }
            }
          }

          // Folders-with-files (scanner lazy mode): load the full list + file details at upload time
          // so initial folder selection stays fast even for 50k+ files.
          if (uploadMode === 'folders-with-files' && scannerLazyPager) {
            try {
              await materializeAllScannerFilesAndStatsIfNeeded();
              try { updateFileListDisplay(selectedFiles); } catch (_) { }
            } catch (e) {
              // If we aborted due to space, ensure progress UI is hidden and Upload is disabled.
              try { stopMigrationProgress(true); } catch (_) { }
              try { checkTotalSizeAndToggleChoose(); } catch (_) { }
              try { syncChooseDisabledState(); } catch (_) { }
              alert(e.message || e);
              return;
            }
          }

          // Check for duplicates before upload
          const duplicates = checkForDuplicates();
          if (duplicates.length > 0) {
            alert('Please resolve duplicate file names before uploading.');
            return;
          }
          // Mark upload as started
          uploadInProgress = true;
          if (window.AddDocumentModal && window.AddDocumentModal.onUploadStart) {
            window.AddDocumentModal.onUploadStart();
          }

          try {
            let uploadSuccess = false;

            if (uploadMode === 'files') {
              // Files Only mode - use existing functionality
              uploadSuccess = await handleFilesUpload(folder);
            }
            else if (uploadMode === 'folders-migration') {
              // Migration mode - create folders then migrate docs

              uploadSuccess = await handleFoldersMigrationUpload(folder);
            }
            else if (isFoldersOnlyMode(uploadMode)) {
              // Folders Only mode - call folder creation function
              uploadSuccess = await handleFoldersUpload(folder);
              // Don't close modal yet - let handleFoldersUpload decide when to close
            }
            else if (uploadMode === 'folders-with-files') {
              // Folders With Files mode - create folders then upload files
              uploadSuccess = await handleFoldersWithFilesUpload(folder);
              // Don't close modal yet - let handler decide when to close
            }

            // Handle successful upload
            if (uploadSuccess) {
            }
          } catch (error) {
            console.error('❌ Upload error:', error);
            alert('Upload failed: ' + (error.message || error));

            // Mark upload as complete (failed)
            uploadInProgress = false;
            if (window.AddDocumentModal && window.AddDocumentModal.onUploadComplete) {
              window.AddDocumentModal.onUploadComplete(false);
            }
          }
        };
      }
    }

    /**
     * Setup storage radio button change handlers
     */
    function setupStorageRadioHandlers() {
      const radios = document.querySelectorAll('input[name="storageType"]');
      radios.forEach(radio => {
        radio.addEventListener('change', (e) => {
          if (e.target.checked && !e.target.disabled) {
            selectedStorage = e.target.value;
          }
        });
      });
    }

    /**
     * Close the modal
     */
    function closeAddDocumentModal() {
      const overlay = document.getElementById('addDocumentModalOverlay');
      if (overlay) {
        overlay.style.display = 'none';
      }

      // If Folder Configuration context menu is open, close it too
      try {
        ['admFolderSettingsMenu', 'admGlobalFolderSettingsMenu'].forEach((id) => {
          const menu = document.getElementById(id);
          if (menu) menu.style.display = 'none';
        });
      } catch (_) { }

      // Stop any scanner/migration progress UI
      try { stopMigrationProgress(true); } catch (_) { }

      // Clear any lazy scanner paging state
      try { resetScannerLazyPager(); } catch (_) { }

      // Delete scanner-generated output.json (if any)
      try { cleanupGeneratedMigrationOutputJson(); } catch (_) { }

      // Cancel in-flight async work and clear large selections so next drag/drop is fast
      try { resetSelectionForNewFolder(); } catch (_) { }
      bulkScannerStatsInProgress = false;

      // Clear selection and metadata state so modal reopens fresh
      selectedFiles = [];
      selectedFilesMeta = {};
      currentFileTagStates = {};
      currentEditingFileIndex = null;
      markAllConfidential = false;
      uploadInProgress = false;
      currentFolder = null; // Clear current folder
      selectedFolderTree = null; // Clear stored folder tree
      aiSuggestedTagsByFile = {}; // Clear AI suggestions
      aiErrorFileKeys = new Set(); // Clear AI error tracking
      aiPermissionCached = null; // Clear permission cache on modal close

      // Reset available tags to defaults (remove custom tags)
      allAvailableTags = [...AVAILABLE_TAGS];

      // Clear UI: file list table body, validation messages, file info panel, selected tags, tag overlay
      try {
        const tbody = document.getElementById('admFilesTableBody');
        if (tbody) tbody.innerHTML = '';

        const msgDiv = document.getElementById('admValidationMessages');
        if (msgDiv) { msgDiv.style.display = 'none'; msgDiv.innerHTML = ''; }

        const fileInfo = document.getElementById('admFileInfo');
        if (fileInfo) fileInfo.style.display = 'none';

        const selectedTagsContainer = document.getElementById('admSelectedTagsContainer');
        if (selectedTagsContainer) selectedTagsContainer.innerHTML = '';

        const tagOverlay = document.getElementById('admTagMenuOverlay');
        if (tagOverlay) tagOverlay.style.display = 'none';

        const customTagInput = document.getElementById('admCustomTagInput');
        if (customTagInput) customTagInput.value = '';

        // Reset storage radio to default 'server' if present
        selectedStorage = 'server';
        const serverRadio = document.querySelector('input[name="storageType"][value="server"]');
        if (serverRadio) serverRadio.checked = true;

        // Ensure main file list display and layout are refreshed
        // Remove any file-info-open class that may have collapsed columns
        const mainCols = document.querySelector('.adm-main-columns');
        if (mainCols) mainCols.classList.remove('adm-file-info-open');

        // Reset file list container inline styles so the upload columns render fully
        const fileList = document.getElementById('admFileList');
        if (fileList) {
          fileList.style.display = 'block';
          fileList.style.width = '';
        }

        // Clear folder tree preview
        const treeSection = document.getElementById('admFolderTree');
        const treeContainer = document.getElementById('admFolderTreeContainer');
        if (treeSection) treeSection.style.display = 'none';
        if (treeContainer) treeContainer.innerHTML = '';

        // Show Selection Mode again when closing
        const selectMode = document.getElementById('admSelectMode');
        if (selectMode) selectMode.style.display = 'block';

        updateFileListDisplay(selectedFiles);
      } catch (e) {
        console.warn('Failed to fully reset Add Document modal UI:', e);
      }
    }

    /**
     * Get all file metadata for upload
     * Combines file data with user-specified metadata
     */
    function getFilesMetadata() {
      const metadata = [];

      for (const file of selectedFiles) {
        const key = fileKey(file);
        const fileMeta = selectedFilesMeta[key] || {};
        // Resolve tag names from available tags when possible
        // let tagNames = [];
        // if (fileMeta.tags && Array.isArray(fileMeta.tags) && allAvailableTags && Array.isArray(allAvailableTags)) {
        //   tagNames = fileMeta.tags.map(tid => {
        //     const found = allAvailableTags.find(a => String(a.tagId) === String(tid) || String(a.tagName) === String(tid));
        //     return found ? found.tagName : tid;
        //   }).filter(Boolean);
        // }
        let tagNames = [];
        if (fileMeta.tags && Array.isArray(fileMeta.tags)) {
          const localTagDefs = (fileMeta._localTags) || [];
          tagNames = fileMeta.tags.map(tid => {
            // 1. Master tag lookup
            const master = allAvailableTags.find(a => String(a.tagId) === String(tid) || String(a.tagName) === String(tid));
            if (master) return master.tagName;
            // 2. File-local custom tag lookup
            const local = localTagDefs.find(a => String(a.tagId) === String(tid));
            if (local) return local.tagName;
            // 3. Fallback: tid may already be a plain name string
            return String(tid);
          }).filter(Boolean);
        }
        metadata.push({
          fileKey: key,
          fileName: file.name,
          fileSize: file.size,
          documentName: fileMeta.name || file.name,
          description: fileMeta.description || '',
          documentType: fileMeta.documentType || 'Non-Confidential',
          tags: fileMeta.tags || [],
          tagNames: tagNames,
          tagNamesString: tagNames.length ? tagNames.join(',') : (fileMeta.tagNamesString || ''),
          confidential: fileMeta.documentType === 'confidential'
        });
      }

      return metadata;
    }

    // Expose global hooks so renderer.js (MigrationProgressManager) can update
    // the upload toast when the background migration finishes or makes progress.
    window.updateMigrationBackgroundToastProgress = function (data) {
      try {
        if (!data) return;
        uploadToastContext.mode = 'migration';
        if (data.totalFolders !== undefined) uploadFolderCreateTotal = Number(data.totalFolders) || uploadFolderCreateTotal;
        if (data.totalFiles !== undefined) uploadFileTotal = Number(data.totalFiles) || uploadFileTotal;
        if (data.processedFolders !== undefined) uploadFolderCreateDone = Number(data.processedFolders);
        if (data.processedFiles !== undefined) uploadFileDone = Number(data.processedFiles);

        updateUploadToastConcurrent(data.message || 'Migration in progress...', '');
      } catch (_) { }
    };

    window.showMigrationBackgroundToastComplete = function (success, msg) {
      try {
        const title = success
          ? 'Migration Completed'
          : ('Migration Failed' + (msg ? ': ' + String(msg).slice(0, 60) : ''));
        const el = document.getElementById('admUploadToast');
        const titleEl = document.getElementById('admUploadToastTitle');
        const line1El = document.getElementById('admUploadToastLine1');
        const line2El = document.getElementById('admUploadToastLine2');
        const currentFileEl = document.getElementById('admUploadToastCurrentFile');
        if (titleEl) titleEl.textContent = title;
        if (line1El) { line1El.textContent = success ? 'All documents migrated successfully.' : (msg || 'Check migration log for details.'); line1El.style.display = 'block'; }
        if (line2El) { line2El.textContent = ''; line2El.style.display = 'none'; }
        if (currentFileEl) { currentFileEl.textContent = ''; currentFileEl.style.display = 'none'; }
        // Reset progress bar to 100% in green or hide it
        const progFill = document.getElementById('admUploadToastFill');
        const progWrap = document.getElementById('admUploadToastProgress');
        if (progFill && progWrap) {
          progFill.style.width = '100%';
          progFill.style.background = success ? '#4caf50' : '#f44336';
          progWrap.style.display = 'block';
        }
        if (el) el.classList.add('is-visible');
        // Auto-hide after 10 seconds on success
        if (success) setTimeout(() => { try { hideUploadToast(0); } catch (_) { } }, 10000);
      } catch (_) { }
    };

    // Expose public API
    window.AddDocumentModal = {
      openAddDocumentModal,
      closeAddDocumentModal,
      loadExternalFiles: (files, options) => loadExternalFilesIntoModal(files, options),
      getSelectedFiles: () => selectedFiles,
      getSelectedStorage: () => selectedStorage,
      getStorageSettings: () => storageSettings,
      getSelectedFilesMeta: () => selectedFilesMeta,
      getFilesMetadata: getFilesMetadata,
      getCurrentFolder: () => currentFolder, // Expose current folder with id
      getCurrentFolderId: () => currentFolder?.id, // Direct access to folder id
      getCurrentFolderPath: () => currentFolderPath,
      // Files-only uploads are executed from explorer/renderer.js; expose toast helpers so it can
      // reuse the same upload progress UI as the other modes.
      filesOnlyUploadToastStart: (filesTotal) => showFilesOnlyUploadToastProgress(0, filesTotal, 0),
      filesOnlyUploadToastUpdate: (filesDone, filesTotal, failCount = 0) => showFilesOnlyUploadToastProgress(filesDone, filesTotal, failCount),
      filesOnlyUploadToastComplete: (filesDone, filesTotal, failCount = 0) => showFilesOnlyUploadToastComplete(filesDone, filesTotal, failCount),
      // Trigger AI tagging for injected files (called from renderer.js during drag & drop / copy-paste)
      triggerAITagging: (filesToTag) => {
        triggerAITaggingForFiles(filesToTag);
      },
      // Called when upload completes successfully
      onUploadComplete: (success = true) => {
        uploadInProgress = false;
        if (success) {
          selectedFiles = []; // Clear files after successful upload
        }
      },
      // Called when upload starts
      onUploadStart: () => {
        uploadInProgress = true;
      }
    };
  } catch (e) {
    console.error('add-document module failed to initialize', e);
  }
})();