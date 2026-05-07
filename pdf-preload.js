// Preload for the PDF viewer window
// Exposes context for the Angular PDF annotator app to access filePath, docId, and handle IPC.
const { contextBridge, ipcRenderer } = require('electron');

const url = new URL(window.location.href);
const initialContext = Object.freeze({
  filePath: url.searchParams.get('filePath') || '',
  docId: url.searchParams.get('docId') || ''
});

contextBridge.exposeInMainWorld('pdfContext', {
  // Get the initial file path and document ID passed from main
  getInitialContext: () => initialContext,
  
  // Listen for new PDF files when window is reused
  onPdfOpen: (callback) => {
    if (typeof callback === 'function') {
      ipcRenderer.on('pdf-open', (_event, payload) => {
        try { callback(payload); } catch (e) { console.warn('pdf-open handler error', e); }
      });
    }
  },
  
  // Allow Angular app to send annotation data back to main process (for saving)
  saveAnnotations: (docId, annotationsData) => {
    ipcRenderer.send('pdf-save-annotations', { docId, annotationsData });
  },
  
  // Listen for save confirmation from main
  onSaveComplete: (callback) => {
    if (typeof callback === 'function') {
      ipcRenderer.on('pdf-save-complete', (_event, data) => {
        try { callback(data); } catch (e) { console.warn('pdf-save-complete handler error', e); }
      });
    }
  }
});
