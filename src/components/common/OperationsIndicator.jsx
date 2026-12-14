import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useOperations } from '../../providers/OperationsProvider';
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

const OperationsIndicator = () => {
    const {
        operations,
        activeOperations,
        completedOperations,
        dismissOperation,
        clearCompleted,
    } = useOperations();
    const { t } = useTranslation();
    const [isOpen, setIsOpen] = useState(false);
    const [now, setNow] = useState(() => Date.now());
    const containerRef = useRef(null);

    const hasRunning = activeOperations.length > 0;
    const hasErrors = completedOperations.some((op) => op.status === 'error');

    useEffect(() => {
        if (!hasRunning || !isOpen) return;
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [hasRunning, isOpen]);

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
        if (!hasRunning) return null;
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
    }, [hasRunning, activeOperations]);

    const orderedOperations = useMemo(() => {
        return [...operations].sort((a, b) => {
            if (a.status === 'running' && b.status !== 'running') return -1;
            if (a.status !== 'running' && b.status === 'running') return 1;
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

    const pillLabel = hasRunning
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
                className={`operations-pill ${hasRunning ? 'is-running' : hasErrors ? 'has-error' : 'is-done'} ${isOpen ? 'is-open' : ''}`}
                onClick={() => setIsOpen((prev) => !prev)}
                aria-expanded={isOpen}
                aria-haspopup="true"
                aria-label={t('operations.title', 'Background operations')}
                title={t('operations.title', 'Background operations')}
            >
                <span className="operations-ring-wrap" aria-hidden="true">
                    {hasRunning ? (
                        <svg
                            className={`operations-ring ${aggregateProgress === null ? 'is-spinning' : ''}`}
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
                            {hasRunning && (
                                <span className="operations-active-badge">
                                    {t('operations.activeCount', { count: activeOperations.length }, `${activeOperations.length} active`)}
                                </span>
                            )}
                        </div>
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

                    <div className="operations-popover-list">
                        {orderedOperations.map((op) => {
                            const hasTotal = typeof op.bytesTotal === 'number' && op.bytesTotal > 0;
                            const pct = hasTotal
                                ? Math.min(100, Math.max(0, Math.round(((op.bytesDone || 0) / op.bytesTotal) * 100)))
                                : null;
                            const kindLabel = getKindLabel(op.kind, t);
                            const subtitleText = op.error
                                || (op.currentItem ? op.currentItem : op.subtitle);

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
                                        {op.status === 'running' ? (
                                            <span className="operation-row-metric">
                                                {pct !== null
                                                    ? `${pct}%`
                                                    : formatElapsed(op.startedAt, op.finishedAt, now)}
                                            </span>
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

                                    {op.status === 'running' && (
                                        <>
                                            <div className="operation-progress-track">
                                                <div
                                                    className={`operation-progress-bar ${pct === null ? 'is-indeterminate' : ''}`}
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
                                                    {op.speedBps > 0 && (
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
