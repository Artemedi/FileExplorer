/**
 * Bruls–Huizing–van Wijk Squarified Treemap layout & deterministic extension color palette.
 */

const EXTENSION_PALETTE = {
    // Video
    '.mp4': '#e05263',
    '.mkv': '#d63e52',
    '.mov': '#ec6475',
    '.avi': '#c73a4c',
    '.webm': '#e85d75',
    // Archives & Disk Images
    '.zip': '#d97706',
    '.7z': '#b45309',
    '.rar': '#ea580c',
    '.tar': '#c2410c',
    '.tar.gz': '#d97706',
    '.tar.zst': '#e67e22',
    '.tar.xz': '#c96a14',
    '.tar.bz2': '#b85d0b',
    '.gz': '#ca6f1e',
    '.zst': '#e67e22',
    '.iso': '#b95015',
    '.img': '#a84912',
    // Images
    '.png': '#10b981',
    '.jpg': '#059669',
    '.jpeg': '#059669',
    '.webp': '#14b8a6',
    '.gif': '#2dd4bf',
    '.svg': '#0d9488',
    '.psd': '#047857',
    // Audio
    '.mp3': '#a855f7',
    '.flac': '#9333ea',
    '.wav': '#7e22ce',
    '.ogg': '#c084fc',
    '.m4a': '#8b5cf6',
    // Code & Dev
    '.rs': '#f97316',
    '.js': '#eab308',
    '.jsx': '#facc15',
    '.ts': '#3b82f6',
    '.tsx': '#2563eb',
    '.py': '#22c55e',
    '.go': '#06b6d4',
    '.cpp': '#6366f1',
    '.c': '#4f46e5',
    '.java': '#ef4444',
    '.json': '#84cc16',
    '.css': '#0ea5e9',
    '.html': '#f43f5e',
    // Documents
    '.pdf': '#dc2626',
    '.doc': '#2563eb',
    '.docx': '#2563eb',
    '.xls': '#16a34a',
    '.xlsx': '#16a34a',
    '.md': '#64748b',
    '.txt': '#475569',
    // Binaries & Executables
    '.exe': '#7c3aed',
    '.dll': '#6d28d9',
    '.msi': '#5b21b6',
    '.so': '#6d28d9',
    '.dylib': '#7c3aed',
    '.dmg': '#5b21b6',
    // Data & Logs
    '.sql': '#0284c7',
    '.db': '#0369a1',
    '.sqlite': '#0369a1',
    '.parquet': '#0891b2',
    '.csv': '#15803d',
    '.log': '#78716c',
    // Synthetic buckets
    '(folder)': '#3b82f6',
    '(no ext)': '#525866',
    other: '#4b5563',
};

/**
 * Deterministic high-contrast dark-theme hex/HSL color for a given file extension.
 * @param {string | null | undefined} ext
 * @returns {string}
 */
export function getExtensionColor(ext) {
    const key = String(ext || '(no ext)').toLowerCase().trim();
    if (EXTENSION_PALETTE[key]) {
        return EXTENSION_PALETTE[key];
    }
    let hash = 2166136261;
    for (let i = 0; i < key.length; i++) {
        hash ^= key.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    const hue = Math.abs(hash) % 360;
    return `hsl(${hue}, 58%, 46%)`;
}

function worstAspectRatio(row, sideLength) {
    if (!row.length || sideLength <= 0) return Infinity;
    let sum = 0;
    let minArea = Infinity;
    let maxArea = 0;
    for (let i = 0; i < row.length; i++) {
        const a = row[i].area;
        sum += a;
        if (a < minArea) minArea = a;
        if (a > maxArea) maxArea = a;
    }
    if (sum <= 0 || minArea <= 0) return Infinity;
    const s2 = sideLength * sideLength;
    const sum2 = sum * sum;
    return Math.max((s2 * maxArea) / sum2, sum2 / (s2 * minArea));
}

function layoutRow(row, box, out) {
    let rowSum = 0;
    for (let i = 0; i < row.length; i++) {
        rowSum += row[i].area;
    }
    if (rowSum <= 0) return;

    if (box.width >= box.height) {
        const stripWidth = box.height > 0 ? Math.min(box.width, rowSum / box.height) : 0;
        let cy = box.y;
        const maxY = box.y + box.height;
        for (let i = 0; i < row.length; i++) {
            const remaining = Math.max(0, maxY - cy);
            const h =
                i === row.length - 1
                    ? remaining
                    : stripWidth > 0
                        ? Math.min(remaining, row[i].area / stripWidth)
                        : 0;
            out.push({
                item: row[i].item,
                x: box.x,
                y: cy,
                width: Math.max(0, stripWidth),
                height: Math.max(0, h),
            });
            cy += h;
        }
        box.x += stripWidth;
        box.width = Math.max(0, box.width - stripWidth);
    } else {
        const stripHeight = box.width > 0 ? Math.min(box.height, rowSum / box.width) : 0;
        let cx = box.x;
        const maxX = box.x + box.width;
        for (let i = 0; i < row.length; i++) {
            const remaining = Math.max(0, maxX - cx);
            const w =
                i === row.length - 1
                    ? remaining
                    : stripHeight > 0
                        ? Math.min(remaining, row[i].area / stripHeight)
                        : 0;
            out.push({
                item: row[i].item,
                x: cx,
                y: box.y,
                width: Math.max(0, w),
                height: Math.max(0, stripHeight),
            });
            cx += w;
        }
        box.y += stripHeight;
        box.height = Math.max(0, box.height - stripHeight);
    }
}

/**
 * Computes non-overlapping squarified treemap rectangles inside `rect`.
 *
 * @template {{ size: number }} T
 * @param {T[]} items
 * @param {{ x?: number, y?: number, width: number, height: number }} rect
 * @returns {Array<{ item: T, x: number, y: number, width: number, height: number }>}
 */
export function squarify(items, rect) {
    if (!Array.isArray(items) || items.length === 0 || !rect) {
        return [];
    }
    const x = Number(rect.x) || 0;
    const y = Number(rect.y) || 0;
    const width = Number(rect.width) || 0;
    const height = Number(rect.height) || 0;
    if (width <= 0 || height <= 0) {
        return [];
    }

    const positive = items
        .filter((it) => it && Number(it.size) > 0)
        .sort((a, b) => Number(b.size) - Number(a.size));

    if (positive.length === 0) {
        return [];
    }

    const totalSize = positive.reduce((sum, it) => sum + Number(it.size), 0);
    if (totalSize <= 0) {
        return [];
    }

    const totalArea = width * height;
    const entries = positive.map((item) => ({
        item,
        area: (Number(item.size) / totalSize) * totalArea,
    }));

    const box = { x, y, width, height };
    const out = [];
    let row = [];
    let i = 0;

    while (i < entries.length) {
        const shortSide = Math.min(box.width, box.height);
        if (shortSide <= 0) break;

        const candidate = entries[i];
        if (row.length === 0) {
            row.push(candidate);
            i += 1;
            continue;
        }

        const currentWorst = worstAspectRatio(row, shortSide);
        const nextWorst = worstAspectRatio([...row, candidate], shortSide);
        if (nextWorst <= currentWorst) {
            row.push(candidate);
            i += 1;
        } else {
            layoutRow(row, box, out);
            row = [];
        }
    }

    if (row.length > 0 && box.width > 0 && box.height > 0) {
        layoutRow(row, box, out);
    }

    return out;
}
