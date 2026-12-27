import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const {
    mockInvoke,
    mockListen,
    mockShowConfirm,
    mockShowError,
    mockShowSuccess,
    mockShowNotification,
} = vi.hoisted(() => ({
    mockInvoke: vi.fn(),
    mockListen: vi.fn(),
    mockShowConfirm: vi.fn().mockResolvedValue(true),
    mockShowError: vi.fn(),
    mockShowSuccess: vi.fn(),
    mockShowNotification: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (...args) => mockInvoke(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: (...args) => mockListen(...args),
}));

vi.mock('../src/utils/NotificationSystem', () => ({
    showConfirm: (...args) => mockShowConfirm(...args),
    showError: (...args) => mockShowError(...args),
    showSuccess: (...args) => mockShowSuccess(...args),
    showNotification: (...args) => mockShowNotification(...args),
}));

import I18nProvider, { useTranslation } from '../src/i18n/index.jsx';
import OperationsProvider, {
    SEQUENTIAL_QUEUE_STORAGE_KEY,
    useOperations,
} from '../src/providers/OperationsProvider.jsx';
import OperationsIndicator, {
    formatCompletedDuration,
} from '../src/components/common/OperationsIndicator.jsx';
import FileLockersModal from '../src/components/common/FileLockersModal.jsx';
import ContextMenuProvider, { ContextMenuContext, useContextMenu } from '../src/providers/ContextMenuProvider.jsx';
import FileSystemProvider, { FileSystemContext, useFileSystem } from '../src/providers/FileSystemProvider.jsx';
import HistoryProvider, { HistoryContext } from '../src/providers/HistoryProvider.jsx';
import SftpProvider from '../src/providers/SftpProvider.jsx';
import { SettingsContext } from '../src/providers/SettingsProvider.jsx';
import DualPane from '../src/components/explorer/DualPane.jsx';
import { registerConflictHandler } from '../src/utils/conflictResolver.js';

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('Block C (v0.3.0): Operation Controls, 1x Sequential Queue, Elapsed Duration, RDP Conflict Mode & File Lockers', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        localStorage.clear();
        sessionStorage.clear();
        registerConflictHandler(null);
        mockListen.mockResolvedValue(() => {});
        mockInvoke.mockImplementation(async (cmd) => {
            if (cmd === 'control_operation') return null;
            if (cmd === 'get_system_volumes_information_as_json') return '[]';
            if (cmd === 'get_initial_cli_path') return null;
            if (cmd === 'clipboard_sequence_number') return 1;
            if (cmd === 'clipboard_get_files') return null;
            if (cmd === 'open_directory') return JSON.stringify({ directories: [], files: [] });
            return null;
        });
    });

    afterEach(() => {
        registerConflictHandler(null);
        cleanup();
        vi.restoreAllMocks();
    });

    test('formatCompletedDuration formats sub-100ms, seconds, and minutes in English and Russian', () => {
        expect(formatCompletedDuration(1000, 1045, 'en')).toBe('< 0.1s');
        expect(formatCompletedDuration(1000, 1045, 'ru')).toBe('< 0.1 с');
        expect(formatCompletedDuration(1000, 2800, 'en')).toBe('1.8s');
        expect(formatCompletedDuration(1000, 2800, 'ru')).toBe('1.8 с');
        expect(formatCompletedDuration(0, 65_000, 'en')).toBe('1m 05s');
        expect(formatCompletedDuration(0, 65_000, 'ru')).toBe('1 м 05 с');
    });

    test('OperationsIndicator supports Pause, Resume, Cancel, and displays elapsed duration on finished cards', async () => {
        let opsApi;
        let langApi;

        function Harness() {
            opsApi = useOperations();
            langApi = useTranslation();
            return <OperationsIndicator />;
        }

        render(
            <I18nProvider>
                <OperationsProvider>
                    <Harness />
                </OperationsProvider>
            </I18nProvider>
        );

        let nowValue = 10_000;
        vi.spyOn(Date, 'now').mockImplementation(() => nowValue);

        let op1;
        let op2;
        act(() => {
            op1 = opsApi.startOperation({
                kind: 'copy',
                title: 'backup_cluster.tar.zst',
                subtitle: '→ D:\\Backups',
                bytesTotal: 1000,
                bytesDone: 400,
            });
            op2 = opsApi.startOperation({
                kind: 'archive',
                title: 'logs_bundle.7z',
                subtitle: '→ D:\\Logs',
                bytesTotal: 2000,
                bytesDone: 200,
            });
        });

        // Open operations popover
        const pill = screen.getByRole('button', { name: /Background operations/i });
        fireEvent.click(pill);

        expect(screen.getByText('backup_cluster.tar.zst')).toBeInTheDocument();
        expect(screen.getByText('logs_bundle.7z')).toBeInTheDocument();

        // Pause op1 -> invokes control_operation(pause) and renders Resume button
        const pauseButtons = screen.getAllByRole('button', { name: 'Pause' });
        await act(async () => {
            fireEvent.click(pauseButtons[0]);
        });
        expect(mockInvoke).toHaveBeenCalledWith('control_operation', {
            operationId: expect.any(String),
            action: 'pause',
        });

        const pausedId = mockInvoke.mock.calls.find(([c]) => c === 'control_operation')[1].operationId;
        const resumeBtn = screen.getByRole('button', { name: 'Resume' });
        expect(resumeBtn).toBeInTheDocument();
        expect(screen.getByText(/Paused/)).toBeInTheDocument();

        // Resume paused op -> invokes control_operation(resume)
        await act(async () => {
            fireEvent.click(resumeBtn);
        });
        expect(mockInvoke).toHaveBeenCalledWith('control_operation', {
            operationId: pausedId,
            action: 'resume',
        });
        expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument();

        // Cancel op2 -> invokes control_operation(cancel) and marks card Cancelled
        const otherId = pausedId === op1 ? op2 : op1;
        await act(async () => {
            await opsApi.cancelOperation(otherId);
        });
        expect(mockInvoke).toHaveBeenCalledWith('control_operation', {
            operationId: otherId,
            action: 'cancel',
        });
        expect(screen.getByText(/Cancelled/)).toBeInTheDocument();

        // Advance clock by 1800ms and finish remaining operation -> displays "1.8s" (and "1.8 с" in Russian)
        nowValue = 11_800;
        act(() => {
            opsApi.finishOperation(pausedId, 'done');
        });
        expect(screen.getByText('1.8s')).toBeInTheDocument();

        act(() => {
            langApi.setLanguage('ru');
        });
        expect(screen.getByText('1.8 с')).toBeInTheDocument();
    });

    test('1x Sequential Queue persists toggle state, serializes op2 behind op1, and cancels queued op3 before start', async () => {
        let opsApi;
        function QueueHarness() {
            opsApi = useOperations();
            return <OperationsIndicator />;
        }

        render(
            <I18nProvider>
                <OperationsProvider>
                    <QueueHarness />
                </OperationsProvider>
            </I18nProvider>
        );

        expect(opsApi.isSequentialQueue).toBe(false);

        // Start a seed completed op or toggle via UI once visible
        const d1 = createDeferred();
        const d2 = createDeferred();
        const executionOrder = [];

        // Enable 1x sequential queue via UI button after first op appears
        let id1;
        let id2;
        let id3;

        act(() => {
            id1 = opsApi.startOperation({ kind: 'copy', title: 'first_huge.iso' });
        });

        const pill = screen.getByRole('button', { name: /Background operations/i });
        fireEvent.click(pill);

        const queueToggle = screen.getByRole('button', { name: /Sequential queue/i });
        expect(queueToggle).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(queueToggle);
        expect(queueToggle).toHaveAttribute('aria-pressed', 'true');
        expect(localStorage.getItem(SEQUENTIAL_QUEUE_STORAGE_KEY)).toBe('true');

        let p1;
        let p2;
        let p3;
        const fn3 = vi.fn(async () => {
            executionOrder.push('op3-start');
        });

        await act(async () => {
            p1 = opsApi.runQueuedOrImmediate(id1, async () => {
                executionOrder.push('op1-start');
                await d1.promise;
                executionOrder.push('op1-end');
                opsApi.finishOperation(id1, 'done');
                return 'res1';
            });

            id2 = opsApi.startOperation({ kind: 'copy', title: 'second_waiting.iso' });
            p2 = opsApi.runQueuedOrImmediate(id2, async () => {
                executionOrder.push('op2-start');
                await d2.promise;
                executionOrder.push('op2-end');
                opsApi.finishOperation(id2, 'done');
                return 'res2';
            });

            id3 = opsApi.startOperation({ kind: 'copy', title: 'third_cancelled.iso' });
            p3 = opsApi.runQueuedOrImmediate(id3, fn3);
        });

        // Only op1 has started; op2 and op3 are strictly queued
        expect(executionOrder).toEqual(['op1-start']);
        expect(opsApi.operations.find((o) => o.id === id1)?.status).toBe('running');
        expect(opsApi.operations.find((o) => o.id === id2)?.status).toBe('queued');
        expect(opsApi.operations.find((o) => o.id === id3)?.status).toBe('queued');
        expect(screen.getAllByText('Queued').length).toBe(2);

        // Pausing op1 must NOT allow op2 to start early
        await act(async () => {
            await opsApi.pauseOperation(id1);
        });
        expect(executionOrder).toEqual(['op1-start']);
        expect(opsApi.operations.find((o) => o.id === id2)?.status).toBe('queued');

        // Cancel op3 while it is still queued -> rejects immediately without invoking backend control_operation or fn3
        mockInvoke.mockClear();
        let op3Error = null;
        p3.catch((err) => {
            op3Error = err;
        });
        await act(async () => {
            await opsApi.cancelOperation(id3);
        });
        expect(fn3).not.toHaveBeenCalled();
        expect(op3Error?.message).toMatch(/Operation cancelled/i);
        expect(opsApi.operations.find((o) => o.id === id3)?.status).toBe('cancelled');
        expect(mockInvoke).not.toHaveBeenCalledWith('control_operation', {
            operationId: id3,
            action: 'cancel',
        });

        // Resume and complete op1 -> op2 automatically starts after op1 finishes
        await act(async () => {
            await opsApi.resumeOperation(id1);
            d1.resolve();
            await p1;
        });

        await waitFor(() => {
            expect(executionOrder).toEqual(['op1-start', 'op1-end', 'op2-start']);
            expect(opsApi.operations.find((o) => o.id === id2)?.status).toBe('running');
        });

        // Complete op2
        await act(async () => {
            d2.resolve();
            await p2;
        });
        expect(executionOrder).toEqual(['op1-start', 'op1-end', 'op2-start', 'op2-end']);
        expect(opsApi.operations.find((o) => o.id === id2)?.status).toBe('done');
    });

    test('ContextMenuProvider detects virtual RDP clipboard filename collisions and forwards conflictMode', async () => {
        const destDir = 'C:\\Downloads';
        let cmApi;

        function ClipboardHarness() {
            cmApi = useContextMenu();
            return null;
        }

        const existingDirData = {
            directories: [],
            files: [{ name: 'dump.sql', path: 'C:\\Downloads\\dump.sql', size_in_bytes: 512 }],
        };

        mockInvoke.mockImplementation(async (cmd) => {
            if (cmd === 'clipboard_sequence_number') return 55;
            if (cmd === 'clipboard_get_files') {
                return {
                    paths: [],
                    virtual_names: ['dump.sql', 'fresh.sql'],
                    has_virtual_files: true,
                    cut: false,
                };
            }
            if (cmd === 'clipboard_paste_virtual_files') {
                return ['C:\\Downloads\\dump.sql', 'C:\\Downloads\\fresh.sql'];
            }
            return null;
        });

        render(
            <I18nProvider>
                <SettingsContext.Provider value={{ settings: { confirm_delete: false } }}>
                    <OperationsProvider>
                        <SftpProvider>
                            <HistoryContext.Provider value={{ currentPath: destDir }}>
                                <FileSystemContext.Provider
                                    value={{
                                        selectedItems: [],
                                        loadDirectory: vi.fn().mockResolvedValue(true),
                                        clearSelection: vi.fn(),
                                        moveToTrash: vi.fn(),
                                        currentDirData: existingDirData,
                                    }}
                                >
                                    <ContextMenuProvider>
                                        <ClipboardHarness />
                                    </ContextMenuProvider>
                                </FileSystemContext.Provider>
                            </HistoryContext.Provider>
                        </SftpProvider>
                    </OperationsProvider>
                </SettingsContext.Provider>
            </I18nProvider>
        );

        await waitFor(() => expect(cmApi).toBeDefined());

        // 1) Resolve collision with 'replace' -> conflictMode: 'overwrite'
        const conflictPromptSpy = vi.fn().mockResolvedValue({ action: 'replace' });
        registerConflictHandler(conflictPromptSpy);

        await act(async () => {
            await cmApi.pasteFromClipboard(destDir);
        });

        expect(conflictPromptSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                itemName: 'dump.sql',
                destPath: 'C:\\Downloads\\dump.sql',
            })
        );
        expect(mockInvoke).toHaveBeenCalledWith('clipboard_paste_virtual_files', {
            destinationDir: destDir,
            operationId: expect.any(String),
            conflictMode: 'overwrite',
        });

        // 2) Resolve collision with 'skip' on multi-file virtual paste -> conflictMode: 'skip'
        mockInvoke.mockClear();
        registerConflictHandler(vi.fn().mockResolvedValue({ action: 'skip' }));

        await act(async () => {
            await cmApi.pasteFromClipboard(destDir);
        });
        expect(mockInvoke).toHaveBeenCalledWith('clipboard_paste_virtual_files', {
            destinationDir: destDir,
            operationId: expect.any(String),
            conflictMode: 'skip',
        });
    });

    test('FileLockersModal displays locking processes, refreshes state, retries blocked action, and triggers on os error 32', async () => {
        let locked = true;
        mockInvoke.mockImplementation(async (cmd) => {
            if (cmd === 'get_file_lockers') {
                return locked
                    ? [
                        {
                            pid: 4242,
                            app_name: 'Microsoft Excel',
                            process_type: 'Application',
                            locked_paths: ['C:\\Reports\\Q4.xlsx'],
                        },
                    ]
                    : [];
            }
            if (cmd === 'get_system_volumes_information_as_json') return '[]';
            if (cmd === 'get_initial_cli_path') return null;
            if (cmd === 'open_directory') return JSON.stringify({ directories: [], files: [] });
            if (cmd === 'move_to_trash') {
                if (locked) {
                    throw new Error(
                        '{"code":500,"error_type":"InternalError","custom_message":"Failed to move file or directory to trash: The process cannot access the file because it is being used by another process. (os error 32)"}'
                    );
                }
                return null;
            }
            return null;
        });

        const onClose = vi.fn();
        const onRetry = vi.fn(async () => {
            locked = false;
            return true;
        });

        render(
            <I18nProvider>
                <FileLockersModal
                    isOpen={true}
                    onClose={onClose}
                    paths={['C:\\Reports\\Q4.xlsx']}
                    errorContext="The process cannot access the file because it is being used by another process (os error 32)"
                    onRetry={onRetry}
                />
            </I18nProvider>
        );

        await waitFor(() => {
            expect(screen.getByText('Microsoft Excel')).toBeInTheDocument();
        });
        expect(screen.getByText('PID 4242')).toBeInTheDocument();
        expect(screen.getByText('Application')).toBeInTheDocument();
        expect(screen.getAllByText('C:\\Reports\\Q4.xlsx').length).toBeGreaterThanOrEqual(2);

        // Simulate user closing Excel and clicking Refresh
        locked = false;
        fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
        await waitFor(() => {
            expect(screen.getByText(/No locking processes detected/i)).toBeInTheDocument();
        });

        // Clicking Retry Action calls onRetry and closes the modal
        fireEvent.click(screen.getByRole('button', { name: 'Retry Action' }));
        await waitFor(() => {
            expect(onRetry).toHaveBeenCalledTimes(1);
            expect(onClose).toHaveBeenCalledTimes(1);
        });

        cleanup();

        // Verify Windows context menu "Who locks this?" AND automatic os error 32 event dispatch
        locked = true;
        const openedLockEvents = [];
        const onLockEvent = (e) => openedLockEvents.push(e.detail);
        document.addEventListener('open-file-lockers-modal', onLockEvent);

        try {
            sessionStorage.setItem('fileExplorerHistory', JSON.stringify(['C:\\Reports']));
            sessionStorage.setItem('fileExplorerHistoryIndex', '0');

            let fsApi;
            let cmApi;
            function FsMenuProbe() {
                fsApi = useFileSystem();
                cmApi = useContextMenu();
                return null;
            }

            render(
                <I18nProvider>
                    <SettingsContext.Provider
                        value={{
                            settings: {
                                confirm_delete: false,
                                auto_refresh_dir: false,
                                show_hidden_files_and_folders: true,
                            },
                            updateSetting: vi.fn(),
                        }}
                    >
                        <OperationsProvider>
                            <SftpProvider>
                                <HistoryProvider>
                                    <FileSystemProvider>
                                        <ContextMenuProvider>
                                            <FsMenuProbe />
                                        </ContextMenuProvider>
                                    </FileSystemProvider>
                                </HistoryProvider>
                            </SftpProvider>
                        </OperationsProvider>
                    </SettingsContext.Provider>
                </I18nProvider>
            );

            await waitFor(() => expect(cmApi).toBeDefined());

            const targetFile = {
                name: 'Q4.xlsx',
                path: 'C:\\Reports\\Q4.xlsx',
                isDirectory: false,
            };
            await act(async () => {
                cmApi.openContextMenu(
                    { preventDefault: vi.fn(), clientX: 10, clientY: 10 },
                    targetFile,
                    [targetFile],
                    { panePath: 'C:\\Reports' }
                );
            });

            const lockMenuItem = cmApi.items.find((item) => item.id === 'file-lockers');
            expect(lockMenuItem).toBeDefined();
            expect(lockMenuItem.label).toBe('Who locks this?');

            act(() => {
                lockMenuItem.action();
            });
            expect(openedLockEvents).toHaveLength(1);
            expect(openedLockEvents[0].paths).toEqual(['C:\\Reports\\Q4.xlsx']);

            // Failed moveToTrash with os error 32 automatically dispatches open-file-lockers-modal with onRetry
            await act(async () => {
                const ok = await fsApi.moveToTrash('C:\\Reports\\Q4.xlsx', { skipReload: true });
                expect(ok).toBe(false);
            });
            expect(openedLockEvents).toHaveLength(2);
            expect(openedLockEvents[1].paths).toEqual(['C:\\Reports\\Q4.xlsx']);
            expect(openedLockEvents[1].errorContext).toMatch(/os error 32|being used by another process/i);
            expect(typeof openedLockEvents[1].onRetry).toBe('function');
        } finally {
            document.removeEventListener('open-file-lockers-modal', onLockEvent);
        }
    });

    test('ContextMenu Copy/Paste stays enabled while a pasteFromClipboard transfer is in flight and queues second paste in 1x mode', async () => {
        const destDir = 'C:\\Dest';
        const d1 = createDeferred();
        const d2 = createDeferred();
        let copyCalls = 0;

        mockInvoke.mockImplementation(async (cmd) => {
            if (cmd === 'clipboard_sequence_number') return 1;
            if (cmd === 'clipboard_get_files') return null;
            if (cmd === 'clipboard_set_files') return 1;
            if (cmd === 'open_directory') return JSON.stringify({ directories: [], files: [] });
            if (cmd === 'copy_file_or_dir') {
                copyCalls += 1;
                if (copyCalls === 1) {
                    await d1.promise;
                } else {
                    await d2.promise;
                }
                return 1024;
            }
            return null;
        });

        let cmApi;
        let opsApi;
        function Probe() {
            cmApi = useContextMenu();
            opsApi = useOperations();
            return null;
        }

        render(
            <I18nProvider>
                <SettingsContext.Provider value={{ settings: { confirm_delete: false } }}>
                    <OperationsProvider>
                        <SftpProvider>
                            <HistoryContext.Provider value={{ currentPath: destDir }}>
                                <FileSystemContext.Provider
                                    value={{
                                        selectedItems: [],
                                        loadDirectory: vi.fn().mockResolvedValue(true),
                                        clearSelection: vi.fn(),
                                        moveToTrash: vi.fn(),
                                        currentDirData: { directories: [], files: [] },
                                    }}
                                >
                                    <ContextMenuProvider>
                                        <Probe />
                                    </ContextMenuProvider>
                                </FileSystemContext.Provider>
                            </HistoryContext.Provider>
                        </SftpProvider>
                    </OperationsProvider>
                </SettingsContext.Provider>
            </I18nProvider>
        );

        await waitFor(() => expect(cmApi).toBeDefined());

        act(() => {
            opsApi.setIsSequentialQueue(true);
        });

        const fileA = { name: 'alpha.bin', path: 'C:\\Src\\alpha.bin', isDirectory: false };
        const fileB = { name: 'beta.bin', path: 'C:\\Src\\beta.bin', isDirectory: false };

        await act(async () => {
            await cmApi.copyToClipboard([fileA]);
        });

        // Start first paste (in-flight, awaiting d1)
        let paste1Promise;
        await act(async () => {
            paste1Promise = cmApi.pasteFromClipboard(destDir);
        });
        await waitFor(() => expect(copyCalls).toBe(1));
        expect(cmApi.isProcessing).toBe(false);

        // Open context menu while paste1 is still running: Copy and Paste MUST remain enabled!
        await act(async () => {
            cmApi.openContextMenu(
                { preventDefault: vi.fn(), clientX: 15, clientY: 15 },
                fileB,
                [fileB],
                { panePath: destDir }
            );
        });
        const copyMenuItem = cmApi.items.find((item) => item.id === 'copy');
        expect(copyMenuItem).toBeDefined();
        expect(copyMenuItem.disabled).toBe(false);

        await act(async () => {
            cmApi.openContextMenu(
                { preventDefault: vi.fn(), clientX: 15, clientY: 15 },
                null,
                [],
                { panePath: destDir }
            );
        });
        const pasteMenuItem = cmApi.items.find((item) => item.id === 'paste');
        expect(pasteMenuItem).toBeDefined();
        expect(pasteMenuItem.disabled).toBe(false);

        // Copy fileB and trigger a second paste into the 1x sequential queue while paste1 is still running
        await act(async () => {
            await cmApi.copyToClipboard([fileB]);
        });
        let paste2Promise;
        await act(async () => {
            paste2Promise = cmApi.pasteFromClipboard(destDir);
        });

        expect(copyCalls).toBe(1);
        expect(opsApi.operations.some((o) => o.title === 'beta.bin' && o.status === 'queued')).toBe(true);

        await act(async () => {
            d1.resolve();
            await paste1Promise;
        });
        await waitFor(() => expect(copyCalls).toBe(2));

        await act(async () => {
            d2.resolve();
            await paste2Promise;
        });
        expect(opsApi.operations.every((o) => o.status === 'done')).toBe(true);
    });

    test('DualPane cross-drive Move suppresses error toast and preserves source file when cancelled mid-copy', async () => {
        localStorage.setItem('explr_dual_pane_left', 'C:\\SrcDrive');
        localStorage.setItem('explr_dual_pane_right', 'D:\\DstDrive');

        const leftListing = {
            directories: [],
            files: [
                {
                    name: 'big_archive.tar.zst',
                    path: 'C:\\SrcDrive\\big_archive.tar.zst',
                    size_in_bytes: 1048576,
                    last_modified: '2026-06-15 12:00:00',
                },
            ],
        };

        mockInvoke.mockImplementation(async (cmd) => {
            if (cmd === 'open_directory') {
                return JSON.stringify({ directories: [], files: [] });
            }
            if (cmd === 'get_directory_child_counts') return {};
            if (cmd === 'rename') {
                throw new Error('Cross-device move not permitted (EXDEV)');
            }
            if (cmd === 'copy_file_or_dir') {
                throw new Error('Operation cancelled');
            }
            return null;
        });

        let opsApi;
        function OpsProbe() {
            opsApi = useOperations();
            return null;
        }

        render(
            <I18nProvider>
                <SettingsContext.Provider value={{ settings: { show_hidden_files_and_folders: true } }}>
                    <HistoryContext.Provider value={{ currentPath: 'C:\\SrcDrive', navigateTo: vi.fn() }}>
                        <OperationsProvider>
                            <SftpProvider>
                                <FileSystemContext.Provider
                                    value={{
                                        volumes: [],
                                        openFile: vi.fn(),
                                        loadDirectory: vi.fn(async (_path, opts) => {
                                            opts?.onCommit?.(leftListing);
                                            return true;
                                        }),
                                        currentDirData: leftListing,
                                        getLoadedDirectoryPath: () => 'C:\\SrcDrive',
                                        getDirectoryRequestId: () => 1,
                                    }}
                                >
                                    <ContextMenuContext.Provider
                                        value={{
                                            openContextMenu: vi.fn(),
                                            clipboard: { items: [], operation: null },
                                        }}
                                    >
                                        <OpsProbe />
                                        <DualPane viewMode="details" />
                                    </ContextMenuContext.Provider>
                                </FileSystemContext.Provider>
                            </SftpProvider>
                        </OperationsProvider>
                    </HistoryContext.Provider>
                </SettingsContext.Provider>
            </I18nProvider>
        );

        const row = await screen.findByText('big_archive.tar.zst');
        fireEvent.click(row);

        mockShowError.mockClear();
        await act(async () => {
            fireEvent.keyDown(window, { key: 'F6', shiftKey: true });
        });

        await waitFor(() => {
            expect(opsApi.operations.some((op) => op.kind === 'move' && op.status === 'cancelled')).toBe(true);
        });
        expect(mockShowError).not.toHaveBeenCalled();
        expect(mockInvoke).not.toHaveBeenCalledWith('move_to_trash', expect.anything());
    });
});
