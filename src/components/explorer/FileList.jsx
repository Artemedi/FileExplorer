import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import { getFileType } from '../../utils/formatters';
import {
    MODIFIED_DATE_PARTS,
    parseModifiedDateParts,
    toggleModifiedDatePart,
    getModifiedBadgeLabel,
    groupFileItems,
} from '../../utils/fileGrouping';
import { getFileName, joinPath, normalizePath } from '../../utils/pathUtils';
import { isArchivePath, parseArchivePath } from '../../utils/archivePaths';
import { matchesFilterPattern } from '../../utils/wildcardFilter';
import { useFileSystem } from '../../providers/FileSystemProvider';
import { useHistory } from '../../providers/HistoryProvider';
import { useContextMenu } from '../../providers/ContextMenuProvider';
import { useSettings } from '../../providers/SettingsProvider';
import { useOperations } from '../../providers/OperationsProvider';
import { useTranslation } from '../../i18n';
import { showError, showSuccess } from '../../utils/NotificationSystem';
import { isOperationCancelledError } from '../../utils/fileLockUtils';
import { invoke } from '@tauri-apps/api/core';
import FileItem from './FileItem';
import EmptyState from './EmptyState';
import './fileList.css';

const mapSettingSortKey = (sortBy) => {
    switch ((sortBy || '').toLowerCase()) {
        case 'size':
            return 'size_in_bytes';
        case 'modified':
        case 'date':
            return 'last_modified';
        case 'type':
            return 'type';
        case 'name':
        default:
            return 'name';
    }
};

const mapSettingSortDirection = (sortDir) => (sortDir === 'Descending' ? 'desc' : 'asc');

const isInPlaceListingHydration = (prevData, nextData) => {
    if (!prevData || !nextData) return false;
    const prevDirs = prevData.directories || [];
    const nextDirs = nextData.directories || [];
    const prevFiles = prevData.files || [];
    const nextFiles = nextData.files || [];
    if (prevDirs.length !== nextDirs.length || prevFiles.length !== nextFiles.length) {
        return false;
    }
    if (prevDirs.length === 0 && prevFiles.length === 0) {
        return false;
    }
    for (let i = 0; i < prevDirs.length; i++) {
        if (prevDirs[i]?.path !== nextDirs[i]?.path) return false;
    }
    for (let i = 0; i < prevFiles.length; i++) {
        if (prevFiles[i]?.path !== nextFiles[i]?.path) return false;
    }
    return true;
};

const VIRTUALIZATION_THRESHOLD = 120;
const DETAILS_ROW_HEIGHT = 44;
const LIST_ROW_HEIGHT = 55;
const LIST_ROW_GAP = 8;
const GRID_ROW_HEIGHT = 135;
const GRID_ROW_GAP = 12;
const LIST_OVERSCAN_ROWS = 12;
const GRID_OVERSCAN_ROWS = 5;

const getVirtualLayoutMetrics = (viewMode, columnsPerRow) => {
    if (viewMode === 'grid') {
        return {
            effectiveCols: Math.max(1, columnsPerRow),
            rowHeight: GRID_ROW_HEIGHT,
            rowGap: GRID_ROW_GAP,
            rowStride: GRID_ROW_HEIGHT + GRID_ROW_GAP,
            overscanRows: GRID_OVERSCAN_ROWS,
        };
    }
    if (viewMode === 'list') {
        return {
            effectiveCols: 1,
            rowHeight: LIST_ROW_HEIGHT,
            rowGap: LIST_ROW_GAP,
            rowStride: LIST_ROW_HEIGHT + LIST_ROW_GAP,
            overscanRows: LIST_OVERSCAN_ROWS,
        };
    }
    return {
        effectiveCols: 1,
        rowHeight: DETAILS_ROW_HEIGHT,
        rowGap: 0,
        rowStride: DETAILS_ROW_HEIGHT,
        overscanRows: LIST_OVERSCAN_ROWS,
    };
};

/**
 * Component to display a list of files and directories
 * @param {Object} props - Component properties
 * @param {Object} props.data - The file/directory data to display
 * @param {boolean} props.isLoading - Whether the file list is currently loading
 * @param {string} [props.viewMode='grid'] - Display mode: 'grid', 'list', or 'details'
 * @param {boolean} [props.isSearching=false] - Whether the list is showing search results
 * @param {string} [props.searchTerm=''] - The search term being used
 * @param {boolean} [props.disableArrowKeys=false] - Whether to disable arrow key navigation
 * @param {Function} [props.onColumnsChange] - Callback when columns per row changes
 * @returns {React.ReactElement} File list component
 */
const FileList = ({ 
    data, 
    isLoading, 
    viewMode = 'grid', 
    isSearching = false, 
    searchTerm = '', 
    disableArrowKeys = false, 
    onColumnsChange,
    selectedItems: customSelectedItems,
    onSelectItem: customSelectItem,
    onSelectMultiple: customSelectMultiple,
    onClearSelection: customClearSelection,
    onLoadDirectory: customLoadDirectory,
    onOpenFile: customOpenFile,
    focusedItem: customFocusedItem,
    onSetFocusedItem: customSetFocusedItem,
    isActive = true,
    targetDirectory,
    onRefresh,
    modifiedDateMode: controlledDateMode,
    onModifiedDateModeChange,
    groupBy: controlledGroupBy,
    onGroupByChange,
    filterPattern: controlledFilterPattern,
    onFilterPatternChange,
}) => {
    const fs = useFileSystem();
    const selectedItems = customSelectedItems !== undefined ? customSelectedItems : fs.selectedItems;
    const selectItem = customSelectItem || fs.selectItem;
    const selectMultiple = customSelectMultiple || fs.selectMultiple;
    const loadDirectory = customLoadDirectory || fs.loadDirectory;
    const clearSelection = customClearSelection || fs.clearSelection;
    const focusedItem = customFocusedItem !== undefined ? customFocusedItem : fs.focusedItem;
    const setFocusedItem = customSetFocusedItem || fs.setFocusedItem;
    const openFile = customOpenFile || fs.openFile;
    const { openContextMenu } = useContextMenu();
    const { currentPath } = useHistory();
    const { settings } = useSettings();
    const { startOperation, finishOperation } = useOperations();
    const { t, language } = useTranslation();
    const [localDateMode, setLocalDateMode] = useState('default');
    const [localGroupBy, setLocalGroupBy] = useState('none');
    const [localFilterText, setLocalFilterText] = useState('');
    const [isFilterOpen, setIsFilterOpen] = useState(() => Boolean(controlledFilterPattern));
    const [isFilterPinned, setIsFilterPinned] = useState(false);
    const filterInputRef = useRef(null);
    const shouldFocusFilterRef = useRef(false);
    const filterText = controlledFilterPattern !== undefined ? controlledFilterPattern : localFilterText;
    const setFilterText = useCallback(
        (val) => {
            if (onFilterPatternChange) {
                onFilterPatternChange(val);
            }
            if (controlledFilterPattern === undefined) {
                setLocalFilterText(val);
            }
        },
        [onFilterPatternChange, controlledFilterPattern]
    );
    const modifiedDateMode = controlledDateMode !== undefined ? controlledDateMode : localDateMode;
    const groupBy = controlledGroupBy !== undefined ? controlledGroupBy : localGroupBy;
    const setModifiedDateMode = onModifiedDateModeChange || setLocalDateMode;
    const setGroupBy = onGroupByChange || setLocalGroupBy;
    const [headerMenu, setHeaderMenu] = useState(null); // { column: 'type' | 'modified', x, y }
    const [collapsedGroups, setCollapsedGroups] = useState(() => new Set());
    const headerMenuRef = useRef(null);
    const [sortConfig, setSortConfig] = useState(() => ({
        key: mapSettingSortKey(settings?.sort_by),
        direction: mapSettingSortDirection(settings?.sort_direction),
    }));

    useEffect(() => {
        setSortConfig({
            key: mapSettingSortKey(settings?.sort_by),
            direction: mapSettingSortDirection(settings?.sort_direction),
        });
    }, [settings?.sort_by, settings?.sort_direction]);
    const [isShiftKeyPressed, setIsShiftKeyPressed] = useState(false);
    const [isCtrlKeyPressed, setIsCtrlKeyPressed] = useState(false);
    const [columnsPerRow, setColumnsPerRow] = useState(4); // Dynamic column calculation
    const containerRef = useRef(null);
    const listRef = useRef(null);
    const [lastSelectedIndex, setLastSelectedIndex] = useState(-1);
    const [scrollState, setScrollState] = useState({ scrollTop: 0, viewportHeight: 0 });
    const pendingKeyboardScrollIndexRef = useRef(null);
    const pointerFocusRef = useRef(false);
    const prevFocusedPathRef = useRef(null);
    const effectiveDirectory = targetDirectory !== undefined ? targetDirectory : currentPath;
    const prevDirectoryRef = useRef(effectiveDirectory);

    const clearAndCloseFilter = useCallback(() => {
        setFilterText('');
        setIsFilterOpen(false);
    }, [setFilterText]);

    const openFilterStrip = useCallback((initialPattern) => {
        if (typeof initialPattern === 'string') {
            setFilterText(initialPattern);
        }
        shouldFocusFilterRef.current = true;
        setIsFilterOpen(true);
        if (filterInputRef.current) {
            filterInputRef.current.focus();
            filterInputRef.current.select?.();
            shouldFocusFilterRef.current = false;
        }
    }, [setFilterText]);

    useEffect(() => {
        if (isFilterOpen && shouldFocusFilterRef.current && filterInputRef.current) {
            shouldFocusFilterRef.current = false;
            filterInputRef.current.focus();
            filterInputRef.current.select?.();
        }
    }, [isFilterOpen]);

    useEffect(() => {
        if (controlledFilterPattern) {
            setIsFilterOpen(true);
        }
    }, [controlledFilterPattern]);

    // Reset filter cleanly on directory navigation unless pinned
    useEffect(() => {
        if (prevDirectoryRef.current !== effectiveDirectory) {
            prevDirectoryRef.current = effectiveDirectory;
            if (!isFilterPinned) {
                setFilterText('');
                setIsFilterOpen(false);
            }
        }
    }, [effectiveDirectory, isFilterPinned, setFilterText]);

    // Listen for PathBreadcrumb wildcard pattern routing & toolbar filter toggle on active pane
    useEffect(() => {
        if (!isActive) return;
        const handleApplyPaneFilter = (e) => {
            const pattern = typeof e?.detail?.pattern === 'string' ? e.detail.pattern : '';
            openFilterStrip(pattern);
        };
        const handleTogglePaneFilter = () => {
            if (isFilterOpen && document.activeElement === filterInputRef.current) {
                clearAndCloseFilter();
            } else {
                openFilterStrip();
            }
        };
        document.addEventListener('apply-pane-filter', handleApplyPaneFilter);
        document.addEventListener('toggle-pane-filter', handleTogglePaneFilter);
        return () => {
            document.removeEventListener('apply-pane-filter', handleApplyPaneFilter);
            document.removeEventListener('toggle-pane-filter', handleTogglePaneFilter);
        };
    }, [isActive, isFilterOpen, openFilterStrip, clearAndCloseFilter]);

    const measureScrollContainer = useCallback(() => {
        const containerEl = containerRef.current;
        const listEl = listRef.current;
        const containerHeight = containerEl?.clientHeight || 0;
        const listHeight = listEl?.clientHeight || 0;
        const height = containerHeight || listHeight;
        const top = containerHeight > 0
            ? (containerEl?.scrollTop || 0)
            : (listEl?.scrollTop || containerEl?.scrollTop || 0);
        setScrollState((prev) => (
            prev.viewportHeight === height && prev.scrollTop === top
                ? prev
                : { scrollTop: top, viewportHeight: height }
        ));
    }, []);

    const handleScroll = useCallback((e) => {
        const target = e?.currentTarget;
        const height = (target?.clientHeight || 0)
            || (containerRef.current?.clientHeight || 0)
            || (listRef.current?.clientHeight || 0);
        const top = target ? target.scrollTop : 0;
        setScrollState((prev) => (
            prev.scrollTop === top && prev.viewportHeight === height
                ? prev
                : { scrollTop: top, viewportHeight: height }
        ));
    }, []);

    /**
     * Calculate columns per row based on container width and item size
     */
    const calculateColumnsPerRow = useCallback(() => {
        if (!containerRef.current || viewMode !== 'grid') {
            setColumnsPerRow(1);
            onColumnsChange?.(1);
            return;
        }

        const container = containerRef.current;
        const gridEl = listRef.current || container.querySelector('.file-list') || container;
        
        // Try to get computed styles from the CSS Grid element (.file-list)
        const computedStyle = window.getComputedStyle(gridEl);
        const gridTemplateColumns = computedStyle.getPropertyValue('grid-template-columns');
        
        // If CSS Grid is being used, count the columns from grid-template-columns
        if (gridTemplateColumns && gridTemplateColumns !== 'none') {
            const columns = gridTemplateColumns.trim().split(/\s+/).length;
            setColumnsPerRow(columns);
            onColumnsChange?.(columns);
            return;
        }
        
        // Fallback: Calculate based on container width
        const containerWidth = container.offsetWidth || container.clientWidth;
        
        if (containerWidth === 0) {
            // Container not ready yet, use default
            setColumnsPerRow(4);
            onColumnsChange?.(4);
            return;
        }
        
        // Try counting actual file items in the DOM
        const fileItems = container.querySelectorAll('[data-path]');
        if (fileItems.length >= 2) {
            const firstItem = fileItems[0];
            const firstItemRect = firstItem.getBoundingClientRect();
            
            let columnsInFirstRow = 1;
            for (let i = 1; i < fileItems.length; i++) {
                const itemRect = fileItems[i].getBoundingClientRect();
                if (Math.abs(itemRect.top - firstItemRect.top) < 10) {
                    // Same row (within 10px tolerance)
                    columnsInFirstRow++;
                } else {
                    // Different row, stop counting
                    break;
                }
            }
            
            if (columnsInFirstRow > 1) {
                setColumnsPerRow(columnsInFirstRow);
                onColumnsChange?.(columnsInFirstRow);
                return;
            }
        }
        
        // Estimate based on CSS grid item min-width (120px)
        const estimatedItemWidth = 120;
        const gap = 12;
        const padding = 32;
        
        const availableWidth = containerWidth - padding;
        const columns = Math.max(1, Math.floor((availableWidth + gap) / (estimatedItemWidth + gap)));
        
        setColumnsPerRow(columns);
        onColumnsChange?.(columns);
    }, [viewMode, onColumnsChange]);

    // Calculate columns on mount and resize
    useEffect(() => {
        calculateColumnsPerRow();
        measureScrollContainer();
        
        const handleResize = () => {
            measureScrollContainer();
            setTimeout(calculateColumnsPerRow, 100);
        };
        
        window.addEventListener('resize', handleResize);
        
        // Use ResizeObserver if available for more accurate detection
        let resizeObserver;
        if (containerRef.current && window.ResizeObserver) {
            resizeObserver = new ResizeObserver(() => {
                measureScrollContainer();
                setTimeout(calculateColumnsPerRow, 50);
            });
            resizeObserver.observe(containerRef.current);
        }
        
        return () => {
            window.removeEventListener('resize', handleResize);
            if (resizeObserver) {
                resizeObserver.disconnect();
            }
        };
    }, [calculateColumnsPerRow, measureScrollContainer, isLoading]);

    // Also recalculate when view mode changes or data changes
    useEffect(() => {
        setTimeout(calculateColumnsPerRow, 100);
    }, [viewMode, data, calculateColumnsPerRow]);

    const totalUnfilteredCount =
        (data?.directories?.length || 0) + (data?.files?.length || 0);

    /**
     * Returns sorted (and inline-filtered) data based on current sort & filter configuration
     * @returns {Array} Sorted array of files and directories
     */
    const allSortedItems = useMemo(() => {
        if (!data || (!data.directories?.length && !data.files?.length)) {
            return [];
        }

        const { key, direction } = sortConfig;

        // Combine directories and files for sorting
        const combinedItems = [
            ...(data.directories || []).map(dir => ({ ...dir, isDirectory: true })),
            ...(data.files || []).map(file => ({ ...file, isDirectory: false }))
        ];

        // Always put directories first
        return [...combinedItems].sort((a, b) => {
            // Directories always come before files
            if (a.isDirectory && !b.isDirectory) return -1;
            if (!a.isDirectory && b.isDirectory) return 1;

            let aValue, bValue;
            if (key === 'size_in_bytes') {
                // Folders: always sort as -1 so they group together and don't mix with files
                aValue = a.isDirectory ? -1 : (a.size_in_bytes ?? a.size ?? 0);
                bValue = b.isDirectory ? -1 : (b.size_in_bytes ?? b.size ?? 0);
            } else if (key === 'type') {
                // Folders: always 'Folder', Files: use getFileType
                aValue = a.isDirectory ? 'Folder' : (a.name ? getFileType(a.name) : '');
                bValue = b.isDirectory ? 'Folder' : (b.name ? getFileType(b.name) : '');
                aValue = aValue.toLowerCase();
                bValue = bValue.toLowerCase();
            } else if (key === 'created' || key === 'last_modified' || key === 'accessed') {
                const aRaw = key === 'last_modified' ? (a.last_modified ?? a.modified) : a[key];
                const bRaw = key === 'last_modified' ? (b.last_modified ?? b.modified) : b[key];
                const aTime = aRaw ? new Date(aRaw).getTime() : 0;
                const bTime = bRaw ? new Date(bRaw).getTime() : 0;
                aValue = Number.isNaN(aTime) ? 0 : aTime;
                bValue = Number.isNaN(bTime) ? 0 : bTime;
            } else {
                aValue = a[key];
                bValue = b[key];
                if (typeof aValue === 'string' && typeof bValue === 'string') {
                    aValue = aValue.toLowerCase();
                    bValue = bValue.toLowerCase();
                }
            }

            if (aValue < bValue) return direction === 'asc' ? -1 : 1;
            if (aValue > bValue) return direction === 'asc' ? 1 : -1;
            return 0;
        });
    }, [data, sortConfig]);

    const sortedItems = useMemo(() => {
        if (!filterText || !filterText.trim()) {
            return allSortedItems;
        }
        return allSortedItems.filter((item) => matchesFilterPattern(item.name, filterText));
    }, [allSortedItems, filterText]);

    const selectedPathSet = useMemo(
        () => new Set((selectedItems || []).map((item) => item.path)),
        [selectedItems]
    );

    const itemIndexMap = useMemo(() => {
        const map = new Map();
        for (let i = 0; i < sortedItems.length; i++) {
            map.set(sortedItems[i].path, i);
        }
        return map;
    }, [sortedItems]);

    const groupedResult = useMemo(() => {
        if (!sortedItems.length || groupBy === 'none') return null;
        return groupFileItems(sortedItems, groupBy, modifiedDateMode);
    }, [sortedItems, groupBy, modifiedDateMode]);

    useLayoutEffect(() => {
        measureScrollContainer();
    }, [measureScrollContainer, viewMode, groupBy, sortedItems.length, isLoading]);

    const isVirtualized =
        groupBy === 'none' &&
        sortedItems.length >= VIRTUALIZATION_THRESHOLD &&
        scrollState.viewportHeight > 0;

    const virtualWindow = useMemo(() => {
        if (!isVirtualized) {
            return {
                items: sortedItems,
                startIndex: 0,
                endIndex: sortedItems.length,
                topSpacerHeight: 0,
                bottomSpacerHeight: 0,
            };
        }

        const { effectiveCols, rowGap, rowStride, overscanRows } = getVirtualLayoutMetrics(
            viewMode,
            columnsPerRow
        );
        const totalRows = Math.ceil(sortedItems.length / effectiveCols);
        const listOffsetTop = listRef.current?.offsetTop || 0;
        const effectiveScrollTop = Math.max(0, scrollState.scrollTop - listOffsetTop);

        const firstVisibleRow = Math.min(
            Math.max(0, Math.floor(effectiveScrollTop / rowStride)),
            Math.max(0, totalRows - 1)
        );
        const visibleRows = Math.ceil(scrollState.viewportHeight / rowStride) + 1;
        const startRow = Math.max(0, firstVisibleRow - overscanRows);
        const endRow = Math.min(totalRows, firstVisibleRow + visibleRows + overscanRows);

        const startIndex = startRow * effectiveCols;
        const endIndex = Math.min(sortedItems.length, endRow * effectiveCols);
        const topSpacerHeight = startRow > 0 ? Math.max(0, startRow * rowStride - rowGap) : 0;
        const remainingRows = Math.max(0, totalRows - endRow);
        const bottomSpacerHeight =
            remainingRows > 0 ? Math.max(0, remainingRows * rowStride - rowGap) : 0;

        return {
            items: sortedItems.slice(startIndex, endIndex),
            startIndex,
            endIndex,
            topSpacerHeight,
            bottomSpacerHeight,
        };
    }, [
        isVirtualized,
        sortedItems,
        viewMode,
        columnsPerRow,
        scrollState.scrollTop,
        scrollState.viewportHeight,
    ]);

    useEffect(() => {
        if (!headerMenu) return;
        const handleOutside = (e) => {
            if (headerMenuRef.current && !headerMenuRef.current.contains(e.target)) {
                setHeaderMenu(null);
            }
        };
        const handleEsc = (e) => {
            if (e.key === 'Escape') setHeaderMenu(null);
        };
        document.addEventListener('mousedown', handleOutside);
        document.addEventListener('keydown', handleEsc);
        return () => {
            document.removeEventListener('mousedown', handleOutside);
            document.removeEventListener('keydown', handleEsc);
        };
    }, [headerMenu]);

    const openColumnHeaderMenu = (column, e) => {
        e.preventDefault();
        e.stopPropagation();
        setHeaderMenu({ column, x: e.clientX, y: e.clientY });
    };

    const toggleGroupCollapsed = (groupKey) => {
        setCollapsedGroups((prev) => {
            const next = new Set(prev);
            if (next.has(groupKey)) next.delete(groupKey);
            else next.add(groupKey);
            return next;
        });
    };

    const activeDateParts = useMemo(
        () => parseModifiedDateParts(modifiedDateMode),
        [modifiedDateMode]
    );
    const modifiedBadge = useMemo(
        () => getModifiedBadgeLabel(modifiedDateMode, language),
        [modifiedDateMode, language]
    );
    const DATE_PART_LABELS = {
        year: t('columns.partYear', 'Year'),
        month: t('columns.partMonth', 'Month'),
        day: t('columns.partDay', 'Day'),
        time: t('columns.partTime', 'Time'),
    };

    /**
     * Handles click on the container (empty space)
     * @param {React.MouseEvent} e - The click event
     */
    const handleContainerClick = (e) => {
        // Only clear if clicking directly on the container, not on items
        // Also check that it's not a scroll-related interaction
        if (e.target === e.currentTarget && e.detail !== 0) {
            clearSelection();
            setLastSelectedIndex(-1);
        }
    };

    /**
     * Handles dropping files/folders onto the container (current directory)
     */
    const handleContainerDrop = async (e) => {
        if (e.target.closest('[data-path]')) return;
        e.preventDefault();
        e.stopPropagation();

        const targetDir = targetDirectory || currentPath;
        if (!targetDir) return;
        if (isArchivePath(targetDir)) {
            showError(t('archive.readOnly', 'Archives are read-only'));
            return;
        }

        const refreshTarget = () => {
            if (onRefresh) {
                onRefresh(targetDir);
            } else {
                loadDirectory(targetDir);
            }
        };

        const isSameTarget = (src, dest) => {
            const isSftp = src.startsWith('sftp:') || dest.startsWith('sftp:');
            const normA = normalizePath(src);
            const normB = normalizePath(dest);
            return isSftp ? normA === normB : normA.toLowerCase() === normB.toLowerCase();
        };

        try {
            const raw = e.dataTransfer?.getData('application/json');
            if (raw) {
                const source = JSON.parse(raw);
                if (source && source.path) {
                    if (isArchivePath(source.path)) {
                        if (targetDir.startsWith('sftp:')) {
                            showError('Extracting archive entries directly to SFTP is not supported');
                            return;
                        }
                        const archParsed = parseArchivePath(source.path);
                        if (archParsed && archParsed.innerPath) {
                            const title = source.name || getFileName(source.path);
                            const opId = startOperation({
                                kind: 'archive',
                                title,
                                subtitle: `→ ${targetDir}`,
                                itemsTotal: 1,
                            });
                            try {
                                await invoke('extract_archive_entries', {
                                    archivePath: archParsed.archivePath,
                                    entryPaths: [archParsed.innerPath],
                                    destinationDir: targetDir,
                                    overwrite: false,
                                    ...(opId ? { operationId: opId } : {}),
                                });
                                finishOperation(opId, 'done');
                            } catch (extErr) {
                                if (isOperationCancelledError(extErr)) {
                                    finishOperation(opId, 'cancelled');
                                    return;
                                }
                                finishOperation(opId, 'error', extErr?.message || extErr);
                                throw extErr;
                            }
                            showSuccess(`Extracted ${title}`);
                            refreshTarget();
                        }
                        return;
                    }
                    const dest = joinPath(targetDir, source.name);
                    if (!isSameTarget(source.path, dest)) {
                        await invoke('copy_file_or_dir', {
                            sourcePath: source.path,
                            destinationPath: dest
                        });
                        showSuccess(`Copied ${source.name}`);
                        refreshTarget();
                    }
                    return;
                }
            }
        } catch (err) {
            console.error('Drop item failed:', err);
            showError(`Failed to drop item: ${err?.message || err}`);
        }

        if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
            let count = 0;
            for (let i = 0; i < e.dataTransfer.files.length; i++) {
                const f = e.dataTransfer.files[i];
                if (f.path) {
                    const dest = joinPath(targetDir, f.name);
                    if (isSameTarget(f.path, dest)) continue;
                    try {
                        await invoke('copy_file_or_dir', {
                            sourcePath: f.path,
                            destinationPath: dest
                        });
                        count++;
                    } catch (err) {
                        console.error('File copy failed:', err);
                        showError(`Failed to copy ${f.name}: ${err?.message || err}`);
                    }
                }
            }
            if (count > 0) {
                showSuccess(`Copied ${count} item(s)`);
                refreshTarget();
            }
        }
    };

    /**
     * Handles right-click context menu
     * @param {React.MouseEvent} e - The context menu event
     */
    const handleContextMenu = (e) => {
        // Always prevent default browser context menu in our container
        e.preventDefault();
        e.stopPropagation();

        // Determine if we clicked on an item or empty space
        const clickedItem = e.target.closest('[data-path]');
        const clickedIdx = clickedItem ? itemIndexMap.get(clickedItem.dataset.path) : undefined;
        const item = clickedIdx !== undefined ? sortedItems[clickedIdx] : null;

        let overrideSelection = null;
        if (item) {
            const isAlreadySelected = selectedPathSet.has(item.path);
            if (!isAlreadySelected) {
                overrideSelection = [item];
                selectMultiple([item]);
                setLastSelectedIndex(clickedIdx);
            } else {
                overrideSelection = selectedItems;
            }
            pointerFocusRef.current = true;
            setFocusedItem(item);
        }

        openContextMenu(e, item, overrideSelection, {
            panePath: targetDirectory || currentPath,
            onRefresh,
        });
    };

    /**
     * Sets up keyboard event listeners for multi-selection
     */
    useEffect(() => {
        const handleKeyDown = (e) => {
            if (!isActive) return;
            setIsShiftKeyPressed(e.shiftKey);
            setIsCtrlKeyPressed(e.ctrlKey || e.metaKey);

            // Do not intercept keys while a modal/confirm dialog/preview is open
            if (document.querySelector('[role="dialog"], .modal-overlay, .preview-modal-backdrop')) {
                return;
            }

            // Ctrl+Shift+F: toggle / focus the active pane's inline Filter Strip
            if (
                (e.ctrlKey || e.metaKey) &&
                e.shiftKey &&
                (e.code === 'KeyF' || (typeof e.key === 'string' && e.key.toLowerCase() === 'f'))
            ) {
                e.preventDefault();
                e.stopPropagation();
                if (isFilterOpen && document.activeElement === filterInputRef.current && !filterText) {
                    clearAndCloseFilter();
                } else {
                    openFilterStrip();
                }
                return;
            }

            // Escape closes/clears the inline Filter Strip when active (even if focus left the input)
            if (
                e.key === 'Escape' &&
                !headerMenu &&
                (isFilterOpen || Boolean(filterText)) &&
                !(
                    (e.target instanceof HTMLInputElement ||
                        e.target instanceof HTMLTextAreaElement ||
                        e.target?.isContentEditable) &&
                    e.target !== filterInputRef.current
                )
            ) {
                e.preventDefault();
                clearAndCloseFilter();
                return;
            }

            // Don't handle arrow keys if user is typing in an input or textarea
            if (e.target instanceof HTMLInputElement || 
                e.target instanceof HTMLTextAreaElement || 
                e.target.isContentEditable ||
                disableArrowKeys) {
                return;
            }

            // Handle arrow key navigation for focused item
            if (sortedItems && sortedItems.length > 0) {
                const currentFocusedIndex = focusedItem
                    ? (itemIndexMap.get(focusedItem.path) ?? -1)
                    : -1;

                let newFocusedIndex = currentFocusedIndex;
                let moved = false;

                switch (e.key) {
                    case 'ArrowDown':
                        e.preventDefault();
                        if (viewMode === 'grid') {
                            newFocusedIndex = currentFocusedIndex + columnsPerRow;
                            if (newFocusedIndex < sortedItems.length) {
                                setFocusedItem(sortedItems[newFocusedIndex]);
                                moved = true;
                            } else {
                                const remainder = currentFocusedIndex % columnsPerRow;
                                setFocusedItem(sortedItems[remainder]);
                                newFocusedIndex = remainder;
                                moved = true;
                            }
                        } else {
                            newFocusedIndex = currentFocusedIndex < sortedItems.length - 1 
                                ? currentFocusedIndex + 1 
                                : 0;
                            setFocusedItem(sortedItems[newFocusedIndex]);
                            moved = true;
                        }
                        break;
                    case 'ArrowUp':
                        e.preventDefault();
                        if (viewMode === 'grid') {
                            newFocusedIndex = currentFocusedIndex - columnsPerRow;
                            if (newFocusedIndex >= 0) {
                                setFocusedItem(sortedItems[newFocusedIndex]);
                                moved = true;
                            } else {
                                const remainder = currentFocusedIndex % columnsPerRow;
                                const totalRows = Math.ceil(sortedItems.length / columnsPerRow);
                                const lastRowStartIndex = (totalRows - 1) * columnsPerRow;
                                const targetIndex = Math.min(lastRowStartIndex + remainder, sortedItems.length - 1);
                                setFocusedItem(sortedItems[targetIndex]);
                                newFocusedIndex = targetIndex;
                                moved = true;
                            }
                        } else {
                            newFocusedIndex = currentFocusedIndex > 0 
                                ? currentFocusedIndex - 1 
                                : sortedItems.length - 1;
                            setFocusedItem(sortedItems[newFocusedIndex]);
                            moved = true;
                        }
                        break;
                    case 'ArrowRight':
                        e.preventDefault();
                        if (viewMode === 'grid') {
                            if ((currentFocusedIndex + 1) % columnsPerRow === 0 || currentFocusedIndex === sortedItems.length - 1) {
                                const currentRow = Math.floor(currentFocusedIndex / columnsPerRow);
                                const rowStartIndex = currentRow * columnsPerRow;
                                setFocusedItem(sortedItems[rowStartIndex]);
                                newFocusedIndex = rowStartIndex;
                                moved = true;
                            } else {
                                setFocusedItem(sortedItems[currentFocusedIndex + 1]);
                                newFocusedIndex = currentFocusedIndex + 1;
                                moved = true;
                            }
                        } else {
                            newFocusedIndex = currentFocusedIndex < sortedItems.length - 1 
                                ? currentFocusedIndex + 1 
                                : 0;
                            setFocusedItem(sortedItems[newFocusedIndex]);
                            moved = true;
                        }
                        break;
                    case 'ArrowLeft':
                        e.preventDefault();
                        if (viewMode === 'grid') {
                            if (currentFocusedIndex % columnsPerRow === 0) {
                                const currentRow = Math.floor(currentFocusedIndex / columnsPerRow);
                                const nextRowLastIndex = Math.min((currentRow + 1) * columnsPerRow - 1, sortedItems.length - 1);
                                setFocusedItem(sortedItems[nextRowLastIndex]);
                                newFocusedIndex = nextRowLastIndex;
                                moved = true;
                            } else {
                                setFocusedItem(sortedItems[currentFocusedIndex - 1]);
                                newFocusedIndex = currentFocusedIndex - 1;
                                moved = true;
                            }
                        } else {
                            newFocusedIndex = currentFocusedIndex > 0 
                                ? currentFocusedIndex - 1 
                                : sortedItems.length - 1;
                            setFocusedItem(sortedItems[newFocusedIndex]);
                            moved = true;
                        }
                        break;
                    case 'Enter': {
                        const targetItem = focusedItem || (selectedItems && selectedItems.length === 1 ? selectedItems[0] : null);
                        if (targetItem) {
                            e.preventDefault();
                            const isDir = Boolean(targetItem.isDirectory || 'sub_file_count' in targetItem || targetItem.is_directory);
                            if (isDir) {
                                loadDirectory(targetItem.path);
                            } else {
                                openFile(targetItem.path);
                            }
                        }
                        break;
                    }
                }

                const item = sortedItems[newFocusedIndex];
                if (moved && item) {
                    pendingKeyboardScrollIndexRef.current = newFocusedIndex;
                    if (e.shiftKey) {
                        // Shift+Arrow: select range from anchor to newFocusedIndex
                        const anchor = lastSelectedIndex !== -1 ? lastSelectedIndex : (currentFocusedIndex !== -1 ? currentFocusedIndex : 0);
                        if (lastSelectedIndex === -1) {
                            setLastSelectedIndex(anchor);
                        }
                        const start = Math.min(anchor, newFocusedIndex);
                        const end = Math.max(anchor, newFocusedIndex);
                        const itemsToSelect = sortedItems.slice(start, end + 1);
                        selectMultiple(itemsToSelect);
                    } else if (e.ctrlKey || e.metaKey) {
                        // Cmd/Ctrl+Arrow: add/remove focused item to selection
                        const isAlreadySelected = selectedPathSet.has(item.path);
                        if (isAlreadySelected) {
                            const otherSelected = selectedItems.filter(selected => selected.path !== item.path);
                            selectMultiple(otherSelected);
                        } else {
                            selectMultiple([...selectedItems, item]);
                        }
                        setLastSelectedIndex(newFocusedIndex);
                    } else {
                        // No modifier: single selection
                        selectMultiple([item]);
                        setLastSelectedIndex(newFocusedIndex);
                    }
                }
            }
        };

        const handleKeyUp = (e) => {
            setIsShiftKeyPressed(e.shiftKey);
            setIsCtrlKeyPressed(e.ctrlKey || e.metaKey);
        };

        /**
         * Prevents default browser context menu while allowing scrolling
         * @param {MouseEvent} e - The mouse event
         */
        const preventDefaultContextMenu = (e) => {
            // Only prevent if the target is within our file list AND it's actually a right-click
            if (e.button === 2 && (e.target.closest('.file-list-container') || e.target.closest('.empty-state-container'))) {
                e.preventDefault();
            }
        };

        /**
         * Handles select-item events from context menu
         * @param {CustomEvent} e - The custom event
         */
        const handleSelectItem = (e) => {
            if (!isActive) return;
            if (e.detail && e.detail.item) {
                selectItem(e.detail.item, false);
            }
        };

        /**
         * Handles clear selection events
         */
        const handleClearSelection = () => {
            if (!isActive) return;
            clearSelection();
            setLastSelectedIndex(-1);
        };

        // Use passive listeners where possible to improve scroll performance
        // Note: keydown cannot be passive because we need preventDefault for arrow keys
        window.addEventListener('keydown', handleKeyDown, { passive: false });
        window.addEventListener('keyup', handleKeyUp, { passive: true });
        window.addEventListener('mousedown', preventDefaultContextMenu, { passive: false });
        document.addEventListener('select-item', handleSelectItem);
        document.addEventListener('clear-selection', handleClearSelection);

        return () => {
            window.removeEventListener('keydown', handleKeyDown);
            window.removeEventListener('keyup', handleKeyUp);
            window.removeEventListener('mousedown', preventDefaultContextMenu);
            document.removeEventListener('select-item', handleSelectItem);
            document.removeEventListener('clear-selection', handleClearSelection);
        };
    }, [isActive, selectItem, selectMultiple, clearSelection, sortedItems, itemIndexMap, selectedPathSet, focusedItem, setFocusedItem, selectedItems, lastSelectedIndex, loadDirectory, openFile, viewMode, showError, disableArrowKeys, columnsPerRow, isFilterOpen, filterText, headerMenu, openFilterStrip, clearAndCloseFilter]);

    // Scroll focused item into view when moved via keyboard arrows or programmatic focus change
    useLayoutEffect(() => {
        if (!focusedItem || !sortedItems.length) {
            prevFocusedPathRef.current = focusedItem?.path ?? null;
            return;
        }
        const focusedChanged = prevFocusedPathRef.current !== focusedItem.path;
        prevFocusedPathRef.current = focusedItem.path;

        const fromKeyboard = pendingKeyboardScrollIndexRef.current !== null;
        pendingKeyboardScrollIndexRef.current = null;
        const fromPointer = pointerFocusRef.current;
        pointerFocusRef.current = false;

        if (!fromKeyboard && (!focusedChanged || fromPointer)) return;

        const focusedIdx = itemIndexMap.get(focusedItem.path);
        if (focusedIdx === undefined) return;

        if (isVirtualized) {
            const { effectiveCols, rowHeight, rowStride } = getVirtualLayoutMetrics(
                viewMode,
                columnsPerRow
            );
            const targetRow = Math.floor(focusedIdx / effectiveCols);
            const listOffsetTop = listRef.current?.offsetTop || 0;
            const headerHeight =
                viewMode === 'details'
                    ? (containerRef.current?.querySelector('.file-list-header')?.offsetHeight || 0)
                    : 0;
            const rowTop = listOffsetTop + targetRow * rowStride;
            const rowBottom = rowTop + rowHeight;

            const scrollEl =
                (containerRef.current?.clientHeight > 0 ? containerRef.current : listRef.current) ||
                containerRef.current;
            const vpHeight = scrollState.viewportHeight;
            if (scrollEl && vpHeight > 0) {
                const currentTop = scrollEl.scrollTop;
                const visibleTop = currentTop + headerHeight;
                const visibleBottom = currentTop + vpHeight;
                let nextTop = currentTop;
                if (rowTop < visibleTop) {
                    nextTop = Math.max(0, rowTop - headerHeight);
                } else if (rowBottom > visibleBottom) {
                    nextTop = Math.max(0, rowBottom - vpHeight);
                }
                if (nextTop !== currentTop) {
                    scrollEl.scrollTop = nextTop;
                    setScrollState((prev) => ({ ...prev, scrollTop: nextTop }));
                }
            }
            return;
        }

        if (fromKeyboard && containerRef.current) {
            const nodes = containerRef.current.querySelectorAll('[data-path]');
            for (let i = 0; i < nodes.length; i++) {
                if (nodes[i].dataset.path === focusedItem.path) {
                    nodes[i].scrollIntoView?.({ block: 'nearest' });
                    break;
                }
            }
        }
    }, [
        focusedItem,
        isVirtualized,
        sortedItems.length,
        itemIndexMap,
        viewMode,
        columnsPerRow,
        scrollState.viewportHeight,
    ]);

    /**
     * Clears selection when displayed data changes
     */

    // Track if this is the first mount or a navigation (not a deselection)
    const isFirstMount = useRef(true);
    const prevDataRef = useRef();

    useEffect(() => {
        // Only clear selection & scroll on actual listing navigation, not in-place child-count hydration
        if (prevDataRef.current !== data) {
            const isHydrationOnly = isInPlaceListingHydration(prevDataRef.current, data);
            prevDataRef.current = data;
            if (!isHydrationOnly) {
                isFirstMount.current = true;
                clearSelection();
                setLastSelectedIndex(-1);
                if (containerRef.current) containerRef.current.scrollTop = 0;
                if (listRef.current) listRef.current.scrollTop = 0;
                setScrollState((prev) => (prev.scrollTop === 0 ? prev : { ...prev, scrollTop: 0 }));
            }
        }
    }, [data, clearSelection]);

    useEffect(() => {
        // Only focus first item on first mount or navigation, not after deselection
        if (sortedItems.length > 0 && !focusedItem && isFirstMount.current) {
            setFocusedItem(sortedItems[0]);
            isFirstMount.current = false;
        }
    }, [sortedItems, focusedItem, setFocusedItem]);

    const showFilterStrip = isFilterOpen || Boolean(filterText);

    const handleFilterInputKeyDown = (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            clearAndCloseFilter();
            e.currentTarget.blur();
            return;
        }
        if ((e.key === 'ArrowDown' || e.key === 'Enter') && sortedItems.length > 0) {
            e.preventDefault();
            e.currentTarget.blur();
            const firstMatch = sortedItems[0];
            setFocusedItem(firstMatch);
            selectMultiple([firstMatch]);
            setLastSelectedIndex(0);
        }
    };

    const renderFilterStrip = () => {
        if (!showFilterStrip) return null;
        return (
            <div
                className="file-filter-strip"
                data-testid="file-filter-strip"
                onClick={(e) => e.stopPropagation()}
            >
                <span className="file-filter-icon" aria-hidden="true">
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                        <path
                            d="M1.5 2.5h13l-5 6v4.2l-3 1.3V8.5l-5-6z"
                            stroke="currentColor"
                            strokeWidth="1.4"
                            strokeLinejoin="round"
                        />
                    </svg>
                </span>
                <input
                    ref={filterInputRef}
                    type="text"
                    className="file-filter-input"
                    data-testid="file-filter-input"
                    value={filterText}
                    onChange={(e) => {
                        setFilterText(e.target.value);
                        if (!isFilterOpen) setIsFilterOpen(true);
                    }}
                    onKeyDown={handleFilterInputKeyDown}
                    placeholder={t(
                        'filter.placeholder',
                        'Filter folder (*.sql, *2026*, *.tar.gz)...'
                    )}
                    aria-label={t(
                        'filter.placeholder',
                        'Filter folder (*.sql, *2026*, *.tar.gz)...'
                    )}
                />
                <span
                    className={`file-filter-count ${
                        sortedItems.length === 0 && totalUnfilteredCount > 0 ? 'is-zero' : ''
                    }`}
                    data-testid="file-filter-count"
                >
                    {sortedItems.length} / {totalUnfilteredCount}
                </span>
                <button
                    type="button"
                    className={`file-filter-btn ${isFilterPinned ? 'is-active' : ''}`}
                    onClick={() => setIsFilterPinned((prev) => !prev)}
                    aria-pressed={isFilterPinned}
                    title={
                        isFilterPinned
                            ? t('filter.unpin', 'Reset filter on folder change')
                            : t('filter.pin', 'Keep filter when changing folders')
                    }
                    aria-label={
                        isFilterPinned
                            ? t('filter.unpin', 'Reset filter on folder change')
                            : t('filter.pin', 'Keep filter when changing folders')
                    }
                >
                    📌
                </button>
                <button
                    type="button"
                    className="file-filter-btn file-filter-clear-btn"
                    data-testid="file-filter-clear"
                    onClick={clearAndCloseFilter}
                    title={t('filter.clear', 'Clear filter')}
                    aria-label={t('filter.clear', 'Clear filter')}
                >
                    ✕
                </button>
            </div>
        );
    };

    // If data is null or loading, show loading state
    if (isLoading) {
        return (
            <div className="file-list-container">
                <div className="loading-state">
                    <div className="loading-spinner"></div>
                    <p>Loading...</p>
                </div>
            </div>
        );
    }

    // If data is empty, show empty state (preserving Filter Strip if open)
    if (!data || (!data.directories?.length && !data.files?.length)) {
        const emptyContainer = (
            <div className="file-list-container">
                <div
                    className="empty-state-container"
                    onClick={handleContainerClick}
                    onContextMenu={handleContextMenu}
                    onDragOver={(e) => {
                        e.preventDefault();
                        if (e.dataTransfer) {
                            e.dataTransfer.dropEffect = isArchivePath(targetDirectory || currentPath) ? 'none' : 'copy';
                        }
                    }}
                    onDrop={handleContainerDrop}
                    style={{ height: '100%', width: '100%' }}
                >
                    <EmptyState
                        type={isSearching || Boolean(filterText.trim()) ? 'no-results' : 'empty-folder'}
                        searchTerm={
                            filterText.trim()
                                ? filterText.trim()
                                : isSearching
                                  ? searchTerm
                                  : undefined
                        }
                    />
                </div>
            </div>
        );
        if (!showFilterStrip) {
            return emptyContainer;
        }
        return (
            <div className="file-list-wrapper">
                {renderFilterStrip()}
                {emptyContainer}
            </div>
        );
    }

    /**
     * Handles changing the sort column/direction
     * @param {string} key - The column key to sort by
     */
    const handleSort = (key) => {
        setSortConfig(prevConfig => {
            // If clicking the same column, toggle direction
            if (prevConfig.key === key) {
                return {
                    ...prevConfig,
                    direction: prevConfig.direction === 'asc' ? 'desc' : 'asc'
                };
            }

            // Otherwise, sort by the new column in ascending order
            return { key, direction: 'asc' };
        });
    };

    /**
     * Handles item click (selection and opening)
     * @param {Object} item - The clicked item
     * @param {number} index - Index of the clicked item
     * @param {boolean} [isDoubleClick=false] - Whether this is a double-click
     */
    const handleItemClick = (e, item, index, isDoubleClick = false) => {
        if (!item) return;

        // Always set the focused item when clicking on it
        setFocusedItem(item);

        const isDir = Boolean(item.isDirectory || 'sub_file_count' in item || item.is_directory);

        // Double-click always opens the item (including in SelectFilesAndFolders mode)
        if (isDoubleClick) {
            if (isDir) {
                loadDirectory(item.path);
            } else {
                openFile(item.path);
            }
            return;
        }

        // For single click, handle selection safely with MouseEvent
        const isAlreadySelected = selectedPathSet.has(item.path);
        const isShift = Boolean(e?.shiftKey || isShiftKeyPressed);
        const isCtrl = Boolean(e?.ctrlKey || e?.metaKey || isCtrlKeyPressed);

        if (isShift) {
            // Find anchor index for shift selection
            let anchor = lastSelectedIndex;
            if (anchor === -1 || anchor >= sortedItems.length) {
                if (selectedItems.length > 0) {
                    const found = itemIndexMap.get(selectedItems[0].path);
                    if (found !== undefined) anchor = found;
                } else if (focusedItem) {
                    const found = itemIndexMap.get(focusedItem.path);
                    if (found !== undefined) anchor = found;
                }
            }
            if (anchor === -1 || anchor >= sortedItems.length) {
                anchor = 0;
            }

            const start = Math.min(anchor, index);
            const end = Math.max(anchor, index);
            const itemsToSelect = sortedItems.slice(start, end + 1);

            // Instant atomic selection update (no slow loops or deselection glitches)
            selectMultiple(itemsToSelect);
            pointerFocusRef.current = true;
            setFocusedItem(item);
            if (lastSelectedIndex === -1) {
                setLastSelectedIndex(anchor);
            }
        } else if (isCtrl) {
            // Toggle selection with Ctrl key
            if (isAlreadySelected) {
                const otherSelected = selectedItems.filter(selected => selected.path !== item.path);
                selectMultiple(otherSelected);
            } else {
                selectMultiple([...selectedItems, item]);
            }
            setLastSelectedIndex(index);
            pointerFocusRef.current = true;
            setFocusedItem(item);
        } else {
            // Single selection without modifiers (keeps selected item selected)
            selectMultiple([item]);
            setLastSelectedIndex(index);
            pointerFocusRef.current = true;
            setFocusedItem(item);
        }
    };

    return (
        <div className="file-list-wrapper">
            {renderFilterStrip()}
            <div
                ref={containerRef}
                className={`file-list-container view-mode-${viewMode.toLowerCase()} scrollable-content`}
                onScroll={handleScroll}
                onClick={handleContainerClick}
                onContextMenu={handleContextMenu}
                onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }}
                onDrop={handleContainerDrop}
            >
                {/* Details view header with sortable columns */}
                {viewMode === 'details' && (
                    <div className="file-list-header">
                        <div
                            className={`file-list-column column-name ${sortConfig.key === 'name' ? `sorted-${sortConfig.direction}` : ''}`}
                            onClick={() => handleSort('name')}
                        >
                            Name
                            {sortConfig.key === 'name' && (
                                <span className={`sort-icon sort-${sortConfig.direction}`}></span>
                            )}
                        </div>
                        <div
                            className={`file-list-column column-size ${sortConfig.key === 'size_in_bytes' ? `sorted-${sortConfig.direction}` : ''}`}
                            onClick={() => handleSort('size_in_bytes')}
                        >
                            Size
                            {sortConfig.key === 'size_in_bytes' && (
                                <span className={`sort-icon sort-${sortConfig.direction}`}></span>
                            )}
                        </div>
                        <div
                            className={`file-list-column column-type ${sortConfig.key === 'type' ? `sorted-${sortConfig.direction}` : ''} ${groupBy === 'type' ? 'is-grouped' : ''}`}
                            onClick={() => handleSort('type')}
                            onContextMenu={(e) => openColumnHeaderMenu('type', e)}
                            title={t('columns.rightClickGroup', 'Right-click to group by Type')}
                        >
                            Type
                            {groupBy === 'type' && <span className="column-group-badge">⊞</span>}
                            {sortConfig.key === 'type' && (
                                <span className={`sort-icon sort-${sortConfig.direction}`}></span>
                            )}
                        </div>
                        <div
                            className={`file-list-column column-modified ${sortConfig.key === 'last_modified' ? `sorted-${sortConfig.direction}` : ''} ${groupBy === 'modified' ? 'is-grouped' : ''}`}
                            onClick={() => handleSort('last_modified')}
                            onContextMenu={(e) => openColumnHeaderMenu('modified', e)}
                            title={t('columns.rightClickModified', 'Right-click for date format and grouping')}
                        >
                            Modified
                            {modifiedBadge && (
                                <span className="column-mode-badge">{modifiedBadge}</span>
                            )}
                            {groupBy === 'modified' && <span className="column-group-badge">⊞</span>}
                            {sortConfig.key === 'last_modified' && (
                                <span className={`sort-icon sort-${sortConfig.direction}`}></span>
                            )}
                        </div>
                    </div>
                )}

                {headerMenu && (
                    <div
                        ref={headerMenuRef}
                        className="column-header-menu"
                        role="menu"
                        style={{ left: `${headerMenu.x}px`, top: `${headerMenu.y}px` }}
                    >
                        {headerMenu.column === 'type' && (
                            <>
                                <button
                                    type="button"
                                    className={`column-header-menu-item ${groupBy === 'type' ? 'active' : ''}`}
                                    onClick={() => {
                                        setGroupBy(groupBy === 'type' ? 'none' : 'type');
                                        setHeaderMenu(null);
                                    }}
                                >
                                    <span>{groupBy === 'type' ? '✓ ' : ''}{t('columns.groupByType', 'Group by Type')}</span>
                                </button>
                                {groupBy !== 'none' && (
                                    <button
                                        type="button"
                                        className="column-header-menu-item"
                                        onClick={() => {
                                            setGroupBy('none');
                                            setHeaderMenu(null);
                                        }}
                                    >
                                        <span>{t('columns.clearGrouping', 'Clear Grouping')}</span>
                                    </button>
                                )}
                            </>
                        )}
                        {headerMenu.column === 'modified' && (
                            <>
                                <div className="column-header-menu-title">
                                    {t('columns.dateFormat', 'Date Display')}
                                </div>
                                {MODIFIED_DATE_PARTS.map((part) => {
                                    const checked = Boolean(activeDateParts[part]);
                                    return (
                                        <button
                                            key={part}
                                            type="button"
                                            className={`column-header-menu-item ${checked ? 'active' : ''}`}
                                            role="menuitemcheckbox"
                                            aria-checked={checked}
                                            onClick={() => {
                                                setModifiedDateMode(toggleModifiedDatePart(modifiedDateMode, part));
                                            }}
                                        >
                                            <span className="column-menu-check">{checked ? '☑' : '☐'}</span>
                                            <span>{DATE_PART_LABELS[part]}</span>
                                        </button>
                                    );
                                })}
                                <div className="column-header-menu-sep" />
                                <button
                                    type="button"
                                    className={`column-header-menu-item ${groupBy === 'modified' ? 'active' : ''}`}
                                    onClick={() => {
                                        setGroupBy(groupBy === 'modified' ? 'none' : 'modified');
                                        setHeaderMenu(null);
                                    }}
                                >
                                    <span>{groupBy === 'modified' ? '✓ ' : ''}{t('columns.groupByModified', 'Group by Modified')}</span>
                                </button>
                                {groupBy !== 'none' && (
                                    <button
                                        type="button"
                                        className="column-header-menu-item"
                                        onClick={() => {
                                            setGroupBy('none');
                                            setHeaderMenu(null);
                                        }}
                                    >
                                        <span>{t('columns.clearGrouping', 'Clear Grouping')}</span>
                                    </button>
                                )}
                            </>
                        )}
                    </div>
                )}

                {/* File list content */}
                {sortedItems.length === 0 && Boolean(filterText.trim()) ? (
                    <div className="file-filter-no-matches">
                        <EmptyState type="no-results" searchTerm={filterText.trim()} />
                    </div>
                ) : (
                <div
                    ref={listRef}
                    role="listbox"
                    aria-multiselectable="true"
                    className={`file-list view-mode-${viewMode.toLowerCase()} scrollable-content`}
                    onScroll={handleScroll}
                >
                    {groupedResult ? (
                        groupedResult.groups.map((group) => {
                            const isCollapsed = collapsedGroups.has(group.key);
                            return (
                                <div key={group.key} className="file-group-section">
                                    <button
                                        type="button"
                                        className="file-group-header"
                                        onClick={() => toggleGroupCollapsed(group.key)}
                                    >
                                        <span className="file-group-chevron">{isCollapsed ? '▸' : '▾'}</span>
                                        <span className="file-group-title">{group.label}</span>
                                        <span className="file-group-count">({group.items.length})</span>
                                    </button>
                                    {!isCollapsed && (
                                        <div className={`file-group-items view-mode-${viewMode.toLowerCase()}`}>
                                            {group.items.map((item) => {
                                                const flatIndex = itemIndexMap.get(item.path) ?? -1;
                                                return (
                                                    <FileItem
                                                        key={item.path}
                                                        item={item}
                                                        viewMode={viewMode}
                                                        modifiedDateMode={modifiedDateMode}
                                                        isSelected={selectedPathSet.has(item.path)}
                                                        isFocused={Boolean(focusedItem && focusedItem.path === item.path)}
                                                        onRefresh={onRefresh}
                                                        onClick={(e) => handleItemClick(e, item, flatIndex, false)}
                                                        onDoubleClick={(e) => handleItemClick(e, item, flatIndex, true)}
                                                        onContextMenu={handleContextMenu}
                                                    />
                                                );
                                            })}
                                        </div>
                                    )}
                                </div>
                            );
                        })
                    ) : (
                        <>
                            {virtualWindow.topSpacerHeight > 0 && (
                                <div
                                    className="file-list-virtual-spacer"
                                    aria-hidden="true"
                                    style={{ height: `${virtualWindow.topSpacerHeight}px` }}
                                />
                            )}
                            {virtualWindow.items.map((item, offset) => {
                                const index = virtualWindow.startIndex + offset;
                                return (
                                    <FileItem
                                        key={item.path}
                                        item={item}
                                        viewMode={viewMode}
                                        modifiedDateMode={modifiedDateMode}
                                        isSelected={selectedPathSet.has(item.path)}
                                        isFocused={Boolean(focusedItem && focusedItem.path === item.path)}
                                        onRefresh={onRefresh}
                                        onClick={(e) => handleItemClick(e, item, index, false)}
                                        onDoubleClick={(e) => handleItemClick(e, item, index, true)}
                                        onContextMenu={handleContextMenu}
                                    />
                                );
                            })}
                            {virtualWindow.bottomSpacerHeight > 0 && (
                                <div
                                    className="file-list-virtual-spacer"
                                    aria-hidden="true"
                                    style={{ height: `${virtualWindow.bottomSpacerHeight}px` }}
                                />
                            )}
                        </>
                    )}
                </div>
                )}
            </div>
        </div>
    );
};

export default FileList;

