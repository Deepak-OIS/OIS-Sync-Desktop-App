import { Component, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { PdfViewerComponent } from './components/pdf-viewer/pdf-viewer.component';

// Declare require for Node.js access in Electron
declare const require: any;

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, FormsModule, PdfViewerComponent],
  template: `
    <div class="app-container">
      <app-pdf-viewer 
        *ngIf="pdfFile" 
        [pdfFile]="pdfFile"
        (backToHome)="onBackToHome()">
      </app-pdf-viewer>
      
      <div *ngIf="!pdfFile && isLoading" class="loading">
        <div class="spinner"></div>
        <p>Loading PDF...</p>
      </div>

      <div *ngIf="!pdfFile && !isLoading && errorMessage" class="error">
        <div class="error-icon">⚠️</div>
        <p>{{ errorMessage }}</p>
        <button class="back-btn" (click)="goBack()">Go Back</button>
      </div>
    </div>
  `,
  styles: [`
    .app-container {
      width: 100vw;
      height: 100vh;
      overflow: hidden;
    }
    
    .loading, .error {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      width: 100%;
      height: 100%;
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      color: white;
      font-size: 18px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      gap: 20px;
    }

    .spinner {
      width: 50px;
      height: 50px;
      border: 4px solid rgba(255, 255, 255, 0.3);
      border-top-color: white;
      border-radius: 50%;
      animation: spin 1s linear infinite;
    }

    @keyframes spin {
      to { transform: rotate(360deg); }
    }

    .error-icon {
      font-size: 64px;
    }

    .back-btn {
      background: white;
      color: #667eea;
      border: none;
      padding: 12px 24px;
      border-radius: 8px;
      font-size: 16px;
      font-weight: 600;
      cursor: pointer;
      transition: transform 0.2s;
    }

    .back-btn:hover {
      transform: translateY(-2px);
    }
  `]
})
export class AppComponent implements OnInit {
  pdfFile: File | null = null;
  isLoading = true;
  errorMessage = '';

  async ngOnInit() {
    // Small delay to ensure DOM is ready
    setTimeout(() => this.loadPdf(), 100);
  }

  private async loadPdf() {
    try {
      // Read file path from sessionStorage (set by renderer.js)
      const contextData = sessionStorage.getItem('pdfViewerContext');
      
      if (!contextData) {
        this.errorMessage = 'No PDF context found. Please go back and select a PDF.';
        this.isLoading = false;
        return;
      }

      const context = JSON.parse(contextData);
      const { filePath, fileName } = context;

      if (!filePath) {
        this.errorMessage = 'No file path provided';
        this.isLoading = false;
        return;
      }

      await this.loadPdfFromPath(filePath, fileName);
    } catch (error: any) {
      this.errorMessage = error?.message || 'Failed to load PDF';
      this.isLoading = false;
    }
  }

  private async loadPdfFromPath(filePath: string, fileName?: string) {
    this.isLoading = true;
    try {
      // Use Electron's runtime require to avoid Angular bundling 'fs'/'path'
      const w: any = typeof window !== 'undefined' ? window : undefined;
      if (!w || typeof w.require !== 'function') {
        throw new Error('Electron runtime require is not available. Ensure nodeIntegration is enabled.');
      }

      const fs = w.require('fs');
      const path = w.require('path');
      
      // Normalize the path
      const normalizedPath = path.normalize(filePath);
      
      if (!fs.existsSync(normalizedPath)) {
        throw new Error(`File not found: ${normalizedPath}`);
      }

      // Read file as buffer
      const buffer = fs.readFileSync(normalizedPath);
      
      const blob = new Blob([buffer], { type: 'application/pdf' });
      
      // Create File object
      const name = fileName || normalizedPath.split(path.sep).pop() || 'document.pdf';
      this.pdfFile = new File([blob], name, { type: 'application/pdf' });
      
      this.isLoading = false;
    } catch (error: any) {
      console.error('Failed to load PDF from path:', error);
      this.errorMessage = error?.message || 'Failed to load PDF file';
      this.isLoading = false;
    }
  }

  onBackToHome() {
    this.goBack();
  }

  goBack() {
    // Clear the PDF context
    sessionStorage.removeItem('pdfViewerContext');
    
    // Try to get return URL
    const contextData = sessionStorage.getItem('pdfViewerContext');
    if (contextData) {
      try {
        const context = JSON.parse(contextData);
        if (context.returnUrl) {
          window.location.href = context.returnUrl;
          return;
        }
      } catch (err) {
        console.warn('Failed to parse return URL:', err);
      }
    }
    
    // Fallback to explorer
    window.location.href = './explorer.html';
  }
}
