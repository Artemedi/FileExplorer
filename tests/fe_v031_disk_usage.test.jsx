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
} = vi.hoisted(() => ({
    mockInvoke: vi.fn(),
    mockListen: vi.fn(),
    mockShowConfirm: vi.fn().mockResolvedValue(true),
    mockShowError: vi.fn(),
    mockShowSuccess: vi.fn(),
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
    showNotification: vi.fn(),
    showInfo: vi.fn(),
    showWarning: vi.fn(),
}));

vi.mock('../src/utils/NotificationSystem.js', () => ({
    showConfirm: (...args) => mockShowConfirm(...args),
    showError: (...args) => mockShowError(...args),
    showSuccess: (...args) => mockShowSuccess(...args),
    showNotification: vi.fn(),
    showInfo: vi.fn(),
    showWarning: vi.fn(),
}));

import I18nProvider from '../src/i18n/index.jsx';
import { FileSystemContext } from '../src/providers/FileSystemProvider.jsx';
import DiskUsageModal from '../src/components/thisPc/DiskUsageModal.jsx';
import ThisPCView from '../src/components/thisPc/ThisPCView.jsx';
import { squarify, getExtensionColor } from '../src/utils/squarifiedTreemap.js';

function buildRootSummary(scanId = 'du-test-1') {
    const rootView = {
        scan_id: scanId,
        root_path: 'C:\\Data',
        node_path: 'C:\\Data',
        name: 'Data',
        total_bytes: 10000,
        file_count: 5,
        dir_count: 2,
        breadcrumbs: [{ name: 'Data', path: 'C:\\Data' }],
        children: [
            {
                name: 'Videos',
                path: 'C:\\Data\\Videos',
                is_dir: true,
                size: 7000,
                file_count: 2,
                dir_count: 0,
                percentage: 70.0,
                ext: '.mp4',
                is_aggregated_other: false,
            },
            {
                name: 'backup.tar.gz',
                path: 'C:\\Data\\backup.tar.gz',
                is_dir: false,
                size: 3000,
                file_count: 1,
                dir_count: 0,
                percentage: 30.0,
                ext: '.tar.gz',
                is_aggregated_other: false,
            },
        ],
        extensions: [
            { ext: '.mp4', bytes: 7000, file_count: 2, percentage: 70.0 },
            { ext: '.tar.gz', bytes: 3000, file_count: 1, percentage: 30.0 },
        ],
        treemap_items: [
            {
                name: 'Videos',
                path: 'C:\\Data\\Videos',
                is_dir: true,
                size: 7000,
                ext: '.mp4',
                file_count: 2,
                dir_count: 0,
            },
            {
                name: 'backup.tar.gz',
                path: 'C:\\Data\\backup.tar.gz',
                is_dir: false,
                size: 3000,
                ext: '.tar.gz',
                file_count: 1,
                dir_count: 0,
            },
        ],
    };

    return {
        scan_id: scanId,
        root_path: 'C:\\Data',
        total_bytes: 10000,
        scanned_files: 5,
        scanned_dirs: 2,
        skipped_entries: 3,
        cancelled: false,
        use_allocated_size: false,
        duration_ms: 120,
        extensions: rootView.extensions,
        root_view: rootView,
    };
}

function buildVideosView(scanId = 'du-test-1') {
    return {
        scan_id: scanId,
        root_path: 'C:\\Data',
        node_path: 'C:\\Data\\Videos',
        name: 'Videos',
        total_bytes: 7000,
        file_count: 2,
        dir_count: 0,
        breadcrumbs: [
            { name: 'Data', path: 'C:\\Data' },
            { name: 'Videos', path: 'C:\\Data\\Videos' },
        ],
        children: [
            {
                name: 'clip.mp4',
                path: 'C:\\Data\\Videos\\clip.mp4',
                is_dir: false,
                size: 5000,
                file_count: 1,
                dir_count: 0,
                percentage: 71.4,
                ext: '.mp4',
                is_aggregated_other: false,
            },
            {
                name: 'intro.mp4',
                path: 'C:\\Data\\Videos\\intro.mp4',
                is_dir: false,
                size: 2000,
                file_count: 1,
                dir_count: 0,
                percentage: 28.6,
                ext: '.mp4',
                is_aggregated_other: false,
            },
        ],
        extensions: [{ ext: '.mp4', bytes: 7000, file_count: 2, percentage: 100.0 }],
        treemap_items: [
            {
                name: 'clip.mp4',
                path: 'C:\\Data\\Videos\\clip.mp4',
                is_dir: false,
                size: 5000,
                ext: '.mp4',
                file_count: 1,
                dir_count: 0,
            },
            {
                name: 'intro.mp4',
                path: 'C:\\Data\\Videos\\intro.mp4',
                is_dir: false,
                size: 2000,
                ext: '.mp4',
                file_count: 1,
                dir_count: 0,
            },
        ],
    };
}

describe('Block E: Squarified Treemap & Disk Usage Analyzer', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        localStorage.clear();
        mockShowConfirm.mockResolvedValue(true);
        mockListen.mockResolvedValue(() => {});
    });

    afterEach(() => {
        cleanup();
    });

    test('squarify produces non-overlapping proportional rectangles inside bounds', () => {
        const items = [
            { name: 'c', size: 100 },
            { name: 'a', size: 600 },
            { name: 'b', size: 300 },
            { name: 'zero', size: 0 },
        ];
        const rect = { x: 0, y: 0, width: 500, height: 200 };
        const rects = squarify(items, rect);

        // Zero-sized item excluded, sorted descending
        expect(rects).toHaveLength(3);
        expect(rects.map((r) => r.item.name)).toEqual(['a', 'b', 'c']);

        const totalArea = rect.width * rect.height;
        let areaSum = 0;
        for (const r of rects) {
            expect(r.x).toBeGreaterThanOrEqual(-1e-6);
            expect(r.y).toBeGreaterThanOrEqual(-1e-6);
            expect(r.x + r.width).toBeLessThanOrEqual(rect.width + 1e-4);
            expect(r.y + r.height).toBeLessThanOrEqual(rect.height + 1e-4);
            expect(r.width).toBeGreaterThan(0);
            expect(r.height).toBeGreaterThan(0);
            areaSum += r.width * r.height;
        }
        expect(areaSum).toBeCloseTo(totalArea, 1);

        // Proportional area check: 60%, 30%, 10%
        expect((rects[0].width * rects[0].height) / totalArea).toBeCloseTo(0.6, 2);
        expect((rects[1].width * rects[1].height) / totalArea).toBeCloseTo(0.3, 2);
        expect((rects[2].width * rects[2].height) / totalArea).toBeCloseTo(0.1, 2);

        // Pairwise non-overlap check
        for (let i = 0; i < rects.length; i++) {
            for (let j = i + 1; j < rects.length; j++) {
                const a = rects[i];
                const b = rects[j];
                const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
                const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
                expect(overlapX > 1e-4 && overlapY > 1e-4).toBe(false);
            }
        }

        expect(squarify([], rect)).toEqual([]);
        expect(squarify(items, { x: 0, y: 0, width: 0, height: 100 })).toEqual([]);
        expect(getExtensionColor('.mp4')).toBe(getExtensionColor('.MP4'));
        expect(getExtensionColor('.customext123')).toBe(getExtensionColor('.customext123'));
    });

    test('DiskUsageModal handles live progress, Stop, drill-down, breadcrumbs, extension filter, and Trash removal', async () => {
        let progressCallback = null;
        let resolveScan = null;
        let lastScanId = null;

        mockListen.mockImplementation(async (eventName, cb) => {
            if (eventName === 'disk-usage-progress') {
                progressCallback = cb;
            }
            return () => {};
        });

        mockInvoke.mockImplementation((cmd, args) => {
            if (cmd === 'start_disk_usage_scan') {
                lastScanId = args.scanId;
                return new Promise((resolve) => {
                    resolveScan = resolve;
                });
            }
            if (cmd === 'cancel_disk_usage_scan') {
                return Promise.resolve();
            }
            if (cmd === 'get_disk_usage_node') {
                if (args.nodePath === 'C:\\Data\\Videos') {
                    return Promise.resolve(buildVideosView(args.scanId));
                }
                return Promise.resolve(buildRootSummary(args.scanId).root_view);
            }
            if (cmd === 'remove_disk_usage_node') {
                const updatedRoot = {
                    ...buildRootSummary(args.scanId).root_view,
                    total_bytes: 7000,
                    file_count: 4,
                    children: [buildRootSummary(args.scanId).root_view.children[0]],
                    extensions: [{ ext: '.mp4', bytes: 7000, file_count: 2, percentage: 100.0 }],
                    treemap_items: [buildRootSummary(args.scanId).root_view.treemap_items[0]],
                };
                return Promise.resolve(updatedRoot);
            }
            return Promise.resolve(null);
        });

        const onClose = vi.fn();
        const onNavigateToPath = vi.fn();

        render(
            <I18nProvider>
                <DiskUsageModal
                    isOpen={true}
                    targetPath={'C:\\Data'}
                    onClose={onClose}
                    onNavigateToPath={onNavigateToPath}
                />
            </I18nProvider>
        );

        await waitFor(() => {
            expect(mockInvoke).toHaveBeenCalledWith(
                'start_disk_usage_scan',
                expect.objectContaining({
                    rootPath: 'C:\\Data',
                    useAllocatedSize: false,
                })
            );
        });

        // Emit live progress event
        await act(async () => {
            progressCallback?.({
                payload: {
                    scan_id: lastScanId,
                    scanned_files: 42,
                    scanned_dirs: 5,
                    total_bytes: 2048,
                    skipped_entries: 2,
                    current_path: 'C:\\Data\\Videos\\clip.mp4',
                },
            });
        });

        expect(screen.getByText(/42 files/i)).toBeInTheDocument();
        expect(screen.getByText(/2 skipped/i)).toBeInTheDocument();

        // Click Stop while scanning
        fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
        await waitFor(() => {
            expect(mockInvoke).toHaveBeenCalledWith('cancel_disk_usage_scan', {
                scanId: lastScanId,
            });
        });

        // Resolve scan summary
        await act(async () => {
            resolveScan(buildRootSummary(lastScanId));
        });

        await waitFor(() => {
            expect(screen.getByText(/Videos/)).toBeInTheDocument();
            expect(screen.getByText('backup.tar.gz')).toBeInTheDocument();
        });

        // Extension highlight toggle
        const mp4Button = screen.getByRole('button', { name: /\.mp4/i });
        fireEvent.click(mp4Button);
        expect(screen.getByRole('button', { name: 'Clear filter' })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }));
        expect(screen.queryByRole('button', { name: 'Clear filter' })).not.toBeInTheDocument();

        // Double-click Videos row to drill down
        const videosRow = screen.getByText(/Videos/).closest('tr');
        fireEvent.doubleClick(videosRow);
        await waitFor(() => {
            expect(mockInvoke).toHaveBeenCalledWith('get_disk_usage_node', {
                scanId: lastScanId,
                nodePath: 'C:\\Data\\Videos',
            });
            expect(screen.getByText('clip.mp4')).toBeInTheDocument();
        });

        // Navigate back up via breadcrumb
        const rootCrumb = screen.getByRole('button', { name: 'Data' });
        fireEvent.click(rootCrumb);
        await waitFor(() => {
            expect(screen.getByText('backup.tar.gz')).toBeInTheDocument();
        });

        // Trash backup.tar.gz -> instant removal without rescanning
        const backupRow = screen.getByText('backup.tar.gz').closest('tr');
        const trashBtn = backupRow.querySelector('button.is-trash');
        fireEvent.click(trashBtn);
        await waitFor(() => {
            expect(mockShowConfirm).toHaveBeenCalled();
            expect(mockInvoke).toHaveBeenCalledWith('remove_disk_usage_node', {
                scanId: lastScanId,
                nodePath: 'C:\\Data\\backup.tar.gz',
            });
            expect(screen.queryByText('backup.tar.gz')).not.toBeInTheDocument();
        });

        // Open in Explorer
        const videosRowAfter = screen.getByText(/Videos/).closest('tr');
        const openBtn = videosRowAfter.querySelector('button.disk-usage-row-btn:not(.is-trash)');
        fireEvent.click(openBtn);
        expect(onNavigateToPath).toHaveBeenCalledWith('C:\\Data\\Videos');
        expect(onClose).toHaveBeenCalled();
    });

    test('ThisPCView renders Analyze Space button on every drive card and opens DiskUsageModal', async () => {
        const loadDirectory = vi.fn().mockResolvedValue(true);
        const loadVolumes = vi.fn().mockResolvedValue(undefined);
        const volumes = [
            {
                volume_name: 'System',
                mount_point: 'C:\\',
                file_system: 'NTFS',
                size: 500_000_000_000,
                available_space: 200_000_000_000,
                is_removable: false,
            },
        ];

        mockInvoke.mockImplementation((cmd, args) => {
            if (cmd === 'get_meta_data_as_json') {
                return Promise.resolve(
                    JSON.stringify({
                        current_running_os: 'windows',
                        user_home_dir: 'C:\\Users\\Test',
                    })
                );
            }
            if (cmd === 'get_physical_disks_info') return Promise.resolve([]);
            if (cmd === 'get_user_directories') return Promise.resolve([]);
            if (cmd === 'start_disk_usage_scan') {
                return Promise.resolve(buildRootSummary(args.scanId));
            }
            return Promise.resolve(null);
        });

        render(
            <I18nProvider>
                <FileSystemContext.Provider
                    value={{
                        volumes,
                        loadDirectory,
                        loadVolumes,
                    }}
                >
                    <ThisPCView />
                </FileSystemContext.Provider>
            </I18nProvider>
        );

        const analyzeBtn = await screen.findByRole('button', { name: 'Analyze Space' });
        fireEvent.click(analyzeBtn);

        // Clicking Analyze Space must NOT navigate into the drive card
        expect(loadDirectory).not.toHaveBeenCalled();

        await waitFor(() => {
            expect(mockInvoke).toHaveBeenCalledWith(
                'start_disk_usage_scan',
                expect.objectContaining({ rootPath: 'C:\\' })
            );
            expect(screen.getByRole('dialog', { name: 'Disk Usage Analyzer' })).toBeInTheDocument();
        });
    });
});
