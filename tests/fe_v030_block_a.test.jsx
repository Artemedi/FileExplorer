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
import HistoryProvider from '../src/providers/HistoryProvider.jsx';
import FileSystemProvider, { useFileSystem } from '../src/providers/FileSystemProvider.jsx';
import ContextMenuProvider from '../src/providers/ContextMenuProvider.jsx';
import { SettingsContext } from '../src/providers/SettingsProvider.jsx';
import SftpProvider from '../src/providers/SftpProvider.jsx';
import OperationsProvider from '../src/providers/OperationsProvider.jsx';
import FileList from '../src/components/explorer/FileList.jsx';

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

const makeLargeDataset = (totalCount = 3000, dirPath = 'C:\\BigFolder') => {
    const exts = ['txt', 'rs', 'json', 'sql'];
    return {
        directories: [],
        files: Array.from({ length: totalCount }, (_, i) => {
            const ext = exts[i % exts.length];
            const padded = String(i).padStart(4, '0');
            return {
                name: `file_${padded}.${ext}`,
                path: `${dirPath}\\file_${padded}.${ext}`,
                size_in_bytes: (i + 1) * 64,
                last_modified: '2026-06-15 12:00:00',
            };
        }),
    };
};

describe('Block A (v0.3.0): FileList 3,000-item DOM virtualization, O(1) selection/grouping, and async child counts', () => {
    let originalClientHeightDescriptor;

    beforeEach(() => {
        vi.clearAllMocks();
        sessionStorage.clear();
        localStorage.clear();
        originalClientHeightDescriptor = Object.getOwnPropertyDescriptor(
            HTMLElement.prototype,
            'clientHeight'
        );
        mockListen.mockResolvedValue(() => {});
        mockInvoke.mockImplementation(async (cmd) => {
            if (cmd === 'get_system_volumes_information_as_json') return '[]';
            if (cmd === 'get_initial_cli_path') return null;
            if (cmd === 'open_directory') return JSON.stringify({ directories: [], files: [] });
            return undefined;
        });
    });

    afterEach(() => {
        if (originalClientHeightDescriptor) {
            Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeightDescriptor);
        } else {
            delete HTMLElement.prototype.clientHeight;
        }
        cleanup();
    });

    test('virtualizes 3,000 items across details, list, and grid modes (< 150 .file-item DOM nodes) and shifts window on scroll', () => {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
            configurable: true,
            get() {
                return this.classList?.contains('file-list-container') ? 480 : 0;
            },
        });

        const largeData = makeLargeDataset(3000);

        function VirtualHarness({ initialMode = 'details' }) {
            const [mode, setMode] = React.useState(initialMode);
            const [selected, setSelected] = React.useState([]);
            const [focused, setFocused] = React.useState(null);
            return (
                <div>
                    <button type="button" onClick={() => setMode('details')}>mode-details</button>
                    <button type="button" onClick={() => setMode('list')}>mode-list</button>
                    <button type="button" onClick={() => setMode('grid')}>mode-grid</button>
                    <span data-testid="selected-count">{selected.length}</span>
                    <FileList
                        data={largeData}
                        isLoading={false}
                        viewMode={mode}
                        targetDirectory="C:\\BigFolder"
                        selectedItems={selected}
                        onSelectItem={vi.fn()}
                        onSelectMultiple={setSelected}
                        onClearSelection={() => setSelected([])}
                        onLoadDirectory={vi.fn()}
                        onOpenFile={vi.fn()}
                        focusedItem={focused}
                        onSetFocusedItem={setFocused}
                    />
                </div>
            );
        }

        renderWithProviders(<VirtualHarness initialMode="details" />);

        const scrollContainer = document.querySelector('.file-list-container');
        expect(scrollContainer.clientHeight).toBe(480);

        // 1) Details mode at scrollTop = 0: renders < 150 .file-item nodes instead of 3,000
        let renderedItems = document.querySelectorAll('.file-item');
        expect(renderedItems.length).toBeGreaterThan(10);
        expect(renderedItems.length).toBeLessThan(150);
        expect(screen.getByText('file_0000.txt')).toBeInTheDocument();
        expect(screen.queryByText('file_1500.json')).not.toBeInTheDocument();

        const spacersAtTop = document.querySelectorAll('.file-list-virtual-spacer');
        expect(spacersAtTop.length).toBe(1); // bottom spacer only at scrollTop=0

        // Click item #2 at top, then scroll far down to ~row 1,000 (44px * 1000 = 44,000px)
        fireEvent.click(renderedItems[2]);
        expect(screen.getByTestId('selected-count')).toHaveTextContent('1');

        scrollContainer.scrollTop = 44000;
        fireEvent.scroll(scrollContainer);

        renderedItems = document.querySelectorAll('.file-item');
        expect(renderedItems.length).toBeLessThan(150);
        expect(screen.queryByText('file_0000.txt')).not.toBeInTheDocument();
        expect(screen.getByText('file_1000.txt')).toBeInTheDocument();
        expect(document.querySelectorAll('.file-list-virtual-spacer').length).toBe(2);

        // Shift+Click file_1005.rs across unmounted anchor selects exact 1,004-item range [2..=1005]
        const targetMidItem = screen.getByText('file_1005.rs').closest('.file-item');
        fireEvent.click(targetMidItem, { shiftKey: true });
        expect(screen.getByTestId('selected-count')).toHaveTextContent('1004');
        expect(targetMidItem).toHaveClass('selected');

        // 2) Switch to list mode: still < 150 DOM nodes
        fireEvent.click(screen.getByText('mode-list'));
        expect(document.querySelectorAll('.file-item').length).toBeLessThan(150);

        // 3) Switch to grid mode: still < 150 DOM nodes
        fireEvent.click(screen.getByText('mode-grid'));
        const gridRendered = document.querySelectorAll('.file-item');
        expect(gridRendered.length).toBeGreaterThan(12);
        expect(gridRendered.length).toBeLessThan(150);
    });

    test('scrolls virtualized container when keyboard arrows move focusedItem outside the rendered window', () => {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
            configurable: true,
            get() {
                return this.classList?.contains('file-list-container') ? 480 : 0;
            },
        });

        const largeData = makeLargeDataset(3000);

        function KeyboardHarness() {
            const [selected, setSelected] = React.useState([]);
            const [focused, setFocused] = React.useState(null);
            return (
                <FileList
                    data={largeData}
                    isLoading={false}
                    viewMode="details"
                    targetDirectory="C:\\BigFolder"
                    selectedItems={selected}
                    onSelectItem={vi.fn()}
                    onSelectMultiple={setSelected}
                    onClearSelection={() => setSelected([])}
                    onLoadDirectory={vi.fn()}
                    onOpenFile={vi.fn()}
                    focusedItem={focused}
                    onSetFocusedItem={setFocused}
                />
            );
        }

        renderWithProviders(<KeyboardHarness />);

        const scrollContainer = document.querySelector('.file-list-container');
        expect(scrollContainer.scrollTop).toBe(0);
        expect(screen.getByText('file_0000.txt')).toBeInTheDocument();

        // ArrowUp from index 0 wraps around to index 2999 (file_2999.sql) outside the rendered window
        act(() => {
            fireEvent.keyDown(window, { key: 'ArrowUp' });
        });

        expect(scrollContainer.scrollTop).toBeGreaterThan(100000);
        const lastItemNode = screen.getByText('file_2999.sql').closest('.file-item');
        expect(lastItemNode).toBeInTheDocument();
        expect(lastItemNode).toHaveClass('focused');
        expect(document.querySelectorAll('.file-item').length).toBeLessThan(150);
    });

    test('grouped mode uses O(1) itemIndexMap & selectedPathSet cleanly without breaking range selection', () => {
        const groupedData = makeLargeDataset(160);

        function GroupedHarness() {
            const [selected, setSelected] = React.useState([]);
            const [focused, setFocused] = React.useState(null);
            return (
                <div>
                    <span data-testid="grouped-selected">{selected.length}</span>
                    <FileList
                        data={groupedData}
                        isLoading={false}
                        viewMode="details"
                        groupBy="type"
                        targetDirectory="C:\\BigFolder"
                        selectedItems={selected}
                        onSelectItem={vi.fn()}
                        onSelectMultiple={setSelected}
                        onClearSelection={() => setSelected([])}
                        onLoadDirectory={vi.fn()}
                        onOpenFile={vi.fn()}
                        focusedItem={focused}
                        onSetFocusedItem={setFocused}
                    />
                </div>
            );
        }

        renderWithProviders(<GroupedHarness />);

        const groupHeaders = document.querySelectorAll('.file-group-header');
        expect(groupHeaders.length).toBe(4);

        const firstItem = screen.getByText('file_0000.txt').closest('.file-item');
        const tenthItem = screen.getByText('file_0009.rs').closest('.file-item');

        fireEvent.click(firstItem);
        fireEvent.click(tenthItem, { shiftKey: true });
        expect(screen.getByTestId('grouped-selected')).toHaveTextContent('10');
        expect(firstItem).toHaveClass('selected');
        expect(tenthItem).toHaveClass('selected');
    });

    test('FileSystemProvider requests skipChildCounts: true and hydrates subfolder counts asynchronously without clobbering mock counts', async () => {
        sessionStorage.setItem('fileExplorerHistory', JSON.stringify(['C:\\Projects']));
        sessionStorage.setItem('fileExplorerHistoryIndex', '0');

        let resolveChildCounts;
        mockInvoke.mockImplementation(async (cmd, args) => {
            if (cmd === 'get_system_volumes_information_as_json') return '[]';
            if (cmd === 'get_initial_cli_path') return null;
            if (cmd === 'open_directory') {
                if (args?.path === 'C:\\Projects') {
                    return JSON.stringify({
                        directories: [
                            { name: 'Alpha', path: 'C:\\Projects\\Alpha', sub_file_count: 0, sub_dir_count: 0 },
                            { name: 'PreCounted', path: 'C:\\Projects\\PreCounted', sub_file_count: 5, sub_dir_count: 2 },
                        ],
                        files: [],
                    });
                }
            }
            if (cmd === 'get_directory_child_counts') {
                return new Promise((resolve) => {
                    resolveChildCounts = resolve;
                });
            }
            return undefined;
        });

        function DirProbe() {
            const { currentDirData } = useFileSystem();
            return (
                <div>
                    {(currentDirData?.directories || []).map((d) => (
                        <div key={d.path} data-testid={`dir-${d.name}`}>
                            {d.sub_file_count + d.sub_dir_count}
                        </div>
                    ))}
                </div>
            );
        }

        renderWithProviders(<DirProbe />);

        // Directory renders immediately before get_directory_child_counts resolves
        await waitFor(() => {
            expect(screen.getByTestId('dir-Alpha')).toHaveTextContent('0');
            expect(screen.getByTestId('dir-PreCounted')).toHaveTextContent('7');
        });
        expect(mockInvoke).toHaveBeenCalledWith('open_directory', {
            path: 'C:\\Projects',
            skipChildCounts: true,
        });
        expect(mockInvoke).toHaveBeenCalledWith('get_directory_child_counts', {
            paths: ['C:\\Projects\\Alpha', 'C:\\Projects\\PreCounted'],
        });

        // Resolve counts only for Alpha; PreCounted is omitted and must preserve its 7 count
        await act(async () => {
            resolveChildCounts({
                'C:\\Projects\\Alpha': [9, 3],
            });
        });

        await waitFor(() => {
            expect(screen.getByTestId('dir-Alpha')).toHaveTextContent('12');
            expect(screen.getByTestId('dir-PreCounted')).toHaveTextContent('7');
        });
    });

    test('preserves FileList selection and scrollTop when async get_directory_child_counts hydration updates currentDirData', async () => {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
            configurable: true,
            get() {
                return this.classList?.contains('file-list-container') ? 480 : 0;
            },
        });

        sessionStorage.setItem('fileExplorerHistory', JSON.stringify(['C:\\HydrateScroll']));
        sessionStorage.setItem('fileExplorerHistoryIndex', '0');

        const files = Array.from({ length: 250 }, (_, idx) => {
            const padded = String(idx).padStart(4, '0');
            return {
                name: `item_${padded}.txt`,
                path: `C:\\HydrateScroll\\item_${padded}.txt`,
                size_in_bytes: 128,
                last_modified: '2026-06-15 12:00:00',
            };
        });

        let resolveChildCounts;
        mockInvoke.mockImplementation(async (cmd, args) => {
            if (cmd === 'get_system_volumes_information_as_json') return '[]';
            if (cmd === 'get_initial_cli_path') return null;
            if (cmd === 'open_directory') {
                if (args?.path === 'C:\\HydrateScroll') {
                    return JSON.stringify({
                        directories: [
                            { name: 'SubDir', path: 'C:\\HydrateScroll\\SubDir', sub_file_count: 0, sub_dir_count: 0 },
                        ],
                        files,
                    });
                }
                if (args?.path === 'C:\\NextFolder') {
                    return JSON.stringify({
                        directories: [],
                        files: [
                            { name: 'fresh.txt', path: 'C:\\NextFolder\\fresh.txt', size_in_bytes: 10, last_modified: '2026-06-15 12:00:00' },
                        ],
                    });
                }
            }
            if (cmd === 'get_directory_child_counts') {
                return new Promise((resolve) => {
                    resolveChildCounts = resolve;
                });
            }
            return undefined;
        });

        let fsApi;
        function ExplorerConnectedList() {
            fsApi = useFileSystem();
            return (
                <div>
                    <span data-testid="selected-paths">{fsApi.selectedItems.map((i) => i.name).join(',')}</span>
                    <span data-testid="subdir-count">
                        {(fsApi.currentDirData?.directories?.[0]?.sub_file_count || 0) +
                            (fsApi.currentDirData?.directories?.[0]?.sub_dir_count || 0)}
                    </span>
                    <FileList data={fsApi.currentDirData} isLoading={fsApi.isLoading} viewMode="details" />
                </div>
            );
        }

        renderWithProviders(<ExplorerConnectedList />);

        await waitFor(() => {
            expect(document.querySelector('.file-list-container')).not.toBeNull();
            expect(screen.getByText('SubDir')).toBeInTheDocument();
        });

        const scrollContainer = document.querySelector('.file-list-container');
        // Scroll down to ~row 50 (50 * 44 = 2200px) and select item_0050.txt BEFORE child counts resolve
        scrollContainer.scrollTop = 2200;
        fireEvent.scroll(scrollContainer);

        const targetItem = screen.getByText('item_0050.txt').closest('.file-item');
        fireEvent.click(targetItem);
        expect(screen.getByTestId('selected-paths')).toHaveTextContent('item_0050.txt');
        expect(scrollContainer.scrollTop).toBe(2200);

        // Now resolve background get_directory_child_counts: selection AND scrollTop must survive!
        await act(async () => {
            resolveChildCounts({
                'C:\\HydrateScroll\\SubDir': [14, 3],
            });
        });

        await waitFor(() => {
            expect(screen.getByTestId('subdir-count')).toHaveTextContent('17');
        });
        expect(screen.getByTestId('selected-paths')).toHaveTextContent('item_0050.txt');
        expect(scrollContainer.scrollTop).toBe(2200);
        const hydratedItemNode = scrollContainer.querySelector(
            '[data-path="C:\\\\HydrateScroll\\\\item_0050.txt"]'
        );
        expect(hydratedItemNode).not.toBeNull();
        expect(hydratedItemNode).toHaveClass('selected');

        // Navigating to a genuinely different folder DOES reset selection and scrollTop to 0
        await act(async () => {
            await fsApi.loadDirectory('C:\\NextFolder');
        });
        await waitFor(() => {
            expect(screen.getByText('fresh.txt')).toBeInTheDocument();
        });
        expect(screen.getByTestId('selected-paths')).toHaveTextContent('');
        expect(document.querySelector('.file-list-container').scrollTop).toBe(0);
    });
});
