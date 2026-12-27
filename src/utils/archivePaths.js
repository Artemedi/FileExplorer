import { getDirectoryPath } from './pathUtils';

const ARCHIVE_PREFIX = 'archive:';
const ARCHIVE_SEP = '::';

const BROWSABLE_ARCHIVE_EXTENSIONS = [
    '.tar.gz',
    '.tgz',
    '.tar.zst',
    '.tzst',
    '.zip',
    '.tar',
    '.7z',
    '.gz',
    '.zst',
];

/**
 * Checks whether a path uses the virtual archive URI format (`archive:<abs_path>::/<inner>`).
 * @param {string | null | undefined} p
 * @returns {boolean}
 */
export const isArchivePath = (p) => {
    if (typeof p !== 'string' || !p.startsWith(ARCHIVE_PREFIX)) {
        return false;
    }
    const sepIdx = p.indexOf(ARCHIVE_SEP, ARCHIVE_PREFIX.length);
    if (sepIdx <= ARCHIVE_PREFIX.length) {
        return false;
    }
    const afterSep = p.slice(sepIdx + ARCHIVE_SEP.length);
    return afterSep === '' || afterSep.startsWith('/');
};

/**
 * Parses a virtual archive path into `{ archivePath, innerPath }`.
 * `innerPath` uses forward slashes with no leading or trailing slash (`""` at root `::/`).
 * @param {string | null | undefined} p
 * @returns {{ archivePath: string, innerPath: string } | null}
 */
export const parseArchivePath = (p) => {
    if (!isArchivePath(p)) {
        return null;
    }
    const sepIdx = p.indexOf(ARCHIVE_SEP, ARCHIVE_PREFIX.length);
    const archivePath = p.slice(ARCHIVE_PREFIX.length, sepIdx);
    const rawInner = p.slice(sepIdx + ARCHIVE_SEP.length);
    const innerPath = rawInner
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '')
        .replace(/\/+/g, '/');
    return { archivePath, innerPath };
};

/**
 * Builds a canonical virtual archive path (`archive:<archivePath>::/` or `archive:<archivePath>::/<innerPath>`).
 * @param {string} archivePath
 * @param {string | null | undefined} [innerPath='']
 * @returns {string}
 */
export const buildArchivePath = (archivePath, innerPath = '') => {
    const cleanArchive = String(archivePath || '');
    const cleanInner = String(innerPath || '')
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '')
        .replace(/\/+/g, '/');
    return cleanInner
        ? `${ARCHIVE_PREFIX}${cleanArchive}${ARCHIVE_SEP}/${cleanInner}`
        : `${ARCHIVE_PREFIX}${cleanArchive}${ARCHIVE_SEP}/`;
};

/**
 * Computes the parent path of an `archive:...` location:
 * - `archive:<file>::/a/b` -> `archive:<file>::/a`
 * - `archive:<file>::/a`   -> `archive:<file>::/`
 * - `archive:<file>::/`    -> host parent directory of `<file>`
 * @param {string | null | undefined} p
 * @returns {string | null}
 */
export const getArchiveParentPath = (p) => {
    const parsed = parseArchivePath(p);
    if (!parsed) {
        return null;
    }
    if (parsed.innerPath) {
        const parts = parsed.innerPath.split('/').filter(Boolean);
        if (parts.length > 1) {
            parts.pop();
            return buildArchivePath(parsed.archivePath, parts.join('/'));
        }
        return buildArchivePath(parsed.archivePath, '');
    }
    const hostParent = getDirectoryPath(parsed.archivePath);
    return hostParent || null;
};

/**
 * Checks whether a filename has a supported browsable archive extension:
 * `.zip`, `.tar`, `.tar.gz`, `.tgz`, `.tar.zst`, `.tzst`, `.7z`, `.gz`, `.zst`.
 * @param {string | null | undefined} fileName
 * @returns {boolean}
 */
export const isBrowsableArchiveFile = (fileName) => {
    if (typeof fileName !== 'string') {
        return false;
    }
    const trimmed = fileName.trim().toLowerCase();
    if (!trimmed) {
        return false;
    }
    return BROWSABLE_ARCHIVE_EXTENSIONS.some(
        (ext) => trimmed.length > ext.length && trimmed.endsWith(ext)
    );
};
