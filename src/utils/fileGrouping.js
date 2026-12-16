import { formatDate, getFileType } from './formatters';

export const MODIFIED_DATE_MODES = [
    'default',
    'year',
    'month',
    'time',
    'year-month',
    'year-month-time',
];

export const GROUP_BY_MODES = ['none', 'type', 'modified'];

const MAX_LIST_GROUPS = 60;

function parseValidDate(rawDate) {
    if (!rawDate) return null;
    const d = new Date(rawDate);
    if (Number.isNaN(d.getTime())) return null;
    return d;
}

function pad2(n) {
    return String(n).padStart(2, '0');
}

/**
 * Formats a modified timestamp according to the selected column display mode.
 */
export function formatModifiedByMode(rawDate, mode = 'default') {
    if (!mode || mode === 'default') {
        return formatDate(rawDate, false);
    }
    const d = parseValidDate(rawDate);
    if (!d) return 'Unknown';

    const year = d.getFullYear();
    const month = pad2(d.getMonth() + 1);
    const hours = pad2(d.getHours());
    const mins = pad2(d.getMinutes());

    switch (mode) {
        case 'year':
            return String(year);
        case 'month':
            try {
                return d.toLocaleString(undefined, { month: 'long' });
            } catch {
                return month;
            }
        case 'time':
            return `${hours}:${mins}`;
        case 'year-month':
            return `${year}-${month}`;
        case 'year-month-time':
            return `${year}-${month} ${hours}:${mins}`;
        default:
            return formatDate(rawDate, false);
    }
}

function buildGroups(items, getKey) {
    const map = new Map();
    for (const item of items) {
        const key = getKey(item);
        if (!map.has(key)) {
            map.set(key, []);
        }
        map.get(key).push(item);
    }
    return Array.from(map.entries()).map(([label, groupItems]) => ({
        key: label,
        label,
        items: groupItems,
    }));
}

/**
 * Groups sorted items by 'type' or 'modified' (with automatic rollup if fine-grained
 * time modes produce too many groups).
 * Returns null when groupBy === 'none'.
 */
export function groupFileItems(items, groupBy = 'none', modifiedDateMode = 'default') {
    if (!Array.isArray(items) || groupBy === 'none') {
        return null;
    }

    if (groupBy === 'type') {
        const groups = buildGroups(items, (item) => {
            const isDir = Boolean(item.isDirectory || item.is_directory || 'sub_file_count' in item);
            return isDir ? 'Folder' : getFileType(item.name);
        });
        groups.sort((a, b) => {
            if (a.key === 'Folder' && b.key !== 'Folder') return -1;
            if (a.key !== 'Folder' && b.key === 'Folder') return 1;
            return a.label.localeCompare(b.label);
        });
        return { groups, rolledUpFrom: null };
    }

    if (groupBy === 'modified') {
        const effectiveInitialMode = modifiedDateMode === 'default' ? 'year-month' : modifiedDateMode;
        let groups = buildGroups(items, (item) =>
            formatModifiedByMode(item.last_modified ?? item.modified, effectiveInitialMode)
        );
        let rolledUpFrom = null;

        if (
            groups.length > MAX_LIST_GROUPS &&
            (effectiveInitialMode === 'year-month-time' || effectiveInitialMode === 'time')
        ) {
            rolledUpFrom = effectiveInitialMode;
            groups = buildGroups(items, (item) =>
                formatModifiedByMode(item.last_modified ?? item.modified, 'year-month')
            );
        }

        return { groups, rolledUpFrom };
    }

    return null;
}

/**
 * Computes bounded directory breakdown by type and by modified date.
 * Automatically rolls up high-cardinality date modes (e.g. year-month-time / time)
 * to year-month -> year when unique buckets exceed maxBuckets.
 */
export function computeDirectoryBreakdown(dirData, modifiedDateMode = 'default', maxBuckets = 10) {
    const dirs = Array.isArray(dirData?.directories) ? dirData.directories : [];
    const files = Array.isArray(dirData?.files) ? dirData.files : [];
    const allItems = [
        ...dirs.map((d) => ({ ...d, isDirectory: true })),
        ...files.map((f) => ({ ...f, isDirectory: false })),
    ];

    const totalFiles = files.length;
    const totalFolders = dirs.length;
    const totalSizeBytes = files.reduce(
        (sum, f) => sum + (Number(f.size_in_bytes ?? f.size) || 0),
        0
    );

    // Type breakdown
    const typeCounts = new Map();
    for (const item of allItems) {
        const typeLabel = item.isDirectory ? 'Folder' : getFileType(item.name);
        typeCounts.set(typeLabel, (typeCounts.get(typeLabel) || 0) + 1);
    }
    const sortedTypes = Array.from(typeCounts.entries())
        .map(([label, count]) => ({ label, count }))
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

    const byType = sortedTypes.slice(0, maxBuckets);
    const remainingTypes = sortedTypes.slice(maxBuckets);
    const otherTypesCount = remainingTypes.reduce((sum, entry) => sum + entry.count, 0);

    // Date breakdown with cardinality protection
    const requestedGranularity = modifiedDateMode === 'default' ? 'year' : modifiedDateMode;
    const countByMode = (mode) => {
        const counts = new Map();
        for (const item of allItems) {
            const label = formatModifiedByMode(item.last_modified ?? item.modified, mode);
            counts.set(label, (counts.get(label) || 0) + 1);
        }
        return counts;
    };

    let activeDateMode = requestedGranularity;
    let dateMap = countByMode(activeDateMode);
    const originalUniqueCount = dateMap.size;
    let rolledUpFrom = null;

    if (
        dateMap.size > maxBuckets &&
        (activeDateMode === 'year-month-time' || activeDateMode === 'time')
    ) {
        rolledUpFrom = activeDateMode;
        activeDateMode = 'year-month';
        dateMap = countByMode(activeDateMode);
    }

    if (dateMap.size > maxBuckets && activeDateMode === 'year-month') {
        if (!rolledUpFrom) rolledUpFrom = activeDateMode;
        activeDateMode = 'year';
        dateMap = countByMode(activeDateMode);
    }

    const sortedDates = Array.from(dateMap.entries())
        .map(([label, count]) => ({ label, count }))
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

    const byDate = sortedDates.slice(0, maxBuckets);
    const remainingDates = sortedDates.slice(maxBuckets);
    const otherDatesCount = remainingDates.reduce((sum, entry) => sum + entry.count, 0);

    return {
        totalFiles,
        totalFolders,
        totalItems: allItems.length,
        totalSizeBytes,
        byType,
        otherTypesCount,
        byDate,
        otherDatesCount,
        effectiveDateMode: activeDateMode,
        rolledUpFrom,
        originalUniqueCount,
    };
}
