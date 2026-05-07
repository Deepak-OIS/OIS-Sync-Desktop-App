import { Component, EventEmitter, Output, ViewChild, ElementRef, AfterViewInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { SignatureService } from '../../services/signature.service';

@Component({
    selector: 'app-font-signature',
    standalone: true,
    imports: [CommonModule, FormsModule],
    templateUrl: './font-signature.component.html',
    styleUrls: ['./font-signature.component.css']
})
export class FontSignatureComponent implements AfterViewInit {
    @ViewChild('canvas', { static: false }) canvasRef!: ElementRef<HTMLCanvasElement>;
    @Output() signatureCreated = new EventEmitter<{ imageData: string; name: string; font: string }>();
    @Output() cancelled = new EventEmitter<void>();

    signatureName = '';
    selectedFont = 'Dancing Script';

    fonts = [
        { name: 'Dancing Script', family: 'Dancing Script, cursive' },
        { name: 'Great Vibes', family: 'Great Vibes, cursive' },
        { name: 'Pacifico', family: 'Pacifico, cursive' },
        { name: 'Satisfy', family: 'Satisfy, cursive' }
    ];

    private canvas!: HTMLCanvasElement;
    private ctx!: CanvasRenderingContext2D;

    includeName = false;
    includeDate = false;
    displayName = '';
    displayDate = '';

    constructor(private signatureService: SignatureService) {}

    ngAfterViewInit() {
        this.canvas = this.canvasRef.nativeElement;
        const context = this.canvas.getContext('2d');
        if (!context) return;

        this.ctx = context;
        this.canvas.width = 600;
        this.canvas.height = 150;
        this.updatePreview();
        this.updateMetaPreview();
    }
    /**
        * Save the font signature to the server via PUT API call as base64 in userSign
    */
    async saveSignatureToServer() {
        if (!this.signatureName.trim()) {
            alert('Please enter your name');
            return;
        }
        const imageData = this.canvas.toDataURL('image/png');
        try {
            await this.signatureService.updateUserSignature(imageData);
            alert('Signature saved successfully!');
        } catch (err) {
            alert('Failed to save signature.');
        }
    }
    updatePreview() {
        if (!this.ctx) return;

        // Clear canvas
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

        if (!this.signatureName) return;

        // Set font
        const font = this.fonts.find(f => f.name === this.selectedFont);
        this.ctx.font = `48px ${font?.family || 'cursive'}`;
        this.ctx.fillStyle = '#000000';
        this.ctx.textAlign = 'center';
        this.ctx.textBaseline = 'middle';

        // Draw text
        this.ctx.fillText(this.signatureName, this.canvas.width / 2, this.canvas.height / 2);
    }

    save() {
        if (!this.signatureName.trim()) {
            alert('Please enter your name');
            return;
        }

        const imageData = this.getCompositeImageData();
        this.signatureCreated.emit({
            imageData,
            name: this.signatureName,
            font: this.selectedFont
        });
    }

    cancel() {
        this.cancelled.emit();
    }

    private getCompositeImageData(): string {
        const baseCanvas = this.canvas;
        const lines: string[] = [];
        if (this.includeName && this.displayName) lines.push(this.displayName);
        if (this.includeDate && this.displayDate) lines.push(this.displayDate);

        const lineHeight = 36; // px
        const paddingTop = 2;
        const extraHeight = lines.length > 0 ? paddingTop + lineHeight * lines.length + 6 : 0;

        if (extraHeight === 0) {
            return baseCanvas.toDataURL('image/png');
        }

        const out = document.createElement('canvas');
        out.width = baseCanvas.width;
        out.height = baseCanvas.height + extraHeight;
        const octx = out.getContext('2d')!;

        octx.fillStyle = '#ffffff';
        octx.fillRect(0, 0, out.width, out.height);
        octx.drawImage(baseCanvas, 0, 0);

        octx.textBaseline = 'top';
        octx.textAlign = 'center';
        octx.fillStyle = '#111827';
        octx.font = 'bold 24px Arial';
        let y = baseCanvas.height + paddingTop;
        const x = out.width / 2;
        for (const line of lines) {
            octx.fillText(line, x, y);
            y += lineHeight;
        }

        return out.toDataURL('image/png');
    }

    updateMetaPreview() {
        this.displayName = this.includeName ? this.getCurrentUserName() : '';
        this.displayDate = this.includeDate ? this.getCurrentDateLabel() : '';
    }

private getCurrentUserName(): string {
    try {
        const raw = localStorage.getItem('userData');
        const userData = raw ? JSON.parse(raw) : {};
        const user =
            userData?.userDetails?.data?.userDetails ||
            userData?.userDetails?.userDetails ||
            userData?.userDetails ||
            userData ||
            {};

        const userName =
            user.FullName ||
            user.Name ||
            user.UserName ||
            '';

        return userName ? String(userName) : 'User';
    } catch (error) {
        console.error('Error getting username:', error);
        return 'User';
    }
}

    private getCurrentDateLabel(): string {
        try {
            const d = new Date();

            const datePart = d.toLocaleDateString('en-GB', {
                day: '2-digit',
                month: 'short',
                year: 'numeric'
            });

            const timePart = d.toLocaleTimeString('en-GB', {
                hour: '2-digit',
                minute: '2-digit',
                hour12: true
            }).toUpperCase();

            return `${datePart}, ${timePart}`;
        } catch {
            return '';
        }
    }
}
