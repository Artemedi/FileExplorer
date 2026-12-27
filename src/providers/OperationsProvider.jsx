import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isOperationCancelledError } from '../utils/fileLockUtils';

const MAX_COMPLETED_OPERATIONS = 25;
export const SEQUENTIAL_QUEUE_STORAGE_KEY = 'explr_ops_sequential_queue';

export function isActiveOperationStatus(status) {
    return status === 'running' || status === 'paused' || status === 'queued';
}

const noopOperations = {
    operations: [],
    activeOperations: [],
    completedOperations: [],
    isSequentialQueue: false,
    setIsSequentialQueue: () => {},
    startOperation: () => '',
    updateOperation: () => {},
    finishOperation: () => {},
    pauseOperation: async () => {},
    resumeOperation: async () => {},
    cancelOperation: async () => {},
    runQueuedOrImmediate: (_opId, taskFn) => taskFn(),
    dismissOperation: () => {},
    clearCompleted: () => {},
};

export const OperationsContext = createContext(noopOperations);

export const useOperations = () => useContext(OperationsContext) || noopOperations;

let operationCounter = 0;

function nextOperationId() {
    operationCounter += 1;
    return `op-${Date.now()}-${operationCounter}`;
}

function trimCompletedHistory(list) {
    const active = [];
    const finished = [];
    for (const op of list) {
        if (isActiveOperationStatus(op.status)) {
            active.push(op);
        } else {
            finished.push(op);
        }
    }
    if (finished.length <= MAX_COMPLETED_OPERATIONS) {
        return list;
    }
    const keepIds = new Set(
        finished
            .sort((a, b) => (b.finishedAt || b.startedAt || 0) - (a.finishedAt || a.startedAt || 0))
            .slice(0, MAX_COMPLETED_OPERATIONS)
            .map((op) => op.id)
    );
    return list.filter((op) => isActiveOperationStatus(op.status) || keepIds.has(op.id));
}

export default function OperationsProvider({ children }) {
    const [operations, setOperations] = useState([]);
    const [isSequentialQueue, setIsSequentialQueueState] = useState(() => {
        try {
            return localStorage.getItem(SEQUENTIAL_QUEUE_STORAGE_KEY) === 'true';
        } catch {
            return false;
        }
    });

    const isSequentialQueueRef = useRef(isSequentialQueue);
    isSequentialQueueRef.current = isSequentialQueue;

    const speedSamplesRef = useRef(new Map());
    const activeManagedSetRef = useRef(new Set());
    const pendingQueueRef = useRef([]);
    const cancelledIdsRef = useRef(new Set());
    const pumpQueueRef = useRef(null);

    const pumpQueue = useCallback(() => {
        while (pendingQueueRef.current.length > 0) {
            if (isSequentialQueueRef.current && activeManagedSetRef.current.size > 0) {
                break;
            }
            const nextItem = pendingQueueRef.current.shift();
            if (!nextItem || nextItem.cancelled) {
                continue;
            }
            if (nextItem.opId && cancelledIdsRef.current.has(nextItem.opId)) {
                nextItem.reject(new Error('Operation cancelled'));
                continue;
            }

            const trackToken = nextItem.opId || Symbol('managed-op');
            activeManagedSetRef.current.add(trackToken);

            if (nextItem.opId) {
                const now = Date.now();
                speedSamplesRef.current.set(nextItem.opId, { bytes: 0, ts: now, speed: 0 });
                setOperations((prev) =>
                    prev.map((op) =>
                        op.id === nextItem.opId && op.status === 'queued'
                            ? { ...op, status: 'running', startedAt: now }
                            : op
                    )
                );
            }

            Promise.resolve()
                .then(() => nextItem.taskFn())
                .then(nextItem.resolve, nextItem.reject)
                .finally(() => {
                    activeManagedSetRef.current.delete(trackToken);
                    pumpQueueRef.current?.();
                });
        }
    }, []);
    pumpQueueRef.current = pumpQueue;

    const setIsSequentialQueue = useCallback((nextValue) => {
        setIsSequentialQueueState((prev) => {
            const resolved = typeof nextValue === 'function' ? Boolean(nextValue(prev)) : Boolean(nextValue);
            isSequentialQueueRef.current = resolved;
            try {
                localStorage.setItem(SEQUENTIAL_QUEUE_STORAGE_KEY, resolved ? 'true' : 'false');
            } catch {
                // Ignore storage quota / sandbox errors
            }
            if (!resolved) {
                queueMicrotask(() => pumpQueueRef.current?.());
            }
            return resolved;
        });
    }, []);

    const startOperation = useCallback((meta = {}) => {
        const id = meta.id || nextOperationId();
        cancelledIdsRef.current.delete(id);
        const now = Date.now();
        const initialStatus = meta.status || 'running';
        const entry = {
            id,
            kind: meta.kind || 'copy',
            title: meta.title || 'Operation',
            subtitle: meta.subtitle || '',
            status: initialStatus,
            bytesDone: meta.bytesDone ?? 0,
            bytesTotal: meta.bytesTotal ?? null,
            itemsDone: meta.itemsDone ?? 0,
            itemsTotal: meta.itemsTotal ?? null,
            currentItem: meta.currentItem || null,
            speedBps: 0,
            startedAt: now,
            finishedAt: null,
            error: null,
        };
        speedSamplesRef.current.set(id, { bytes: entry.bytesDone, ts: now, speed: 0 });
        setOperations((prev) => [entry, ...prev.filter((op) => op.id !== id)]);
        return id;
    }, []);

    const updateOperation = useCallback((id, patch) => {
        if (!id || !patch) return;
        setOperations((prev) =>
            prev.map((op) => {
                if (op.id !== id) return op;
                return { ...op, ...patch };
            })
        );
    }, []);

    const finishOperation = useCallback((id, status = 'done', error = null) => {
        if (!id) return;
        speedSamplesRef.current.delete(id);
        const now = Date.now();
        const wasCancelled =
            status === 'cancelled' ||
            cancelledIdsRef.current.has(id) ||
            isOperationCancelledError(error);

        setOperations((prev) =>
            trimCompletedHistory(
                prev.map((op) => {
                    if (op.id !== id) return op;
                    if (op.status === 'cancelled' || wasCancelled) {
                        return {
                            ...op,
                            status: 'cancelled',
                            speedBps: 0,
                            finishedAt: op.finishedAt || now,
                            error: null,
                        };
                    }
                    const nextStatus = status === 'error' ? 'error' : 'done';
                    const finalBytesDone =
                        nextStatus === 'done' && typeof op.bytesTotal === 'number' && op.bytesTotal > op.bytesDone
                            ? op.bytesTotal
                            : op.bytesDone;
                    const finalItemsDone =
                        nextStatus === 'done' && typeof op.itemsTotal === 'number' && op.itemsTotal > op.itemsDone
                            ? op.itemsTotal
                            : op.itemsDone;
                    return {
                        ...op,
                        status: nextStatus,
                        bytesDone: finalBytesDone,
                        itemsDone: finalItemsDone,
                        speedBps: 0,
                        finishedAt: now,
                        error: error ? String(error) : null,
                    };
                })
            )
        );
    }, []);

    const pauseOperation = useCallback(async (id) => {
        if (!id) return;
        setOperations((prev) =>
            prev.map((op) =>
                op.id === id && op.status === 'running'
                    ? { ...op, status: 'paused', speedBps: 0 }
                    : op
            )
        );
        try {
            await invoke('control_operation', {
                operationId: id,
                action: 'pause',
            });
        } catch (err) {
            console.warn(`Failed to pause operation ${id}:`, err);
        }
    }, []);

    const resumeOperation = useCallback(async (id) => {
        if (!id) return;
        const now = Date.now();
        setOperations((prev) =>
            prev.map((op) => {
                if (op.id === id && op.status === 'paused') {
                    speedSamplesRef.current.set(id, { bytes: op.bytesDone || 0, ts: now, speed: 0 });
                    return { ...op, status: 'running' };
                }
                return op;
            })
        );
        try {
            await invoke('control_operation', {
                operationId: id,
                action: 'resume',
            });
        } catch (err) {
            console.warn(`Failed to resume operation ${id}:`, err);
        }
    }, []);

    const cancelOperation = useCallback(async (id) => {
        if (!id) return;
        cancelledIdsRef.current.add(id);
        speedSamplesRef.current.delete(id);
        const now = Date.now();

        // Check if this task is still sitting in the sequential queue before starting
        const queuedIdx = pendingQueueRef.current.findIndex((item) => item.opId === id && !item.cancelled);
        const wasQueuedOnly = queuedIdx !== -1;
        if (wasQueuedOnly) {
            const [queuedItem] = pendingQueueRef.current.splice(queuedIdx, 1);
            queuedItem.cancelled = true;
            queuedItem.reject(new Error('Operation cancelled'));
        }

        setOperations((prev) =>
            trimCompletedHistory(
                prev.map((op) =>
                    op.id === id && isActiveOperationStatus(op.status)
                        ? { ...op, status: 'cancelled', speedBps: 0, finishedAt: now, error: null }
                        : op
                )
            )
        );

        if (wasQueuedOnly) {
            pumpQueueRef.current?.();
            return;
        }

        try {
            await invoke('control_operation', {
                operationId: id,
                action: 'cancel',
            });
        } catch (err) {
            console.warn(`Failed to cancel operation ${id}:`, err);
        }
    }, []);

    const runQueuedOrImmediate = useCallback((opId, taskFn) => {
        if (typeof taskFn !== 'function') {
            return Promise.resolve();
        }
        if (opId && cancelledIdsRef.current.has(opId)) {
            return Promise.reject(new Error('Operation cancelled'));
        }

        const shouldQueue = isSequentialQueueRef.current && activeManagedSetRef.current.size > 0;
        if (!shouldQueue) {
            const trackToken = opId || Symbol('managed-op');
            activeManagedSetRef.current.add(trackToken);
            if (opId) {
                const now = Date.now();
                setOperations((prev) =>
                    prev.map((op) =>
                        op.id === opId && op.status === 'queued'
                            ? { ...op, status: 'running', startedAt: now }
                            : op
                    )
                );
            }
            return Promise.resolve()
                .then(() => taskFn())
                .finally(() => {
                    activeManagedSetRef.current.delete(trackToken);
                    pumpQueueRef.current?.();
                });
        }

        if (opId) {
            setOperations((prev) =>
                prev.map((op) =>
                    op.id === opId && op.status === 'running'
                        ? { ...op, status: 'queued', speedBps: 0 }
                        : op
                )
            );
        }

        return new Promise((resolve, reject) => {
            pendingQueueRef.current.push({
                opId,
                taskFn,
                resolve,
                reject,
                cancelled: false,
            });
            pumpQueueRef.current?.();
        });
    }, []);

    const dismissOperation = useCallback((id) => {
        if (!id) return;
        speedSamplesRef.current.delete(id);
        cancelledIdsRef.current.delete(id);
        setOperations((prev) => prev.filter((op) => op.id !== id));
    }, []);

    const clearCompleted = useCallback(() => {
        setOperations((prev) => prev.filter((op) => isActiveOperationStatus(op.status)));
    }, []);

    useEffect(() => {
        let mounted = true;
        let unlisten = null;

        Promise.resolve(
            listen('operation-progress', (event) => {
                if (!mounted) return;
                const payload = event?.payload;
                const opId = payload?.operation_id;
                if (!opId) return;

                const now = Date.now();
                const bytesDone = Number(payload.bytes_done ?? 0);
                const sample = speedSamplesRef.current.get(opId);
                let nextSpeed = sample?.speed || 0;
                if (sample) {
                    const dtMs = now - sample.ts;
                    const deltaBytes = bytesDone - sample.bytes;
                    if (dtMs >= 200 && deltaBytes >= 0) {
                        const instant = (deltaBytes * 1000) / dtMs;
                        nextSpeed = sample.speed > 0 ? sample.speed * 0.6 + instant * 0.4 : instant;
                        speedSamplesRef.current.set(opId, { bytes: bytesDone, ts: now, speed: nextSpeed });
                    }
                } else {
                    speedSamplesRef.current.set(opId, { bytes: bytesDone, ts: now, speed: 0 });
                }

                setOperations((prev) =>
                    prev.map((op) => {
                        if (op.id !== opId || (op.status !== 'running' && op.status !== 'paused')) return op;
                        return {
                            ...op,
                            bytesDone,
                            bytesTotal: payload.bytes_total !== undefined && payload.bytes_total !== null
                                ? Number(payload.bytes_total)
                                : op.bytesTotal,
                            itemsDone: payload.items_done !== undefined && payload.items_done !== null
                                ? Number(payload.items_done)
                                : op.itemsDone,
                            itemsTotal: payload.items_total !== undefined && payload.items_total !== null
                                ? Number(payload.items_total)
                                : op.itemsTotal,
                            currentItem: payload.current_item ?? op.currentItem,
                            speedBps: op.status === 'paused' ? 0 : nextSpeed,
                        };
                    })
                );
            })
        )
            .then((fn) => {
                if (!mounted) {
                    if (typeof fn === 'function') fn();
                } else {
                    unlisten = fn;
                }
            })
            .catch(() => {});

        return () => {
            mounted = false;
            if (typeof unlisten === 'function') {
                unlisten();
            }
        };
    }, []);

    const activeOperations = useMemo(
        () => operations.filter((op) => isActiveOperationStatus(op.status)),
        [operations]
    );

    const completedOperations = useMemo(
        () => operations.filter((op) => !isActiveOperationStatus(op.status)),
        [operations]
    );

    const value = useMemo(
        () => ({
            operations,
            activeOperations,
            completedOperations,
            isSequentialQueue,
            setIsSequentialQueue,
            startOperation,
            updateOperation,
            finishOperation,
            pauseOperation,
            resumeOperation,
            cancelOperation,
            runQueuedOrImmediate,
            dismissOperation,
            clearCompleted,
        }),
        [
            operations,
            activeOperations,
            completedOperations,
            isSequentialQueue,
            setIsSequentialQueue,
            startOperation,
            updateOperation,
            finishOperation,
            pauseOperation,
            resumeOperation,
            cancelOperation,
            runQueuedOrImmediate,
            dismissOperation,
            clearCompleted,
        ]
    );

    return (
        <OperationsContext.Provider value={value}>
            {children}
        </OperationsContext.Provider>
    );
}
