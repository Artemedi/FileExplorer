/**
 * Format a file size in bytes to a human-readable string.
 * @param bytes - The file size in bytes.
 * @param decimals - The number of decimal places to show.
 * @returns The formatted file size.
 */
export const formatFileSize = (bytes: number, decimals: number = 1): string => {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '0 Bytes';

    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB'];

    const i = Math.min(Math.max(0, Math.floor(Math.log(bytes) / Math.log(k))), sizes.length - 1);

    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
};

const normalizeUtcTimestamp = (dateString: string): string => {
    const trimmed = dateString.trim();
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)) {
        return `${trimmed.replace(' ', 'T')}Z`;
    }
    return trimmed;
};

const getActiveLocale = (overrideLocale?: string): string => {
    if (overrideLocale) return overrideLocale;
    const docLang = typeof document !== 'undefined' ? document.documentElement?.lang : '';
    let storedLang = '';
    try {
        storedLang = typeof localStorage !== 'undefined' ? (localStorage.getItem('explr_language') || '') : '';
    } catch {
        storedLang = '';
    }
    const lang = docLang || storedLang || (typeof navigator !== 'undefined' ? navigator.language : '') || 'en-US';
    if (lang === 'ru') return 'ru-RU';
    if (lang === 'en') return 'en-US';
    return lang;
};

/**
 * Format a date string to a human-readable format.
 * @param dateString - The date string to format.
 * @param includeTime - Whether to include the time.
 * @param locale - Optional BCP 47 locale override.
 * @returns The formatted date.
 */
export const formatDate = (dateString?: string | null, includeTime: boolean = false, locale?: string): string => {
    if (!dateString) return 'Unknown';

    try {
        const date = new Date(normalizeUtcTimestamp(dateString));

        // Check if the date is valid
        if (isNaN(date.getTime())) {
            return 'Invalid date';
        }

        const activeLocale = getActiveLocale(locale);
        const options: Intl.DateTimeFormatOptions = {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
        };

        if (includeTime) {
            options.hour = '2-digit';
            options.minute = '2-digit';
            if (activeLocale.startsWith('en-US')) {
                options.hour12 = true;
            }
        }

        return new Intl.DateTimeFormat(activeLocale, options).format(date);
    } catch (error) {
        console.error('Error formatting date:', error);
        return 'Invalid date';
    }
};

/**
 * Get a human-readable file type based on the file extension.
 * @param filename - The filename to extract the extension from.
 * @returns The human-readable file type.
 */
export const getFileType = (filename?: string | null): string => {
    if (!filename || !filename.includes('.')) {
        return 'File';
    }

    const lowerName = filename.toLowerCase();
    if (lowerName.endsWith('.tar.gz') || lowerName.endsWith('.tgz')) {
        return 'GZip TAR Archive';
    }
    if (lowerName.endsWith('.tar.zst') || lowerName.endsWith('.tzst')) {
        return 'Zstandard TAR Archive';
    }

    const extension = lowerName.split('.').pop() || '';

    const fileTypes: Record<string, string> = {
        // Documents
        'pdf': 'PDF Document',
        'doc': 'Word Document',
        'docx': 'Word Document',
        'xls': 'Excel Spreadsheet',
        'xlsx': 'Excel Spreadsheet',
        'ppt': 'PowerPoint Presentation',
        'pptx': 'PowerPoint Presentation',
        'txt': 'Text Document',
        'rtf': 'Rich Text Document',
        'odt': 'OpenDocument Text',
        'ods': 'OpenDocument Spreadsheet',
        'odp': 'OpenDocument Presentation',
        'csv': 'CSV File',
        'md': 'Markdown Document',

        // Images
        'jpg': 'JPEG Image',
        'jpeg': 'JPEG Image',
        'png': 'PNG Image',
        'gif': 'GIF Image',
        'bmp': 'Bitmap Image',
        'svg': 'SVG Image',
        'webp': 'WebP Image',
        'tiff': 'TIFF Image',
        'ico': 'Icon File',

        // Audio
        'mp3': 'MP3 Audio',
        'wav': 'WAV Audio',
        'ogg': 'OGG Audio',
        'flac': 'FLAC Audio',
        'm4a': 'M4A Audio',
        'aac': 'AAC Audio',

        // Video
        'mp4': 'MP4 Video',
        'avi': 'AVI Video',
        'mov': 'QuickTime Video',
        'wmv': 'Windows Media Video',
        'mkv': 'Matroska Video',
        'webm': 'WebM Video',

        // Archives
        'zip': 'ZIP Archive',
        'rar': 'RAR Archive',
        '7z': '7-Zip Archive',
        'tar': 'TAR Archive',
        'gz': 'GZip Archive',
        'tgz': 'GZip TAR Archive',
        'zst': 'Zstandard Archive',
        'tzst': 'Zstandard TAR Archive',
        'bz2': 'BZip2 Archive',

        // Programming
        'html': 'HTML File',
        'css': 'CSS File',
        'js': 'JavaScript File',
        'jsx': 'React JSX File',
        'ts': 'TypeScript File',
        'tsx': 'React TSX File',
        'json': 'JSON File',
        'xml': 'XML File',
        'yaml': 'YAML File',
        'toml': 'TOML File',
        'py': 'Python File',
        'java': 'Java File',
        'c': 'C File',
        'cpp': 'C++ File',
        'h': 'C Header File',
        'cs': 'C# File',
        'php': 'PHP File',
        'rb': 'Ruby File',
        'go': 'Go File',
        'rs': 'Rust File',
        'swift': 'Swift File',
        'kt': 'Kotlin File',
        'sql': 'SQL File',

        // Executables
        'exe': 'Windows Executable',
        'msi': 'Windows Installer',
        'app': 'macOS Application',
        'dmg': 'macOS Disk Image',
        'deb': 'Debian Package',
        'rpm': 'Red Hat Package',
        'apk': 'Android Package',

        // Other
        'iso': 'Disk Image',
        'torrent': 'Torrent File',
    };

    return fileTypes[extension] || `${extension.toUpperCase()} File`;
};

/**
 * Calculate the time elapsed since a specific date.
 * @param dateString - The date string to calculate from.
 * @returns The elapsed time as a human-readable string.
 */
export const calculateTimeElapsed = (dateString?: string | null): string => {
    if (!dateString) return 'Unknown';

    try {
        const date = new Date(normalizeUtcTimestamp(dateString));
        const now = new Date();

        // Check if the date is valid
        if (isNaN(date.getTime())) {
            return 'Invalid date';
        }

        const seconds = Math.floor((now.getTime() - date.getTime()) / 1000);

        if (seconds < 60) {
            return 'Just now';
        }

        const minutes = Math.floor(seconds / 60);
        if (minutes < 60) {
            return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
        }

        const hours = Math.floor(minutes / 60);
        if (hours < 24) {
            return `${hours} hour${hours === 1 ? '' : 's'} ago`;
        }

        const days = Math.floor(hours / 24);
        if (days < 30) {
            return `${days} day${days === 1 ? '' : 's'} ago`;
        }

        const months = Math.floor(days / 30);
        if (months < 12) {
            return `${months} month${months === 1 ? '' : 's'} ago`;
        }

        const years = Math.floor(months / 12);
        return `${years} year${years === 1 ? '' : 's'} ago`;
    } catch (error) {
        console.error('Error calculating time elapsed:', error);
        return 'Unknown';
    }
};

/**
 * Safely format an error into a human-readable message.
 * Extracts message from Error objects, strings, or JSON-serialized backend errors.
 * @param err - The error caught from a Promise or try/catch.
 * @returns The formatted error message.
 */
export const formatErrorMessage = (err: unknown): string => {
    if (!err) return 'An unknown error occurred';
    if (typeof err === 'string') {
        try {
            const parsed = JSON.parse(err);
            if (parsed && typeof parsed === 'object') {
                const msg = (typeof parsed.custom_message === 'string' && parsed.custom_message.trim())
                    || (typeof parsed.message === 'string' && parsed.message.trim())
                    || (typeof parsed.message_from_code === 'string' && parsed.message_from_code.trim());
                if (msg) return msg;
            }
        } catch {
            const jsonStart = err.indexOf('{"');
            const jsonEnd = err.lastIndexOf('}');
            if (jsonStart !== -1 && jsonEnd > jsonStart) {
                try {
                    const jsonStr = err.substring(jsonStart, jsonEnd + 1);
                    const parsed = JSON.parse(jsonStr);
                    if (parsed && typeof parsed === 'object') {
                        const msg = (typeof parsed.custom_message === 'string' && parsed.custom_message.trim())
                            || (typeof parsed.message === 'string' && parsed.message.trim())
                            || (typeof parsed.message_from_code === 'string' && parsed.message_from_code.trim());
                        if (msg) {
                            const prefix = err.substring(0, jsonStart).trim();
                            return prefix ? `${prefix} ${msg}` : msg;
                        }
                    }
                } catch {
                    // Ignore parse error and fall back to raw string
                }
            }
            return err;
        }
        return err;
    }
    if (typeof err === 'object' && err !== null) {
        const obj = err as Record<string, unknown>;
        if (typeof obj.custom_message === 'string' && obj.custom_message.trim()) return obj.custom_message;
        if (typeof obj.message === 'string') return formatErrorMessage(obj.message);
        if (typeof obj.message_from_code === 'string' && obj.message_from_code.trim()) return obj.message_from_code;
    }
    return String(err);
};
