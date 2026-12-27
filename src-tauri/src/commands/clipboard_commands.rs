#[cfg(any(windows, test))]
use crate::commands::file_system_operation_commands::{
    atomic_swap_temp_file, build_sibling_temp_path, TempSiblingGuard,
};
#[cfg(windows)]
use crate::commands::operations_control::OperationRegistration;
#[cfg(any(windows, test))]
use crate::commands::operations_control::OperationToken;
use serde::Serialize;
#[cfg(any(windows, test))]
use std::collections::HashMap;
#[cfg(any(windows, test))]
use std::fs::{self, OpenOptions};
#[cfg(any(windows, test))]
use std::io::Write;
#[cfg(any(windows, test))]
use std::path::{Path, PathBuf};

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SystemClipboardFiles {
    pub paths: Vec<String>,
    pub virtual_names: Vec<String>,
    pub has_virtual_files: bool,
    pub cut: bool,
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VirtualFileDescriptor {
    pub relative_path: String,
    pub is_dir: bool,
    pub size: Option<u64>,
}

/// Builds a Win32 `DROPFILES` clipboard payload (20-byte header with `pFiles = 20`,
/// `fWide = 1`, followed by UTF-16LE NUL-terminated paths and a trailing NUL).
#[cfg(any(windows, test))]
pub fn build_dropfiles_buffer(paths: &[String]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(20 + paths.len() * 32 + 2);
    // DROPFILES header: pFiles (u32), pt.x (i32), pt.y (i32), fNC (i32), fWide (i32)
    buf.extend_from_slice(&20u32.to_le_bytes());
    buf.extend_from_slice(&0i32.to_le_bytes());
    buf.extend_from_slice(&0i32.to_le_bytes());
    buf.extend_from_slice(&0i32.to_le_bytes());
    buf.extend_from_slice(&1i32.to_le_bytes());

    for path in paths {
        for unit in path
            .chars()
            .filter(|&c| c != '\0')
            .collect::<String>()
            .encode_utf16()
        {
            buf.extend_from_slice(&unit.to_le_bytes());
        }
        buf.extend_from_slice(&0u16.to_le_bytes());
    }
    // Double-NUL termination
    buf.extend_from_slice(&0u16.to_le_bytes());
    buf
}

/// Binary layout of Win32 `FILEDESCRIPTORW` (592 bytes, 4-byte aligned).
#[cfg(any(windows, test))]
#[repr(C)]
#[derive(Clone, Copy)]
pub struct FileDescriptorW {
    pub dw_flags: u32,
    pub clsid: [u8; 16],
    pub sizel: [i32; 2],
    pub pointl: [i32; 2],
    pub dw_file_attributes: u32,
    pub ft_creation_time: [u32; 2],
    pub ft_last_access_time: [u32; 2],
    pub ft_last_write_time: [u32; 2],
    pub n_file_size_high: u32,
    pub n_file_size_low: u32,
    pub c_file_name: [u16; 260],
}

/// Binary layout of legacy ANSI Win32 `FILEDESCRIPTORA` (332 bytes, 4-byte aligned,
/// `c_file_name` is 260 bytes at offset 72).
#[cfg(any(windows, test))]
#[repr(C)]
#[derive(Clone, Copy)]
pub struct FileDescriptorA {
    pub dw_flags: u32,
    pub clsid: [u8; 16],
    pub sizel: [i32; 2],
    pub pointl: [i32; 2],
    pub dw_file_attributes: u32,
    pub ft_creation_time: [u32; 2],
    pub ft_last_access_time: [u32; 2],
    pub ft_last_write_time: [u32; 2],
    pub n_file_size_high: u32,
    pub n_file_size_low: u32,
    pub c_file_name: [u8; 260],
}

#[cfg(any(windows, test))]
const _: () = assert!(std::mem::size_of::<FileDescriptorA>() == 332);
#[cfg(any(windows, test))]
const _: () = assert!(std::mem::offset_of!(FileDescriptorA, c_file_name) == 72);

#[cfg(any(windows, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VirtualPasteConflictMode {
    KeepBoth,
    Overwrite,
    Skip,
}

#[cfg(any(windows, test))]
impl VirtualPasteConflictMode {
    pub fn parse(raw: Option<&str>) -> Result<Self, String> {
        match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            None | Some("") | Some("keep_both") | Some("duplicate") | Some("rename") => {
                Ok(Self::KeepBoth)
            }
            Some("overwrite") | Some("replace") => Ok(Self::Overwrite),
            Some("skip") => Ok(Self::Skip),
            Some(other) => Err(format!(
                "Unsupported virtual clipboard conflict_mode: '{other}'"
            )),
        }
    }
}

#[cfg(any(windows, test))]
const FD_ATTRIBUTES: u32 = 0x0000_0004;
#[cfg(any(windows, test))]
const FD_FILESIZE: u32 = 0x0000_0040;
#[cfg(any(windows, test))]
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;

/// Sanitizes a relative path coming from `FileGroupDescriptorW` (e.g. RDP CLIPRDR)
/// so it cannot escape the destination directory.
#[cfg(any(windows, test))]
pub fn sanitize_virtual_relative_path(raw: &str) -> Option<String> {
    let mut parts: Vec<&str> = Vec::new();
    for segment in raw.split(['\\', '/']) {
        let trimmed = segment.trim();
        if trimmed.is_empty() || trimmed == "." {
            continue;
        }
        if trimmed == ".." {
            return None;
        }
        // Reject drive prefixes like "C:"
        if trimmed.contains(':') {
            return None;
        }
        parts.push(trimmed);
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

/// Parses a raw `FILEGROUPDESCRIPTORW` byte buffer into `VirtualFileDescriptor` entries.
#[cfg(any(windows, test))]
pub fn parse_file_group_descriptor_w(bytes: &[u8]) -> Vec<VirtualFileDescriptor> {
    if bytes.len() < 4 {
        return Vec::new();
    }
    let count = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    let entry_size = std::mem::size_of::<FileDescriptorW>();
    let available = (bytes.len() - 4) / entry_size;
    let n = count.min(available);

    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let offset = 4 + i * entry_size;
        let desc = unsafe {
            std::ptr::read_unaligned(bytes.as_ptr().add(offset) as *const FileDescriptorW)
        };
        let nul_pos = desc
            .c_file_name
            .iter()
            .position(|&u| u == 0)
            .unwrap_or(desc.c_file_name.len());
        let raw_name = String::from_utf16_lossy(&desc.c_file_name[..nul_pos]);
        let Some(relative_path) = sanitize_virtual_relative_path(&raw_name) else {
            continue;
        };
        let is_dir = (desc.dw_flags & FD_ATTRIBUTES) != 0
            && (desc.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        let size = if (desc.dw_flags & FD_FILESIZE) != 0 {
            Some(((desc.n_file_size_high as u64) << 32) | (desc.n_file_size_low as u64))
        } else {
            None
        };
        out.push(VirtualFileDescriptor {
            relative_path,
            is_dir,
            size,
        });
    }
    out
}

#[cfg(windows)]
fn decode_ansi_cp_acp(bytes: &[u8]) -> String {
    const CP_ACP: u32 = 0;
    #[link(name = "kernel32")]
    extern "system" {
        fn MultiByteToWideChar(
            CodePage: u32,
            dwFlags: u32,
            lpMultiByteStr: *const u8,
            cbMultiByte: i32,
            lpWideCharStr: *mut u16,
            cchWideChar: i32,
        ) -> i32;
    }

    if bytes.is_empty() {
        return String::new();
    }
    // SAFETY: `bytes` is a valid slice; passing `cchWideChar = 0` queries required UTF-16 buffer length.
    let needed = unsafe {
        MultiByteToWideChar(
            CP_ACP,
            0,
            bytes.as_ptr(),
            bytes.len() as i32,
            std::ptr::null_mut(),
            0,
        )
    };
    if needed <= 0 {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    let mut wide = vec![0u16; needed as usize];
    // SAFETY: `wide` has `needed` writable `u16` slots.
    let written = unsafe {
        MultiByteToWideChar(
            CP_ACP,
            0,
            bytes.as_ptr(),
            bytes.len() as i32,
            wide.as_mut_ptr(),
            needed,
        )
    };
    if written <= 0 {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    String::from_utf16_lossy(&wide[..written as usize])
}

#[cfg(all(not(windows), test))]
fn decode_ansi_cp_acp(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// Parses a legacy ANSI `FILEGROUPDESCRIPTORA` byte buffer (`cItems: u32` followed by
/// 332-byte `FILEDESCRIPTORA` structs) into `VirtualFileDescriptor` entries.
#[cfg(any(windows, test))]
pub fn parse_file_group_descriptor_a(bytes: &[u8]) -> Vec<VirtualFileDescriptor> {
    if bytes.len() < 4 {
        return Vec::new();
    }
    let count = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    let entry_size = std::mem::size_of::<FileDescriptorA>();
    let available = (bytes.len() - 4) / entry_size;
    let n = count.min(available);

    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let offset = 4 + i * entry_size;
        // SAFETY: `offset + entry_size <= bytes.len()` and `read_unaligned` handles arbitrary byte alignment.
        let desc = unsafe {
            std::ptr::read_unaligned(bytes.as_ptr().add(offset) as *const FileDescriptorA)
        };
        let nul_pos = desc
            .c_file_name
            .iter()
            .position(|&b| b == 0)
            .unwrap_or(desc.c_file_name.len());
        let raw_name = decode_ansi_cp_acp(&desc.c_file_name[..nul_pos]);
        let Some(relative_path) = sanitize_virtual_relative_path(&raw_name) else {
            continue;
        };
        let is_dir = (desc.dw_flags & FD_ATTRIBUTES) != 0
            && (desc.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        let size = if (desc.dw_flags & FD_FILESIZE) != 0 {
            Some(((desc.n_file_size_high as u64) << 32) | (desc.n_file_size_low as u64))
        } else {
            None
        };
        out.push(VirtualFileDescriptor {
            relative_path,
            is_dir,
            size,
        });
    }
    out
}

/// Resolves the output path for a virtual clipboard entry according to `conflict_mode`,
/// keeping top-level folder renames consistent across nested children in `KeepBoth` mode.
#[cfg(any(windows, test))]
pub fn resolve_virtual_paste_target(
    base_dir: &Path,
    relative_path: &str,
    is_dir: bool,
    conflict_mode: VirtualPasteConflictMode,
    top_level_remap: &mut HashMap<String, Option<String>>,
) -> Option<PathBuf> {
    let mut segments: Vec<String> = relative_path
        .split('/')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    if segments.is_empty() {
        return None;
    }

    let first = segments[0].clone();
    let top_is_dir = is_dir || segments.len() > 1;

    match conflict_mode {
        VirtualPasteConflictMode::Overwrite => {
            let mut out = base_dir.to_path_buf();
            for seg in segments {
                out.push(seg);
            }
            Some(out)
        }
        VirtualPasteConflictMode::Skip => {
            let mapped = top_level_remap
                .entry(first.clone())
                .or_insert_with(|| {
                    if base_dir.join(&first).exists() {
                        None
                    } else {
                        Some(first.clone())
                    }
                })
                .clone()?;
            segments[0] = mapped;
            let mut out = base_dir.to_path_buf();
            for seg in &segments {
                out.push(seg);
            }
            if !is_dir && out.exists() {
                return None;
            }
            Some(out)
        }
        VirtualPasteConflictMode::KeepBoth => {
            let mapped = top_level_remap
                .entry(first.clone())
                .or_insert_with(|| {
                    let candidate = base_dir.join(&first);
                    if !candidate.exists() {
                        return Some(first.clone());
                    }
                    if top_is_dir {
                        for idx in 1..=9999 {
                            let name = format!("{first} ({idx})");
                            if !base_dir.join(&name).exists() {
                                return Some(name);
                            }
                        }
                        Some(first.clone())
                    } else {
                        let stem = candidate
                            .file_stem()
                            .and_then(|s| s.to_str())
                            .unwrap_or("file");
                        let ext = candidate.extension().and_then(|e| e.to_str());
                        for idx in 1..=9999 {
                            let name = match ext {
                                Some(e) if !e.is_empty() => format!("{stem} ({idx}).{e}"),
                                _ => format!("{stem} ({idx})"),
                            };
                            if !base_dir.join(&name).exists() {
                                return Some(name);
                            }
                        }
                        Some(first.clone())
                    }
                })
                .clone()?;
            segments[0] = mapped;
            let mut out = base_dir.to_path_buf();
            for seg in &segments {
                out.push(seg);
            }
            if !is_dir && out.exists() {
                let parent = out.parent().unwrap_or(base_dir);
                let stem = out.file_stem().and_then(|s| s.to_str()).unwrap_or("file");
                let ext = out.extension().and_then(|e| e.to_str());
                for idx in 1..=9999 {
                    let candidate_name = match ext {
                        Some(e) if !e.is_empty() => format!("{stem} ({idx}).{e}"),
                        _ => format!("{stem} ({idx})"),
                    };
                    let candidate = parent.join(candidate_name);
                    if !candidate.exists() {
                        return Some(candidate);
                    }
                }
            }
            Some(out)
        }
    }
}

/// Streams virtual clipboard chunks into a temporary `.explr-vclip-tmp-*` sibling file and
/// atomically swaps into `target` only after clean EOF. Immediately deletes the temporary
/// file if reading fails or `token.checkpoint()` detects cancellation.
#[cfg(any(windows, test))]
pub fn write_virtual_stream_atomic<F, P>(
    target: &Path,
    overwrite: bool,
    token: Option<&OperationToken>,
    mut read_next_chunk: F,
    mut on_progress: P,
) -> Result<u64, String>
where
    F: FnMut(&mut [u8]) -> Result<usize, String>,
    P: FnMut(u64),
{
    if let Some(tok) = token {
        tok.checkpoint()?;
    }

    if let Some(parent) = target.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "Failed to create parent directory '{}': {e}",
                    parent.display()
                )
            })?;
        }
    }

    let temp_path = build_sibling_temp_path(target, "explr-vclip-tmp");
    let mut temp_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)
        .map_err(|e| {
            format!(
                "Failed to create virtual clipboard temp file '{}': {e}",
                temp_path.display()
            )
        })?;
    let mut cleanup_guard = TempSiblingGuard::new(temp_path);

    let mut chunk_buf = vec![0u8; 256 * 1024];
    let mut written_total = 0u64;

    loop {
        if let Some(tok) = token {
            tok.checkpoint()?;
        }
        let n = read_next_chunk(&mut chunk_buf)?;
        if n == 0 {
            break;
        }
        if let Some(tok) = token {
            tok.checkpoint()?;
        }
        temp_file
            .write_all(&chunk_buf[..n])
            .map_err(|e| format!("Failed writing '{}': {e}", target.display()))?;
        written_total = written_total.saturating_add(n as u64);
        on_progress(n as u64);
    }

    temp_file
        .flush()
        .map_err(|e| format!("Failed flushing '{}': {e}", target.display()))?;
    drop(temp_file);

    if let Some(tok) = token {
        tok.checkpoint()?;
    }

    atomic_swap_temp_file(&cleanup_guard.path, target, overwrite)
        .map_err(|e| format!("Failed finalizing virtual file '{}': {e}", target.display()))?;
    cleanup_guard.disarm();
    Ok(written_total)
}

#[cfg(windows)]
mod win_clipboard {
    use super::{
        build_dropfiles_buffer, parse_file_group_descriptor_a, parse_file_group_descriptor_w,
        resolve_virtual_paste_target, write_virtual_stream_atomic, OperationRegistration,
        SystemClipboardFiles, VirtualFileDescriptor, VirtualPasteConflictMode,
    };
    use serde::Serialize;
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::fs;
    use std::path::Path;
    use std::ptr;
    use std::thread;
    use std::time::{Duration, Instant};
    use tauri::Emitter;

    const CF_UNICODETEXT: u32 = 13;
    const CF_HDROP: u32 = 15;
    const GMEM_MOVEABLE: u32 = 0x0002;
    const DROPEFFECT_COPY: u32 = 1;
    const DROPEFFECT_MOVE: u32 = 2;

    const DVASPECT_CONTENT: u32 = 1;
    const TYMED_HGLOBAL: u32 = 1;
    const TYMED_ISTREAM: u32 = 4;

    #[repr(C)]
    struct FormatEtc {
        cf_format: u16,
        ptd: *mut c_void,
        dw_aspect: u32,
        lindex: i32,
        tymed: u32,
    }

    #[repr(C)]
    struct StgMedium {
        tymed: u32,
        data: *mut c_void,
        punk_for_release: *mut c_void,
    }

    #[repr(C)]
    struct IUnknownVtbl {
        query_interface:
            unsafe extern "system" fn(*mut c_void, *const c_void, *mut *mut c_void) -> i32,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
    }

    #[repr(C)]
    struct IDataObjectVtbl {
        base: IUnknownVtbl,
        get_data: unsafe extern "system" fn(*mut c_void, *const FormatEtc, *mut StgMedium) -> i32,
    }

    #[repr(C)]
    struct IStreamVtbl {
        base: IUnknownVtbl,
        read: unsafe extern "system" fn(*mut c_void, *mut c_void, u32, *mut u32) -> i32,
    }

    #[derive(Debug, Clone, Serialize)]
    struct OperationProgressPayload {
        operation_id: String,
        bytes_done: u64,
        bytes_total: Option<u64>,
        items_done: usize,
        items_total: usize,
        current_item: String,
    }

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hWndNewOwner: *mut c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(uFormat: u32, hMem: *mut c_void) -> *mut c_void;
        fn GetClipboardData(uFormat: u32) -> *mut c_void;
        fn IsClipboardFormatAvailable(format: u32) -> i32;
        fn RegisterClipboardFormatW(lpszFormat: *const u16) -> u32;
        fn GetClipboardSequenceNumber() -> u32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalAlloc(uFlags: u32, dwBytes: usize) -> *mut c_void;
        fn GlobalFree(hMem: *mut c_void) -> *mut c_void;
        fn GlobalLock(hMem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(hMem: *mut c_void) -> i32;
        fn GlobalSize(hMem: *mut c_void) -> usize;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn DragQueryFileW(hDrop: *mut c_void, iFile: u32, lpszFile: *mut u16, cch: u32) -> u32;
    }

    #[link(name = "ole32")]
    extern "system" {
        fn OleInitialize(pvReserved: *mut c_void) -> i32;
        fn OleUninitialize();
        fn OleGetClipboard(ppDataObj: *mut *mut c_void) -> i32;
        fn ReleaseStgMedium(pmedium: *mut StgMedium);
    }

    struct ClipboardGuard;

    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                CloseClipboard();
            }
        }
    }

    struct OleGuard {
        initialized: bool,
    }

    impl Drop for OleGuard {
        fn drop(&mut self) {
            if self.initialized {
                unsafe {
                    OleUninitialize();
                }
            }
        }
    }

    struct ComObjectGuard(*mut c_void);

    impl Drop for ComObjectGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let vtbl = *(self.0 as *const *const IUnknownVtbl);
                    ((*vtbl).release)(self.0);
                }
            }
        }
    }

    struct StgMediumGuard(StgMedium);

    impl Drop for StgMediumGuard {
        fn drop(&mut self) {
            unsafe {
                ReleaseStgMedium(&mut self.0);
            }
        }
    }

    fn open_clipboard_with_retry() -> Result<ClipboardGuard, String> {
        // RDP clipboard sync (rdpclip.exe) can briefly hold the clipboard open
        for attempt in 0..10 {
            if unsafe { OpenClipboard(ptr::null_mut()) } != 0 {
                return Ok(ClipboardGuard);
            }
            if attempt < 9 {
                thread::sleep(Duration::from_millis(20));
            }
        }
        Err("Failed to open Windows clipboard".to_string())
    }

    unsafe fn alloc_global_bytes(bytes: &[u8]) -> Result<*mut c_void, String> {
        let hmem = GlobalAlloc(GMEM_MOVEABLE, bytes.len().max(1));
        if hmem.is_null() {
            return Err("GlobalAlloc failed for clipboard payload".to_string());
        }
        let dst = GlobalLock(hmem);
        if dst.is_null() {
            GlobalFree(hmem);
            return Err("GlobalLock failed for clipboard payload".to_string());
        }
        ptr::copy_nonoverlapping(bytes.as_ptr(), dst as *mut u8, bytes.len());
        GlobalUnlock(hmem);
        Ok(hmem)
    }

    unsafe fn set_clipboard_bytes(format: u32, bytes: &[u8]) -> Result<(), String> {
        let hmem = alloc_global_bytes(bytes)?;
        if SetClipboardData(format, hmem).is_null() {
            GlobalFree(hmem);
            return Err(format!("SetClipboardData failed for format {format}"));
        }
        Ok(())
    }

    fn register_format(name: &str) -> u32 {
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe { RegisterClipboardFormatW(wide.as_ptr()) }
    }

    fn read_drop_effect(drop_effect_fmt: u32) -> bool {
        if drop_effect_fmt == 0 || unsafe { IsClipboardFormatAvailable(drop_effect_fmt) } == 0 {
            return false;
        }
        let hmem = unsafe { GetClipboardData(drop_effect_fmt) };
        if hmem.is_null() || unsafe { GlobalSize(hmem) } < 4 {
            return false;
        }
        let locked = unsafe { GlobalLock(hmem) };
        if locked.is_null() {
            return false;
        }
        let effect = unsafe { ptr::read_unaligned(locked as *const u32) };
        unsafe { GlobalUnlock(hmem) };
        (effect & DROPEFFECT_MOVE) != 0 && (effect & DROPEFFECT_COPY) == 0
    }

    fn copy_hglobal_bytes(hmem: *mut c_void) -> Option<Vec<u8>> {
        if hmem.is_null() {
            return None;
        }
        let size = unsafe { GlobalSize(hmem) };
        if size == 0 {
            return Some(Vec::new());
        }
        let locked = unsafe { GlobalLock(hmem) };
        if locked.is_null() {
            return None;
        }
        let slice = unsafe { std::slice::from_raw_parts(locked as *const u8, size) };
        let out = slice.to_vec();
        unsafe { GlobalUnlock(hmem) };
        Some(out)
    }

    pub fn set_files(paths: Vec<String>, cut: bool) -> Result<u32, String> {
        let normalized: Vec<String> = paths
            .into_iter()
            .map(|p| p.trim().replace('/', "\\"))
            .filter(|p| !p.is_empty())
            .collect();
        if normalized.is_empty() {
            return Err("No local file paths provided".to_string());
        }

        let dropfiles_buf = build_dropfiles_buffer(&normalized);
        let drop_effect_val = if cut {
            DROPEFFECT_MOVE
        } else {
            DROPEFFECT_COPY
        };
        let drop_effect_buf = drop_effect_val.to_le_bytes();
        let text_payload: Vec<u8> = normalized
            .join("\r\n")
            .encode_utf16()
            .chain(std::iter::once(0u16))
            .flat_map(|u| u.to_le_bytes())
            .collect();

        let drop_effect_fmt = register_format("Preferred DropEffect");

        {
            let _guard = open_clipboard_with_retry()?;
            if unsafe { EmptyClipboard() } == 0 {
                return Err("EmptyClipboard failed".to_string());
            }
            unsafe {
                set_clipboard_bytes(CF_HDROP, &dropfiles_buf)?;
                if drop_effect_fmt != 0 {
                    set_clipboard_bytes(drop_effect_fmt, &drop_effect_buf)?;
                }
                let _ = set_clipboard_bytes(CF_UNICODETEXT, &text_payload);
            }
        }

        Ok(unsafe { GetClipboardSequenceNumber() })
    }

    pub fn get_files() -> Result<Option<SystemClipboardFiles>, String> {
        let has_hdrop = unsafe { IsClipboardFormatAvailable(CF_HDROP) } != 0;
        let fgd_w_fmt = register_format("FileGroupDescriptorW");
        let fgd_a_fmt = register_format("FileGroupDescriptor");
        let has_virtual_w = fgd_w_fmt != 0 && unsafe { IsClipboardFormatAvailable(fgd_w_fmt) } != 0;
        let has_virtual_a = fgd_a_fmt != 0 && unsafe { IsClipboardFormatAvailable(fgd_a_fmt) } != 0;

        if !has_hdrop && !has_virtual_w && !has_virtual_a {
            return Ok(None);
        }

        let drop_effect_fmt = register_format("Preferred DropEffect");
        let _guard = open_clipboard_with_retry()?;

        if has_hdrop {
            let hdrop = unsafe { GetClipboardData(CF_HDROP) };
            if !hdrop.is_null() {
                let count = unsafe { DragQueryFileW(hdrop, u32::MAX, ptr::null_mut(), 0) };
                let mut paths = Vec::with_capacity(count as usize);
                for i in 0..count {
                    let len = unsafe { DragQueryFileW(hdrop, i, ptr::null_mut(), 0) };
                    if len == 0 {
                        continue;
                    }
                    let mut buf = vec![0u16; (len + 1) as usize];
                    let copied = unsafe { DragQueryFileW(hdrop, i, buf.as_mut_ptr(), len + 1) };
                    if copied > 0 {
                        paths.push(String::from_utf16_lossy(&buf[..copied as usize]));
                    }
                }
                if !paths.is_empty() {
                    let cut = read_drop_effect(drop_effect_fmt);
                    return Ok(Some(SystemClipboardFiles {
                        paths,
                        virtual_names: Vec::new(),
                        has_virtual_files: false,
                        cut,
                    }));
                }
            }
        }

        if has_virtual_w {
            let hmem = unsafe { GetClipboardData(fgd_w_fmt) };
            if let Some(bytes) = copy_hglobal_bytes(hmem) {
                let descriptors = parse_file_group_descriptor_w(&bytes);
                if !descriptors.is_empty() {
                    let cut = read_drop_effect(drop_effect_fmt);
                    let virtual_names = descriptors.into_iter().map(|d| d.relative_path).collect();
                    return Ok(Some(SystemClipboardFiles {
                        paths: Vec::new(),
                        virtual_names,
                        has_virtual_files: true,
                        cut,
                    }));
                }
            }
        }

        if has_virtual_a {
            let hmem = unsafe { GetClipboardData(fgd_a_fmt) };
            if let Some(bytes) = copy_hglobal_bytes(hmem) {
                let descriptors = parse_file_group_descriptor_a(&bytes);
                if !descriptors.is_empty() {
                    let cut = read_drop_effect(drop_effect_fmt);
                    let virtual_names = descriptors.into_iter().map(|d| d.relative_path).collect();
                    return Ok(Some(SystemClipboardFiles {
                        paths: Vec::new(),
                        virtual_names,
                        has_virtual_files: true,
                        cut,
                    }));
                }
            }
        }

        Ok(None)
    }

    pub fn paste_virtual_files(
        app: &tauri::AppHandle,
        destination_dir: &str,
        operation_id: Option<String>,
        conflict_mode: Option<String>,
    ) -> Result<Vec<String>, String> {
        let op_reg = OperationRegistration::register(operation_id.as_deref());
        let op_token = op_reg.as_ref().map(|r| r.token());
        if let Some(tok) = op_token {
            tok.checkpoint()?;
        }

        let mode = VirtualPasteConflictMode::parse(conflict_mode.as_deref())?;
        let dest_root = Path::new(destination_dir);
        if !dest_root.exists() || !dest_root.is_dir() {
            return Err(format!(
                "Destination directory does not exist: {destination_dir}"
            ));
        }

        let hr_init = unsafe { OleInitialize(ptr::null_mut()) };
        // S_OK (0) or S_FALSE (1) mean OLE was initialized and needs OleUninitialize.
        let _ole_guard = OleGuard {
            initialized: hr_init == 0 || hr_init == 1,
        };
        if hr_init < 0 && hr_init != -2147417850_i32 {
            // RPC_E_CHANGED_MODE = 0x80010106 (-2147417850) means COM already initialized in MTA
            return Err(format!(
                "OleInitialize failed (HRESULT 0x{:08x})",
                hr_init as u32
            ));
        }

        let mut data_obj: *mut c_void = ptr::null_mut();
        let hr_clip = unsafe { OleGetClipboard(&mut data_obj) };
        if hr_clip < 0 || data_obj.is_null() {
            return Err(format!(
                "OleGetClipboard failed (HRESULT 0x{:08x})",
                hr_clip as u32
            ));
        }
        let _data_obj_guard = ComObjectGuard(data_obj);

        let fgd_w_fmt = register_format("FileGroupDescriptorW");
        let fgd_a_fmt = register_format("FileGroupDescriptor");
        let fc_fmt = register_format("FileContents");
        if (fgd_w_fmt == 0 && fgd_a_fmt == 0) || fc_fmt == 0 {
            return Err("Failed to register OLE virtual file clipboard formats".to_string());
        }

        let data_vtbl = unsafe { *(data_obj as *const *const IDataObjectVtbl) };

        let mut descriptors: Vec<VirtualFileDescriptor> = Vec::new();
        let mut last_fgd_hr: i32 = -1;

        if fgd_w_fmt != 0 {
            let fgd_w_etc = FormatEtc {
                cf_format: fgd_w_fmt as u16,
                ptd: ptr::null_mut(),
                dw_aspect: DVASPECT_CONTENT,
                lindex: -1,
                tymed: TYMED_HGLOBAL,
            };
            let mut fgd_w_medium = StgMedium {
                tymed: 0,
                data: ptr::null_mut(),
                punk_for_release: ptr::null_mut(),
            };
            let hr_w = unsafe { ((*data_vtbl).get_data)(data_obj, &fgd_w_etc, &mut fgd_w_medium) };
            last_fgd_hr = hr_w;
            if hr_w >= 0 {
                let fgd_guard = StgMediumGuard(fgd_w_medium);
                if let Some(fgd_bytes) = copy_hglobal_bytes(fgd_guard.0.data) {
                    descriptors = parse_file_group_descriptor_w(&fgd_bytes);
                }
            }
        }

        if descriptors.is_empty() && fgd_a_fmt != 0 {
            let fgd_a_etc = FormatEtc {
                cf_format: fgd_a_fmt as u16,
                ptd: ptr::null_mut(),
                dw_aspect: DVASPECT_CONTENT,
                lindex: -1,
                tymed: TYMED_HGLOBAL,
            };
            let mut fgd_a_medium = StgMedium {
                tymed: 0,
                data: ptr::null_mut(),
                punk_for_release: ptr::null_mut(),
            };
            let hr_a = unsafe { ((*data_vtbl).get_data)(data_obj, &fgd_a_etc, &mut fgd_a_medium) };
            if hr_a < 0 && last_fgd_hr < 0 {
                return Err(format!(
                    "Clipboard does not contain FileGroupDescriptorW or FileGroupDescriptor (HRESULT 0x{:08x})",
                    last_fgd_hr as u32
                ));
            }
            if hr_a >= 0 {
                let fgd_guard = StgMediumGuard(fgd_a_medium);
                let fgd_bytes = copy_hglobal_bytes(fgd_guard.0.data)
                    .ok_or_else(|| "Failed to read FileGroupDescriptor memory".to_string())?;
                descriptors = parse_file_group_descriptor_a(&fgd_bytes);
            }
        }

        if descriptors.is_empty() {
            return Err("No valid virtual files found in clipboard".to_string());
        }

        let total_items = descriptors.len();
        let known_total_bytes: Option<u64> = {
            let sum: u64 = descriptors.iter().filter_map(|d| d.size).sum();
            if sum > 0 {
                Some(sum)
            } else {
                None
            }
        };

        let mut bytes_done_total: u64 = 0;
        let mut last_emit = Instant::now();
        let mut created_paths = Vec::with_capacity(total_items);
        let mut top_level_remap: HashMap<String, Option<String>> = HashMap::new();
        let is_overwrite = mode == VirtualPasteConflictMode::Overwrite;

        for (index, desc) in descriptors.iter().enumerate() {
            if let Some(tok) = op_token {
                tok.checkpoint()?;
            }

            let Some(target) = resolve_virtual_paste_target(
                dest_root,
                &desc.relative_path,
                desc.is_dir,
                mode,
                &mut top_level_remap,
            ) else {
                if let Some(op_id) = operation_id.as_ref().filter(|s| !s.trim().is_empty()) {
                    let _ = app.emit(
                        "operation-progress",
                        OperationProgressPayload {
                            operation_id: op_id.clone(),
                            bytes_done: bytes_done_total,
                            bytes_total: known_total_bytes,
                            items_done: index + 1,
                            items_total: total_items,
                            current_item: desc.relative_path.clone(),
                        },
                    );
                }
                continue;
            };

            if desc.is_dir {
                fs::create_dir_all(&target).map_err(|e| {
                    format!("Failed to create directory '{}': {e}", target.display())
                })?;
                created_paths.push(target.to_string_lossy().to_string());
                continue;
            }

            let fc_etc = FormatEtc {
                cf_format: fc_fmt as u16,
                ptd: ptr::null_mut(),
                dw_aspect: DVASPECT_CONTENT,
                lindex: index as i32,
                tymed: TYMED_ISTREAM | TYMED_HGLOBAL,
            };
            let mut fc_medium = StgMedium {
                tymed: 0,
                data: ptr::null_mut(),
                punk_for_release: ptr::null_mut(),
            };
            let hr_fc = unsafe { ((*data_vtbl).get_data)(data_obj, &fc_etc, &mut fc_medium) };
            if hr_fc < 0 {
                return Err(format!(
                    "Failed to read virtual file '{}' from RDP/OLE clipboard (HRESULT 0x{:08x})",
                    desc.relative_path, hr_fc as u32
                ));
            }
            let fc_guard = StgMediumGuard(fc_medium);

            if fc_guard.0.tymed == TYMED_ISTREAM && !fc_guard.0.data.is_null() {
                let stream_ptr = fc_guard.0.data;
                let stream_vtbl = unsafe { *(stream_ptr as *const *const IStreamVtbl) };
                let rel_label = desc.relative_path.clone();
                write_virtual_stream_atomic(
                    &target,
                    is_overwrite,
                    op_token,
                    |buf| {
                        let mut bytes_read: u32 = 0;
                        let hr_read = unsafe {
                            ((*stream_vtbl).read)(
                                stream_ptr,
                                buf.as_mut_ptr() as *mut c_void,
                                buf.len() as u32,
                                &mut bytes_read,
                            )
                        };
                        if hr_read < 0 {
                            return Err(format!(
                                "IStream::Read failed for '{}' (HRESULT 0x{:08x})",
                                rel_label, hr_read as u32
                            ));
                        }
                        Ok(bytes_read as usize)
                    },
                    |chunk_written| {
                        bytes_done_total = bytes_done_total.saturating_add(chunk_written);
                        if let Some(op_id) = operation_id.as_ref().filter(|s| !s.trim().is_empty())
                        {
                            if last_emit.elapsed() >= Duration::from_millis(120) {
                                let _ = app.emit(
                                    "operation-progress",
                                    OperationProgressPayload {
                                        operation_id: op_id.clone(),
                                        bytes_done: bytes_done_total,
                                        bytes_total: known_total_bytes,
                                        items_done: index,
                                        items_total: total_items,
                                        current_item: desc.relative_path.clone(),
                                    },
                                );
                                last_emit = Instant::now();
                            }
                        }
                    },
                )?;
            } else if fc_guard.0.tymed == TYMED_HGLOBAL && !fc_guard.0.data.is_null() {
                let data = copy_hglobal_bytes(fc_guard.0.data).ok_or_else(|| {
                    format!("Failed to lock HGLOBAL for '{}'", desc.relative_path)
                })?;
                let write_len = match desc.size {
                    Some(sz) if (sz as usize) <= data.len() => sz as usize,
                    _ => data.len(),
                };
                let mut offset = 0usize;
                write_virtual_stream_atomic(
                    &target,
                    is_overwrite,
                    op_token,
                    |buf| {
                        if offset >= write_len {
                            return Ok(0);
                        }
                        let n = buf.len().min(write_len - offset);
                        buf[..n].copy_from_slice(&data[offset..offset + n]);
                        offset += n;
                        Ok(n)
                    },
                    |chunk_written| {
                        bytes_done_total = bytes_done_total.saturating_add(chunk_written);
                    },
                )?;
            } else {
                return Err(format!(
                    "Unsupported STGMEDIUM tymed ({}) for '{}'",
                    fc_guard.0.tymed, desc.relative_path
                ));
            }

            created_paths.push(target.to_string_lossy().to_string());

            if let Some(op_id) = operation_id.as_ref().filter(|s| !s.trim().is_empty()) {
                let _ = app.emit(
                    "operation-progress",
                    OperationProgressPayload {
                        operation_id: op_id.clone(),
                        bytes_done: bytes_done_total,
                        bytes_total: known_total_bytes,
                        items_done: index + 1,
                        items_total: total_items,
                        current_item: desc.relative_path.clone(),
                    },
                );
            }
        }

        Ok(created_paths)
    }

    pub fn sequence_number() -> Result<u32, String> {
        Ok(unsafe { GetClipboardSequenceNumber() })
    }
}

#[tauri::command]
pub fn clipboard_set_files(paths: Vec<String>, cut: bool) -> Result<u32, String> {
    #[cfg(windows)]
    {
        win_clipboard::set_files(paths, cut)
    }
    #[cfg(not(windows))]
    {
        let _ = (paths, cut);
        Err("unsupported".to_string())
    }
}

#[tauri::command]
pub fn clipboard_get_files() -> Result<Option<SystemClipboardFiles>, String> {
    #[cfg(windows)]
    {
        win_clipboard::get_files()
    }
    #[cfg(not(windows))]
    {
        Ok(None)
    }
}

#[tauri::command]
pub async fn clipboard_paste_virtual_files(
    app: tauri::AppHandle,
    destination_dir: String,
    operation_id: Option<String>,
    conflict_mode: Option<String>,
) -> Result<Vec<String>, String> {
    #[cfg(windows)]
    {
        // Run on a dedicated STA thread because OleGetClipboard requires STA.
        let (tx, rx) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            let res = win_clipboard::paste_virtual_files(
                &app,
                &destination_dir,
                operation_id,
                conflict_mode,
            );
            let _ = tx.send(res);
        });
        rx.await
            .map_err(|e| format!("Virtual clipboard paste thread failed: {e}"))?
    }
    #[cfg(not(windows))]
    {
        let _ = (app, destination_dir, operation_id, conflict_mode);
        Err("Virtual OLE clipboard paste is only supported on Windows".to_string())
    }
}

#[tauri::command]
pub fn clipboard_sequence_number() -> Result<u32, String> {
    #[cfg(windows)]
    {
        win_clipboard::sequence_number()
    }
    #[cfg(not(windows))]
    {
        Ok(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dropfiles_buffer_has_valid_header_and_double_nul_utf16_paths() {
        let paths = vec![
            r"C:\Users\Test\file one.txt".to_string(),
            r"D:\Data\archive.zip".to_string(),
        ];
        let buf = build_dropfiles_buffer(&paths);

        // Header: 20 bytes, pFiles = 20, pt=(0,0), fNC=0, fWide=1
        assert!(buf.len() >= 24);
        assert_eq!(u32::from_le_bytes(buf[0..4].try_into().unwrap()), 20);
        assert_eq!(i32::from_le_bytes(buf[4..8].try_into().unwrap()), 0);
        assert_eq!(i32::from_le_bytes(buf[8..12].try_into().unwrap()), 0);
        assert_eq!(i32::from_le_bytes(buf[12..16].try_into().unwrap()), 0);
        assert_eq!(i32::from_le_bytes(buf[16..20].try_into().unwrap()), 1);

        // Decode UTF-16LE payload after 20-byte header
        let u16_units: Vec<u16> = buf[20..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&c| u16::from_le_bytes(c))
            .collect();

        // Must end with two NUL code units (path terminator + list terminator)
        assert!(u16_units.ends_with(&[0, 0]));

        let decoded: Vec<String> = u16_units[..u16_units.len() - 1]
            .split(|&u| u == 0)
            .filter(|slice| !slice.is_empty())
            .map(String::from_utf16_lossy)
            .collect();
        assert_eq!(decoded, paths);
    }

    #[test]
    fn dropfiles_buffer_handles_empty_input() {
        let buf = build_dropfiles_buffer(&[]);
        assert_eq!(buf.len(), 22);
        assert_eq!(u32::from_le_bytes(buf[0..4].try_into().unwrap()), 20);
        assert_eq!(i32::from_le_bytes(buf[16..20].try_into().unwrap()), 1);
        assert_eq!(&buf[20..22], &[0, 0]);
    }

    #[test]
    fn file_descriptor_w_layout_and_parser_work_with_rdp_payload() {
        assert_eq!(std::mem::size_of::<FileDescriptorW>(), 592);
        assert_eq!(std::mem::align_of::<FileDescriptorW>(), 4);

        let mut d1 = FileDescriptorW {
            dw_flags: FD_ATTRIBUTES | FD_FILESIZE,
            clsid: [0; 16],
            sizel: [0; 2],
            pointl: [0; 2],
            dw_file_attributes: 0,
            ft_creation_time: [0; 2],
            ft_last_access_time: [0; 2],
            ft_last_write_time: [0; 2],
            n_file_size_high: 0,
            n_file_size_low: 4096,
            c_file_name: [0; 260],
        };
        for (i, u) in "sub\\report.sql".encode_utf16().enumerate() {
            d1.c_file_name[i] = u;
        }

        let mut d2 = FileDescriptorW {
            dw_flags: FD_ATTRIBUTES,
            clsid: [0; 16],
            sizel: [0; 2],
            pointl: [0; 2],
            dw_file_attributes: FILE_ATTRIBUTE_DIRECTORY,
            ft_creation_time: [0; 2],
            ft_last_access_time: [0; 2],
            ft_last_write_time: [0; 2],
            n_file_size_high: 0,
            n_file_size_low: 0,
            c_file_name: [0; 260],
        };
        for (i, u) in "sub".encode_utf16().enumerate() {
            d2.c_file_name[i] = u;
        }

        // Malicious traversal path must be dropped
        let mut d3 = d1;
        d3.c_file_name = [0; 260];
        for (i, u) in "..\\evil.exe".encode_utf16().enumerate() {
            d3.c_file_name[i] = u;
        }

        let mut raw = Vec::new();
        raw.extend_from_slice(&3u32.to_le_bytes());
        for d in [&d1, &d2, &d3] {
            let bytes = unsafe {
                std::slice::from_raw_parts(
                    d as *const FileDescriptorW as *const u8,
                    std::mem::size_of::<FileDescriptorW>(),
                )
            };
            raw.extend_from_slice(bytes);
        }

        let parsed = parse_file_group_descriptor_w(&raw);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].relative_path, "sub/report.sql");
        assert!(!parsed[0].is_dir);
        assert_eq!(parsed[0].size, Some(4096));
        assert_eq!(parsed[1].relative_path, "sub");
        assert!(parsed[1].is_dir);
        assert_eq!(parsed[1].size, None);
    }

    #[test]
    fn ansi_file_descriptor_a_layout_and_parser_handle_legacy_virtual_drags() {
        assert_eq!(std::mem::size_of::<FileDescriptorA>(), 332);
        assert_eq!(std::mem::align_of::<FileDescriptorA>(), 4);
        assert_eq!(std::mem::offset_of!(FileDescriptorA, c_file_name), 72);

        let mut d1 = FileDescriptorA {
            dw_flags: FD_ATTRIBUTES | FD_FILESIZE,
            clsid: [0; 16],
            sizel: [0; 2],
            pointl: [0; 2],
            dw_file_attributes: 0,
            ft_creation_time: [0; 2],
            ft_last_access_time: [0; 2],
            ft_last_write_time: [0; 2],
            n_file_size_high: 0,
            n_file_size_low: 8192,
            c_file_name: [0; 260],
        };
        let name1 = b"winscp_drop\\backup.sql";
        d1.c_file_name[..name1.len()].copy_from_slice(name1);

        let mut d2 = FileDescriptorA {
            dw_flags: FD_ATTRIBUTES,
            clsid: [0; 16],
            sizel: [0; 2],
            pointl: [0; 2],
            dw_file_attributes: FILE_ATTRIBUTE_DIRECTORY,
            ft_creation_time: [0; 2],
            ft_last_access_time: [0; 2],
            ft_last_write_time: [0; 2],
            n_file_size_high: 0,
            n_file_size_low: 0,
            c_file_name: [0; 260],
        };
        let name2 = b"winscp_drop";
        d2.c_file_name[..name2.len()].copy_from_slice(name2);

        let mut d_bad = d1;
        d_bad.c_file_name = [0; 260];
        let bad_name = b"..\\..\\autorun.inf";
        d_bad.c_file_name[..bad_name.len()].copy_from_slice(bad_name);

        let mut raw = Vec::new();
        raw.extend_from_slice(&3u32.to_le_bytes());
        for d in [&d1, &d2, &d_bad] {
            let bytes = unsafe {
                std::slice::from_raw_parts(
                    d as *const FileDescriptorA as *const u8,
                    std::mem::size_of::<FileDescriptorA>(),
                )
            };
            raw.extend_from_slice(bytes);
        }

        let parsed = parse_file_group_descriptor_a(&raw);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].relative_path, "winscp_drop/backup.sql");
        assert!(!parsed[0].is_dir);
        assert_eq!(parsed[0].size, Some(8192));
        assert_eq!(parsed[1].relative_path, "winscp_drop");
        assert!(parsed[1].is_dir);
    }

    #[test]
    fn virtual_clipboard_atomic_stream_cleans_up_vclip_tmp_on_error_and_cancel_and_supports_conflict_modes(
    ) {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let existing = tmp.path().join("dump.sql");
        fs::write(&existing, b"EXISTING-SQL-DATA").unwrap();

        // 1) Simulated IStream::Read failure mid-stream during Overwrite must keep existing file & remove .explr-vclip-tmp-*
        let mut chunks_sent = 0usize;
        let stream_err = write_virtual_stream_atomic(
            &existing,
            true,
            None,
            |buf| {
                chunks_sent += 1;
                if chunks_sent == 1 {
                    let data = b"PARTIAL-RDP-CHUNK";
                    buf[..data.len()].copy_from_slice(data);
                    Ok(data.len())
                } else {
                    Err("IStream::Read failed (HRESULT 0x80004005)".to_string())
                }
            },
            |_| {},
        );
        assert!(stream_err.is_err());
        assert_eq!(fs::read(&existing).unwrap(), b"EXISTING-SQL-DATA");
        assert!(
            fs::read_dir(tmp.path())
                .unwrap()
                .filter_map(Result::ok)
                .all(|e| !e
                    .file_name()
                    .to_string_lossy()
                    .contains(".explr-vclip-tmp-")),
            "No .explr-vclip-tmp-* file may remain after IStream::Read error"
        );

        // 2) Cancellation mid-stream on new file leaves no 0 B or truncated target and no .explr-vclip-tmp-*
        let fresh_target = tmp.path().join("aborted.bin");
        let token = OperationToken::new();
        let mut cancel_step = 0usize;
        let cancel_res = write_virtual_stream_atomic(
            &fresh_target,
            false,
            Some(&token),
            |buf| {
                cancel_step += 1;
                if cancel_step == 1 {
                    buf[..1024].fill(b'Z');
                    token.cancel();
                    Ok(1024)
                } else {
                    Ok(0)
                }
            },
            |_| {},
        );
        assert_eq!(cancel_res, Err("Operation cancelled".to_string()));
        assert!(!fresh_target.exists());
        assert!(fs::read_dir(tmp.path())
            .unwrap()
            .filter_map(Result::ok)
            .all(|e| !e
                .file_name()
                .to_string_lossy()
                .contains(".explr-vclip-tmp-")));

        // 3) Conflict modes: parse() + Skip, KeepBoth, Overwrite
        assert_eq!(
            VirtualPasteConflictMode::parse(None),
            Ok(VirtualPasteConflictMode::KeepBoth)
        );
        assert_eq!(
            VirtualPasteConflictMode::parse(Some("keep_both")),
            Ok(VirtualPasteConflictMode::KeepBoth)
        );
        assert_eq!(
            VirtualPasteConflictMode::parse(Some("overwrite")),
            Ok(VirtualPasteConflictMode::Overwrite)
        );
        assert_eq!(
            VirtualPasteConflictMode::parse(Some("skip")),
            Ok(VirtualPasteConflictMode::Skip)
        );
        assert!(VirtualPasteConflictMode::parse(Some("invalid_mode")).is_err());

        let mut remap_skip = HashMap::new();
        assert_eq!(
            resolve_virtual_paste_target(
                tmp.path(),
                "dump.sql",
                false,
                VirtualPasteConflictMode::Skip,
                &mut remap_skip,
            ),
            None
        );

        let mut remap_keep = HashMap::new();
        let dup_target = resolve_virtual_paste_target(
            tmp.path(),
            "dump.sql",
            false,
            VirtualPasteConflictMode::KeepBoth,
            &mut remap_keep,
        )
        .expect("keep_both should resolve unique sibling");
        assert_eq!(dup_target, tmp.path().join("dump (1).sql"));

        let mut remap_overwrite = HashMap::new();
        let overwrite_target = resolve_virtual_paste_target(
            tmp.path(),
            "dump.sql",
            false,
            VirtualPasteConflictMode::Overwrite,
            &mut remap_overwrite,
        )
        .expect("overwrite should resolve direct target path");
        assert_eq!(overwrite_target, existing);

        // 4) Clean EOF atomically overwrites existing target
        let mut done = false;
        let written = write_virtual_stream_atomic(
            &existing,
            true,
            None,
            |buf| {
                if done {
                    return Ok(0);
                }
                done = true;
                let payload = b"COMPLETE-NEW-RDP-SQL";
                buf[..payload.len()].copy_from_slice(payload);
                Ok(payload.len())
            },
            |_| {},
        )
        .expect("clean EOF stream should atomically swap");
        assert_eq!(written, 20);
        assert_eq!(fs::read(&existing).unwrap(), b"COMPLETE-NEW-RDP-SQL");
    }
}
