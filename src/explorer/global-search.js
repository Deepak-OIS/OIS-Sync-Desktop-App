document.addEventListener('DOMContentLoaded', () => {
    const globalSearchInput = document.getElementById('globalSearch');
    const globalSearchBtn = document.getElementById('globalSearchBtn');
    const searchOptions = document.getElementById('searchOptions');
    const searchChips = document.getElementById('searchChips');
    const searchResults = document.getElementById('searchResults');
    if (!globalSearchInput || !globalSearchBtn || !searchOptions) return;

    // Initialize search options
    const searchByNameEl = document.getElementById('searchByName');
    const searchByContentEl = document.getElementById('searchByContent');
    const searchByNumberEl = document.getElementById('searchByNumber');
    const searchByTagsEl = document.getElementById('searchByTags');
    const searchByTypeEl = document.getElementById('searchByType');
    const dateRangeIcon = document.getElementById('dateRangeIcon'); // CHANGED FROM dateRangeBtn
    const searchOptionEls = document.querySelectorAll('.search-option');

    // Store active filters
    let activeFilters = {
        name: null,
        content: null,
        number: null,
        tags: null,
        type: null,
        dateRange: null
    };
    
    // Create date range modal
    const dateRangeModal = document.createElement('div');
    dateRangeModal.className = 'date-range-modal';
    dateRangeModal.innerHTML = `
        <div class="date-range-content">
            <h3 class="date-range-title">Select Date Range</h3>
            <div class="date-range-inputs">
                <div class="date-input-group">
                    <label for="startDate">Start Date</label>
                    <div class="date-input-with-picker">
                        <input type="text" id="startDate" inputmode="numeric" placeholder="DD/MM/YYYY" maxlength="10" autocomplete="off">
                        <button type="button" class="date-picker-btn" id="startDatePickerBtn" aria-label="Pick start date">📅</button>
                        <input type="date" id="startDatePicker" class="date-native-picker" tabindex="-1" aria-hidden="true">
                    </div>
                    <div class="date-validation-error" id="startDateError"></div>
                </div>
                <div class="date-input-group">
                    <label for="endDate">End Date</label>
                    <div class="date-input-with-picker">
                        <input type="text" id="endDate" inputmode="numeric" placeholder="DD/MM/YYYY" maxlength="10" autocomplete="off">
                        <button type="button" class="date-picker-btn" id="endDatePickerBtn" aria-label="Pick end date">📅</button>
                        <input type="date" id="endDatePicker" class="date-native-picker" tabindex="-1" aria-hidden="true">
                    </div>
                    <div class="date-validation-error" id="endDateError"></div>
                </div>
            </div>
            <div class="date-range-actions">
                <button id="applyDateRange" class="date-range-apply">Apply</button>
                <button id="cancelDateRange" class="date-range-cancel">Cancel</button>
            </div>
        </div>
    `;
    document.body.appendChild(dateRangeModal);

    function formatDateObjToYYYYMMDD(dateObj) {
        if (!dateObj || !(dateObj instanceof Date) || Number.isNaN(dateObj.getTime())) return '';
        const year = dateObj.getFullYear();
        const month = String(dateObj.getMonth() + 1).padStart(2, '0');
        const day = String(dateObj.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    }

    function formatDateObjToDDMMYYYY(dateObj) {
        if (!dateObj || !(dateObj instanceof Date) || Number.isNaN(dateObj.getTime())) return '';
        const day = String(dateObj.getDate()).padStart(2, '0');
        const month = String(dateObj.getMonth() + 1).padStart(2, '0');
        const year = dateObj.getFullYear();
        return `${day}/${month}/${year}`;
    }

    function parseDDMMYYYYToDate(value) {
        if (!value) return null;
        const trimmed = String(value).trim();
        const match = trimmed.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
        if (!match) return null;

        const day = Number(match[1]);
        const month = Number(match[2]);
        const year = Number(match[3]);
        if (!day || !month || !year) return null;

        const dateObj = new Date(year, month - 1, day);
        dateObj.setHours(0, 0, 0, 0);

        if (
            dateObj.getFullYear() !== year ||
            dateObj.getMonth() !== month - 1 ||
            dateObj.getDate() !== day
        ) {
            return null;
        }

        return dateObj;
    }

    function normalizeDateTextInput(value) {
        if (!value) return '';

        const raw = String(value).trim();

        // If user pastes an ISO date (yyyy-mm-dd), convert to dd/mm/yyyy.
        if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
            const [yyyy, mm, dd] = raw.split('-');
            return `${dd}/${mm}/${yyyy}`;
        }

        // Keep only digits and auto-insert slashes to build DD/MM/YYYY.
        const digits = raw.replace(/\D/g, '').slice(0, 8);
        if (digits.length <= 2) return digits;
        if (digits.length <= 4) return `${digits.slice(0, 2)}/${digits.slice(2)}`;
        return `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`;
    }

    function openNativeDatePicker(pickerInput) {
        if (!pickerInput) return;
        try {
            if (typeof pickerInput.showPicker === 'function') {
                pickerInput.showPicker();
                return;
            }
        } catch (_) {
            // ignore
        }
        try {
            pickerInput.focus();
            pickerInput.click();
        } catch (_) {
            // ignore
        }
    }

    // Function to update date range icon state
    function updateDateRangeIconState() {
        if (activeFilters.dateRange) {
            dateRangeIcon.classList.add('active');
        } else {
            dateRangeIcon.classList.remove('active');
        }
    }

    // Open date range modal
    dateRangeIcon.addEventListener('click', (e) => {
        e.stopPropagation(); // Prevent closing search options
        
        const modal = document.querySelector('.date-range-modal');
        const startDateInput = document.getElementById('startDate');
        const endDateInput = document.getElementById('endDate');
        const startDatePicker = document.getElementById('startDatePicker');
        const endDatePicker = document.getElementById('endDatePicker');
        
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const todayISO = formatDateObjToYYYYMMDD(today);
        if (startDatePicker) startDatePicker.max = todayISO;
        if (endDatePicker) endDatePicker.max = todayISO;
        
        if (activeFilters.dateRange) {
            const { startDate, endDate } = activeFilters.dateRange;
            startDateInput.value = normalizeDateTextInput(startDate);
            endDateInput.value = normalizeDateTextInput(endDate);

            if (startDatePicker) startDatePicker.value = formatDateToYYYYMMDD(startDate);
            if (endDatePicker) endDatePicker.value = formatDateToYYYYMMDD(endDate);
        } else {
            const oneWeekAgo = new Date();
            oneWeekAgo.setDate(today.getDate() - 7);
            oneWeekAgo.setHours(0, 0, 0, 0);

            startDateInput.value = formatDateObjToDDMMYYYY(oneWeekAgo);
            endDateInput.value = formatDateObjToDDMMYYYY(today);

            if (startDatePicker) startDatePicker.value = formatDateObjToYYYYMMDD(oneWeekAgo);
            if (endDatePicker) endDatePicker.value = todayISO;
        }
        
        // Set constraints
        updateEndDateConstraints();
        
        // Clear any validation errors
        document.querySelectorAll('.date-input-group').forEach(group => {
            group.classList.remove('invalid');
        });
        
        modal.classList.add('active');
        
        // Focus on start date input
        setTimeout(() => startDateInput.focus(), 100);
    });

    // Picker button handlers
    document.getElementById('startDatePickerBtn')?.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();

        const startText = document.getElementById('startDate');
        const startPicker = document.getElementById('startDatePicker');
        const startObj = parseDDMMYYYYToDate(startText?.value);
        if (startPicker) startPicker.value = startObj ? formatDateObjToYYYYMMDD(startObj) : '';
        openNativeDatePicker(startPicker);
    });

    document.getElementById('endDatePickerBtn')?.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();

        const endText = document.getElementById('endDate');
        const endPicker = document.getElementById('endDatePicker');
        const endObj = parseDDMMYYYYToDate(endText?.value);
        if (endPicker) endPicker.value = endObj ? formatDateObjToYYYYMMDD(endObj) : '';
        openNativeDatePicker(endPicker);
    });

    // Sync native picker -> text field
    document.getElementById('startDatePicker')?.addEventListener('change', function() {
        const startText = document.getElementById('startDate');
        if (this.value && startText) {
            startText.value = normalizeDateTextInput(this.value);
        }
        updateEndDateConstraints();
        validateDateRange();
    });

    document.getElementById('endDatePicker')?.addEventListener('change', function() {
        const endText = document.getElementById('endDate');
        if (this.value && endText) {
            endText.value = normalizeDateTextInput(this.value);
        }
        validateDateRange();
    });

    // Date input event listeners
    document.getElementById('startDate').addEventListener('input', function() {
        const normalized = normalizeDateTextInput(this.value);
        if (this.value !== normalized) this.value = normalized;
        updateEndDateConstraints();
    });
    document.getElementById('startDate').addEventListener('blur', function() {
        validateDateRange();
    });

    document.getElementById('endDate').addEventListener('input', function() {
        const normalized = normalizeDateTextInput(this.value);
        if (this.value !== normalized) this.value = normalized;
    });
    document.getElementById('endDate').addEventListener('blur', function() {
        validateDateRange();
    });

    // Apply date range
    document.getElementById('applyDateRange').addEventListener('click', () => {
        if (!validateDateRange()) {
            return; // Don't apply if validation fails
        }
        
        const startDateInput = document.getElementById('startDate');
        const endDateInput = document.getElementById('endDate');
        
        if (startDateInput.value && endDateInput.value) {
            const startDateObj = parseDDMMYYYYToDate(startDateInput.value);
            const endDateObj = parseDDMMYYYYToDate(endDateInput.value);

            activeFilters.dateRange = {
                startDate: formatDateObjToDDMMYYYY(startDateObj),
                endDate: formatDateObjToDDMMYYYY(endDateObj)
            };
            updateFilterChips();
            
            // Update icon state
            updateDateRangeIconState();
            
            // Automatically trigger search with date range
            performSearch();
        } else {
            // Clear date range if empty
            activeFilters.dateRange = null;
            updateFilterChips();
            updateDateRangeIconState();
            performSearch();
        }
        
        document.querySelector('.date-range-modal').classList.remove('active');
    });

    // Cancel date range
    document.getElementById('cancelDateRange').addEventListener('click', () => {
        document.querySelector('.date-range-modal').classList.remove('active');
    });

    dateRangeModal.addEventListener('click', (e) => {
        e.stopPropagation();
    });

    // Also close modal when clicking the ESC key
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && document.querySelector('.date-range-modal.active')) {
            document.querySelector('.date-range-modal').classList.remove('active');
        }
    });

    // Handle search input
    globalSearchInput.addEventListener('input', (e) => {
        const searchTerm = e.target.value.trim();

        if (searchTerm.length > 0) {
            // Update option values with the search term
            searchByNameEl.textContent = searchTerm;
            searchByContentEl.textContent = searchTerm;
            searchByNumberEl.textContent = searchTerm;
            searchByTagsEl.textContent = searchTerm;
            searchByTypeEl.textContent = searchTerm;
            // Show search options
            searchOptions.classList.add('visible');
        } else {
            // Hide search options if input is empty
            searchOptions.classList.remove('visible');
        }
    });

    // Handle click on search options
    searchOptionEls.forEach(option => {
        option.addEventListener('click', async (e) => {
            const searchTerm = globalSearchInput.value.trim();
            const searchType = option.dataset.type;

            if (searchTerm) {
                // Clear the search input
                globalSearchInput.value = '';

                // Add the filter
                addFilter(searchType, searchTerm);

                // Automatically perform search after adding a chip
                try {
                    await performSearch();
                } catch (error) {
                    console.error('Search failed:', error);
                    // Optionally show error to user
                }
            }
        });
    });

    // Update the addFilter function to hide search options after selection
    async function addFilter(type, value) {
        // Update active filters
        activeFilters[type] = value;

        // Update the UI
        updateFilterChips();

        // Hide search options
        searchOptions.classList.remove('visible');

        // Clear the input and focus back on it
        globalSearchInput.value = '';
        globalSearchInput.focus();

        // Return a promise that resolves when the UI is updated
        return Promise.resolve();
    }

    // Remove a filter
    function removeFilter(type) {
        activeFilters[type] = null;
        updateFilterChips();
        searchResults.innerHTML = '';
        searchResults.classList.remove('visible');
        globalSearchInput.focus();

        // Update icon state when removing date range
        if (type === 'dateRange') {
            updateDateRangeIconState();
            performSearch();
        }
    }

    // Update filter chips in the UI
    function updateFilterChips() {
        const searchChips = document.getElementById('searchChips');
        searchChips.innerHTML = '';

        // 1. Show date range chip first if present
        if (activeFilters.dateRange) {
            const chip = createDateRangeChip(activeFilters.dateRange);
            searchChips.appendChild(chip);
        }

        // 2. Then show all other filter chips (except dateRange)
        Object.entries(activeFilters).forEach(([type, value]) => {
            if (type === 'dateRange' || !value) return;
            const chip = createChipElement(type, value);
            searchChips.appendChild(chip);
        });

        // Update search input placeholder as before
        const hasAnyFilter = Object.keys(activeFilters).some(k => activeFilters[k] !== null);
        globalSearchInput.placeholder = hasAnyFilter ? 'Add more filters...' : 'Search...';
    }

    // Create date range chip element with dd/MM/yyyy format
    function createDateRangeChip(dateRange) {
        const chip = document.createElement('div');
        chip.className = 'date-range-chip';
        chip.dataset.type = 'dateRange';
        
        chip.innerHTML = `
            <span class="chip-value">${dateRange.startDate} - ${dateRange.endDate}</span>
            <span class="chip-remove" data-type="dateRange">×</span>
        `;

        const removeBtn = chip.querySelector('.chip-remove');
        removeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            removeFilter('dateRange');
        });

        return chip;
    }

    // Create a chip element
    function createChipElement(type, value) {
        const chip = document.createElement('div');
        chip.className = 'search-chip';
        chip.dataset.type = type;

        // Set chip label based on type
        const labels = {
            name: 'Name',
            content: 'Content',
            number: 'Doc #',
            tags: 'Tags',           // Added for meta tags
            type: 'Document Type'   // Added for document type
        };

        chip.innerHTML = `
      <span class="chip-value">${labels[type]}: ${value}</span>
      <span class="chip-remove" data-type="${type}">×</span>
    `;

        // Add remove functionality
        const removeBtn = chip.querySelector('.chip-remove');
        removeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            removeFilter(type);
        });

        return chip;
    }

    // Handle search button click
    globalSearchBtn.addEventListener('click', (e) => {
        e.preventDefault();
        performSearch();
    });

    // Handle Enter key in search input
    globalSearchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            performSearch();
        } else if (e.key === 'Backspace' && globalSearchInput.value === '') {
            // If backspace is pressed on empty input, remove the last filter
            const activeFilterTypes = Object.entries(activeFilters)
                .filter(([_, value]) => value !== null)
                .map(([type]) => type);

            if (activeFilterTypes.length > 0) {
                const lastFilterType = activeFilterTypes[activeFilterTypes.length - 1];
                removeFilter(lastFilterType);
            }
        }
    });

    // Close search options when clicking outside
    document.addEventListener('click', (e) => {
        if (!e.target.closest('.search-box') &&
            !e.target.closest('.search-options') &&
            !e.target.closest('.search-results')) {
            searchOptions.classList.remove('visible');
            searchResults.classList.remove('visible');
        }
    });

    const SEARCH_TYPE_MAP = {
        'name': 'NAME',
        'content': 'CONTENT',
        'number': 'DOCNUM',
        'tags': 'META',
        'type': 'DOCUMENTTYPE'
    };

    async function performSearch() {
        try {
            const searchQueryParts = [];
            let metaTagsValue = '';

            // Process filters
            Object.entries(activeFilters).forEach(([type, value]) => {
                if (value) {
                    if (type === 'tags') {
                        metaTagsValue = value;
                    } else if (type === 'dateRange') {
                        // Date range is handled separately in CreateDateString
                    } else {
                        searchQueryParts.push(`${SEARCH_TYPE_MAP[type]}-${encodeURIComponent(value)}`);
                    }
                }
            });

            // Check if we have any search criteria
            const hasSearchCriteria = searchQueryParts.length > 0 || 
                                    metaTagsValue || 
                                    activeFilters.dateRange;

            if (!hasSearchCriteria) {
                searchResults.classList.remove('visible');
                return;
            }

            searchResults.innerHTML = `
                <div class="search-loading">
                    <div class="search-loading-spinner" aria-hidden="true"></div>
                    <span>Searching...</span>
                </div>
            `;
            searchResults.classList.add('visible');
            searchResults.classList.add('loading');

            const searchQuery = searchQueryParts.join('&&');
            const clientId = localStorage.getItem('session.clientid') || localStorage.getItem('session.clientId') || '';
            const companyId = localStorage.getItem('session.selectedCompanyId') || localStorage.getItem('session.companyId') || '';
            const coreAppId = localStorage.getItem('session.dmsAppId') || '';
            const token = localStorage.getItem('session.dmsToken');

            if (!token) {
                console.error('No authentication token found');
                return;
            }

            const apiBase = await getApiBase();
            if (!apiBase) {
                console.error('Failed to get API base URL');
                return;
            }

            // Format date range for CreateDateString parameter
            let createDateString = '';
            if (activeFilters.dateRange) {
                const { startDate, endDate } = activeFilters.dateRange;
                createDateString = `${startDate}-${endDate}`;
            }

            const params = new URLSearchParams({
                Fields: '',
                OrderBy: 'CreatedDate desc',
                CreateDateString: createDateString,
                PageSize: 30,
                Skip: 0,
                SearchQuery: searchQuery,
                categoryId: '',
                name: '',
                metaTags: metaTagsValue,
                id: '',
                Phase: 'GlobalSearch',
                documentType: '',
                companyId,
                clientId,
                extension: '',
                coreApplicationId: coreAppId
            });

            const apiUrl = `${apiBase}${apiBase.endsWith('/') ? '' : '/'}DocumentLibraries`;

            const response = await axios.get(apiUrl, {
                params: Object.fromEntries(params),
                headers: {
                    'Authorization': token,
                    'Content-Type': 'application/json'
                }
            });
            displaySearchResults(response.data);
            return response.data;

        } catch (error) {
            if (error.response?.status === 401) {
                localStorage.removeItem('session.dmsToken');
                displaySearchError('Session expired. Please log in again.');
                return;
            }
            searchResults.classList.remove('loading');
            console.error('Search failed:', error);
            displaySearchError('Search failed. Please try again.');
        }
    }

    // Add this new function to display search results
    function displaySearchResults(documents) {
        // Clear previous results and remove loading state
        searchResults.classList.remove('loading');
        searchResults.innerHTML = '';
        // Hide results if no documents or empty array
            if (!documents || documents.length === 0) {
                // Show "no results" message
                searchResults.innerHTML = `
                    <div class="no-results-message">
                        <div class="no-results-icon">🔍</div>
                        <div class="no-results-title">No documents found</div>
                        <div class="no-results-text">Try adjusting your search terms or filters</div>
                        <button class="clear-filters-btn" id="clearAllFilters">Clear all filters</button>
                    </div>
                `;
                
                // Add event listener to clear filters button
                const clearBtn = document.getElementById('clearAllFilters');
                if (clearBtn) {
                    clearBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        clearAllFilters();
                    });
                }
                
                searchResults.classList.add('visible');
                return;
            }
        // Only show results if we have documents
        documents.forEach(doc => {
            const item = document.createElement('div');
            item.className = 'search-result-item';

            const name = document.createElement('span');
            name.className = 'file-name';
            name.textContent = doc.name || 'Untitled Document';
            name.title = doc.name || 'Untitled Document';

            const category = document.createElement('span');
            category.className = 'category-tag';
            category.textContent = doc.categoryName || 'Uncategorized';
            category.title = doc.categoryName || 'Uncategorized';

            item.appendChild(name);
            item.appendChild(category);
            searchResults.appendChild(item);

            item.addEventListener('click', async (e) => {
                e.stopPropagation();
                searchResults.classList.remove('visible');

                try {
                    const docId = doc.id;
                    const docName = doc.name || doc.documentName || '';
                    const folderId = doc.categoryId;
                    
                    if (!folderId) {
                        console.error('No folder ID for document');
                        return;
                    }
                    
                    // Show loading message
                    item.innerHTML = '<span style="color: #2a5298; font-style: italic;">⏳ Navigating...</span>';
                    
                    // STEP 1: Get folder data
                    let folderData = null;
                    
                    // Try to get from global tree data
                    if (window.folderTreeData) {
                        folderData = findFolderByIdInTree(folderId, window.folderTreeData);
                    }
                    
                    // If not found, use minimal data
                    if (!folderData) {
                        console.warn('Using minimal folder data for:', folderId);
                        folderData = {
                            id: folderId,
                            name: doc.categoryName || 'Unknown Folder',
                            categoryName: doc.categoryName || 'Unknown Folder'
                        };
                    }
                    // STEP 2: Expand folder in tree
                    if (typeof window.expandAndSelectFolder === 'function') {
                        await window.expandAndSelectFolder(folderId);
                    }
                    
                    // STEP 3: Navigate to document
                    if (window.findAndHighlightDocument) {
                        await window.findAndHighlightDocument(docId, docName, folderData);
                    } else if (typeof window.showFolderDocuments === 'function') {
                        await window.showFolderDocuments(folderData, 1);
                    }
                    
                } catch (error) {
                    console.error('Error navigating to document:', error);
                    item.innerHTML = `<span class="file-name">${doc.name || 'Untitled Document'}</span>
                                    <span class="category-tag">${doc.categoryName || 'Uncategorized'}</span>`;
                }
            });
        });

        // Show the results
        searchResults.classList.add('visible');
    }

    // Function to display search error messages
    function displaySearchError(message) {
        searchResults.classList.remove('loading');
        searchResults.innerHTML = `
            <div class="search-error-message">
                <div class="search-error-icon">⚠️</div>
                <div class="search-error-title">Search Error</div>
                <div class="search-error-text">${message}</div>
                <button class="retry-search-btn" id="retrySearchBtn">Try Again</button>
            </div>
        `;

        // Add event listener to retry button
        const retryBtn = document.getElementById('retrySearchBtn');
        if (retryBtn) {
            retryBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                performSearch();
            });
        }

        searchResults.classList.add('visible');
    }

    // Helper function to find folder in tree
        function findFolderByIdInTree(folderId, folders) {
            function search(folderArray) {
                if (!Array.isArray(folderArray)) return null;
                
                for (const folder of folderArray) {
                    if (folder.id === folderId) {
                        return folder;
                    }
                    if (folder.children && folder.children.length > 0) {
                        const found = search(folder.children);
                        if (found) return found;
                    }
                }
                return null;
            }
            
            return search(folders);
        }
    function clearAllFilters() {
        // Reset all active filters
        activeFilters = {
            name: null,
            content: null,
            number: null,
            tags: null,
            type: null,
            dateRange: null
        };
        
        // Update UI
        updateFilterChips();
        updateDateRangeIconState();
        
        // Clear search results
        searchResults.innerHTML = '';
        searchResults.classList.remove('visible');
        
        // Reset search input
        globalSearchInput.value = '';
        globalSearchInput.placeholder = 'Search...';
        
        // Hide search options
        searchOptions.classList.remove('visible');
    }
    // Add this function to update search option texts
    function updateSearchOptionTexts(searchTerm) {
        // Update all search option texts with the current search term
        document.querySelectorAll('.search-option .option-value').forEach(option => {
            option.textContent = searchTerm;
        });
    }
    
    // Close results when clicking outside
    document.addEventListener('click', (e) => {
        if (!e.target.closest('.search-box') && !e.target.closest('.search-results')) {
            searchResults.classList.remove('visible');
            searchOptions.classList.remove('visible');
        }
    });
    
    // Update the search input event to handle showing/hiding options and results
    globalSearchInput.addEventListener('input', (e) => {
        const searchTerm = e.target.value.trim();

        // If there's text, show options and hide results
        if (searchTerm.length > 0) {
            searchOptions.classList.add('visible');
            searchResults.classList.remove('visible');
            // Update search option texts
            updateSearchOptionTexts(searchTerm);
        } else {
            // If input is empty, hide both options and results
            searchOptions.classList.remove('visible');
            searchResults.classList.remove('visible');
        }
    });
    
    // Add click handler for search options to hide after selection
    document.querySelectorAll('.search-option').forEach(option => {
        option.addEventListener('click', () => {
            // The option click handler will be called, and then the input will be hidden by the addFilter function
            searchOptions.classList.remove('visible');
        });
    });
    
    async function getApiBase() {
        if (window.DMS_BASE) return window.DMS_BASE;

        console.warn('DMS_BASE not found in window, trying from config');
        try {
            const config = require(path.join(__dirname, '../config/apiBase'));
            return config.getDmsBase();
        } catch (error) {
            console.error('Failed to load API base from config:', error);
            return null;
        }
    }

    // Format date to dd/MM/yyyy
    function formatDateToDDMMYYYY(dateString) {
        if (!dateString) return '';

        const date = new Date(dateString);
        const day = String(date.getDate()).padStart(2, '0');
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const year = date.getFullYear();

        return `${day}/${month}/${year}`;
    }
    
    // Format date from dd/MM/yyyy to yyyy-MM-dd (for input fields)
    function formatDateToYYYYMMDD(dateString) {
        if (!dateString) return '';

        const parts = dateString.split('/');
        if (parts.length === 3) {
            return `${parts[2]}-${parts[1]}-${parts[0]}`;
        }
        return dateString;
    }

    // Set max date to today for start date input
    function setMaxDateForStartDate() {
        const today = new Date();
        const todayFormatted = today.toISOString().split('T')[0];
        const startDateInput = document.getElementById('startDate');

        if (startDateInput) {
            startDateInput.max = todayFormatted;

            // If start date is in the future, reset it to today
            if (startDateInput.value && startDateInput.value > todayFormatted) {
                startDateInput.value = todayFormatted;
                validateDateRange();
            }
        }
    }

    function updateEndDateConstraints() {
        const startDateInput = document.getElementById('startDate');
        const endDateInput = document.getElementById('endDate');
        const endDatePicker = document.getElementById('endDatePicker');

        const startDateObj = parseDDMMYYYYToDate(startDateInput.value);
        if (endDateInput) endDateInput.disabled = false;
        if (endDatePicker) {
            if (startDateObj) {
                endDatePicker.min = formatDateObjToYYYYMMDD(startDateObj);
            } else {
                endDatePicker.min = '';
            }
        }
    }

    // Validate date range
    function validateDateRange() {
        const startDateInput = document.getElementById('startDate');
        const endDateInput = document.getElementById('endDate');
        const startDateGroup = startDateInput.closest('.date-input-group');
        const endDateGroup = endDateInput.closest('.date-input-group');
        const startDateError = document.getElementById('startDateError');
        const endDateError = document.getElementById('endDateError');

        let isValid = true;

        // Clear previous errors
        startDateGroup.classList.remove('invalid');
        endDateGroup.classList.remove('invalid');
        startDateError.textContent = '';
        endDateError.textContent = '';

        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const startVal = (startDateInput.value || '').trim();
        const endVal = (endDateInput.value || '').trim();
        const startDateObj = startVal ? parseDDMMYYYYToDate(startVal) : null;
        const endDateObj = endVal ? parseDDMMYYYYToDate(endVal) : null;

        // Validate start date
        if (startVal && !startDateObj) {
            startDateError.textContent = 'Enter a valid start date (DD/MM/YYYY)';
            startDateGroup.classList.add('invalid');
            isValid = false;
        }

        // Validate end date
        if (endVal && !endDateObj) {
            endDateError.textContent = 'Enter a valid end date (DD/MM/YYYY)';
            endDateGroup.classList.add('invalid');
            isValid = false;
        }

        // If only one of the two dates is provided, treat as invalid for this filter.
        if ((startVal && !endVal) || (!startVal && endVal)) {
            if (startVal && !endVal) {
                endDateError.textContent = 'End date is required';
                endDateGroup.classList.add('invalid');
            }
            if (!startVal && endVal) {
                startDateError.textContent = 'Start date is required';
                startDateGroup.classList.add('invalid');
            }
            isValid = false;
        }

        if (!startDateObj || !endDateObj) {
            return isValid;
        }

        if (startDateObj > today) {
            startDateError.textContent = 'Start date cannot be in the future';
            startDateGroup.classList.add('invalid');
            isValid = false;
        }

        if (endDateObj > today) {
            endDateError.textContent = 'End date cannot be in the future';
            endDateGroup.classList.add('invalid');
            isValid = false;
        }

        if (endDateObj < startDateObj) {
            endDateError.textContent = 'End date cannot be before start date';
            endDateGroup.classList.add('invalid');
            isValid = false;
        }

        return isValid;
    }
});