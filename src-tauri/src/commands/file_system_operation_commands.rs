use crate::commands::operations_control::{OperationRegistration, OperationToken};
use crate::commands::sftp_file_system_operation_commands::{
    copy_stream_with_progress_controlled, emit_operation_progress, OperationProgressPayload,
};
use crate::error_handling::{Error, ErrorCode};
use crate::models::{
    format_system_time, get_access_permission_number, get_access_permission_string, Entries,
};
use crate::{log_error, models};
use std::collections::HashSet;
use std::fs;
use std::fs::read_dir;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};
use zip::write::FileOptions;
use zip::ZipWriter;

/// Maximum number of `name (n)` collision retries before returning an error.
const MAX_UNIQUE_PATH_ATTEMPTS: u32 = 9999;

/// Maximum number of entries permitted when extracting a zip archive.
const MAX_UNZIP_ENTRIES: usize = 50_000;

/// Maximum total uncompressed bytes permitted when extracting a zip archive (512 MiB).
const MAX_UNZIP_TOTAL_BYTES: u64 = 512 * 1024 * 1024;

/// Short retry backoff delays (ms) for transient Windows sharing/lock violations
/// (e.g. Windows Defender or Search Indexer briefly holding a newly created file).
#[cfg(target_os = "windows")]
const SHARING_VIOLATION_RETRY_DELAYS_MS: [u64; 3] = [50, 100, 180];

#[cfg(any(target_os = "windows", test))]
const WIN32_ERROR_SHARING_VIOLATION: i32 = 32;
#[cfg(any(target_os = "windows", test))]
const WIN32_ERROR_LOCK_VIOLATION: i32 = 33;

#[cfg(any(target_os = "windows", test))]
pub(crate) fn is_sharing_violation_io_error(err: &std::io::Error) -> bool {
    matches!(
        err.raw_os_error(),
        Some(WIN32_ERROR_SHARING_VIOLATION) | Some(WIN32_ERROR_LOCK_VIOLATION)
    )
}

#[cfg(any(target_os = "windows", test))]
fn retry_io_with_delays<T, F>(mut op: F, delays_ms: &[u64]) -> std::io::Result<T>
where
    F: FnMut() -> std::io::Result<T>,
{
    let mut attempt = 0usize;
    loop {
        match op() {
            Ok(val) => return Ok(val),
            Err(err) if is_sharing_violation_io_error(&err) && attempt < delays_ms.len() => {
                std::thread::sleep(Duration::from_millis(delays_ms[attempt]));
                attempt += 1;
            }
            Err(err) => return Err(err),
        }
    }
}

pub(crate) fn retry_io_on_sharing_violation<T, F>(mut op: F) -> std::io::Result<T>
where
    F: FnMut() -> std::io::Result<T>,
{
    #[cfg(target_os = "windows")]
    {
        retry_io_with_delays(&mut op, &SHARING_VIOLATION_RETRY_DELAYS_MS)
    }
    #[cfg(not(target_os = "windows"))]
    {
        op()
    }
}

pub(crate) fn fs_rename_with_retry<P: AsRef<Path>, Q: AsRef<Path>>(
    from: P,
    to: Q,
) -> std::io::Result<()> {
    let from_ref = from.as_ref();
    let to_ref = to.as_ref();
    retry_io_on_sharing_violation(|| fs::rename(from_ref, to_ref))
}

pub(crate) fn fs_remove_file_with_retry<P: AsRef<Path>>(path: P) -> std::io::Result<()> {
    let path_ref = path.as_ref();
    retry_io_on_sharing_violation(|| fs::remove_file(path_ref))
}

#[allow(dead_code)]
pub(crate) fn fs_remove_dir_all_with_retry<P: AsRef<Path>>(path: P) -> std::io::Result<()> {
    let path_ref = path.as_ref();
    retry_io_on_sharing_violation(|| fs::remove_dir_all(path_ref))
}

#[cfg(target_os = "windows")]
fn is_trash_sharing_violation(err: &trash::Error) -> bool {
    if let trash::Error::Os { code, .. } = err {
        let ucode = *code as u32;
        // Win32 32 / 33, HRESULT_FROM_WIN32(32/33) = 0x80070020/21, COPYENGINE_E_SHARING_VIOLATION = 0x80270027
        if *code == WIN32_ERROR_SHARING_VIOLATION
            || *code == WIN32_ERROR_LOCK_VIOLATION
            || ucode == 0x8007_0020
            || ucode == 0x8007_0021
            || ucode == 0x8027_0027
        {
            return true;
        }
    }
    let lower = err.to_string().to_ascii_lowercase();
    lower.contains("os error 32")
        || lower.contains("os error 33")
        || lower.contains("0x80070020")
        || lower.contains("0x80070021")
        || lower.contains("0x80270027")
        || lower.contains("being used by another process")
}

#[cfg(target_os = "windows")]
pub(crate) fn trash_delete_with_retry(path: &str) -> Result<(), String> {
    let mut attempt = 0usize;
    loop {
        match trash::delete(path) {
            Ok(()) => return Ok(()),
            Err(err) => {
                let is_sharing = is_trash_sharing_violation(&err);
                if is_sharing && attempt < SHARING_VIOLATION_RETRY_DELAYS_MS.len() {
                    std::thread::sleep(Duration::from_millis(
                        SHARING_VIOLATION_RETRY_DELAYS_MS[attempt],
                    ));
                    attempt += 1;
                    continue;
                }
                let raw = err.to_string();
                if is_sharing
                    && !raw.to_ascii_lowercase().contains("os error 32")
                    && !raw
                        .to_ascii_lowercase()
                        .contains("being used by another process")
                {
                    return Err(format!(
                        "{raw} (os error 32: The process cannot access the file because it is being used by another process)"
                    ));
                }
                return Err(raw);
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn trash_delete_all_with_retry(paths: &[String]) -> Result<(), String> {
    let mut attempt = 0usize;
    loop {
        match trash::delete_all(paths) {
            Ok(()) => return Ok(()),
            Err(err) => {
                let is_sharing = is_trash_sharing_violation(&err);
                if is_sharing && attempt < SHARING_VIOLATION_RETRY_DELAYS_MS.len() {
                    std::thread::sleep(Duration::from_millis(
                        SHARING_VIOLATION_RETRY_DELAYS_MS[attempt],
                    ));
                    attempt += 1;
                    continue;
                }
                let raw = err.to_string();
                if is_sharing
                    && !raw.to_ascii_lowercase().contains("os error 32")
                    && !raw
                        .to_ascii_lowercase()
                        .contains("being used by another process")
                {
                    return Err(format!(
                        "{raw} (os error 32: The process cannot access the file because it is being used by another process)"
                    ));
                }
                return Err(raw);
            }
        }
    }
}

static ATOMIC_TEMP_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

pub(crate) fn build_sibling_temp_path(dst_path: &Path, tag: &str) -> PathBuf {
    let parent = dst_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let raw_name = dst_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    // Truncate long base filename safely on a UTF-8 char boundary so component stays < 255 bytes
    let mut prefix = raw_name.as_str();
    if prefix.len() > 160 {
        let mut cut = 160;
        while cut > 0 && !prefix.is_char_boundary(cut) {
            cut -= 1;
        }
        prefix = &prefix[..cut];
    }
    let pid = std::process::id();
    let seq = ATOMIC_TEMP_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    parent.join(format!(".{prefix}.{tag}-{pid}-{seq}"))
}

pub(crate) struct TempSiblingGuard {
    pub path: PathBuf,
    pub armed: bool,
}

impl TempSiblingGuard {
    pub fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    pub fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempSiblingGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs_remove_file_with_retry(&self.path);
        }
    }
}

#[cfg(target_os = "windows")]
fn encode_win32_move_path(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .map(|ch| if ch == b'/' as u16 { b'\\' as u16 } else { ch })
        .collect();
    if wide.len() >= 245 && path.is_absolute() && !wide.starts_with(&[b'\\' as u16, b'\\' as u16]) {
        let mut prefixed = Vec::with_capacity(wide.len() + 5);
        prefixed.extend_from_slice(&[b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16]);
        prefixed.extend_from_slice(&wide);
        prefixed.push(0);
        return prefixed;
    }
    let mut out = Vec::with_capacity(wide.len() + 1);
    out.extend_from_slice(&wide);
    out.push(0);
    out
}

/// Atomically moves `tmp_path` into `dst_path`.
/// Uses `MoveFileExW(..., MOVEFILE_REPLACE_EXISTING)` on Windows when `overwrite` is true,
/// and `fs::rename` on Unix, retrying briefly on transient Windows sharing violations.
pub(crate) fn atomic_swap_temp_file(
    tmp_path: &Path,
    dst_path: &Path,
    overwrite: bool,
) -> std::io::Result<()> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING};
        let src_w = encode_win32_move_path(tmp_path);
        let dst_w = encode_win32_move_path(dst_path);
        let flags = if overwrite {
            MOVEFILE_REPLACE_EXISTING
        } else {
            0
        };
        retry_io_on_sharing_violation(|| {
            // SAFETY: `src_w` and `dst_w` are NUL-terminated UTF-16 path buffers valid for the call.
            let ok = unsafe { MoveFileExW(src_w.as_ptr(), dst_w.as_ptr(), flags) };
            if ok != 0 {
                Ok(())
            } else {
                Err(std::io::Error::last_os_error())
            }
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        if !overwrite && fs::symlink_metadata(dst_path).is_ok() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                format!("Destination already exists: {}", dst_path.display()),
            ));
        }
        fs::rename(tmp_path, dst_path)
    }
}

/// Streams `reader` into a sibling temporary file in `dst_path`'s directory, preserves `src_mtime`
/// if provided, flushes and closes the handle, and atomically swaps into `dst_path` ONLY after
/// 100% completion. Deletes the sibling temporary file immediately on error or cancellation.
pub(crate) fn stream_reader_to_atomic_file<R: Read + ?Sized, F>(
    reader: &mut R,
    dst_path: &Path,
    overwrite: bool,
    src_mtime: Option<std::time::SystemTime>,
    temp_tag: &str,
    token: Option<&OperationToken>,
    on_chunk: F,
) -> Result<u64, String>
where
    F: FnMut(u64),
{
    if let Some(tok) = token {
        tok.checkpoint()?;
    }

    let tmp_path = build_sibling_temp_path(dst_path, temp_tag);
    let mut tmp_file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp_path)
        .map_err(|e| {
            format!(
                "Failed to create temporary file '{}': {e}",
                tmp_path.display()
            )
        })?;
    let mut cleanup_guard = TempSiblingGuard::new(tmp_path);

    let mut sized_reader = &mut *reader;
    let written =
        copy_stream_with_progress_controlled(&mut sized_reader, &mut tmp_file, token, on_chunk)?;

    tmp_file
        .flush()
        .map_err(|e| format!("Failed to flush temporary file: {e}"))?;
    if let Some(mtime) = src_mtime {
        let _ = tmp_file.set_modified(mtime);
    }
    drop(tmp_file);

    if let Some(tok) = token {
        tok.checkpoint()?;
    }

    atomic_swap_temp_file(&cleanup_guard.path, dst_path, overwrite).map_err(|e| {
        format!(
            "Failed to finalize destination file '{}': {e}",
            dst_path.display()
        )
    })?;
    cleanup_guard.disarm();
    Ok(written)
}

/// Runs a blocking filesystem closure on Tokio's blocking thread pool.
async fn run_blocking<T, F>(job: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tokio::task::spawn_blocking(job).await.map_err(|err| {
        log_error!("Blocking filesystem task failed: {}", err);
        Error::new(
            ErrorCode::InternalError,
            format!("Background filesystem task failed: {err}"),
        )
        .to_json()
    })?
}

/// Validates that `name` is a single normal file or directory name with no path traversal,
/// directory separators, root/prefix components, or control characters.
fn validate_single_entry_name(name: &str) -> Result<(), Error> {
    if name.trim().is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
    {
        return Err(Error::new(
            ErrorCode::InvalidInput,
            format!("Invalid file or directory name: '{name}'"),
        ));
    }

    let mut components = Path::new(name).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => Ok(()),
        _ => Err(Error::new(
            ErrorCode::InvalidInput,
            format!("Invalid file or directory name: '{name}'"),
        )),
    }
}

static CHILD_COUNTS_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[cfg(target_os = "windows")]
mod win32_fast_dir {
    use super::*;
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::time::{SystemTime, UNIX_EPOCH};
    use windows_sys::Win32::Foundation::{
        ERROR_ACCESS_DENIED, ERROR_FILE_NOT_FOUND, ERROR_NO_MORE_FILES, FILETIME, HANDLE,
        INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FindClose, FindExInfoBasic, FindExSearchNameMatch, FindFirstFileExW, FindNextFileW,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_READONLY, FILE_ATTRIBUTE_REPARSE_POINT,
        FIND_FIRST_EX_LARGE_FETCH, WIN32_FIND_DATAW,
    };

    /// 100-nanosecond intervals between 1601-01-01 and 1970-01-01 UTC.
    const WINDOWS_EPOCH_OFFSET_TICKS: u64 = 116_444_736_000_000_000;

    pub(super) struct FindHandle(HANDLE);

    impl Drop for FindHandle {
        fn drop(&mut self) {
            if self.0 != INVALID_HANDLE_VALUE && self.0 != 0 {
                // SAFETY: `self.0` is a live search handle returned by `FindFirstFileExW`.
                unsafe {
                    FindClose(self.0);
                }
            }
        }
    }

    pub(super) fn build_search_pattern(dir: &Path) -> Vec<u16> {
        let mut wide: Vec<u16> = dir
            .as_os_str()
            .encode_wide()
            .map(|ch| if ch == b'/' as u16 { b'\\' as u16 } else { ch })
            .collect();

        while wide.len() > 1 && wide.last() == Some(&(b'\\' as u16)) {
            if wide.ends_with(&[b':' as u16, b'\\' as u16]) {
                break;
            }
            wide.pop();
        }

        if wide.last() != Some(&(b'\\' as u16)) {
            wide.push(b'\\' as u16);
        }
        wide.push(b'*' as u16);

        // Support paths near/beyond MAX_PATH by adding extended-length `\\?\` prefix when needed
        if wide.len() >= 240
            && dir.is_absolute()
            && !wide.starts_with(&[b'\\' as u16, b'\\' as u16])
        {
            let mut prefixed = Vec::with_capacity(wide.len() + 5);
            prefixed.extend_from_slice(&[b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16]);
            prefixed.extend_from_slice(&wide);
            prefixed.push(0);
            return prefixed;
        }

        wide.push(0);
        wide
    }

    fn try_open_find_handle(
        dir: &Path,
    ) -> Result<Option<(FindHandle, WIN32_FIND_DATAW)>, std::io::Error> {
        let pattern = build_search_pattern(dir);
        // SAFETY: `WIN32_FIND_DATAW` is a POD C struct safe to zero-initialize.
        let mut find_data: WIN32_FIND_DATAW = unsafe { std::mem::zeroed() };
        // SAFETY: `pattern` is NUL-terminated UTF-16 and `find_data` points to writable memory.
        let handle = unsafe {
            FindFirstFileExW(
                pattern.as_ptr(),
                FindExInfoBasic,
                (&mut find_data as *mut WIN32_FIND_DATAW).cast(),
                FindExSearchNameMatch,
                std::ptr::null(),
                FIND_FIRST_EX_LARGE_FETCH,
            )
        };

        if handle == INVALID_HANDLE_VALUE {
            let err = std::io::Error::last_os_error();
            match err.raw_os_error().map(|c| c as u32) {
                Some(ERROR_FILE_NOT_FOUND) | Some(ERROR_NO_MORE_FILES) => Ok(None),
                _ => Err(err),
            }
        } else {
            Ok(Some((FindHandle(handle), find_data)))
        }
    }

    fn resolve_readable_junction_target(dir: &Path) -> Option<PathBuf> {
        let raw_target = fs::read_link(dir).ok()?;
        let cleaned =
            if let Some(stripped) = raw_target.to_str().and_then(|s| s.strip_prefix(r"\??\")) {
                PathBuf::from(stripped)
            } else {
                raw_target
            };
        let resolved = if cleaned.is_relative() {
            dir.parent().unwrap_or(dir).join(cleaned)
        } else {
            cleaned
        };
        if resolved == dir || !resolved.is_dir() {
            return None;
        }
        Some(resolved)
    }

    pub(super) fn open_find_handle_with_junction_fallback(
        dir: &Path,
    ) -> Result<(PathBuf, Option<(FindHandle, WIN32_FIND_DATAW)>), std::io::Error> {
        match try_open_find_handle(dir) {
            Ok(found) => Ok((dir.to_path_buf(), found)),
            Err(err) if err.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) => {
                if let Some(target_dir) = resolve_readable_junction_target(dir) {
                    if let Ok(found) = try_open_find_handle(&target_dir) {
                        return Ok((target_dir, found));
                    }
                }
                Err(err)
            }
            Err(err) => Err(err),
        }
    }

    pub(super) fn step_find_next(handle: &FindHandle, find_data: &mut WIN32_FIND_DATAW) -> bool {
        // SAFETY: `handle.0` is a valid search handle and `find_data` is a valid mutable struct.
        unsafe { FindNextFileW(handle.0, find_data) != 0 }
    }

    pub(super) fn extract_entry_name(find_data: &WIN32_FIND_DATAW) -> Option<OsString> {
        let nul_pos = find_data
            .cFileName
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(find_data.cFileName.len());
        let slice = &find_data.cFileName[..nul_pos];
        if slice.is_empty() || slice == [b'.' as u16] || slice == [b'.' as u16, b'.' as u16] {
            return None;
        }
        Some(OsString::from_wide(slice))
    }

    pub(super) fn format_filetime_utc(ft: FILETIME) -> String {
        let ticks = ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64);
        if ticks == 0 {
            return "1970-01-01 00:00:00".to_string();
        }
        let sys_time: Option<SystemTime> = if ticks >= WINDOWS_EPOCH_OFFSET_TICKS {
            let unix_ticks = ticks - WINDOWS_EPOCH_OFFSET_TICKS;
            let secs = unix_ticks / 10_000_000;
            let nanos = ((unix_ticks % 10_000_000) * 100) as u32;
            UNIX_EPOCH.checked_add(Duration::new(secs, nanos))
        } else {
            let before_ticks = WINDOWS_EPOCH_OFFSET_TICKS - ticks;
            let secs = before_ticks / 10_000_000;
            let nanos = ((before_ticks % 10_000_000) * 100) as u32;
            UNIX_EPOCH.checked_sub(Duration::new(secs, nanos))
        };
        sys_time.map_or_else(|| "1970-01-01 00:00:00".to_string(), format_system_time)
    }

    pub(super) fn fast_windows_permissions(is_dir: bool, is_readonly: bool) -> (String, u32) {
        match (is_dir, is_readonly) {
            (true, true) => ("r-xr-xr-x".to_string(), 0o555),
            (true, false) => ("rwxr-xr-x".to_string(), 0o755),
            (false, true) => ("r--r--r--".to_string(), 0o444),
            (false, false) => ("rw-rw-rw-".to_string(), 0o666),
        }
    }

    pub(super) fn count_subentries_win32(
        dir_path: &Path,
        cancel_gen: Option<u64>,
    ) -> Option<(usize, usize)> {
        if let Some(expected_gen) = cancel_gen {
            if CHILD_COUNTS_GEN.load(std::sync::atomic::Ordering::Relaxed) != expected_gen {
                return None;
            }
        }

        let (enum_dir, opened) = match open_find_handle_with_junction_fallback(dir_path) {
            Ok(res) => res,
            Err(_) => return Some((0, 0)),
        };
        let (handle, mut find_data) = match opened {
            Some(pair) => pair,
            None => return Some((0, 0)),
        };

        let mut file_count = 0usize;
        let mut dir_count = 0usize;
        let mut seen = 0usize;

        loop {
            seen += 1;
            if let Some(expected_gen) = cancel_gen {
                if seen.is_multiple_of(256)
                    && CHILD_COUNTS_GEN.load(std::sync::atomic::Ordering::Relaxed) != expected_gen
                {
                    return None;
                }
            }

            if let Some(os_name) = extract_entry_name(&find_data) {
                let attrs = find_data.dwFileAttributes;
                if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                    let inspect_path = enum_dir.join(&os_name);
                    match fs::metadata(&inspect_path) {
                        Ok(md) if md.is_dir() => dir_count += 1,
                        _ => file_count += 1,
                    }
                } else if (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 {
                    dir_count += 1;
                } else {
                    file_count += 1;
                }
            }

            if !step_find_next(&handle, &mut find_data) {
                break;
            }
        }

        Some((file_count, dir_count))
    }

    pub(super) fn read_directory_entries_win32(
        path_obj: &Path,
        skip_child_counts: bool,
    ) -> Result<Entries, String> {
        let (enum_dir, opened) =
            open_find_handle_with_junction_fallback(path_obj).map_err(|err| {
                log_error!("Failed to read directory: {}", err);
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to read directory: {err}"),
                )
                .to_json()
            })?;

        let mut directories = Vec::new();
        let mut files = Vec::new();

        let (handle, mut find_data) = match opened {
            Some(pair) => pair,
            None => return Ok(Entries { directories, files }),
        };

        let used_junction_fallback = enum_dir != path_obj;

        loop {
            if let Some(os_name) = extract_entry_name(&find_data) {
                let path_of_entry = path_obj.join(&os_name);
                let inspect_path = if used_junction_fallback {
                    enum_dir.join(&os_name)
                } else {
                    path_of_entry.clone()
                };
                let name = os_name.to_string_lossy().into_owned();
                let entry_path_str = path_of_entry.to_string_lossy().into_owned();
                let attrs = find_data.dwFileAttributes;

                if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                    let sym_meta = match fs::symlink_metadata(&inspect_path) {
                        Ok(md) => md,
                        Err(err) => {
                            log_error!(
                                "Skipping reparse entry with unreadable metadata ({}): {}",
                                path_of_entry.display(),
                                err
                            );
                            if !step_find_next(&handle, &mut find_data) {
                                break;
                            }
                            continue;
                        }
                    };

                    let is_symlink = sym_meta.file_type().is_symlink();
                    let (is_dir, is_file, metadata) = if is_symlink {
                        match fs::metadata(&inspect_path) {
                            Ok(target_md) => (target_md.is_dir(), !target_md.is_dir(), target_md),
                            // Broken symlink/junction: surface in UI as file entry with `is_symlink: true`
                            Err(_) => (false, true, sym_meta),
                        }
                    } else {
                        match fs::metadata(&inspect_path) {
                            Ok(md) => (md.is_dir(), md.is_file(), md),
                            Err(_) => (
                                (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0,
                                (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0,
                                sym_meta,
                            ),
                        }
                    };

                    if is_dir {
                        let (sub_file_count, sub_dir_count) = if skip_child_counts {
                            (0, 0)
                        } else {
                            count_subentries_single_pass(&inspect_path)
                        };
                        directories.push(models::Directory {
                            name,
                            path: entry_path_str,
                            is_symlink,
                            access_rights_as_string: get_access_permission_string(
                                metadata.permissions(),
                                true,
                            ),
                            access_rights_as_number: get_access_permission_number(
                                metadata.permissions(),
                                true,
                            ),
                            size_in_bytes: 0,
                            sub_file_count,
                            sub_dir_count,
                            created: metadata.created().map_or_else(
                                |_| "1970-01-01 00:00:00".to_string(),
                                format_system_time,
                            ),
                            last_modified: metadata.modified().map_or_else(
                                |_| "1970-01-01 00:00:00".to_string(),
                                format_system_time,
                            ),
                            accessed: metadata.accessed().map_or_else(
                                |_| "1970-01-01 00:00:00".to_string(),
                                format_system_time,
                            ),
                        });
                    } else if is_file {
                        files.push(models::File {
                            name,
                            path: entry_path_str,
                            is_symlink,
                            access_rights_as_string: get_access_permission_string(
                                metadata.permissions(),
                                false,
                            ),
                            access_rights_as_number: get_access_permission_number(
                                metadata.permissions(),
                                false,
                            ),
                            size_in_bytes: metadata.len(),
                            created: metadata.created().map_or_else(
                                |_| "1970-01-01 00:00:00".to_string(),
                                format_system_time,
                            ),
                            last_modified: metadata.modified().map_or_else(
                                |_| "1970-01-01 00:00:00".to_string(),
                                format_system_time,
                            ),
                            accessed: metadata.accessed().map_or_else(
                                |_| "1970-01-01 00:00:00".to_string(),
                                format_system_time,
                            ),
                        });
                    }
                } else {
                    let is_dir = (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;
                    let is_readonly = (attrs & FILE_ATTRIBUTE_READONLY) != 0;
                    let (access_rights_as_string, access_rights_as_number) =
                        fast_windows_permissions(is_dir, is_readonly);
                    let created = format_filetime_utc(find_data.ftCreationTime);
                    let last_modified = format_filetime_utc(find_data.ftLastWriteTime);
                    let accessed = format_filetime_utc(find_data.ftLastAccessTime);

                    if is_dir {
                        let (sub_file_count, sub_dir_count) = if skip_child_counts {
                            (0, 0)
                        } else {
                            count_subentries_single_pass(&inspect_path)
                        };
                        directories.push(models::Directory {
                            name,
                            path: entry_path_str,
                            is_symlink: false,
                            access_rights_as_string,
                            access_rights_as_number,
                            size_in_bytes: 0,
                            sub_file_count,
                            sub_dir_count,
                            created,
                            last_modified,
                            accessed,
                        });
                    } else {
                        let size_in_bytes = ((find_data.nFileSizeHigh as u64) << 32)
                            | (find_data.nFileSizeLow as u64);
                        files.push(models::File {
                            name,
                            path: entry_path_str,
                            is_symlink: false,
                            access_rights_as_string,
                            access_rights_as_number,
                            size_in_bytes,
                            created,
                            last_modified,
                            accessed,
                        });
                    }
                }
            }

            if !step_find_next(&handle, &mut find_data) {
                break;
            }
        }

        Ok(Entries { directories, files })
    }
}

#[cfg(not(target_os = "windows"))]
fn count_subentries_portable(dir_path: &Path, cancel_gen: Option<u64>) -> Option<(usize, usize)> {
    if let Some(expected_gen) = cancel_gen {
        if CHILD_COUNTS_GEN.load(std::sync::atomic::Ordering::Relaxed) != expected_gen {
            return None;
        }
    }

    let mut file_count = 0;
    let mut dir_count = 0;
    let mut seen = 0usize;

    if let Ok(entries) = fs::read_dir(dir_path) {
        for entry in entries.filter_map(Result::ok) {
            seen += 1;
            if let Some(expected_gen) = cancel_gen {
                if seen.is_multiple_of(256)
                    && CHILD_COUNTS_GEN.load(std::sync::atomic::Ordering::Relaxed) != expected_gen
                {
                    return None;
                }
            }
            if let Ok(ft) = entry.file_type() {
                if ft.is_dir() {
                    dir_count += 1;
                } else if ft.is_file() {
                    file_count += 1;
                } else if ft.is_symlink() {
                    match fs::metadata(entry.path()) {
                        Ok(md) if md.is_dir() => dir_count += 1,
                        _ => file_count += 1,
                    }
                }
            }
        }
    }

    Some((file_count, dir_count))
}

fn count_subentries_cancellable(
    dir_path: &Path,
    cancel_gen: Option<u64>,
) -> Option<(usize, usize)> {
    #[cfg(target_os = "windows")]
    {
        win32_fast_dir::count_subentries_win32(dir_path, cancel_gen)
    }
    #[cfg(not(target_os = "windows"))]
    {
        count_subentries_portable(dir_path, cancel_gen)
    }
}

/// Counts immediate files and subdirectories of `dir_path` in a single directory enumeration pass.
fn count_subentries_single_pass(dir_path: &Path) -> (usize, usize) {
    count_subentries_cancellable(dir_path, None).unwrap_or((0, 0))
}

/// Opens a file at the given path and returns its contents as a string.
/// Should only be used for text files.
///
/// # Arguments
///
/// * `path` - A string slice that holds the path to the file to be opened.
///
/// # Returns
///
/// * `Ok(String)` - If the file was successfully opened and read.
/// * `Err(String)` - If there was an error during the opening or reading process.
///
/// # Example
///
/// ```rust
/// let result = open_file("/path/to/file.txt").await;
/// match result {
///     Ok(contents) => println!("File contents: {}", contents),
///     Err(err) => println!("Error opening file: {}", err),
/// }
/// ```
#[allow(dead_code)] //remove once the command is used again
#[tauri::command]
pub async fn open_file(path: &str) -> Result<String, String> {
    let path_owned = path.to_string();
    run_blocking(move || {
        let path_obj = Path::new(&path_owned);

        if !path_obj.exists() {
            log_error!("File does not exist: {}", path_owned);
            return Err(Error::new(
                ErrorCode::ResourceNotFound,
                format!("File does not exist: {path_owned}"),
            )
            .to_json());
        }

        if !path_obj.is_file() {
            log_error!("Path is not a file: {}", path_owned);
            return Err(Error::new(
                ErrorCode::InvalidInput,
                format!("Path is not a file: {path_owned}"),
            )
            .to_json());
        }

        fs::read_to_string(&path_owned).map_err(|err| {
            log_error!("Failed to open file: {}", err);
            Error::new(
                ErrorCode::InternalError,
                format!("Failed to read file: {err}"),
            )
            .to_json()
        })
    })
    .await
}

#[cfg(target_os = "windows")]
fn open_path_with_shell_execute(path: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut std::ffi::c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    let normalized = path.replace('/', "\\");
    let operation: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
    let file: Vec<u16> = OsStr::new(&normalized)
        .encode_wide()
        .chain(Some(0))
        .collect();
    const SW_SHOWNORMAL: i32 = 1;

    // SAFETY: `operation` and `file` are valid NUL-terminated UTF-16 buffers for the call duration.
    let result = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            operation.as_ptr(),
            file.as_ptr(),
            ptr::null(),
            ptr::null(),
            SW_SHOWNORMAL,
        )
    };

    if result > 32 {
        Ok(())
    } else {
        Err(format!("ShellExecuteW failed with code {result}"))
    }
}

#[tauri::command]
pub async fn open_in_default_app(path: &str) -> Result<(), String> {
    let path_owned = path.to_string();
    run_blocking(move || {
        let path_obj = Path::new(&path_owned);

        if !path_obj.exists() {
            log_error!("File does not exist: {}", path_owned);
            return Err(Error::new(
                ErrorCode::ResourceNotFound,
                format!("File does not exist: {path_owned}"),
            )
            .to_json());
        }

        #[cfg(target_os = "windows")]
        let open_res = open_path_with_shell_execute(&path_owned);
        #[cfg(not(target_os = "windows"))]
        let open_res = open::that(&path_owned).map_err(|err| err.to_string());

        open_res.map_err(|err| {
            Error::new(
                ErrorCode::InternalError,
                format!("Failed to open file in default app: {err}"),
            )
            .to_json()
        })
    })
    .await
}

const TEXT_EDITOR_EDITABLE_LIMIT: u64 = 2 * 1024 * 1024;
pub(crate) const TEXT_EDITOR_DEFAULT_WINDOW: usize = 256 * 1024;

#[derive(Debug, serde::Serialize)]
pub struct TextFileWindow {
    pub text: String,
    pub total_bytes: u64,
    pub offset: u64,
    pub bytes_read: usize,
    pub is_large_readonly: bool,
    pub encoding: String,
}

pub(crate) fn decode_text_window_bytes(
    buf: Vec<u8>,
    total_bytes: u64,
    clamped_offset: u64,
    is_large_readonly: bool,
) -> TextFileWindow {
    let bytes_read = buf.len();
    let mut detector = chardetng::EncodingDetector::new();
    detector.feed(&buf, clamped_offset + (bytes_read as u64) >= total_bytes);
    let enc = detector.guess(None, true);
    let (decoded, _, _) = enc.decode(&buf);

    TextFileWindow {
        text: decoded.into_owned(),
        total_bytes,
        offset: clamped_offset,
        bytes_read,
        is_large_readonly,
        encoding: enc.name().to_string(),
    }
}

#[tauri::command]
pub async fn open_with_dialog(path: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let path_owned = path.to_string();
        run_blocking(move || {
            let path_obj = Path::new(&path_owned);
            if !path_obj.exists() || !path_obj.is_file() {
                return Err(Error::new(
                    ErrorCode::ResourceNotFound,
                    format!("File does not exist: {path_owned}"),
                )
                .to_json());
            }
            let normalized = path_owned.replace('/', "\\");
            std::process::Command::new("rundll32.exe")
                .args(["shell32.dll,OpenAs_RunDLL", &normalized])
                .spawn()
                .map_err(|err| {
                    Error::new(
                        ErrorCode::InternalError,
                        format!("Failed to launch Open With dialog: {err}"),
                    )
                    .to_json()
                })?;
            Ok(())
        })
        .await
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        Err("Open with dialog is only supported on Windows".to_string())
    }
}

fn read_text_file_window_sync(
    path: &str,
    offset: Option<u64>,
    max_bytes: Option<usize>,
) -> Result<TextFileWindow, String> {
    let path_obj = Path::new(path);
    if !path_obj.exists() {
        return Err(Error::new(
            ErrorCode::ResourceNotFound,
            format!("File does not exist: {path}"),
        )
        .to_json());
    }
    if !path_obj.is_file() {
        return Err(Error::new(
            ErrorCode::InvalidInput,
            format!("Path is not a file: {path}"),
        )
        .to_json());
    }

    let mut file = fs::File::open(path_obj).map_err(|err| {
        Error::new(
            ErrorCode::InternalError,
            format!("Failed to open file: {err}"),
        )
        .to_json()
    })?;
    let total_bytes = file.metadata().map(|m| m.len()).unwrap_or(0);
    let is_large_readonly = total_bytes > TEXT_EDITOR_EDITABLE_LIMIT;
    let requested_offset = offset.unwrap_or(0);
    let clamped_offset = requested_offset.min(total_bytes);

    let to_read: usize = if !is_large_readonly && clamped_offset == 0 {
        total_bytes as usize
    } else {
        max_bytes
            .unwrap_or(TEXT_EDITOR_DEFAULT_WINDOW)
            .clamp(4096, 1024 * 1024)
    };

    if clamped_offset > 0 {
        file.seek(SeekFrom::Start(clamped_offset)).map_err(|err| {
            Error::new(
                ErrorCode::InternalError,
                format!("Failed to seek file: {err}"),
            )
            .to_json()
        })?;
    }

    let mut buf = Vec::with_capacity(to_read.min(1024 * 1024));
    file.take(to_read as u64)
        .read_to_end(&mut buf)
        .map_err(|err| {
            Error::new(
                ErrorCode::InternalError,
                format!("Failed to read file window: {err}"),
            )
            .to_json()
        })?;

    Ok(decode_text_window_bytes(
        buf,
        total_bytes,
        clamped_offset,
        is_large_readonly,
    ))
}

#[tauri::command]
pub async fn read_text_file_window(
    path: String,
    offset: Option<u64>,
    max_bytes: Option<usize>,
) -> Result<TextFileWindow, String> {
    run_blocking(move || read_text_file_window_sync(&path, offset, max_bytes)).await
}

fn save_text_file_sync(path: &str, content: &str) -> Result<(), String> {
    let path_obj = Path::new(path);
    if path_obj.is_dir() {
        return Err(Error::new(
            ErrorCode::InvalidInput,
            format!("Path is a directory: {path}"),
        )
        .to_json());
    }
    let mut cursor = std::io::Cursor::new(content.as_bytes());
    stream_reader_to_atomic_file(&mut cursor, path_obj, true, None, "explr-tmp", None, |_| {})
        .map(|_| ())
        .map_err(|err| {
            Error::new(
                ErrorCode::InternalError,
                format!("Failed to save file: {err}"),
            )
            .to_json()
        })
}

#[tauri::command]
pub async fn save_text_file(path: String, content: String) -> Result<(), String> {
    run_blocking(move || save_text_file_sync(&path, &content)).await
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct DirectoryStats {
    pub size_in_bytes: u64,
    pub total_files: usize,
    pub total_folders: usize,
    pub truncated: bool,
}

static DIR_STATS_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn get_directory_stats_sync(
    path: &str,
    my_gen: u64,
    max_duration: std::time::Duration,
) -> Result<DirectoryStats, String> {
    let path_obj = Path::new(path);
    if !path_obj.exists() || !path_obj.is_dir() {
        return Err(Error::new(
            ErrorCode::ResourceNotFound,
            format!("Directory does not exist: {path}"),
        )
        .to_json());
    }

    let started = std::time::Instant::now();
    let mut size_in_bytes: u64 = 0;
    let mut total_files: usize = 0;
    let mut total_folders: usize = 0;
    let mut truncated = false;
    let mut seen: usize = 0;

    for entry_res in walkdir::WalkDir::new(path_obj)
        .min_depth(1)
        .follow_links(false)
        .into_iter()
    {
        seen += 1;
        if seen.is_multiple_of(256) {
            if DIR_STATS_GEN.load(std::sync::atomic::Ordering::Relaxed) != my_gen {
                truncated = true;
                break;
            }
            if started.elapsed() >= max_duration {
                truncated = true;
                break;
            }
        }

        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        let ft = entry.file_type();
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            total_folders += 1;
        } else if ft.is_file() {
            total_files += 1;
            if let Ok(meta) = entry.metadata() {
                size_in_bytes = size_in_bytes.saturating_add(meta.len());
            }
        }
    }

    Ok(DirectoryStats {
        size_in_bytes,
        total_files,
        total_folders,
        truncated,
    })
}

#[tauri::command]
pub async fn get_directory_stats(path: String) -> Result<DirectoryStats, String> {
    let my_gen = DIR_STATS_GEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    run_blocking(move || {
        get_directory_stats_sync(&path, my_gen, std::time::Duration::from_secs(15))
    })
    .await
}

/// Opens a directory at the given path and returns its contents as a json string.
///
/// # Arguments
/// - `path` - A string slice that holds the path to the directory to be opened.
///
/// # Returns
/// - `Ok(Entries)` - If the directory was successfully opened and read.
/// - `Err(String)` - If there was an error during the opening or reading process.
///
/// # Example
/// ```rust
/// let result = open_directory("/path/to/directory").await;
/// match result {
///    Ok(entries) => {
///       for dir in entries.directories {
///          println!("Directory: {}", dir.name);
///       }
///      for file in entries.files {
///         println!("File: {}", file.name);
///      }
///   },
///   Err(err) => println!("Error opening directory: {}", err),
/// }
/// ```
#[tauri::command]
pub async fn open_directory(
    path: String,
    skip_child_counts: Option<bool>,
) -> Result<String, String> {
    let skip = skip_child_counts.unwrap_or(false);
    run_blocking(move || open_directory_with_options_sync(&path, skip)).await
}

fn get_directory_child_counts_sync(
    paths: Vec<String>,
    my_gen: u64,
) -> Result<std::collections::HashMap<String, (usize, usize)>, String> {
    let mut counts = std::collections::HashMap::with_capacity(paths.len());
    for dir_path in paths {
        if CHILD_COUNTS_GEN.load(std::sync::atomic::Ordering::Relaxed) != my_gen {
            break;
        }
        match count_subentries_cancellable(Path::new(&dir_path), Some(my_gen)) {
            Some(pair) => {
                counts.insert(dir_path, pair);
            }
            None => break,
        }
    }
    Ok(counts)
}

#[tauri::command]
pub async fn get_directory_child_counts(
    paths: Vec<String>,
) -> Result<std::collections::HashMap<String, (usize, usize)>, String> {
    let my_gen = CHILD_COUNTS_GEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    run_blocking(move || get_directory_child_counts_sync(paths, my_gen)).await
}

#[allow(dead_code)]
fn open_directory_sync(path: &str) -> Result<String, String> {
    open_directory_with_options_sync(path, false)
}

#[cfg(not(target_os = "windows"))]
fn read_directory_entries_portable(
    path_obj: &Path,
    skip_child_counts: bool,
) -> Result<Entries, String> {
    let mut directories = Vec::new();
    let mut files = Vec::new();

    for entry_res in read_dir(path_obj).map_err(|err| {
        log_error!("Failed to read directory: {}", err);
        Error::new(
            ErrorCode::InternalError,
            format!("Failed to read directory: {err}"),
        )
        .to_json()
    })? {
        let entry = match entry_res {
            Ok(e) => e,
            Err(err) => {
                log_error!("Skipping unreadable directory entry: {}", err);
                continue;
            }
        };

        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(err) => {
                log_error!("Skipping entry with unreadable file type: {}", err);
                continue;
            }
        };

        let path_of_entry = entry.path();
        let is_symlink = file_type.is_symlink();

        let (is_dir, is_file, metadata) = if is_symlink {
            match fs::metadata(&path_of_entry) {
                Ok(target_md) => (target_md.is_dir(), !target_md.is_dir(), target_md),
                Err(_) => match fs::symlink_metadata(&path_of_entry) {
                    // Broken symlink: surface it in the UI as a file entry with `is_symlink: true`
                    Ok(link_md) => (false, true, link_md),
                    Err(err) => {
                        log_error!(
                            "Skipping symlink entry with unreadable metadata ({}): {}",
                            path_of_entry.display(),
                            err
                        );
                        continue;
                    }
                },
            }
        } else {
            match entry.metadata() {
                Ok(md) => (file_type.is_dir(), file_type.is_file(), md),
                Err(err) => {
                    log_error!(
                        "Skipping entry with unreadable metadata ({}): {}",
                        path_of_entry.display(),
                        err
                    );
                    continue;
                }
            }
        };

        let name = entry.file_name().to_string_lossy().into_owned();
        let entry_path_str = path_of_entry.to_string_lossy().into_owned();

        if is_dir {
            let (sub_file_count, sub_dir_count) = if skip_child_counts {
                (0, 0)
            } else {
                count_subentries_single_pass(&path_of_entry)
            };
            directories.push(models::Directory {
                name,
                path: entry_path_str,
                is_symlink,
                access_rights_as_string: get_access_permission_string(metadata.permissions(), true),
                access_rights_as_number: get_access_permission_number(metadata.permissions(), true),
                size_in_bytes: 0,
                sub_file_count,
                sub_dir_count,
                created: metadata
                    .created()
                    .map_or_else(|_| "1970-01-01 00:00:00".to_string(), format_system_time),
                last_modified: metadata
                    .modified()
                    .map_or_else(|_| "1970-01-01 00:00:00".to_string(), format_system_time),
                accessed: metadata
                    .accessed()
                    .map_or_else(|_| "1970-01-01 00:00:00".to_string(), format_system_time),
            });
        } else if is_file {
            files.push(models::File {
                name,
                path: entry_path_str,
                is_symlink,
                access_rights_as_string: get_access_permission_string(
                    metadata.permissions(),
                    false,
                ),
                access_rights_as_number: get_access_permission_number(
                    metadata.permissions(),
                    false,
                ),
                size_in_bytes: metadata.len(),
                created: metadata
                    .created()
                    .map_or_else(|_| "1970-01-01 00:00:00".to_string(), format_system_time),
                last_modified: metadata
                    .modified()
                    .map_or_else(|_| "1970-01-01 00:00:00".to_string(), format_system_time),
                accessed: metadata
                    .accessed()
                    .map_or_else(|_| "1970-01-01 00:00:00".to_string(), format_system_time),
            });
        }
    }

    Ok(Entries { directories, files })
}

fn open_directory_with_options_sync(path: &str, skip_child_counts: bool) -> Result<String, String> {
    let path_obj = Path::new(path);

    if !path_obj.exists() {
        log_error!("Directory does not exist: {}", path);
        return Err(Error::new(
            ErrorCode::ResourceNotFound,
            format!("Directory does not exist: {path}"),
        )
        .to_json());
    }

    if !path_obj.is_dir() {
        log_error!("Path is not a directory: {}", path);
        return Err(Error::new(
            ErrorCode::InvalidInput,
            format!("Path is not a directory: {path}"),
        )
        .to_json());
    }

    #[cfg(target_os = "windows")]
    let entries = win32_fast_dir::read_directory_entries_win32(path_obj, skip_child_counts)?;
    #[cfg(not(target_os = "windows"))]
    let entries = read_directory_entries_portable(path_obj, skip_child_counts)?;

    serde_json::to_string(&entries).map_err(|err| {
        log_error!("Failed to serialize entries: {}", err);
        Error::new(
            ErrorCode::InternalError,
            format!("Failed to serialize entries: {err}"),
        )
        .to_json()
    })
}

/// Creates a file at the given absolute path. Returns a string if there was an error.
/// This function does not create any parent directories.
///
/// # Arguments
/// - `file_path_abs` - A string slice that holds the absolute path to the file to be created.
///
/// # Returns
/// - `Ok(())` if the file was successfully created.
/// - `Err(String)` if there was an error during the creation process.
///
/// # Example
/// ```rust
/// let result = create_file("/path/to/file.txt").await;
/// match result {
///     Ok(_) => println!("File created successfully!"),
///     Err(err) => println!("Error creating file: {}", err),
/// }
/// ```
#[tauri::command]
pub async fn create_file(folder_path_abs: &str, file_name: &str) -> Result<(), String> {
    let path = Path::new(folder_path_abs);
    if !path.exists() {
        log_error!("Directory does not exist: {}", folder_path_abs);
        return Err(Error::new(
            ErrorCode::ResourceNotFound,
            format!("Directory does not exist: {folder_path_abs}"),
        )
        .to_json());
    }
    if !path.is_dir() {
        log_error!("Path is no directory: {}", folder_path_abs);
        return Err(Error::new(
            ErrorCode::InvalidInput,
            format!("Path is no directory: {folder_path_abs}"),
        )
        .to_json());
    }

    if let Err(err) = validate_single_entry_name(file_name) {
        log_error!("Invalid file name '{}': {}", file_name, err.custom_message);
        return Err(err.to_json());
    }

    let file_path = path.join(file_name);

    // Create the file without overwriting existing files
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&file_path)
    {
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            log_error!("File already exists: {}", file_path.display());
            Err(Error::new(
                ErrorCode::ResourceAlreadyExists,
                format!("File already exists: {}", file_path.display()),
            )
            .to_json())
        }
        Err(err) => {
            log_error!(
                "File could not be created: {} error: {}",
                file_path.display(),
                err
            );
            Err(Error::new(
                ErrorCode::InternalError,
                format!(
                    "File could not be created: {} error: {err}",
                    file_path.display()
                ),
            )
            .to_json())
        }
    }
}

/// Creates a directory at the given absolute path. Returns a string if there was an error.
/// This function does not create any parent directories.
///
/// # Arguments
/// - `folder_path_abs` - A string slice that holds the absolute path to the directory to be created.
///
/// # Returns
/// - `Ok(())` if the directory was successfully created.
/// - `Err(String)` if there was an error during the creation process.
///
/// # Example
/// ```rust
/// let result = create_directory("/path/to/directory", "new_folder").await;
/// match result {
///     Ok(_) => println!("Directory created successfully!"),
///     Err(err) => println!("Error creating directory: {}", err),
/// }
/// ```
#[tauri::command]
pub async fn create_directory(folder_path_abs: &str, folder_name: &str) -> Result<(), String> {
    let parent_path = Path::new(folder_path_abs);
    if !parent_path.exists() {
        log_error!("Parent directory does not exist: {}", folder_path_abs);
        return Err(Error::new(
            ErrorCode::ResourceNotFound,
            format!("Parent directory does not exist: {folder_path_abs}"),
        )
        .to_json());
    }

    if !parent_path.is_dir() {
        log_error!("Path is no directory: {}", folder_path_abs);
        return Err(Error::new(
            ErrorCode::InvalidInput,
            format!("Path is no directory: {folder_path_abs}"),
        )
        .to_json());
    }

    if let Err(err) = validate_single_entry_name(folder_name) {
        log_error!(
            "Invalid directory name '{}': {}",
            folder_name,
            err.custom_message
        );
        return Err(err.to_json());
    }

    let dir_path = parent_path.join(folder_name);

    if fs::symlink_metadata(&dir_path).is_ok() {
        log_error!("Directory already exists: {}", dir_path.display());
        return Err(Error::new(
            ErrorCode::ResourceAlreadyExists,
            format!("Directory already exists: {}", dir_path.display()),
        )
        .to_json());
    }

    match fs::create_dir(&dir_path) {
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            log_error!("Directory already exists: {}", dir_path.display());
            Err(Error::new(
                ErrorCode::ResourceAlreadyExists,
                format!("Directory already exists: {}", dir_path.display()),
            )
            .to_json())
        }
        Err(err) => {
            log_error!(
                "Failed to create directory: {} err: {}",
                dir_path.display(),
                err
            );
            Err(Error::new(
                ErrorCode::InternalError,
                format!(
                    "Failed to create directory: {} err: {err}",
                    dir_path.display()
                ),
            )
            .to_json())
        }
    }
}

/// Checks if two path strings represent a case-only rename within the same directory
/// (supporting non-ASCII Unicode like Cyrillic and mixed `/` vs `\` separators).
fn names_differ_only_by_case(old_path: &Path, new_path: &Path) -> bool {
    let old_norm = old_path.to_string_lossy().replace('\\', "/");
    let new_norm = new_path.to_string_lossy().replace('\\', "/");
    let old_trimmed = old_norm.trim_end_matches('/');
    let new_trimmed = new_norm.trim_end_matches('/');

    if old_trimmed == new_trimmed {
        return false;
    }

    let (old_parent, old_name) = match old_trimmed.rsplit_once('/') {
        Some((p, n)) => (p, n),
        None => ("", old_trimmed),
    };
    let (new_parent, new_name) = match new_trimmed.rsplit_once('/') {
        Some((p, n)) => (p, n),
        None => ("", new_trimmed),
    };

    old_name != new_name
        && old_name.to_lowercase() == new_name.to_lowercase()
        && old_parent.to_lowercase() == new_parent.to_lowercase()
}

/// Determines whether `old_path` and `new_path` point to the exact same existing filesystem object
/// undergoing a case-only rename on a case-insensitive filesystem.
fn is_same_entry_case_only_rename(old_path: &Path, new_path: &Path) -> bool {
    if !names_differ_only_by_case(old_path, new_path) {
        return false;
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(old_md), Ok(new_md)) = (
            fs::symlink_metadata(old_path),
            fs::symlink_metadata(new_path),
        ) {
            return old_md.dev() == new_md.dev() && old_md.ino() == new_md.ino();
        }
        false
    }

    #[cfg(not(unix))]
    {
        match (fs::canonicalize(old_path), fs::canonicalize(new_path)) {
            (Ok(canon_old), Ok(canon_new)) => canon_old == canon_new,
            _ => false,
        }
    }
}

/// Renames a file or directory at the given path.
///
/// # Arguments
/// - `path` - The current path of the file or directory
/// - `new_path` - The new path for the file or directory
///
/// # Returns
/// - `Ok(())` if the rename operation was successful
/// - `Err(Error)` if there was an error during the operation
///
/// # Example
/// ```rust
/// let result = rename_file("/path/to/old_file.txt", "/path/to/new_file.txt").await;
/// match result {
///     Ok(_) => println!("File renamed successfully!"),
///     Err(err) => println!("Error renaming file: {}", err),
/// }
/// ```
#[tauri::command]
pub async fn rename(old_path: &str, new_path: &str) -> Result<(), String> {
    let old_owned = old_path.to_string();
    let new_owned = new_path.to_string();
    run_blocking(move || {
        let old_path_obj = Path::new(&old_owned);
        let new_path_obj = Path::new(&new_owned);

        // Use symlink_metadata so broken symlinks can also be renamed and are detected as existing
        if fs::symlink_metadata(old_path_obj).is_err() {
            log_error!("File does not exist: {}", old_owned);
            return Err(Error::new(
                ErrorCode::ResourceNotFound,
                format!("File does not exist: {old_owned}"),
            )
            .to_json());
        }

        // Check if the new path already exists (including broken symlinks).
        // Only allow when `old_path` and `new_path` resolve to the exact same file on a
        // case-insensitive filesystem (never overwrite a distinct file on case-sensitive Linux).
        if fs::symlink_metadata(new_path_obj).is_ok()
            && !is_same_entry_case_only_rename(old_path_obj, new_path_obj)
        {
            log_error!("New path already exists: {}", new_owned);
            return Err(Error::new(
                ErrorCode::ResourceAlreadyExists,
                format!("New path already exists: {new_owned}"),
            )
            .to_json());
        }

        match fs_rename_with_retry(&old_owned, &new_owned) {
            Ok(_) => Ok(()),
            Err(err) => {
                log_error!("Failed to rename: {}", err);
                Err(
                    Error::new(ErrorCode::InternalError, format!("Failed to rename: {err}"))
                        .to_json(),
                )
            }
        }
    })
    .await
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct RenamePair {
    pub old_path: String,
    pub new_path: String,
}

fn normalize_batch_path_key(raw: &str) -> String {
    let unified = raw.replace('\\', "/");
    let mut collapsed = String::with_capacity(unified.len());
    let mut prev_slash = false;
    for (idx, ch) in unified.char_indices() {
        if ch == '/' {
            // Preserve leading UNC `//` prefix if present
            if idx == 1 && unified.starts_with("//") {
                collapsed.push('/');
                prev_slash = true;
                continue;
            }
            if !prev_slash {
                collapsed.push('/');
                prev_slash = true;
            }
        } else {
            collapsed.push(ch);
            prev_slash = false;
        }
    }
    while collapsed.len() > 1 && collapsed.ends_with('/') && !collapsed.ends_with(":/") {
        collapsed.pop();
    }
    #[cfg(windows)]
    {
        collapsed.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        collapsed
    }
}

fn build_bulk_rename_temp_path(old_path: &Path, idx: usize) -> PathBuf {
    let parent = old_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let pid = std::process::id();
    let candidate = parent.join(format!(".explr-bren-{pid}-{idx}.tmp"));
    if fs::symlink_metadata(&candidate).is_err() {
        return candidate;
    }
    let seq = ATOMIC_TEMP_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    parent.join(format!(".explr-bren-{pid}-{idx}-{seq}.tmp"))
}

fn bulk_rename_items_with_stage_fn<F>(
    renames: Vec<RenamePair>,
    mut stage_rename: F,
) -> Result<Vec<RenamePair>, String>
where
    F: FnMut(usize, &Path, &Path) -> std::io::Result<()>,
{
    if renames.is_empty() {
        return Ok(Vec::new());
    }

    let mut seen_sources = HashSet::with_capacity(renames.len());
    let mut seen_targets = HashSet::with_capacity(renames.len());
    #[cfg(unix)]
    let mut source_inodes: HashSet<(u64, u64)> = HashSet::with_capacity(renames.len());
    #[cfg(not(unix))]
    let mut source_canons: HashSet<PathBuf> = HashSet::with_capacity(renames.len());

    for pair in &renames {
        let old_raw = pair.old_path.trim();
        let new_raw = pair.new_path.trim();
        if old_raw.is_empty()
            || new_raw.is_empty()
            || new_raw.ends_with('/')
            || new_raw.ends_with('\\')
        {
            return Err(Error::new(
                ErrorCode::InvalidInput,
                format!(
                    "Invalid rename pair: '{}' -> '{}'",
                    pair.old_path, pair.new_path
                ),
            )
            .to_json());
        }

        let raw_dest_name = match new_raw.rfind(['/', '\\']) {
            Some(pos) => &new_raw[pos + 1..],
            None => new_raw,
        };
        validate_single_entry_name(raw_dest_name).map_err(|err| err.to_json())?;

        let old_path_obj = Path::new(&pair.old_path);
        let new_path_obj = Path::new(&pair.new_path);

        let old_md = fs::symlink_metadata(old_path_obj).map_err(|_| {
            Error::new(
                ErrorCode::ResourceNotFound,
                format!("Source path does not exist: {}", pair.old_path),
            )
            .to_json()
        })?;

        let new_parent = new_path_obj
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        if !new_parent.exists() || !new_parent.is_dir() {
            return Err(Error::new(
                ErrorCode::ResourceNotFound,
                format!(
                    "Destination directory does not exist: {}",
                    new_parent.display()
                ),
            )
            .to_json());
        }

        let src_key = normalize_batch_path_key(&pair.old_path);
        if !seen_sources.insert(src_key) {
            return Err(Error::new(
                ErrorCode::InvalidInput,
                format!("Duplicate source path in rename batch: {}", pair.old_path),
            )
            .to_json());
        }

        let dst_key = normalize_batch_path_key(&pair.new_path);
        if !seen_targets.insert(dst_key) {
            return Err(Error::new(
                ErrorCode::ResourceAlreadyExists,
                format!(
                    "Duplicate destination path in rename batch: {}",
                    pair.new_path
                ),
            )
            .to_json());
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            source_inodes.insert((old_md.dev(), old_md.ino()));
        }
        #[cfg(not(unix))]
        {
            let _ = old_md;
            if let Ok(canon) = fs::canonicalize(old_path_obj) {
                source_canons.insert(canon);
            }
        }
    }

    // Verify no destination clobbers an existing file outside this batch's old_path set
    for pair in &renames {
        let new_path_obj = Path::new(&pair.new_path);
        if let Ok(dst_md) = fs::symlink_metadata(new_path_obj) {
            #[cfg(unix)]
            let is_in_batch = {
                use std::os::unix::fs::MetadataExt;
                source_inodes.contains(&(dst_md.dev(), dst_md.ino()))
            };
            #[cfg(not(unix))]
            let is_in_batch = {
                let _ = dst_md;
                match fs::canonicalize(new_path_obj) {
                    Ok(canon_dst) => source_canons.contains(&canon_dst),
                    Err(_) => seen_sources.contains(&normalize_batch_path_key(&pair.new_path)),
                }
            };

            if !is_in_batch {
                return Err(Error::new(
                    ErrorCode::ResourceAlreadyExists,
                    format!("Destination path already exists: {}", pair.new_path),
                )
                .to_json());
            }
        }
    }

    // Phase 1: Stage active renames to temporary sibling files (.explr-bren-<pid>-<idx>.tmp)
    let mut staged: Vec<(PathBuf, PathBuf, PathBuf)> = Vec::with_capacity(renames.len());
    for (idx, pair) in renames.iter().enumerate() {
        if pair.old_path == pair.new_path {
            continue;
        }
        let old_buf = PathBuf::from(&pair.old_path);
        let new_buf = PathBuf::from(&pair.new_path);
        let tmp_buf = build_bulk_rename_temp_path(&old_buf, idx);

        if let Err(err) = stage_rename(idx, &old_buf, &tmp_buf) {
            log_error!(
                "Phase-1 bulk rename failed for '{}': {}; rolling back {} staged item(s)",
                old_buf.display(),
                err,
                staged.len()
            );
            for (orig, tmp, _) in staged.iter().rev() {
                let _ = fs_rename_with_retry(tmp, orig);
            }
            return Err(Error::new(
                ErrorCode::InternalError,
                format!("Failed to stage rename for '{}': {err}", pair.old_path),
            )
            .to_json());
        }

        staged.push((old_buf, tmp_buf, new_buf));
    }

    // Phase 2: Move all staged temporary sibling files into their final new_path destinations
    for (i, (_orig, tmp_buf, new_buf)) in staged.iter().enumerate() {
        if fs::symlink_metadata(new_buf).is_ok() {
            for (_, prev_tmp, prev_dst) in staged[..i].iter().rev() {
                let _ = fs_rename_with_retry(prev_dst, prev_tmp);
            }
            for (orig, tmp, _) in staged.iter().rev() {
                let _ = fs_rename_with_retry(tmp, orig);
            }
            return Err(Error::new(
                ErrorCode::ResourceAlreadyExists,
                format!("Destination path already exists: {}", new_buf.display()),
            )
            .to_json());
        }

        if let Err(err) = fs_rename_with_retry(tmp_buf, new_buf) {
            log_error!(
                "Phase-2 bulk rename failed for '{}': {}; rolling back batch",
                new_buf.display(),
                err
            );
            for (_, prev_tmp, prev_dst) in staged[..i].iter().rev() {
                let _ = fs_rename_with_retry(prev_dst, prev_tmp);
            }
            for (orig, tmp, _) in staged.iter().rev() {
                let _ = fs_rename_with_retry(tmp, orig);
            }
            return Err(Error::new(
                ErrorCode::InternalError,
                format!(
                    "Failed to finalize rename to '{}': {err}",
                    new_buf.display()
                ),
            )
            .to_json());
        }
    }

    Ok(renames)
}

pub(crate) fn bulk_rename_items_sync(renames: Vec<RenamePair>) -> Result<Vec<RenamePair>, String> {
    bulk_rename_items_with_stage_fn(renames, |_idx, from, to| fs_rename_with_retry(from, to))
}

#[tauri::command]
pub async fn bulk_rename_items(renames: Vec<RenamePair>) -> Result<Vec<RenamePair>, String> {
    run_blocking(move || bulk_rename_items_sync(renames)).await
}

/// Deletes a file at the given path. Returns a string if there was an error.
/// This function moves the file to the trash instead of deleting it permanently.
///
/// # Arguments
/// - `path` - A string slice that holds the path to the file to be deleted.
///
/// # Returns
/// - `Ok(())` if the file was successfully deleted.
/// - `Err(String)` if there was an error during the deletion process.
///
/// # Example
/// ```rust
/// let result = delete_file("/path/to/file.txt").await;
/// match result {
///   Ok(_) => println!("File deleted successfully!"),
///   Err(err) => println!("Error deleting file: {}", err),
/// }
/// ```
#[tauri::command]
pub async fn move_to_trash(path: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let normalized_path = path.replace('/', "\\");
    #[cfg(not(target_os = "windows"))]
    let normalized_path = path.to_string();

    // Run on a dedicated OS thread on Windows so trash::delete's Shell COM (STA)
    // never collides with Tokio's pooled spawn_blocking threads.
    #[cfg(target_os = "windows")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            let res = trash_delete_with_retry(&normalized_path).map_err(|err| {
                log_error!("Failed to move file or directory to trash: {}", err);
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to move file or directory to trash: {err}"),
                )
                .to_json()
            });
            let _ = tx.send(res);
        });
        rx.await.map_err(|err| {
            Error::new(
                ErrorCode::InternalError,
                format!("Background trash task failed: {err}"),
            )
            .to_json()
        })?
    }

    #[cfg(not(target_os = "windows"))]
    {
        run_blocking(move || match trash::delete(&normalized_path) {
            Ok(_) => Ok(()),
            Err(err) => {
                log_error!("Failed to move file or directory to trash: {}", err);
                Err(Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to move file or directory to trash: {err}"),
                )
                .to_json())
            }
        })
        .await
    }
}

/// Moves multiple files or directories to the OS Recycle Bin / Trash in a single batch operation.
#[tauri::command]
pub async fn move_items_to_trash(paths: Vec<String>) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let normalized: Vec<String> = paths
        .into_iter()
        .filter(|p| !p.trim().is_empty())
        .map(|p| p.replace('/', "\\"))
        .collect();
    #[cfg(not(target_os = "windows"))]
    let normalized: Vec<String> = paths.into_iter().filter(|p| !p.trim().is_empty()).collect();

    if normalized.is_empty() {
        return Ok(());
    }

    #[cfg(target_os = "windows")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            let res = trash_delete_all_with_retry(&normalized).map_err(|err| {
                log_error!("Failed to move items to trash: {}", err);
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to move items to trash: {err}"),
                )
                .to_json()
            });
            let _ = tx.send(res);
        });
        rx.await.map_err(|err| {
            Error::new(
                ErrorCode::InternalError,
                format!("Background batch trash task failed: {err}"),
            )
            .to_json()
        })?
    }

    #[cfg(not(target_os = "windows"))]
    {
        run_blocking(move || match trash::delete_all(&normalized) {
            Ok(_) => Ok(()),
            Err(err) => {
                log_error!("Failed to move items to trash: {}", err);
                Err(Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to move items to trash: {err}"),
                )
                .to_json())
            }
        })
        .await
    }
}

/// Generates a unique destination path by appending ` (n)` if the path already exists.
/// - For files (`is_dir == false`): `"file.txt"` -> `"file (1).txt"` -> `"file (2).txt"`
/// - For directories (`is_dir == true`): `"a.b"` -> `"a.b (1)"` -> `"a.b (2)"`
///
/// Returns `Err(Error)` if no free candidate is found within `max_attempts`.
fn generate_unique_path_with_limit(
    original_path: &Path,
    is_dir: bool,
    max_attempts: u32,
) -> Result<PathBuf, Error> {
    if fs::symlink_metadata(original_path).is_err() {
        return Ok(original_path.to_path_buf());
    }

    let parent = original_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let file_name = original_path
        .file_name()
        .ok_or_else(|| Error::invalid_input("Invalid destination path"))?
        .to_string_lossy();

    if !is_dir {
        if let (Some(stem), Some(extension)) =
            (original_path.file_stem(), original_path.extension())
        {
            let stem_str = stem.to_string_lossy();
            let ext_str = extension.to_string_lossy();

            for i in 1..=max_attempts {
                let new_name = format!("{stem_str} ({i}).{ext_str}");
                let new_path = parent.join(new_name);
                if fs::symlink_metadata(&new_path).is_err() {
                    return Ok(new_path);
                }
            }
        } else {
            for i in 1..=max_attempts {
                let new_name = format!("{file_name} ({i})");
                let new_path = parent.join(new_name);
                if fs::symlink_metadata(&new_path).is_err() {
                    return Ok(new_path);
                }
            }
        }
    } else {
        for i in 1..=max_attempts {
            let new_name = format!("{file_name} ({i})");
            let new_path = parent.join(new_name);
            if fs::symlink_metadata(&new_path).is_err() {
                return Ok(new_path);
            }
        }
    }

    Err(Error::new(
        ErrorCode::ResourceAlreadyExists,
        format!(
            "Could not generate a unique destination path for '{}' after {max_attempts} attempts",
            original_path.display()
        ),
    ))
}

pub(crate) fn generate_unique_path_buf(
    original_path: &Path,
    is_dir: bool,
) -> Result<PathBuf, Error> {
    generate_unique_path_with_limit(original_path, is_dir, MAX_UNIQUE_PATH_ATTEMPTS)
}

#[allow(dead_code)]
fn generate_unique_path(original_path: &str, is_dir: bool) -> Result<String, Error> {
    generate_unique_path_buf(Path::new(original_path), is_dir)
        .map(|p| p.to_string_lossy().into_owned())
}

/// Copies a file or directory from the source path to the destination path.
/// This function does not create any parent directories.
/// If the destination already exists, it will generate a unique name by appending a number.
/// If the source is a directory, it will recursively copy all files and subdirectories.
///
/// # Arguments
/// - `source_path` - A string slice that holds the path to the source file or directory.
/// - `destination_path` - A string slice that holds the path to the destination.
///
/// # Returns
/// - `Ok(u64)` - The total size of copied files in bytes.
/// - `Err(String)` - If there was an error during the copy process.
///
/// # Example
/// ```rust
/// let result = copy_file_or_dir("/path/to/source.txt", "/path/to/destination.txt").await;
/// match result {
///     Ok(size) => println!("File copied successfully! Size: {} bytes", size),
///     Err(err) => println!("Error copying file: {}", err),
/// }
/// ```
const LOCAL_PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(120);

fn measure_copy_source(source_path: &Path) -> (u64, u64) {
    if source_path.is_file() {
        let len = fs::metadata(source_path).map(|m| m.len()).unwrap_or(0);
        return (len, 1);
    }
    let mut total_bytes = 0u64;
    let mut total_items = 0u64;
    let mut visited = HashSet::new();
    let mut stack = vec![source_path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(canon) = fs::canonicalize(&dir) else {
            continue;
        };
        if !visited.insert(canon) {
            continue;
        }
        let Ok(entries) = read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_file() {
                total_items = total_items.saturating_add(1);
                if let Ok(md) = entry.metadata() {
                    total_bytes = total_bytes.saturating_add(md.len());
                }
            } else if ft.is_dir() {
                stack.push(entry.path());
            }
        }
    }
    (total_bytes, total_items.max(1))
}

struct CopyProgressTracker<'a> {
    app: &'a tauri::AppHandle,
    operation_id: &'a str,
    bytes_done: u64,
    bytes_total: u64,
    items_done: u64,
    items_total: u64,
    last_emit: Instant,
}

impl<'a> CopyProgressTracker<'a> {
    fn new(
        app: &'a tauri::AppHandle,
        operation_id: &'a str,
        bytes_total: u64,
        items_total: u64,
    ) -> Self {
        Self {
            app,
            operation_id,
            bytes_done: 0,
            bytes_total,
            items_done: 0,
            items_total,
            last_emit: Instant::now() - LOCAL_PROGRESS_EMIT_INTERVAL,
        }
    }

    fn emit(&mut self, current_item: Option<String>, force: bool) {
        if !force && self.last_emit.elapsed() < LOCAL_PROGRESS_EMIT_INTERVAL {
            return;
        }
        self.last_emit = Instant::now();
        emit_operation_progress(
            self.app,
            OperationProgressPayload {
                operation_id: self.operation_id.to_string(),
                bytes_done: self.bytes_done,
                bytes_total: Some(self.bytes_total.max(self.bytes_done)),
                items_done: self.items_done,
                items_total: Some(self.items_total),
                current_item,
            },
        );
    }
}

#[cfg(test)]
fn copy_single_file_buffered(
    src_path: &Path,
    dst_path: &Path,
    tracker: Option<&mut CopyProgressTracker<'_>>,
) -> Result<u64, Error> {
    copy_single_file_atomic(src_path, dst_path, false, tracker, None)
}

fn copy_single_file_atomic(
    src_path: &Path,
    dst_path: &Path,
    overwrite: bool,
    mut tracker: Option<&mut CopyProgressTracker<'_>>,
    token: Option<&OperationToken>,
) -> Result<u64, Error> {
    if let Some(tok) = token {
        tok.checkpoint()
            .map_err(|msg| Error::new(ErrorCode::InternalError, msg))?;
    }
    let mut src = fs::File::open(src_path).map_err(|err| {
        Error::new(
            ErrorCode::InternalError,
            format!("Failed to open source file '{}': {err}", src_path.display()),
        )
    })?;
    let src_mtime = src.metadata().ok().and_then(|m| m.modified().ok());
    let item_name = src_path
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::to_string);

    let copied = stream_reader_to_atomic_file(
        &mut src,
        dst_path,
        overwrite,
        src_mtime,
        "explr-tmp",
        token,
        |chunk| {
            if let Some(ref mut tr) = tracker {
                tr.bytes_done = tr.bytes_done.saturating_add(chunk);
                tr.emit(item_name.clone(), false);
            }
        },
    )
    .map_err(|msg| Error::new(ErrorCode::InternalError, msg))?;

    if let Some(ref mut tr) = tracker {
        tr.items_done = tr.items_done.saturating_add(1);
        tr.emit(item_name, false);
    }
    Ok(copied)
}

#[tauri::command]
pub async fn copy_file_or_dir(
    app: tauri::AppHandle,
    source_path: &str,
    destination_path: &str,
    operation_id: Option<String>,
    overwrite: Option<bool>,
) -> Result<u64, String> {
    let src_owned = PathBuf::from(source_path);
    let dst_owned = PathBuf::from(destination_path);
    let should_overwrite = overwrite.unwrap_or(false);
    run_blocking(move || {
        let op_reg = OperationRegistration::register(operation_id.as_deref());
        let op_token = op_reg.as_ref().map(|r| r.token());
        match operation_id.as_deref().map(str::trim) {
            Some(op_id) if !op_id.is_empty() => copy_file_or_dir_controlled(
                &src_owned,
                &dst_owned,
                should_overwrite,
                Some((&app, op_id)),
                op_token,
            ),
            _ => copy_file_or_dir_controlled(
                &src_owned,
                &dst_owned,
                should_overwrite,
                None,
                op_token,
            ),
        }
    })
    .await
}

pub(crate) fn copy_file_or_dir_controlled(
    source_path: &Path,
    destination_path: &Path,
    overwrite: bool,
    progress_target: Option<(&tauri::AppHandle, &str)>,
    token: Option<&OperationToken>,
) -> Result<u64, String> {
    if let Some(tok) = token {
        tok.checkpoint()
            .map_err(|msg| Error::new(ErrorCode::InternalError, msg).to_json())?;
    }

    if !source_path.exists() {
        log_error!("Source path does not exist: {}", source_path.display());
        return Err(Error::new(
            ErrorCode::InvalidInput,
            format!("Source path does not exist: {}", source_path.display()),
        )
        .to_json());
    }

    let is_dir = source_path.is_dir();
    let final_destination_path = if overwrite {
        destination_path.to_path_buf()
    } else {
        generate_unique_path_buf(destination_path, is_dir).map_err(|err| {
            log_error!("{}", err.custom_message);
            err.to_json()
        })?
    };

    if is_dir {
        if let Ok(canon_src) = fs::canonicalize(source_path) {
            let dest_parent = final_destination_path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new("."))
                .canonicalize()
                .ok();
            if let Some(canon_dest_parent) = dest_parent {
                if canon_dest_parent == canon_src || canon_dest_parent.starts_with(&canon_src) {
                    log_error!(
                        "Cannot copy directory into itself: {} -> {}",
                        source_path.display(),
                        final_destination_path.display()
                    );
                    return Err(Error::new(
                        ErrorCode::InvalidInput,
                        "Cannot copy a directory into itself or a subdirectory of itself"
                            .to_string(),
                    )
                    .to_json());
                }
            }
        }
    } else if overwrite {
        if let (Ok(canon_src), Ok(canon_dst)) = (
            fs::canonicalize(source_path),
            fs::canonicalize(&final_destination_path),
        ) {
            if canon_src == canon_dst {
                return Err(Error::new(
                    ErrorCode::InvalidInput,
                    "Cannot overwrite a file with itself".to_string(),
                )
                .to_json());
            }
        }
    }

    let mut maybe_tracker = progress_target.map(|(app, op_id)| {
        let (bytes_total, items_total) = measure_copy_source(source_path);
        let mut tr = CopyProgressTracker::new(app, op_id, bytes_total, items_total);
        tr.emit(
            source_path
                .file_name()
                .and_then(|n| n.to_str())
                .map(str::to_string),
            true,
        );
        tr
    });

    let total = if is_dir {
        let mut visited = HashSet::new();
        copy_dir_recursive_controlled(
            source_path,
            &final_destination_path,
            overwrite,
            &mut visited,
            maybe_tracker.as_mut(),
            token,
        )
        .map_err(|err| {
            log_error!("{}", err.custom_message);
            err.to_json()
        })?
    } else {
        copy_single_file_atomic(
            source_path,
            &final_destination_path,
            overwrite,
            maybe_tracker.as_mut(),
            token,
        )
        .map_err(|err| {
            log_error!("{}", err.custom_message);
            err.to_json()
        })?
    };

    if let Some(ref mut tr) = maybe_tracker {
        tr.emit(None, true);
    }
    Ok(total)
}

fn copy_dir_recursive_controlled(
    source_dir: &Path,
    dest_dir: &Path,
    overwrite: bool,
    visited: &mut HashSet<PathBuf>,
    mut tracker: Option<&mut CopyProgressTracker<'_>>,
    token: Option<&OperationToken>,
) -> Result<u64, Error> {
    if let Some(tok) = token {
        tok.checkpoint()
            .map_err(|msg| Error::new(ErrorCode::InternalError, msg))?;
    }
    let canon_src = fs::canonicalize(source_dir).map_err(|err| {
        Error::new(
            ErrorCode::InternalError,
            format!(
                "Failed to resolve source directory '{}': {err}",
                source_dir.display()
            ),
        )
    })?;
    if !visited.insert(canon_src) {
        return Ok(0);
    }
    fs::create_dir_all(dest_dir).map_err(|err| {
        Error::new(
            ErrorCode::InternalError,
            format!("Failed to create destination directory: {err}"),
        )
    })?;

    let mut total_size = 0;
    let entries = read_dir(source_dir).map_err(|err| {
        Error::new(
            ErrorCode::InternalError,
            format!("Failed to read source directory: {err}"),
        )
    })?;

    for entry in entries {
        if let Some(tok) = token {
            tok.checkpoint()
                .map_err(|msg| Error::new(ErrorCode::InternalError, msg))?;
        }
        let entry = entry.map_err(|err| {
            Error::new(
                ErrorCode::InternalError,
                format!("Failed to read directory entry: {err}"),
            )
        })?;
        let file_type = entry.file_type().map_err(|err| {
            Error::new(
                ErrorCode::InternalError,
                format!("Failed to inspect directory entry type: {err}"),
            )
        })?;
        if file_type.is_symlink() {
            continue;
        }
        let entry_path = entry.path();
        let dest_path = dest_dir.join(entry.file_name());
        if file_type.is_file() {
            total_size += copy_single_file_atomic(
                &entry_path,
                &dest_path,
                overwrite,
                tracker.as_deref_mut(),
                token,
            )?;
        } else if file_type.is_dir() {
            total_size += copy_dir_recursive_controlled(
                &entry_path,
                &dest_path,
                overwrite,
                visited,
                tracker.as_deref_mut(),
                token,
            )?;
        }
    }
    Ok(total_size)
}

#[cfg(test)]
fn copy_file_or_dir_sync(source_path: &Path, destination_path: &Path) -> Result<u64, String> {
    copy_file_or_dir_controlled(source_path, destination_path, false, None, None)
}

/// Zips files and directories to a destination zip file.
/// If only one source path is provided and no destination is specified, creates a zip file with the same name.
/// For multiple source paths, the destination path must be specified.
///
/// # Arguments
/// * `source_paths` - Vector of paths to files/directories to be zipped
/// * `destination_path` - Optional destination path for the zip file
///
/// # Returns
/// * `Ok(())` - If the zip file was successfully created
/// * `Err(String)` - If there was an error during the zipping process
///
/// # Example
/// ```rust
/// // Single file/directory with auto destination
/// let result = zip(vec!["/path/to/file.txt"], None).await;
///
/// // Multiple files to specific destination
/// let result = zip(
///     vec!["/path/to/file1.txt", "/path/to/dir1"],
///     Some("/path/to/archive.zip")
/// ).await;
/// ```
#[tauri::command]
pub async fn zip(
    source_paths: Vec<String>,
    destination_path: Option<String>,
) -> Result<(), String> {
    run_blocking(move || zip_sync(source_paths, destination_path)).await
}

fn zip_sync(source_paths: Vec<String>, destination_path: Option<String>) -> Result<(), String> {
    if source_paths.is_empty() {
        log_error!("No source paths provided");
        return Err(Error::new(
            ErrorCode::InvalidInput,
            "No source paths provided".to_string(),
        )
        .to_json());
    }

    if source_paths.len() > 1 && destination_path.is_none() {
        log_error!("Destination path required for multiple sources");
        return Err(Error::new(
            ErrorCode::InvalidInput,
            "Destination path required for multiple sources".to_string(),
        )
        .to_json());
    }

    // 1. Validate ALL source paths before creating any output file on disk
    let mut validated_sources: Vec<(PathBuf, PathBuf, String)> =
        Vec::with_capacity(source_paths.len());
    for source_path in &source_paths {
        let source = PathBuf::from(source_path);
        if !source.exists() {
            log_error!("Source path does not exist: {}", source_path);
            return Err(Error::new(
                ErrorCode::ResourceNotFound,
                format!("Source path does not exist: {source_path}"),
            )
            .to_json());
        }
        let base_name = source
            .file_name()
            .ok_or_else(|| {
                Error::new(ErrorCode::InvalidInput, "Invalid source name".to_string()).to_json()
            })?
            .to_string_lossy()
            .into_owned();
        let canon = fs::canonicalize(&source).unwrap_or_else(|_| source.clone());
        validated_sources.push((source, canon, base_name));
    }

    // 2. Compute safe target zip path (never truncate an existing source .zip or strip dot from folder names)
    let requested_zip_path = if let Some(dest) = &destination_path {
        PathBuf::from(dest)
    } else {
        let single_source = &validated_sources[0].0;
        if single_source.is_dir() {
            let mut os = single_source.as_os_str().to_os_string();
            os.push(".zip");
            PathBuf::from(os)
        } else {
            single_source.with_extension("zip")
        }
    };

    let collides_with_source = fs::canonicalize(&requested_zip_path)
        .ok()
        .map(|canon_dest| {
            validated_sources
                .iter()
                .any(|(_, canon_src, _)| &canon_dest == canon_src)
        })
        .unwrap_or_else(|| {
            validated_sources
                .iter()
                .any(|(src, _, _)| src == &requested_zip_path)
        });

    let zip_path = if destination_path.is_none() || collides_with_source {
        generate_unique_path_buf(&requested_zip_path, false).map_err(|err| {
            log_error!("{}", err.custom_message);
            err.to_json()
        })?
    } else {
        requested_zip_path
    };

    let zip_parent = zip_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));

    // 3. Write to a temporary file in the same directory and only rename on completion
    let temp_zip = tempfile::Builder::new()
        .prefix(".explr_zip_")
        .suffix(".tmp")
        .tempfile_in(zip_parent)
        .map_err(|e| {
            log_error!("Failed to create temporary zip file: {}", e);
            Error::new(
                ErrorCode::InternalError,
                format!("Failed to create zip file: {e}"),
            )
            .to_json()
        })?;

    let temp_zip_path = temp_zip.path().to_path_buf();
    let canon_temp_zip = fs::canonicalize(&temp_zip_path).ok();
    let canon_final_zip = fs::canonicalize(&zip_path).ok();

    let zip_file = temp_zip.as_file().try_clone().map_err(|e| {
        log_error!("Failed to clone temporary zip file handle: {}", e);
        Error::new(
            ErrorCode::InternalError,
            format!("Failed to create zip file: {e}"),
        )
        .to_json()
    })?;

    let mut zip = ZipWriter::new(zip_file);
    let options: FileOptions<()> = FileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .unix_permissions(0o755);

    for (source, _, base_name) in &validated_sources {
        let symlink_meta = fs::symlink_metadata(source).map_err(|e| {
            log_error!("Failed to inspect source metadata: {}", e);
            Error::new(
                ErrorCode::InternalError,
                format!("Failed to inspect source metadata: {e}"),
            )
            .to_json()
        })?;

        if symlink_meta.file_type().is_symlink() {
            continue;
        }

        if source.is_file() {
            zip.start_file(base_name.as_str(), options).map_err(|e| {
                log_error!("Error adding file to zip: {}", e);
                Error::new(
                    ErrorCode::InternalError,
                    format!("Error adding file to zip: {e}"),
                )
                .to_json()
            })?;
            let mut f = fs::File::open(source).map_err(|e| {
                log_error!("Error opening file for zip: {}", e);
                Error::new(ErrorCode::InternalError, format!("Error reading file: {e}")).to_json()
            })?;
            std::io::copy(&mut f, &mut zip).map_err(|e| {
                log_error!("Error streaming file to zip: {}", e);
                Error::new(
                    ErrorCode::InternalError,
                    format!("Error writing to zip: {e}"),
                )
                .to_json()
            })?;
        } else if source.is_dir() {
            for entry in walkdir::WalkDir::new(source).follow_links(false) {
                let entry = entry.map_err(|e| {
                    log_error!("Error reading directory: {}", e);
                    Error::new(
                        ErrorCode::InternalError,
                        format!("Error reading directory: {e}"),
                    )
                    .to_json()
                })?;
                let path = entry.path();

                if entry.path_is_symlink() || entry.file_type().is_symlink() {
                    continue;
                }

                if path == temp_zip_path || path == zip_path {
                    continue;
                }
                if let Ok(canon_entry) = fs::canonicalize(path) {
                    if canon_temp_zip.as_ref() == Some(&canon_entry)
                        || canon_final_zip.as_ref() == Some(&canon_entry)
                    {
                        continue;
                    }
                }

                let relative = path.strip_prefix(source).map_err(|e| {
                    log_error!("Failed to strip prefix: {}", e);
                    Error::new(
                        ErrorCode::InternalError,
                        format!("Error creating relative path: {e}"),
                    )
                    .to_json()
                })?;

                if relative.as_os_str().is_empty() {
                    continue;
                }

                let rel_str = relative.to_string_lossy().replace('\\', "/");
                let name = format!("{base_name}/{rel_str}");

                if entry.file_type().is_file() {
                    zip.start_file(&name, options).map_err(|e| {
                        log_error!("Error adding file to zip: {}", e);
                        Error::new(
                            ErrorCode::InternalError,
                            format!("Error adding file to zip: {e}"),
                        )
                        .to_json()
                    })?;
                    let mut f = fs::File::open(path).map_err(|e| {
                        log_error!("Error reading file: {}", e);
                        Error::new(ErrorCode::InternalError, format!("Error reading file: {e}"))
                            .to_json()
                    })?;
                    std::io::copy(&mut f, &mut zip).map_err(|e| {
                        log_error!("Error writing to zip: {}", e);
                        Error::new(
                            ErrorCode::InternalError,
                            format!("Error writing to zip: {e}"),
                        )
                        .to_json()
                    })?;
                } else if entry.file_type().is_dir() {
                    let dir_entry_name = format!("{name}/");
                    zip.add_directory(&dir_entry_name, options).map_err(|e| {
                        log_error!("Error adding directory to zip: {}", e);
                        Error::new(
                            ErrorCode::InternalError,
                            format!("Error adding directory to zip: {e}"),
                        )
                        .to_json()
                    })?;
                }
            }
        }
    }

    let finished_file = zip.finish().map_err(|e| {
        log_error!("Error finalizing zip file: {}", e);
        Error::new(
            ErrorCode::InternalError,
            format!("Error finalizing zip file: {e}"),
        )
        .to_json()
    })?;
    drop(finished_file);

    temp_zip.persist(&zip_path).map_err(|e| {
        log_error!("Failed to persist zip archive: {}", e.error);
        Error::new(
            ErrorCode::InternalError,
            format!("Failed to finalize zip file: {}", e.error),
        )
        .to_json()
    })?;

    Ok(())
}

/// Validates a zip archive entry name, returning its safe relative `PathBuf` inside the extraction root.
/// Rejects empty paths, `.`/`..`, path traversal (`..` with `/` or `\`), absolute prefixes, and null bytes.
fn validate_zip_entry_path(raw_name: &str, enclosed: Option<PathBuf>) -> Result<PathBuf, Error> {
    if raw_name.contains('\0') {
        return Err(Error::invalid_input(
            "Zip entry contains null byte in file name",
        ));
    }

    // Explicitly reject any `.` or `..` segments across both `/` and `\` separators
    let trimmed = raw_name.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err(Error::invalid_input(format!(
            "Zip entry has unsafe or empty path: '{raw_name}'"
        )));
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return Err(Error::invalid_input(format!(
            "Zip entry has absolute path: '{raw_name}'"
        )));
    }
    for segment in trimmed.split(['/', '\\']) {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(Error::invalid_input(format!(
                "Zip entry contains path traversal segment: '{raw_name}'"
            )));
        }
    }

    let enclosed = enclosed.ok_or_else(|| {
        Error::invalid_input(format!(
            "Zip entry escapes extraction directory: '{raw_name}'"
        ))
    })?;

    let mut normalized = PathBuf::new();
    for comp in enclosed.components() {
        match comp {
            Component::Normal(part) => {
                let s = part.to_string_lossy();
                for sub in s.split('\\') {
                    if sub.is_empty() || sub == "." || sub == ".." {
                        return Err(Error::invalid_input(format!(
                            "Zip entry contains invalid component: '{raw_name}'"
                        )));
                    }
                    normalized.push(sub);
                }
            }
            _ => {
                return Err(Error::invalid_input(format!(
                    "Zip entry contains non-normal path component: '{raw_name}'"
                )));
            }
        }
    }

    if normalized.as_os_str().is_empty() {
        return Err(Error::invalid_input(format!(
            "Zip entry resolves to empty path: '{raw_name}'"
        )));
    }

    Ok(normalized)
}

/// Verifies that no existing component along `target` under `base_dir` is a symlink.
pub(crate) fn ensure_no_symlink_components(base_dir: &Path, target: &Path) -> Result<(), Error> {
    if let Ok(rel) = target.strip_prefix(base_dir) {
        let mut cur = base_dir.to_path_buf();
        for comp in rel.components() {
            cur.push(comp);
            if let Ok(md) = fs::symlink_metadata(&cur) {
                if md.file_type().is_symlink() {
                    return Err(Error::new(
                        ErrorCode::Unauthorized,
                        format!(
                            "Refusing to extract through symbolic link component: {}",
                            cur.display()
                        ),
                    ));
                }
            }
        }
    }
    Ok(())
}

/// Extracts zip files to specified destinations.
/// If extracting a single zip file without a specified destination,
/// extracts to a directory with the same name as the zip file.
///
/// # Arguments
/// * `zip_paths` - Vector of paths to zip files
/// * `destination_path` - Optional destination directory for extraction
///
/// # Returns
/// * `Ok(())` - If all zip files were successfully extracted
/// * `Err(String)` - If there was an error during extraction
///
/// # Example
/// ```rust
/// // Single zip with auto destination
/// let result = unzip(vec!["/path/to/archive.zip"], None).await;
///
/// // Multiple zips to specific destination
/// let result = unzip(
///     vec!["/path/to/zip1.zip", "/path/to/zip2.zip"],
///     Some("/path/to/extracted")
/// ).await;
/// ```
#[tauri::command]
pub async fn unzip(zip_paths: Vec<String>, destination_path: Option<String>) -> Result<(), String> {
    run_blocking(move || {
        unzip_with_limits_sync(
            zip_paths,
            destination_path,
            MAX_UNZIP_ENTRIES,
            MAX_UNZIP_TOTAL_BYTES,
        )
    })
    .await
}

fn unzip_with_limits_sync(
    zip_paths: Vec<String>,
    destination_path: Option<String>,
    max_entries: usize,
    max_total_bytes: u64,
) -> Result<(), String> {
    if zip_paths.is_empty() {
        log_error!("No zip files provided");
        return Err(
            Error::new(ErrorCode::InvalidInput, "No zip files provided".to_string()).to_json(),
        );
    }

    if zip_paths.len() > 1 && destination_path.is_none() {
        log_error!("Destination path required for multiple zip files");
        return Err(Error::new(
            ErrorCode::InvalidInput,
            "Destination path required for multiple zip files".to_string(),
        )
        .to_json());
    }

    let dest_path_buf = match &destination_path {
        Some(dest) => PathBuf::from(dest),
        None => Path::new(&zip_paths[0])
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."))
            .to_path_buf(),
    };
    let dest_path = dest_path_buf.as_path();

    if !dest_path.exists() {
        log_error!("Destination path does not exist");
        return Err(Error::new(
            ErrorCode::ResourceNotFound,
            "Destination path does not exist".to_string(),
        )
        .to_json());
    }

    if !dest_path.is_dir() {
        log_error!("Destination path exists but is not a directory");
        return Err(Error::new(
            ErrorCode::InvalidInput,
            "Destination path exists but is not a directory".to_string(),
        )
        .to_json());
    }

    let mut total_extracted_bytes: u64 = 0;

    for zip_path_str in &zip_paths {
        let zip_path = Path::new(zip_path_str);
        if !zip_path.exists() {
            log_error!("Zip file does not exist: {}", zip_path.display());
            return Err(Error::new(
                ErrorCode::ResourceNotFound,
                format!("Zip file does not exist: {}", zip_path.display()),
            )
            .to_json());
        }

        let zip_name = match zip_path.file_stem() {
            Some(name) => name,
            None => {
                log_error!("Invalid zip filename");
                return Err(Error::new(
                    ErrorCode::InvalidInput,
                    "Invalid zip filename".to_string(),
                )
                .to_json());
            }
        };

        let file = fs::File::open(zip_path).map_err(|e| {
            log_error!("Failed to open zip file: {}", e);
            Error::new(
                ErrorCode::InternalError,
                format!("Failed to open zip file: {e}"),
            )
            .to_json()
        })?;

        let mut archive = zip::ZipArchive::new(file).map_err(|e| {
            log_error!("Failed to read zip archive: {}", e);
            Error::new(
                ErrorCode::InternalError,
                format!("Failed to read zip archive: {e}"),
            )
            .to_json()
        })?;

        if archive.len() > max_entries {
            log_error!(
                "Zip archive exceeds maximum entry limit ({} > {})",
                archive.len(),
                max_entries
            );
            return Err(Error::new(
                ErrorCode::InvalidInput,
                format!(
                    "Zip archive contains too many entries ({}, max allowed is {max_entries})",
                    archive.len()
                ),
            )
            .to_json());
        }

        // First pass: validate all entry names, reject symlinks, and check declared uncompressed size
        // before creating any directories or files on disk.
        let mut validated_entries: Vec<(PathBuf, bool)> = Vec::with_capacity(archive.len());
        let mut declared_bytes: u64 = total_extracted_bytes;
        let mut non_dir_count = 0usize;

        for i in 0..archive.len() {
            let entry = archive.by_index(i).map_err(|e| {
                log_error!("Failed to read zip entry: {}", e);
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to read zip entry: {e}"),
                )
                .to_json()
            })?;

            let is_unix_symlink = entry
                .unix_mode()
                .map(|mode| (mode & 0o170000) == 0o120000)
                .unwrap_or(false);
            if entry.is_symlink() || is_unix_symlink {
                log_error!("Rejecting symlink entry in zip archive: {}", entry.name());
                return Err(Error::new(
                    ErrorCode::InvalidInput,
                    format!(
                        "Zip archive contains unsupported symbolic link entry: '{}'",
                        entry.name()
                    ),
                )
                .to_json());
            }

            let raw_name = entry.name();
            let is_dir_entry =
                entry.is_dir() || raw_name.ends_with('/') || raw_name.ends_with('\\');
            let safe_rel_path =
                validate_zip_entry_path(raw_name, entry.enclosed_name()).map_err(|err| {
                    log_error!("{}", err.custom_message);
                    err.to_json()
                })?;

            if !is_dir_entry {
                non_dir_count += 1;
                declared_bytes = declared_bytes.saturating_add(entry.size());
                if declared_bytes > max_total_bytes {
                    log_error!(
                        "Zip archive exceeds maximum uncompressed size limit ({} > {})",
                        declared_bytes,
                        max_total_bytes
                    );
                    return Err(Error::new(
                        ErrorCode::InvalidInput,
                        format!(
                            "Zip archive exceeds maximum allowed uncompressed size ({max_total_bytes} bytes)"
                        ),
                    )
                    .to_json());
                }
            }

            validated_entries.push((safe_rel_path, is_dir_entry));
        }

        let is_single_file = non_dir_count == 1 && archive.len() == 1;

        let extract_path = if is_single_file {
            dest_path.to_path_buf()
        } else {
            let extract_path_initial = dest_path.join(zip_name);
            generate_unique_path_buf(&extract_path_initial, true).map_err(|err| {
                log_error!("{}", err.custom_message);
                err.to_json()
            })?
        };

        if !is_single_file {
            if let Err(e) = fs::create_dir_all(&extract_path) {
                log_error!("Failed to create extraction directory: {}", e);
                return Err(Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to create extraction directory: {e}"),
                )
                .to_json());
            }
        }

        for (i, (safe_rel_path, is_dir_entry)) in validated_entries.into_iter().enumerate() {
            let mut file = archive.by_index(i).map_err(|e| {
                log_error!("Failed to read zip entry: {}", e);
                Error::new(
                    ErrorCode::InternalError,
                    format!("Failed to read zip entry: {e}"),
                )
                .to_json()
            })?;

            let outpath = extract_path.join(&safe_rel_path);
            ensure_no_symlink_components(&extract_path, &outpath).map_err(|err| {
                log_error!("{}", err.custom_message);
                err.to_json()
            })?;

            if is_dir_entry {
                fs::create_dir_all(&outpath).map_err(|e| {
                    log_error!("Failed to create directory: {}", e);
                    Error::new(
                        ErrorCode::InternalError,
                        format!("Failed to create directory '{}': {e}", outpath.display()),
                    )
                    .to_json()
                })?;
            } else {
                let unique_outpath = generate_unique_path_buf(&outpath, false).map_err(|err| {
                    log_error!("{}", err.custom_message);
                    err.to_json()
                })?;

                ensure_no_symlink_components(&extract_path, &unique_outpath).map_err(|err| {
                    log_error!("{}", err.custom_message);
                    err.to_json()
                })?;

                if let Some(parent) = unique_outpath.parent() {
                    if !parent.exists() {
                        fs::create_dir_all(parent).map_err(|e| {
                            log_error!("Failed to create parent directory: {}", e);
                            Error::new(
                                ErrorCode::InternalError,
                                format!(
                                    "Failed to create parent directory '{}': {e}",
                                    parent.display()
                                ),
                            )
                            .to_json()
                        })?;
                    }
                }

                let mut outfile = fs::File::create(&unique_outpath).map_err(|e| {
                    log_error!("Failed to create file: {}", e);
                    Error::new(
                        ErrorCode::InternalError,
                        format!("Failed to create file '{}': {e}", unique_outpath.display()),
                    )
                    .to_json()
                })?;

                let remaining_budget = max_total_bytes.saturating_sub(total_extracted_bytes);
                let mut limited_reader = (&mut file).take(remaining_budget.saturating_add(1));
                let written = std::io::copy(&mut limited_reader, &mut outfile).map_err(|e| {
                    log_error!("Failed to write file: {}", e);
                    Error::new(
                        ErrorCode::InternalError,
                        format!("Failed to write file '{}': {e}", unique_outpath.display()),
                    )
                    .to_json()
                })?;
                drop(outfile);

                if written > remaining_budget {
                    let _ = fs_remove_file_with_retry(&unique_outpath);
                    log_error!("Zip extraction exceeded maximum allowed uncompressed bytes");
                    return Err(Error::new(
                        ErrorCode::InvalidInput,
                        format!(
                            "Zip archive exceeds maximum allowed uncompressed size ({max_total_bytes} bytes)"
                        ),
                    )
                    .to_json());
                }

                total_extracted_bytes = total_extracted_bytes.saturating_add(written);
            }
        }
        // NOTE: Never delete the user's source zip archive (`zip_path`) after extraction!
    }

    Ok(())
}

#[cfg(test)]
mod tests_file_system_operation_commands {
    use super::*;
    use crate::models::{count_subdirectories, count_subfiles};
    use tempfile::tempdir;

    #[tokio::test]
    async fn open_file_test() {
        use std::io::Write;
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test file in the temporary directory
        let mut test_path = temp_dir.path().to_path_buf();
        test_path.push("open_file_test.txt");

        // Write some content to the test file
        let mut test_file = fs::File::create(&test_path).expect("Failed to create test file");
        writeln!(test_file, "Hello, world!").expect("Failed to write to test file");

        // Ensure the file exists
        assert!(test_path.exists(), "Test file should exist before reading");

        // Open the file and read its contents
        let result = open_file(test_path.to_str().unwrap()).await;

        // Verify that the operation was successful
        assert!(result.is_ok(), "Failed to open file: {result:?}");

        // Verify the file contents
        assert_eq!(
            result.unwrap(),
            "Hello, world!\n",
            "File contents do not match expected value"
        );
    }

    #[tokio::test]
    #[cfg(feature = "open-file-in-app")]
    async fn open_in_default_app_test() {
        use std::env;
        let current_dir = env::current_dir().expect("Failed to get current directory");

        let file_extensions = vec!["txt", "pdf", "mp4", "jpg", "png", "html"];

        for file_extension in file_extensions {
            let test_path = current_dir
                .join("assets")
                .join(format!("dummy.{}", file_extension));

            // Ensure the file exists
            assert!(test_path.exists(), "Test file should exist before opening");

            // Open the file in the default application
            let result = open_in_default_app(test_path.to_str().unwrap()).await;

            // Verify that the operation was successful
            assert!(
                result.is_ok(),
                "Failed to open file in default app: {:?}",
                result
            );
        }
    }

    #[tokio::test]
    async fn failed_to_open_file_because_file_not_exists_test() {
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test file in the temporary directory
        let mut test_path = temp_dir.path().to_path_buf();
        test_path.push("open_file_test.txt");

        // Open the file and read its contents
        let result = open_file(test_path.to_str().unwrap()).await;

        // Verify that the operation was successful
        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );
        assert!(
            result.clone().unwrap_err().contains("File does not exist"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("405"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("ResourceNotFound"),
            "Error message does not match expected value"
        );
    }

    #[tokio::test]
    async fn failed_to_open_file_because_path_is_not_a_file_test() {
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test file in the temporary directory
        let mut test_path = temp_dir.path().to_path_buf();
        test_path.push("open_file_test.txt");

        // Create the test file
        fs::File::create(&test_path).unwrap();

        // Ensure the file exists
        assert!(test_path.exists(), "Test file should exist before reading");

        // Open the file and read its contents
        let result = open_file(temp_dir.path().to_str().unwrap()).await;

        // Verify that the operation was successful
        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );

        assert!(
            result.clone().unwrap_err().contains("Path is not a file"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("408"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("InvalidInput"),
            "Error message does not match expected value"
        );
    }

    #[cfg(feature = "long-tests")]
    #[tokio::test]
    async fn move_file_to_trash_test() {
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test file in the temporary directory
        let mut test_path = temp_dir.path().to_path_buf();
        test_path.push("move_to_trash_test.txt");

        // Create the test file
        fs::File::create(&test_path).unwrap();

        // Ensure the file exists
        assert!(test_path.exists(), "Test file should exist before deletion");

        eprintln!("Test file exists: {:?}", test_path);

        // Move the file to the trash
        let result = move_to_trash(test_path.to_str().unwrap()).await;

        // Verify that the operation was successful
        assert!(result.is_ok(), "Failed to move file to trash: {:?}", result);

        // Verify that the file no longer exists at the original path
        assert!(
            !test_path.exists(),
            "File should no longer exist at the original path"
        );

        // No manual cleanup needed, as the temporary directory is automatically deleted
    }

    #[tokio::test]
    async fn failed_move_to_trash_because_empty_path_test() {
        let result = move_to_trash("").await;
        assert!(
            result.is_err(),
            "Empty path should fail when moving to trash: {result:?}"
        );
        let err = result.unwrap_err();
        assert!(
            err.contains("Failed to move file or directory to trash"),
            "Unexpected error message: {err}"
        );
        assert!(
            err.contains("InternalError"),
            "Unexpected error code: {err}"
        );
    }

    #[tokio::test]
    async fn failed_move_to_trash_because_invalid_resource_test() {
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test file in the temporary directory
        let mut invalid_test_path = temp_dir.path().to_path_buf();
        invalid_test_path.push("move_to_trash_test.txt");

        // Ensure the file does not exist
        assert!(
            !invalid_test_path.exists(),
            "Test file should not exist before deletion"
        );

        eprintln!("Test file exists: {invalid_test_path:?}");

        // Move the file to the trash
        let result = move_to_trash(invalid_test_path.to_str().unwrap()).await;

        // Verify that the operation was successful
        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );

        assert!(
            result
                .clone()
                .unwrap_err()
                .contains("Failed to move file or directory to trash"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("500"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("InternalError"),
            "Error message does not match expected value"
        );
    }

    #[tokio::test]
    async fn create_file_test() {
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test file path in the temporary directory
        let test_path = temp_dir.path().join("create_file_test.txt");

        // Call the function to create the file
        let result = create_file(temp_dir.path().to_str().unwrap(), "create_file_test.txt").await;

        // Verify that the operation was successful
        assert!(result.is_ok(), "Failed to create file: {result:?}");

        // Verify that the file exists at the specified pat´ßp0
        assert!(test_path.exists(), "File should exist after creation");
    }
    #[tokio::test]
    async fn failed_to_create_file_because_directory_does_not_exist_test() {
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test file path in the temporary directory
        let test_path = temp_dir.path().join("missing_dir");

        // Call the function to create the file
        let result = create_file(test_path.to_str().unwrap(), "create_file_test.txt").await;

        // Verify that the operation was successful
        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );

        assert!(
            result
                .clone()
                .unwrap_err()
                .contains("Directory does not exist"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("405"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("ResourceNotFound"),
            "Error message does not match expected value"
        );
    }

    #[tokio::test]
    async fn failed_to_create_file_because_path_is_no_directory_test() {
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        let test_path = temp_dir.path().join("not_a_folder.txt");
        fs::File::create(&test_path).unwrap();

        // Call the function to create the file
        let result = create_file(test_path.to_str().unwrap(), "create_file_test.txt").await;

        // Verify that the operation was successful
        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );

        assert!(
            result.clone().unwrap_err().contains("Path is no directory"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("408"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("InvalidInput"),
            "Error message does not match expected value"
        );
    }

    #[tokio::test]
    async fn create_directory_test() {
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test directory path in the temporary directory
        let test_path = temp_dir.path().join("create_directory_test");

        // Call the function to create the directory
        let result =
            create_directory(temp_dir.path().to_str().unwrap(), "create_directory_test").await;

        // Verify that the operation was successful
        assert!(result.is_ok(), "Failed to create directory: {result:?}");

        // Verify that the directory exists at the specified path
        assert!(test_path.exists(), "Directory should exist after creation");
    }

    #[tokio::test]
    async fn failed_to_create_directory_because_parent_directory_does_not_exist_test() {
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test directory path in the temporary directory
        let test_path = temp_dir.path().join("missing_dir");

        // Call the function to create the directory
        let result = create_directory(
            test_path.join("not_a_parent_directory").to_str().unwrap(),
            "create_directory_test",
        )
        .await;

        // Verify that the operation was successful
        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );

        assert!(
            result
                .clone()
                .unwrap_err()
                .contains("Parent directory does not exist"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("405"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("ResourceNotFound"),
            "Error message does not match expected value"
        );
    }

    #[tokio::test]
    async fn open_directory_test() {
        use std::io::Write;
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");
        println!("Temporary directory created: {:?}", temp_dir.path());

        // Create a subdirectory
        let sub_dir_path = temp_dir.path().join("subdir");
        fs::create_dir(&sub_dir_path).expect("Failed to create subdirectory");
        println!("Temporary subdirectory created: {sub_dir_path:?}");

        // Create files in the root directory
        let file1_path = temp_dir.path().join("file1.txt");
        let mut file1 = fs::File::create(&file1_path).expect("Failed to create file1");
        writeln!(file1, "File 1 content").expect("Failed to write to file1");
        println!("File 1 created: {file1_path:?}");

        let file2_path = temp_dir.path().join("file2.txt");
        let mut file2 = fs::File::create(&file2_path).expect("Failed to create file2");
        writeln!(file2, "File 2 content").expect("Failed to write to file2");
        println!("File 2 created: {file2_path:?}");

        // Create files in the subdirectory
        let sub_file1_path = sub_dir_path.join("sub_file1.txt");
        let mut sub_file1 = fs::File::create(&sub_file1_path).expect("Failed to create sub_file1");
        writeln!(sub_file1, "Sub File 1 content").expect("Failed to write to sub_file1");
        println!("Sub File 1 created: {sub_file1_path:?}");

        let sub_file2_path = sub_dir_path.join("sub_file2.txt");
        let mut sub_file2 = fs::File::create(&sub_file2_path).expect("Failed to create sub_file2");
        writeln!(sub_file2, "Sub File 2 content").expect("Failed to write to sub_file2");
        println!("Sub File 2 created: {sub_file2_path:?}");

        // Call the open_directory function
        let result = open_directory(temp_dir.path().to_str().unwrap().to_string(), None).await;

        // Verify that the operation was successful
        assert!(result.is_ok(), "Failed to open directory: {result:?}");

        let entries = result.unwrap();
        let entries: Entries = serde_json::from_str(&entries).expect("Failed to parse JSON");

        // Verify directories
        assert_eq!(entries.directories.len(), 1, "Expected 1 subdirectory");
        assert_eq!(
            entries.directories[0].name, "subdir",
            "Subdirectory name does not match"
        );

        // Verify files in the root directory
        assert_eq!(
            entries.files.len(),
            2,
            "Expected 2 files in the root directory"
        );
        let file_names: Vec<String> = entries.files.iter().map(|f| f.name.clone()).collect();
        assert!(
            file_names.contains(&"file1.txt".to_string()),
            "file1.txt not found"
        );
        assert!(
            file_names.contains(&"file2.txt".to_string()),
            "file2.txt not found"
        );

        // Verify subdirectory contents
        let subdir_result = open_directory(sub_dir_path.to_str().unwrap().to_string(), None).await;
        assert!(
            subdir_result.is_ok(),
            "Failed to open subdirectory: {subdir_result:?}"
        );

        let subdir_entries = subdir_result.unwrap();
        let subdir_entries: Entries =
            serde_json::from_str(&subdir_entries).expect("Failed to parse JSON");
        assert_eq!(
            subdir_entries.files.len(),
            2,
            "Expected 2 files in the subdirectory"
        );
        let sub_file_names: Vec<String> = subdir_entries
            .files
            .iter()
            .map(|f| f.name.clone())
            .collect();
        assert!(
            sub_file_names.contains(&"sub_file1.txt".to_string()),
            "sub_file1.txt not found"
        );
        assert!(
            sub_file_names.contains(&"sub_file2.txt".to_string()),
            "sub_file2.txt not found"
        );
    }

    #[tokio::test]
    async fn failed_to_open_directory_because_directory_does_not_exist_test() {
        use super::*;
        use tempfile::tempdir;
        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test file in the temporary directory
        let mut test_path = temp_dir.path().to_path_buf();
        test_path.push("open_directory_test.txt");

        // Open the file and read its contents
        let result = open_directory(test_path.to_str().unwrap().to_string(), None).await;

        // Verify that the operation was successful
        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );

        assert!(
            result
                .clone()
                .unwrap_err()
                .contains("Directory does not exist"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("405"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("ResourceNotFound"),
            "Error message does not match expected value"
        );
    }

    #[tokio::test]
    async fn failed_to_open_directory_because_path_is_not_a_directory_test() {
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test file in the temporary directory
        let mut test_path = temp_dir.path().to_path_buf();
        test_path.push("open_directory_test.txt");

        // Create the test file
        fs::File::create(&test_path).unwrap();

        // Ensure the file exists
        assert!(test_path.exists(), "Test file should exist before reading");

        // Open the file and read its contents
        let result = open_directory(test_path.to_str().unwrap().to_string(), None).await;

        // Verify that the operation was successful
        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );

        assert!(
            result
                .clone()
                .unwrap_err()
                .contains("Path is not a directory"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("408"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("InvalidInput"),
            "Error message does not match expected value"
        );
    }

    #[tokio::test]
    async fn rename_file_test() {
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test file in the temporary directory
        let mut test_path = temp_dir.path().to_path_buf();
        test_path.push("rename_file_test.txt");

        // Create the test file
        fs::File::create(&test_path).unwrap();

        // Ensure the file exists
        assert!(test_path.exists(), "Test file should exist before renaming");

        // Rename the file
        let new_name = "renamed_file.txt";
        let new_path = temp_dir.path().join(new_name);
        let result = rename(test_path.to_str().unwrap(), new_path.to_str().unwrap()).await;

        // Verify that the operation was successful
        assert!(result.is_ok(), "Failed to rename file: {result:?}");

        // Verify that the file exists at the new path
        assert!(new_path.exists(), "File should exist at the new path");
    }

    #[tokio::test]
    async fn failed_to_rename_because_file_does_not_exist_test() {
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test file in the temporary directory
        let mut test_path = temp_dir.path().to_path_buf();
        test_path.push("rename_file_test.txt");

        // Rename the file
        let new_name = "renamed_file.txt";
        let new_path = temp_dir.path().join(new_name);
        let result = rename(test_path.to_str().unwrap(), new_path.to_str().unwrap()).await;

        // Verify that the operation was successful
        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );

        assert!(
            result.clone().unwrap_err().contains("File does not exist"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("405"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("ResourceNotFound"),
            "Error message does not match expected value"
        );
    }

    #[tokio::test]
    async fn failed_to_rename_because_new_path_already_exists_test() {
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test file in the temporary directory
        let mut test_path = temp_dir.path().to_path_buf();
        test_path.push("rename_file_test.txt");

        // Create the test file
        fs::File::create(&test_path).unwrap();

        // Ensure the file exists
        assert!(test_path.exists(), "Test file should exist before renaming");

        // Rename the file
        let new_name = "renamed_file.txt";
        let new_path = temp_dir.path().join(new_name);
        fs::File::create(&new_path).unwrap(); // Create the new path to simulate conflict

        let result = rename(test_path.to_str().unwrap(), new_path.to_str().unwrap()).await;

        // Verify that the operation was successful
        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );

        assert!(
            result
                .clone()
                .unwrap_err()
                .contains("New path already exists"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("409"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("ResourceAlreadyExists"),
            "Error message does not match expected value"
        );
    }

    #[tokio::test]
    async fn rename_directory_test() {
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test directory in the temporary directory
        let mut test_path = temp_dir.path().to_path_buf();
        test_path.push("rename_directory_test");

        // Create the test directory
        fs::create_dir(&test_path).unwrap();

        // Ensure the directory exists
        assert!(
            test_path.exists(),
            "Test directory should exist before renaming"
        );

        // Rename the directory
        let new_name = "renamed_directory";
        let new_path = temp_dir.path().join(new_name);
        let result = rename(test_path.to_str().unwrap(), new_path.to_str().unwrap()).await;

        // Verify that the operation was successful
        assert!(result.is_ok(), "Failed to rename directory: {result:?}");

        // Verify that the directory exists at the new path
        assert!(new_path.exists(), "Directory should exist at the new path");
    }

    #[tokio::test]
    async fn copy_file_test() {
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test file in the temporary directory
        let mut test_path = temp_dir.path().to_path_buf();
        test_path.push("copy_file_test.txt");

        // Create the test file
        fs::File::create(&test_path).unwrap();

        // Ensure the file exists
        assert!(test_path.exists(), "Test file should exist before copying");

        // Copy the file
        let new_name = "copied_file.txt";
        let new_path = temp_dir.path().join(new_name);
        let result = copy_file_or_dir_sync(&test_path, &new_path);

        // Verify that the operation was successful
        assert!(result.is_ok(), "Failed to copy file: {result:?}");

        // Verify that the copied file exists at the new path
        assert!(
            new_path.exists(),
            "Copied file should exist at the new path"
        );

        // Verify the old file still exists
        assert!(test_path.exists(), "Original file should still exist");
    }

    #[tokio::test]
    async fn copy_directory_test() {
        use std::io::Write;
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test directory in the temporary directory
        let test_path = temp_dir.path().join("copy_directory_test");
        fs::create_dir(&test_path).unwrap();

        // Create a file in the test directory
        let file_in_dir_path = test_path.join("file_in_dir.txt");
        let mut file_in_dir =
            fs::File::create(&file_in_dir_path).expect("Failed to create file in directory");
        writeln!(file_in_dir, "Content of file in directory").expect("Failed to write to file");

        // Create a subdirectory
        let subdir_path = test_path.join("subdir");
        fs::create_dir(&subdir_path).unwrap();

        // Create a file in the subdirectory
        let file_in_subdir_path = subdir_path.join("file_in_subdir.txt");
        let mut file_in_subdir =
            fs::File::create(&file_in_subdir_path).expect("Failed to create file in subdirectory");
        writeln!(file_in_subdir, "Content of file in subdirectory")
            .expect("Failed to write to file");

        // Ensure the directory structure exists
        assert!(
            test_path.exists(),
            "Test directory should exist before copying"
        );
        assert!(
            file_in_dir_path.exists(),
            "File in directory should exist before copying"
        );
        assert!(
            subdir_path.exists(),
            "Subdirectory should exist before copying"
        );
        assert!(
            file_in_subdir_path.exists(),
            "File in subdirectory should exist before copying"
        );

        // Copy the directory
        let copied_dir_name = "copied_directory";
        let copied_dir_path = temp_dir.path().join(copied_dir_name);
        let result = copy_file_or_dir_sync(&test_path, &copied_dir_path);

        // Verify that the operation was successful
        assert!(result.is_ok(), "Failed to copy directory: {result:?}");

        // Verify that the copied directory exists
        assert!(copied_dir_path.exists(), "Copied directory should exist");

        // Verify that the file in the copied directory exists
        let copied_file_in_dir_path = copied_dir_path.join("file_in_dir.txt");
        assert!(
            copied_file_in_dir_path.exists(),
            "Copied file in directory should exist"
        );

        // Verify that the subdirectory in the copied directory exists
        let copied_subdir_path = copied_dir_path.join("subdir");
        assert!(
            copied_subdir_path.exists(),
            "Copied subdirectory should exist"
        );

        // Verify that the file in the copied subdirectory exists
        let copied_file_in_subdir_path = copied_subdir_path.join("file_in_subdir.txt");
        assert!(
            copied_file_in_subdir_path.exists(),
            "Copied file in subdirectory should exist"
        );

        // Verify the original directory structure still exists
        assert!(test_path.exists(), "Original directory should still exist");
        assert!(
            file_in_dir_path.exists(),
            "Original file in directory should still exist"
        );
        assert!(
            subdir_path.exists(),
            "Original subdirectory should still exist"
        );
        assert!(
            file_in_subdir_path.exists(),
            "Original file in subdirectory should still exist"
        );
    }

    #[tokio::test]
    async fn failed_to_copy_file_or_dir_because_source_path_does_not_exist_test() {
        use tempfile::tempdir;

        // Create a temporary directory (automatically deleted when out of scope)
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test file in the temporary directory
        let mut test_path = temp_dir.path().to_path_buf();
        test_path.push("copy_file_test.txt");

        // Copy the file to a non-existing path
        let new_name = "copy_file_test.txt";
        let new_path = temp_dir.path().join(new_name);

        let result = copy_file_or_dir_sync(&test_path, &new_path);

        // Verify that the operation was successful
        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );

        assert!(
            result
                .clone()
                .unwrap_err()
                .contains("Source path does not exist"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("408"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("InvalidInput"),
            "Error message does not match expected value"
        );
    }

    #[tokio::test]
    async fn zip_single_file_test() {
        let temp_dir = tempdir().expect("Failed to create temporary directory");
        let test_file_path = temp_dir.path().join("test_file.txt");

        // Create and write to test file
        fs::write(&test_file_path, "Test content").expect("Failed to write test file");
        assert!(
            test_file_path.exists(),
            "Test file should exist before zipping"
        );

        // Zip the file
        let result = zip(vec![test_file_path.to_str().unwrap().to_string()], None).await;
        assert!(result.is_ok(), "Failed to zip file: {result:?}");

        // Check if zip file was created
        let zip_path = test_file_path.with_extension("zip");
        assert!(zip_path.exists(), "Zip file should exist after operation");

        // Verify zip contents
        let zip_file = fs::File::open(&zip_path).expect("Failed to open zip file");
        let mut archive = zip::ZipArchive::new(zip_file).expect("Failed to read zip archive");
        assert_eq!(archive.len(), 1, "Zip should contain exactly one file");

        let file = archive.by_index(0).expect("Failed to read file from zip");
        assert_eq!(file.name(), "test_file.txt", "Incorrect filename in zip");
    }

    #[tokio::test]
    async fn failed_to_zip_because_no_source_paths_provided_test() {
        let result = zip(vec![], None).await;

        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );

        assert!(
            result
                .clone()
                .unwrap_err()
                .contains("No source paths provided"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("408"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("InvalidInput"),
            "Error message does not match expected value"
        );
    }

    #[tokio::test]
    async fn failed_to_zip_because_destination_path_required_for_multiple_sources_test() {
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create test files
        let file1_path = temp_dir.path().join("file1.txt");
        let file2_path = temp_dir.path().join("file2.txt");
        fs::write(&file1_path, "Content 1").expect("Failed to write file1");
        fs::write(&file2_path, "Content 2").expect("Failed to write file2");

        // Zip multiple files without specifying destination
        let result = zip(
            vec![
                file1_path.to_str().unwrap().to_string(),
                file2_path.to_str().unwrap().to_string(),
            ],
            None,
        )
        .await;

        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );
        assert!(
            result
                .clone()
                .unwrap_err()
                .contains("Destination path required for multiple sources"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("408"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("InvalidInput"),
            "Error message does not match expected value"
        );
    }

    #[tokio::test]
    async fn failed_to_zip_because_source_path_does_not_exist_test() {
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        let result_zip = Some(
            temp_dir
                .path()
                .join("result.zip")
                .to_str()
                .unwrap()
                .to_string(),
        );

        // Create a test file
        let test_file_path = temp_dir.path().join("test_file.txt");
        fs::write(&test_file_path, "Test content").expect("Failed to write test file");

        // Attempt to zip a non-existing file
        let non_existing_file_path = temp_dir.path().join("non_existing_file.txt");
        let result = zip(
            vec![
                test_file_path.to_str().unwrap().to_string(),
                non_existing_file_path.to_str().unwrap().to_string(),
            ],
            result_zip,
        )
        .await;

        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );

        assert!(
            result
                .clone()
                .unwrap_err()
                .contains("Source path does not exist"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("405"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("ResourceNotFound"),
            "Error message does not match expected value"
        );
    }

    #[tokio::test]
    async fn unzip_single_file_test() {
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test zip file
        let zip_path = temp_dir.path().join("test.zip");
        let mut zip = ZipWriter::new(fs::File::create(&zip_path).unwrap());

        zip.start_file::<_, ()>("test.txt", FileOptions::default())
            .unwrap();
        zip.write_all(b"Hello, World!").unwrap();
        zip.finish().unwrap();

        // Test extraction without specifying destination
        let result = unzip(vec![zip_path.to_str().unwrap().to_string()], None).await;

        assert!(result.is_ok(), "Failed to extract zip: {result:?}");

        // Verify extracted contents
        // For single file, the file is extracted to the parent directory of the zip
        let test_file = zip_path.parent().unwrap().join("test.txt");

        assert!(test_file.exists(), "Extracted test.txt should exist");
        assert_eq!(
            fs::read_to_string(&test_file).unwrap(),
            "Hello, World!",
            "Extracted content should match"
        );
    }

    #[tokio::test]
    async fn failed_to_unzip_because_no_zip_files_provided_test() {
        let result = unzip(vec![], None).await;

        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );

        assert!(
            result
                .clone()
                .unwrap_err()
                .contains("No zip files provided"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("408"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("InvalidInput"),
            "Error message does not match expected value"
        );
    }

    #[tokio::test]
    async fn failed_to_unzip_because_zip_file_does_not_exist_test() {
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test zip file
        let zip_path = temp_dir.path().join("non_existing.zip");

        // Test extraction of a non-existing zip file
        let result = unzip(vec![zip_path.to_str().unwrap().to_string()], None).await;

        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );

        assert!(
            result
                .clone()
                .unwrap_err()
                .contains("Zip file does not exist"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("405"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("ResourceNotFound"),
            "Error message does not match expected value"
        );
    }

    #[tokio::test]
    async fn failed_to_unzip_because_destination_path_required_for_multiple_zip_files_test() {
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create test zip files
        let zip1_path = temp_dir.path().join("test1.zip");
        let zip2_path = temp_dir.path().join("test2.zip");

        // Create content for first zip
        let mut zip1 = ZipWriter::new(fs::File::create(&zip1_path).unwrap());
        zip1.start_file::<_, ()>("file1.txt", FileOptions::default())
            .unwrap();
        zip1.write_all(b"Content 1").unwrap();
        zip1.finish().unwrap();

        // Create content for second zip
        let mut zip2 = ZipWriter::new(fs::File::create(&zip2_path).unwrap());
        zip2.start_file::<_, ()>("file2.txt", FileOptions::default())
            .unwrap();
        zip2.write_all(b"Content 2").unwrap();
        zip2.finish().unwrap();

        // Test extraction of multiple zips without specifying destination
        let result = unzip(
            vec![
                zip1_path.to_str().unwrap().to_string(),
                zip2_path.to_str().unwrap().to_string(),
            ],
            None,
        )
        .await;

        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );

        assert!(
            result
                .clone()
                .unwrap_err()
                .contains("Destination path required for multiple zip files"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("408"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("InvalidInput"),
            "Error message does not match expected value"
        );
    }

    #[tokio::test]
    async fn failed_to_unzip_because_failed_to_create_extraction_directory_test() {
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // Create a test zip file
        let zip_path = temp_dir.path().join("test.zip");
        let zip2_path = temp_dir.path().join("test2.zip");
        let mut zip = ZipWriter::new(fs::File::create(&zip_path).unwrap());

        zip.start_file::<_, ()>("test.txt", FileOptions::default())
            .unwrap();
        zip.write_all(b"Hello, World!").unwrap();
        zip.finish().unwrap();

        let mut zip2 = ZipWriter::new(fs::File::create(&zip2_path).unwrap());
        zip2.start_file::<_, ()>("test2.txt", FileOptions::default())
            .unwrap();
        zip2.write_all(b"Hello, World!").unwrap();
        zip2.finish().unwrap();

        // Attempt to unzip to an invalid destination path
        let invalid_dest = temp_dir.path().join("invalid");
        let result = unzip(
            vec![
                zip_path.to_str().unwrap().to_string(),
                zip2_path.to_str().unwrap().to_string(),
            ], // needs to be more than one path
            Some(invalid_dest.to_str().unwrap().to_string()),
        )
        .await;

        assert!(
            result.is_err(),
            "Failed test (should throw an error): {result:?}"
        );

        assert!(
            result
                .clone()
                .unwrap_err()
                .contains("Destination path does not exist"),
            "Error message does not match expected value"
        );

        assert!(
            result.clone().unwrap_err().contains("405"),
            "Error message does not match expected value"
        );

        assert!(
            result.unwrap_err().contains("ResourceNotFound"),
            "Error message does not match expected value"
        );
    }

    // =========================================================================
    // TP-SEC-04 (BUG-004): create_file & create_directory path traversal guard
    // =========================================================================

    #[tokio::test]
    async fn tp_sec_04_create_file_and_directory_reject_path_traversal_and_separators() {
        let temp_dir = tempdir().expect("Failed to create temporary directory");
        let base_dir = temp_dir.path().join("base_dir");
        fs::create_dir(&base_dir).unwrap();
        let outside_abs = temp_dir.path().join("abs_escaped");

        let invalid_names = [
            "../escaped",
            "..\\escaped",
            "a/b",
            "a\\b",
            ".",
            "..",
            "",
            "   ",
            "/etc/pwn_explr_test",
            outside_abs.to_str().unwrap(),
        ];

        for bad_name in invalid_names {
            let file_res = create_file(base_dir.to_str().unwrap(), bad_name).await;
            assert!(
                file_res.is_err(),
                "create_file should reject invalid name '{bad_name}'"
            );
            let file_err = file_res.unwrap_err();
            assert!(
                file_err.contains("InvalidInput") && file_err.contains("408"),
                "Expected InvalidInput (408) for create_file('{bad_name}'), got: {file_err}"
            );

            let dir_res = create_directory(base_dir.to_str().unwrap(), bad_name).await;
            assert!(
                dir_res.is_err(),
                "create_directory should reject invalid name '{bad_name}'"
            );
            let dir_err = dir_res.unwrap_err();
            assert!(
                dir_err.contains("InvalidInput") && dir_err.contains("408"),
                "Expected InvalidInput (408) for create_directory('{bad_name}'), got: {dir_err}"
            );
        }

        // Verify nothing was created outside base_dir or inside base_dir
        assert!(!temp_dir.path().join("escaped").exists());
        assert!(!outside_abs.exists());
        assert_eq!(fs::read_dir(&base_dir).unwrap().count(), 0);
    }

    // =========================================================================
    // TP-SEC-03 (BUG-003): unzip preserves archive, rejects Zip-Slip / symlinks / zip-bomb
    // =========================================================================

    #[tokio::test]
    async fn tp_sec_03_unzip_preserves_source_archive_and_rejects_dot_traversal_and_symlinks() {
        let temp_dir = tempdir().expect("Failed to create temporary directory");
        let dest_dir = temp_dir.path().join("dest");
        fs::create_dir(&dest_dir).unwrap();

        // 1) Valid multi-file archive: source .zip MUST NOT be deleted after extraction
        let valid_zip_path = temp_dir.path().join("keep_me.zip");
        {
            let mut zw = ZipWriter::new(fs::File::create(&valid_zip_path).unwrap());
            zw.start_file::<_, ()>("folder/a.txt", FileOptions::default())
                .unwrap();
            zw.write_all(b"alpha").unwrap();
            zw.start_file::<_, ()>("folder/b.txt", FileOptions::default())
                .unwrap();
            zw.write_all(b"beta").unwrap();
            zw.finish().unwrap();
        }
        let res = unzip(
            vec![valid_zip_path.to_str().unwrap().to_string()],
            Some(dest_dir.to_str().unwrap().to_string()),
        )
        .await;
        assert!(res.is_ok(), "Valid unzip should succeed: {res:?}");
        assert!(
            valid_zip_path.exists(),
            "Source .zip archive MUST NOT be deleted after extraction"
        );
        assert_eq!(
            fs::read_to_string(dest_dir.join("keep_me").join("folder").join("a.txt")).unwrap(),
            "alpha"
        );

        // 2a) Archive with `.` / `..` / `/..` without trailing `/` (empty mangled_name escape)
        for bad_entry in [".", "..", "/.."] {
            let dot_zip = temp_dir.path().join("dot_escape.zip");
            {
                let mut zw = ZipWriter::new(fs::File::create(&dot_zip).unwrap());
                zw.start_file::<_, ()>("legit.txt", FileOptions::default())
                    .unwrap();
                zw.write_all(b"ok").unwrap();
                zw.start_file::<_, ()>(bad_entry, FileOptions::default())
                    .unwrap();
                zw.write_all(b"escaped").unwrap();
                zw.finish().unwrap();
            }
            let extract_dest = temp_dir.path().join("dot_dest");
            fs::create_dir_all(&extract_dest).unwrap();
            let err_res = unzip(
                vec![dot_zip.to_str().unwrap().to_string()],
                Some(extract_dest.to_str().unwrap().to_string()),
            )
            .await;
            assert!(
                err_res.is_err(),
                "Archive with entry '{bad_entry}' must be rejected"
            );
            assert!(
                !extract_dest.join("dot_escape (1)").exists(),
                "Must not write escaped file into dest_path outside extract_path"
            );
            assert!(
                dot_zip.exists(),
                "Source zip must not be deleted on failure"
            );
        }

        // 2b) Archive with `../../escape.txt`
        let slip_zip = temp_dir.path().join("slip.zip");
        {
            let mut zw = ZipWriter::new(fs::File::create(&slip_zip).unwrap());
            zw.start_file::<_, ()>("../../escape.txt", FileOptions::default())
                .unwrap();
            zw.write_all(b"pwned").unwrap();
            zw.finish().unwrap();
        }
        let slip_res = unzip(
            vec![slip_zip.to_str().unwrap().to_string()],
            Some(dest_dir.to_str().unwrap().to_string()),
        )
        .await;
        assert!(
            slip_res.is_err(),
            "Zip-Slip entry '../../escape.txt' must fail"
        );
        assert!(!temp_dir.path().join("escape.txt").exists());

        // 2c) Archive with symlink entry (Unix mode 0o120777)
        let symlink_zip = temp_dir.path().join("symlink_entry.zip");
        {
            let mut zw = ZipWriter::new(fs::File::create(&symlink_zip).unwrap());
            zw.add_symlink("evil_link", "/etc/passwd", FileOptions::<()>::default())
                .unwrap();
            zw.finish().unwrap();
        }
        let sym_res = unzip(
            vec![symlink_zip.to_str().unwrap().to_string()],
            Some(dest_dir.to_str().unwrap().to_string()),
        )
        .await;
        assert!(
            sym_res.is_err(),
            "Symlink entry in zip archive must be rejected"
        );

        // 2d) Zip-bomb protection (exceeding total bytes cap)
        let bomb_zip = temp_dir.path().join("bomb.zip");
        {
            let mut zw = ZipWriter::new(fs::File::create(&bomb_zip).unwrap());
            zw.start_file::<_, ()>("big.bin", FileOptions::default())
                .unwrap();
            let chunk = vec![0u8; 64 * 1024];
            for _ in 0..8 {
                zw.write_all(&chunk).unwrap();
            }
            zw.finish().unwrap();
        }
        let bomb_dest = temp_dir.path().join("bomb_dest");
        fs::create_dir(&bomb_dest).unwrap();
        let bomb_res = unzip_with_limits_sync(
            vec![bomb_zip.to_str().unwrap().to_string()],
            Some(bomb_dest.to_str().unwrap().to_string()),
            100,
            128 * 1024, // 128 KiB cap vs 512 KiB archive payload
        );
        assert!(
            bomb_res.is_err(),
            "Zip archive exceeding max_total_bytes cap must be rejected"
        );
        assert!(
            bomb_res
                .unwrap_err()
                .contains("exceeds maximum allowed uncompressed size"),
            "Expected size limit error message"
        );
    }

    // =========================================================================
    // TP-BE-01 (BUG-008): copy_file_or_dir & generate_unique_path for dot folders and symlink loops
    // =========================================================================

    #[tokio::test]
    async fn tp_be_01_copy_dot_directory_preserves_folder_name_and_breaks_symlink_cycles() {
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // 1) Folder `a.b` copied into directory where `a.b` already exists -> `a.b (1)` (not `a (1).b`)
        let src_dir = temp_dir.path().join("src").join("a.b");
        fs::create_dir_all(&src_dir).unwrap();
        fs::write(src_dir.join("hello.txt"), "world").unwrap();

        let target_parent = temp_dir.path().join("target");
        fs::create_dir_all(&target_parent).unwrap();
        let dest_ab = target_parent.join("a.b");

        // First copy creates `target/a.b`
        let res1 = copy_file_or_dir_sync(&src_dir, &dest_ab);
        assert!(res1.is_ok(), "First copy of a.b should succeed: {res1:?}");
        assert!(dest_ab.is_dir());

        // Second copy to `target/a.b` must create `target/a.b (1)`, NOT `target/a (1).b`
        let res2 = copy_file_or_dir_sync(&src_dir, &dest_ab);
        assert!(res2.is_ok(), "Second copy of a.b should succeed: {res2:?}");
        assert!(
            target_parent.join("a.b (1)").is_dir(),
            "Expected 'a.b (1)' directory to be created"
        );
        assert!(
            !target_parent.join("a (1).b").exists(),
            "Must not corrupt dot-folder name into 'a (1).b'"
        );

        // Exhaustion of unique path attempts returns Err instead of overwriting original_path
        let exhausted = generate_unique_path_with_limit(&dest_ab, true, 1);
        assert!(
            exhausted.is_err(),
            "generate_unique_path_with_limit must return Err when limit is reached"
        );
        assert_eq!(
            exhausted.unwrap_err().message_from_code,
            ErrorCode::ResourceAlreadyExists
        );

        // 2) Symlink cycle inside source directory must not cause infinite recursion
        #[cfg(unix)]
        {
            let cycle_src = temp_dir.path().join("cycle_src");
            fs::create_dir_all(&cycle_src).unwrap();
            fs::write(cycle_src.join("file.txt"), "data").unwrap();
            std::os::unix::fs::symlink(&cycle_src, cycle_src.join("loop_back")).unwrap();

            let cycle_dst = temp_dir.path().join("cycle_dst");
            let cycle_res = copy_file_or_dir_sync(&cycle_src, &cycle_dst);
            assert!(
                cycle_res.is_ok(),
                "Copying directory with symlink loop must finish without infinite recursion: {cycle_res:?}"
            );
            assert!(cycle_dst.join("file.txt").is_file());
            assert!(!cycle_dst.join("loop_back").exists());
        }
    }

    // =========================================================================
    // TP-BE-02 (BUG-009): zip does not self-truncate .zip and cleans up on missing source
    // =========================================================================

    #[tokio::test]
    async fn tp_be_02_zip_preserves_existing_zip_source_and_leaves_no_partial_archive_on_error() {
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // 1) Create a valid archive.zip and call zip(vec!["archive.zip"], None)
        let archive_path = temp_dir.path().join("archive.zip");
        {
            let mut zw = ZipWriter::new(fs::File::create(&archive_path).unwrap());
            zw.start_file::<_, ()>("inside.txt", FileOptions::default())
                .unwrap();
            zw.write_all(b"important archive payload").unwrap();
            zw.finish().unwrap();
        }
        let original_bytes = fs::read(&archive_path).unwrap();
        assert!(!original_bytes.is_empty());

        let self_zip_res = zip(vec![archive_path.to_str().unwrap().to_string()], None).await;
        assert!(
            self_zip_res.is_ok(),
            "zip(['archive.zip'], None) should succeed via unique output path: {self_zip_res:?}"
        );
        assert_eq!(
            fs::read(&archive_path).unwrap(),
            original_bytes,
            "Original archive.zip MUST NOT be truncated or modified"
        );
        assert!(
            temp_dir.path().join("archive (1).zip").is_file(),
            "New archive 'archive (1).zip' should be created"
        );

        // 2) zip(vec!["valid.txt", "missing.txt"], Some("out.zip")) must not leave broken out.zip
        let valid_txt = temp_dir.path().join("valid.txt");
        fs::write(&valid_txt, "valid content").unwrap();
        let missing_txt = temp_dir.path().join("missing.txt");
        let out_zip = temp_dir.path().join("out.zip");

        let fail_res = zip(
            vec![
                valid_txt.to_str().unwrap().to_string(),
                missing_txt.to_str().unwrap().to_string(),
            ],
            Some(out_zip.to_str().unwrap().to_string()),
        )
        .await;
        assert!(fail_res.is_err(), "Zip with missing source must fail");
        assert!(
            !out_zip.exists(),
            "Failed zip operation must not leave a partial or empty out.zip on disk"
        );
    }

    // =========================================================================
    // TP-BE-03 (BUG-010): open_directory returns valid & broken symlinks with is_symlink: true
    // =========================================================================

    #[tokio::test]
    async fn tp_be_03_open_directory_includes_valid_and_broken_symlinks_and_counts_single_pass() {
        let temp_dir = tempdir().expect("Failed to create temporary directory");
        let root = temp_dir.path();

        let real_file = root.join("real.txt");
        fs::write(&real_file, "hello").unwrap();

        let real_sub = root.join("real_sub");
        fs::create_dir(&real_sub).unwrap();
        fs::write(real_sub.join("nested.txt"), "1").unwrap();
        fs::create_dir(real_sub.join("nested_dir")).unwrap();

        // Verify count_subentries_single_pass matches legacy helpers
        let (f_cnt, d_cnt) = count_subentries_single_pass(&real_sub);
        assert_eq!(f_cnt, count_subfiles(real_sub.to_str().unwrap()));
        assert_eq!(d_cnt, count_subdirectories(real_sub.to_str().unwrap()));

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&real_file, root.join("link_file.txt")).unwrap();
            std::os::unix::fs::symlink(&real_sub, root.join("link_dir")).unwrap();
            std::os::unix::fs::symlink(root.join("nonexistent_target"), root.join("broken_link"))
                .unwrap();

            let json = open_directory(root.to_str().unwrap().to_string(), None)
                .await
                .expect("open_directory should succeed");
            let entries: Entries = serde_json::from_str(&json).unwrap();

            let link_dir = entries
                .directories
                .iter()
                .find(|d| d.name == "link_dir")
                .expect("Valid directory symlink must appear in directories");
            assert!(link_dir.is_symlink, "link_dir must have is_symlink == true");
            assert_eq!(link_dir.sub_file_count, 1);
            assert_eq!(link_dir.sub_dir_count, 1);

            let link_file = entries
                .files
                .iter()
                .find(|f| f.name == "link_file.txt")
                .expect("Valid file symlink must appear in files");
            assert!(
                link_file.is_symlink,
                "link_file.txt must have is_symlink == true"
            );

            let broken = entries
                .files
                .iter()
                .find(|f| f.name == "broken_link")
                .expect("Broken symlink must appear in files instead of vanishing");
            assert!(
                broken.is_symlink,
                "broken_link must have is_symlink == true"
            );
        }
    }

    // =========================================================================
    // TP-BE-09 (BUG-044): rename case-collision protection on Linux & Unicode case rename
    // =========================================================================

    #[tokio::test]
    async fn tp_be_09_rename_prevents_case_collision_overwrite_and_supports_unicode_case_rename() {
        let temp_dir = tempdir().expect("Failed to create temporary directory");

        // 1) Pure helper supports Cyrillic case-only rename and mixed path separators
        assert!(names_differ_only_by_case(
            Path::new("C:/Users/Тест.txt"),
            Path::new("C:\\Users\\тест.txt")
        ));
        assert!(!names_differ_only_by_case(
            Path::new("/tmp/Тест.txt"),
            Path::new("/tmp/Тест.txt")
        ));

        // 2) Renaming Cyrillic casing when only one file exists succeeds
        let cyr_upper = temp_dir.path().join("Тест.txt");
        let cyr_lower = temp_dir.path().join("тест.txt");
        fs::write(&cyr_upper, "cyrillic content").unwrap();

        let cyr_res = rename(cyr_upper.to_str().unwrap(), cyr_lower.to_str().unwrap()).await;
        assert!(
            cyr_res.is_ok(),
            "Cyrillic case rename 'Тест.txt' -> 'тест.txt' should succeed: {cyr_res:?}"
        );
        assert_eq!(fs::read_to_string(&cyr_lower).unwrap(), "cyrillic content");

        // 3) On case-sensitive filesystems (Linux), when both `file.txt` and `FILE.txt` exist,
        //    renaming `file.txt` -> `FILE.txt` must fail with ResourceAlreadyExists (409).
        #[cfg(target_os = "linux")]
        {
            let lower = temp_dir.path().join("file.txt");
            let upper = temp_dir.path().join("FILE.txt");
            fs::write(&lower, "lower").unwrap();
            fs::write(&upper, "upper").unwrap();

            let collision_res = rename(lower.to_str().unwrap(), upper.to_str().unwrap()).await;
            assert!(
                collision_res.is_err(),
                "Renaming file.txt -> FILE.txt when FILE.txt exists as a distinct file on Linux must fail"
            );
            let err = collision_res.unwrap_err();
            assert!(
                err.contains("ResourceAlreadyExists") && err.contains("409"),
                "Expected ResourceAlreadyExists (409), got: {err}"
            );
            assert_eq!(
                fs::read_to_string(&upper).unwrap(),
                "upper",
                "Existing FILE.txt must not be overwritten"
            );
        }
    }

    #[test]
    fn test_copy_single_file_buffered_preserves_contents() {
        let temp_dir = tempfile::tempdir().unwrap();
        let src = temp_dir.path().join("src.bin");
        let dst = temp_dir.path().join("dst.bin");
        let payload = vec![42u8; 300_000];
        fs::write(&src, &payload).unwrap();

        let copied = copy_single_file_buffered(&src, &dst, None).unwrap();
        assert_eq!(copied, payload.len() as u64);
        assert_eq!(fs::read(&dst).unwrap(), payload);
    }

    #[test]
    fn test_read_text_file_window_and_save_text_file() {
        let temp_dir = tempfile::tempdir().unwrap();
        let file_path = temp_dir.path().join("notes.txt");
        let path_str = file_path.to_str().unwrap();

        save_text_file_sync(path_str, "line1\nline2\nline3\n").unwrap();
        let win = read_text_file_window_sync(path_str, None, None).unwrap();
        assert_eq!(win.text, "line1\nline2\nline3\n");
        assert!(!win.is_large_readonly);
        assert_eq!(win.offset, 0);
        assert_eq!(win.bytes_read, 18);

        let offset_win = read_text_file_window_sync(path_str, Some(6), Some(4096)).unwrap();
        assert_eq!(offset_win.text, "line2\nline3\n");
        assert_eq!(offset_win.offset, 6);

        let large_path = temp_dir.path().join("large.log");
        let large_str = large_path.to_str().unwrap();
        let large_data = vec![b'A'; (TEXT_EDITOR_EDITABLE_LIMIT as usize) + 128];
        fs::write(&large_path, &large_data).unwrap();
        let large_win = read_text_file_window_sync(large_str, Some(1024), Some(8192)).unwrap();
        assert!(large_win.is_large_readonly);
        assert_eq!(large_win.bytes_read, 8192);
        assert_eq!(large_win.offset, 1024);
    }

    #[test]
    fn test_get_directory_stats_recursive_size_and_counts() {
        let temp_dir = tempfile::tempdir().unwrap();
        let sub = temp_dir.path().join("nested");
        fs::create_dir_all(&sub).unwrap();
        fs::write(temp_dir.path().join("a.bin"), vec![1u8; 1000]).unwrap();
        fs::write(sub.join("b.bin"), vec![2u8; 2500]).unwrap();

        let gen = DIR_STATS_GEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        let stats = get_directory_stats_sync(
            temp_dir.path().to_str().unwrap(),
            gen,
            std::time::Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(stats.size_in_bytes, 3500);
        assert_eq!(stats.total_files, 2);
        assert_eq!(stats.total_folders, 1);
        assert!(!stats.truncated);
    }

    // =========================================================================
    // Block A (v0.3.0): Fast Win32 Enumeration, Reparse/Junctions & Async Child Counts
    // =========================================================================

    #[tokio::test]
    async fn block_a_open_directory_1500_files_fast_listing_and_skip_child_counts() {
        let temp_dir = tempfile::tempdir().expect("create temp dir");
        let root = temp_dir.path();

        // Verify Win32 search pattern preserves trailing backslash on both `C:\` and `\\?\C:\`
        #[cfg(target_os = "windows")]
        {
            let encode_nul = |s: &str| -> Vec<u16> { s.encode_utf16().chain(Some(0)).collect() };
            assert_eq!(
                win32_fast_dir::build_search_pattern(Path::new(r"C:\")),
                encode_nul(r"C:\*")
            );
            assert_eq!(
                win32_fast_dir::build_search_pattern(Path::new(r"\\?\C:\")),
                encode_nul(r"\\?\C:\*")
            );
            assert_eq!(
                win32_fast_dir::build_search_pattern(Path::new(r"\\?\C:\\")),
                encode_nul(r"\\?\C:\*")
            );
            assert_eq!(
                win32_fast_dir::build_search_pattern(Path::new(r"\\server\share\")),
                encode_nul(r"\\server\share\*")
            );
        }

        for i in 0..1500usize {
            let file_path = root.join(format!("item_{i:04}.dat"));
            let payload = vec![b'x'; (i % 17) + 1];
            fs::write(&file_path, &payload).unwrap();
            if i == 7 {
                let mut perms = fs::metadata(&file_path).unwrap().permissions();
                perms.set_readonly(true);
                fs::set_permissions(&file_path, perms).unwrap();
            }
        }

        let sub_a = root.join("sub_alpha");
        let sub_b = root.join("sub_beta");
        fs::create_dir(&sub_a).unwrap();
        fs::create_dir(&sub_b).unwrap();
        fs::write(sub_a.join("f1.txt"), "1").unwrap();
        fs::write(sub_a.join("f2.txt"), "2").unwrap();
        fs::create_dir(sub_a.join("nested")).unwrap();
        fs::write(sub_b.join("only.txt"), "only").unwrap();

        // 1) Fast path: skip_child_counts = Some(true) leaves sub counts at 0
        let fast_json = open_directory(root.to_string_lossy().into_owned(), Some(true))
            .await
            .expect("open_directory with skip_child_counts=true should succeed");
        let fast_entries: Entries = serde_json::from_str(&fast_json).unwrap();
        assert_eq!(fast_entries.files.len(), 1500);
        assert_eq!(fast_entries.directories.len(), 2);
        for dir in &fast_entries.directories {
            assert_eq!(dir.sub_file_count, 0);
            assert_eq!(dir.sub_dir_count, 0);
        }

        // Verify size, readonly attribute, and UTC timestamps match std::fs::metadata
        let sample = fast_entries
            .files
            .iter()
            .find(|f| f.name == "item_0007.dat")
            .expect("item_0007.dat must be present");
        let sample_path = root.join("item_0007.dat");
        let std_md = fs::metadata(&sample_path).unwrap();
        assert_eq!(sample.size_in_bytes, std_md.len());
        assert!(!sample.is_symlink);
        #[cfg(target_os = "windows")]
        {
            assert_eq!(sample.access_rights_as_string, "r--r--r--");
            assert_eq!(sample.access_rights_as_number, 0o444);
        }
        assert_eq!(
            sample.last_modified,
            format_system_time(std_md.modified().unwrap())
        );

        // Clean up readonly attribute so TempDir removal succeeds on Windows
        #[cfg(target_os = "windows")]
        #[allow(clippy::permissions_set_readonly_false)]
        {
            let mut writable = fs::metadata(&sample_path).unwrap().permissions();
            writable.set_readonly(false);
            let _ = fs::set_permissions(&sample_path, writable);
        }

        // 2) Backward-compatible path: skip_child_counts = None (and open_directory_sync) computes counts
        let full_json = open_directory_sync(root.to_str().unwrap())
            .expect("open_directory_sync should succeed");
        let full_entries: Entries = serde_json::from_str(&full_json).unwrap();
        let dir_a = full_entries
            .directories
            .iter()
            .find(|d| d.name == "sub_alpha")
            .unwrap();
        assert_eq!((dir_a.sub_file_count, dir_a.sub_dir_count), (2, 1));
        let dir_b = full_entries
            .directories
            .iter()
            .find(|d| d.name == "sub_beta")
            .unwrap();
        assert_eq!((dir_b.sub_file_count, dir_b.sub_dir_count), (1, 0));

        // 3) Async get_directory_child_counts hydrates exact counts & cancels stale generations
        let batch_paths = vec![
            sub_a.to_string_lossy().into_owned(),
            sub_b.to_string_lossy().into_owned(),
        ];
        let hydrated = get_directory_child_counts(batch_paths.clone())
            .await
            .expect("get_directory_child_counts should succeed");
        assert_eq!(
            hydrated.get(&sub_a.to_string_lossy().into_owned()),
            Some(&(2, 1))
        );
        assert_eq!(
            hydrated.get(&sub_b.to_string_lossy().into_owned()),
            Some(&(1, 0))
        );

        // Stale generation is cooperatively cancelled immediately
        let current_gen = CHILD_COUNTS_GEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let cancelled = get_directory_child_counts_sync(batch_paths, current_gen).unwrap();
        assert!(
            cancelled.is_empty(),
            "Superseded generation should cancel immediately"
        );
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn block_a_windows_reparse_junction_broken_link_and_access_denied_fallback() {
        let temp_dir = tempfile::tempdir().expect("create temp dir");
        let root = temp_dir.path();

        // Verify Win32 search pattern preserves trailing backslash on both `C:\` and `\\?\C:\`
        #[cfg(target_os = "windows")]
        {
            let encode_nul = |s: &str| -> Vec<u16> { s.encode_utf16().chain(Some(0)).collect() };
            assert_eq!(
                win32_fast_dir::build_search_pattern(Path::new(r"C:\")),
                encode_nul(r"C:\*")
            );
            assert_eq!(
                win32_fast_dir::build_search_pattern(Path::new(r"\\?\C:\")),
                encode_nul(r"\\?\C:\*")
            );
            assert_eq!(
                win32_fast_dir::build_search_pattern(Path::new(r"\\?\C:\\")),
                encode_nul(r"\\?\C:\*")
            );
            assert_eq!(
                win32_fast_dir::build_search_pattern(Path::new(r"\\server\share\")),
                encode_nul(r"\\server\share\*")
            );
        }

        let target_dir = temp_dir.path().join("real_target");
        fs::create_dir(&target_dir).unwrap();
        fs::write(target_dir.join("inside.txt"), "junction payload").unwrap();
        fs::create_dir(target_dir.join("inside_sub")).unwrap();

        let listing_dir = root.join("listing");
        fs::create_dir(&listing_dir).unwrap();
        let junction_path = listing_dir.join("valid_junction");

        // Create an NTFS directory junction without requiring admin privileges
        let mklink_ok = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                junction_path.to_str().unwrap(),
                target_dir.to_str().unwrap(),
            ])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        assert!(mklink_ok, "cmd /C mklink /J should succeed in temp_dir");

        // Create a broken junction pointing to a deleted target
        let doomed_target = temp_dir.path().join("doomed_target");
        fs::create_dir(&doomed_target).unwrap();
        let broken_junction = listing_dir.join("broken_junction");
        let broken_ok = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                broken_junction.to_str().unwrap(),
                doomed_target.to_str().unwrap(),
            ])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        assert!(
            broken_ok,
            "cmd /C mklink /J for broken_junction should succeed"
        );
        fs::remove_dir(&doomed_target).unwrap();

        let json = open_directory(listing_dir.to_string_lossy().into_owned(), Some(false))
            .await
            .expect("open_directory on listing_dir should succeed");
        let entries: Entries = serde_json::from_str(&json).unwrap();

        let valid_j = entries
            .directories
            .iter()
            .find(|d| d.name == "valid_junction")
            .expect("valid_junction must classify as directory");
        assert!(
            valid_j.is_symlink,
            "valid_junction must have is_symlink=true"
        );
        assert_eq!((valid_j.sub_file_count, valid_j.sub_dir_count), (1, 1));

        let broken_j = entries
            .files
            .iter()
            .find(|f| f.name == "broken_junction")
            .expect("broken_junction must surface in files");
        assert!(
            broken_j.is_symlink,
            "broken_junction must have is_symlink=true"
        );

        // Deny FILE_LIST_DIRECTORY (RD) on the junction reparse point itself (like Windows system junctions)
        // while keeping `target_dir` readable, and verify fallback keeps paths rooted under `junction_path`.
        let deny_ok = std::process::Command::new("icacls")
            .args([
                junction_path.to_str().unwrap(),
                "/L",
                "/deny",
                "*S-1-1-0:(RD)",
            ])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);

        if deny_ok {
            let j_json_res =
                open_directory(junction_path.to_string_lossy().into_owned(), Some(false)).await;
            let counts_on_denied_j = count_subentries_single_pass(&junction_path);

            // Always reset ACL before assertions so TempDir cleanup never fails
            let _ = std::process::Command::new("icacls")
                .args([junction_path.to_str().unwrap(), "/L", "/reset"])
                .output();

            let j_json =
                j_json_res.expect("open_directory should fall back to readable junction target");
            let j_entries: Entries = serde_json::from_str(&j_json).unwrap();
            assert_eq!(j_entries.files.len(), 1);
            assert_eq!(j_entries.directories.len(), 1);
            assert_eq!(
                Path::new(&j_entries.files[0].path),
                junction_path.join("inside.txt"),
                "Returned file path must remain rooted under junction_path"
            );
            assert_eq!(
                Path::new(&j_entries.directories[0].path),
                junction_path.join("inside_sub"),
                "Returned directory path must remain rooted under junction_path"
            );
            assert_eq!(counts_on_denied_j, (1, 1));
        }
    }

    struct FailingMidStreamReader {
        emitted: usize,
        fail_after: usize,
    }

    impl Read for FailingMidStreamReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.emitted >= self.fail_after {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "simulated mid-stream I/O drop",
                ));
            }
            let n = buf.len().min(self.fail_after - self.emitted);
            buf[..n].fill(b'X');
            self.emitted += n;
            Ok(n)
        }
    }

    #[test]
    fn block_c_atomic_copy_preserves_mtime_and_protects_target_on_cancel_or_error() {
        let dir = tempdir().expect("create temp dir");
        let src = dir.path().join("source.bin");
        let dst = dir.path().join("target.bin");

        let src_payload = vec![b'N'; 600 * 1024]; // > 2 chunks of 256 KiB
        fs::write(&src, &src_payload).unwrap();
        let custom_mtime = std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_123);
        {
            let f = fs::OpenOptions::new().write(true).open(&src).unwrap();
            f.set_modified(custom_mtime).unwrap();
        }
        let expected_src_mtime = fs::metadata(&src).unwrap().modified().unwrap();

        // Seed existing destination file that MUST survive failed/cancelled overwrites
        let original_target_bytes = b"ORIGINAL-INTACT-DESTINATION-DATA";
        fs::write(&dst, original_target_bytes).unwrap();
        let orig_dst_mtime = std::time::UNIX_EPOCH + Duration::from_secs(1_650_000_000);
        {
            let f = fs::OpenOptions::new().write(true).open(&dst).unwrap();
            f.set_modified(orig_dst_mtime).unwrap();
        }
        let expected_orig_dst_mtime = fs::metadata(&dst).unwrap().modified().unwrap();

        // 1) Mid-stream cancellation during overwrite preserves original target & removes temp sibling
        let token = OperationToken::new();
        let mut seen_chunks = 0usize;
        let mut src_file = fs::File::open(&src).unwrap();
        let cancel_res = stream_reader_to_atomic_file(
            &mut src_file,
            &dst,
            true,
            Some(expected_src_mtime),
            "explr-tmp",
            Some(&token),
            |_chunk| {
                seen_chunks += 1;
                if seen_chunks == 1 {
                    token.cancel();
                }
            },
        );
        assert_eq!(cancel_res, Err("Operation cancelled".to_string()));
        assert_eq!(fs::read(&dst).unwrap(), original_target_bytes);
        assert_eq!(
            fs::metadata(&dst).unwrap().modified().unwrap(),
            expected_orig_dst_mtime
        );
        let leftover_tmps: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains(".explr-tmp-"))
            .collect();
        assert!(
            leftover_tmps.is_empty(),
            "All .explr-tmp-* sibling files must be deleted after cancellation"
        );

        // 2) Mid-stream reader error during overwrite preserves original target & removes temp sibling
        let mut failing_reader = FailingMidStreamReader {
            emitted: 0,
            fail_after: 300 * 1024,
        };
        let err_res = stream_reader_to_atomic_file(
            &mut failing_reader,
            &dst,
            true,
            None,
            "explr-tmp",
            None,
            |_| {},
        );
        assert!(err_res.is_err());
        assert_eq!(fs::read(&dst).unwrap(), original_target_bytes);
        let leftover_after_err: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains(".explr-tmp-"))
            .collect();
        assert!(leftover_after_err.is_empty());

        // 3) Successful atomic overwrite replaces contents cleanly and preserves source mtime
        let ok_bytes = copy_file_or_dir_controlled(&src, &dst, true, None, None)
            .expect("atomic overwrite should succeed");
        assert_eq!(ok_bytes, src_payload.len() as u64);
        assert_eq!(fs::read(&dst).unwrap(), src_payload);
        let final_dst_mtime = fs::metadata(&dst).unwrap().modified().unwrap();
        let diff = final_dst_mtime
            .duration_since(expected_src_mtime)
            .unwrap_or_else(|e| e.duration());
        assert!(
            diff <= Duration::from_secs(2),
            "Destination mtime ({final_dst_mtime:?}) must match source mtime ({expected_src_mtime:?})"
        );
    }

    #[test]
    fn block_c_transient_sharing_violation_retry_recovers_and_stops_after_budget() {
        let mut calls = 0usize;
        let recovered = retry_io_with_delays(
            || {
                calls += 1;
                if calls <= 2 {
                    Err(std::io::Error::from_raw_os_error(
                        WIN32_ERROR_SHARING_VIOLATION,
                    ))
                } else {
                    Ok("renamed")
                }
            },
            &[1, 1, 1],
        );
        assert_eq!(recovered.unwrap(), "renamed");
        assert_eq!(calls, 3);

        // Exhausting all 3 retries returns the original sharing violation error
        let mut perm_calls = 0usize;
        let exhausted: std::io::Result<()> = retry_io_with_delays(
            || {
                perm_calls += 1;
                Err(std::io::Error::from_raw_os_error(
                    WIN32_ERROR_LOCK_VIOLATION,
                ))
            },
            &[1, 1, 1],
        );
        assert_eq!(
            exhausted.unwrap_err().raw_os_error(),
            Some(WIN32_ERROR_LOCK_VIOLATION)
        );
        assert_eq!(perm_calls, 4);
    }

    #[test]
    fn block_d_bulk_rename_overlapping_chain_and_undo_reversal() {
        let dir = tempfile::tempdir().expect("tempdir");
        let a1 = dir.path().join("a1.txt");
        let a2 = dir.path().join("a2.txt");
        let a3 = dir.path().join("a3.txt");

        fs::write(&a1, b"payload-one").unwrap();
        fs::write(&a2, b"payload-two").unwrap();

        let batch = vec![
            RenamePair {
                old_path: a1.to_string_lossy().into_owned(),
                new_path: a2.to_string_lossy().into_owned(),
            },
            RenamePair {
                old_path: a2.to_string_lossy().into_owned(),
                new_path: a3.to_string_lossy().into_owned(),
            },
        ];

        let applied =
            bulk_rename_items_sync(batch.clone()).expect("overlapping chain must succeed");
        assert_eq!(applied, batch);
        assert!(!a1.exists(), "a1.txt should have moved to a2.txt");
        assert_eq!(fs::read(&a2).unwrap(), b"payload-one");
        assert_eq!(fs::read(&a3).unwrap(), b"payload-two");

        // No temporary staging files left behind
        let leftover_tmps: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains(".explr-bren-"))
            .collect();
        assert!(leftover_tmps.is_empty());

        // Reverse the batch for atomic Undo (new_path -> old_path)
        let undo_batch: Vec<RenamePair> = applied
            .into_iter()
            .map(|p| RenamePair {
                old_path: p.new_path,
                new_path: p.old_path,
            })
            .collect();
        bulk_rename_items_sync(undo_batch).expect("undo reversal batch must succeed");

        assert_eq!(fs::read(&a1).unwrap(), b"payload-one");
        assert_eq!(fs::read(&a2).unwrap(), b"payload-two");
        assert!(!a3.exists());
    }

    #[test]
    fn block_d_bulk_rename_case_only_rename() {
        let dir = tempfile::tempdir().expect("tempdir");
        let lower = dir.path().join("report_2026.sql");
        let upper = dir.path().join("REPORT_2026.SQL");
        fs::write(&lower, b"SELECT 1;").unwrap();

        let applied = bulk_rename_items_sync(vec![RenamePair {
            old_path: lower.to_string_lossy().into_owned(),
            new_path: upper.to_string_lossy().into_owned(),
        }])
        .expect("case-only bulk rename must succeed");
        assert_eq!(applied.len(), 1);
        assert_eq!(fs::read(&upper).unwrap(), b"SELECT 1;");

        let actual_names: Vec<String> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(actual_names, vec!["REPORT_2026.SQL".to_string()]);
    }

    #[test]
    fn block_d_bulk_rename_collision_rejection_and_mid_stage_rollback_without_data_loss() {
        let dir = tempfile::tempdir().expect("tempdir");
        let f1 = dir.path().join("item1.sql");
        let f2 = dir.path().join("item2.sql");
        let bystander = dir.path().join("existing_bystander.sql");

        fs::write(&f1, b"content-1").unwrap();
        fs::write(&f2, b"content-2").unwrap();
        fs::write(&bystander, b"do-not-clobber").unwrap();

        // 1) Clobbering an unselected existing file is rejected without touching any files
        let clobber_err = bulk_rename_items_sync(vec![
            RenamePair {
                old_path: f1.to_string_lossy().into_owned(),
                new_path: dir
                    .path()
                    .join("renamed1.sql")
                    .to_string_lossy()
                    .into_owned(),
            },
            RenamePair {
                old_path: f2.to_string_lossy().into_owned(),
                new_path: bystander.to_string_lossy().into_owned(),
            },
        ]);
        assert!(
            clobber_err.is_err(),
            "clobbering unselected file must be rejected"
        );
        assert_eq!(fs::read(&f1).unwrap(), b"content-1");
        assert_eq!(fs::read(&f2).unwrap(), b"content-2");
        assert_eq!(fs::read(&bystander).unwrap(), b"do-not-clobber");
        assert!(!dir.path().join("renamed1.sql").exists());

        // 2) Duplicate target names within the batch are rejected
        let dup_target = dir.path().join("same_target.sql");
        let dup_err = bulk_rename_items_sync(vec![
            RenamePair {
                old_path: f1.to_string_lossy().into_owned(),
                new_path: dup_target.to_string_lossy().into_owned(),
            },
            RenamePair {
                old_path: f2.to_string_lossy().into_owned(),
                new_path: dup_target.to_string_lossy().into_owned(),
            },
        ]);
        assert!(dup_err.is_err(), "duplicate target paths must be rejected");
        assert_eq!(fs::read(&f1).unwrap(), b"content-1");
        assert_eq!(fs::read(&f2).unwrap(), b"content-2");

        // 3) Phase-1 failure on item #1 rolls back item #0 cleanly from .explr-bren-* temp sibling
        let stage_fail_res = bulk_rename_items_with_stage_fn(
            vec![
                RenamePair {
                    old_path: f1.to_string_lossy().into_owned(),
                    new_path: f2.to_string_lossy().into_owned(),
                },
                RenamePair {
                    old_path: f2.to_string_lossy().into_owned(),
                    new_path: dir.path().join("item3.sql").to_string_lossy().into_owned(),
                },
            ],
            |idx, from, to| {
                if idx == 1 {
                    Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "simulated lock failure on second item",
                    ))
                } else {
                    fs_rename_with_retry(from, to)
                }
            },
        );
        assert!(
            stage_fail_res.is_err(),
            "simulated phase-1 failure must return Err"
        );
        assert_eq!(fs::read(&f1).unwrap(), b"content-1");
        assert_eq!(fs::read(&f2).unwrap(), b"content-2");
        assert!(!dir.path().join("item3.sql").exists());
        let leftover: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains(".explr-bren-"))
            .collect();
        assert!(
            leftover.is_empty(),
            "rollback must leave zero .explr-bren-*.tmp files"
        );
    }
}
