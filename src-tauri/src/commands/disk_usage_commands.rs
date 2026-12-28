use crate::error_handling::{Error, ErrorCode};
use crate::log_error;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::Emitter;

#[cfg(unix)]
use std::collections::HashSet;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;

#[cfg(target_os = "windows")]
use std::ffi::OsStr;
#[cfg(target_os = "windows")]
use std::os::windows::ffi::OsStrExt;
#[cfg(target_os = "windows")]
use std::os::windows::fs::MetadataExt;
#[cfg(target_os = "windows")]
use windows_sys::Win32::Storage::FileSystem::{GetCompressedFileSizeW, INVALID_FILE_SIZE};

const MAX_CACHED_SCANS: usize = 3;
const MAX_VIEW_CHILDREN: usize = 250;
const MAX_EXTENSIONS: usize = 24;
const MAX_TREEMAP_ITEMS: usize = 400;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(150);

#[cfg(target_os = "windows")]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
#[cfg(target_os = "windows")]
const FILE_ATTRIBUTE_OFFLINE: u32 = 0x1000;
#[cfg(target_os = "windows")]
const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;
#[cfg(target_os = "windows")]
const FILE_ATTRIBUTE_COMPRESSED: u32 = 0x0800;
#[cfg(target_os = "windows")]
const FILE_ATTRIBUTE_SPARSE_FILE: u32 = 0x0200;
#[cfg(target_os = "windows")]
const WIN_SKIP_ATTR_MASK: u32 =
    FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS;

#[derive(Debug, Clone, Serialize)]
pub struct DiskUsageProgressPayload {
    pub scan_id: String,
    pub scanned_files: u64,
    pub scanned_dirs: u64,
    pub total_bytes: u64,
    pub skipped_entries: u64,
    pub current_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DiskUsageExtensionStat {
    pub ext: String,
    pub bytes: u64,
    pub file_count: u64,
    pub percentage: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DiskUsageChildEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub file_count: u64,
    pub dir_count: u64,
    pub percentage: f64,
    pub ext: Option<String>,
    pub is_aggregated_other: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DiskUsageBreadcrumb {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DiskUsageTreemapItem {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub ext: String,
    pub file_count: u64,
    pub dir_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DiskUsageNodeView {
    pub scan_id: String,
    pub root_path: String,
    pub node_path: String,
    pub name: String,
    pub total_bytes: u64,
    pub file_count: u64,
    pub dir_count: u64,
    pub children: Vec<DiskUsageChildEntry>,
    pub breadcrumbs: Vec<DiskUsageBreadcrumb>,
    pub extensions: Vec<DiskUsageExtensionStat>,
    pub treemap_items: Vec<DiskUsageTreemapItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DiskUsageScanSummary {
    pub scan_id: String,
    pub root_path: String,
    pub total_bytes: u64,
    pub scanned_files: u64,
    pub scanned_dirs: u64,
    pub skipped_entries: u64,
    pub cancelled: bool,
    pub use_allocated_size: bool,
    pub duration_ms: u64,
    pub extensions: Vec<DiskUsageExtensionStat>,
    pub root_view: DiskUsageNodeView,
}

#[derive(Debug)]
struct TreeNode {
    name: String,
    path: String,
    parent: Option<usize>,
    is_dir: bool,
    size: u64,
    file_count: u64,
    dir_count: u64,
    ext: Option<String>,
    children: Vec<usize>,
    removed: bool,
}

#[derive(Debug)]
struct ScannedTree {
    scan_id: String,
    root_path: String,
    nodes: Vec<TreeNode>,
    path_to_idx: HashMap<String, usize>,
}

struct ScanCache {
    entries: HashMap<String, Arc<Mutex<ScannedTree>>>,
    order: VecDeque<String>,
}

impl ScanCache {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    fn insert(&mut self, scan_id: String, tree: Arc<Mutex<ScannedTree>>) {
        if self.entries.contains_key(&scan_id) {
            self.order.retain(|id| id != &scan_id);
        }
        self.entries.insert(scan_id.clone(), tree);
        self.order.push_back(scan_id);
        while self.order.len() > MAX_CACHED_SCANS {
            if let Some(evicted) = self.order.pop_front() {
                self.entries.remove(&evicted);
            }
        }
    }

    fn get(&self, scan_id: &str) -> Option<Arc<Mutex<ScannedTree>>> {
        self.entries.get(scan_id).cloned()
    }
}

static SCAN_CACHE: OnceLock<Mutex<ScanCache>> = OnceLock::new();
static CANCEL_FLAGS: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();

fn scan_cache() -> &'static Mutex<ScanCache> {
    SCAN_CACHE.get_or_init(|| Mutex::new(ScanCache::new()))
}

fn cancel_flags() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    CANCEL_FLAGS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn register_cancel_flag(scan_id: &str) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    if let Ok(mut map) = cancel_flags().lock() {
        map.insert(scan_id.to_string(), Arc::clone(&flag));
    }
    flag
}

fn unregister_cancel_flag(scan_id: &str) {
    if let Ok(mut map) = cancel_flags().lock() {
        map.remove(scan_id);
    }
}

fn normalize_path_key(raw: &str) -> String {
    let unified = raw.replace('\\', "/");
    let mut collapsed = String::with_capacity(unified.len());
    let mut prev_slash = false;
    for (idx, ch) in unified.char_indices() {
        if ch == '/' {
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
    #[cfg(target_os = "windows")]
    {
        collapsed.to_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        collapsed
    }
}

fn display_name_for_path(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

const COMPOUND_EXTENSIONS: [&str; 6] = [
    ".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst", ".tar.lz4", ".tar.br",
];

fn extract_extension(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    for compound in COMPOUND_EXTENSIONS {
        if lower.len() > compound.len() && lower.ends_with(compound) {
            return compound.to_string();
        }
    }
    match lower.rfind('.') {
        Some(pos) if pos > 0 && pos + 1 < lower.len() => lower[pos..].to_string(),
        _ => "(no ext)".to_string(),
    }
}

#[cfg(target_os = "windows")]
fn should_skip_windows_attrs(attrs: u32) -> bool {
    (attrs & WIN_SKIP_ATTR_MASK) != 0
}

#[cfg(target_os = "windows")]
fn windows_allocated_size(path: &Path, logical_len: u64, attrs: u32) -> u64 {
    if logical_len == 0 {
        return 0;
    }
    let cluster_rounded = logical_len.div_ceil(4096).saturating_mul(4096);
    if (attrs & (FILE_ATTRIBUTE_COMPRESSED | FILE_ATTRIBUTE_SPARSE_FILE)) != 0 {
        let wide: Vec<u16> = OsStr::new(path).encode_wide().chain(Some(0)).collect();
        let mut high: u32 = 0;
        // SAFETY: `wide` is NUL-terminated UTF-16 and `high` is a valid out pointer.
        let low = unsafe { GetCompressedFileSizeW(wide.as_ptr(), &mut high) };
        if low != INVALID_FILE_SIZE || std::io::Error::last_os_error().raw_os_error() == Some(0) {
            return ((high as u64) << 32) | (low as u64);
        }
    }
    cluster_rounded
}

#[cfg(unix)]
fn should_skip_unix_special_path(path: &Path, scanning_root_slash: bool) -> bool {
    #[cfg(target_os = "linux")]
    {
        let _ = scanning_root_slash;
        matches!(path.to_str(), Some("/proc" | "/sys" | "/dev" | "/run"))
    }
    #[cfg(target_os = "macos")]
    {
        match path.to_str() {
            Some("/dev" | "/Volumes") => true,
            Some("/System/Volumes/Data") => scanning_root_slash,
            _ => false,
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (path, scanning_root_slash);
        false
    }
}

impl ScannedTree {
    fn new(scan_id: String, root_path: &Path) -> Self {
        let root_str = root_path.to_string_lossy().into_owned();
        let root_key = normalize_path_key(&root_str);
        let root_node = TreeNode {
            name: display_name_for_path(root_path),
            path: root_str.clone(),
            parent: None,
            is_dir: true,
            size: 0,
            file_count: 0,
            dir_count: 0,
            ext: None,
            children: Vec::new(),
            removed: false,
        };
        let mut path_to_idx = HashMap::new();
        path_to_idx.insert(root_key, 0);
        Self {
            scan_id,
            root_path: root_str,
            nodes: vec![root_node],
            path_to_idx,
        }
    }

    fn ensure_dir_node(&mut self, dir_path: &Path) -> usize {
        let dir_str = dir_path.to_string_lossy().into_owned();
        let key = normalize_path_key(&dir_str);
        if let Some(&idx) = self.path_to_idx.get(&key) {
            return idx;
        }
        let parent_idx = match dir_path.parent() {
            Some(parent) if !parent.as_os_str().is_empty() && parent != dir_path => {
                let p_str = parent.to_string_lossy();
                let p_key = normalize_path_key(&p_str);
                if let Some(&idx) = self.path_to_idx.get(&p_key) {
                    idx
                } else {
                    self.ensure_dir_node(parent)
                }
            }
            _ => 0,
        };
        let idx = self.nodes.len();
        self.nodes.push(TreeNode {
            name: display_name_for_path(dir_path),
            path: dir_str,
            parent: Some(parent_idx),
            is_dir: true,
            size: 0,
            file_count: 0,
            dir_count: 0,
            ext: None,
            children: Vec::new(),
            removed: false,
        });
        self.nodes[parent_idx].children.push(idx);
        self.path_to_idx.insert(key, idx);
        idx
    }

    fn add_file_node(&mut self, file_path: &Path, size: u64) {
        let file_str = file_path.to_string_lossy().into_owned();
        let key = normalize_path_key(&file_str);
        if self.path_to_idx.contains_key(&key) {
            return;
        }
        let parent_idx = match file_path.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => self.ensure_dir_node(parent),
            _ => 0,
        };
        let name = display_name_for_path(file_path);
        let ext = extract_extension(&name);
        let idx = self.nodes.len();
        self.nodes.push(TreeNode {
            name,
            path: file_str,
            parent: Some(parent_idx),
            is_dir: false,
            size,
            file_count: 1,
            dir_count: 0,
            ext: Some(ext),
            children: Vec::new(),
            removed: false,
        });
        self.nodes[parent_idx].children.push(idx);
        self.path_to_idx.insert(key, idx);
    }

    fn finalize_bottom_up(&mut self) {
        // Compute post-order iteratively from root (index 0)
        let mut order = Vec::with_capacity(self.nodes.len());
        let mut stack = vec![0usize];
        while let Some(idx) = stack.pop() {
            order.push(idx);
            for &child in &self.nodes[idx].children {
                if self.nodes[child].is_dir {
                    stack.push(child);
                }
            }
        }

        for &idx in order.iter().rev() {
            let children = self.nodes[idx].children.clone();
            let mut total_size: u64 = 0;
            let mut total_files: u64 = 0;
            let mut total_dirs: u64 = 0;
            for &child_idx in &children {
                let child = &self.nodes[child_idx];
                if child.removed {
                    continue;
                }
                total_size = total_size.saturating_add(child.size);
                total_files = total_files.saturating_add(child.file_count);
                total_dirs = total_dirs
                    .saturating_add(child.dir_count)
                    .saturating_add(if child.is_dir { 1 } else { 0 });
            }
            self.nodes[idx].size = total_size;
            self.nodes[idx].file_count = total_files;
            self.nodes[idx].dir_count = total_dirs;

            let mut sorted_children = children;
            sorted_children.sort_by(|&a, &b| {
                self.nodes[b]
                    .size
                    .cmp(&self.nodes[a].size)
                    .then_with(|| self.nodes[a].name.cmp(&self.nodes[b].name))
            });
            self.nodes[idx].children = sorted_children;
        }
    }

    fn collect_subtree_extensions(
        &self,
        start_idx: usize,
        into: &mut HashMap<String, (u64, u64)>,
    ) -> Option<String> {
        let mut local: HashMap<String, (u64, u64)> = HashMap::new();
        let mut stack = vec![start_idx];
        while let Some(idx) = stack.pop() {
            let node = &self.nodes[idx];
            if node.removed {
                continue;
            }
            if node.is_dir {
                for &c in &node.children {
                    stack.push(c);
                }
            } else {
                let ext = node.ext.as_deref().unwrap_or("(no ext)");
                let entry = local.entry(ext.to_string()).or_insert((0, 0));
                entry.0 = entry.0.saturating_add(node.size);
                entry.1 = entry.1.saturating_add(1);
            }
        }

        let mut dominant: Option<(String, u64)> = None;
        for (ext, (bytes, count)) in local {
            match &dominant {
                Some((_, best_bytes)) if *best_bytes >= bytes => {}
                _ => dominant = Some((ext.clone(), bytes)),
            }
            let agg = into.entry(ext).or_insert((0, 0));
            agg.0 = agg.0.saturating_add(bytes);
            agg.1 = agg.1.saturating_add(count);
        }
        dominant.map(|(ext, _)| ext)
    }

    fn format_extension_stats(
        ext_map: HashMap<String, (u64, u64)>,
        total_bytes: u64,
    ) -> Vec<DiskUsageExtensionStat> {
        let mut sorted: Vec<(String, u64, u64)> = ext_map
            .into_iter()
            .map(|(ext, (bytes, count))| (ext, bytes, count))
            .collect();
        sorted.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

        let denom = if total_bytes > 0 {
            total_bytes as f64
        } else {
            1.0
        };

        let mut result = Vec::with_capacity(MAX_EXTENSIONS + 1);
        let mut other_bytes: u64 = 0;
        let mut other_files: u64 = 0;

        for (i, (ext, bytes, file_count)) in sorted.into_iter().enumerate() {
            if i < MAX_EXTENSIONS {
                result.push(DiskUsageExtensionStat {
                    ext,
                    bytes,
                    file_count,
                    percentage: if total_bytes > 0 {
                        (bytes as f64 / denom) * 100.0
                    } else {
                        0.0
                    },
                });
            } else {
                other_bytes = other_bytes.saturating_add(bytes);
                other_files = other_files.saturating_add(file_count);
            }
        }

        if other_files > 0 {
            result.push(DiskUsageExtensionStat {
                ext: "other".to_string(),
                bytes: other_bytes,
                file_count: other_files,
                percentage: if total_bytes > 0 {
                    (other_bytes as f64 / denom) * 100.0
                } else {
                    0.0
                },
            });
        }

        result
    }

    fn build_breadcrumbs(&self, node_idx: usize) -> Vec<DiskUsageBreadcrumb> {
        let mut crumbs = Vec::new();
        let mut cur = Some(node_idx);
        while let Some(idx) = cur {
            let n = &self.nodes[idx];
            crumbs.push(DiskUsageBreadcrumb {
                name: n.name.clone(),
                path: n.path.clone(),
            });
            cur = n.parent;
        }
        crumbs.reverse();
        crumbs
    }

    fn build_node_view(&self, node_idx: usize) -> DiskUsageNodeView {
        let node = &self.nodes[node_idx];
        let total_bytes = node.size;
        let denom = if total_bytes > 0 {
            total_bytes as f64
        } else {
            1.0
        };

        let active_children: Vec<usize> = node
            .children
            .iter()
            .copied()
            .filter(|&c| !self.nodes[c].removed)
            .collect();

        // Single pass to compute subtree extensions AND dominant ext per direct child
        let mut ext_map: HashMap<String, (u64, u64)> = HashMap::new();
        let mut child_dominant_ext: HashMap<usize, String> = HashMap::new();
        for &c_idx in &active_children {
            let child = &self.nodes[c_idx];
            if child.is_dir {
                let dom = self
                    .collect_subtree_extensions(c_idx, &mut ext_map)
                    .unwrap_or_else(|| "(folder)".to_string());
                child_dominant_ext.insert(c_idx, dom);
            } else {
                let ext = child.ext.clone().unwrap_or_else(|| "(no ext)".to_string());
                let entry = ext_map.entry(ext.clone()).or_insert((0, 0));
                entry.0 = entry.0.saturating_add(child.size);
                entry.1 = entry.1.saturating_add(1);
                child_dominant_ext.insert(c_idx, ext);
            }
        }

        // Build ranked children list (top MAX_VIEW_CHILDREN + aggregated "Other")
        let mut children_view =
            Vec::with_capacity(active_children.len().min(MAX_VIEW_CHILDREN + 1));
        let mut other_size: u64 = 0;
        let mut other_files: u64 = 0;
        let mut other_dirs: u64 = 0;
        let mut other_count: usize = 0;

        for (i, &c_idx) in active_children.iter().enumerate() {
            let child = &self.nodes[c_idx];
            if i < MAX_VIEW_CHILDREN {
                children_view.push(DiskUsageChildEntry {
                    name: child.name.clone(),
                    path: child.path.clone(),
                    is_dir: child.is_dir,
                    size: child.size,
                    file_count: child.file_count,
                    dir_count: child.dir_count,
                    percentage: if total_bytes > 0 {
                        (child.size as f64 / denom) * 100.0
                    } else {
                        0.0
                    },
                    ext: if child.is_dir {
                        child_dominant_ext.get(&c_idx).cloned()
                    } else {
                        child.ext.clone()
                    },
                    is_aggregated_other: false,
                });
            } else {
                other_size = other_size.saturating_add(child.size);
                other_files = other_files.saturating_add(child.file_count);
                other_dirs = other_dirs
                    .saturating_add(child.dir_count)
                    .saturating_add(if child.is_dir { 1 } else { 0 });
                other_count += 1;
            }
        }

        if other_count > 0 {
            children_view.push(DiskUsageChildEntry {
                name: format!("Other ({other_count} items)"),
                path: format!("{}::__other__", node.path),
                is_dir: false,
                size: other_size,
                file_count: other_files,
                dir_count: other_dirs,
                percentage: if total_bytes > 0 {
                    (other_size as f64 / denom) * 100.0
                } else {
                    0.0
                },
                ext: Some("other".to_string()),
                is_aggregated_other: true,
            });
        }

        // Build treemap items (top MAX_TREEMAP_ITEMS positive-size direct children + optional "Other")
        let mut treemap_items =
            Vec::with_capacity(active_children.len().min(MAX_TREEMAP_ITEMS + 1));
        let mut tm_other_size: u64 = 0;
        let mut tm_other_files: u64 = 0;
        let mut tm_other_dirs: u64 = 0;
        let mut tm_other_count: usize = 0;

        for &c_idx in &active_children {
            let child = &self.nodes[c_idx];
            if child.size == 0 {
                continue;
            }
            if treemap_items.len() < MAX_TREEMAP_ITEMS {
                treemap_items.push(DiskUsageTreemapItem {
                    name: child.name.clone(),
                    path: child.path.clone(),
                    is_dir: child.is_dir,
                    size: child.size,
                    ext: child_dominant_ext
                        .get(&c_idx)
                        .cloned()
                        .unwrap_or_else(|| "(no ext)".to_string()),
                    file_count: child.file_count,
                    dir_count: child.dir_count,
                });
            } else {
                tm_other_size = tm_other_size.saturating_add(child.size);
                tm_other_files = tm_other_files.saturating_add(child.file_count);
                tm_other_dirs = tm_other_dirs
                    .saturating_add(child.dir_count)
                    .saturating_add(if child.is_dir { 1 } else { 0 });
                tm_other_count += 1;
            }
        }

        if tm_other_size > 0 && tm_other_count > 0 {
            treemap_items.push(DiskUsageTreemapItem {
                name: format!("Other ({tm_other_count} items)"),
                path: format!("{}::__other__", node.path),
                is_dir: false,
                size: tm_other_size,
                ext: "other".to_string(),
                file_count: tm_other_files,
                dir_count: tm_other_dirs,
            });
        }

        let extensions = Self::format_extension_stats(ext_map, total_bytes);
        let breadcrumbs = self.build_breadcrumbs(node_idx);

        DiskUsageNodeView {
            scan_id: self.scan_id.clone(),
            root_path: self.root_path.clone(),
            node_path: node.path.clone(),
            name: node.name.clone(),
            total_bytes,
            file_count: node.file_count,
            dir_count: node.dir_count,
            children: children_view,
            breadcrumbs,
            extensions,
            treemap_items,
        }
    }

    fn remove_node(&mut self, node_path: &str) -> Result<DiskUsageNodeView, String> {
        let key = normalize_path_key(node_path);
        let idx = *self.path_to_idx.get(&key).ok_or_else(|| {
            Error::new(
                ErrorCode::ResourceNotFound,
                format!("Node not found in cached scan: {node_path}"),
            )
            .to_json()
        })?;

        if idx == 0 {
            return Err(Error::new(
                ErrorCode::InvalidInput,
                "Cannot delete the root directory being analyzed".to_string(),
            )
            .to_json());
        }

        if self.nodes[idx].removed {
            return Err(Error::new(
                ErrorCode::ResourceNotFound,
                format!("Node already removed: {node_path}"),
            )
            .to_json());
        }

        let parent_idx = self.nodes[idx].parent.unwrap_or(0);
        let delta_size = self.nodes[idx].size;
        let delta_files = self.nodes[idx].file_count;
        let delta_dirs = self.nodes[idx]
            .dir_count
            .saturating_add(if self.nodes[idx].is_dir { 1 } else { 0 });

        // Mark removed and detach from parent + index map
        self.nodes[idx].removed = true;
        self.path_to_idx.remove(&key);
        self.nodes[parent_idx].children.retain(|&c| c != idx);

        // Subtract up all ancestors to root
        let mut cur = Some(parent_idx);
        while let Some(anc) = cur {
            self.nodes[anc].size = self.nodes[anc].size.saturating_sub(delta_size);
            self.nodes[anc].file_count = self.nodes[anc].file_count.saturating_sub(delta_files);
            self.nodes[anc].dir_count = self.nodes[anc].dir_count.saturating_sub(delta_dirs);
            cur = self.nodes[anc].parent;
        }

        Ok(self.build_node_view(parent_idx))
    }
}

fn scan_directory_core<F>(
    root_path: &str,
    scan_id: String,
    use_allocated_size: bool,
    cancel_flag: Arc<AtomicBool>,
    mut on_progress: F,
) -> Result<(ScannedTree, DiskUsageScanSummary), String>
where
    F: FnMut(DiskUsageProgressPayload),
{
    let started = Instant::now();
    let root_buf = PathBuf::from(root_path);
    let root_md = fs::symlink_metadata(&root_buf).map_err(|err| {
        Error::new(
            ErrorCode::ResourceNotFound,
            format!("Cannot access scan root '{root_path}': {err}"),
        )
        .to_json()
    })?;

    if !root_md.is_dir() {
        return Err(Error::new(
            ErrorCode::InvalidInput,
            format!("Scan target is not a directory: {root_path}"),
        )
        .to_json());
    }

    #[cfg(unix)]
    let root_dev = root_md.dev();
    #[cfg(unix)]
    let scanning_root_slash = root_buf == Path::new("/");

    let cancel_for_walk = Arc::clone(&cancel_flag);
    let walker = jwalk::WalkDir::new(&root_buf)
        .skip_hidden(false)
        .follow_links(false)
        .process_read_dir(move |_depth, _path, _state, children| {
            if cancel_for_walk.load(Ordering::Relaxed) {
                children.clear();
                return;
            }
            for entry in children.iter_mut().flatten() {
                #[cfg(target_os = "windows")]
                {
                    if let Ok(md) = entry.metadata() {
                        if should_skip_windows_attrs(md.file_attributes()) {
                            entry.read_children_path = None;
                        }
                    }
                }
                #[cfg(unix)]
                {
                    let entry_path = entry.path();
                    if should_skip_unix_special_path(&entry_path, scanning_root_slash) {
                        entry.read_children_path = None;
                        continue;
                    }
                    if let Ok(md) = entry.metadata() {
                        if md.dev() != root_dev {
                            entry.read_children_path = None;
                        }
                    }
                }
            }
        });

    let mut tree = ScannedTree::new(scan_id.clone(), &root_buf);
    let mut scanned_files: u64 = 0;
    let mut scanned_dirs: u64 = 0;
    let mut total_bytes: u64 = 0;
    let mut skipped_entries: u64 = 0;
    let mut cancelled = cancel_flag.load(Ordering::Relaxed);
    let mut last_emit = Instant::now();
    #[cfg(unix)]
    let mut seen_inodes: HashSet<(u64, u64)> = HashSet::new();

    if !cancelled {
        for entry_res in walker {
            if cancel_flag.load(Ordering::Relaxed) {
                cancelled = true;
                break;
            }

            let entry = match entry_res {
                Ok(e) => e,
                Err(_) => {
                    skipped_entries = skipped_entries.saturating_add(1);
                    continue;
                }
            };

            if entry.depth == 0 {
                continue;
            }

            let entry_path = entry.path();

            #[cfg(unix)]
            if should_skip_unix_special_path(&entry_path, scanning_root_slash) {
                skipped_entries = skipped_entries.saturating_add(1);
                continue;
            }

            let md = match entry.metadata() {
                Ok(m) => m,
                Err(_) => {
                    skipped_entries = skipped_entries.saturating_add(1);
                    continue;
                }
            };

            #[cfg(target_os = "windows")]
            let win_attrs = md.file_attributes();

            #[cfg(target_os = "windows")]
            if should_skip_windows_attrs(win_attrs) {
                skipped_entries = skipped_entries.saturating_add(1);
                continue;
            }

            #[cfg(unix)]
            if md.dev() != root_dev {
                skipped_entries = skipped_entries.saturating_add(1);
                continue;
            }

            if md.file_type().is_symlink() {
                skipped_entries = skipped_entries.saturating_add(1);
                continue;
            }

            if md.is_dir() {
                tree.ensure_dir_node(&entry_path);
                scanned_dirs = scanned_dirs.saturating_add(1);
            } else if md.is_file() {
                #[cfg(target_os = "windows")]
                let size = if use_allocated_size {
                    windows_allocated_size(&entry_path, md.len(), win_attrs)
                } else {
                    md.len()
                };

                #[cfg(unix)]
                let size = {
                    let is_dup_hardlink =
                        md.nlink() > 1 && !seen_inodes.insert((md.dev(), md.ino()));
                    if is_dup_hardlink {
                        0
                    } else if use_allocated_size {
                        md.blocks().saturating_mul(512)
                    } else {
                        md.len()
                    }
                };

                #[cfg(not(any(target_os = "windows", unix)))]
                let size = md.len();

                tree.add_file_node(&entry_path, size);
                scanned_files = scanned_files.saturating_add(1);
                total_bytes = total_bytes.saturating_add(size);
            }

            if last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
                on_progress(DiskUsageProgressPayload {
                    scan_id: scan_id.clone(),
                    scanned_files,
                    scanned_dirs,
                    total_bytes,
                    skipped_entries,
                    current_path: entry_path.to_string_lossy().into_owned(),
                });
                last_emit = Instant::now();
            }
        }
    }

    if cancel_flag.load(Ordering::Relaxed) {
        cancelled = true;
    }

    tree.finalize_bottom_up();
    let root_view = tree.build_node_view(0);
    let summary = DiskUsageScanSummary {
        scan_id,
        root_path: tree.root_path.clone(),
        total_bytes: root_view.total_bytes,
        scanned_files,
        scanned_dirs,
        skipped_entries,
        cancelled,
        use_allocated_size,
        duration_ms: started.elapsed().as_millis() as u64,
        extensions: root_view.extensions.clone(),
        root_view,
    };

    Ok((tree, summary))
}

#[tauri::command]
pub async fn start_disk_usage_scan(
    app: tauri::AppHandle,
    root_path: String,
    scan_id: String,
    use_allocated_size: Option<bool>,
) -> Result<DiskUsageScanSummary, String> {
    let allocated = use_allocated_size.unwrap_or(false);
    let cancel_flag = register_cancel_flag(&scan_id);
    let scan_id_for_task = scan_id.clone();

    let result = tokio::task::spawn_blocking(move || {
        let res = scan_directory_core(
            &root_path,
            scan_id_for_task.clone(),
            allocated,
            cancel_flag,
            |payload| {
                let _ = app.emit("disk-usage-progress", payload);
            },
        );
        unregister_cancel_flag(&scan_id_for_task);
        res
    })
    .await
    .map_err(|err| {
        unregister_cancel_flag(&scan_id);
        Error::new(
            ErrorCode::InternalError,
            format!("Disk usage scan worker failed: {err}"),
        )
        .to_json()
    })??;

    let (tree, summary) = result;
    if let Ok(mut cache) = scan_cache().lock() {
        cache.insert(scan_id, Arc::new(Mutex::new(tree)));
    }

    Ok(summary)
}

#[tauri::command]
pub async fn cancel_disk_usage_scan(scan_id: String) -> Result<(), String> {
    if let Ok(map) = cancel_flags().lock() {
        if let Some(flag) = map.get(&scan_id) {
            flag.store(true, Ordering::Relaxed);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn get_disk_usage_node(
    scan_id: String,
    node_path: String,
) -> Result<DiskUsageNodeView, String> {
    tokio::task::spawn_blocking(move || {
        let tree_arc = scan_cache()
            .lock()
            .ok()
            .and_then(|cache| cache.get(&scan_id))
            .ok_or_else(|| {
                Error::new(
                    ErrorCode::ResourceNotFound,
                    format!("Disk usage scan session not found: {scan_id}"),
                )
                .to_json()
            })?;

        let tree = tree_arc.lock().map_err(|_| {
            Error::new(
                ErrorCode::InternalError,
                "Failed to lock cached disk usage tree".to_string(),
            )
            .to_json()
        })?;

        let key = normalize_path_key(&node_path);
        let idx = *tree.path_to_idx.get(&key).ok_or_else(|| {
            Error::new(
                ErrorCode::ResourceNotFound,
                format!("Path not found in disk usage scan: {node_path}"),
            )
            .to_json()
        })?;

        if tree.nodes[idx].removed {
            return Err(Error::new(
                ErrorCode::ResourceNotFound,
                format!("Path was already removed: {node_path}"),
            )
            .to_json());
        }

        Ok(tree.build_node_view(idx))
    })
    .await
    .map_err(|err| {
        Error::new(
            ErrorCode::InternalError,
            format!("Failed to query disk usage node: {err}"),
        )
        .to_json()
    })?
}

async fn trash_path_platform(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let normalized_path = path.replace('/', "\\");
        let (tx, rx) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            let res = crate::commands::file_system_operation_commands::trash_delete_with_retry(
                &normalized_path,
            )
            .map_err(|err| {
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
        tokio::task::spawn_blocking(move || match trash::delete(&path) {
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
        .map_err(|err| {
            Error::new(
                ErrorCode::InternalError,
                format!("Background trash task failed: {err}"),
            )
            .to_json()
        })?
    }
}

#[tauri::command]
pub async fn remove_disk_usage_node(
    scan_id: String,
    node_path: String,
) -> Result<DiskUsageNodeView, String> {
    let tree_arc = scan_cache()
        .lock()
        .ok()
        .and_then(|cache| cache.get(&scan_id))
        .ok_or_else(|| {
            Error::new(
                ErrorCode::ResourceNotFound,
                format!("Disk usage scan session not found: {scan_id}"),
            )
            .to_json()
        })?;

    // Validate before trashing so we never delete root or unknown paths
    {
        let tree = tree_arc.lock().map_err(|_| {
            Error::new(
                ErrorCode::InternalError,
                "Failed to lock cached disk usage tree".to_string(),
            )
            .to_json()
        })?;
        let key = normalize_path_key(&node_path);
        match tree.path_to_idx.get(&key) {
            None => {
                return Err(Error::new(
                    ErrorCode::ResourceNotFound,
                    format!("Path not found in disk usage scan: {node_path}"),
                )
                .to_json());
            }
            Some(&0) => {
                return Err(Error::new(
                    ErrorCode::InvalidInput,
                    "Cannot delete the root directory being analyzed".to_string(),
                )
                .to_json());
            }
            Some(&idx) if tree.nodes[idx].removed => {
                return Err(Error::new(
                    ErrorCode::ResourceNotFound,
                    format!("Path was already removed: {node_path}"),
                )
                .to_json());
            }
            _ => {}
        }
    }

    // Move target to Recycle Bin / Trash
    trash_path_platform(node_path.clone()).await?;

    // Update cached tree immediately without rescanning
    tokio::task::spawn_blocking(move || {
        let mut tree = tree_arc.lock().map_err(|_| {
            Error::new(
                ErrorCode::InternalError,
                "Failed to lock cached disk usage tree".to_string(),
            )
            .to_json()
        })?;
        tree.remove_node(&node_path)
    })
    .await
    .map_err(|err| {
        Error::new(
            ErrorCode::InternalError,
            format!("Failed to update disk usage tree: {err}"),
        )
        .to_json()
    })?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create_sample_hierarchy() -> tempfile::TempDir {
        let tmp = tempfile::TempDir::new().expect("create temp dir");
        let root = tmp.path();

        fs::create_dir_all(root.join("videos")).unwrap();
        fs::create_dir_all(root.join("docs").join("nested")).unwrap();
        fs::create_dir_all(root.join("archives")).unwrap();

        fs::write(root.join("videos").join("movie.mp4"), vec![1u8; 4000]).unwrap();
        fs::write(root.join("videos").join("clip.mp4"), vec![2u8; 1000]).unwrap();
        fs::write(root.join("docs").join("readme.md"), vec![3u8; 600]).unwrap();
        fs::write(
            root.join("docs").join("nested").join("notes.txt"),
            vec![4u8; 300],
        )
        .unwrap();
        fs::write(root.join("archives").join("backup.tar.gz"), vec![5u8; 2500]).unwrap();
        fs::write(root.join("LICENSE"), vec![6u8; 100]).unwrap();

        tmp
    }

    #[test]
    fn test_extract_extension_simple_compound_and_none() {
        assert_eq!(extract_extension("movie.MP4"), ".mp4");
        assert_eq!(extract_extension("backup.tar.gz"), ".tar.gz");
        assert_eq!(extract_extension("archive.TAR.ZST"), ".tar.zst");
        assert_eq!(extract_extension("LICENSE"), "(no ext)");
        assert_eq!(extract_extension(".gitignore"), "(no ext)");
        assert_eq!(extract_extension("trailing."), "(no ext)");
    }

    #[test]
    fn test_scan_hierarchy_totals_sorting_extensions_and_drilldown() {
        let tmp = create_sample_hierarchy();
        let root_str = tmp.path().to_string_lossy().into_owned();
        let cancel_flag = Arc::new(AtomicBool::new(false));

        let (tree, summary) =
            scan_directory_core(&root_str, "scan-1".to_string(), false, cancel_flag, |_| {})
                .expect("scan should succeed");

        assert!(!summary.cancelled);
        assert_eq!(summary.total_bytes, 4000 + 1000 + 600 + 300 + 2500 + 100);
        assert_eq!(summary.scanned_files, 6);
        assert_eq!(summary.scanned_dirs, 4); // videos, docs, nested, archives

        // Children of root must be sorted descending by size:
        // videos (5000) > archives (2500) > docs (900) > LICENSE (100)
        let names: Vec<&str> = summary
            .root_view
            .children
            .iter()
            .map(|c| c.name.as_str())
            .collect();
        assert_eq!(names, vec!["videos", "archives", "docs", "LICENSE"]);
        assert_eq!(summary.root_view.children[0].size, 5000);
        assert_eq!(summary.root_view.children[1].size, 2500);
        assert_eq!(summary.root_view.children[2].size, 900);
        assert_eq!(summary.root_view.children[3].size, 100);

        // Extension aggregation: .mp4 (5000, 2), .tar.gz (2500, 1), .md (600, 1), .txt (300, 1), (no ext) (100, 1)
        assert_eq!(summary.extensions[0].ext, ".mp4");
        assert_eq!(summary.extensions[0].bytes, 5000);
        assert_eq!(summary.extensions[0].file_count, 2);
        assert_eq!(summary.extensions[1].ext, ".tar.gz");
        assert_eq!(summary.extensions[1].bytes, 2500);

        // Drill-down into docs via get_disk_usage_node
        let docs_path = tmp.path().join("docs").to_string_lossy().into_owned();
        let docs_key = normalize_path_key(&docs_path);
        let docs_idx = *tree.path_to_idx.get(&docs_key).expect("docs indexed");
        let docs_view = tree.build_node_view(docs_idx);
        assert_eq!(docs_view.total_bytes, 900);
        assert_eq!(docs_view.file_count, 2);
        assert_eq!(docs_view.dir_count, 1);
        assert_eq!(docs_view.breadcrumbs.len(), 2);
        assert_eq!(docs_view.children[0].name, "readme.md");
        assert_eq!(docs_view.children[1].name, "nested");
    }

    #[test]
    fn test_remove_node_updates_ancestors_immediately() {
        let tmp = create_sample_hierarchy();
        let root_str = tmp.path().to_string_lossy().into_owned();
        let cancel_flag = Arc::new(AtomicBool::new(false));

        let (mut tree, summary) =
            scan_directory_core(&root_str, "scan-rm".to_string(), false, cancel_flag, |_| {})
                .expect("scan should succeed");
        assert_eq!(summary.total_bytes, 8500);

        // Remove nested/notes.txt (300 bytes)
        let notes_path = tmp
            .path()
            .join("docs")
            .join("nested")
            .join("notes.txt")
            .to_string_lossy()
            .into_owned();
        let nested_view = tree.remove_node(&notes_path).expect("remove notes.txt");
        assert_eq!(nested_view.total_bytes, 0);
        assert_eq!(nested_view.file_count, 0);

        // Ancestors docs and root must reflect the subtraction immediately
        let docs_path = tmp.path().join("docs").to_string_lossy().into_owned();
        let docs_idx = *tree
            .path_to_idx
            .get(&normalize_path_key(&docs_path))
            .unwrap();
        let docs_view = tree.build_node_view(docs_idx);
        assert_eq!(docs_view.total_bytes, 600);
        assert_eq!(docs_view.file_count, 1);

        let root_view = tree.build_node_view(0);
        assert_eq!(root_view.total_bytes, 8200);
        assert_eq!(root_view.file_count, 5);

        // Removing an entire folder (videos: 5000 bytes, 2 files, 1 dir)
        let videos_path = tmp.path().join("videos").to_string_lossy().into_owned();
        let updated_root = tree.remove_node(&videos_path).expect("remove videos dir");
        assert_eq!(updated_root.total_bytes, 3200);
        assert_eq!(updated_root.file_count, 3);
        assert_eq!(updated_root.dir_count, 3); // archives, docs, nested
        assert!(!updated_root.children.iter().any(|c| c.name == "videos"));

        // Attempting to remove root itself must fail
        assert!(tree.remove_node(&root_str).is_err());
    }

    #[tokio::test]
    async fn test_cancel_disk_usage_scan_and_cache_get_node() {
        let tmp = create_sample_hierarchy();
        let root_str = tmp.path().to_string_lossy().into_owned();

        // Pre-cancel flag via cancel_disk_usage_scan
        let flag = register_cancel_flag("scan-cancel-test");
        cancel_disk_usage_scan("scan-cancel-test".to_string())
            .await
            .expect("cancel should succeed");
        assert!(flag.load(Ordering::Relaxed));

        let (_tree, cancelled_summary) = scan_directory_core(
            &root_str,
            "scan-cancel-test".to_string(),
            false,
            flag,
            |_| {},
        )
        .expect("cancelled scan returns partial summary");
        assert!(cancelled_summary.cancelled);
        unregister_cancel_flag("scan-cancel-test");

        // Verify get_disk_usage_node works against SCAN_CACHE
        let (tree, _summary) = scan_directory_core(
            &root_str,
            "scan-cache-test".to_string(),
            false,
            Arc::new(AtomicBool::new(false)),
            |_| {},
        )
        .expect("scan succeeds");
        {
            let mut cache = scan_cache().lock().unwrap();
            cache.insert("scan-cache-test".to_string(), Arc::new(Mutex::new(tree)));
        }

        let videos_path = tmp.path().join("videos").to_string_lossy().into_owned();
        let view = get_disk_usage_node("scan-cache-test".to_string(), videos_path)
            .await
            .expect("get_disk_usage_node should succeed");
        assert_eq!(view.name, "videos");
        assert_eq!(view.total_bytes, 5000);
        assert_eq!(view.children.len(), 2);
        assert_eq!(view.children[0].name, "movie.mp4");
    }
}
