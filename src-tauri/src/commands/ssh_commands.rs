use super::{pty_io, pty_view::ViewFrame, terminal_window_commands};
use crate::commands::sftp_file_system_operation_commands::{
    connect_authenticated_ssh_session, resolve_ssh_profile, SshAuthOptions, ZeroizingString,
};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, OnceLock, RwLock};
use std::thread;
use std::time::Duration;
use tauri::{Emitter, WebviewWindow};

const MAX_SSH_COMMAND_OUTPUT_BYTES: usize = 1024 * 1024; // 1 MiB cap per stream
const SHELL_INTEGRATION_INIT_CMD: &str = " __explr_osc7(){ printf '\\033]7;file://%s%s\\007\\033]133;A\\007' \"${HOSTNAME:-}\" \"$PWD\"; }; __explr_osc133_c(){ printf '\\033]133;C\\007'; }; if [ -n \"${ZSH_VERSION:-}\" ]; then autoload -Uz add-zsh-hook 2>/dev/null && add-zsh-hook precmd __explr_osc7 2>/dev/null && add-zsh-hook preexec __explr_osc133_c 2>/dev/null || eval 'precmd_functions+=(__explr_osc7); preexec_functions+=(__explr_osc133_c)'; else case \":${PROMPT_COMMAND:-}:\" in *\":__explr_osc7:\"*|*\";__explr_osc7;\"*|*\"__explr_osc7\"*) ;; *) PROMPT_COMMAND=\"__explr_osc7${PROMPT_COMMAND:+;$PROMPT_COMMAND}\";; esac; case \"${BASH_VERSION:-}\" in [5-9].*|4.[4-9]*|4.[1-9][0-9]*) PS0=\"${PS0:-}\"'\\e]133;C\\a';; esac; fi; clear\n";
static SSH_PTY_COUNTER: AtomicU64 = AtomicU64::new(1);
static ZSTD_PROBE_CACHE: OnceLock<RwLock<HashMap<String, bool>>> = OnceLock::new();
#[derive(Debug, Serialize)]
pub struct SshCommandResponse {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
}

#[derive(Debug, Clone, Serialize)]
struct SshPtyOutputPayload {
    session_id: String,
    #[serde(flatten)]
    frame: ViewFrame,
}

#[derive(Debug, Clone, Serialize)]
struct SshPtyExitPayload {
    session_id: String,
    reason: String,
}

fn zstd_cache() -> &'static RwLock<HashMap<String, bool>> {
    ZSTD_PROBE_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

/// Escapes a string for POSIX shells using single quotes (`'` -> `'\''`).
pub fn posix_shell_quote(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for ch in value.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

/// Returns `true` for file extensions that are already compressed and should skip extra compression.
#[allow(dead_code)]
pub fn is_already_compressed_extension(path: &str) -> bool {
    let lower = path.trim().to_ascii_lowercase();
    const COMPRESSED_EXTS: &[&str] = &[
        ".zip", ".zst", ".gz", ".bz2", ".xz", ".7z", ".rar", ".lz4", ".jpg", ".jpeg", ".png",
        ".webp", ".gif", ".avif", ".mp4", ".mkv", ".avi", ".mov", ".webm", ".mp3", ".aac", ".flac",
        ".ogg", ".pdf", ".dmg", ".deb", ".rpm", ".apk", ".iso",
    ];
    COMPRESSED_EXTS.iter().any(|ext| lower.ends_with(ext))
}

fn validate_remote_path(path: &str) -> Result<&str, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("Invalid remote path".to_string());
    }
    Ok(trimmed)
}

/// Builds a strictly validated shell command to execute under `sudo -S -p ''`.
pub fn build_sudo_operation_command(
    operation: &str,
    path: &str,
    target_path: Option<&str>,
) -> Result<String, String> {
    let trimmed_path = validate_remote_path(path)?;
    let safe_path = posix_shell_quote(trimmed_path);
    match operation.trim() {
        "mkdir" => Ok(format!("mkdir -p -- {safe_path}")),
        "create_file" => Ok(format!("touch -- {safe_path}")),
        "delete_file" => {
            if trimmed_path == "/" || trimmed_path == "." || trimmed_path == ".." {
                return Err("Refusing to delete root or relative directory".to_string());
            }
            Ok(format!("rm -f -- {safe_path}"))
        }
        "delete_dir" => {
            if trimmed_path == "/" || trimmed_path == "." || trimmed_path == ".." {
                return Err("Refusing to delete root or relative directory".to_string());
            }
            Ok(format!("rm -rf -- {safe_path}"))
        }
        "rename" => {
            let dest =
                target_path.ok_or_else(|| "Target path is required for rename".to_string())?;
            let safe_dest = posix_shell_quote(validate_remote_path(dest)?);
            Ok(format!("mv -- {safe_path} {safe_dest}"))
        }
        "copy_file" => {
            let dest =
                target_path.ok_or_else(|| "Target path is required for copy_file".to_string())?;
            let safe_dest = posix_shell_quote(validate_remote_path(dest)?);
            Ok(format!("cp -p -- {safe_path} {safe_dest}"))
        }
        "copy_dir" => {
            let dest =
                target_path.ok_or_else(|| "Target path is required for copy_dir".to_string())?;
            let safe_dest = posix_shell_quote(validate_remote_path(dest)?);
            Ok(format!("cp -rp -- {safe_path} {safe_dest}"))
        }
        "chmod" => {
            let mode_raw = target_path
                .ok_or_else(|| "Permission mode is required for chmod".to_string())?
                .trim();
            if !(3..=4).contains(&mode_raw.len())
                || !mode_raw.chars().all(|c| ('0'..='7').contains(&c))
            {
                return Err(format!("Invalid octal permission mode: {mode_raw}"));
            }
            Ok(format!("chmod -- {mode_raw} {safe_path}"))
        }
        "read_file" => Ok(format!("cat -- {safe_path}")),
        "stat_mode" => Ok(format!(
            "stat -c '%a' -- {safe_path} 2>/dev/null || stat -f '%Lp' -- {safe_path}"
        )),
        "write_file" => Ok(format!("tee -- {safe_path} >/dev/null")),
        "list_dir" => Ok(format!(
            "find -- {safe_path} -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\0'"
        )),
        other => Err(format!("Unsupported sudo operation: {other}")),
    }
}

fn append_capped(out: &mut Vec<u8>, chunk: &[u8], cap: usize) {
    let remaining = cap.saturating_sub(out.len());
    if remaining > 0 {
        let take = chunk.len().min(remaining);
        out.extend_from_slice(&chunk[..take]);
    }
}

fn read_channel_stream_capped<R: Read>(mut reader: R, cap: usize) -> Result<String, String> {
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        append_capped(&mut out, &buf[..n], cap);
    }
    Ok(String::from_utf8_lossy(&out).into_owned())
}

fn read_nonblocking_chunk<R: Read>(
    reader: &mut R,
    buf: &mut [u8],
    out: &mut Vec<u8>,
    cap: usize,
    eof_flag: &mut bool,
    progressed: &mut bool,
) -> Result<(), String> {
    if *eof_flag {
        return Ok(());
    }
    match reader.read(buf) {
        Ok(0) => {
            *eof_flag = true;
        }
        Ok(n) => {
            *progressed = true;
            append_capped(out, &buf[..n], cap);
        }
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
            ) => {}
        Err(e) => return Err(e.to_string()),
    }
    Ok(())
}

/// Reads stdout and stderr concurrently in non-blocking mode to avoid 30s idle timeouts
/// and SSH window deadlocks when one stream produces large output.
fn read_channel_streams_nonblocking(
    session: &ssh2::Session,
    channel: &mut ssh2::Channel,
    cap: usize,
) -> Result<(String, String), String> {
    session.set_blocking(false);
    let mut stdout_bytes = Vec::new();
    let mut stderr_bytes = Vec::new();
    let mut stdout_eof = false;
    let mut stderr_eof = false;
    let mut buf = [0u8; 8192];

    let read_res: Result<(), String> = (|| {
        loop {
            let mut progressed = false;
            read_nonblocking_chunk(
                channel,
                &mut buf,
                &mut stdout_bytes,
                cap,
                &mut stdout_eof,
                &mut progressed,
            )?;
            {
                let mut stderr = channel.stderr();
                read_nonblocking_chunk(
                    &mut stderr,
                    &mut buf,
                    &mut stderr_bytes,
                    cap,
                    &mut stderr_eof,
                    &mut progressed,
                )?;
            }

            if stdout_eof && stderr_eof && channel.eof() {
                break;
            }
            if !progressed {
                if channel.eof() && stdout_eof && stderr_eof {
                    break;
                }
                thread::sleep(Duration::from_millis(15));
            }
        }
        Ok(())
    })();

    session.set_blocking(true);
    read_res?;

    Ok((
        String::from_utf8_lossy(&stdout_bytes).into_owned(),
        String::from_utf8_lossy(&stderr_bytes).into_owned(),
    ))
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn ssh_execute_command(
    host: String,
    port: u16,
    username: String,
    password: String,
    command: String,
    working_dir: Option<String>,
    auth_type: Option<String>,
    private_key_path: Option<String>,
    certificate_path: Option<String>,
    compression_mode: Option<String>,
) -> Result<String, String> {
    if command.trim().is_empty() {
        return Err("SSH command cannot be empty".to_string());
    }
    let overrides = SshAuthOptions {
        auth_type,
        private_key_path,
        certificate_path,
        compression_mode,
    };

    tokio::task::spawn_blocking(move || {
        let options = resolve_ssh_profile(&host, port, &username, overrides);
        let session =
            connect_authenticated_ssh_session(&host, port, &username, password, &options, true)?;
        let mut channel = session.channel_session().map_err(|e| e.to_string())?;

        let full_cmd = match working_dir
            .as_deref()
            .map(str::trim)
            .filter(|d| !d.is_empty() && *d != ".")
        {
            Some(dir) => format!("cd {} && {}", posix_shell_quote(dir), command),
            None => command,
        };

        channel.exec(&full_cmd).map_err(|e| e.to_string())?;
        let (stdout, stderr) =
            read_channel_streams_nonblocking(&session, &mut channel, MAX_SSH_COMMAND_OUTPUT_BYTES)?;
        let _ = channel.wait_close();
        let exit_code = channel.exit_status().unwrap_or(0);

        serde_json::to_string(&SshCommandResponse {
            stdout,
            stderr,
            exit_code,
        })
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("SSH command task join error: {e}"))?
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn ssh_sudo_exec(
    host: String,
    port: u16,
    username: String,
    password: String,
    sudo_password: String,
    operation: String,
    path: String,
    target_path: Option<String>,
    content: Option<String>,
    auth_type: Option<String>,
    private_key_path: Option<String>,
    certificate_path: Option<String>,
    compression_mode: Option<String>,
) -> Result<String, String> {
    let sudo_secret = ZeroizingString::new(sudo_password);
    if sudo_secret.is_empty() {
        return Err("sudo password cannot be empty".to_string());
    }
    let inner_cmd = build_sudo_operation_command(&operation, &path, target_path.as_deref())?;
    let overrides = SshAuthOptions {
        auth_type,
        private_key_path,
        certificate_path,
        compression_mode,
    };

    tokio::task::spawn_blocking(move || {
        let options = resolve_ssh_profile(&host, port, &username, overrides);
        let session =
            connect_authenticated_ssh_session(&host, port, &username, password, &options, true)?;
        let mut channel = session.channel_session().map_err(|e| e.to_string())?;

        // Pass sudo password strictly on stdin; never embed it in CLI arguments.
        let sudo_cmd = format!("sudo -S -p '' {inner_cmd}");
        channel.exec(&sudo_cmd).map_err(|e| e.to_string())?;
        channel
            .write_all(sudo_secret.as_str().as_bytes())
            .and_then(|_| channel.write_all(b"\n"))
            .map_err(|e| format!("Failed to send sudo password to stdin: {e}"))?;
        if let Some(body) = content {
            channel
                .write_all(body.as_bytes())
                .map_err(|e| format!("Failed to write content to sudo stdin: {e}"))?;
        }
        let _ = channel.flush();
        let _ = channel.send_eof();

        let (stdout, stderr) =
            read_channel_streams_nonblocking(&session, &mut channel, MAX_SSH_COMMAND_OUTPUT_BYTES)?;
        let _ = channel.wait_close();
        let exit_code = channel.exit_status().unwrap_or(-1);

        if exit_code != 0 {
            let detail = if stderr.trim().is_empty() {
                format!("sudo operation failed with exit code {exit_code}")
            } else {
                stderr.trim().to_string()
            };
            return Err(detail);
        }

        Ok(stdout)
    })
    .await
    .map_err(|e| format!("SSH sudo task join error: {e}"))?
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn ssh_sudo_download_file(
    host: String,
    port: u16,
    username: String,
    password: String,
    sudo_password: String,
    remote_path: String,
    local_path: String,
    auth_type: Option<String>,
    private_key_path: Option<String>,
    certificate_path: Option<String>,
    compression_mode: Option<String>,
) -> Result<String, String> {
    let sudo_secret = ZeroizingString::new(sudo_password);
    if sudo_secret.is_empty() {
        return Err("sudo password cannot be empty".to_string());
    }
    let inner_cmd = build_sudo_operation_command("read_file", &remote_path, None)?;
    let overrides = SshAuthOptions {
        auth_type,
        private_key_path,
        certificate_path,
        compression_mode,
    };

    tokio::task::spawn_blocking(move || {
        let local = std::path::Path::new(&local_path);
        if let Some(parent) = local.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
        }

        let options = resolve_ssh_profile(&host, port, &username, overrides);
        let session =
            connect_authenticated_ssh_session(&host, port, &username, password, &options, false)?;
        let mut channel = session.channel_session().map_err(|e| e.to_string())?;

        let sudo_cmd = format!("sudo -S -p '' {inner_cmd}");
        channel.exec(&sudo_cmd).map_err(|e| e.to_string())?;
        channel
            .write_all(sudo_secret.as_str().as_bytes())
            .and_then(|_| channel.write_all(b"\n"))
            .map_err(|e| format!("Failed to send sudo password to stdin: {e}"))?;
        let _ = channel.flush();
        let _ = channel.send_eof();

        let mut out_file = std::fs::File::create(local).map_err(|e| e.to_string())?;
        let mut buf = [0u8; 65536];
        let copy_res: Result<(), String> = (|| {
            loop {
                let n = channel.read(&mut buf).map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                out_file.write_all(&buf[..n]).map_err(|e| e.to_string())?;
            }
            out_file.flush().map_err(|e| e.to_string())?;
            Ok(())
        })();

        let stderr = read_channel_stream_capped(channel.stderr(), MAX_SSH_COMMAND_OUTPUT_BYTES)
            .unwrap_or_default();
        let _ = channel.wait_close();
        let exit_code = channel.exit_status().unwrap_or(-1);

        if let Err(err) = copy_res {
            let _ = std::fs::remove_file(local);
            return Err(err);
        }
        if exit_code != 0 {
            let _ = std::fs::remove_file(local);
            let detail = if stderr.trim().is_empty() {
                format!("sudo download failed with exit code {exit_code}")
            } else {
                stderr.trim().to_string()
            };
            return Err(detail);
        }

        Ok(format!(
            "Downloaded {remote_path} to {local_path} with sudo"
        ))
    })
    .await
    .map_err(|e| format!("SSH sudo download task join error: {e}"))?
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn ssh_probe_zstd(
    host: String,
    port: u16,
    username: String,
    password: String,
    auth_type: Option<String>,
    private_key_path: Option<String>,
    certificate_path: Option<String>,
) -> Result<bool, String> {
    let cache_key = format!("{}:{port}", host.trim());
    if let Some(&cached) = zstd_cache()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(&cache_key)
    {
        return Ok(cached);
    }

    let overrides = SshAuthOptions {
        auth_type,
        private_key_path,
        certificate_path,
        compression_mode: Some("off".to_string()),
    };

    tokio::task::spawn_blocking(move || {
        let options = resolve_ssh_profile(&host, port, &username, overrides);
        let session =
            connect_authenticated_ssh_session(&host, port, &username, password, &options, false)?;
        let mut channel = session.channel_session().map_err(|e| e.to_string())?;
        channel
            .exec("command -v zstd >/dev/null 2>&1")
            .map_err(|e| e.to_string())?;
        let _ = channel.wait_close();
        let available = channel.exit_status().unwrap_or(1) == 0;
        zstd_cache()
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(cache_key, available);
        Ok(available)
    })
    .await
    .map_err(|e| format!("SSH probe task join error: {e}"))?
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn ssh_start_pty(
    app: tauri::AppHandle,
    host: String,
    port: u16,
    username: String,
    password: String,
    cols: Option<u32>,
    rows: Option<u32>,
    working_dir: Option<String>,
    init_sync: Option<bool>,
    auth_type: Option<String>,
    private_key_path: Option<String>,
    certificate_path: Option<String>,
    compression_mode: Option<String>,
) -> Result<String, String> {
    let overrides = SshAuthOptions {
        auth_type,
        private_key_path,
        certificate_path,
        compression_mode,
    };
    let options = resolve_ssh_profile(&host, port, &username, overrides);
    let session_id = format!(
        "ssh-pty-{}",
        SSH_PTY_COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
    let sid_clone = session_id.clone();

    thread::spawn(move || {
        let session = match connect_authenticated_ssh_session(
            &host, port, &username, password, &options, true,
        ) {
            Ok(s) => s,
            Err(e) => {
                let _ = ready_tx.send(Err(e));
                return;
            }
        };

        let mut channel = match session.channel_session() {
            Ok(c) => c,
            Err(e) => {
                let _ = ready_tx.send(Err(e.to_string()));
                return;
            }
        };

        if let Err(e) = channel.request_pty(
            "xterm-256color",
            None,
            Some((cols.unwrap_or(100), rows.unwrap_or(30), 0, 0)),
        ) {
            let _ = ready_tx.send(Err(e.to_string()));
            return;
        }

        if let Err(e) = channel.shell() {
            let _ = ready_tx.send(Err(e.to_string()));
            return;
        }

        if let Some(dir) = working_dir
            .as_deref()
            .map(str::trim)
            .filter(|d| !d.is_empty() && *d != ".")
        {
            if let Err(e) =
                channel.write_all(format!("cd -- {}\n", posix_shell_quote(dir)).as_bytes())
            {
                let _ = ready_tx.send(Err(e.to_string()));
                return;
            }
        }

        if init_sync.unwrap_or(false) {
            if let Err(e) = channel.write_all(SHELL_INTEGRATION_INIT_CMD.as_bytes()) {
                let _ = ready_tx.send(Err(e.to_string()));
                return;
            }
        }

        session.set_blocking(false);
        let (registration, controls) = pty_io::Registration::new(sid_clone.clone());
        {
            let mut control = controls.lock().unwrap_or_else(|e| e.into_inner());
            control.view.record(
                String::new(),
                Some((cols.unwrap_or(100), rows.unwrap_or(30))),
                false,
            );
        }
        if ready_tx.send(Ok(())).is_err() {
            return;
        }

        let mut buf = [0u8; 4096];
        let mut pending_utf8: Vec<u8> = Vec::new();
        let mut pending_resize = None;
        let mut exit_reason = "closed".to_string();

        loop {
            let mut progressed = false;
            {
                let mut control = controls.lock().unwrap_or_else(|e| e.into_inner());
                if control.closed {
                    exit_reason = "closed_by_user".to_string();
                    break;
                }
                // Retry a resize with the same arguments on EAGAIN. New
                // dimensions are coalesced in the control state meanwhile.
                if pending_resize.is_none() && !control.write_blocked {
                    pending_resize = control.resize.take();
                }
                if let Some((cols, rows)) = pending_resize {
                    match channel.request_pty_size(cols, rows, None, None) {
                        Ok(()) => {
                            pending_resize = None;
                            progressed = true;
                        }
                        Err(e) if matches!(e.code(), ssh2::ErrorCode::Session(-37)) => {}
                        Err(e) => {
                            exit_reason = format!("SSH PTY resize failed: {e}");
                            break;
                        }
                    }
                }
                if pending_resize.is_none() {
                    match control.write_next(&mut channel) {
                        Ok(wrote) => progressed |= wrote,
                        Err(e) => {
                            exit_reason = format!("SSH PTY write failed: {e}");
                            break;
                        }
                    }
                }
            }

            // Always give reads a turn, even when the remote write window
            // is exhausted. Do not discard buffered output at remote EOF.
            match channel.read(&mut buf) {
                Ok(0) if channel.eof() => break,
                Ok(0) => {}
                Ok(n) => {
                    progressed = true;
                    pending_utf8.extend_from_slice(&buf[..n]);
                    let text = drain_valid_utf8(&mut pending_utf8, false);
                    if !text.is_empty() {
                        let mut control = controls.lock().unwrap_or_else(|e| e.into_inner());
                        let frame = control.view.record(text, None, false);
                        emit_pty_frame(&app, &sid_clone, frame);
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if channel.eof() {
                        break;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(e) => {
                    exit_reason = format!("SSH PTY read failed: {e}");
                    break;
                }
            }

            if !progressed {
                thread::sleep(Duration::from_millis(15));
            }
        }

        // Preserve a visible replacement character for an incomplete final
        // UTF-8 sequence instead of silently dropping already received bytes.
        let final_text = drain_valid_utf8(&mut pending_utf8, true);
        if !final_text.is_empty() {
            let mut control = controls.lock().unwrap_or_else(|e| e.into_inner());
            let frame = control.view.record(final_text, None, false);
            emit_pty_frame(&app, &sid_clone, frame);
        }
        let detached_label = controls
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .view
            .status()
            .label;
        drop(registration);
        let _ = channel.close();
        let _ = app.emit_to(
            "main",
            "ssh-pty-exit",
            SshPtyExitPayload {
                session_id: sid_clone,
                reason: exit_reason,
            },
        );
        terminal_window_commands::close_detached_view(&app, detached_label);
    });

    match tokio::task::spawn_blocking(move || ready_rx.recv())
        .await
        .map_err(|e| format!("SSH PTY join error: {e}"))?
    {
        Ok(Ok(())) => Ok(session_id),
        Ok(Err(e)) => Err(e),
        Err(_) => Err("SSH PTY initialization thread terminated unexpectedly".to_string()),
    }
}

fn emit_pty_frame(app: &tauri::AppHandle, id: &str, frame: ViewFrame) {
    // Main is the trusted logical owner and keeps a passive shadow renderer
    // for recovery. Detached views read only their own bounded journal.
    let _ = app.emit_to(
        "main",
        "ssh-pty-output",
        SshPtyOutputPayload {
            session_id: id.into(),
            frame,
        },
    );
}

#[tauri::command]
pub fn ssh_write_pty(
    window: WebviewWindow,
    session_id: String,
    data: String,
    owner_epoch: Option<u64>,
) -> Result<(), String> {
    let controls = pty_io::lookup(session_id.trim())?;
    let mut control = controls.lock().unwrap_or_else(|e| e.into_inner());
    control.view.authorize(window.label(), owner_epoch)?;
    control.enqueue(data)
}

// Only the trusted main WebView maintains the authoritative VT parser.
// The ordinary write command above always enforces the active owner/epoch.
#[tauri::command]
pub fn ssh_write_pty_response(
    window: WebviewWindow,
    session_id: String,
    data: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("PTY protocol response access denied".into());
    }
    let controls = pty_io::lookup(session_id.trim())?;
    let result = controls
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .enqueue(data);
    result
}

#[tauri::command]
pub fn ssh_resize_pty(
    app: tauri::AppHandle,
    window: WebviewWindow,
    session_id: String,
    cols: u32,
    rows: u32,
    owner_epoch: Option<u64>,
) -> Result<(), String> {
    if cols == 0 || rows == 0 || cols > 1000 || rows > 1000 {
        return Err("Invalid SSH PTY dimensions".to_string());
    }
    let controls = pty_io::lookup(session_id.trim())?;
    let mut control = controls.lock().unwrap_or_else(|e| e.into_inner());
    if control.closed {
        return Err("SSH PTY session is closed".to_string());
    }
    control.view.authorize(window.label(), owner_epoch)?;
    control.resize = Some((cols, rows));
    let frame = control
        .view
        .record(String::new(), Some((cols, rows)), false);
    emit_pty_frame(&app, &session_id, frame);
    Ok(())
}

#[tauri::command]
pub fn ssh_clear_pty_view(
    app: tauri::AppHandle,
    window: WebviewWindow,
    session_id: String,
    owner_epoch: Option<u64>,
) -> Result<(), String> {
    let controls = pty_io::lookup(session_id.trim())?;
    let mut control = controls.lock().unwrap_or_else(|e| e.into_inner());
    if control.closed {
        return Err("SSH PTY session is closed".into());
    }
    control.view.authorize(window.label(), owner_epoch)?;
    let frame = control.view.record(String::new(), None, true);
    emit_pty_frame(&app, &session_id, frame);
    Ok(())
}

#[tauri::command]
pub fn ssh_close_pty(
    window: WebviewWindow,
    session_id: String,
    owner_epoch: Option<u64>,
) -> Result<(), String> {
    pty_io::close_owned(session_id.trim(), window.label(), owner_epoch)
}

#[tauri::command]
pub fn ssh_elevate_pty(
    window: WebviewWindow,
    session_id: String,
    sudo_password: String,
    target_dir: Option<String>,
    owner_epoch: Option<u64>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("PTY elevation access denied".into());
    }
    let secret = ZeroizingString::new(sudo_password);
    if secret.is_empty() {
        return Err("sudo password cannot be empty".into());
    }
    let controls = pty_io::lookup(session_id.trim())?;
    {
        let mut control = controls.lock().unwrap_or_else(|e| e.into_inner());
        if control.closed {
            return Err("SSH PTY session is closed".to_string());
        }
        control.view.authorize(window.label(), owner_epoch)?;
        control.enqueue(" stty -echo\n".to_string())?;
    }

    let clean_target = target_dir
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty() && *d != ".")
        .map(str::to_string);

    thread::spawn(move || {
        let enqueue_step = |cmd: String| -> bool {
            let mut control = controls.lock().unwrap_or_else(|e| e.into_inner());
            if control.closed {
                return false;
            }
            control.enqueue(cmd).is_ok()
        };

        thread::sleep(Duration::from_millis(120));
        if !enqueue_step(" sudo -S -p '' -v\n".to_string()) {
            return;
        }
        thread::sleep(Duration::from_millis(180));
        if !enqueue_step(format!("{}\n", secret.as_str())) {
            return;
        }
        thread::sleep(Duration::from_millis(250));
        if !enqueue_step(" stty echo; sudo -n -s\n".to_string()) {
            return;
        }
        thread::sleep(Duration::from_millis(400));
        let post_cmd = match clean_target.as_deref() {
            Some(dir) => format!(
                " cd -- {}\n{}",
                posix_shell_quote(dir),
                SHELL_INTEGRATION_INIT_CMD
            ),
            None => SHELL_INTEGRATION_INIT_CMD.to_string(),
        };
        let _ = enqueue_step(post_cmd);
    });

    Ok(())
}

fn drain_valid_utf8(pending: &mut Vec<u8>, eof: bool) -> String {
    if eof {
        let out = String::from_utf8_lossy(pending).into_owned();
        pending.clear();
        return out;
    }
    match std::str::from_utf8(pending) {
        Ok(valid) => {
            let out = valid.to_string();
            pending.clear();
            out
        }
        Err(err) => {
            let valid_up_to = err.valid_up_to();
            if err.error_len().is_none() {
                // Incomplete multi-byte UTF-8 sequence at the end of the chunk; keep it for next read.
                let out = std::str::from_utf8(&pending[..valid_up_to])
                    .unwrap_or("")
                    .to_string();
                pending.drain(..valid_up_to);
                out
            } else {
                let out = String::from_utf8_lossy(pending).into_owned();
                pending.clear();
                out
            }
        }
    }
}

/// Opens the native OS terminal emulator (Windows Terminal / cmd / xterm) connected via `ssh`.
#[tauri::command]
pub fn open_external_ssh_terminal(
    host: String,
    port: u16,
    username: String,
    private_key_path: Option<String>,
) -> Result<(), String> {
    let trimmed_host = host.trim();
    let trimmed_user = username.trim();
    if trimmed_host.is_empty()
        || trimmed_host
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, '&' | '|' | ';' | '$' | '`' | '"' | '\''))
    {
        return Err("Invalid SSH host for external terminal.".to_string());
    }
    if trimmed_user
        .chars()
        .any(|c| c.is_whitespace() || matches!(c, '&' | '|' | ';' | '$' | '`' | '"' | '\''))
    {
        return Err("Invalid SSH username for external terminal.".to_string());
    }
    let target = if trimmed_user.is_empty() {
        trimmed_host.to_string()
    } else {
        format!("{trimmed_user}@{trimmed_host}")
    };
    let port_str = port.to_string();
    let clean_key = private_key_path
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty() && !k.chars().any(|c| matches!(c, '\n' | '\r' | '\0')))
        .map(str::to_string);

    #[cfg(target_os = "windows")]
    {
        let mut wt_args = vec!["ssh".to_string()];
        if let Some(ref key) = clean_key {
            wt_args.push("-i".to_string());
            wt_args.push(key.clone());
        }
        wt_args.extend([target.clone(), "-p".to_string(), port_str.clone()]);

        if std::process::Command::new("wt.exe")
            .args(&wt_args)
            .spawn()
            .is_ok()
        {
            return Ok(());
        }
        let mut cmd_args = vec!["/c".to_string(), "start".to_string(), "ssh".to_string()];
        if let Some(ref key) = clean_key {
            cmd_args.push("-i".to_string());
            cmd_args.push(key.clone());
        }
        cmd_args.extend([target, "-p".to_string(), port_str]);
        std::process::Command::new("cmd.exe")
            .args(&cmd_args)
            .spawn()
            .map_err(|e| format!("Failed to launch external SSH terminal: {e}"))?;
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        let mut ssh_tail = Vec::new();
        if let Some(ref key) = clean_key {
            ssh_tail.push("-i");
            ssh_tail.push(key.as_str());
        }
        ssh_tail.extend([target.as_str(), "-p", port_str.as_str()]);

        let candidates: Vec<(&str, Vec<&str>)> = vec![
            (
                "x-terminal-emulator",
                [vec!["-e", "ssh"], ssh_tail.clone()].concat(),
            ),
            (
                "gnome-terminal",
                [vec!["--", "ssh"], ssh_tail.clone()].concat(),
            ),
            ("konsole", [vec!["-e", "ssh"], ssh_tail.clone()].concat()),
            ("xterm", [vec!["-e", "ssh"], ssh_tail].concat()),
        ];
        for (bin, args) in candidates {
            if std::process::Command::new(bin).args(&args).spawn().is_ok() {
                return Ok(());
            }
        }
        Err("No supported terminal emulator found (tried x-terminal-emulator, gnome-terminal, konsole, xterm).".to_string())
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        let _ = (target, port_str, clean_key);
        Err("External SSH terminal launch is only supported on Windows and Linux.".to_string())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn pty_utf8_split_and_final_incomplete_sequence() {
        let mut pending = vec![b'a', 0xe2, 0x82];
        assert_eq!(super::drain_valid_utf8(&mut pending, false), "a");
        assert_eq!(pending, [0xe2, 0x82]);
        pending.push(0xac);
        assert_eq!(super::drain_valid_utf8(&mut pending, false), "€");
        assert!(pending.is_empty());
        pending.extend_from_slice(&[0xf0, 0x9f]);
        assert_eq!(super::drain_valid_utf8(&mut pending, false), "");
        assert_eq!(super::drain_valid_utf8(&mut pending, true), "�");
        assert!(pending.is_empty());
        assert_eq!(super::drain_valid_utf8(&mut pending, true), "");
    }

    use super::*;

    #[test]
    fn test_posix_shell_quote_escapes_single_quotes_and_spaces() {
        assert_eq!(posix_shell_quote("/var/log/my file"), "'/var/log/my file'");
        assert_eq!(posix_shell_quote("it's"), "'it'\\''s'");
    }

    #[test]
    fn test_build_sudo_operation_command_validates_and_quotes() {
        assert_eq!(
            build_sudo_operation_command("mkdir", "/etc/my app", None).unwrap(),
            "mkdir -p -- '/etc/my app'"
        );
        assert_eq!(
            build_sudo_operation_command("rename", "/tmp/a'b", Some("/tmp/c d")).unwrap(),
            "mv -- '/tmp/a'\\''b' '/tmp/c d'"
        );
        assert_eq!(
            build_sudo_operation_command("list_dir", "/mnt/pg/postgresql/15/main", None).unwrap(),
            "find -- '/mnt/pg/postgresql/15/main' -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\0'"
        );
        assert_eq!(
            build_sudo_operation_command("chmod", "/var/log/app.log", Some("0644")).unwrap(),
            "chmod -- 0644 '/var/log/app.log'"
        );
        assert_eq!(
            build_sudo_operation_command("stat_mode", "/var/log/app.log", None).unwrap(),
            "stat -c '%a' -- '/var/log/app.log' 2>/dev/null || stat -f '%Lp' -- '/var/log/app.log'"
        );
        assert_eq!(
            build_sudo_operation_command("copy_file", "/var/log/app.log", Some("/tmp/app.log"))
                .unwrap(),
            "cp -p -- '/var/log/app.log' '/tmp/app.log'"
        );
        assert_eq!(
            build_sudo_operation_command("copy_dir", "/var/log/sub", Some("/tmp/sub")).unwrap(),
            "cp -rp -- '/var/log/sub' '/tmp/sub'"
        );
        assert!(build_sudo_operation_command("chmod", "/var/log/app.log", Some("777;rm")).is_err());
        assert!(build_sudo_operation_command("chmod", "/var/log/app.log", Some("999")).is_err());
        assert!(build_sudo_operation_command("rm_all", "/tmp", None).is_err());
        assert!(build_sudo_operation_command("mkdir", "", None).is_err());
    }

    #[test]
    fn test_is_already_compressed_extension() {
        assert!(is_already_compressed_extension("/data/archive.tar.zst"));
        assert!(is_already_compressed_extension("photo.JPG"));
        assert!(!is_already_compressed_extension("/var/log/syslog"));
        assert!(!is_already_compressed_extension("disk.img"));
    }

    #[test]
    fn test_append_capped_and_nonblocking_chunk_draining() {
        let mut out = Vec::new();
        append_capped(&mut out, b"hello ", 8);
        append_capped(&mut out, b"world!", 8);
        assert_eq!(String::from_utf8_lossy(&out), "hello wo");

        struct WouldBlockThenData {
            step: usize,
        }
        impl Read for WouldBlockThenData {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                match self.step {
                    0 => {
                        self.step += 1;
                        Err(std::io::Error::from(std::io::ErrorKind::WouldBlock))
                    }
                    1 => {
                        self.step += 1;
                        let data = b"chunk-1 ";
                        buf[..data.len()].copy_from_slice(data);
                        Ok(data.len())
                    }
                    2 => {
                        self.step += 1;
                        let data = b"chunk-2";
                        buf[..data.len()].copy_from_slice(data);
                        Ok(data.len())
                    }
                    _ => Ok(0),
                }
            }
        }

        let mut reader = WouldBlockThenData { step: 0 };
        let mut buf = [0u8; 32];
        let mut collected = Vec::new();
        let mut eof = false;

        let mut progressed = false;
        read_nonblocking_chunk(
            &mut reader,
            &mut buf,
            &mut collected,
            10,
            &mut eof,
            &mut progressed,
        )
        .unwrap();
        assert!(!progressed);
        assert!(!eof);

        read_nonblocking_chunk(
            &mut reader,
            &mut buf,
            &mut collected,
            10,
            &mut eof,
            &mut progressed,
        )
        .unwrap();
        assert!(progressed);
        assert!(!eof);

        read_nonblocking_chunk(
            &mut reader,
            &mut buf,
            &mut collected,
            10,
            &mut eof,
            &mut progressed,
        )
        .unwrap();
        assert_eq!(collected, b"chunk-1 ch");

        read_nonblocking_chunk(
            &mut reader,
            &mut buf,
            &mut collected,
            10,
            &mut eof,
            &mut progressed,
        )
        .unwrap();
        assert!(eof);
    }

    #[test]
    fn test_shell_integration_init_cmd_format() {
        assert!(SHELL_INTEGRATION_INIT_CMD.contains("__explr_osc7"));
        assert!(SHELL_INTEGRATION_INIT_CMD.contains("133;A"));
        assert!(SHELL_INTEGRATION_INIT_CMD.contains("133;C"));
        assert!(SHELL_INTEGRATION_INIT_CMD.ends_with('\n'));
    }
}
