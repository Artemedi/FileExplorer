import React, { useEffect, useMemo, useRef, useState } from 'react';
import { isActiveOperationStatus, useOperations } from '../../providers/OperationsProvider';
import { useTranslation } from '../../i18n';
import { formatFileSize } from '../../utils/formatters';
import './operationsIndicator.css';

const RING_RADIUS = 7;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function formatElapsed(startedAt, finishedAt, now) {
    const end = finishedAt || now;
    const secs = Math.max(0, Math.floor((end - startedAt) / 1000));
    const mins = Math.floor(secs / 60);
    const rem = secs % 60;
    return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

/**
 * Formats total elapsed duration (`finishedAt - startedAt`) on finished operation cards
 * (e.g. `< 0.1s`, `1.8s` / `1.8 с`, `1m 05s` / `1 м 05 с`, `1h 02m`).
 */
export function formatCompletedDuration(startedAt, finishedAt, lang = 'en') {
    if (typeof startedAt !== 'number' || typeof finishedAt !== 'number') {
        return '';
    }
    const ms = Math.max(0, finishedAt - startedAt);
    const isRu = String(lang || '').toLowerCase().startsWith('ru');

    if (ms < 100) {
        return isRu ? '< 0.1 с' : '< 0.1s';
    }
    if (ms < 60_000) {
        const secs = (ms / 1000).toFixed(1);
        return isRu ? `${secs} с` : `${secs}s`;
    }
    if (ms < 3_600_000) {
        const totalSecs = Math.floor(ms / 1000);
        const mins = Math.floor(totalSecs / 60);
        const remSecs = String(totalSecs % 60).padStart(2, '0');
        return isRu ? `${mins} м ${remSecs} с` : `${mins}m ${remSecs}s`;
    }
    const totalMins = Math.floor(ms / 60_000);
    const hours = Math.floor(totalMins / 60);
    const remMins = String(totalMins % 60).padStart(2, '0');
    return isRu ? `${hours} ч ${remMins} м` : `${hours}h ${remMins}m`;
}

function getKindLabel(kind, t) {
    switch (kind) {
        case 'move':
            return t('operations.kindMove', 'Move');
        case 'delete':
            return t('operations.kindDelete', 'Delete');
        case 'download':
            return t('operations.kindDownload', 'Download');
        case 'upload':
            return t('operations.kindUpload', 'Upload');
        case 'archive':
            return t('operations.kindArchive', 'Archive');
        case 'command':
            return t('operations.kindCommand', 'Command');
        default:
            return t('operations.kindCopy', 'Copy');
    }
}

function getKindGlyph(kind) {
    switch (kind) {
        case 'move':
            return '⇄';
        case 'delete':
            return '✕';
        case 'download':
            return '↓';
        case 'upload':
            return '↑';
        case 'archive':
            return '🗜';
        case 'command':
            return '>_';
        default:
            return '⧉';
    }
}

function getStatusOrderRank(status) {
    if (status === 'running') return 0;
    if (status === 'paused') return 1;
    if (status === 'queued') return 2;
    return 3;
}

const OperationsIndicator = () => {
    const {
        operations,
        activeOperations,
        completedOperations,
        isSequentialQueue,
        setIsSequentialQueue,
        pauseOperation,
        resumeOperation,
        cancelOperation,
        dismissOperation,
        clearCompleted,
    } = useOperations();
    const { t, language } = useTranslation();
    const [isOpen, setIsOpen] = useState(false);
    const [now, setNow] = useState(() => Date.now());
    const containerRef = useRef(null);

    const hasActive = activeOperations.length > 0;
    const allPaused = hasActive && activeOperations.every((op) => op.status === 'paused');
    const hasErrors = completedOperations.some((op) => op.status === 'error');

    useEffect(() => {
        if (!hasActive || !isOpen) return;
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [hasActive, isOpen]);

    useEffect(() => {
        if (!isOpen) return;
        const handleClickOutside = (e) => {
            if (containerRef.current && !containerRef.current.contains(e.target)) {
                setIsOpen(false);
            }
        };
        const handleEscape = (e) => {
            if (e.key === 'Escape') {
                setIsOpen(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        document.addEventListener('keydown', handleEscape);
        return () => {
            document.removeEventListener('mousedown', handleClickOutside);
            document.removeEventListener('keydown', handleEscape);
        };
    }, [isOpen]);

    const aggregateProgress = useMemo(() => {
        if (!hasActive) return null;
        let done = 0;
        let total = 0;
        let hasDeterminate = false;
        for (const op of activeOperations) {
            if (typeof op.bytesTotal === 'number' && op.bytesTotal > 0) {
                hasDeterminate = true;
                done += Math.min(op.bytesDone || 0, op.bytesTotal);
                total += op.bytesTotal;
            }
        }
        if (!hasDeterminate || total <= 0) return null;
        return Math.min(100, Math.max(0, Math.round((done / total) * 100)));
    }, [hasActive, activeOperations]);

    const orderedOperations = useMemo(() => {
        return [...operations].sort((a, b) => {
            const rankDiff = getStatusOrderRank(a.status) - getStatusOrderRank(b.status);
            if (rankDiff !== 0) return rankDiff;
            if (a.status === 'queued' && b.status === 'queued') {
                return (a.startedAt || 0) - (b.startedAt || 0);
            }
            return (b.startedAt || 0) - (a.startedAt || 0);
        });
    }, [operations]);

    if (operations.length === 0) {
        return null;
    }

    const strokeDashoffset =
        aggregateProgress !== null
            ? RING_CIRCUMFERENCE * (1 - aggregateProgress / 100)
            : RING_CIRCUMFERENCE * 0.68;

    const pillLabel = hasActive
        ? (aggregateProgress !== null
            ? `${activeOperations.length} • ${aggregateProgress}%`
            : `${activeOperations.length}`)
        : (hasErrors
            ? t('operations.statusError', 'Error')
            : t('operations.statusDone', 'Done'));

    return (
        <div className="operations-indicator" ref={containerRef}>
            <button
                type="button"
                className={`operations-pill ${hasActive ? (allPaused ? 'is-paused' : 'is-running') : hasErrors ? 'has-error' : 'is-done'} ${isOpen ? 'is-open' : ''}`}
                onClick={() => setIsOpen((prev) => !prev)}
                aria-expanded={isOpen}
                aria-haspopup="true"
                aria-label={t('operations.title', 'Background operations')}
                title={t('operations.title', 'Background operations')}
            >
                <span className="operations-ring-wrap" aria-hidden="true">
                    {hasActive ? (
                        <svg
                            className={`operations-ring ${aggregateProgress === null && !allPaused ? 'is-spinning' : ''}`}
                            width="18"
                            height="18"
                            viewBox="0 0 18 18"
                        >
                            <circle
                                className="operations-ring-track"
                                cx="9"
                                cy="9"
                                r={RING_RADIUS}
                                fill="none"
                                strokeWidth="2"
                            />
                            <circle
                                className="operations-ring-fill"
                                cx="9"
                                cy="9"
                                r={RING_RADIUS}
                                fill="none"
                                strokeWidth="2"
                                strokeDasharray={RING_CIRCUMFERENCE}
                                strokeDashoffset={strokeDashoffset}
                                strokeLinecap="round"
                            />
                        </svg>
                    ) : (
                        <span className="operations-status-dot">{hasErrors ? '!' : '✓'}</span>
                    )}
                </span>
                <span className="operations-pill-text">{pillLabel}</span>
                {isSequentialQueue && (
                    <span className="operations-pill-queue-tag" aria-hidden="true">
                        1×
                    </span>
                )}
                <span className="operations-pill-chevron" aria-hidden="true">
                    {isOpen ? '▴' : '▾'}
                </span>
            </button>

            {isOpen && (
                <div
                    className="operations-popover"
                    role="region"
                    aria-label={t('operations.title', 'Background operations')}
                >
                    <div className="operations-popover-header">
                        <div className="operations-popover-title">
                            <span>{t('operations.title', 'Operations')}</span>
                            {hasActive && (
                                <span className="operations-active-badge">
                                    {t('operations.activeCount', { count: activeOperations.length }, `${activeOperations.length} active`)}
                                </span>
                            )}
                        </div>
                        <div className="operations-popover-header-actions">
                            <button
                                type="button"
                                className={`operations-queue-toggle ${isSequentialQueue ? 'is-active' : ''}`}
                                onClick={() => setIsSequentialQueue((prev) => !prev)}
                                aria-pressed={isSequentialQueue}
                                aria-label={t('operations.sequentialQueueLabel', 'Sequential queue (1×)')}
                                title={t(
                                    'operations.sequentialQueueHint',
                                    '1× mode: run queued transfers strictly one at a time'
                                )}
                            >
                                1×
                            </button>
                            {completedOperations.length > 0 && (
                                <button
                                    type="button"
                                    className="operations-clear-btn"
                                    onClick={clearCompleted}
                                >
                                    {t('operations.clearCompleted', 'Clear completed')}
                                </button>
                            )}
                        </div>
                    </div>

                    <div className="operations-popover-list">
                        {orderedOperations.map((op) => {
                            const isActive = isActiveOperationStatus(op.status);
                            const hasTotal = typeof op.bytesTotal === 'number' && op.bytesTotal > 0;
                            const pct = hasTotal
                                ? Math.min(100, Math.max(0, Math.round(((op.bytesDone || 0) / op.bytesTotal) * 100)))
                                : null;
                            const kindLabel = getKindLabel(op.kind, t);
                            const subtitleText = op.status === 'cancelled'
                                ? `${t('operations.statusCancelled', 'Cancelled')}${op.subtitle ? ` • ${op.subtitle}` : ''}`
                                : (op.error || (op.currentItem ? op.currentItem : op.subtitle));
                            const completedDuration = !isActive
                                ? formatCompletedDuration(op.startedAt, op.finishedAt, language)
                                : '';

                            return (
                                <div
                                    key={op.id}
                                    className={`operation-row status-${op.status}`}
                                >
                                    <div className="operation-row-top">
                                        <span className={`operation-kind-badge kind-${op.kind}`} title={kindLabel}>
                                            {getKindGlyph(op.kind)}
                                        </span>
                                        <div className="operation-row-main">
                                            <div className="operation-row-title" title={op.title}>
                                                {op.title}
                                            </div>
                                            {subtitleText && (
                                                <div className="operation-row-subtitle" title={subtitleText}>
                                                    {subtitleText}
                                                </div>
                                            )}
                                        </div>

                                        <div className="operation-row-actions">
                                            {op.status === 'running' && (
                                                <span className="operation-row-metric">
                                                    {pct !== null
                                                        ? `${pct}%`
                                                        : formatElapsed(op.startedAt, op.finishedAt, now)}
                                                </span>
                                            )}
                                            {op.status === 'paused' && (
                                                <span className="operation-row-metric is-paused">
                                                    {pct !== null
                                                        ? `${t('operations.statusPaused', 'Paused')} • ${pct}%`
                                                        : t('operations.statusPaused', 'Paused')}
                                                </span>
                                            )}
                                            {op.status === 'queued' && (
                                                <span className="operation-row-metric is-queued">
                                                    {t('operations.statusQueued', 'Queued')}
                                                </span>
                                            )}

                                            {!isActive && completedDuration && (
                                                <span className="operation-elapsed-badge">
                                                    {completedDuration}
                                                </span>
                                            )}

                                            {op.status === 'running' && (
                                                <button
                                                    type="button"
                                                    className="operation-ctrl-btn"
                                                    onClick={() => pauseOperation(op.id)}
                                                    aria-label={t('operations.pause', 'Pause')}
                                                    title={t('operations.pause', 'Pause')}
                                                >
                                                    ⏸
                                                </button>
                                            )}
                                            {op.status === 'paused' && (
                                                <button
                                                    type="button"
                                                    className="operation-ctrl-btn is-resume"
                                                    onClick={() => resumeOperation(op.id)}
                                                    aria-label={t('operations.resume', 'Resume')}
                                                    title={t('operations.resume', 'Resume')}
                                                >
                                                    ▶
                                                </button>
                                            )}

                                            {isActive ? (
                                                <button
                                                    type="button"
                                                    className="operation-ctrl-btn is-cancel"
                                                    onClick={() => cancelOperation(op.id)}
                                                    aria-label={t('operations.cancel', 'Cancel')}
                                                    title={t('operations.cancel', 'Cancel')}
                                                >
                                                    ✕
                                                </button>
                                            ) : (
                                                <button
                                                    type="button"
                                                    className="operation-dismiss-btn"
                                                    onClick={() => dismissOperation(op.id)}
                                                    aria-label={t('common.close', 'Close')}
                                                    title={t('common.close', 'Close')}
                                                >
                                                    ✕
                                                </button>
                                            )}
                                        </div>
                                    </div>

                                    {(op.status === 'running' || op.status === 'paused') && (
                                        <>
                                            <div className="operation-progress-track">
                                                <div
                                                    className={`operation-progress-bar ${pct === null && op.status === 'running' ? 'is-indeterminate' : ''} ${op.status === 'paused' ? 'is-paused' : ''}`}
                                                    style={pct !== null ? { width: `${pct}%` } : undefined}
                                                />
                                            </div>
                                            {(hasTotal || op.bytesDone > 0 || op.itemsDone > 0) && (
                                                <div className="operation-row-stats">
                                                    <span>
                                                        {hasTotal
                                                            ? `${formatFileSize(op.bytesDone || 0)} / ${formatFileSize(op.bytesTotal)}`
                                                            : op.bytesDone > 0
                                                                ? formatFileSize(op.bytesDone)
                                                                : ''}
                                                        {op.itemsDone > 0
                                                            ? `${(hasTotal || op.bytesDone > 0) ? ' • ' : ''}${op.itemsDone}${op.itemsTotal ? `/${op.itemsTotal}` : ''} ${t('common.items', 'items')}`
                                                            : ''}
                                                    </span>
                                                    {op.status === 'running' && op.speedBps > 0 && (
                                                        <span>{formatFileSize(op.speedBps)}/s</span>
                                                    )}
                                                </div>
                                            )}
                                        </>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}
        </div>
    );
};

export default OperationsIndicator;
