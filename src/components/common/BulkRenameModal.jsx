import React, { useState, useMemo, useEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import Modal from './Modal';
import Button from './Button';
import {
    DEFAULT_BULK_RENAME_RULES,
    computeBulkRenamePreview,
} from '../../utils/bulkRenameEngine';
import { replaceFileName } from '../../utils/pathUtils';
import { formatErrorMessage } from '../../utils/formatters';
import { useTranslation } from '../../i18n';
import { useSftp } from '../../providers/SftpProvider';
import { useUndo, applySftpBatchRename } from '../../providers/UndoProvider';
import { showError, showSuccess } from '../../utils/NotificationSystem';
import './bulkRenameModal.css';

/**
 * BulkRenameModal component for batch renaming 2+ local or SFTP items with live preview,
 * collision detection, and atomic single-step Ctrl+Z undo recording.
 */
const BulkRenameModal = ({
    isOpen,
    onClose,
    items = [],
    directoryData = null,
    directoryPath = '',
    onRenamed = null,
}) => {
    const { t } = useTranslation();
    const { isSftpPath, renameSftpItem } = useSftp();
    const { pushUndo } = useUndo();

    const [rules, setRules] = useState(() => ({ ...DEFAULT_BULK_RENAME_RULES }));
    const [isSubmitting, setIsSubmitting] = useState(false);
    const findInputRef = useRef(null);

    useEffect(() => {
        if (isOpen) {
            setRules({ ...DEFAULT_BULK_RENAME_RULES });
            setIsSubmitting(false);
            const timer = setTimeout(() => {
                findInputRef.current?.focus();
            }, 60);
            return () => clearTimeout(timer);
        }
    }, [isOpen]);

    const safeItems = useMemo(() => (Array.isArray(items) ? items.filter(Boolean) : []), [items]);
    const isSftpBatch = useMemo(
        () =>
            Boolean(
                (directoryPath && isSftpPath(directoryPath)) ||
                    safeItems.some((item) => item?.path && isSftpPath(item.path))
            ),
        [directoryPath, safeItems, isSftpPath]
    );

    const preview = useMemo(
        () =>
            computeBulkRenamePreview(safeItems, rules, {
                directoryData,
                caseInsensitive: !isSftpBatch,
            }),
        [safeItems, rules, directoryData, isSftpBatch]
    );

    const updateRule = (field, value) => {
        setRules((prev) => ({ ...prev, [field]: value }));
    };

    const handleResetRules = () => {
        setRules({ ...DEFAULT_BULK_RENAME_RULES });
    };

    const getCollisionLabel = (errCode) => {
        if (errCode === 'duplicateTarget') {
            return t('bulkRename.errDuplicate', 'Duplicate');
        }
        if (errCode === 'clashesExisting') {
            return t('bulkRename.errExists', 'Exists');
        }
        return t('bulkRename.errInvalid', 'Invalid');
    };

    const handleApply = async (e) => {
        if (e) e.preventDefault();
        if (isSubmitting || !preview.canApply) return;

        const changedRows = preview.rows.filter((r) => r.changed);
        if (changedRows.length === 0) return;

        setIsSubmitting(true);
        try {
            if (isSftpBatch) {
                const sftpPairs = changedRows.map((row) => ({
                    old_path: row.item.path,
                    new_path: replaceFileName(row.item.path, row.newName),
                    isDirectory: row.isDirectory,
                }));
                const applied = await applySftpBatchRename(sftpPairs, renameSftpItem);
                pushUndo({
                    type: 'bulk_rename',
                    renames: applied,
                    isSftp: true,
                });
            } else {
                const localPairs = changedRows.map((row) => ({
                    old_path: row.item.path,
                    new_path: replaceFileName(row.item.path, row.newName),
                }));
                const applied = await invoke('bulk_rename_items', { renames: localPairs });
                pushUndo({
                    type: 'bulk_rename',
                    renames: Array.isArray(applied) && applied.length > 0 ? applied : localPairs,
                    isSftp: false,
                });
            }

            showSuccess(
                t(
                    'bulkRename.successToast',
                    { count: changedRows.length },
                    `Renamed ${changedRows.length} items`
                )
            );
            if (typeof onRenamed === 'function') {
                await onRenamed();
            }
            onClose?.();
        } catch (err) {
            const msg = formatErrorMessage(err);
            console.error('Bulk rename failed:', err);
            showError(t('bulkRename.failedToast', { error: msg }, `Bulk rename failed: ${msg}`));
        } finally {
            setIsSubmitting(false);
        }
    };

    if (!isOpen || safeItems.length === 0) return null;

    return (
        <Modal
            isOpen={isOpen}
            onClose={onClose}
            title={t(
                'bulkRename.title',
                { count: safeItems.length },
                `Bulk Rename (${safeItems.length} items)`
            )}
            size="lg"
            footer={
                <div className="bulk-rename-footer-bar">
                    <Button variant="ghost" onClick={handleResetRules} disabled={isSubmitting}>
                        {t('bulkRename.resetRules', 'Reset Rules')}
                    </Button>
                    <div className="bulk-rename-footer-right">
                        <Button variant="ghost" onClick={onClose} disabled={isSubmitting}>
                            {t('common.cancel', 'Cancel')}
                        </Button>
                        <Button
                            type="submit"
                            variant="primary"
                            disabled={isSubmitting || !preview.canApply}
                            onClick={handleApply}
                        >
                            {isSubmitting
                                ? t('bulkRename.applying', 'Renaming...')
                                : t(
                                      'bulkRename.applyCount',
                                      { count: preview.changedCount },
                                      `Rename (${preview.changedCount})`
                                  )}
                        </Button>
                    </div>
                </div>
            }
        >
            <form className="bulk-rename-modal-body" onSubmit={handleApply}>
                <div className="bulk-rename-rules-grid">
                    {/* 1. Find & Replace */}
                    <div className="bulk-rename-card">
                        <div className="bulk-rename-card-header">
                            <span>{t('bulkRename.findReplace', '1. Find & Replace')}</span>
                        </div>
                        <div className="bulk-rename-row">
                            <div className="bulk-rename-field">
                                <label htmlFor="bren-find">{t('bulkRename.find', 'Find')}</label>
                                <input
                                    ref={findInputRef}
                                    id="bren-find"
                                    type="text"
                                    className="bulk-rename-input"
                                    value={rules.find}
                                    onChange={(e) => updateRule('find', e.target.value)}
                                    placeholder={t('bulkRename.findPlaceholder', 'Text or pattern...')}
                                />
                            </div>
                            <div className="bulk-rename-field">
                                <label htmlFor="bren-replace">{t('bulkRename.replace', 'Replace')}</label>
                                <input
                                    id="bren-replace"
                                    type="text"
                                    className="bulk-rename-input"
                                    value={rules.replace}
                                    onChange={(e) => updateRule('replace', e.target.value)}
                                    placeholder={t('bulkRename.replacePlaceholder', 'Replacement...')}
                                />
                            </div>
                        </div>
                        <div className="bulk-rename-checks">
                            <label className="bulk-rename-checkbox">
                                <input
                                    type="checkbox"
                                    checked={rules.useRegex}
                                    onChange={(e) => updateRule('useRegex', e.target.checked)}
                                />
                                <span>{t('bulkRename.useRegex', 'Regex')}</span>
                            </label>
                            <label className="bulk-rename-checkbox">
                                <input
                                    type="checkbox"
                                    checked={rules.caseSensitive}
                                    onChange={(e) => updateRule('caseSensitive', e.target.checked)}
                                />
                                <span>{t('bulkRename.caseSensitive', 'Match case')}</span>
                            </label>
                        </div>
                    </div>

                    {/* 2. Prefix & Suffix */}
                    <div className="bulk-rename-card">
                        <div className="bulk-rename-card-header">
                            <span>{t('bulkRename.prefixSuffix', '2. Prefix & Suffix')}</span>
                        </div>
                        <div className="bulk-rename-row">
                            <div className="bulk-rename-field">
                                <label htmlFor="bren-prefix">{t('bulkRename.prefix', 'Prefix')}</label>
                                <input
                                    id="bren-prefix"
                                    type="text"
                                    className="bulk-rename-input"
                                    value={rules.prefix}
                                    onChange={(e) => updateRule('prefix', e.target.value)}
                                    placeholder="e.g. prod_"
                                />
                            </div>
                            <div className="bulk-rename-field">
                                <label htmlFor="bren-suffix">{t('bulkRename.suffix', 'Suffix')}</label>
                                <input
                                    id="bren-suffix"
                                    type="text"
                                    className="bulk-rename-input"
                                    value={rules.suffix}
                                    onChange={(e) => updateRule('suffix', e.target.value)}
                                    placeholder="e.g. _v2"
                                />
                            </div>
                        </div>
                        <div className="bulk-rename-checks">
                            <label className="bulk-rename-checkbox">
                                <input
                                    type="checkbox"
                                    checked={rules.includeExtension}
                                    onChange={(e) => updateRule('includeExtension', e.target.checked)}
                                />
                                <span>{t('bulkRename.includeExtension', 'Include file extension')}</span>
                            </label>
                        </div>
                    </div>

                    {/* 3. Counter / Numbering */}
                    <div className="bulk-rename-card">
                        <div className="bulk-rename-card-header">
                            <span>{t('bulkRename.numbering', '3. Numbering')}</span>
                            <label className="bulk-rename-checkbox">
                                <input
                                    type="checkbox"
                                    aria-label={t('bulkRename.enableCounter', 'Enable numbering')}
                                    checked={rules.counterEnabled}
                                    onChange={(e) => updateRule('counterEnabled', e.target.checked)}
                                />
                                <span>{t('bulkRename.enableCounter', 'Enable')}</span>
                            </label>
                        </div>
                        <div className="bulk-rename-row">
                            <div className="bulk-rename-field is-compact">
                                <label htmlFor="bren-start">{t('bulkRename.counterStart', 'Start')}</label>
                                <input
                                    id="bren-start"
                                    type="number"
                                    className="bulk-rename-input"
                                    disabled={!rules.counterEnabled}
                                    value={rules.counterStart}
                                    onChange={(e) =>
                                        updateRule('counterStart', Number.parseInt(e.target.value, 10) || 0)
                                    }
                                />
                            </div>
                            <div className="bulk-rename-field is-compact">
                                <label htmlFor="bren-step">{t('bulkRename.counterStep', 'Step')}</label>
                                <input
                                    id="bren-step"
                                    type="number"
                                    className="bulk-rename-input"
                                    disabled={!rules.counterEnabled}
                                    value={rules.counterStep}
                                    onChange={(e) =>
                                        updateRule('counterStep', Number.parseInt(e.target.value, 10) || 1)
                                    }
                                />
                            </div>
                            <div className="bulk-rename-field is-compact">
                                <label htmlFor="bren-pad">{t('bulkRename.counterPad', 'Digits')}</label>
                                <input
                                    id="bren-pad"
                                    type="number"
                                    min={1}
                                    max={10}
                                    className="bulk-rename-input"
                                    disabled={!rules.counterEnabled}
                                    value={rules.counterPad}
                                    onChange={(e) =>
                                        updateRule(
                                            'counterPad',
                                            Math.max(1, Number.parseInt(e.target.value, 10) || 1)
                                        )
                                    }
                                />
                            </div>
                            <div className="bulk-rename-field">
                                <label htmlFor="bren-pos">{t('bulkRename.counterPosition', 'Position')}</label>
                                <select
                                    id="bren-pos"
                                    className="bulk-rename-select"
                                    disabled={!rules.counterEnabled}
                                    value={rules.counterPosition}
                                    onChange={(e) => updateRule('counterPosition', e.target.value)}
                                >
                                    <option value="suffix">{t('bulkRename.posSuffix', 'Suffix')}</option>
                                    <option value="prefix">{t('bulkRename.posPrefix', 'Prefix')}</option>
                                    <option value="token">{t('bulkRename.posToken', '{n} Pattern')}</option>
                                </select>
                            </div>
                            {rules.counterPosition !== 'token' ? (
                                <div className="bulk-rename-field is-compact">
                                    <label htmlFor="bren-sep">{t('bulkRename.counterSep', 'Sep')}</label>
                                    <input
                                        id="bren-sep"
                                        type="text"
                                        className="bulk-rename-input"
                                        disabled={!rules.counterEnabled}
                                        value={rules.counterSeparator}
                                        onChange={(e) => updateRule('counterSeparator', e.target.value)}
                                    />
                                </div>
                            ) : (
                                <div className="bulk-rename-field">
                                    <label htmlFor="bren-pattern">{t('bulkRename.counterPattern', 'Pattern')}</label>
                                    <input
                                        id="bren-pattern"
                                        type="text"
                                        className="bulk-rename-input"
                                        disabled={!rules.counterEnabled}
                                        value={rules.counterPattern}
                                        onChange={(e) => updateRule('counterPattern', e.target.value)}
                                        placeholder="{name}_{n}"
                                    />
                                </div>
                            )}
                        </div>
                    </div>

                    {/* 4. Case & Whitespace Cleanup */}
                    <div className="bulk-rename-card">
                        <div className="bulk-rename-card-header">
                            <span>{t('bulkRename.caseCleanup', '4. Case & Cleanup')}</span>
                        </div>
                        <div className="bulk-rename-row">
                            <div className="bulk-rename-field">
                                <label htmlFor="bren-case">{t('bulkRename.caseMode', 'Letter Case')}</label>
                                <select
                                    id="bren-case"
                                    className="bulk-rename-select"
                                    value={rules.caseMode}
                                    onChange={(e) => updateRule('caseMode', e.target.value)}
                                >
                                    <option value="none">{t('bulkRename.caseNone', 'Keep original')}</option>
                                    <option value="lower">{t('bulkRename.caseLower', 'lowercase')}</option>
                                    <option value="upper">{t('bulkRename.caseUpper', 'UPPERCASE')}</option>
                                    <option value="title">{t('bulkRename.caseTitle', 'Title Case')}</option>
                                </select>
                            </div>
                        </div>
                        <div className="bulk-rename-checks">
                            <label className="bulk-rename-checkbox">
                                <input
                                    type="checkbox"
                                    checked={rules.trimSpaceBeforeExt}
                                    onChange={(e) => updateRule('trimSpaceBeforeExt', e.target.checked)}
                                />
                                <span>
                                    {t(
                                        'bulkRename.trimSpaceBeforeExt',
                                        'Trim spaces before extension (e.g. "report .sql" → "report.sql")'
                                    )}
                                </span>
                            </label>
                        </div>
                    </div>
                </div>

                {preview.regexError && (
                    <div className="bulk-rename-error-banner" role="alert">
                        {t('bulkRename.invalidRegex', 'Invalid regular expression')}: {preview.regexError}
                    </div>
                )}

                {!preview.regexError && preview.collisionCount > 0 && (
                    <div className="bulk-rename-error-banner" role="alert">
                        {t(
                            'bulkRename.collisionWarning',
                            { count: preview.collisionCount },
                            `${preview.collisionCount} name conflict(s) detected — resolve collisions to apply.`
                        )}
                    </div>
                )}

                <div className="bulk-rename-preview-header">
                    <span className="bulk-rename-preview-title">
                        {t('bulkRename.previewHeader', 'Before → After')}
                    </span>
                    <div className="bulk-rename-preview-stats">
                        <span className={`bulk-rename-badge ${preview.changedCount > 0 ? 'is-changed' : ''}`}>
                            {t(
                                'bulkRename.changedSummary',
                                { changed: preview.changedCount, total: safeItems.length },
                                `${preview.changedCount} / ${safeItems.length} changed`
                            )}
                        </span>
                        {preview.collisionCount > 0 && (
                            <span className="bulk-rename-badge is-error">
                                {t(
                                    'bulkRename.conflictsBadge',
                                    { count: preview.collisionCount },
                                    `${preview.collisionCount} conflicts`
                                )}
                            </span>
                        )}
                    </div>
                </div>

                <div className="bulk-rename-table-wrap">
                    <table className="bulk-rename-table">
                        <thead>
                            <tr>
                                <th>{t('bulkRename.colBefore', 'Before')}</th>
                                <th className="col-arrow" aria-hidden="true">→</th>
                                <th>{t('bulkRename.colAfter', 'After')}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {preview.rows.map((row) => (
                                <tr
                                    key={row.item.path}
                                    data-testid="bulk-rename-preview-row"
                                    className={`${row.changed ? 'is-changed' : ''} ${row.error ? 'has-collision' : ''}`}
                                >
                                    <td className="col-before" title={row.oldName}>
                                        {row.oldName}
                                    </td>
                                    <td className="col-arrow" aria-hidden="true">→</td>
                                    <td className="col-after" title={row.newName}>
                                        <span>{row.newName || '—'}</span>
                                        {row.error && (
                                            <span className="bulk-rename-collision-tag">
                                                {getCollisionLabel(row.error)}
                                            </span>
                                        )}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </form>
        </Modal>
    );
};

export default BulkRenameModal;
