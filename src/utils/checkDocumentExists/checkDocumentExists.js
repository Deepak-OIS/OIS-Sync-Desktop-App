const { sql, poolPromise } = require('../../../env/db');

// Simplified version that just checks if document exists
async function checkDocumentExists(documentName, categoryId, clientId, companyId) {
  try {
    const pool = await poolPromise;
    
    const result = await pool.request()
      .input('Name', sql.NVarChar, documentName)
      .input('CategoryId', sql.UniqueIdentifier, categoryId)
      .input('ClientId', sql.NVarChar, clientId)
      .input('CompanyId', sql.Int, companyId)
      .query(`
        SELECT TOP 1 Id, Name, Url, CategoryId, CreatedBy, CreatedDate, DocumentSize
        FROM Documents 
        WHERE Name = @Name 
          AND CategoryId = @CategoryId 
          AND ClientId = @ClientId
          AND CompanyId = @CompanyId
          AND IsDeleted = 0
      `);
    // Log the full result for debugging
    if (Array.isArray(result.recordset) && result.recordset.length > 0) {
      const document = result.recordset[0];
      if (document && document.Id) {
        return {
          exists: true,
          id: document.Id,
          name: document.Name,
          url: document.Url,
          categoryId: document.CategoryId,
          createdBy: document.CreatedBy,
          createdDate: document.CreatedDate,
          documentSize: document.DocumentSize
        };
      }
    }
    return {
      exists: false,
      id: null
    };
    
  } catch (error) {
    return {
      exists: false,
      id: null,
      error: error.message
    };
  }
}

// Function to check if document exists with more detailed criteria
async function checkDocumentExistsDetailed(documentName, categoryId, clientId, companyId, url = null) {
  try {
    const pool = await poolPromise;
    
    // Build the query dynamically based on provided parameters
    let query = `
      SELECT TOP 1 Id, Name, Url, CategoryId, CreatedBy, CreatedDate, DocumentSize, FilePath
      FROM Documents 
      WHERE IsDeleted = 0
    `;
    
    const request = pool.request();
    
    // Always check name and category
    query += ` AND Name = @Name`;
    request.input('Name', sql.NVarChar, documentName);
    
    query += ` AND CategoryId = @CategoryId`;
    request.input('CategoryId', sql.UniqueIdentifier, categoryId);
    
    // Optional: check clientId if provided
    if (clientId) {
      query += ` AND ClientId = @ClientId`;
      request.input('ClientId', sql.NVarChar, clientId);
    }
    
    // Optional: check companyId if provided
    if (companyId) {
      query += ` AND CompanyId = @CompanyId`;
      request.input('CompanyId', sql.Int, companyId);
    }
    
    // Optional: check URL if provided (for more specific matching)
    if (url) {
      query += ` AND Url = @Url`;
      request.input('Url', sql.NVarChar, url);
    }
    
    query += ` ORDER BY CreatedDate DESC`;
    
    const result = await request.query(query);

    if (result.recordset.length > 0) {
      const document = result.recordset[0];
      return {
        exists: true,
        id: document.Id,
        name: document.Name,
        url: document.Url,
        categoryId: document.CategoryId,
        createdBy: document.CreatedBy,
        createdDate: document.CreatedDate,
        documentSize: document.DocumentSize,
        filePath: document.FilePath
      };
    }
    return {
      exists: false,
      id: null
    };
  } catch (error) {
    return {
      exists: false,
      id: null,
      error: error.message
    };
  }
}

// Function to check multiple documents at once (for batch operations)
async function checkMultipleDocumentsExist(documentInfos) {
  try {
    if (!Array.isArray(documentInfos) || documentInfos.length === 0) {
      return [];
    }
    const pool = await poolPromise;
    const results = [];
    
    // For each document, check individually
    for (const docInfo of documentInfos) {
      const { documentName, categoryId, clientId, companyId, url } = docInfo;
      
      const existsResult = await checkDocumentExistsDetailed(
        documentName, 
        categoryId, 
        clientId, 
        companyId, 
        url
      );
      
      results.push({
        documentName,
        categoryId,
        exists: existsResult.exists,
        existingId: existsResult.id,
        url: existsResult.url,
        filePath: existsResult.filePath
      });
    }
    
    const existingCount = results.filter(r => r.exists).length;
    return results;
  } catch (error) {
    console.error('❌ Error checking multiple documents:', error);
    return [];
  }
}

// Function to get document by ID
async function getDocumentById(documentId) {
  try {
    const pool = await poolPromise;
    
    const result = await pool.request()
      .input('Id', sql.UniqueIdentifier, documentId)
      .query(`
        SELECT 
          Id, Name, Url, CategoryId, Description,
          DocumentType, DocType, DocumentSize, IsEncryption,
          CloudSlug, CloudId, FilePath, DocumentNumber,
          ClientId, CompanyId, CreatedBy, CreatedDate,
          ModifiedBy, ModifiedDate, IsDeleted, Purge,
          Classificationtype
        FROM Documents 
        WHERE Id = @Id AND IsDeleted = 0
      `);

    if (result.recordset.length > 0) {
      const document = result.recordset[0];
      return {
        success: true,
        document: document
      };
    }
    return {
      success: false,
      document: null,
      message: 'Document not found'
    };
  } catch (error) {
    console.error('❌ Error getting document by ID:', error);
    return {
      success: false,
      document: null,
      message: error.message
    };
  }
}

// Function to get all documents in a category
async function getDocumentsByCategory(categoryId, clientId = null, companyId = null) {
  try {
    const pool = await poolPromise;
    
    let query = `
      SELECT 
        Id, Name, Url, CategoryId, Description,
        DocumentSize, IsEncryption, CloudSlug,
        CreatedBy, CreatedDate
      FROM Documents 
      WHERE CategoryId = @CategoryId AND IsDeleted = 0
    `;
    
    const request = pool.request()
      .input('CategoryId', sql.UniqueIdentifier, categoryId);
    
    if (clientId) {
      query += ` AND ClientId = @ClientId`;
      request.input('ClientId', sql.NVarChar, clientId);
    }
    
    if (companyId) {
      query += ` AND CompanyId = @CompanyId`;
      request.input('CompanyId', sql.Int, companyId);
    }
    
    query += ` ORDER BY CreatedDate DESC`;
    
    const result = await request.query(query);
    return {
      success: true,
      documents: result.recordset,
      count: result.recordset.length
    };
  } catch (error) {
    return {
      success: false,
      documents: [],
      count: 0,
      message: error.message
    };
  }
}

module.exports = { 
  checkDocumentExists, 
  checkDocumentExistsDetailed,
  checkMultipleDocumentsExist,
  getDocumentById,
  getDocumentsByCategory 
};