# PDF Viewer Context Fix

## Problem
When opening PDF via IPC in packaged app, the viewer window showed "No PDF context found" because:
- Explorer stored context in `sessionStorage`
- New PDF viewer window (opened via IPC) has separate `sessionStorage`
- Context couldn't be shared between windows

## Solution
Pass context through the IPC call and URL parameters:

### 1. Explorer (`renderer.js`)
- Build `pdfContext` object with all needed data (token, dmsBase, folderId, etc.)
- Pass it as 3rd parameter to `open-pdf-viewer` IPC call
- Keep sessionStorage as fallback for dev mode

### 2. Main Process (`main.js`)
- Accept `contextData` parameter in `open-pdf-viewer` handler
- Encode it as JSON and add to URL query string: `?context=...`
- Also pass `filePath` and `docId` as separate params

### 3. PDF Viewer Landing (`landing.component.ts`)
- Read URL params on `ngOnInit()`
- Parse `context` param and restore to `sessionStorage`
- Load PDF from `filePath` param
- Fallback to old Electron context method for dev mode

## URL Structure
```
file:///path/to/index.html?filePath=C:\path\to.pdf&docId=123&context=%7B%22token%22%3A...%7D
```

## Flow
1. User clicks "View" on PDF
2. Explorer builds context object
3. IPC call: `open-pdf-viewer(filePath, docId, contextData)`
4. Main creates window with URL containing encoded context
5. Landing component reads URL, decodes context, saves to sessionStorage
6. Viewer can now access all API data for saving/syncing

## Testing
1. Install new build
2. Click "View" on synced PDF
3. Should open viewer with PDF loaded
4. Check browser console: should see "✅ PDF context restored from URL params"
5. Try saving annotations - should work with proper API calls

## Dev Mode Fallback
- Direct navigation `window.location.href` still works in dev
- Uses sessionStorage directly (same window)
- No URL params needed
