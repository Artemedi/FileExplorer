import { formatErrorMessage } from './formatters';

/**
 * Returns true when running on Windows (or inspecting a Windows drive/UNC path in tests).
 * @param {string} [pathHint]
 * @returns {boolean}
 */
export function isWindowsPlatform(pathHint = '') {
    if (typeof navigator !== 'undefined') {
        const plat = `${navigator.platform || ''} ${navigator.userAgent || ''}`;
        if (/Win/i.test(plat)) {
            return true;
        }
    }
    const hint = String(pathHint || '');
    return /^[A-Za-z]:[\\/]/.test(hint) || hint.startsWith('\\\\');
}

/**
 * Detects Win32 sharing/lock violation errors (`ERROR_SHARING_VIOLATION = 32`,
 * `ERROR_LOCK_VIOLATION = 33`, `0x80070020`, `0x80270027`, or localized/English OS messages).
 * @param {unknown} error
 * @returns {boolean}
 */
export function isFileSharingViolationError(error) {
    const raw = typeof error === 'string'
        ? error
        : `${error?.message || ''} ${String(error || '')} ${formatErrorMessage(error)}`;
    return /\bos error 3[23]\b|being used by another process|cannot access the file because it is being used|0x8007002[01]|0x80270027|sharing violation|занят другим процессом/i.test(
        raw
    );
}

/**
 * Detects cooperative operation cancellation errors so callers can avoid treating
 * user-initiated cancellation as an unexpected failure.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isOperationCancelledError(error) {
    const raw = typeof error === 'string'
        ? error
        : `${error?.message || ''} ${String(error || '')} ${formatErrorMessage(error)}`;
    return /\boperation cancelled\b/i.test(raw);
}

/**
 * Opens the global FileLockersModal ("Who locks this?") via document event.
 * @param {{ paths: string[], errorContext?: string | null, onRetry?: (() => any) | null }} detail
 */
export function openFileLockersModal(detail) {
    if (typeof document === 'undefined') return;
    const paths = Array.isArray(detail?.paths) ? detail.paths.filter(Boolean) : [];
    if (paths.length === 0) return;
    document.dispatchEvent(
        new CustomEvent('open-file-lockers-modal', {
            detail: {
                paths,
                errorContext: detail?.errorContext || null,
                onRetry: typeof detail?.onRetry === 'function' ? detail.onRetry : null,
            },
        })
    );
}
