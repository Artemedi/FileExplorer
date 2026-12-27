import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useSftp } from '../../providers/SftpProvider';
import { useTranslation } from '../../i18n';
import { formatFileSize } from '../../utils/formatters';
import { isArchivePath, parseArchivePath } from '../../utils/archivePaths';
import { showConfirm, showError, showSuccess } from '../../utils/NotificationSystem';
import './textEditorModal.css';

const WINDOW_BYTES = 256 * 1024;

const TextEditorModal = ({ isOpen, item, onClose, onSaved }) => {
    const { isSftpPath, openSftpFile, saveSftpFile } = useSftp();
    const { t } = useTranslation();

    const [content, setContent] = useState('');
    const [originalContent, setOriginalContent] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [error, setError] = useState('');
    const [isLargeReadonly, setIsLargeReadonly] = useState(false);
    const [totalBytes, setTotalBytes] = useState(0);
    const [offset, setOffset] = useState(0);
    const [bytesRead, setBytesRead] = useState(0);
    const [encoding, setEncoding] = useState('UTF-8');
    const [showSearch, setShowSearch] = useState(false);
    const [searchTerm, setSearchTerm] = useState('');

    const textareaRef = useRef(null);
    const searchInputRef = useRef(null);
    const isArchiveEntry = Boolean(item?.path && isArchivePath(item.path));
    const isReadOnly = isArchiveEntry || isLargeReadonly;
    const isDirty = !isReadOnly && content !== originalContent;
    const isSftp = Boolean(item?.path && isSftpPath(item.path));

    const loadWindow = useCallback(async (targetItem, targetOffset = 0) => {
        if (!targetItem?.path) return;
        setIsLoading(true);
        setError('');
        try {
            if (isArchivePath(targetItem.path)) {
                const parsed = parseArchivePath(targetItem.path);
                if (!parsed || !parsed.innerPath) {
                    setError('Invalid archive entry path');
                    return;
                }
                const win = await invoke('read_archive_text_window', {
                    archivePath: parsed.archivePath,
                    entryPath: parsed.innerPath,
                    offset: targetOffset,
                    maxBytes: WINDOW_BYTES,
                });
                setContent(win.text || '');
                setOriginalContent(win.text || '');
                setIsLargeReadonly(true);
                setTotalBytes(Number(win.total_bytes || 0));
                setOffset(Number(win.offset || 0));
                setBytesRead(Number(win.bytes_read || 0));
                setEncoding(win.encoding || 'UTF-8');
            } else if (isSftpPath(targetItem.path)) {
                const text = await openSftpFile(targetItem.path);
                if (text === null) {
                    setError(t('editor.loadError', 'Failed to read remote file'));
                    return;
                }
                setContent(text);
                setOriginalContent(text);
                setIsLargeReadonly(false);
                setTotalBytes(text.length);
                setOffset(0);
                setBytesRead(text.length);
                setEncoding('UTF-8');
            } else {
                const win = await invoke('read_text_file_window', {
                    path: targetItem.path,
                    offset: targetOffset,
                    maxBytes: WINDOW_BYTES,
                });
                setContent(win.text || '');
                setOriginalContent(win.text || '');
                setIsLargeReadonly(Boolean(win.is_large_readonly));
                setTotalBytes(Number(win.total_bytes || 0));
                setOffset(Number(win.offset || 0));
                setBytesRead(Number(win.bytes_read || 0));
                setEncoding(win.encoding || 'UTF-8');
            }
        } catch (err) {
            setError(err?.message || String(err));
        } finally {
            setIsLoading(false);
        }
    }, [isSftpPath, openSftpFile, t]);

    useEffect(() => {
        if (isOpen && item?.path) {
            setShowSearch(false);
            setSearchTerm('');
            loadWindow(item, 0);
        }
    }, [isOpen, item?.path, loadWindow]);

    const handleClose = useCallback(async () => {
        if (isDirty) {
            const discard = await showConfirm(
                t('editor.unsavedConfirm', 'You have unsaved changes. Discard and close?'),
                t('editor.unsavedTitle', 'Unsaved Changes')
            );
            if (!discard) return;
        }
        onClose?.();
    }, [isDirty, onClose, t]);

    const handleSave = useCallback(async () => {
        if (!item?.path || isReadOnly || isSaving) return;
        setIsSaving(true);
        try {
            if (isSftp) {
                const ok = await saveSftpFile(item.path, content);
                if (!ok) return;
            } else {
                await invoke('save_text_file', {
                    path: item.path,
                    content,
                });
                showSuccess(t('editor.saved', 'File saved'));
            }
            setOriginalContent(content);
            onSaved?.();
        } catch (err) {
            showError(`${t('editor.saveError', 'Failed to save file')}: ${err?.message || err}`);
        } finally {
            setIsSaving(false);
        }
    }, [item?.path, isReadOnly, isSaving, isSftp, saveSftpFile, content, onSaved, t]);

    useEffect(() => {
        if (!isOpen) return;
        const handleKeyDown = (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                e.preventDefault();
                handleSave();
            } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
                e.preventDefault();
                setShowSearch(true);
                setTimeout(() => searchInputRef.current?.focus(), 0);
            } else if (e.key === 'Escape') {
                e.preventDefault();
                if (showSearch) {
                    setShowSearch(false);
                } else {
                    handleClose();
                }
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [isOpen, showSearch, handleSave, handleClose]);

    const matchCount = useMemo(() => {
        if (!searchTerm || !content) return 0;
        const needle = searchTerm.toLowerCase();
        const hay = content.toLowerCase();
        let count = 0;
        let idx = 0;
        while ((idx = hay.indexOf(needle, idx)) !== -1) {
            count += 1;
            idx += needle.length;
        }
        return count;
    }, [content, searchTerm]);

    const lineCount = useMemo(() => (content ? content.split('\n').length : 1), [content]);

    if (!isOpen || !item) return null;

    const canPrevChunk = isReadOnly && offset > 0;
    const canNextChunk = isReadOnly && offset + bytesRead < totalBytes;
    const pctPosition = totalBytes > 0 ? Math.round((offset / totalBytes) * 100) : 0;

    return (
        <div
            className="modal-overlay text-editor-overlay"
            role="dialog"
            aria-modal="true"
            aria-label={item.name}
            onClick={(e) => {
                if (e.target === e.currentTarget) handleClose();
            }}
        >
            <div className="text-editor-modal">
                <div className="text-editor-header">
                    <div className="text-editor-title-group">
                        <span className="text-editor-title" title={item.path}>
                            {item.name}{isDirty ? ' *' : ''}
                        </span>
                        <span className="text-editor-meta">
                            {encoding} • {formatFileSize(totalBytes)} • {lineCount} lines
                            {isReadOnly && (
                                <span className="text-editor-badge">
                                    {t('editor.largeReadonly', 'Read-only window')}
                                </span>
                            )}
                        </span>
                    </div>

                    <div className="text-editor-actions">
                        <button
                            type="button"
                            className="text-editor-btn"
                            onClick={() => {
                                setShowSearch((prev) => !prev);
                                setTimeout(() => searchInputRef.current?.focus(), 0);
                            }}
                            title="Ctrl+F"
                        >
                            {t('common.search', 'Search')}
                        </button>
                        {!isReadOnly && (
                            <button
                                type="button"
                                className="text-editor-btn primary"
                                onClick={handleSave}
                                disabled={!isDirty || isSaving}
                                title="Ctrl+S"
                            >
                                {isSaving ? '...' : t('common.save', 'Save')}
                            </button>
                        )}
                        <button
                            type="button"
                            className="text-editor-btn"
                            onClick={handleClose}
                            aria-label={t('common.close', 'Close')}
                        >
                            ✕
                        </button>
                    </div>
                </div>

                {showSearch && (
                    <div className="text-editor-search-bar">
                        <input
                            ref={searchInputRef}
                            type="text"
                            className="text-editor-search-input"
                            value={searchTerm}
                            onChange={(e) => setSearchTerm(e.target.value)}
                            placeholder={t('editor.searchPlaceholder', 'Find in view...')}
                        />
                        <span className="text-editor-search-count">
                            {searchTerm ? `${matchCount} matches` : ''}
                        </span>
                    </div>
                )}

                {isReadOnly && (
                    <div className="text-editor-window-bar">
                        <button
                            type="button"
                            className="text-editor-btn"
                            disabled={!canPrevChunk || isLoading}
                            onClick={() => loadWindow(item, Math.max(0, offset - WINDOW_BYTES))}
                        >
                            ← {t('editor.prevChunk', 'Prev')}
                        </button>
                        <span className="text-editor-window-info">
                            {formatFileSize(offset)} – {formatFileSize(offset + bytesRead)} / {formatFileSize(totalBytes)} ({pctPosition}%)
                        </span>
                        <input
                            type="range"
                            min="0"
                            max="99"
                            value={pctPosition}
                            onChange={(e) => {
                                const pct = Number(e.target.value);
                                const nextOff = Math.floor((totalBytes * pct) / 100);
                                loadWindow(item, nextOff);
                            }}
                            aria-label={t('editor.jumpOffset', 'Jump position')}
                        />
                        <button
                            type="button"
                            className="text-editor-btn"
                            disabled={!canNextChunk || isLoading}
                            onClick={() => loadWindow(item, offset + bytesRead)}
                        >
                            {t('editor.nextChunk', 'Next')} →
                        </button>
                    </div>
                )}

                <div className="text-editor-body">
                    {isLoading ? (
                        <div className="text-editor-status">{t('common.loading', 'Loading...')}</div>
                    ) : error ? (
                        <div className="text-editor-status error">{error}</div>
                    ) : (
                        <textarea
                            ref={textareaRef}
                            className="text-editor-textarea"
                            value={content}
                            onChange={(e) => setContent(e.target.value)}
                            readOnly={isReadOnly}
                            spellCheck={false}
                        />
                    )}
                </div>
            </div>
        </div>
    );
};

export default TextEditorModal;
