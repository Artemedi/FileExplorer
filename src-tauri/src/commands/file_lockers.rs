use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct FileLockerProcess {
    pub pid: u32,
    pub app_name: String,
    pub process_type: String,
    pub locked_paths: Vec<String>,
}

#[cfg(target_os = "windows")]
mod win_lockers {
    use super::FileLockerProcess;
    use std::collections::{BTreeMap, BTreeSet};
    use std::fs;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr;

    const CCH_RM_MAX_APP_NAME: usize = 255;
    const CCH_RM_MAX_SVC_NAME: usize = 63;
    const CCH_RM_SESSION_KEY: usize = 32;

    const ERROR_SUCCESS: u32 = 0;
    const ERROR_ACCESS_DENIED: u32 = 5;
    const ERROR_MORE_DATA: u32 = 234;

    const MAX_DIR_SCAN_FILES: usize = 512;
    const MAX_DIR_SCAN_DEPTH: usize = 4;
    const MAX_PINPOINTED_PATHS: usize = 16;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct FileTime {
        dw_low_date_time: u32,
        dw_high_date_time: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct RmUniqueProcess {
        dw_process_id: u32,
        process_start_time: FileTime,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct RmProcessInfo {
        process: RmUniqueProcess,
        str_app_name: [u16; CCH_RM_MAX_APP_NAME + 1],
        str_service_short_name: [u16; CCH_RM_MAX_SVC_NAME + 1],
        application_type: i32,
        app_status: u32,
        ts_session_id: u32,
        b_restartable: i32,
    }

    const _: () = assert!(std::mem::size_of::<RmProcessInfo>() == 668);

    #[link(name = "rstrtmgr")]
    extern "system" {
        fn RmStartSession(
            p_session_handle: *mut u32,
            dw_session_flags: u32,
            str_session_key: *mut u16,
        ) -> u32;

        fn RmRegisterResources(
            dw_session_handle: u32,
            n_files: u32,
            rgs_file_names: *const *const u16,
            n_applications: u32,
            rg_applications: *const RmUniqueProcess,
            n_services: u32,
            rgs_service_names: *const *const u16,
        ) -> u32;

        fn RmGetList(
            dw_session_handle: u32,
            pn_proc_info_needed: *mut u32,
            pn_proc_info: *mut u32,
            rg_affected_apps: *mut RmProcessInfo,
            lpdw_reboot_reasons: *mut u32,
        ) -> u32;

        fn RmEndSession(dw_session_handle: u32) -> u32;
    }

    struct RmSessionGuard(u32);

    impl Drop for RmSessionGuard {
        fn drop(&mut self) {
            // SAFETY: `self.0` is a valid session handle returned by `RmStartSession`.
            unsafe {
                let _ = RmEndSession(self.0);
            }
        }
    }

    fn decode_wide_nul_terminated(buf: &[u16]) -> String {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..len]).trim().to_string()
    }

    fn format_rm_app_type(app_type: i32) -> &'static str {
        match app_type {
            1 | 2 => "Application",
            3 => "Service",
            4 => "Explorer",
            5 => "Console",
            1000 => "System",
            _ => "Unknown",
        }
    }

    fn encode_wide_nul(path: &str) -> Vec<u16> {
        std::ffi::OsStr::new(path)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn normalize_windows_input_path(raw: &str) -> Option<String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        let mut norm = trimmed.replace('/', "\\");
        while norm.len() > 3 && norm.ends_with('\\') {
            norm.pop();
        }
        Some(norm)
    }

    /// Collects candidate file paths to register with Restart Manager.
    /// Note: `RmRegisterResources` `rgsFileNames` accepts file paths only (registering a directory
    /// handle directly causes `RmGetList` to fail with `ERROR_ACCESS_DENIED = 5`), so for directory
    /// inputs we enumerate up to 512 nested files up to depth 4.
    fn collect_candidate_paths(raw_paths: &[String]) -> Vec<String> {
        let mut seen = BTreeSet::new();
        let mut out = Vec::new();
        let mut dir_files_collected = 0usize;

        for raw in raw_paths {
            let Some(norm) = normalize_windows_input_path(raw) else {
                continue;
            };
            let path_obj = Path::new(&norm);
            let Ok(meta) = fs::metadata(path_obj) else {
                continue;
            };

            if meta.is_file() {
                if seen.insert(norm.to_lowercase()) {
                    out.push(norm);
                }
            } else if meta.is_dir() && dir_files_collected < MAX_DIR_SCAN_FILES {
                for entry in walkdir::WalkDir::new(path_obj)
                    .min_depth(1)
                    .max_depth(MAX_DIR_SCAN_DEPTH)
                    .follow_links(false)
                    .into_iter()
                    .filter_map(Result::ok)
                {
                    if dir_files_collected >= MAX_DIR_SCAN_FILES {
                        break;
                    }
                    let ft = entry.file_type();
                    if ft.is_symlink() {
                        continue;
                    }
                    if ft.is_file() {
                        let child_str = entry.path().to_string_lossy().replace('/', "\\");
                        if seen.insert(child_str.to_lowercase()) {
                            out.push(child_str);
                            dir_files_collected += 1;
                        }
                    }
                }
            }
        }
        out
    }

    #[derive(Clone)]
    struct RawLockerHit {
        pid: u32,
        app_name: String,
        process_type: String,
    }

    enum RmQueryError {
        AccessDenied,
        Fatal(String),
    }

    fn query_rm_raw(paths: &[String]) -> Result<Vec<RawLockerHit>, RmQueryError> {
        if paths.is_empty() {
            return Ok(Vec::new());
        }

        let mut session_handle: u32 = 0;
        let mut session_key = [0u16; CCH_RM_SESSION_KEY + 1];
        // SAFETY: `session_handle` and `session_key` are writable stack buffers sized per RestartManager.h.
        let start_rc = unsafe { RmStartSession(&mut session_handle, 0, session_key.as_mut_ptr()) };
        if start_rc != ERROR_SUCCESS {
            return Err(RmQueryError::Fatal(format!(
                "RmStartSession failed with Win32 code {start_rc}"
            )));
        }
        let _session_guard = RmSessionGuard(session_handle);

        let wide_buffers: Vec<Vec<u16>> = paths.iter().map(|p| encode_wide_nul(p)).collect();
        let wide_ptrs: Vec<*const u16> = wide_buffers.iter().map(|b| b.as_ptr()).collect();

        // SAFETY: `wide_ptrs` borrows live NUL-terminated UTF-16 `wide_buffers` for the duration of the call.
        let reg_rc = unsafe {
            RmRegisterResources(
                session_handle,
                wide_ptrs.len() as u32,
                wide_ptrs.as_ptr(),
                0,
                ptr::null(),
                0,
                ptr::null(),
            )
        };
        if reg_rc != ERROR_SUCCESS {
            return Err(RmQueryError::Fatal(format!(
                "RmRegisterResources failed with Win32 code {reg_rc}"
            )));
        }

        let mut needed: u32 = 0;
        let mut count: u32 = 0;
        let mut reboot_reasons: u32 = 0;

        // First probe for required capacity
        // SAFETY: Passing 0 entries and null array pointer is the documented size query for `RmGetList`.
        let mut list_rc = unsafe {
            RmGetList(
                session_handle,
                &mut needed,
                &mut count,
                ptr::null_mut(),
                &mut reboot_reasons,
            )
        };

        if list_rc == ERROR_SUCCESS && needed == 0 {
            return Ok(Vec::new());
        }

        let mut infos: Vec<RmProcessInfo> = Vec::new();
        for _ in 0..4 {
            if list_rc != ERROR_MORE_DATA {
                break;
            }
            let alloc_len = (needed as usize).saturating_add(4);
            // SAFETY: `RmProcessInfo` is a C POD struct safe to zero-initialize.
            infos = vec![unsafe { std::mem::zeroed() }; alloc_len];
            count = alloc_len as u32;
            // SAFETY: `infos` has `count` writable `RmProcessInfo` elements.
            list_rc = unsafe {
                RmGetList(
                    session_handle,
                    &mut needed,
                    &mut count,
                    infos.as_mut_ptr(),
                    &mut reboot_reasons,
                )
            };
            if list_rc == ERROR_SUCCESS {
                infos.truncate(count as usize);
                break;
            }
        }

        if list_rc == ERROR_ACCESS_DENIED {
            return Err(RmQueryError::AccessDenied);
        }
        if list_rc != ERROR_SUCCESS {
            return Err(RmQueryError::Fatal(format!(
                "RmGetList failed with Win32 code {list_rc}"
            )));
        }

        let mut out = Vec::with_capacity(infos.len());
        for info in &infos[..infos.len().min(count as usize)] {
            let pid = info.process.dw_process_id;
            if pid == 0 {
                continue;
            }
            let mut app_name = decode_wide_nul_terminated(&info.str_app_name);
            let svc_name = decode_wide_nul_terminated(&info.str_service_short_name);
            if app_name.is_empty() {
                app_name = if !svc_name.is_empty() {
                    svc_name.clone()
                } else {
                    format!("PID {pid}")
                };
            } else if info.application_type == 3
                && !svc_name.is_empty()
                && !app_name.to_lowercase().contains(&svc_name.to_lowercase())
            {
                app_name = format!("{app_name} ({svc_name})");
            }
            out.push(RawLockerHit {
                pid,
                app_name,
                process_type: format_rm_app_type(info.application_type).to_string(),
            });
        }

        Ok(out)
    }

    fn query_rm_for_slice(paths: &[String]) -> Result<Vec<RawLockerHit>, String> {
        match query_rm_raw(paths) {
            Ok(hits) => Ok(hits),
            Err(RmQueryError::AccessDenied) => {
                if paths.len() <= 1 {
                    return Ok(Vec::new());
                }
                let mid = paths.len() / 2;
                let (left, right) = paths.split_at(mid);
                let mut merged = query_rm_for_slice(left)?;
                for r_hit in query_rm_for_slice(right)? {
                    if !merged.iter().any(|h| h.pid == r_hit.pid) {
                        merged.push(r_hit);
                    }
                }
                Ok(merged)
            }
            Err(RmQueryError::Fatal(msg)) => Err(msg),
        }
    }

    /// Recursively binary-splits `slice` to attribute exact locked file paths to each holding PID
    /// without running 512 separate RM sessions when only 1-2 files inside a directory are locked.
    fn attribute_locked_paths_binary_split(
        slice: &[String],
        known_hits: Vec<RawLockerHit>,
        by_pid: &mut BTreeMap<u32, (String, String, BTreeSet<String>)>,
        pinpointed_total: &mut usize,
    ) {
        if slice.is_empty() || known_hits.is_empty() {
            return;
        }
        if slice.len() == 1 || *pinpointed_total >= MAX_PINPOINTED_PATHS {
            let path_label = slice[0].clone();
            for hit in known_hits {
                let entry = by_pid
                    .entry(hit.pid)
                    .or_insert_with(|| (hit.app_name, hit.process_type, BTreeSet::new()));
                if entry.2.insert(path_label.clone()) {
                    *pinpointed_total += 1;
                }
            }
            return;
        }

        let mid = slice.len() / 2;
        let (left, right) = slice.split_at(mid);
        if let Ok(left_hits) = query_rm_for_slice(left) {
            if !left_hits.is_empty() {
                attribute_locked_paths_binary_split(left, left_hits, by_pid, pinpointed_total);
            }
        }
        if *pinpointed_total < MAX_PINPOINTED_PATHS {
            if let Ok(right_hits) = query_rm_for_slice(right) {
                if !right_hits.is_empty() {
                    attribute_locked_paths_binary_split(
                        right,
                        right_hits,
                        by_pid,
                        pinpointed_total,
                    );
                }
            }
        }
    }

    pub fn get_file_lockers_sync(paths: Vec<String>) -> Result<Vec<FileLockerProcess>, String> {
        let candidates = collect_candidate_paths(&paths);
        if candidates.is_empty() {
            return Ok(Vec::new());
        }

        let initial_hits = query_rm_for_slice(&candidates)?;
        if initial_hits.is_empty() {
            return Ok(Vec::new());
        }

        let mut by_pid: BTreeMap<u32, (String, String, BTreeSet<String>)> = BTreeMap::new();

        if candidates.len() == 1 {
            let single = candidates[0].clone();
            for hit in initial_hits {
                let entry = by_pid
                    .entry(hit.pid)
                    .or_insert_with(|| (hit.app_name, hit.process_type, BTreeSet::new()));
                entry.2.insert(single.clone());
            }
        } else {
            let mut pinpointed_total = 0usize;
            attribute_locked_paths_binary_split(
                &candidates,
                initial_hits.clone(),
                &mut by_pid,
                &mut pinpointed_total,
            );
            // Ensure any process seen in the batch probe (even if a transient lock released mid-split) is preserved
            for hit in initial_hits {
                let entry = by_pid
                    .entry(hit.pid)
                    .or_insert_with(|| (hit.app_name, hit.process_type, BTreeSet::new()));
                if entry.2.is_empty() {
                    entry.2.insert(candidates[0].clone());
                }
            }
        }

        let mut results: Vec<FileLockerProcess> = by_pid
            .into_iter()
            .map(
                |(pid, (app_name, process_type, locked_set))| FileLockerProcess {
                    pid,
                    app_name,
                    process_type,
                    locked_paths: locked_set.into_iter().collect(),
                },
            )
            .collect();

        results.sort_by(|a, b| {
            a.app_name
                .to_lowercase()
                .cmp(&b.app_name.to_lowercase())
                .then_with(|| a.pid.cmp(&b.pid))
        });

        Ok(results)
    }
}

#[tauri::command]
pub async fn get_file_lockers(paths: Vec<String>) -> Result<Vec<FileLockerProcess>, String> {
    #[cfg(target_os = "windows")]
    {
        tokio::task::spawn_blocking(move || win_lockers::get_file_lockers_sync(paths))
            .await
            .map_err(|e| format!("File lockers worker task failed: {e}"))?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = paths;
        Ok(Vec::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn empty_input_returns_no_lockers_cross_platform() {
        let res = get_file_lockers(Vec::new())
            .await
            .expect("empty get_file_lockers call should succeed");
        assert!(res.is_empty());

        let sample = FileLockerProcess {
            pid: 42,
            app_name: "explr".to_string(),
            process_type: "Application".to_string(),
            locked_paths: vec!["test.sql".to_string()],
        };
        assert_eq!(sample.pid, 42);
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn detects_current_process_holding_open_file_and_nested_directory_handle() {
        use std::fs::OpenOptions;
        use std::io::Write;
        use std::os::windows::fs::OpenOptionsExt;

        let tmp = tempfile::tempdir().expect("create temp dir");
        let nested_dir = tmp.path().join("level1").join("level2");
        std::fs::create_dir_all(&nested_dir).expect("create nested dir");
        let locked_file = nested_dir.join("active_db.sqlite");

        // Open with exclusive access (share_mode = 0) so the handle is unequivocally active
        let mut handle = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .share_mode(0)
            .open(&locked_file)
            .expect("open exclusive test file");
        handle.write_all(b"locked-payload").unwrap();
        handle.flush().unwrap();

        let my_pid = std::process::id();
        let locked_str = locked_file.to_string_lossy().to_string();

        // 1. Direct file query identifies current process PID
        let direct_lockers = get_file_lockers(vec![locked_str.clone()])
            .await
            .expect("get_file_lockers on locked file");
        let me = direct_lockers
            .iter()
            .find(|p| p.pid == my_pid)
            .expect("Restart Manager should report current process holding the open file");
        assert!(!me.app_name.is_empty());
        assert!(!me.process_type.is_empty());
        assert!(me
            .locked_paths
            .iter()
            .any(|p| p.eq_ignore_ascii_case(&locked_str)));

        // 2. Parent directory query walks up to depth 4 and pinpoints the exact nested locked file
        let root_dir_str = tmp.path().to_string_lossy().to_string();
        let dir_lockers = get_file_lockers(vec![root_dir_str])
            .await
            .expect("get_file_lockers on parent folder");
        let me_from_dir = dir_lockers
            .iter()
            .find(|p| p.pid == my_pid)
            .expect("Directory scan should report process locking nested file");
        assert!(me_from_dir
            .locked_paths
            .iter()
            .any(|p| p.eq_ignore_ascii_case(&locked_str)));

        // 3. After closing handle, our PID is no longer holding the file
        drop(handle);
        let after_close = get_file_lockers(vec![locked_str])
            .await
            .expect("get_file_lockers after closing handle");
        assert!(!after_close.iter().any(|p| p.pid == my_pid));
    }
}
