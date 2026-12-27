import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const mockInvoke = vi.fn();
const mockListen = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (...args) => mockInvoke(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: (...args) => mockListen(...args),
}));

import I18nProvider from '../src/i18n/index.jsx';
import HistoryProvider, { useHistory } from '../src/providers/HistoryProvider.jsx';
import FileSystemProvider, { useFileSystem } from '../src/providers/FileSystemProvider.jsx';
import ContextMenuProvider, { useContextMenu } from '../src/providers/ContextMenuProvider.jsx';
import { SettingsContext } from '../src/providers/SettingsProvider.jsx';
import SftpProvider from '../src/providers/SftpProvider.jsx';
import OperationsProvider, { useOperations } from '../src/providers/OperationsProvider.jsx';
import FileList from '../src/components/explorer/FileList.jsx';
import DualPane from '../src/components/explorer/DualPane.jsx';
import PathBreadcrumb from '../src/components/explorer/PathBreadcrumb.jsx';
import NavigationButtons from '../src/components/explorer/NavigationButtons.jsx';
import TextEditorModal from '../src/components/editor/TextEditorModal.jsx';
import {
    isArchivePath,
    parseArchivePath,
    buildArchivePath,
    getArchiveParentPath,
    isBrowsableArchiveFile,
} from '../src/utils/archivePaths.js';
import { getFileType } from '../src/utils/formatters.ts';
import { getFileIconType } from '../src/utils/icons.js';

const defaultSettingsValue = {
    settings: {
        show_hidden_files_and_folders: true,
        auto_refresh_dir: false,
        confirm_delete: false,
        show_file_extensions: true,
        double_click: 'SelectFilesAndFolders',
        sort_by: 'Name',
        sort_direction: 'Ascending',
        default_folder_path_on_opening: '',
    },
    updateSetting: vi.fn(),
};

const renderWithProviders = (ui, { settingsOverride = {} } = {}) => {
    const settingsVal = {
        ...defaultSettingsValue,
        settings: { ...defaultSettingsValue.settings, ...settingsOverride },
    };

    return render(
        <I18nProvider>
            <SettingsContext.Provider value={settingsVal}>
                <OperationsProvider>
                    <SftpProvider>
                        <HistoryProvider>
                            <FileSystemProvider>
                                <ContextMenuProvider>{ui}</ContextMenuProvider>
                            </FileSystemProvider>
                        </HistoryProvider>
                    </SftpProvider>
                </OperationsProvider>
            </SettingsContext.Provider>
        </I18nProvider>
    );
};

describe('Block B (v0.3.0): Archives as Virtual Folders, Breadcrumbs, F3 Streaming Viewer & Selective Extraction', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        sessionStorage.clear();
        localStorage.clear();
        mockListen.mockResolvedValue(() => {});
        mockInvoke.mockImplementation(async (cmd) => {
            if (cmd === 'get_system_volumes_information_as_json') return '[]';
            if (cmd === 'get_initial_cli_path') return null;
            if (cmd === 'clipboard_sequence_number') return 1;
            if (cmd === 'clipboard_get_files') return { paths: [], cut: false, has_virtual_files: false };
            if (cmd === 'open_directory') return JSON.stringify({ directories: [], files: [] });
            return undefined;
        });
    });

    afterEach(() => {
        cleanup();
    });

    test('archivePaths.js, formatters.ts, and icons.js handle multi-format archive URIs and parent traversal', () => {
        expect(isArchivePath('archive:C:\\Exports\\export.tar.gz::/')).toBe(true);
        expect(isArchivePath('archive:C:\\Exports\\export.tar.gz::/logs/pg')).toBe(true);
        expect(isArchivePath('C:\\Exports\\export.tar.gz')).toBe(false);
        expect(isArchivePath('sftp:prod:/var/log')).toBe(false);

        expect(parseArchivePath('archive:C:\\Exports\\export.tar.gz::/')).toEqual({
            archivePath: 'C:\\Exports\\export.tar.gz',
            innerPath: '',
        });
        expect(parseArchivePath('archive:C:\\Exports\\export.tar.gz::/logs/pg/postgresql.log')).toEqual({
            archivePath: 'C:\\Exports\\export.tar.gz',
            innerPath: 'logs/pg/postgresql.log',
        });

        expect(buildArchivePath('C:\\Exports\\export.tar.gz', '')).toBe(
            'archive:C:\\Exports\\export.tar.gz::/'
        );
        expect(buildArchivePath('C:\\Exports\\export.tar.gz', '/logs\\pg/')).toBe(
            'archive:C:\\Exports\\export.tar.gz::/logs/pg'
        );

        expect(getArchiveParentPath('archive:C:\\Exports\\export.tar.gz::/logs/pg')).toBe(
            'archive:C:\\Exports\\export.tar.gz::/logs'
        );
        expect(getArchiveParentPath('archive:C:\\Exports\\export.tar.gz::/logs')).toBe(
            'archive:C:\\Exports\\export.tar.gz::/'
        );
        expect(getArchiveParentPath('archive:C:\\Exports\\export.tar.gz::/')).toBe('C:\\Exports');
        expect(getArchiveParentPath('archive:/tmp/backups/dump.7z::/')).toBe('/tmp/backups');

        for (const name of [
            'a.zip',
            'b.tar',
            'c.tar.gz',
            'd.tgz',
            'e.tar.zst',
            'f.tzst',
            'g.7z',
            'h.sql.gz',
            'i.log.zst',
        ]) {
            expect(isBrowsableArchiveFile(name)).toBe(true);
            expect(getFileIconType(name)).toBe('archive');
        }
        expect(isBrowsableArchiveFile('notes.txt')).toBe(false);
        expect(isBrowsableArchiveFile('.gitignore')).toBe(false);

        expect(getFileType('export.tar.gz')).toContain('Archive');
        expect(getFileType('export.tar.zst')).toContain('Archive');
        expect(getFileType('cluster.7z')).toBe('7-Zip Archive');
        expect(getFileType('stream.zst')).toBe('Zstandard Archive');
    });

    test('double-clicking a .tar.gz enters virtual folder, renders breadcrumbs, and exits ::/ via Up button', async () => {
        const hostFolder = 'C:\\Exports';
        const archiveFile = 'C:\\Exports\\export.tar.gz';

        sessionStorage.setItem('fileExplorerHistory', JSON.stringify([hostFolder]));
        sessionStorage.setItem('fileExplorerHistoryIndex', '0');

        mockInvoke.mockImplementation(async (cmd, args) => {
            if (cmd === 'get_system_volumes_information_as_json') return '[]';
            if (cmd === 'get_initial_cli_path') return null;
            if (cmd === 'open_directory' && args?.path === hostFolder) {
                return JSON.stringify({
                    directories: [],
                    files: [
                        {
                            name: 'export.tar.gz',
                            path: archiveFile,
                            size_in_bytes: 4096,
                            last_modified: '2026-06-15 12:00:00',
                        },
                    ],
                });
            }
            if (cmd === 'list_archive_directory' && args?.archivePath === archiveFile) {
                if (!args.innerPath) {
                    return JSON.stringify({
                        directories: [
                            {
                                name: 'logs',
                                path: `archive:${archiveFile}::/logs`,
                                sub_file_count: 0,
                                sub_dir_count: 1,
                                last_modified: '2026-06-15 12:00:00',
                            },
                        ],
                        files: [
                            {
                                name: 'manifest.json',
                                path: `archive:${archiveFile}::/manifest.json`,
                                size_in_bytes: 128,
                                last_modified: '2026-06-15 12:00:00',
                            },
                        ],
                    });
                }
                if (args.innerPath === 'logs') {
                    return JSON.stringify({
                        directories: [],
                        files: [
                            {
                                name: 'postgresql.log',
                                path: `archive:${archiveFile}::/logs/postgresql.log`,
                                size_in_bytes: 65536,
                                last_modified: '2026-06-15 12:00:00',
                            },
                        ],
                    });
                }
            }
            return undefined;
        });

        function ExplorerHarness() {
            const fs = useFileSystem();
            const { currentPath } = useHistory();
            return (
                <div>
                    <span data-testid="current-path">{currentPath}</span>
                    <NavigationButtons />
                    <PathBreadcrumb isVisible={true} />
                    <FileList data={fs.currentDirData} isLoading={fs.isLoading} viewMode="details" />
                </div>
            );
        }

        renderWithProviders(<ExplorerHarness />);

        await waitFor(() => {
            expect(screen.getByText('export.tar.gz')).toBeInTheDocument();
        });

        // Clear calls before double-clicking archive to assert no watch_directory / get_directory_child_counts on archive:
        mockInvoke.mockClear();

        const tarGzRow = screen.getByText('export.tar.gz').closest('.file-item');
        await act(async () => {
            fireEvent.doubleClick(tarGzRow);
        });

        await waitFor(() => {
            expect(screen.getByTestId('current-path')).toHaveTextContent(`archive:${archiveFile}::/`);
            expect(screen.getByText('manifest.json')).toBeInTheDocument();
        });

        expect(mockInvoke).toHaveBeenCalledWith('list_archive_directory', {
            archivePath: archiveFile,
            innerPath: '',
        });
        expect(
            mockInvoke.mock.calls.some(([c, p]) => c === 'watch_directory' && String(p?.path).startsWith('archive:'))
        ).toBe(false);
        expect(mockInvoke.mock.calls.some(([c]) => c === 'get_directory_child_counts')).toBe(false);

        // Navigate into nested `logs` folder inside the archive
        const logsRow = screen.getByText('logs').closest('.file-item');
        await act(async () => {
            fireEvent.doubleClick(logsRow);
        });

        await waitFor(() => {
            expect(screen.getByTestId('current-path')).toHaveTextContent(`archive:${archiveFile}::/logs`);
            expect(screen.getByText('postgresql.log')).toBeInTheDocument();
        });

        // Verify breadcrumb shows host segments + archive badge `📦 export.tar.gz` + inner `logs`
        const archiveBadgeBtn = screen.getByRole('button', { name: '📦 export.tar.gz' });
        expect(archiveBadgeBtn).toHaveClass('archive-badge');
        expect(screen.getByRole('button', { name: 'Exports' })).toBeInTheDocument();

        // Click archive badge in breadcrumb to return to archive root `::/`
        await act(async () => {
            fireEvent.click(archiveBadgeBtn);
        });
        await waitFor(() => {
            expect(screen.getByTestId('current-path')).toHaveTextContent(`archive:${archiveFile}::/`);
        });

        // Click Up button from `archive:<file>::/` to exit cleanly back to `C:\Exports`
        const upBtn = screen.getByRole('button', { name: /Up one level/i });
        expect(upBtn).not.toBeDisabled();
        await act(async () => {
            fireEvent.click(upBtn);
        });
        await waitFor(() => {
            expect(screen.getByTestId('current-path')).toHaveTextContent(hostFolder);
            expect(screen.getByText('export.tar.gz')).toBeInTheDocument();
        });
    });

    test('F3 / double-click on an archive entry opens TextEditorModal in read-only streaming mode with chunk navigation', async () => {
        const archiveFile = 'C:\\Exports\\logs.7z';
        const entryVirtualPath = `archive:${archiveFile}::/cluster/postgresql.log`;

        mockInvoke.mockImplementation(async (cmd, args) => {
            if (cmd === 'get_system_volumes_information_as_json') return '[]';
            if (cmd === 'get_initial_cli_path') return null;
            if (cmd === 'open_directory') return JSON.stringify({ directories: [], files: [] });
            if (cmd === 'read_archive_text_window') {
                const off = args?.offset || 0;
                return {
                    text: off === 0 ? 'CHUNK-0: FATAL connection limit exceeded' : 'CHUNK-1: recovery complete',
                    total_bytes: 524288,
                    offset: off,
                    bytes_read: 262144,
                    is_large_readonly: true,
                    encoding: 'UTF-8',
                };
            }
            return undefined;
        });

        function ViewerHarness() {
            const [editorItem, setEditorItem] = React.useState(null);
            React.useEffect(() => {
                const onOpen = (e) => setEditorItem(e.detail?.item || null);
                document.addEventListener('open-text-editor', onOpen);
                return () => document.removeEventListener('open-text-editor', onOpen);
            }, []);

            const data = {
                directories: [],
                files: [
                    {
                        name: 'postgresql.log',
                        path: entryVirtualPath,
                        size_in_bytes: 524288,
                        last_modified: '2026-06-15 12:00:00',
                    },
                ],
            };

            return (
                <div>
                    <FileList data={data} isLoading={false} viewMode="details" targetDirectory={`archive:${archiveFile}::/cluster`} />
                    <TextEditorModal
                        isOpen={Boolean(editorItem)}
                        item={editorItem}
                        onClose={() => setEditorItem(null)}
                    />
                </div>
            );
        }

        renderWithProviders(<ViewerHarness />);

        const fileRow = screen.getByText('postgresql.log').closest('.file-item');
        await act(async () => {
            fireEvent.doubleClick(fileRow);
        });

        await waitFor(() => {
            expect(screen.getByRole('dialog', { name: 'postgresql.log' })).toBeInTheDocument();
        });

        expect(mockInvoke).toHaveBeenCalledWith('read_archive_text_window', {
            archivePath: archiveFile,
            entryPath: 'cluster/postgresql.log',
            offset: 0,
            maxBytes: 262144,
        });

        const textarea = document.querySelector('.text-editor-textarea');
        expect(textarea).toHaveAttribute('readonly');
        expect(textarea.value).toContain('CHUNK-0: FATAL connection limit exceeded');
        expect(screen.queryByRole('button', { name: /^Save$/i })).not.toBeInTheDocument();

        // Advance to next streaming window chunk
        const nextBtn = screen.getByRole('button', { name: /Next/i });
        expect(nextBtn).not.toBeDisabled();
        await act(async () => {
            fireEvent.click(nextBtn);
        });

        await waitFor(() => {
            const nextTextarea = document.querySelector('.text-editor-textarea');
            expect(nextTextarea).not.toBeNull();
            expect(nextTextarea.value).toContain('CHUNK-1: recovery complete');
        });
        expect(mockInvoke).toHaveBeenCalledWith('read_archive_text_window', {
            archivePath: archiveFile,
            entryPath: 'cluster/postgresql.log',
            offset: 262144,
            maxBytes: 262144,
        });
    });

    test('DualPane F5 selectively extracts selected archive entries to opposite local pane and disables Shift+F6 Move', async () => {
        const archiveFile = 'C:\\Backups\\bundle.tar.zst';
        const leftArchiveDir = `archive:${archiveFile}::/logs`;
        const rightLocalDir = 'D:\\Extracted';

        localStorage.setItem('explr_dual_pane_left', leftArchiveDir);
        localStorage.setItem('explr_dual_pane_right', rightLocalDir);

        let extractedDone = false;
        mockInvoke.mockImplementation(async (cmd, args) => {
            if (cmd === 'get_system_volumes_information_as_json') return '[]';
            if (cmd === 'get_initial_cli_path') return null;
            if (cmd === 'list_archive_directory' && args?.archivePath === archiveFile && args?.innerPath === 'logs') {
                return JSON.stringify({
                    directories: [
                        {
                            name: 'pg',
                            path: `archive:${archiveFile}::/logs/pg`,
                            sub_file_count: 2,
                            sub_dir_count: 0,
                            last_modified: '2026-06-15 12:00:00',
                        },
                    ],
                    files: [
                        {
                            name: 'audit.log',
                            path: `archive:${archiveFile}::/logs/audit.log`,
                            size_in_bytes: 2048,
                            last_modified: '2026-06-15 12:00:00',
                        },
                    ],
                });
            }
            if (cmd === 'open_directory' && args?.path === rightLocalDir) {
                return JSON.stringify({
                    directories: [],
                    files: extractedDone
                        ? [
                            {
                                name: 'audit.log',
                                path: `${rightLocalDir}\\audit.log`,
                                size_in_bytes: 2048,
                                last_modified: '2026-06-15 12:05:00',
                            },
                        ]
                        : [],
                });
            }
            if (cmd === 'extract_archive_entries') {
                extractedDone = true;
                return 2048;
            }
            return undefined;
        });

        let opsSnapshot = [];
        function OpsObserver() {
            const { operations } = useOperations();
            opsSnapshot = operations;
            return null;
        }

        renderWithProviders(
            <>
                <OpsObserver />
                <DualPane viewMode="details" />
            </>
        );

        await waitFor(() => {
            expect(screen.getByText('audit.log')).toBeInTheDocument();
        });

        // Move button must be disabled when an archive pane is active/present
        const moveBtn = screen.getByRole('button', { name: /Move to Opposite Pane/i });
        expect(moveBtn).toBeDisabled();

        // Select `audit.log` in left archive pane and press F5
        const auditRow = screen.getByText('audit.log').closest('.file-item');
        fireEvent.click(auditRow);

        await act(async () => {
            fireEvent.keyDown(window, { key: 'F5' });
        });

        await waitFor(() => {
            expect(mockInvoke).toHaveBeenCalledWith(
                'extract_archive_entries',
                expect.objectContaining({
                    archivePath: archiveFile,
                    entryPaths: ['logs/audit.log'],
                    destinationDir: rightLocalDir,
                    overwrite: false,
                })
            );
        });

        expect(opsSnapshot.some((op) => op.kind === 'archive' && op.status === 'done')).toBe(true);
        await waitFor(() => {
            expect(screen.getAllByText('audit.log').length).toBe(2);
        });
    });

    test('ContextMenuProvider exposes Open Archive / Extract Here on local archives, and read-only Copy + Paste extraction inside archive:', async () => {
        const localFolder = 'C:\\Downloads';
        const archiveFile = 'C:\\Downloads\\release.tar.zst';
        const pasteDest = 'C:\\Workspace';

        sessionStorage.setItem('fileExplorerHistory', JSON.stringify([localFolder]));
        sessionStorage.setItem('fileExplorerHistoryIndex', '0');

        mockInvoke.mockImplementation(async (cmd, args) => {
            if (cmd === 'get_system_volumes_information_as_json') return '[]';
            if (cmd === 'get_initial_cli_path') return null;
            if (cmd === 'clipboard_sequence_number') return 7;
            if (cmd === 'clipboard_get_files') return { paths: [], cut: false, has_virtual_files: false };
            if (cmd === 'open_directory') {
                return JSON.stringify({ directories: [], files: [] });
            }
            if (cmd === 'extract_archive_entries') {
                return 1024;
            }
            return undefined;
        });

        let cmApi;
        function ContextHarness() {
            cmApi = useContextMenu();
            return <div data-testid="cm-count">{cmApi.items.length}</div>;
        }

        renderWithProviders(<ContextHarness />);

        await waitFor(() => {
            expect(cmApi).toBeDefined();
        });

        // 1) Context menu on local .tar.zst file includes "Open Archive" and "Extract Here"
        const localArchiveItem = {
            name: 'release.tar.zst',
            path: archiveFile,
            isDirectory: false,
            size_in_bytes: 8192,
        };
        await act(async () => {
            cmApi.openContextMenu(
                { preventDefault: vi.fn(), clientX: 20, clientY: 20 },
                localArchiveItem,
                [localArchiveItem],
                { panePath: localFolder }
            );
        });

        const localLabels = cmApi.items.filter((i) => i.label).map((i) => i.label);
        expect(localLabels).toContain('Open Archive');
        expect(localLabels).toContain('Extract Here');

        const extractHereItem = cmApi.items.find((i) => i.id === 'extract');
        await act(async () => {
            await extractHereItem.action();
        });

        expect(mockInvoke).toHaveBeenCalledWith(
            'extract_archive_entries',
            expect.objectContaining({
                archivePath: archiveFile,
                destinationDir: localFolder,
                overwrite: false,
            })
        );

        // 2) Context menu inside archive: hides mutating items and supports Copy -> Paste selective extraction
        const innerArchiveItem = {
            name: 'schema.sql',
            path: `archive:${archiveFile}::/db/schema.sql`,
            isDirectory: false,
            size_in_bytes: 1024,
        };
        await act(async () => {
            cmApi.openContextMenu(
                { preventDefault: vi.fn(), clientX: 30, clientY: 30 },
                innerArchiveItem,
                [innerArchiveItem],
                { panePath: `archive:${archiveFile}::/db` }
            );
        });

        const archiveLabels = cmApi.items.filter((i) => i.label).map((i) => i.label);
        expect(archiveLabels).toContain('View Text (F3)');
        expect(archiveLabels).toContain('Copy');
        expect(archiveLabels).toContain('Extract to Parent Folder');
        expect(archiveLabels).not.toContain('Delete');
        expect(archiveLabels).not.toContain('Rename');
        expect(archiveLabels).not.toContain('Cut');

        mockInvoke.mockClear();
        await act(async () => {
            await cmApi.copyToClipboard([innerArchiveItem]);
        });
        // Virtual archive paths must NOT be passed to Win32 CF_HDROP clipboard_set_files
        expect(mockInvoke.mock.calls.some(([c]) => c === 'clipboard_set_files')).toBe(false);

        await act(async () => {
            await cmApi.pasteFromClipboard(pasteDest);
        });

        expect(mockInvoke).toHaveBeenCalledWith(
            'extract_archive_entries',
            expect.objectContaining({
                archivePath: archiveFile,
                entryPaths: ['db/schema.sql'],
                destinationDir: pasteDest,
                overwrite: false,
            })
        );
    });

    test('FileList and FileItem extract dropped archive: entries onto local targets and reject drops onto archive: folders', async () => {
        const archiveFile = 'C:\\Backups\\logs.tar.gz';
        const localDir = 'D:\\Target';
        const localSubfolder = 'D:\\Target\\Sub';

        mockInvoke.mockImplementation(async (cmd) => {
            if (cmd === 'get_system_volumes_information_as_json') return '[]';
            if (cmd === 'get_initial_cli_path') return null;
            if (cmd === 'open_directory') return JSON.stringify({ directories: [], files: [] });
            if (cmd === 'extract_archive_entries') return 512;
            return undefined;
        });

        let opsSnapshot = [];
        function OpsProbe() {
            const { operations } = useOperations();
            opsSnapshot = operations;
            return null;
        }

        const localData = {
            directories: [
                {
                    name: 'Sub',
                    path: localSubfolder,
                    sub_file_count: 0,
                    sub_dir_count: 0,
                    last_modified: '2026-06-15 12:00:00',
                },
            ],
            files: [],
        };

        const archiveData = {
            directories: [
                {
                    name: 'pg',
                    path: `archive:${archiveFile}::/pg`,
                    sub_file_count: 1,
                    sub_dir_count: 0,
                    last_modified: '2026-06-15 12:00:00',
                },
            ],
            files: [],
        };

        renderWithProviders(
            <div>
                <OpsProbe />
                <div data-testid="local-pane">
                    <FileList data={localData} isLoading={false} viewMode="details" targetDirectory={localDir} />
                </div>
                <div data-testid="archive-pane">
                    <FileList
                        data={archiveData}
                        isLoading={false}
                        viewMode="details"
                        targetDirectory={`archive:${archiveFile}::/`}
                    />
                </div>
            </div>
        );

        const archiveDragPayload = JSON.stringify({
            name: 'query.sql',
            path: `archive:${archiveFile}::/pg/query.sql`,
            isDirectory: false,
        });
        const makeDropTransfer = (json) => ({
            dropEffect: 'copy',
            files: [],
            getData: (type) => (type === 'application/json' ? json : ''),
        });

        mockInvoke.mockClear();

        // 1) Dropping an archive: entry onto local FileList container extracts into localDir
        const localContainer = screen.getByTestId('local-pane').querySelector('.file-list-container');
        await act(async () => {
            fireEvent.drop(localContainer, {
                dataTransfer: makeDropTransfer(archiveDragPayload),
            });
        });

        expect(mockInvoke).toHaveBeenCalledWith(
            'extract_archive_entries',
            expect.objectContaining({
                archivePath: archiveFile,
                entryPaths: ['pg/query.sql'],
                destinationDir: localDir,
                overwrite: false,
            })
        );
        expect(mockInvoke.mock.calls.some(([c]) => c === 'copy_file_or_dir')).toBe(false);
        expect(opsSnapshot.some((op) => op.kind === 'archive' && op.status === 'done')).toBe(true);

        mockInvoke.mockClear();

        // 2) Dropping an archive: entry onto local directory FileItem ("Sub") extracts into localSubfolder
        const subFolderRow = screen.getByText('Sub').closest('.file-item');
        await act(async () => {
            fireEvent.drop(subFolderRow, {
                dataTransfer: makeDropTransfer(archiveDragPayload),
            });
        });

        expect(mockInvoke).toHaveBeenCalledWith(
            'extract_archive_entries',
            expect.objectContaining({
                archivePath: archiveFile,
                entryPaths: ['pg/query.sql'],
                destinationDir: localSubfolder,
                overwrite: false,
            })
        );
        expect(mockInvoke.mock.calls.some(([c]) => c === 'copy_file_or_dir')).toBe(false);

        mockInvoke.mockClear();

        // 3) DragOver & Drop onto virtual archive folder FileItem ("pg") or archive FileList container are rejected cleanly
        const localSourcePayload = JSON.stringify({
            name: 'readme.txt',
            path: 'C:\\Local\\readme.txt',
            isDirectory: false,
        });
        const virtualFolderRow = screen.getByText('pg').closest('.file-item');
        const archiveContainer = screen.getByTestId('archive-pane').querySelector('.file-list-container');

        fireEvent.dragOver(virtualFolderRow, {
            dataTransfer: makeDropTransfer(localSourcePayload),
        });
        expect(virtualFolderRow).not.toHaveClass('drag-over');

        await act(async () => {
            fireEvent.drop(virtualFolderRow, {
                dataTransfer: makeDropTransfer(localSourcePayload),
            });
            fireEvent.drop(archiveContainer, {
                dataTransfer: makeDropTransfer(localSourcePayload),
            });
        });

        expect(mockInvoke.mock.calls.some(([c]) => c === 'copy_file_or_dir')).toBe(false);
        expect(mockInvoke.mock.calls.some(([c]) => c === 'extract_archive_entries')).toBe(false);
    });
});
