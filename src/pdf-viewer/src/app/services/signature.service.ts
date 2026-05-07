import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpHeaders } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

export interface SavedSignature {
    id: string;
    type: 'draw' | 'font';
    data: string; // base64 image data
    name?: string;
    font?: string;
    createdAt: number;
}

@Injectable({
    providedIn: 'root'
})
export class SignatureService {
    private readonly STORAGE_KEY = 'pdf_signatures';
    private http = inject(HttpClient);

    constructor() { }

    // Get all saved signatures
    getSignatures(): SavedSignature[] {
        const stored = localStorage.getItem(this.STORAGE_KEY);
        return stored ? JSON.parse(stored) : [];
    }

    // Save a new signature
    saveSignature(signature: Omit<SavedSignature, 'id' | 'createdAt'>): SavedSignature {
        const signatures = this.getSignatures();
        const newSignature: SavedSignature = {
            ...signature,
            id: this.generateId(),
            createdAt: Date.now()
        };
        signatures.push(newSignature);
        localStorage.setItem(this.STORAGE_KEY, JSON.stringify(signatures));
        return newSignature;
    }

    // Delete a signature
    deleteSignature(id: string): void {
        const signatures = this.getSignatures().filter(sig => sig.id !== id);
        localStorage.setItem(this.STORAGE_KEY, JSON.stringify(signatures));
    }

    // Clear all signatures
    clearAll(): void {
        localStorage.removeItem(this.STORAGE_KEY);
    }

    private generateId(): string {
        return `sig_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    }

    private getDmsBaseUrl(): string {
        try {
            return (window as any).apiBase?.getDmsBase() || 'https://www.officeinfosystems.com/OISvaultLiveAPI/api';
        } catch (err) {
            console.warn('Failed to get DMS base URL, using fallback', err);
            return 'https://www.officeinfosystems.com/OISvaultLiveAPI/api';
        }
    }

    // Centralized token/header helpers
    private getToken(): string {
        return localStorage.getItem('session.dmsToken') || '';
    }

    private getAuthHeaders(includeJson: boolean = true): HttpHeaders | undefined {
        const token = this.getToken();
        const base: Record<string, string> = {};
        if (includeJson) base['Content-Type'] = 'application/json';
        if (token) base['Authorization'] = token;
        return Object.keys(base).length ? new HttpHeaders(base) : undefined;
    }

    // Fetch user's saved signature from server API
    async fetchUserSignature(): Promise<string | null> {
        const baseUrl = this.getDmsBaseUrl();
        const url = `${baseUrl}/User/userSign`;
        const headers = this.getAuthHeaders(true);

        try {
            const resp: any = await firstValueFrom(this.http.get(url, { headers }));
            const dataUrl: string | null = resp?.userSign || null;
            if (!dataUrl) return null;

            // Ensure it is a data URL
            if (dataUrl.startsWith('data:image/')) return dataUrl;
            return `data:image/png;base64,${dataUrl}`;
        } catch (err) {
            console.warn('Failed to fetch user signature from server', err);
            return null;
        }
    }

    // Fetch company seal image from server API
    async fetchCompanySeal(): Promise<string | null> {
        const baseUrl = this.getDmsBaseUrl();
        const url = `${baseUrl}/User/CompanySeal`;
        const headers = this.getAuthHeaders(true);

        try {
            const resp: any = await firstValueFrom(this.http.get(url, { headers }));
            const dataUrl: string | null = resp?.companySeal || null;
            if (!dataUrl) return null;

            if (dataUrl.startsWith('data:image/')) return dataUrl;
            return `data:image/png;base64,${dataUrl}`;
        } catch (err) {
            console.warn('Failed to fetch company seal from server', err);
            return null;
        }
    }

    // Fetch user watermark (image) from server API
    async fetchUserWatermark(): Promise<string | null> {
        const baseUrl = this.getDmsBaseUrl();
        const url = `${baseUrl}/User/userWaterMark`;
        const headers = this.getAuthHeaders(true);

        try {
            const resp: any = await firstValueFrom(this.http.get(url, { headers }));
            const dataUrl: string | null = resp?.userWatermark || null;
            if (!dataUrl) return null;

            if (dataUrl.startsWith('data:image/')) return dataUrl;
            return `data:image/png;base64,${dataUrl}`;
        } catch (err) {
            console.warn('Failed to fetch user watermark from server', err);
            return null;
        }
    }

    // Save/update user's signature to server API
    async updateUserSignature(imageData: string): Promise<void> {
        const baseUrl = this.getDmsBaseUrl();
        const url = `${baseUrl}/User/updateSign`;
        const headers = this.getAuthHeaders(true);

        const payload = { userSign: imageData };
        await firstValueFrom(this.http.put(url, payload, { headers }));
    }

    // Save/update user's watermark image to server API
    async updateUserWatermark(imageData: string): Promise<void> {
        const baseUrl = this.getDmsBaseUrl();
        const url = `${baseUrl}/User/updateWaterMark`;
        const headers = this.getAuthHeaders(true);

        const payload = { userWaterMark: imageData } as any;
        await firstValueFrom(this.http.put(url, payload, { headers }));
    }
}
