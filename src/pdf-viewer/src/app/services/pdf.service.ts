import { Injectable } from '@angular/core';
import * as pdfjsLib from 'pdfjs-dist';
import { PDFDocument, rgb, degrees, StandardFonts } from 'pdf-lib';

// Configure PDF.js worker
// pdfjsLib.GlobalWorkerOptions.workerSrc = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js`;
pdfjsLib.GlobalWorkerOptions.workerSrc = 'assets/pdf.worker.min.js';

export interface PdfPage {
    pageNumber: number;
    canvas: HTMLCanvasElement;
    viewport: any;
}

@Injectable({
    providedIn: 'root'
})
export class PdfService {
    constructor() { }

    async loadPdf(file: File): Promise<pdfjsLib.PDFDocumentProxy> {
        const arrayBuffer = await file.arrayBuffer();
        const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
        return await loadingTask.promise;
    }

    async renderPage(
        pdf: pdfjsLib.PDFDocumentProxy,
        pageNumber: number,
        canvas: HTMLCanvasElement,
        scale: number = 1.5
    ): Promise<any> {
        const page = await pdf.getPage(pageNumber);

        // Improve rendering quality for high DPI screens
        const pixelRatio = window.devicePixelRatio || 1;
        const viewport = page.getViewport({ scale: scale * pixelRatio });

        canvas.width = viewport.width;
        canvas.height = viewport.height;

        // Scale down the canvas via CSS to match the intended size
        canvas.style.width = `${viewport.width / pixelRatio}px`;
        canvas.style.height = `${viewport.height / pixelRatio}px`;

        const context = canvas.getContext('2d');
        if (!context) throw new Error('Could not get canvas context');

        const renderContext = {
            canvasContext: context,
            viewport: viewport
        };

        await page.render(renderContext).promise;
        return { width: viewport.width / pixelRatio, height: viewport.height / pixelRatio };
    }

    async embedAnnotations(
        pdfBytes: ArrayBuffer,
        signatures: any[],
        redactions: any[],
        annotations: any[],
        rectangles: any[],
        highlights: any[],
        paths: any[],
        watermarks: any[] = []
    ): Promise<Uint8Array> {
        const pdfDoc = await PDFDocument.load(pdfBytes);

        // Process Watermarks (Background)
        for (const wm of watermarks) {
            const page = pdfDoc.getPages()[wm.page - 1];
            if (!page) continue;
            const pageHeight = page.getHeight();
            const color = this.hexToRgb(wm.color);

            // Setup Font
            const font = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
            const text = wm.text;
            const size = wm.size;
            const width = font.widthOfTextAtSize(text, size);

            // Calculate center position (converted to PDF coordinates)
            const cx = wm.x;
            const cy = pageHeight - wm.y;

            // Calculate rotation adjustments
            const thetaRad = (wm.rotation * Math.PI) / 180;
            const wHalf = width / 2;
            const hHalf = size / 2; // Approximate visual center roughly at half size above baseline

            const xOffset = wHalf * Math.cos(thetaRad) - hHalf * Math.sin(thetaRad);
            const yOffset = wHalf * Math.sin(thetaRad) + hHalf * Math.cos(thetaRad);

            const drawX = cx - xOffset;
            const drawY = cy - yOffset;

            page.drawText(text, {
                x: drawX,
                y: drawY,
                size: size,
                font: font,
                color: rgb(color.r, color.g, color.b),
                opacity: wm.opacity,
                rotate: degrees(wm.rotation)
            });
        }

        // Helper to calculate rotated draw origin (bottom-left relative to rotation center)
        const getDrawOrigin = (cx: number, cy: number, w: number, h: number, rotation: number) => {
            if (!rotation) return { x: cx - w / 2, y: cy - h / 2 };
            const thetaRad = (rotation * Math.PI) / 180;
            const wHalf = w / 2;
            const hHalf = h / 2;
            // PDF rotation is around the origin (x,y). We want (x,y) such that after rotation, the center is (cx, cy).
            // Formula from Watermark logic:
            const xOffset = wHalf * Math.cos(thetaRad) - hHalf * Math.sin(thetaRad);
            const yOffset = wHalf * Math.sin(thetaRad) + hHalf * Math.cos(thetaRad);
            return { x: cx - xOffset, y: cy - yOffset };
        };

        const helveticaFont = await pdfDoc.embedFont(StandardFonts.Helvetica);

        // Process Signatures
        for (const sig of signatures) {
            const page = pdfDoc.getPages()[sig.page - 1];
            if (!page) continue;

            const imageBytes = this.base64ToUint8Array(sig.imageData.split(',')[1]);
            const image = await pdfDoc.embedPng(imageBytes);
            const pageHeight = page.getHeight();

            // Front-end X,Y is Top-Left. PDF Y is from bottom.
            // Center X = sig.x + width/2
            // Center Y (PDF) = pageHeight - (sig.y + height/2)
            const cx = sig.x + sig.width / 2;
            const cy = pageHeight - (sig.y + sig.height / 2);

            const { x: drawX, y: drawY } = getDrawOrigin(cx, cy, sig.width, sig.height, sig.rotation || 0);

            page.drawImage(image, {
                x: drawX,
                y: drawY,
                width: sig.width,
                height: sig.height,
                rotate: degrees(sig.rotation || 0)
            });
        }

        // Process Redactions
        for (const red of redactions) {
            const page = pdfDoc.getPages()[red.page - 1];
            if (!page) continue;
            const pageHeight = page.getHeight();
            const color = this.hexToRgb(red.color);

            const cx = red.x + red.width / 2;
            const cy = pageHeight - (red.y + red.height / 2);
            const { x: drawX, y: drawY } = getDrawOrigin(cx, cy, red.width, red.height, red.rotation || 0);

            page.drawRectangle({
                x: drawX,
                y: drawY,
                width: red.width,
                height: red.height,
                color: rgb(color.r, color.g, color.b),
                rotate: degrees(red.rotation || 0)
            });
        }

        // Process Rectangles
        for (const rect of rectangles) {
            const page = pdfDoc.getPages()[rect.page - 1];
            if (!page) continue;
            const pageHeight = page.getHeight();
            const color = this.hexToRgb(rect.color);
            const fillColor = rect.fillColor && rect.fillColor !== 'transparent' ? this.hexToRgb(rect.fillColor) : undefined;

            const cx = rect.x + rect.width / 2;
            const cy = pageHeight - (rect.y + rect.height / 2);
            const { x: drawX, y: drawY } = getDrawOrigin(cx, cy, rect.width, rect.height, rect.rotation || 0);

            page.drawRectangle({
                x: drawX,
                y: drawY,
                width: rect.width,
                height: rect.height,
                borderColor: rgb(color.r, color.g, color.b),
                borderWidth: rect.lineWidth,
                color: fillColor ? rgb(fillColor.r, fillColor.g, fillColor.b) : undefined,
                rotate: degrees(rect.rotation || 0)
            });
        }

        // Process Highlights
        for (const high of highlights) {
            const page = pdfDoc.getPages()[high.page - 1];
            if (!page) continue;
            const pageHeight = page.getHeight();
            const color = this.hexToRgb(high.color);

            const cx = high.x + high.width / 2;
            const cy = pageHeight - (high.y + high.height / 2);
            const { x: drawX, y: drawY } = getDrawOrigin(cx, cy, high.width, high.height, high.rotation || 0);

            page.drawRectangle({
                x: drawX,
                y: drawY,
                width: high.width,
                height: high.height,
                color: rgb(color.r, color.g, color.b),
                opacity: high.opacity,
                rotate: degrees(high.rotation || 0)
            });
        }

        // Process Paths (Pen & Draw Highlights)
        // Note: Paths are complex to rotate if not pre-calculated. Skipping rotation for now or assuming paths are baked.
        // Frontend does not apply rotation to paths logic yet.
        for (const path of paths) {
            const page = pdfDoc.getPages()[path.page - 1];
            if (!page) continue;
            if (path.points.length < 2) continue;

            const pageHeight = page.getHeight();
            const color = this.hexToRgb(path.color);

            // Construct SVG Path
            // Move to first point (relative to path.x/y if present)
            const xOffset = path.x || 0;
            const yOffset = path.y || 0;

            // Note: SVG path drawing in pdf-lib is limited for complex transforms directly on the path string 
            // without using a transformation matrix on the page content stream.
            // But we can manually transform points.

            // 1. Calculate Intrinsic Size (to determine scale)
            let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
            for (const p of path.points) {
                if (p.x < minX) minX = p.x;
                if (p.x > maxX) maxX = p.x;
                if (p.y < minY) minY = p.y;
                if (p.y > maxY) maxY = p.y;
            }
            const intrinsicWidth = maxX; // assuming normalized start at 0
            const intrinsicHeight = maxY;

            const scaleX = (path.width && intrinsicWidth > 0) ? path.width / intrinsicWidth : 1;
            const scaleY = (path.height && intrinsicHeight > 0) ? path.height / intrinsicHeight : 1;

            // 2. Rotation Center
            // We define center relative to the bounding box (path.x, path.y)
            const centerX = (path.width || intrinsicWidth) / 2;
            const centerY = (path.height || intrinsicHeight) / 2;

            const toRad = (deg: number) => (deg * Math.PI) / 180;
            const cos = Math.cos(toRad(path.rotation || 0));
            const sin = Math.sin(toRad(path.rotation || 0));

            const transformPoint = (p: { x: number, y: number }) => {
                // Apply Scale
                let sx = p.x * scaleX;
                let sy = p.y * scaleY;

                // Rotation around center (if rotation exists)
                if (path.rotation) {
                    const dx = sx - centerX;
                    const dy = sy - centerY;
                    sx = centerX + (dx * cos - dy * sin);
                    sy = centerY + (dx * sin + dy * cos);
                }

                return { x: sx, y: sy };
            };

            const p0 = transformPoint(path.points[0]);

            // PDF coordinates: Y starts at bottom. 
            // path.y is from TOP.
            // SVG Path in pdf-lib usually follows PDF coords? No, drawSvgPath handles it.
            // Wait, drawSvgPath expects 'standard SVG path data'.
            // In SVG, Y is down.
            // But pdf-lib places the SVG at x, y (bottom-left?).
            // Actually, drawSvgPath documentation says: "The path is drawn in the coordinate system of the page." 
            // So we need to provide absolute coordinates.

            // Our path.points are relative to path.x, path.y.
            // We need to add path.x, path.y to them.
            // AND flip Y because PDF logic: (pageHeight - y).

            let svgPath = `M ${xOffset + p0.x} ${pageHeight - (yOffset + p0.y)}`;

            for (let i = 1; i < path.points.length; i++) {
                const p = transformPoint(path.points[i]);
                svgPath += ` L ${xOffset + p.x} ${pageHeight - (yOffset + p.y)}`;
            }

            page.drawSvgPath(svgPath, {
                borderWidth: (path.lineWidth || 2) / Math.max(scaleX, scaleY), // Adjust stroke width against scale
                borderColor: rgb(color.r, color.g, color.b),
                opacity: path.opacity
            });
        }

        // Process Annotations
        for (const ann of annotations) {
            const page = pdfDoc.getPages()[ann.page - 1];
            if (!page) continue;
            const pageHeight = page.getHeight();
            const color = this.hexToRgb(ann.color);

            // Calculate width for center
            const width = helveticaFont.widthOfTextAtSize(ann.text, ann.size);
            const height = ann.size; // Approximate height

            // Frontend: x is Left, y is Baseline.
            // Center X = ann.x + width/2
            // Center Y (PDF) = (pageHeight - ann.y) + height/2
            // Note: ann.y is distance from Top to Baseline.
            // PDF Y of Baseline = pageHeight - ann.y.
            // Center is half-height ABOVE baseline.
            const cx = ann.x + width / 2;
            const cy = (pageHeight - ann.y) + height / 2;

            const { x: drawX, y: drawY } = getDrawOrigin(cx, cy, width, height, ann.rotation || 0);

            page.drawText(ann.text, {
                x: drawX,
                y: drawY, // drawText rotates around this point (baseline start) if we treat it as bottom-left of text box
                size: ann.size,
                font: helveticaFont,
                color: rgb(color.r, color.g, color.b),
                rotate: degrees(ann.rotation || 0)
            });
        }

        return await pdfDoc.save();
    }

    private hexToRgb(hex: string): { r: number; g: number; b: number } {
        const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
        return result ? {
            r: parseInt(result[1], 16) / 255,
            g: parseInt(result[2], 16) / 255,
            b: parseInt(result[3], 16) / 255
        } : { r: 0, g: 0, b: 0 };
    }

    private base64ToUint8Array(base64: string): Uint8Array {
        const binaryString = atob(base64);
        const bytes = new Uint8Array(binaryString.length);
        for (let i = 0; i < binaryString.length; i++) {
            bytes[i] = binaryString.charCodeAt(i);
        }
        return bytes;
    }
}
