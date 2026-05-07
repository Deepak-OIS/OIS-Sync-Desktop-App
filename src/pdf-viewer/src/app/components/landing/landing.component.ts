import { Component, EventEmitter, Output, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';

@Component({
    selector: 'app-landing',
    standalone: true,
    imports: [CommonModule],
    templateUrl: './landing.component.html',
    styleUrls: ['./landing.component.css']
})
export class LandingComponent implements OnInit {
    @Output() fileSelected = new EventEmitter<File>();

    isDragging = false;
    isLoading = false;

    async ngOnInit() {
        // Read context from sessionStorage (set by explorer before navigation)
        try {
            const contextData = sessionStorage.getItem('pdfViewerContext');
            if (contextData) {
                const context = JSON.parse(contextData);
                if (context.filePath) {
                    this.isLoading = true;
                    const response = await fetch(`file://${context.filePath}`);
                    const blob = await response.blob();
                    const fileName = context.filePath.split(/[\\/]/).pop() || 'document.pdf';
                    const file = new File([blob], fileName, { type: 'application/pdf' });
                    this.fileSelected.emit(file);
                    this.isLoading = false;
                    return;
                }
            }
        } catch (error) {
            console.warn('Failed to load context from sessionStorage:', error);
        }
        
        // Fallback: Check if file was passed via Electron context
        const context = (window as any).pdfContext?.getInitialContext?.();
        if (context?.filePath) {
            this.isLoading = true;
            try {
                // Read the file from the file system using the provided path
                const response = await fetch(`file://${context.filePath}`);
                const blob = await response.blob();
                const fileName = context.filePath.split(/[\\/]/).pop() || 'document.pdf';
                const file = new File([blob], fileName, { type: 'application/pdf' });
                this.fileSelected.emit(file);
            } catch (error) {
                console.error('Failed to load PDF from path:', error);
                alert('Failed to load PDF file');
            } finally {
                this.isLoading = false;
            }
        }

        // Listen for PDF open events (window reuse)
        (window as any).pdfContext?.onPdfOpen?.((payload: any) => {
            if (payload?.filePath) {
                this.loadPdfFromPath(payload.filePath);
            }
        });
    }

    private async loadPdfFromPath(filePath: string) {
        this.isLoading = true;
        try {
            const response = await fetch(`file://${filePath}`);
            const blob = await response.blob();
            const fileName = filePath.split(/[\\/]/).pop() || 'document.pdf';
            const file = new File([blob], fileName, { type: 'application/pdf' });
            this.fileSelected.emit(file);
        } catch (error) {
            console.error('Failed to load PDF from path:', error);
            alert('Failed to load PDF file');
        } finally {
            this.isLoading = false;
        }
    }

    onFileSelect(event: Event) {
        const input = event.target as HTMLInputElement;
        if (input.files && input.files.length > 0) {
            const file = input.files[0];
            if (this.isValidPdf(file)) {
                this.fileSelected.emit(file);
            } else {
                alert('Please select a valid PDF file');
            }
        }
    }

    onDragOver(event: DragEvent) {
        event.preventDefault();
        event.stopPropagation();
        this.isDragging = true;
    }

    onDragLeave(event: DragEvent) {
        event.preventDefault();
        event.stopPropagation();
        this.isDragging = false;
    }

    onDrop(event: DragEvent) {
        event.preventDefault();
        event.stopPropagation();
        this.isDragging = false;

        const files = event.dataTransfer?.files;
        if (files && files.length > 0) {
            const file = files[0];
            if (this.isValidPdf(file)) {
                this.fileSelected.emit(file);
            } else {
                alert('Please drop a valid PDF file');
            }
        }
    }

    private isValidPdf(file: File): boolean {
        return file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    }

    triggerFileInput() {
        const input = document.getElementById('fileInput') as HTMLInputElement;
        input?.click();
    }
}
