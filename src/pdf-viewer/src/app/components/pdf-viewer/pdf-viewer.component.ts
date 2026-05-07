import { Component, Input, Output, EventEmitter, AfterViewInit, ViewChildren, QueryList, ElementRef, ViewChild, inject, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient, HttpEventType, HttpRequest, HttpHeaders } from '@angular/common/http';
import { SignaturePadComponent } from '../signature-pad/signature-pad.component';
import { FontSignatureComponent } from '../font-signature/font-signature.component';
import { SignatureLibraryComponent } from '../signature-library/signature-library.component';
import { PdfService } from '../../services/pdf.service';
import { SignatureService } from '../../services/signature.service';

interface PlacedSignature {
    imageData: string;
    x: number;
    y: number;
    width: number;
    height: number;
    page: number;
    rotation?: number;
    color?: string; // Added color
    opacity?: number; // Added opacity
    _cachedImage?: HTMLImageElement; // Optimization: Cache loaded image
    _tintedCanvas?: HTMLCanvasElement; // Optimization: Cache tinted canvas
    _lastTintedColor?: string; // Optimization: Track last color
}

interface PlacedRedaction {
    x: number;
    y: number;
    width: number;
    height: number;
    page: number;
    color: string;
    rotation?: number;
}

interface PlacedAnnotation {
    text: string;
    x: number;
    y: number;
    size: number;
    page: number;
    color: string;
    rotation?: number;
    width?: number; // Added width
    height?: number; // Added height
}

interface PlacedRectangle {
    x: number;
    y: number;
    width: number;
    height: number;
    page: number;
    color: string; // Stroke color
    fillColor?: string;
    lineWidth: number;
    rotation?: number;
    opacity: number;
}

interface PlacedHighlight {
    x: number;
    y: number;
    width: number;
    height: number;
    page: number;
    color: string;
    opacity: number;
    rotation?: number;
}

interface PlacedPath {
    points: { x: number; y: number }[];
    x: number;
    y: number;
    width: number;
    height: number;
    rotation?: number;
    type: 'pen' | 'highlight';
    color: string;
    lineWidth: number; // stroke width
    opacity: number;
    page: number;
}

interface PlacedWatermark {
    type: 'watermark';
    text: string;
    imageData?: string; // If present, render image watermark
    x: number;
    y: number;
    size: number;
    width?: number; // Added for hit detection/selection
    height?: number; // Added for hit detection/selection
    color: string;
    opacity: number;
    rotation: number; // Degrees
    page: number;
}

interface HistoryAction {
    type: 'add' | 'remove' | 'move' | 'modify';
    itemType: 'signature' | 'redaction' | 'annotation' | 'rectangle' | 'highlight' | 'path' | 'watermark';
    data: any;
    page?: number;
    isBulk?: boolean;
    previousPosition?: { x: number; y: number };
    newPosition?: { x: number; y: number };
    previousState?: any; // For modify (rotate/resize)
    newState?: any;      // For modify (rotate/resize)
}

type ToolMode = 'none' | 'pan' | 'select' | 'text' | 'draw' | 'highlight' | 'rectangle' | 'redact' | 'signature' | 'eraser';
type SignatureMode = 'none' | 'draw' | 'font' | 'library';

type ToolSettingsKey = 'color' | 'lineWidth' | 'opacity' | 'fontSize' | 'fillColor' | 'eraserSize';
type ToolSettings = Partial<Record<ToolSettingsKey, string | number>>;

type ResizeHandle = 'tl' | 'tr' | 'bl' | 'br' | 'l' | 'r' | 't' | 'b';

interface ResizeStartState {
    mouseX: number;
    mouseY: number;
    storedX: number;
    storedY: number;
    storedWidth: number;
    storedHeight: number;
    storedSize?: number;
    boundsX: number;
    boundsY: number;
    boundsWidth: number;
    boundsHeight: number;
    angleRad: number;
    handle: ResizeHandle;
}

@Component({
    selector: 'app-pdf-viewer',
    standalone: true,
    imports: [
        CommonModule,
        FormsModule,
        SignaturePadComponent,
        FontSignatureComponent,
        SignatureLibraryComponent
    ],
    templateUrl: './pdf-viewer.component.html',
    styleUrls: ['./pdf-viewer.component.css']
})
export class PdfViewerComponent implements AfterViewInit {
    @Input() pdfFile!: File;
    @Output() backToHome = new EventEmitter<void>();

    @ViewChildren('pdfCanvas') pdfCanvasQuery!: QueryList<ElementRef<HTMLCanvasElement>>;
    @ViewChildren('signatureCanvas') signatureCanvasQuery!: QueryList<ElementRef<HTMLCanvasElement>>;
    @ViewChild('annotationInput', { static: false }) annotationInputRef!: ElementRef<HTMLInputElement>;
    @ViewChild('scrollContainer', { static: false }) scrollContainerRef!: ElementRef<HTMLDivElement>;

    // Inject HttpClient for upload
    private httpClient = inject(HttpClient);

    pdfDocument: any = null;
    currentPage = 1;
    totalPages = 0;
    pages: number[] = [];
    scale = 1.0;
    isLoading = true;
    isPresentationMode = false;
    isShowingLoading = false;
    // Modes
    currentTool: ToolMode = 'none';
    signatureMode: SignatureMode = 'none';
    currentSignature: string | null = null;

    // Tool Settings
    selectedColor = '#000000';
    selectedFillColor = 'transparent';
    lineWidth = 2;
    opacity = 1.0;
    fontSize = 16;
    eraserSize = 20;

    // Keep tool-specific settings so switching tools doesn't leak values.
    private toolSettingsByTool: Partial<Record<ToolMode, ToolSettings>> = {
        draw: { color: '#000000', lineWidth: 2, opacity: 1.0 },
        highlight: { color: '#ffff00', lineWidth: 15, opacity: 0.6 },
        text: { color: '#000000', fontSize: 16 },
        rectangle: { color: '#000000', lineWidth: 2, fillColor: 'transparent' },
        eraser: { eraserSize: 20 },
        redact: { color: '#000000' }
    };

    // Placed Items
    placedSignatures: PlacedSignature[] = [];
    placedRedactions: PlacedRedaction[] = [];
    placedAnnotations: PlacedAnnotation[] = [];
    placedRectangles: PlacedRectangle[] = [];
    placedHighlights: PlacedHighlight[] = [];
    placedPaths: PlacedPath[] = [];
    placedWatermarks: PlacedWatermark[] = [];

    thumbnails: { page: number; src: string }[] = [];
    isGeneratingThumbnails = false;
    showThumbnails = true;

    isSaving = false;

    // Watermark Settings
    showWatermarkModal = false;
    showWatermarkMenu = false;
    watermarkText = 'CONFIDENTIAL';
    watermarkRotation = 45;
    watermarkOpacity = 0.3;
    watermarkColor = '#ff0000'; // Default red/grey
    watermarkSize = 60;

    // Page selection for signatures
    showPageSelectionDialog = false;
    placementTitle = 'Apply Signature';
    pendingSignature: string | null = null;
    showSignatureMenu = false;
    isPlacingOnAllPages = false;
    // Signature/Seal selection options (for preview + choose)
    selectionOptions: string[] = [];
    selectedOptionIndex: number = 0;
    selectionOrigin: 'signature' | 'seal' = 'signature';

    // Drawing state
    isDrawing = false;
    startPoint: { x: number; y: number } | null = null;
    currentDrawingRect: { x: number; y: number; width: number; height: number } | null = null;
    currentPathPoints: { x: number; y: number }[] = [];

    // Selection & Move state
    selectedItem: any = null;
    selectedItemType: 'signature' | 'redaction' | 'annotation' | 'rectangle' | 'highlight' | 'path' | 'watermark' | null = null;
    isDraggingItem = false;
    dragOffset: { x: number; y: number } | null = null;
    initialItemPosition: { x: number; y: number } | null = null;

    isResizing = false;
    resizeStart: ResizeStartState | null = null;

    isRotating = false;
    rotationStartAngle = 0;
    initialRotation = 0;

    // Annotation Input
    showAnnotationInput = false;
    annotationInputPos = { x: 0, y: 0 };
    annotationText = '';

    // History
    history: HistoryAction[] = [];
    redoStack: HistoryAction[] = [];

    constructor(
        private pdfService: PdfService,
        private signatureService: SignatureService,
        private cdr: ChangeDetectorRef
    ) { }

    async ngAfterViewInit() {
        // Wait for view to initialize
    }

    // Call this from parent or when file changes
    ngOnChanges() {
        if (this.pdfFile) {
            this.loadPdf();
        }
    }

    async loadPdf() {
        try {
            this.isLoading = true;
            this.pdfDocument = await this.pdfService.loadPdf(this.pdfFile);
            this.totalPages = this.pdfDocument.numPages;

            // Generate pages array
            this.pages = Array.from({ length: this.totalPages }, (_, i) => i + 1);

            // Wait for change detection to update ViewChildren
            setTimeout(async () => {
                await this.renderAllPages();
                this.generateThumbnails();
                this.isLoading = false;
            });
        } catch (error) {
            console.error('Error loading PDF:', error);
            alert('Failed to load PDF: ' + error);
            this.isLoading = false;
        }
    }

    async renderAllPages() {
        if (!this.pdfDocument || !this.pdfCanvasQuery) return;

        const pdfCanvases = this.pdfCanvasQuery.toArray();
        const sigCanvases = this.signatureCanvasQuery.toArray();

        for (let i = 0; i < this.totalPages; i++) {
            const pageNum = i + 1;
            if (pdfCanvases[i] && sigCanvases[i]) {
                const pdfCanvas = pdfCanvases[i].nativeElement;
                const sigCanvas = sigCanvases[i].nativeElement;

                await this.pdfService.renderPage(this.pdfDocument, pageNum, pdfCanvas, this.scale);

                sigCanvas.width = pdfCanvas.width;
                sigCanvas.height = pdfCanvas.height;

                this.redrawCanvas(pageNum);
            }
        }
    }

    getCanvasForPage(page: number): HTMLCanvasElement | null {
        const sigCanvases = this.signatureCanvasQuery?.toArray();
        if (sigCanvases && sigCanvases[page - 1]) {
            return sigCanvases[page - 1].nativeElement;
        }
        return null;
    }

    redrawCanvas(pageNumber?: number) {
        if (pageNumber) {
            this.redrawSpecificPage(pageNumber);
        } else {
            for (let i = 1; i <= this.totalPages; i++) {
                this.redrawSpecificPage(i);
            }
        }
    }

    hexToRgba(hex: string, alpha: number): string {
        const r = parseInt(hex.slice(1, 3), 16);
        const g = parseInt(hex.slice(3, 5), 16);
        const b = parseInt(hex.slice(5, 7), 16);
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }

    drawPath(ctx: CanvasRenderingContext2D, path: PlacedPath) {
        if (path.points.length < 2) return;

        ctx.save();

        // 1. Translate to position
        const x = path.x || 0;
        const y = path.y || 0;
        ctx.translate(x, y);

        // 2. Rotate if applicable (around center)
        if (path.rotation) {
            const centerX = (path.width || 0) / 2;
            const centerY = (path.height || 0) / 2;
            // Translate to center, rotate, translate back
            // Note: Since we are already at (x,y), the center of the path relative to (x,y) is (width/2, height/2)
            ctx.translate(centerX, centerY);
            ctx.rotate((path.rotation * Math.PI) / 180);
            ctx.translate(-centerX, -centerY);
        }

        // 3. Scale if resized
        // path.points are normalized to the original bounding box.
        // If path.width/height changes, we need to scale the context.
        // We need to know the 'original' size of the path logic to scale correctly,
        // BUT, since we normalized points based on the bounding box when created,
        // let's assume the points are "stored" relative to the current width/height if we updated them, 
        // OR we need to scale based on current-width / original-normalized-width?

        // Actually, the simpler approach for 'resize' on a path is:
        // When constructed, the points occupy a box of size W x H.
        // If we change path.width/height, we should scale the drawing.
        // However, we don't store "original" width separate from "current" width easily without adding props.
        // A standard approach for paths:
        // The points should be defined in a 0..1 normalized space OR 
        // we assume the points are relative to (0,0) inside the box.
        // If we simply stretch, the stroke might distort. 
        // For now, let's assume points are 1:1 with pixels when created.

        // To support resizing without distorting points permanently:
        // We'd need to compute the bounding box of points again to know "original size", 
        // but that's expensive every frame.
        // Better: We did `points.map(p => ({ x: p.x - minX, y: p.y - minY }))` 
        // and set width = maxX - minX.
        // So the points effectively span 0..width and 0..height.
        // If we change `path.width`, we are effectively saying "render these points into this new width".
        // Use scale(newWidth / oldWidth) -> we don't have oldWidth.

        // ALTERNATE FIX: 
        // The user says "annotation is not resize just the border get resize".
        // This confirms the visual rect updates but content doesn't.
        // If we rely on simple scaling:
        // We can check if `path` has a stored "originalWidth" or simply re-calculate bounds? No.

        // Let's TRY: Compute current bounds of points.
        // This is reasonably fast for simple paths.
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        // Optimization: Assume 0,0 is min (since we normalized).
        // Max is what we need.
        for (const p of path.points) {
            if (p.x > maxX) maxX = p.x;
            if (p.y > maxY) maxY = p.y;
        }
        // Current content size
        const intrinsicWidth = maxX; // since minX is ~0
        const intrinsicHeight = maxY; // since minY is ~0

        if (intrinsicWidth > 0 && intrinsicHeight > 0 && path.width && path.height) {
            const scaleX = path.width / intrinsicWidth;
            const scaleY = path.height / intrinsicHeight;
            ctx.scale(scaleX, scaleY);

            // Adjust lineWidth to not look distorted? 
            // ctx.lineWidth = path.lineWidth / Math.max(scaleX, scaleY);
            // Commonly, we might want the stroke to scale or stay constant. 
            // The user report implies "just the border gets resize", so content needs to fill the border.
            // Let's keep stroke uniform for now by dividing.
            ctx.lineWidth = path.lineWidth / Math.max(scaleX, scaleY);
        } else {
            ctx.lineWidth = path.lineWidth;
        }

        ctx.beginPath();
        ctx.moveTo(path.points[0].x, path.points[0].y);
        for (let i = 1; i < path.points.length; i++) {
            ctx.lineTo(path.points[i].x, path.points[i].y);
        }

        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.strokeStyle = path.color;
        ctx.globalAlpha = path.opacity;
        ctx.stroke();
        ctx.closePath();
        ctx.restore();
    }

    onSignatureSizeChange(newWidth: number) {
        if (this.selectedItem && this.selectedItemType === 'signature') {
            const sig = this.selectedItem as PlacedSignature;
            // Maintain aspect ratio
            // We need original ratio. If we don't have it, assume current ratio
            const ratio = sig.width / sig.height;

            sig.width = newWidth;
            sig.height = newWidth / ratio;
            this.redrawCanvas();
        }
    }

    redrawSpecificPage(pageNumber: number) {
        const canvas = this.getCanvasForPage(pageNumber);
        if (!canvas) return;

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        ctx.clearRect(0, 0, canvas.width, canvas.height);

        // 1. Draw Signatures
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        // 0. Draw Watermarks (text or image)
        const pageWatermarks = this.placedWatermarks.filter(w => w.page === pageNumber);
        pageWatermarks.forEach(w => {
            ctx.save();

            if (w.imageData) {
                const img = new Image();
                img.onload = () => {
                    const width = w.width || img.width || 300;
                    const height = w.height || img.height || 200;
                    w.width = width;
                    w.height = height;

                    const centerX = w.x + width / 2;
                    const centerY = w.y + height / 2;

                    if (w.rotation) {
                        ctx.translate(centerX, centerY);
                        ctx.rotate(-w.rotation * Math.PI / 180);
                        ctx.translate(-centerX, -centerY);
                    }

                    ctx.globalAlpha = w.opacity;
                    ctx.drawImage(img, w.x, w.y, width, height);

                    if (this.selectedItem === w) {
                        this.drawSelectionBorder(ctx, w.x, w.y, width, height, true);
                    }
                    ctx.restore();
                };
                img.src = w.imageData;
            } else {
                ctx.font = `bold ${w.size}px Arial`;

                const metrics = ctx.measureText(w.text);
                const width = metrics.width;
                const height = w.size;
                w.width = width;
                w.height = height;

                ctx.globalAlpha = w.opacity;
                ctx.fillStyle = w.color;

                const centerX = w.x + width / 2;
                const centerY = w.y + height / 2;

                if (w.rotation) {
                    ctx.translate(centerX, centerY);
                    ctx.rotate(-w.rotation * Math.PI / 180);
                    ctx.translate(-centerX, -centerY);
                }

                ctx.textBaseline = 'top';
                ctx.textAlign = 'left';
                ctx.fillText(w.text, w.x, w.y);

                if (this.selectedItem === w) {
                    this.drawSelectionBorder(ctx, w.x, w.y, width, height, true);
                }
                ctx.restore();
            }
        });

        // 1. Draw Signatures
        const pageSignatures = this.placedSignatures.filter(sig => sig.page === pageNumber);
        pageSignatures.forEach(sig => {
            const img = new Image();
            img.onload = () => {
                ctx.save();

                // Rotation (Need to pivot around center)
                const cx = sig.x + sig.width / 2;
                const cy = sig.y + sig.height / 2;
                if (sig.rotation) {
                    ctx.translate(cx, cy);
                    ctx.rotate(sig.rotation * Math.PI / 180);
                    ctx.translate(-cx, -cy);
                }

                // Opacity
                const opacity = sig.opacity !== undefined ? sig.opacity : 1.0;
                ctx.globalAlpha = opacity;

                if (sig.color && sig.color !== 'transparent') {
                    // Use offscreen canvas to tint the signature
                    const offCanvas = document.createElement('canvas');
                    offCanvas.width = sig.width;
                    offCanvas.height = sig.height;
                    const offCtx = offCanvas.getContext('2d');
                    if (offCtx) {
                        // Draw image to offscreen
                        offCtx.drawImage(img, 0, 0, sig.width, sig.height);

                        // Apply color using composite operation
                        offCtx.globalCompositeOperation = 'source-in';
                        offCtx.fillStyle = sig.color;
                        offCtx.fillRect(0, 0, sig.width, sig.height);

                        // Draw tinted image to main canvas
                        ctx.drawImage(offCanvas, sig.x, sig.y, sig.width, sig.height);
                    } else {
                        // Fallback
                        ctx.drawImage(img, sig.x, sig.y, sig.width, sig.height);
                    }
                } else {
                    // Draw normal
                    ctx.drawImage(img, sig.x, sig.y, sig.width, sig.height);
                }

                if (this.selectedItem === sig) {
                    this.drawSelectionBorder(ctx, sig.x, sig.y, sig.width, sig.height, true);
                }
                ctx.restore();
            };
            img.src = sig.imageData;
        });

        // 2. Draw Paths (Pen & Highlighter - logic for freehand)
        const pagePaths = this.placedPaths.filter(p => p.page === pageNumber);
        pagePaths.forEach(path => {
            this.drawPath(ctx, path);
            if (this.selectedItem === path) {
                // Ensure hit area is clear
                this.drawSelectionBorder(ctx, path.x, path.y, path.width, path.height, false);
            }
        });

        // 3. Draw Redactions
        const pageRedactions = this.placedRedactions.filter(r => r.page === pageNumber);
        pageRedactions.forEach(r => {
            ctx.fillStyle = r.color;
            ctx.fillRect(r.x, r.y, r.width, r.height);
            if (this.selectedItem === r) {
                this.drawSelectionBorder(ctx, r.x, r.y, r.width, r.height, true);
            }
        });

        // 4. Draw Rectangles
        const pageRectangles = this.placedRectangles.filter(r => r.page === pageNumber);
        pageRectangles.forEach(r => {
            ctx.save();
            ctx.globalAlpha = r.opacity !== undefined ? r.opacity : 1.0;
            const cx = r.x + r.width / 2;
            const cy = r.y + r.height / 2;
            if (r.rotation) {
                ctx.translate(cx, cy);
                ctx.rotate(r.rotation * Math.PI / 180);
                ctx.translate(-cx, -cy);
            }

            ctx.strokeStyle = r.color;
            ctx.lineWidth = r.lineWidth;
            ctx.strokeRect(r.x, r.y, r.width, r.height);
            if (r.fillColor && r.fillColor !== 'transparent') {
                ctx.fillStyle = r.fillColor;
                ctx.fillRect(r.x, r.y, r.width, r.height);
            }
            if (this.selectedItem === r) {
                this.drawSelectionBorder(ctx, r.x, r.y, r.width, r.height, true);
            }
            ctx.restore();
        });

        // 5. Draw Highlights (Box)
        const pageHighlights = this.placedHighlights.filter(h => h.page === pageNumber);
        pageHighlights.forEach(h => {
            ctx.globalAlpha = h.opacity;
            ctx.fillStyle = h.color;
            ctx.fillRect(h.x, h.y, h.width, h.height);
            ctx.globalAlpha = 1.0;
            if (this.selectedItem === h) {
                this.drawSelectionBorder(ctx, h.x, h.y, h.width, h.height, true);
            }
        });

        // 6. Draw Annotations
        const pageAnnotations = this.placedAnnotations.filter(a => a.page === pageNumber);
        pageAnnotations.forEach(a => {
            ctx.save();
            ctx.font = `${a.size}px Arial`;
            const metrics = ctx.measureText(a.text);
            const width = metrics.width;
            const height = a.size;

            const cx = a.x + width / 2;
            const cy = a.y - height / 2; // Baseline adjustment

            if (a.rotation) {
                ctx.translate(cx, cy);
                ctx.rotate(a.rotation * Math.PI / 180);
                ctx.translate(-cx, -cy);
            }

            ctx.fillStyle = a.color;
            ctx.fillText(a.text, a.x, a.y);

            if (this.selectedItem === a) {
                this.drawSelectionBorder(ctx, a.x, a.y - height, width, height, true);
            }
            ctx.restore();
        });

        // 7. Draw Current Drawing State
        if (this.isDrawing && this.currentPage === pageNumber) {
            if (this.currentTool === 'draw' || (this.currentTool === 'highlight' && this.currentPathPoints.length > 0)) {
                // Freehand drawing in progress
                const isHighlight = this.currentTool === 'highlight';
                const tempPath: PlacedPath = {
                    points: this.currentPathPoints,
                    x: 0,
                    y: 0,
                    width: 0,
                    height: 0,
                    type: isHighlight ? 'highlight' : 'pen',
                    color: this.selectedColor,
                    lineWidth: this.lineWidth,
                    opacity: isHighlight ? this.opacity * 0.5 : this.opacity,
                    page: this.currentPage
                };
                this.drawPath(ctx, tempPath);
            } else if (this.currentDrawingRect && this.startPoint) {
                const rectRequest = { ...this.currentDrawingRect };

                if (this.currentTool === 'redact') {
                    ctx.fillStyle = this.selectedColor;
                    ctx.fillRect(rectRequest.x, rectRequest.y, rectRequest.width, rectRequest.height);
                } else if (this.currentTool === 'rectangle') {
                    ctx.strokeStyle = this.selectedColor;
                    ctx.lineWidth = this.lineWidth;
                    ctx.strokeRect(rectRequest.x, rectRequest.y, rectRequest.width, rectRequest.height);
                    if (this.selectedFillColor !== 'transparent') {
                        ctx.fillStyle = this.selectedFillColor;
                        ctx.fillRect(rectRequest.x, rectRequest.y, rectRequest.width, rectRequest.height);
                    }
                } else if (this.currentTool === 'highlight' && !this.currentPathPoints.length) {
                    // Box highlight fallback if no points (drag mode)
                    ctx.globalAlpha = 0.5;
                    ctx.fillStyle = this.selectedColor;
                    ctx.fillRect(rectRequest.x, rectRequest.y, rectRequest.width, rectRequest.height);
                    ctx.globalAlpha = 1.0;
                }
            }
        }
    }

    drawSelectionBorder(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, showRotationHandle: boolean = false) {
        ctx.strokeStyle = '#007aff';
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 5]);
        ctx.strokeRect(x, y, w, h);
        ctx.setLineDash([]);

        if (showRotationHandle) {
            const cx = x + w / 2;
            const cy = y;
            const handleLen = 20;

            ctx.beginPath();
            ctx.moveTo(cx, cy);
            ctx.lineTo(cx, cy - handleLen);
            ctx.stroke();

            ctx.beginPath();
            ctx.fillStyle = '#007aff';
            ctx.arc(cx, cy - handleLen, 4, 0, Math.PI * 2);
            ctx.fill();
        }
        // Resize Handles (Corners)
        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = '#007aff';
        ctx.lineWidth = 2;
        const handleSize = 8;
        const half = handleSize / 2;

        // TL, TR, BL, BR
        const corners = [
            { x: x - half, y: y - half }, // TL
            { x: x + w - half, y: y - half }, // TR
            { x: x - half, y: y + h - half }, // BL
            { x: x + w - half, y: y + h - half } // BR
        ];

        corners.forEach(c => {
            ctx.fillRect(c.x, c.y, handleSize, handleSize);
            ctx.strokeRect(c.x, c.y, handleSize, handleSize);
        });
    }

    checkRotationHit(x: number, y: number, item: any): boolean {
        if (!item || !item.width || !item.height) return false;

        // Transform mouse point to item's local un-rotated coordinate system
        const cx = item.x + item.width / 2;
        const cy = item.y + item.height / 2;
        const angle = (item.rotation || 0) * Math.PI / 180;

        const dx = x - cx;
        const dy = y - cy;

        const rotatedX = dx * Math.cos(-angle) - dy * Math.sin(-angle) + cx;
        const rotatedY = dx * Math.sin(-angle) + dy * Math.cos(-angle) + cy;

        // Rotation handle tip position in local space
        const handleX = cx;
        const handleY = item.y - 22; // 2 (padding) + 20 (length)

        const dist = Math.sqrt(Math.pow(rotatedX - handleX, 2) + Math.pow(rotatedY - handleY, 2));
        return dist <= 8; // Hit radius
    }


    async generateThumbnails() {
        if (!this.pdfDocument) return;
        this.isGeneratingThumbnails = true;
        this.thumbnails = [];

        for (let i = 1; i <= this.pdfDocument.numPages; i++) {
            const page = await this.pdfDocument.getPage(i);
            const viewport = page.getViewport({ scale: 0.2 });
            const canvas = document.createElement('canvas');
            const context = canvas.getContext('2d');
            canvas.height = viewport.height;
            canvas.width = viewport.width;

            await page.render({ canvasContext: context!, viewport: viewport }).promise;
            this.thumbnails.push({ page: i, src: canvas.toDataURL() });
        }
        this.isGeneratingThumbnails = false;
    }

    isProgrammaticScroll = false;
jumpToPage(page: number) {
    if (page < 1) page = 1;
    if (page > this.totalPages) page = this.totalPages;
    if (this.currentPage === page) return;
    
    this.isProgrammaticScroll = true;
    this.currentPage = page;
    
    // Update the view
    this.cdr.detectChanges();
    
    requestAnimationFrame(() => {
        if (!this.scrollContainerRef) return;
        
        const container = this.scrollContainerRef.nativeElement;
        const pageElement = container.querySelector(`[data-page="${page}"]`);
        
        if (pageElement) {
            (pageElement as HTMLElement).scrollIntoView({
                behavior: 'smooth',
                block: 'start'
            });
            
            // Scroll thumbnail into view
            this.scrollThumbnailIntoView(page);
            
            // Reset the flag after scroll completes
            setTimeout(() => {
                this.isProgrammaticScroll = false;
            }, 500);
        } else {
            this.isProgrammaticScroll = false;
        }
    });
}
        ngAfterViewChecked() {
            // Ensure the active thumbnail is visible after page changes (e.g., via scroll or navigation)
        if (this.showThumbnails && this.currentPage) {
            const thumbElem = document.getElementById('thumb-page-' + this.currentPage);
            if (thumbElem) {
                thumbElem.scrollIntoView({ behavior: 'auto', block: 'nearest' });
            }
        }
        }
    // Tool Properties Position
    toolMenuPos = { x: 0, y: 0 };
    private persistToolSettings(tool: ToolMode) {
        if (!tool || tool === 'none') return;

        const existing = this.toolSettingsByTool[tool] || {};
        switch (tool) {
            case 'draw':
            case 'highlight':
                this.toolSettingsByTool[tool] = {
                    ...existing,
                    color: this.selectedColor,
                    lineWidth: this.lineWidth,
                    opacity: this.opacity
                };
                break;
            case 'text':
                this.toolSettingsByTool[tool] = {
                    ...existing,
                    color: this.selectedColor,
                    fontSize: this.fontSize
                };
                break;
            case 'rectangle':
                this.toolSettingsByTool[tool] = {
                    ...existing,
                    color: this.selectedColor,
                    lineWidth: this.lineWidth,
                    fillColor: this.selectedFillColor
                };
                break;
            case 'eraser':
                this.toolSettingsByTool[tool] = {
                    ...existing,
                    eraserSize: this.eraserSize
                };
                break;
            case 'redact':
                this.toolSettingsByTool[tool] = {
                    ...existing,
                    color: this.selectedColor
                };
                break;
            default:
                break;
        }
    }

    private applyToolSettings(tool: ToolMode) {
        const settings = this.toolSettingsByTool[tool];
        if (!settings) return;

        if (typeof settings.color === 'string') this.selectedColor = settings.color;
        if (typeof settings.lineWidth === 'number') this.lineWidth = settings.lineWidth;
        if (typeof settings.opacity === 'number') this.opacity = settings.opacity;
        if (typeof settings.fontSize === 'number') this.fontSize = settings.fontSize;
        if (typeof settings.fillColor === 'string') this.selectedFillColor = settings.fillColor;
        if (typeof settings.eraserSize === 'number') this.eraserSize = settings.eraserSize;
    }

    setTool(tool: ToolMode, event?: MouseEvent) {
        const previousTool = this.currentTool;
        this.persistToolSettings(previousTool);

        const nextTool: ToolMode = (tool === this.currentTool) ? 'none' : tool;
        this.currentTool = nextTool;

        if (nextTool !== 'none') {
            this.applyToolSettings(nextTool);
        }

        // Calculate position if event is provided
        if (event && event.currentTarget) {
            const button = event.currentTarget as HTMLElement;
            const rect = button.getBoundingClientRect();
            // Position centered below the button
            const centerX = rect.left + rect.width / 2;
            this.toolMenuPos = {
                x: centerX - 70,
                y: rect.bottom + 10
            };
        } else if (tool !== 'none') {
            this.toolMenuPos = { x: 200, y: 80 };
        }
        this.signatureMode = 'none';
        this.currentSignature = null;
        this.selectedItem = null;
        this.showAnnotationInput = false;

        this.redrawCanvas();
    }

    async selectSignatureMode(mode: SignatureMode) {
        // Bypass library modal; fetch from API immediately when "Get Signature" is clicked
        if (mode === 'library') {
            this.showSignatureMenu = false;
            const dataUrl = await this.signatureService.fetchUserSignature();
            if (dataUrl) {
                this.onSignatureGenerated(dataUrl);
            } else {
                alert('No signature available from server.');
            }
            return;
        }

        this.signatureMode = mode;
        if (mode === 'none') {
            this.setTool('select');
        }
    }

    async fetchCompanySeal() {
        this.showSignatureMenu = false;
        const dataUrl = await this.signatureService.fetchCompanySeal();
        if (dataUrl) {
            this.onSignatureGenerated(dataUrl, 'seal');
        } else {
            alert('No company seal available from server.');
        }
    }

    onSignatureGenerated(
        data: string | { imageData: string } | { images: string[] },
        origin: 'signature' | 'seal' = 'signature'
    ) {
        // Normalize incoming data to an image array
        let images: string[] = [];
        if (typeof data === 'string') {
            images = [data];
        } else if ('images' in data && Array.isArray((data as any).images)) {
            images = (data as any).images as string[];
        } else if ('imageData' in data) {
            images = [(data as any).imageData as string];
        }

        if (!images.length) {
            alert('No image found to place.');
            return;
        }

        this.selectionOptions = images;
        this.selectedOptionIndex = 0;
        this.selectionOrigin = origin;
        this.currentSignature = images[0];
        this.signatureMode = 'none';
        this.placementTitle = origin === 'seal' ? 'Apply Company Seal' : 'Apply Signature';

        // Show the page/placement dialog with preview/selection
        this.showPageSelectionDialog = true;
        this.showSignatureMenu = false;
    }

    cancelSignaturePlacement() {
        this.currentSignature = null;
        this.showSignatureMenu = false;
        this.showPageSelectionDialog = false;
        this.setTool('select');
    }

    placeSignatureOnAllPages() {
        this.isPlacingOnAllPages = true;
        this.showSignatureMenu = false;
        this.showPageSelectionDialog = false;
        // Ensure current signature reflects the selected option
        if (this.selectionOptions.length) {
            this.currentSignature = this.selectionOptions[this.selectedOptionIndex] || this.currentSignature;
        }
        // alert("Click on the document to place the signature on all pages at that position.");
    }

    placeSignatureNormally() {
        this.isPlacingOnAllPages = false;
        this.showSignatureMenu = false;
        this.showPageSelectionDialog = false;
        // Ensure current signature reflects the selected option
        if (this.selectionOptions.length) {
            this.currentSignature = this.selectionOptions[this.selectedOptionIndex] || this.currentSignature;
        }
    }

    chooseSignatureOption(index: number) {
        if (index < 0 || index >= this.selectionOptions.length) return;
        // Toggle selection on repeated click
        if (this.selectedOptionIndex === index) {
            this.selectedOptionIndex = -1;
            this.currentSignature = null;
        } else {
            this.selectedOptionIndex = index;
            this.currentSignature = this.selectionOptions[index];
        }
        this.redrawCanvas();
    }

    nextSignatureOption() {
        if (!this.selectionOptions.length) return;
        const current = this.selectedOptionIndex < 0 ? 0 : this.selectedOptionIndex;
        const next = (current + 1) % this.selectionOptions.length;
        this.chooseSignatureOption(next);
    }

    prevSignatureOption() {
        if (!this.selectionOptions.length) return;
        const current = this.selectedOptionIndex < 0 ? 0 : this.selectedOptionIndex;
        const prev = (current - 1 + this.selectionOptions.length) % this.selectionOptions.length;
        this.chooseSignatureOption(prev);
    }

    get previewTrackTransform(): string {
        const safeIndex = Math.max(0, this.selectedOptionIndex);
        const slide = Math.floor(safeIndex / 2);
        const offset = slide * 240;
        return `translateX(-${offset}px)`;
    }


    deleteSelected() {
        if (!this.selectedItem) return;

        const page = this.selectedItem.page;

        const action: HistoryAction = {
            type: 'remove',
            itemType: this.selectedItemType!,
            data: this.selectedItem,
            page: page
        };

        if (this.selectedItemType === 'signature') {
            const index = this.placedSignatures.indexOf(this.selectedItem);
            if (index > -1) this.placedSignatures.splice(index, 1);
        } else if (this.selectedItemType === 'redaction') {
            const index = this.placedRedactions.indexOf(this.selectedItem);
            if (index > -1) this.placedRedactions.splice(index, 1);
        } else if (this.selectedItemType === 'annotation') {
            const index = this.placedAnnotations.indexOf(this.selectedItem);
            if (index > -1) this.placedAnnotations.splice(index, 1);
        } else if (this.selectedItemType === 'rectangle') {
            const index = this.placedRectangles.indexOf(this.selectedItem);
            if (index > -1) this.placedRectangles.splice(index, 1);
        } else if (this.selectedItemType === 'highlight') {
            const index = this.placedHighlights.indexOf(this.selectedItem);
            if (index > -1) this.placedHighlights.splice(index, 1);
        } else if (this.selectedItemType === 'path') {
            const index = this.placedPaths.indexOf(this.selectedItem);
            if (index > -1) this.placedPaths.splice(index, 1);
        }

        this.addToHistory(action);
        this.selectedItem = null;
        this.selectedItemType = null;
        this.redrawCanvas(page);
    }

    onCanvasMouseDown(event: MouseEvent, page: number) {
        this.currentPage = page;
        const canvas = this.getCanvasForPage(page);
        if (!canvas) return;

        const rect = canvas.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;

        if (this.currentTool === 'draw' || this.currentTool === 'highlight') {
            this.isDrawing = true;
            this.currentPathPoints = [{ x, y }];
            this.startPoint = { x, y };
        } else if (this.currentTool === 'eraser') {
            this.isDrawing = true;
            this.eraseAt(x, y, page); // Erase on click too
        } else if (this.currentTool === 'redact' || this.currentTool === 'rectangle') {
            this.isDrawing = true;
            this.startPoint = { x, y };
        } else if (this.currentTool === 'select' || (!this.currentSignature && this.currentTool === 'none')) {
            if (this.selectedItem && this.selectedItem.page === page && this.checkRotationHit(x, y, this.selectedItem)) {
                this.isRotating = true;
                this.initialRotation = this.selectedItem.rotation || 0;
                const cx = this.selectedItem.x + this.selectedItem.width / 2;
                const cy = this.selectedItem.y + this.selectedItem.height / 2;
                this.rotationStartAngle = Math.atan2(y - cy, x - cx);
                return;
            }

            if (this.selectedItem && this.selectedItem.page === page) {
                const handle = this.getResizeHandle(x, y, page);
                if (handle) {
                    const item = this.selectedItem;

                    let boundsX = item.x;
                    let boundsY = item.y;
                    let boundsWidth = item.width || 0;
                    let boundsHeight = item.height || 0;

                    // Annotations store y as baseline; bounds need top-left.
                    if (this.selectedItemType === 'annotation') {
                        const h = boundsHeight || item.size || 0;
                        boundsHeight = h;
                        boundsY = item.y - h;
                    }

                    if (!boundsWidth || !boundsHeight) return;

                    let angle = (item.rotation || 0) * Math.PI / 180;
                    if (item.type === 'watermark') angle = -angle;

                    this.isResizing = true;
                    this.resizeStart = {
                        mouseX: x,
                        mouseY: y,
                        storedX: item.x,
                        storedY: item.y,
                        storedWidth: item.width || boundsWidth,
                        storedHeight: item.height || boundsHeight,
                        storedSize: item.size,
                        boundsX,
                        boundsY,
                        boundsWidth,
                        boundsHeight,
                        angleRad: angle,
                        handle
                    };
                    return;
                }
            }

            this.checkHitDetection(x, y, page);
            if (this.selectedItem) {
                this.isDraggingItem = true;
                this.dragOffset = {
                    x: x - this.selectedItem.x,
                    y: y - this.selectedItem.y
                };
                this.initialItemPosition = { x: this.selectedItem.x, y: this.selectedItem.y };
            }
        }
    }

    private getResizeHandle(x: number, y: number, page: number): ResizeHandle | null {
        if (!this.selectedItem || this.selectedItem.page !== page) return null;

        const handleSize = 10;
        const item = this.selectedItem;

        let boundsX = item.x;
        let boundsY = item.y;
        let boundsWidth = item.width || 0;
        let boundsHeight = item.height || 0;

        if (this.selectedItemType === 'annotation') {
            const h = boundsHeight || item.size || 0;
            boundsHeight = h;
            boundsY = item.y - h;
        }

        if (!boundsWidth || !boundsHeight) return null;

        const cx = boundsX + boundsWidth / 2;
        const cy = boundsY + boundsHeight / 2;

        let angle = (item.rotation || 0) * Math.PI / 180;
        if (item.type === 'watermark') angle = -angle;

        // Un-rotate mouse point into bounds space
        const dx = x - cx;
        const dy = y - cy;
        const lx = dx * Math.cos(-angle) - dy * Math.sin(-angle) + cx;
        const ly = dx * Math.sin(-angle) + dy * Math.cos(-angle) + cy;

        const left = boundsX;
        const top = boundsY;
        const right = boundsX + boundsWidth;
        const bottom = boundsY + boundsHeight;

        const nearPoint = (px: number, py: number) => {
            const dist = Math.sqrt(Math.pow(lx - px, 2) + Math.pow(ly - py, 2));
            return dist <= handleSize;
        };

        // Prefer corners
        if (nearPoint(left, top)) return 'tl';
        if (nearPoint(right, top)) return 'tr';
        if (nearPoint(left, bottom)) return 'bl';
        if (nearPoint(right, bottom)) return 'br';

        // Then edges (allow near-border resize)
        const between = (v: number, a: number, b: number) => v >= Math.min(a, b) && v <= Math.max(a, b);
        if (Math.abs(lx - left) <= handleSize && between(ly, top, bottom)) return 'l';
        if (Math.abs(lx - right) <= handleSize && between(ly, top, bottom)) return 'r';
        if (Math.abs(ly - top) <= handleSize && between(lx, left, right)) return 't';
        if (Math.abs(ly - bottom) <= handleSize && between(lx, left, right)) return 'b';

        return null;
    }

    private cursorForHandle(handle: ResizeHandle): string {
        if (handle === 'tl' || handle === 'br') return 'nwse-resize';
        if (handle === 'tr' || handle === 'bl') return 'nesw-resize';
        if (handle === 't' || handle === 'b') return 'ns-resize';
        return 'ew-resize';
    }

    eraseAt(x: number, y: number, page: number) {
        const radius = this.eraserSize / 2;
        let needsRedraw = false;

        // Helper for box intersection
        const hitBox = (item: any) => {
            return x >= item.x - radius && x <= item.x + item.width + radius &&
                y >= item.y - radius && y <= item.y + item.height + radius;
        };

        // 1. Signatures
        const sigsToRemove = this.placedSignatures.filter(s => s.page === page && hitBox(s));
        if (sigsToRemove.length > 0) {
            this.placedSignatures = this.placedSignatures.filter(s => !sigsToRemove.includes(s));
            this.addToHistory({ type: 'remove', itemType: 'signature', data: sigsToRemove, isBulk: true, page: page });
            needsRedraw = true;
        }

        // 2. Redactions
        const redsToRemove = this.placedRedactions.filter(r => r.page === page && hitBox(r));
        if (redsToRemove.length > 0) {
            this.placedRedactions = this.placedRedactions.filter(r => !redsToRemove.includes(r));
            redsToRemove.forEach(r => this.addToHistory({ type: 'remove', itemType: 'redaction', data: r, page: page }));
            needsRedraw = true;
        }

        // 3. Rectangles
        const rectsToRemove = this.placedRectangles.filter(r => r.page === page && hitBox(r));
        if (rectsToRemove.length > 0) {
            this.placedRectangles = this.placedRectangles.filter(r => !rectsToRemove.includes(r));
            rectsToRemove.forEach(r => this.addToHistory({ type: 'remove', itemType: 'rectangle', data: r, page: page }));
            needsRedraw = true;
        }

        // 4. Highlights
        const highsToRemove = this.placedHighlights.filter(h => h.page === page && hitBox(h));
        if (highsToRemove.length > 0) {
            this.placedHighlights = this.placedHighlights.filter(h => !highsToRemove.includes(h));
            highsToRemove.forEach(h => this.addToHistory({ type: 'remove', itemType: 'highlight', data: h, page: page }));
            needsRedraw = true;
        }

        // 5. Annotations (Text)
        // Need simplified check since we don't calculate exact width here easily without context
        // Approximation: height ~ size, width ~ size * len * 0.6
        const annsToRemove = this.placedAnnotations.filter(a => {
            if (a.page !== page) return false;
            const w = a.text.length * (a.size * 0.6);
            return x >= a.x - radius && x <= a.x + w + radius &&
                y >= a.y - a.size - radius && y <= a.y + radius;
        });
        if (annsToRemove.length > 0) {
            this.placedAnnotations = this.placedAnnotations.filter(a => !annsToRemove.includes(a));
            annsToRemove.forEach(a => this.addToHistory({ type: 'remove', itemType: 'annotation', data: a, page: page }));
            needsRedraw = true;
        }

        // 6. Paths (Distance Check)
        const pathsToRemove = this.placedPaths.filter(p => {
            if (p.page !== page) return false;
            // Check if any point is within radius? Too strict.
            // Check if point close to any segment
            for (let i = 0; i < p.points.length - 1; i++) {
                const p1 = p.points[i];
                const p2 = p.points[i + 1];
                if (this.distToSegment(x, y, p1.x, p1.y, p2.x, p2.y) <= radius) return true;
            }
            return false;
        });
        if (pathsToRemove.length > 0) {
            this.placedPaths = this.placedPaths.filter(p => !pathsToRemove.includes(p));
            pathsToRemove.forEach(p => this.addToHistory({ type: 'remove', itemType: 'path', data: p, page: page }));
            needsRedraw = true;
        }

        // 7. Watermarks
        const watermarksToRemove = this.placedWatermarks.filter(w => {
            if (w.page !== page) return false;
            // Use width/height stored during draw/selection
            const width = w.width || w.size * w.text.length * 0.6;
            const height = w.height || w.size;
            return x >= w.x - radius && x <= w.x + width + radius &&
                y >= w.y - radius && y <= w.y + height + radius;
        });
        if (watermarksToRemove.length > 0) {
            this.placedWatermarks = this.placedWatermarks.filter(w => !watermarksToRemove.includes(w));
            watermarksToRemove.forEach(w => this.addToHistory({ type: 'remove', itemType: 'watermark', data: w, page: page }));
            needsRedraw = true;
        }

        if (needsRedraw) {
            this.redrawCanvas(page);
        }
    }

    distToSegment(x: number, y: number, x1: number, y1: number, x2: number, y2: number) {
        const A = x - x1;
        const B = y - y1;
        const C = x2 - x1;
        const D = y2 - y1;

        const dot = A * C + B * D;
        const len_sq = C * C + D * D;
        let param = -1;
        if (len_sq != 0) //in case of 0 length line
            param = dot / len_sq;

        let xx, yy;

        if (param < 0) {
            xx = x1;
            yy = y1;
        } else if (param > 1) {
            xx = x2;
            yy = y2;
        } else {
            xx = x1 + param * C;
            yy = y1 + param * D;
        }

        const dx = x - xx;
        const dy = y - yy;
        return Math.sqrt(dx * dx + dy * dy);
    }

    isPointInRotatedRect(x: number, y: number, item: any): boolean {
        if (!item.width || !item.height) return false; // Safety
        const cx = item.x + item.width / 2;
        const cy = item.y + item.height / 2;
        const angle = (item.rotation || 0) * Math.PI / 180;

        const dx = x - cx;
        const dy = y - cy;

        // Un-rotate point
        const rotatedX = dx * Math.cos(-angle) - dy * Math.sin(-angle) + cx;
        const rotatedY = dx * Math.sin(-angle) + dy * Math.cos(-angle) + cy;

        return rotatedX >= item.x && rotatedX <= item.x + item.width &&
            rotatedY >= item.y && rotatedY <= item.y + item.height;
    }

    checkHitDetection(x: number, y: number, page: number) {
        // Signatures
        const sig = this.placedSignatures.find(s => s.page === page && this.isPointInRotatedRect(x, y, s));
        if (sig) {
            this.selectedItem = sig;
            this.selectedItemType = 'signature';
            this.redrawCanvas(page);
            return;
        }

        // Redactions
        const red = this.placedRedactions.find(r => r.page === page && this.isPointInRotatedRect(x, y, r));
        if (red) {
            this.selectedItem = red;
            this.selectedItemType = 'redaction';
            this.redrawCanvas(page);
            return;
        }

        // Rectangles
        const rect = this.placedRectangles.find(r => r.page === page && this.isPointInRotatedRect(x, y, r));
        if (rect) {
            this.selectedItem = rect;
            this.selectedItemType = 'rectangle';
            this.redrawCanvas(page);
            return;
        }

        // Highlights
        const high = this.placedHighlights.find(h => h.page === page && this.isPointInRotatedRect(x, y, h));
        if (high) {
            this.selectedItem = high;
            this.selectedItemType = 'highlight';
            this.redrawCanvas(page);
            return;
        }

        // Paths (Improved Bounding Box check)
        const path = this.placedPaths.find(p => {
            if (p.page !== page) return false;
            // Bounds check using stored rect
            return x >= p.x && x <= p.x + p.width && y >= p.y && y <= p.y + p.height;
        });
        if (path) {
            this.selectedItem = path;
            this.selectedItemType = 'path';
            this.redrawCanvas(page);
            return;
        }

        // Annotations
        const canvas = this.getCanvasForPage(page);
        const ctx = canvas?.getContext('2d');
        if (ctx) {
            const ann = this.placedAnnotations.find(a => {
                if (a.page !== page) return false;
                ctx.font = `${a.size}px Arial`;
                const metrics = ctx.measureText(a.text);
                const width = metrics.width;
                const height = a.size;
                // create temp object for hit check
                const tempItem = { x: a.x, y: a.y - height, width, height, rotation: a.rotation };
                return this.isPointInRotatedRect(x, y, tempItem);
            });
            if (ann) {
                this.selectedItem = ann;
                this.selectedItemType = 'annotation';
                this.redrawCanvas(page);
                return;
            }
        }

        // Watermarks (text or image)
        const wm = this.placedWatermarks.find(w => {
            if (w.page !== page) return false;
            // Ensure dimensions exist for hit/resize
            if (!w.width || !w.height) {
                w.width = w.width || 300;
                w.height = w.height || 150;
            }
            return this.isPointInRotatedRect(x, y, w);
        });
        if (wm) {
            this.selectedItem = wm;
            this.selectedItemType = 'watermark';
            this.redrawCanvas(page);
            return;
        }

        // Deselect
        if (this.selectedItem) {
            const oldPage = this.selectedItem.page;
            this.selectedItem = null;
            this.selectedItemType = null;
            this.redrawCanvas(oldPage);
        }
    }

    checkResizeHit(x: number, y: number, page: number): boolean {
        return this.getResizeHandle(x, y, page) !== null;
    }

    onCanvasMouseMove(event: MouseEvent, page: number) {
        const canvas = this.getCanvasForPage(page);
        if (!canvas) return;

        const rect = canvas.getBoundingClientRect();
        const currentX = event.clientX - rect.left;
        const currentY = event.clientY - rect.top;

        // Cursor
        let cursor = 'default';
        if (['redact', 'rectangle', 'highlight', 'text', 'draw', 'eraser'].includes(this.currentTool) || this.currentSignature) {
            cursor = 'crosshair';
        } else if (this.currentTool === 'select') {
            if (this.isResizing) {
                cursor = this.resizeStart ? this.cursorForHandle(this.resizeStart.handle) : 'nwse-resize';
            } else if (this.isRotating) {
                cursor = 'grabbing';
            } else if (this.selectedItem && this.selectedItem.page === page) {
                // Check handlers FIRST before move cursor
                if (this.checkRotationHit(currentX, currentY, this.selectedItem)) {
                    cursor = 'grab';
                } else {
                    const handle = this.getResizeHandle(currentX, currentY, page);
                    if (handle) {
                        cursor = this.cursorForHandle(handle);
                    } else if (this.checkHitDetectionOnly(currentX, currentY, page)) {
                        // Only show move cursor if hovering valid item AND NOT a handle
                        cursor = 'move';
                    } else {
                        // Check if simply hovering over other selectable items
                        if (this.checkHitDetectionOnly(currentX, currentY, page)) {
                            cursor = 'pointer';
                        }
                    }
                }
            } else {
                // Not selected, but hovering item
                if (this.checkHitDetectionOnly(currentX, currentY, page)) {
                    cursor = 'pointer';
                }
            }
        }
        canvas.style.cursor = cursor;

        if (this.isDrawing) {
            if (this.currentTool === 'draw' || this.currentTool === 'highlight') {
                this.currentPathPoints.push({ x: currentX, y: currentY });
                this.redrawCanvas(page);
            } else if (this.currentTool === 'eraser') {
                this.eraseAt(currentX, currentY, page);
            } else if (this.startPoint) {
                this.currentDrawingRect = {
                    x: Math.min(this.startPoint.x, currentX),
                    y: Math.min(this.startPoint.y, currentY),
                    width: Math.abs(currentX - this.startPoint.x),
                    height: Math.abs(currentY - this.startPoint.y)
                };
                this.redrawCanvas(page);
            }
        } else if (this.isRotating && this.selectedItem) {
            const cx = this.selectedItem.x + this.selectedItem.width / 2;
            const cy = this.selectedItem.y + this.selectedItem.height / 2;
            const angle = Math.atan2(currentY - cy, currentX - cx);
            const diff = angle - this.rotationStartAngle;

            // Invert diff for watermarks because visual rotation is inverted
            const isWatermark = this.selectedItem.type === 'watermark';
            const finalDiff = isWatermark ? -diff : diff;

            const deg = (this.initialRotation + finalDiff * 180 / Math.PI) % 360;
            this.selectedItem.rotation = deg;
            this.redrawCanvas(page);

        } else if (this.isResizing && this.selectedItem && this.resizeStart) {
            const item = this.selectedItem;
            const st = this.resizeStart;

            const dx_raw = currentX - st.mouseX;
            const dy_raw = currentY - st.mouseY;

            const angle = st.angleRad;
            const dW = dx_raw * Math.cos(angle) + dy_raw * Math.sin(angle);
            const dH = -dx_raw * Math.sin(angle) + dy_raw * Math.cos(angle);

            const w0 = st.boundsWidth;
            const h0 = st.boundsHeight;

            const hasLeft = st.handle === 'l' || st.handle === 'tl' || st.handle === 'bl';
            const hasRight = st.handle === 'r' || st.handle === 'tr' || st.handle === 'br';
            const hasTop = st.handle === 't' || st.handle === 'tl' || st.handle === 'tr';
            const hasBottom = st.handle === 'b' || st.handle === 'bl' || st.handle === 'br';
            const isCorner = st.handle === 'tl' || st.handle === 'tr' || st.handle === 'bl' || st.handle === 'br';

            let newW = w0;
            let newH = h0;
            if (hasLeft) newW = w0 - dW;
            if (hasRight) newW = w0 + dW;
            if (hasTop) newH = h0 - dH;
            if (hasBottom) newH = h0 + dH;

            // Aspect ratio lock for signatures/watermarks/annotations (only on corners)
            if (isCorner && ['signature', 'watermark', 'annotation'].includes(this.selectedItemType!)) {
                const ratio = w0 / h0;
                if (Math.abs(newW - w0) > Math.abs(newH - h0)) {
                    newH = newW / ratio;
                } else {
                    newW = newH * ratio;
                }
            }

            const minW = 20;
            const minH = 20;
            newW = Math.max(minW, newW);
            newH = Math.max(minH, newH);

            // For annotation, font size drives width. Keep visuals + hit box aligned.
            if (this.selectedItemType === 'annotation') {
                const canvas = this.getCanvasForPage(page);
                const ctx = canvas?.getContext('2d');
                const nextSize = Math.max(8, Math.min(200, newH));
                newH = nextSize;
                if (ctx) {
                    ctx.font = `${nextSize}px Arial`;
                    newW = ctx.measureText(item.text).width || (item.text.length * (nextSize * 0.6));
                } else {
                    newW = item.text.length * (nextSize * 0.6);
                }
            }

            const localShiftX = hasLeft ? (w0 - newW) : 0;
            const localShiftY = hasTop ? (h0 - newH) : 0;

            const shiftRawX = localShiftX * Math.cos(angle) - localShiftY * Math.sin(angle);
            const shiftRawY = localShiftX * Math.sin(angle) + localShiftY * Math.cos(angle);

            const newBoundsX = st.boundsX + shiftRawX;
            const newBoundsY = st.boundsY + shiftRawY;

            if (this.selectedItemType === 'annotation') {
                item.x = newBoundsX;
                item.y = newBoundsY + newH; // baseline
                item.width = newW;
                item.height = newH;
                item.size = newH;
            } else {
                item.x = newBoundsX;
                item.y = newBoundsY;
                item.width = newW;
                item.height = newH;
                if (this.selectedItemType === 'watermark') {
                    item.size = newH;
                }
            }

            this.redrawCanvas(page);

        } else if (this.isDraggingItem && this.selectedItem && this.dragOffset) {
            if (this.selectedItem.page === page) {
                this.selectedItem.x = currentX - this.dragOffset.x;
                this.selectedItem.y = currentY - this.dragOffset.y;
                this.redrawCanvas(page);
            }
        }
    }


    checkHitDetectionOnly(x: number, y: number, page: number): boolean {
        // Helper to check bounds safely
        const hit = (item: any) => {
            const w = item.width || 0;
            const h = item.height || 0;
            return item.page === page && x >= item.x && x <= item.x + w && y >= item.y && y <= item.y + h;
        };

        return !!this.placedSignatures.find(s => hit(s)) ||
            !!this.placedRedactions.find(r => hit(r)) ||
            !!this.placedRectangles.find(r => hit(r)) ||
            !!this.placedHighlights.find(h => hit(h)) ||
            !!this.placedAnnotations.find(a => hit(a)) ||
            !!this.placedWatermarks.find(w => hit(w)) ||
            !!this.placedPaths.find(p => hit(p));
    }

    onCanvasMouseUp(event: MouseEvent, page: number) {
        if (this.isDrawing) {
            this.isDrawing = false; // Stop drawing

            if (this.currentTool === 'draw' || this.currentTool === 'highlight') {
                const isHighlight = this.currentTool === 'highlight';

                // Calculate bounding box
                const xs = this.currentPathPoints.map(p => p.x);
                const ys = this.currentPathPoints.map(p => p.y);
                const minX = Math.min(...xs);
                const minY = Math.min(...ys);
                const maxX = Math.max(...xs);
                const maxY = Math.max(...ys);
                const w = maxX - minX;
                const h = maxY - minY;

                // Normalize points relative to (minX, minY)
                const normalizedPoints = this.currentPathPoints.map(p => ({
                    x: p.x - minX,
                    y: p.y - minY
                }));

                const path: PlacedPath = {
                    points: normalizedPoints,
                    x: minX,
                    y: minY,
                    width: w,
                    height: h,
                    rotation: 0,
                    type: isHighlight ? 'highlight' : 'pen',
                    color: this.selectedColor,
                    lineWidth: this.lineWidth,
                    opacity: isHighlight ? this.opacity * 0.5 : this.opacity,
                    page: page
                };
                this.placedPaths.push(path);
                this.addToHistory({ type: 'add', itemType: 'path', data: path, page: page });
                this.currentPathPoints = [];

            } else if (this.currentTool === 'eraser') {
                // Done
            } else if (this.currentDrawingRect) {
                if (this.currentTool === 'redact') {
                    const item: PlacedRedaction = { ...this.currentDrawingRect, page: page, color: this.selectedColor };
                    this.placedRedactions.push(item);
                    this.addToHistory({ type: 'add', itemType: 'redaction', data: item, page: page });
                } else if (this.currentTool === 'rectangle') {
                    const item: PlacedRectangle = {
                        ...this.currentDrawingRect,
                        page: page,
                        color: this.selectedColor,
                        fillColor: this.selectedFillColor,
                        lineWidth: this.lineWidth,
                        opacity: 1.0 // Default to 1.0
                    };
                    this.placedRectangles.push(item);
                    this.addToHistory({ type: 'add', itemType: 'rectangle', data: item, page: page });
                }
            }
            this.currentDrawingRect = null;
            this.startPoint = null;
            this.redrawCanvas(page);

        } else if (this.isRotating) {
            this.isRotating = false;
            // Check if rotation changed
            if (this.selectedItem && this.selectedItem.rotation !== this.initialRotation) {
                this.addToHistory({
                    type: 'modify',
                    itemType: this.selectedItemType!,
                    data: this.selectedItem,
                    page: page,
                    previousState: { rotation: this.initialRotation },
                    newState: { rotation: this.selectedItem.rotation }
                });
            }

        } else if (this.isResizing) {
            this.isResizing = false;
            if (this.selectedItem && this.resizeStart) {
                // Check if size/pos changed
                if (this.resizeStart.storedWidth !== this.selectedItem.width ||
                    this.resizeStart.storedHeight !== this.selectedItem.height ||
                    this.resizeStart.storedX !== this.selectedItem.x ||
                    this.resizeStart.storedY !== this.selectedItem.y) {
                    this.addToHistory({
                        type: 'modify',
                        itemType: this.selectedItemType!,
                        data: this.selectedItem,
                        page: page,
                        previousState: {
                            width: this.resizeStart.storedWidth,
                            height: this.resizeStart.storedHeight,
                            x: this.resizeStart.storedX,
                            y: this.resizeStart.storedY,
                            size: (this.selectedItemType === 'annotation' || this.selectedItemType === 'watermark') ? this.resizeStart.storedSize : undefined
                        },
                        newState: {
                            width: this.selectedItem.width,
                            height: this.selectedItem.height,
                            x: this.selectedItem.x,
                            y: this.selectedItem.y,
                            size: (this.selectedItemType === 'annotation' || this.selectedItemType === 'watermark') ? this.selectedItem.size : undefined
                        }
                    });
                }
            }
            this.resizeStart = null;

        } else if (this.currentTool === 'text' && !this.isDraggingItem) {
            const canvas = this.getCanvasForPage(page);
            if (canvas) {
                const rect = canvas.getBoundingClientRect();
                const x = event.clientX - rect.left;
                const y = event.clientY - rect.top;
                this.showAnnotationInput = true;
                this.annotationInputPos = { x, y };
                this.annotationText = '';
                this.currentPage = page;
                setTimeout(() => this.annotationInputRef?.nativeElement.focus());
            }
        } else if (this.currentSignature) {
            this.handleSignaturePlacement(event, page);
        } else if (this.isDraggingItem && this.selectedItem && this.initialItemPosition) {
            // Check if moved
            if (this.initialItemPosition.x !== this.selectedItem.x || this.initialItemPosition.y !== this.selectedItem.y) {
                this.addToHistory({
                    type: 'move',
                    itemType: this.selectedItemType!,
                    data: this.selectedItem,
                    page: page,
                    previousPosition: this.initialItemPosition,
                    newPosition: { x: this.selectedItem.x, y: this.selectedItem.y }
                });
            }
            this.isDraggingItem = false;
            this.initialItemPosition = null;
        }
    }


    onAnnotationInputBlur() {
        if (this.showAnnotationInput && this.annotationText.trim()) {
            // Measure text width
            const canvas = this.getCanvasForPage(this.currentPage);
            let width = 0;
            if (canvas) {
                const ctx = canvas.getContext('2d');
                if (ctx) {
                    ctx.font = `${this.fontSize}px Arial`;
                    width = ctx.measureText(this.annotationText).width;
                }
            }
            // Fallback magnitude if canvas context fails
            if (!width) width = this.annotationText.length * (this.fontSize * 0.6);

            const annotation: PlacedAnnotation = {
                text: this.annotationText,
                x: this.annotationInputPos.x,
                y: this.annotationInputPos.y + this.fontSize,
                width: width,
                height: this.fontSize,
                size: this.fontSize,
                page: this.currentPage,
                color: this.selectedColor,
                rotation: 0
            };
            this.placedAnnotations.push(annotation);
            this.addToHistory({
                type: 'add',
                itemType: 'annotation',
                data: annotation,
                page: this.currentPage
            });
            this.redrawCanvas(this.currentPage);
            // Immediately select the new annotation
            this.selectedItem = annotation;
            this.selectedItemType = 'annotation';
        }
        this.showAnnotationInput = false;
        this.annotationText = '';
        this.setTool('select');
    }

    handleSignaturePlacement(event: MouseEvent, page: number) {
        if (!this.currentSignature) return;

        const canvas = this.getCanvasForPage(page);
        if (!canvas) return;

        const rect = canvas.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;
        const width = 200;
        const height = 80;

        const signature: PlacedSignature = {
            imageData: this.currentSignature,
            x: x - width / 2,
            y: y - height / 2,
            width,
            height,
            page: page
        };

        if (this.isPlacingOnAllPages) {
            const signaturesToAdd: PlacedSignature[] = [];
            for (let p = 1; p <= this.totalPages; p++) {
                signaturesToAdd.push({ ...signature, page: p });
            }
            this.placedSignatures.push(...signaturesToAdd);
            this.addToHistory({ type: 'add', itemType: 'signature', data: signaturesToAdd, isBulk: true });
            this.redrawCanvas();
        } else {
            this.placedSignatures.push(signature);
            this.addToHistory({ type: 'add', itemType: 'signature', data: signature, page: page });
            this.redrawCanvas(page);
        }

        this.currentSignature = null;
        if (!this.showSignatureMenu) {
            this.setTool('select');
        }
    }

    addToHistory(action: HistoryAction) {
        this.history.push(action);
        this.redoStack = [];
    }

    undo() {
        if (this.history.length === 0) return;
        const lastAction = this.history.pop();
        if (!lastAction) return;

        this.redoStack.push(lastAction);

        // Revert behavior based on action type
        if (lastAction.type === 'add') {
            // Undo add = remove
            this.removeItems(lastAction.itemType, lastAction.data, lastAction.isBulk);
        } else if (lastAction.type === 'remove') {
            // Undo remove = add back
            this.addItems(lastAction.itemType, lastAction.data, lastAction.isBulk);
        } else if (lastAction.type === 'move') {
            // Undo move = move to previous position
            if (lastAction.previousPosition && lastAction.data) {
                lastAction.data.x = lastAction.previousPosition.x;
                lastAction.data.y = lastAction.previousPosition.y;
            }
        } else if (lastAction.type === 'modify') {
            // Undo modify = restore previous properties
            if (lastAction.previousState && lastAction.data) {
                Object.assign(lastAction.data, lastAction.previousState);
            }
        }

        this.renderAllPages();
    }

    redo() {
        if (this.redoStack.length === 0) return;
        const nextAction = this.redoStack.pop();
        if (!nextAction) return;

        this.history.push(nextAction);

        if (nextAction.type === 'add') {
            // Redo add = add again
            this.addItems(nextAction.itemType, nextAction.data, nextAction.isBulk);
        } else if (nextAction.type === 'remove') {
            // Redo remove = remove again
            this.removeItems(nextAction.itemType, nextAction.data, nextAction.isBulk);
        } else if (nextAction.type === 'move') {
            // Redo move = move to new position
            if (nextAction.newPosition && nextAction.data) {
                nextAction.data.x = nextAction.newPosition.x;
                nextAction.data.y = nextAction.newPosition.y;
            }
        } else if (nextAction.type === 'modify') {
            // Redo modify = apply new state
            if (nextAction.newState && nextAction.data) {
                Object.assign(nextAction.data, nextAction.newState);
            }
        }

        this.renderAllPages();
    }

    addItems(type: string, data: any, isBulk: boolean | undefined) {
        const items = isBulk ? data : [data];
        if (type === 'signature') this.placedSignatures.push(...items);
        else if (type === 'redaction') this.placedRedactions.push(...items);
        else if (type === 'annotation') this.placedAnnotations.push(...items);
        else if (type === 'rectangle') this.placedRectangles.push(...items);
        else if (type === 'highlight') this.placedHighlights.push(...items);
        else if (type === 'path') this.placedPaths.push(...items);
        else if (type === 'watermark') this.placedWatermarks.push(...items);
    }

    removeItems(type: string, data: any, isBulk: boolean | undefined) {
        const itemsToRemove = isBulk ? data : [data];
        if (type === 'signature') this.placedSignatures = this.placedSignatures.filter(s => !itemsToRemove.includes(s));
        else if (type === 'redaction') this.placedRedactions = this.placedRedactions.filter(r => !itemsToRemove.includes(r));
        else if (type === 'annotation') this.placedAnnotations = this.placedAnnotations.filter(a => !itemsToRemove.includes(a));
        else if (type === 'rectangle') this.placedRectangles = this.placedRectangles.filter(r => !itemsToRemove.includes(r));
        else if (type === 'highlight') this.placedHighlights = this.placedHighlights.filter(h => !itemsToRemove.includes(h));
        else if (type === 'path') this.placedPaths = this.placedPaths.filter(p => !itemsToRemove.includes(p));
        else if (type === 'watermark') this.placedWatermarks = this.placedWatermarks.filter(w => !itemsToRemove.includes(w));
    }

      clearAll() {
        let changed = false;
        if (this.placedSignatures.length > 0) {
            this.addToHistory({ type: 'remove', itemType: 'signature', data: [...this.placedSignatures], isBulk: true });
            this.placedSignatures = [];
            changed = true;
        }
        if (this.placedWatermarks.length > 0) {
            this.addToHistory({ type: 'remove', itemType: 'watermark', data: [...this.placedWatermarks], isBulk: true });
            this.placedWatermarks = [];
            changed = true;
        }
        if (this.placedAnnotations.length > 0) {
            this.addToHistory({ type: 'remove', itemType: 'annotation', data: [...this.placedAnnotations], isBulk: true });
            this.placedAnnotations = [];
            changed = true;
        }
        if (this.placedRectangles.length > 0) {
            this.addToHistory({ type: 'remove', itemType: 'rectangle', data: [...this.placedRectangles], isBulk: true });
            this.placedRectangles = [];
            changed = true;
        }
        if (this.placedRedactions.length > 0) {
            this.addToHistory({ type: 'remove', itemType: 'redaction', data: [...this.placedRedactions], isBulk: true });
            this.placedRedactions = [];
            changed = true;
        }
        if (this.placedHighlights.length > 0) {
            this.addToHistory({ type: 'remove', itemType: 'highlight', data: [...this.placedHighlights], isBulk: true });
            this.placedHighlights = [];
            changed = true;
        }
        if (this.placedPaths.length > 0) {
            this.addToHistory({ type: 'remove', itemType: 'path', data: [...this.placedPaths], isBulk: true });
            this.placedPaths = [];
            changed = true;
        }

        if (changed) {
            this.renderAllPages();
        }
    }

    revertAction(action: HistoryAction) {
        if (action.type === 'add') {
            // Remove logic
            if (action.itemType === 'signature') {
                if (action.isBulk) {
                    const toRemove = action.data as PlacedSignature[];
                    this.placedSignatures = this.placedSignatures.filter(s => !toRemove.includes(s));
                } else {
                    const idx = this.placedSignatures.indexOf(action.data);
                    if (idx > -1) this.placedSignatures.splice(idx, 1);
                }
            } else if (action.itemType === 'redaction') {
                const idx = this.placedRedactions.indexOf(action.data);
                if (idx > -1) this.placedRedactions.splice(idx, 1);
            } else if (action.itemType === 'annotation') {
                const idx = this.placedAnnotations.indexOf(action.data);
                if (idx > -1) this.placedAnnotations.splice(idx, 1);
            } else if (action.itemType === 'rectangle') {
                const idx = this.placedRectangles.indexOf(action.data);
                if (idx > -1) this.placedRectangles.splice(idx, 1);
            } else if (action.itemType === 'highlight') {
                const idx = this.placedHighlights.indexOf(action.data);
                if (idx > -1) this.placedHighlights.splice(idx, 1);
            } else if (action.itemType === 'path') {
                const idx = this.placedPaths.indexOf(action.data);
                if (idx > -1) this.placedPaths.splice(idx, 1);
            } else if (action.itemType === 'watermark') {
                if (action.isBulk) {
                    const toRemove = action.data as PlacedWatermark[];
                    this.placedWatermarks = this.placedWatermarks.filter(w => !toRemove.includes(w));
                }
            }
            this.redrawCanvas(action.page);
        } else if (action.type === 'remove') {
            this.applyAction({ ...action, type: 'add' }); // Re-add
        } else if (action.type === 'move' && action.previousPosition) {
            const item = action.data;
            // Swap current with previous
            const currentX = item.x;
            const currentY = item.y;
            item.x = action.previousPosition.x;
            item.y = action.previousPosition.y;
            action.previousPosition = { x: currentX, y: currentY }; // Store for redo
            this.redrawCanvas(action.page);
        }
    }

    applyAction(action: HistoryAction) {
        if (action.type === 'add') {
            if (action.itemType === 'signature') {
                if (action.isBulk) this.placedSignatures.push(...(action.data as PlacedSignature[]));
                else this.placedSignatures.push(action.data as PlacedSignature);
            } else if (action.itemType === 'redaction') this.placedRedactions.push(action.data);
            else if (action.itemType === 'annotation') this.placedAnnotations.push(action.data);
            else if (action.itemType === 'rectangle') this.placedRectangles.push(action.data);
            else if (action.itemType === 'highlight') this.placedHighlights.push(action.data);
            else if (action.itemType === 'path') this.placedPaths.push(action.data);
            else if (action.itemType === 'watermark') {
                if (action.isBulk) this.placedWatermarks.push(...(action.data as PlacedWatermark[]));
            }
            this.redrawCanvas(action.page);
        } else if (action.type === 'remove') {
            this.revertAction({ ...action, type: 'add' }); // Reuse revert logic for remove
        } else if (action.type === 'move' && action.previousPosition) {
            const item = action.data;
            const currentX = item.x;
            const currentY = item.y;
            item.x = action.previousPosition.x;
            item.y = action.previousPosition.y;
            action.previousPosition = { x: currentX, y: currentY };
            this.redrawCanvas(action.page);
        }
    }

    // Fetch latest version from API if not available in session
    private async fetchLatestDocumentVersion(dmsBase: string, token: string, documentId: string): Promise<number> {
        try {
            const url = `${dmsBase}/DocumentVersion/getversion/${documentId}`;
            const headers = token ? new HttpHeaders({ Authorization: token, 'Content-Type': 'application/json' }) : undefined;
            const res: any = await new Promise((resolve, reject) => {
                this.httpClient.get(url, { headers }).subscribe({
                    next: (body) => resolve(body),
                    error: (err) => reject(err)
                });
            });

            if (Array.isArray(res) && res.length > 0) {
                const current = res.find((v: any) => v?.isCurrentVersion === true);
                if (current && current.version !== undefined && current.version !== null) {
                    const parsed = parseFloat(String(current.version));
                    return isNaN(parsed) ? 1.0 : parsed;
                }
                const versions = res
                    .map((v: any) => parseFloat(String(v?.version ?? '1.0')))
                    .filter((n: number) => !isNaN(n))
                    .sort((a: number, b: number) => b - a);
                return versions[0] ?? 1.0;
            }

            return 1.0;
        } catch (err: any) {
            console.warn(`Could not fetch latest version: ${err?.message || err}`);
            return 1.0;
        }
    }

    async downloadPdf() {

        if (!this.pdfDocument) return;

        this.isSaving = true;
        this.isLoading = true;
        this.isShowingLoading = true;
        try {
            // Load existing PDF
            const existingPdfBytes = await this.pdfFile.arrayBuffer();
            const { PDFDocument } = await import('pdf-lib');
            const pdfDoc = await PDFDocument.load(existingPdfBytes);

            // Process each page
            const signatureCanvases = this.signatureCanvasQuery?.toArray() || [];

            for (let i = 0; i < this.totalPages; i++) {
                const pageNum = i + 1;
                const canvas = signatureCanvases[i]?.nativeElement;

                if (canvas) {
                    const page = pdfDoc.getPage(i);

                    // Convert canvas to PNG data URL
                    const dataUrl = canvas.toDataURL('image/png');

                    // Embed PNG into PDF
                    const pngImageBytes = await fetch(dataUrl).then(res => res.arrayBuffer());
                    const pngImage = await pdfDoc.embedPng(pngImageBytes);

                    const { width: pdfWidth, height: pdfHeight } = page.getSize();

                    // Create image to get natural dimensions
                    const img = new Image();
                    img.src = dataUrl;
                    await new Promise<void>((resolve) => {
                        img.onload = () => resolve();
                    });

                    const imgWidth = img.naturalWidth;
                    const imgHeight = img.naturalHeight;

                    const scaleX = pdfWidth / imgWidth;
                    const scaleY = pdfHeight / imgHeight;

                    // Draw image overlay on PDF page
                    page.drawImage(pngImage, {
                        x: 0,
                        y: 0,
                        width: imgWidth * scaleX,
                        height: imgHeight * scaleY,
                    });
                }
            }

            // Generate final PDF bytes
            const savedPdfBytes = await pdfDoc.save();

            // Create blob for download
            const blob = new Blob([savedPdfBytes], { type: 'application/pdf' });

            // Get filename from context or use default
            const contextData = sessionStorage.getItem('pdfViewerContext');
            let fileName = 'annotated_document.pdf';
            if (contextData) {
                try {
                    const context = JSON.parse(contextData);
                    fileName = context.fileName || fileName;
                } catch (e) {
                    console.warn('Could not parse context for filename');
                }
            }

            // Create download link and trigger download
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = fileName;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            window.URL.revokeObjectURL(url);
            alert('PDF downloaded successfully!');

        } catch (error) {
            console.error('❌ Download failed:', error);
            alert('Failed to download PDF: ' + (error as Error).message);
        } finally {
            this.isSaving = false;
            this.isLoading = false;
            this.isShowingLoading = false;
        }
    }

    async savePdf() {
        if (!this.pdfDocument) return;

        // Check if there are any changes made (history tracks all actions)
        const hasAnnotations = this.history.length > 0;
        const hasSignatures = this.placedSignatures && this.placedSignatures.length > 0;

        if (!hasAnnotations && !hasSignatures) {
            alert('Please add at least one annotation or signature before saving.');
            return;
        }
        // Unselect any selected item and redraw so border is not present in export
        const prevSelectedItem = this.selectedItem;
        const prevSelectedItemType = this.selectedItemType;
        this.selectedItem = null;
        this.selectedItemType = null;
        this.redrawCanvas();

        this.isSaving = true;
        this.isLoading = true;
        this.isShowingLoading = true;
        try {
            // Load existing PDF
            const existingPdfBytes = await this.pdfFile.arrayBuffer();
            const { PDFDocument } = await import('pdf-lib');
            const pdfDoc = await PDFDocument.load(existingPdfBytes);

            // Process each page
            const signatureCanvases = this.signatureCanvasQuery?.toArray() || [];

            for (let i = 0; i < this.totalPages; i++) {
                const pageNum = i + 1;
                const canvas = signatureCanvases[i]?.nativeElement;

                if (canvas) {
                    const page = pdfDoc.getPage(i);

                    // Convert canvas to PNG data URL
                    const dataUrl = canvas.toDataURL('image/png');

                    // Embed PNG into PDF
                    const pngImageBytes = await fetch(dataUrl).then(res => res.arrayBuffer());
                    const pngImage = await pdfDoc.embedPng(pngImageBytes);

                    const { width: pdfWidth, height: pdfHeight } = page.getSize();

                    // Create image to get natural dimensions
                    const img = new Image();
                    img.src = dataUrl;
                    await new Promise<void>((resolve) => {
                        img.onload = () => resolve();
                    });

                    const imgWidth = img.naturalWidth;
                    const imgHeight = img.naturalHeight;

                    const scaleX = pdfWidth / imgWidth;
                    const scaleY = pdfHeight / imgHeight;

                    // Draw image overlay on PDF page
                    page.drawImage(pngImage, {
                        x: 0,
                        y: 0,
                        width: imgWidth * scaleX,
                        height: imgHeight * scaleY,
                    });
                }
            }

            // Generate final PDF bytes
            const savedPdfBytes = await pdfDoc.save();

            // Create blob and file from PDF bytes
            const blob = new Blob([savedPdfBytes], { type: 'application/pdf' });

            // Resolve API/session context (provided by explorer)
            const contextData = sessionStorage.getItem('pdfViewerContext');
            if (!contextData) {
                throw new Error('No PDF context found; cannot resolve upload parameters.');
            }
            const context = JSON.parse(contextData);
            const dmsBase: string = (context.dmsBase || '').replace(/\/$/, '');
            const token: string = context.token || localStorage.getItem('session.dmsToken') || '';
            const companyId: string = context.companyId || localStorage.getItem('session.selectedCompanyId') || '';
            const clientId: string = context.clientId || (JSON.parse(localStorage.getItem('userData') || '{}')?.userDetails?.ClientId) || '';
            const folderId: string = context.folderId || context.categoryId || context.docFolderId || '';
            const documentId: string = context.docId || localStorage.getItem('currentDocumentId') || '';
            let currentVersionStr: string = context.currentVersion || localStorage.getItem('currentDocumentVersion') || '';
            const isOverwrite: boolean = !!context.isOverwrite;
            if (!dmsBase || !token || !companyId || !clientId || !folderId || !documentId) {
                throw new Error('Missing required context (base/token/companyId/clientId/folderId/documentId)');
            }

            // Build upload payload matching /document/upload API
            const fileName = context.fileName || 'annotated_document.pdf';
            const file = new File([blob], fileName, { type: 'application/pdf' });
            const formData = new FormData();
            formData.append('file', file);
            formData.append('CloudSlug', 'Server');
            formData.append('CloudId', 'undefined');
            formData.append('ClientId', String(clientId));
            formData.append('CompanyId', String(companyId));
            formData.append('CategoryId', String(folderId));
            formData.append('isPersonal', 'undefined');
            formData.append('isoverwrite', isOverwrite ? 'true' : 'false');

            const uploadUrl = `${dmsBase}/document/upload`;
            const headers = token ? new HttpHeaders({ Authorization: token }) : undefined;
            const uploadReq = new HttpRequest('POST', uploadUrl, formData, { reportProgress: false, responseType: 'json', headers });

            const uploadRes: any = await new Promise((resolve, reject) => {
                this.httpClient.request(uploadReq).subscribe({
                    next: (evt) => {
                        if ((evt as any).type === HttpEventType.Response) resolve((evt as any).body);
                    },
                    error: (err) => reject(err)
                });
            });

            const uploadedUrl = uploadRes?.url || uploadRes?.data?.url;
            if (!uploadedUrl) {
                throw new Error('Upload succeeded but URL missing in response');
            }

            // Fetch latest version from API (array-aware), then increment
            const latestVersion = await this.fetchLatestDocumentVersion(dmsBase, token, documentId);
            currentVersionStr = String(latestVersion);
            localStorage.setItem('currentDocumentVersion', currentVersionStr);

            // Compute next version
            const incrementVersion = (cur: string | number | null | undefined) => {
                try {
                    if (cur === null || cur === undefined || cur === '') return 1.0;
                    const v = parseFloat(String(cur));
                    if (isNaN(v)) return 1.0;
                    const major = Math.floor(v);
                    let minor = Math.round((v - major) * 10);
                    minor = (isNaN(minor) ? 0 : minor) + 1;
                    let newMajor = major;
                    if (minor >= 10) { newMajor = major + 1; minor = 0; }
                    return parseFloat(`${newMajor}.${minor}`);
                } catch { return 1.0; }
            };
            const nextVersion = incrementVersion(currentVersionStr);
            const targetVersion = isOverwrite ? parseFloat(currentVersionStr) : nextVersion;

            // Create version entry
            const now = new Date();
            const formattedDate = now.toLocaleString('en-US', { month: 'short', day: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });
            const versionPayload = {
                accessType: 'Desktop',
                documentId: documentId,
                url: uploadedUrl,
                comments: 'Annotated PDF via OIS Sync',
                version: targetVersion,
                cloudSlug: 'Server',
                clientId: clientId,
                companyId: String(companyId),
                documentSize: (blob.size / (1024 * 1024)),
                isoverwrite: isOverwrite,
                cloudId: null
            };

            const versionUrl = `${dmsBase}/documentVersion`;
            const versionRes: any = await new Promise((resolve, reject) => {
                this.httpClient.post(versionUrl, versionPayload, { headers }).subscribe({
                    next: (body) => resolve(body),
                    error: (err) => reject(err)
                });
            });

            if (versionRes?.version) {
                localStorage.setItem('currentDocumentVersion', String(versionRes.version));
            }

            alert('PDF saved and version created successfully.');

            // Trigger auto-sync after successful save
            try {
                await this.triggerAutoSync(dmsBase, token, folderId, documentId, fileName);
            } catch (syncErr) {
                console.warn('Auto-sync after save failed:', syncErr);
            }
        } catch (error) {
            console.error('Error saving PDF:', error);
            alert('Failed to save PDF.');
        } finally {
            this.isSaving = false;
            this.isLoading = false;
            this.isShowingLoading = false;
        }
    }

    // Call CheckOut API before leaving viewer
    private async checkOutDocument(dmsBase: string, token: string, documentId: string, isOverwrite: boolean): Promise<void> {
        if (!documentId || !token || !dmsBase) return;
        try {
            const url = `${dmsBase}/Document/CheckIn`;
            const payload = { id: documentId, action: 'checkOut', isoverwrite: isOverwrite };
            const headers = new HttpHeaders({ Authorization: token, 'Content-Type': 'application/json' });
            await new Promise((resolve, reject) => {
                this.httpClient.post(url, payload, { headers }).subscribe({
                    next: () => resolve(null),
                    error: (err) => reject(err)
                });
            });
        } catch (err) {
            console.warn('CheckOut failed', err);
        }
    }

    // Trigger auto-sync (same logic as syncNowBtn in renderer.js)
    private async triggerAutoSync(dmsBase: string, token: string, folderId: string, documentId: string, docName: string): Promise<void> {
        try {
            // Use electronAPI if available, otherwise use IPC
            const downloadUrl = `${dmsBase}/document/${documentId}/download?isVersion=false`;
            const folderName = localStorage.getItem('currentFolderName') || 'Synced Documents';
            const name = docName || 'Synced Document';

            const syncData = {
                token,
                folderId: folderId,
                folderName: folderName,
                documents: [{ id: documentId, name: name, downloadUrl }],
                overwrite: true
            };

            // Try electronAPI first (more secure in Electron context)
            if ((window as any).electronAPI && typeof (window as any).electronAPI.invoke === 'function') {
                await (window as any).electronAPI.invoke('sync-documents', syncData);
            } else if (typeof (window as any).ipcRenderer !== 'undefined' && typeof (window as any).ipcRenderer.invoke === 'function') {
                await (window as any).ipcRenderer.invoke('sync-documents', syncData);
            } else {
                console.warn('No IPC mechanism available for auto-sync');
            }
        } catch (err) {
            console.warn('Failed to trigger auto-sync:', err);
        }
    }

    closeSignatureMode() {
        this.signatureMode = 'none';
        this.setTool('select');
    }

    async applyWatermark() {
        if (!this.pdfDocument) return;
        this.isLoading = true;

        const newWatermarks: PlacedWatermark[] = [];

        for (let i = 1; i <= this.totalPages; i++) {
            const page = await this.pdfDocument.getPage(i);
            const viewport = page.getViewport({ scale: 1.0 });

            // Calculate centered position (approximate width)
            // Font width approx 0.6 * size * length
            const approxWidth = (this.watermarkSize * 0.6) * this.watermarkText.length;
            const approxHeight = this.watermarkSize;

            const x = (viewport.width - approxWidth) / 2;
            const y = (viewport.height - approxHeight) / 2;

            newWatermarks.push({
                type: 'watermark',
                text: this.watermarkText,
                x: x,
                y: y,
                size: Number(this.watermarkSize), // Ensure number
                width: approxWidth, // Set initial width
                height: approxHeight, // Set initial height
                color: this.watermarkColor,
                opacity: Number(this.watermarkOpacity), // Ensure number
                rotation: Number(this.watermarkRotation), // Ensure number
                page: i
            });
        }

        this.placedWatermarks.push(...newWatermarks);
        this.addToHistory({ type: 'add', itemType: 'watermark', data: newWatermarks, isBulk: true });

        this.showWatermarkModal = false;
        this.isLoading = false;
        this.renderAllPages();
    }

    // Generate an image from current watermark settings and save to server
    async saveWatermarkToServer() {
        try {
            // Render watermark text into an offscreen canvas
            const padding = 20;
            const fontSize = Number(this.watermarkSize) || 60;
            const fontFamily = 'Arial';
            const tempCanvas = document.createElement('canvas');
            const ctx = tempCanvas.getContext('2d');
            if (!ctx) throw new Error('Canvas not supported');

            // Measure text width to size the canvas
            ctx.font = `${fontSize}px ${fontFamily}`;
            const text = this.watermarkText || 'WATERMARK';
            const metrics = ctx.measureText(text);
            // Approximate height as fontSize; width from metrics
            const textWidth = Math.ceil(metrics.width);
            const textHeight = Math.ceil(fontSize * 1.2);
            tempCanvas.width = textWidth + padding * 2;
            tempCanvas.height = textHeight + padding * 2;

            // Draw background transparent and text with color and opacity
            ctx.clearRect(0, 0, tempCanvas.width, tempCanvas.height);
            ctx.font = `${fontSize}px ${fontFamily}`;
            ctx.textBaseline = 'top';
            ctx.fillStyle = this.hexToRgba(this.watermarkColor, Number(this.watermarkOpacity) || 1.0);
            ctx.fillText(text, padding, padding);

            // Export as PNG data URL
            const dataUrl = tempCanvas.toDataURL('image/png');

            // Save via service
            await this.signatureService.updateUserWatermark(dataUrl);
            alert('Watermark saved successfully!');
        } catch (err) {
            console.error('Failed to save watermark', err);
            alert('Failed to save watermark.');
        }
    }

    async fetchSavedWatermark() {
        this.showWatermarkMenu = false;
        if (!this.pdfDocument) return;

        const dataUrl = await this.signatureService.fetchUserWatermark();
        if (!dataUrl) {
            alert('No saved watermark available from server.');
            return;
        }

        this.isLoading = true;
        const newWatermarks: PlacedWatermark[] = [];

        // Default sizing for image watermark (slightly larger for visibility)
        const targetWidth = 400;
        const targetHeight = 220;

        for (let i = 1; i <= this.totalPages; i++) {
            const page = await this.pdfDocument.getPage(i);
            const viewport = page.getViewport({ scale: 1.0 });

            const x = (viewport.width - targetWidth) / 2;
            const y = (viewport.height - targetHeight) / 2;

            newWatermarks.push({
                type: 'watermark',
                text: '',
                imageData: dataUrl,
                x,
                y,
                size: 0,
                width: targetWidth,
                height: targetHeight,
                color: '#000000',
                // Make saved watermark more visible and horizontal
                opacity: 0.9,
                rotation: 0,
                page: i
            });
        }

        this.placedWatermarks.push(...newWatermarks);
        this.addToHistory({ type: 'add', itemType: 'watermark', data: newWatermarks, isBulk: true });

        this.isLoading = false;
        
        // Switch to select tool so user can immediately resize/move the watermark
        this.setTool('select');
        
        this.renderAllPages();
    }


    clearAllSignatures() {
        if (this.placedSignatures.length > 0) {
            this.addToHistory({ type: 'remove', itemType: 'signature', data: [...this.placedSignatures], isBulk: true });
            this.placedSignatures = [];
            this.renderAllPages();
        }
    }

    onMainScroll() {
    if (this.isProgrammaticScroll) {
        return; // Skip if scroll was triggered programmatically
    }
    if (!this.scrollContainerRef) return;
    const container = this.scrollContainerRef.nativeElement;
    const pageElements = container.querySelectorAll('[data-page]');
    let currentPage = this.currentPage;
    // Find which page is currently in view
    const containerRect = container.getBoundingClientRect();
    const containerTop = containerRect.top;
    const containerBottom = containerRect.bottom;
    const containerMiddle = containerTop + (containerBottom - containerTop) / 2;
    for (let i = 0; i < pageElements.length; i++) {
        const element = pageElements[i] as HTMLElement;
        const rect = element.getBoundingClientRect();
        const elementMiddle = rect.top + (rect.bottom - rect.top) / 2;
        if (elementMiddle >= containerTop && elementMiddle <= containerBottom) {
            const page = parseInt(element.getAttribute('data-page') || '0', 10);
            if (page && page !== this.currentPage) {
                this.currentPage = page;
                this.scrollThumbnailIntoView(page);
                this.cdr.detectChanges();
            }
            break;
        }
    }
}

// Add this helper method to scroll thumbnails
private scrollThumbnailIntoView(page: number) {
    const thumbElement = document.getElementById(`thumb-page-${page}`);
    if (thumbElement) {
        thumbElement.scrollIntoView({
            behavior: 'smooth',
            block: 'nearest',
            inline: 'center'
        });
    }
}
    closeWatermarkModal() {
        this.showWatermarkModal = false;
    }

    openWatermarkModal() {
        this.showWatermarkMenu = false;
        this.showWatermarkModal = true;
    }

    toggleWatermarkMenu() {
        this.showWatermarkMenu = !this.showWatermarkMenu;
        // Auto-close signature menu when opening watermark menu
        if (this.showWatermarkMenu && this.showSignatureMenu) {
            this.showSignatureMenu = false;
        }
    }

    toggleSignatureMenu() {
        this.showSignatureMenu = !this.showSignatureMenu;
        // Auto-close watermark menu when opening signature menu
        if (this.showSignatureMenu && this.showWatermarkMenu) {
            this.showWatermarkMenu = false;
        }
    }

    closeAllDropdowns() {
        this.showSignatureMenu = false;
        this.showWatermarkMenu = false;
    }

    onDocumentClick(event: MouseEvent) {
        const target = event.target as HTMLElement;
        // Check if click is outside both dropdown menus and their trigger buttons
        const signatureDropdown = document.querySelector('.signature-dropdown');
        const watermarkSection = Array.from(document.querySelectorAll('.signature-dropdown')).find(
            el => el.querySelector('button')?.textContent?.includes('Watermark')
        );
        
        if (signatureDropdown && !signatureDropdown.contains(target)) {
            this.showSignatureMenu = false;
        }
        if (watermarkSection && !watermarkSection.contains(target)) {
            this.showWatermarkMenu = false;
        }
    }

    togglePresentationMode() {
        this.isPresentationMode = !this.isPresentationMode;
    }

    zoomIn() {
        this.scale += 0.1;
        this.renderAllPages();
    }

    zoomOut() {
        if (this.scale > 0.3) {
            this.scale -= 0.1;
            this.renderAllPages();
        }
    }

    // async goBack() {
    //     // Navigate back to explorer page without closing the window
    //     try {
    //         const ctxRaw = sessionStorage.getItem('pdfViewerContext');
    //         let context: any = null;
    //         if (ctxRaw) {
    //             try { context = JSON.parse(ctxRaw); } catch (e) { console.warn('Failed to parse viewer context', e); }
    //         }

    //         const dmsBase: string = (context?.dmsBase || '').replace(/\/$/, '');
    //         const token: string = context?.token || localStorage.getItem('session.dmsToken') || '';
    //         const documentId: string = context?.docId || localStorage.getItem('currentDocumentId') || '';
    //         const folderId: string = context?.folderId || context?.categoryId || context?.docFolderId || '';
    //         const returnUrl: string | null = context?.returnUrl || null;

    //         // Persist the last folder for explorer to restore
    //         if (folderId) {
    //             localStorage.setItem('explorer.selectedFolderId', folderId);
    //         }

    //         // Call CheckOut before leaving (non-blocking)
    //         // await this.checkOutDocument(dmsBase, token, documentId);

    //         // Navigate back
    //         if (returnUrl) {
    //             window.location.href = returnUrl;
    //             return;
    //         }
    //         window.location.href = '../explorer/explorer.html';
    //     } catch (error) {
    //         console.error('Error navigating back:', error);
    //         // Emergency fallback
    //         window.location.href = '../explorer/explorer.html';
    //     }
    // }

    async goBack() {
    try {
        const ctxRaw = sessionStorage.getItem('pdfViewerContext');
        let context: any = null;
        if (ctxRaw) {
            try { context = JSON.parse(ctxRaw); } catch (e) { }
        }

        const returnUrl: string | null = context?.returnUrl || null;
        const folderId: string = context?.folderId || context?.categoryId || context?.docFolderId || '';

        if (folderId) {
            localStorage.setItem('explorer.selectedFolderId', folderId);
        }

        if (returnUrl) {
            window.location.href = returnUrl;
            return;
        }
        window.location.href = '../explorer/explorer.html';
    } catch (error) {
        console.error('Error navigating back:', error);
        window.location.href = '../explorer/explorer.html';
    }
}

private async deleteLocalPdfFile(context: any): Promise<void> {
    try {
        const filePath: string = context?.filePath || '';
        const fileName: string = context?.fileName || '';

        if (!filePath && !fileName) {
            console.warn('deleteLocalPdfFile: no filePath or fileName in context');
            return;
        }

        const electronAPI = (window as any).electronAPI;
        const ipcRenderer = (window as any).ipcRenderer;

        if (electronAPI && typeof electronAPI.invoke === 'function') {
            const result = await electronAPI.invoke('delete-pdf-local-file', { filePath, fileName });
            console.log('PDF local file delete result:', result);
        } else if (ipcRenderer && typeof ipcRenderer.invoke === 'function') {
            const result = await ipcRenderer.invoke('delete-pdf-local-file', { filePath, fileName });
            console.log('PDF local file delete result:', result);
        } else {
            console.warn('deleteLocalPdfFile: no IPC bridge available');
        }
    } catch (err) {
        // Non-blocking — still navigate back even if deletion fails
        console.warn('deleteLocalPdfFile failed (non-blocking):', err);
    }
}
}