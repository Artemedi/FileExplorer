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
    mockShowInfo,
    mockShowPasswordPrompt,
} = vi.hoisted(() => ({
    mockInvoke: vi.fn(),
    mockListen: vi.fn(),
    mockShowConfirm: vi.fn(),
    mockShowError: vi.fn(),
    mockShowSuccess: vi.fn(),
    mockShowInfo: vi.fn(),
    mockShowPasswordPrompt: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
    invoke: mockInvoke,
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: mockListen,
}));

vi.mock('../src/utils/NotificationSystem', () => ({
    showConfirm: mockShowConfirm,
    showError: mockShowError,
    showSuccess: mockShowSuccess,
    showInfo: mockShowInfo,
    showPasswordPrompt: mockShowPasswordPrompt,
}));

import I18nProvider from '../src/i18n';
import OperationsProvider, { useOperations } from '../src/providers/OperationsProvider';
import OperationsIndicator from '../src/components/common/OperationsIndicator';
import FileItem from '../src/components/explorer/FileItem';
import SftpProvider from '../src/providers/SftpProvider';
import DualPane from '../src/components/explorer/DualPane';
import { FileSystemContext } from '../src/providers/FileSystemProvider';
import { HistoryContext } from '../src/providers/HistoryProvider';
import { SettingsContext } from '../src/providers/SettingsProvider';
import { ContextMenuContext } from '../src/providers/ContextMenuProvider';

describe('OperationsIndicator, FileItem SFTP display, and DualPane SFTP delete', () => {
    let eventHandlers;

    beforeEach(() => {
        localStorage.clear();
        eventHandlers = new Map();
        mockInvoke.mockReset();
        mockShowConfirm.mockReset();
        mockShowError.mockReset();
        mockShowSuccess.mockReset();
        mockShowInfo.mockReset();
        mockShowPasswordPrompt.mockReset();
        mockListen.mockReset();
        mockListen.mockImplementation(async (eventName, cb) => {
            eventHandlers.set(eventName, cb);
            return () => {
                eventHandlers.delete(eventName);
            };
        });
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    test('OperationsProvider and OperationsIndicator handle 12 concurrent operations, progress events, and clearCompleted', async () => {
        let opsApi;
        function Harness() {
            opsApi = useOperations();
            return <OperationsIndicator />;
        }

        render(
            <I18nProvider>
                <OperationsProvider>
                    <Harness />
                </OperationsProvider>
            </I18nProvider>
        );

        await waitFor(() => {
            expect(mockListen).toHaveBeenCalledWith('operation-progress', expect.any(Function));
        });

        // Empty state: indicator is hidden
        expect(screen.queryByRole('button')).not.toBeInTheDocument();

        const ids = [];
        act(() => {
            for (let i = 1; i <= 12; i++) {
                ids.push(
                    opsApi.startOperation({
                        kind: i % 2 === 0 ? 'download' : 'copy',
                        title: `task_${i}.tar.gz`,
                        subtitle: '/remote/ExportTwink',
                        bytesTotal: 1000,
                    })
                );
            }
        });

        // Collapsed pill shows 12 active
        const pill = screen.getByRole('button', { name: /operations|операции/i });
        expect(pill).toHaveTextContent('12 • 0%');

        // Emit progress event for the first operation
        act(() => {
            const cb = eventHandlers.get('operation-progress');
            cb({
                payload: {
                    operation_id: ids[0],
                    bytes_done: 500,
                    bytes_total: 1000,
                    items_done: 0,
                    items_total: 1,
                    current_item: 'part_1.bin',
                },
            });
        });

        // Expand popover and verify all 12 tasks are listed
        fireEvent.click(pill);
        const region = screen.getByRole('region');
        expect(region).toBeInTheDocument();
        for (let i = 1; i <= 12; i++) {
            expect(screen.getByText(`task_${i}.tar.gz`)).toBeInTheDocument();
        }
        expect(screen.getByText('50%')).toBeInTheDocument();

        // Complete one task and clear completed
        act(() => {
            opsApi.finishOperation(ids[0], 'done');
        });
        const clearBtn = screen.getByRole('button', { name: /clear completed|очистить/i });
        fireEvent.click(clearBtn);
        expect(screen.queryByText('task_1.tar.gz')).not.toBeInTheDocument();
        expect(screen.getByText('task_2.tar.gz')).toBeInTheDocument();
    });

    test('FileItem renders — for SFTP folder with null counts and sums counts for local folder', () => {
        const ctxSettings = { settings: { show_file_extensions: true } };
        const ctxMenu = { clipboard: { items: [], operation: null } };
        const ctxFs = { loadDirectory: vi.fn() };
        const ctxHistory = { currentPath: 'sftp:SevasMain:/home' };

        const { rerender } = render(
            <SettingsContext.Provider value={ctxSettings}>
                <ContextMenuContext.Provider value={ctxMenu}>
                    <FileSystemContext.Provider value={ctxFs}>
                        <HistoryContext.Provider value={ctxHistory}>
                            <FileItem
                                viewMode="details"
                                item={{
                                    name: 'export_20261214_0',
                                    path: 'sftp:SevasMain:/home/export_20261214_0',
                                    isDirectory: true,
                                    sub_file_count: null,
                                    sub_dir_count: null,
                                }}
                            />
                        </HistoryContext.Provider>
                    </FileSystemContext.Provider>
                </ContextMenuContext.Provider>
            </SettingsContext.Provider>
        );

        expect(screen.getByText('—')).toBeInTheDocument();
        expect(screen.queryByText('0 items')).not.toBeInTheDocument();

        rerender(
            <SettingsContext.Provider value={ctxSettings}>
                <ContextMenuContext.Provider value={ctxMenu}>
                    <FileSystemContext.Provider value={ctxFs}>
                        <HistoryContext.Provider value={ctxHistory}>
                            <FileItem
                                viewMode="details"
                                item={{
                                    name: 'LocalFolder',
                                    path: 'E:\\LocalFolder',
                                    isDirectory: true,
                                    sub_file_count: 3,
                                    sub_dir_count: 2,
                                }}
                            />
                        </HistoryContext.Provider>
                    </FileSystemContext.Provider>
                </ContextMenuContext.Provider>
            </SettingsContext.Provider>
        );

        expect(screen.getByText('5 items')).toBeInTheDocument();
    });

    test('DualPane Delete on SFTP folder calls delete_directory_sftp instead of move_to_trash', async () => {
        localStorage.setItem(
            'fileExplorerSftpConnections',
            JSON.stringify([
                { name: 'SevasMain', host: '10.0.0.10', port: 22, username: 'admin' },
            ])
        );
        localStorage.setItem('explr_dual_pane_left', 'sftp:SevasMain:/home/ExportTwink');
        localStorage.setItem('explr_dual_pane_right', 'E:\\Trouble');

        mockShowConfirm.mockResolvedValue(true);
        mockInvoke.mockImplementation(async (cmd) => {
            if (cmd === 'load_dir') {
                return JSON.stringify({
                    sftp_directory: '/home/ExportTwink',
                    directories: ['/home/ExportTwink/export_20261214_0'],
                    files: [],
                    directory_entries: [
                        { path: '/home/ExportTwink/export_20261214_0', size_in_bytes: 0, is_symlink: false },
                    ],
                    file_entries: [],
                });
            }
            if (cmd === 'open_directory') {
                return JSON.stringify({ directories: [], files: [] });
            }
            if (cmd === 'delete_directory_sftp') {
                return 'Directory deleted';
            }
            return null;
        });

        const sftpDirData = {
            directory: 'sftp:SevasMain:/home/ExportTwink',
            directories: [
                {
                    name: 'export_20261214_0',
                    path: 'sftp:SevasMain:/home/ExportTwink/export_20261214_0',
                    isDirectory: true,
                    sub_file_count: null,
                    sub_dir_count: null,
                },
            ],
            files: [],
        };

        render(
            <I18nProvider>
                <SettingsContext.Provider value={{ settings: { show_hidden_files_and_folders: true } }}>
                    <HistoryContext.Provider value={{ currentPath: 'sftp:SevasMain:/home/ExportTwink', navigateTo: vi.fn() }}>
                        <OperationsProvider>
                            <SftpProvider>
                                <FileSystemContext.Provider
                                    value={{
                                        volumes: [],
                                        openFile: vi.fn(),
                                        loadDirectory: vi.fn(async (_path, opts) => {
                                            opts?.onCommit?.(sftpDirData);
                                            return true;
                                        }),
                                        currentDirData: sftpDirData,
                                        getLoadedDirectoryPath: () => 'sftp:SevasMain:/home/ExportTwink',
                                        getDirectoryRequestId: () => 1,
                                    }}
                                >
                                    <ContextMenuContext.Provider
                                        value={{
                                            openContextMenu: vi.fn(),
                                            clipboard: { items: [], operation: null },
                                        }}
                                    >
                                        <DualPane viewMode="details" />
                                    </ContextMenuContext.Provider>
                                </FileSystemContext.Provider>
                            </SftpProvider>
                        </OperationsProvider>
                    </HistoryContext.Provider>
                </SettingsContext.Provider>
            </I18nProvider>
        );

        const folderRow = await screen.findByText('export_20261214_0');
        fireEvent.click(folderRow);
        fireEvent.keyDown(window, { key: 'Delete' });

        await waitFor(() => {
            expect(mockInvoke).toHaveBeenCalledWith(
                'delete_directory_sftp',
                expect.objectContaining({
                    host: '10.0.0.10',
                    directoryPath: '/home/ExportTwink/export_20261214_0',
                })
            );
        });

        expect(mockInvoke).not.toHaveBeenCalledWith('move_to_trash', expect.anything());
    });
});
