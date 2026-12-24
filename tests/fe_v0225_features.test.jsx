import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const { mockInvoke, mockShowConfirm, mockShowError, mockShowSuccess } = vi.hoisted(() => ({
    mockInvoke: vi.fn(),
    mockShowConfirm: vi.fn(),
    mockShowError: vi.fn(),
    mockShowSuccess: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
    invoke: mockInvoke,
}));

vi.mock('../src/utils/NotificationSystem', () => ({
    showConfirm: mockShowConfirm,
    showError: mockShowError,
    showSuccess: mockShowSuccess,
}));

import I18nProvider from '../src/i18n';
import DetailsPanel from '../src/components/explorer/DetailsPanel';
import FileList from '../src/components/explorer/FileList';
import TextEditorModal from '../src/components/editor/TextEditorModal';
import SftpProvider from '../src/providers/SftpProvider';
import { FileSystemContext } from '../src/providers/FileSystemProvider';
import { HistoryContext } from '../src/providers/HistoryProvider';
import { ContextMenuContext } from '../src/providers/ContextMenuProvider';
import { SettingsContext } from '../src/providers/SettingsProvider';
import {
    computeDirectoryBreakdown,
    formatModifiedByMode,
    groupFileItems,
} from '../src/utils/fileGrouping';

describe('v0.2.25 features: date modes, grouping, directory summary, F3 editor', () => {
    beforeEach(() => {
        localStorage.clear();
        mockInvoke.mockReset();
        mockShowConfirm.mockReset();
        mockShowError.mockReset();
        mockShowSuccess.mockReset();
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    test('fileGrouping formats all 6 modifiedDateModes, groups by type/modified, and rolls up high-cardinality dates', () => {
        const ts = '2026-12-16 09:05:00';
        expect(formatModifiedByMode(ts, 'year')).toBe('2026');
        expect(formatModifiedByMode(ts, 'time')).toBe('09:05');
        expect(formatModifiedByMode(ts, 'year-month')).toBe('2026-12');
        expect(formatModifiedByMode(ts, 'year-month-time')).toBe('2026-12 09:05');
        expect(formatModifiedByMode(ts, 'month')).not.toBe('Unknown');
        expect(formatModifiedByMode(ts, 'default')).not.toBe('Unknown');

        const items = [
            { name: 'src', path: '/src', isDirectory: true, last_modified: '2026-12-16 10:00:00' },
            { name: 'a.sql', path: '/a.sql', isDirectory: false, last_modified: '2026-12-16 10:00:00' },
            { name: 'b.sql', path: '/b.sql', isDirectory: false, last_modified: '2025-11-01 08:30:00' },
        ];
        const byType = groupFileItems(items, 'type', 'default');
        expect(byType.groups.map((g) => g.label)).toEqual(['Folder', 'SQL File']);

        const byMod = groupFileItems(items, 'modified', 'year');
        expect(byMod.groups.map((g) => g.label)).toEqual(['2026', '2025']);

        // 15 distinct minute timestamps under year-month-time across 2 months -> rolls up to year-month
        const manyFiles = Array.from({ length: 15 }, (_, idx) => ({
            name: `f${idx}.log`,
            path: `/f${idx}.log`,
            size_in_bytes: 100,
            last_modified: `2026-${idx < 8 ? '11' : '12'}-01 10:${String(idx).padStart(2, '0')}:00`,
        }));
        const breakdown = computeDirectoryBreakdown({ directories: [], files: manyFiles }, 'year-month-time', 10);
        expect(breakdown.rolledUpFrom).toBe('y,m,t');
        expect(breakdown.effectiveDateMode).toBe('y,m');
        expect(breakdown.originalUniqueCount).toBe(15);
        expect(breakdown.byDate).toHaveLength(2);
    });

    test('DetailsPanel renders Directory Summary with type & date breakdown and rollup notice when no item is selected', () => {
        const manyFiles = Array.from({ length: 12 }, (_, idx) => ({
            name: `log_${idx}.log`,
            path: `E:\\Logs\\log_${idx}.log`,
            size_in_bytes: 512,
            last_modified: `2026-12-16 11:${String(idx).padStart(2, '0')}:00`,
        }));

        render(
            <I18nProvider>
                <DetailsPanel
                    item={null}
                    directoryPath="E:\\Logs"
                    directoryData={{ directories: [{ name: 'sub', path: 'E:\\Logs\\sub' }], files: manyFiles }}
                    modifiedDateMode="year-month-time"
                />
            </I18nProvider>
        );

        expect(screen.getByText('Directory Summary')).toBeInTheDocument();
        expect(screen.getByText('12 files, 1 folders')).toBeInTheDocument();
        expect(screen.getByText('LOG File')).toBeInTheDocument();
        expect(screen.getByText(/Too many unique timestamps \(13\)/i)).toBeInTheDocument();
    });

    test('FileList supports right-click column header menus for Modified date format and Type grouping', () => {
        const dirData = {
            directories: [{ name: 'docs', path: 'E:\\docs', last_modified: '2026-12-16 09:05:00' }],
            files: [
                { name: 'notes.txt', path: 'E:\\notes.txt', size_in_bytes: 10, last_modified: '2026-12-16 09:05:00' },
                { name: 'query.sql', path: 'E:\\query.sql', size_in_bytes: 20, last_modified: '2025-01-02 14:20:00' },
            ],
        };

        render(
            <I18nProvider>
                <SettingsContext.Provider value={{ settings: { show_file_extensions: true } }}>
                    <ContextMenuContext.Provider value={{ openContextMenu: vi.fn(), clipboard: { items: [], operation: null } }}>
                        <HistoryContext.Provider value={{ currentPath: 'E:\\' }}>
                            <FileSystemContext.Provider
                                value={{
                                    selectedItems: [],
                                    selectItem: vi.fn(),
                                    selectMultiple: vi.fn(),
                                    loadDirectory: vi.fn(),
                                    clearSelection: vi.fn(),
                                    focusedItem: null,
                                    setFocusedItem: vi.fn(),
                                    openFile: vi.fn(),
                                }}
                            >
                                <FileList data={dirData} isLoading={false} viewMode="details" />
                            </FileSystemContext.Provider>
                        </HistoryContext.Provider>
                    </ContextMenuContext.Provider>
                </SettingsContext.Provider>
            </I18nProvider>
        );

        // Right-click Modified header -> toggle Month & Day off to leave Year only
        fireEvent.contextMenu(screen.getByText('Modified'));
        fireEvent.click(screen.getByText('Month'));
        fireEvent.click(screen.getByText('Day'));
        expect(screen.getAllByText('2026').length).toBeGreaterThanOrEqual(2);
        expect(screen.getByText('2025')).toBeInTheDocument();

        // Toggle Day and Time on -> compact badge Y·D·T and formatted timestamp with day+time
        fireEvent.click(screen.getByText('Day'));
        fireEvent.click(screen.getByText('Time'));
        expect(screen.getByText('Y·D·T')).toBeInTheDocument();
        expect(screen.getByText('2025-02 14:20')).toBeInTheDocument();

        // Right-click Type header -> Group by Type
        fireEvent.contextMenu(screen.getByText('Type'));
        fireEvent.click(screen.getByText('Group by Type'));
        const groupTitles = Array.from(document.querySelectorAll('.file-group-title')).map((el) => el.textContent);
        expect(groupTitles).toEqual(expect.arrayContaining(['Folder', 'Text Document', 'SQL File']));
    });

    test('TextEditorModal edits and saves local file on Ctrl+S, and shows read-only window pagination for large files', async () => {
        mockInvoke.mockImplementation(async (cmd) => {
            if (cmd === 'read_text_file_window') {
                return {
                    text: 'hello world',
                    total_bytes: 11,
                    offset: 0,
                    bytes_read: 11,
                    is_large_readonly: false,
                    encoding: 'UTF-8',
                };
            }
            if (cmd === 'save_text_file') {
                return null;
            }
            return null;
        });

        const { rerender } = render(
            <I18nProvider>
                <SftpProvider>
                    <TextEditorModal
                        isOpen={true}
                        item={{ name: 'hello.txt', path: 'E:\\hello.txt' }}
                        onClose={vi.fn()}
                        onSaved={vi.fn()}
                    />
                </SftpProvider>
            </I18nProvider>
        );

        const textarea = await screen.findByDisplayValue('hello world');
        fireEvent.change(textarea, { target: { value: 'hello updated' } });
        fireEvent.keyDown(window, { key: 's', ctrlKey: true });

        await waitFor(() => {
            expect(mockInvoke).toHaveBeenCalledWith('save_text_file', {
                path: 'E:\\hello.txt',
                content: 'hello updated',
            });
        });

        // Large file (> 2 MiB) -> read-only windowed mode
        mockInvoke.mockImplementation(async (cmd, args) => {
            if (cmd === 'read_text_file_window') {
                return {
                    text: args.offset > 0 ? 'chunk-2' : 'chunk-1',
                    total_bytes: 5 * 1024 * 1024,
                    offset: args.offset || 0,
                    bytes_read: 256 * 1024,
                    is_large_readonly: true,
                    encoding: 'UTF-8',
                };
            }
            return null;
        });

        rerender(
            <I18nProvider>
                <SftpProvider>
                    <TextEditorModal
                        isOpen={true}
                        item={{ name: 'huge.log', path: 'E:\\huge.log' }}
                        onClose={vi.fn()}
                        onSaved={vi.fn()}
                    />
                </SftpProvider>
            </I18nProvider>
        );

        await screen.findByDisplayValue('chunk-1');
        expect(screen.getByText('Read-only window')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /next/i }));
        await screen.findByDisplayValue('chunk-2');
    });

    test('DetailsPanel computes recursive directory size on demand via get_directory_stats', async () => {
        mockInvoke.mockImplementation(async (cmd) => {
            if (cmd === 'get_directory_stats') {
                return {
                    size_in_bytes: 2048,
                    total_files: 7,
                    total_folders: 2,
                    truncated: false,
                };
            }
            return null;
        });

        render(
            <I18nProvider>
                <DetailsPanel
                    item={{
                        name: 'Projects',
                        path: 'E:\\Projects',
                        isDirectory: true,
                        sub_file_count: 1,
                        sub_dir_count: 1,
                    }}
                />
            </I18nProvider>
        );

        await screen.findByText(/2 KB/i);
        expect(screen.getByText(/7 files, 2 folders/i)).toBeInTheDocument();
        expect(mockInvoke).toHaveBeenCalledWith('get_directory_stats', { path: 'E:\\Projects' });
    });
});
