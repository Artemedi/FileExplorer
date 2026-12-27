import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const {
    mockInvoke,
    mockListen,
    mockShowConfirm,
    mockShowError,
    mockShowSuccess,
    mockShowNotification,
    mockShowInfo,
} = vi.hoisted(() => ({
    mockInvoke: vi.fn(),
    mockListen: vi.fn(),
    mockShowConfirm: vi.fn().mockResolvedValue(true),
    mockShowError: vi.fn(),
    mockShowSuccess: vi.fn(),
    mockShowNotification: vi.fn(),
    mockShowInfo: vi.fn(),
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
    showInfo: (...args) => mockShowInfo(...args),
    showWarning: vi.fn(),
}));

import I18nProvider, { useTranslation } from '../src/i18n/index.jsx';
import ThemeProvider from '../src/providers/ThemeProvider.jsx';
import { SettingsContext } from '../src/providers/SettingsProvider.jsx';
import AppStateProvider from '../src/providers/AppStateProvider.jsx';
import HistoryProvider, { useHistory } from '../src/providers/HistoryProvider.jsx';
import OperationsProvider from '../src/providers/OperationsProvider.jsx';
import SftpProvider from '../src/providers/SftpProvider.jsx';
import UndoProvider, { useUndo } from '../src/providers/UndoProvider.jsx';
import FileSystemProvider, { useFileSystem } from '../src/providers/FileSystemProvider.jsx';
import ContextMenuProvider, { useContextMenu } from '../src/providers/ContextMenuProvider.jsx';
import FileList from '../src/components/explorer/FileList.jsx';
import PathBreadcrumb from '../src/components/explorer/PathBreadcrumb.jsx';
import DualPane from '../src/components/explorer/DualPane.jsx';
import BulkRenameModal from '../src/components/common/BulkRenameModal.jsx';
import MainLayout from '../src/layouts/MainLayout.jsx';
import { registerConflictHandler } from '../src/utils/conflictResolver.js';
import {
    matchesFilterPattern,
    isWildcardAddressPattern,
} from '../src/utils/wildcardFilter.js';
import {
    computeBulkRenamePreview,
    splitNameAndExtension,
} from '../src/utils/bulkRenameEngine.js';

const defaultSettings = {
    theme: 'dark',
    default_view: 'details',
    show_details_panel: false,
    show_hidden_files_and_folders: true,
    auto_refresh_dir: false,
    confirm_delete: false,
    show_file_extensions: true,
    double_click: 'SelectFilesAndFolders',
    sort_by: 'Name',
    sort_direction: 'Ascending',
    default_folder_path_on_opening: '',
    search_engine_enabled: false,
    terminal_height: 240,
};

function renderWithBlockDProviders(ui, { settingsOverride = {}, withUndo = true } = {}) {
    const settingsVal = {
        settings: { ...defaultSettings, ...settingsOverride },
        updateSetting: vi.fn().mockResolvedValue(undefined),
        isLoading: false,
        resetSettings: vi.fn(),
    };

    const fsTree = (
        <FileSystemProvider>
            <ContextMenuProvider>{ui}</ContextMenuProvider>
        </FileSystemProvider>
    );

    return render(
        <I18nProvider>
            <SettingsContext.Provider value={settingsVal}>
                <ThemeProvider>
                    <AppStateProvider>
                        <HistoryProvider>
                            <OperationsProvider>
                                <SftpProvider>
                                    {withUndo ? <UndoProvider>{fsTree}</UndoProvider> : fsTree}
                                </SftpProvider>
                            </OperationsProvider>
                        </HistoryProvider>
                    </AppStateProvider>
                </ThemeProvider>
            </SettingsContext.Provider>
        </I18nProvider>
    );
}

describe('Block D (v0.3.0): Inline Wildcard Filter Strip, Bulk Rename Modal, Global Ctrl+Z Undo & Batch Trash', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        localStorage.clear();
        sessionStorage.clear();
        mockListen.mockResolvedValue(() => {});
        mockShowConfirm.mockResolvedValue(true);
        mockInvoke.mockImplementation(async (cmd) => {
            if (cmd === 'get_system_volumes_information_as_json') {
                return JSON.stringify([{ volume_name: 'OS', mount_point: 'C:\\' }]);
            }
            if (cmd === 'get_initial_cli_path') return null;
            if (cmd === 'clipboard_sequence_number') return 1;
            if (cmd === 'clipboard_get_files') {
                return { paths: [], cut: false, has_virtual_files: false };
            }
            if (cmd === 'clipboard_set_files') return 2;
            if (cmd === 'open_directory') {
                return JSON.stringify({ directories: [], files: [] });
            }
            if (cmd === 'get_directory_child_counts') return {};
            if (cmd === 'watch_directory' || cmd === 'unwatch_directory') return null;
            if (cmd === 'set_search_current_directory') return null;
            return null;
        });
    });

    afterEach(() => {
        registerConflictHandler(null);
        cleanup();
    });

    test('wildcardFilter matches globs (*.sql, *2026*, ?, multi-pattern) and classifies PathBreadcrumb patterns', () => {
        expect(matchesFilterPattern('dump_2026-12.sql', '*.sql')).toBe(true);
        expect(matchesFilterPattern('QUERY.SQL', '*.sql')).toBe(true);
        expect(matchesFilterPattern('dump.sql.bak', '*.sql')).toBe(false);
        expect(matchesFilterPattern('backup_2026-12-01.tar.gz', '*2026*')).toBe(true);
        expect(matchesFilterPattern('part_a.log', 'part_?.log')).toBe(true);
        expect(matchesFilterPattern('part_12.log', 'part_?.log')).toBe(false);
        expect(matchesFilterPattern('server.log', '*.sql, *.log')).toBe(true);
        expect(matchesFilterPattern('archive.tar.gz', '*.sql; *.tar.gz')).toBe(true);
        expect(matchesFilterPattern('Manifest_Prod.json', 'manifest')).toBe(true);

        expect(isWildcardAddressPattern('*.sql')).toBe(true);
        expect(isWildcardAddressPattern('*2026-12*')).toBe(true);
        expect(isWildcardAddressPattern('*.tar.gz, *.sql')).toBe(true);
        expect(isWildcardAddressPattern('C:\\Exports\\*.sql')).toBe(false);
        expect(isWildcardAddressPattern('/var/log/*.log')).toBe(false);
        expect(isWildcardAddressPattern('C:\\Exports')).toBe(false);
    });

    test('Inline FileList Filter Strip opens on Ctrl+Shift+F, filters *.sql / *2026*, clears on Escape, and routes *pattern from PathBreadcrumb', async () => {
        const folderPath = 'C:\\Exports';
        const sampleListing = {
            directories: [
                {
                    name: 'logs_2026_12',
                    path: 'C:\\Exports\\logs_2026_12',
                    sub_file_count: 4,
                    sub_dir_count: 0,
                    last_modified: '2026-12-20 10:00:00',
                },
            ],
            files: [
                {
                    name: 'schema_2026.sql',
                    path: 'C:\\Exports\\schema_2026.sql',
                    size_in_bytes: 2048,
                    last_modified: '2026-12-20 10:01:00',
                },
                {
                    name: 'seed_data.sql',
                    path: 'C:\\Exports\\seed_data.sql',
                    size_in_bytes: 4096,
                    last_modified: '2026-11-10 09:00:00',
                },
                {
                    name: 'bundle_2026.tar.gz',
                    path: 'C:\\Exports\\bundle_2026.tar.gz',
                    size_in_bytes: 8192,
                    last_modified: '2026-12-21 14:00:00',
                },
                {
                    name: 'readme.txt',
                    path: 'C:\\Exports\\readme.txt',
                    size_in_bytes: 512,
                    last_modified: '2025-05-01 08:00:00',
                },
            ],
        };

        sessionStorage.setItem('fileExplorerHistory', JSON.stringify([folderPath]));
        sessionStorage.setItem('fileExplorerHistoryIndex', '0');

        mockInvoke.mockImplementation(async (cmd, args) => {
            if (cmd === 'get_system_volumes_information_as_json') return '[]';
            if (cmd === 'get_initial_cli_path') return null;
            if (cmd === 'open_directory') {
                if (args?.path === folderPath) {
                    return JSON.stringify(sampleListing);
                }
                if (args?.path === 'C:\\NextDir') {
                    return JSON.stringify({
                        directories: [],
                        files: [
                            {
                                name: 'other.txt',
                                path: 'C:\\NextDir\\other.txt',
                                size_in_bytes: 64,
                                last_modified: '2026-12-22 12:00:00',
                            },
                        ],
                    });
                }
            }
            if (cmd === 'get_directory_child_counts') return {};
            return null;
        });

        let fsApi;
        function ExplorerFilterHarness() {
            fsApi = useFileSystem();
            const { currentPath } = useHistory();
            return (
                <div>
                    <span data-testid="active-dir">{currentPath}</span>
                    <PathBreadcrumb isVisible={true} />
                    <FileList data={fsApi.currentDirData} isLoading={fsApi.isLoading} viewMode="details" />
                </div>
            );
        }

        renderWithBlockDProviders(<ExplorerFilterHarness />);

        await waitFor(() => {
            expect(screen.getByText('schema_2026.sql')).toBeInTheDocument();
            expect(screen.getByText('readme.txt')).toBeInTheDocument();
        });

        // Filter Strip is hidden by default
        expect(screen.queryByTestId('file-filter-strip')).not.toBeInTheDocument();
        expect(screen.getAllByRole('option')).toHaveLength(5);

        // Press Ctrl+Shift+F -> opens Filter Strip and focuses its input
        fireEvent.keyDown(window, { key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true });

        const filterInput = screen.getByTestId('file-filter-input');
        expect(screen.getByTestId('file-filter-strip')).toBeInTheDocument();
        expect(document.activeElement).toBe(filterInput);
        expect(screen.getByTestId('file-filter-count')).toHaveTextContent('5 / 5');

        // Filter by *.sql -> matches 2 / 5
        fireEvent.change(filterInput, { target: { value: '*.sql' } });
        expect(screen.getByTestId('file-filter-count')).toHaveTextContent('2 / 5');
        expect(screen.getAllByRole('option')).toHaveLength(2);
        expect(screen.getByText('schema_2026.sql')).toBeInTheDocument();
        expect(screen.getByText('seed_data.sql')).toBeInTheDocument();
        expect(screen.queryByText('readme.txt')).not.toBeInTheDocument();

        // Filter by *2026* -> matches logs_2026_12, schema_2026.sql, bundle_2026.tar.gz (3 / 5)
        fireEvent.change(filterInput, { target: { value: '*2026*' } });
        expect(screen.getByTestId('file-filter-count')).toHaveTextContent('3 / 5');
        expect(screen.getAllByRole('option')).toHaveLength(3);
        expect(screen.getByText('logs_2026_12')).toBeInTheDocument();
        expect(screen.getByText('bundle_2026.tar.gz')).toBeInTheDocument();

        // Escape clears and closes the Filter Strip, restoring all 5 items
        fireEvent.keyDown(filterInput, { key: 'Escape' });
        expect(screen.queryByTestId('file-filter-strip')).not.toBeInTheDocument();
        expect(screen.getAllByRole('option')).toHaveLength(5);

        // Enter *.tar.gz into PathBreadcrumb address input -> routes to active pane Filter Strip without open_directory('*.tar.gz')
        mockInvoke.mockClear();
        const breadcrumbBox = document.querySelector('.path-breadcrumb');
        fireEvent.click(breadcrumbBox);

        const pathInput = screen.getByLabelText('Path input');
        fireEvent.change(pathInput, { target: { value: '*.tar.gz' } });
        fireEvent.keyDown(pathInput, { key: 'Enter' });

        expect(
            mockInvoke.mock.calls.some(([c, p]) => c === 'open_directory' && p?.path === '*.tar.gz')
        ).toBe(false);
        expect(screen.getByTestId('active-dir')).toHaveTextContent(folderPath);
        expect(screen.getByTestId('file-filter-strip')).toBeInTheDocument();
        expect(screen.getByTestId('file-filter-input')).toHaveValue('*.tar.gz');
        expect(screen.getByTestId('file-filter-count')).toHaveTextContent('1 / 5');
        expect(screen.getByText('bundle_2026.tar.gz')).toBeInTheDocument();
        expect(screen.queryByText('readme.txt')).not.toBeInTheDocument();

        // Navigating to a new directory resets the unpinned Filter Strip automatically
        await act(async () => {
            await fsApi.loadDirectory('C:\\NextDir');
        });
        await waitFor(() => {
            expect(screen.getByText('other.txt')).toBeInTheDocument();
        });
        expect(screen.queryByTestId('file-filter-strip')).not.toBeInTheDocument();
    });

    test('DualPane keeps inline Filter Strip state independent per pane', async () => {
        localStorage.setItem('explr_dual_pane_left', 'C:\\LeftDir');
        localStorage.setItem('explr_dual_pane_right', 'D:\\RightDir');

        const makePaneListing = (base) => ({
            directories: [],
            files: [
                { name: 'alpha.sql', path: `${base}\\alpha.sql`, size_in_bytes: 100 },
                { name: 'notes.txt', path: `${base}\\notes.txt`, size_in_bytes: 200 },
            ],
        });

        sessionStorage.setItem('fileExplorerHistory', JSON.stringify(['C:\\LeftDir']));
        sessionStorage.setItem('fileExplorerHistoryIndex', '0');

        mockInvoke.mockImplementation(async (cmd, args) => {
            if (cmd === 'get_system_volumes_information_as_json') return '[]';
            if (cmd === 'get_initial_cli_path') return null;
            if (cmd === 'open_directory') {
                return JSON.stringify(makePaneListing(args?.path || 'C:\\LeftDir'));
            }
            if (cmd === 'get_directory_child_counts') return {};
            return null;
        });

        renderWithBlockDProviders(<DualPane viewMode="details" />);

        const panels = await waitFor(() => {
            const found = document.querySelectorAll('.dual-pane-panel');
            expect(found).toHaveLength(2);
            expect(within(found[0]).getAllByRole('option')).toHaveLength(2);
            expect(within(found[1]).getAllByRole('option')).toHaveLength(2);
            return found;
        });

        // Activate right pane and open Filter Strip via Ctrl+Shift+F
        await act(async () => {
            fireEvent.click(panels[1]);
        });
        expect(panels[1]).toHaveClass('active');

        fireEvent.keyDown(window, { key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true });

        expect(within(panels[0]).queryByTestId('file-filter-strip')).not.toBeInTheDocument();
        const rightFilterInput = within(panels[1]).getByTestId('file-filter-input');
        fireEvent.change(rightFilterInput, { target: { value: '*.sql' } });

        expect(within(panels[0]).getAllByRole('option')).toHaveLength(2);
        expect(within(panels[1]).getAllByRole('option')).toHaveLength(1);
        expect(within(panels[1]).getByTestId('file-filter-count')).toHaveTextContent('1 / 2');
    });

    test('BulkRenameModal engine & UI: regex + numbering + space-before-ext trim + compound ext + collision guard', () => {
        expect(splitNameAndExtension('backup_2026.tar.gz', false)).toEqual({
            stem: 'backup_2026',
            ext: '.tar.gz',
        });
        expect(splitNameAndExtension('.gitignore', false)).toEqual({
            stem: '.gitignore',
            ext: '',
        });

        const selected = [
            { name: 'DRAFT 10 .sql', path: 'C:\\Reports\\DRAFT 10 .sql', isDirectory: false },
            { name: 'DRAFT 20 .sql', path: 'C:\\Reports\\DRAFT 20 .sql', isDirectory: false },
        ];
        const directoryData = {
            directories: [],
            files: [
                ...selected,
                { name: 'existing_bystander.sql', path: 'C:\\Reports\\existing_bystander.sql' },
            ],
        };

        // Combined rules: regex remove trailing digits + lowercase + prefix "q4_" + counter suffix pad=2 + trim space before .sql
        const combined = computeBulkRenamePreview(
            selected,
            {
                find: '\\s+\\d+',
                replace: '',
                useRegex: true,
                prefix: 'q4_',
                counterEnabled: true,
                counterStart: 1,
                counterStep: 1,
                counterPad: 2,
                counterPosition: 'suffix',
                counterSeparator: '_',
                caseMode: 'lower',
                trimSpaceBeforeExt: true,
            },
            { directoryData, caseInsensitive: true }
        );

        expect(combined.canApply).toBe(true);
        expect(combined.collisionCount).toBe(0);
        expect(combined.rows.map((r) => r.newName)).toEqual([
            'q4_draft_01.sql',
            'q4_draft_02.sql',
        ]);

        // Render BulkRenameModal UI and verify collision guards disable Apply
        render(
            <I18nProvider>
                <UndoProvider>
                    <BulkRenameModal
                        isOpen={true}
                        onClose={vi.fn()}
                        items={selected}
                        directoryData={directoryData}
                        directoryPath="C:\\Reports"
                    />
                </UndoProvider>
            </I18nProvider>
        );

        // Default trimSpaceBeforeExt is ON, so "DRAFT 10 .sql" -> "DRAFT 10.sql" immediately!
        const previewRows = screen.getAllByTestId('bulk-rename-preview-row');
        expect(previewRows).toHaveLength(2);
        expect(previewRows[0]).toHaveTextContent('DRAFT 10 .sql');
        expect(previewRows[0]).toHaveTextContent('DRAFT 10.sql');

        const applyBtn = screen.getByRole('button', { name: /Rename \(2\)/i });
        expect(applyBtn).not.toBeDisabled();

        // Force duplicate target names via regex replacing whole stem with "same" (numbering disabled)
        fireEvent.click(screen.getByLabelText('Regex'));
        fireEvent.change(screen.getByLabelText('Find'), { target: { value: '^.*$' } });
        fireEvent.change(screen.getByLabelText('Replace'), { target: { value: 'same' } });

        expect(screen.getByText(/name conflict\(s\) detected/i)).toBeInTheDocument();
        expect(screen.getAllByText('Duplicate')).toHaveLength(2);
        expect(screen.getByRole('button', { name: /Rename \(2\)/i })).toBeDisabled();

        // Enable numbering -> resolves duplicate into same_01.sql, same_02.sql -> Apply re-enables!
        fireEvent.click(screen.getByRole('checkbox', { name: /Enable/i }));
        expect(screen.queryByText('Duplicate')).not.toBeInTheDocument();
        expect(previewRows[0]).toHaveTextContent('same_01.sql');
        expect(previewRows[1]).toHaveTextContent('same_02.sql');
        expect(screen.getByRole('button', { name: /Rename \(2\)/i })).not.toBeDisabled();

        // Clash with unselected bystander "existing_bystander.sql" disables Apply
        fireEvent.click(screen.getByRole('checkbox', { name: /Enable/i })); // turn off numbering
        fireEvent.change(screen.getByLabelText('Find'), { target: { value: 'DRAFT 10' } });
        fireEvent.change(screen.getByLabelText('Replace'), { target: { value: 'existing_bystander' } });
        expect(screen.getByText('Exists')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Rename \(2\)/i })).toBeDisabled();
    });

    test('MainLayout F2 with 2+ items applies bulk_rename_items, single Ctrl+Z reverts the entire batch, and Ctrl+Z is ignored inside <input>', async () => {
        const dirPath = 'C:\\BatchDir';
        let currentFiles = [
            {
                name: 'report 1 .sql',
                path: 'C:\\BatchDir\\report 1 .sql',
                size_in_bytes: 120,
                last_modified: '2026-12-25 10:00:00',
            },
            {
                name: 'report 2 .sql',
                path: 'C:\\BatchDir\\report 2 .sql',
                size_in_bytes: 240,
                last_modified: '2026-12-25 10:05:00',
            },
            {
                name: 'keep.txt',
                path: 'C:\\BatchDir\\keep.txt',
                size_in_bytes: 50,
                last_modified: '2026-12-25 09:00:00',
            },
        ];

        sessionStorage.setItem('fileExplorerHistory', JSON.stringify([dirPath]));
        sessionStorage.setItem('fileExplorerHistoryIndex', '0');

        mockInvoke.mockImplementation(async (cmd, args) => {
            if (cmd === 'get_system_volumes_information_as_json') {
                return JSON.stringify([{ volume_name: 'OS', mount_point: 'C:\\' }]);
            }
            if (cmd === 'get_initial_cli_path') return null;
            if (cmd === 'clipboard_sequence_number') return 1;
            if (cmd === 'clipboard_get_files') {
                return { paths: [], cut: false, has_virtual_files: false };
            }
            if (cmd === 'open_directory' && args?.path === dirPath) {
                return JSON.stringify({
                    directories: [],
                    files: currentFiles,
                });
            }
            if (cmd === 'bulk_rename_items') {
                const pairs = args?.renames || [];
                const mapByOld = new Map(pairs.map((p) => [p.old_path, p.new_path]));
                currentFiles = currentFiles.map((f) => {
                    const nextPath = mapByOld.get(f.path);
                    if (!nextPath) return f;
                    return {
                        ...f,
                        path: nextPath,
                        name: nextPath.split('\\').pop(),
                    };
                });
                return pairs;
            }
            if (cmd === 'get_directory_child_counts') return {};
            if (cmd === 'watch_directory' || cmd === 'unwatch_directory') return null;
            if (cmd === 'set_search_current_directory') return null;
            return null;
        });

        renderWithBlockDProviders(
            <>
                <input data-testid="external-text-input" defaultValue="typing here" />
                <MainLayout />
            </>
        );

        await waitFor(() => {
            expect(screen.getByText('report 1 .sql')).toBeInTheDocument();
            expect(screen.getByText('report 2 .sql')).toBeInTheDocument();
        });

        // Select 2 items with click + Ctrl+Click
        const row1 = screen.getByText('report 1 .sql').closest('.file-item');
        const row2 = screen.getByText('report 2 .sql').closest('.file-item');
        fireEvent.click(row1);
        fireEvent.click(row2, { ctrlKey: true });

        // Press F2 with 2 items selected -> opens BulkRenameModal
        fireEvent.keyDown(document, { key: 'F2' });

        const dialog = await screen.findByRole('dialog', { name: /Bulk Rename \(2 items\)/i });
        expect(dialog).toBeInTheDocument();

        // Configure prefix "clean_" + numbering + regex removing " \d+"
        fireEvent.click(within(dialog).getByLabelText('Regex'));
        fireEvent.change(within(dialog).getByLabelText('Find'), { target: { value: '\\s+\\d+' } });
        fireEvent.change(within(dialog).getByLabelText('Prefix'), { target: { value: 'clean_' } });
        fireEvent.click(within(dialog).getByRole('checkbox', { name: /Enable/i }));

        // Verify live preview rows show clean_report_01.sql and clean_report_02.sql
        const modalRows = within(dialog).getAllByTestId('bulk-rename-preview-row');
        expect(modalRows[0]).toHaveTextContent('clean_report_01.sql');
        expect(modalRows[1]).toHaveTextContent('clean_report_02.sql');

        // Submit Bulk Rename
        await act(async () => {
            fireEvent.click(within(dialog).getByRole('button', { name: /Rename \(2\)/i }));
        });

        expect(mockInvoke).toHaveBeenCalledWith('bulk_rename_items', {
            renames: [
                {
                    old_path: 'C:\\BatchDir\\report 1 .sql',
                    new_path: 'C:\\BatchDir\\clean_report_01.sql',
                },
                {
                    old_path: 'C:\\BatchDir\\report 2 .sql',
                    new_path: 'C:\\BatchDir\\clean_report_02.sql',
                },
            ],
        });

        await waitFor(() => {
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
            const listbox = screen.getByRole('listbox');
            expect(within(listbox).getByText('clean_report_01.sql')).toBeInTheDocument();
            expect(within(listbox).getByText('clean_report_02.sql')).toBeInTheDocument();
        });

        // Focus an <input> element and press Ctrl+Z -> MUST BE IGNORED (no undo invoked!)
        mockInvoke.mockClear();
        const textInput = screen.getByTestId('external-text-input');
        textInput.focus();
        expect(document.activeElement).toBe(textInput);

        await act(async () => {
            fireEvent.keyDown(textInput, { key: 'z', code: 'KeyZ', ctrlKey: true });
        });
        expect(mockInvoke).not.toHaveBeenCalledWith('bulk_rename_items', expect.anything());
        expect(within(screen.getByRole('listbox')).getByText('clean_report_01.sql')).toBeInTheDocument();

        // Blur the <input> and press Ctrl+Z on document -> reverts the entire batch in ONE atomic call!
        textInput.blur();
        mockShowSuccess.mockClear();

        await act(async () => {
            fireEvent.keyDown(document, { key: 'z', code: 'KeyZ', ctrlKey: true });
        });

        await waitFor(() => {
            expect(mockInvoke).toHaveBeenCalledWith('bulk_rename_items', {
                renames: [
                    {
                        old_path: 'C:\\BatchDir\\clean_report_01.sql',
                        new_path: 'C:\\BatchDir\\report 1 .sql',
                    },
                    {
                        old_path: 'C:\\BatchDir\\clean_report_02.sql',
                        new_path: 'C:\\BatchDir\\report 2 .sql',
                    },
                ],
            });
        });

        expect(mockShowSuccess).toHaveBeenCalledWith('Undid bulk rename (2 items)');
        await waitFor(() => {
            const listbox = screen.getByRole('listbox');
            expect(within(listbox).getByText('report 1 .sql')).toBeInTheDocument();
            expect(within(listbox).getByText('report 2 .sql')).toBeInTheDocument();
        });
    });

    test('ContextMenu exposes Bulk Rename... (EN/RU), Undo (Ctrl+Z) in empty space, batch move_items_to_trash for 2+ items, and safe no-op useUndo()', async () => {
        // 1) Safe no-op default when useUndo() is rendered outside UndoProvider
        let fallbackUndo;
        function StandaloneUndoConsumer() {
            fallbackUndo = useUndo();
            return <span>{String(fallbackUndo.canUndo)}</span>;
        }
        const { unmount: unmountStandalone } = render(<StandaloneUndoConsumer />);
        expect(fallbackUndo.canUndo).toBe(false);
        await expect(fallbackUndo.performUndo()).resolves.toBe(false);
        unmountStandalone();

        // 2) Full ContextMenu + Undo + Batch Trash verification
        sessionStorage.setItem('fileExplorerHistory', JSON.stringify(['C:\\Work']));
        sessionStorage.setItem('fileExplorerHistoryIndex', '0');

        let cmApi;
        let undoApi;
        let i18nApi;
        function Probe() {
            cmApi = useContextMenu();
            undoApi = useUndo();
            i18nApi = useTranslation();
            return null;
        }

        renderWithBlockDProviders(<Probe />);
        await waitFor(() => expect(cmApi).toBeDefined());

        const f1 = { name: 'a.sql', path: 'C:\\Work\\a.sql', isDirectory: false };
        const f2 = { name: 'b.sql', path: 'C:\\Work\\b.sql', isDirectory: false };

        // Multi-select context menu shows "Bulk Rename..." in English and "Массовое переименование..." in Russian
        await act(async () => {
            cmApi.openContextMenu(
                { preventDefault: vi.fn(), clientX: 10, clientY: 10 },
                f1,
                [f1, f2],
                { panePath: 'C:\\Work' }
            );
        });
        expect(cmApi.items.find((i) => i.id === 'bulk-rename')?.label).toBe('Bulk Rename...');

        act(() => {
            i18nApi.setLanguage('ru');
        });
        await act(async () => {
            cmApi.openContextMenu(
                { preventDefault: vi.fn(), clientX: 10, clientY: 10 },
                f1,
                [f1, f2],
                { panePath: 'C:\\Work' }
            );
        });
        expect(cmApi.items.find((i) => i.id === 'bulk-rename')?.label).toBe(
            'Массовое переименование...'
        );
        act(() => {
            i18nApi.setLanguage('en');
        });

        // Multi-item delete calls batch move_items_to_trash once; single-item delete calls move_to_trash
        mockInvoke.mockClear();
        await act(async () => {
            await cmApi.deleteItems([f1, f2]);
        });
        expect(mockInvoke).toHaveBeenCalledWith('move_items_to_trash', {
            paths: ['C:\\Work\\a.sql', 'C:\\Work\\b.sql'],
        });
        expect(mockInvoke).not.toHaveBeenCalledWith('move_to_trash', expect.anything());

        mockInvoke.mockClear();
        await act(async () => {
            await cmApi.deleteItems([f1]);
        });
        expect(mockInvoke).toHaveBeenCalledWith('move_to_trash', {
            path: 'C:\\Work\\a.sql',
        });

        // Push a copy action -> empty-area context menu exposes "Undo (Ctrl+Z)" and reverses copies via move_items_to_trash
        act(() => {
            undoApi.pushUndo({
                type: 'copy',
                createdPaths: ['C:\\Work\\copy1.sql', 'C:\\Work\\copy2.sql'],
            });
        });
        expect(undoApi.canUndo).toBe(true);

        await act(async () => {
            cmApi.openContextMenu(
                { preventDefault: vi.fn(), clientX: 12, clientY: 12 },
                null,
                [],
                { panePath: 'C:\\Work' }
            );
        });
        const undoMenuItem = cmApi.items.find((i) => i.id === 'undo');
        expect(undoMenuItem).toBeDefined();
        expect(undoMenuItem.label).toBe('Undo (Ctrl+Z)');

        mockInvoke.mockClear();
        await act(async () => {
            await undoMenuItem.action();
        });
        expect(mockInvoke).toHaveBeenCalledWith('move_items_to_trash', {
            paths: ['C:\\Work\\copy1.sql', 'C:\\Work\\copy2.sql'],
        });
        expect(undoApi.canUndo).toBe(false);
    });

    test('pasting foo.txt via rename_new when both foo.txt and foo (copy).txt exist creates foo (copy) (1).txt and Ctrl+Z never trashes pre-existing foo (copy).txt', async () => {
        const targetFolder = 'C:\\Docs';
        sessionStorage.setItem('fileExplorerHistory', JSON.stringify([targetFolder]));
        sessionStorage.setItem('fileExplorerHistoryIndex', '0');

        mockInvoke.mockImplementation(async (cmd, args) => {
            if (cmd === 'get_system_volumes_information_as_json') return '[]';
            if (cmd === 'get_initial_cli_path') return null;
            if (cmd === 'clipboard_sequence_number') return 1;
            if (cmd === 'clipboard_get_files') {
                return { paths: [], cut: false, has_virtual_files: false };
            }
            if (cmd === 'clipboard_set_files') return 1;
            if (cmd === 'open_directory' && args?.path === targetFolder) {
                return JSON.stringify({
                    directories: [],
                    files: [
                        { name: 'foo.txt', path: 'C:\\Docs\\foo.txt', size_in_bytes: 10 },
                        { name: 'foo (copy).txt', path: 'C:\\Docs\\foo (copy).txt', size_in_bytes: 10 },
                    ],
                });
            }
            if (cmd === 'copy_file_or_dir') return 10;
            if (cmd === 'move_to_trash') return null;
            if (cmd === 'get_directory_child_counts') return {};
            return null;
        });

        // Simulate ConflictResolutionModal default rename_new ("foo (copy).txt") which also collides on disk
        registerConflictHandler(
            vi.fn().mockResolvedValue({
                action: 'rename_new',
                customName: 'foo (copy).txt',
            })
        );

        let cmApi;
        let undoApi;
        function CopyUndoProbe() {
            cmApi = useContextMenu();
            undoApi = useUndo();
            return null;
        }

        renderWithBlockDProviders(<CopyUndoProbe />);
        await waitFor(() => expect(cmApi).toBeDefined());

        const sourceFile = { name: 'foo.txt', path: 'C:\\Docs\\foo.txt', isDirectory: false };
        await act(async () => {
            await cmApi.copyToClipboard([sourceFile]);
        });

        mockInvoke.mockClear();
        await act(async () => {
            await cmApi.pasteFromClipboard(targetFolder);
        });

        // Must disambiguate to "foo (copy) (1).txt" before invoking copy_file_or_dir
        expect(mockInvoke).toHaveBeenCalledWith(
            'copy_file_or_dir',
            expect.objectContaining({
                sourcePath: 'C:\\Docs\\foo.txt',
                destinationPath: 'C:\\Docs\\foo (copy) (1).txt',
            })
        );
        expect(undoApi.canUndo).toBe(true);

        // Pressing Ctrl+Z / performUndo trashes ONLY "foo (copy) (1).txt", NEVER pre-existing "foo (copy).txt"
        mockInvoke.mockClear();
        await act(async () => {
            await undoApi.performUndo();
        });

        expect(mockInvoke).toHaveBeenCalledWith('move_to_trash', {
            path: 'C:\\Docs\\foo (copy) (1).txt',
        });
        expect(mockInvoke).not.toHaveBeenCalledWith('move_to_trash', {
            path: 'C:\\Docs\\foo (copy).txt',
        });
        expect(undoApi.canUndo).toBe(false);
    });
});
