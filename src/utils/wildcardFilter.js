/**
 * Wildcard & substring filter utilities for inline pane filtering and PathBreadcrumb pattern routing.
 */

const REGEX_SPECIAL_EXCEPT_GLOB = /[.+^${}()|[\]\\]/g;

/**
 * Splits a filter string into trimmed non-empty pattern tokens separated by `,` or `;`.
 * @param {string} rawFilter
 * @returns {string[]}
 */
export function parseFilterTokens(rawFilter) {
    if (typeof rawFilter !== 'string') return [];
    return rawFilter
        .split(/[,;]/)
        .map((part) => part.trim())
        .filter(Boolean);
}

/**
 * Compiles a single glob token (containing `*` or `?`) into an anchored case-insensitive RegExp.
 * `*` matches 0+ characters; `?` matches 1 character.
 * @param {string} token
 * @returns {RegExp}
 */
export function compileGlobToken(token) {
    let pattern = '^';
    for (let i = 0; i < token.length; i++) {
        const ch = token[i];
        if (ch === '*') {
            pattern += '.*';
        } else if (ch === '?') {
            pattern += '.';
        } else {
            pattern += ch.replace(REGEX_SPECIAL_EXCEPT_GLOB, '\\$&');
        }
    }
    pattern += '$';
    return new RegExp(pattern, 'i');
}

/**
 * Checks whether an entry name matches the user's filter string.
 * - Supports comma/semicolon-separated patterns (`*.sql, *.log`).
 * - Uses glob matching when a token contains `*` or `?`.
 * - Uses case-insensitive substring matching when a token contains neither `*` nor `?`.
 *
 * @param {string} entryName
 * @param {string} rawFilter
 * @returns {boolean}
 */
export function matchesFilterPattern(entryName, rawFilter) {
    const tokens = parseFilterTokens(rawFilter);
    if (tokens.length === 0) return true;

    const target = String(entryName ?? '');
    const lowerTarget = target.toLowerCase();

    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if (tok.includes('*') || tok.includes('?')) {
            if (compileGlobToken(tok).test(target)) {
                return true;
            }
        } else if (lowerTarget.includes(tok.toLowerCase())) {
            return true;
        }
    }
    return false;
}

/**
 * Returns true if text submitted in PathBreadcrumb is an inline wildcard pattern
 * (contains `*` or `?` and NO path separators `/` or `\`) rather than a directory path.
 *
 * @param {string} rawInput
 * @returns {boolean}
 */
export function isWildcardAddressPattern(rawInput) {
    if (typeof rawInput !== 'string') return false;
    const trimmed = rawInput.trim();
    if (!trimmed) return false;
    return /[*?]/.test(trimmed) && !/[\\/]/.test(trimmed);
}
