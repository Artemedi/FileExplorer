import React, { useEffect, useState } from 'react';
import Modal from './Modal';
import Button from './Button';

const PERMISSION_ROWS = [
    { label: 'Owner (User)', bits: [0o400, 0o200, 0o100] },
    { label: 'Group', bits: [0o040, 0o020, 0o010] },
    { label: 'Others', bits: [0o004, 0o002, 0o001] },
];

const BIT_LABELS = ['Read (r)', 'Write (w)', 'Execute (x)'];

function formatOctal(mode) {
    return (mode & 0o777).toString(8).padStart(3, '0');
}

/**
 * Modal for inspecting and changing POSIX permissions (chmod) on SFTP items.
 */
const PermissionsModal = ({
    isOpen,
    onClose,
    item,
    onLoadPermissions,
    onSavePermissions,
}) => {
    const isDir = Boolean(item && (item.isDirectory || 'sub_file_count' in item));
    const defaultMode = isDir ? 0o755 : 0o644;

    const [modeValue, setModeValue] = useState(defaultMode);
    const [octalInput, setOctalInput] = useState(formatOctal(defaultMode));
    const [isLoading, setIsLoading] = useState(false);
    const [isSaving, setIsSaving] = useState(false);

    useEffect(() => {
        if (!isOpen || !item?.path) return;
        let cancelled = false;
        const fallback = isDir ? 0o755 : 0o644;
        setModeValue(fallback);
        setOctalInput(formatOctal(fallback));
        setIsLoading(true);

        Promise.resolve(onLoadPermissions?.(item.path))
            .then((permStr) => {
                if (cancelled || !permStr) return;
                const trimmed = String(permStr).trim();
                if (/^[0-7]{3,4}$/.test(trimmed)) {
                    const parsed = Number.parseInt(trimmed, 8) & 0o777;
                    setModeValue(parsed);
                    setOctalInput(formatOctal(parsed));
                }
            })
            .catch(() => {})
            .finally(() => {
                if (!cancelled) setIsLoading(false);
            });

        return () => {
            cancelled = true;
        };
    }, [isOpen, item, isDir, onLoadPermissions]);

    if (!isOpen || !item) return null;

    const toggleBit = (bit) => {
        const next = modeValue ^ bit;
        setModeValue(next);
        setOctalInput(formatOctal(next));
    };

    const handleOctalChange = (e) => {
        const val = e.target.value.replace(/[^0-7]/g, '').slice(0, 4);
        setOctalInput(val);
        if (/^[0-7]{3,4}$/.test(val)) {
            setModeValue(Number.parseInt(val, 8) & 0o777);
        }
    };

    const isValidOctal = /^[0-7]{3,4}$/.test(octalInput);

    const handleSubmit = async (e) => {
        e.preventDefault();
        if (!isValidOctal || isSaving || isLoading) return;

        setIsSaving(true);
        try {
            const ok = await onSavePermissions?.(item, octalInput);
            if (ok !== false) {
                onClose();
            }
        } finally {
            setIsSaving(false);
        }
    };

    const footer = (
        <div className="modal-footer-actions">
            <Button variant="secondary" onClick={onClose} disabled={isSaving}>
                Cancel
            </Button>
            <Button
                variant="primary"
                type="submit"
                form="permissions-form"
                disabled={!isValidOctal || isSaving || isLoading}
                loading={isSaving}
            >
                Save
            </Button>
        </div>
    );

    return (
        <Modal
            isOpen={isOpen}
            onClose={onClose}
            title={`Permissions: ${item.name || item.path}`}
            size="sm"
            footer={footer}
        >
            <form id="permissions-form" onSubmit={handleSubmit}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    {PERMISSION_ROWS.map((row) => (
                        <div
                            key={row.label}
                            style={{
                                display: 'grid',
                                gridTemplateColumns: '120px repeat(3, 1fr)',
                                alignItems: 'center',
                                gap: '8px',
                            }}
                        >
                            <span>{row.label}</span>
                            {row.bits.map((bit, idx) => (
                                <label
                                    key={bit}
                                    style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}
                                >
                                    <input
                                        type="checkbox"
                                        checked={(modeValue & bit) !== 0}
                                        onChange={() => toggleBit(bit)}
                                        disabled={isLoading || isSaving}
                                        aria-label={`${row.label} ${BIT_LABELS[idx]}`}
                                    />
                                    <span>{BIT_LABELS[idx]}</span>
                                </label>
                            ))}
                        </div>
                    ))}

                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginTop: '4px' }}>
                        <label htmlFor="permissions-octal-input">Octal mode:</label>
                        <input
                            id="permissions-octal-input"
                            type="text"
                            className="rename-input"
                            value={octalInput}
                            onChange={handleOctalChange}
                            disabled={isLoading || isSaving}
                            aria-label="Octal permission mode"
                            style={{ width: '90px' }}
                        />
                    </div>
                </div>
            </form>
        </Modal>
    );
};

export default PermissionsModal;
