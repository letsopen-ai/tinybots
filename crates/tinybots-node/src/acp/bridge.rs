//! Client-side ACP bridge handling agent-to-client requests:
//! permissions (`session/request_permission`), filesystem (`fs/*`), and
//! terminals (`terminal/*`).

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};
use tinybots_protocol::{
    CallEventPayload, MAX_PERMISSION_OPTIONS, Origin, PermissionOption, PermissionOutcome,
};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::sync::{Notify, oneshot};

use crate::acp::hub::CallHandle;
use crate::acp::normalize::sanitize_text;
use crate::audit::{AuditLog, AuditRecord};
use crate::permissions::settings::{Settings, load_settings};

/// Maximum file size allowed for `fs/read_text_file` and `fs/write_text_file`.
const MAX_FS_BYTES: usize = 2 * 1024 * 1024;
/// Default bounded terminal output buffer size (1 MiB).
const DEFAULT_OUTPUT_BYTE_LIMIT: usize = 1024 * 1024;
/// Minimum clamped terminal output buffer size (1 KiB).
const MIN_OUTPUT_BYTE_LIMIT: usize = 1024;
/// Maximum clamped terminal output buffer size (4 MiB).
const MAX_OUTPUT_BYTE_LIMIT: usize = 4 * 1024 * 1024;

const MAX_PERMISSION_TITLE_CHARS: usize = 512;
const MAX_PERMISSION_KIND_CHARS: usize = 64;
const MAX_PERMISSION_OPTION_ID_CHARS: usize = 128;
const MAX_PERMISSION_OPTION_NAME_CHARS: usize = 256;

const ERR_INVALID_PARAMS: i64 = -32602;
const ERR_METHOD_NOT_FOUND: i64 = -32601;
const ERR_DENIED: i64 = -32001;

/// Approval behavior for `session/request_permission`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalMode {
    Auto,
    Ask,
    Deny,
}

/// Responder callback used to reply to a single JSON-RPC request from the agent.
pub trait RpcResponder: Send + Sync + 'static {
    fn send_result(&self, id: Value, result: Value);
    fn send_error(&self, id: Value, code: i64, message: String);
}

/// Configuration for a session-scoped ACP [`Bridge`].
pub struct BridgeConfig {
    pub agent_id: String,
    pub session_cwd: PathBuf,
    /// Home directory used to expand `~` in the local files deny list.
    pub home_dir: Option<PathBuf>,
    /// tinybots config directory, always refused by the local path guard.
    pub config_dir: Option<PathBuf>,
    /// Resolved login-shell PATH for terminal children (GUI launches have a minimal PATH).
    pub path_env: Option<std::ffi::OsString>,
    pub settings: Settings,
    pub settings_path: Option<PathBuf>,
    pub audit: Option<Arc<AuditLog>>,
    pub bot: String,
    pub origin: Origin,
    pub call_id: String,
    pub tool_name: String,
}

enum PermissionReply {
    Allow,
    Deny,
    Cancelled,
}

struct OutputBuffer {
    bytes: Vec<u8>,
    truncated: bool,
    max_bytes: usize,
}

impl OutputBuffer {
    fn new(max_bytes: usize) -> Self {
        Self {
            bytes: Vec::new(),
            truncated: false,
            max_bytes,
        }
    }

    fn push(&mut self, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
        let max = self.max_bytes.max(1);
        if chunk.len() >= max {
            if !self.bytes.is_empty() || chunk.len() > max {
                self.truncated = true;
            }
            let mut start = chunk.len() - max;
            while start < chunk.len() && (chunk[start] & 0xC0) == 0x80 {
                start += 1;
            }
            self.bytes.clear();
            self.bytes.extend_from_slice(&chunk[start..]);
            return;
        }
        self.bytes.extend_from_slice(chunk);
        let excess = self.bytes.len().saturating_sub(max);
        if excess > 0 {
            self.truncated = true;
            // Drop the oldest bytes, keeping the newest output at a UTF-8
            // character boundary (never starting on a continuation byte).
            let mut start = excess;
            while start < self.bytes.len() && (self.bytes[start] & 0xC0) == 0x80 {
                start += 1;
            }
            self.bytes.drain(..start);
        }
    }

    fn snapshot(&self) -> (String, bool) {
        (
            String::from_utf8_lossy(&self.bytes).into_owned(),
            self.truncated,
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ExitStatusInfo {
    exit_code: Option<i64>,
    signal: Option<String>,
}

impl ExitStatusInfo {
    fn from_std(status: std::process::ExitStatus) -> Self {
        let exit_code = status.code().map(i64::from);
        #[cfg(unix)]
        let signal = {
            use std::os::unix::process::ExitStatusExt;
            if exit_code.is_none() {
                status.signal().map(|sig| sig.to_string())
            } else {
                None
            }
        };
        #[cfg(not(unix))]
        let signal = None;
        Self { exit_code, signal }
    }

    fn to_json(&self) -> Value {
        let mut obj = Map::new();
        if let Some(code) = self.exit_code {
            obj.insert("exitCode".to_string(), json!(code));
        }
        if let Some(sig) = &self.signal {
            obj.insert("signal".to_string(), json!(sig));
        }
        Value::Object(obj)
    }
}

struct TerminalEntry {
    pid: Option<u32>,
    killed: AtomicBool,
    output: Mutex<OutputBuffer>,
    exit_status: Mutex<Option<ExitStatusInfo>>,
    exit_notify: Notify,
}

impl TerminalEntry {
    fn new(pid: Option<u32>, max_bytes: usize) -> Self {
        Self {
            pid,
            killed: AtomicBool::new(false),
            output: Mutex::new(OutputBuffer::new(max_bytes)),
            exit_status: Mutex::new(None),
            exit_notify: Notify::new(),
        }
    }

    fn push_output(&self, chunk: &[u8]) {
        let mut buf = self.output.lock().unwrap_or_else(|e| e.into_inner());
        buf.push(chunk);
    }

    fn snapshot_output(&self) -> (String, bool, Option<ExitStatusInfo>) {
        let (out, truncated) = {
            let buf = self.output.lock().unwrap_or_else(|e| e.into_inner());
            buf.snapshot()
        };
        let status = self.get_exit_status();
        (out, truncated, status)
    }

    fn get_exit_status(&self) -> Option<ExitStatusInfo> {
        self.exit_status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn set_exit_status(&self, info: ExitStatusInfo) {
        let mut guard = self.exit_status.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(info);
        drop(guard);
        self.exit_notify.notify_waiters();
    }

    fn is_exited(&self) -> bool {
        self.exit_status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    async fn kill_graceful(&self) {
        if self.killed.swap(true, Ordering::SeqCst) {
            return;
        }
        let Some(pid) = self.pid else {
            return;
        };
        // Group cleanup is intentionally independent of the direct child's
        // exit state: a shell may exit while background descendants survive.
        #[cfg(unix)]
        {
            send_unix_group_signal(pid, libc::SIGTERM);
            tokio::time::sleep(Duration::from_millis(200)).await;
            send_unix_group_signal(pid, libc::SIGKILL);
        }
        #[cfg(windows)]
        {
            kill_windows_process_tree(pid);
        }
        #[cfg(all(not(unix), not(windows)))]
        {
            let _ = pid;
        }
    }

    fn kill_immediate(&self) {
        if self.killed.swap(true, Ordering::SeqCst) {
            return;
        }
        let Some(pid) = self.pid else {
            return;
        };
        #[cfg(unix)]
        {
            send_unix_group_signal(pid, libc::SIGKILL);
        }
        #[cfg(windows)]
        {
            kill_windows_process_tree(pid);
        }
        #[cfg(all(not(unix), not(windows)))]
        {
            let _ = pid;
        }
    }

    /// Kills descendants left in the terminal's process group after its direct
    /// child exited (for example `sh -c 'sleep 600 &'`).
    fn cleanup_process_group(&self) {
        let Some(pid) = self.pid else {
            return;
        };
        #[cfg(unix)]
        send_unix_group_signal(pid, libc::SIGKILL);
        #[cfg(windows)]
        kill_windows_process_tree(pid);
        #[cfg(all(not(unix), not(windows)))]
        let _ = pid;
    }
}

/// Terminates the child and its descendants on Windows (no process-group signal
/// API is used by this bridge). `taskkill /T /F` is always present on Windows.
#[cfg(windows)]
fn kill_windows_process_tree(pid: u32) {
    use std::process::{Command, Stdio};
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(unix)]
fn send_unix_group_signal(pid: u32, signal: i32) {
    let Ok(pgid) = i32::try_from(pid) else {
        return;
    };
    if pgid <= 0 {
        return;
    }
    // SAFETY: `pgid` comes from a child spawned with `process_group(0)` and is positive.
    unsafe {
        let _ = libc::killpg(pgid, signal);
    }
}

/// Client-side ACP request bridge bound to a single session call.
pub struct Bridge {
    cfg: BridgeConfig,
    handle: CallHandle,
    perm_counter: AtomicU64,
    term_counter: AtomicU64,
    pending_permissions: Mutex<HashMap<String, oneshot::Sender<PermissionReply>>>,
    terminals: Mutex<HashMap<String, Arc<TerminalEntry>>>,
    /// Set by shutdown so a terminal spawn that raced teardown is refused/killed.
    closed: AtomicBool,
}

impl Bridge {
    pub fn new(cfg: BridgeConfig, handle: CallHandle) -> Arc<Self> {
        Arc::new(Self {
            cfg,
            handle,
            perm_counter: AtomicU64::new(1),
            term_counter: AtomicU64::new(1),
            pending_permissions: Mutex::new(HashMap::new()),
            terminals: Mutex::new(HashMap::new()),
            closed: AtomicBool::new(false),
        })
    }

    /// Handles one JSON-RPC request from the agent. Spawns a task for blocking
    /// work and returns immediately.
    pub fn dispatch(
        self: &Arc<Self>,
        id: Value,
        method: &str,
        params: Value,
        responder: Arc<dyn RpcResponder>,
    ) {
        let bridge = Arc::clone(self);
        let method_owned = method.to_string();
        match method_owned.as_str() {
            "session/request_permission" => {
                tokio::spawn(async move {
                    bridge
                        .handle_request_permission(id, params, responder)
                        .await;
                });
            }
            "fs/read_text_file" => {
                tokio::spawn(async move {
                    bridge.handle_fs_read(id, params, responder).await;
                });
            }
            "fs/write_text_file" => {
                tokio::spawn(async move {
                    bridge.handle_fs_write(id, params, responder).await;
                });
            }
            "terminal/create" => {
                tokio::spawn(async move {
                    bridge.handle_terminal_create(id, params, responder).await;
                });
            }
            "terminal/output" => {
                tokio::spawn(async move {
                    bridge.handle_terminal_output(id, params, responder);
                });
            }
            "terminal/wait_for_exit" => {
                tokio::spawn(async move {
                    bridge.handle_terminal_wait(id, params, responder).await;
                });
            }
            "terminal/kill" => {
                tokio::spawn(async move {
                    bridge.handle_terminal_kill(id, params, responder).await;
                });
            }
            "terminal/release" => {
                tokio::spawn(async move {
                    bridge.handle_terminal_release(id, params, responder).await;
                });
            }
            _ => {
                responder.send_error(
                    id,
                    ERR_METHOD_NOT_FOUND,
                    format!("method not found: {method_owned}"),
                );
            }
        }
    }

    /// Called by the supervisor when a `call_control` `permission_decision`
    /// arrives. Returns `true` if a pending ask matched.
    pub fn on_permission_decision(&self, approval_id: &str, allow: bool) -> bool {
        let sender = {
            let mut pending = self
                .pending_permissions
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            pending.remove(approval_id)
        };
        if let Some(tx) = sender {
            let reply = if allow {
                PermissionReply::Allow
            } else {
                PermissionReply::Deny
            };
            let _ = tx.send(reply);
            true
        } else {
            false
        }
    }

    /// Resolve all pending permission asks as cancelled.
    pub fn cancel_pending_permissions(&self) {
        let drained: Vec<(String, oneshot::Sender<PermissionReply>)> = {
            let mut pending = self
                .pending_permissions
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            pending.drain().collect()
        };
        for (_, tx) in drained {
            let _ = tx.send(PermissionReply::Cancelled);
        }
    }

    /// Kill and drop all terminals (call on session end).
    pub fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        // Wake any permission waiters so cancelled calls cannot leave pending
        // approval handlers (or their detached tasks) behind.
        self.cancel_pending_permissions();
        let entries: Vec<Arc<TerminalEntry>> = {
            let mut map = self.terminals.lock().unwrap_or_else(|e| e.into_inner());
            map.drain().map(|(_, entry)| entry).collect()
        };
        for entry in entries {
            entry.kill_immediate();
        }
    }

    fn live_settings(&self) -> Option<Settings> {
        let settings = match &self.cfg.settings_path {
            Some(path) => {
                let state = load_settings(path);
                if !state.valid {
                    return None;
                }
                state.settings
            }
            None => self.cfg.settings.clone(),
        };
        if agent_enabled(&settings, &self.cfg.agent_id) {
            Some(settings)
        } else {
            None
        }
    }

    async fn live_settings_async(self: &Arc<Self>) -> Option<Settings> {
        if self.cfg.settings_path.is_some() {
            let bridge = Arc::clone(self);
            tokio::task::spawn_blocking(move || bridge.live_settings())
                .await
                .ok()
                .flatten()
        } else {
            self.live_settings()
        }
    }

    fn record_audit(
        &self,
        tool: &str,
        local_decision: &str,
        result: &str,
        argument_summary: String,
        error: Option<String>,
    ) {
        let Some(audit) = &self.cfg.audit else {
            return;
        };
        let record = AuditRecord {
            timestamp: audit.now_ms(),
            bot: self.cfg.bot.clone(),
            origin: self.cfg.origin,
            call_id: self.cfg.call_id.clone(),
            tool: tool.to_string(),
            argument_summary,
            local_decision: local_decision.to_string(),
            result: result.to_string(),
            duration_ms: 0,
            error,
        };
        if let Err(err) = audit.append(&record) {
            eprintln!("tinybots: could not append ACP audit record: {err}");
        }
    }

    async fn handle_request_permission(
        self: &Arc<Self>,
        id: Value,
        params: Value,
        responder: Arc<dyn RpcResponder>,
    ) {
        let Some(obj) = params.as_object() else {
            responder.send_error(id, ERR_INVALID_PARAMS, "invalid params".to_string());
            return;
        };

        let tool_call = obj.get("toolCall").and_then(Value::as_object);
        let tool_kind = tool_call
            .and_then(|tc| tc.get("kind"))
            .and_then(Value::as_str)
            .map(|k| sanitize_text(k, MAX_PERMISSION_KIND_CHARS))
            .filter(|k| !k.trim().is_empty());
        let title = tool_call
            .and_then(|tc| tc.get("title"))
            .and_then(Value::as_str)
            .map(|t| sanitize_text(t, MAX_PERMISSION_TITLE_CHARS))
            .filter(|t| !t.trim().is_empty())
            .or_else(|| tool_kind.clone())
            .unwrap_or_else(|| "Permission request".to_string());

        let options = parse_permission_options(obj.get("options"));
        let approval_id = format!("perm_{}", self.perm_counter.fetch_add(1, Ordering::Relaxed));

        if options.is_empty() {
            self.handle.emit(CallEventPayload::PermissionResolved {
                approval_id,
                outcome: PermissionOutcome::Cancelled,
                option_id: None,
            });
            responder.send_result(id, permission_response_json(None));
            return;
        }

        let Some(settings) = self.live_settings_async().await else {
            self.handle.emit(CallEventPayload::PermissionResolved {
                approval_id,
                outcome: PermissionOutcome::Cancelled,
                option_id: None,
            });
            responder.send_result(id, permission_response_json(None));
            return;
        };

        match approval_mode(&settings) {
            ApprovalMode::Auto | ApprovalMode::Deny => {
                let (outcome, option_id) =
                    evaluate_immediate_permission(approval_mode(&settings), &options);
                self.handle.emit(CallEventPayload::PermissionResolved {
                    approval_id,
                    outcome,
                    option_id: option_id.clone(),
                });
                responder.send_result(id, permission_response_json(option_id.as_deref()));
            }
            ApprovalMode::Ask => {
                let timeout_min = approval_timeout_min(&settings);
                let expires_at =
                    now_epoch_ms().saturating_add(u64::from(timeout_min).saturating_mul(60_000));
                let (tx, rx) = oneshot::channel();
                // Register while holding the same lock shutdown drains, and only
                // emit the request if the bridge is still open. This keeps a late
                // handler from reviving an approval card on a finished call.
                let registered = {
                    let mut pending = self
                        .pending_permissions
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    if self.closed.load(Ordering::SeqCst) {
                        false
                    } else {
                        pending.insert(approval_id.clone(), tx);
                        self.handle.emit(CallEventPayload::PermissionRequest {
                            approval_id: approval_id.clone(),
                            title,
                            tool_kind,
                            risk: "agent requests permission".to_string(),
                            options: options.clone(),
                            expires_at,
                        });
                        true
                    }
                };
                if !registered {
                    self.handle.emit(CallEventPayload::PermissionResolved {
                        approval_id,
                        outcome: PermissionOutcome::Cancelled,
                        option_id: None,
                    });
                    responder.send_result(id, permission_response_json(None));
                    return;
                }

                let wait = tokio::time::timeout(
                    Duration::from_secs(u64::from(timeout_min).saturating_mul(60)),
                    rx,
                )
                .await;

                // Ensure the entry is removed on timeout or unexpected drop.
                {
                    let mut pending = self
                        .pending_permissions
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    pending.remove(&approval_id);
                }

                let (outcome, option_id) = match wait {
                    Ok(Ok(PermissionReply::Allow)) => {
                        // Re-check the live local policy: a cloud Allow can never
                        // override a machine that has since switched to `deny`.
                        match self.live_settings_async().await {
                            Some(current) if ask_allow_still_permitted(&current) => {
                                if let Some(opt_id) = select_allow_once(&options) {
                                    (PermissionOutcome::Allowed, Some(opt_id.to_string()))
                                } else {
                                    (PermissionOutcome::Cancelled, None)
                                }
                            }
                            _ => (PermissionOutcome::Cancelled, None),
                        }
                    }
                    Ok(Ok(PermissionReply::Deny)) => {
                        if let Some(opt_id) = select_reject(&options) {
                            (PermissionOutcome::Denied, Some(opt_id.to_string()))
                        } else {
                            (PermissionOutcome::Cancelled, None)
                        }
                    }
                    Ok(Ok(PermissionReply::Cancelled)) | Ok(Err(_)) => {
                        (PermissionOutcome::Cancelled, None)
                    }
                    Err(_) => (PermissionOutcome::Expired, None),
                };

                self.handle.emit(CallEventPayload::PermissionResolved {
                    approval_id,
                    outcome,
                    option_id: option_id.clone(),
                });
                responder.send_result(id, permission_response_json(option_id.as_deref()));
            }
        }
    }

    async fn handle_fs_read(
        self: &Arc<Self>,
        id: Value,
        params: Value,
        responder: Arc<dyn RpcResponder>,
    ) {
        let Some(obj) = params.as_object() else {
            responder.send_error(id, ERR_INVALID_PARAMS, "invalid params".to_string());
            return;
        };
        let Some(path) = obj.get("path").and_then(Value::as_str) else {
            responder.send_error(id, ERR_INVALID_PARAMS, "missing path".to_string());
            return;
        };
        let line = match parse_optional_usize(obj.get("line")) {
            Ok(v) => v,
            Err(msg) => {
                responder.send_error(id, ERR_INVALID_PARAMS, msg);
                return;
            }
        };
        let limit = match parse_optional_usize(obj.get("limit")) {
            Ok(v) => v,
            Err(msg) => {
                responder.send_error(id, ERR_INVALID_PARAMS, msg);
                return;
            }
        };

        let path_owned = path.to_string();
        let bridge = Arc::clone(self);
        let outcome = tokio::task::spawn_blocking(move || -> Result<String, (i64, String)> {
            let Some(settings) = bridge.live_settings() else {
                bridge.record_audit(
                    "acp_fs_read",
                    "deny",
                    "denied",
                    path_owned.clone(),
                    Some("agent disabled or settings invalid".to_string()),
                );
                return Err((ERR_DENIED, "permission denied".to_string()));
            };
            if !settings.files.enabled {
                bridge.record_audit(
                    "acp_fs_read",
                    "deny",
                    "denied",
                    path_owned.clone(),
                    Some("files disabled".to_string()),
                );
                return Err((ERR_DENIED, "files disabled".to_string()));
            }
            let resolved =
                match resolve_existing_contained_path(&bridge.cfg.session_cwd, &path_owned) {
                    Ok(p) => p,
                    Err(msg) => {
                        bridge.record_audit(
                            "acp_fs_read",
                            "deny",
                            "denied",
                            path_owned.clone(),
                            Some(msg.clone()),
                        );
                        return Err((ERR_DENIED, msg));
                    }
                };
            let path_guard = crate::permissions::folders::PathGuard::new(
                &settings,
                bridge.cfg.home_dir.as_deref(),
                bridge.cfg.config_dir.as_deref(),
            );
            if let Some(reason) = path_guard.reason_for(&resolved) {
                bridge.record_audit(
                    "acp_fs_read",
                    "deny",
                    "denied",
                    path_owned.clone(),
                    Some(reason.clone()),
                );
                return Err((ERR_DENIED, reason));
            }
            let meta = match std::fs::metadata(&resolved) {
                Ok(m) => m,
                Err(err) => {
                    let msg = format!("read error: {err}");
                    bridge.record_audit(
                        "acp_fs_read",
                        "allow",
                        "denied",
                        path_owned.clone(),
                        Some(msg.clone()),
                    );
                    return Err((ERR_DENIED, msg));
                }
            };
            if !meta.is_file() {
                let msg = "path is not a regular file".to_string();
                bridge.record_audit(
                    "acp_fs_read",
                    "deny",
                    "denied",
                    path_owned.clone(),
                    Some(msg.clone()),
                );
                return Err((ERR_DENIED, msg));
            }
            if meta.len() > MAX_FS_BYTES as u64 {
                let msg = "file too large".to_string();
                bridge.record_audit(
                    "acp_fs_read",
                    "deny",
                    "denied",
                    path_owned.clone(),
                    Some(msg.clone()),
                );
                return Err((ERR_DENIED, msg));
            }
            let content = match std::fs::read_to_string(&resolved) {
                Ok(c) => c,
                Err(err) => {
                    let msg = format!("read error: {err}");
                    bridge.record_audit(
                        "acp_fs_read",
                        "allow",
                        "denied",
                        path_owned.clone(),
                        Some(msg.clone()),
                    );
                    return Err((ERR_DENIED, msg));
                }
            };
            let sliced = slice_lines(&content, line, limit);
            bridge.record_audit("acp_fs_read", "allow", "ok", path_owned, None);
            Ok(sliced)
        })
        .await;

        match outcome {
            Ok(Ok(content)) => responder.send_result(id, json!({ "content": content })),
            Ok(Err((code, msg))) => responder.send_error(id, code, msg),
            Err(_) => responder.send_error(id, ERR_DENIED, "internal error".to_string()),
        }
    }

    async fn handle_fs_write(
        self: &Arc<Self>,
        id: Value,
        params: Value,
        responder: Arc<dyn RpcResponder>,
    ) {
        let Some(obj) = params.as_object() else {
            responder.send_error(id, ERR_INVALID_PARAMS, "invalid params".to_string());
            return;
        };
        let Some(path) = obj.get("path").and_then(Value::as_str) else {
            responder.send_error(id, ERR_INVALID_PARAMS, "missing path".to_string());
            return;
        };
        let Some(content) = obj.get("content").and_then(Value::as_str) else {
            responder.send_error(id, ERR_INVALID_PARAMS, "missing content".to_string());
            return;
        };
        if content.len() > MAX_FS_BYTES {
            self.record_audit(
                "acp_fs_write",
                "deny",
                "denied",
                path.to_string(),
                Some("file too large".to_string()),
            );
            responder.send_error(id, ERR_DENIED, "file too large".to_string());
            return;
        }

        let path_owned = path.to_string();
        let content_owned = content.to_string();
        let bridge = Arc::clone(self);
        let outcome = tokio::task::spawn_blocking(move || -> Result<(), (i64, String)> {
            let Some(settings) = bridge.live_settings() else {
                bridge.record_audit(
                    "acp_fs_write",
                    "deny",
                    "denied",
                    path_owned.clone(),
                    Some("agent disabled or settings invalid".to_string()),
                );
                return Err((ERR_DENIED, "permission denied".to_string()));
            };
            if !settings.files.enabled {
                bridge.record_audit(
                    "acp_fs_write",
                    "deny",
                    "denied",
                    path_owned.clone(),
                    Some("files disabled".to_string()),
                );
                return Err((ERR_DENIED, "files disabled".to_string()));
            }
            let (resolved, root) =
                match resolve_write_contained_path(&bridge.cfg.session_cwd, &path_owned) {
                    Ok(pair) => pair,
                    Err(msg) => {
                        bridge.record_audit(
                            "acp_fs_write",
                            "deny",
                            "denied",
                            path_owned.clone(),
                            Some(msg.clone()),
                        );
                        return Err((ERR_DENIED, msg));
                    }
                };
            let path_guard = crate::permissions::folders::PathGuard::new(
                &settings,
                bridge.cfg.home_dir.as_deref(),
                bridge.cfg.config_dir.as_deref(),
            );
            if let Some(reason) = path_guard.reason_for(&resolved) {
                bridge.record_audit(
                    "acp_fs_write",
                    "deny",
                    "denied",
                    path_owned.clone(),
                    Some(reason.clone()),
                );
                return Err((ERR_DENIED, reason));
            }
            if let Some(parent) = resolved.parent() {
                if !parent.starts_with(&root) {
                    let msg = "path outside session root".to_string();
                    bridge.record_audit(
                        "acp_fs_write",
                        "deny",
                        "denied",
                        path_owned.clone(),
                        Some(msg.clone()),
                    );
                    return Err((ERR_DENIED, msg));
                }
                if let Err(err) = std::fs::create_dir_all(parent) {
                    let msg = format!("create parent error: {err}");
                    bridge.record_audit(
                        "acp_fs_write",
                        "allow",
                        "denied",
                        path_owned.clone(),
                        Some(msg.clone()),
                    );
                    return Err((ERR_DENIED, msg));
                }
            }
            if let Err(err) = std::fs::write(&resolved, content_owned.as_bytes()) {
                let msg = format!("write error: {err}");
                bridge.record_audit(
                    "acp_fs_write",
                    "allow",
                    "denied",
                    path_owned.clone(),
                    Some(msg.clone()),
                );
                return Err((ERR_DENIED, msg));
            }
            bridge.record_audit("acp_fs_write", "allow", "ok", path_owned, None);
            Ok(())
        })
        .await;

        match outcome {
            Ok(Ok(())) => responder.send_result(id, json!({})),
            Ok(Err((code, msg))) => responder.send_error(id, code, msg),
            Err(_) => responder.send_error(id, ERR_DENIED, "internal error".to_string()),
        }
    }

    async fn handle_terminal_create(
        self: &Arc<Self>,
        id: Value,
        params: Value,
        responder: Arc<dyn RpcResponder>,
    ) {
        let Some(obj) = params.as_object() else {
            responder.send_error(id, ERR_INVALID_PARAMS, "invalid params".to_string());
            return;
        };
        let Some(command) = obj.get("command").and_then(Value::as_str) else {
            responder.send_error(id, ERR_INVALID_PARAMS, "missing command".to_string());
            return;
        };
        if command.is_empty() || command.contains('\0') {
            self.record_audit(
                "acp_terminal",
                "deny",
                "denied",
                format!("create {command}"),
                Some("invalid command".to_string()),
            );
            responder.send_error(id, ERR_DENIED, "invalid command".to_string());
            return;
        }
        let args = match parse_string_array(obj.get("args")) {
            Ok(v) => v,
            Err(msg) => {
                responder.send_error(id, ERR_INVALID_PARAMS, msg);
                return;
            }
        };
        if args.iter().any(|a| a.contains('\0')) {
            responder.send_error(id, ERR_DENIED, "invalid argument".to_string());
            return;
        }
        let raw_cwd = match obj.get("cwd") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.clone()),
            Some(_) => {
                responder.send_error(id, ERR_INVALID_PARAMS, "invalid cwd".to_string());
                return;
            }
        };
        let envs = match parse_env_list(obj.get("env")) {
            Ok(v) => v,
            Err(msg) => {
                responder.send_error(id, ERR_INVALID_PARAMS, msg);
                return;
            }
        };
        let output_limit = match obj.get("outputByteLimit") {
            None | Some(Value::Null) => DEFAULT_OUTPUT_BYTE_LIMIT,
            Some(v) => match v.as_u64() {
                Some(n) => {
                    let as_usize = usize::try_from(n).unwrap_or(MAX_OUTPUT_BYTE_LIMIT);
                    as_usize.clamp(MIN_OUTPUT_BYTE_LIMIT, MAX_OUTPUT_BYTE_LIMIT)
                }
                None => {
                    responder.send_error(
                        id,
                        ERR_INVALID_PARAMS,
                        "invalid outputByteLimit".to_string(),
                    );
                    return;
                }
            },
        };

        let command_owned = command.to_string();
        let args_check = args.clone();
        let envs_check = envs.clone();
        let bridge = Arc::clone(self);
        let check =
            tokio::task::spawn_blocking(move || -> Result<(PathBuf, Option<PathBuf>), (i64, String)> {
            let summary = format!("create {command_owned}");
            let Some(settings) = bridge.live_settings() else {
                bridge.record_audit(
                    "acp_terminal",
                    "deny",
                    "denied",
                    summary,
                    Some("agent disabled or settings invalid".to_string()),
                );
                return Err((ERR_DENIED, "permission denied".to_string()));
            };
            if !settings.commands.enabled {
                bridge.record_audit(
                    "acp_terminal",
                    "deny",
                    "denied",
                    summary,
                    Some("commands disabled".to_string()),
                );
                return Err((ERR_DENIED, "commands disabled".to_string()));
            }
            if let Err(reason) = crate::permissions::commands::validate_command_argument(&command_owned) {
                let msg = format!("command '{command_owned}' is not valid: {reason}");
                bridge.record_audit("acp_terminal", "deny", "denied", summary, Some(msg.clone()));
                return Err((ERR_DENIED, msg));
            }
            let resolved_cwd = match raw_cwd {
                Some(cwd) => match resolve_existing_contained_path(&bridge.cfg.session_cwd, &cwd) {
                    Ok(p) => p,
                    Err(msg) => {
                        bridge.record_audit(
                            "acp_terminal",
                            "deny",
                            "denied",
                            summary,
                            Some(msg.clone()),
                        );
                        return Err((ERR_DENIED, msg));
                    }
                },
                None => bridge.cfg.session_cwd.clone(),
            };
            // Reuse the same local protections as run_exec: denied-folder rules,
            // tinybots data dir, argument paths and command-wrapper targets.
            let home = bridge.cfg.home_dir.as_deref();
            let guard = crate::permissions::folders::PathGuard::new(&settings, home, bridge.cfg.config_dir.as_deref());
            // Containment alone is not enough: the session root may hold a denied
            // folder, and a command without arguments would otherwise run in it.
            if let Some(reason) = guard.reason_for(&resolved_cwd) {
                bridge.record_audit(
                    "acp_terminal",
                    "deny",
                    "denied",
                    summary,
                    Some(reason.clone()),
                );
                return Err((ERR_DENIED, reason));
            }
            // Resolve the executable with the same effective PATH the terminal
            // will receive, so bare names and symlink aliases cannot bypass a
            // denied absolute path or canonical target.
            let mut effective_path = envs_check
                .iter()
                .rev()
                .find(|(name, _)| name.eq_ignore_ascii_case("PATH"))
                .map(|(_, value)| std::ffi::OsString::from(value))
                .or_else(|| bridge.cfg.path_env.clone())
                .or_else(|| std::env::var_os("PATH"))
                .unwrap_or_default();
            let normalized_dirs: Vec<PathBuf> = std::env::split_paths(&effective_path)
                .map(|dir| if dir.is_absolute() { dir } else { resolved_cwd.join(dir) })
                .collect();
            if let Ok(joined) = std::env::join_paths(normalized_dirs) {
                effective_path = joined;
            }
            let resolver =
                crate::executors::ProgramResolver::explicit(effective_path);
            let resolved_program = if crate::permissions::folders::looks_like_path(&command_owned) {
                crate::permissions::folders::resolve_user_path(&command_owned, home).ok()
            } else if command_owned.contains('/') || command_owned.contains('\\') {
                let candidate = resolved_cwd.join(&command_owned);
                Some(std::fs::canonicalize(&candidate).unwrap_or(candidate))
            } else {
                resolver.resolve(&command_owned)
            };
            if let Some(reason) = crate::permissions::commands::command_denied_reason(
                &settings,
                home,
                &command_owned,
                resolved_program.as_deref(),
            ) {
                bridge.record_audit(
                    "acp_terminal",
                    "deny",
                    "denied",
                    summary,
                    Some(reason.clone()),
                );
                return Err((ERR_DENIED, reason));
            }
            for argument in &args_check {
                if argument.contains('\0') {
                    let msg = "argument contains a NUL byte".to_string();
                    bridge.record_audit("acp_terminal", "deny", "denied", summary, Some(msg.clone()));
                    return Err((ERR_DENIED, msg));
                }
                if let Err(reason) = guard.check_argument_path(home, &resolved_cwd, argument) {
                    bridge.record_audit("acp_terminal", "deny", "denied", summary, Some(reason.clone()));
                    return Err((ERR_DENIED, reason));
                }
            }
            if let Some(reason) = crate::permissions::commands::wrapper_denied_reason(
                &settings,
                &guard,
                home,
                &resolved_cwd,
                &command_owned,
                resolved_program.as_deref(),
                &args_check,
            ) {
                bridge.record_audit(
                    "acp_terminal",
                    "deny",
                    "denied",
                    summary,
                    Some(reason.clone()),
                );
                return Err((ERR_DENIED, reason));
            }
            Ok((resolved_cwd, resolved_program))
        })
        .await;

        let (cwd, resolved_program) = match check {
            Ok(Ok(pair)) => pair,
            Ok(Err((code, msg))) => {
                responder.send_error(id, code, msg);
                return;
            }
            Err(_) => {
                responder.send_error(id, ERR_DENIED, "internal error".to_string());
                return;
            }
        };

        if self.closed.load(Ordering::SeqCst) {
            responder.send_error(id, ERR_DENIED, "session is closing".to_string());
            return;
        }
        let mut cmd = match resolved_program {
            Some(program) => Command::new(program),
            None => Command::new(command),
        };
        cmd.args(&args)
            .current_dir(&cwd)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(path) = &self.cfg.path_env {
            cmd.env("PATH", path);
        }
        #[cfg(unix)]
        cmd.process_group(0);
        cmd.kill_on_drop(true);
        for (name, value) in envs {
            cmd.env(name, value);
        }

        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(err) => {
                let msg = format!("spawn error: {err}");
                self.record_audit(
                    "acp_terminal",
                    "allow",
                    "denied",
                    format!("create {command}"),
                    Some(msg.clone()),
                );
                responder.send_error(id, ERR_DENIED, msg);
                return;
            }
        };

        let entry = Arc::new(TerminalEntry::new(child.id(), output_limit));
        let mut output_readers = Vec::new();
        if let Some(stdout) = child.stdout.take() {
            output_readers.push(spawn_output_reader(stdout, Arc::clone(&entry)));
        }
        if let Some(stderr) = child.stderr.take() {
            output_readers.push(spawn_output_reader(stderr, Arc::clone(&entry)));
        }

        let wait_entry = Arc::clone(&entry);
        tokio::spawn(async move {
            let status = match child.wait().await {
                Ok(st) => ExitStatusInfo::from_std(st),
                Err(_) => ExitStatusInfo {
                    exit_code: None,
                    signal: Some("error".to_string()),
                },
            };
            // The direct child may have spawned background descendants in the
            // same process group; clean them up before reporting exit.
            wait_entry.cleanup_process_group();
            // Drain buffered stdout/stderr before publishing the exit status so
            // wait_for_exit + output never miss the tail of a short command.
            for reader in output_readers {
                let _ = reader.await;
            }
            wait_entry.set_exit_status(status);
        });

        let term_id = format!("term_{}", self.term_counter.fetch_add(1, Ordering::Relaxed));
        {
            let mut map = self.terminals.lock().unwrap_or_else(|e| e.into_inner());
            if self.closed.load(Ordering::SeqCst) {
                drop(map);
                entry.kill_immediate();
                responder.send_error(id, ERR_DENIED, "session is closing".to_string());
                return;
            }
            map.insert(term_id.clone(), entry);
        }

        self.record_audit(
            "acp_terminal",
            "allow",
            "ok",
            format!("create {command}"),
            None,
        );
        responder.send_result(id, json!({ "terminalId": term_id }));
    }

    fn handle_terminal_output(&self, id: Value, params: Value, responder: Arc<dyn RpcResponder>) {
        let Some(term_id) = params
            .as_object()
            .and_then(|o| o.get("terminalId"))
            .and_then(Value::as_str)
        else {
            responder.send_error(id, ERR_INVALID_PARAMS, "missing terminalId".to_string());
            return;
        };
        let entry = {
            let map = self.terminals.lock().unwrap_or_else(|e| e.into_inner());
            map.get(term_id).cloned()
        };
        let Some(entry) = entry else {
            responder.send_error(id, ERR_DENIED, "unknown terminal".to_string());
            return;
        };
        let (output, truncated, exit_status) = entry.snapshot_output();
        let mut res = Map::new();
        res.insert("output".to_string(), Value::String(output));
        res.insert("truncated".to_string(), Value::Bool(truncated));
        if let Some(status) = exit_status {
            res.insert("exitStatus".to_string(), status.to_json());
        }
        responder.send_result(id, Value::Object(res));
    }

    async fn handle_terminal_wait(
        &self,
        id: Value,
        params: Value,
        responder: Arc<dyn RpcResponder>,
    ) {
        let Some(term_id) = params
            .as_object()
            .and_then(|o| o.get("terminalId"))
            .and_then(Value::as_str)
        else {
            responder.send_error(id, ERR_INVALID_PARAMS, "missing terminalId".to_string());
            return;
        };
        let entry = {
            let map = self.terminals.lock().unwrap_or_else(|e| e.into_inner());
            map.get(term_id).cloned()
        };
        let Some(entry) = entry else {
            responder.send_error(id, ERR_DENIED, "unknown terminal".to_string());
            return;
        };
        let status = loop {
            let notified = entry.exit_notify.notified();
            if let Some(st) = entry.get_exit_status() {
                break st;
            }
            notified.await;
        };
        responder.send_result(id, status.to_json());
    }

    async fn handle_terminal_kill(
        &self,
        id: Value,
        params: Value,
        responder: Arc<dyn RpcResponder>,
    ) {
        let Some(term_id) = params
            .as_object()
            .and_then(|o| o.get("terminalId"))
            .and_then(Value::as_str)
        else {
            responder.send_error(id, ERR_INVALID_PARAMS, "missing terminalId".to_string());
            return;
        };
        let entry = {
            let map = self.terminals.lock().unwrap_or_else(|e| e.into_inner());
            map.get(term_id).cloned()
        };
        if let Some(entry) = entry {
            entry.kill_graceful().await;
            responder.send_result(id, json!({}));
        } else {
            responder.send_error(id, ERR_DENIED, "unknown terminal".to_string());
        }
    }

    async fn handle_terminal_release(
        &self,
        id: Value,
        params: Value,
        responder: Arc<dyn RpcResponder>,
    ) {
        let Some(term_id) = params
            .as_object()
            .and_then(|o| o.get("terminalId"))
            .and_then(Value::as_str)
        else {
            responder.send_error(id, ERR_INVALID_PARAMS, "missing terminalId".to_string());
            return;
        };
        let entry = {
            let mut map = self.terminals.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(term_id)
        };
        if let Some(entry) = entry {
            entry.kill_graceful().await;
        }
        responder.send_result(id, json!({}));
    }
}

fn spawn_output_reader<R: AsyncRead + Unpin + Send + 'static>(
    mut reader: R,
    entry: Arc<TerminalEntry>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => entry.push_output(&buf[..n]),
            }
        }
    })
}

fn agent_enabled(settings: &Settings, agent_id: &str) -> bool {
    match agent_id {
        "antigravity" => settings.agents.antigravity,
        "claude" => settings.agents.claude,
        "opencode" => settings.agents.opencode,
        "pi" => settings.agents.pi,
        "codex" => settings.agents.codex,
        "grok" => settings.agents.grok,
        _ => false,
    }
}

fn approval_mode(settings: &Settings) -> ApprovalMode {
    match settings.agents.approval {
        crate::permissions::settings::AgentApprovalSetting::Auto => ApprovalMode::Auto,
        crate::permissions::settings::AgentApprovalSetting::Ask => ApprovalMode::Ask,
        crate::permissions::settings::AgentApprovalSetting::Deny => ApprovalMode::Deny,
    }
}

fn approval_timeout_min(settings: &Settings) -> u32 {
    settings.agents.approval_timeout_min.max(1)
}

/// A cloud Allow decision is only honoured while the live machine policy still
/// permits asking; switching to `deny` while a request is pending revokes it.
fn ask_allow_still_permitted(settings: &Settings) -> bool {
    approval_mode(settings) != ApprovalMode::Deny
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn parse_permission_options(raw: Option<&Value>) -> Vec<PermissionOption> {
    let Some(items) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items.iter().take(MAX_PERMISSION_OPTIONS) {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let (Some(option_id), Some(name), Some(kind)) = (
            obj.get("optionId").and_then(Value::as_str),
            obj.get("name").and_then(Value::as_str),
            obj.get("kind").and_then(Value::as_str),
        ) else {
            continue;
        };
        if option_id.is_empty() || name.is_empty() || kind.is_empty() {
            continue;
        }
        out.push(PermissionOption {
            option_id: sanitize_text(option_id, MAX_PERMISSION_OPTION_ID_CHARS),
            name: sanitize_text(name, MAX_PERMISSION_OPTION_NAME_CHARS),
            kind: sanitize_text(kind, MAX_PERMISSION_KIND_CHARS),
        });
    }
    out
}

/// Strictly selects `allow_once`; never selects `allow_always`.
pub(crate) fn select_allow_once(options: &[PermissionOption]) -> Option<&str> {
    options
        .iter()
        .find(|opt| opt.kind == "allow_once")
        .map(|opt| opt.option_id.as_str())
}

/// Selects `reject_once` if present, otherwise falls back to `reject_always`.
pub(crate) fn select_reject(options: &[PermissionOption]) -> Option<&str> {
    options
        .iter()
        .find(|opt| opt.kind == "reject_once")
        .or_else(|| options.iter().find(|opt| opt.kind == "reject_always"))
        .map(|opt| opt.option_id.as_str())
}

pub(crate) fn evaluate_immediate_permission(
    mode: ApprovalMode,
    options: &[PermissionOption],
) -> (PermissionOutcome, Option<String>) {
    match mode {
        ApprovalMode::Auto => {
            if let Some(id) = select_allow_once(options) {
                (PermissionOutcome::Allowed, Some(id.to_string()))
            } else {
                (PermissionOutcome::Cancelled, None)
            }
        }
        ApprovalMode::Deny => {
            if let Some(id) = select_reject(options) {
                (PermissionOutcome::Denied, Some(id.to_string()))
            } else {
                (PermissionOutcome::Cancelled, None)
            }
        }
        ApprovalMode::Ask => (PermissionOutcome::Cancelled, None),
    }
}

fn permission_response_json(option_id: Option<&str>) -> Value {
    match option_id {
        Some(id) => json!({ "outcome": { "outcome": "selected", "optionId": id } }),
        None => json!({ "outcome": { "outcome": "cancelled" } }),
    }
}

/// Resolves an existing path relative to `session_cwd` and enforces that both
/// canonical `session_cwd` and canonical target stay inside the session root.
pub(crate) fn resolve_existing_contained_path(
    session_cwd: &Path,
    raw_path: &str,
) -> Result<PathBuf, String> {
    if raw_path.is_empty() || raw_path.contains('\0') {
        return Err("invalid path".to_string());
    }
    let root =
        std::fs::canonicalize(session_cwd).map_err(|err| format!("invalid session cwd: {err}"))?;
    let input = Path::new(raw_path);
    let candidate = if input.is_absolute() {
        input.to_path_buf()
    } else {
        session_cwd.join(input)
    };
    let canonical =
        std::fs::canonicalize(&candidate).map_err(|err| format!("path error: {err}"))?;
    if !canonical.starts_with(&root) {
        return Err("path outside session root".to_string());
    }
    Ok(canonical)
}

/// Resolves a write target relative to `session_cwd` inside canonical root.
/// Rejects symlink escapes and `..` traversal in missing path segments.
pub(crate) fn resolve_write_contained_path(
    session_cwd: &Path,
    raw_path: &str,
) -> Result<(PathBuf, PathBuf), String> {
    if raw_path.is_empty() || raw_path.contains('\0') {
        return Err("invalid path".to_string());
    }
    let root =
        std::fs::canonicalize(session_cwd).map_err(|err| format!("invalid session cwd: {err}"))?;
    let input = Path::new(raw_path);
    let candidate = if input.is_absolute() {
        input.to_path_buf()
    } else {
        session_cwd.join(input)
    };

    if std::fs::symlink_metadata(&candidate).is_ok() {
        let canonical =
            std::fs::canonicalize(&candidate).map_err(|err| format!("path error: {err}"))?;
        if !canonical.starts_with(&root) {
            return Err("path outside session root".to_string());
        }
        return Ok((canonical, root));
    }

    let mut missing = Vec::new();
    let mut cursor = candidate.as_path();
    while std::fs::symlink_metadata(cursor).is_err() {
        let Some(name) = cursor.file_name() else {
            return Err("path outside session root".to_string());
        };
        let name_path = Path::new(name);
        if name_path
            .components()
            .any(|c| matches!(c, Component::ParentDir))
        {
            return Err("path outside session root".to_string());
        }
        missing.push(name.to_os_string());
        let Some(parent) = cursor.parent() else {
            return Err("path outside session root".to_string());
        };
        cursor = parent;
    }

    let canonical_base =
        std::fs::canonicalize(cursor).map_err(|err| format!("path error: {err}"))?;
    if !canonical_base.starts_with(&root) {
        return Err("path outside session root".to_string());
    }

    let mut resolved = canonical_base;
    for segment in missing.into_iter().rev() {
        resolved.push(segment);
    }
    if !resolved.starts_with(&root) {
        return Err("path outside session root".to_string());
    }
    Ok((resolved, root))
}

/// Checks whether the lowercased `"command args..."` string contains any
/// non-empty lowercased entry from `deny` as a substring.
fn slice_lines(content: &str, line: Option<usize>, limit: Option<usize>) -> String {
    if line.is_none() && limit.is_none() {
        return content.to_string();
    }
    let start = line.unwrap_or(1).saturating_sub(1);
    let iter = content.lines().skip(start);
    let selected: Vec<&str> = match limit {
        Some(lim) => iter.take(lim).collect(),
        None => iter.collect(),
    };
    selected.join("\n")
}

fn parse_optional_usize(val: Option<&Value>) -> Result<Option<usize>, String> {
    match val {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .map(Some)
            .ok_or_else(|| "expected non-negative integer".to_string()),
    }
}

fn parse_string_array(val: Option<&Value>) -> Result<Vec<String>, String> {
    match val {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                match item {
                    Value::String(s) => out.push(s.clone()),
                    _ => return Err("args must be an array of strings".to_string()),
                }
            }
            Ok(out)
        }
        Some(_) => Err("args must be an array of strings".to_string()),
    }
}

fn parse_env_list(val: Option<&Value>) -> Result<Vec<(String, String)>, String> {
    match val {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let Some(obj) = item.as_object() else {
                    return Err("env entries must be objects".to_string());
                };
                let (Some(name), Some(value)) = (
                    obj.get("name").and_then(Value::as_str),
                    obj.get("value").and_then(Value::as_str),
                ) else {
                    return Err("env entries must have string name and value".to_string());
                };
                if name.is_empty()
                    || name.contains('=')
                    || name.contains('\0')
                    || value.contains('\0')
                {
                    continue;
                }
                out.push((name.to_string(), value.to_string()));
            }
            Ok(out)
        }
        Some(_) => Err("env must be an array".to_string()),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn ask_allow_is_revoked_when_live_approval_is_deny() {
        use super::*;
        let mut settings = Settings::default();
        settings.agents.approval = crate::permissions::settings::AgentApprovalSetting::Ask;
        assert!(ask_allow_still_permitted(&settings));
        settings.agents.approval = crate::permissions::settings::AgentApprovalSetting::Deny;
        assert!(!ask_allow_still_permitted(&settings));
    }

    use super::*;

    fn opt(id: &str, kind: &str) -> PermissionOption {
        PermissionOption {
            option_id: id.to_string(),
            name: id.to_string(),
            kind: kind.to_string(),
        }
    }

    #[test]
    fn auto_mode_chooses_allow_once_and_never_allow_always() {
        let with_both = vec![opt("always", "allow_always"), opt("once", "allow_once")];
        assert_eq!(
            evaluate_immediate_permission(ApprovalMode::Auto, &with_both),
            (PermissionOutcome::Allowed, Some("once".to_string()))
        );

        let only_always = vec![opt("always", "allow_always"), opt("rej", "reject_once")];
        assert_eq!(
            evaluate_immediate_permission(ApprovalMode::Auto, &only_always),
            (PermissionOutcome::Cancelled, None)
        );
    }

    #[test]
    fn deny_mode_picks_reject_once_then_reject_always_then_cancelled() {
        let both = vec![opt("rej_a", "reject_always"), opt("rej_o", "reject_once")];
        assert_eq!(
            evaluate_immediate_permission(ApprovalMode::Deny, &both),
            (PermissionOutcome::Denied, Some("rej_o".to_string()))
        );

        let fallback = vec![opt("rej_a", "reject_always"), opt("allow", "allow_once")];
        assert_eq!(
            evaluate_immediate_permission(ApprovalMode::Deny, &fallback),
            (PermissionOutcome::Denied, Some("rej_a".to_string()))
        );

        let none = vec![opt("allow", "allow_once")];
        assert_eq!(
            evaluate_immediate_permission(ApprovalMode::Deny, &none),
            (PermissionOutcome::Cancelled, None)
        );
    }

    #[test]
    fn path_containment_allows_inside_and_denies_escape_and_symlink() {
        let dir = tempfile::tempdir().expect("tempdir");
        let outside = tempfile::tempdir().expect("outside tempdir");
        let inside_file = dir.path().join("hello.txt");
        std::fs::write(&inside_file, "hi").expect("write inside");
        let outside_file = outside.path().join("secret.txt");
        std::fs::write(&outside_file, "secret").expect("write outside");

        assert!(resolve_existing_contained_path(dir.path(), "hello.txt").is_ok());
        assert!(resolve_existing_contained_path(dir.path(), "../nope.txt").is_err());
        assert!(
            resolve_existing_contained_path(dir.path(), &outside_file.to_string_lossy()).is_err()
        );

        let new_inside = resolve_write_contained_path(dir.path(), "sub/new.txt");
        assert!(new_inside.is_ok());
        assert!(
            resolve_write_contained_path(
                dir.path(),
                &outside.path().join("x.txt").to_string_lossy()
            )
            .is_err()
        );

        #[cfg(unix)]
        {
            let link = dir.path().join("escape_link");
            std::os::unix::fs::symlink(&outside_file, &link).expect("symlink");
            assert!(resolve_existing_contained_path(dir.path(), "escape_link").is_err());
            assert!(resolve_write_contained_path(dir.path(), "escape_link").is_err());
        }
    }

    struct ChannelResponder(tokio::sync::mpsc::UnboundedSender<Result<Value, (i64, String)>>);

    impl RpcResponder for ChannelResponder {
        fn send_result(&self, _id: Value, result: Value) {
            let _ = self.0.send(Ok(result));
        }

        fn send_error(&self, _id: Value, code: i64, message: String) {
            let _ = self.0.send(Err((code, message)));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminal_create_denies_working_directory_on_deny_list() {
        let dir = tempfile::tempdir().expect("tempdir");
        let denied = dir.path().join(".ssh");
        std::fs::create_dir_all(denied.join("keys")).expect("create denied dir");
        std::fs::create_dir(dir.path().join("src")).expect("create allowed dir");
        std::os::unix::fs::symlink(&denied, dir.path().join("link")).expect("symlink");

        let mut settings = Settings::default();
        settings.agents.antigravity = true;
        settings.commands.enabled = true;
        settings.files.deny = vec![denied.to_string_lossy().into_owned()];

        let hub = crate::acp::hub::AcpHub::new();
        let (handle, _controls) = hub.register_call("call-term-cwd");
        let bridge = Bridge::new(
            BridgeConfig {
                agent_id: "antigravity".to_string(),
                session_cwd: dir.path().to_path_buf(),
                home_dir: None,
                config_dir: None,
                path_env: std::env::var_os("PATH"),
                settings,
                settings_path: None,
                audit: None,
                bot: "bot-1".to_string(),
                origin: Origin::Chat,
                call_id: "call-term-cwd".to_string(),
                tool_name: "agent_antigravity".to_string(),
            },
            handle,
        );
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let responder: Arc<dyn RpcResponder> = Arc::new(ChannelResponder(tx));

        for cwd in [".ssh", ".ssh/keys", "link"] {
            bridge
                .handle_terminal_create(
                    json!(1),
                    json!({ "command": "ls", "cwd": cwd }),
                    Arc::clone(&responder),
                )
                .await;
            let (code, message) = rx
                .recv()
                .await
                .expect("reply")
                .expect_err("denied cwd must be refused");
            assert_eq!(code, ERR_DENIED);
            assert!(message.contains("denied list"), "{cwd}: {message}");
            assert!(bridge.terminals.lock().expect("terminals").is_empty());
        }

        bridge
            .handle_terminal_create(
                json!(2),
                json!({ "command": "ls", "cwd": "src" }),
                Arc::clone(&responder),
            )
            .await;
        let result = rx
            .recv()
            .await
            .expect("reply")
            .expect("allowed cwd must succeed");
        assert!(result.get("terminalId").and_then(Value::as_str).is_some());
        assert_eq!(bridge.terminals.lock().expect("terminals").len(), 1);
        bridge.shutdown();
    }

    #[tokio::test]
    async fn shutdown_cancels_pending_permissions_and_rejects_new_ones() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut settings = Settings::default();
        settings.agents.antigravity = true;
        settings.agents.approval = crate::permissions::settings::AgentApprovalSetting::Ask;

        let hub = crate::acp::hub::AcpHub::new();
        let (handle, _controls) = hub.register_call("call-perm-shutdown");
        let bridge = Bridge::new(
            BridgeConfig {
                agent_id: "antigravity".to_string(),
                session_cwd: dir.path().to_path_buf(),
                home_dir: None,
                config_dir: None,
                path_env: None,
                settings,
                settings_path: None,
                audit: None,
                bot: "bot-1".to_string(),
                origin: Origin::Chat,
                call_id: "call-perm-shutdown".to_string(),
                tool_name: "agent_antigravity".to_string(),
            },
            handle,
        );
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let responder: Arc<dyn RpcResponder> = Arc::new(ChannelResponder(tx));
        let params = json!({
            "toolCall": { "title": "Run shell", "kind": "execute" },
            "options": [{ "optionId": "allow", "name": "Allow", "kind": "allow_once" }]
        });

        let pending_bridge = Arc::clone(&bridge);
        let pending_responder = Arc::clone(&responder);
        let pending_params = params.clone();
        let task = tokio::spawn(async move {
            pending_bridge
                .handle_request_permission(json!(1), pending_params, pending_responder)
                .await;
        });
        let mut saw_request = false;
        for _ in 0..200 {
            if hub.replay().into_iter().any(|e| {
                e.call_id == "call-perm-shutdown"
                    && matches!(e.event, CallEventPayload::PermissionRequest { .. })
            }) {
                saw_request = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(saw_request, "expected PermissionRequest before shutdown");

        bridge.shutdown();
        let response = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("shutdown must cancel the pending permission")
            .expect("permission reply")
            .expect("cancelled permission result");
        assert_eq!(
            response.pointer("/outcome/outcome").and_then(Value::as_str),
            Some("cancelled")
        );
        tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("handler exits after shutdown")
            .expect("join ok");

        let requests_before = hub
            .replay()
            .into_iter()
            .filter(|e| matches!(e.event, CallEventPayload::PermissionRequest { .. }))
            .count();
        bridge
            .handle_request_permission(json!(2), params, Arc::clone(&responder))
            .await;
        let late = rx.recv().await.expect("late reply").expect("late result");
        assert_eq!(
            late.pointer("/outcome/outcome").and_then(Value::as_str),
            Some("cancelled")
        );
        let requests_after = hub
            .replay()
            .into_iter()
            .filter(|e| matches!(e.event, CallEventPayload::PermissionRequest { .. }))
            .count();
        assert_eq!(
            requests_before, requests_after,
            "closed bridge must not emit a new permission request"
        );
        assert!(
            hub.replay().into_iter().any(|e| matches!(
                e.event,
                CallEventPayload::PermissionResolved {
                    outcome: PermissionOutcome::Cancelled,
                    ..
                }
            )),
            "expected cancelled permission resolution"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminal_create_resolves_bare_commands_for_denial_checks() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        let bin = dir.path().join("bin");
        std::fs::create_dir(&bin).expect("create bin");
        let denied = bin.join("tinybots-denied-helper");
        std::fs::write(&denied, "#!/bin/sh\necho denied\n").expect("write denied helper");
        std::fs::set_permissions(&denied, std::fs::Permissions::from_mode(0o755))
            .expect("chmod denied helper");
        let alias = bin.join("alias-helper");
        std::os::unix::fs::symlink(&denied, &alias).expect("symlink alias");
        let allowed = bin.join("allowed-helper");
        std::fs::write(&allowed, "#!/bin/sh\necho allowed\n").expect("write allowed helper");
        std::fs::set_permissions(&allowed, std::fs::Permissions::from_mode(0o755))
            .expect("chmod allowed helper");

        let mut settings = Settings::default();
        settings.agents.antigravity = true;
        settings.commands.enabled = true;
        settings.commands.deny = vec![denied.to_string_lossy().into_owned()];

        let hub = crate::acp::hub::AcpHub::new();
        let (handle, _controls) = hub.register_call("call-term-resolve");
        let bridge = Bridge::new(
            BridgeConfig {
                agent_id: "antigravity".to_string(),
                session_cwd: dir.path().to_path_buf(),
                home_dir: None,
                config_dir: None,
                path_env: Some(
                    std::env::join_paths([bin.as_os_str()]).expect("join test PATH"),
                ),
                settings,
                settings_path: None,
                audit: None,
                bot: "bot-1".to_string(),
                origin: Origin::Chat,
                call_id: "call-term-resolve".to_string(),
                tool_name: "agent_antigravity".to_string(),
            },
            handle,
        );
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let responder: Arc<dyn RpcResponder> = Arc::new(ChannelResponder(tx));

        for command in ["tinybots-denied-helper", "alias-helper"] {
            bridge
                .handle_terminal_create(json!(1), json!({ "command": command }), Arc::clone(&responder))
                .await;
            let (code, message) = rx
                .recv()
                .await
                .expect("reply")
                .expect_err("denied executable must be refused");
            assert_eq!(code, ERR_DENIED, "{command}: {message}");
            assert!(bridge.terminals.lock().expect("terminals").is_empty());
        }

        // The allowed bare name must be spawned from the same resolved PATH
        // the authorization checks used.
        bridge
            .handle_terminal_create(
                json!(2),
                json!({ "command": "allowed-helper" }),
                Arc::clone(&responder),
            )
            .await;
        let result = rx
            .recv()
            .await
            .expect("reply")
            .expect("allowed bare command must run");
        assert!(result.get("terminalId").and_then(Value::as_str).is_some());
        assert_eq!(bridge.terminals.lock().expect("terminals").len(), 1);
        bridge.shutdown();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminal_create_matches_denied_commands_by_name_not_substring() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        let bin = dir.path().join("bin");
        std::fs::create_dir(&bin).expect("create bin");
        let npm = bin.join("npm");
        std::fs::write(&npm, "#!/bin/sh\necho formatted\n").expect("write npm helper");
        std::fs::set_permissions(&npm, std::fs::Permissions::from_mode(0o755)).expect("chmod");

        let mut settings = Settings::default();
        settings.agents.antigravity = true;
        settings.commands.enabled = true;
        settings.commands.deny = vec!["rm".to_string()];

        let hub = crate::acp::hub::AcpHub::new();
        let (handle, _controls) = hub.register_call("call-term-substring");
        let bridge = Bridge::new(
            BridgeConfig {
                agent_id: "antigravity".to_string(),
                session_cwd: dir.path().to_path_buf(),
                home_dir: None,
                config_dir: None,
                path_env: Some(
                    std::env::join_paths([bin.as_os_str()]).expect("join test PATH"),
                ),
                settings,
                settings_path: None,
                audit: None,
                bot: "bot-1".to_string(),
                origin: Origin::Chat,
                call_id: "call-term-substring".to_string(),
                tool_name: "agent_antigravity".to_string(),
            },
            handle,
        );
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let responder: Arc<dyn RpcResponder> = Arc::new(ChannelResponder(tx));

        bridge
            .handle_terminal_create(
                json!(1),
                json!({ "command": "rm", "args": ["-rf", "nothing"] }),
                Arc::clone(&responder),
            )
            .await;
        let (code, _) = rx
            .recv()
            .await
            .expect("reply")
            .expect_err("denied command must be refused");
        assert_eq!(code, ERR_DENIED);

        bridge
            .handle_terminal_create(
                json!(2),
                json!({ "command": "npm", "args": ["run", "format"] }),
                Arc::clone(&responder),
            )
            .await;
        let result = rx
            .recv()
            .await
            .expect("reply")
            .expect("argument containing a denied name must not reject the command");
        assert!(result.get("terminalId").and_then(Value::as_str).is_some());
        bridge.shutdown();
    }

    #[test]
    fn output_buffer_keeps_newest_tail_at_character_boundary() {
        let mut buf = OutputBuffer::new(8);
        buf.push(b"abcdef");
        assert_eq!(buf.snapshot(), ("abcdef".to_string(), false));
        buf.push(b"ghij");
        assert_eq!(buf.snapshot(), ("cdefghij".to_string(), true));

        let mut utf8 = OutputBuffer::new(5);
        utf8.push("éé".as_bytes());
        assert_eq!(utf8.snapshot(), ("éé".to_string(), false));
        // Excess starts inside the first é, so it advances to the next boundary.
        utf8.push(b"bc");
        assert_eq!(utf8.snapshot(), ("ébc".to_string(), true));

        let mut big = OutputBuffer::new(4);
        big.push("ééé".as_bytes());
        assert_eq!(big.snapshot(), ("éé".to_string(), true));
    }

    #[test]
    fn slice_lines_supports_one_based_line_and_limit() {
        let text = "a\nb\nc\nd\ne";
        assert_eq!(slice_lines(text, None, None), text);
        assert_eq!(slice_lines(text, Some(2), Some(2)), "b\nc");
        assert_eq!(slice_lines(text, Some(4), None), "d\ne");
        assert_eq!(slice_lines(text, Some(10), Some(2)), "");
    }
}
