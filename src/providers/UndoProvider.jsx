import React, { createContext, useContext, useState, useCallback, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useSftp } from './SftpProvider';
import { useTranslation } from '../i18n';
import { getDirectoryPath, getFileName, replaceFileName } from '../utils/pathUtils';
import { formatErrorMessage } from '../utils/formatters';
import { showError, showSuccess } from '../utils/NotificationSystem';

export const MAX_UNDO_STACK = 30;

const DEFAULT_UNDO_CONTEXT = {
    undoStack: [],
    canUndo: false,
    isUndoing: false,
    lastAction: null,
    pushUndo: () => {},
    clearUndo: () => {},
    performUndo: async () => false,
};

export const UndoContext = createContext(DEFAULT_UNDO_CONTEXT);

/**
 * Executes a batch of SFTP renames safely, using two-phase sibling staging when destination names
 * overlap with source names in the same batch, and rolling back on mid-batch failure.
 *
 * @param {Array<{old_path: string, new_path: string, isDirectory?: boolean}>} pairs
 * @param {(sftpPath: string, newName: string, isDirectory?: boolean) => Promise<boolean>} renameSftpItem
 * @returns {Promise<Array<{old_path: string, new_path: string, isDirectory?: boolean}>>}
 */
export async function applySftpBatchRename(pairs, renameSftpItem) {
    const active = (pairs || []).filter((p) => p && p.old_path && p.new_path && p.old_path !== p.new_path);
    if (active.length === 0) return [];

    const sourceSet = new Set(active.map((p) => p.old_path));
    const hasOverlap = active.some((p) => sourceSet.has(p.new_path));

    if (!hasOverlap) {
        const applied = [];
        for (let i = 0; i < active.length; i++) {
            const pair = active[i];
            const targetName = getFileName(pair.new_path);
            const ok = await renameSftpItem(pair.old_path, targetName, pair.isDirectory);
            if (!ok) {
                for (let j = applied.length - 1; j >= 0; j--) {
                    const prev = applied[j];
                    await renameSftpItem(prev.new_path, getFileName(prev.old_path), prev.isDirectory);
                }
                throw new Error(`Failed to rename SFTP item "${getFileName(pair.old_path)}"`);
            }
            applied.push(pair);
        }
        return applied;
    }

    const stamp = Date.now();
    const staged = [];
    for (let i = 0; i < active.length; i++) {
        const pair = active[i];
        const tmpName = `.explr-bren-${stamp}-${i}.tmp`;
        const tmpPath = replaceFileName(pair.old_path, tmpName);
        const ok = await renameSftpItem(pair.old_path, tmpName, pair.isDirectory);
        if (!ok) {
            for (let j = staged.length - 1; j >= 0; j--) {
                const s = staged[j];
                await renameSftpItem(s.tmpPath, getFileName(s.pair.old_path), s.pair.isDirectory);
            }
            throw new Error(`Failed to stage SFTP rename for "${getFileName(pair.old_path)}"`);
        }
        staged.push({ pair, tmpPath });
    }

    for (let i = 0; i < staged.length; i++) {
        const { pair, tmpPath } = staged[i];
        const finalName = getFileName(pair.new_path);
        const ok = await renameSftpItem(tmpPath, finalName, pair.isDirectory);
        if (!ok) {
            for (let j = i - 1; j >= 0; j--) {
                const prev = staged[j];
                await renameSftpItem(prev.pair.new_path, getFileName(prev.tmpPath), prev.pair.isDirectory);
            }
            for (let j = staged.length - 1; j >= 0; j--) {
                const prev = staged[j];
                await renameSftpItem(prev.tmpPath, getFileName(prev.pair.old_path), prev.pair.isDirectory);
            }
            throw new Error(`Failed to finalize SFTP rename to "${finalName}"`);
        }
    }

    return active;
}

function collectAffectedDirectories(action) {
    const dirs = new Set();
    const addDirOf = (p) => {
        if (!p) return;
        const dir = getDirectoryPath(p);
        if (dir) dirs.add(dir);
    };

    if (!action) return [];
    if (action.type === 'single_rename') {
        addDirOf(action.oldPath);
        addDirOf(action.newPath);
    } else if (action.type === 'bulk_rename') {
        for (const p of action.renames || []) {
            addDirOf(p.old_path);
            addDirOf(p.new_path);
        }
    } else if (action.type === 'move') {
        for (const m of action.moves || []) {
            addDirOf(m.fromPath);
            addDirOf(m.toPath);
        }
    } else if (action.type === 'copy') {
        for (const p of action.createdPaths || []) {
            addDirOf(p);
        }
    }
    return [...dirs];
}

export default function UndoProvider({ children }) {
    const [undoStack, setUndoStack] = useState([]);
    const [isUndoing, setIsUndoing] = useState(false);
    const stackRef = useRef([]);
    const isUndoingRef = useRef(false);

    const { isSftpPath, renameSftpItem } = useSftp();
    const { t } = useTranslation();

    const pushUndo = useCallback((action) => {
        if (!action || !action.type) return;
        const entry = {
            ...action,
            id: `undo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            timestamp: Date.now(),
        };
        const next = [entry, ...stackRef.current].slice(0, MAX_UNDO_STACK);
        stackRef.current = next;
        setUndoStack(next);
    }, []);

    const clearUndo = useCallback(() => {
        stackRef.current = [];
        setUndoStack([]);
    }, []);

    const performUndo = useCallback(async () => {
        if (isUndoingRef.current || stackRef.current.length === 0) {
            return false;
        }

        const action = stackRef.current[0];
        isUndoingRef.current = true;
        setIsUndoing(true);

        try {
            let toastMessage = '';

            if (action.type === 'single_rename') {
                const { oldPath, newPath, isDirectory } = action;
                const sftp = Boolean(action.isSftp || isSftpPath(oldPath) || isSftpPath(newPath));
                if (sftp) {
                    const ok = await renameSftpItem(newPath, getFileName(oldPath), isDirectory);
                    if (!ok) {
                        throw new Error(`Failed to undo SFTP rename for "${getFileName(newPath)}"`);
                    }
                } else {
                    await invoke('rename', {
                        oldPath: newPath,
                        newPath: oldPath,
                    });
                }
                toastMessage = t(
                    'undo.undoneSingleRename',
                    { name: getFileName(oldPath) },
                    `Undid rename: ${getFileName(oldPath)}`
                );
            } else if (action.type === 'bulk_rename') {
                const pairs = Array.isArray(action.renames) ? action.renames : [];
                if (pairs.length === 0) {
                    return false;
                }
                const reversed = pairs.map((p) => ({
                    old_path: p.new_path,
                    new_path: p.old_path,
                    ...(typeof p.isDirectory === 'boolean' ? { isDirectory: p.isDirectory } : {}),
                }));
                const sftp = Boolean(
                    action.isSftp || pairs.some((p) => isSftpPath(p.old_path) || isSftpPath(p.new_path))
                );
                if (sftp) {
                    await applySftpBatchRename(reversed, renameSftpItem);
                } else {
                    const localReversed = reversed.map((p) => ({
                        old_path: p.old_path,
                        new_path: p.new_path,
                    }));
                    await invoke('bulk_rename_items', { renames: localReversed });
                }
                toastMessage = t(
                    'undo.undoneBulkRename',
                    { count: pairs.length },
                    `Undid bulk rename (${pairs.length} items)`
                );
            } else if (action.type === 'move') {
                const moves = Array.isArray(action.moves) ? action.moves : [];
                if (moves.length === 0) {
                    return false;
                }
                for (let i = moves.length - 1; i >= 0; i--) {
                    const { fromPath, toPath } = moves[i];
                    try {
                        await invoke('rename', {
                            oldPath: toPath,
                            newPath: fromPath,
                        });
                    } catch (_) {
                        await invoke('copy_file_or_dir', {
                            sourcePath: toPath,
                            destinationPath: fromPath,
                        });
                        await invoke('move_to_trash', { path: toPath });
                    }
                }
                toastMessage =
                    moves.length === 1
                        ? t(
                              'undo.undoneSingleMove',
                              { name: getFileName(moves[0].fromPath) },
                              `Undid move: ${getFileName(moves[0].fromPath)}`
                          )
                        : t(
                              'undo.undoneBatchMove',
                              { count: moves.length },
                              `Undid move (${moves.length} items)`
                          );
            } else if (action.type === 'copy') {
                const createdPaths = (Array.isArray(action.createdPaths) ? action.createdPaths : []).filter(
                    Boolean
                );
                if (createdPaths.length === 0) {
                    return false;
                }
                if (createdPaths.length === 1) {
                    await invoke('move_to_trash', { path: createdPaths[0] });
                } else {
                    await invoke('move_items_to_trash', { paths: createdPaths });
                }
                toastMessage =
                    createdPaths.length === 1
                        ? t(
                              'undo.undoneSingleCopy',
                              { name: getFileName(createdPaths[0]) },
                              `Undid copy: ${getFileName(createdPaths[0])}`
                          )
                        : t(
                              'undo.undoneBatchCopy',
                              { count: createdPaths.length },
                              `Undid copy (${createdPaths.length} items)`
                          );
            } else {
                return false;
            }

            const remaining = stackRef.current.filter((entry) => entry.id !== action.id);
            stackRef.current = remaining;
            setUndoStack(remaining);

            if (toastMessage) {
                showSuccess(toastMessage);
            }

            const affectedDirs = collectAffectedDirectories(action);
            if (typeof window !== 'undefined') {
                window.dispatchEvent(
                    new CustomEvent('explr-undo-completed', {
                        detail: { action, affectedDirs },
                    })
                );
            }

            return true;
        } catch (err) {
            const msg = formatErrorMessage(err);
            console.error('Undo operation failed:', err);
            showError(t('undo.failed', { error: msg }, `Undo failed: ${msg}`));
            return false;
        } finally {
            isUndoingRef.current = false;
            setIsUndoing(false);
        }
    }, [isSftpPath, renameSftpItem, t]);

    const contextValue = {
        undoStack,
        canUndo: undoStack.length > 0,
        isUndoing,
        lastAction: undoStack[0] || null,
        pushUndo,
        clearUndo,
        performUndo,
    };

    return <UndoContext.Provider value={contextValue}>{children}</UndoContext.Provider>;
}

/**
 * Safe hook returning UndoContext (falls back to a harmless no-op default when rendered outside UndoProvider).
 */
export function useUndo() {
    return useContext(UndoContext) || DEFAULT_UNDO_CONTEXT;
}
