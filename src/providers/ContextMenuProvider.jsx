import React, { createContext, useContext, useState, useCallback, useRef, useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useFileSystem } from './FileSystemProvider';
import { useHistory } from './HistoryProvider';
import { useSftp } from './SftpProvider';
import { useSettings } from './SettingsProvider';
import { useOperations } from './OperationsProvider';
import { useUndo } from './UndoProvider';
import { useTranslation } from '../i18n';
import { getDirectoryPath, getFileName, joinPath, normalizePath, isRootPath, isPathOrDescendant, disambiguateCopyEntryName } from '../utils/pathUtils';
import { isArchivePath, parseArchivePath, buildArchivePath, isBrowsableArchiveFile } from '../utils/archivePaths';
import { formatErrorMessage } from '../utils/formatters';
import { showNotification, showError, showSuccess, showConfirm } from '../utils/NotificationSystem';
import { requestConflictResolution } from '../utils/conflictResolver';
import {
    isFileSharingViolationError,
    isOperationCancelledError,
    isWindowsPlatform,
    openFileLockersModal,
} from '../utils/fileLockUtils';

export const ContextMenuContext = createContext(null);

const isSameDirectoryPath = (a, b) => {
    if (!a || !b) return false;
    const normA = normalizePath(a);
    const normB = normalizePath(b);
    if (normA === normB) return true;
    if (/^[A-Za-z]:[/\\]/.test(normA) || normA.startsWith('\\\\')) {
        return normA.toLowerCase() === normB.toLowerCase();
    }
    return false;
};

export default function ContextMenuProvider({ children, resolveConflict = null }) {
    const [isOpen, setIsOpen] = useState(false);
    const [position, setPosition] = useState({ x: 0, y: 0 });
    const [target, setTarget] = useState(null);
    const [items, setItems] = useState([]);
    const [clipboard, setClipboard] = useState({ items: [], operation: null });
    const [systemClipboardHasFiles, setSystemClipboardHasFiles] = useState(false);
    const [isProcessing, setIsProcessing] = useState(false);
    const lastOurSequenceRef = useRef(null);

    const { selectedItems, loadDirectory, clearSelection, moveToTrash, currentDirData } = useFileSystem();
    const { currentPath } = useHistory();
    const { isSftpPath, parseSftpPath, copySftpItem, moveSftpItem, deleteSftpItem, renameSftpItem, downloadSftpItem, uploadSftpItem, downloadAndOpenSftpFile } = useSftp();
    const { settings } = useSettings();
    const { startOperation, updateOperation, finishOperation, runQueuedOrImmediate } = useOperations();
    const { canUndo, isUndoing, pushUndo, performUndo } = useUndo();
    const { t } = useTranslation();

    // Check if item is in favorites
    const isInFavorites = useCallback((item) => {
        try {
            const existingFavorites = JSON.parse(localStorage.getItem('fileExplorerFavorites') || '[]');
            return existingFavorites.some(fav => fav.path === item.path);
        } catch (error) {
            console.error('Failed to check favorites:', error);
            return false;
        }
    }, []);

    // Add to favorites with live update
    const addToFavorites = useCallback((item) => {
        try {
            const existingFavorites = JSON.parse(localStorage.getItem('fileExplorerFavorites') || '[]');

            // Check if already in favorites
            const alreadyExists = existingFavorites.some(fav => fav.path === item.path);
            if (alreadyExists) {
                showNotification('This item is already in your favorites.');
                return;
            }

            const newFavorite = {
                name: item.name,
                path: item.path,
                icon: item.isDirectory || ('sub_file_count' in item) ? 'folder' : 'file'
            };

            const updatedFavorites = [...existingFavorites, newFavorite];
            localStorage.setItem('fileExplorerFavorites', JSON.stringify(updatedFavorites));

            // Dispatch events to update the UI immediately
            window.dispatchEvent(new CustomEvent('favorites-updated'));
            window.dispatchEvent(new StorageEvent('storage', {
                key: 'fileExplorerFavorites',
                newValue: JSON.stringify(updatedFavorites)
            }));

            showSuccess(`Added "${item.name}" to favorites.`);
        } catch (error) {
            console.error('Failed to add to favorites:', error);
            showError('Failed to add to favorites.');
        }
    }, []);

    // Remove from favorites with live update
    const removeFromFavorites = useCallback((path) => {
        try {
            const existingFavorites = JSON.parse(localStorage.getItem('fileExplorerFavorites') || '[]');
            const updatedFavorites = existingFavorites.filter(fav => fav.path !== path);
            localStorage.setItem('fileExplorerFavorites', JSON.stringify(updatedFavorites));

            // Dispatch events to update the UI immediately
            window.dispatchEvent(new CustomEvent('favorites-updated'));
            window.dispatchEvent(new StorageEvent('storage', {
                key: 'fileExplorerFavorites',
                newValue: JSON.stringify(updatedFavorites)
            }));
        } catch (error) {
            console.error('Failed to remove from favorites:', error);
        }
    }, []);

    // Update navigation history with live update (stored separately from HistoryProvider session stack)
    const updateNavigationHistory = useCallback((path) => {
        if (!path) return;
        try {
            const existingHistory = JSON.parse(sessionStorage.getItem('fileExplorerRecentPaths') || '[]');
            const updatedHistory = [path, ...existingHistory.filter(p => p !== path)].slice(0, 10);
            sessionStorage.setItem('fileExplorerRecentPaths', JSON.stringify(updatedHistory));

            // Dispatch events to update quick access immediately
            window.dispatchEvent(new CustomEvent('navigation-changed'));
            window.dispatchEvent(new CustomEvent('quick-access-updated'));
        } catch (error) {
            console.error('Failed to update navigation history:', error);
        }
    }, []);

    // Copy path to clipboard
    const copyPath = useCallback(async (item) => {
        try {
            let pathToCopy = item.path;
            
            // Convert SFTP paths to standard format
            if (isSftpPath(item.path)) {
                const parsed = parseSftpPath(item.path);
                if (parsed && parsed.connection) {
                    const remotePath = parsed.remotePath || '/';
                    // Ensure path starts with forward slash
                    const formattedPath = remotePath.startsWith('/') ? remotePath : `/${remotePath}`;
                    pathToCopy = `sftp://${parsed.connection.username}@${parsed.connection.host}:${parsed.connection.port}${formattedPath}`;
                }
            }
            
            await navigator.clipboard.writeText(pathToCopy);
            showSuccess(`Path copied to clipboard: ${pathToCopy}`);
        } catch (error) {
            console.error('Failed to copy path:', error);
            showError('Failed to copy path to clipboard.');
        }
    }, [isSftpPath, parseSftpPath]);

    // Add as template
    const addAsTemplate = useCallback(async (item) => {
        if (!item || item.isDirectory || 'sub_file_count' in item) {
            showError('Only files can be added as templates.');
            return;
        }

        setIsProcessing(true);
        try {
            let templatePath = item.path;
            
            // Handle SFTP files by downloading them first
            if (isSftpPath(item.path)) {
                try {
                    // Download SFTP file to a temporary location using SftpProvider function
                    const tempPath = await downloadAndOpenSftpFile(item.path, false);
                    
                    if (!tempPath) {
                        throw new Error('Failed to download SFTP file');
                    }
                    
                    templatePath = tempPath;
                } catch (downloadError) {
                    console.error('Failed to download SFTP file for template:', downloadError);
                    showError(`Failed to download SFTP file: ${downloadError.message || downloadError}`);
                    return;
                }
            }
            
            const result = await invoke('add_template', {
                templatePath: templatePath
            });
            showSuccess(`Template added successfully: ${result}`);

            window.dispatchEvent(new CustomEvent('templates-updated'));
        } catch (error) {
            console.error('Failed to add template:', error);
            showError(`Failed to add template: ${error.message || error}`);
        } finally {
            setIsProcessing(false);
        }
    }, [isSftpPath, downloadAndOpenSftpFile]);

    const refreshSystemClipboard = useCallback(async () => {
        try {
            const [seq, sysFiles] = await Promise.all([
                invoke('clipboard_sequence_number').catch(() => null),
                invoke('clipboard_get_files').catch(() => null),
            ]);
            const hasFiles = Boolean(
                sysFiles &&
                ((Array.isArray(sysFiles.paths) && sysFiles.paths.length > 0) || Boolean(sysFiles.has_virtual_files))
            );
            setSystemClipboardHasFiles(hasFiles);
            return { seq, sysFiles, hasFiles };
        } catch {
            setSystemClipboardHasFiles(false);
            return { seq: null, sysFiles: null, hasFiles: false };
        }
    }, []);

    useEffect(() => {
        refreshSystemClipboard();
        const handleFocus = () => {
            refreshSystemClipboard();
        };
        const handleVisibility = () => {
            if (document.visibilityState === 'visible') {
                refreshSystemClipboard();
            }
        };
        window.addEventListener('focus', handleFocus);
        document.addEventListener('visibilitychange', handleVisibility);
        return () => {
            window.removeEventListener('focus', handleFocus);
            document.removeEventListener('visibilitychange', handleVisibility);
        };
    }, [refreshSystemClipboard]);

    const writeClipboardItems = useCallback(async (items, isCut) => {
        if (isCut && (items || []).some((item) => item?.path && isArchivePath(item.path))) {
            showError(t('archive.readOnly', 'Archives are read-only'));
            return;
        }
        const operation = isCut ? 'cut' : 'copy';
        setClipboard({ items, operation });
        const itemPaths = (items || []).map(item => item.path).filter(Boolean);
        if (itemPaths.length === 0) return;

        const allLocal = itemPaths.every(p => !isSftpPath(p) && !isArchivePath(p));
        if (allLocal) {
            try {
                const seq = await invoke('clipboard_set_files', { paths: itemPaths, cut: isCut });
                lastOurSequenceRef.current = typeof seq === 'number' ? seq : null;
                setSystemClipboardHasFiles(true);
                return;
            } catch (err) {
                console.warn('Native clipboard_set_files failed, falling back to text:', err);
            }
        }

        const currentSeq = await invoke('clipboard_sequence_number').catch(() => null);
        lastOurSequenceRef.current = typeof currentSeq === 'number' ? currentSeq : null;
        try {
            if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(itemPaths.join('\n'));
            }
        } catch (err) {
            console.warn('Failed to copy to system clipboard:', err);
        }
    }, [isSftpPath, t]);

    // Copy items to clipboard
    const copyToClipboard = useCallback(
        (items) => writeClipboardItems(items, false),
        [writeClipboardItems]
    );

    // Cut items to clipboard
    const cutToClipboard = useCallback(
        (items) => writeClipboardItems(items, true),
        [writeClipboardItems]
    );

    // Helper function to generate unique destination path
    const generateUniqueDestPath = useCallback(async (basePath, fileName) => {
        let targetDirData = basePath === currentPath ? currentDirData : null;
        if (!targetDirData && basePath && !isSftpPath(basePath)) {
            try {
                const rawDir = await invoke('open_directory', { path: basePath });
                targetDirData = rawDir ? JSON.parse(rawDir) : null;
            } catch {
                targetDirData = null;
            }
        }
        if (!targetDirData) return joinPath(basePath, fileName);

        // Get all existing file and directory names in the destination directory
        const existingNames = new Set();
        if (targetDirData.files) {
            targetDirData.files.forEach(file => existingNames.add(file.name));
        }
        if (targetDirData.directories) {
            targetDirData.directories.forEach(dir => existingNames.add(dir.name));
        }

        // If the original name doesn't exist, use it
        if (!existingNames.has(fileName)) {
            return joinPath(basePath, fileName);
        }

        // Extract file name and extension
        const lastDotIndex = fileName.lastIndexOf('.');
        let baseName, extension;
        if (lastDotIndex === -1 || lastDotIndex === 0) {
            // No extension or hidden file starting with dot
            baseName = fileName;
            extension = '';
        } else {
            baseName = fileName.substring(0, lastDotIndex);
            extension = fileName.substring(lastDotIndex);
        }

        // Generate unique name with counter
        let counter = 1;
        let uniqueName;
        do {
            uniqueName = `${baseName} (${counter})${extension}`;
            counter++;
        } while (existingNames.has(uniqueName));

        return joinPath(basePath, uniqueName);
    }, [currentDirData, currentPath, isSftpPath]);

    // Paste items from clipboard - enhanced with SFTP & virtual archive support
    const pasteFromClipboard = useCallback(async (targetDirectory = null) => {
        const destRoot = (typeof targetDirectory === 'string' && targetDirectory) ? targetDirectory : currentPath;
        if (!destRoot) return;
        if (isArchivePath(destRoot)) {
            showError(t('archive.readOnly', 'Archives are read-only'));
            return;
        }

        let activeItems = clipboard.items || [];
        let activeOperation = clipboard.operation;
        let usingSystemClipboard = false;
        let virtualClipboardInfo = null;

        try {
            const seq = await invoke('clipboard_sequence_number').catch(() => null);
            const hasNewExternalSeq =
                typeof seq === 'number' && seq > 0 && seq !== lastOurSequenceRef.current;
            if (hasNewExternalSeq || activeItems.length === 0) {
                const sysFiles = await invoke('clipboard_get_files').catch(() => null);
                if (sysFiles && Array.isArray(sysFiles.paths) && sysFiles.paths.length > 0) {
                    activeItems = sysFiles.paths.map((p) => ({
                        path: p,
                        name: getFileName(p),
                    }));
                    activeOperation = sysFiles.cut ? 'cut' : 'copy';
                    usingSystemClipboard = true;
                } else if (sysFiles && sysFiles.has_virtual_files) {
                    virtualClipboardInfo = sysFiles;
                    usingSystemClipboard = true;
                } else if (hasNewExternalSeq && lastOurSequenceRef.current !== null) {
                    // System clipboard changed externally (e.g. text or unsupported format copied in RDP);
                    // do not silently paste stale internal Explr clipboard items.
                    activeItems = [];
                    setClipboard({ items: [], operation: null });
                }
            }
        } catch {
            // Fall back to internal clipboard when system clipboard query is unavailable
        }

        if (virtualClipboardInfo) {
            if (isSftpPath(destRoot)) {
                showError('Pasting virtual RDP/clipboard files directly to SFTP is not supported yet — paste to a local folder first.');
                return;
            }
            const rawVirtualNames = Array.isArray(virtualClipboardInfo.virtual_names)
                ? virtualClipboardInfo.virtual_names
                : [];
            const topVirtualNames = [];
            const seenTopLower = new Set();
            for (const vName of rawVirtualNames) {
                const topSeg = String(vName || '').split(/[\\/]/).filter(Boolean)[0];
                if (topSeg) {
                    const low = topSeg.toLowerCase();
                    if (!seenTopLower.has(low)) {
                        seenTopLower.add(low);
                        topVirtualNames.push(topSeg);
                    }
                }
            }

            let conflictMode = null;
            if (topVirtualNames.length > 0) {
                let dirEntries = [];
                if (currentDirData && isSameDirectoryPath(destRoot, currentPath)) {
                    dirEntries = [
                        ...(currentDirData.directories || []),
                        ...(currentDirData.files || []),
                    ];
                } else {
                    try {
                        const rawDir = await invoke('open_directory', { path: destRoot });
                        const parsedDir = rawDir ? JSON.parse(rawDir) : null;
                        if (parsedDir) {
                            dirEntries = [
                                ...(parsedDir.directories || []),
                                ...(parsedDir.files || []),
                            ];
                        }
                    } catch {
                        dirEntries = [];
                    }
                }

                const existingLower = new Set(
                    dirEntries
                        .map((entry) => String(entry?.name || '').toLowerCase())
                        .filter(Boolean)
                );
                const collidingNames = topVirtualNames.filter((name) =>
                    existingLower.has(name.toLowerCase())
                );

                if (collidingNames.length > 0) {
                    const firstCollision = collidingNames[0];
                    const conflictResolverFn =
                        typeof resolveConflict === 'function'
                            ? resolveConflict
                            : requestConflictResolution;
                    const resolution = await conflictResolverFn({
                        itemName: firstCollision,
                        sourcePath: `clipboard:${firstCollision}`,
                        destPath: joinPath(destRoot, firstCollision),
                        isSameLocation: false,
                    });
                    const action =
                        typeof resolution === 'string' ? resolution : resolution?.action;

                    if (action === 'replace' || action === 'overwrite') {
                        conflictMode = 'overwrite';
                    } else if (action === 'skip') {
                        if (topVirtualNames.length === collidingNames.length) {
                            return;
                        }
                        conflictMode = 'skip';
                    } else if (action === 'rename_original') {
                        const origNewName = (resolution?.customName || '').trim();
                        if (!origNewName) return;
                        await invoke('rename', {
                            oldPath: joinPath(destRoot, firstCollision),
                            newPath: joinPath(destRoot, origNewName),
                        });
                        conflictMode = 'keep_both';
                    } else {
                        conflictMode = 'keep_both';
                    }
                }
            }

            const virtualCount = rawVirtualNames.length > 0 ? rawVirtualNames.length : 1;
            const opTitle = virtualCount === 1 && rawVirtualNames[0]
                ? rawVirtualNames[0]
                : `RDP / Clipboard (${virtualCount})`;
            const opId = startOperation({
                kind: 'copy',
                title: opTitle,
                subtitle: destRoot,
                itemsTotal: virtualCount,
            });
            try {
                const pastedPaths = await runQueuedOrImmediate(opId, () =>
                    invoke('clipboard_paste_virtual_files', {
                        destinationDir: destRoot,
                        operationId: opId,
                        ...(conflictMode ? { conflictMode } : {}),
                    })
                );
                const pastedCount = Array.isArray(pastedPaths) ? pastedPaths.length : virtualCount;
                finishOperation(opId, 'completed');
                if (conflictMode !== 'overwrite' && Array.isArray(pastedPaths) && pastedPaths.length > 0) {
                    pushUndo({
                        type: 'copy',
                        createdPaths: pastedPaths,
                    });
                }
                if (pastedCount > 0) {
                    showSuccess(`Pasted ${pastedCount} item(s) from clipboard`);
                }
                if (isSameDirectoryPath(destRoot, currentPath)) {
                    await loadDirectory(currentPath);
                }
            } catch (error) {
                if (isOperationCancelledError(error)) {
                    finishOperation(opId, 'cancelled');
                } else {
                    const errMsg = error?.message || String(error);
                    finishOperation(opId, 'error', errMsg);
                    showError(`Failed to paste from RDP/system clipboard: ${errMsg}`);
                }
            }
            return;
        }

        if (!activeItems.length) return;

        // Handle virtual archive clipboard entries by extracting into destRoot
        const archiveClipboardItems = activeItems.filter((item) => item?.path && isArchivePath(item.path));
        if (archiveClipboardItems.length > 0) {
            if (isSftpPath(destRoot)) {
                showError('Extracting archive entries directly to SFTP is not supported — paste to a local folder first.');
                return;
            }
            const byArchive = new Map();
            for (const item of archiveClipboardItems) {
                const parsed = parseArchivePath(item.path);
                if (!parsed || !parsed.innerPath) continue;
                if (!byArchive.has(parsed.archivePath)) {
                    byArchive.set(parsed.archivePath, []);
                }
                byArchive.get(parsed.archivePath).push({ item, innerPath: parsed.innerPath });
            }

            try {
                let extractedGroups = 0;
                for (const [archivePath, entries] of byArchive.entries()) {
                    const entryPaths = entries.map((e) => e.innerPath);
                    const opId = startOperation({
                        kind: 'archive',
                        title: entries.length === 1
                            ? (entries[0].item.name || getFileName(entries[0].item.path))
                            : `${entries.length} ${t('common.items', 'items')}`,
                        subtitle: `→ ${destRoot}`,
                        itemsTotal: entries.length,
                    });
                    try {
                        await runQueuedOrImmediate(opId, () =>
                            invoke('extract_archive_entries', {
                                archivePath,
                                entryPaths,
                                destinationDir: destRoot,
                                overwrite: false,
                                ...(opId ? { operationId: opId } : {}),
                            })
                        );
                        finishOperation(opId, 'done');
                        extractedGroups += entries.length;
                    } catch (extErr) {
                        if (isOperationCancelledError(extErr)) {
                            finishOperation(opId, 'cancelled');
                            continue;
                        }
                        finishOperation(opId, 'error', extErr?.message || extErr);
                        throw extErr;
                    }
                }
                if (extractedGroups > 0) {
                    showSuccess(`Extracted ${extractedGroups} item(s)`);
                    if (currentPath && isSameDirectoryPath(destRoot, currentPath)) {
                        await loadDirectory(currentPath);
                    }
                }
            } catch (err) {
                console.error('Archive paste extraction failed:', err);
                showError(`Failed to extract archive items: ${err?.message || err}`);
            }
            return;
        }

        const remainingCutItems = [];
        const movedLocalPairs = [];
        const createdLocalCopies = [];
        let anySucceeded = false;

        // Snapshot pre-existing entries in local destRoot once so copy disambiguation & Undo tracking
        // always match the actual created path and never record a pre-existing bystander file.
        const preExistingLowerNames = new Set();
        const claimedLowerNames = new Set();
        const existingDirLowerNames = new Set();
        const existingFileLowerNames = new Set();
        if (activeOperation !== 'cut' && !isSftpPath(destRoot)) {
            let initialDirData = null;
            try {
                const dirJson = await invoke('open_directory', { path: destRoot });
                initialDirData = dirJson ? JSON.parse(dirJson) : null;
            } catch {
                initialDirData = isSameDirectoryPath(destRoot, currentPath) ? currentDirData : null;
            }
            if (
                (!initialDirData ||
                    (!(initialDirData.directories || []).length &&
                        !(initialDirData.files || []).length)) &&
                isSameDirectoryPath(destRoot, currentPath) &&
                currentDirData
            ) {
                initialDirData = currentDirData;
            }
            for (const dir of initialDirData?.directories || []) {
                if (dir?.name) {
                    const low = dir.name.toLowerCase();
                    preExistingLowerNames.add(low);
                    claimedLowerNames.add(low);
                    existingDirLowerNames.add(low);
                }
            }
            for (const file of initialDirData?.files || []) {
                if (file?.name) {
                    const low = file.name.toLowerCase();
                    preExistingLowerNames.add(low);
                    claimedLowerNames.add(low);
                    existingFileLowerNames.add(low);
                }
            }
        }

        try {
            for (const item of activeItems) {
                const fileName = item.name || getFileName(item.path);
                const sourcePath = item.path;

                // Check if source and/or destination are SFTP paths
                const sourceIsSftp = isSftpPath(sourcePath);
                const destIsSftp = isSftpPath(destRoot);

                if (activeOperation === 'cut') {
                    // For move operations, use original filename (no duplicates)
                    const destPath = joinPath(destRoot, fileName);

                    // Check if we're trying to paste in the same directory
                    const sourceDir = getDirectoryPath(sourcePath);
                    if (isSameDirectoryPath(sourceDir, destRoot)) {
                        remainingCutItems.push(item);
                        continue;
                    }

                    // Move operation
                    if (sourceIsSftp || destIsSftp) {
                        if (sourceIsSftp && destIsSftp) {
                            const moved = await moveSftpItem(sourcePath, destPath);
                            if (moved) {
                                anySucceeded = true;
                            } else {
                                remainingCutItems.push(item);
                            }
                        } else {
                            showError('Moving between SFTP and local file systems is not yet supported');
                            remainingCutItems.push(item);
                        }
                    } else {
                        const opId = startOperation({
                            kind: 'move',
                            title: fileName,
                            subtitle: `→ ${destRoot}`,
                            itemsTotal: 1,
                        });
                        try {
                            await invoke('rename', {
                                oldPath: sourcePath,
                                newPath: destPath
                            });
                            finishOperation(opId, 'done');
                            movedLocalPairs.push({ fromPath: sourcePath, toPath: destPath });
                            anySucceeded = true;
                        } catch (itemError) {
                            finishOperation(opId, 'error', itemError.message || itemError);
                            console.error(`Failed to move ${sourcePath}:`, itemError);
                            showError(`Failed to move "${fileName}": ${itemError.message || itemError}`);
                            if (isWindowsPlatform(sourcePath) && isFileSharingViolationError(itemError)) {
                                openFileLockersModal({
                                    paths: [sourcePath],
                                    errorContext: itemError?.message || String(itemError),
                                });
                            }
                            remainingCutItems.push(item);
                        }
                    }
                } else {
                    // Copy operation - check if destination already exists and ask how to resolve
                    const itemIsDir = typeof item.isDirectory === 'boolean'
                        ? item.isDirectory
                        : ('sub_file_count' in item ? true : undefined);
                    let destPath = joinPath(destRoot, fileName);
                    const isSameLoc = sourceIsSftp && destIsSftp
                        ? normalizePath(sourcePath) === normalizePath(destPath)
                        : (!sourceIsSftp && !destIsSftp
                            && normalizePath(sourcePath).toLowerCase() === normalizePath(destPath).toLowerCase());
                    let targetExists = isSameLoc;
                    let existingEntryIsDir = undefined;
                    const lowerFileName = fileName.toLowerCase();
                    if (!destIsSftp) {
                        if (existingDirLowerNames.has(lowerFileName)) {
                            targetExists = true;
                            existingEntryIsDir = true;
                        } else if (existingFileLowerNames.has(lowerFileName)) {
                            targetExists = true;
                            existingEntryIsDir = false;
                        } else if (claimedLowerNames.has(lowerFileName)) {
                            targetExists = true;
                        }
                    } else if (!targetExists && destRoot === currentPath && currentDirData) {
                        const allEntries = [...(currentDirData.directories || []), ...(currentDirData.files || [])];
                        targetExists = allEntries.some((entry) => entry.name === fileName);
                    }

                    let shouldAtomicOverwrite = false;
                    let wasReplaceTrash = false;
                    if (targetExists) {
                        const conflictResolverFn =
                            typeof resolveConflict === 'function'
                                ? resolveConflict
                                : requestConflictResolution;
                        const resolution = await conflictResolverFn({
                            itemName: fileName,
                            sourcePath,
                            destPath,
                            isSameLocation: isSameLoc,
                        });
                        if (resolution.action === 'skip') {
                            continue;
                        }
                        if (resolution.action === 'replace') {
                            if (destIsSftp) {
                                await deleteSftpItem(destPath, itemIsDir);
                            } else if (
                                typeof existingEntryIsDir === 'boolean' &&
                                typeof itemIsDir === 'boolean' &&
                                existingEntryIsDir !== itemIsDir
                            ) {
                                await invoke('move_to_trash', { path: destPath }).catch(() => {});
                                wasReplaceTrash = true;
                            } else {
                                shouldAtomicOverwrite = true;
                            }
                        } else if (resolution.action === 'rename_new') {
                            const chosen = (resolution.customName || '').trim();
                            if (!destIsSftp) {
                                const candidate = chosen || fileName;
                                const uniqueName = disambiguateCopyEntryName(
                                    candidate,
                                    claimedLowerNames,
                                    Boolean(itemIsDir)
                                );
                                destPath = joinPath(destRoot, uniqueName);
                            } else {
                                destPath = chosen
                                    ? joinPath(destRoot, chosen)
                                    : await generateUniqueDestPath(destRoot, fileName);
                            }
                        } else if (resolution.action === 'rename_original') {
                            const origNewName = (resolution.customName || '').trim();
                            if (!origNewName) continue;
                            if (destIsSftp) {
                                await renameSftpItem(destPath, origNewName, itemIsDir);
                            } else {
                                await invoke('rename', {
                                    oldPath: destPath,
                                    newPath: joinPath(destRoot, origNewName),
                                });
                                preExistingLowerNames.delete(lowerFileName);
                                claimedLowerNames.delete(lowerFileName);
                                existingDirLowerNames.delete(lowerFileName);
                                existingFileLowerNames.delete(lowerFileName);
                                const origLower = origNewName.toLowerCase();
                                preExistingLowerNames.add(origLower);
                                claimedLowerNames.add(origLower);
                            }
                        }
                    }

                    if (sourceIsSftp || destIsSftp) {
                        if (sourceIsSftp && destIsSftp) {
                            const copied = await copySftpItem(sourcePath, destPath, itemIsDir);
                            if (copied) anySucceeded = true;
                        } else if (sourceIsSftp && !destIsSftp) {
                            const downloaded = await downloadSftpItem(sourcePath, destPath, itemIsDir);
                            if (downloaded) {
                                claimedLowerNames.add(getFileName(destPath).toLowerCase());
                                anySucceeded = true;
                            }
                        } else {
                            const uploaded = await uploadSftpItem(sourcePath, destPath, itemIsDir);
                            if (uploaded) anySucceeded = true;
                        }
                    } else {
                        const opId = startOperation({
                            kind: 'copy',
                            title: fileName,
                            subtitle: `→ ${destRoot}`,
                            itemsTotal: 1,
                        });
                        try {
                            await runQueuedOrImmediate(opId, () =>
                                invoke('copy_file_or_dir', {
                                    sourcePath: sourcePath,
                                    destinationPath: destPath,
                                    ...(opId ? { operationId: opId } : {}),
                                    ...(shouldAtomicOverwrite ? { overwrite: true } : {}),
                                })
                            );
                            finishOperation(opId, 'done');
                            const finalCreatedLower = getFileName(destPath).toLowerCase();
                            if (
                                !shouldAtomicOverwrite &&
                                !wasReplaceTrash &&
                                !preExistingLowerNames.has(finalCreatedLower)
                            ) {
                                createdLocalCopies.push(destPath);
                            }
                            claimedLowerNames.add(finalCreatedLower);
                            if (itemIsDir) {
                                existingDirLowerNames.add(finalCreatedLower);
                            } else {
                                existingFileLowerNames.add(finalCreatedLower);
                            }
                            anySucceeded = true;
                        } catch (copyErr) {
                            if (isOperationCancelledError(copyErr)) {
                                finishOperation(opId, 'cancelled');
                                continue;
                            }
                            finishOperation(opId, 'error', copyErr.message || copyErr);
                            throw copyErr;
                        }
                    }
                }
            }

            // For internal cut operations, only remove items that were actually moved
            if (activeOperation === 'cut' && !usingSystemClipboard) {
                if (remainingCutItems.length === 0) {
                    setClipboard({ items: [], operation: null });
                } else {
                    setClipboard({ items: remainingCutItems, operation: 'cut' });
                }
            }

            if (movedLocalPairs.length > 0) {
                pushUndo({ type: 'move', moves: movedLocalPairs });
            } else if (createdLocalCopies.length > 0) {
                pushUndo({ type: 'copy', createdPaths: createdLocalCopies });
            }

            if (anySucceeded && currentPath) {
                await loadDirectory(currentPath);
            }
        } catch (error) {
            if (!isOperationCancelledError(error)) {
                console.error('Paste operation failed:', error);
                showError(`Failed to paste: ${error.message || error}`);
            }
        }
    }, [clipboard, currentPath, currentDirData, loadDirectory, isSftpPath, copySftpItem, moveSftpItem, deleteSftpItem, renameSftpItem, downloadSftpItem, uploadSftpItem, generateUniqueDestPath, startOperation, finishOperation, runQueuedOrImmediate, resolveConflict, pushUndo, t]);

    const isDeletingRef = useRef(false);

    // Delete items (batch without reloading on every item)
    const deleteItems = useCallback(async (items) => {
        if (!items.length || isDeletingRef.current) return;

        isDeletingRef.current = true;
        try {
            if (settings?.confirm_delete !== false) {
                const itemNames = items.map(item => item.name).join(', ');
                const confirmMessage = `Are you sure you want to move ${items.length === 1 ? itemNames : `${items.length} items`} to trash?`;

                // Use custom confirm dialog
                const shouldDelete = await showConfirm(confirmMessage, 'Move to Trash');
                if (!shouldDelete) return;
            }

            // Deduplicate and drop child paths whose ancestor is already being deleted
            const uniqueItems = [];
            const seenPaths = new Set();
            for (const item of items) {
                if (!item?.path || seenPaths.has(item.path)) continue;
                seenPaths.add(item.path);
                uniqueItems.push(item);
            }
            const topLevelItems = uniqueItems.filter((item) =>
                !uniqueItems.some((other) => other !== item && isPathOrDescendant(item.path, other.path))
            );

            setIsProcessing(true);
            const hasLocalItems = topLevelItems.some((item) => !isSftpPath(item.path));
            const opId = hasLocalItems
                ? startOperation({
                    kind: 'delete',
                    title: topLevelItems.length === 1
                        ? (topLevelItems[0].name || getFileName(topLevelItems[0].path))
                        : `${topLevelItems.length} items`,
                    subtitle: currentPath || '',
                    itemsTotal: topLevelItems.length,
                })
                : '';
            try {
                let anyDeleted = false;
                let doneCount = 0;
                const sftpItems = topLevelItems.filter((item) => isSftpPath(item.path));
                const localItems = topLevelItems.filter((item) => !isSftpPath(item.path));

                for (const item of sftpItems) {
                    const ok = await moveToTrash(item.path, { skipReload: true });
                    if (ok) {
                        anyDeleted = true;
                    }
                    doneCount += 1;
                }

                if (localItems.length === 1) {
                    const ok = await moveToTrash(localItems[0].path, { skipReload: true });
                    if (ok) {
                        anyDeleted = true;
                    }
                    doneCount += 1;
                    if (opId) {
                        updateOperation(opId, { itemsDone: doneCount, currentItem: localItems[0].name });
                    }
                } else if (localItems.length >= 2) {
                    const localPaths = localItems.map((it) => it.path);
                    try {
                        await invoke('move_items_to_trash', { paths: localPaths });
                        anyDeleted = true;
                        doneCount += localItems.length;
                        if (opId) {
                            updateOperation(opId, {
                                itemsDone: doneCount,
                                currentItem: localItems[localItems.length - 1].name,
                            });
                        }
                        clearSelection?.();
                    } catch (batchErr) {
                        const errMsg = formatErrorMessage(batchErr);
                        console.error('Batch move_items_to_trash failed:', batchErr);
                        showError(`Failed to move items to trash: ${errMsg}`);
                        if (
                            localPaths.some((p) => isWindowsPlatform(p)) &&
                            isFileSharingViolationError(batchErr)
                        ) {
                            openFileLockersModal({
                                paths: localPaths,
                                errorContext: errMsg,
                                onRetry: async () => {
                                    await invoke('move_items_to_trash', { paths: localPaths });
                                    clearSelection?.();
                                    if (currentPath) {
                                        await loadDirectory(currentPath);
                                    }
                                },
                            });
                        }
                    }
                }

                if (opId) {
                    finishOperation(opId, anyDeleted ? 'done' : 'error');
                }
                if (anyDeleted && currentPath) {
                    await loadDirectory(currentPath);
                }
            } catch (error) {
                if (opId) {
                    finishOperation(opId, 'error', error.message || error);
                }
                console.error('Delete operation failed:', error);
                showError(`Failed to delete: ${error.message || error}`);
            } finally {
                setIsProcessing(false);
            }
        } finally {
            isDeletingRef.current = false;
        }
    }, [moveToTrash, clearSelection, settings?.confirm_delete, currentPath, loadDirectory, isSftpPath, startOperation, updateOperation, finishOperation]);

    // Rename item - dispatch event to open rename modal
    const renameItem = useCallback((item) => {
        document.dispatchEvent(new CustomEvent('open-rename-modal', {
            detail: { item }
        }));
    }, []);

    // Zip items
    const zipItems = useCallback(async (items) => {
        if (!items.length) return;

        // Check if we're working with SFTP items
        const isSftpItems = items.some(item => isSftpPath(item.path));
        const isAllSftp = items.every(item => isSftpPath(item.path));
        
        if (isSftpItems && !isAllSftp) {
            showError('Cannot mix SFTP and local files in the same archive');
            return;
        }

        let destinationPath = null;
        let zipName = null;

        if (items.length === 1) {
            // For single item, use its name as base for zip name
            const item = items[0];
            const baseName = item.name;
            zipName = `${baseName}.zip`;
        } else {
            // For multiple items, generate a unique archive name without blocking on window.prompt
            const uniqueArchivePath = await generateUniqueDestPath(currentPath, 'archive.zip');
            zipName = getFileName(uniqueArchivePath) || `archive_${Date.now()}.zip`;
        }

        if (isAllSftp) {
            // Handle SFTP items
            destinationPath = joinPath(currentPath, zipName);
            
            setIsProcessing(true);
            try {
                // For SFTP items, we need to download them first, create zip locally, then upload
                const tempPaths = [];
                
                for (const item of items) {
                    const tempPath = await downloadAndOpenSftpFile(item.path, false);
                    if (!tempPath) {
                        throw new Error(`Failed to download ${item.name} for zipping`);
                    }
                    tempPaths.push(tempPath);
                }
                
                // Create temp zip file in the same directory as downloaded SFTP temp files
                const tempDir = getDirectoryPath(tempPaths[0]);
                const tempZipPath = joinPath(tempDir, zipName);
                
                // Create zip from downloaded files
                await invoke('zip', {
                    sourcePaths: tempPaths,
                    destinationPath: tempZipPath
                });
                
                // Upload zip back to SFTP if current path is SFTP
                if (isSftpPath(currentPath)) {
                    const parsed = parseSftpPath(currentPath);
                    if (parsed && parsed.connection) {
                        showSuccess(`ZIP created locally at: ${tempZipPath}. SFTP upload not yet implemented.`);
                    }
                } else {
                    await invoke('copy_file_or_dir', {
                        sourcePath: tempZipPath,
                        destinationPath: destinationPath
                    });
                    await invoke('cleanup_sftp_temp_files').catch(() => {});
                    showSuccess(`Successfully created ${zipName}`);
                }
                
                await loadDirectory(currentPath);
            } catch (error) {
                console.error('SFTP zip operation failed:', error);
                showError(`Failed to create zip: ${error.message || error}`);
            } finally {
                setIsProcessing(false);
            }
        } else {
            // Handle local items (original logic)
            const sourcePaths = items.map(item => item.path);
            destinationPath = joinPath(currentPath, zipName);
            
            setIsProcessing(true);
            const opId = startOperation({
                kind: 'archive',
                title: getFileName(destinationPath) || zipName,
                subtitle: `${sourcePaths.length} items`,
                itemsTotal: sourcePaths.length,
            });
            try {
                await invoke('zip', {
                    sourcePaths: sourcePaths,
                    destinationPath: destinationPath
                });
                finishOperation(opId, 'done');

                await loadDirectory(currentPath);
                showSuccess(`Successfully created ${getFileName(destinationPath)}`);
            } catch (error) {
                finishOperation(opId, 'error', error.message || error);
                console.error('Zip operation failed:', error);
                showError(`Failed to create zip: ${error.message || error}`);
            } finally {
                setIsProcessing(false);
            }
        }
    }, [currentPath, loadDirectory, isSftpPath, downloadAndOpenSftpFile, parseSftpPath, generateUniqueDestPath, startOperation, finishOperation]);

    // Extract local archive or selected archive entries
    const extractArchiveItems = useCallback(async (archiveFilePath, destinationDir, entryPaths = null, refreshCallback = null) => {
        if (!archiveFilePath || !destinationDir) return;
        const title = entryPaths && entryPaths.length === 1
            ? getFileName(entryPaths[0])
            : (entryPaths && entryPaths.length > 1
                ? `${entryPaths.length} ${t('common.items', 'items')}`
                : (getFileName(archiveFilePath) || archiveFilePath));
        const opId = startOperation({
            kind: 'archive',
            title,
            subtitle: `→ ${destinationDir}`,
            ...(entryPaths && entryPaths.length > 0 ? { itemsTotal: entryPaths.length } : {}),
        });
        try {
            await runQueuedOrImmediate(opId, () =>
                invoke('extract_archive_entries', {
                    archivePath: archiveFilePath,
                    ...(entryPaths && entryPaths.length > 0 ? { entryPaths } : {}),
                    destinationDir,
                    overwrite: false,
                    ...(opId ? { operationId: opId } : {}),
                })
            );
            finishOperation(opId, 'done');
            showSuccess(`Successfully extracted ${title}`);
            if (typeof refreshCallback === 'function') {
                refreshCallback();
            } else if (currentPath && isSameDirectoryPath(destinationDir, currentPath)) {
                await loadDirectory(currentPath);
            }
        } catch (error) {
            if (isOperationCancelledError(error)) {
                finishOperation(opId, 'cancelled');
                return;
            }
            finishOperation(opId, 'error', error?.message || error);
            console.error('Archive extraction failed:', error);
            showError(`Failed to extract: ${error?.message || error}`);
        }
    }, [currentPath, loadDirectory, startOperation, finishOperation, runQueuedOrImmediate, t]);

    // Unzip item (SFTP zip fallback + multi-format local archive extraction)
    const unzipItem = useCallback(async (item, destinationDir = null, refreshCallback = null) => {
        if (!item?.path) return;

        if (!isSftpPath(item.path) && isBrowsableArchiveFile(item.name)) {
            const targetDir = destinationDir || currentPath || getDirectoryPath(item.path);
            await extractArchiveItems(item.path, targetDir, null, refreshCallback);
            return;
        }

        if (!item.name.toLowerCase().endsWith('.zip')) return;

        setIsProcessing(true);
        const opId = startOperation({
            kind: 'archive',
            title: item.name,
            subtitle: currentPath || '',
        });
        try {
            if (isSftpPath(item.path)) {
                // Handle SFTP zip files - download first, then extract
                console.log('📡 SFTP zip file detected, downloading for extraction...');
                const tempZipPath = await downloadAndOpenSftpFile(item.path, false);
                if (!tempZipPath) {
                    throw new Error('Failed to download SFTP zip file for extraction');
                }
                
                // Extract to temp directory in the same OS temp dir as tempZipPath
                const tempExtractPath = joinPath(getDirectoryPath(tempZipPath), 'extracted_' + Date.now());
                
                await invoke('unzip', {
                    zipPaths: [tempZipPath],
                    destinationPath: tempExtractPath
                });
                
                // For now, we'll extract locally and notify user
                // TODO: Implement upload of extracted files back to SFTP
                showSuccess(`ZIP extracted locally to: ${tempExtractPath}. SFTP upload of extracted files not yet implemented.`);
            } else {
                // Handle local zip files (original logic)
                await invoke('unzip', {
                    zipPaths: [item.path],
                    destinationPath: currentPath
                });
                showSuccess(`Successfully extracted ${item.name}`);
            }

            finishOperation(opId, 'done');
            await loadDirectory(currentPath);
        } catch (error) {
            finishOperation(opId, 'error', error.message || error);
            console.error('Unzip operation failed:', error);
            showError(`Failed to extract: ${error.message || error}`);
        } finally {
            setIsProcessing(false);
        }
    }, [currentPath, loadDirectory, isSftpPath, downloadAndOpenSftpFile, startOperation, finishOperation]);

    // Generate hash for a file - VERBESSERT MIT DEBUG
    const generateHash = useCallback(async (item) => {
        console.log('🔧 generateHash called with:', item?.name, item?.path);

        if (!item || item.isDirectory || 'sub_file_count' in item) {
            console.log('❌ Item invalid for hash generation');
            showError('Hash generation is only available for files.');
            return;
        }

        console.log('🚀 Starting hash generation...');
        setIsProcessing(true);

        try {
            let hashPath = item.path;
            
            // Handle SFTP files by downloading them first
            if (isSftpPath(item.path)) {
                console.log('📡 SFTP file detected, downloading for hash generation...');
                const tempPath = await downloadAndOpenSftpFile(item.path, false);
                if (!tempPath) {
                    throw new Error('Failed to download SFTP file for hash generation');
                }
                hashPath = tempPath;
                console.log('✅ SFTP file downloaded to:', hashPath);
            }
            
            console.log('📞 Calling Tauri invoke gen_hash_and_return_string...');
            const hash = await invoke('gen_hash_and_return_string', { path: hashPath });

            console.log('✅ Hash generated:', hash.substring(0, 20) + '...');

            // Try to copy hash to clipboard, with fallback if it fails
            try {
                await navigator.clipboard.writeText(hash);
                showSuccess(`Hash generated and copied to clipboard: ${hash.substring(0, 16)}...`);
            } catch (clipboardError) {
                console.warn('📋 Clipboard access failed, showing hash display modal instead:', clipboardError);
                
                // Show the hash in a modal for manual copying
                const event = new CustomEvent('open-hash-display-modal', {
                    detail: { hash: hash, fileName: item.name }
                });
                document.dispatchEvent(event);
            }
        } catch (error) {
            console.error('💥 Hash generation failed:', error);
            showError(`Failed to generate hash: ${error.message || error}`);
        } finally {
            setIsProcessing(false);
        }
    }, [isSftpPath, downloadAndOpenSftpFile]);

    // Generate hash and save to file - VERBESSERT MIT DEBUG
    const generateHashToFile = useCallback(async (item) => {
        console.log('🔧 generateHashToFile called with:', item?.name);

        if (!item || item.isDirectory || 'sub_file_count' in item) {
            console.log('❌ Item invalid for hash file generation');
            showError('Hash generation is only available for files.');
            return;
        }

        // For SFTP files, we need to modify the item to use downloaded path for hash generation
        let processedItem = item;
        
        if (isSftpPath(item.path)) {
            console.log('📡 SFTP file detected for hash file generation...');
            setIsProcessing(true);
            try {
                const tempPath = await downloadAndOpenSftpFile(item.path, false);
                if (!tempPath) {
                    throw new Error('Failed to download SFTP file for hash generation');
                }
                // Create a modified item with the temp path for hash generation
                processedItem = {
                    ...item,
                    path: tempPath,
                    originalPath: item.path // Keep original path for reference
                };
                console.log('✅ SFTP file downloaded for hash generation:', tempPath);
            } catch (error) {
                console.error('Failed to download SFTP file for hash generation:', error);
                showError(`Failed to download SFTP file: ${error.message || error}`);
                setIsProcessing(false);
                return;
            } finally {
                setIsProcessing(false);
            }
        }

        console.log('📤 Dispatching open-hash-file-modal event...');

        // Dispatch event to open hash file modal
        const event = new CustomEvent('open-hash-file-modal', {
            detail: { item: processedItem },
            bubbles: true
        });

        document.dispatchEvent(event);
        console.log('✅ Event dispatched successfully');
    }, [isSftpPath, downloadAndOpenSftpFile]);

    // Compare file with hash - VERBESSERT MIT DEBUG
    const compareHash = useCallback(async (item) => {
        console.log('🔧 compareHash called with:', item?.name);

        if (!item || item.isDirectory || 'sub_file_count' in item) {
            console.log('❌ Item invalid for hash comparison');
            showError('Hash comparison is only available for files.');
            return;
        }

        // For SFTP files, we need to modify the item to use downloaded path for hash comparison
        let processedItem = item;
        
        if (isSftpPath(item.path)) {
            console.log('📡 SFTP file detected for hash comparison...');
            setIsProcessing(true);
            try {
                const tempPath = await downloadAndOpenSftpFile(item.path, false);
                if (!tempPath) {
                    throw new Error('Failed to download SFTP file for hash comparison');
                }
                // Create a modified item with the temp path for hash comparison
                processedItem = {
                    ...item,
                    path: tempPath,
                    originalPath: item.path // Keep original path for reference
                };
                console.log('✅ SFTP file downloaded for hash comparison:', tempPath);
            } catch (error) {
                console.error('Failed to download SFTP file for hash comparison:', error);
                showError(`Failed to download SFTP file: ${error.message || error}`);
                setIsProcessing(false);
                return;
            } finally {
                setIsProcessing(false);
            }
        }

        console.log('📤 Dispatching open-hash-compare-modal event...');

        // Dispatch event to open hash compare modal
        const event = new CustomEvent('open-hash-compare-modal', {
            detail: { item: processedItem },
            bubbles: true
        });

        document.dispatchEvent(event);
        console.log('✅ Event dispatched successfully');
    }, [isSftpPath, downloadAndOpenSftpFile]);

    // Get current folder metadata by loading parent directory
    const getCurrentFolderMetadata = useCallback(async (folderPath) => {
        if (!folderPath) return null;

        const folderName = getFileName(folderPath) || folderPath;

        if (isRootPath(folderPath) || isSftpPath(folderPath) || isArchivePath(folderPath)) {
            return {
                name: folderName || 'Root',
                path: folderPath,
                isDirectory: true,
                sub_file_count: 0,
                sub_dir_count: 0,
                is_symlink: false,
                access_rights_as_string: 'rwxr-xr-x',
                access_rights_as_number: 16877,
                size_in_bytes: 0,
                created: new Date().toISOString().replace('T', ' ').split('.')[0],
                last_modified: new Date().toISOString().replace('T', ' ').split('.')[0],
                accessed: new Date().toISOString().replace('T', ' ').split('.')[0]
            };
        }

        try {
            const parentPath = getDirectoryPath(folderPath);
            if (!parentPath || parentPath === folderPath) {
                return null;
            }

            // Load parent directory to get metadata for current folder
            const parentContent = await invoke('open_directory', { path: parentPath });
            const parentData = JSON.parse(parentContent);

            // Find current folder in parent directory listing
            const currentFolderMeta = parentData.directories?.find(dir => dir.name === folderName);

            if (currentFolderMeta) {
                return currentFolderMeta;
            }

            return {
                name: folderName || 'Root',
                path: folderPath,
                isDirectory: true,
                sub_file_count: 0,
                sub_dir_count: 0,
                is_symlink: false,
                access_rights_as_string: 'rwxr-xr-x',
                access_rights_as_number: 16877,
                size_in_bytes: 0,
                created: new Date().toISOString().replace('T', ' ').split('.')[0],
                last_modified: new Date().toISOString().replace('T', ' ').split('.')[0],
                accessed: new Date().toISOString().replace('T', ' ').split('.')[0]
            };
        } catch (error) {
            console.error('Failed to get folder metadata:', error);

            return {
                name: folderName || 'Root',
                path: folderPath,
                isDirectory: true,
                sub_file_count: 0,
                sub_dir_count: 0,
                is_symlink: false,
                access_rights_as_string: 'rwxr-xr-x',
                access_rights_as_number: 16877,
                size_in_bytes: 0,
                created: new Date().toISOString().replace('T', ' ').split('.')[0],
                last_modified: new Date().toISOString().replace('T', ' ').split('.')[0],
                accessed: new Date().toISOString().replace('T', ' ').split('.')[0]
            };
        }
    }, [isSftpPath]);

    // Show properties - dispatch event to open details panel
    const showProperties = useCallback(async (item) => {
        // Only resolve folder metadata when item is a folder path string (never for 0-byte files or empty folders)
        if (typeof item === 'string') {
            try {
                const folderMetadata = await getCurrentFolderMetadata(item);
                if (folderMetadata) {
                    document.dispatchEvent(new CustomEvent('select-item', {
                        detail: { item: folderMetadata }
                    }));
                    document.dispatchEvent(new CustomEvent('show-properties', {
                        detail: { item: folderMetadata }
                    }));
                    return;
                }
            } catch (error) {
                console.error('Failed to get folder metadata for properties:', error);
            }
        }

        // Dispatch original item
        document.dispatchEvent(new CustomEvent('select-item', {
            detail: { item }
        }));
        document.dispatchEvent(new CustomEvent('show-properties', {
            detail: { item }
        }));
    }, [getCurrentFolderMetadata]);

    // Generate menu items
    const getMenuItemsForContext = useCallback((contextTarget, overrideSelectedItems = null, overrideSysHasFiles = null, contextOptions = null) => {
        const effectiveDir = contextOptions?.panePath || currentPath;
        const onRefreshPane = contextOptions?.onRefresh || null;
        const isDirectory = contextTarget && (contextTarget.isDirectory || ('sub_file_count' in contextTarget));
        const isFile = contextTarget && !isDirectory;
        const effectiveSysHasFiles = overrideSysHasFiles !== null ? overrideSysHasFiles : systemClipboardHasFiles;
        const hasClipboard = clipboard.items.length > 0 || effectiveSysHasFiles;
        const inArchiveDir = Boolean(
            (effectiveDir && isArchivePath(effectiveDir)) ||
            (contextTarget?.path && isArchivePath(contextTarget.path))
        );
        const isLocalBrowsableArchive = Boolean(
            contextTarget &&
            !isDirectory &&
            !inArchiveDir &&
            !isSftpPath(contextTarget.path) &&
            isBrowsableArchiveFile(contextTarget.name)
        );
        const isSftpZipFile = Boolean(
            contextTarget &&
            !isDirectory &&
            isSftpPath(contextTarget.path) &&
            contextTarget.name?.toLowerCase().endsWith('.zip')
        );
        const effectiveSelectedItems = Array.isArray(overrideSelectedItems) ? overrideSelectedItems : selectedItems;
        const selectionCount = contextTarget ? (effectiveSelectedItems.length || 1) : 0;

        // Empty space context menu inside an archive virtual folder (read-only)
        if (!contextTarget && inArchiveDir) {
            const parsedDir = parseArchivePath(effectiveDir);
            const parentHostDir = parsedDir ? getDirectoryPath(parsedDir.archivePath) : null;
            return [
                ...(parsedDir && parentHostDir ? [{
                    id: 'extract-to-parent',
                    label: t('archive.extractToParent', 'Extract to Parent Folder'),
                    icon: 'extract',
                    disabled: isProcessing,
                    action: () => extractArchiveItems(
                        parsedDir.archivePath,
                        parentHostDir,
                        parsedDir.innerPath ? [parsedDir.innerPath] : null
                    )
                }, { type: 'separator' }] : []),
                {
                    id: 'properties',
                    label: 'Properties',
                    icon: 'properties',
                    action: () => showProperties(effectiveDir)
                },
                { type: 'separator' },
                {
                    id: 'refresh',
                    label: 'Refresh',
                    icon: 'refresh',
                    action: () => (onRefreshPane ? onRefreshPane() : loadDirectory(effectiveDir))
                }
            ];
        }

        // Empty space context menu
        if (!contextTarget) {
            return [
                ...(canUndo ? [
                    {
                        id: 'undo',
                        label: `${t('undo.menuLabel', 'Undo')} (Ctrl+Z)`,
                        icon: 'undo',
                        disabled: isProcessing || isUndoing,
                        action: () => performUndo()
                    },
                    { type: 'separator' }
                ] : []),
                {
                    id: 'paste',
                    label: 'Paste',
                    icon: 'paste',
                    disabled: !hasClipboard || isProcessing,
                    action: () => pasteFromClipboard(effectiveDir)
                },
                { type: 'separator' },
                {
                    id: 'new-folder',
                    label: 'New Folder',
                    icon: 'folder',
                    action: () => {
                        document.dispatchEvent(new CustomEvent('create-folder'));
                    }
                },
                {
                    id: 'new-file',
                    label: 'New File',
                    icon: 'file',
                    action: () => {
                        document.dispatchEvent(new CustomEvent('create-file'));
                    }
                },
                { type: 'separator' },
                ...(!inArchiveDir && effectiveDir && !isSftpPath(effectiveDir) ? [{
                    id: 'analyze-space',
                    label: t('diskUsage.analyzeSpace', 'Analyze Space'),
                    icon: 'search',
                    disabled: isProcessing,
                    action: () => {
                        document.dispatchEvent(new CustomEvent('open-disk-usage-modal', {
                            detail: { path: effectiveDir }
                        }));
                    }
                }] : []),
                {
                    id: 'properties',
                    label: 'Properties',
                    icon: 'properties',
                    action: () => showProperties(effectiveDir)
                },
                { type: 'separator' },
                {
                    id: 'refresh',
                    label: 'Refresh',
                    icon: 'refresh',
                    action: () => (onRefreshPane ? onRefreshPane() : loadDirectory(effectiveDir))
                }
            ];
        }

        // File/folder context menu
        const targetItems = selectionCount > 1 ? effectiveSelectedItems : [contextTarget];

        // Context menu for entries INSIDE an archive virtual folder (read-only + Copy / Extract)
        if (inArchiveDir) {
            const parsedTarget = parseArchivePath(contextTarget.path);
            const parentHostDir = parsedTarget ? getDirectoryPath(parsedTarget.archivePath) : null;
            const selectedEntryPaths = targetItems
                .map((item) => parseArchivePath(item.path)?.innerPath)
                .filter(Boolean);

            const archiveMenu = [];
            if (isDirectory && selectionCount === 1) {
                archiveMenu.push({
                    id: 'open',
                    label: 'Open',
                    icon: 'open',
                    action: async () => {
                        await loadDirectory(contextTarget.path);
                        updateNavigationHistory(contextTarget.path);
                    }
                });
            }
            if (isFile && selectionCount === 1) {
                archiveMenu.push({
                    id: 'view-archive-text',
                    label: t('archive.viewText', 'View Text (F3)'),
                    icon: 'file',
                    disabled: isProcessing,
                    action: () => {
                        document.dispatchEvent(new CustomEvent('open-text-editor', {
                            detail: { item: contextTarget }
                        }));
                    }
                });
            }
            if (archiveMenu.length > 0) {
                archiveMenu.push({ type: 'separator' });
            }
            archiveMenu.push({
                id: 'copy',
                label: t('common.copy', 'Copy'),
                icon: 'copy',
                disabled: isProcessing,
                action: () => copyToClipboard(targetItems)
            });
            if (parsedTarget && parentHostDir && selectedEntryPaths.length > 0) {
                archiveMenu.push({
                    id: 'extract-to-parent',
                    label: t('archive.extractToParent', 'Extract to Parent Folder'),
                    icon: 'extract',
                    disabled: isProcessing,
                    action: () => extractArchiveItems(
                        parsedTarget.archivePath,
                        parentHostDir,
                        selectedEntryPaths
                    )
                });
            }
            archiveMenu.push(
                { type: 'separator' },
                {
                    id: 'copy-path',
                    label: 'Copy Path',
                    icon: 'copy',
                    disabled: selectionCount > 1 || isProcessing,
                    action: () => copyPath(contextTarget)
                },
                { type: 'separator' },
                {
                    id: 'properties',
                    label: 'Properties',
                    icon: 'properties',
                    disabled: selectionCount > 1,
                    action: () => showProperties(contextTarget)
                }
            );
            return archiveMenu;
        }

        const itemIsInFavorites = isInFavorites(contextTarget);

        const menuItems = [
            ...(isLocalBrowsableArchive && selectionCount === 1 ? [{
                id: 'open-archive',
                label: t('archive.openArchive', 'Open Archive'),
                icon: 'open',
                disabled: isProcessing,
                action: async () => {
                    const virtualRoot = buildArchivePath(contextTarget.path, '');
                    await loadDirectory(virtualRoot);
                    updateNavigationHistory(virtualRoot);
                }
            }] : []),
            {
                id: 'open',
                label: 'Open',
                icon: 'open',
                disabled: selectionCount > 1,
                action: async () => {
                    if (isDirectory) {
                        await loadDirectory(contextTarget.path);
                        updateNavigationHistory(contextTarget.path);
                    } else if (isLocalBrowsableArchive) {
                        const virtualRoot = buildArchivePath(contextTarget.path, '');
                        await loadDirectory(virtualRoot);
                        updateNavigationHistory(virtualRoot);
                    } else {
                        try {
                            // Handle SFTP files differently - download and open locally
                            if (isSftpPath(contextTarget.path)) {
                                await downloadAndOpenSftpFile(contextTarget.path);
                            } else {
                                // Regular local file - open with default app
                                await invoke('open_in_default_app', { path: contextTarget.path });
                            }
                        } catch (error) {
                            console.error('Failed to open file:', error);
                            showError(`Failed to open file: ${error.message || error}`);
                        }
                    }
                }
            },
            ...(isFile && selectionCount === 1 ? [
                ...(typeof navigator !== 'undefined' && /Win/i.test(navigator.platform || navigator.userAgent || '') && !isSftpPath(contextTarget.path) ? [{
                    id: 'open-with',
                    label: 'Open with...',
                    icon: 'open',
                    disabled: isProcessing,
                    action: async () => {
                        try {
                            await invoke('open_with_dialog', { path: contextTarget.path });
                        } catch (error) {
                            console.error('Failed to open Open With dialog:', error);
                            showError(`Failed to open with dialog: ${error.message || error}`);
                        }
                    }
                }] : []),
                {
                    id: 'open-text-editor',
                    label: 'View / Edit (F3)',
                    icon: 'file',
                    disabled: isProcessing,
                    action: () => {
                        document.dispatchEvent(new CustomEvent('open-text-editor', {
                            detail: { item: contextTarget }
                        }));
                    }
                }
            ] : []),
            { type: 'separator' },
            {
                id: 'copy',
                label: 'Copy',
                icon: 'copy',
                disabled: isProcessing,
                action: () => copyToClipboard(targetItems)
            },
            {
                id: 'cut',
                label: 'Cut',
                icon: 'cut',
                disabled: isProcessing,
                action: () => cutToClipboard(targetItems)
            },
            {
                id: 'paste',
                label: 'Paste',
                icon: 'paste',
                disabled: !hasClipboard || !isDirectory || isProcessing,
                action: () => pasteFromClipboard(contextTarget.path)
            },
            { type: 'separator' },
            {
                id: 'copy-path',
                label: 'Copy Path',
                icon: 'copy',
                disabled: selectionCount > 1 || isProcessing,
                action: () => copyPath(contextTarget)
            },
            { type: 'separator' },
            {
                id: 'rename',
                label: 'Rename',
                icon: 'rename',
                disabled: selectionCount > 1 || isProcessing,
                action: () => renameItem(contextTarget)
            },
            ...(selectionCount >= 2 ? [{
                id: 'bulk-rename',
                label: t('bulkRename.menuLabel', 'Bulk Rename...'),
                icon: 'rename',
                disabled: isProcessing,
                action: () => {
                    document.dispatchEvent(new CustomEvent('open-bulk-rename-modal', {
                        detail: {
                            items: targetItems,
                            directoryData: effectiveDir === currentPath ? currentDirData : null,
                            directoryPath: effectiveDir,
                            onRefresh: onRefreshPane,
                        }
                    }));
                }
            }] : []),
            {
                id: 'delete',
                label: 'Delete',
                icon: 'delete',
                disabled: isProcessing,
                action: () => deleteItems(targetItems)
            },
            ...(!isSftpPath(contextTarget.path) && isWindowsPlatform(contextTarget.path) ? [{
                id: 'file-lockers',
                label: t('lockers.menuLabel', 'Who locks this?'),
                icon: 'search',
                disabled: isProcessing,
                action: () => {
                    const lockPaths = targetItems
                        .map((it) => it?.path)
                        .filter((p) => p && !isSftpPath(p) && !isArchivePath(p));
                    openFileLockersModal({ paths: lockPaths });
                }
            }] : [])
        ];

        // Add "Add as Template" for files only
        if (isFile && selectionCount === 1) {
            menuItems.push(
                { type: 'separator' },
                {
                    id: 'add-as-template',
                    label: 'Add as Template',
                    icon: 'template',
                    disabled: isProcessing,
                    action: () => addAsTemplate(contextTarget)
                }
            );
        }

        // Add archive extraction / compression options
        if ((isLocalBrowsableArchive || isSftpZipFile) && selectionCount === 1) {
            menuItems.push(
                { type: 'separator' },
                {
                    id: 'extract',
                    label: t('archive.extractHere', 'Extract Here'),
                    icon: 'extract',
                    disabled: isProcessing,
                    action: () => unzipItem(
                        contextTarget,
                        effectiveDir || getDirectoryPath(contextTarget.path),
                        onRefreshPane
                    )
                }
            );
        } else {
            menuItems.push(
                { type: 'separator' },
                {
                    id: 'compress',
                    label: selectionCount > 1 ? 'Add to Archive...' : 'Compress to ZIP',
                    icon: 'compress',
                    disabled: isProcessing,
                    action: () => zipItems(targetItems)
                }
            );
        }

        // Add hash options for files only - as submenu
        if (isFile && selectionCount === 1) {
            console.log('🔨 Adding hash submenu for file:', contextTarget.name);
            menuItems.push(
                { type: 'separator' },
                {
                    id: 'hash-options',
                    label: 'Hash',
                    icon: 'hash',
                    disabled: isProcessing,
                    submenu: [
                        {
                            id: 'generate-hash',
                            label: 'Generate & Copy to Clipboard',
                            icon: 'hash',
                            disabled: isProcessing,
                            action: () => {
                                console.log('🎯 Generate Hash clicked!', contextTarget?.name);
                                generateHash(contextTarget);
                            }
                        },
                        {
                            id: 'generate-hash-file',
                            label: 'Save Hash to File...',
                            icon: 'hash',
                            disabled: isProcessing,
                            action: () => {
                                console.log('🎯 Hash to File clicked!', contextTarget?.name);
                                generateHashToFile(contextTarget);
                            }
                        },
                        { type: 'separator' },
                        {
                            id: 'compare-hash',
                            label: 'Compare with Hash...',
                            icon: 'hash',
                            disabled: isProcessing,
                            action: () => {
                                console.log('🎯 Compare Hash clicked!', contextTarget?.name);
                                compareHash(contextTarget);
                            }
                        }
                    ]
                }
            );
        }

        // Add favorites option
        menuItems.push(
            { type: 'separator' },
            {
                id: itemIsInFavorites ? 'remove-from-favorites' : 'add-to-favorites',
                label: itemIsInFavorites ? 'Remove from Favorites' : 'Add to Favorites',
                icon: 'star',
                disabled: selectionCount > 1,
                action: () => {
                    if (itemIsInFavorites) {
                        removeFromFavorites(contextTarget.path);
                    } else {
                        addToFavorites(contextTarget);
                    }
                }
            }
        );

        if (isSftpPath(contextTarget.path) && selectionCount === 1) {
            menuItems.push(
                { type: 'separator' },
                {
                    id: 'change-permissions',
                    label: 'Change Permissions...',
                    icon: 'settings',
                    disabled: isProcessing,
                    action: () => {
                        document.dispatchEvent(new CustomEvent('open-permissions-modal', {
                            detail: { item: contextTarget }
                        }));
                    }
                }
            );
        }

        if (isDirectory && selectionCount === 1 && !inArchiveDir && !isSftpPath(contextTarget.path)) {
            menuItems.push(
                { type: 'separator' },
                {
                    id: 'analyze-space',
                    label: t('diskUsage.analyzeSpace', 'Analyze Space'),
                    icon: 'search',
                    disabled: isProcessing,
                    action: () => {
                        document.dispatchEvent(new CustomEvent('open-disk-usage-modal', {
                            detail: { path: contextTarget.path }
                        }));
                    }
                }
            );
        }

        // Add properties at the end
        menuItems.push(
            { type: 'separator' },
            {
                id: 'properties',
                label: 'Properties',
                icon: 'properties',
                disabled: selectionCount > 1,
                action: () => showProperties(contextTarget)
            }
        );

        return menuItems;
    }, [selectedItems, clipboard, systemClipboardHasFiles, isProcessing, canUndo, isUndoing, performUndo, currentPath, currentDirData, copyToClipboard, cutToClipboard, pasteFromClipboard, deleteItems, renameItem, loadDirectory, showProperties, addToFavorites, removeFromFavorites, updateNavigationHistory, zipItems, unzipItem, extractArchiveItems, isInFavorites, getCurrentFolderMetadata, generateHash, generateHashToFile, compareHash, copyPath, addAsTemplate, isSftpPath, downloadAndOpenSftpFile, parseSftpPath, t]);

    // Open context menu
    const openContextMenu = useCallback((e, contextTarget = null, overrideSelectedItems = null, contextOptions = null) => {
        e.preventDefault();

        console.log('🎯 Opening context menu for:', contextTarget?.name || 'empty space');

        const menuItems = getMenuItemsForContext(contextTarget, overrideSelectedItems, null, contextOptions);

        setPosition({ x: e.clientX, y: e.clientY });
        setTarget(contextTarget);
        setItems(menuItems);
        setIsOpen(true);

        refreshSystemClipboard().then(({ hasFiles }) => {
            setItems(getMenuItemsForContext(contextTarget, overrideSelectedItems, hasFiles, contextOptions));
        }).catch(() => {});
    }, [getMenuItemsForContext, refreshSystemClipboard]);

    // Close context menu
    const closeContextMenu = useCallback(() => {
        setIsOpen(false);
    }, []);

    const contextValue = {
        isOpen,
        position,
        target,
        items,
        clipboard,
        systemClipboardHasFiles,
        isProcessing,
        openContextMenu,
        closeContextMenu,
        removeFromFavorites, // Export this for Sidebar to use
        copyToClipboard,
        cutToClipboard,
        pasteFromClipboard,
        deleteItems,
        renameItem,
        showProperties,
    };

    return (
        <ContextMenuContext.Provider value={contextValue}>
            {children}
        </ContextMenuContext.Provider>
    );
}

export const useContextMenu = () => {
    const context = useContext(ContextMenuContext);
    if (!context) {
        throw new Error('useContextMenu must be used within a ContextMenuProvider');
    }
    return context;
};