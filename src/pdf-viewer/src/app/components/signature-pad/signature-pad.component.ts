import { Component, EventEmitter, Output, ViewChild, ElementRef, AfterViewInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { SignatureService } from '../../services/signature.service';

@Component({
    selector: 'app-signature-pad',
    standalone: true,
    imports: [CommonModule, FormsModule],
    templateUrl: './signature-pad.component.html',
    styleUrls: ['./signature-pad.component.css']
})
export class SignaturePadComponent implements AfterViewInit {
    @ViewChild('canvas', { static: false }) canvasRef!: ElementRef<HTMLCanvasElement>;
    @Output() signatureCreated = new EventEmitter<string>();
    @Output() cancelled = new EventEmitter<void>();

    private canvas!: HTMLCanvasElement;
    private ctx!: CanvasRenderingContext2D;
    private isDrawing = false;
    private lastX = 0;
    private lastY = 0;
    private hasDrawn = false;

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
        this.setupCanvas();

        this.updatePreview();
    }

    private setupCanvas() {
        this.canvas.width = 600;
        this.canvas.height = 200;

        this.ctx.strokeStyle = '#000000';
        this.ctx.lineWidth = 2;
        this.ctx.lineCap = 'round';
        this.ctx.lineJoin = 'round';
    }

    startDrawing(event: MouseEvent | TouchEvent) {
        this.isDrawing = true;
        const pos = this.getPosition(event);
        this.lastX = pos.x;
        this.lastY = pos.y;
    }

    draw(event: MouseEvent | TouchEvent) {
        if (!this.isDrawing) return;

        event.preventDefault();
        const pos = this.getPosition(event);

        this.ctx.beginPath();
        this.ctx.moveTo(this.lastX, this.lastY);
        this.ctx.lineTo(pos.x, pos.y);
        this.ctx.stroke();

        this.lastX = pos.x;
        this.lastY = pos.y;
        this.hasDrawn = true;
    }

    stopDrawing() {
        this.isDrawing = false;
    }

    private getPosition(event: MouseEvent | TouchEvent): { x: number; y: number } {
        const rect = this.canvas.getBoundingClientRect();
        if (event instanceof MouseEvent) {
            return { x: event.clientX - rect.left, y: event.clientY - rect.top };
        } else {
            const touch = event.touches && event.touches[0] ? event.touches[0] : (event as any).changedTouches?.[0];
            const tx = touch ? touch.clientX : 0;
            const ty = touch ? touch.clientY : 0;
            return { x: tx - rect.left, y: ty - rect.top };
        }
    }

    clear() {
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        this.hasDrawn = false;
    }

    save() {
        if (!this.hasDrawn) {
            alert('Please draw your signature before applying.');
            return;
        }
        const imageData = this.getCompositeImageData();
        this.signatureCreated.emit(imageData);
    }

    cancel() {
        this.cancelled.emit();
    }

    /** Save the signature via SignatureService as base64 in userSign */
    async saveSignatureToServer() {
        if (!this.canvas) return;
        if (!this.hasDrawn) {
            alert('Please draw your signature before saving.');
            return;
        }
        // Save only the raw signature strokes to the server (no name/timestamp)
        const imageData = this.canvas.toDataURL('image/png');
        try {
            await this.signatureService.updateUserSignature(imageData);
            alert('Signature saved successfully!');
        } catch (err) {
            alert('Failed to save signature.');
        }
    }

    /** Build final image including optional name/date below the drawn signature */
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

    updatePreview() {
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
