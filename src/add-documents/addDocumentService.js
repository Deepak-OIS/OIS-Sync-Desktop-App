// addDocumentService.js
const { sql, poolPromise } = require('../../env/db');
const config = require('../config/config');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');

// Helper function to validate GUID
function isValidGuid(guid) {
  if (!guid) return false;
  const guidStr = String(guid).trim();
  const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return guidPattern.test(guidStr);
}

function parseSqlDateTime2PreserveWallClock(value) {
  try {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) {
      return isNaN(value.getTime()) ? null : value;
    }

    const raw = String(value).trim();
    if (!raw) return null;

    // If timestamp has explicit timezone (Z or +/-HH:mm), parse normally.
    if (/Z$|[+-]\d{2}:?\d{2}$/.test(raw)) {
      const d = new Date(raw);
      return isNaN(d.getTime()) ? null : d;
    }

    // Handle scanner-style "YYYY-MM-DD HH:mm:ss" and ISO-like without timezone.
    const isoNoTz = raw.replace(' ', 'T');
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(isoNoTz)) {
      // Interpret as UTC *wall-clock* so SQL DateTime2 stores the same time.
      const d = new Date(`${isoNoTz}Z`);
      return isNaN(d.getTime()) ? null : d;
    }

    const d = new Date(raw);
    return isNaN(d.getTime()) ? null : d;
  } catch (_) {
    return null;
  }
}

async function sqlServerColumnExists(transaction, tableName, columnName) {
  try {
    if (!transaction || !tableName || !columnName) return false;
    const tableCandidates = [String(tableName), `dbo.${String(tableName)}`];
    for (const candidate of tableCandidates) {
      try {
        const r = await transaction.request()
          .input('TableName', sql.NVarChar, candidate)
          .input('ColumnName', sql.NVarChar, String(columnName))
          .query(`
            SELECT TOP 1 1 AS ExistsFlag
            FROM sys.columns c
            WHERE c.object_id = OBJECT_ID(@TableName)
              AND c.name = @ColumnName
          `);
        if (r && Array.isArray(r.recordset) && r.recordset.length > 0) return true;
      } catch (_) {
        // ignore and try next candidate
      }
    }
    return false;
  } catch (_) {
    return false;
  }
}

async function addDocument(request, userInfo) {
  // console.log('Received addDocument request:', request);
  const pool = await poolPromise;
  const transaction = new sql.Transaction(pool);
  
  const documentId = request.Id || uuidv4();
  const createdDate = request.CreatedDate || new Date().toISOString();

  // console.log('Created Date to Send:', createdDate);
  let filePath = request.FilePath || '';
  let cloudStorageUsed = false;
  let parentCategoryId = null;

  try {
    await transaction.begin();
    // Validate all GUIDs before proceeding
    if (!isValidGuid(request.CategoryId)) {
      await transaction.rollback();
      return buildDocumentErrorResponse(request, userInfo, 400, 'Invalid Category ID format.');
    }

    if (!isValidGuid(userInfo.Id)) {
      await transaction.rollback();
      return buildDocumentErrorResponse(request, userInfo, 400, 'Invalid User ID format.');
    }

    /* =====================================================
       ENHANCED DUPLICATE DOCUMENT CHECK
    ===================================================== */
    const duplicateCheck = await transaction.request()
      .input('Name', sql.NVarChar, request.Name)
      .input('CategoryId', sql.UniqueIdentifier, request.CategoryId)
      .input('Url', sql.NVarChar, request.Url)
      .input('ClientId', sql.NVarChar, request.ClientId)
      .input('CompanyId', sql.Int, request.CompanyId)
      .query(`
        SELECT TOP 1 Id, Name, Url, CreatedDate, CreatedBy 
        FROM Documents 
        WHERE Name = @Name 
          AND CategoryId = @CategoryId 
          AND ClientId = @ClientId
          AND CompanyId = @CompanyId
          AND IsDeleted = 0
      `);

    if (duplicateCheck.recordset.length) {
      const existingDoc = duplicateCheck.recordset[0];
      await transaction.rollback();
      // Return success with duplicate flag - don't treat as error
      return {
        id: existingDoc.Id,
        name: request.Name,
        description: request.Description || '',
        url: request.Url || '',
        documentSize: request.DocumentSize || 0,
        documentType: request.DocumentType || '',
        doc_Type: request.Doc_Type || '',
        categoryId: request.CategoryId,
        clientId: request.ClientId,
        companyId: request.CompanyId,
        cloudSlug: request.CloudSlug || 'Server',
        isEncryption: request.IsEncryption || false,
        createdBy: existingDoc.CreatedBy,
        createdDate: request.CreatedDate|| existingDoc.CreatedDate,
        duplicate: true, // Flag to indicate duplicate
        statusCode: 200, // Success status
        messages: [`Document "${request.Name}" already exists in this folder. Skipped.`],
        success: true
      };
    }

    /* =====================================================
       CONTINUE WITH CATEGORY VALIDATION
    ===================================================== */
    const categoryCheck = await transaction.request()
      .input('CategoryId', sql.UniqueIdentifier, request.CategoryId)
      .query(`
        SELECT Id, IsFolderIndexing, CreatedBy FROM Categories 
        WHERE Id = @CategoryId AND IsDeleted = 0
      `);

    // Handle category not found
    if (!categoryCheck.recordset.length) {
      await transaction.rollback();
      return buildDocumentErrorResponse(request, userInfo, 404, 'Category not found.');
    }

    /* =====================================================
       SPACE CHECK LOGIC (Based on C# code)
    ===================================================== */
    let totalRemainingSpace = 0;
    let userAssign = false;

    if (request.IsPersonal) {
      // Personal folder space check
      // Get all users for the company
      const userListResult = await transaction.request()
        .input('CompanyId', sql.Int, request.CompanyId)
        .query(`SELECT Id, CreatedDate FROM Users WHERE CompanyId = @CompanyId AND IsDeleted = 0 ORDER BY CreatedDate`);
      
      const users = userListResult.recordset;
      const userIndex = users.findIndex(user => user.Id.toString() === userInfo.Id.toString());
      
      // Call GetUserFoldersSpace stored procedure
      const userSpaceResult = await transaction.request()
        .input('UserId', sql.UniqueIdentifier, userInfo.Id)
        .input('CompanyId', sql.Int, request.CompanyId)
        .input('ClientId', sql.NVarChar, request.ClientId)
        .query(`EXEC [dbo].[GetUserFoldersSpace] @UserId = @UserId, @CompanyId = @CompanyId, @ClientId = @ClientId`);
      
      const personalFolder = userSpaceResult.recordset.find(c => c.Category === 'Personal');
      if (personalFolder) {
        if (personalFolder.UserCounts >= userIndex + 1) {
          userAssign = true;
        }
        totalRemainingSpace = personalFolder.UnusedSpace * 1024 * 1024; // Convert GB to KB
      }
    } else {
      // Regular folder space check - get first level root parent
      parentCategoryId = await getFirstLevelRootParent(request.CategoryId, transaction);
      request.ParentCategoryId = parentCategoryId;
      
      // Call GetCompanyLocationFolderUtilized
      const spaceResult = await transaction.request()
        .input('CompanyId', sql.Int, request.CompanyId)
        .input('CategoryId', sql.UniqueIdentifier, parentCategoryId)
        .query(`EXEC GetCompanyLocationFolderUtilized @CompanyId = @CompanyId, @CategoryId = @CategoryId`);
      
      userAssign = true;
    }

    // Check if there's enough space
    const fileSizeKB = request.DocumentSize || 0;
    // if (request.CloudSlug === 'Server' && (!userAssign || totalRemainingSpace < fileSizeKB)) {
    //   await transaction.rollback();
    //   return buildDocumentErrorResponse(request, userInfo, 209, 'Insufficient storage space.');
    // }

    /* =====================================================
       FILE PROCESSING WITH ENCRYPTION
    ===================================================== */
    let processedFilePath = '';
    let processedUrl = request.Url || '';
    let isEncryption = request.IsEncryption || false;
    let storagePath = request.FilePath || '';
    let returnPath = '';
    
    if (request.CloudSlug === 'Server' && request.FileData && request.FileData.length > 0) {
      try {
        // Resolve encryption flag
        isEncryption = await resolveEncryptionFlag(request.CategoryId, request.CompanyId, request.ClientId, transaction);
        
        // Resolve storage path
        storagePath = await resolvePathFlag(request.CategoryId, request.CompanyId, request.ClientId, transaction);
        
        if (!storagePath) {
          await transaction.rollback();
          return buildDocumentErrorResponse(request, userInfo, 500, 'Storage path not configured.');
        }

        // Ensure directory exists
        // if (!fs.existsSync(storagePath)) {
        //   fs.mkdirSync(storagePath, { recursive: true, mode: 0o755 });
        // }

        if (isEncryption) {
          // Encrypted file name - using documentId as filename
          const encryptedFileName = `${documentId}${path.extname(request.Url || request.Name)}`;
          processedUrl = encryptedFileName;
          processedFilePath = path.join(storagePath, encryptedFileName);
          returnPath = processedFilePath;
          // Get encryption key from config
          const encryptionKey = config.get('AES_ENCRYPTION_KEY');
          
          // Encrypt file by parts (chunked encryption)
          await encryptFileByPart(encryptedFileName, request.FileData, encryptionKey, storagePath);
        } else {
          // Normal file
          processedUrl = request.Url || request.Name;
          processedFilePath = path.join(storagePath, processedUrl);
          returnPath = processedFilePath;
          // Save file directly
          await fs.promises.writeFile(processedFilePath, request.FileData);
        }
      } catch (fileError) {
        console.error('File processing error:', fileError);
        await transaction.rollback();
        return buildDocumentErrorResponse(request, userInfo, 500, `File processing failed: ${fileError.message}`);
      }
    } else {
      storagePath = await resolvePathFlag(request.CategoryId, request.CompanyId, request.ClientId, transaction);
      // Cloud storage - no local file processing
      processedFilePath = storagePath;
      cloudStorageUsed = false;
    }

    /* =====================================================
       MAIN INSERT OPERATIONS
    ===================================================== */
    // 1. Insert Document
    const hasCreatedByAuthorName = await sqlServerColumnExists(transaction, 'Documents', 'CreatedByAuthorName');
    const hasCreatedAuthorDate = await sqlServerColumnExists(transaction, 'Documents', 'CreatedAuthorDate');

    const extraDocCols = [];
    const extraDocVals = [];
    if (hasCreatedByAuthorName) {
      extraDocCols.push('CreatedByAuthorName');
      extraDocVals.push('@CreatedByAuthorName');
    }
    if (hasCreatedAuthorDate) {
      extraDocCols.push('CreatedAuthorDate');
      extraDocVals.push('@CreatedAuthorDate');
    }

    const documentQuery = `
      INSERT INTO Documents (
        Id, CategoryId, Name, Description,
        DocumentType, DocType, Url, FilePath, DocumentNumber,
        DocumentSize, IsEncryption, CloudSlug, CloudId,
        ClientId, CompanyId, CreatedBy, CreatedDate,
        ModifiedBy, ModifiedDate, IsDeleted, Purge, Classificationtype
        ${extraDocCols.length ? ', ' + extraDocCols.join(', ') : ''}
      ) VALUES (
        @Id, @CategoryId, @Name, @Description,
        @DocumentType, @DocType, @Url, @FilePath, @DocumentNumber,
        @DocumentSize, @IsEncryption, @CloudSlug, @CloudId,
        @ClientId, @CompanyId, @CreatedBy, @CreatedDate,
        @CreatedBy, @CreatedDate, 0, 0, @DocType
        ${extraDocVals.length ? ', ' + extraDocVals.join(', ') : ''}
      )
    `;

    const documentRequest = transaction.request()
      .input('Id', sql.UniqueIdentifier, documentId)
      .input('CategoryId', sql.UniqueIdentifier, request.CategoryId)
      .input('Name', sql.NVarChar, request.Name)
      .input('Description', sql.NVarChar, request.Description || '')
      .input('DocumentType', sql.NVarChar, request.DocumentType || '')
      .input('DocType', sql.NVarChar, request.Doc_Type || '')
      .input('Url', sql.NVarChar, processedUrl)
      .input('FilePath', sql.NVarChar, processedFilePath || '')
      .input('DocumentNumber', sql.NVarChar, null)
      .input('DocumentSize', sql.Float, request.DocumentSize || 0)
      .input('IsEncryption', sql.Bit, isEncryption)
      .input('CloudSlug', sql.NVarChar, request.CloudSlug || 'Server')
      .input('ClientId', sql.NVarChar, request.ClientId || 'CL000001')
      .input('CompanyId', sql.Int, request.CompanyId || 0)
      .input('CreatedBy', sql.UniqueIdentifier, userInfo.Id)
      .input('CreatedDate', sql.DateTime2, request.CreatedDate);

    if (hasCreatedByAuthorName) {
      documentRequest.input('CreatedByAuthorName', sql.NVarChar, (request.CreatedByAuthorName || '').toString());
    }
    if (hasCreatedAuthorDate) {
      const createdAuthorDate = parseSqlDateTime2PreserveWallClock(request.CreatedAuthorDate || request.CreatedDate);
      documentRequest.input('CreatedAuthorDate', sql.DateTime2, createdAuthorDate);
    }

    // Handle CloudId - it might be nullable or different type
    if (request.CloudId) {
      // Check if CloudId is a GUID or integer
      if (isValidGuid(request.CloudId)) {
        documentRequest.input('CloudId', sql.UniqueIdentifier, request.CloudId);
      } else if (!isNaN(request.CloudId)) {
        documentRequest.input('CloudId', sql.Int, parseInt(request.CloudId));
      } else {
        documentRequest.input('CloudId', sql.NVarChar, request.CloudId);
      }
    } else {
      documentRequest.input('CloudId', sql.NVarChar, null);
    }

    await documentRequest.query(documentQuery);

    // 2. Insert Document Metadata (if any)
    if (request.DocumentMetaDatas && request.DocumentMetaDatas.length > 0) {
      const validMetadata = request.DocumentMetaDatas
        .filter(md => md.Metatag && md.Metatag.trim());
      
      if (validMetadata.length > 0) {
        for (const md of validMetadata) {
          await transaction.request()
            .input('Id', sql.UniqueIdentifier, uuidv4())
            .input('DocumentId', sql.UniqueIdentifier, documentId)
            .input('Metatag', sql.NVarChar, md.Metatag)
            .input('CreatedBy', sql.UniqueIdentifier, userInfo.Id)
            .query(`
              INSERT INTO DocumentMetaDatas (Id, DocumentId, Metatag, CreatedBy, CreatedDate, ModifiedBy, ModifiedDate, IsDeleted)
              VALUES (@Id, @DocumentId, @Metatag, @CreatedBy, GETDATE(), @CreatedBy, GETDATE(), 0)
            `);
        }
      }
    }

    // 3. Insert Document User Permission
    await transaction.request()
      .input('Id', sql.UniqueIdentifier, uuidv4())
      .input('DocumentId', sql.UniqueIdentifier, documentId)
      .input('UserId', sql.UniqueIdentifier, userInfo.Id)
      .input('ClientId', sql.NVarChar, request.ClientId || 'CL000001')
      .input('CompanyId', sql.Int, request.CompanyId || 0)
      .input('CreatedBy', sql.UniqueIdentifier, userInfo.Id)
      .input('ShareId', sql.UniqueIdentifier, '00000000-0000-0000-0000-000000000000')
      
    .input('CreatedDate', sql.DateTime2, request.CreatedDate)

      
      .query(`
        INSERT INTO DocumentUserPermissions (
          Id, DocumentId, UserId, ClientId, CompanyId,
          IsTimeBound, IsAllowDownload, CreatedBy, CreatedDate,
          ModifiedBy, ModifiedDate, IsDeleted ,ShareId, IsAllowEdit
        ) VALUES (
          @Id, @DocumentId, @UserId, @ClientId, @CompanyId,
          0, 1, @CreatedBy, @CreatedDate,
          @CreatedBy, @CreatedDate, 0 , @ShareId , 0
        )
      `);

    // 4. Insert Document Version
    const versionRequest = transaction.request()
      .input('Id', sql.UniqueIdentifier, uuidv4())
      .input('DocumentId', sql.UniqueIdentifier, documentId)
      .input('Url', sql.NVarChar, processedUrl)
      .input('FilePath', sql.NVarChar, processedFilePath || '')
      .input('Version', sql.Int, 1)
      .input('Comments', sql.NVarChar, 'No Comments')
      .input('IsEncryption', sql.Bit, isEncryption)
      .input('CloudSlug', sql.NVarChar, request.CloudSlug || 'Server')
      .input('DocumentSize', sql.Float, request.DocumentSize || 0)
      .input('ClientId', sql.NVarChar, request.ClientId || 'CL000001')
      .input('CompanyId', sql.Int, request.CompanyId || 0)
      .input('CreatedBy', sql.UniqueIdentifier, userInfo.Id)
          .input('CreatedDate', sql.DateTime2, request.CreatedDate);


    if (request.CloudId) {
      if (isValidGuid(request.CloudId)) {
        versionRequest.input('CloudId', sql.UniqueIdentifier, request.CloudId);
      } else if (!isNaN(request.CloudId)) {
        versionRequest.input('CloudId', sql.Int, parseInt(request.CloudId));
      } else {
        versionRequest.input('CloudId', sql.NVarChar, request.CloudId);
      }
    } else {
      versionRequest.input('CloudId', sql.NVarChar, null);
    }

    await versionRequest.query(`
      INSERT INTO DocumentVersions (
        Id, DocumentId, Url, FilePath, Version, Comments,
        IsEncryption, CloudSlug, CloudId, DocumentSize,
        ClientId, CompanyId, CreatedBy, CreatedDate,
        ModifiedBy, ModifiedDate, IsDeleted
      ) VALUES (
        @Id, @DocumentId, @Url, @FilePath, @Version, @Comments,
        @IsEncryption, @CloudSlug, @CloudId, @DocumentSize,
        @ClientId, @CompanyId, @CreatedBy, @CreatedDate,
        @CreatedBy, @CreatedDate, 0
      )
    `);

    // 5. Insert Document Audit Trail
    const categoryNameResult = await transaction.request()
      .input('CategoryId', sql.UniqueIdentifier, request.CategoryId)
      .query(`SELECT Name FROM Categories WHERE Id = @CategoryId AND IsDeleted = 0`);
    
    const categoryName = categoryNameResult.recordset[0]?.Name || 'Unknown';
    
    await transaction.request()
      .input('Id', sql.UniqueIdentifier, uuidv4())
      .input('DocumentId', sql.UniqueIdentifier, documentId)
      .input('OperationName', sql.Int, 1)
      .input('Body', sql.NVarChar, 'V1.0')
      .input('FolderName', sql.NVarChar, categoryName)
      .input('Type', sql.NVarChar, request.AccessType || 'Web')
      .input('ClientId', sql.NVarChar, request.ClientId || 'CL000001')
      .input('CompanyId', sql.Int, request.CompanyId || 0)
      .input('CreatedBy', sql.UniqueIdentifier, userInfo.Id)
      .input('AssignToUserId', sql.UniqueIdentifier, userInfo.Id)
          .input('CreatedDate', sql.DateTime2, request.CreatedDate)

      .query(`
        INSERT INTO DocumentAuditTrails (
          Id, DocumentId, OperationName, Body, FolderName,
          Type, ClientId, CompanyId, CreatedBy, CreatedDate,
          AssignToUserId, ModifiedBy, ModifiedDate, IsDeleted
        ) VALUES (
          @Id, @DocumentId, @OperationName, @Body, @FolderName,
          @Type, @ClientId, @CompanyId, @CreatedBy, @CreatedDate,
          @AssignToUserId, @CreatedBy, @CreatedDate, 0
        )
      `);

    // 6. Optional: External Link Sharing (if needed)
    let shareLink = null;
    if (request.CreateExternalLink) {
      const shareId = uuidv4();
      shareLink = `${config.get('DMS_SERVICE_URL') || 'http://localhost:3000'}/api/Document/${documentId}/view?isVersion=false`;
      
      await transaction.request()
        .input('Id', sql.UniqueIdentifier, shareId)
        .input('DocumentId', sql.UniqueIdentifier, documentId)
        .input('ShareType', sql.NVarChar, 'External')
        .input('IsAllowDownload', sql.Bit, 1)
        .input('IsTimeBound', sql.Bit, 0)
        .input('IsPassword', sql.Bit, 0)
        .input('CreatedBy', sql.UniqueIdentifier, userInfo.Id)
        .input('CreatedDate', sql.DateTime2, request.CreatedDate)
        .query(`
          INSERT INTO DocumentExternalLinkSharing (
            Id, DocumentId, ShareType, IsAllowDownload,
            IsTimeBound, IsPassword, CreatedBy, CreatedDate,
            ModifiedBy, ModifiedDate, IsDeleted
          ) VALUES (
            @Id, @DocumentId, @ShareType, @IsAllowDownload,
            @IsTimeBound, @IsPassword, @CreatedBy, @CreatedDate,
            @CreatedBy, @CreatedDate, 0
          )
        `);
    }

    await transaction.commit();
    // Build success response
    return buildDocumentSuccessResponse(documentId, request, userInfo, createdDate, returnPath, shareLink);

  } catch (err) {
    // Ensure transaction is rolled back
    try {
      if (transaction._aborted === false) {
        await transaction.rollback();
      }
    } catch (rollbackErr) {
      console.error('Transaction rollback error:', rollbackErr);
    }
    
    // Enhanced error logging
    console.error('📛 addDocument error details:', {
      message: err.message,
      code: err.code,
      number: err.number,
      state: err.state,
      procedure: err.procedure,
      lineNumber: err.lineNumber,
      originalError: err.originalError,
      stack: err.stack
    });
    
    let errorMessage = 'Failed to add document';
    if (err.message.includes('Operand type clash')) {
      errorMessage = 'Data type mismatch error. Please check all input parameters.';
    } else if (err.message) {
      errorMessage = err.message;
    }
    
    return buildDocumentErrorResponse(request, userInfo, 500, errorMessage);
  }
}

// Update the buildDocumentErrorResponse function to handle duplicates
function buildDocumentErrorResponse(request, userInfo, statusCode, message) {
  const isDuplicate = message.toLowerCase().includes('already exists') || 
                     message.toLowerCase().includes('duplicate');
  
  if (isDuplicate) {
    // For duplicates, return success with duplicate flag
    return {
      id: null,
      name: request.Name,
      description: request.Description || '',
      url: request.Url || '',
      documentSize: request.DocumentSize || 0,
      documentType: request.DocumentType || '',
      doc_Type: request.Doc_Type || '',
      categoryId: request.CategoryId,
      clientId: request.ClientId,
      companyId: request.CompanyId,
      cloudSlug: request.CloudSlug || 'Server',
      isEncryption: request.IsEncryption || false,
      duplicate: true, // Flag to indicate duplicate
      statusCode: 200, // Return success status for duplicates
      messages: [message.replace('Failed to add document', 'Document already exists')],
      success: true
    };
  }
  
  // Original error response for non-duplicate errors
  return {
    id: null,
    name: request.Name,
    description: request.Description || '',
    url: request.Url || '',
    documentSize: request.DocumentSize || 0,
    documentType: request.DocumentType || '',
    doc_Type: request.Doc_Type || '',
    categoryId: request.CategoryId,
    clientId: request.ClientId,
    companyId: request.CompanyId,
    cloudSlug: request.CloudSlug || 'Server',
    isEncryption: request.IsEncryption || false,
    statusCode,
    messages: [message],
    success: false
  };
}

function buildDocumentSuccessResponse(documentId, request, userInfo, createdDate, filePath, externalUrl) {
  const documentUrl = `${config.get('DMS_SERVICE_URL') || 'http://localhost:3000'}/api/Document/${documentId}/view?isVersion=false`;
  
  return {
    id: documentId,
    name: request.Name,
    description: request.Description || '',
    url: request.Url || '',
    path: filePath,
    documentSize: request.DocumentSize || 0,
    documentType: request.DocumentType || '',
    doc_Type: request.Doc_Type || '',
    categoryId: request.CategoryId,
    clientId: request.ClientId,
    companyId: request.CompanyId,
    cloudSlug: request.CloudSlug || 'Server',
    isEncryption: request.IsEncryption || false,
    createdBy: userInfo.Id,
    createdDate: createdDate,
    documentUrl: documentUrl,
    externalUrl: externalUrl,
    duplicate: false,
    statusCode: 200,
    messages: ['Document uploaded successfully.'],
    success: true
  };
}

/* =====================================================
   ENCRYPTION FUNCTIONS (Based on C# code)
===================================================== */

async function encryptFileByPart(fileName, fileData, encryptionKey, storagePath) {
  const BYTE_LIMIT = 102400; // 100KB chunks (same as C# code)
  let currentIndex = 0;
  let partNumber = 0;
  // Ensure encryption key is 32 bytes (256 bits) for AES-256
  const keyBuffer = Buffer.from(encryptionKey.padEnd(32, '0').slice(0, 32), 'utf-8');
  
  if (fileData.length === 0) {
    // Handle empty file case
    const currentPartSize = Math.min(BYTE_LIMIT, fileData.length - currentIndex);
    const filePart = fileData.slice(currentIndex, currentIndex + currentPartSize);
    
    const iv = generateIv();
    const partFileName = path.join(storagePath, `${path.parse(fileName).name}.part${partNumber}`);
    const encryptedData = encryptData(filePart, keyBuffer, iv);
    
    try {
      const writeStream = fs.createWriteStream(partFileName);
      writeStream.write(iv); // Write IV first
      writeStream.write(encryptedData); // Write encrypted data
      writeStream.end();
      
      await new Promise((resolve, reject) => {
        writeStream.on('finish', resolve);
        writeStream.on('error', reject);
      });
    } catch (ex) {
      throw new Error(`Error writing file part: ${ex.message}`);
    }
  }

  // Process file in chunks
  while (currentIndex < fileData.length) {
    const currentPartSize = Math.min(BYTE_LIMIT, fileData.length - currentIndex);
    const filePart = fileData.slice(currentIndex, currentIndex + currentPartSize);
    currentIndex += currentPartSize;
    
    const iv = generateIv();
    const partFileName = path.join(storagePath, `${path.parse(fileName).name}.part${partNumber}`);
    const encryptedData = encryptData(filePart, keyBuffer, iv);
    
    try {
      const writeStream = fs.createWriteStream(partFileName);
      writeStream.write(iv); // Write IV first (16 bytes)
      writeStream.write(encryptedData); // Write encrypted data
      writeStream.end();
      
      await new Promise((resolve, reject) => {
        writeStream.on('finish', resolve);
        writeStream.on('error', reject);
      });
    } catch (ex) {
      throw new Error(`Error writing file part: ${ex.message}`);
    }
    
    // Increment the part number for the next file part
    partNumber++;
  }
  
}

function generateIv() {
  // Generate 16-byte IV for AES
  return crypto.randomBytes(16);
}

function encryptData(data, key, iv) {
  // Create AES cipher in CBC mode with PKCS7 padding
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  
  // Encrypt the data
  const encrypted = Buffer.concat([
    cipher.update(data),
    cipher.final()
  ]);
  
  return encrypted;
}

/* =====================================================
   HELPER FUNCTIONS
===================================================== */

async function getFirstLevelRootParent(categoryId, transaction) {
  const result = await transaction.request()
    .input('CategoryId', sql.UniqueIdentifier, categoryId)
    .query(`
      WITH CategoryHierarchy AS (
        SELECT Id, ParentId
        FROM Categories
        WHERE Id = @CategoryId AND IsDeleted = 0
        UNION ALL
        SELECT c.Id, c.ParentId
        FROM Categories c
        INNER JOIN CategoryHierarchy ch ON c.Id = ch.ParentId
        WHERE c.IsDeleted = 0
      )
      SELECT TOP 1 Id FROM CategoryHierarchy
      WHERE ParentId IS NULL
      ORDER BY (SELECT 1)
    `);
  
  return result.recordset[0]?.Id || categoryId;
}

async function resolveEncryptionFlag(categoryId, companyId, clientId, transaction) {
  const result = await transaction.request()
    .input('CategoryId', sql.UniqueIdentifier, categoryId)
    .input('CompanyId', sql.Int, companyId)
    .input('ClientId', sql.NVarChar, clientId)
    .query(`
      SELECT TOP 1 fc.IsEncryption
      FROM FolderConfig fc
      INNER JOIN Categories c ON c.Id = fc.FolderId
      WHERE fc.FolderId = @CategoryId 
        AND fc.CompanyId = @CompanyId 
        AND fc.ClientId = @ClientId 
        AND fc.IsDeleted = 0
    `);

  // Default to false if no record found (as per C# code)
  return result.recordset.length > 0 ? (result.recordset[0].IsEncryption || false) : false;
}

async function resolvePathFlag(categoryId, companyId, clientId, transaction) {
  // 1. Check current folder for enabled path
  const folderConfigResult = await transaction.request()
    .input('CategoryId', sql.UniqueIdentifier, categoryId)
    .input('CompanyId', sql.Int, companyId)
    .input('ClientId', sql.NVarChar, clientId)
    .query(`
      SELECT TOP 1 fc.FolderPath
      FROM FolderConfig fc
      WHERE fc.FolderId = @CategoryId 
        AND fc.CompanyId = @CompanyId 
        AND fc.ClientId = @ClientId 
        AND fc.IsEnableFolderPath = 1
        AND fc.IsDeleted = 0
    `);

  if (folderConfigResult.recordset.length > 0 && folderConfigResult.recordset[0].FolderPath) {
    return folderConfigResult.recordset[0].FolderPath;
  }

  // 2. Check parent folder recursively
  const parentResult = await transaction.request()
    .input('CategoryId', sql.UniqueIdentifier, categoryId)
    .query(`
      SELECT TOP 1 ParentId FROM Categories 
      WHERE Id = @CategoryId AND IsDeleted = 0
    `);

  const parentId = parentResult.recordset[0]?.ParentId;
  if (parentId) {
    const parentPath = await resolvePathFlag(parentId, companyId, clientId, transaction);
    if (parentPath) {
      return parentPath;
    }
  }

  // 3. Fallback to FileStorageSettings
  const fileStorageResult = await transaction.request()
    .input('ClientId', sql.NVarChar, clientId)
    .input('CompanyId', sql.Int, companyId)
    .query(`
      SELECT TOP 1 Path FROM FileStorageSettings
      WHERE ClientId = @ClientId 
        AND CompanyId = @CompanyId 
        AND IsDeleted = 0
      ORDER BY CreatedDate DESC
    `);

  return fileStorageResult.recordset[0]?.Path || null;
}

async function uploadFileToLamaAsync(fileData, fileName, contentType, documentId) {
  try {
    const lamaUrl = process.env.LAMA_URL || config.get('LAMA_URL') || 'http://localhost:5000/api/upload';
    
    // For Node.js, we need to use FormData differently
    const FormData = require('form-data');
    const formData = new FormData();
    
    formData.append('file', fileData, {
      filename: fileName,
      contentType: getContentType(contentType) || 'application/octet-stream'
    });
    formData.append('userId', 'h78t'); // Hardcoded as in C# code

    const response = await axios.post(lamaUrl, formData, {
      headers: {
        ...formData.getHeaders(),
      },
      timeout: 300000, // 5 minutes timeout
    });

    if (response.status === 200) {
      const extractionResult = response.data;
    }
  } catch (error) {
    console.error('LAMA upload error:', error.message);
    // Don't throw - this is a fire-and-forget operation
  }
}

function getContentType(extension) {
  const mimeTypes = {
    '.pdf': 'application/pdf',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.txt': 'text/plain',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
  };
  
  return mimeTypes[extension.toLowerCase()] || 'application/octet-stream';
}

module.exports = { addDocument, isValidGuid };