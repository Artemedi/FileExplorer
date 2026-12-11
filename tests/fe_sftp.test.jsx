import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const { mockInvoke, mockShowConfirm, mockShowError, mockShowSuccess, mockShowPasswordPrompt } = vi.hoisted(() => ({
    mockInvoke: vi.fn(),
    mockShowConfirm: vi.fn(),
    mockShowError: vi.fn(),
    mockShowSuccess: vi.fn(),
    mockShowPasswordPrompt: vi.fn()
}));

vi.mock('@tauri-apps/api/core', () => ({
    invoke: mockInvoke
}));

vi.mock('../src/utils/NotificationSystem', () => ({
    showConfirm: mockShowConfirm,
    showError: mockShowError,
    showSuccess: mockShowSuccess,
    showPasswordPrompt: mockShowPasswordPrompt
}));

import SftpProvider, { useSftp } from '../src/providers/SftpProvider';
import AddSftpConnectionView from '../src/components/sidebar/AddSftpConnectionView';
import { fireEvent, screen } from '@testing-library/react';

const STORAGE_KEY = 'fileExplorerSftpConnections';

function renderSftpHarness() {
    let api;
    function Harness() {
        api = useSftp();
        return null;
    }
    render(
        <SftpProvider>
            <Harness />
        </SftpProvider>
    );
    return {
        getApi: () => api
    };
}

describe('SftpProvider (BUG-007, BUG-026, TP-FE-STATE-01, TP-FE-STATE-06, TP-IPC-03)', () => {
    beforeEach(() => {
        localStorage.clear();
        mockInvoke.mockReset();
        mockShowConfirm.mockReset();
        mockShowError.mockReset();
        mockShowSuccess.mockReset();
        mockShowPasswordPrompt.mockReset();
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    test('TP-FE-STATE-01: migrates legacy passwords from localStorage, strips them immediately, and never logs secrets', async () => {
        const legacyConnections = [
            {
                name: 'prod',
                host: 'sftp.example.com',
                port: 2222,
                username: 'alice',
                password: 'super-secret-password'
            }
        ];
        localStorage.setItem(STORAGE_KEY, JSON.stringify(legacyConnections));

        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        mockInvoke.mockImplementation(async (cmd) => {
            if (cmd === 'store_sftp_credentials') return null;
            if (cmd === 'load_dir') {
                return JSON.stringify({
                    sftp_directory: '/home/alice',
                    directories: [],
                    files: ['/home/alice/readme.txt']
                });
            }
            return null;
        });

        const { getApi } = renderSftpHarness();

        await waitFor(() => {
            expect(mockInvoke).toHaveBeenCalledWith('store_sftp_credentials', {
                connectionKey: 'alice@sftp.example.com:2222',
                password: 'super-secret-password'
            });
        });

        // Password must be stripped from localStorage immediately
        const storedRaw = localStorage.getItem(STORAGE_KEY);
        expect(storedRaw).not.toContain('super-secret-password');
        const storedParsed = JSON.parse(storedRaw);
        expect(storedParsed).toHaveLength(1);
        expect(storedParsed[0]).not.toHaveProperty('password');

        // Navigate and verify password is not sent from localStorage (empty string lets Rust read credential store)
        await act(async () => {
            await getApi().loadSftpDirectory('sftp:prod:/home/alice');
        });

        expect(mockInvoke).toHaveBeenCalledWith('load_dir', {
            host: 'sftp.example.com',
            port: 2222,
            username: 'alice',
            password: '',
            directory: '/home/alice'
        });

        // No console.log or console.error leaked the secret
        const allLogged = [
            ...logSpy.mock.calls.flat(),
            ...errorSpy.mock.calls.flat()
        ].map((v) => (typeof v === 'string' ? v : JSON.stringify(v)));
        expect(allLogged.join(' ')).not.toContain('super-secret-password');
        expect(logSpy).not.toHaveBeenCalled();
    });

    test('R3: a stale SFTP response cannot replace active connection or directory', async () => {
        localStorage.setItem(STORAGE_KEY, JSON.stringify([
            { name: 'A', host: 'a.invalid', port: 22, username: 'test' },
            { name: 'B', host: 'b.invalid', port: 22, username: 'test' },
        ]));
        let resolve;
        mockInvoke.mockImplementation(async (cmd, args) => {
            if (cmd === 'load_dir') {
                if (args.host === 'a.invalid') return new Promise((r) => { resolve = r; });
                return JSON.stringify({ directories: [], files: [] });
            }
            return null;
        });
        const { getApi } = renderSftpHarness();
        let current = true;
        let pending;
        act(() => { pending = getApi().loadSftpDirectory('sftp:A:/old', { isCurrent: () => current }); });
        await waitFor(() => expect(resolve).toBeTypeOf('function'));
        current = false;
        await act(async () => { await getApi().loadSftpDirectory('sftp:B:/new'); });
        await act(async () => {
            resolve(JSON.stringify({ directories: [], files: [] }));
            expect(await pending).toBeNull();
        });
        expect(getApi().currentSftpConnection.name).toBe('B');
        expect(getApi().currentSftpPath).toBe('/new');
    });

    test('AUDIT: stale directory request must not open a new trust dialog', async () => {
        localStorage.setItem(STORAGE_KEY, JSON.stringify([
            { name: 'A', host: 'a.invalid', port: 22, username: 'test' },
            { name: 'B', host: 'b.invalid', port: 22, username: 'test' },
        ]));
        let rejectOld;
        mockShowConfirm.mockResolvedValue(false);
        mockInvoke.mockImplementation(async (cmd, args) => {
            if (cmd === 'load_dir') {
                if (args.host === 'a.invalid') return new Promise((_, reject) => { rejectOld = reject; });
                return JSON.stringify({ directories: [], files: [] });
            }
            return null;
        });
        const { getApi } = renderSftpHarness();
        let current = true;
        let pending;
        act(() => { pending = getApi().loadSftpDirectory('sftp:A:/old', { isCurrent: () => current }); });
        await waitFor(() => expect(rejectOld).toBeTypeOf('function'));
        current = false;
        await act(async () => { await getApi().loadSftpDirectory('sftp:B:/new'); });
        await act(async () => { rejectOld('HOST_KEY_UNTRUSTED:SHA256:fixture'); await pending; });
        expect(getApi().currentSftpConnection.name).toBe('B');
        expect(mockShowConfirm).not.toHaveBeenCalled();
    });

    test.each(['trust', 'sudo'])('R3.4: stale %s confirmation cannot start another IPC operation', async (kind) => {
        localStorage.setItem(STORAGE_KEY, JSON.stringify([
            { name: 'A', host: 'a.invalid', port: 22, username: 'test' },
            { name: 'B', host: 'b.invalid', port: 22, username: 'test' },
        ]));
        let confirm;
        const prompt = kind === 'trust' ? mockShowConfirm : mockShowPasswordPrompt;
        prompt.mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
        mockInvoke.mockImplementation(async (cmd, args) => {
            if (cmd === 'load_dir') {
                if (args.host === 'a.invalid') throw new Error(kind === 'trust'
                    ? 'HOST_KEY_UNTRUSTED:SHA256:fixture' : 'Permission denied');
                return JSON.stringify({ directories: [], files: [] });
            }
            return null;
        });
        const { getApi } = renderSftpHarness();
        let current = true;
        let pending;
        act(() => { pending = getApi().loadSftpDirectory('sftp:A:/old', { isCurrent: () => current }); });
        await waitFor(() => expect(confirm).toBeTypeOf('function'));
        current = false;
        await act(async () => { await getApi().loadSftpDirectory('sftp:B:/new'); });
        await act(async () => { confirm(kind === 'trust' ? true : 'fixture-password'); expect(await pending).toBeNull(); });
        expect(getApi().currentSftpConnection.name).toBe('B');
        expect(mockInvoke.mock.calls.filter(([cmd]) => cmd === 'trust_sftp_host_key' || cmd === 'ssh_sudo_exec')).toHaveLength(0);
        expect(mockInvoke.mock.calls.filter(([cmd, args]) => cmd === 'load_dir' && args.host === 'a.invalid')).toHaveLength(1);
    });

    test('TP-FE-STATE-06: parseSftpPath handles @ in path, : in connection name, and numeric port in sftp:// URLs', async () => {
        const connections = [
            { name: 'conn', host: 'host.internal', port: 2222, username: 'dev' },
            { name: 'prod:eu', host: 'eu.example.com', port: 22, username: 'ops' }
        ];
        localStorage.setItem(STORAGE_KEY, JSON.stringify(connections));

        const { getApi } = renderSftpHarness();

        await waitFor(() => {
            expect(getApi().sftpConnections).toHaveLength(2);
        });

        const atPath = getApi().parseSftpPath('sftp:conn:app/@types');
        expect(atPath).toEqual({
            connection: expect.objectContaining({ name: 'conn', port: 2222 }),
            remotePath: 'app/@types',
            connectionName: 'conn'
        });

        const colonConnPath = getApi().parseSftpPath('sftp:prod:eu:/var/www');
        expect(colonConnPath).toEqual({
            connection: expect.objectContaining({ name: 'prod:eu', host: 'eu.example.com' }),
            remotePath: '/var/www',
            connectionName: 'prod:eu'
        });

        const urlPath = getApi().parseSftpPath('sftp://dev@host.internal:2222/app');
        expect(urlPath).toEqual({
            connection: expect.objectContaining({ name: 'conn', port: 2222 }),
            remotePath: '/app',
            connectionName: 'conn'
        });
    });

    test('TP-FE-STATE-06: normalizes Windows backslashes, filters ./.. entries, maps FileEntry shape, and preserves state on error', async () => {
        const connections = [
            { name: 'winbox', host: '10.0.0.5', port: 22, username: 'admin' }
        ];
        localStorage.setItem(STORAGE_KEY, JSON.stringify(connections));

        mockInvoke.mockResolvedValueOnce(
            JSON.stringify({
                sftp_directory: '/srv',
                directories: ['.', '..', './.', '.\\..', '.\\subdir', '/var\\log'],
                files: ['.\\notes.txt', '/srv\\app.log']
            })
        );

        const { getApi } = renderSftpHarness();
        await waitFor(() => {
            expect(getApi().sftpConnections).toHaveLength(1);
        });

        let data;
        await act(async () => {
            data = await getApi().loadSftpDirectory('sftp:winbox:/srv');
        });

        expect(data.directories).toEqual([
            {
                name: 'subdir',
                path: 'sftp:winbox:subdir',
                isDirectory: true,
                is_symlink: false,
                size_in_bytes: 0,
                last_modified: null,
                sub_file_count: 0,
                sub_dir_count: 0,
                size: 0,
                modified: null
            },
            {
                name: 'log',
                path: 'sftp:winbox:/var/log',
                isDirectory: true,
                is_symlink: false,
                size_in_bytes: 0,
                last_modified: null,
                sub_file_count: 0,
                sub_dir_count: 0,
                size: 0,
                modified: null
            }
        ]);

        expect(data.files).toEqual([
            {
                name: 'notes.txt',
                path: 'sftp:winbox:notes.txt',
                isDirectory: false,
                is_symlink: false,
                size_in_bytes: 0,
                last_modified: null,
                size: 0,
                modified: null
            },
            {
                name: 'app.log',
                path: 'sftp:winbox:/srv/app.log',
                isDirectory: false,
                is_symlink: false,
                size_in_bytes: 0,
                last_modified: null,
                size: 0,
                modified: null
            }
        ]);

        expect(getApi().currentSftpConnection).toEqual(expect.objectContaining({ name: 'winbox' }));
        expect(getApi().currentSftpPath).toBe('/srv');

        // Simulate load_dir failure on next navigation: previous state must not be clobbered
        mockInvoke.mockRejectedValueOnce(new Error('Connection timed out'));
        let failedData;
        await act(async () => {
            failedData = await getApi().loadSftpDirectory('sftp:winbox:/broken');
        });

        expect(failedData).toBeNull();
        expect(getApi().currentSftpConnection).toEqual(expect.objectContaining({ name: 'winbox' }));
        expect(getApi().currentSftpPath).toBe('/srv');
        expect(mockShowError).toHaveBeenCalled();
    });

    test('TP-IPC-03: rejects invalid/empty port before calling invoke', async () => {
        const connections = [
            { name: 'badport', host: 'example.com', port: '', username: 'user' }
        ];
        localStorage.setItem(STORAGE_KEY, JSON.stringify(connections));

        const { getApi } = renderSftpHarness();
        await waitFor(() => {
            expect(getApi().sftpConnections).toHaveLength(1);
        });

        let result;
        await act(async () => {
            result = await getApi().loadSftpDirectory('sftp:badport:/');
        });

        expect(result).toBeNull();
        expect(mockInvoke).not.toHaveBeenCalled();
        expect(mockShowError).toHaveBeenCalledWith(expect.stringContaining('Invalid SFTP port'));
    });

    test('HOST_KEY_UNTRUSTED: prompts user with showConfirm, trusts key on confirm, and retries operation', async () => {
        const connections = [
            { name: 'newserver', host: 'new.example.com', port: 2222, username: 'alice' }
        ];
        localStorage.setItem(STORAGE_KEY, JSON.stringify(connections));

        const fingerprint = 'SHA256:abc123testfingerprint';
        mockInvoke
            .mockRejectedValueOnce(`HOST_KEY_UNTRUSTED:${fingerprint}`)
            .mockResolvedValueOnce(null) // trust_sftp_host_key
            .mockResolvedValueOnce(
                JSON.stringify({
                    sftp_directory: '/',
                    directories: ['/etc'],
                    files: []
                })
            );
        mockShowConfirm.mockResolvedValueOnce(true);

        const { getApi } = renderSftpHarness();
        await waitFor(() => {
            expect(getApi().sftpConnections).toHaveLength(1);
        });

        let result;
        await act(async () => {
            result = await getApi().loadSftpDirectory('sftp:newserver:/');
        });

        expect(mockShowConfirm).toHaveBeenCalledWith(
            expect.stringContaining(fingerprint),
            'Untrusted SSH Host Key'
        );
        expect(mockInvoke).toHaveBeenNthCalledWith(2, 'trust_sftp_host_key', {
            host: 'new.example.com',
            port: 2222,
            expectedFingerprint: fingerprint
        });
        expect(mockInvoke).toHaveBeenNthCalledWith(3, 'load_dir', {
            host: 'new.example.com',
            port: 2222,
            username: 'alice',
            password: '',
            directory: '/'
        });
        expect(result.directories).toHaveLength(1);
        expect(getApi().currentSftpPath).toBe('/');
    });

    test('HOST_KEY_UNTRUSTED: aborts without calling trust_sftp_host_key when user cancels', async () => {
        const connections = [
            { name: 'newserver', host: 'new.example.com', port: 22, username: 'alice' }
        ];
        localStorage.setItem(STORAGE_KEY, JSON.stringify(connections));

        mockInvoke.mockRejectedValueOnce('HOST_KEY_UNTRUSTED:SHA256:declinedkey');
        mockShowConfirm.mockResolvedValueOnce(false);

        const { getApi } = renderSftpHarness();
        await waitFor(() => {
            expect(getApi().sftpConnections).toHaveLength(1);
        });

        let result;
        await act(async () => {
            result = await getApi().loadSftpDirectory('sftp:newserver:/');
        });

        expect(result).toBeNull();
        expect(mockInvoke).toHaveBeenCalledTimes(1);
        expect(mockShowError).toHaveBeenCalledWith(expect.stringContaining('cancelled'));
    });

    test('deleteSftpItem does not fall back to delete_directory_sftp on authentication errors', async () => {
        const connections = [
            { name: 'prod', host: 'sftp.example.com', port: 22, username: 'alice' }
        ];
        localStorage.setItem(STORAGE_KEY, JSON.stringify(connections));

        mockInvoke.mockRejectedValueOnce(new Error('Authentication failed'));

        const { getApi } = renderSftpHarness();
        await waitFor(() => {
            expect(getApi().sftpConnections).toHaveLength(1);
        });

        let ok;
        await act(async () => {
            ok = await getApi().deleteSftpItem('sftp:prod:/file.txt');
        });

        expect(ok).toBe(false);
        expect(mockInvoke).toHaveBeenCalledTimes(1);
        expect(mockInvoke).toHaveBeenCalledWith('delete_file_sftp', expect.any(Object));
    });

    test('copySftpItem skips directory fallback on identical paths and falls back when source is a directory', async () => {
        const connections = [
            { name: 'prod', host: 'sftp.example.com', port: 22, username: 'alice' }
        ];
        localStorage.setItem(STORAGE_KEY, JSON.stringify(connections));

        mockInvoke.mockRejectedValueOnce(new Error('Source and destination paths cannot be identical'));

        const { getApi } = renderSftpHarness();
        await waitFor(() => {
            expect(getApi().sftpConnections).toHaveLength(1);
        });

        let sameResult;
        await act(async () => {
            sameResult = await getApi().copySftpItem('sftp:prod:/dir/file.txt', 'sftp:prod:/dir/file.txt');
        });
        expect(sameResult).toBe(false);
        expect(mockInvoke).toHaveBeenCalledTimes(1);
        expect(mockInvoke).toHaveBeenCalledWith('copy_file_sftp', expect.any(Object));

        mockInvoke.mockReset();
        mockInvoke
            .mockRejectedValueOnce(new Error('Source path is a directory, not a file'))
            .mockResolvedValueOnce('Directory copied');

        let dirResult;
        await act(async () => {
            dirResult = await getApi().copySftpItem('sftp:prod:/dir/sub', 'sftp:prod:/dir/sub_copy');
        });
        expect(dirResult).toBe(true);
        expect(mockInvoke).toHaveBeenCalledTimes(2);
        expect(mockInvoke).toHaveBeenNthCalledWith(1, 'copy_file_sftp', expect.any(Object));
        expect(mockInvoke).toHaveBeenNthCalledWith(2, 'copy_directory_sftp', expect.any(Object));
    });

    test('setSftpPermissions and copySftpItem fall back to ssh_sudo_exec on permission denied', async () => {
        const connections = [
            { name: 'prod', host: 'sftp.example.com', port: 22, username: 'alice' }
        ];
        localStorage.setItem(STORAGE_KEY, JSON.stringify(connections));

        mockInvoke
            .mockRejectedValueOnce(new Error('[SFTP(3)] permission denied'))
            .mockResolvedValueOnce('');
        mockShowPasswordPrompt.mockResolvedValueOnce('sudo-secret');

        const { getApi } = renderSftpHarness();
        await waitFor(() => {
            expect(getApi().sftpConnections).toHaveLength(1);
        });

        let chmodOk;
        await act(async () => {
            chmodOk = await getApi().setSftpPermissions('sftp:prod:/var/log/app.log', '644');
        });
        expect(chmodOk).toBe(true);
        expect(mockInvoke).toHaveBeenNthCalledWith(1, 'set_sftp_permissions', expect.objectContaining({
            path: '/var/log/app.log',
            mode: 0o644
        }));
        expect(mockInvoke).toHaveBeenNthCalledWith(2, 'ssh_sudo_exec', expect.objectContaining({
            operation: 'chmod',
            path: '/var/log/app.log',
            targetPath: '0644'
        }));

        mockInvoke.mockReset();
        mockInvoke
            .mockRejectedValueOnce(new Error('[SFTP(3)] permission denied'))
            .mockResolvedValueOnce('');

        let copyOk;
        await act(async () => {
            copyOk = await getApi().copySftpItem('sftp:prod:/var/log/app.log', 'sftp:prod:/tmp/app.log', false);
        });
        expect(copyOk).toBe(true);
        expect(mockInvoke).toHaveBeenNthCalledWith(1, 'copy_file_sftp', expect.any(Object));
        expect(mockInvoke).toHaveBeenNthCalledWith(2, 'ssh_sudo_exec', expect.objectContaining({
            operation: 'copy_file',
            path: '/var/log/app.log',
            targetPath: '/tmp/app.log'
        }));
    });

    test('downloadSftpItem and uploadSftpItem invoke SFTP transfer commands', async () => {
        const connections = [
            { name: 'prod', host: 'sftp.example.com', port: 22, username: 'alice' }
        ];
        localStorage.setItem(STORAGE_KEY, JSON.stringify(connections));

        mockInvoke.mockResolvedValue('ok');

        const { getApi } = renderSftpHarness();
        await waitFor(() => {
            expect(getApi().sftpConnections).toHaveLength(1);
        });

        let dlOk;
        await act(async () => {
            dlOk = await getApi().downloadSftpItem('sftp:prod:/var/log/app.log', 'C:\\Users\\Alice\\Desktop\\app.log', false);
        });
        expect(dlOk).toBe(true);
        expect(mockInvoke).toHaveBeenCalledWith('download_sftp_item', expect.objectContaining({
            remotePath: '/var/log/app.log',
            localPath: 'C:\\Users\\Alice\\Desktop\\app.log',
            isDirectory: false
        }));

        mockInvoke.mockClear();
        let ulOk;
        await act(async () => {
            ulOk = await getApi().uploadSftpItem('C:\\Users\\Alice\\Desktop\\app.log', 'sftp:prod:/tmp/app.log', false);
        });
        expect(ulOk).toBe(true);
        expect(mockInvoke).toHaveBeenCalledWith('upload_sftp_item', expect.objectContaining({
            localPath: 'C:\\Users\\Alice\\Desktop\\app.log',
            remotePath: '/tmp/app.log',
            isDirectory: false
        }));
    });

    test('AddSftpConnectionView edits an existing SFTP connection and preserves uniqueness check', async () => {
        const existing = [
            { name: 'prod', host: '10.0.0.1', port: 22, username: 'alice', authType: 'password', compressionMode: 'auto' },
            { name: 'stage', host: '10.0.0.2', port: 22, username: 'bob', authType: 'password', compressionMode: 'auto' }
        ];
        const onAdd = vi.fn();
        mockInvoke.mockResolvedValue(null);

        render(
            <AddSftpConnectionView
                isOpen={true}
                onClose={vi.fn()}
                onAdd={onAdd}
                existingConnections={existing}
                initialConnection={existing[0]}
            />
        );

        expect(screen.getByText('Edit SFTP Connection')).toBeInTheDocument();
        expect(screen.getByLabelText('Name')).toHaveValue('prod');
        expect(screen.getByLabelText('IP / Host')).toHaveValue('10.0.0.1');

        fireEvent.change(screen.getByLabelText('IP / Host'), { target: { value: '10.0.0.99' } });
        fireEvent.change(screen.getByLabelText('Port'), { target: { value: '2222' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));

        await waitFor(() => {
            expect(onAdd).toHaveBeenCalledWith(
                expect.objectContaining({
                    name: 'prod',
                    host: '10.0.0.99',
                    port: 2222,
                    username: 'alice'
                }),
                'prod'
            );
        });
    });

    test('navigateToSftpConnection resolves relative entries against sftp_directory and maps file_entries metadata', async () => {
        const connections = [
            { name: 'prod', host: 'sftp.example.com', port: 22, username: 'alice' }
        ];
        localStorage.setItem(STORAGE_KEY, JSON.stringify(connections));

        mockInvoke.mockImplementation(async (cmd) => {
            if (cmd === 'load_dir') {
                return JSON.stringify({
                    sftp_directory: '/home/alice',
                    files: ['./app.log'],
                    directories: ['./MetricScan'],
                    file_entries: [
                        { path: './app.log', size_in_bytes: 4096, last_modified: '2026-12-11 10:00:00', is_symlink: false }
                    ],
                    directory_entries: [
                        { path: './MetricScan', size_in_bytes: 4096, last_modified: '2026-12-11 09:30:00', is_symlink: false }
                    ]
                });
            }
            return null;
        });

        const { getApi } = renderSftpHarness();
        await waitFor(() => {
            expect(getApi().sftpConnections).toHaveLength(1);
        });

        let loaded;
        await act(async () => {
            loaded = await getApi().loadSftpDirectory('sftp:prod:.');
        });

        expect(loaded.resolved_path).toBe('/home/alice');
        expect(loaded.directories[0].path).toBe('sftp:prod:/home/alice/MetricScan');
        expect(loaded.files[0]).toEqual(expect.objectContaining({
            name: 'app.log',
            path: 'sftp:prod:/home/alice/app.log',
            size_in_bytes: 4096,
            last_modified: '2026-12-11 10:00:00'
        }));
    });

    test('getSftpPermissions and downloadSftpItem fall back to sudo on permission denied', async () => {
        const connections = [
            { name: 'prod', host: 'sftp.example.com', port: 22, username: 'alice' }
        ];
        localStorage.setItem(STORAGE_KEY, JSON.stringify(connections));

        mockInvoke.mockImplementation(async (cmd) => {
            if (cmd === 'get_sftp_permissions') throw new Error('[SFTP(3)] permission denied');
            if (cmd === 'ssh_sudo_exec') return '777\n';
            if (cmd === 'download_sftp_item') throw new Error('[SFTP(3)] permission denied');
            if (cmd === 'ssh_sudo_download_file') return 'Downloaded with sudo';
            return null;
        });
        mockShowPasswordPrompt.mockResolvedValueOnce('sudo-secret');

        const { getApi } = renderSftpHarness();
        await waitFor(() => {
            expect(getApi().sftpConnections).toHaveLength(1);
        });

        let perm;
        await act(async () => {
            perm = await getApi().getSftpPermissions('sftp:prod:/srv/pg_data/log/pg.log');
        });
        expect(perm).toBe('0777');
        expect(mockInvoke).toHaveBeenCalledWith('ssh_sudo_exec', expect.objectContaining({
            operation: 'stat_mode',
            path: '/srv/pg_data/log/pg.log'
        }));

        let dlOk;
        await act(async () => {
            dlOk = await getApi().downloadSftpItem('sftp:prod:/srv/pg_data/log/pg.log', 'C:\\Temp\\pg.log', false);
        });
        expect(dlOk).toBe(true);
        expect(mockInvoke).toHaveBeenCalledWith('ssh_sudo_download_file', expect.objectContaining({
            remotePath: '/srv/pg_data/log/pg.log',
            localPath: 'C:\\Temp\\pg.log'
        }));
    });

    test('HOST_KEY_MISMATCH: prompts user to trust changed host key, updates trust, and retries load_dir', async () => {
        const connections = [
            { name: 'xo', host: '192.168.20.193', port: 22, username: 'vc' }
        ];
        localStorage.setItem(STORAGE_KEY, JSON.stringify(connections));

        mockInvoke
            .mockRejectedValueOnce(
                'HOST_KEY_MISMATCH:Host key for 192.168.20.193:22 changed (expected SHA256:oldkey, got SHA256:newkey)'
            )
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(JSON.stringify({
                sftp_directory: '/home/vc',
                files: [],
                directories: []
            }));
        mockShowConfirm.mockResolvedValueOnce(true);

        const { getApi } = renderSftpHarness();
        await waitFor(() => {
            expect(getApi().sftpConnections).toHaveLength(1);
        });

        let loaded;
        await act(async () => {
            loaded = await getApi().loadSftpDirectory('sftp:xo:.');
        });

        expect(loaded).not.toBeNull();
        expect(mockShowConfirm).toHaveBeenCalledWith(
            expect.stringContaining('CHANGED'),
            'Changed SSH Host Key'
        );
        expect(mockInvoke).toHaveBeenCalledWith('trust_sftp_host_key', {
            host: '192.168.20.193',
            port: 22,
            expectedFingerprint: 'SHA256:newkey'
        });
    });

    test('AddSftpConnectionView Test Connection handles HOST_KEY_MISMATCH and retries', async () => {
        mockInvoke
            .mockRejectedValueOnce(
                'HOST_KEY_MISMATCH:Host key for 192.168.20.193:22 changed (expected SHA256:oldkey, got SHA256:newkey)'
            )
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(JSON.stringify({ sftp_directory: '/home/vc', files: [], directories: [] }));
        mockShowConfirm.mockResolvedValueOnce(true);

        render(
            <AddSftpConnectionView
                isOpen={true}
                onClose={vi.fn()}
                onAdd={vi.fn()}
                existingConnections={[]}
            />
        );

        fireEvent.change(screen.getByLabelText('IP / Host'), { target: { value: '192.168.20.193' } });
        fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));

        await waitFor(() => {
            expect(screen.getByText('Connection successful!')).toBeInTheDocument();
        });
        expect(mockInvoke).toHaveBeenCalledWith('trust_sftp_host_key', {
            host: '192.168.20.193',
            port: 22,
            expectedFingerprint: 'SHA256:newkey'
        });
    });
});
