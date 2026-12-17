import { formatDate, getFileType } from './formatters';

export const MODIFIED_DATE_PARTS = ['year', 'month', 'day', 'time'];

export const MODIFIED_DATE_MODES = [
    'default',
    'year',
    'month',
    'day',
    'time',
    'year-month',
    'year-month-day',
    'year-month-time',
    'year-month-day-time',
];

export const GROUP_BY_MODES = ['none', 'type', 'modified'];

const MAX_LIST_GROUPS = 60;

const DEFAULT_PARTS = { year: true, month: true, day: true, time: false };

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
 * Parses any modifiedDateMode representation (canonical 'y,m,d,t', legacy preset,
 * or boolean parts object) into { year, month, day, time }.
 */
export function parseModifiedDateParts(mode = 'default') {
    if (mode && typeof mode === 'object') {
        const parts = {
            year: Boolean(mode.year),
            month: Boolean(mode.month),
            day: Boolean(mode.day),
            time: Boolean(mode.time),
        };
        if (!parts.year && !parts.month && !parts.day && !parts.time) {
            return { ...DEFAULT_PARTS };
        }
        return parts;
    }

    const raw = String(mode || 'default').trim().toLowerCase();
    if (!raw || raw === 'default' || raw === 'year-month-day') {
        return { ...DEFAULT_PARTS };
    }

    switch (raw) {
        case 'year':
            return { year: true, month: false, day: false, time: false };
        case 'month':
            return { year: false, month: true, day: false, time: false };
        case 'day':
            return { year: false, month: false, day: true, time: false };
        case 'time':
            return { year: false, month: false, day: false, time: true };
        case 'year-month':
            return { year: true, month: true, day: false, time: false };
        case 'year-month-time':
            return { year: true, month: true, day: false, time: true };
        case 'year-month-day-time':
            return { year: true, month: true, day: true, time: true };
        default:
            break;
    }

    const tokens = new Set(raw.split(/[,\s+]+/).filter(Boolean));
    const parts = {
        year: tokens.has('y') || tokens.has('year'),
        month: tokens.has('m') || tokens.has('month'),
        day: tokens.has('d') || tokens.has('day'),
        time: tokens.has('t') || tokens.has('time'),
    };
    if (!parts.year && !parts.month && !parts.day && !parts.time) {
        return { ...DEFAULT_PARTS };
    }
    return parts;
}

/**
 * Serializes { year, month, day, time } into a compact canonical string.
 * Returns 'default' for the default (year + month + day) selection.
 */
export function serializeModifiedDateParts(parts) {
    const p = parseModifiedDateParts(parts);
    if (p.year && p.month && p.day && !p.time) {
        return 'default';
    }
    const list = [];
    if (p.year) list.push('y');
    if (p.month) list.push('m');
    if (p.day) list.push('d');
    if (p.time) list.push('t');
    return list.join(',');
}

/**
 * Toggles one of the 4 parts ('year' | 'month' | 'day' | 'time').
 * Prevents unchecking the last remaining enabled part.
 */
export function toggleModifiedDatePart(mode, part) {
    const p = parseModifiedDateParts(mode);
    if (!(part in p)) return serializeModifiedDateParts(p);
    const next = { ...p, [part]: !p[part] };
    if (!next.year && !next.month && !next.day && !next.time) {
        return serializeModifiedDateParts(p);
    }
    return serializeModifiedDateParts(next);
}

/**
 * Compact single-line badge label for the Modified column header (empty for default).
 */
export function getModifiedBadgeLabel(mode, lang = 'en') {
    const canonical = serializeModifiedDateParts(mode);
    if (canonical === 'default') return '';
    const p = parseModifiedDateParts(canonical);
    const isRu = String(lang || '').toLowerCase().startsWith('ru');
    const tokens = [];
    if (p.year) tokens.push(isRu ? 'Г' : 'Y');
    if (p.month) tokens.push(isRu ? 'М' : 'M');
    if (p.day) tokens.push(isRu ? 'Д' : 'D');
    if (p.time) tokens.push(isRu ? 'В' : 'T');
    return tokens.join('·');
}

/**
 * Human-readable date mode description for DetailsPanel headings and notices.
 */
export function getModifiedModeDisplayName(mode, t) {
    const p = parseModifiedDateParts(mode);
    const labels = [];
    if (p.year) labels.push(t ? t('columns.partYear', 'Year') : 'Year');
    if (p.month) labels.push(t ? t('columns.partMonth', 'Month') : 'Month');
    if (p.day) labels.push(t ? t('columns.partDay', 'Day') : 'Day');
    if (p.time) labels.push(t ? t('columns.partTime', 'Time') : 'Time');
    return labels.join(' + ');
}

/**
 * Formats a modified timestamp according to the selected 4-part display mode.
 */
export function formatModifiedByMode(rawDate, mode = 'default') {
    const canonical = serializeModifiedDateParts(mode);
    if (canonical === 'default') {
        return formatDate(rawDate, false);
    }

    const d = parseValidDate(rawDate);
    if (!d) return 'Unknown';

    const p = parseModifiedDateParts(canonical);
    const year = String(d.getFullYear());
    const monthNum = pad2(d.getMonth() + 1);
    const dayNum = pad2(d.getDate());
    const hours = pad2(d.getHours());
    const mins = pad2(d.getMinutes());

    // Single-part special case for month: readable month name
    if (!p.year && p.month && !p.day && !p.time) {
        try {
            return d.toLocaleString(undefined, { month: 'long' });
        } catch {
            return monthNum;
        }
    }

    const dateParts = [];
    if (p.year) dateParts.push(year);
    if (p.month) dateParts.push(monthNum);
    if (p.day) dateParts.push(dayNum);

    const dateStr = dateParts.join('-');
    const timeStr = p.time ? `${hours}:${mins}` : '';

    if (dateStr && timeStr) return `${dateStr} ${timeStr}`;
    if (dateStr) return dateStr;
    if (timeStr) return timeStr;
    return formatDate(rawDate, false);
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
 * Returns the next coarser mode when rolling up high-cardinality date buckets,
 * or null if already at the coarsest granularity.
 */
function nextCoarserDateMode(mode) {
    const p = parseModifiedDateParts(mode);
    if (p.time) {
        const withoutTime = { ...p, time: false };
        if (withoutTime.year || withoutTime.month || withoutTime.day) {
            return serializeModifiedDateParts(withoutTime);
        }
        return 'y,m';
    }
    if (p.day) {
        if (p.year && p.month) return 'y,m';
        if (p.year) return 'y';
        if (p.month) return 'm';
        return 'y,m';
    }
    if (p.month && p.year) {
        return 'y';
    }
    return null;
}

/**
 * Groups sorted items by 'type' or 'modified' (with automatic rollup if fine-grained
 * time/day modes produce too many groups).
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
        let activeMode = serializeModifiedDateParts(modifiedDateMode);
        if (activeMode === 'default') {
            activeMode = 'y,m';
        }
        let groups = buildGroups(items, (item) =>
            formatModifiedByMode(item.last_modified ?? item.modified, activeMode)
        );
        let rolledUpFrom = null;

        while (groups.length > MAX_LIST_GROUPS) {
            const coarser = nextCoarserDateMode(activeMode);
            if (!coarser || coarser === activeMode) break;
            if (!rolledUpFrom) rolledUpFrom = activeMode;
            activeMode = coarser;
            groups = buildGroups(items, (item) =>
                formatModifiedByMode(item.last_modified ?? item.modified, activeMode)
            );
        }

        return { groups, rolledUpFrom };
    }

    return null;
}

/**
 * Computes bounded directory breakdown by type and by modified date.
 * Automatically rolls up high-cardinality date modes (e.g. time / day)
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
    const canonicalRequested = serializeModifiedDateParts(modifiedDateMode);
    const requestedGranularity = canonicalRequested === 'default' ? 'y' : canonicalRequested;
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

    while (dateMap.size > maxBuckets) {
        const coarser = nextCoarserDateMode(activeDateMode);
        if (!coarser || coarser === activeDateMode) break;
        if (!rolledUpFrom) rolledUpFrom = activeDateMode;
        activeDateMode = coarser;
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
