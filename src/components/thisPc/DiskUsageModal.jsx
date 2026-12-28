import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import ReactDOM from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useTranslation } from '../../i18n';
import { formatFileSize, formatErrorMessage } from '../../utils/formatters';
import { getDirectoryPath } from '../../utils/pathUtils';
import { showConfirm, showError, showSuccess } from '../../utils/NotificationSystem';
import { squarify, getExtensionColor } from '../../utils/squarifiedTreemap';
import './diskUsageModal.css';

let scanCounter = 1;
const createScanId = () => `du-${Date.now()}-${scanCounter++}`;

const DiskUsageModal = ({ isOpen, targetPath, onClose, onNavigateToPath }) => {
    const { t } = useTranslation();

    const [useAllocatedSize, setUseAllocatedSize] = useState(false);
    const [isScanning, setIsScanning] = useState(false);
    const [progress, setProgress] = useState(null);
    const [summary, setSummary] = useState(null);
    const [currentView, setCurrentView] = useState(null);
    const [selectedPath, setSelectedPath] = useState(null);
    const [selectedExt, setSelectedExt] = useState(null);
    const [error, setError] = useState(null);
    const [hoveredTile, setHoveredTile] = useState(null);
    const [tooltipPos, setTooltipPos] = useState({ left: 0, top: 0 });
    const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });

    const activeScanIdRef = useRef(null);
    const isScanningRef = useRef(false);
    const modalRef = useRef(null);
    const canvasRef = useRef(null);
    const treemapWrapRef = useRef(null);
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;

    const cancelActiveScan = useCallback(async () => {
        const sid = activeScanIdRef.current;
        if (sid && isScanningRef.current) {
            try {
                await invoke('cancel_disk_usage_scan', { scanId: sid });
            } catch {
                // ignore cancellation race
            }
        }
    }, []);

    const startScan = useCallback(async (pathToScan, allocated) => {
        if (!pathToScan) return;
        await cancelActiveScan();

        const scanId = createScanId();
        activeScanIdRef.current = scanId;
        isScanningRef.current = true;
        setIsScanning(true);
        setError(null);
        setProgress({
            scan_id: scanId,
            scanned_files: 0,
            scanned_dirs: 0,
            total_bytes: 0,
            skipped_entries: 0,
            current_path: pathToScan,
        });
        setSelectedPath(null);
        setSelectedExt(null);
        setHoveredTile(null);

        try {
            const result = await invoke('start_disk_usage_scan', {
                rootPath: pathToScan,
                scanId,
                useAllocatedSize: allocated,
            });
            if (activeScanIdRef.current !== scanId) return;
            setSummary(result);
            setCurrentView(result?.root_view || null);
        } catch (err) {
            if (activeScanIdRef.current !== scanId) return;
            setError(formatErrorMessage(err));
        } finally {
            if (activeScanIdRef.current === scanId) {
                isScanningRef.current = false;
                setIsScanning(false);
            }
        }
    }, [cancelActiveScan]);

    // Subscribe to backend progress events while modal is open
    useEffect(() => {
        if (!isOpen) return undefined;
        let mounted = true;
        let unlistenFn = null;

        listen('disk-usage-progress', (event) => {
            if (!mounted) return;
            const payload = event?.payload;
            if (!payload || payload.scan_id !== activeScanIdRef.current) return;
            setProgress(payload);
        })
            .then((unlisten) => {
                if (!mounted) {
                    unlisten();
                } else {
                    unlistenFn = unlisten;
                }
            })
            .catch(() => {});

        return () => {
            mounted = false;
            if (unlistenFn) unlistenFn();
        };
    }, [isOpen]);

    // Trigger scan whenever modal opens or targetPath / size mode changes
    useEffect(() => {
        if (!isOpen || !targetPath) return undefined;
        startScan(targetPath, useAllocatedSize);
        return () => {
            cancelActiveScan();
        };
    }, [isOpen, targetPath, useAllocatedSize, startScan, cancelActiveScan]);

    // Escape key closes modal
    useEffect(() => {
        if (!isOpen) return undefined;
        const handleKeyDown = (event) => {
            if (event.key === 'Escape') {
                event.stopPropagation();
                cancelActiveScan();
                onCloseRef.current?.();
            }
        };
        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [isOpen, cancelActiveScan]);

    // Focus modal on open
    useEffect(() => {
        if (isOpen && modalRef.current) {
            modalRef.current.focus();
        }
    }, [isOpen]);

    // Observe treemap container size
    useEffect(() => {
        if (!isOpen) return undefined;
        const container = treemapWrapRef.current;
        if (!container) return undefined;

        const updateSize = () => {
            const rect = container.getBoundingClientRect();
            const w = Math.floor(rect.width);
            const h = Math.floor(rect.height);
            setCanvasSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
        };

        updateSize();

        if (typeof ResizeObserver !== 'undefined') {
            const observer = new ResizeObserver(updateSize);
            observer.observe(container);
            return () => observer.disconnect();
        }
        window.addEventListener('resize', updateSize);
        return () => window.removeEventListener('resize', updateSize);
    }, [isOpen]);

    const drillDownTo = useCallback(async (nodePath) => {
        const scanId = currentView?.scan_id || summary?.scan_id || activeScanIdRef.current;
        if (!scanId || !nodePath) return;
        try {
            const nextView = await invoke('get_disk_usage_node', {
                scanId,
                nodePath,
            });
            setCurrentView(nextView);
            setSelectedPath(null);
            setHoveredTile(null);
            setError(null);
        } catch (err) {
            setError(formatErrorMessage(err));
        }
    }, [currentView?.scan_id, summary?.scan_id]);

    const handleGoUp = useCallback(() => {
        const crumbs = currentView?.breadcrumbs || [];
        if (crumbs.length >= 2) {
            drillDownTo(crumbs[crumbs.length - 2].path);
        }
    }, [currentView?.breadcrumbs, drillDownTo]);

    const handleOpenInExplorer = useCallback((entry) => {
        if (!entry || entry.is_aggregated_other) return;
        const dest = entry.is_dir ? entry.path : getDirectoryPath(entry.path);
        if (dest && typeof onNavigateToPath === 'function') {
            cancelActiveScan();
            onNavigateToPath(dest);
            onCloseRef.current?.();
        }
    }, [cancelActiveScan, onNavigateToPath]);

    const handleMoveToTrash = useCallback(async (entry) => {
        if (!entry || entry.is_aggregated_other) return;
        const scanId = currentView?.scan_id || summary?.scan_id;
        if (!scanId) return;

        const confirmed = await showConfirm(
            t('diskUsage.confirmTrash', 'Move "{name}" ({size}) to Recycle Bin / Trash?')
                .replace('{name}', entry.name)
                .replace('{size}', formatFileSize(entry.size))
        );
        if (!confirmed) return;

        try {
            const updatedParentView = await invoke('remove_disk_usage_node', {
                scanId,
                nodePath: entry.path,
            });
            setCurrentView(updatedParentView);
            setSummary((prev) => {
                if (!prev) return prev;
                const deltaFiles = entry.file_count || (entry.is_dir ? 0 : 1);
                const deltaDirs = (entry.dir_count || 0) + (entry.is_dir ? 1 : 0);
                return {
                    ...prev,
                    total_bytes: Math.max(0, (prev.total_bytes || 0) - (entry.size || 0)),
                    scanned_files: Math.max(0, (prev.scanned_files || 0) - deltaFiles),
                    scanned_dirs: Math.max(0, (prev.scanned_dirs || 0) - deltaDirs),
                };
            });
            if (selectedPath === entry.path) {
                setSelectedPath(null);
            }
            setHoveredTile(null);
            showSuccess(
                t('diskUsage.trashSuccess', 'Moved "{name}" to Trash').replace('{name}', entry.name)
            );
        } catch (err) {
            const msg = formatErrorMessage(err);
            showError(msg);
            setError(msg);
        }
    }, [currentView?.scan_id, summary?.scan_id, selectedPath, t]);

    const treemapRects = useMemo(() => {
        const items = currentView?.treemap_items || [];
        if (!items.length || canvasSize.width <= 0 || canvasSize.height <= 0) {
            return [];
        }
        return squarify(items, {
            x: 0,
            y: 0,
            width: canvasSize.width,
            height: canvasSize.height,
        });
    }, [currentView?.treemap_items, canvasSize.width, canvasSize.height]);

    // Draw HiDPI Squarified Treemap on canvas
    useEffect(() => {
        if (!isOpen) return;
        const canvas = canvasRef.current;
        if (!canvas || canvasSize.width <= 0 || canvasSize.height <= 0) return;

        const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
        if (!ctx) return;

        const dpr = typeof window !== 'undefined' && window.devicePixelRatio ? window.devicePixelRatio : 1;
        canvas.width = Math.max(1, Math.floor(canvasSize.width * dpr));
        canvas.height = Math.max(1, Math.floor(canvasSize.height * dpr));
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        ctx.fillStyle = '#0a0c10';
        ctx.fillRect(0, 0, canvasSize.width, canvasSize.height);

        for (let i = 0; i < treemapRects.length; i++) {
            const rect = treemapRects[i];
            const item = rect.item;
            const pad = rect.width > 4 && rect.height > 4 ? 1 : 0;
            const rx = rect.x + pad;
            const ry = rect.y + pad;
            const rw = Math.max(0, rect.width - pad * 2);
            const rh = Math.max(0, rect.height - pad * 2);
            if (rw <= 0 || rh <= 0) continue;

            const isSelected = selectedPath && item.path === selectedPath;
            const isHovered = hoveredTile && item.path === hoveredTile.item.path;
            const matchesExt = !selectedExt || item.ext === selectedExt;

            ctx.save();
            ctx.globalAlpha = matchesExt ? 1 : 0.24;

            // Base fill
            ctx.fillStyle = getExtensionColor(item.ext);
            ctx.fillRect(rx, ry, rw, rh);

            // Subtle dark cushion bevel shading
            if (rw >= 6 && rh >= 6) {
                ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
                ctx.fillRect(rx, ry, rw, 1.5);
                ctx.fillRect(rx, ry, 1.5, rh);

                ctx.fillStyle = 'rgba(0, 0, 0, 0.28)';
                ctx.fillRect(rx, ry + rh - 1.5, rw, 1.5);
                ctx.fillRect(rx + rw - 1.5, ry, 1.5, rh);
            }

            // Highlight border for selected / hovered / extension-matched tile
            if (isSelected || isHovered || (selectedExt && matchesExt)) {
                ctx.strokeStyle = isSelected ? '#ffffff' : isHovered ? '#e2e8f0' : '#93c5fd';
                ctx.lineWidth = isSelected ? 2.5 : 1.5;
                ctx.strokeRect(rx + 1, ry + 1, Math.max(0, rw - 2), Math.max(0, rh - 2));
            }

            // Clipped label on tiles >= 48x22px
            if (rw >= 48 && rh >= 22) {
                ctx.beginPath();
                ctx.rect(rx + 3, ry + 2, rw - 6, rh - 4);
                ctx.clip();

                ctx.font = '600 11px system-ui, -apple-system, sans-serif';
                ctx.textBaseline = 'top';
                ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
                ctx.fillText(item.name, rx + 6, ry + 5);
                ctx.fillStyle = '#ffffff';
                ctx.fillText(item.name, rx + 5, ry + 4);

                if (rh >= 38) {
                    ctx.font = '500 10px ui-monospace, SFMono-Regular, monospace';
                    ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
                    ctx.fillText(formatFileSize(item.size), rx + 5, ry + 19);
                }
            }

            ctx.restore();
        }
    }, [isOpen, treemapRects, canvasSize.width, canvasSize.height, selectedPath, selectedExt, hoveredTile]);

    const hitTestTreemap = useCallback((clientX, clientY) => {
        const canvas = canvasRef.current;
        if (!canvas) return null;
        const bounds = canvas.getBoundingClientRect();
        const x = clientX - bounds.left;
        const y = clientY - bounds.top;
        for (let i = treemapRects.length - 1; i >= 0; i--) {
            const r = treemapRects[i];
            if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) {
                return { rect: r, relX: x, relY: y, bounds };
            }
        }
        return null;
    }, [treemapRects]);

    const handleCanvasMouseMove = useCallback((event) => {
        const hit = hitTestTreemap(event.clientX, event.clientY);
        if (!hit) {
            setHoveredTile(null);
            return;
        }
        setHoveredTile(hit.rect);
        const tooltipW = 300;
        const tooltipH = 82;
        const left = Math.min(
            Math.max(8, hit.relX + 14),
            Math.max(8, hit.bounds.width - tooltipW - 8)
        );
        const top =
            hit.relY + 14 + tooltipH > hit.bounds.height
                ? Math.max(8, hit.relY - tooltipH - 10)
                : Math.max(8, hit.relY + 14);
        setTooltipPos({ left, top });
    }, [hitTestTreemap]);

    const handleCanvasClick = useCallback((event) => {
        const hit = hitTestTreemap(event.clientX, event.clientY);
        if (!hit) return;
        const item = hit.rect.item;
        if (item.is_dir) {
            drillDownTo(item.path);
        } else {
            setSelectedPath(item.path);
        }
    }, [hitTestTreemap, drillDownTo]);

    if (!isOpen) return null;

    const breadcrumbs = currentView?.breadcrumbs || [];
    const children = currentView?.children || [];
    const extensions = currentView?.extensions || [];
    const skippedCount = isScanning
        ? (progress?.skipped_entries || 0)
        : (summary?.skipped_entries || 0);
    const canGoUp = breadcrumbs.length > 1;

    return ReactDOM.createPortal(
        <div
            className="disk-usage-overlay"
            onClick={(e) => {
                if (e.target === e.currentTarget) {
                    cancelActiveScan();
                    onClose?.();
                }
            }}
        >
            <div
                className="disk-usage-modal"
                ref={modalRef}
                tabIndex={-1}
                role="dialog"
                aria-modal="true"
                aria-label={t('diskUsage.title', 'Disk Usage Analyzer')}
            >
                {/* Header */}
                <div className="disk-usage-header">
                    <div className="disk-usage-title-group">
                        <h2 className="disk-usage-title">
                            {t('diskUsage.title', 'Disk Usage Analyzer')}
                        </h2>
                        <span className="disk-usage-target-pill" title={targetPath}>
                            {targetPath}
                        </span>
                    </div>

                    <div className="disk-usage-header-controls">
                        <div className="disk-usage-segmented" role="group" aria-label={t('diskUsage.sizeMode', 'Size mode')}>
                            <button
                                type="button"
                                className={!useAllocatedSize ? 'is-active' : ''}
                                onClick={() => setUseAllocatedSize(false)}
                            >
                                {t('diskUsage.logicalSize', 'Size')}
                            </button>
                            <button
                                type="button"
                                className={useAllocatedSize ? 'is-active' : ''}
                                onClick={() => setUseAllocatedSize(true)}
                            >
                                {t('diskUsage.onDiskSize', 'On Disk')}
                            </button>
                        </div>

                        <button
                            type="button"
                            className="disk-usage-btn"
                            onClick={() => startScan(targetPath, useAllocatedSize)}
                            disabled={isScanning}
                        >
                            {t('diskUsage.rescan', 'Rescan')}
                        </button>

                        {isScanning && (
                            <button
                                type="button"
                                className="disk-usage-btn is-danger"
                                onClick={cancelActiveScan}
                            >
                                {t('diskUsage.stop', 'Stop')}
                            </button>
                        )}

                        <button
                            type="button"
                            className="disk-usage-close-btn"
                            onClick={() => {
                                cancelActiveScan();
                                onClose?.();
                            }}
                            aria-label={t('common.close', 'Close')}
                        >
                            ×
                        </button>
                    </div>
                </div>

                {/* Live Progress / Summary Strip */}
                <div className="disk-usage-status-strip">
                    {isScanning ? (
                        <div className="disk-usage-progress-wrap">
                            <div className="disk-usage-progress-bar" aria-label="Scanning progress">
                                <div className="disk-usage-progress-indeterminate" />
                            </div>
                            <span>
                                {t('diskUsage.scanning', 'Scanning...')} {(progress?.scanned_files || 0).toLocaleString()} {t('diskUsage.files', 'files')} • {formatFileSize(progress?.total_bytes || 0)}
                            </span>
                            {progress?.current_path && (
                                <span className="disk-usage-current-path" title={progress.current_path}>
                                    {progress.current_path}
                                </span>
                            )}
                        </div>
                    ) : (
                        <div className="disk-usage-progress-wrap">
                            <span>
                                {formatFileSize(summary?.total_bytes || 0)} • {(summary?.scanned_files || 0).toLocaleString()} {t('diskUsage.files', 'files')} • {(summary?.scanned_dirs || 0).toLocaleString()} {t('diskUsage.folders', 'folders')}
                                {typeof summary?.duration_ms === 'number' ? ` • ${(summary.duration_ms / 1000).toFixed(2)}s` : ''}
                            </span>
                            {summary?.cancelled && (
                                <span className="disk-usage-cancelled-pill">
                                    {t('diskUsage.partialCancelled', 'Partial (stopped)')}
                                </span>
                            )}
                        </div>
                    )}

                    {skippedCount > 0 && (
                        <span
                            className="disk-usage-skipped-pill"
                            title={t('diskUsage.skippedHint', 'Entries skipped due to permissions, reparse points, or cloud placeholders')}
                        >
                            {t('diskUsage.skippedCount', '{count} skipped').replace('{count}', skippedCount.toLocaleString())}
                        </span>
                    )}
                </div>

                {error && (
                    <div className="disk-usage-error-banner" role="alert">
                        {error}
                    </div>
                )}

                {/* Breadcrumbs & Up */}
                <div className="disk-usage-nav-bar">
                    <button
                        type="button"
                        className="disk-usage-btn"
                        onClick={handleGoUp}
                        disabled={!canGoUp}
                    >
                        ↑ {t('diskUsage.up', 'Up')}
                    </button>

                    <div className="disk-usage-breadcrumbs" aria-label="Breadcrumbs">
                        {breadcrumbs.map((crumb, index) => {
                            const isLast = index === breadcrumbs.length - 1;
                            return (
                                <React.Fragment key={crumb.path}>
                                    {index > 0 && <span className="disk-usage-crumb-sep">/</span>}
                                    <button
                                        type="button"
                                        className={`disk-usage-crumb ${isLast ? 'is-current' : ''}`}
                                        onClick={() => !isLast && drillDownTo(crumb.path)}
                                        title={crumb.path}
                                    >
                                        {crumb.name}
                                    </button>
                                </React.Fragment>
                            );
                        })}
                    </div>

                    {currentView && (
                        <div className="disk-usage-node-totals">
                            <strong>{formatFileSize(currentView.total_bytes)}</strong>
                            <span>
                                {currentView.file_count.toLocaleString()} {t('diskUsage.files', 'files')}
                            </span>
                        </div>
                    )}
                </div>

                {/* Main Split: Ranked Table + Extensions + Treemap */}
                <div className="disk-usage-body">
                    <div className="disk-usage-split">
                        {/* Left: Ranked Folders & Files Table */}
                        <div className="disk-usage-table-pane">
                            <table className="disk-usage-table">
                                <thead>
                                    <tr>
                                        <th>{t('diskUsage.colName', 'Name')}</th>
                                        <th>{t('diskUsage.colShare', 'Share')}</th>
                                        <th className="num">{t('diskUsage.colSize', 'Size')}</th>
                                        <th className="num">{t('diskUsage.colFiles', 'Files')}</th>
                                        <th className="num">%</th>
                                        <th>{t('diskUsage.colActions', 'Actions')}</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {children.length === 0 ? (
                                        <tr>
                                            <td colSpan={6} style={{ textAlign: 'center', padding: '24px', color: 'var(--text-tertiary, #7c879c)' }}>
                                                {isScanning
                                                    ? t('diskUsage.scanning', 'Scanning...')
                                                    : t('diskUsage.emptyFolder', 'No items in this folder')}
                                            </td>
                                        </tr>
                                    ) : (
                                        children.map((entry) => {
                                            const isSelected = selectedPath === entry.path;
                                            const swatchColor = getExtensionColor(entry.ext || (entry.is_dir ? '(folder)' : '(no ext)'));
                                            return (
                                                <tr
                                                    key={entry.path}
                                                    className={isSelected ? 'is-selected' : ''}
                                                    onClick={() => setSelectedPath(entry.path)}
                                                    onDoubleClick={() => {
                                                        if (entry.is_dir && !entry.is_aggregated_other) {
                                                            drillDownTo(entry.path);
                                                        }
                                                    }}
                                                >
                                                    <td>
                                                        <div className="disk-usage-name-cell" title={entry.path}>
                                                            <span
                                                                className="disk-usage-kind-badge"
                                                                style={{ backgroundColor: swatchColor }}
                                                            />
                                                            <span className="disk-usage-name-text">
                                                                {entry.is_dir ? '📁 ' : ''}{entry.name}
                                                            </span>
                                                        </div>
                                                    </td>
                                                    <td>
                                                        <div className="disk-usage-bar-track">
                                                            <div
                                                                className="disk-usage-bar-fill"
                                                                style={{
                                                                    width: `${Math.min(100, Math.max(entry.percentage > 0 ? 2 : 0, entry.percentage))}%`,
                                                                    backgroundColor: swatchColor,
                                                                }}
                                                            />
                                                        </div>
                                                    </td>
                                                    <td className="num">{formatFileSize(entry.size)}</td>
                                                    <td className="num">{entry.file_count.toLocaleString()}</td>
                                                    <td className="num">{entry.percentage.toFixed(1)}%</td>
                                                    <td>
                                                        {!entry.is_aggregated_other && (
                                                            <div className="disk-usage-row-actions">
                                                                <button
                                                                    type="button"
                                                                    className="disk-usage-row-btn"
                                                                    onClick={(e) => {
                                                                        e.stopPropagation();
                                                                        handleOpenInExplorer(entry);
                                                                    }}
                                                                    title={t('diskUsage.openInExplorer', 'Open in Explorer')}
                                                                >
                                                                    {t('diskUsage.open', 'Open')}
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    className="disk-usage-row-btn is-trash"
                                                                    onClick={(e) => {
                                                                        e.stopPropagation();
                                                                        handleMoveToTrash(entry);
                                                                    }}
                                                                    title={t('diskUsage.moveToTrash', 'Move to Trash')}
                                                                >
                                                                    {t('diskUsage.trash', 'Trash')}
                                                                </button>
                                                            </div>
                                                        )}
                                                    </td>
                                                </tr>
                                            );
                                        })
                                    )}
                                </tbody>
                            </table>
                        </div>

                        {/* Right: Extension Breakdown */}
                        <div className="disk-usage-ext-pane">
                            <div className="disk-usage-ext-header">
                                <span>{t('diskUsage.extensionsTitle', 'By Extension')}</span>
                                {selectedExt && (
                                    <button
                                        type="button"
                                        className="disk-usage-ext-clear"
                                        onClick={() => setSelectedExt(null)}
                                    >
                                        {t('diskUsage.clearHighlight', 'Clear filter')}
                                    </button>
                                )}
                            </div>
                            <div className="disk-usage-ext-list">
                                {extensions.map((extStat) => {
                                    const active = selectedExt === extStat.ext;
                                    const color = getExtensionColor(extStat.ext);
                                    return (
                                        <button
                                            key={extStat.ext}
                                            type="button"
                                            className={`disk-usage-ext-row ${active ? 'is-active' : ''}`}
                                            onClick={() => setSelectedExt((prev) => (prev === extStat.ext ? null : extStat.ext))}
                                            title={`${extStat.ext} — ${formatFileSize(extStat.bytes)} (${extStat.percentage.toFixed(1)}%)`}
                                        >
                                            <span
                                                className="disk-usage-ext-swatch"
                                                style={{ backgroundColor: color }}
                                            />
                                            <span className="disk-usage-ext-name">{extStat.ext}</span>
                                            <span className="disk-usage-ext-count">
                                                {extStat.file_count.toLocaleString()}
                                            </span>
                                            <span className="disk-usage-ext-size">
                                                {formatFileSize(extStat.bytes)}
                                            </span>
                                            <div className="disk-usage-ext-bar-wrap">
                                                <div
                                                    className="disk-usage-ext-bar-fill"
                                                    style={{
                                                        width: `${Math.min(100, Math.max(extStat.percentage > 0 ? 2 : 0, extStat.percentage))}%`,
                                                        backgroundColor: color,
                                                    }}
                                                />
                                            </div>
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    </div>

                    {/* Bottom: Responsive HiDPI Squarified Treemap */}
                    <div className="disk-usage-treemap-section" ref={treemapWrapRef}>
                        <canvas
                            ref={canvasRef}
                            className="disk-usage-treemap-canvas"
                            onMouseMove={handleCanvasMouseMove}
                            onMouseLeave={() => setHoveredTile(null)}
                            onClick={handleCanvasClick}
                        />
                        {treemapRects.length === 0 && (
                            <div className="disk-usage-treemap-empty">
                                {isScanning
                                    ? t('diskUsage.buildingMap', 'Building disk usage map...')
                                    : t('diskUsage.noTreemapData', 'No sized items to visualize')}
                            </div>
                        )}
                        {hoveredTile && (
                            <div
                                className="disk-usage-tooltip"
                                style={{ left: `${tooltipPos.left}px`, top: `${tooltipPos.top}px` }}
                            >
                                <div className="disk-usage-tooltip-name">{hoveredTile.item.name}</div>
                                <div className="disk-usage-tooltip-path">{hoveredTile.item.path}</div>
                                <div className="disk-usage-tooltip-meta">
                                    <span>{formatFileSize(hoveredTile.item.size)}</span>
                                    <span>
                                        {currentView?.total_bytes > 0
                                            ? `${((hoveredTile.item.size / currentView.total_bytes) * 100).toFixed(1)}%`
                                            : '0.0%'}
                                    </span>
                                    <span>
                                        {hoveredTile.item.file_count.toLocaleString()} {t('diskUsage.files', 'files')}
                                    </span>
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </div>,
        document.body
    );
};

export default DiskUsageModal;
