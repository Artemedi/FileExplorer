import React, { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo, useContext } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useFileSystem } from '../../providers/FileSystemProvider';
import { useHistory } from '../../providers/HistoryProvider';
import { useSettings } from '../../providers/SettingsProvider';
import { useSftp } from '../../providers/SftpProvider';
import { useOperations } from '../../providers/OperationsProvider';
import { useUndo } from '../../providers/UndoProvider';
import { useTranslation } from '../../i18n';
import { getDirectoryPath, getFileName, isRootPath, joinPath, normalizePath, disambiguateCopyEntryName } from '../../utils/pathUtils';
import {
    isArchivePath,
    parseArchivePath,
    buildArchivePath,
    getArchiveParentPath,
    isBrowsableArchiveFile,
} from '../../utils/archivePaths';
import { showSuccess, showError, showConfirm, showInfo } from '../../utils/NotificationSystem';
import { requestConflictResolution } from '../../utils/conflictResolver';
import { formatErrorMessage } from '../../utils/formatters';
import {
    isFileSharingViolationError,
    isOperationCancelledError,
    isWindowsPlatform,
    openFileLockersModal,
} from '../../utils/fileLockUtils';
import FileList from './FileList';
import { ExplorerTabsContext } from '../tabs/TabManager';
import './dualPane.css';

const isSameNormalizedPath = (pathA, pathB, isSftp) => {
    const normA = normalizePath(pathA);
    const normB = normalizePath(pathB);
    if (!normA || !normB) return false;
    return isSftp ? normA === normB : normA.toLowerCase() === normB.toLowerCase();
};

const patchDirectoryChildCounts = (prev, counts) => {
    if (!prev || !Array.isArray(prev.directories) || !counts || typeof counts !== 'object') {
        return prev;
    }
    let changed = false;
    const nextDirectories = prev.directories.map((dir) => {
        if (dir && Object.prototype.hasOwnProperty.call(counts, dir.path)) {
            const pair = counts[dir.path];
            if (Array.isArray(pair) && pair.length >= 2) {
                const [sub_file_count, sub_dir_count] = pair;
                if (dir.sub_file_count !== sub_file_count || dir.sub_dir_count !== sub_dir_count) {
                    changed = true;
                    return { ...dir, sub_file_count, sub_dir_count };
                }
            }
        }
        return dir;
    });
    return changed ? { ...prev, directories: nextDirectories } : prev;
};

/**
 * Compares two directory listings by entry name (case-insensitive on local filesystems),
 * file size, and last_modified timestamp.
 */
const computeDirectoryDiff = (leftData, rightData, caseInsensitive = true) => {
    const leftDiffPaths = new Set();
    const rightDiffPaths = new Set();
    let leftOnlyCount = 0;
    let rightOnlyCount = 0;
    let modifiedCount = 0;
    let identicalCount = 0;

    if (!leftData || !rightData) {
        return { leftDiffPaths, rightDiffPaths, leftOnlyCount, rightOnlyCount, modifiedCount, identicalCount };
    }

    const keyOf = (name) => (caseInsensitive ? String(name || '').toLowerCase() : String(name || ''));

    const leftDirs = new Map((leftData.directories || []).map(d => [keyOf(d.name), d]));
    const rightDirs = new Map((rightData.directories || []).map(d => [keyOf(d.name), d]));

    for (const [key, dir] of leftDirs) {
        if (!rightDirs.has(key)) {
            leftDiffPaths.add(dir.path);
            leftOnlyCount++;
        } else {
            identicalCount++;
        }
    }
    for (const [key, dir] of rightDirs) {
        if (!leftDirs.has(key)) {
            rightDiffPaths.add(dir.path);
            rightOnlyCount++;
        }
    }

    const leftFiles = new Map((leftData.files || []).map(f => [keyOf(f.name), f]));
    const rightFiles = new Map((rightData.files || []).map(f => [keyOf(f.name), f]));

    for (const [key, file] of leftFiles) {
        const match = rightFiles.get(key);
        if (!match) {
            leftDiffPaths.add(file.path);
            leftOnlyCount++;
        } else if (
            file.size_in_bytes !== match.size_in_bytes ||
            (file.last_modified && match.last_modified && file.last_modified !== match.last_modified)
        ) {
            leftDiffPaths.add(file.path);
            rightDiffPaths.add(match.path);
            modifiedCount++;
        } else {
            identicalCount++;
        }
    }
    for (const [key, file] of rightFiles) {
        if (!leftFiles.has(key)) {
            rightDiffPaths.add(file.path);
            rightOnlyCount++;
        }
    }

    return { leftDiffPaths, rightDiffPaths, leftOnlyCount, rightOnlyCount, modifiedCount, identicalCount };
};

/**
 * DualPane component for side-by-side directory browsing and fast file transfers.
 */
const DualPane = ({
    viewMode = 'grid',
    isPreviewOpen = false,
    searchQuery = '',
    onColumnsChange,
    onClose,
    onActiveStateChange,
    modifiedDateMode = 'default',
    onModifiedDateModeChange,
    groupBy = 'none',
    onGroupByChange,
}) => {
    const { volumes, openFile, loadDirectory, currentDirData, getLoadedDirectoryPath, getDirectoryRequestId } = useFileSystem();
    const { currentPath } = useHistory();
    const explorerTabs = useContext(ExplorerTabsContext);
    const scope = explorerTabs?.scope;
    const getScopeRef = useRef(explorerTabs?.getScope);
    getScopeRef.current = explorerTabs?.getScope;
    const ready = !explorerTabs || Boolean(scope?.tabId && !scope.switching &&
        explorerTabs.tabs.find((tab) => tab.id === scope.tabId)?.path !== null);
    const paneRequestsRef = useRef({ left: 0, right: 0 });
    const activeNavigationRef = useRef(null);
    const committedPaneRef = useRef('left');
    const paneHasDataRef = useRef({ left: false, right: false });
    const { settings } = useSettings();
    const { isSftpPath, loadSftpDirectory, copySftpItem, moveSftpItem, deleteSftpItem, downloadSftpItem, uploadSftpItem } = useSftp();
    const { startOperation, finishOperation, runQueuedOrImmediate } = useOperations();
    const { pushUndo } = useUndo();
    const { t } = useTranslation();

    const [activePane, setActivePane] = useState('left');
    const activePaneRef = useRef('left');

    const [leftPath, setLeftPath] = useState(() => {
        return localStorage.getItem('explr_dual_pane_left') || currentPath || 'C:\\';
    });

    const [rightPath, setRightPath] = useState(() => {
        const saved = localStorage.getItem('explr_dual_pane_right');
        if (saved) return saved;
        if (volumes && volumes.length > 1 && volumes[1].mount_point) {
            return volumes[1].mount_point;
        }
        return currentPath || 'C:\\';
    });

    const [leftDirData, setLeftDirData] = useState(null);
    const [rightDirData, setRightDirData] = useState(null);
    const [leftLoading, setLeftLoading] = useState(false);
    const [rightLoading, setRightLoading] = useState(false);

    const [leftSelected, setLeftSelected] = useState([]);
    const [rightSelected, setRightSelected] = useState([]);
    const [leftFocused, setLeftFocused] = useState(null);
    const [rightFocused, setRightFocused] = useState(null);
    const [compareActive, setCompareActive] = useState(false);
    const [showDiffOnly, setShowDiffOnly] = useState(false);

    const leftPathRef = useRef(leftPath);
    const rightPathRef = useRef(rightPath);

    // These refs are written synchronously alongside their state setters.
    // A passive effect replaying an older render must not overwrite intent.

    // Filter hidden files helper
    const filterData = useCallback((data) => {
        if (!data || settings.show_hidden_files_and_folders) return data;
        return {
            ...data,
            directories: (data.directories || []).filter(d => !d.name.startsWith('.')),
            files: (data.files || []).filter(f => !f.name.startsWith('.')),
        };
    }, [settings.show_hidden_files_and_folders]);

    const commitPaneData = useCallback((pane, path, data) => {
        paneHasDataRef.current[pane] = true;
        if (pane === 'left') {
            if (leftPathRef.current !== path) setLeftSelected([]);
            leftPathRef.current = path;
            setLeftDirData(data);
            setLeftPath(path);
            localStorage.setItem('explr_dual_pane_left', path);
        } else {
            if (rightPathRef.current !== path) setRightSelected([]);
            rightPathRef.current = path;
            setRightDirData(data);
            setRightPath(path);
            localStorage.setItem('explr_dual_pane_right', path);
        }
    }, []);

    // Only the active pane may commit global navigation. Inactive listings
    // are independent reads and never overwrite the shared SFTP connection.
    const loadPaneDirectory = useCallback(async (pane, path, shouldNavigate, swapCommit) => {
        const owner = getScopeRef.current?.();
        if (!path || (getScopeRef.current && (!owner?.tabId || owner.switching))) return;
        const doNavigate = shouldNavigate !== undefined ? shouldNavigate : activePaneRef.current === pane;
        if (doNavigate && activePaneRef.current !== pane) return;
        const request = ++paneRequestsRef.current[pane];
        const otherPane = pane === 'left' ? 'right' : 'left';
        const otherRequest = paneRequestsRef.current[otherPane];
        const isCurrent = () => paneRequestsRef.current[pane] === request &&
            getScopeRef.current?.() === owner && (!doNavigate || activePaneRef.current === pane) &&
            (!swapCommit || paneRequestsRef.current[otherPane] === otherRequest);
        const setLoading = pane === 'left' ? setLeftLoading : setRightLoading;
        setLoading(true);
        try {
            if (doNavigate) {
                // Canonical provider owns global history, request generation and SFTP state.
                const pending = loadDirectory(path, {
                    isCurrent,
                    // Deliver the committed result to its initiating pane before
                    // React can batch away the intermediate global snapshot.
                    onCommit: (data) => {
                        committedPaneRef.current = pane;
                        swapCommit?.();
                        commitPaneData(pane, path, filterData(data));
                    },
                });
                const navigation = { path, requestId: getDirectoryRequestId?.() };
                activeNavigationRef.current = navigation;
                try {
                    const ok = await pending;
                    if (!ok && isCurrent() && activeNavigationRef.current === navigation &&
                        getDirectoryRequestId?.() === navigation.requestId) {
                        // Only the latest failed activation may roll back the selection.
                        const previous = committedPaneRef.current;
                        if (previous !== pane) {
                            activePaneRef.current = previous;
                            setActivePane(previous);
                        }
                    }
                    return ok;
                } finally {
                    if (activeNavigationRef.current === navigation) activeNavigationRef.current = null;
                }
            }
            const archiveVirtual = isArchivePath(path);
            const localPath = !isSftpPath(path) && !archiveVirtual;
            const parsed = archiveVirtual
                ? (() => {
                    const archParts = parseArchivePath(path);
                    return archParts
                        ? invoke('list_archive_directory', {
                            archivePath: archParts.archivePath,
                            innerPath: archParts.innerPath,
                        }).then((raw) => JSON.parse(raw))
                        : null;
                })()
                : (!localPath
                    ? loadSftpDirectory(path, { isCurrent, updateActiveState: false })
                    : invoke('open_directory', { path, skipChildCounts: true }).then((raw) => JSON.parse(raw)));
            const resolvedData = await parsed;
            if (isCurrent() && resolvedData) {
                commitPaneData(pane, path, filterData(resolvedData));
                if (localPath && Array.isArray(resolvedData.directories) && resolvedData.directories.length > 0) {
                    const dirPaths = resolvedData.directories.map((d) => d?.path).filter(Boolean);
                    if (dirPaths.length > 0) {
                        Promise.resolve(invoke('get_directory_child_counts', { paths: dirPaths }))
                            .then((counts) => {
                                const currentPanePath = pane === 'left' ? leftPathRef.current : rightPathRef.current;
                                if (!isCurrent() || currentPanePath !== path) return;
                                if (!counts || typeof counts !== 'object') return;
                                const setPaneData = pane === 'left' ? setLeftDirData : setRightDirData;
                                setPaneData((prev) => patchDirectoryChildCounts(prev, counts));
                            })
                            .catch(() => null);
                    }
                }
            }
        } catch (err) {
            if (isCurrent()) {
                console.error(`Failed to load directory ${path} in ${pane} pane:`, err);
                showError(`Failed to load ${path}: ${err}`);
            }
        } finally {
            if (paneRequestsRef.current[pane] === request) setLoading(false);
        }
    }, [filterData, loadDirectory, isSftpPath, loadSftpDirectory, commitPaneData, getDirectoryRequestId]);

    // Establish initial request ownership before the browser can deliver input.
    // Restart on owner changes and StrictMode effect replay; never restore a
    // persisted pane over the current Explorer tab's own directory.
    useLayoutEffect(() => {
        setLeftLoading(false);
        setRightLoading(false);
        if (!ready) return;
        const pane = activePaneRef.current;
        const other = pane === 'left' ? 'right' : 'left';
        if (!explorerTabs) loadPaneDirectory(pane, pane === 'left' ? leftPathRef.current : rightPathRef.current, true);
        loadPaneDirectory(other, other === 'left' ? leftPathRef.current : rightPathRef.current, false);
        return () => {
            ++paneRequestsRef.current.left;
            ++paneRequestsRef.current.right;
        };
    }, [scope, ready]);

    // Adopt the actual committed listing, not a transient History path.
    useEffect(() => {
        if (!ready || !currentPath || !currentDirData || getLoadedDirectoryPath?.() !== currentPath) return;
        const navigation = activeNavigationRef.current;
        if (navigation && navigation.requestId === getDirectoryRequestId?.()) return;
        if (activePane !== activePaneRef.current) return;
        const pane = activePane;
        const currentPanePath = pane === 'left' ? leftPathRef.current : rightPathRef.current;
        committedPaneRef.current = pane;
        // A background read begun before this pane became active (or for another path) is obsolete;
        // keep generation intact when currentDirData merely updates hidden filter or child counts.
        if (currentPanePath !== currentPath || !paneHasDataRef.current[pane]) {
            ++paneRequestsRef.current[pane];
        }
        if (pane === 'left') setLeftLoading(false);
        else setRightLoading(false);
        commitPaneData(pane, currentPath, currentDirData);
    }, [scope, ready, activePane, currentPath, currentDirData, getLoadedDirectoryPath, getDirectoryRequestId, commitPaneData]);

    // Refresh both DualPane directories when a global Undo operation completes
    useEffect(() => {
        const handleUndoCompleted = () => {
            if (!ready) return;
            const inactive = activePaneRef.current === 'left' ? 'right' : 'left';
            const inactivePath = inactive === 'left' ? leftPathRef.current : rightPathRef.current;
            if (inactivePath) {
                loadPaneDirectory(inactive, inactivePath, false);
            }
        };
        window.addEventListener('explr-undo-completed', handleUndoCompleted);
        return () => window.removeEventListener('explr-undo-completed', handleUndoCompleted);
    }, [ready, loadPaneDirectory]);

    const selectPane = useCallback((pane) => {
        if (activePaneRef.current === pane) return false;
        const previous = activePaneRef.current;
        ++paneRequestsRef.current[previous];
        if (previous === 'left') setLeftLoading(false);
        else setRightLoading(false);
        activePaneRef.current = pane;
        setActivePane(pane);
        // Initial navigation may have been cancelled before its first listing.
        // Recover only that empty pane via an isolated read, never navigation.
        if (!paneHasDataRef.current[previous]) {
            const path = previous === 'left' ? leftPathRef.current : rightPathRef.current;
            loadPaneDirectory(previous, path, false);
        }
        return true;
    }, [loadPaneDirectory]);

    // Activating a pane uses the same generation guard as a drive click.
    const handleActivate = useCallback((pane) => {
        if (!ready || !selectPane(pane)) return;
        const path = pane === 'left' ? leftPathRef.current : rightPathRef.current;
        if (path) loadPaneDirectory(pane, path, true);
    }, [ready, selectPane, loadPaneDirectory]);

    const captureRefresh = (pane, path) => {
        const owner = getScopeRef.current?.();
        const generation = paneRequestsRef.current[pane];
        const directoryRequest = getDirectoryRequestId?.();
        return () => {
            const current = pane === 'left' ? leftPathRef.current : rightPathRef.current;
            if (getScopeRef.current?.() !== owner || current !== path ||
                paneRequestsRef.current[pane] !== generation) return false;
            const active = activePaneRef.current === pane;
            if (active && (activeNavigationRef.current || getLoadedDirectoryPath?.() !== path ||
                getDirectoryRequestId?.() !== directoryRequest)) return false;
            loadPaneDirectory(pane, path, active);
            return true;
        };
    };

    // Drag and drop handler between panes or from external sources
    const handlePaneDrop = async (targetPane, e) => {
        e.preventDefault();
        e.stopPropagation();

        const targetDir = targetPane === 'left' ? leftPath : rightPath;
        if (!targetDir) return;
        if (isArchivePath(targetDir)) {
            showError(t('archive.readOnly', 'Archives are read-only'));
            return;
        }
        const refresh = captureRefresh(targetPane, targetDir);

        try {
            const raw = e.dataTransfer.getData('application/json');
            if (raw) {
                const source = JSON.parse(raw);
                if (source && source.path) {
                    if (isArchivePath(source.path)) {
                        if (isSftpPath(targetDir)) {
                            showError('Extracting archive entries directly to SFTP is not supported');
                            return;
                        }
                        const archParsed = parseArchivePath(source.path);
                        if (archParsed && archParsed.innerPath) {
                            const opId = startOperation({
                                kind: 'archive',
                                title: source.name || getFileName(source.path),
                                subtitle: `→ ${targetDir}`,
                                itemsTotal: 1,
                            });
                            try {
                                await runQueuedOrImmediate(opId, () =>
                                    invoke('extract_archive_entries', {
                                        archivePath: archParsed.archivePath,
                                        entryPaths: [archParsed.innerPath],
                                        destinationDir: targetDir,
                                        overwrite: false,
                                        ...(opId ? { operationId: opId } : {}),
                                    })
                                );
                                finishOperation(opId, 'done');
                            } catch (extErr) {
                                if (isOperationCancelledError(extErr)) {
                                    finishOperation(opId, 'cancelled');
                                    return;
                                }
                                finishOperation(opId, 'error', extErr?.message || extErr);
                                throw extErr;
                            }
                            showSuccess(`${t('common.success')}: ${source.name}`);
                            refresh();
                        }
                        return;
                    }
                    const dest = joinPath(targetDir, source.name);
                    const sourceIsSftp = isSftpPath(source.path);
                    const destIsSftp = isSftpPath(dest);
                    const isSftp = sourceIsSftp || destIsSftp;
                    if (!isSameNormalizedPath(source.path, dest, isSftp)) {
                        if (sourceIsSftp || destIsSftp) {
                            let ok = false;
                            if (sourceIsSftp && destIsSftp) {
                                ok = await copySftpItem(source.path, dest, Boolean(source.isDirectory));
                            } else if (sourceIsSftp && !destIsSftp) {
                                ok = await downloadSftpItem(source.path, dest, Boolean(source.isDirectory));
                            } else {
                                ok = await uploadSftpItem(source.path, dest, Boolean(source.isDirectory));
                            }
                            if (ok) {
                                refresh();
                            }
                        } else {
                            const opId = startOperation({
                                kind: 'copy',
                                title: source.name,
                                subtitle: `→ ${targetDir}`,
                                itemsTotal: 1,
                            });
                            try {
                                await runQueuedOrImmediate(opId, () =>
                                    invoke('copy_file_or_dir', {
                                        sourcePath: source.path,
                                        destinationPath: dest,
                                        ...(opId ? { operationId: opId } : {}),
                                    })
                                );
                                finishOperation(opId, 'done');
                            } catch (copyErr) {
                                if (isOperationCancelledError(copyErr)) {
                                    finishOperation(opId, 'cancelled');
                                    return;
                                }
                                finishOperation(opId, 'error', copyErr?.message || copyErr);
                                throw copyErr;
                            }
                            showSuccess(`${t('common.success')}: ${source.name}`);
                            refresh();
                        }
                    }
                    return;
                }
            }
        } catch (err) {
            console.error('Pane drop failed:', err);
            showError(`${t('common.error')}: ${err?.message || err}`);
        }

        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
            let count = 0;
            for (let i = 0; i < e.dataTransfer.files.length; i++) {
                const f = e.dataTransfer.files[i];
                if (f.path) {
                    const dest = joinPath(targetDir, f.name);
                    const destIsSftp = isSftpPath(dest);
                    if (isSameNormalizedPath(f.path, dest, destIsSftp)) continue;
                    try {
                        if (destIsSftp) {
                            const ok = await uploadSftpItem(f.path, dest);
                            if (ok) count++;
                        } else {
                            const opId = startOperation({
                                kind: 'copy',
                                title: f.name,
                                subtitle: `→ ${targetDir}`,
                                itemsTotal: 1,
                            });
                            try {
                                await runQueuedOrImmediate(opId, () =>
                                    invoke('copy_file_or_dir', {
                                        sourcePath: f.path,
                                        destinationPath: dest,
                                        ...(opId ? { operationId: opId } : {}),
                                    })
                                );
                                finishOperation(opId, 'done');
                                count++;
                            } catch (err) {
                                if (isOperationCancelledError(err)) {
                                    finishOperation(opId, 'cancelled');
                                    continue;
                                }
                                finishOperation(opId, 'error', err?.message || err);
                                throw err;
                            }
                        }
                    } catch (err) {
                        if (!isOperationCancelledError(err)) {
                            console.error('File drop copy failed:', err);
                            showError(`${t('common.error')}: ${f.name}`);
                        }
                    }
                }
            }
            if (count > 0) {
                showSuccess(`${t('common.success')}: ${count} ${t('common.items')}`);
                refresh();
            }
        }
    };

    // Up directory navigation
    const handleGoUp = useCallback((pane) => {
        const current = pane === 'left' ? leftPathRef.current : rightPathRef.current;
        if (!current) return;
        if (isArchivePath(current)) {
            const parent = getArchiveParentPath(current);
            if (parent && parent !== current) {
                loadPaneDirectory(pane, parent, activePaneRef.current === pane);
            }
            return;
        }
        if (isRootPath(current)) return;
        const parent = getDirectoryPath(current);
        if (parent && parent !== current) {
            loadPaneDirectory(pane, parent, activePaneRef.current === pane);
        }
    }, [loadPaneDirectory]);

    const handlePaneOpenFile = useCallback((pane, filePath) => {
        if (filePath && !isSftpPath(filePath) && !isArchivePath(filePath) && isBrowsableArchiveFile(getFileName(filePath))) {
            loadPaneDirectory(pane, buildArchivePath(filePath, ''), activePaneRef.current === pane);
            return;
        }
        openFile(filePath);
    }, [isSftpPath, loadPaneDirectory, openFile]);

    // Swap both snapshots only after the new active directory commits.
    const handleSwapPanes = () => {
        if (!ready || leftLoading || rightLoading || !leftDirData || !rightDirData ||
            activePaneRef.current !== activePane) return;
        const currentActivePath = activePane === 'left' ? rightPath : leftPath;
        loadPaneDirectory(activePane, currentActivePath, true, () => {
            leftPathRef.current = rightPath;
            rightPathRef.current = leftPath;

            setLeftPath(rightPath);
            setLeftDirData(rightDirData);
            setLeftSelected(rightSelected);
            setLeftFocused(rightFocused);

            setRightPath(leftPath);
            setRightDirData(leftDirData);
            setRightSelected(leftSelected);
            setRightFocused(leftFocused);

            localStorage.setItem('explr_dual_pane_left', rightPath);
            localStorage.setItem('explr_dual_pane_right', leftPath);
        });
    };

    // Equalize: make target pane match active pane
    const handleEqualize = () => {
        const sourcePath = activePane === 'left' ? leftPath : rightPath;
        const targetPane = activePane === 'left' ? 'right' : 'left';
        loadPaneDirectory(targetPane, sourcePath, false);
    };

    // Copy to opposite pane (or extract from archive to local opposite pane)
    const handleCopyToOpposite = async () => {
        const isLeft = activePane === 'left';
        const rawSelected = isLeft ? leftSelected : rightSelected;
        const focused = isLeft ? leftFocused : rightFocused;
        const sourceDir = isLeft ? leftPath : rightPath;
        const sourceItems = isArchivePath(sourceDir) && (!rawSelected || rawSelected.length === 0) && focused
            ? [focused]
            : rawSelected;
        const targetDir = isLeft ? rightPath : leftPath;
        const targetData = isLeft ? rightDirData : leftDirData;
        const targetPane = isLeft ? 'right' : 'left';
        const refresh = captureRefresh(targetPane, targetDir);

        if (!sourceItems || sourceItems.length === 0) {
            showError(t('common.error') + ': ' + t('toolbar.copy') + ' - ' + t('common.selected') + ' 0');
            return;
        }

        if (isArchivePath(targetDir)) {
            showError(t('archive.readOnly', 'Archives are read-only'));
            return;
        }

        if (isArchivePath(sourceDir)) {
            if (isSftpPath(targetDir)) {
                showError('Extracting archive entries directly to SFTP is not supported');
                return;
            }
            const parsedArch = parseArchivePath(sourceDir);
            const entryPaths = sourceItems
                .map((item) => parseArchivePath(item.path)?.innerPath)
                .filter(Boolean);
            if (!parsedArch || entryPaths.length === 0) return;

            const opId = startOperation({
                kind: 'archive',
                title: sourceItems.length === 1
                    ? sourceItems[0].name
                    : `${sourceItems.length} ${t('common.items')}`,
                subtitle: `→ ${targetDir}`,
                itemsTotal: sourceItems.length,
            });
            try {
                await runQueuedOrImmediate(opId, () =>
                    invoke('extract_archive_entries', {
                        archivePath: parsedArch.archivePath,
                        entryPaths,
                        destinationDir: targetDir,
                        overwrite: false,
                        ...(opId ? { operationId: opId } : {}),
                    })
                );
                finishOperation(opId, 'done');
                showSuccess(`${t('common.success')}: ${entryPaths.length} ${t('common.items')}`);
                refresh();
            } catch (e) {
                if (isOperationCancelledError(e)) {
                    finishOperation(opId, 'cancelled');
                    return;
                }
                finishOperation(opId, 'error', e?.message || e);
                console.error('Archive extraction failed:', e);
                showError(`${t('common.error')}: ${e?.message || e}`);
            }
            return;
        }

        let freshTargetData = targetData;
        if (!isSftpPath(targetDir)) {
            try {
                const rawTarget = await invoke('open_directory', {
                    path: targetDir,
                    skipChildCounts: true,
                });
                const parsedTarget = rawTarget ? JSON.parse(rawTarget) : null;
                if (
                    parsedTarget &&
                    ((parsedTarget.directories && parsedTarget.directories.length > 0) ||
                        (parsedTarget.files && parsedTarget.files.length > 0) ||
                        !targetData)
                ) {
                    freshTargetData = parsedTarget;
                }
            } catch {
                freshTargetData = targetData;
            }
        }

        const existingTargetDirNames = new Set(
            (freshTargetData?.directories || []).map((d) => d.name.toLowerCase())
        );
        const existingTargetFileNames = new Set(
            (freshTargetData?.files || []).map((f) => f.name.toLowerCase())
        );
        const preExistingLowerNames = new Set([
            ...existingTargetDirNames,
            ...existingTargetFileNames,
        ]);
        const claimedLowerNames = new Set(preExistingLowerNames);

        let copied = 0;
        const createdLocalCopies = [];

        for (const item of sourceItems) {
            try {
                let dest = joinPath(targetDir, item.name);
                const isSftp = isSftpPath(item.path) || isSftpPath(dest);
                const isSameLoc = isSameNormalizedPath(item.path, dest, isSftp);
                const lowerItemName = item.name.toLowerCase();
                const existsAsDir = existingTargetDirNames.has(lowerItemName);
                const existsAsFile = existingTargetFileNames.has(lowerItemName);
                const existsInTarget =
                    isSameLoc || existsAsDir || existsAsFile || claimedLowerNames.has(lowerItemName);
                const itemIsDir = Boolean(item.isDirectory || item.is_directory || 'sub_file_count' in item);
                let shouldAtomicOverwrite = false;
                let wasReplaceTrash = false;

                if (existsInTarget && !isSftp) {
                    const resolution = await requestConflictResolution({
                        itemName: item.name,
                        sourcePath: item.path,
                        destPath: dest,
                        isSameLocation: isSameLoc,
                    });
                    if (resolution.action === 'skip') {
                        continue;
                    }
                    if (resolution.action === 'replace') {
                        if ((existsAsDir && !itemIsDir) || (existsAsFile && itemIsDir)) {
                            await invoke('move_to_trash', { path: dest }).catch(() => {});
                            wasReplaceTrash = true;
                        } else {
                            shouldAtomicOverwrite = true;
                        }
                    } else if (resolution.action === 'rename_new') {
                        const custom = (resolution.customName || '').trim();
                        if (!custom) continue;
                        const uniqueCustom = disambiguateCopyEntryName(
                            custom,
                            claimedLowerNames,
                            itemIsDir
                        );
                        dest = joinPath(targetDir, uniqueCustom);
                    } else if (resolution.action === 'rename_original') {
                        const origNew = (resolution.customName || '').trim();
                        if (!origNew) continue;
                        await invoke('rename', {
                            oldPath: dest,
                            newPath: joinPath(targetDir, origNew),
                        });
                        preExistingLowerNames.delete(lowerItemName);
                        claimedLowerNames.delete(lowerItemName);
                        existingTargetDirNames.delete(lowerItemName);
                        existingTargetFileNames.delete(lowerItemName);
                        const origLower = origNew.toLowerCase();
                        preExistingLowerNames.add(origLower);
                        claimedLowerNames.add(origLower);
                    }
                } else if (isSameLoc) {
                    continue;
                }

                const sourceIsSftp = isSftpPath(item.path);
                const destIsSftp = isSftpPath(dest);
                if (sourceIsSftp || destIsSftp) {
                    if (sourceIsSftp && destIsSftp) {
                        const ok = await copySftpItem(item.path, dest, itemIsDir);
                        if (ok) copied++;
                    } else if (sourceIsSftp && !destIsSftp) {
                        const ok = await downloadSftpItem(item.path, dest, itemIsDir);
                        if (ok) {
                            claimedLowerNames.add(getFileName(dest).toLowerCase());
                            copied++;
                        }
                    } else {
                        const ok = await uploadSftpItem(item.path, dest, itemIsDir);
                        if (ok) copied++;
                    }
                } else {
                    const opId = startOperation({
                        kind: 'copy',
                        title: item.name,
                        subtitle: `→ ${targetDir}`,
                        itemsTotal: 1,
                    });
                    try {
                        await runQueuedOrImmediate(opId, () =>
                            invoke('copy_file_or_dir', {
                                sourcePath: item.path,
                                destinationPath: dest,
                                ...(opId ? { operationId: opId } : {}),
                                ...(shouldAtomicOverwrite ? { overwrite: true } : {}),
                            })
                        );
                        finishOperation(opId, 'done');
                        const finalCreatedLower = getFileName(dest).toLowerCase();
                        if (
                            !shouldAtomicOverwrite &&
                            !wasReplaceTrash &&
                            !preExistingLowerNames.has(finalCreatedLower)
                        ) {
                            createdLocalCopies.push(dest);
                        }
                        claimedLowerNames.add(finalCreatedLower);
                        if (itemIsDir) {
                            existingTargetDirNames.add(finalCreatedLower);
                        } else {
                            existingTargetFileNames.add(finalCreatedLower);
                        }
                        copied++;
                    } catch (copyErr) {
                        if (isOperationCancelledError(copyErr)) {
                            finishOperation(opId, 'cancelled');
                            continue;
                        }
                        finishOperation(opId, 'error', copyErr?.message || copyErr);
                        throw copyErr;
                    }
                }
            } catch (e) {
                if (!isOperationCancelledError(e)) {
                    console.error('Copy failed:', e);
                    showError(`${t('common.error')}: ${item.name}`);
                }
            }
        }

        if (copied > 0) {
            if (createdLocalCopies.length > 0) {
                pushUndo({ type: 'copy', createdPaths: createdLocalCopies });
            }
            showSuccess(`${t('common.success')}: ${copied} ${t('common.items')}`);
            refresh();
        }
    };

    // Move to opposite pane
    const handleMoveToOpposite = async () => {
        const isLeft = activePane === 'left';
        const sourceItems = isLeft ? leftSelected : rightSelected;
        const targetDir = isLeft ? rightPath : leftPath;
        const sourceDir = isLeft ? leftPath : rightPath;
        if (isArchivePath(sourceDir) || isArchivePath(targetDir)) {
            return;
        }
        const targetPane = isLeft ? 'right' : 'left';
        const sourcePane = activePane;
        const refreshTarget = captureRefresh(targetPane, targetDir);
        const refreshSource = captureRefresh(sourcePane, sourceDir);

        if (!sourceItems || sourceItems.length === 0) {
            return;
        }

        const isSftp = isSftpPath(sourceDir) || isSftpPath(targetDir);
        if (isSameNormalizedPath(sourceDir, targetDir, isSftp)) {
            showError(`${t('common.error')}: Source and destination directories are identical`);
            return;
        }

        let moved = 0;
        const movedLocalPairs = [];

        for (const item of sourceItems) {
            try {
                const dest = joinPath(targetDir, item.name);
                const sourceIsSftp = isSftpPath(item.path);
                const destIsSftp = isSftpPath(dest);
                if (isSameNormalizedPath(item.path, dest, sourceIsSftp || destIsSftp)) {
                    continue;
                }
                const itemIsDir = Boolean(item.isDirectory || item.is_directory || 'sub_file_count' in item);
                if (sourceIsSftp && destIsSftp) {
                    const ok = await moveSftpItem(item.path, dest, itemIsDir);
                    if (ok) moved++;
                } else if (sourceIsSftp && !destIsSftp) {
                    const ok = await downloadSftpItem(item.path, dest, itemIsDir);
                    if (ok) {
                        const deleted = await deleteSftpItem(item.path, itemIsDir);
                        if (deleted) moved++;
                    }
                } else if (!sourceIsSftp && destIsSftp) {
                    const ok = await uploadSftpItem(item.path, dest, itemIsDir);
                    if (ok) {
                        await invoke('move_to_trash', { path: item.path });
                        moved++;
                    }
                } else {
                    const opId = startOperation({
                        kind: 'move',
                        title: item.name,
                        subtitle: `→ ${targetDir}`,
                        itemsTotal: 1,
                    });
                    try {
                        try {
                            await invoke('rename', { oldPath: item.path, newPath: dest });
                        } catch (_) {
                            await runQueuedOrImmediate(opId, () =>
                                invoke('copy_file_or_dir', {
                                    sourcePath: item.path,
                                    destinationPath: dest,
                                    ...(opId ? { operationId: opId } : {}),
                                })
                            );
                            if (!isSameNormalizedPath(item.path, dest, false)) {
                                await invoke('move_to_trash', { path: item.path });
                            }
                        }
                        finishOperation(opId, 'done');
                        movedLocalPairs.push({ fromPath: item.path, toPath: dest });
                        moved++;
                    } catch (moveErr) {
                        if (isOperationCancelledError(moveErr)) {
                            finishOperation(opId, 'cancelled');
                            continue;
                        }
                        finishOperation(opId, 'error', moveErr?.message || moveErr);
                        throw moveErr;
                    }
                }
            } catch (e) {
                if (!isOperationCancelledError(e)) {
                    console.error('Move failed:', e);
                    showError(`${t('common.error')}: ${item.name}`);
                }
            }
        }

        if (moved > 0) {
            if (movedLocalPairs.length > 0) {
                pushUndo({ type: 'move', moves: movedLocalPairs });
            }
            showSuccess(`${t('common.success')}: ${moved} ${t('common.items')}`);
            refreshTarget();
            refreshSource();
        }
    };

    // Delete selected items in active pane
    const handleDeleteSelected = async () => {
        const isLeft = activePane === 'left';
        const currentDir = isLeft ? leftPath : rightPath;
        if (isArchivePath(currentDir)) return;
        const rawItems = isLeft ? leftSelected : rightSelected;
        const focused = isLeft ? leftFocused : rightFocused;
        const sourceItems = (rawItems && rawItems.length > 0) ? rawItems : (focused ? [focused] : []);
        const refresh = captureRefresh(activePane, currentDir);

        if (!sourceItems || sourceItems.length === 0) return;

        const hasSftp = sourceItems.some((item) => isSftpPath(item.path));
        const itemNames = sourceItems.map(item => item.name).join(', ');
        const targetSummary = sourceItems.length === 1 ? itemNames : `${sourceItems.length} items`;
        const confirmMessage = hasSftp
            ? `Are you sure you want to permanently delete ${targetSummary} from SFTP?`
            : `Are you sure you want to move ${targetSummary} to trash?`;
        const confirmTitle = hasSftp ? 'Delete from SFTP' : 'Move to Trash';
        const shouldDelete = await showConfirm(confirmMessage, confirmTitle);
        if (!shouldDelete) return;

        let deleted = 0;
        const sftpItems = sourceItems.filter((item) => isSftpPath(item.path));
        const localItems = sourceItems.filter((item) => !isSftpPath(item.path));

        for (const item of sftpItems) {
            try {
                const itemIsDir = Boolean(item.isDirectory || item.is_directory || 'sub_file_count' in item);
                const ok = await deleteSftpItem(item.path, itemIsDir);
                if (ok) deleted++;
            } catch (err) {
                console.error('Failed to delete SFTP item:', err);
                showError(`${t('common.error')}: ${item.name}`);
            }
        }

        if (localItems.length === 1) {
            const item = localItems[0];
            const opId = startOperation({
                kind: 'delete',
                title: item.name,
                subtitle: currentDir || '',
                itemsTotal: 1,
            });
            try {
                await invoke('move_to_trash', { path: item.path });
                finishOperation(opId, 'done');
                deleted++;
            } catch (err) {
                finishOperation(opId, 'error', err?.message || err);
                console.error('Failed to delete item:', err);
                showError(`${t('common.error')}: ${item.name}`);
                if (isWindowsPlatform(item.path) && isFileSharingViolationError(err)) {
                    openFileLockersModal({
                        paths: [item.path],
                        errorContext: formatErrorMessage(err),
                        onRetry: async () => {
                            await invoke('move_to_trash', { path: item.path });
                            refresh();
                        },
                    });
                }
            }
        } else if (localItems.length >= 2) {
            const localPaths = localItems.map((it) => it.path);
            const opId = startOperation({
                kind: 'delete',
                title: `${localItems.length} ${t('common.items')}`,
                subtitle: currentDir || '',
                itemsTotal: localItems.length,
            });
            try {
                await invoke('move_items_to_trash', { paths: localPaths });
                finishOperation(opId, 'done');
                deleted += localItems.length;
            } catch (err) {
                finishOperation(opId, 'error', err?.message || err);
                console.error('Failed to batch delete items:', err);
                showError(`${t('common.error')}: ${formatErrorMessage(err)}`);
                if (localPaths.some((p) => isWindowsPlatform(p)) && isFileSharingViolationError(err)) {
                    openFileLockersModal({
                        paths: localPaths,
                        errorContext: formatErrorMessage(err),
                        onRetry: async () => {
                            await invoke('move_items_to_trash', { paths: localPaths });
                            refresh();
                        },
                    });
                }
            }
        }

        if (deleted > 0) {
            showSuccess(`${t('common.success')}: ${deleted} ${t('common.items')}`);
            if (!refresh()) return;
            if (isLeft) {
                setLeftSelected([]);
                setLeftFocused(null);
            } else {
                setRightSelected([]);
                setRightFocused(null);
            }
        }
    };

    // Keyboard shortcuts (F5: copy, Shift+F6: move, Tab: switch pane, Delete: delete, Backspace: up, Ctrl+A: select all, F2: rename)
    useEffect(() => {
        const handleKeyDown = (e) => {
            if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target.isContentEditable) return;
            if (document.querySelector('[role="dialog"], .modal-overlay, .preview-modal-backdrop')) return;

            if (e.key === 'F5') {
                e.preventDefault();
                handleCopyToOpposite();
            } else if (e.key === 'F6' && e.shiftKey) {
                e.preventDefault();
                handleMoveToOpposite();
            } else if (e.key === 'Tab') {
                e.preventDefault();
                handleActivate(activePane === 'left' ? 'right' : 'left');
            } else if (e.key === 'Delete') {
                e.preventDefault();
                handleDeleteSelected();
            } else if (e.key === 'F2') {
                const isLeft = activePane === 'left';
                const currentDir = isLeft ? leftPath : rightPath;
                if (isArchivePath(currentDir)) return;
                const rawItems = isLeft ? leftSelected : rightSelected;
                const focused = isLeft ? leftFocused : rightFocused;
                if (rawItems && rawItems.length >= 2) {
                    e.preventDefault();
                    document.dispatchEvent(new CustomEvent('open-bulk-rename-modal', {
                        detail: {
                            items: rawItems,
                            directoryData: isLeft ? leftDirData : rightDirData,
                            directoryPath: currentDir,
                            onRefresh: captureRefresh(activePane, currentDir),
                        }
                    }));
                    return;
                }
                const target = (rawItems && rawItems.length === 1) ? rawItems[0] : (focused || null);
                if (target) {
                    e.preventDefault();
                    document.dispatchEvent(new CustomEvent('open-rename-modal', {
                        detail: { item: target }
                    }));
                }
            } else if (e.key === 'F3') {
                const isLeft = activePane === 'left';
                const rawItems = isLeft ? leftSelected : rightSelected;
                const focused = isLeft ? leftFocused : rightFocused;
                const target = (rawItems && rawItems.length === 1) ? rawItems[0] : (rawItems?.length === 0 ? focused : null);
                const isDir = target && Boolean(target.isDirectory || target.is_directory || 'sub_file_count' in target);
                if (target && !isDir) {
                    e.preventDefault();
                    document.dispatchEvent(new CustomEvent('open-text-editor', {
                        detail: { item: target }
                    }));
                }
            } else if (e.key === 'Backspace' || (e.altKey && e.key === 'ArrowUp')) {
                e.preventDefault();
                handleGoUp(activePane);
            } else if ((e.ctrlKey || e.metaKey) && (e.code === 'KeyA' || e.key === 'a' || e.key === 'A')) {
                e.preventDefault();
                const activeData = activePane === 'left' ? leftDirData : rightDirData;
                if (activeData) {
                    const allItems = [
                        ...(activeData.directories || []).map(d => ({ ...d, isDirectory: true })),
                        ...(activeData.files || []).map(f => ({ ...f, isDirectory: false }))
                    ];
                    if (activePane === 'left') {
                        setLeftSelected(allItems);
                    } else {
                        setRightSelected(allItems);
                    }
                }
            } else if (e.key === 'Escape') {
                if (e.defaultPrevented) return;
                e.preventDefault();
                if (activePane === 'left') {
                    setLeftSelected([]);
                } else {
                    setRightSelected([]);
                }
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [activePane, leftSelected, rightSelected, leftFocused, rightFocused, leftPath, rightPath, leftDirData, rightDirData, handleCopyToOpposite, handleMoveToOpposite, handleGoUp, handleDeleteSelected]);

    // Selection handlers for left pane
    const handleLeftSelect = (item, multi) => {
        setLeftSelected(prev => {
            if (multi) {
                const exists = prev.some(i => i.path === item.path);
                return exists ? prev.filter(i => i.path !== item.path) : [...prev, item];
            }
            return [item];
        });
    };

    // Selection handlers for right pane
    const handleRightSelect = (item, multi) => {
        setRightSelected(prev => {
            if (multi) {
                const exists = prev.some(i => i.path === item.path);
                return exists ? prev.filter(i => i.path !== item.path) : [...prev, item];
            }
            return [item];
        });
    };

    const isSftpCompare = isSftpPath(leftPath) || isSftpPath(rightPath);
    const diffResult = useMemo(
        () => (compareActive ? computeDirectoryDiff(leftDirData, rightDirData, !isSftpCompare) : null),
        [compareActive, leftDirData, rightDirData, isSftpCompare]
    );

    const filterBySearch = useCallback((data) => {
        const needle = (searchQuery || '').trim().toLowerCase();
        if (!data || !needle) return data;
        return {
            ...data,
            directories: (data.directories || []).filter(d => (d.name || '').toLowerCase().includes(needle)),
            files: (data.files || []).filter(f => (f.name || '').toLowerCase().includes(needle)),
        };
    }, [searchQuery]);

    const displayedLeftData = useMemo(() => {
        const base = (!compareActive || !showDiffOnly || !leftDirData || !diffResult)
            ? leftDirData
            : {
                ...leftDirData,
                directories: (leftDirData.directories || []).filter(d => diffResult.leftDiffPaths.has(d.path)),
                files: (leftDirData.files || []).filter(f => diffResult.leftDiffPaths.has(f.path)),
            };
        return filterBySearch(base);
    }, [compareActive, showDiffOnly, leftDirData, diffResult, filterBySearch]);

    const displayedRightData = useMemo(() => {
        const base = (!compareActive || !showDiffOnly || !rightDirData || !diffResult)
            ? rightDirData
            : {
                ...rightDirData,
                directories: (rightDirData.directories || []).filter(d => diffResult.rightDiffPaths.has(d.path)),
                files: (rightDirData.files || []).filter(f => diffResult.rightDiffPaths.has(f.path)),
            };
        return filterBySearch(base);
    }, [compareActive, showDiffOnly, rightDirData, diffResult, filterBySearch]);

    const handleToggleCompare = useCallback(() => {
        if (compareActive) {
            setCompareActive(false);
            setShowDiffOnly(false);
            return;
        }
        const diff = computeDirectoryDiff(leftDirData, rightDirData, !(isSftpPath(leftPath) || isSftpPath(rightPath)));
        setCompareActive(true);
        const totalDiffs = diff.leftOnlyCount + diff.rightOnlyCount + diff.modifiedCount;
        setShowDiffOnly(totalDiffs > 0);

        if (leftDirData) {
            const leftDiffItems = [
                ...(leftDirData.directories || []).filter(d => diff.leftDiffPaths.has(d.path)).map(d => ({ ...d, isDirectory: true })),
                ...(leftDirData.files || []).filter(f => diff.leftDiffPaths.has(f.path)).map(f => ({ ...f, isDirectory: false })),
            ];
            setLeftSelected(leftDiffItems);
        }
        if (rightDirData) {
            const rightDiffItems = [
                ...(rightDirData.directories || []).filter(d => diff.rightDiffPaths.has(d.path)).map(d => ({ ...d, isDirectory: true })),
                ...(rightDirData.files || []).filter(f => diff.rightDiffPaths.has(f.path)).map(f => ({ ...f, isDirectory: false })),
            ];
            setRightSelected(rightDiffItems);
        }

        if (totalDiffs === 0) {
            showSuccess(`Directories match (${diff.identicalCount} identical)`);
        } else {
            showInfo(`Compare: ${diff.leftOnlyCount} left only, ${diff.rightOnlyCount} right only, ${diff.modifiedCount} modified, ${diff.identicalCount} identical`);
        }
    }, [compareActive, leftDirData, rightDirData, leftPath, rightPath, isSftpPath]);

    const leftItemCount = (displayedLeftData?.directories?.length || 0) + (displayedLeftData?.files?.length || 0);
    const rightItemCount = (displayedRightData?.directories?.length || 0) + (displayedRightData?.files?.length || 0);

    useEffect(() => {
        if (!onActiveStateChange) return;
        const isLeft = activePane === 'left';
        onActiveStateChange({
            selectedItems: isLeft ? leftSelected : rightSelected,
            focusedItem: isLeft ? leftFocused : rightFocused,
            dirData: isLeft ? displayedLeftData : displayedRightData,
            path: isLeft ? leftPath : rightPath,
        });
    }, [
        onActiveStateChange,
        activePane,
        leftSelected,
        rightSelected,
        leftFocused,
        rightFocused,
        displayedLeftData,
        displayedRightData,
        leftPath,
        rightPath,
    ]);

    return (
        <div className="dual-pane-wrapper">
            {/* Dual Pane Action Bar */}
            <div className="dual-pane-toolbar">
                <div className="dual-pane-toolbar-group">
                    <button
                        className="dual-pane-btn primary"
                        onClick={handleCopyToOpposite}
                        title={t('dualPane.copyToOpposite')}
                    >
                        {activePane === 'left' ? '➔ ' + t('dualPane.copyToOpposite') : '⬅ ' + t('dualPane.copyToOpposite')}
                    </button>
                    <button
                        className="dual-pane-btn"
                        onClick={handleMoveToOpposite}
                        disabled={isArchivePath(leftPath) || isArchivePath(rightPath)}
                        title={`${t('dualPane.moveToOpposite')} (Shift+F6)`}
                    >
                        {t('dualPane.moveToOpposite')} (Shift+F6)
                    </button>
                    <button
                        className="dual-pane-btn"
                        onClick={handleSwapPanes}
                        title={t('dualPane.swapPanes')}
                    >
                        ⇄ {t('dualPane.swapPanes')}
                    </button>
                    <button
                        className="dual-pane-btn"
                        onClick={handleEqualize}
                        title="Equalize (A = B)"
                    >
                        =
                    </button>
                    <button
                        className={`dual-pane-btn ${compareActive ? 'primary' : ''}`}
                        onClick={handleToggleCompare}
                        title="Compare directories"
                    >
                        ≠ Compare
                    </button>
                    {compareActive && (
                        <button
                            className={`dual-pane-btn ${showDiffOnly ? 'primary' : ''}`}
                            onClick={() => setShowDiffOnly(prev => !prev)}
                            title="Show differences only"
                        >
                            {showDiffOnly ? 'Show All' : 'Diff Only'}
                        </button>
                    )}
                </div>

                <div className="dual-pane-toolbar-group">
                    <button
                        className="dual-pane-btn"
                        onClick={onClose}
                        title="Close Split View"
                    >
                        ✕ {t('common.close')}
                    </button>
                </div>
            </div>

            {/* Split Panes Container */}
            <div className="dual-pane-container">
                {/* Left Pane */}
                <div
                    className={`dual-pane-panel ${activePane === 'left' ? 'active' : ''}`}
                    onClick={() => handleActivate('left')}
                    onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }}
                    onDrop={(e) => handlePaneDrop('left', e)}
                >
                    <div className="dual-pane-header">
                        <div className="dual-pane-title-area">
                            <span className="dual-pane-badge">
                                {activePane === 'left' ? t('dualPane.active') : t('dualPane.leftPane')}
                            </span>
                            <span className="dual-pane-path" title={leftPath}>
                                {leftPath}
                            </span>
                        </div>

                        <div className="dual-pane-header-actions">
                            {volumes && volumes.length > 0 && (
                                <div className="dual-pane-drives">
                                    {volumes.map(vol => (
                                        <button
                                            key={vol.mount_point}
                                            className={`dual-pane-drive-btn ${leftPath.startsWith(vol.mount_point) ? 'active' : ''}`}
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                if (!ready) return;
                                                selectPane('left');
                                                loadPaneDirectory('left', vol.mount_point, true);
                                            }}
                                            title={vol.volume_name || vol.mount_point}
                                        >
                                            {vol.mount_point.replace(/[\\/]/g, '')}
                                        </button>
                                    ))}
                                </div>
                            )}

                            <button
                                className="dual-pane-mini-btn"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    handleGoUp('left');
                                }}
                                disabled={!leftPath || isRootPath(leftPath)}
                                aria-label={t('dualPane.up')}
                                title={t('dualPane.up')}
                            >
                                ↑
                            </button>
                            <button
                                className="dual-pane-mini-btn"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    loadPaneDirectory('left', leftPath);
                                }}
                                title={t('common.refresh')}
                            >
                                ⟳
                            </button>
                        </div>
                    </div>

                    <div className="dual-pane-content">
                        <FileList
                            data={displayedLeftData}
                            isLoading={leftLoading}
                            viewMode={viewMode}
                            isActive={activePane === 'left'}
                            targetDirectory={leftPath}
                            onRefresh={() => loadPaneDirectory('left', leftPathRef.current, false)}
                            disableArrowKeys={isPreviewOpen}
                            onColumnsChange={onColumnsChange}
                            selectedItems={leftSelected}
                            onSelectItem={handleLeftSelect}
                            onSelectMultiple={setLeftSelected}
                            onClearSelection={() => setLeftSelected([])}
                            onLoadDirectory={(p) => {
                                loadPaneDirectory('left', p, activePaneRef.current === 'left');
                            }}
                            onOpenFile={(filePath) => handlePaneOpenFile('left', filePath)}
                            focusedItem={leftFocused}
                            onSetFocusedItem={setLeftFocused}
                            modifiedDateMode={modifiedDateMode}
                            onModifiedDateModeChange={onModifiedDateModeChange}
                            groupBy={groupBy}
                            onGroupByChange={onGroupByChange}
                        />
                    </div>

                    <div className="dual-pane-footer">
                        <span>{leftItemCount} {t('common.items')}</span>
                        {leftSelected.length > 0 && (
                            <span>{leftSelected.length} {t('common.selected')}</span>
                        )}
                    </div>
                </div>

                {/* Right Pane */}
                <div
                    className={`dual-pane-panel ${activePane === 'right' ? 'active' : ''}`}
                    onClick={() => handleActivate('right')}
                    onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }}
                    onDrop={(e) => handlePaneDrop('right', e)}
                >
                    <div className="dual-pane-header">
                        <div className="dual-pane-title-area">
                            <span className="dual-pane-badge">
                                {activePane === 'right' ? t('dualPane.active') : t('dualPane.rightPane')}
                            </span>
                            <span className="dual-pane-path" title={rightPath}>
                                {rightPath}
                            </span>
                        </div>

                        <div className="dual-pane-header-actions">
                            {volumes && volumes.length > 0 && (
                                <div className="dual-pane-drives">
                                    {volumes.map(vol => (
                                        <button
                                            key={vol.mount_point}
                                            className={`dual-pane-drive-btn ${rightPath.startsWith(vol.mount_point) ? 'active' : ''}`}
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                if (!ready) return;
                                                selectPane('right');
                                                loadPaneDirectory('right', vol.mount_point, true);
                                            }}
                                            title={vol.volume_name || vol.mount_point}
                                        >
                                            {vol.mount_point.replace(/[\\/]/g, '')}
                                        </button>
                                    ))}
                                </div>
                            )}

                            <button
                                className="dual-pane-mini-btn"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    handleGoUp('right');
                                }}
                                disabled={!rightPath || isRootPath(rightPath)}
                                aria-label={t('dualPane.up')}
                                title={t('dualPane.up')}
                            >
                                ↑
                            </button>
                            <button
                                className="dual-pane-mini-btn"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    loadPaneDirectory('right', rightPath);
                                }}
                                title={t('common.refresh')}
                            >
                                ⟳
                            </button>
                        </div>
                    </div>

                    <div className="dual-pane-content">
                        <FileList
                            data={displayedRightData}
                            isLoading={rightLoading}
                            viewMode={viewMode}
                            isActive={activePane === 'right'}
                            targetDirectory={rightPath}
                            onRefresh={() => loadPaneDirectory('right', rightPathRef.current, false)}
                            disableArrowKeys={isPreviewOpen}
                            onColumnsChange={onColumnsChange}
                            selectedItems={rightSelected}
                            onSelectItem={handleRightSelect}
                            onSelectMultiple={setRightSelected}
                            onClearSelection={() => setRightSelected([])}
                            onLoadDirectory={(p) => {
                                loadPaneDirectory('right', p, activePaneRef.current === 'right');
                            }}
                            onOpenFile={(filePath) => handlePaneOpenFile('right', filePath)}
                            focusedItem={rightFocused}
                            onSetFocusedItem={setRightFocused}
                            modifiedDateMode={modifiedDateMode}
                            onModifiedDateModeChange={onModifiedDateModeChange}
                            groupBy={groupBy}
                            onGroupByChange={onGroupByChange}
                        />
                    </div>

                    <div className="dual-pane-footer">
                        <span>{rightItemCount} {t('common.items')}</span>
                        {rightSelected.length > 0 && (
                            <span>{rightSelected.length} {t('common.selected')}</span>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
};

export default DualPane;
