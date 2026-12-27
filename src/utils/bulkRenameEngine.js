/**
 * Pure transformation & collision validation engine for BulkRenameModal.
 */

const COMPOUND_EXTENSIONS = [
    '.tar.gz',
    '.tar.zst',
    '.tar.bz2',
    '.tar.xz',
    '.sql.gz',
    '.sql.zst',
    '.log.gz',
    '.log.zst',
];

const REGEX_ESCAPE = /[.*+?^${}()|[\]\\]/g;

/**
 * Splits a file or directory name into `{ stem, ext }`, preserving compound archive/log extensions
 * and treating leading-dot files (`.gitignore`) as stem-only.
 *
 * @param {string} name
 * @param {boolean} isDirectory
 * @returns {{ stem: string, ext: string }}
 */
export function splitNameAndExtension(name, isDirectory = false) {
    const raw = String(name ?? '');
    if (isDirectory || !raw) {
        return { stem: raw, ext: '' };
    }

    const lower = raw.toLowerCase();
    for (let i = 0; i < COMPOUND_EXTENSIONS.length; i++) {
        const comp = COMPOUND_EXTENSIONS[i];
        if (lower.length > comp.length && lower.endsWith(comp)) {
            const stemPart = raw.slice(0, raw.length - comp.length);
            if (stemPart && stemPart !== '.') {
                return {
                    stem: stemPart,
                    ext: raw.slice(raw.length - comp.length),
                };
            }
        }
    }

    const lastDot = raw.lastIndexOf('.');
    if (lastDot > 0) {
        return {
            stem: raw.slice(0, lastDot),
            ext: raw.slice(lastDot),
        };
    }

    return { stem: raw, ext: '' };
}

/**
 * Applies case transformation (`none` | `lower` | `upper` | `title`) to a string.
 * @param {string} text
 * @param {'none'|'lower'|'upper'|'title'} caseMode
 * @returns {string}
 */
export function applyCaseTransform(text, caseMode) {
    if (!text || !caseMode || caseMode === 'none') return text;
    if (caseMode === 'lower') return text.toLowerCase();
    if (caseMode === 'upper') return text.toUpperCase();
    if (caseMode === 'title') {
        return text.replace(/([^\s_\-.]+)/g, (word) =>
            word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
        );
    }
    return text;
}

function formatPaddedCounter(value, pad) {
    const num = Number.isFinite(value) ? Math.trunc(value) : 1;
    const width = Math.max(1, Math.min(12, Number.isFinite(pad) ? Math.trunc(pad) : 2));
    if (num < 0) {
        return `-${String(Math.abs(num)).padStart(width, '0')}`;
    }
    return String(num).padStart(width, '0');
}

export const DEFAULT_BULK_RENAME_RULES = {
    find: '',
    replace: '',
    useRegex: false,
    caseSensitive: false,
    prefix: '',
    suffix: '',
    includeExtension: false,
    counterEnabled: false,
    counterStart: 1,
    counterStep: 1,
    counterPad: 2,
    counterPosition: 'suffix', // 'suffix' | 'prefix' | 'token'
    counterSeparator: '_',
    counterPattern: '{name}_{n}',
    caseMode: 'none', // 'none' | 'lower' | 'upper' | 'title'
    trimSpaceBeforeExt: true,
};

/**
 * Computes the live "Before -> After" preview rows and collision diagnostics for a batch of items.
 *
 * @param {Array<{name: string, path: string, isDirectory?: boolean, is_directory?: boolean, sub_file_count?: number}>} items
 * @param {Partial<typeof DEFAULT_BULK_RENAME_RULES>} rawRules
 * @param {{ directoryData?: { directories?: Array<any>, files?: Array<any> } | null, caseInsensitive?: boolean }} [options]
 */
export function computeBulkRenamePreview(items, rawRules = {}, options = {}) {
    const safeItems = Array.isArray(items) ? items : [];
    const rules = { ...DEFAULT_BULK_RENAME_RULES, ...rawRules };
    const caseInsensitive = options.caseInsensitive !== false;
    const directoryData = options.directoryData || null;

    let compiledFindRegex = null;
    let regexError = null;

    if (rules.find) {
        if (rules.useRegex) {
            try {
                compiledFindRegex = new RegExp(rules.find, rules.caseSensitive ? 'g' : 'gi');
            } catch (err) {
                regexError = err?.message || 'Invalid regular expression';
            }
        } else if (!rules.caseSensitive) {
            const escaped = rules.find.replace(REGEX_ESCAPE, '\\$&');
            compiledFindRegex = new RegExp(escaped, 'gi');
        }
    }

    const startNum = Number.isFinite(Number(rules.counterStart)) ? Number(rules.counterStart) : 1;
    const stepNum = Number.isFinite(Number(rules.counterStep)) ? Number(rules.counterStep) : 1;
    const padNum = Number.isFinite(Number(rules.counterPad)) ? Number(rules.counterPad) : 2;
    const separator = typeof rules.counterSeparator === 'string' ? rules.counterSeparator : '_';
    const findTargetsDot =
        Boolean(rules.find) &&
        (rules.useRegex ? rules.find.includes('\\.') : rules.find.includes('.'));

    const hasExplicitCounterToken =
        rules.counterEnabled &&
        ((typeof rules.prefix === 'string' && rules.prefix.includes('{n}')) ||
            (typeof rules.suffix === 'string' && rules.suffix.includes('{n}')) ||
            (typeof rules.replace === 'string' && rules.replace.includes('{n}')));

    const rows = safeItems.map((item, idx) => {
        const oldName = String(item?.name ?? '');
        const isDir = Boolean(
            item?.isDirectory || item?.is_directory || (item && 'sub_file_count' in item)
        );

        if (regexError) {
            return {
                item,
                oldName,
                newName: oldName,
                isDirectory: isDir,
                changed: false,
                error: null,
            };
        }

        const paddedCounter = formatPaddedCounter(startNum + idx * stepNum, padNum);
        const injectCounter = (str) => {
            if (!rules.counterEnabled || typeof str !== 'string' || !str.includes('{n}')) {
                return str || '';
            }
            return str.split('{n}').join(paddedCounter);
        };

        const runFindReplace = (inputStr) => {
            if (!rules.find) return inputStr;
            const replacementText = injectCounter(rules.replace ?? '');
            if (rules.useRegex && compiledFindRegex) {
                compiledFindRegex.lastIndex = 0;
                return inputStr.replace(compiledFindRegex, replacementText);
            }
            if (rules.caseSensitive) {
                return inputStr.split(rules.find).join(replacementText);
            }
            if (compiledFindRegex) {
                compiledFindRegex.lastIndex = 0;
                return inputStr.replace(compiledFindRegex, () => replacementText);
            }
            return inputStr;
        };

        let workText = '';
        let ext = '';

        if (rules.includeExtension || isDir) {
            workText = runFindReplace(oldName);
            ext = '';
        } else if (findTargetsDot) {
            const replacedFull = runFindReplace(oldName);
            const parts = splitNameAndExtension(replacedFull, false);
            workText = parts.stem;
            ext = parts.ext;
        } else {
            const parts = splitNameAndExtension(oldName, false);
            workText = runFindReplace(parts.stem);
            ext = parts.ext;
        }

        if (rules.trimSpaceBeforeExt && !isDir && !rules.includeExtension && ext) {
            workText = workText.replace(/[ \t]+$/, '');
        }

        const resolvedPrefix = injectCounter(rules.prefix);
        const resolvedSuffix = injectCounter(rules.suffix);
        workText = `${resolvedPrefix}${workText}${resolvedSuffix}`;

        if (rules.counterEnabled) {
            if (rules.counterPosition === 'prefix') {
                workText = workText ? `${paddedCounter}${separator}${workText}` : paddedCounter;
            } else if (rules.counterPosition === 'token') {
                if (!hasExplicitCounterToken) {
                    const tpl =
                        typeof rules.counterPattern === 'string' && rules.counterPattern.trim()
                            ? rules.counterPattern
                            : '{name}_{n}';
                    workText = tpl
                        .split('{name}')
                        .join(workText)
                        .split('{n}')
                        .join(paddedCounter);
                }
            } else {
                // Default: 'suffix'
                workText = workText ? `${workText}${separator}${paddedCounter}` : paddedCounter;
            }
        }

        workText = applyCaseTransform(workText, rules.caseMode);

        let newName = `${workText}${ext}`;
        if (rules.trimSpaceBeforeExt) {
            newName = newName.trim();
            if (!isDir) {
                newName = newName.replace(
                    /[ \t]+(\.[^.\s\\/]+(?:\.(?:gz|zst|bz2|xz))?)$/i,
                    '$1'
                );
            }
        }

        return {
            item,
            oldName,
            newName,
            isDirectory: isDir,
            changed: newName !== oldName,
            error: null,
        };
    });

    const keyOf = (name) => (caseInsensitive ? String(name).toLowerCase() : String(name));
    const selectedPaths = new Set(safeItems.map((it) => it?.path).filter(Boolean));
    const unselectedExistingKeys = new Set();

    if (directoryData) {
        const allDirEntries = [
            ...(directoryData.directories || []),
            ...(directoryData.files || []),
        ];
        for (let i = 0; i < allDirEntries.length; i++) {
            const entry = allDirEntries[i];
            if (!entry || !entry.name) continue;
            if (entry.path && selectedPaths.has(entry.path)) continue;
            unselectedExistingKeys.add(keyOf(entry.name));
        }
    }

    const targetKeyCounts = new Map();
    for (let i = 0; i < rows.length; i++) {
        const k = keyOf(rows[i].newName);
        targetKeyCounts.set(k, (targetKeyCounts.get(k) || 0) + 1);
    }

    let changedCount = 0;
    let collisionCount = 0;

    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const candidate = row.newName;
        const invalidChars =
            !candidate ||
            !candidate.trim() ||
            candidate === '.' ||
            candidate === '..' ||
            /[\\/\0]/.test(candidate) ||
            (caseInsensitive && /[<>:"|?*]/.test(candidate));

        if (!regexError) {
            if (invalidChars) {
                row.error = 'invalidName';
            } else if ((targetKeyCounts.get(keyOf(candidate)) || 0) > 1) {
                row.error = 'duplicateTarget';
            } else if (unselectedExistingKeys.has(keyOf(candidate))) {
                row.error = 'clashesExisting';
            }
        }

        if (row.changed) changedCount++;
        if (row.error) collisionCount++;
    }

    const canApply = !regexError && collisionCount === 0 && changedCount > 0;

    return {
        rows,
        regexError,
        changedCount,
        collisionCount,
        canApply,
    };
}
