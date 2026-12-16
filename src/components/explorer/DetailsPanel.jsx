import React, { useMemo } from 'react';
import FileIcon from './FileIcon';
import { formatFileSize, formatDate, getFileType } from '../../utils/formatters';
import { getDirectoryPath, getFileName } from '../../utils/pathUtils';
import { computeDirectoryBreakdown } from '../../utils/fileGrouping';
import { useTranslation } from '../../i18n';
import './detailsPanel.css';

const DATE_MODE_LABELS = {
    year: 'Year',
    month: 'Month',
    time: 'Time',
    'year-month': 'Year + Month',
    'year-month-time': 'Year + Month + Time',
};

/**
 * Component that displays detailed information about a selected item,
 * multi-selection summary, or current directory breakdown when nothing is selected.
 */
const DetailsPanel = ({
    item,
    selectedItems = [],
    isMultipleSelection = false,
    directoryData = null,
    directoryPath = '',
    modifiedDateMode = 'default',
}) => {
    const { t } = useTranslation();

    const breakdown = useMemo(() => {
        if (item || isMultipleSelection || !directoryData) return null;
        return computeDirectoryBreakdown(directoryData, modifiedDateMode, 10);
    }, [item, isMultipleSelection, directoryData, modifiedDateMode]);

    if (isMultipleSelection) {
        const dirs = selectedItems.filter((i) => Boolean(i.isDirectory || i.is_directory || 'sub_file_count' in i));
        const files = selectedItems.filter((i) => !Boolean(i.isDirectory || i.is_directory || 'sub_file_count' in i));
        const totalSize = files.reduce((acc, f) => acc + (Number(f.size_in_bytes ?? f.size) || 0), 0);

        return (
            <div className="details-panel">
                <div className="details-header">
                    <h3 className="details-title">{t('details.properties', 'Properties')}</h3>
                </div>
                <div className="details-content">
                    <div className="details-preview">
                        <div className="details-name">{selectedItems.length} {t('common.selected', 'selected')}</div>
                        <div className="details-type">{files.length} files, {dirs.length} folders</div>
                    </div>
                    <div className="details-section">
                        <h4 className="details-section-title">{t('details.general', 'General')}</h4>
                        <div className="details-row">
                            <span className="details-label">Items:</span>
                            <span className="details-value">{selectedItems.length}</span>
                        </div>
                        <div className="details-row">
                            <span className="details-label">Files size:</span>
                            <span className="details-value">{formatFileSize(totalSize)}</span>
                        </div>
                    </div>
                </div>
            </div>
        );
    }

    if (!item) {
        if (!breakdown) {
            return (
                <div className="details-panel">
                    <div className="details-header">
                        <h3 className="details-title">{t('details.noItem', 'No Item Selected')}</h3>
                    </div>
                    <div className="details-content">
                        <div className="details-empty">
                            <p>{t('details.selectHint', 'Select an item to view its details.')}</p>
                        </div>
                    </div>
                </div>
            );
        }

        const dirName = getFileName(directoryPath) || directoryPath || 'Folder';
        const maxTypeCount = breakdown.byType[0]?.count || 1;
        const maxDateCount = breakdown.byDate[0]?.count || 1;

        return (
            <div className="details-panel">
                <div className="details-header">
                    <h3 className="details-title">{t('details.directorySummary', 'Directory Summary')}</h3>
                </div>
                <div className="details-content">
                    <div className="details-preview">
                        <div className="details-icon">
                            <FileIcon filename={dirName} isDirectory={true} size="large" />
                        </div>
                        <div className="details-name" title={directoryPath || dirName}>
                            {dirName}
                        </div>
                        <div className="details-type">
                            {breakdown.totalFiles} files, {breakdown.totalFolders} folders
                        </div>
                    </div>

                    <div className="details-section">
                        <h4 className="details-section-title">{t('details.general', 'General')}</h4>
                        {directoryPath && (
                            <div className="details-row">
                                <span className="details-label">Location:</span>
                                <span className="details-value truncate" title={directoryPath}>{directoryPath}</span>
                            </div>
                        )}
                        <div className="details-row">
                            <span className="details-label">Total size:</span>
                            <span className="details-value">{formatFileSize(breakdown.totalSizeBytes)}</span>
                        </div>
                    </div>

                    <div className="details-section">
                        <h4 className="details-section-title">{t('details.byType', 'By Type')}</h4>
                        <div className="details-breakdown-list">
                            {breakdown.byType.map((row) => (
                                <div key={row.label} className="details-breakdown-row">
                                    <div className="details-breakdown-head">
                                        <span className="details-breakdown-label" title={row.label}>{row.label}</span>
                                        <span className="details-breakdown-count">{row.count}</span>
                                    </div>
                                    <div className="details-breakdown-bar-bg">
                                        <div
                                            className="details-breakdown-bar"
                                            style={{ width: `${Math.max(4, Math.round((row.count / maxTypeCount) * 100))}%` }}
                                        />
                                    </div>
                                </div>
                            ))}
                            {breakdown.otherTypesCount > 0 && (
                                <div className="details-breakdown-note">
                                    +{breakdown.otherTypesCount} {t('details.otherItems', 'other items')}
                                </div>
                            )}
                        </div>
                    </div>

                    <div className="details-section">
                        <h4 className="details-section-title">
                            {t('details.byDate', 'By Date')} ({DATE_MODE_LABELS[breakdown.effectiveDateMode] || breakdown.effectiveDateMode})
                        </h4>
                        {breakdown.rolledUpFrom && (
                            <div className="details-breakdown-note">
                                {t(
                                    'details.dateRolledUp',
                                    {
                                        count: breakdown.originalUniqueCount,
                                        mode: DATE_MODE_LABELS[breakdown.effectiveDateMode] || breakdown.effectiveDateMode,
                                    },
                                    `Too many unique timestamps (${breakdown.originalUniqueCount}); aggregated by ${DATE_MODE_LABELS[breakdown.effectiveDateMode] || breakdown.effectiveDateMode}.`
                                )}
                            </div>
                        )}
                        <div className="details-breakdown-list">
                            {breakdown.byDate.map((row) => (
                                <div key={row.label} className="details-breakdown-row">
                                    <div className="details-breakdown-head">
                                        <span className="details-breakdown-label" title={row.label}>{row.label}</span>
                                        <span className="details-breakdown-count">{row.count}</span>
                                    </div>
                                    <div className="details-breakdown-bar-bg">
                                        <div
                                            className="details-breakdown-bar"
                                            style={{ width: `${Math.max(4, Math.round((row.count / maxDateCount) * 100))}%` }}
                                        />
                                    </div>
                                </div>
                            ))}
                            {breakdown.otherDatesCount > 0 && (
                                <div className="details-breakdown-note">
                                    +{breakdown.otherDatesCount} {t('details.otherItems', 'other items')}
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            </div>
        );
    }

    // Determine if item is a directory or file
    const isDirectory = Boolean(item.isDirectory || 'sub_file_count' in item || item.is_directory);

    // Format size
    const size = isDirectory
        ? `${item.sub_file_count || 0} files, ${item.sub_dir_count || 0} folders`
        : formatFileSize(item.size_in_bytes);

    // Get file type
    const fileType = isDirectory ? 'Folder' : getFileType(item.name);

    // Get extension (for files)
    const extension = !isDirectory && item.name.includes('.')
        ? item.name.split('.').pop().toUpperCase()
        : '';

    // Format dates
    const created = formatDate(item.created, true);
    const modified = formatDate(item.last_modified, true);
    const accessed = formatDate(item.accessed, true);

    return (
        <div className="details-panel">
            <div className="details-header">
                <h3 className="details-title">{t('details.properties', 'Properties')}</h3>
            </div>

            <div className="details-content">
                <div className="details-preview">
                    <div className="details-icon">
                        <FileIcon
                            filename={item.name}
                            isDirectory={isDirectory}
                            size="large"
                        />
                    </div>

                    <div className="details-name" title={item.name}>
                        {item.name}
                    </div>

                    <div className="details-type">
                        {fileType}{extension ? ` (${extension})` : ''}
                    </div>
                </div>

                <div className="details-section">
                    <h4 className="details-section-title">{t('details.general', 'General')}</h4>

                    <div className="details-row">
                        <span className="details-label">Location:</span>
                        <span className="details-value truncate" title={item.path}>
                          {getDirectoryPath(item.path)}
                        </span>
                    </div>

                    <div className="details-row">
                        <span className="details-label">Size:</span>
                        <span className="details-value">
                          {size}
                            {!isDirectory && item.size_in_bytes != null && (
                                <span className="details-value-secondary"> ({item.size_in_bytes.toLocaleString()} bytes)</span>
                            )}
                        </span>
                    </div>

                    {!isDirectory && (
                        <div className="details-row">
                            <span className="details-label">Type:</span>
                            <span className="details-value">{fileType}</span>
                        </div>
                    )}
                </div>

                <div className="details-section">
                    <h4 className="details-section-title">Dates</h4>

                    <div className="details-row">
                        <span className="details-label">Created:</span>
                        <span className="details-value">{created}</span>
                    </div>

                    <div className="details-row">
                        <span className="details-label">Modified:</span>
                        <span className="details-value">{modified}</span>
                    </div>

                    <div className="details-row">
                        <span className="details-label">Accessed:</span>
                        <span className="details-value">{accessed}</span>
                    </div>
                </div>

                <div className="details-section">
                    <h4 className="details-section-title">Permissions</h4>

                    <div className="details-row">
                        <span className="details-label">Access rights:</span>
                        <span className="details-value">{item.access_rights_as_string}</span>
                    </div>

                    <div className="details-row">
                        <span className="details-label">Octal:</span>
                        <span className="details-value">{item.access_rights_as_number}</span>
                    </div>

                    <div className="details-row">
                        <span className="details-label">Symlink:</span>
                        <span className="details-value">{item.is_symlink ? 'Yes' : 'No'}</span>
                    </div>
                </div>
            </div>
        </div>
    );
};

export default DetailsPanel;
