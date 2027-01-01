//! ACP (Agent Client Protocol) v1 stdio client and per-call supervisor.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tinybots_protocol::{
    AgentRuntime, AgentUsageId, CallActivityState, CallControlAction, CallEventPayload, Origin,
    PermissionDecision, SteerOutcome,
};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio::time::Instant;

use crate::acp::bridge::{Bridge, BridgeConfig, RpcResponder};
use crate::acp::hub::{AcpHub, CallHandle};
use crate::acp::normalize::{DeltaCoalescer, Normalizer, sanitize_text};
use crate::audit::AuditLog;
use crate::executor::CancelToken;
use crate::permissions::settings::Settings;

const INIT_TIMEOUT: Duration = Duration::from_secs(15);
const SESSION_NEW_TIMEOUT: Duration = Duration::from_secs(30);
const CANCEL_GRACE_TIMEOUT: Duration = Duration::from_secs(3);
const SESSION_CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
const PROCESS_TERM_GRACE: Duration = Duration::from_secs(2);
/// Error given to requests that can no longer be answered.
const AGENT_STDOUT_CLOSED: &str = "agent process closed stdout";
const DELTA_FLUSH_INTERVAL: Duration = Duration::from_millis(150);
const STDIN_CLOSE_TIMEOUT: Duration = Duration::from_millis(250);
const MAX_STDERR_TAIL_BYTES: usize = 8 * 1024;
const MAX_ERROR_MESSAGE_CHARS: usize = 512;

/// Launch parameters for spawning an ACP agent subprocess over stdio.
#[derive(Debug, Clone)]
pub struct AcpLaunch {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env_path: Option<OsString>,
}

/// Configuration for a single ACP-backed agent call.
pub struct AcpCallConfig {
    pub call_id: String,
    pub agent_id: String,
    pub session_cwd: PathBuf,
    pub task: String,
    pub timeout: Duration,
    pub settings_path: Option<PathBuf>,
    pub initial_settings: Settings,
    pub audit: Option<Arc<AuditLog>>,
    pub bot: String,
    pub origin: Origin,
    pub tool_name: String,
}

/// Categorized error produced by an ACP call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcpErrorKind {
    Spawn,
    Initialize,
    SessionNew,
    AuthRequired,
    Prompt,
    ProcessExited,
    Timeout,
    Cancelled,
}

impl AcpErrorKind {
    /// Returns `true` when the failure occurred before `session/prompt` began.
    pub fn is_startup_failure(self) -> bool {
        matches!(self, Self::Spawn | Self::Initialize | Self::SessionNew)
    }
}

/// Result returned when an ACP call finishes, fails, times out, or is cancelled.
#[derive(Debug, Clone)]
pub struct AcpOutcome {
    pub stop_reason: Option<String>,
    pub final_answer: String,
    pub used_tokens: Option<u64>,
    pub error: Option<(AcpErrorKind, String)>,
    pub started: bool,
}

#[derive(Debug, Clone)]
struct RpcError {
    code: i64,
    message: String,
}

type PendingMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, RpcError>>>>>;

#[derive(Clone)]
pub(crate) struct JsonRpcWriter {
    stdin: Arc<tokio::sync::Mutex<Option<ChildStdin>>>,
}

impl JsonRpcWriter {
    fn new(stdin: ChildStdin) -> Self {
        Self {
            stdin: Arc::new(tokio::sync::Mutex::new(Some(stdin))),
        }
    }

    async fn send_value(&self, value: Value) -> Result<(), String> {
        let mut line =
            serde_json::to_string(&value).map_err(|err| format!("serialize error: {err}"))?;
        line.push('\n');

        let mut guard = self.stdin.lock().await;
        let Some(stdin) = guard.as_mut() else {
            return Err("agent stdin closed".to_string());
        };
        stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|err| format!("stdin write error: {err}"))?;
        stdin
            .flush()
            .await
            .map_err(|err| format!("stdin flush error: {err}"))?;
        Ok(())
    }

    async fn close(&self) {
        // A detached response writer may be blocked in write_all() on a full
        // pipe while holding this lock. Never let closing stdin delay killing
        // the process and finishing the call.
        if let Ok(mut guard) = tokio::time::timeout(STDIN_CLOSE_TIMEOUT, self.stdin.lock()).await {
            drop(guard.take());
        }
    }
}

struct WriterResponder {
    writer: JsonRpcWriter,
}

impl RpcResponder for WriterResponder {
    fn send_result(&self, id: Value, result: Value) {
        let writer = self.writer.clone();
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        });
        tokio::spawn(async move {
            let _ = writer.send_value(frame).await;
        });
    }

    fn send_error(&self, id: Value, code: i64, message: String) {
        let writer = self.writer.clone();
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": code,
                "message": message,
            },
        });
        tokio::spawn(async move {
            let _ = writer.send_value(frame).await;
        });
    }
}

enum SupervisorEvent {
    Update(Value),
    Closed,
}

struct ChildGuard {
    pid: Option<u32>,
    disarmed: AtomicBool,
}

impl ChildGuard {
    fn new(pid: Option<u32>) -> Self {
        Self {
            pid,
            disarmed: AtomicBool::new(false),
        }
    }

    fn disarm(&self) {
        self.disarmed.store(true, Ordering::Release);
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if self.disarmed.load(Ordering::Acquire) {
            return;
        }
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

/// Terminates the ACP child and its descendants on Windows. Drop/abort paths
/// cannot await async teardown, so this synchronous kill is the last resort.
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
        let _ = libc::kill(-pgid, signal);
    }
}

struct RpcClient {
    writer: JsonRpcWriter,
    pending: PendingMap,
    next_id: Arc<AtomicU64>,
}

impl Clone for RpcClient {
    fn clone(&self) -> Self {
        Self {
            writer: self.writer.clone(),
            pending: Arc::clone(&self.pending),
            next_id: Arc::clone(&self.next_id),
        }
    }
}

impl RpcClient {
    fn new(writer: JsonRpcWriter, pending: PendingMap) -> Self {
        Self {
            writer,
            pending,
            next_id: Arc::new(AtomicU64::new(1)),
        }
    }

    async fn send_request(
        &self,
        method: &str,
        params: Value,
    ) -> Result<(u64, oneshot::Receiver<Result<Value, RpcError>>), RpcError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut map = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            map.insert(id, tx);
        }
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        if let Err(msg) = self.writer.send_value(frame).await {
            let mut map = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(&id);
            return Err(RpcError {
                code: -32000,
                message: msg,
            });
        }
        Ok((id, rx))
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        let (_id, rx) = self.send_request(method, params).await?;
        rx.await.unwrap_or_else(|_| {
            Err(RpcError {
                code: -32000,
                message: AGENT_STDOUT_CLOSED.to_string(),
            })
        })
    }

    async fn notify(&self, method: &str, params: Value) {
        let frame = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        let _ = self.writer.send_value(frame).await;
    }
}

struct Transport {
    rpc: RpcClient,
    child: Child,
    guard: ChildGuard,
    events_rx: mpsc::UnboundedReceiver<SupervisorEvent>,
    stdout_task: JoinHandle<()>,
    stderr_task: JoinHandle<()>,
    stderr_tail: Arc<Mutex<String>>,
}

impl Transport {
    fn spawn(launch: &AcpLaunch, bridge: Arc<Bridge>) -> Result<Self, String> {
        let mut cmd = Command::new(&launch.program);
        cmd.args(&launch.args)
            .current_dir(&launch.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        cmd.kill_on_drop(true);

        if let Some(env_path) = &launch.env_path {
            cmd.env("PATH", env_path);
        }

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.as_std_mut().process_group(0);
        }

        let mut child = cmd
            .spawn()
            .map_err(|err| format!("failed to spawn {}: {err}", launch.program.display()))?;
        let pid = child.id();
        let guard = ChildGuard::new(pid);

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "failed to open agent stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "failed to open agent stdout".to_string())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "failed to open agent stderr".to_string())?;

        let writer = JsonRpcWriter::new(stdin);
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let rpc = RpcClient::new(writer.clone(), Arc::clone(&pending));
        let (events_tx, events_rx) = mpsc::unbounded_channel();

        let responder: Arc<dyn RpcResponder> = Arc::new(WriterResponder {
            writer: writer.clone(),
        });
        let pending_reader = Arc::clone(&pending);
        let stdout_task = tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.trim().is_empty() {
                    continue;
                }
                let Ok(value) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                let Some(obj) = value.as_object() else {
                    continue;
                };

                let has_id = obj.contains_key("id");
                let has_method = obj.contains_key("method");
                let has_result_or_error = obj.contains_key("result") || obj.contains_key("error");

                if has_id && has_result_or_error {
                    if let Some(id) = obj.get("id").and_then(Value::as_u64) {
                        let tx = {
                            let mut map = pending_reader.lock().unwrap_or_else(|e| e.into_inner());
                            map.remove(&id)
                        };
                        if let Some(tx) = tx {
                            let reply = if let Some(err_val) = obj.get("error") {
                                let code = err_val
                                    .get("code")
                                    .and_then(Value::as_i64)
                                    .unwrap_or(-32000);
                                let message = err_val
                                    .get("message")
                                    .and_then(Value::as_str)
                                    .unwrap_or("agent error")
                                    .to_string();
                                Err(RpcError { code, message })
                            } else {
                                Ok(obj.get("result").cloned().unwrap_or(Value::Null))
                            };
                            let _ = tx.send(reply);
                        }
                    }
                    continue;
                }

                if has_method && has_id {
                    let method = obj
                        .get("method")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let id = obj.get("id").cloned().unwrap_or(Value::Null);
                    let params = obj.get("params").cloned().unwrap_or(Value::Null);
                    bridge.dispatch(id, method, params, Arc::clone(&responder));
                    continue;
                }

                if has_method {
                    if obj.get("method").and_then(Value::as_str) == Some("session/update") {
                        let params = obj.get("params").cloned().unwrap_or(Value::Null);
                        let _ = events_tx.send(SupervisorEvent::Update(params));
                    }
                }
            }

            fail_all_pending(&pending_reader, AGENT_STDOUT_CLOSED);
            let _ = events_tx.send(SupervisorEvent::Closed);
        });

        let stderr_tail = Arc::new(Mutex::new(String::new()));
        let stderr_tail_reader = Arc::clone(&stderr_tail);
        let stderr_task = tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let mut tail = stderr_tail_reader.lock().unwrap_or_else(|e| e.into_inner());
                if !tail.is_empty() {
                    tail.push('\n');
                }
                tail.push_str(&line);
                if tail.len() > MAX_STDERR_TAIL_BYTES {
                    let drop_from = tail.len() - MAX_STDERR_TAIL_BYTES;
                    let mut idx = drop_from;
                    while idx < tail.len() && !tail.is_char_boundary(idx) {
                        idx += 1;
                    }
                    tail.drain(..idx);
                }
            }
        });

        Ok(Self {
            rpc,
            child,
            guard,
            events_rx,
            stdout_task,
            stderr_task,
            stderr_tail,
        })
    }

    fn stderr_summary(&self) -> String {
        let tail = self.stderr_tail.lock().unwrap_or_else(|e| e.into_inner());
        let trimmed = tail.trim();
        if trimmed.is_empty() {
            String::new()
        } else {
            truncate_chars(trimmed, MAX_ERROR_MESSAGE_CHARS)
        }
    }

    async fn teardown(
        mut self,
        bridge: &Bridge,
        handle: &CallHandle,
        session_id: Option<&str>,
        send_close: bool,
    ) {
        bridge.shutdown();

        if send_close && let Some(sid) = session_id {
            let _ = tokio::time::timeout(
                SESSION_CLOSE_TIMEOUT,
                self.rpc
                    .request("session/close", json!({ "sessionId": sid })),
            )
            .await;
        }

        self.rpc.writer.close().await;

        let group_pid = self.child.id();
        let already_exited = matches!(self.child.try_wait(), Ok(Some(_)));
        if !already_exited {
            #[cfg(unix)]
            if let Some(pid) = group_pid {
                send_unix_group_signal(pid, libc::SIGTERM);
            }
            #[cfg(not(unix))]
            {
                let _ = self.child.start_kill();
            }

            let exited = tokio::time::timeout(PROCESS_TERM_GRACE, self.child.wait()).await;
            if exited.is_err() {
                #[cfg(unix)]
                if let Some(pid) = group_pid {
                    send_unix_group_signal(pid, libc::SIGKILL);
                }
                let _ = self.child.kill().await;
                let _ = tokio::time::timeout(Duration::from_millis(500), self.child.wait()).await;
            }
        }

        // Even when the direct child already exited (or exited on SIGTERM), the
        // agent may have left descendants in its process group. Kill the whole
        // group before disarming the last-resort drop guard.
        if let Some(pid) = group_pid {
            #[cfg(unix)]
            send_unix_group_signal(pid, libc::SIGKILL);
            #[cfg(windows)]
            kill_windows_process_tree(pid);
            #[cfg(all(not(unix), not(windows)))]
            let _ = pid;
        }

        self.guard.disarm();
        self.stdout_task.abort();
        self.stderr_task.abort();
        handle.finish();
    }
}

fn fail_all_pending(pending: &PendingMap, message: &str) {
    let drained: Vec<(u64, oneshot::Sender<Result<Value, RpcError>>)> = {
        let mut map = pending.lock().unwrap_or_else(|e| e.into_inner());
        map.drain().collect()
    };
    for (_, tx) in drained {
        let _ = tx.send(Err(RpcError {
            code: -32000,
            message: message.to_string(),
        }));
    }
}

fn is_auth_error_message(message: &str) -> bool {
    let lower = message.to_lowercase();
    lower.contains("auth")
        || lower.contains("login")
        || lower.contains("authenticat")
        || lower.contains("sign in")
}

fn map_agent_id(agent_id: &str) -> Option<AgentUsageId> {
    match agent_id {
        "antigravity" => Some(AgentUsageId::Antigravity),
        "claude" => Some(AgentUsageId::Claude),
        "opencode" => Some(AgentUsageId::Opencode),
        "pi" => Some(AgentUsageId::Pi),
        "codex" => Some(AgentUsageId::Codex),
        "grok" => Some(AgentUsageId::Grok),
        _ => None,
    }
}

fn steering_supported(init_result: &Value) -> bool {
    let top_level = init_result
        .get("_meta")
        .and_then(|m| m.get("steering"))
        .and_then(|s| s.get("supported"))
        .and_then(Value::as_bool);
    if top_level == Some(true) {
        return true;
    }
    init_result
        .get("agentCapabilities")
        .and_then(|c| c.get("_meta"))
        .and_then(|m| m.get("steering"))
        .and_then(|s| s.get("supported"))
        .and_then(Value::as_bool)
        == Some(true)
}

fn close_supported(init_result: &Value) -> bool {
    let caps = init_result.get("agentCapabilities");
    let has_close = caps
        .and_then(|c| c.get("sessionCapabilities"))
        .and_then(|sc| sc.get("close"))
        .is_some_and(|v| !v.is_null() && v.as_bool() != Some(false));
    if has_close {
        return true;
    }
    caps.and_then(|c| c.get("loadSession"))
        .and_then(Value::as_bool)
        == Some(true)
}

/// Sanitizes optional agent metadata for `Started`: protocol fields must be
/// non-empty and bounded, so empty/whitespace values are omitted.
fn bounded_agent_metadata(value: Option<&str>, max_chars: usize) -> Option<String> {
    let value = sanitize_text(value?.trim(), max_chars);
    if value.is_empty() { None } else { Some(value) }
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    match input.char_indices().nth(max_chars) {
        Some((idx, _)) => input[..idx].to_string(),
        None => input.to_string(),
    }
}

fn flush_coalescer(coalescer: &mut DeltaCoalescer, handle: &CallHandle) {
    for event in coalescer.flush() {
        handle.emit(event);
    }
}

/// Stops a prompt write that may be blocked on a full stdin pipe.
async fn abort_prompt_send(task: &mut Option<JoinHandle<()>>) {
    if let Some(task) = task.take() {
        task.abort();
        let _ = task.await;
    }
}

/// Best-effort `session/cancel` notification: a stalled agent must not block
/// cancellation or timeout handling on stdin writes.
async fn notify_session_cancel(rpc: &RpcClient, session_id: &str) {
    let _ = tokio::time::timeout(
        Duration::from_millis(500),
        rpc.notify("session/cancel", json!({ "sessionId": session_id })),
    )
    .await;
}

fn handle_steer_control(
    rpc: RpcClient,
    handle: CallHandle,
    session_id: String,
    can_steer: bool,
    prompt_active: bool,
    steer_id: String,
    text: String,
) {
    if !prompt_active {
        handle.emit(CallEventPayload::SteerResolved {
            steer_id,
            ok: false,
            outcome: SteerOutcome::Ended,
            message: Some("turn already ended".to_string()),
        });
        return;
    }
    if !can_steer {
        handle.emit(CallEventPayload::SteerResolved {
            steer_id,
            ok: false,
            outcome: SteerOutcome::Unsupported,
            message: Some("agent does not support steering".to_string()),
        });
        return;
    }

    tokio::spawn(async move {
        let params = json!({
            "sessionId": session_id,
            "prompt": [{ "type": "text", "text": text }],
            "_meta": {
                "steering": {
                    "idleBehavior": "promptRequired"
                }
            }
        });
        match rpc.request("_session/steering", params).await {
            Ok(result) => {
                let raw_outcome = result
                    .get("outcome")
                    .and_then(Value::as_str)
                    .unwrap_or("injected");
                let (ok, outcome) = match raw_outcome {
                    "injected" | "startedNewTurn" => (true, SteerOutcome::Injected),
                    "denied" => (false, SteerOutcome::Denied),
                    "ended" => (false, SteerOutcome::Ended),
                    "promptRequired" | "unsupported" => (false, SteerOutcome::Unsupported),
                    _ => (true, SteerOutcome::Injected),
                };
                handle.emit(CallEventPayload::SteerResolved {
                    steer_id,
                    ok,
                    outcome,
                    message: None,
                });
            }
            Err(err) => {
                handle.emit(CallEventPayload::SteerResolved {
                    steer_id,
                    ok: false,
                    outcome: SteerOutcome::Unsupported,
                    message: Some(truncate_chars(&err.message, MAX_ERROR_MESSAGE_CHARS)),
                });
            }
        }
    });
}

fn format_error_with_stderr(message: String, stderr_tail: &str) -> String {
    if stderr_tail.is_empty() {
        truncate_chars(&message, MAX_ERROR_MESSAGE_CHARS)
    } else {
        truncate_chars(
            &format!("{message}: {stderr_tail}"),
            MAX_ERROR_MESSAGE_CHARS,
        )
    }
}

/// Runs a single ACP v1 stdio agent call to completion, failure, timeout, or cancellation.
/// Kills any bridge terminals when the supervisor future is dropped or aborted.
/// The reader task holds its own `Arc<Bridge>`, so cleanup must live in a guard
/// owned by this future rather than only in the normal teardown path.
struct TerminalKillGuard {
    bridge: Arc<Bridge>,
    handle: crate::acp::hub::CallHandle,
}

impl Drop for TerminalKillGuard {
    fn drop(&mut self) {
        self.bridge.shutdown();
        // The cancellation reaper aborts this future after 100 ms, which can be
        // before the graceful teardown emits a terminal status. Finalize the
        // activity card and close the hub call here so it never stays
        // "Cancelling…" or blocks hub ring pruning.
        if !self.handle.is_finished() {
            self.handle.emit(CallEventPayload::Status {
                state: CallActivityState::Cancelled,
                stop_reason: None,
                message: Some("agent call was stopped".to_string()),
            });
            self.handle.finish();
        }
    }
}

pub async fn run_acp_call(
    hub: Arc<AcpHub>,
    launch: AcpLaunch,
    cfg: AcpCallConfig,
    cancel: CancelToken,
) -> AcpOutcome {
    let (handle, mut controls_rx) = hub.register_call(&cfg.call_id);
    let Some(agent_usage_id) = map_agent_id(&cfg.agent_id) else {
        handle.finish();
        return AcpOutcome {
            stop_reason: None,
            final_answer: String::new(),
            used_tokens: None,
            error: Some((
                AcpErrorKind::Initialize,
                format!("unknown agent id: {}", cfg.agent_id),
            )),
            started: false,
        };
    };

    let bridge = Bridge::new(
        BridgeConfig {
            agent_id: cfg.agent_id.clone(),
            session_cwd: cfg.session_cwd.clone(),
            home_dir: crate::permissions::engine::default_home_dir(),
            config_dir: cfg
                .settings_path
                .as_ref()
                .and_then(|path| path.parent().map(std::path::Path::to_path_buf)),
            path_env: launch.env_path.clone(),
            settings: cfg.initial_settings.clone(),
            settings_path: cfg.settings_path.clone(),
            audit: cfg.audit.clone(),
            bot: cfg.bot.clone(),
            origin: cfg.origin,
            call_id: cfg.call_id.clone(),
            tool_name: cfg.tool_name.clone(),
        },
        handle.clone(),
    );
    let _terminal_guard = TerminalKillGuard { bridge: Arc::clone(&bridge), handle: handle.clone() };

    let mut transport = match Transport::spawn(&launch, Arc::clone(&bridge)) {
        Ok(t) => t,
        Err(msg) => {
            handle.finish();
            return AcpOutcome {
                stop_reason: None,
                final_answer: String::new(),
                used_tokens: None,
                error: Some((AcpErrorKind::Spawn, msg)),
                started: false,
            };
        }
    };

    // 1. initialize
    let init_params = json!({
        "protocolVersion": 1,
        "clientCapabilities": {
            "fs": {
                "readTextFile": true,
                "writeTextFile": true,
            },
            "terminal": true,
        },
        "clientInfo": {
            "name": "tinybots-node",
            "version": env!("CARGO_PKG_VERSION"),
        },
    });
    let init_result = tokio::select! {
        res = tokio::time::timeout(INIT_TIMEOUT, transport.rpc.request("initialize", init_params)) => {
            match res {
                Ok(Ok(val)) => val,
                Ok(Err(err)) => {
                    let kind = if is_auth_error_message(&err.message) {
                        AcpErrorKind::AuthRequired
                    } else {
                        AcpErrorKind::Initialize
                    };
                    let msg = format_error_with_stderr(err.message, &transport.stderr_summary());
                    transport.teardown(&bridge, &handle, None, false).await;
                    return AcpOutcome {
                        stop_reason: None,
                        final_answer: String::new(),
                        used_tokens: None,
                        error: Some((kind, msg)),
                        started: false,
                    };
                }
                Err(_) => {
                    let msg = format_error_with_stderr(
                        "initialize timed out".to_string(),
                        &transport.stderr_summary(),
                    );
                    transport.teardown(&bridge, &handle, None, false).await;
                    return AcpOutcome {
                        stop_reason: None,
                        final_answer: String::new(),
                        used_tokens: None,
                        error: Some((AcpErrorKind::Initialize, msg)),
                        started: false,
                    };
                }
            }
        }
        _ = cancel.cancelled() => {
            transport.teardown(&bridge, &handle, None, false).await;
            return AcpOutcome {
                stop_reason: None,
                final_answer: String::new(),
                used_tokens: None,
                error: Some((AcpErrorKind::Cancelled, "cancelled".to_string())),
                started: false,
            };
        }
    };

    let protocol_version = init_result
        .get("protocolVersion")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .filter(|v| *v > 0);
    let agent_name = bounded_agent_metadata(
        init_result
            .get("agentInfo")
            .and_then(|info| info.get("name"))
            .and_then(Value::as_str),
        128,
    );
    let agent_version = bounded_agent_metadata(
        init_result
            .get("agentInfo")
            .and_then(|info| info.get("version"))
            .and_then(Value::as_str),
        64,
    );
    let can_steer = steering_supported(&init_result);
    let can_close = close_supported(&init_result);

    // 2. session/new
    let session_new_params = json!({
        "cwd": cfg.session_cwd.to_string_lossy(),
        "mcpServers": [],
    });
    let session_result = tokio::select! {
        res = tokio::time::timeout(
            SESSION_NEW_TIMEOUT,
            transport.rpc.request("session/new", session_new_params),
        ) => {
            match res {
                Ok(Ok(val)) => val,
                Ok(Err(err)) => {
                    let kind = if is_auth_error_message(&err.message) {
                        AcpErrorKind::AuthRequired
                    } else {
                        AcpErrorKind::SessionNew
                    };
                    let msg = format_error_with_stderr(err.message, &transport.stderr_summary());
                    transport.teardown(&bridge, &handle, None, false).await;
                    return AcpOutcome {
                        stop_reason: None,
                        final_answer: String::new(),
                        used_tokens: None,
                        error: Some((kind, msg)),
                        started: false,
                    };
                }
                Err(_) => {
                    let msg = format_error_with_stderr(
                        "session/new timed out".to_string(),
                        &transport.stderr_summary(),
                    );
                    transport.teardown(&bridge, &handle, None, false).await;
                    return AcpOutcome {
                        stop_reason: None,
                        final_answer: String::new(),
                        used_tokens: None,
                        error: Some((AcpErrorKind::SessionNew, msg)),
                        started: false,
                    };
                }
            }
        }
        _ = cancel.cancelled() => {
            transport.teardown(&bridge, &handle, None, false).await;
            return AcpOutcome {
                stop_reason: None,
                final_answer: String::new(),
                used_tokens: None,
                error: Some((AcpErrorKind::Cancelled, "cancelled".to_string())),
                started: false,
            };
        }
    };

    let Some(session_id) = session_result
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
    else {
        transport.teardown(&bridge, &handle, None, false).await;
        return AcpOutcome {
            stop_reason: None,
            final_answer: String::new(),
            used_tokens: None,
            error: Some((
                AcpErrorKind::SessionNew,
                "session/new response missing sessionId".to_string(),
            )),
            started: false,
        };
    };

    // 3. Emit Started + Running
    handle.emit(CallEventPayload::Started {
        runtime: AgentRuntime::Acp,
        agent: agent_usage_id,
        can_steer,
        can_permission: true,
        protocol_version,
        agent_name,
        agent_version,
    });
    handle.emit(CallEventPayload::Status {
        state: CallActivityState::Running,
        stop_reason: None,
        message: None,
    });

    // 4. Send session/prompt under supervision. A large prompt can block on a
    // full stdin pipe if the agent stops reading, so the write itself must be
    // covered by the timeout and by the cancel/control path.
    let prompt_params = json!({
        "sessionId": session_id,
        "prompt": [{ "type": "text", "text": cfg.task }],
    });
    let prompt_deadline = Instant::now() + cfg.timeout;
    let (prompt_send_tx, mut prompt_send_rx) =
        oneshot::channel::<Result<(u64, oneshot::Receiver<Result<Value, RpcError>>), RpcError>>();
    let prompt_rpc = transport.rpc.clone();
    let mut prompt_send_task = Some(tokio::spawn(async move {
        let result = prompt_rpc.send_request("session/prompt", prompt_params).await;
        let _ = prompt_send_tx.send(result);
    }));
    let mut prompt_send_in_flight = true;
    let mut prompt_started = false;
    let (prompt_done_tx, mut prompt_done_rx) = oneshot::channel();
    let mut prompt_done_tx = Some(prompt_done_tx);
    let mut prompt_task: Option<JoinHandle<()>> = None;

    let mut normalizer = Normalizer::new();
    let mut coalescer = DeltaCoalescer::new();
    let mut flush_deadline: Option<Instant> = None;
    let mut cancelling = false;
    let mut cancel_reason: Option<String> = None;
    let mut cancel_deadline: Option<Instant> = None;
    let mut controls_open = true;
    let mut events_open = true;

    let outcome = loop {
        tokio::select! {
            res = &mut prompt_send_rx, if prompt_send_in_flight => {
                prompt_send_in_flight = false;
                prompt_send_task = None;
                match res {
                    Ok(Ok((_id, prompt_rx))) => {
                        prompt_started = true;
                        if !events_open {
                            // stdout closed before this request entered the pending map;
                            // fail it now so the prompt phase cannot wait for the timeout.
                            fail_all_pending(&transport.rpc.pending, AGENT_STDOUT_CLOSED);
                        }
                        let remaining = prompt_deadline.saturating_duration_since(Instant::now());
                        let tx = prompt_done_tx.take();
                        prompt_task = Some(tokio::spawn(async move {
                            let res = tokio::time::timeout(remaining, prompt_rx).await;
                            if let Some(tx) = tx {
                                let _ = tx.send(res);
                            }
                        }));
                    }
                    Ok(Err(err)) => {
                        flush_coalescer(&mut coalescer, &handle);
                        let msg = format_error_with_stderr(err.message, &transport.stderr_summary());
                        handle.emit(CallEventPayload::Status {
                            state: CallActivityState::Failed,
                            stop_reason: None,
                            message: Some(msg.clone()),
                        });
                        break (false, AcpOutcome {
                            stop_reason: None,
                            final_answer: normalizer.take_final_answer(),
                            used_tokens: normalizer.used_tokens(),
                            error: Some((AcpErrorKind::Prompt, msg)),
                            started: true,
                        });
                    }
                    Err(_) => {
                        flush_coalescer(&mut coalescer, &handle);
                        let msg = "prompt send task stopped".to_string();
                        handle.emit(CallEventPayload::Status {
                            state: CallActivityState::Failed,
                            stop_reason: None,
                            message: Some(msg.clone()),
                        });
                        break (false, AcpOutcome {
                            stop_reason: None,
                            final_answer: normalizer.take_final_answer(),
                            used_tokens: normalizer.used_tokens(),
                            error: Some((AcpErrorKind::Prompt, msg)),
                            started: true,
                        });
                    }
                }
            }
            res = &mut prompt_done_rx, if prompt_started => {
                // Updates and the prompt response are separate frames; apply every
                // update that arrived before (or with) the final response first.
                while let Ok(ev) = transport.events_rx.try_recv() {
                    match ev {
                        SupervisorEvent::Update(params) => {
                            for event in normalizer.handle_update(&params) {
                                for emitted in coalescer.push(event) {
                                    handle.emit(emitted);
                                }
                            }
                        }
                        SupervisorEvent::Closed => {
                            events_open = false;
                        }
                    }
                }
                match res {
                    Ok(Ok(Ok(Ok(result)))) => {
                        flush_coalescer(&mut coalescer, &handle);
                        if cancelling {
                            handle.emit(CallEventPayload::Status {
                                state: CallActivityState::Cancelled,
                                stop_reason: None,
                                message: cancel_reason.clone(),
                            });
                            break (false, AcpOutcome {
                                stop_reason: result.get("stopReason").and_then(Value::as_str).map(ToString::to_string),
                                final_answer: normalizer.take_final_answer(),
                                used_tokens: normalizer.used_tokens(),
                                error: Some((
                                    AcpErrorKind::Cancelled,
                                    cancel_reason.unwrap_or_else(|| "cancelled".to_string()),
                                )),
                                started: true,
                            });
                        }
                        let stop = result
                            .get("stopReason")
                            .and_then(Value::as_str)
                            .unwrap_or("end_turn")
                            .to_string();
                        handle.emit(CallEventPayload::Status {
                            state: CallActivityState::Completed,
                            stop_reason: Some(stop.clone()),
                            message: None,
                        });
                        // An agent that closed stdout cannot answer session/close.
                        break (can_close && events_open, AcpOutcome {
                            stop_reason: Some(stop),
                            final_answer: normalizer.take_final_answer(),
                            used_tokens: normalizer.used_tokens(),
                            error: None,
                            started: true,
                        });
                    }
                    Ok(Ok(Ok(Err(err)))) => {
                        flush_coalescer(&mut coalescer, &handle);
                        if cancelling {
                            handle.emit(CallEventPayload::Status {
                                state: CallActivityState::Cancelled,
                                stop_reason: None,
                                message: cancel_reason.clone(),
                            });
                            break (false, AcpOutcome {
                                stop_reason: None,
                                final_answer: normalizer.take_final_answer(),
                                used_tokens: normalizer.used_tokens(),
                                error: Some((
                                    AcpErrorKind::Cancelled,
                                    cancel_reason.unwrap_or_else(|| "cancelled".to_string()),
                                )),
                                started: true,
                            });
                        }
                        let closed = err.message.contains("closed stdout") || err.message.contains("exited");
                        let message = if err.message == AGENT_STDOUT_CLOSED {
                            "agent process exited".to_string()
                        } else {
                            err.message
                        };
                        let msg = format_error_with_stderr(message, &transport.stderr_summary());
                        handle.emit(CallEventPayload::Status {
                            state: CallActivityState::Failed,
                            stop_reason: None,
                            message: Some(msg.clone()),
                        });
                        break (false, AcpOutcome {
                            stop_reason: None,
                            final_answer: normalizer.take_final_answer(),
                            used_tokens: normalizer.used_tokens(),
                            error: Some((if closed { AcpErrorKind::ProcessExited } else { AcpErrorKind::Prompt }, msg)),
                            started: true,
                        });
                    }
                    Ok(Ok(Err(_))) => {
                        flush_coalescer(&mut coalescer, &handle);
                        if cancelling {
                            handle.emit(CallEventPayload::Status {
                                state: CallActivityState::Cancelled,
                                stop_reason: None,
                                message: cancel_reason.clone(),
                            });
                            break (false, AcpOutcome {
                                stop_reason: None,
                                final_answer: normalizer.take_final_answer(),
                                used_tokens: normalizer.used_tokens(),
                                error: Some((
                                    AcpErrorKind::Cancelled,
                                    cancel_reason.unwrap_or_else(|| "cancelled".to_string()),
                                )),
                                started: true,
                            });
                        }
                        let msg = format_error_with_stderr(
                            "agent process exited".to_string(),
                            &transport.stderr_summary(),
                        );
                        handle.emit(CallEventPayload::Status {
                            state: CallActivityState::Failed,
                            stop_reason: None,
                            message: Some(msg.clone()),
                        });
                        break (false, AcpOutcome {
                            stop_reason: None,
                            final_answer: normalizer.take_final_answer(),
                            used_tokens: normalizer.used_tokens(),
                            error: Some((AcpErrorKind::ProcessExited, msg)),
                            started: true,
                        });
                    }
                    Ok(Err(_timeout)) => {
                        flush_coalescer(&mut coalescer, &handle);
                        bridge.cancel_pending_permissions();
                        notify_session_cancel(&transport.rpc, &session_id).await;
                        let msg = "timed out".to_string();
                        handle.emit(CallEventPayload::Status {
                            state: CallActivityState::Failed,
                            stop_reason: None,
                            message: Some(msg.clone()),
                        });
                        break (false, AcpOutcome {
                            stop_reason: None,
                            final_answer: normalizer.take_final_answer(),
                            used_tokens: normalizer.used_tokens(),
                            error: Some((AcpErrorKind::Timeout, msg)),
                            started: true,
                        });
                    }
                    Err(_) => {
                        flush_coalescer(&mut coalescer, &handle);
                        let msg = "prompt task aborted".to_string();
                        handle.emit(CallActivityState::Failed.into_status(Some(msg.clone())));
                        break (false, AcpOutcome {
                            stop_reason: None,
                            final_answer: normalizer.take_final_answer(),
                            used_tokens: normalizer.used_tokens(),
                            error: Some((AcpErrorKind::ProcessExited, msg)),
                            started: true,
                        });
                    }
                }
            }
            ev = transport.events_rx.recv(), if events_open => {
                match ev {
                    Some(SupervisorEvent::Update(params)) => {
                        for event in normalizer.handle_update(&params) {
                            for emitted in coalescer.push(event) {
                                handle.emit(emitted);
                            }
                        }
                        if coalescer.has_pending() {
                            // Periodic flush: keep the first deadline so continuous
                            // small chunks still reach the card every 150 ms.
                            if flush_deadline.is_none() {
                                flush_deadline = Some(Instant::now() + DELTA_FLUSH_INTERVAL);
                            }
                        } else {
                            flush_deadline = None;
                        }
                    }
                    Some(SupervisorEvent::Closed) | None => {
                        // The prompt result travels through its own channel, so this
                        // close can be seen before a result the agent sent just ahead
                        // of exiting. Keep looping: the prompt branch decides the
                        // outcome. Failing what is still pending (never a request that
                        // was already answered) also covers a prompt registered after
                        // the reader stopped, so the call cannot hang until timeout.
                        events_open = false;
                        fail_all_pending(&transport.rpc.pending, AGENT_STDOUT_CLOSED);
                    }
                }
            }
            _ = cancel.cancelled(), if !cancelling => {
                cancelling = true;
                cancel_reason = Some("cancelled".to_string());
                cancel_deadline = Some(Instant::now() + CANCEL_GRACE_TIMEOUT);
                flush_coalescer(&mut coalescer, &handle);
                handle.emit(CallEventPayload::Status {
                    state: CallActivityState::Cancelling,
                    stop_reason: None,
                    message: cancel_reason.clone(),
                });
                bridge.cancel_pending_permissions();
                if prompt_send_in_flight {
                    abort_prompt_send(&mut prompt_send_task).await;
                    prompt_send_in_flight = false;
                }
                notify_session_cancel(&transport.rpc, &session_id).await;
            }
            ctrl = controls_rx.recv(), if controls_open => {
                match ctrl {
                    Some(CallControlAction::Cancel { reason }) => {
                        if !cancelling {
                            cancelling = true;
                            cancel_reason = reason.or_else(|| Some("cancelled".to_string()));
                            cancel_deadline = Some(Instant::now() + CANCEL_GRACE_TIMEOUT);
                            flush_coalescer(&mut coalescer, &handle);
                            handle.emit(CallEventPayload::Status {
                                state: CallActivityState::Cancelling,
                                stop_reason: None,
                                message: cancel_reason.clone(),
                            });
                            bridge.cancel_pending_permissions();
                            if prompt_send_in_flight {
                                abort_prompt_send(&mut prompt_send_task).await;
                                prompt_send_in_flight = false;
                            }
                            notify_session_cancel(&transport.rpc, &session_id).await;
                        }
                    }
                    Some(CallControlAction::Steer { steer_id, text }) => {
                        handle_steer_control(
                            transport.rpc.clone(),
                            handle.clone(),
                            session_id.clone(),
                            can_steer,
                            !cancelling && prompt_started,
                            steer_id,
                            text,
                        );
                    }
                    Some(CallControlAction::PermissionDecision { approval_id, decision, .. }) => {
                        bridge.on_permission_decision(
                            &approval_id,
                            decision == PermissionDecision::Allow,
                        );
                    }
                    None => {
                        controls_open = false;
                    }
                }
            }
            _ = tokio::time::sleep_until(prompt_deadline), if prompt_send_in_flight => {
                abort_prompt_send(&mut prompt_send_task).await;
                flush_coalescer(&mut coalescer, &handle);
                bridge.cancel_pending_permissions();
                notify_session_cancel(&transport.rpc, &session_id).await;
                let msg = "timed out".to_string();
                handle.emit(CallEventPayload::Status {
                    state: CallActivityState::Failed,
                    stop_reason: None,
                    message: Some(msg.clone()),
                });
                break (false, AcpOutcome {
                    stop_reason: None,
                    final_answer: normalizer.take_final_answer(),
                    used_tokens: normalizer.used_tokens(),
                    error: Some((AcpErrorKind::Timeout, msg)),
                    started: true,
                });
            }
            _ = tokio::time::sleep_until(flush_deadline.unwrap_or_else(Instant::now)), if flush_deadline.is_some() => {
                flush_coalescer(&mut coalescer, &handle);
                flush_deadline = None;
            }
            _ = tokio::time::sleep_until(cancel_deadline.unwrap_or_else(Instant::now)), if cancel_deadline.is_some() => {
                flush_coalescer(&mut coalescer, &handle);
                handle.emit(CallEventPayload::Status {
                    state: CallActivityState::Cancelled,
                    stop_reason: None,
                    message: cancel_reason.clone(),
                });
                break (false, AcpOutcome {
                    stop_reason: None,
                    final_answer: normalizer.take_final_answer(),
                    used_tokens: normalizer.used_tokens(),
                    error: Some((
                        AcpErrorKind::Cancelled,
                        cancel_reason.unwrap_or_else(|| "cancelled".to_string()),
                    )),
                    started: true,
                });
            }
        }
    };

    abort_prompt_send(&mut prompt_send_task).await;
    if let Some(task) = prompt_task.take() {
        task.abort();
    }
    transport
        .teardown(&bridge, &handle, Some(&session_id), outcome.0)
        .await;
    outcome.1
}

trait StatusHelper {
    fn into_status(self, message: Option<String>) -> CallEventPayload;
}

impl StatusHelper for CallActivityState {
    fn into_status(self, message: Option<String>) -> CallEventPayload {
        CallEventPayload::Status {
            state: self,
            stop_reason: None,
            message,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::permissions::settings::{
        AgentApprovalSetting, AgentsSettings, CommandsSettings, FilesSettings,
    };
    use tinybots_protocol::PermissionOutcome;

    static SCRIPT_COUNTER: AtomicU64 = AtomicU64::new(1);

    const FAKE_ACP_PY: &str = r#"
import json
import os
import sys
import threading

mode = "stream"
steering = False
work_dir = os.getcwd()

args = sys.argv[1:]
i = 0
while i < len(args):
    if args[i] == "--mode" and i + 1 < len(args):
        mode = args[i + 1]
        i += 2
    elif args[i] == "--dir" and i + 1 < len(args):
        work_dir = args[i + 1]
        i += 2
    elif args[i] == "--steering":
        steering = True
        i += 1
    else:
        i += 1

write_lock = threading.Lock()
pending_lock = threading.Lock()
pending_responses = {}
cancel_event = threading.Event()
steer_event = threading.Event()
next_client_req = 100

def send(obj):
    line = json.dumps(obj) + "\n"
    with write_lock:
        sys.stdout.write(line)
        sys.stdout.flush()

def notify_update(session_id, update):
    send({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {"sessionId": session_id, "update": update},
    })

def call_client(method, params):
    global next_client_req
    req_id = next_client_req
    next_client_req += 1
    ev = threading.Event()
    holder = {}
    with pending_lock:
        pending_responses[req_id] = (ev, holder)
    send({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
    ev.wait(timeout=10)
    return holder.get("msg", {})

def handle_prompt(req_id, session_id):
    if mode in ("stream", "metadata_overflow", "metadata_empty"):
        notify_update(session_id, {
            "sessionUpdate": "agent_thought_chunk",
            "content": {"type": "text", "text": "thinking step"},
        })
        notify_update(session_id, {
            "sessionUpdate": "agent_message_chunk",
            "messageId": "m1",
            "content": {"type": "text", "text": "Hello "},
        })
        notify_update(session_id, {
            "sessionUpdate": "agent_message_chunk",
            "messageId": "m1",
            "content": {"type": "text", "text": "world"},
        })
        notify_update(session_id, {
            "sessionUpdate": "tool_call",
            "toolCallId": "tc1",
            "title": "Edit main",
            "kind": "edit",
            "status": "pending",
        })
        notify_update(session_id, {
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc1",
            "status": "completed",
            "content": [{"type": "diff", "path": "a.rs", "oldText": "1", "newText": "2"}],
        })
        notify_update(session_id, {
            "sessionUpdate": "plan",
            "entries": [{"content": "Do work", "status": "completed", "priority": "high"}],
        })
        notify_update(session_id, {
            "sessionUpdate": "usage_update",
            "used": 420,
            "size": 100000,
        })
        send({"jsonrpc": "2.0", "id": req_id, "result": {"stopReason": "end_turn"}})
    elif mode == "cancel":
        notify_update(session_id, {
            "sessionUpdate": "agent_message_chunk",
            "messageId": "m1",
            "content": {"type": "text", "text": "working"},
        })
        cancel_event.wait(timeout=10)
        send({"jsonrpc": "2.0", "id": req_id, "result": {"stopReason": "cancelled"}})
    elif mode == "steer_hold":
        notify_update(session_id, {
            "sessionUpdate": "agent_message_chunk",
            "messageId": "m1",
            "content": {"type": "text", "text": "ready"},
        })
        steer_event.wait(timeout=10)
        send({"jsonrpc": "2.0", "id": req_id, "result": {"stopReason": "end_turn"}})
    elif mode == "ask_permission":
        resp = call_client("session/request_permission", {
            "sessionId": session_id,
            "toolCall": {"title": "Run command", "kind": "execute"},
            "options": [
                {"optionId": "opt_always", "name": "Allow always", "kind": "allow_always"},
                {"optionId": "opt_once", "name": "Allow once", "kind": "allow_once"},
                {"optionId": "opt_reject", "name": "Reject once", "kind": "reject_once"},
            ],
        })
        outcome = resp.get("result", {}).get("outcome", {})
        chosen = outcome.get("optionId", outcome.get("outcome", "none"))
        notify_update(session_id, {
            "sessionUpdate": "agent_message_chunk",
            "messageId": "m1",
            "content": {"type": "text", "text": f"chosen:{chosen}"},
        })
        send({"jsonrpc": "2.0", "id": req_id, "result": {"stopReason": "end_turn"}})
    elif mode == "die":
        notify_update(session_id, {
            "sessionUpdate": "agent_message_chunk",
            "messageId": "m1",
            "content": {"type": "text", "text": "partial"},
        })
        import os as _os
        _os._exit(2)
    elif mode == "exit_after_result":
        # One write, then exit: the result and EOF reach the client together.
        frames = [
            {
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {"sessionId": session_id, "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "messageId": "m1",
                    "content": {"type": "text", "text": "all done"},
                }},
            },
            {"jsonrpc": "2.0", "id": req_id, "result": {"stopReason": "end_turn"}},
        ]
        os.write(1, "".join(json.dumps(f) + "\n" for f in frames).encode())
        os._exit(0)
    elif mode == "fs_ops":
        target = os.path.join(work_dir, "written.txt")
        outside = os.path.join(work_dir, "..", "outside.txt")
        w_resp = call_client("fs/write_text_file", {
            "sessionId": session_id,
            "path": target,
            "content": "hello fs",
        })
        write_ok = ("result" in w_resp) and ("error" not in w_resp)
        r_resp = call_client("fs/read_text_file", {
            "sessionId": session_id,
            "path": target,
        })
        read_content = r_resp.get("result", {}).get("content", "")
        o_resp = call_client("fs/read_text_file", {
            "sessionId": session_id,
            "path": outside,
        })
        outside_err = "error" in o_resp
        notify_update(session_id, {
            "sessionUpdate": "agent_message_chunk",
            "messageId": "m1",
            "content": {
                "type": "text",
                "text": f"write_ok={write_ok};read={read_content};outside_err={outside_err}",
            },
        })
        send({"jsonrpc": "2.0", "id": req_id, "result": {"stopReason": "end_turn"}})
    elif mode == "terminal_ops":
        c_resp = call_client("terminal/create", {
            "sessionId": session_id,
            "command": "sh",
            "args": ["-c", "printf hi; exit 3"],
        })
        tid = c_resp.get("result", {}).get("terminalId", "")
        w_resp = call_client("terminal/wait_for_exit", {
            "sessionId": session_id,
            "terminalId": tid,
        })
        exit_status = w_resp.get("result", {})
        exit_code = exit_status.get("exitCode")
        o_resp = call_client("terminal/output", {
            "sessionId": session_id,
            "terminalId": tid,
        })
        output = o_resp.get("result", {}).get("output", "")
        call_client("terminal/release", {
            "sessionId": session_id,
            "terminalId": tid,
        })
        notify_update(session_id, {
            "sessionUpdate": "agent_message_chunk",
            "messageId": "m1",
            "content": {"type": "text", "text": f"exit={exit_code};out={output}"},
        })
        send({"jsonrpc": "2.0", "id": req_id, "result": {"stopReason": "end_turn"}})
    elif mode == "terminal_denied":
        c_resp = call_client("terminal/create", {
            "sessionId": session_id,
            "command": "rm",
            "args": ["-rf", "x"],
        })
        denied = "error" in c_resp
        notify_update(session_id, {
            "sessionUpdate": "agent_message_chunk",
            "messageId": "m1",
            "content": {"type": "text", "text": f"denied={denied}"},
        })
        send({"jsonrpc": "2.0", "id": req_id, "result": {"stopReason": "end_turn"}})
    elif mode == "slow":
        cancel_event.wait(timeout=30)
        send({"jsonrpc": "2.0", "id": req_id, "result": {"stopReason": "end_turn"}})

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    if "id" in msg and ("result" in msg or "error" in msg) and "method" not in msg:
        rid = msg["id"]
        with pending_lock:
            entry = pending_responses.pop(rid, None)
        if entry:
            ev, holder = entry
            holder["msg"] = msg
            ev.set()
        continue

    method = msg.get("method")
    rid = msg.get("id")
    params = msg.get("params", {})

    if method == "initialize":
        if mode == "auth_error":
            send({
                "jsonrpc": "2.0",
                "id": rid,
                "error": {"code": -32000, "message": "Authentication required"},
            })
            continue
        caps = {"sessionCapabilities": {"close": {}}}
        if steering:
            caps["_meta"] = {"steering": {"supported": True}}
        agent_info = {"name": "fake-acp", "version": "0.1.0"}
        if mode == "metadata_overflow":
            agent_info = {"name": "n" * 200, "version": "v" * 100}
        elif mode == "metadata_empty":
            agent_info = {"name": "fake-acp", "version": "   "}
        send({
            "jsonrpc": "2.0",
            "id": rid,
            "result": {
                "protocolVersion": 1,
                "agentInfo": agent_info,
                "agentCapabilities": caps,
            },
        })
    elif method == "session/new":
        send({"jsonrpc": "2.0", "id": rid, "result": {"sessionId": "sess-1"}})
        if mode == "close_before_prompt":
            os.close(1)
        if mode == "stall_stdin":
            threading.Event().wait(60)
        if mode == "stall_stdin_fs":
            threading.Thread(
                target=lambda: (
                    threading.Event().wait(0.05),
                    call_client("fs/read_text_file", {
                        "sessionId": "sess-1",
                        "path": os.path.join(work_dir, "big.txt"),
                    }),
                ),
                daemon=True,
            ).start()
            threading.Event().wait(60)
    elif method == "session/prompt":
        sid = params.get("sessionId", "sess-1")
        t = threading.Thread(target=handle_prompt, args=(rid, sid), daemon=True)
        t.start()
    elif method == "session/cancel":
        cancel_event.set()
    elif method == "_session/steering":
        send({"jsonrpc": "2.0", "id": rid, "result": {"outcome": "injected"}})
        steer_event.set()
    elif method == "session/close":
        send({"jsonrpc": "2.0", "id": rid, "result": {}})
"#;

    fn write_fake_script() -> PathBuf {
        let id = SCRIPT_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path =
            std::env::temp_dir().join(format!("tinybots-fake-acp-{}-{id}.py", std::process::id()));
        std::fs::write(&path, FAKE_ACP_PY).expect("write fake acp script");
        path
    }

    fn base_launch(script: &PathBuf, extra_args: &[&str], cwd: PathBuf) -> AcpLaunch {
        let mut args = vec![script.to_string_lossy().into_owned()];
        args.extend(extra_args.iter().map(|s| (*s).to_string()));
        AcpLaunch {
            program: PathBuf::from("python3"),
            args,
            cwd,
            env_path: std::env::var_os("PATH"),
        }
    }

    fn base_cfg(call_id: &str, cwd: PathBuf, approval: AgentApprovalSetting) -> AcpCallConfig {
        let mut settings = Settings::default();
        settings.agents = AgentsSettings {
            antigravity: true,
            approval,
            approval_timeout_min: 1,
            ..AgentsSettings::default()
        };
        AcpCallConfig {
            call_id: call_id.to_string(),
            agent_id: "antigravity".to_string(),
            session_cwd: cwd,
            task: "test task".to_string(),
            timeout: Duration::from_secs(10),
            settings_path: None,
            initial_settings: settings,
            audit: None,
            bot: "bot-1".to_string(),
            origin: Origin::Chat,
            tool_name: "agent_antigravity".to_string(),
        }
    }

    async fn wait_for_event<F>(
        hub: &Arc<AcpHub>,
        call_id: &str,
        timeout: Duration,
        pred: F,
    ) -> Option<CallEventPayload>
    where
        F: Fn(&CallEventPayload) -> bool,
    {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(found) = hub
                .replay()
                .into_iter()
                .filter(|e| e.call_id == call_id)
                .map(|e| e.event)
                .find(|ev| pred(ev))
            {
                return Some(found);
            }
            if Instant::now() >= deadline {
                return None;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    #[tokio::test]
    async fn streaming_turn_emits_normalized_events_and_final_answer() {
        let script = write_fake_script();
        let dir = tempfile::tempdir().expect("tempdir");
        let hub = Arc::new(AcpHub::new());
        let launch = base_launch(&script, &["--mode", "stream"], dir.path().to_path_buf());
        let cfg = base_cfg(
            "call-stream",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Auto,
        );

        let outcome = run_acp_call(Arc::clone(&hub), launch, cfg, CancelToken::new()).await;
        let _ = std::fs::remove_file(&script);

        assert!(outcome.started);
        assert!(
            outcome.error.is_none(),
            "unexpected error: {:?}",
            outcome.error
        );
        assert_eq!(outcome.stop_reason.as_deref(), Some("end_turn"));
        assert_eq!(outcome.final_answer, "Hello world");
        assert_eq!(outcome.used_tokens, Some(420));

        let events: Vec<CallEventPayload> = hub
            .replay()
            .into_iter()
            .filter(|e| e.call_id == "call-stream")
            .map(|e| e.event)
            .collect();

        assert!(events.iter().any(|e| matches!(
            e,
            CallEventPayload::Started {
                runtime: AgentRuntime::Acp,
                agent: AgentUsageId::Antigravity,
                can_steer: false,
                ..
            }
        )));
        let joined_msg: String = events
            .iter()
            .filter_map(|e| match e {
                CallEventPayload::MessageDelta { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(joined_msg, "Hello world");
        assert!(
            events
                .iter()
                .any(|e| matches!(e, CallEventPayload::ThoughtDelta { .. }))
        );
        assert!(events.iter().any(|e| matches!(
            e,
            CallEventPayload::ToolCall { status, title, .. }
            if status == "pending" && title == "Edit main"
        )));
        assert!(events.iter().any(|e| matches!(
            e,
            CallEventPayload::ToolCall { status, content: Some(c), .. }
            if status == "completed" && c.contains("diff a.rs")
        )));
        assert!(
            events
                .iter()
                .any(|e| matches!(e, CallEventPayload::Plan { .. }))
        );
        assert!(
            events
                .iter()
                .any(|e| matches!(e, CallEventPayload::Usage { used: 420, .. }))
        );
        assert!(events.iter().any(|e| matches!(
            e,
            CallEventPayload::Status {
                state: CallActivityState::Completed,
                stop_reason: Some(r),
                ..
            } if r == "end_turn"
        )));
    }

    #[tokio::test]
    async fn cancel_mid_turn_sends_session_cancel_and_returns_cancelled() {
        let script = write_fake_script();
        let dir = tempfile::tempdir().expect("tempdir");
        let hub = Arc::new(AcpHub::new());
        let launch = base_launch(&script, &["--mode", "cancel"], dir.path().to_path_buf());
        let cfg = base_cfg(
            "call-cancel",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Auto,
        );
        let cancel = CancelToken::new();

        let task_hub = Arc::clone(&hub);
        let task_cancel = cancel.clone();
        let task =
            tokio::spawn(async move { run_acp_call(task_hub, launch, cfg, task_cancel).await });

        let started = wait_for_event(&hub, "call-cancel", Duration::from_secs(5), |ev| {
            matches!(ev, CallEventPayload::Started { .. })
        })
        .await;
        assert!(started.is_some(), "expected Started event");

        cancel.cancel();
        let outcome = tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("cancel finished promptly")
            .expect("join ok");
        let _ = std::fs::remove_file(&script);

        assert!(outcome.started);
        assert_eq!(
            outcome.error.as_ref().map(|(k, _)| *k),
            Some(AcpErrorKind::Cancelled)
        );

        let events: Vec<CallEventPayload> = hub
            .replay()
            .into_iter()
            .filter(|e| e.call_id == "call-cancel")
            .map(|e| e.event)
            .collect();
        assert!(events.iter().any(|e| matches!(
            e,
            CallEventPayload::Status {
                state: CallActivityState::Cancelling,
                ..
            }
        )));
        assert!(events.iter().any(|e| matches!(
            e,
            CallEventPayload::Status {
                state: CallActivityState::Cancelled,
                ..
            }
        )));
    }

    #[tokio::test]
    async fn steer_injected_when_supported_and_unsupported_otherwise() {
        // Supported case
        let script = write_fake_script();
        let dir = tempfile::tempdir().expect("tempdir");
        let hub = Arc::new(AcpHub::new());
        let launch = base_launch(
            &script,
            &["--mode", "steer_hold", "--steering"],
            dir.path().to_path_buf(),
        );
        let cfg = base_cfg(
            "call-steer-ok",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Auto,
        );
        let task_hub = Arc::clone(&hub);
        let task =
            tokio::spawn(
                async move { run_acp_call(task_hub, launch, cfg, CancelToken::new()).await },
            );

        assert!(
            wait_for_event(&hub, "call-steer-ok", Duration::from_secs(5), |ev| {
                matches!(
                    ev,
                    CallEventPayload::Started {
                        can_steer: true,
                        ..
                    }
                )
            })
            .await
            .is_some()
        );

        assert!(hub.control(
            "call-steer-ok",
            CallControlAction::Steer {
                steer_id: "s1".to_string(),
                text: "focus".to_string(),
            },
        ));

        let resolved = wait_for_event(&hub, "call-steer-ok", Duration::from_secs(5), |ev| {
            matches!(
                ev,
                CallEventPayload::SteerResolved {
                    steer_id,
                    ok: true,
                    outcome: SteerOutcome::Injected,
                    ..
                } if steer_id == "s1"
            )
        })
        .await;
        assert!(resolved.is_some(), "expected injected SteerResolved");

        let outcome = tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("steer task finished")
            .expect("join ok");
        assert!(outcome.error.is_none());

        // Unsupported case
        let hub2 = Arc::new(AcpHub::new());
        let launch2 = base_launch(&script, &["--mode", "slow"], dir.path().to_path_buf());
        let cfg2 = base_cfg(
            "call-steer-no",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Auto,
        );
        let cancel2 = CancelToken::new();
        let task_hub2 = Arc::clone(&hub2);
        let task_cancel2 = cancel2.clone();
        let task2 =
            tokio::spawn(async move { run_acp_call(task_hub2, launch2, cfg2, task_cancel2).await });

        assert!(
            wait_for_event(&hub2, "call-steer-no", Duration::from_secs(5), |ev| {
                matches!(
                    ev,
                    CallEventPayload::Started {
                        can_steer: false,
                        ..
                    }
                )
            })
            .await
            .is_some()
        );

        assert!(hub2.control(
            "call-steer-no",
            CallControlAction::Steer {
                steer_id: "s2".to_string(),
                text: "focus".to_string(),
            },
        ));

        let resolved2 = wait_for_event(&hub2, "call-steer-no", Duration::from_secs(5), |ev| {
            matches!(
                ev,
                CallEventPayload::SteerResolved {
                    steer_id,
                    ok: false,
                    outcome: SteerOutcome::Unsupported,
                    ..
                } if steer_id == "s2"
            )
        })
        .await;
        assert!(resolved2.is_some(), "expected unsupported SteerResolved");

        cancel2.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(5), task2).await;
        let _ = std::fs::remove_file(&script);
    }

    #[tokio::test]
    async fn permission_auto_selects_allow_once_without_prompting() {
        let script = write_fake_script();
        let dir = tempfile::tempdir().expect("tempdir");
        let hub = Arc::new(AcpHub::new());
        let launch = base_launch(
            &script,
            &["--mode", "ask_permission"],
            dir.path().to_path_buf(),
        );
        let cfg = base_cfg(
            "call-perm-auto",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Auto,
        );

        let outcome = run_acp_call(Arc::clone(&hub), launch, cfg, CancelToken::new()).await;
        let _ = std::fs::remove_file(&script);

        assert!(
            outcome.error.is_none(),
            "unexpected error: {:?}",
            outcome.error
        );
        assert_eq!(outcome.final_answer, "chosen:opt_once");

        let events: Vec<CallEventPayload> = hub
            .replay()
            .into_iter()
            .filter(|e| e.call_id == "call-perm-auto")
            .map(|e| e.event)
            .collect();
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, CallEventPayload::PermissionRequest { .. }))
        );
        assert!(events.iter().any(|e| matches!(
            e,
            CallEventPayload::PermissionResolved {
                outcome: PermissionOutcome::Allowed,
                option_id: Some(id),
                ..
            } if id == "opt_once"
        )));
    }

    #[tokio::test]
    async fn permission_ask_allow_and_deny_via_control() {
        let script = write_fake_script();
        let dir = tempfile::tempdir().expect("tempdir");

        // Allow path
        let hub_allow = Arc::new(AcpHub::new());
        let launch_allow = base_launch(
            &script,
            &["--mode", "ask_permission"],
            dir.path().to_path_buf(),
        );
        let cfg_allow = base_cfg(
            "call-perm-allow",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Ask,
        );
        let task_hub_allow = Arc::clone(&hub_allow);
        let task_allow = tokio::spawn(async move {
            run_acp_call(task_hub_allow, launch_allow, cfg_allow, CancelToken::new()).await
        });

        let req_allow = wait_for_event(
            &hub_allow,
            "call-perm-allow",
            Duration::from_secs(5),
            |ev| matches!(ev, CallEventPayload::PermissionRequest { .. }),
        )
        .await
        .expect("expected PermissionRequest for allow");
        let approval_id_allow = match req_allow {
            CallEventPayload::PermissionRequest { approval_id, .. } => approval_id,
            _ => unreachable!(),
        };
        assert!(hub_allow.control(
            "call-perm-allow",
            CallControlAction::PermissionDecision {
                approval_id: approval_id_allow,
                decision: PermissionDecision::Allow,
                option_id: None,
            },
        ));
        let out_allow = tokio::time::timeout(Duration::from_secs(5), task_allow)
            .await
            .expect("allow finished")
            .expect("join ok");
        assert!(out_allow.error.is_none());
        assert_eq!(out_allow.final_answer, "chosen:opt_once");

        // Deny path
        let hub_deny = Arc::new(AcpHub::new());
        let launch_deny = base_launch(
            &script,
            &["--mode", "ask_permission"],
            dir.path().to_path_buf(),
        );
        let cfg_deny = base_cfg(
            "call-perm-deny",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Ask,
        );
        let task_hub_deny = Arc::clone(&hub_deny);
        let task_deny = tokio::spawn(async move {
            run_acp_call(task_hub_deny, launch_deny, cfg_deny, CancelToken::new()).await
        });

        let req_deny = wait_for_event(&hub_deny, "call-perm-deny", Duration::from_secs(5), |ev| {
            matches!(ev, CallEventPayload::PermissionRequest { .. })
        })
        .await
        .expect("expected PermissionRequest for deny");
        let approval_id_deny = match req_deny {
            CallEventPayload::PermissionRequest { approval_id, .. } => approval_id,
            _ => unreachable!(),
        };
        assert!(hub_deny.control(
            "call-perm-deny",
            CallControlAction::PermissionDecision {
                approval_id: approval_id_deny,
                decision: PermissionDecision::Deny,
                option_id: None,
            },
        ));
        let out_deny = tokio::time::timeout(Duration::from_secs(5), task_deny)
            .await
            .expect("deny finished")
            .expect("join ok");
        assert!(out_deny.error.is_none());
        assert_eq!(out_deny.final_answer, "chosen:opt_reject");

        let _ = std::fs::remove_file(&script);
    }

    #[tokio::test]
    async fn process_death_returns_process_exited_and_failed_status() {
        let script = write_fake_script();
        let dir = tempfile::tempdir().expect("tempdir");
        let hub = Arc::new(AcpHub::new());
        let launch = base_launch(&script, &["--mode", "die"], dir.path().to_path_buf());
        let cfg = base_cfg(
            "call-die",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Auto,
        );

        let outcome = run_acp_call(Arc::clone(&hub), launch, cfg, CancelToken::new()).await;
        let _ = std::fs::remove_file(&script);

        assert!(outcome.started);
        assert_eq!(
            outcome.error.as_ref().map(|(k, _)| *k),
            Some(AcpErrorKind::ProcessExited)
        );
        assert!(hub.replay().into_iter().any(|e| {
            e.call_id == "call-die"
                && matches!(
                    e.event,
                    CallEventPayload::Status {
                        state: CallActivityState::Failed,
                        ..
                    }
                )
        }));
    }

    #[tokio::test]
    async fn prompt_result_followed_by_exit_is_completed() {
        // The result and the close race through separate channels and `select!`
        // picks a ready branch at random, so one run could pass by luck.
        const RUNS: usize = 16;
        let script = write_fake_script();
        let dir = tempfile::tempdir().expect("tempdir");
        let runs = (0..RUNS).map(|index| {
            let launch = base_launch(
                &script,
                &["--mode", "exit_after_result"],
                dir.path().to_path_buf(),
            );
            let cfg = base_cfg(
                &format!("call-exit-{index}"),
                dir.path().to_path_buf(),
                AgentApprovalSetting::Auto,
            );
            async move {
                let hub = Arc::new(AcpHub::new());
                let outcome = run_acp_call(Arc::clone(&hub), launch, cfg, CancelToken::new()).await;
                let states: Vec<CallActivityState> = hub
                    .replay()
                    .into_iter()
                    .filter_map(|e| match e.event {
                        CallEventPayload::Status { state, .. } => Some(state),
                        _ => None,
                    })
                    .collect();
                (outcome, states)
            }
        });
        let results = futures_util::future::join_all(runs).await;
        let _ = std::fs::remove_file(&script);

        for (outcome, states) in results {
            assert!(
                outcome.error.is_none(),
                "unexpected error: {:?}",
                outcome.error
            );
            assert_eq!(outcome.final_answer, "all done");
            assert_eq!(outcome.stop_reason.as_deref(), Some("end_turn"));
            assert!(matches!(states.last(), Some(CallActivityState::Completed)));
            assert!(
                !states
                    .iter()
                    .any(|s| matches!(s, CallActivityState::Failed))
            );
        }
    }

    #[tokio::test]
    async fn stdout_closed_before_prompt_fails_without_waiting_for_timeout() {
        let script = write_fake_script();
        let dir = tempfile::tempdir().expect("tempdir");
        let hub = Arc::new(AcpHub::new());
        let launch = base_launch(
            &script,
            &["--mode", "close_before_prompt"],
            dir.path().to_path_buf(),
        );
        let mut cfg = base_cfg(
            "call-closed",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Auto,
        );
        cfg.timeout = Duration::from_secs(600);

        let outcome = tokio::time::timeout(
            Duration::from_secs(30),
            run_acp_call(hub, launch, cfg, CancelToken::new()),
        )
        .await
        .expect("call must not wait for the prompt timeout");
        let _ = std::fs::remove_file(&script);

        assert!(outcome.started);
        assert_eq!(
            outcome.error.as_ref().map(|(k, _)| *k),
            Some(AcpErrorKind::ProcessExited)
        );
    }

    #[tokio::test]
    async fn stalled_prompt_write_times_out() {
        let script = write_fake_script();
        let dir = tempfile::tempdir().expect("tempdir");
        let hub = Arc::new(AcpHub::new());
        let launch = base_launch(&script, &["--mode", "stall_stdin"], dir.path().to_path_buf());
        let mut cfg = base_cfg(
            "call-stall-timeout",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Auto,
        );
        cfg.task = "x".repeat(1024 * 1024);
        cfg.timeout = Duration::from_millis(300);

        let outcome = tokio::time::timeout(
            Duration::from_secs(8),
            run_acp_call(Arc::clone(&hub), launch, cfg, CancelToken::new()),
        )
        .await
        .expect("stalled prompt write must be covered by the call timeout");
        let _ = std::fs::remove_file(&script);

        assert!(outcome.started);
        assert_eq!(
            outcome.error.as_ref().map(|(k, _)| *k),
            Some(AcpErrorKind::Timeout)
        );
        assert!(hub.replay().into_iter().any(|e| {
            e.call_id == "call-stall-timeout"
                && matches!(
                    e.event,
                    CallEventPayload::Status {
                        state: CallActivityState::Failed,
                        ..
                    }
                )
        }));
    }

    #[tokio::test]
    async fn stalled_prompt_write_can_be_cancelled() {
        let script = write_fake_script();
        let dir = tempfile::tempdir().expect("tempdir");
        let hub = Arc::new(AcpHub::new());
        let launch = base_launch(&script, &["--mode", "stall_stdin"], dir.path().to_path_buf());
        let mut cfg = base_cfg(
            "call-stall-cancel",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Auto,
        );
        cfg.task = "x".repeat(1024 * 1024);
        cfg.timeout = Duration::from_secs(30);
        let cancel = CancelToken::new();
        let task_cancel = cancel.clone();
        let task_hub = Arc::clone(&hub);
        let task = tokio::spawn(async move {
            run_acp_call(task_hub, launch, cfg, task_cancel).await
        });

        let started = wait_for_event(&hub, "call-stall-cancel", Duration::from_secs(5), |ev| {
            matches!(ev, CallEventPayload::Started { .. })
        })
        .await;
        assert!(started.is_some(), "expected Started event");
        // Let the prompt write fill the pipe and block before cancelling.
        tokio::time::sleep(Duration::from_millis(200)).await;
        cancel.cancel();

        let outcome = tokio::time::timeout(Duration::from_secs(8), task)
            .await
            .expect("cancelled stalled write must return promptly")
            .expect("join ok");
        let _ = std::fs::remove_file(&script);
        assert!(outcome.started);
        assert_eq!(
            outcome.error.as_ref().map(|(k, _)| *k),
            Some(AcpErrorKind::Cancelled)
        );
        let states: Vec<CallActivityState> = hub
            .replay()
            .into_iter()
            .filter(|e| e.call_id == "call-stall-cancel")
            .filter_map(|e| match e.event {
                CallEventPayload::Status { state, .. } => Some(state),
                _ => None,
            })
            .collect();
        assert!(states.contains(&CallActivityState::Cancelling));
        assert!(states.contains(&CallActivityState::Cancelled));
    }

    #[tokio::test]
    async fn stalled_response_writer_does_not_block_teardown() {
        let script = write_fake_script();
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("big.txt"), "a".repeat(1_500_000))
            .expect("write big file");
        let hub = Arc::new(AcpHub::new());
        let launch = base_launch(
            &script,
            &["--mode", "stall_stdin_fs"],
            dir.path().to_path_buf(),
        );
        let mut cfg = base_cfg(
            "call-stall-fs",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Auto,
        );
        cfg.timeout = Duration::from_millis(500);

        let outcome = tokio::time::timeout(
            Duration::from_secs(8),
            run_acp_call(Arc::clone(&hub), launch, cfg, CancelToken::new()),
        )
        .await
        .expect("teardown must not wait on a blocked response writer");
        let _ = std::fs::remove_file(&script);

        assert!(outcome.started);
        assert_eq!(
            outcome.error.as_ref().map(|(k, _)| *k),
            Some(AcpErrorKind::Timeout)
        );
    }

    #[tokio::test]
    async fn started_metadata_is_bounded_and_empty_values_omitted() {
        let script = write_fake_script();
        let dir = tempfile::tempdir().expect("tempdir");

        for (mode, expect_name, expect_version) in [
            (
                "metadata_overflow",
                Some("n".repeat(128)),
                Some("v".repeat(64)),
            ),
            ("metadata_empty", Some("fake-acp".to_string()), None),
        ] {
            let hub = Arc::new(AcpHub::new());
            let launch = base_launch(&script, &["--mode", mode], dir.path().to_path_buf());
            let call_id = format!("call-{mode}");
            let cfg = base_cfg(
                &call_id,
                dir.path().to_path_buf(),
                AgentApprovalSetting::Auto,
            );
            let outcome = run_acp_call(Arc::clone(&hub), launch, cfg, CancelToken::new()).await;
            assert!(outcome.error.is_none(), "{mode}: {:?}", outcome.error);
            let started = hub
                .replay()
                .into_iter()
                .find_map(|e| match e.event {
                    CallEventPayload::Started {
                        agent_name,
                        agent_version,
                        ..
                    } => Some((agent_name, agent_version)),
                    _ => None,
                })
                .expect("Started event");
            assert_eq!(started.0, expect_name, "{mode} name");
            assert_eq!(started.1, expect_version, "{mode} version");
        }
        let _ = std::fs::remove_file(&script);
    }

    #[tokio::test]
    async fn missing_binary_returns_spawn_error_not_started() {
        let dir = tempfile::tempdir().expect("tempdir");
        let hub = Arc::new(AcpHub::new());
        let launch = AcpLaunch {
            program: PathBuf::from("/nonexistent/xyz"),
            args: Vec::new(),
            cwd: dir.path().to_path_buf(),
            env_path: None,
        };
        let cfg = base_cfg(
            "call-missing",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Auto,
        );

        let outcome = run_acp_call(hub, launch, cfg, CancelToken::new()).await;
        assert!(!outcome.started);
        assert_eq!(
            outcome.error.as_ref().map(|(k, _)| *k),
            Some(AcpErrorKind::Spawn)
        );
    }

    #[tokio::test]
    async fn initialize_auth_error_returns_auth_required_not_started() {
        let script = write_fake_script();
        let dir = tempfile::tempdir().expect("tempdir");
        let hub = Arc::new(AcpHub::new());
        let launch = base_launch(&script, &["--mode", "auth_error"], dir.path().to_path_buf());
        let cfg = base_cfg(
            "call-auth",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Auto,
        );

        let outcome = run_acp_call(hub, launch, cfg, CancelToken::new()).await;
        let _ = std::fs::remove_file(&script);

        assert!(!outcome.started);
        assert_eq!(
            outcome.error.as_ref().map(|(k, _)| *k),
            Some(AcpErrorKind::AuthRequired)
        );
    }

    #[tokio::test]
    async fn fs_bridge_reads_writes_and_denies_escape() {
        let script = write_fake_script();
        let dir = tempfile::tempdir().expect("tempdir");
        let cwd_str = dir.path().to_str().expect("utf8 tempdir");
        let hub = Arc::new(AcpHub::new());
        let launch = base_launch(
            &script,
            &["--mode", "fs_ops", "--dir", cwd_str],
            dir.path().to_path_buf(),
        );
        let mut cfg = base_cfg(
            "call-fs-ok",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Auto,
        );
        cfg.initial_settings.files = FilesSettings {
            enabled: true,
            deny: Vec::new(),
        };

        let outcome = run_acp_call(hub, launch, cfg, CancelToken::new()).await;
        let _ = std::fs::remove_file(&script);

        assert!(
            outcome.error.is_none(),
            "unexpected error: {:?}",
            outcome.error
        );
        assert!(
            outcome.final_answer.contains("write_ok=True"),
            "unexpected final_answer: {}",
            outcome.final_answer
        );
        assert!(
            outcome.final_answer.contains("read=hello fs"),
            "unexpected final_answer: {}",
            outcome.final_answer
        );
        assert!(
            outcome.final_answer.contains("outside_err=True"),
            "unexpected final_answer: {}",
            outcome.final_answer
        );
        let written = std::fs::read_to_string(dir.path().join("written.txt"))
            .expect("written.txt should exist");
        assert_eq!(written, "hello fs");
    }

    #[tokio::test]
    async fn fs_bridge_denied_when_files_disabled() {
        let script = write_fake_script();
        let dir = tempfile::tempdir().expect("tempdir");
        let cwd_str = dir.path().to_str().expect("utf8 tempdir");
        let hub = Arc::new(AcpHub::new());
        let launch = base_launch(
            &script,
            &["--mode", "fs_ops", "--dir", cwd_str],
            dir.path().to_path_buf(),
        );
        let mut cfg = base_cfg(
            "call-fs-off",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Auto,
        );
        cfg.initial_settings.files = FilesSettings {
            enabled: false,
            deny: Vec::new(),
        };

        let outcome = run_acp_call(hub, launch, cfg, CancelToken::new()).await;
        let _ = std::fs::remove_file(&script);

        assert!(
            outcome.error.is_none(),
            "unexpected error: {:?}",
            outcome.error
        );
        assert!(
            outcome.final_answer.contains("write_ok=False"),
            "unexpected final_answer: {}",
            outcome.final_answer
        );
        assert!(
            outcome.final_answer.contains("outside_err=True"),
            "unexpected final_answer: {}",
            outcome.final_answer
        );
        assert!(
            !outcome.final_answer.contains("read=hello fs"),
            "unexpected final_answer: {}",
            outcome.final_answer
        );
        assert!(!dir.path().join("written.txt").exists());
    }

    #[tokio::test]
    async fn terminal_bridge_create_wait_output_release() {
        let script = write_fake_script();
        let dir = tempfile::tempdir().expect("tempdir");
        let hub = Arc::new(AcpHub::new());
        let launch = base_launch(
            &script,
            &["--mode", "terminal_ops"],
            dir.path().to_path_buf(),
        );
        let mut cfg = base_cfg(
            "call-term-ok",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Auto,
        );
        cfg.initial_settings.commands = CommandsSettings {
            enabled: true,
            deny: Vec::new(),
            ..CommandsSettings::default()
        };

        let outcome = run_acp_call(hub, launch, cfg, CancelToken::new()).await;
        let _ = std::fs::remove_file(&script);

        assert!(
            outcome.error.is_none(),
            "unexpected error: {:?}",
            outcome.error
        );
        assert!(
            outcome.final_answer.contains("exit=3"),
            "unexpected final_answer: {}",
            outcome.final_answer
        );
        assert!(
            outcome.final_answer.contains("out=hi"),
            "unexpected final_answer: {}",
            outcome.final_answer
        );
    }

    #[tokio::test]
    async fn terminal_bridge_denied_by_policy() {
        let script = write_fake_script();
        let dir = tempfile::tempdir().expect("tempdir");

        // Case 1: commands disabled
        let hub_off = Arc::new(AcpHub::new());
        let launch_off = base_launch(
            &script,
            &["--mode", "terminal_denied"],
            dir.path().to_path_buf(),
        );
        let mut cfg_off = base_cfg(
            "call-term-off",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Auto,
        );
        cfg_off.initial_settings.commands = CommandsSettings {
            enabled: false,
            deny: Vec::new(),
            ..CommandsSettings::default()
        };
        let out_off = run_acp_call(hub_off, launch_off, cfg_off, CancelToken::new()).await;
        assert!(
            out_off.error.is_none(),
            "unexpected error: {:?}",
            out_off.error
        );
        assert!(
            out_off.final_answer.contains("denied=True"),
            "unexpected final_answer: {}",
            out_off.final_answer
        );

        // Case 2: commands enabled but command matches deny list
        let hub_deny = Arc::new(AcpHub::new());
        let launch_deny = base_launch(
            &script,
            &["--mode", "terminal_denied"],
            dir.path().to_path_buf(),
        );
        let mut cfg_deny = base_cfg(
            "call-term-deny",
            dir.path().to_path_buf(),
            AgentApprovalSetting::Auto,
        );
        cfg_deny.initial_settings.commands = CommandsSettings {
            enabled: true,
            deny: vec!["rm".to_string()],
            ..CommandsSettings::default()
        };
        let out_deny = run_acp_call(hub_deny, launch_deny, cfg_deny, CancelToken::new()).await;
        let _ = std::fs::remove_file(&script);

        assert!(
            out_deny.error.is_none(),
            "unexpected error: {:?}",
            out_deny.error
        );
        assert!(
            out_deny.final_answer.contains("denied=True"),
            "unexpected final_answer: {}",
            out_deny.final_answer
        );
    }
}
