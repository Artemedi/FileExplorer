use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const OPERATION_CANCELLED_MSG: &str = "Operation cancelled";
const UNATTACHED_TOKEN_TTL: Duration = Duration::from_secs(60);

pub struct OperationToken {
    paused: AtomicBool,
    cancelled: AtomicBool,
    attached: AtomicBool,
    created_at: Instant,
    sync: (Mutex<()>, Condvar),
}

impl Default for OperationToken {
    fn default() -> Self {
        Self::new()
    }
}

impl OperationToken {
    pub fn new() -> Self {
        Self {
            paused: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
            attached: AtomicBool::new(false),
            created_at: Instant::now(),
            sync: (Mutex::new(()), Condvar::new()),
        }
    }

    pub fn pause(&self) {
        let (lock, _cvar) = &self.sync;
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        if !self.cancelled.load(Ordering::Acquire) {
            self.paused.store(true, Ordering::Release);
        }
    }

    pub fn resume(&self) {
        let (lock, cvar) = &self.sync;
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        self.paused.store(false, Ordering::Release);
        cvar.notify_all();
    }

    pub fn cancel(&self) {
        let (lock, cvar) = &self.sync;
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        self.cancelled.store(true, Ordering::Release);
        self.paused.store(false, Ordering::Release);
        cvar.notify_all();
    }

    #[allow(dead_code)]
    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::Acquire)
    }

    #[allow(dead_code)]
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    /// Cooperative checkpoint called inside streaming chunk and entry loops.
    /// Blocks cleanly while paused (waking immediately on resume or cancel) and
    /// returns `Err("Operation cancelled")` when cancelled.
    pub fn checkpoint(&self) -> Result<(), String> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err(OPERATION_CANCELLED_MSG.to_string());
        }
        if !self.paused.load(Ordering::Acquire) {
            return Ok(());
        }

        let (lock, cvar) = &self.sync;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        while self.paused.load(Ordering::Acquire) && !self.cancelled.load(Ordering::Acquire) {
            guard = cvar.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
        if self.cancelled.load(Ordering::Acquire) {
            return Err(OPERATION_CANCELLED_MSG.to_string());
        }
        Ok(())
    }
}

static OPERATION_REGISTRY: OnceLock<Mutex<HashMap<String, Arc<OperationToken>>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<String, Arc<OperationToken>>> {
    OPERATION_REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn prune_stale_unattached_locked(map: &mut HashMap<String, Arc<OperationToken>>) {
    let now = Instant::now();
    map.retain(|_, tok| {
        tok.attached.load(Ordering::Acquire)
            || now.saturating_duration_since(tok.created_at) < UNATTACHED_TOKEN_TTL
    });
}

/// RAII guard that registers an `operation_id` on start (preserving any pre-registered
/// pause/cancel state if `control_operation` arrived while the worker was starting)
/// and removes it from the global registry on `Drop`.
pub struct OperationRegistration {
    operation_id: String,
    token: Arc<OperationToken>,
}

impl OperationRegistration {
    pub fn register(operation_id: Option<&str>) -> Option<Self> {
        let trimmed = operation_id?.trim();
        if trimmed.is_empty() {
            return None;
        }
        let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
        prune_stale_unattached_locked(&mut map);
        let token = map
            .entry(trimmed.to_string())
            .or_insert_with(|| Arc::new(OperationToken::new()))
            .clone();
        token.attached.store(true, Ordering::Release);
        Some(Self {
            operation_id: trimmed.to_string(),
            token,
        })
    }

    pub fn token(&self) -> &OperationToken {
        &self.token
    }

    #[allow(dead_code)]
    pub fn arc_token(&self) -> Arc<OperationToken> {
        self.token.clone()
    }
}

impl Drop for OperationRegistration {
    fn drop(&mut self) {
        let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = map.get(&self.operation_id) {
            if Arc::ptr_eq(existing, &self.token) {
                map.remove(&self.operation_id);
            }
        }
    }
}

pub fn control_operation_sync(operation_id: &str, action: &str) -> Result<(), String> {
    let trimmed_id = operation_id.trim();
    if trimmed_id.is_empty() {
        return Err("operation_id cannot be empty".to_string());
    }
    let normalized_action = action.trim().to_ascii_lowercase();
    if !matches!(normalized_action.as_str(), "pause" | "resume" | "cancel") {
        return Err(format!(
            "Unsupported operation control action: '{action}' (expected 'pause', 'resume', or 'cancel')"
        ));
    }

    let token = {
        let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
        prune_stale_unattached_locked(&mut map);
        match map.get(trimmed_id).cloned() {
            Some(tok) => Some(tok),
            None if normalized_action == "pause" || normalized_action == "cancel" => {
                // Pre-register token so fast user cancel/pause before worker thread attaches is preserved.
                let tok = Arc::new(OperationToken::new());
                map.insert(trimmed_id.to_string(), tok.clone());
                Some(tok)
            }
            None => None,
        }
    };

    if let Some(tok) = token {
        match normalized_action.as_str() {
            "pause" => tok.pause(),
            "resume" => tok.resume(),
            "cancel" => tok.cancel(),
            _ => {}
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn control_operation(operation_id: String, action: String) -> Result<(), String> {
    control_operation_sync(&operation_id, &action)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::thread;

    fn has_registry_entry(id: &str) -> bool {
        registry()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(id)
    }

    #[test]
    fn registration_lifecycle_pause_resume_and_drop_cleanup() {
        let op_id = "test-op-pause-resume-1";
        let reg = OperationRegistration::register(Some(op_id)).expect("should register");
        assert!(has_registry_entry(op_id));
        assert!(reg.token().checkpoint().is_ok());

        control_operation_sync(op_id, "pause").expect("pause should succeed");
        assert!(reg.token().is_paused());

        let tok = reg.arc_token();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();

        let worker = thread::spawn(move || {
            entered_tx.send(()).unwrap();
            let res = tok.checkpoint();
            done_tx.send(res).unwrap();
        });

        entered_rx.recv().unwrap();
        // While paused, checkpoint must block and not complete yet.
        assert!(done_rx.recv_timeout(Duration::from_millis(60)).is_err());

        control_operation_sync(op_id, "resume").expect("resume should succeed");
        let res = done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("checkpoint should wake promptly after resume");
        assert_eq!(res, Ok(()));
        worker.join().unwrap();

        drop(reg);
        assert!(!has_registry_entry(op_id));
    }

    #[test]
    fn cancel_wakes_paused_checkpoint_immediately_with_error() {
        let op_id = "test-op-pause-then-cancel-2";
        let reg = OperationRegistration::register(Some(op_id)).expect("should register");
        control_operation_sync(op_id, "pause").unwrap();

        let tok = reg.arc_token();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();

        let worker = thread::spawn(move || {
            entered_tx.send(()).unwrap();
            let res = tok.checkpoint();
            done_tx.send(res).unwrap();
        });

        entered_rx.recv().unwrap();
        assert!(done_rx.recv_timeout(Duration::from_millis(40)).is_err());

        control_operation_sync(op_id, "cancel").expect("cancel should wake paused worker");
        let res = done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("checkpoint should wake immediately on cancel");
        assert_eq!(res, Err(OPERATION_CANCELLED_MSG.to_string()));
        assert!(reg.token().is_cancelled());
        worker.join().unwrap();

        drop(reg);
        assert!(!has_registry_entry(op_id));
    }

    #[test]
    fn pre_start_cancel_and_pause_are_preserved_when_worker_registers() {
        let cancel_id = "test-op-pre-cancel-3";
        control_operation_sync(cancel_id, "cancel").expect("pre-start cancel");
        assert!(has_registry_entry(cancel_id));

        let reg = OperationRegistration::register(Some(cancel_id)).expect("attach to pre-cancel");
        assert!(reg.token().is_cancelled());
        assert_eq!(
            reg.token().checkpoint(),
            Err(OPERATION_CANCELLED_MSG.to_string())
        );
        drop(reg);
        assert!(!has_registry_entry(cancel_id));

        let pause_id = "test-op-pre-pause-4";
        control_operation_sync(pause_id, "pause").expect("pre-start pause");
        let reg_pause =
            OperationRegistration::register(Some(pause_id)).expect("attach to pre-pause");
        assert!(reg_pause.token().is_paused());
        control_operation_sync(pause_id, "resume").unwrap();
        assert!(reg_pause.token().checkpoint().is_ok());
        drop(reg_pause);
        assert!(!has_registry_entry(pause_id));
    }

    #[test]
    fn rejects_invalid_action_or_empty_id() {
        assert!(control_operation_sync("", "cancel").is_err());
        assert!(control_operation_sync("op-x", "explode").is_err());
        assert!(OperationRegistration::register(None).is_none());
        assert!(OperationRegistration::register(Some("   ")).is_none());
    }
}
