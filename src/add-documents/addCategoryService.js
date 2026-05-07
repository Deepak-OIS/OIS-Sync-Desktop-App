const { sql, poolPromise } = require('../../env/db');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');

async function getFolderByNameAndParent(folderName, parentFolderId) {
  const pool = await poolPromise;
  
  try {
    const result = await pool.request()
      .input('Name', sql.NVarChar, folderName)
      .input('ParentId', sql.UniqueIdentifier, parentFolderId)
      .query(`
        SELECT 
          C.Id,
          C.Name,
          C.ParentId,
          C.Description,
          C.FolderSource,
          C.CreatedBy,
          C.CreatedDate,
          C.ModifiedBy,
          C.ModifiedDate,
          C.IsDeleted,
          FC.IsEncryption,
          FC.IsEnableFolderPath,
          FC.FolderPath,
          FC.IsRoot,
          FC.CompanyId,
          FC.ClientId,
          (
            SELECT COUNT(*) 
            FROM Categories AS Child 
            WHERE Child.ParentId = C.Id AND Child.IsDeleted = 0
          ) AS ChildCount,
          (
            SELECT COUNT(*) 
            FROM Documents AS Doc 
            WHERE Doc.CategoryId = C.Id AND Doc.IsDeleted = 0
          ) AS DocumentCount
        FROM Categories C
        LEFT JOIN FolderConfig FC ON C.Id = FC.FolderId AND FC.IsDeleted = 0
        WHERE C.Name = @Name 
          AND C.ParentId = @ParentId 
          AND C.IsDeleted = 0
      `);

    if (result.recordset.length > 0) {
      const folder = result.recordset[0];
      
      // Get category company locations
      const companyLocations = await pool.request()
        .input('CategoryId', sql.UniqueIdentifier, folder.Id)
        .query(`
          SELECT 
            Id,
            CategoryId,
            CompanyID,
            ClientId
          FROM CategoryCompanyLocation
          WHERE CategoryId = @CategoryId
        `);

      // Get user folder permissions
      const userPermissions = await pool.request()
        .input('FolderId', sql.UniqueIdentifier, folder.Id)
        .query(`
          SELECT 
            Id,
            UserId,
            FolderId,
            IsAllowShare,
            isAllowSubFOlderCreate,
            AllowDocumentUploadWithSubfolder,
            ShareAllDocumentWithSubfolder,
            isTimeBound,
            IsAllowDocumentUpload,
            isShareSubFolder,
            CreatedBy,
            CreatedDate,
            CompanyId,
            ClientId
          FROM UserFolderPermission
          WHERE FolderId = @FolderId AND IsDeleted = 0
        `);

      // Get role folder permissions
      const rolePermissions = await pool.request()
        .input('FolderId', sql.UniqueIdentifier, folder.Id)
        .query(`
          SELECT 
            Id,
            RoleId,
            FolderId,
            IsAllowShare,
            IsAllowDocumentUpload,
            AllowDocumentUploadWithSubfolder,
            ShareAllDocumentWithSubfolder,
            isAllowSubFOlderCreate,
            isShareSubFolder,
            isTimeBound,
            PeriodStartDate,
            PeriodEndDate,
            CompanyId,
            ClientId,
            CreatedBy,
            CreatedDate
          FROM RoleFolderPermission
          WHERE FolderId = @FolderId AND IsDeleted = 0
        `);

      // Build the complete folder object
      const folderObject = {
        id: folder.Id,
        name: folder.Name,
        parentId: folder.ParentId,
        description: folder.Description,
        folderSource: folder.FolderSource,
        createdBy: folder.CreatedBy,
        createdDate: folder.CreatedDate,
        modifiedBy: folder.ModifiedBy,
        modifiedDate: folder.ModifiedDate,
        isDeleted: folder.IsDeleted,
        isFolderShared: false, // Default value
        isFolderDocumentNumbering: false, // Default value
        permission: false, // Default value
        pinned: false, // Default value
        position: null, // Default value
        folderPosition: null, // Default value
        isFolderIndexing: false, // Default value
        childCount: folder.ChildCount,
        documentCount: folder.DocumentCount,
        
        // Folder config
        folderConfig: {
          isEncryption: folder.IsEncryption || false,
          isEnableFolderPath: folder.IsEnableFolderPath || false,
          folderPath: folder.FolderPath || '',
          isRoot: folder.IsRoot || false,
          companyId: folder.CompanyId,
          clientId: folder.ClientId
        },
        
        // Company locations
        categoryCompanyLocations: companyLocations.recordset.map(loc => ({
          id: loc.Id,
          categoryId: loc.CategoryId,
          companyID: loc.CompanyID,
          clientId: loc.ClientId,
          companyName: null, // You might need to fetch this from Companies table
          locationName: null, // You might need to fetch this
          totalSpace: 0,
          categoryName: folder.Name,
          userCount: 0,
          isFolderIndexing: false,
          statusCode: 200,
          messages: null
        })),
        
        // User permissions
        userFolderPermissions: userPermissions.recordset.map(perm => ({
          id: perm.Id,
          userId: perm.UserId,
          folderId: perm.FolderId,
          isAllowShare: perm.IsAllowShare || false,
          isAllowSubFOlderCreate: perm.isAllowSubFOlderCreate || false,
          allowDocumentUploadWithSubfolder: perm.AllowDocumentUploadWithSubfolder || false,
          shareAllDocumentWithSubfolder: perm.ShareAllDocumentWithSubfolder || false,
          isTimeBound: perm.isTimeBound || false,
          isAllowDocumentUpload: perm.IsAllowDocumentUpload || false,
          isShareSubFolder: perm.isShareSubFolder || false,
          createdBy: perm.CreatedBy,
          createdDate: perm.CreatedDate,
          companyId: perm.CompanyId,
          clientId: perm.ClientId
        })),
        
        // Role permissions
        roleFolderPermissions: rolePermissions.recordset.map(perm => ({
          id: perm.Id,
          roleId: perm.RoleId,
          folderId: perm.FolderId,
          isAllowShare: perm.IsAllowShare || false,
          isAllowDocumentUpload: perm.IsAllowDocumentUpload || false,
          allowDocumentUploadWithSubfolder: perm.AllowDocumentUploadWithSubfolder || false,
          shareAllDocumentWithSubfolder: perm.ShareAllDocumentWithSubfolder || false,
          isAllowSubFOlderCreate: perm.isAllowSubFOlderCreate || false,
          isShareSubFolder: perm.isShareSubFolder || false,
          isTimeBound: perm.isTimeBound || false,
          periodStartDate: perm.PeriodStartDate,
          periodEndDate: perm.PeriodEndDate,
          companyId: perm.CompanyId,
          clientId: perm.ClientId,
          createdBy: perm.CreatedBy,
          createdDate: perm.CreatedDate
        })),
        
        // Default arrays
        parents: [],
        documentList: [],
        children: null,
        role: false,
        createdBy_Name: null
      };

      console.log('✅ Folder found:', folderObject);
      return {
        statusCode: 200,
        success: true,
        folder: folderObject,
        messages: ['Folder found successfully.']
      };
    }
    return {
      statusCode: 404,
      success: false,
      folder: null,
      messages: [`Folder "${folderName}" not found under parent ${parentFolderId}.`]
    };

  } catch (err) {
    console.error('❌ Error fetching existing folder:', err);
    
    return {
      statusCode: 500,
      success: false,
      folder: null,
      messages: [`Failed to fetch folder: ${err.message || 'Unknown error'}`]
    };
  }
}

// Alias function for backward compatibility
async function fetchExistingFolderId(folderName, parentFolderId) {
  try {
    const result = await getFolderByNameAndParent(folderName, parentFolderId);
    if (result.success && result.folder) {
      return {
        id: result.folder.id,
        name: result.folder.name,
        parentId: result.folder.parentId,
        success: true,
        result :result
      };
    }
    
    return null;
  } catch (error) {
    console.error('Error fetching existing folder:', error);
    return null;
  }
}

// Simplified version that just returns the ID
async function findFolderByNameAndParent(folderName, parentFolderId) {
  try {
    const pool = await poolPromise;
    
    const result = await pool.request()
      .input('Name', sql.NVarChar, folderName)
      .input('ParentId', sql.UniqueIdentifier, parentFolderId)
      .query(`
        SELECT Id, Name, ParentId, CreatedBy, CreatedDate
        FROM Categories 
        WHERE Name = @Name 
          AND ParentId = @ParentId 
          AND IsDeleted = 0
      `);

    if (result.recordset.length > 0) {
      const folder = result.recordset[0];
      return {
        id: folder.Id,
        name: folder.Name,
        parentId: folder.ParentId,
        createdBy: folder.CreatedBy,
        createdDate: folder.CreatedDate
      };
    }
    return null;
  } catch (error) {
    return null;
  }
}


async function addCategory(request, userInfo) {
  const pool = await poolPromise;
  const transaction = new sql.Transaction(pool);
  
  let createdFolderPath = null;

  try {
    await transaction.begin();

    /* =====================================================
       1. Duplicate folder check
    ===================================================== */
    const duplicate = await transaction.request()
      .input('Name', sql.NVarChar, request.Name)
      .input('ParentId', sql.UniqueIdentifier, request.ParentId)
      .query(`
        SELECT 1
        FROM Categories
        WHERE Name = @Name AND ParentId = @ParentId AND IsDeleted = 0
      `);

    if (duplicate.recordset.length) {
      const parent = await transaction.request()
        .input('ParentId', sql.UniqueIdentifier, request.ParentId)
        .query(`SELECT Name FROM Categories WHERE Id = @ParentId`);

      await transaction.rollback();
      return {
        id: null,
        name: request.Name,
        description: request.Description,
        parentId: request.ParentId,
        folderPath: request.FolderPath,
        parents: [],
        documentList: [],
        role: false,
        createdBy: userInfo.Id,
        createdBy_Name: null,
        createdDate: null,
        children: null,
        categoryCompanyLocations: [],
        isFolderShared: false,
        isFolderDocumentNumbering: false,
        permission: false,
        pinned: false,
        position: null,
        userFolderPermissions: [],
        folderSource: null,
        companyId: request.CompanyId,
        isFolderIndexing: false,
        folderPosition: null,
        statusCode: 400,
        messages: [
          `Folder already contains a folder named '${request.Name}'.`
        ]
      };
    }

    /* =====================================================
       2. Validate Parent Category
    ===================================================== */
    const parentCategory = await transaction.request()
      .input('ParentId', sql.UniqueIdentifier, request.ParentId)
      .query(`
        SELECT Id, CreatedBy
        FROM Categories
        WHERE Id = @ParentId AND IsDeleted = 0
      `);

    if (!parentCategory.recordset.length) {
      await transaction.rollback();
      return {
        id: null,
        name: request.Name,
        description: request.Description,
        parentId: request.ParentId,
        folderPath: request.FolderPath,
        parents: [],
        documentList: [],
        role: false,
        createdBy: userInfo.Id,
        createdBy_Name: null,
        createdDate: null,
        children: null,
        categoryCompanyLocations: [],
        isFolderShared: false,
        isFolderDocumentNumbering: false,
        permission: false,
        pinned: false,
        position: null,
        userFolderPermissions: [],
        folderSource: null,
        companyId: request.CompanyId,
        isFolderIndexing: false,
        folderPosition: null,
        statusCode: 400,
        messages: ['Parent category not found.']
      };
    }

    /* =====================================================
       3. Create physical folder
    ===================================================== */
    let folderPath = request.FolderPath || '';
    let folderCreationSuccess = true;
    let folderError = null;
    
    /* =====================================================
       4. Insert Category
    ===================================================== */
    const newCategoryId = uuidv4();
    const createdDate = new Date().toISOString();

    await transaction.request()
      .input('Id', sql.UniqueIdentifier, newCategoryId)
      .input('ParentId', sql.UniqueIdentifier, request.ParentId)
      .input('Name', sql.NVarChar, request.Name)
      .input('Description', sql.NVarChar, request.Description)
      .input('FolderSource', sql.NVarChar, request.FolderSource)
      .input('CreatedBy', sql.UniqueIdentifier, userInfo.Id)
      .query(`
        INSERT INTO Categories
        (
          Id, ParentId, Name, Description, FolderSource,
          CreatedBy, CreatedDate,
          ModifiedBy, ModifiedDate,
          IsDeleted
        )
        VALUES
        (
          @Id, @ParentId, @Name, @Description, @FolderSource,
          @CreatedBy, SYSUTCDATETIME(),
          @CreatedBy, SYSUTCDATETIME(),
          0
        )
      `);

    /* =====================================================
       5. CategoryCompanyLocation
    ===================================================== */
    const categoryCompanyLocations = [];
    for (const loc of request.CategoryCompanyLocations || []) {
      await transaction.request()
        .input('CategoryId', sql.UniqueIdentifier, newCategoryId)
        .input('CompanyId', sql.Int, loc.CompanyID)
        .input('ClientId', sql.NVarChar, loc.ClientId)
        .query(`
          INSERT INTO CategoryCompanyLocation
          (CategoryId, CompanyID, ClientId)
          VALUES (@CategoryId, @CompanyId, @ClientId)
        `);
      
      // Build response object
      categoryCompanyLocations.push({
        id: 0,
        categoryId: newCategoryId,
        companyID: loc.CompanyID,
        clientId: loc.ClientId,
        companyName: null,
        locationName: null,
        totalSpace: 0,
        categoryName: null,
        userCount: 0,
        isFolderIndexing: false,
        statusCode: 200,
        messages: null
      });
    }

    /* =====================================================
       6. Folder Config
    ===================================================== */
    await transaction.request()
      .input('Id', sql.UniqueIdentifier, uuidv4())
      .input('FolderId', sql.UniqueIdentifier, newCategoryId)
      .input('IsEncryption', sql.Bit, request.IsEncryption ?? false)
      .input('IsEnableFolderPath', sql.Bit, request.IsEnableFolderPath ?? false)
      .input('FolderPath', sql.NVarChar, folderPath)
      .input('IsRoot', sql.Bit, request.ShowFolderRoot ?? false)
      .input('CompanyId', sql.Int, request.CompanyId)
      .input('ClientId', sql.NVarChar, request.ClientId)
      .input('UserId', sql.UniqueIdentifier, userInfo.Id)
      .query(`
        INSERT INTO FolderConfig
        (
          Id, FolderId, IsEncryption, IsEnableFolderPath, FolderPath,
          IsUpdateOldDocumentPath, IsRoot,
          CreatedDate, CreatedBy, ClientId, CompanyId,
          IsDeleted, ModifiedBy, ModifiedDate
        )
        VALUES
        (
          @Id, @FolderId, @IsEncryption, @IsEnableFolderPath, @FolderPath,
          0, @IsRoot,
          SYSUTCDATETIME(), @UserId, @ClientId, @CompanyId,
          0, @UserId, SYSUTCDATETIME()
        )
      `);

    /* =====================================================
       7. Audit Body
    ===================================================== */
    let auditBody = 'Encryption disabled without physical folder path.';
    if (request.IsEncryption && request.IsEnableFolderPath) {
      auditBody = `Encryption enabled with physical path enabled. Folder Path: ${folderPath}`;
    } else if (request.IsEncryption) {
      auditBody = 'Encryption enabled without physical folder path.';
    } else if (request.IsEnableFolderPath) {
      auditBody = `Encryption disabled with physical path enabled. Folder Path: ${folderPath}`;
    }

    /* =====================================================
       8. Role Permission Inheritance
    ===================================================== */
    const roleInheritanceResult = await transaction.request()
      .input('ParentId', sql.UniqueIdentifier, request.ParentId)
      .input('FolderId', sql.UniqueIdentifier, newCategoryId)
      .input('CreatedBy', sql.UniqueIdentifier, userInfo.Id)
      .query(`
        INSERT INTO RoleFolderPermission
        (
          Id, RoleId, FolderId,
          IsAllowShare, IsAllowDocumentUpload,
          AllowDocumentUploadWithSubfolder, ShareAllDocumentWithSubfolder,
          isAllowSubFOlderCreate, isShareSubFolder, isTimeBound,
          PeriodStartDate, PeriodEndDate,
          CompanyId, ClientId,
          CreatedBy, CreatedDate, IsDeleted, ModifiedDate, ModifiedBy
        )
        SELECT
          NEWID(), RoleId, @FolderId,
          1, 1, 1, 1, 1, 1, isTimeBound,
          PeriodStartDate, PeriodEndDate,
          CompanyId, ClientId,
          @CreatedBy, SYSUTCDATETIME(), 0, SYSUTCDATETIME(), @CreatedBy
        FROM RoleFolderPermission
        WHERE FolderId = @ParentId AND ISNULL(IsDeleted, 0) = 0
      `);

    try {
      const affected = Array.isArray(roleInheritanceResult?.rowsAffected) ? roleInheritanceResult.rowsAffected[0] : null;
      // console.log('Role permission inheritance rows affected:', affected);
    } catch (_) { }

    /* =====================================================
       9. User Permission Inheritance
    ===================================================== */
    const userInheritanceResult = await transaction.request()
      .input('ParentId', sql.UniqueIdentifier, request.ParentId)
      .input('FolderId', sql.UniqueIdentifier, newCategoryId)
      .input('CreatedBy', sql.UniqueIdentifier, userInfo.Id)
      .query(`
        INSERT INTO UserFolderPermission
        (
          Id, UserId, FolderId,
          IsAllowShare, isAllowSubFOlderCreate,
          AllowDocumentUploadWithSubfolder, ShareAllDocumentWithSubfolder,
          isTimeBound, IsAllowDocumentUpload, isShareSubFolder,
          CreatedBy, CreatedDate,
          CompanyId, ClientId, IsDeleted, ModifiedDate, ModifiedBy
        )
        SELECT
          NEWID(), UserId, @FolderId,
          IsAllowShare, isAllowSubFOlderCreate,
          AllowDocumentUploadWithSubfolder, ShareAllDocumentWithSubfolder,
          isTimeBound, IsAllowDocumentUpload, isShareSubFolder,
          @CreatedBy, SYSUTCDATETIME(),
          CompanyId, ClientId, 0, SYSUTCDATETIME(), @CreatedBy
        FROM UserFolderPermission
        WHERE FolderId = @ParentId AND ISNULL(IsDeleted, 0) = 0
      `);

    try {
      const affected = Array.isArray(userInheritanceResult?.rowsAffected) ? userInheritanceResult.rowsAffected[0] : null;
      // console.log('User permission inheritance rows affected:', affected);
    } catch (_) { }

    /* =====================================================
       10. Creator Permission
    ===================================================== */
    await transaction.request()
      .input('UserId', sql.UniqueIdentifier, userInfo.Id)
      .input('FolderId', sql.UniqueIdentifier, newCategoryId)
      .input('CompanyId', sql.Int, request.CompanyId)
      .input('ClientId', sql.NVarChar, request.ClientId)
      .query(`
        INSERT INTO UserFolderPermission
        (
          Id, UserId, FolderId,
          IsAllowShare, isAllowSubFOlderCreate,
          AllowDocumentUploadWithSubfolder, ShareAllDocumentWithSubfolder,
          isTimeBound, IsAllowDocumentUpload, isShareSubFolder,
          CreatedBy, CreatedDate,
          CompanyId, ClientId, IsDeleted, ModifiedDate, ModifiedBy
        )
        VALUES
        (
          NEWID(), @UserId, @FolderId,
          1, 1, 1, 1, 0, 1, 1,
          @UserId, SYSUTCDATETIME(),
          @CompanyId, @ClientId, 0, SYSUTCDATETIME(), @UserId
        )
      `);

    /* =====================================================
       11. Audit Trail
    ===================================================== */
    const operationName = 'Create';
    const folderType = request.level === 1 ? 'Root' : 'SubFolder';
    const categoryType = request.CategoryType || 'Organization Folder';
    const auditType = request.isMobile ? 'Mobile' : 'Web';
    
    await transaction.request()
      .input('Id', sql.UniqueIdentifier, uuidv4())
      .input('CategoryId', sql.UniqueIdentifier, newCategoryId)
      .input('OperationName', sql.NVarChar, operationName)
      .input('CategoryName', sql.NVarChar, request.Name)
      .input('CreatedBy', sql.UniqueIdentifier, userInfo.Id)
      .input('ClientId', sql.NVarChar, request.ClientId)
      .input('CompanyId', sql.Int, request.CompanyId)
      .input('FolderType', sql.NVarChar, folderType)
      .input('CategoryType', sql.NVarChar, categoryType)
      .input('Type', sql.NVarChar, auditType)
      .input('Body', sql.NVarChar, auditBody)
      .query(`
        INSERT INTO FolderAuditTrails
        (
          Id, CategoryId, OperationName, CategoryName,
          CreatedBy, ClientId, CompanyId,
          FolderType, CategoryType, Type,
          Body, CreatedDate, IsDeleted, ModifiedDate, ModifiedBy,ActionName
        )
        VALUES
        (
          @Id, @CategoryId, 1, @CategoryName,
          @CreatedBy, @ClientId, @CompanyId,
          @FolderType, @CategoryType, @Type,
          @Body, SYSUTCDATETIME(), 0, SYSUTCDATETIME(), @CreatedBy ,'Create'
        )
      `);

    await transaction.commit();

    const response = {
      id: newCategoryId,
      name: request.Name,
      description: request.Description,
      parentId: request.ParentId,
      folderPath: request.FolderPath,
      parents: [],
      documentList: [],
      role: false,
      createdBy: userInfo.Id,
      createdBy_Name: null,
      createdDate: createdDate,
      children: null,
      categoryCompanyLocations: categoryCompanyLocations,
      isFolderShared: false,
      isFolderDocumentNumbering: false,
      permission: false,
      pinned: false,
      position: null,
      userFolderPermissions: [],
      folderSource: request.FolderSource,
      companyId: request.CompanyId,
      isFolderIndexing: false,
      folderPosition: null,
      statusCode: 200,
      messages: ['Category created successfully.']
    };
    
    if (folderError && request.IsEnableFolderPath) {

      response.messages.push(`Warning: ${folderError}`);
    }

    return response;

  } catch (err) {

    if (createdFolderPath && fs.existsSync(createdFolderPath)) {
      try {
        fs.rmdirSync(createdFolderPath, { recursive: true });
      } catch (cleanupErr) {
        console.error('Failed to clean up folder:', cleanupErr);
      }
    }
    

    try {
      if (transaction._aborted === false) {
        await transaction.rollback();
      }
    } catch (rollbackErr) {
      console.error('Transaction rollback error:', rollbackErr);
    }
    
    console.error('addCategory error:', err);
 
    return {
      id: null,
      name: request.Name,
      description: request.Description,
      parentId: request.ParentId,
      folderPath: request.FolderPath,
      parents: [],
      documentList: [],
      role: false,
      createdBy: userInfo.Id,
      createdBy_Name: null,
      createdDate: null,
      children: null,
      categoryCompanyLocations: [],
      isFolderShared: false,
      isFolderDocumentNumbering: false,
      permission: false,
      pinned: false,
      position: null,
      userFolderPermissions: [],
      folderSource: request.FolderSource,
      companyId: request.CompanyId,
      isFolderIndexing: false,
      folderPosition: null,
      statusCode: 500,
      messages: [`Failed to create folder: ${err.message || 'Unknown error'}`]
    };
  }
}

module.exports = { getFolderByNameAndParent, 
  fetchExistingFolderId, 
  findFolderByNameAndParent , addCategory };