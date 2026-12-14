import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';

const MAX_COMPLETED_OPERATIONS = 25;

const noopOperations = {
    operations: [],
    activeOperations: [],
    completedOperations: [],
    startOperation: () => '',
    updateOperation: () => {},
    finishOperation: () => {},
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
    const running = [];
    const finished = [];
    for (const op of list) {
        if (op.status === 'running') {
            running.push(op);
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
    return list.filter((op) => op.status === 'running' || keepIds.has(op.id));
}

export default function OperationsProvider({ children }) {
    const [operations, setOperations] = useState([]);
    const speedSamplesRef = useRef(new Map());

    const startOperation = useCallback((meta = {}) => {
        const id = meta.id || nextOperationId();
        const now = Date.now();
        const entry = {
            id,
            kind: meta.kind || 'copy',
            title: meta.title || 'Operation',
            subtitle: meta.subtitle || '',
            status: 'running',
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
        setOperations((prev) =>
            trimCompletedHistory(
                prev.map((op) => {
                    if (op.id !== id) return op;
                    const finalBytesDone =
                        status === 'done' && typeof op.bytesTotal === 'number' && op.bytesTotal > op.bytesDone
                            ? op.bytesTotal
                            : op.bytesDone;
                    const finalItemsDone =
                        status === 'done' && typeof op.itemsTotal === 'number' && op.itemsTotal > op.itemsDone
                            ? op.itemsTotal
                            : op.itemsDone;
                    return {
                        ...op,
                        status: status === 'error' ? 'error' : 'done',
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

    const dismissOperation = useCallback((id) => {
        if (!id) return;
        speedSamplesRef.current.delete(id);
        setOperations((prev) => prev.filter((op) => op.id !== id));
    }, []);

    const clearCompleted = useCallback(() => {
        setOperations((prev) => prev.filter((op) => op.status === 'running'));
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
                        if (op.id !== opId || op.status !== 'running') return op;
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
                            speedBps: nextSpeed,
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
        () => operations.filter((op) => op.status === 'running'),
        [operations]
    );

    const completedOperations = useMemo(
        () => operations.filter((op) => op.status !== 'running'),
        [operations]
    );

    const value = useMemo(
        () => ({
            operations,
            activeOperations,
            completedOperations,
            startOperation,
            updateOperation,
            finishOperation,
            dismissOperation,
            clearCompleted,
        }),
        [
            operations,
            activeOperations,
            completedOperations,
            startOperation,
            updateOperation,
            finishOperation,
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
