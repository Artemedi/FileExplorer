# Changelog

## [0.2.25] - 2026-12-16

### Added & Improved
- **Windows "Open with..." Context Menu:**
  - Added `open_with_dialog` (`rundll32.exe shell32.dll,OpenAs_RunDLL`) and a Windows-only `Open with...` context menu action in `ContextMenuProvider.jsx` for single local files.
- **Lightweight F3 Text Editor & Large-File Windowed Viewer:**
  - Added `TextEditorModal.jsx` (`F3` shortcut in `MainLayout.jsx` and `DualPane.jsx`, plus `View / Edit (F3)` context menu item) with `Ctrl+S` save, `Ctrl+F` search, SFTP save support (`save_file_sftp`, `saveSftpFile` with sudo fallback), and BigText-style constant-memory 256 KiB windowing (`read_text_file_window`, `save_text_file`) for files larger than 2 MiB.
- **Modified Column Date Display Modes & Grouping:**
  - Added right-click column header menus on `Modified` (`Default`, `Year only`, `Month only`, `Time only`, `Year + Month`, `Year + Month + Time`, plus `Group by Modified`) and `Type` (`Group by Type`) with collapsible group sections in `FileList.jsx` / `FileItem.jsx` and `fileGrouping.js`.
- **Directory Summary in Properties Panel:**
  - When no item is selected, `DetailsPanel.jsx` now displays a Directory Summary (file/folder counts, total size, **By Type** breakdown, and **By Date** breakdown with automatic high-cardinality rollup `year-month-time`/`time` → `year-month` → `year` when unique buckets exceed 10).

### Fixed
- **Properties Panel Stale Selection:**
  - Cleared `selectedItems` / `focusedItem` on directory change in `FileSystemProvider.jsx`, wired active-pane state from `DualPane.jsx` into `MainLayout.jsx`, and allowed opening Properties with 0 selected items.
- **SSH Terminal Auto-Sync & Sudo Elevation:**
  - Enabled automatic initial explorer-to-terminal directory sync on first SFTP connection (`init_sync` in `ssh_start_pty`) and automatic PTY sudo elevation (`ssh_elevate_pty`) when entering sudo-protected SFTP directories.

## [0.2.24] - 2026-12-14

### Added & Improved
- **Background Operations Indicator:**
  - Added `OperationsProvider` and expandable `OperationsIndicator` pill in the top toolbar (`MainLayout.jsx`) with a scrollable popover supporting 10+ concurrent file, SFTP, archive, and SSH command operations.
  - Added throttled `operation-progress` Tauri events for local `copy_file_or_dir` and SFTP `download_sftp_item` / `upload_sftp_item` with 256 KiB streaming buffers.

### Fixed
- **SSH Non-PTY Terminal Timeout & Stderr Deadlock:**
  - Enabled TCP keepalive (`pty_transport = true`) and concurrent non-blocking `stdout`/`stderr` draining in `ssh_execute_command` and `ssh_sudo_exec`, preventing 30s `Timed out waiting on socket` errors on long-running commands.
- **SFTP Directory Operations & DualPane Routing:**
  - Implemented iterative recursive SFTP directory deletion in `delete_directory_sftp_impl` (handling non-empty directories safely without following symlinks).
  - Resolved symlink targets in `load_dir_impl`, prioritized server `stat.perm` and added `sftp.stat` fallback in `download_sftp_item_impl`, and displayed `—` instead of `0 items` for SFTP folders in `FileItem.jsx`.
  - Fixed `DualPane.jsx` to route SFTP `Delete`, `Move to Opposite`, and drag-and-drop through `SftpProvider` instead of local OS commands.

## [0.2.23] - 2026-12-11

### Fixed & Improved
- **SSH Host Key Mismatch Recovery:**
  - Added `handleHostKeyChallenge` in `SftpProvider.jsx` and wired it into both `invokeSftp` and `AddSftpConnectionView` (`Test Connection`), allowing users to review and update changed SSH host keys (`HOST_KEY_MISMATCH`) via confirmation dialog.
- **Search Fixes (Global Search & DualPane Folder Search):**
  - Replaced the 24-hour `localStorage` auto-index skip in `MainLayout.jsx` with a per-session guard so fresh app launches populate the in-memory search index whenever `trie_size === 0`.
  - Updated `GlobalSearch.jsx` to warn and start indexing when a search is attempted with an empty index (`trie_size === 0`).
  - Wired `searchQuery` from `MainLayout.jsx` into `DualPane.jsx` so "Search in current folder" filters DualPane panels as well.

## [0.2.22] - 2026-12-11

### Fixed & Improved
- **SFTP Directory Metadata & Absolute Path Resolution:**
  - Populated `size_in_bytes`, `last_modified`, and `is_symlink` on SFTP directory listings (`file_entries` / `directory_entries` in `load_dir_impl`) instead of showing `0 Bytes` and `Unknown`.
  - Resolved relative child SFTP entries (e.g. under `.`) against `sftp_directory` (`realpath`) so child paths carry full POSIX paths.
- **Terminal Sync Relative Path Handling:**
  - Fixed Explorer → Terminal `cd` sync for relative SFTP paths (resolving against `$HOME` or `~/` instead of prepending `/`).
- **Sudo Fallback for SFTP Permissions Inspection & Download:**
  - Added `sudo` `stat_mode` fallback to `getSftpPermissions` so `PermissionsModal` shows actual permissions inside `sudo`-only directories.
  - Added streaming `ssh_sudo_download_file` fallback to `downloadSftpItem` so copying files from `sudo`-protected SFTP directories succeeds.
- **Client Logging Protocol:**
  - Added `log_client_event` / `get_log_file_path` backend commands, `clientLogger.js` frontend logging bridge, and an `Open Client Log` button in `Settings → Advanced`.

## [0.2.21] - 2026-12-11

### Fixed & Improved
- **SFTP ↔ Local Copy/Paste (`download_sftp_item` / `upload_sftp_item`):**
  - Implemented file and recursive directory transfer between SFTP and local file systems in both `ContextMenuProvider` (Copy/Paste) and `DualPane` (F5 / Copy to Opposite Pane), replacing the `"Copying between SFTP and local file systems is not yet supported"` error.
- **SFTP Up Navigation & Breadcrumbs:**
  - Preserved leading `/` on absolute SFTP paths in `NavigationButtons`, `MainLayout.handleGoUp`, and `PathBreadcrumb` (fixing `Failed to load "srv/pg_data": [SFTP(2)] no such file`).
  - Resolved SFTP home (`.`) via `sftp.realpath` in `load_dir_impl` so the Up button works from the initial SFTP home directory (navigating to parent or `/`).
- **SFTP Connection Editing:**
  - Added editing for existing SFTP connections (`Edit SFTP Connection` action in `Sidebar` + edit mode in `AddSftpConnectionView`) without losing stored credentials.
- **Two-Way Explorer ↔ SSH Terminal Sync:**
  - Clicking `Sync` on an attached SSH terminal tab now automatically enables `terminal_sync_explorer_to_terminal` so Explorer navigation also `cd`s the linked SSH shell.
  - Added Explorer → Terminal `cd` support when navigating back to SFTP home (`.`).

## [0.2.20] - 2026-12-11

### Fixed & Improved
- **SFTP Copy & Permissions (`chmod` + `sudo` fallback):**
  - Prevented `copy_file_sftp` from creating a 0-byte destination file when invoked on an SFTP directory before falling back to `copy_directory_sftp`, and normalized trailing slashes on identical-path checks.
  - Added SFTP conflict/same-location handling in `ContextMenuProvider` and SFTP-to-SFTP copy support in `DualPane`.
  - Added `Change Permissions...` (`PermissionsModal`, `get_sftp_permissions`, `set_sftp_permissions`) to the right-click context menu for SFTP items with automatic `sudo chmod` fallback on `Permission denied`, plus `sudo` `copy_file`/`copy_dir` fallback in `copySftpItem`.
- **Accessible Up-Directory Navigation:**
  - Added an accessible "Up one level" (`Каталог вверх`) button to `NavigationButtons` (disabled at local, UNC, and SFTP roots) and added `aria-label` / root-disabled state to `DualPane` up buttons.

## [0.2.19] - 2026-12-11

This release contains the complete R1–R4 terminal stabilization closeout, cross-platform CI hardening, native GUI acceptance, and the search correctness fix discovered during release verification.

### Terminal and SSH
- Added independent SSH terminal sessions, duplicate SSH tabs, and detachable native terminal windows that preserve the same live shell and PTY.
- Added PTY view ownership, epoch checks, stale-event rejection, bounded VT replay, output sequencing, DSR/DA/DECRQSS/OSC continuity, and safe attach/detach recovery.
- Preserved final terminal output during disconnect and kept detach disabled until ordinary input acknowledgements complete.
- Added PTY transport liveness detection, bounded writes, startup-output replay, overflow reporting, and explicit reconnect behavior.
- Added explorer-to-terminal and terminal-to-explorer directory synchronization with shell integration across POSIX shells, `sudo`, `su`, and TUI applications.
- Added detached-window ACLs and rejection of stale, foreign, or unauthorized PTY operations.

### Explorer, Search, and Platform Support
- Fixed compressed radix-tree completion at query boundaries so indexed paths remain exact for refined prefixes.
- Restored the OpenSSL SSH backend on Windows.
- Cancelled delayed Global Search blur updates when the view closes or regains focus.
- Preserved existing SFTP, SMB/UNC, disk management, permissions, clipboard, preview, and search-engine capabilities from 0.2.17 and 0.2.18.

### Verification and Release Engineering
- Isolated Vitest files with forked workers and stabilized PTY lifecycle assertions around deterministic controller registration.
- Passed 151 frontend tests, 11 audit tests, typecheck, build, Rust formatting, Clippy, standard Rust tests, all-feature compilation, and native custom-protocol builds on the verified tree.
- Passed Linux Bazzite native smoke and extended handoff acceptance with 20 detach/attach cycles and 120/120 DSR responses.
- Passed Windows Sandbox GUI/SFTP/SSH acceptance with ordered rendered output, native close, and clean process shutdown.
- Published seven Linux, Windows, and macOS release artifacts from the accepted merge tree.

## [0.2.18] - 2026-11-24

### Fixed & Improved
- **Cross-Platform CI & Release Pipeline (Green CI First):**
  - Fixed `rustfmt` formatting and `cargo clippy --all-targets -- -D warnings` issues across Windows, Linux, and macOS (`compute_linux_graphics_env_overrides`, `validate_filesystem_name`, `build_dropfiles_buffer`, `initialize_disk` fallback, and `as_chunks` in clipboard tests).
  - Hardened `.github/workflows/release.yml` to run pre-release frontend and 3-OS Rust checks (`ubuntu-latest`, `windows-latest`, `macos-latest`) before building and publishing release artifacts.
  - Includes all `0.2.17` fixes and features (StatusBar, Grid middle-ellipsis + expanded selected names, Windows `CF_HDROP` clipboard for Explorer/RDP, SSH terminal OSC/shell-integration sync, optional explorer→terminal `cd` sync, and SFTP `sudo` directory listing with session password cache).

## [0.2.17] - 2026-11-24

### Added
- **Explorer Status Bar & Full Filename Visibility:**
  - Added `StatusBar` showing item count or full metadata (full filename, detected file type + extension, size, modified date) for selected local and SFTP items, plus a `sudo` badge for elevated directory listings.
  - Added `middleEllipsis` truncation in Grid View preserving file extensions (`alloy-1.16.1-1…x86_64.rpm`), and expanded selected/focused grid items smoothly over neighbors without shifting grid rows.
- **Windows System Clipboard (`CF_HDROP`) for Explorer & RDP:**
  - Added `clipboard_set_files`, `clipboard_get_files`, and `clipboard_sequence_number` Win32 FFI commands putting local files on the Windows clipboard with `CF_HDROP`, `Preferred DropEffect`, and `CF_UNICODETEXT` so Copy/Cut/Paste work across Windows Explorer and RDP sessions (`rdpclip.exe`), including pasting external files into Explr.
- **SFTP `sudo` Directory Listing & Session Password Cache:**
  - Added `list_dir` operation in `ssh_sudo_exec` and automatic fallback in `SftpProvider` when opening restricted directories returns `permission denied`, with an in-memory session-scoped `sudo` password cache and fallback `read_file` support.
- **Optional Explorer → SSH Terminal `cd` Sync:**
  - Added `terminal_sync_explorer_to_terminal` setting (Settings → Advanced) to optionally send `cd` commands to an idle SSH PTY (`OSC 133;A`) when navigating in SFTP.

### Fixed
- **SSH Terminal → Explorer Directory Sync & Permission Errors:**
  - Fixed OSC title parsing for Ubuntu/Debian (`user@host: /path`), RHEL `~`/`~/...` paths via remote `$HOME`, Midnight Commander (`mc`) titles, and split escape sequences buffered across PTY chunks.
  - Added POSIX/bash/zsh shell integration (`OSC 7` + `OSC 133;A/C`) with automatic re-injection after `sudo -i`/`su`, a manual `Sync` button in the terminal header, non-PTY `cd` sync, accurate permission-denied notifications, and nearest accessible parent fallback.

## [0.2.16] - 2026-11-20

### Added
- **Disk & Partition Manager (`This PC` → `Disks & Partitions`):**
  - Physical disk and partition layout inspection (`get_physical_disks_info`) showing `GPT`/`MBR`, bus type, total/free size, health status, and `System` badges with quick navigation to mounted partitions.
  - Partition management and formatting (`create_partition`, `resize_partition` with `get_partition_supported_size` bounds, `delete_partition`, `initialize_disk` for `GPT`/`MBR`, `format_partition` with `get_supported_filesystems`):
    - **Windows:** `NTFS`, `exFAT`, `FAT32`, `ReFS` (quick or full format, volume label).
    - **Linux:** `ext4`, `ext3`, `ext2`, `xfs`, `btrfs`, `f2fs`, `vfat`, `exfat`, `ntfs`, `swap` (auto-unmount and privilege elevation via `pkexec` or `sudo -S`).
  - Disk & partition imaging and cloning (`create_disk_image`, `clone_or_restore_disk`):
    - Streaming raw (`.img`) and on-the-fly Zstandard compressed (`.img.zst`) image creation with live progress events (`disk-image-progress`), local/UNC destination support, and direct SFTP upload.
    - Disk-to-disk / partition-to-partition cloning and `.img` / `.img.zst` restore with target capacity validation.
  - Safety guards blocking destructive operations on system/boot disks and partitions, plus explicit confirmation tokens (`DISK-N`, `PART-N-M`).
- **SMB / UNC Network Shares & Live Endpoint Reachability:**
  - Dedicated **Network Shares (SMB / UNC)** section in `Network` and in the `NETWORK` sidebar for local/domain UNC paths (`\\server\share\folder`) via Win32 `WNetAddConnection2W` (`connect_network_share`) with OS `keyring` credential storage.
  - Live TCP reachability and latency indicator (`ms` / `Offline` via `check_network_endpoints`) across both `Network` cards and the `NETWORK` sidebar.
  - `0-9 · A-Z · А-Я` alphabetical grouping and sorting (`networkSort.js`) in `Network` and the sidebar, with a compact card layout.
  - UNC path hint in `Add SFTP Connection` redirecting `\\...` paths to SMB Network Shares.
- **Full SSH & SFTP Client + Embedded `xterm.js` WebGL Terminal:**
  - Authentication methods in `Add SFTP Connection`: `Password`, `SSH Private Key`, `SSH Key + Certificate` (`*-cert.pub`), `SSH Agent`, and `Guest / Anonymous`, stored securely via OS `keyring` + `ZeroizingString`.
  - Per-operation `sudo` elevation (`sudo -S -p ''` over stdin) when remote file operations hit `Permission denied`.
  - Adaptive **Transfer Compression** (`Auto`, `Always`, `Off`) using `libssh2` zlib compression and remote `zstd` probing (`ssh_probe_zstd`).
  - Multi-tab terminal (`Local`, `SSH: <name>`, `+` new tab, `×` close) automatically switching with the active explorer tab/path.
  - Embedded **`@xterm/xterm`** + **`@xterm/addon-fit`** + **`@xterm/addon-webgl`** (`XtermSshView`) with `customGlyphs: true`, auto-starting interactive SSH PTY by default for `sudo` password prompts, `mc`, `btop`, `htop`, and `vim`.
  - Fullscreen toggle (`⛶` / `Restore`) without unmounting the terminal, **Copy** button + mouse selection (`user-select: text`), automatic directory sync (`cd`, `OSC 7` / `OSC 0/2`) with the active explorer tab, and **Ext SSH** (`open_external_ssh_terminal`) to launch the native OS terminal (`wt.exe` / `ssh` / Linux terminal) with `-i <private_key_path>`.
- **Interactive Copy/Paste Conflict Resolution:**
  - `ConflictResolutionModal` for `Ctrl+C` / `Ctrl+V` and Dual-Pane `F5` when a target file or directory already exists: **Replace existing item**, **Insert renamed duplicate**, **Rename original**, or **Skip**.

### Fixed
- **Dual-Pane Directory Compare (`Compare`):** Case-insensitive name matching on local filesystems, comparison by both `size_in_bytes` and `last_modified`, automatic `Diff Only` activation when differences exist, and accurate `left only` / `right only` / `modified` / `identical` counts.
- **SSH Handshake & PTY Reliability:** Automatic retry (up to 3 attempts with `TCP_NODELAY`) for transient `error banner` / timeout errors on initial SFTP connection; UTF-8 multi-byte chunk buffering (`drain_valid_utf8`) across PTY reads; `WouldBlock` retry loop on `channel.request_pty_size`; serialized PTY keystroke writes.
- **UI & WebView Polish:** Suppressed native browser/WebView `Save As...` HTML context menu outside editable inputs; removed hover `transform` scrollbars on the terminal `+` button; cleaned up `Network` card overflow and action button alignment.
