import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import Modal from './Modal';
import Button from './Button';
import { useTranslation } from '../../i18n';
import { formatErrorMessage } from '../../utils/formatters';
import './fileLockersModal.css';

const FileLockersModal = ({
    isOpen,
    onClose,
    paths = [],
    errorContext = null,
    onRetry = null,
}) => {
    const { t } = useTranslation();
    const [lockers, setLockers] = useState([]);
    const [isLoading, setIsLoading] = useState(false);
    const [isRetrying, setIsRetrying] = useState(false);
    const [queryError, setQueryError] = useState(null);

    const normalizedPaths = useMemo(
        () => (Array.isArray(paths) ? paths.filter(Boolean) : []),
        [paths]
    );
    const pathsKey = normalizedPaths.join('\0');

    const fetchLockers = useCallback(async () => {
        if (!normalizedPaths.length) {
            setLockers([]);
            return [];
        }
        setIsLoading(true);
        setQueryError(null);
        try {
            const res = await invoke('get_file_lockers', {
                paths: normalizedPaths,
            });
            const list = Array.isArray(res) ? res : [];
            setLockers(list);
            return list;
        } catch (err) {
            setQueryError(formatErrorMessage(err));
            setLockers([]);
            return [];
        } finally {
            setIsLoading(false);
        }
    }, [pathsKey]);

    useEffect(() => {
        if (isOpen && normalizedPaths.length > 0) {
            fetchLockers();
        } else if (!isOpen) {
            setLockers([]);
            setQueryError(null);
            setIsLoading(false);
            setIsRetrying(false);
        }
    }, [isOpen, pathsKey, fetchLockers]);

    const handleRetryClick = async () => {
        if (typeof onRetry !== 'function' || isRetrying) return;
        setIsRetrying(true);
        try {
            const outcome = await onRetry();
            if (outcome !== false) {
                onClose?.();
                return;
            }
            await fetchLockers();
        } catch {
            await fetchLockers();
        } finally {
            setIsRetrying(false);
        }
    };

    return (
        <Modal
            isOpen={isOpen}
            onClose={onClose}
            title={t('lockers.modalTitle', 'Who Locks This File?')}
            size="md"
            footer={
                <>
                    <Button
                        variant="ghost"
                        onClick={fetchLockers}
                        disabled={isLoading || isRetrying}
                    >
                        {t('lockers.refresh', 'Refresh')}
                    </Button>
                    {typeof onRetry === 'function' && (
                        <Button
                            variant="primary"
                            onClick={handleRetryClick}
                            disabled={isLoading || isRetrying}
                        >
                            {t('lockers.retryAction', 'Retry Action')}
                        </Button>
                    )}
                    <Button variant={typeof onRetry === 'function' ? 'ghost' : 'primary'} onClick={onClose}>
                        {t('common.close', 'Close')}
                    </Button>
                </>
            }
        >
            <div className="file-lockers-body">
                {errorContext && (
                    <div className="file-lockers-alert" role="alert">
                        <div className="file-lockers-alert-title">
                            {t(
                                'lockers.blockedHint',
                                'Operation blocked because a file or folder is currently in use:'
                            )}
                        </div>
                        <div className="file-lockers-alert-detail">{errorContext}</div>
                    </div>
                )}

                {normalizedPaths.length > 0 && (
                    <div className="file-lockers-targets">
                        {normalizedPaths.map((p) => (
                            <span key={p} className="file-lockers-target-chip" title={p}>
                                {p}
                            </span>
                        ))}
                    </div>
                )}

                {isLoading ? (
                    <div className="file-lockers-state">
                        {t('lockers.checking', 'Checking active file handles...')}
                    </div>
                ) : queryError ? (
                    <div className="file-lockers-state is-error">{queryError}</div>
                ) : lockers.length === 0 ? (
                    <div className="file-lockers-state is-free">
                        {t('lockers.noLockers', 'No locking processes detected — this item is free.')}
                    </div>
                ) : (
                    <div className="file-lockers-list" role="list">
                        {lockers.map((proc) => (
                            <div
                                key={`${proc.pid}-${proc.app_name}`}
                                className="file-locker-card"
                                role="listitem"
                            >
                                <div className="file-locker-header">
                                    <span className="file-locker-name">{proc.app_name}</span>
                                    <span className="file-locker-badges">
                                        <span className="file-locker-pid">
                                            {t('lockers.pid', 'PID')} {proc.pid}
                                        </span>
                                        {proc.process_type && (
                                            <span className="file-locker-type">{proc.process_type}</span>
                                        )}
                                    </span>
                                </div>
                                {Array.isArray(proc.locked_paths) && proc.locked_paths.length > 0 && (
                                    <>
                                        <div className="file-locker-paths-label">
                                            {t('lockers.lockedPaths', 'Locked paths')}:
                                        </div>
                                        <ul className="file-locker-paths">
                                            {proc.locked_paths.map((lp) => (
                                                <li key={lp}>{lp}</li>
                                            ))}
                                        </ul>
                                    </>
                                )}
                            </div>
                        ))}
                    </div>
                )}
            </div>
        </Modal>
    );
};

export default FileLockersModal;
