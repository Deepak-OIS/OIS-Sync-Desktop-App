// Optional QR scanning logic (requires qr-scanner package)
let QrScanner, scanner;

document.addEventListener('DOMContentLoaded', () => {
  try {
    // Load modules
    const ipcRenderer = require('electron').ipcRenderer;
    
    // Try to load QR scanner (optional)
    try {
      QrScanner = require('qr-scanner');
    } catch (error) {
      return; // Skip QR functionality if not available
    }

    const video = document.getElementById('qrVideo');
    const qrTab = document.getElementById('qrTab');

    if (video && QrScanner) {
      scanner = new QrScanner(video, (result) => {
        if (result.data === 'NEXA_LOGIN') {
          ipcRenderer.send('login-success');
          scanner.stop();
        }
      });

      if (qrTab) {
        qrTab.addEventListener('click', () => {
          if (scanner) {
            scanner.start();
          }
        });
      }
    } else {
    }
    
  } catch (error) {
    console.error('❌ Error initializing QR scanner:', error);
  }
});
