import { Component, EventEmitter, Output, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { SignatureService, SavedSignature } from '../../services/signature.service';

@Component({
    selector: 'app-signature-library',
    standalone: true,
    imports: [CommonModule],
    templateUrl: './signature-library.component.html',
    styleUrls: ['./signature-library.component.css']
})
export class SignatureLibraryComponent implements OnInit {
    @Output() signatureSelected = new EventEmitter<string>();
    @Output() cancelled = new EventEmitter<void>();

    signatures: SavedSignature[] = [];
    private triedServer = false;

    constructor(private signatureService: SignatureService) { }

    ngOnInit() {
        this.loadSignatures();
        // Try to fetch user's server signature immediately when opening
        this.tryFetchServerSignature();
    }

    loadSignatures() {
        this.signatures = this.signatureService.getSignatures();
    }

    private async tryFetchServerSignature() {
        if (this.triedServer) return;
        this.triedServer = true;
        const dataUrl = await this.signatureService.fetchUserSignature();
        if (dataUrl) {
            // Optionally cache for reuse
            this.signatureService.saveSignature({ type: 'draw', data: dataUrl, name: 'Server Signature' });
            this.signatureSelected.emit(dataUrl);
        }
    }

    selectSignature(signature: SavedSignature) {
        this.signatureSelected.emit(signature.data);
    }

    deleteSignature(id: string, event: Event) {
        event.stopPropagation();

        if (confirm('Are you sure you want to delete this signature?')) {
            this.signatureService.deleteSignature(id);
            this.loadSignatures();
        }
    }

    cancel() {
        this.cancelled.emit();
    }
}
