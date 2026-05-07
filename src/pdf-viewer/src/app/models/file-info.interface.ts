export interface FileInfo {
    id: string;
    fileName?: string;
    fileSize?: number;
    uploadDate?: string;
    [key: string]: any;
}

export interface UploadContext {
    filePath: string;
    docId: string;
    fileName: string;
    returnUrl: string;
    slug?: string;
    categoryId?: string;
    isPersonal?: string;
}
