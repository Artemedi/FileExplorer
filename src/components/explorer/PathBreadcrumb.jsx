import React, { useState, useEffect, useRef } from 'react';
import { useHistory } from '../../providers/HistoryProvider';
import { useFileSystem } from '../../providers/FileSystemProvider';
import { useSftp } from '../../providers/SftpProvider';
import { getDirectoryPath, getFileName } from '../../utils/pathUtils';
import { isArchivePath, parseArchivePath, buildArchivePath } from '../../utils/archivePaths';
import { isWildcardAddressPattern } from '../../utils/wildcardFilter';
import './pathBreadcrumb.css';

/**
 * PathBreadcrumb component - Displays the current file path as interactive breadcrumbs
 * and provides path editing functionality
 *
 * @param {Object} props - Component props
 * @param {Function} [props.onCopyPath] - Callback function to copy the current path
 * @param {boolean} [props.isVisible=true] - Whether the breadcrumb is visible
 * @returns {React.ReactElement} PathBreadcrumb component
 */
const PathBreadcrumb = ({ onCopyPath, isVisible = true, onSearch, onFilterPattern }) => {
    const { currentPath, navigateTo } = useHistory();
    const { loadDirectory, currentDirData } = useFileSystem();
    const { isSftpPath, parseSftpPath, createSftpUrl, createSftpPath, sftpConnections } = useSftp();
    const [isEditing, setIsEditing] = useState(false);
    const [editValue, setEditValue] = useState('');
    const [isSearchVisible, setIsSearchVisible] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const inputRef = useRef(null);
    const searchInputRef = useRef(null);
    const searchFocusTimerRef = useRef(null);
    const searchBlurTimerRef = useRef(null);

    useEffect(() => {
        return () => {
            if (searchFocusTimerRef.current) clearTimeout(searchFocusTimerRef.current);
            if (searchBlurTimerRef.current) clearTimeout(searchBlurTimerRef.current);
        };
    }, []);

    /**
     * Parses the current path into segments for breadcrumb navigation
     * Handles Windows, Unix, and SFTP paths
     *
     * @returns {Array<{name: string, path: string, displayPath?: string}>} Array of path segments with display name and full path
     */
    const appendLocalPathSegments = (localPath, target) => {
        if (!localPath) return;
        if (/^[a-zA-Z]:/.test(localPath)) {
            const normalized = localPath.replace(/\//g, '\\');
            const driveLetter = normalized.substring(0, 2);
            const rest = normalized.substring(2).replace(/^\\+/, '');
            target.push({
                name: driveLetter,
                path: driveLetter + '\\',
            });
            if (rest) {
                const parts = rest.split('\\').filter(Boolean);
                let accum = driveLetter + '\\';
                for (let i = 0; i < parts.length; i++) {
                    accum += (i === 0 ? '' : '\\') + parts[i];
                    target.push({
                        name: parts[i],
                        path: accum,
                    });
                }
            }
        } else if (localPath.startsWith('\\\\') || localPath.startsWith('//')) {
            const normalized = localPath.replace(/\//g, '\\');
            const parts = normalized.replace(/^\\+/, '').split('\\').filter(Boolean);
            if (parts.length >= 2) {
                const shareRoot = `\\\\${parts[0]}\\${parts[1]}`;
                target.push({
                    name: shareRoot,
                    path: shareRoot,
                });
                let accum = shareRoot;
                for (let i = 2; i < parts.length; i++) {
                    accum += '\\' + parts[i];
                    target.push({
                        name: parts[i],
                        path: accum,
                    });
                }
            } else if (parts.length === 1) {
                const serverRoot = `\\\\${parts[0]}`;
                target.push({
                    name: serverRoot,
                    path: serverRoot,
                });
            }
        } else {
            const parts = localPath.split('/');
            let currentSegment = '';
            if (parts[0] === '') {
                target.push({
                    name: '/',
                    path: '/',
                });
                parts.shift();
            }
            for (let i = 0; i < parts.length; i++) {
                if (!parts[i]) continue;
                currentSegment += '/' + parts[i];
                target.push({
                    name: parts[i],
                    path: currentSegment,
                });
            }
        }
    };

    const getPathSegments = () => {
        if (!currentPath) return [];

        const segments = [];

        // Handle virtual archive paths (archive:<archivePath>::/<innerPath>)
        if (isArchivePath(currentPath)) {
            const parsed = parseArchivePath(currentPath);
            if (parsed) {
                const hostDir = getDirectoryPath(parsed.archivePath);
                if (hostDir) {
                    appendLocalPathSegments(hostDir, segments);
                }
                const archiveFileName = getFileName(parsed.archivePath) || parsed.archivePath;
                segments.push({
                    name: `📦 ${archiveFileName}`,
                    path: buildArchivePath(parsed.archivePath, ''),
                    isArchiveBadge: true,
                });
                if (parsed.innerPath) {
                    const innerParts = parsed.innerPath.split('/').filter(Boolean);
                    let accumInner = '';
                    for (let i = 0; i < innerParts.length; i++) {
                        accumInner += (i === 0 ? '' : '/') + innerParts[i];
                        segments.push({
                            name: innerParts[i],
                            path: buildArchivePath(parsed.archivePath, accumInner),
                        });
                    }
                }
                return segments;
            }
        }

        // Handle SFTP paths (sftp:connectionName:remotePath)
        if (isSftpPath(currentPath)) {
            const parsed = parseSftpPath(currentPath);
            if (parsed && parsed.connection) {
                const userPrefix = parsed.connection.username
                    ? `${parsed.connection.username}@`
                    : '';
                // Add connection as root segment
                const isAbsRemote = Boolean(parsed.remotePath && parsed.remotePath.startsWith('/'));
                segments.push({
                    name: `${userPrefix}${parsed.connection.host}`,
                    path: `sftp:${parsed.connectionName}:${isAbsRemote ? '/' : '.'}`,
                    displayPath: `sftp://${userPrefix}${parsed.connection.host}/`,
                });

                // Parse the remote path and add segments
                if (parsed.remotePath && parsed.remotePath !== '.' && parsed.remotePath !== '/') {
                    const pathParts = parsed.remotePath.split('/').filter(part => part && part !== '.');
                    let buildPath = '';
                    
                    for (let i = 0; i < pathParts.length; i++) {
                        buildPath += (isAbsRemote || buildPath ? '/' : '') + pathParts[i];
                        segments.push({
                            name: pathParts[i],
                            path: `sftp:${parsed.connectionName}:${buildPath}`,
                            displayPath: `sftp://${userPrefix}${parsed.connection.host}/${buildPath.replace(/^\/+/, '')}`,
                        });
                    }
                }
            }
        } else {
            appendLocalPathSegments(currentPath, segments);
        }

        return segments;
    };

    const pathSegments = getPathSegments();

    /**
     * Converts a standard SFTP URL back to internal format for navigation
     * @param {string} inputPath - The path entered by user (could be standard SFTP URL or internal format)
     * @returns {string} - Internal format path for navigation
     */
    const convertToInternalPath = (inputPath) => {
        // If it's already internal format or not SFTP, return as-is
        if (!inputPath.startsWith('sftp://')) {
            return inputPath;
        }
        
        try {
            const url = new URL(inputPath);
            const username = url.username;
            const hostname = url.hostname;
            const port = url.port || '22';
            const remotePath = url.pathname.startsWith('/') ? url.pathname.substring(1) : url.pathname;
            
            // Find matching connection from saved connections
            const connection = sftpConnections.find(conn => 
                conn.username === username && 
                conn.host === hostname && 
                conn.port.toString() === port
            );
            
            if (connection) {
                return createSftpPath(connection, remotePath || '.');
            }
        } catch (error) {
            console.error('Failed to parse SFTP URL:', error);
        }
        
        // If conversion fails, return original input
        return inputPath;
    };

    /**
     * Enables path editing mode when clicking on the breadcrumb
     * For SFTP paths, shows the standard URL format for editing
     */
    const handleClick = () => {
        setIsEditing(true);
        
        // For SFTP paths, show standard URL format for editing
        if (isSftpPath(currentPath)) {
            const parsed = parseSftpPath(currentPath);
            if (parsed && parsed.connection) {
                const displayUrl = createSftpUrl(parsed.connection, parsed.remotePath);
                setEditValue(displayUrl || currentPath || '');
                return;
            }
        }
        
        setEditValue(currentPath || '');
    };

    /**
     * Handles keyboard events in the path input
     * - Enter: Navigate to the entered path (converts standard SFTP URLs to internal format)
     * - Escape: Cancel editing
     *
     * @param {React.KeyboardEvent} e - Keyboard event
     */
    const handleKeyDown = (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            setIsEditing(false);

            const trimmed = (editValue || '').trim();
            if (isWildcardAddressPattern(trimmed)) {
                setEditValue(currentPath || '');
                if (onFilterPattern) {
                    onFilterPattern(trimmed);
                }
                document.dispatchEvent(
                    new CustomEvent('apply-pane-filter', {
                        detail: { pattern: trimmed },
                    })
                );
                return;
            }

            if (editValue && editValue !== currentPath) {
                // Convert standard SFTP URL to internal format if needed
                const internalPath = convertToInternalPath(editValue);
                loadDirectory(internalPath);
            }
        } else if (e.key === 'Escape') {
            e.preventDefault();
            setIsEditing(false);
            setEditValue(currentPath || '');
        }
    };

    /**
     * Navigates to the selected path segment
     *
     * @param {string} path - Path to navigate to
     */
    const handleSegmentClick = (path) => {
        loadDirectory(path);
    };

    /**
     * Handles search icon click to show/hide search overlay
     */
    const handleSearchClick = () => {
        if (isSearchVisible) {
            // Clear search completely and return to breadcrumb view
            setSearchQuery('');
            if (onSearch) {
                onSearch('');
            }
            setIsSearchVisible(false);
            setIsEditing(false); // Ensure we're not in editing mode
        } else {
            // Show search overlay and focus input
            if (searchBlurTimerRef.current) clearTimeout(searchBlurTimerRef.current);
            if (searchFocusTimerRef.current) clearTimeout(searchFocusTimerRef.current);
            setIsEditing(false); // Exit editing mode when starting search
            setIsSearchVisible(true);
            searchFocusTimerRef.current = setTimeout(() => {
                if (searchInputRef.current) {
                    searchInputRef.current.focus();
                }
            }, 0);
        }
    };

    /**
     * Handles search input changes and performs local folder search
     */
    const handleSearchChange = (e) => {
        const query = e.target.value;
        setSearchQuery(query);
        
        // Perform local search like in MainLayout
        if (!query.trim()) {
            // Clear search results
            if (onSearch) {
                onSearch('');
            }
            return;
        }

        // Simple local search filtering current directory contents
        if (onSearch) {
            onSearch(query);
        }
    };

    /**
     * Handles search input key events
     */
    const handleSearchKeyDown = (e) => {
        if (e.key === 'Escape') {
            // Clear search completely and return to breadcrumb view
            setSearchQuery('');
            if (onSearch) {
                onSearch('');
            }
            setIsSearchVisible(false);
        }
    };

    // Focus input when editing starts
    useEffect(() => {
        if (isEditing && inputRef.current) {
            inputRef.current.focus();
            inputRef.current.select();
        }
    }, [isEditing]);

    // Update edit value when path changes
    useEffect(() => {
        setEditValue(currentPath || '');
    }, [currentPath]);

    // Don't render full component if not visible
    if (!isVisible) {
        return <div className="path-breadcrumb-placeholder"></div>;
    }

    return (
        <div className="path-breadcrumb-container">
            <div className={`path-breadcrumb ${isEditing ? 'editing' : ''} ${isSearchVisible ? 'searching' : ''}`} onClick={!isEditing && !isSearchVisible ? (e) => {
                // Only handle click if it's not on the search icon button
                if (!e.target.closest('.search-icon-btn')) {
                    handleClick(e);
                }
            } : undefined}>
                {isSearchVisible ? (
                    <input
                        ref={searchInputRef}
                        className="path-search-input"
                        value={searchQuery}
                        onChange={handleSearchChange}
                        onKeyDown={handleSearchKeyDown}
                        onBlur={() => {
                            // Delay blur handler to allow click handler to run first
                            if (searchBlurTimerRef.current) clearTimeout(searchBlurTimerRef.current);
                            searchBlurTimerRef.current = setTimeout(() => {
                                if (!searchQuery.trim() && isSearchVisible) {
                                    // Clear search completely and return to breadcrumb view
                                    if (onSearch) {
                                        onSearch('');
                                    }
                                    setIsSearchVisible(false);
                                }
                            }, 100);
                        }}
                        placeholder="Search in current folder"
                        aria-label="Search in current folder"
                    />
                ) : isEditing ? (
                    <input
                        ref={inputRef}
                        className="path-input"
                        value={editValue}
                        onChange={(e) => setEditValue(e.target.value)}
                        onKeyDown={handleKeyDown}
                        onBlur={() => setIsEditing(false)}
                        aria-label="Path input"
                    />
                ) : (
                    <div className="breadcrumb-segments">
                        {pathSegments.map((segment, index) => (
                            <React.Fragment key={segment.path}>
                                {index > 0 && <span className="segment-divider">›</span>}
                                <button
                                    className={`segment-button ${segment.isArchiveBadge ? 'archive-badge' : ''} ${index === pathSegments.length - 1 ? 'current' : ''}`}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        handleSegmentClick(segment.path);
                                    }}
                                >
                                    {segment.name}
                                </button>
                            </React.Fragment>
                        ))}
                    </div>
                )}
                
                
                {/* Action buttons container */}
                <div className="action-buttons">
                    {/* Copy path button with separator when not in search mode */}
                    {!isSearchVisible && onCopyPath && currentPath && (
                        <>
                            <div className="copy-separator"></div>
                            <button
                                className="copy-path-btn-internal"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onCopyPath();
                                }}
                                title="Copy current path"
                                aria-label="Copy current path"
                            >
                                <span className="icon icon-copy"></span>
                            </button>
                        </>
                    )}

                    {/* Separation line when not in search mode */}
                    {!isSearchVisible && <div className="search-separator"></div>}
                    
                    {/* Always show search icon - changes to cross when search is active */}
                    <button
                        className="search-icon-btn"
                        onClick={(e) => {
                            e.stopPropagation();
                            handleSearchClick();
                        }}
                        title={isSearchVisible ? "Clear search" : "Search in current folder"}
                        aria-label={isSearchVisible ? "Clear search" : "Search in current folder"}
                    >
                        <span className={`icon ${isSearchVisible ? 'icon-x' : 'icon-search'}`}></span>
                    </button>
                </div>
            </div>
        </div>
    );
};

export default PathBreadcrumb;