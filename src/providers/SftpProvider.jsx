import React, { createContext, useContext, useState, useCallback, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { showConfirm, showError, showPasswordPrompt, showSuccess } from '../utils/NotificationSystem';
import { parseSudoFindOutput } from '../utils/sftpSudoParser';
import { clientLogger } from '../utils/clientLogger';
import { isOperationCancelledError } from '../utils/fileLockUtils';
import { useOperations } from './OperationsProvider';

const SFTP_CONNECTIONS_STORAGE_KEY = 'fileExplorerSftpConnections';
const HOST_KEY_UNTRUSTED_PREFIX = 'HOST_KEY_UNTRUSTED:';
const HOST_KEY_MISMATCH_PREFIX = 'HOST_KEY_MISMATCH:';

export async function handleHostKeyChallenge(error, host, portNum, isCurrent) {
    const errMsg = getErrorMessage(error).trim();
    const isUntrusted = errMsg.startsWith(HOST_KEY_UNTRUSTED_PREFIX);
    const isMismatch = errMsg.startsWith(HOST_KEY_MISMATCH_PREFIX);
    if (!isUntrusted && !isMismatch) {
        return false;
    }

    let fingerprint = '';
    let promptMessage = '';
    let promptTitle = 'Untrusted SSH Host Key';

    if (isUntrusted) {
        fingerprint = errMsg.slice(HOST_KEY_UNTRUSTED_PREFIX.length).trim();
        promptMessage = `The authenticity of host '${host}:${portNum}' can't be established.\nFingerprint: ${fingerprint}\n\nDo you want to trust this host key and continue?`;
    } else {
        const detail = errMsg.slice(HOST_KEY_MISMATCH_PREFIX.length).trim();
        const gotMatch = detail.match(/got\s+([^\s)]+)/i);
        fingerprint = gotMatch ? gotMatch[1].trim() : '';
        if (!fingerprint) {
            throw error;
        }
        promptTitle = 'Changed SSH Host Key';
        promptMessage = `WARNING: The SSH host key for '${host}:${portNum}' has CHANGED!\n${detail}\n\nIf you rebuilt or reinstalled this server, you can update the trusted host key.\nDo you want to trust the new host key and continue?`;
    }

    const confirmed = await showConfirm(promptMessage, promptTitle);
    if (isCurrent && !isCurrent()) {
        const staleError = new Error('Stale SFTP request cancelled');
        staleError.isStaleRequest = true;
        throw staleError;
    }
    if (!confirmed) {
        throw new Error('Host key verification cancelled by user');
    }

    await invoke('trust_sftp_host_key', {
        host,
        port: portNum,
        expectedFingerprint: fingerprint
    });
    return true;
}

const SftpContext = createContext({
    sftpConnections: [],
    currentSftpConnection: null,
    currentSftpPath: null,
    loadSftpDirectory: () => {},
    createSftpFile: () => {},
    createSftpDirectory: () => {},
    deleteSftpItem: () => {},
    renameSftpItem: () => {},
    copySftpItem: () => {},
    moveSftpItem: () => {},
    getSftpPermissions: async () => null,
    setSftpPermissions: async () => false,
    downloadSftpItem: async () => false,
    uploadSftpItem: async () => false,
    openSftpFile: () => {},
    saveSftpFile: async () => false,
    downloadAndOpenSftpFile: () => {},
    isSftpPath: () => false,
    parseSftpPath: () => null,
    navigateToSftpConnection: () => {},
    disconnectSftp: () => {},
    createSftpUrl: () => null,
    createSftpPath: () => null,
    executeSshCommand: async () => null,
    runSshSudoOperation: async () => false,
    listDirWithSudo: async () => null,
    getCachedSudoPassword: () => null,
    startSshPty: async () => null
});

export const useSftp = () => useContext(SftpContext);

/**
 * Validates and parses an SFTP port into an integer in [1, 65535].
 * Defaults to 22 only when port is null/undefined; rejects empty strings and non-numeric values.
 */
function parseSftpPort(port) {
    if (port === undefined || port === null) return 22;
    if (typeof port === 'number') {
        return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
    }
    if (typeof port === 'string') {
        const trimmed = port.trim();
        if (!/^\d+$/.test(trimmed)) return null;
        const portNum = Number.parseInt(trimmed, 10);
        return Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : null;
    }
    return null;
}

function getErrorMessage(error) {
    if (typeof error === 'string') return error;
    if (error && typeof error.message === 'string') return error.message;
    return String(error);
}

function isSftpNonFallbackError(error) {
    const msg = getErrorMessage(error).toLowerCase();
    return (
        msg.startsWith('host_key_untrusted:') ||
        msg.includes('host key') ||
        msg.includes('authentication') ||
        msg.includes('auth') ||
        msg.includes('password') ||
        msg.includes('permission denied') ||
        msg.includes('timed out') ||
        msg.includes('timeout') ||
        msg.includes('connection refused') ||
        msg.includes('connection reset') ||
        msg.includes('network') ||
        msg.includes('failed to connect') ||
        msg.includes('invalid sftp port') ||
        msg.includes('cannot be identical') ||
        msg.includes('cancelled')
    );
}

function normalizeSftpEntryPath(rawPath) {
    if (typeof rawPath !== 'string') return '';
    return rawPath.replace(/\\/g, '/').replace(/\/+/g, '/');
}

function isDotEntry(normalizedPath) {
    const trimmed = normalizedPath.replace(/\/+$/, '');
    if (!trimmed) return true;
    const base = trimmed.split('/').pop();
    return base === '.' || base === '..';
}

function buildSftpConnectionKey(conn) {
    const portNum = parseSftpPort(conn?.port) ?? 22;
    return `${String(conn?.username || '').trim()}@${String(conn?.host || '').trim()}:${portNum}`;
}

/**
 * Strips plaintext passwords from connection objects before storing in React state or localStorage,
 * and returns any legacy entries that need to be migrated to the Rust credential store.
 */
function sanitizeConnectionsList(rawConnections) {
    if (!Array.isArray(rawConnections)) {
        return { sanitized: [], toMigrate: [], hadPasswordField: false };
    }

    let hadPasswordField = false;
    const toMigrate = [];
    const sanitized = rawConnections.map((conn) => {
        if (!conn || typeof conn !== 'object') return conn;
        if ('password' in conn) {
            hadPasswordField = true;
            if (typeof conn.password === 'string' && conn.password.length > 0) {
                toMigrate.push({
                    connectionKey: buildSftpConnectionKey(conn),
                    password: conn.password
                });
            }
        }
        const { password: _omitted, ...safeConn } = conn;
        return safeConn;
    });

    return { sanitized, toMigrate, hadPasswordField };
}

export default function SftpProvider({ children }) {
    const [sftpConnections, setSftpConnections] = useState([]);
    const [currentSftpConnection, setCurrentSftpConnection] = useState(null);
    const [currentSftpPath, setCurrentSftpPath] = useState(null);
    const { startOperation, finishOperation, runQueuedOrImmediate } = useOperations();
    const connectionCache = useRef(new Map());
    const sudoPasswordCacheRef = useRef(new Map());
    const pendingMigrationRef = useRef(Promise.resolve());

    const readAndMigrateConnections = useCallback(() => {
        try {
            const raw = JSON.parse(localStorage.getItem(SFTP_CONNECTIONS_STORAGE_KEY) || '[]');
            const { sanitized, toMigrate, hadPasswordField } = sanitizeConnectionsList(raw);

            if (hadPasswordField) {
                localStorage.setItem(SFTP_CONNECTIONS_STORAGE_KEY, JSON.stringify(sanitized));
            }

            if (toMigrate.length > 0) {
                const migrationJob = Promise.allSettled(
                    toMigrate.map(({ connectionKey, password }) =>
                        invoke('store_sftp_credentials', { connectionKey, password })
                    )
                );
                pendingMigrationRef.current = pendingMigrationRef.current.then(() => migrationJob);
            }

            // Sync SSH auth/compression profiles to Rust backend
            for (const conn of sanitized) {
                if (!conn?.host) continue;
                const connectionKey = buildSftpConnectionKey(conn);
                if (conn.authType || conn.privateKeyPath || conn.certificatePath || conn.compressionMode) {
                    Promise.resolve(
                        invoke('store_ssh_profile', {
                            connectionKey,
                            authType: conn.authType || null,
                            privateKeyPath: conn.privateKeyPath || null,
                            certificatePath: conn.certificatePath || null,
                            compressionMode: conn.compressionMode || null
                        })
                    ).catch(() => {});
                }
            }

            return sanitized;
        } catch (err) {
            console.error('Failed to load SFTP connections:', getErrorMessage(err));
            return [];
        }
    }, []);

    // Load SFTP connections from localStorage
    const loadSftpConnections = useCallback(() => {
        const sanitized = readAndMigrateConnections();
        setSftpConnections(sanitized);
        return sanitized;
    }, [readAndMigrateConnections]);

    // Initialize SFTP connections on mount
    React.useEffect(() => {
        loadSftpConnections();
        const handler = () => loadSftpConnections();
        window.addEventListener('sftp-connections-updated', handler);
        return () => window.removeEventListener('sftp-connections-updated', handler);
    }, [loadSftpConnections]);

    /**
     * Invokes a Rust SFTP command with port validation, credential migration sync,
     * and interactive HOST_KEY_UNTRUSTED verification/retry.
     */
    const invokeSftp = useCallback(async (command, connection, extraArgs = {}, isCurrent) => {
        const assertCurrent = () => {
            if (isCurrent?.() === false) throw new Error('SFTP navigation superseded');
        };
        assertCurrent();
        const portNum = parseSftpPort(connection?.port);
        if (portNum === null) {
            throw new Error(`Invalid SFTP port: ${connection?.port}`);
        }

        await pendingMigrationRef.current;
        assertCurrent();

        const payload = {
            host: connection.host,
            port: portNum,
            username: connection.username || '',
            password: connection.password || '',
            ...(command === 'load_dir' && (
                connection.authType ||
                connection.privateKeyPath ||
                connection.certificatePath ||
                connection.compressionMode
            ) ? {
                authType: connection.authType || null,
                privateKeyPath: connection.privateKeyPath || null,
                certificatePath: connection.certificatePath || null,
                compressionMode: connection.compressionMode || null
            } : {}),
            ...extraArgs
        };

        try {
            return await invoke(command, payload);
        } catch (error) {
            assertCurrent();
            const handled = await handleHostKeyChallenge(error, connection.host, portNum, isCurrent);
            if (!handled) {
                throw error;
            }
            assertCurrent();
            return await invoke(command, payload);
        }
    }, []);

    // Check if a path is an SFTP path
    const isSftpPath = useCallback((path) => {
        return typeof path === 'string' && (path.startsWith('sftp://') || path.startsWith('sftp:'));
    }, []);

    // Parse SFTP path to extract connection details and remote path
    const parseSftpPath = useCallback((path) => {
        if (!isSftpPath(path)) {
            return null;
        }

        try {
            let connections = sftpConnections;
            if (connections.length === 0) {
                connections = readAndMigrateConnections();
            }

            if (path.startsWith('sftp://')) {
                const url = new URL(path);
                const urlUsername = decodeURIComponent(url.username || '');
                const urlHostname = url.hostname;
                const urlPort = url.port || '22';

                const connection = connections.find((conn) => {
                    const connPort = parseSftpPort(conn.port) ?? conn.port ?? 22;
                    return (
                        (conn.username || '') === urlUsername &&
                        (conn.host || '') === urlHostname &&
                        String(connPort) === urlPort
                    );
                });

                const remotePath = decodeURIComponent(url.pathname || '/') || '/';
                return {
                    connection,
                    remotePath,
                    connectionName: connection?.name
                };
            }

            // Connection name format: sftp:connectionName[:remotePath]
            const withoutPrefix = path.slice('sftp:'.length);

            // Match longest known connection name first so ':' inside connection names works reliably
            const sortedConnections = [...connections].sort(
                (a, b) => (b?.name?.length || 0) - (a?.name?.length || 0)
            );
            for (const conn of sortedConnections) {
                if (!conn?.name) continue;
                if (withoutPrefix === conn.name) {
                    return {
                        connection: conn,
                        remotePath: '.',
                        connectionName: conn.name
                    };
                }
                if (withoutPrefix.startsWith(`${conn.name}:`)) {
                    const remotePath = withoutPrefix.slice(conn.name.length + 1) || '.';
                    return {
                        connection: conn,
                        remotePath,
                        connectionName: conn.name
                    };
                }
            }

            // Fallback when connection is not found in known connections
            const colonIndex = withoutPrefix.indexOf(':');
            if (colonIndex === -1) {
                return {
                    connection: undefined,
                    remotePath: '.',
                    connectionName: withoutPrefix
                };
            }

            return {
                connection: undefined,
                remotePath: withoutPrefix.slice(colonIndex + 1) || '.',
                connectionName: withoutPrefix.slice(0, colonIndex)
            };
        } catch (err) {
            console.error('Failed to parse SFTP path:', getErrorMessage(err));
            return null;
        }
    }, [sftpConnections, isSftpPath, readAndMigrateConnections]);

    // Create SFTP URL for a connection and path
    const createSftpUrl = useCallback((connection, remotePath = '/') => {
        if (!connection) return null;
        return `sftp:${connection.name}:${remotePath}`;
    }, []);

    // Create SFTP path for a connection and path (internal format)
    const createSftpPath = useCallback((connection, remotePath = '.') => {
        if (!connection) return null;
        return `sftp:${connection.name}:${remotePath}`;
    }, []);

    const isPermissionDeniedError = useCallback((err) => {
        const msg = getErrorMessage(err).toLowerCase();
        return msg.includes('permission denied') || msg.includes('eacces') || msg.includes('operation not permitted');
    }, []);

    const isSudoAuthError = useCallback((err) => {
        const msg = getErrorMessage(err).toLowerCase();
        return (
            msg.includes('incorrect password') ||
            msg.includes('sorry, try again') ||
            msg.includes('authentication failure') ||
            msg.includes('a password is required') ||
            msg.includes('wrong password')
        );
    }, []);

    const executeWithSudoPassword = useCallback(async (connection, promptText, runner, isCurrent) => {
        const cancelled = { cancelled: true, result: null };
        if (isCurrent?.() === false) return cancelled;
        const cacheKey = buildSftpConnectionKey(connection);
        let sudoPassword = sudoPasswordCacheRef.current.get(cacheKey);
        let promptedNow = false;

        if (!sudoPassword) {
            sudoPassword = await showPasswordPrompt(promptText, 'Elevated SSH Operation (sudo)');
            if (!sudoPassword || isCurrent?.() === false) return cancelled;
            sudoPasswordCacheRef.current.set(cacheKey, sudoPassword);
            promptedNow = true;
        }

        try {
            const result = await runner(sudoPassword);
            return { cancelled: false, result };
        } catch (err) {
            if (isCurrent?.() === false) return cancelled;
            if (isSudoAuthError(err)) {
                sudoPasswordCacheRef.current.delete(cacheKey);
                if (!promptedNow) {
                    const retryPassword = await showPasswordPrompt(
                        `Cached sudo password failed on ${connection.host}.\nEnter sudo password:`,
                        'Elevated SSH Operation (sudo)'
                    );
                    if (!retryPassword || isCurrent?.() === false) return cancelled;
                    sudoPasswordCacheRef.current.set(cacheKey, retryPassword);
                    try {
                        const retryResult = await runner(retryPassword);
                        return { cancelled: false, result: retryResult };
                    } catch (retryErr) {
                        if (isCurrent?.() === false) return cancelled;
                        if (isSudoAuthError(retryErr)) {
                            sudoPasswordCacheRef.current.delete(cacheKey);
                        }
                        throw retryErr;
                    }
                }
            }
            throw err;
        }
    }, [isSudoAuthError]);

    const listDirWithSudo = useCallback(async (connection, remotePath, isCurrent) => {
        if (!connection?.host) return null;
        const targetDir = remotePath || '.';
        const outcome = await executeWithSudoPassword(
            connection,
            `Permission denied for "${targetDir}".\nEnter sudo password to open with sudo on ${connection.host}:`,
            (sudoPassword) =>
                invokeSftp('ssh_sudo_exec', connection, {
                    sudoPassword,
                    operation: 'list_dir',
                    path: targetDir,
                    targetPath: null,
                    content: null,
                    authType: connection.authType || null,
                    privateKeyPath: connection.privateKeyPath || null,
                    certificatePath: connection.certificatePath || null,
                    compressionMode: connection.compressionMode || null,
                }, isCurrent),
            isCurrent
        );
        if (outcome.cancelled || isCurrent?.() === false) return null;

        const parsed = parseSudoFindOutput(outcome.result, connection, targetDir, createSftpUrl);
        return {
            directory: createSftpUrl(connection, targetDir),
            directories: parsed.directories,
            files: parsed.files,
            elevated: true,
        };
    }, [executeWithSudoPassword, invokeSftp, createSftpUrl]);

    // Navigate to an SFTP connection
    const navigateToSftpConnection = useCallback(async (connection, remotePath = '.', options = {}) => {
        if (!connection) {
            console.error('No connection provided to navigateToSftpConnection');
            return null;
        }

        try {
            const sftpPath = remotePath || '.';
            if (options?.isCurrent?.() === false) return null;
            const result = await invokeSftp('load_dir', connection, { directory: sftpPath }, options.isCurrent);
            if (options?.isCurrent?.() === false) return null;
            const dirData = JSON.parse(result);

            const resolvedBase =
                (sftpPath === '.' || sftpPath === '~') &&
                typeof dirData.sftp_directory === 'string' &&
                dirData.sftp_directory.startsWith('/')
                    ? dirData.sftp_directory.replace(/\/+$/, '')
                    : null;

            const mapEntries = (items, isDirectory) => {
                const mapped = [];
                for (const rawItem of items || []) {
                    const rawPath = typeof rawItem === 'string' ? rawItem : (rawItem?.path || rawItem?.name || '');
                    const normalized = normalizeSftpEntryPath(rawPath);
                    if (isDotEntry(normalized)) continue;

                    const strippedPath = normalized.startsWith('./') ? normalized.substring(2) : normalized;
                    const fullPath = !strippedPath.startsWith('/') && resolvedBase
                        ? `${resolvedBase}/${strippedPath}`
                        : strippedPath;
                    const trimmedFull = fullPath.replace(/\/+$/, '');
                    const name = trimmedFull.split('/').pop() || trimmedFull;
                    const sizeBytes = typeof rawItem === 'object' && rawItem !== null
                        ? (rawItem.size_in_bytes ?? rawItem.size ?? 0)
                        : 0;
                    const lastModified = typeof rawItem === 'object' && rawItem !== null
                        ? (rawItem.last_modified ?? rawItem.modified ?? null)
                        : null;
                    const isSymlink = typeof rawItem === 'object' && rawItem !== null
                        ? Boolean(rawItem.is_symlink)
                        : false;

                    const entry = {
                        name: name || (isDirectory ? 'Directory' : 'File'),
                        path: createSftpUrl(connection, fullPath),
                        isDirectory,
                        is_symlink: isSymlink,
                        size_in_bytes: sizeBytes,
                        last_modified: lastModified,
                        size: sizeBytes,
                        modified: lastModified
                    };

                    if (isDirectory) {
                        entry.sub_file_count = typeof rawItem === 'object' && rawItem !== null
                            ? (rawItem.sub_file_count ?? 0)
                            : 0;
                        entry.sub_dir_count = typeof rawItem === 'object' && rawItem !== null
                            ? (rawItem.sub_dir_count ?? 0)
                            : 0;
                    }

                    mapped.push(entry);
                }
                return mapped;
            };

            const dirList = Array.isArray(dirData.directory_entries) && dirData.directory_entries.length > 0
                ? dirData.directory_entries
                : dirData.directories;
            const fileList = Array.isArray(dirData.file_entries) && dirData.file_entries.length > 0
                ? dirData.file_entries
                : dirData.files;

            const transformedData = {
                directory: createSftpUrl(connection, remotePath),
                resolved_path: (typeof dirData.sftp_directory === 'string' && dirData.sftp_directory.startsWith('/'))
                    ? dirData.sftp_directory
                    : undefined,
                directories: mapEntries(dirList, true),
                files: mapEntries(fileList, false)
            };

            // Update active SFTP state only for the current directory request.
            if (options?.isCurrent?.() === false) return null;
            if (options.updateActiveState !== false) {
                setCurrentSftpConnection(connection);
                setCurrentSftpPath(remotePath);
            }

            return transformedData;
        } catch (error) {
            const errMsg = getErrorMessage(error);
            if (options?.isCurrent?.() === false) return null;
            console.error('Failed to load SFTP directory:', errMsg);
            if (isPermissionDeniedError(error) && !options?.silentError) {
                try {
                    const elevatedData = await listDirWithSudo(connection, remotePath || '.', options.isCurrent);
                    if (options?.isCurrent?.() === false) return null;
                    if (elevatedData) {
                        if (options.updateActiveState !== false) {
                            setCurrentSftpConnection(connection);
                            setCurrentSftpPath(remotePath || '.');
                        }
                        return elevatedData;
                    }
                } catch (sudoErr) {
                    if (options?.isCurrent?.() === false) return null;
                    showError(`sudo open failed for "${remotePath}": ${getErrorMessage(sudoErr)}`);
                    return null;
                }
                showError(`Permission denied for "${remotePath}" (user ${connection.username || 'unknown'})`);
                return null;
            }
            if (!options?.silentError) {
                if (isPermissionDeniedError(error)) {
                    showError(`Permission denied for "${remotePath}" (user ${connection.username || 'unknown'})`);
                } else {
                    showError(`Failed to load "${remotePath}": ${errMsg}`);
                }
            }
            return null;
        }
    }, [createSftpUrl, invokeSftp, isPermissionDeniedError, listDirWithSudo]);

    // Load SFTP directory
    const loadSftpDirectory = useCallback(async (sftpPath, options = {}) => {
        if (options?.isCurrent?.() === false) return null;
        const parsed = parseSftpPath(sftpPath);

        if (!parsed || !parsed.connection) {
            console.error('Invalid SFTP path or connection not found');
            if (!options?.silentError) {
                showError('Invalid SFTP path or connection not found');
            }
            return null;
        }

        try {
            return await navigateToSftpConnection(parsed.connection, parsed.remotePath, options);
        } catch (error) {
            const errMsg = getErrorMessage(error);
            if (options?.isCurrent?.() === false) return null;
            console.error('Error in loadSftpDirectory:', errMsg);
            if (!options?.silentError) {
                showError(`Failed to load SFTP directory: ${errMsg}`);
            }
            return null;
        }
    }, [parseSftpPath, navigateToSftpConnection]);

    const runSshSudoOperation = useCallback(async (connection, operation, remotePath, targetPath = null, content = null) => {
        if (!connection?.host) return false;
        try {
            const outcome = await executeWithSudoPassword(
                connection,
                `Permission denied for "${remotePath}".\nEnter sudo password to run "${operation}" on ${connection.host}:`,
                (sudoPassword) =>
                    invokeSftp('ssh_sudo_exec', connection, {
                        sudoPassword,
                        operation,
                        path: remotePath,
                        targetPath,
                        content,
                        authType: connection.authType || null,
                        privateKeyPath: connection.privateKeyPath || null,
                        certificatePath: connection.certificatePath || null,
                        compressionMode: connection.compressionMode || null
                    })
            );
            return !outcome.cancelled;
        } catch (sudoErr) {
            showError(`sudo ${operation} failed: ${getErrorMessage(sudoErr)}`);
            return false;
        }
    }, [executeWithSudoPassword, invokeSftp]);

    const executeSshCommand = useCallback(async (connection, command, workingDir = null, options = {}) => {
        const shouldTrack = options?.trackOperation !== false && command !== 'printf %s "$HOME"';
        const opId = shouldTrack
            ? startOperation({
                kind: 'command',
                title: command.trim().slice(0, 60) || 'SSH command',
                subtitle: `${connection.username || ''}@${connection.host}`,
            })
            : '';
        try {
            const raw = await invokeSftp('ssh_execute_command', connection, {
                command,
                workingDir,
                authType: connection.authType || null,
                privateKeyPath: connection.privateKeyPath || null,
                certificatePath: connection.certificatePath || null,
                compressionMode: connection.compressionMode || null
            });
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (opId) {
                if (parsed && typeof parsed.exit_code === 'number' && parsed.exit_code !== 0) {
                    finishOperation(opId, 'error', `Exit code ${parsed.exit_code}`);
                } else {
                    finishOperation(opId, 'done');
                }
            }
            return parsed;
        } catch (error) {
            if (opId) {
                finishOperation(opId, 'error', getErrorMessage(error));
            }
            throw error;
        }
    }, [invokeSftp, startOperation, finishOperation]);

    const startSshPty = useCallback(async (connection, workingDir = '.', cols = null, rows = null, initSync = false) => {
        return await invokeSftp('ssh_start_pty', connection, {
            workingDir,
            ...(typeof cols === 'number' ? { cols } : {}),
            ...(typeof rows === 'number' ? { rows } : {}),
            ...(initSync ? { initSync: true } : {}),
            authType: connection.authType || null,
            privateKeyPath: connection.privateKeyPath || null,
            certificatePath: connection.certificatePath || null,
            compressionMode: connection.compressionMode || null
        });
    }, [invokeSftp]);

    const getCachedSudoPassword = useCallback((connection) => {
        if (!connection?.host) return null;
        return sudoPasswordCacheRef.current.get(buildSftpConnectionKey(connection)) || null;
    }, []);

    // SFTP file operations
    const createSftpFile = useCallback(async (sftpPath, fileName) => {
        const parsed = parseSftpPath(sftpPath);
        if (!parsed || !parsed.connection) return false;

        const filePath = `${parsed.remotePath}/${fileName}`.replace(/\/+/g, '/');
        try {
            await invokeSftp('create_file_sftp', parsed.connection, { filePath });
            showSuccess(`File "${fileName}" created successfully`);
            return true;
        } catch (error) {
            if (isPermissionDeniedError(error)) {
                const elevated = await runSshSudoOperation(parsed.connection, 'create_file', filePath);
                if (elevated) {
                    showSuccess(`File "${fileName}" created with sudo`);
                    return true;
                }
            }
            const errMsg = getErrorMessage(error);
            console.error('Failed to create SFTP file:', errMsg);
            showError(`Failed to create file: ${errMsg}`);
            return false;
        }
    }, [parseSftpPath, invokeSftp, runSshSudoOperation]);

    const createSftpDirectory = useCallback(async (sftpPath, dirName) => {
        const parsed = parseSftpPath(sftpPath);
        if (!parsed || !parsed.connection) return false;

        const directoryPath = `${parsed.remotePath}/${dirName}`.replace(/\/+/g, '/');
        try {
            await invokeSftp('create_directory_sftp', parsed.connection, { directoryPath });
            showSuccess(`Directory "${dirName}" created successfully`);
            return true;
        } catch (error) {
            if (isPermissionDeniedError(error)) {
                const elevated = await runSshSudoOperation(parsed.connection, 'mkdir', directoryPath);
                if (elevated) {
                    showSuccess(`Directory "${dirName}" created with sudo`);
                    return true;
                }
            }
            const errMsg = getErrorMessage(error);
            console.error('Failed to create SFTP directory:', errMsg);
            showError(`Failed to create directory: ${errMsg}`);
            return false;
        }
    }, [parseSftpPath, invokeSftp, runSshSudoOperation]);

    const deleteSftpItem = useCallback(async (sftpPath, isDirectory) => {
        const parsed = parseSftpPath(sftpPath);
        if (!parsed || !parsed.connection) return false;

        const itemName = parsed.remotePath.split('/').filter(Boolean).pop() || parsed.remotePath;
        const opId = startOperation({
            kind: 'delete',
            title: itemName,
            subtitle: `${parsed.connection.host}:${parsed.remotePath}`,
        });

        try {
            if (isDirectory === true) {
                await invokeSftp('delete_directory_sftp', parsed.connection, { directoryPath: parsed.remotePath });
                finishOperation(opId, 'done');
                showSuccess('Directory deleted successfully');
                return true;
            }
            if (isDirectory === false) {
                await invokeSftp('delete_file_sftp', parsed.connection, { filePath: parsed.remotePath });
                finishOperation(opId, 'done');
                showSuccess('File deleted successfully');
                return true;
            }

            try {
                await invokeSftp('delete_file_sftp', parsed.connection, { filePath: parsed.remotePath });
                finishOperation(opId, 'done');
                showSuccess('File deleted successfully');
                return true;
            } catch (fileError) {
                if (isSftpNonFallbackError(fileError)) throw fileError;
                await invokeSftp('delete_directory_sftp', parsed.connection, { directoryPath: parsed.remotePath });
                finishOperation(opId, 'done');
                showSuccess('Directory deleted successfully');
                return true;
            }
        } catch (error) {
            if (
                isPermissionDeniedError(error) &&
                parsed.remotePath !== '/' &&
                parsed.remotePath !== '.'
            ) {
                const op = isDirectory === false ? 'delete_file' : 'delete_dir';
                const elevated = await runSshSudoOperation(parsed.connection, op, parsed.remotePath);
                if (elevated) {
                    finishOperation(opId, 'done');
                    showSuccess('Item deleted with sudo');
                    return true;
                }
            }
            const errMsg = getErrorMessage(error);
            finishOperation(opId, 'error', errMsg);
            console.error('Failed to delete SFTP item:', errMsg);
            showError(`Failed to delete item: ${errMsg}`);
            return false;
        }
    }, [parseSftpPath, invokeSftp, runSshSudoOperation, startOperation, finishOperation]);

    const renameSftpItem = useCallback(async (sftpPath, newName, isDirectory) => {
        const parsed = parseSftpPath(sftpPath);
        if (!parsed || !parsed.connection) return false;

        const normalizedRemote = normalizeSftpEntryPath(parsed.remotePath);
        const pathParts = normalizedRemote.split('/');
        pathParts[pathParts.length - 1] = newName;
        const newPath = pathParts.join('/');

        try {
            if (isDirectory === true) {
                await invokeSftp('rename_directory_sftp', parsed.connection, {
                    oldPath: parsed.remotePath,
                    newPath
                });
            } else if (isDirectory === false) {
                await invokeSftp('rename_file_sftp', parsed.connection, {
                    oldPath: parsed.remotePath,
                    newPath
                });
            } else {
                try {
                    await invokeSftp('rename_file_sftp', parsed.connection, {
                        oldPath: parsed.remotePath,
                        newPath
                    });
                } catch (fileError) {
                    if (isSftpNonFallbackError(fileError)) throw fileError;
                    await invokeSftp('rename_directory_sftp', parsed.connection, {
                        oldPath: parsed.remotePath,
                        newPath
                    });
                }
            }

            showSuccess(`Item renamed to "${newName}" successfully`);
            return true;
        } catch (error) {
            if (isPermissionDeniedError(error)) {
                const elevated = await runSshSudoOperation(parsed.connection, 'rename', parsed.remotePath, newPath);
                if (elevated) {
                    showSuccess(`Item renamed to "${newName}" with sudo`);
                    return true;
                }
            }
            const errMsg = getErrorMessage(error);
            console.error('Failed to rename SFTP item:', errMsg);
            showError(`Failed to rename item: ${errMsg}`);
            return false;
        }
    }, [parseSftpPath, invokeSftp, runSshSudoOperation]);

    const copySftpItem = useCallback(async (sftpPath, targetPath, isDirectory) => {
        const sourceParsed = parseSftpPath(sftpPath);
        const targetParsed = parseSftpPath(targetPath);

        if (!sourceParsed || !targetParsed || !sourceParsed.connection || !targetParsed.connection) {
            return false;
        }

        if (sourceParsed.connection.name !== targetParsed.connection.name) {
            showError('Copying between different SFTP connections is not yet supported');
            return false;
        }

        const itemName = sourceParsed.remotePath.split('/').filter(Boolean).pop() || sourceParsed.remotePath;
        const opId = startOperation({
            kind: 'copy',
            title: itemName,
            subtitle: `${sourceParsed.remotePath} → ${targetParsed.remotePath}`,
        });

        try {
            const args = {
                sourcePath: sourceParsed.remotePath,
                destinationPath: targetParsed.remotePath
            };

            if (isDirectory === true) {
                await invokeSftp('copy_directory_sftp', sourceParsed.connection, args);
            } else if (isDirectory === false) {
                await invokeSftp('copy_file_sftp', sourceParsed.connection, args);
            } else {
                try {
                    await invokeSftp('copy_file_sftp', sourceParsed.connection, args);
                } catch (fileError) {
                    if (isSftpNonFallbackError(fileError)) throw fileError;
                    await invokeSftp('copy_directory_sftp', sourceParsed.connection, args);
                }
            }

            finishOperation(opId, 'done');
            showSuccess('Item copied successfully');
            return true;
        } catch (error) {
            if (isPermissionDeniedError(error)) {
                const sudoOp = isDirectory === true ? 'copy_dir' : 'copy_file';
                let elevated = await runSshSudoOperation(
                    sourceParsed.connection,
                    sudoOp,
                    sourceParsed.remotePath,
                    targetParsed.remotePath
                );
                if (!elevated && isDirectory === undefined) {
                    elevated = await runSshSudoOperation(
                        sourceParsed.connection,
                        'copy_dir',
                        sourceParsed.remotePath,
                        targetParsed.remotePath
                    );
                }
                if (elevated) {
                    finishOperation(opId, 'done');
                    showSuccess('Item copied with sudo');
                    return true;
                }
            }
            const errMsg = getErrorMessage(error);
            finishOperation(opId, 'error', errMsg);
            console.error('Failed to copy SFTP item:', errMsg);
            showError(`Failed to copy item: ${errMsg}`);
            return false;
        }
    }, [parseSftpPath, invokeSftp, isPermissionDeniedError, runSshSudoOperation, startOperation, finishOperation]);

    const getSftpPermissions = useCallback(async (sftpPath) => {
        const parsed = parseSftpPath(sftpPath);
        if (!parsed || !parsed.connection) return null;

        try {
            return await invokeSftp('get_sftp_permissions', parsed.connection, {
                path: parsed.remotePath
            });
        } catch (error) {
            if (isPermissionDeniedError(error)) {
                try {
                    const outcome = await executeWithSudoPassword(
                        parsed.connection,
                        `Permission denied for "${parsed.remotePath}".\nEnter sudo password to inspect permissions on ${parsed.connection.host}:`,
                        (sudoPassword) =>
                            invokeSftp('ssh_sudo_exec', parsed.connection, {
                                sudoPassword,
                                operation: 'stat_mode',
                                path: parsed.remotePath,
                                targetPath: null,
                                content: null
                            })
                    );
                    if (!outcome.cancelled && typeof outcome.result === 'string') {
                        const mode = outcome.result.trim();
                        if (/^[0-7]{3,4}$/.test(mode)) {
                            return mode.padStart(4, '0');
                        }
                    }
                } catch (sudoErr) {
                    clientLogger.warn('sftp.permissions', `sudo stat_mode failed for ${parsed.remotePath}: ${getErrorMessage(sudoErr)}`);
                }
            }
            console.error('Failed to get SFTP permissions:', getErrorMessage(error));
            clientLogger.warn('sftp.permissions', `getSftpPermissions failed for ${parsed.remotePath}: ${getErrorMessage(error)}`);
            return null;
        }
    }, [parseSftpPath, invokeSftp, isPermissionDeniedError, executeWithSudoPassword]);

    const setSftpPermissions = useCallback(async (sftpPath, modeOctal) => {
        const parsed = parseSftpPath(sftpPath);
        if (!parsed || !parsed.connection) return false;

        const normalized = String(modeOctal || '').trim();
        if (!/^[0-7]{3,4}$/.test(normalized)) {
            showError(`Invalid permission mode: "${modeOctal}"`);
            return false;
        }

        const modeInt = Number.parseInt(normalized, 8);
        try {
            await invokeSftp('set_sftp_permissions', parsed.connection, {
                path: parsed.remotePath,
                mode: modeInt
            });
            showSuccess(`Permissions updated to ${normalized.padStart(4, '0')}`);
            return true;
        } catch (error) {
            if (isPermissionDeniedError(error)) {
                const elevated = await runSshSudoOperation(
                    parsed.connection,
                    'chmod',
                    parsed.remotePath,
                    normalized.padStart(4, '0')
                );
                if (elevated) {
                    showSuccess(`Permissions updated to ${normalized.padStart(4, '0')} with sudo`);
                    return true;
                }
            }
            const errMsg = getErrorMessage(error);
            console.error('Failed to set SFTP permissions:', errMsg);
            showError(`Failed to change permissions: ${errMsg}`);
            return false;
        }
    }, [parseSftpPath, invokeSftp, isPermissionDeniedError, runSshSudoOperation]);

    const downloadSftpItem = useCallback(async (sftpPath, localPath, isDirectory) => {
        const sourceParsed = parseSftpPath(sftpPath);
        if (!sourceParsed || !sourceParsed.connection || !localPath) {
            return false;
        }
        const itemName = sourceParsed.remotePath.split('/').filter(Boolean).pop() || sourceParsed.remotePath;
        const opId = startOperation({
            kind: 'download',
            title: itemName,
            subtitle: `${sourceParsed.connection.host} → ${localPath}`,
        });
        try {
            const payload = {
                remotePath: sourceParsed.remotePath,
                localPath,
                ...(typeof isDirectory === 'boolean' ? { isDirectory } : {}),
                ...(opId ? { operationId: opId } : {})
            };
            await runQueuedOrImmediate(opId, () =>
                invokeSftp('download_sftp_item', sourceParsed.connection, payload)
            );
            finishOperation(opId, 'done');
            clientLogger.info('sftp.download', `Downloaded ${sourceParsed.remotePath} -> ${localPath}`);
            showSuccess('Item copied from SFTP successfully');
            return true;
        } catch (error) {
            if (isPermissionDeniedError(error) && isDirectory !== true) {
                try {
                    const outcome = await executeWithSudoPassword(
                        sourceParsed.connection,
                        `Permission denied for "${sourceParsed.remotePath}".\nEnter sudo password to copy file from ${sourceParsed.connection.host}:`,
                        (sudoPassword) =>
                            invokeSftp('ssh_sudo_download_file', sourceParsed.connection, {
                                sudoPassword,
                                remotePath: sourceParsed.remotePath,
                                localPath
                            })
                    );
                    if (!outcome.cancelled) {
                        finishOperation(opId, 'done');
                        clientLogger.info('sftp.download', `Downloaded with sudo ${sourceParsed.remotePath} -> ${localPath}`);
                        showSuccess('Item copied from SFTP with sudo');
                        return true;
                    }
                    finishOperation(opId, 'error', 'Cancelled');
                    return false;
                } catch (sudoErr) {
                    const sudoMsg = getErrorMessage(sudoErr);
                    finishOperation(opId, 'error', sudoMsg);
                    console.error('Failed to download SFTP item with sudo:', sudoMsg);
                    clientLogger.error('sftp.download', `sudo download failed for ${sourceParsed.remotePath}: ${sudoMsg}`);
                    showError(`Failed to copy item from SFTP with sudo: ${sudoMsg}`);
                    return false;
                }
            }
            if (isOperationCancelledError(error)) {
                finishOperation(opId, 'cancelled');
                return false;
            }
            const errMsg = getErrorMessage(error);
            finishOperation(opId, 'error', errMsg);
            console.error('Failed to download SFTP item:', errMsg);
            clientLogger.error('sftp.download', `download failed for ${sourceParsed.remotePath}: ${errMsg}`);
            showError(`Failed to copy item from SFTP: ${errMsg}`);
            return false;
        }
    }, [parseSftpPath, invokeSftp, isPermissionDeniedError, executeWithSudoPassword, startOperation, finishOperation, runQueuedOrImmediate]);

    const uploadSftpItem = useCallback(async (localPath, sftpPath, isDirectory) => {
        const targetParsed = parseSftpPath(sftpPath);
        if (!targetParsed || !targetParsed.connection || !localPath) {
            return false;
        }
        const itemName = localPath.split(/[\\/]/).filter(Boolean).pop() || localPath;
        const opId = startOperation({
            kind: 'upload',
            title: itemName,
            subtitle: `${localPath} → ${targetParsed.connection.host}`,
        });
        try {
            const payload = {
                localPath,
                remotePath: targetParsed.remotePath,
                ...(typeof isDirectory === 'boolean' ? { isDirectory } : {}),
                ...(opId ? { operationId: opId } : {})
            };
            await runQueuedOrImmediate(opId, () =>
                invokeSftp('upload_sftp_item', targetParsed.connection, payload)
            );
            finishOperation(opId, 'done');
            showSuccess('Item uploaded to SFTP successfully');
            return true;
        } catch (error) {
            if (isOperationCancelledError(error)) {
                finishOperation(opId, 'cancelled');
                return false;
            }
            const errMsg = getErrorMessage(error);
            finishOperation(opId, 'error', errMsg);
            console.error('Failed to upload item to SFTP:', errMsg);
            showError(`Failed to copy item to SFTP: ${errMsg}`);
            return false;
        }
    }, [parseSftpPath, invokeSftp, startOperation, finishOperation, runQueuedOrImmediate]);

    const moveSftpItem = useCallback(async (sftpPath, targetPath, isDirectory) => {
        const sourceParsed = parseSftpPath(sftpPath);
        const targetParsed = parseSftpPath(targetPath);

        if (!sourceParsed || !targetParsed || !sourceParsed.connection || !targetParsed.connection) {
            return false;
        }

        if (sourceParsed.connection.name !== targetParsed.connection.name) {
            showError('Moving between different SFTP connections is not yet supported');
            return false;
        }

        const itemName = sourceParsed.remotePath.split('/').filter(Boolean).pop() || sourceParsed.remotePath;
        const opId = startOperation({
            kind: 'move',
            title: itemName,
            subtitle: `${sourceParsed.remotePath} → ${targetParsed.remotePath}`,
        });

        try {
            const args = {
                sourcePath: sourceParsed.remotePath,
                destinationPath: targetParsed.remotePath
            };

            if (isDirectory === true) {
                await invokeSftp('move_directory_sftp', sourceParsed.connection, args);
            } else if (isDirectory === false) {
                await invokeSftp('move_file_sftp', sourceParsed.connection, args);
            } else {
                try {
                    await invokeSftp('move_file_sftp', sourceParsed.connection, args);
                } catch (fileError) {
                    if (isSftpNonFallbackError(fileError)) throw fileError;
                    await invokeSftp('move_directory_sftp', sourceParsed.connection, args);
                }
            }

            finishOperation(opId, 'done');
            showSuccess('Item moved successfully');
            return true;
        } catch (error) {
            const errMsg = getErrorMessage(error);
            finishOperation(opId, 'error', errMsg);
            console.error('Failed to move SFTP item:', errMsg);
            showError(`Failed to move item: ${errMsg}`);
            return false;
        }
    }, [parseSftpPath, invokeSftp, startOperation, finishOperation]);

    const openSftpFile = useCallback(async (sftpPath) => {
        const parsed = parseSftpPath(sftpPath);
        if (!parsed || !parsed.connection) return null;

        try {
            return await invokeSftp('open_file_sftp', parsed.connection, {
                filePath: parsed.remotePath
            });
        } catch (error) {
            if (isPermissionDeniedError(error)) {
                try {
                    const outcome = await executeWithSudoPassword(
                        parsed.connection,
                        `Permission denied for "${parsed.remotePath}".\nEnter sudo password to read file on ${parsed.connection.host}:`,
                        (sudoPassword) =>
                            invokeSftp('ssh_sudo_exec', parsed.connection, {
                                sudoPassword,
                                operation: 'read_file',
                                path: parsed.remotePath,
                                targetPath: null,
                                content: null,
                                authType: parsed.connection.authType || null,
                                privateKeyPath: parsed.connection.privateKeyPath || null,
                                certificatePath: parsed.connection.certificatePath || null,
                                compressionMode: parsed.connection.compressionMode || null,
                            })
                    );
                    if (!outcome.cancelled) {
                        return outcome.result;
                    }
                } catch (sudoErr) {
                    showError(`sudo read failed: ${getErrorMessage(sudoErr)}`);
                    return null;
                }
            }
            const errMsg = getErrorMessage(error);
            console.error('Failed to open SFTP file:', errMsg);
            showError(`Failed to open file: ${errMsg}`);
            return null;
        }
    }, [parseSftpPath, invokeSftp, isPermissionDeniedError, executeWithSudoPassword]);

    const saveSftpFile = useCallback(async (sftpPath, content) => {
        const parsed = parseSftpPath(sftpPath);
        if (!parsed || !parsed.connection) return false;

        try {
            await invokeSftp('save_file_sftp', parsed.connection, {
                filePath: parsed.remotePath,
                content
            });
            showSuccess('File saved successfully');
            return true;
        } catch (error) {
            if (isPermissionDeniedError(error)) {
                const elevated = await runSshSudoOperation(
                    parsed.connection,
                    'write_file',
                    parsed.remotePath,
                    null,
                    content
                );
                if (elevated) {
                    showSuccess('File saved with sudo');
                    return true;
                }
            }
            const errMsg = getErrorMessage(error);
            console.error('Failed to save SFTP file:', errMsg);
            showError(`Failed to save file: ${errMsg}`);
            return false;
        }
    }, [parseSftpPath, invokeSftp, isPermissionDeniedError, runSshSudoOperation]);

    const downloadAndOpenSftpFile = useCallback(async (sftpPath, openFile = true) => {
        const parsed = parseSftpPath(sftpPath);
        if (!parsed || !parsed.connection) {
            showError('Invalid SFTP path or connection not found');
            return null;
        }

        try {
            const result = await invokeSftp('download_and_open_sftp_file', parsed.connection, {
                filePath: parsed.remotePath,
                openFile
            });

            if (openFile) {
                showSuccess('File opened successfully');
            } else {
                showSuccess('File downloaded successfully');
            }

            return result;
        } catch (error) {
            const errMsg = getErrorMessage(error);
            console.error('Failed to download SFTP file:', errMsg);
            showError(`Failed to download file: ${errMsg}`);
            return null;
        }
    }, [parseSftpPath, invokeSftp]);

    const disconnectSftp = useCallback(() => {
        setCurrentSftpConnection(null);
        setCurrentSftpPath(null);
        connectionCache.current.clear();
        sudoPasswordCacheRef.current.clear();
    }, []);

    const value = {
        sftpConnections,
        currentSftpConnection,
        currentSftpPath,
        loadSftpDirectory,
        createSftpFile,
        createSftpDirectory,
        deleteSftpItem,
        renameSftpItem,
        copySftpItem,
        moveSftpItem,
        getSftpPermissions,
        setSftpPermissions,
        downloadSftpItem,
        uploadSftpItem,
        openSftpFile,
        saveSftpFile,
        downloadAndOpenSftpFile,
        isSftpPath,
        parseSftpPath,
        navigateToSftpConnection,
        disconnectSftp,
        createSftpUrl,
        createSftpPath,
        executeSshCommand,
        runSshSudoOperation,
        listDirWithSudo,
        getCachedSudoPassword,
        startSshPty
    };

    return (
        <SftpContext.Provider value={value}>
            {children}
        </SftpContext.Provider>
    );
}
