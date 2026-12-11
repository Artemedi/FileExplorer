import React, { useMemo } from 'react';
import { useHistory } from '../../providers/HistoryProvider';
import { useFileSystem } from '../../providers/FileSystemProvider';
import { useSftp } from '../../providers/SftpProvider';
import { useTranslation } from '../../i18n';
import { getDirectoryPath, isRootPath } from '../../utils/pathUtils';
import { showSuccess, showError } from '../../utils/NotificationSystem';
import './navigationButtons.css';

/**
 * NavigationButtons component - Provides back, forward, up-directory, and refresh navigation controls
 * @returns {React.ReactElement} NavigationButtons component
 */
const NavigationButtons = () => {
    const { canGoBack, canGoForward, goBack, goForward, currentPath } = useHistory();
    const { loadDirectory, loadVolumes } = useFileSystem();
    const { isSftpPath, parseSftpPath } = useSftp();
    const { t } = useTranslation();

    const parentPath = useMemo(() => {
        if (!currentPath) return null;

        if (isSftpPath(currentPath)) {
            const parsed = parseSftpPath(currentPath);
            if (parsed && parsed.connection && parsed.remotePath && parsed.remotePath !== '.' && parsed.remotePath !== '/') {
                const parts = parsed.remotePath.replace(/\/+$/, '').split('/').filter(Boolean);
                if (parts.length > 1) {
                    parts.pop();
                    return `sftp:${parsed.connectionName}:${parts.join('/')}`;
                }
                return `sftp:${parsed.connectionName}:.`;
            }
            return null;
        }

        if (isRootPath(currentPath)) return null;
        const parent = getDirectoryPath(currentPath);
        return parent && parent !== currentPath ? parent : null;
    }, [currentPath, isSftpPath, parseSftpPath]);

    const canGoUp = Boolean(parentPath);
    const upLabel = t('dualPane.up', 'Up one level');

    const handleGoUp = () => {
        if (parentPath) {
            loadDirectory(parentPath);
        }
    };

    /**
     * Handles directory refresh action
     * Reloads the current directory and displays notification feedback
     * @async
     */
    const handleRefresh = async () => {
        if (currentPath) {
            try {
                // Refresh volumes (disks, space, etc.)
                await loadVolumes();
                await loadDirectory(currentPath);
                showSuccess('Directory and disks refreshed');
            } catch (error) {
                console.error('Failed to refresh directory or disks:', error);
                showError('Failed to refresh directory or disks');
            }
        } else {
            try {
                // Refresh volumes (disks, space, etc.)
                await loadVolumes();
                showSuccess('Volumes refreshed');
            } catch (error) {
                console.error('Failed to refresh volumes:', error);
                showError('Failed to refresh volumes');
            }
        }
    };

    return (
        <div className="navigation-buttons">
            <button
                className="nav-button"
                onClick={goBack}
                disabled={!canGoBack}
                aria-label="Go back"
                title="Go back"
            >
                <span className="icon icon-arrow-left"></span>
            </button>

            <button
                className="nav-button"
                onClick={goForward}
                disabled={!canGoForward}
                aria-label="Go forward"
                title="Go forward"
            >
                <span className="icon icon-arrow-right"></span>
            </button>

            <button
                className="nav-button"
                onClick={handleGoUp}
                disabled={!canGoUp}
                aria-label={upLabel}
                title={`${upLabel} (Alt+Up)`}
            >
                <span className="icon icon-arrow-up"></span>
            </button>

            <button
                className="nav-button"
                onClick={handleRefresh}
                aria-label="Refresh"
                title="Refresh current directory"
            >
                <span className="icon icon-refresh"></span>
            </button>
        </div>
    );
};

export default NavigationButtons;