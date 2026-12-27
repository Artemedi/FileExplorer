use crate::commands::file_system_operation_commands::{
    decode_text_window_bytes, ensure_no_symlink_components, generate_unique_path_buf,
    stream_reader_to_atomic_file, TextFileWindow, TEXT_EDITOR_DEFAULT_WINDOW,
};
use crate::commands::operations_control::{OperationRegistration, OperationToken};
use crate::commands::sftp_file_system_operation_commands::{
    emit_operation_progress, OperationProgressPayload,
};
use crate::error_handling::{Error, ErrorCode};
use crate::log_error;
use crate::models::{self, format_system_time, Entries};
use flate2::read::MultiGzDecoder;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};

const WINDOWS_EPOCH_OFFSET_TICKS: u64 = 116_444_736_000_000_000;
const SINGLE_STREAM_EXACT_SIZE_LIMIT: u64 = 16 * 1024 * 1024;
const PROGRESS_THROTTLE: Duration = Duration::from_millis(100);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ArchiveFormat {
    Zip,
    Tar,
    TarGz,
    TarZst,
    SevenZ,
    SingleGz,
    SingleZst,
}

pub(crate) fn detect_archive_format(path: &Path) -> Result<ArchiveFormat, Error> {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();

    if name.ends_with(".tar.gz") || name.ends_with(".tgz") {
        Ok(ArchiveFormat::TarGz)
    } else if name.ends_with(".tar.zst") || name.ends_with(".tzst") {
        Ok(ArchiveFormat::TarZst)
    } else if name.ends_with(".tar") {
        Ok(ArchiveFormat::Tar)
    } else if name.ends_with(".zip") {
        Ok(ArchiveFormat::Zip)
    } else if name.ends_with(".7z") {
        Ok(ArchiveFormat::SevenZ)
    } else if name.ends_with(".gz") {
        Ok(ArchiveFormat::SingleGz)
    } else if name.ends_with(".zst") {
        Ok(ArchiveFormat::SingleZst)
    } else {
        Err(Error::invalid_input(format!(
            "Unsupported archive format: '{}'",
            path.display()
        )))
    }
}

fn single_stream_virtual_name(archive_path: &Path, format: ArchiveFormat) -> String {
    let raw_name = archive_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "content".to_string());
    let lower = raw_name.to_ascii_lowercase();
    let suffix_len = match format {
        ArchiveFormat::SingleGz if lower.ends_with(".gz") => 3,
        ArchiveFormat::SingleZst if lower.ends_with(".zst") => 4,
        _ => 0,
    };
    let stripped = if suffix_len > 0 && raw_name.len() > suffix_len {
        &raw_name[..raw_name.len() - suffix_len]
    } else {
        ""
    };
    let trimmed = stripped.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "content".to_string()
    } else {
        trimmed.to_string()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ParsedEntryPath {
    RootSelf,
    Safe(Vec<String>),
    Unsafe(String),
}

fn has_drive_prefix(raw: &str) -> bool {
    let b = raw.as_bytes();
    b.len() >= 2
        && b[0].is_ascii_alphabetic()
        && b[1] == b':'
        && (b.len() == 2 || b[2] == b'/' || b[2] == b'\\')
}

fn parse_entry_rel_path(raw: &str) -> ParsedEntryPath {
    if raw.contains('\0') {
        return ParsedEntryPath::Unsafe("Archive entry contains NUL byte".to_string());
    }
    if raw.trim().is_empty() {
        return ParsedEntryPath::RootSelf;
    }
    if raw.starts_with('/') || raw.starts_with('\\') {
        return ParsedEntryPath::Unsafe(format!(
            "Archive entry has leading root separator: '{raw}'"
        ));
    }
    if has_drive_prefix(raw) {
        return ParsedEntryPath::Unsafe(format!("Archive entry has drive prefix: '{raw}'"));
    }

    let trimmed = raw.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() || trimmed == "." {
        return ParsedEntryPath::RootSelf;
    }
    if trimmed == ".." {
        return ParsedEntryPath::Unsafe(format!(
            "Archive entry contains parent traversal '..': '{raw}'"
        ));
    }

    let mut segments = Vec::new();
    for seg in trimmed.split(['/', '\\']) {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return ParsedEntryPath::Unsafe(format!(
                "Archive entry contains parent traversal '..': '{raw}'"
            ));
        }
        segments.push(seg.to_string());
    }

    if segments.is_empty() {
        ParsedEntryPath::RootSelf
    } else {
        ParsedEntryPath::Safe(segments)
    }
}

fn parse_requested_inner_dir(inner_path: Option<&str>) -> Result<String, Error> {
    let raw = match inner_path {
        Some(s) => s.trim(),
        None => return Ok(String::new()),
    };
    if raw.is_empty() || raw == "/" {
        return Ok(String::new());
    }
    if raw.contains('\0') {
        return Err(Error::invalid_input("Inner archive path contains NUL byte"));
    }
    let stripped = raw.trim_matches('/');
    if stripped.is_empty() {
        return Ok(String::new());
    }
    if has_drive_prefix(stripped) {
        return Err(Error::invalid_input(format!(
            "Invalid archive inner directory path: '{raw}'"
        )));
    }
    let mut parts = Vec::new();
    for seg in stripped.split(['/', '\\']) {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(Error::invalid_input(format!(
                "Archive inner path must not contain '..': '{raw}'"
            )));
        }
        parts.push(seg);
    }
    Ok(parts.join("/"))
}

fn parse_requested_entry_path(raw: &str, expected_archive_path: &str) -> Result<String, Error> {
    let mut candidate = raw.trim();
    if let Some(rest) = candidate.strip_prefix("archive:") {
        if let Some((arch, inner)) = rest.split_once("::") {
            if arch != expected_archive_path {
                return Err(Error::invalid_input(format!(
                    "Entry path belongs to a different archive: '{raw}'"
                )));
            }
            candidate = inner.strip_prefix('/').unwrap_or(inner);
        }
    }

    match parse_entry_rel_path(candidate) {
        ParsedEntryPath::Safe(segs) => Ok(segs.join("/")),
        ParsedEntryPath::RootSelf => Err(Error::invalid_input(format!(
            "Archive entry path cannot be empty: '{raw}'"
        ))),
        ParsedEntryPath::Unsafe(reason) => Err(Error::invalid_input(reason)),
    }
}

/// Sanitizes a single output path segment for cross-platform & Windows filesystem safety:
/// replaces `< > : " | ? *`, path separators, and control chars `< 0x20` with `_`,
/// replaces trailing spaces/dots with `_`, and guards Windows reserved device names.
pub(crate) fn sanitize_output_segment(seg: &str) -> String {
    let mut chars: Vec<char> = seg
        .chars()
        .map(|ch| {
            if (ch as u32) < 0x20
                || matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*' | '/' | '\\')
            {
                '_'
            } else {
                ch
            }
        })
        .collect();

    if chars.is_empty() {
        return "_".to_string();
    }

    let mut idx = chars.len();
    while idx > 0 && (chars[idx - 1] == ' ' || chars[idx - 1] == '.') {
        chars[idx - 1] = '_';
        idx -= 1;
    }

    let out: String = chars.into_iter().collect();
    let stem = out.split('.').next().unwrap_or(&out);
    let upper = stem.to_ascii_uppercase();
    let is_reserved = matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    );
    if is_reserved {
        format!("_{out}")
    } else {
        out
    }
}

fn format_archive_virtual_path(archive_path: &str, rel_path: &str) -> String {
    if rel_path.is_empty() {
        format!("archive:{archive_path}::/")
    } else {
        format!("archive:{archive_path}::/{rel_path}")
    }
}

fn archive_fallback_timestamp(archive_path: &Path) -> String {
    fs::metadata(archive_path)
        .and_then(|m| m.modified())
        .map(format_system_time)
        .unwrap_or_else(|_| "1970-01-01 00:00:00".to_string())
}

fn format_zip_datetime(dt: Option<zip::DateTime>, fallback: &str) -> String {
    if let Some(d) = dt {
        if d.year() >= 1980 && (1..=12).contains(&d.month()) && (1..=31).contains(&d.day()) {
            return format!(
                "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
                d.year(),
                d.month(),
                d.day(),
                d.hour(),
                d.minute(),
                d.second()
            );
        }
    }
    fallback.to_string()
}

fn format_unix_secs(secs: Option<u64>, fallback: &str) -> String {
    match secs.filter(|&s| s > 0) {
        Some(s) => UNIX_EPOCH
            .checked_add(Duration::from_secs(s))
            .map_or_else(|| fallback.to_string(), format_system_time),
        None => fallback.to_string(),
    }
}

fn format_nt_filetime(
    has_time: bool,
    ft: sevenz_rust::nt_time::FileTime,
    fallback: &str,
) -> String {
    if !has_time {
        return fallback.to_string();
    }
    let ticks: u64 = ft.into();
    if ticks < WINDOWS_EPOCH_OFFSET_TICKS {
        return fallback.to_string();
    }
    let unix_ticks = ticks - WINDOWS_EPOCH_OFFSET_TICKS;
    let secs = unix_ticks / 10_000_000;
    let nanos = ((unix_ticks % 10_000_000) * 100) as u32;
    UNIX_EPOCH
        .checked_add(Duration::new(secs, nanos))
        .map_or_else(|| fallback.to_string(), format_system_time)
}

#[derive(Debug, Clone)]
struct RawArchiveRecord {
    segments: Vec<String>,
    is_dir: bool,
    size: u64,
    modified: String,
}

fn read_gzip_uncompressed_size_hint(archive_path: &Path) -> u64 {
    let meta_len = fs::metadata(archive_path).map(|m| m.len()).unwrap_or(0);
    if meta_len <= SINGLE_STREAM_EXACT_SIZE_LIMIT {
        if let Ok(file) = File::open(archive_path) {
            let mut dec = MultiGzDecoder::new(BufReader::new(file));
            if let Ok(exact) = io::copy(&mut dec, &mut io::sink()) {
                return exact;
            }
        }
    }
    if meta_len >= 4 {
        if let Ok(mut file) = File::open(archive_path) {
            if file.seek(SeekFrom::End(-4)).is_ok() {
                let mut trailer = [0u8; 4];
                if file.read_exact(&mut trailer).is_ok() {
                    return u32::from_le_bytes(trailer) as u64;
                }
            }
        }
    }
    meta_len
}

fn read_zstd_uncompressed_size_hint(archive_path: &Path) -> u64 {
    let meta_len = fs::metadata(archive_path).map(|m| m.len()).unwrap_or(0);
    if meta_len <= SINGLE_STREAM_EXACT_SIZE_LIMIT {
        if let Ok(file) = File::open(archive_path) {
            if let Ok(mut dec) = zstd::stream::read::Decoder::new(BufReader::new(file)) {
                if let Ok(exact) = io::copy(&mut dec, &mut io::sink()) {
                    return exact;
                }
            }
        }
    }
    meta_len
}

fn collect_tar_records<R: Read>(
    reader: R,
    fallback_ts: &str,
) -> Result<Vec<RawArchiveRecord>, Error> {
    let mut archive = tar::Archive::new(reader);
    let entries = archive.entries().map_err(|e| {
        Error::new(
            ErrorCode::InternalError,
            format!("Failed to read tar archive entries: {e}"),
        )
    })?;

    let mut records = Vec::new();
    for entry_res in entries {
        let entry = entry_res.map_err(|e| {
            Error::new(
                ErrorCode::InternalError,
                format!("Failed to read tar entry header: {e}"),
            )
        })?;

        let entry_type = entry.header().entry_type();
        if matches!(
            entry_type,
            tar::EntryType::XHeader
                | tar::EntryType::XGlobalHeader
                | tar::EntryType::GNULongName
                | tar::EntryType::GNULongLink
        ) {
            continue;
        }

        let raw_path = String::from_utf8_lossy(&entry.path_bytes()).into_owned();
        let is_dir = entry_type.is_dir() || raw_path.ends_with('/') || raw_path.ends_with('\\');
        match parse_entry_rel_path(&raw_path) {
            ParsedEntryPath::Safe(segments) => {
                let size = if is_dir {
                    0
                } else {
                    entry.header().size().unwrap_or(0)
                };
                let modified = format_unix_secs(entry.header().mtime().ok(), fallback_ts);
                records.push(RawArchiveRecord {
                    segments,
                    is_dir,
                    size,
                    modified,
                });
            }
            ParsedEntryPath::RootSelf | ParsedEntryPath::Unsafe(_) => {
                // Ignore root `./` and unsafe `..` traversal paths during directory listing
            }
        }
    }
    Ok(records)
}

fn collect_archive_records_for_listing(
    archive_path: &Path,
    format: ArchiveFormat,
) -> Result<Vec<RawArchiveRecord>, Error> {
    let fallback_ts = archive_fallback_timestamp(archive_path);

    match format {
        ArchiveFormat::Zip => {
            let file = File::open(archive_path).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open zip archive: {e}"),
                )
            })?;
            let mut archive = zip::ZipArchive::new(BufReader::new(file)).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to read zip central directory: {e}"),
                )
            })?;
            let mut records = Vec::with_capacity(archive.len());
            for i in 0..archive.len() {
                let entry = archive.by_index_raw(i).map_err(|e| {
                    Error::new(
                        ErrorCode::InternalError,
                        format!("Failed to read zip entry #{i}: {e}"),
                    )
                })?;
                let raw_name = entry.name().to_string();
                let is_dir = entry.is_dir() || raw_name.ends_with('/') || raw_name.ends_with('\\');
                if let ParsedEntryPath::Safe(segments) = parse_entry_rel_path(&raw_name) {
                    records.push(RawArchiveRecord {
                        segments,
                        is_dir,
                        size: if is_dir { 0 } else { entry.size() },
                        modified: format_zip_datetime(entry.last_modified(), &fallback_ts),
                    });
                }
            }
            Ok(records)
        }
        ArchiveFormat::Tar => {
            let file = File::open(archive_path).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open tar archive: {e}"),
                )
            })?;
            collect_tar_records(BufReader::new(file), &fallback_ts)
        }
        ArchiveFormat::TarGz => {
            let file = File::open(archive_path).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open tar.gz archive: {e}"),
                )
            })?;
            let gz = MultiGzDecoder::new(BufReader::new(file));
            collect_tar_records(gz, &fallback_ts)
        }
        ArchiveFormat::TarZst => {
            let file = File::open(archive_path).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open tar.zst archive: {e}"),
                )
            })?;
            let zst = zstd::stream::read::Decoder::new(BufReader::new(file)).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to initialize zstd decoder: {e}"),
                )
            })?;
            collect_tar_records(zst, &fallback_ts)
        }
        ArchiveFormat::SevenZ => {
            let archive = sevenz_rust::Archive::open(archive_path).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to read 7z archive header: {e}"),
                )
            })?;
            let mut records = Vec::with_capacity(archive.files.len());
            for entry in &archive.files {
                if entry.is_anti_item {
                    continue;
                }
                let raw_name = &entry.name;
                let is_dir =
                    entry.is_directory || raw_name.ends_with('/') || raw_name.ends_with('\\');
                if let ParsedEntryPath::Safe(segments) = parse_entry_rel_path(raw_name) {
                    records.push(RawArchiveRecord {
                        segments,
                        is_dir,
                        size: if is_dir { 0 } else { entry.size },
                        modified: format_nt_filetime(
                            entry.has_last_modified_date,
                            entry.last_modified_date,
                            &fallback_ts,
                        ),
                    });
                }
            }
            Ok(records)
        }
        ArchiveFormat::SingleGz => {
            let virtual_name = single_stream_virtual_name(archive_path, format);
            let size = read_gzip_uncompressed_size_hint(archive_path);
            Ok(vec![RawArchiveRecord {
                segments: vec![virtual_name],
                is_dir: false,
                size,
                modified: fallback_ts,
            }])
        }
        ArchiveFormat::SingleZst => {
            let virtual_name = single_stream_virtual_name(archive_path, format);
            let size = read_zstd_uncompressed_size_hint(archive_path);
            Ok(vec![RawArchiveRecord {
                segments: vec![virtual_name],
                is_dir: false,
                size,
                modified: fallback_ts,
            }])
        }
    }
}

fn parent_rel(rel: &str) -> &str {
    rel.rsplit_once('/').map(|(p, _)| p).unwrap_or("")
}

fn base_name_rel(rel: &str) -> &str {
    rel.rsplit_once('/').map(|(_, n)| n).unwrap_or(rel)
}

pub(crate) fn list_archive_directory_sync(
    archive_path: &str,
    inner_path: Option<&str>,
) -> Result<String, String> {
    let path_obj = Path::new(archive_path);
    if !path_obj.exists() {
        return Err(Error::new(
            ErrorCode::ResourceNotFound,
            format!("Archive does not exist: {archive_path}"),
        )
        .to_json());
    }
    if !path_obj.is_file() {
        return Err(Error::new(
            ErrorCode::InvalidInput,
            format!("Path is not an archive file: {archive_path}"),
        )
        .to_json());
    }

    let format = detect_archive_format(path_obj).map_err(|e| e.to_json())?;
    let target_dir = parse_requested_inner_dir(inner_path).map_err(|e| e.to_json())?;
    let fallback_ts = archive_fallback_timestamp(path_obj);
    let records = collect_archive_records_for_listing(path_obj, format).map_err(|e| e.to_json())?;

    // Map canonical directory path -> (modified, explicit)
    let mut all_dirs: BTreeMap<String, (String, bool)> = BTreeMap::new();
    // Map canonical file path -> (size, modified)
    let mut all_files: BTreeMap<String, (u64, String)> = BTreeMap::new();

    for rec in records {
        if rec.segments.is_empty() {
            continue;
        }
        // Synthesize implicit intermediate ancestor directories
        for depth in 1..rec.segments.len() {
            let ancestor = rec.segments[..depth].join("/");
            all_dirs
                .entry(ancestor)
                .or_insert_with(|| (rec.modified.clone(), false));
        }

        let full_rel = rec.segments.join("/");
        if rec.is_dir {
            all_dirs.insert(full_rel, (rec.modified, true));
        } else {
            all_files.insert(full_rel, (rec.size, rec.modified));
        }
    }

    // Any path that exists in `all_dirs` (either explicitly or because it has children) is a directory
    for dir_key in all_dirs.keys() {
        all_files.remove(dir_key);
    }

    if !target_dir.is_empty() && !all_dirs.contains_key(&target_dir) {
        return Err(Error::new(
            ErrorCode::ResourceNotFound,
            format!("Directory '{target_dir}' not found inside archive '{archive_path}'"),
        )
        .to_json());
    }

    let mut dir_child_dirs: HashMap<&str, usize> = HashMap::new();
    let mut dir_child_files: HashMap<&str, usize> = HashMap::new();

    for dir_rel in all_dirs.keys() {
        let p = parent_rel(dir_rel);
        *dir_child_dirs.entry(p).or_insert(0) += 1;
    }
    for file_rel in all_files.keys() {
        let p = parent_rel(file_rel);
        *dir_child_files.entry(p).or_insert(0) += 1;
    }

    let mut directories = Vec::new();
    for (dir_rel, (modified, _)) in &all_dirs {
        if parent_rel(dir_rel) == target_dir {
            let ts = if modified.is_empty() {
                fallback_ts.clone()
            } else {
                modified.clone()
            };
            directories.push(models::Directory {
                name: base_name_rel(dir_rel).to_string(),
                path: format_archive_virtual_path(archive_path, dir_rel),
                is_symlink: false,
                access_rights_as_string: "r-xr-xr-x".to_string(),
                access_rights_as_number: 0o555,
                size_in_bytes: 0,
                sub_file_count: dir_child_files.get(dir_rel.as_str()).copied().unwrap_or(0),
                sub_dir_count: dir_child_dirs.get(dir_rel.as_str()).copied().unwrap_or(0),
                created: ts.clone(),
                last_modified: ts.clone(),
                accessed: ts,
            });
        }
    }

    let mut files = Vec::new();
    for (file_rel, (size, modified)) in &all_files {
        if parent_rel(file_rel) == target_dir {
            let ts = if modified.is_empty() {
                fallback_ts.clone()
            } else {
                modified.clone()
            };
            files.push(models::File {
                name: base_name_rel(file_rel).to_string(),
                path: format_archive_virtual_path(archive_path, file_rel),
                is_symlink: false,
                access_rights_as_string: "r--r--r--".to_string(),
                access_rights_as_number: 0o444,
                size_in_bytes: *size,
                created: ts.clone(),
                last_modified: ts.clone(),
                accessed: ts,
            });
        }
    }

    directories.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.name.cmp(&b.name))
    });
    files.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.name.cmp(&b.name))
    });

    let entries = Entries { directories, files };
    serde_json::to_string(&entries).map_err(|err| {
        log_error!("Failed to serialize archive entries: {}", err);
        Error::new(
            ErrorCode::InternalError,
            format!("Failed to serialize archive entries: {err}"),
        )
        .to_json()
    })
}

fn read_stream_window<R: Read + ?Sized>(
    reader: &mut R,
    declared_size: Option<u64>,
    offset: Option<u64>,
    max_bytes: Option<usize>,
) -> Result<TextFileWindow, Error> {
    let window_limit = max_bytes
        .unwrap_or(TEXT_EDITOR_DEFAULT_WINDOW)
        .clamp(4096, 1024 * 1024);

    let mut r = &mut *reader;
    if let Some(total_bytes) = declared_size {
        let clamped_offset = offset.unwrap_or(0).min(total_bytes);
        if clamped_offset > 0 {
            io::copy(&mut (&mut r).take(clamped_offset), &mut io::sink()).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to advance archive stream to offset {clamped_offset}: {e}"),
                )
            })?;
        }

        let remaining = total_bytes.saturating_sub(clamped_offset);
        let to_read = (window_limit as u64).min(remaining) as usize;
        let mut buf = Vec::with_capacity(to_read);
        (&mut r)
            .take(to_read as u64)
            .read_to_end(&mut buf)
            .map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to read archive entry window: {e}"),
                )
            })?;

        return Ok(decode_text_window_bytes(
            buf,
            total_bytes,
            clamped_offset,
            true,
        ));
    }

    // Stream without up-front header size (e.g. single .gz or .zst)
    let requested_offset = offset.unwrap_or(0);
    let skipped = if requested_offset > 0 {
        io::copy(&mut (&mut r).take(requested_offset), &mut io::sink()).map_err(|e| {
            Error::new(
                ErrorCode::InternalError,
                format!("Failed to advance compressed stream: {e}"),
            )
        })?
    } else {
        0
    };

    if skipped < requested_offset {
        return Ok(decode_text_window_bytes(Vec::new(), skipped, skipped, true));
    }

    let mut buf = Vec::with_capacity(window_limit);
    (&mut r)
        .take(window_limit as u64)
        .read_to_end(&mut buf)
        .map_err(|e| {
            Error::new(
                ErrorCode::InternalError,
                format!("Failed to read compressed stream window: {e}"),
            )
        })?;

    let mut total_bytes = skipped + buf.len() as u64;
    if buf.len() == window_limit {
        // Count up to 64 MiB further to report accurate total_bytes for pagination without extracting to disk
        const MAX_DRAIN_FOR_TOTAL: u64 = 64 * 1024 * 1024;
        let extra = io::copy(&mut (&mut r).take(MAX_DRAIN_FOR_TOTAL), &mut io::sink()).unwrap_or(0);
        total_bytes = total_bytes.saturating_add(extra);
    }

    Ok(decode_text_window_bytes(buf, total_bytes, skipped, true))
}

fn read_tar_entry_window<R: Read>(
    reader: R,
    target_rel: &str,
    offset: Option<u64>,
    max_bytes: Option<usize>,
) -> Result<TextFileWindow, Error> {
    let mut archive = tar::Archive::new(reader);
    let entries = archive.entries().map_err(|e| {
        Error::new(
            ErrorCode::InternalError,
            format!("Failed to read tar archive: {e}"),
        )
    })?;

    for entry_res in entries {
        let mut entry = entry_res.map_err(|e| {
            Error::new(
                ErrorCode::InternalError,
                format!("Failed to read tar entry: {e}"),
            )
        })?;
        let entry_type = entry.header().entry_type();
        if matches!(
            entry_type,
            tar::EntryType::XHeader
                | tar::EntryType::XGlobalHeader
                | tar::EntryType::GNULongName
                | tar::EntryType::GNULongLink
        ) {
            continue;
        }
        let raw_path = String::from_utf8_lossy(&entry.path_bytes()).into_owned();
        let is_dir = entry_type.is_dir() || raw_path.ends_with('/') || raw_path.ends_with('\\');
        if let ParsedEntryPath::Safe(segments) = parse_entry_rel_path(&raw_path) {
            if segments.join("/") == target_rel {
                if is_dir {
                    return Err(Error::invalid_input(format!(
                        "Archive entry is a directory: '{target_rel}'"
                    )));
                }
                let size = entry.header().size().unwrap_or(0);
                return read_stream_window(&mut entry, Some(size), offset, max_bytes);
            }
        }
    }

    Err(Error::new(
        ErrorCode::ResourceNotFound,
        format!("Entry '{target_rel}' not found in archive"),
    ))
}

pub(crate) fn read_archive_text_window_sync(
    archive_path: &str,
    entry_path: &str,
    offset: Option<u64>,
    max_bytes: Option<usize>,
) -> Result<TextFileWindow, String> {
    let path_obj = Path::new(archive_path);
    if !path_obj.exists() || !path_obj.is_file() {
        return Err(Error::new(
            ErrorCode::ResourceNotFound,
            format!("Archive does not exist: {archive_path}"),
        )
        .to_json());
    }

    let format = detect_archive_format(path_obj).map_err(|e| e.to_json())?;
    let target_rel =
        parse_requested_entry_path(entry_path, archive_path).map_err(|e| e.to_json())?;

    let result = match format {
        ArchiveFormat::Zip => (|| -> Result<TextFileWindow, Error> {
            let file = File::open(path_obj).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open zip archive: {e}"),
                )
            })?;
            let mut archive = zip::ZipArchive::new(BufReader::new(file)).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to read zip archive: {e}"),
                )
            })?;
            let mut matched_index: Option<usize> = None;
            for i in 0..archive.len() {
                let raw = archive.by_index_raw(i).map_err(|e| {
                    Error::new(
                        ErrorCode::InternalError,
                        format!("Failed to inspect zip entry #{i}: {e}"),
                    )
                })?;
                let raw_name = raw.name().to_string();
                let is_dir = raw.is_dir() || raw_name.ends_with('/') || raw_name.ends_with('\\');
                if let ParsedEntryPath::Safe(segs) = parse_entry_rel_path(&raw_name) {
                    if segs.join("/") == target_rel {
                        if is_dir {
                            return Err(Error::invalid_input(format!(
                                "Archive entry is a directory: '{target_rel}'"
                            )));
                        }
                        matched_index = Some(i);
                        break;
                    }
                }
            }

            let idx = matched_index.ok_or_else(|| {
                Error::new(
                    ErrorCode::ResourceNotFound,
                    format!("Entry '{target_rel}' not found in zip archive"),
                )
            })?;
            let mut zf = archive.by_index(idx).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open zip entry '{target_rel}': {e}"),
                )
            })?;
            let size = zf.size();
            read_stream_window(&mut zf, Some(size), offset, max_bytes)
        })(),
        ArchiveFormat::Tar => (|| -> Result<TextFileWindow, Error> {
            let file = File::open(path_obj).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open tar archive: {e}"),
                )
            })?;
            read_tar_entry_window(BufReader::new(file), &target_rel, offset, max_bytes)
        })(),
        ArchiveFormat::TarGz => (|| -> Result<TextFileWindow, Error> {
            let file = File::open(path_obj).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open tar.gz archive: {e}"),
                )
            })?;
            let gz = MultiGzDecoder::new(BufReader::new(file));
            read_tar_entry_window(gz, &target_rel, offset, max_bytes)
        })(),
        ArchiveFormat::TarZst => (|| -> Result<TextFileWindow, Error> {
            let file = File::open(path_obj).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open tar.zst archive: {e}"),
                )
            })?;
            let zst = zstd::stream::read::Decoder::new(BufReader::new(file)).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to initialize zstd decoder: {e}"),
                )
            })?;
            read_tar_entry_window(zst, &target_rel, offset, max_bytes)
        })(),
        ArchiveFormat::SevenZ => (|| -> Result<TextFileWindow, Error> {
            let mut file = File::open(path_obj).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open 7z archive: {e}"),
                )
            })?;
            let len = file.metadata().map(|m| m.len()).unwrap_or(0);
            let archive = sevenz_rust::Archive::read(&mut file, len, &[]).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to read 7z archive header: {e}"),
                )
            })?;

            let mut target_idx: Option<usize> = None;
            for (idx, entry) in archive.files.iter().enumerate() {
                if entry.is_anti_item {
                    continue;
                }
                let is_dir =
                    entry.is_directory || entry.name.ends_with('/') || entry.name.ends_with('\\');
                if let ParsedEntryPath::Safe(segs) = parse_entry_rel_path(&entry.name) {
                    if segs.join("/") == target_rel {
                        if is_dir {
                            return Err(Error::invalid_input(format!(
                                "Archive entry is a directory: '{target_rel}'"
                            )));
                        }
                        target_idx = Some(idx);
                    }
                }
            }

            let target_idx = target_idx.ok_or_else(|| {
                Error::new(
                    ErrorCode::ResourceNotFound,
                    format!("Entry '{target_rel}' not found in 7z archive"),
                )
            })?;

            let folder_idx = match archive
                .stream_map
                .file_folder_index
                .get(target_idx)
                .copied()
                .flatten()
            {
                Some(fidx) => fidx,
                None => {
                    return Ok(decode_text_window_bytes(Vec::new(), 0, 0, true));
                }
            };

            let start_idx = archive.stream_map.folder_first_file_index[folder_idx];
            let mut cur_idx = start_idx;
            let mut window_out: Option<Result<TextFileWindow, Error>> = None;

            let block_dec = sevenz_rust::BlockDecoder::new(folder_idx, &archive, &[], &mut file);
            block_dec
                .for_each_entries(&mut |entry, reader| {
                    let this_idx = cur_idx;
                    cur_idx += 1;
                    if this_idx < target_idx {
                        io::copy(reader, &mut io::sink()).map_err(sevenz_rust::Error::io)?;
                        return Ok(true);
                    }
                    if this_idx == target_idx {
                        window_out = Some(read_stream_window(
                            reader,
                            Some(entry.size),
                            offset,
                            max_bytes,
                        ));
                        return Ok(false);
                    }
                    Ok(false)
                })
                .map_err(|e| {
                    Error::new(
                        ErrorCode::InternalError,
                        format!("Failed to decode 7z entry '{target_rel}': {e}"),
                    )
                })?;

            window_out.unwrap_or_else(|| {
                Err(Error::new(
                    ErrorCode::ResourceNotFound,
                    format!("Entry '{target_rel}' could not be decoded from 7z block"),
                ))
            })
        })(),
        ArchiveFormat::SingleGz => (|| -> Result<TextFileWindow, Error> {
            let expected = single_stream_virtual_name(path_obj, format);
            if target_rel != expected {
                return Err(Error::new(
                    ErrorCode::ResourceNotFound,
                    format!("Entry '{target_rel}' not found in gzip archive"),
                ));
            }
            let file = File::open(path_obj).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open gzip file: {e}"),
                )
            })?;
            let mut gz = MultiGzDecoder::new(BufReader::new(file));
            read_stream_window(&mut gz, None, offset, max_bytes)
        })(),
        ArchiveFormat::SingleZst => (|| -> Result<TextFileWindow, Error> {
            let expected = single_stream_virtual_name(path_obj, format);
            if target_rel != expected {
                return Err(Error::new(
                    ErrorCode::ResourceNotFound,
                    format!("Entry '{target_rel}' not found in zstd archive"),
                ));
            }
            let file = File::open(path_obj).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open zstd file: {e}"),
                )
            })?;
            let mut zst = zstd::stream::read::Decoder::new(BufReader::new(file)).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to initialize zstd decoder: {e}"),
                )
            })?;
            read_stream_window(&mut zst, None, offset, max_bytes)
        })(),
    };

    result.map_err(|e| e.to_json())
}

struct ExtractionContext<'a> {
    app: Option<&'a tauri::AppHandle>,
    operation_id: Option<String>,
    token: Option<&'a OperationToken>,
    dest_dir: PathBuf,
    overwrite: bool,
    selected: Option<Vec<Vec<String>>>,
    strip_prefix_len: usize,
    top_level_remap: HashMap<String, String>,
    bytes_done: u64,
    bytes_total: Option<u64>,
    items_done: u64,
    items_total: Option<u64>,
    last_emit: Instant,
}

impl<'a> ExtractionContext<'a> {
    fn new(
        app: Option<&'a tauri::AppHandle>,
        operation_id: Option<String>,
        token: Option<&'a OperationToken>,
        dest_dir: PathBuf,
        overwrite: bool,
        selected: Option<Vec<Vec<String>>>,
    ) -> Self {
        let strip_prefix_len = match &selected {
            Some(sel) if !sel.is_empty() => compute_common_parent_prefix_len(sel),
            _ => 0,
        };
        Self {
            app,
            operation_id,
            token,
            dest_dir,
            overwrite,
            selected,
            strip_prefix_len,
            top_level_remap: HashMap::new(),
            bytes_done: 0,
            bytes_total: None,
            items_done: 0,
            items_total: None,
            last_emit: Instant::now(),
        }
    }

    fn checkpoint(&self) -> Result<(), Error> {
        if let Some(tok) = self.token {
            tok.checkpoint()
                .map_err(|msg| Error::new(ErrorCode::InternalError, msg))?;
        }
        Ok(())
    }

    fn matches_selection(&self, segments: &[String]) -> bool {
        match &self.selected {
            None => true,
            Some(sel) => sel
                .iter()
                .any(|req| segments.len() >= req.len() && segments[..req.len()] == req[..]),
        }
    }

    fn emit_progress(&mut self, current_item: Option<String>, force: bool) {
        let (Some(app), Some(op_id)) = (self.app, self.operation_id.as_ref()) else {
            return;
        };
        let now = Instant::now();
        if !force && now.duration_since(self.last_emit) < PROGRESS_THROTTLE {
            return;
        }
        self.last_emit = now;
        emit_operation_progress(
            app,
            OperationProgressPayload {
                operation_id: op_id.clone(),
                bytes_done: self.bytes_done,
                bytes_total: self.bytes_total,
                items_done: self.items_done,
                items_total: self.items_total,
                current_item,
            },
        );
    }

    fn resolve_output_path(
        &mut self,
        segments: &[String],
        is_dir: bool,
    ) -> Result<Option<PathBuf>, Error> {
        if segments.len() <= self.strip_prefix_len {
            return Ok(None);
        }
        let rel_slice = &segments[self.strip_prefix_len..];
        let mut sanitized: Vec<String> = rel_slice
            .iter()
            .map(|s| sanitize_output_segment(s))
            .collect();
        if sanitized.is_empty() {
            return Ok(None);
        }

        let first = sanitized[0].clone();
        let top_is_dir = is_dir || sanitized.len() > 1;
        let mapped_first = if self.overwrite {
            first
        } else if let Some(existing) = self.top_level_remap.get(&first) {
            existing.clone()
        } else {
            let candidate = self.dest_dir.join(&first);
            let unique = generate_unique_path_buf(&candidate, top_is_dir)?;
            let mapped = unique
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| first.clone());
            self.top_level_remap.insert(first, mapped.clone());
            mapped
        };
        sanitized[0] = mapped_first;

        let mut out = self.dest_dir.clone();
        for seg in &sanitized {
            out.push(seg);
        }
        ensure_no_symlink_components(&self.dest_dir, &out)?;
        Ok(Some(out))
    }

    fn write_entry_stream<R: Read + ?Sized>(
        &mut self,
        segments: &[String],
        reader: &mut R,
    ) -> Result<u64, Error> {
        self.checkpoint()?;
        let Some(mut target_path) = self.resolve_output_path(segments, false)? else {
            return Ok(0);
        };

        if let Some(parent) = target_path.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to create directory '{}': {e}", parent.display()),
                )
            })?;
            ensure_no_symlink_components(&self.dest_dir, &target_path)?;
        }

        if !self.overwrite && fs::symlink_metadata(&target_path).is_ok() {
            target_path = generate_unique_path_buf(&target_path, false)?;
        }

        let display_name = segments.last().cloned();
        self.emit_progress(display_name.clone(), false);

        let token = self.token;
        let app = self.app;
        let op_id = self.operation_id.clone();
        let bytes_total = self.bytes_total;
        let items_done = self.items_done;
        let items_total = self.items_total;
        let overwrite = self.overwrite;
        let mut bytes_done = self.bytes_done;
        let mut last_emit = self.last_emit;

        let stream_res = stream_reader_to_atomic_file(
            reader,
            &target_path,
            overwrite,
            None,
            "explr-tmp",
            token,
            |chunk_bytes| {
                bytes_done = bytes_done.saturating_add(chunk_bytes);
                if let (Some(app_h), Some(id)) = (app, op_id.as_deref()) {
                    let now = Instant::now();
                    if now.duration_since(last_emit) >= PROGRESS_THROTTLE {
                        last_emit = now;
                        emit_operation_progress(
                            app_h,
                            OperationProgressPayload {
                                operation_id: id.to_string(),
                                bytes_done,
                                bytes_total,
                                items_done,
                                items_total,
                                current_item: display_name.clone(),
                            },
                        );
                    }
                }
            },
        );

        self.bytes_done = bytes_done;
        self.last_emit = last_emit;

        match stream_res {
            Ok(written) => {
                self.items_done = self.items_done.saturating_add(1);
                self.emit_progress(display_name, false);
                Ok(written)
            }
            Err(err_msg) => Err(Error::new(
                ErrorCode::InternalError,
                if err_msg == crate::commands::operations_control::OPERATION_CANCELLED_MSG {
                    err_msg
                } else {
                    format!(
                        "Failed while extracting '{}': {err_msg}",
                        segments.join("/")
                    )
                },
            )),
        }
    }

    fn create_entry_directory(&mut self, segments: &[String]) -> Result<(), Error> {
        self.checkpoint()?;
        if let Some(dir_path) = self.resolve_output_path(segments, true)? {
            fs::create_dir_all(&dir_path).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to create directory '{}': {e}", dir_path.display()),
                )
            })?;
        }
        Ok(())
    }
}

fn compute_common_parent_prefix_len(selected: &[Vec<String>]) -> usize {
    if selected.is_empty() {
        return 0;
    }
    let first_parent = &selected[0][..selected[0].len().saturating_sub(1)];
    let mut common_len = first_parent.len();
    for item in &selected[1..] {
        let parent = &item[..item.len().saturating_sub(1)];
        common_len = common_len.min(parent.len());
        for idx in 0..common_len {
            if first_parent[idx] != parent[idx] {
                common_len = idx;
                break;
            }
        }
    }
    common_len
}

fn extract_tar_stream<R: Read>(reader: R, ctx: &mut ExtractionContext<'_>) -> Result<u64, Error> {
    let mut archive = tar::Archive::new(reader);
    let entries = archive.entries().map_err(|e| {
        Error::new(
            ErrorCode::InternalError,
            format!("Failed to read tar archive: {e}"),
        )
    })?;

    let mut total_written = 0u64;
    for entry_res in entries {
        ctx.checkpoint()?;
        let mut entry = entry_res.map_err(|e| {
            Error::new(
                ErrorCode::InternalError,
                format!("Failed to read tar entry: {e}"),
            )
        })?;
        let entry_type = entry.header().entry_type();
        if matches!(
            entry_type,
            tar::EntryType::XHeader
                | tar::EntryType::XGlobalHeader
                | tar::EntryType::GNULongName
                | tar::EntryType::GNULongLink
        ) {
            continue;
        }
        let raw_path = String::from_utf8_lossy(&entry.path_bytes()).into_owned();
        let segments = match parse_entry_rel_path(&raw_path) {
            ParsedEntryPath::Safe(segs) => segs,
            ParsedEntryPath::RootSelf => continue,
            ParsedEntryPath::Unsafe(reason) => return Err(Error::invalid_input(reason)),
        };

        if !ctx.matches_selection(&segments) {
            continue;
        }

        if entry_type.is_symlink() || entry_type.is_hard_link() {
            return Err(Error::invalid_input(format!(
                "Archive contains unsupported link entry: '{raw_path}'"
            )));
        }

        let is_dir = entry_type.is_dir() || raw_path.ends_with('/') || raw_path.ends_with('\\');
        if is_dir {
            ctx.create_entry_directory(&segments)?;
        } else {
            total_written =
                total_written.saturating_add(ctx.write_entry_stream(&segments, &mut entry)?);
        }
    }
    Ok(total_written)
}

pub(crate) fn extract_archive_entries_sync(
    app: Option<&tauri::AppHandle>,
    archive_path: &str,
    entry_paths: Option<Vec<String>>,
    destination_dir: &str,
    overwrite: Option<bool>,
    operation_id: Option<String>,
) -> Result<u64, String> {
    let op_reg = OperationRegistration::register(operation_id.as_deref());
    let op_token = op_reg.as_ref().map(|r| r.token());
    if let Some(tok) = op_token {
        tok.checkpoint()
            .map_err(|msg| Error::new(ErrorCode::InternalError, msg).to_json())?;
    }

    let arch_path = Path::new(archive_path);
    if !arch_path.exists() || !arch_path.is_file() {
        return Err(Error::new(
            ErrorCode::ResourceNotFound,
            format!("Archive does not exist: {archive_path}"),
        )
        .to_json());
    }

    let dest_path = Path::new(destination_dir);
    if !dest_path.exists() {
        return Err(Error::new(
            ErrorCode::ResourceNotFound,
            format!("Destination directory does not exist: {destination_dir}"),
        )
        .to_json());
    }
    if !dest_path.is_dir() {
        return Err(Error::new(
            ErrorCode::InvalidInput,
            format!("Destination path is not a directory: {destination_dir}"),
        )
        .to_json());
    }

    let format = detect_archive_format(arch_path).map_err(|e| e.to_json())?;

    let selected: Option<Vec<Vec<String>>> = match entry_paths {
        Some(list) if !list.is_empty() => {
            let mut parsed_list = Vec::with_capacity(list.len());
            let mut seen = HashSet::new();
            for raw in list {
                let norm =
                    parse_requested_entry_path(&raw, archive_path).map_err(|e| e.to_json())?;
                if seen.insert(norm.clone()) {
                    parsed_list.push(norm.split('/').map(String::from).collect());
                }
            }
            Some(parsed_list)
        }
        _ => None,
    };

    let mut ctx = ExtractionContext::new(
        app,
        operation_id,
        op_token,
        dest_path.to_path_buf(),
        overwrite.unwrap_or(false),
        selected,
    );
    ctx.emit_progress(None, true);

    let extract_res: Result<u64, Error> = match format {
        ArchiveFormat::Zip => (|| {
            let file = File::open(arch_path).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open zip archive: {e}"),
                )
            })?;
            let mut archive = zip::ZipArchive::new(BufReader::new(file)).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to read zip archive: {e}"),
                )
            })?;

            let mut matched: Vec<(usize, Vec<String>, bool, u64)> = Vec::new();
            let mut total_bytes = 0u64;
            let mut total_files = 0u64;

            for i in 0..archive.len() {
                let entry = archive.by_index_raw(i).map_err(|e| {
                    Error::new(
                        ErrorCode::InternalError,
                        format!("Failed to inspect zip entry #{i}: {e}"),
                    )
                })?;
                let raw_name = entry.name().to_string();
                let segments = match parse_entry_rel_path(&raw_name) {
                    ParsedEntryPath::Safe(segs) => segs,
                    ParsedEntryPath::RootSelf => continue,
                    ParsedEntryPath::Unsafe(reason) => return Err(Error::invalid_input(reason)),
                };
                if !ctx.matches_selection(&segments) {
                    continue;
                }
                let is_unix_symlink = entry
                    .unix_mode()
                    .map(|mode| (mode & 0o170000) == 0o120000)
                    .unwrap_or(false);
                if entry.is_symlink() || is_unix_symlink {
                    return Err(Error::invalid_input(format!(
                        "Zip archive contains unsupported symbolic link entry: '{raw_name}'"
                    )));
                }
                let is_dir = entry.is_dir() || raw_name.ends_with('/') || raw_name.ends_with('\\');
                let size = if is_dir { 0 } else { entry.size() };
                if !is_dir {
                    total_bytes = total_bytes.saturating_add(size);
                    total_files += 1;
                }
                matched.push((i, segments, is_dir, size));
            }

            ctx.bytes_total = Some(total_bytes);
            ctx.items_total = Some(total_files);
            ctx.emit_progress(None, true);

            let mut written = 0u64;
            for (idx, segments, is_dir, _) in matched {
                if is_dir {
                    ctx.create_entry_directory(&segments)?;
                } else {
                    let mut zf = archive.by_index(idx).map_err(|e| {
                        Error::new(
                            ErrorCode::InternalError,
                            format!("Failed to read zip entry #{idx}: {e}"),
                        )
                    })?;
                    written = written.saturating_add(ctx.write_entry_stream(&segments, &mut zf)?);
                }
            }
            Ok(written)
        })(),
        ArchiveFormat::Tar => (|| {
            let file = File::open(arch_path).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open tar archive: {e}"),
                )
            })?;
            extract_tar_stream(BufReader::new(file), &mut ctx)
        })(),
        ArchiveFormat::TarGz => (|| {
            let file = File::open(arch_path).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open tar.gz archive: {e}"),
                )
            })?;
            let gz = MultiGzDecoder::new(BufReader::new(file));
            extract_tar_stream(gz, &mut ctx)
        })(),
        ArchiveFormat::TarZst => (|| {
            let file = File::open(arch_path).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open tar.zst archive: {e}"),
                )
            })?;
            let zst = zstd::stream::read::Decoder::new(BufReader::new(file)).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to initialize zstd decoder: {e}"),
                )
            })?;
            extract_tar_stream(zst, &mut ctx)
        })(),
        ArchiveFormat::SevenZ => (|| {
            let mut file = File::open(arch_path).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open 7z archive: {e}"),
                )
            })?;
            let len = file.metadata().map(|m| m.len()).unwrap_or(0);
            let archive = sevenz_rust::Archive::read(&mut file, len, &[]).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to read 7z archive header: {e}"),
                )
            })?;

            let mut matched_dirs: Vec<Vec<String>> = Vec::new();
            let mut matched_empty_files: Vec<Vec<String>> = Vec::new();
            let mut matched_stream_files: HashMap<usize, Vec<String>> = HashMap::new();
            let mut needed_folders: BTreeMap<usize, usize> = BTreeMap::new(); // folder_idx -> max_file_idx
            let mut total_bytes = 0u64;
            let mut total_files = 0u64;

            for (idx, entry) in archive.files.iter().enumerate() {
                if entry.is_anti_item {
                    continue;
                }
                let segments = match parse_entry_rel_path(&entry.name) {
                    ParsedEntryPath::Safe(segs) => segs,
                    ParsedEntryPath::RootSelf => continue,
                    ParsedEntryPath::Unsafe(reason) => return Err(Error::invalid_input(reason)),
                };
                if !ctx.matches_selection(&segments) {
                    continue;
                }
                let is_dir =
                    entry.is_directory || entry.name.ends_with('/') || entry.name.ends_with('\\');
                if is_dir {
                    matched_dirs.push(segments);
                } else {
                    total_bytes = total_bytes.saturating_add(entry.size);
                    total_files += 1;
                    if let Some(folder_idx) = archive
                        .stream_map
                        .file_folder_index
                        .get(idx)
                        .copied()
                        .flatten()
                    {
                        needed_folders
                            .entry(folder_idx)
                            .and_modify(|max_idx| *max_idx = (*max_idx).max(idx))
                            .or_insert(idx);
                        matched_stream_files.insert(idx, segments);
                    } else {
                        matched_empty_files.push(segments);
                    }
                }
            }

            ctx.bytes_total = Some(total_bytes);
            ctx.items_total = Some(total_files);
            ctx.emit_progress(None, true);

            for dir_segs in &matched_dirs {
                ctx.create_entry_directory(dir_segs)?;
            }

            let mut written = 0u64;
            for empty_segs in &matched_empty_files {
                let mut empty_reader: &[u8] = &[];
                written =
                    written.saturating_add(ctx.write_entry_stream(empty_segs, &mut empty_reader)?);
            }

            for (folder_idx, max_needed_idx) in needed_folders {
                let start_idx = archive.stream_map.folder_first_file_index[folder_idx];
                let mut cur_idx = start_idx;
                let mut write_err: Option<Error> = None;

                let block_dec =
                    sevenz_rust::BlockDecoder::new(folder_idx, &archive, &[], &mut file);
                let dec_res = block_dec.for_each_entries(&mut |_entry, reader| {
                    let this_idx = cur_idx;
                    cur_idx += 1;
                    if let Some(segs) = matched_stream_files.get(&this_idx) {
                        match ctx.write_entry_stream(segs, reader) {
                            Ok(n) => {
                                written = written.saturating_add(n);
                            }
                            Err(e) => {
                                write_err = Some(e);
                                return Ok(false);
                            }
                        }
                    } else if this_idx < max_needed_idx {
                        io::copy(reader, &mut io::sink()).map_err(sevenz_rust::Error::io)?;
                    }
                    Ok(this_idx < max_needed_idx)
                });

                if let Some(err) = write_err {
                    return Err(err);
                }
                dec_res.map_err(|e| {
                    Error::new(
                        ErrorCode::InternalError,
                        format!("Failed to extract 7z block #{folder_idx}: {e}"),
                    )
                })?;
            }

            Ok(written)
        })(),
        ArchiveFormat::SingleGz => (|| {
            let virtual_name = single_stream_virtual_name(arch_path, format);
            let segments = vec![virtual_name];
            if !ctx.matches_selection(&segments) {
                return Ok(0);
            }
            ctx.items_total = Some(1);
            let file = File::open(arch_path).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open gzip file: {e}"),
                )
            })?;
            let mut gz = MultiGzDecoder::new(BufReader::new(file));
            ctx.write_entry_stream(&segments, &mut gz)
        })(),
        ArchiveFormat::SingleZst => (|| {
            let virtual_name = single_stream_virtual_name(arch_path, format);
            let segments = vec![virtual_name];
            if !ctx.matches_selection(&segments) {
                return Ok(0);
            }
            ctx.items_total = Some(1);
            let file = File::open(arch_path).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to open zstd file: {e}"),
                )
            })?;
            let mut zst = zstd::stream::read::Decoder::new(BufReader::new(file)).map_err(|e| {
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to initialize zstd decoder: {e}"),
                )
            })?;
            ctx.write_entry_stream(&segments, &mut zst)
        })(),
    };

    let total = extract_res.map_err(|e| e.to_json())?;
    ctx.emit_progress(None, true);
    Ok(total)
}

async fn run_archive_blocking<T, F>(job: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tokio::task::spawn_blocking(job).await.map_err(|err| {
        log_error!("Blocking archive task failed: {}", err);
        Error::new(
            ErrorCode::InternalError,
            format!("Background archive task failed: {err}"),
        )
        .to_json()
    })?
}

#[tauri::command]
pub async fn list_archive_directory(
    archive_path: String,
    inner_path: Option<String>,
) -> Result<String, String> {
    run_archive_blocking(move || list_archive_directory_sync(&archive_path, inner_path.as_deref()))
        .await
}

#[tauri::command]
pub async fn read_archive_text_window(
    archive_path: String,
    entry_path: String,
    offset: Option<u64>,
    max_bytes: Option<usize>,
) -> Result<TextFileWindow, String> {
    run_archive_blocking(move || {
        read_archive_text_window_sync(&archive_path, &entry_path, offset, max_bytes)
    })
    .await
}

#[tauri::command]
pub async fn extract_archive_entries(
    app: tauri::AppHandle,
    archive_path: String,
    entry_paths: Option<Vec<String>>,
    destination_dir: String,
    overwrite: Option<bool>,
    operation_id: Option<String>,
) -> Result<u64, String> {
    run_archive_blocking(move || {
        extract_archive_entries_sync(
            Some(&app),
            &archive_path,
            entry_paths,
            &destination_dir,
            overwrite,
            operation_id,
        )
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;
    use tempfile::tempdir;
    use zip::write::FileOptions;

    fn build_sample_payload() -> String {
        let mut s = String::new();
        for i in 0..800 {
            s.push_str(&format!("LINE-{i:04}: SELECT * FROM pg_stat_activity;\n"));
        }
        s
    }

    fn create_test_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let file = File::create(path).unwrap();
        let mut writer = zip::ZipWriter::new(file);
        let opts: FileOptions<()> =
            FileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        for (name, data) in entries {
            if name.ends_with('/') {
                writer.add_directory(*name, opts).unwrap();
            } else {
                writer.start_file(*name, opts).unwrap();
                writer.write_all(data).unwrap();
            }
        }
        writer.finish().unwrap();
    }

    fn write_tar_entries<W: Write>(builder: &mut tar::Builder<W>, entries: &[(&str, &[u8])]) {
        for (name, data) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o644);
            header.set_mtime(1_750_000_000);
            header.set_cksum();
            // Write raw path bytes into header when testing unsafe '../' entries too
            if name.contains("..") {
                let path_bytes = name.as_bytes();
                let header_bytes = header.as_mut_bytes();
                header_bytes[..path_bytes.len()].copy_from_slice(path_bytes);
                header.set_cksum();
                builder.append(&header, *data).unwrap();
            } else {
                builder.append_data(&mut header, *name, *data).unwrap();
            }
        }
    }

    fn create_test_tar_gz(path: &Path, entries: &[(&str, &[u8])]) {
        let file = File::create(path).unwrap();
        let enc = GzEncoder::new(file, Compression::fast());
        let mut builder = tar::Builder::new(enc);
        write_tar_entries(&mut builder, entries);
        let enc = builder.into_inner().unwrap();
        enc.finish().unwrap();
    }

    fn create_test_tar_zst(path: &Path, entries: &[(&str, &[u8])]) {
        let file = File::create(path).unwrap();
        let enc = zstd::stream::write::Encoder::new(file, 1).unwrap();
        let mut builder = tar::Builder::new(enc);
        write_tar_entries(&mut builder, entries);
        let enc = builder.into_inner().unwrap();
        enc.finish().unwrap();
    }

    fn create_test_7z(path: &Path, entries: &[(&str, &[u8])]) {
        let mut sz = sevenz_rust::SevenZWriter::create(path).unwrap();
        for (name, data) in entries {
            let mut entry = sevenz_rust::SevenZArchiveEntry::default();
            entry.name = (*name).to_string();
            entry.is_directory = name.ends_with('/');
            if entry.is_directory {
                sz.push_archive_entry::<&[u8]>(entry, None).unwrap();
            } else {
                sz.push_archive_entry(entry, Some(*data)).unwrap();
            }
        }
        sz.finish().unwrap();
    }

    #[test]
    fn test_zip_listing_text_window_and_selective_extraction() {
        let dir = tempdir().unwrap();
        let zip_path = dir.path().join("bundle.zip");
        let big_log = build_sample_payload();
        create_test_zip(
            &zip_path,
            &[
                ("readme.txt", b"root readme"),
                ("logs/pg/postgresql.log", big_log.as_bytes()),
                ("logs/pg/pg_hba.conf", b"local all all trust\n"),
                ("logs/app/server.log", b"server started\n"),
            ],
        );

        let zip_str = zip_path.to_string_lossy().into_owned();

        // 1. Root listing synthesizes implicit `logs` dir with accurate immediate child counts
        let root_json = list_archive_directory_sync(&zip_str, None).unwrap();
        let root_entries: Entries = serde_json::from_str(&root_json).unwrap();
        assert_eq!(root_entries.directories.len(), 1);
        assert_eq!(root_entries.directories[0].name, "logs");
        assert_eq!(
            root_entries.directories[0].path,
            format!("archive:{zip_str}::/logs")
        );
        assert_eq!(root_entries.directories[0].sub_dir_count, 2); // pg, app
        assert_eq!(root_entries.directories[0].sub_file_count, 0);
        assert_eq!(root_entries.files.len(), 1);
        assert_eq!(root_entries.files[0].name, "readme.txt");
        assert_eq!(root_entries.files[0].size_in_bytes, 11);

        // 2. Nested listing `logs/pg`
        let pg_json = list_archive_directory_sync(&zip_str, Some("logs/pg")).unwrap();
        let pg_entries: Entries = serde_json::from_str(&pg_json).unwrap();
        assert!(pg_entries.directories.is_empty());
        assert_eq!(pg_entries.files.len(), 2);
        assert_eq!(pg_entries.files[0].name, "pg_hba.conf");
        assert_eq!(pg_entries.files[1].name, "postgresql.log");
        assert_eq!(
            pg_entries.files[1].path,
            format!("archive:{zip_str}::/logs/pg/postgresql.log")
        );

        // 3. Streaming text window with non-zero byte offset
        let offset = 512u64;
        let win = read_archive_text_window_sync(
            &zip_str,
            "logs/pg/postgresql.log",
            Some(offset),
            Some(4096),
        )
        .unwrap();
        assert!(win.is_large_readonly);
        assert_eq!(win.total_bytes, big_log.len() as u64);
        assert_eq!(win.offset, offset);
        assert_eq!(win.bytes_read, 4096);
        assert_eq!(win.text, &big_log[512..512 + 4096]);

        // 4. Selective extraction of a single nested file strips `logs/pg` -> `<dest>/postgresql.log`
        let out_single = dir.path().join("out_single");
        fs::create_dir(&out_single).unwrap();
        let extracted_bytes = extract_archive_entries_sync(
            None,
            &zip_str,
            Some(vec!["logs/pg/postgresql.log".to_string()]),
            &out_single.to_string_lossy(),
            Some(false),
            None,
        )
        .unwrap();
        assert_eq!(extracted_bytes, big_log.len() as u64);
        assert_eq!(
            fs::read_to_string(out_single.join("postgresql.log")).unwrap(),
            big_log
        );
        assert!(!out_single.join("logs").exists());

        // 5. Selective extraction of nested folder `logs/pg` strips `logs` -> `<dest>/pg/...`
        let out_folder = dir.path().join("out_folder");
        fs::create_dir(&out_folder).unwrap();
        extract_archive_entries_sync(
            None,
            &zip_str,
            Some(vec!["logs/pg".to_string()]),
            &out_folder.to_string_lossy(),
            Some(false),
            None,
        )
        .unwrap();
        assert!(out_folder.join("pg").join("postgresql.log").is_file());
        assert!(out_folder.join("pg").join("pg_hba.conf").is_file());
        assert!(!out_folder.join("app").exists());
    }

    #[test]
    fn test_tar_gz_and_tar_zst_implicit_dirs_window_and_extraction() {
        let dir = tempdir().unwrap();
        let tgz_path = dir.path().join("export.tar.gz");
        let tzst_path = dir.path().join("export.tar.zst");
        let sql_payload = build_sample_payload();

        let sample_entries: &[(&str, &[u8])] = &[
            ("a/b/c.sql", sql_payload.as_bytes()),
            ("a/b/meta.json", b"{\"ok\":true}"),
        ];
        create_test_tar_gz(&tgz_path, sample_entries);
        create_test_tar_zst(&tzst_path, sample_entries);

        for arch in [&tgz_path, &tzst_path] {
            let arch_str = arch.to_string_lossy().into_owned();

            // Implicit top-level dir `a` -> `sub_dir_count == 1`, `sub_file_count == 0`
            let root: Entries =
                serde_json::from_str(&list_archive_directory_sync(&arch_str, None).unwrap())
                    .unwrap();
            assert_eq!(root.directories.len(), 1);
            assert_eq!(root.directories[0].name, "a");
            assert_eq!(root.directories[0].sub_dir_count, 1);
            assert_eq!(root.directories[0].sub_file_count, 0);

            // Implicit second-level dir `a/b` -> `sub_file_count == 2`
            let dir_a: Entries =
                serde_json::from_str(&list_archive_directory_sync(&arch_str, Some("a")).unwrap())
                    .unwrap();
            assert_eq!(dir_a.directories.len(), 1);
            assert_eq!(dir_a.directories[0].name, "b");
            assert_eq!(dir_a.directories[0].sub_file_count, 2);

            // Read window with offset 100
            let win = read_archive_text_window_sync(&arch_str, "a/b/c.sql", Some(100), Some(4096))
                .unwrap();
            assert_eq!(win.offset, 100);
            assert_eq!(win.bytes_read, 4096);
            assert_eq!(win.text, &sql_payload[100..100 + 4096]);
            assert!(win.is_large_readonly);

            // Whole archive extraction
            let dest = dir.path().join(format!(
                "out_{}",
                arch.file_name().unwrap().to_string_lossy()
            ));
            fs::create_dir(&dest).unwrap();
            extract_archive_entries_sync(
                None,
                &arch_str,
                None,
                &dest.to_string_lossy(),
                Some(false),
                None,
            )
            .unwrap();
            assert_eq!(
                fs::read_to_string(dest.join("a").join("b").join("c.sql")).unwrap(),
                sql_payload
            );
            assert_eq!(
                fs::read_to_string(dest.join("a").join("b").join("meta.json")).unwrap(),
                "{\"ok\":true}"
            );
        }
    }

    #[test]
    fn test_sevenz_and_single_gz_listing_window_and_extraction() {
        let dir = tempdir().unwrap();

        // 1. Test real .7z archive
        let sz_path = dir.path().join("logs.7z");
        let payload = build_sample_payload();
        create_test_7z(
            &sz_path,
            &[
                ("cluster/node1/pg.log", payload.as_bytes()),
                ("cluster/node2/pg.log", b"node2 ready\n"),
            ],
        );
        let sz_str = sz_path.to_string_lossy().into_owned();

        let root: Entries =
            serde_json::from_str(&list_archive_directory_sync(&sz_str, None).unwrap()).unwrap();
        assert_eq!(root.directories.len(), 1);
        assert_eq!(root.directories[0].name, "cluster");
        assert_eq!(root.directories[0].sub_dir_count, 2);

        let win =
            read_archive_text_window_sync(&sz_str, "cluster/node1/pg.log", Some(256), Some(4096))
                .unwrap();
        assert_eq!(win.text, &payload[256..256 + 4096]);
        assert!(win.is_large_readonly);

        let out_7z = dir.path().join("out_7z");
        fs::create_dir(&out_7z).unwrap();
        extract_archive_entries_sync(
            None,
            &sz_str,
            Some(vec!["cluster/node2".to_string()]),
            &out_7z.to_string_lossy(),
            Some(false),
            None,
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(out_7z.join("node2").join("pg.log")).unwrap(),
            "node2 ready\n"
        );
        assert!(!out_7z.join("node1").exists());

        // 2. Test single-stream .gz archive (exposes single virtual file stripped of .gz)
        let gz_path = dir.path().join("dump.sql.gz");
        {
            let f = File::create(&gz_path).unwrap();
            let mut enc = GzEncoder::new(f, Compression::fast());
            enc.write_all(payload.as_bytes()).unwrap();
            enc.finish().unwrap();
        }
        let gz_str = gz_path.to_string_lossy().into_owned();

        let gz_root: Entries =
            serde_json::from_str(&list_archive_directory_sync(&gz_str, None).unwrap()).unwrap();
        assert!(gz_root.directories.is_empty());
        assert_eq!(gz_root.files.len(), 1);
        assert_eq!(gz_root.files[0].name, "dump.sql");
        assert_eq!(gz_root.files[0].size_in_bytes, payload.len() as u64);

        let gz_win =
            read_archive_text_window_sync(&gz_str, "dump.sql", Some(64), Some(4096)).unwrap();
        assert_eq!(gz_win.text, &payload[64..64 + 4096]);
        assert_eq!(gz_win.total_bytes, payload.len() as u64);

        let out_gz = dir.path().join("out_gz");
        fs::create_dir(&out_gz).unwrap();
        extract_archive_entries_sync(
            None,
            &gz_str,
            None,
            &out_gz.to_string_lossy(),
            Some(false),
            None,
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(out_gz.join("dump.sql")).unwrap(),
            payload
        );
    }

    #[test]
    fn test_zip_slip_rejection_windows_sanitization_and_collision_autorenaming() {
        let dir = tempdir().unwrap();

        // 1. Zip-Slip archive with `../escape.txt`
        let evil_zip = dir.path().join("evil.zip");
        create_test_zip(
            &evil_zip,
            &[("safe.txt", b"ok"), ("../escape.txt", b"pwned")],
        );
        let evil_str = evil_zip.to_string_lossy().into_owned();

        // Listing ignores unsafe `../escape.txt` and rejects `..` in inner_path
        let listed: Entries =
            serde_json::from_str(&list_archive_directory_sync(&evil_str, None).unwrap()).unwrap();
        assert_eq!(listed.files.len(), 1);
        assert_eq!(listed.files[0].name, "safe.txt");
        assert!(list_archive_directory_sync(&evil_str, Some("../outside")).is_err());

        // Extraction strictly rejects the archive and never writes outside destination
        let dest = dir.path().join("nested_dest");
        fs::create_dir(&dest).unwrap();
        let res = extract_archive_entries_sync(
            None,
            &evil_str,
            None,
            &dest.to_string_lossy(),
            Some(false),
            None,
        );
        assert!(res.is_err());
        assert!(!dir.path().join("escape.txt").exists());

        // Requesting `../escape.txt` explicitly also fails immediately
        let res_req = extract_archive_entries_sync(
            None,
            &evil_str,
            Some(vec!["../escape.txt".to_string()]),
            &dest.to_string_lossy(),
            Some(false),
            None,
        );
        assert!(res_req.is_err());

        // 2. Windows-illegal characters & collision auto-renaming (`name (1).ext`)
        let special_zip = dir.path().join("special.zip");
        create_test_zip(
            &special_zip,
            &[
                ("report.txt", b"from archive v2"),
                ("logs/2026:12:27*query?.sql.", b"SELECT 1;"),
            ],
        );
        let special_str = special_zip.to_string_lossy().into_owned();

        let out_dir = dir.path().join("collision_dest");
        fs::create_dir(&out_dir).unwrap();
        // Pre-existing top-level file must NOT be clobbered when overwrite != Some(true)
        fs::write(out_dir.join("report.txt"), b"existing precious report").unwrap();

        extract_archive_entries_sync(
            None,
            &special_str,
            None,
            &out_dir.to_string_lossy(),
            Some(false),
            None,
        )
        .unwrap();

        assert_eq!(
            fs::read_to_string(out_dir.join("report.txt")).unwrap(),
            "existing precious report"
        );
        assert_eq!(
            fs::read_to_string(out_dir.join("report (1).txt")).unwrap(),
            "from archive v2"
        );
        assert_eq!(
            fs::read_to_string(out_dir.join("logs").join("2026_12_27_query_.sql_")).unwrap(),
            "SELECT 1;"
        );

        // 3. Leading slash & Windows drive prefix Zip-Slip rejection + mid-stream partial file cleanup
        assert!(matches!(
            parse_entry_rel_path("/etc/passwd"),
            ParsedEntryPath::Unsafe(_)
        ));
        assert!(matches!(
            parse_entry_rel_path("C:/Windows/win.ini"),
            ParsedEntryPath::Unsafe(_)
        ));
        assert!(matches!(
            parse_entry_rel_path("C:\\Windows\\win.ini"),
            ParsedEntryPath::Unsafe(_)
        ));

        // Corrupt .gz mid-stream must fail extraction and clean up the partial output file
        let broken_gz = dir.path().join("broken.log.gz");
        {
            let f = File::create(&broken_gz).unwrap();
            let mut enc = GzEncoder::new(f, Compression::fast());
            enc.write_all(b"partial log data before truncation")
                .unwrap();
            let mut finished = Vec::new();
            let mut vec_enc = GzEncoder::new(&mut finished, Compression::fast());
            vec_enc.write_all(&vec![b'A'; 65536]).unwrap();
            vec_enc.finish().unwrap();
            // Truncate gzip stream mid-payload so MultiGzDecoder fails mid-read
            fs::write(&broken_gz, &finished[..finished.len() / 2]).unwrap();
        }
        let broken_dest = dir.path().join("broken_dest");
        fs::create_dir(&broken_dest).unwrap();
        let broken_res = extract_archive_entries_sync(
            None,
            &broken_gz.to_string_lossy(),
            None,
            &broken_dest.to_string_lossy(),
            Some(false),
            None,
        );
        assert!(broken_res.is_err());
        assert!(
            !broken_dest.join("broken.log").exists(),
            "Partial output file must be removed when extraction fails mid-stream"
        );

        // Pre-start cancelled operation_id aborts extraction cleanly without touching existing target
        let cancel_zip = dir.path().join("cancel_test.zip");
        create_test_zip(&cancel_zip, &[("report.txt", b"NEW-ARCHIVE-DATA")]);
        let cancel_dest = dir.path().join("cancel_dest");
        fs::create_dir(&cancel_dest).unwrap();
        let existing_report = cancel_dest.join("report.txt");
        fs::write(&existing_report, b"KEEP-ORIGINAL").unwrap();

        crate::commands::operations_control::control_operation_sync(
            "op-archive-cancel-test",
            "cancel",
        )
        .unwrap();
        let cancel_res = extract_archive_entries_sync(
            None,
            &cancel_zip.to_string_lossy(),
            None,
            &cancel_dest.to_string_lossy(),
            Some(true),
            Some("op-archive-cancel-test".to_string()),
        );
        assert!(cancel_res.is_err());
        assert_eq!(fs::read(&existing_report).unwrap(), b"KEEP-ORIGINAL");
    }
}
