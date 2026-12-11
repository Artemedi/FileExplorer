import { invoke } from '@tauri-apps/api/core';

function emitClientLog(level, source, message) {
    try {
        const res = invoke('log_client_event', {
            level,
            source: String(source || 'ui'),
            message: String(message || ''),
        });
        if (res && typeof res.catch === 'function') {
            res.catch(() => {});
        }
    } catch {
        // Ignore logging errors in non-Tauri test environments
    }
}

export const clientLogger = {
    info: (source, message) => emitClientLog('info', source, message),
    warn: (source, message) => emitClientLog('warn', source, message),
    error: (source, message) => emitClientLog('error', source, message),
};

export default clientLogger;
