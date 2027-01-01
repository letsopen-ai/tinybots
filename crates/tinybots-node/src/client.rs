//! Outbound WSS desktop node client implementing design v7 §6.1–§6.7:
//! Ed25519 challenge-response, strict protocol gate, policy gate at execution
//! time, 45-minute `call_id` dedup (outliving long jobs), static idle/active
//! heartbeats, exponential
//! reconnect backoff with jitter, revocation handling and local JSONL auditing.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow, bail};
use futures_util::{SinkExt, StreamExt};
use tinybots_protocol::{
    Frame, JsonRpcId, McpToolsCallRequest, Origin, Platform, ResultStatus, ToolDescriptor, ToolKind,
};
use tokio::sync::{Mutex, mpsc, watch};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;

use crate::agent_usage::{AgentUsageLink, AgentUsageSession, now_unix_ms};
use crate::machine_report::MachineReportLink;
use crate::audit::{AuditLog, AuditRecord, argument_summary, status_label};
use crate::dedup::{
    CacheLookup, DEFAULT_CALL_ID_TTL, DEFAULT_DEDUP_MAX_BYTES, DEFAULT_DEDUP_MAX_ENTRIES,
    ResultCache, call_fingerprint,
};
use crate::executor::{CancelToken, ExecutionOutcome, ExecutionRequest, ToolExecutor};
use crate::file_registry::FileRegistry;
use crate::file_relay::{
    ERR_MSG_NOT_FOUND, ERR_MSG_PAUSED, FileFetchRequest, FileRelayConfig, FileRelayTransfers,
    HubOrigin, send_file_error,
};
use crate::gate::{MAX_RESULT_FRAME_BYTES, encode_result_with_cap, validate_authenticated_inbound};
use crate::identity::{KeyStore, NodeIdentity};
use crate::notify::ActivityNotifier;
use crate::permissions::settings::{Settings, load_settings};
use crate::permissions::tools::{SHARE_FILE, compute_tools_hash};
use crate::policy::{Decision, LocalPolicy, ToolSnapshot};
use crate::proxy::{NodeWsStream, ProxyMode, connect_outbound_ws};
use crate::remote_update::{INSTALLING_REFUSAL, Report, UpdateLink, WorkGuard};

/// Bot names come from the Hub and are shown in tray labels and recent
/// activity. Keep them short and plain; fall back to the id when absent.
pub const MAX_BOT_NAME_CHARS: usize = 80;

pub fn display_bot_name(bot_id: &str, bot_name: Option<&str>) -> String {
    let cleaned = bot_name
        .unwrap_or("")
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>();
    let trimmed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if trimmed.is_empty() {
        return bot_id.to_string();
    }
    trimmed.chars().take(MAX_BOT_NAME_CHARS).collect()
}

#[derive(Debug, Clone)]
pub struct NodeConfig {
    pub machine_id: String,
    pub hub_id: String,
    pub platform: Platform,
    pub node_version: String,
    pub ws_url: String,
    pub proxy_mode: ProxyMode,
    pub idle_heartbeat: Duration,
    pub active_heartbeat: Duration,
    pub heartbeat_abort_timeout: Duration,
    /// How long commands, file work and agents keep running without a connection
    /// to a Hub that waits for them. Screen calls always stop at once.
    pub keep_calls_for: Duration,
    pub idle_heartbeat_timeout: Duration,
    pub reconnect_initial_backoff: Duration,
    pub reconnect_max_backoff: Duration,
    pub connect_timeout: Duration,
    pub handshake_timeout: Duration,
    pub call_id_ttl: Duration,
    pub dedup_max_entries: usize,
    pub dedup_max_bytes: usize,
    pub max_result_frame_bytes: usize,
    pub credentials_path: Option<PathBuf>,
    /// Initial pause state, persisted by the desktop app across restarts.
    pub paused: bool,
    /// Web-started updates. Absent in headless runs, which cannot update.
    pub update: Option<Arc<UpdateLink>>,
    /// Privacy-safe local agent availability/limit signals from tinybots' own runs.
    pub agent_usage: Option<Arc<AgentUsageLink>>,
    /// Local agent CLI inventory and optional TinyStats system stats reporter.
    pub machine_report: Option<Arc<MachineReportLink>>,
    /// Paired Hub HTTP(S) origin used to validate `file_fetch.upload_url`.
    /// When `None`, derived from `ws_url`.
    pub hub_url: Option<String>,
    /// Shared local `file_id` registry for outbound file relay.
    pub file_registry: Option<Arc<FileRegistry>>,
    /// Live `settings.toml` path re-read on every `file_fetch`.
    pub settings_path: Option<PathBuf>,
    /// Home directory for expanding `~/` during `file_fetch` re-authorization.
    pub home_dir: Option<PathBuf>,
}

impl NodeConfig {
    pub fn new(
        machine_id: impl Into<String>,
        hub_id: impl Into<String>,
        platform: Platform,
        ws_url: impl Into<String>,
    ) -> Self {
        Self {
            machine_id: machine_id.into(),
            hub_id: hub_id.into(),
            platform,
            node_version: env!("CARGO_PKG_VERSION").to_string(),
            ws_url: ws_url.into(),
            proxy_mode: ProxyMode::Auto,
            idle_heartbeat: Duration::from_secs(30),
            active_heartbeat: Duration::from_secs(5),
            heartbeat_abort_timeout: Duration::from_secs(5),
            keep_calls_for: Duration::from_secs(5 * 60),
            idle_heartbeat_timeout: Duration::from_secs(10),
            reconnect_initial_backoff: Duration::from_millis(500),
            reconnect_max_backoff: Duration::from_secs(30),
            connect_timeout: Duration::from_secs(10),
            handshake_timeout: Duration::from_secs(10),
            call_id_ttl: DEFAULT_CALL_ID_TTL,
            dedup_max_entries: DEFAULT_DEDUP_MAX_ENTRIES,
            dedup_max_bytes: DEFAULT_DEDUP_MAX_BYTES,
            max_result_frame_bytes: MAX_RESULT_FRAME_BYTES,
            credentials_path: None,
            paused: false,
            update: None,
            agent_usage: None,
            machine_report: None,
            hub_url: None,
            file_registry: None,
            settings_path: None,
            home_dir: None,
        }
    }
}

#[derive(Debug, Default)]
struct ActiveBot {
    name: String,
    avatar: Option<String>,
    count: usize,
    /// Order of the latest call start; the highest is the most recent bot.
    seq: u64,
    idle_since: Option<Instant>,
}

/// How long a bot stays listed after its last call, so the window can hold it
/// across back-to-back calls.
const PRESENCE_LINGER: Duration = Duration::from_secs(10);

/// A bot working on this computer now or a moment ago.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct BotPresence {
    pub id: String,
    pub name: String,
    pub avatar: Option<String>,
    pub busy: bool,
    /// Milliseconds since its last call ended; 0 while busy.
    pub idle_ms: u64,
    pub seq: u64,
}

#[derive(Debug, Default)]
pub struct NodeMetrics {
    pub connected: AtomicBool,
    pub revoked: AtomicBool,
    pub paused: AtomicBool,
    pub connect_count: AtomicU64,
    pub pongs_received: AtomicU64,
    pub calls_started: AtomicU64,
    pub calls_executed: AtomicU64,
    pub calls_cancelled: AtomicU64,
    pub calls_timeout: AtomicU64,
    pub calls_aborted_heartbeat: AtomicU64,
    pub calls_rejected_local: AtomicU64,
    pub calls_busy: AtomicU64,
    pub calls_paused: AtomicU64,
    pub calls_too_large: AtomicU64,
    pub security_rejections: AtomicU64,
    pub duplicates_replayed: AtomicU64,
    active_bots: StdMutex<BTreeMap<String, ActiveBot>>,
    bot_seq: AtomicU64,
}

impl NodeMetrics {
    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::SeqCst)
    }

    pub fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::SeqCst);
    }

    /// Bots with a call in flight right now, sorted for a stable tray label.
    pub fn active_bots(&self) -> Vec<String> {
        let guard = self
            .active_bots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut names: Vec<String> = guard
            .values()
            .filter(|bot| bot.count > 0)
            .map(|bot| bot.name.clone())
            .collect();
        names.sort();
        names.dedup();
        names
    }

    /// Busy and recently busy bots, most recently started first.
    pub fn bot_presence(&self) -> Vec<BotPresence> {
        let mut guard = self
            .active_bots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.retain(|_, bot| {
            bot.count > 0
                || bot
                    .idle_since
                    .is_some_and(|at| at.elapsed() < PRESENCE_LINGER)
        });
        let mut presence: Vec<BotPresence> = guard
            .iter()
            .map(|(id, bot)| BotPresence {
                id: id.clone(),
                name: bot.name.clone(),
                avatar: bot.avatar.clone(),
                busy: bot.count > 0,
                idle_ms: match bot.idle_since {
                    Some(at) if bot.count == 0 => at.elapsed().as_millis() as u64,
                    _ => 0,
                },
                seq: bot.seq,
            })
            .collect();
        presence.sort_by_key(|bot| std::cmp::Reverse(bot.seq));
        presence
    }

    fn add_active_bot(&self, bot_id: &str, display_name: &str, avatar: Option<&str>) {
        let mut guard = self
            .active_bots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let bot = guard.entry(bot_id.to_string()).or_default();
        bot.name = display_name.to_string();
        bot.avatar = avatar.map(str::to_string);
        bot.seq = self.bot_seq.fetch_add(1, Ordering::SeqCst) + 1;
        bot.idle_since = None;
        bot.count += 1;
    }

    fn remove_active_bot(&self, bot_id: &str) {
        let mut guard = self
            .active_bots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(bot) = guard.get_mut(bot_id) {
            bot.count = bot.count.saturating_sub(1);
            if bot.count == 0 {
                bot.idle_since = Some(Instant::now());
            }
        }
    }
}

enum ControlCmd {
    ForceDisconnect,
    SetPaused(bool),
    Shutdown,
}

pub struct NodeHandle {
    cmd_tx: mpsc::UnboundedSender<ControlCmd>,
    pub metrics: Arc<NodeMetrics>,
    join: Mutex<Option<JoinHandle<()>>>,
}

impl NodeHandle {
    pub async fn wait_connected(&self, timeout: Duration) -> Result<()> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if self.metrics.connected.load(Ordering::SeqCst) {
                return Ok(());
            }
            if self.metrics.revoked.load(Ordering::SeqCst) {
                bail!("node was revoked while waiting to connect");
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        bail!("timed out waiting for node to connect")
    }

    pub async fn wait_revoked(&self, timeout: Duration) -> Result<()> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if self.metrics.revoked.load(Ordering::SeqCst) {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        bail!("timed out waiting for node to be revoked")
    }

    pub fn force_disconnect(&self) -> Result<()> {
        self.cmd_tx
            .send(ControlCmd::ForceDisconnect)
            .map_err(|_| anyhow!("node loop exited"))
    }

    /// Changes the local pause state. New calls are answered with the paused
    /// result, in-flight calls are stopped, and a fresh status is sent when the
    /// node is connected.
    pub fn set_paused(&self, paused: bool) {
        self.metrics.set_paused(paused);
        let _ = self.cmd_tx.send(ControlCmd::SetPaused(paused));
    }

    pub fn metrics(&self) -> Arc<NodeMetrics> {
        Arc::clone(&self.metrics)
    }

    pub async fn shutdown(&self) {
        let _ = self.cmd_tx.send(ControlCmd::Shutdown);
        if let Some(handle) = self.join.lock().await.take() {
            let _ = handle.await;
        }
    }

    pub async fn stop(self) {
        self.shutdown().await;
    }
}

/// Spawns the node loop. `NodeHandle::shutdown()` / `stop()` is the start/stop
/// surface used by the Tauri process.
#[allow(clippy::too_many_arguments)]
pub fn spawn_node(
    config: NodeConfig,
    identity: NodeIdentity,
    policy: Arc<dyn LocalPolicy>,
    executor: Arc<dyn ToolExecutor>,
    audit: Arc<AuditLog>,
    key_store: Arc<dyn KeyStore>,
    notices: Arc<ActivityNotifier>,
) -> NodeHandle {
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
    let metrics = Arc::new(NodeMetrics::default());
    metrics.set_paused(config.paused);
    let metrics_clone = Arc::clone(&metrics);
    let join = tokio::spawn(async move {
        run_node_loop(
            config,
            identity,
            policy,
            executor,
            audit,
            key_store,
            notices,
            cmd_rx,
            metrics_clone,
        )
        .await;
    });
    NodeHandle {
        cmd_tx,
        metrics,
        join: Mutex::new(Some(join)),
    }
}

/// Exponential reconnect backoff with equal jitter: `jitter_fraction` in
/// `[0, 1]` maps the delay to `[cap * 0.5, cap]`.
pub fn backoff_delay(
    attempt: u32,
    initial: Duration,
    max: Duration,
    jitter_fraction: f64,
) -> Duration {
    let initial_ms = initial.as_millis().max(1);
    let max_ms = max.as_millis().max(1);
    let multiplier = 1u128.checked_shl(attempt.min(31)).unwrap_or(u128::MAX);
    let exp = initial_ms.saturating_mul(multiplier).min(max_ms);
    let fraction = jitter_fraction.clamp(0.0, 1.0);
    let factor = 0.5_f64 + 0.5_f64 * fraction;
    let ms = ((exp as f64) * factor).round().max(1.0) as u64;
    Duration::from_millis(ms.min(max_ms as u64))
}

#[derive(Clone)]
struct NodeContext {
    config: Arc<NodeConfig>,
    identity: Arc<NodeIdentity>,
    policy: Arc<dyn LocalPolicy>,
    executor: Arc<dyn ToolExecutor>,
    audit: Arc<AuditLog>,
    key_store: Arc<dyn KeyStore>,
    notices: Arc<ActivityNotifier>,
    metrics: Arc<NodeMetrics>,
    file_relay: Option<Arc<FileRelayTransfers>>,
}

enum SessionExit {
    Shutdown,
    Revoked,
    Disconnected { was_authenticated: bool },
}

#[allow(clippy::too_many_arguments)]
async fn run_node_loop(
    config: NodeConfig,
    identity: NodeIdentity,
    policy: Arc<dyn LocalPolicy>,
    executor: Arc<dyn ToolExecutor>,
    audit: Arc<AuditLog>,
    key_store: Arc<dyn KeyStore>,
    notices: Arc<ActivityNotifier>,
    mut cmd_rx: mpsc::UnboundedReceiver<ControlCmd>,
    metrics: Arc<NodeMetrics>,
) {
    let file_relay = config.file_registry.as_ref().and_then(|registry| {
        let origin_src = config.hub_url.as_deref().unwrap_or(&config.ws_url);
        let allowed_origin = match HubOrigin::from_hub_or_ws_url(origin_src) {
            Ok(origin) => origin,
            Err(err) => {
                eprintln!("file relay disabled: {err}");
                return None;
            }
        };
        let relay_cfg = match FileRelayConfig::try_new(
            Arc::clone(registry),
            config.settings_path.clone(),
            config.home_dir.clone(),
            Arc::clone(&audit),
            config.machine_id.clone(),
            allowed_origin,
            &config.proxy_mode,
        ) {
            Ok(cfg) => cfg,
            Err(err) => {
                eprintln!("file relay disabled: {err}");
                return None;
            }
        };
        Some(Arc::new(FileRelayTransfers::new(relay_cfg)))
    });
    let ctx = NodeContext {
        config: Arc::new(config),
        identity: Arc::new(identity),
        policy,
        executor,
        audit,
        key_store,
        notices,
        metrics: Arc::clone(&metrics),
        file_relay,
    };
    let mut cache = ResultCache::new(
        ctx.config.call_id_ttl,
        ctx.config.dedup_max_entries,
        ctx.config.dedup_max_bytes,
    );
    let mut calls = Calls::new();
    let mut attempt: u32 = 0;

    loop {
        if metrics.revoked.load(Ordering::SeqCst) {
            break;
        }
        let exit = run_single_session(&ctx, &mut cache, &mut calls, &mut cmd_rx).await;
        metrics.connected.store(false, Ordering::SeqCst);

        match exit {
            SessionExit::Shutdown | SessionExit::Revoked => break,
            SessionExit::Disconnected { was_authenticated } => {
                if was_authenticated {
                    attempt = 0;
                }
                let jitter = rand::random::<f64>();
                let delay = backoff_delay(
                    attempt,
                    ctx.config.reconnect_initial_backoff,
                    ctx.config.reconnect_max_backoff,
                    jitter,
                );
                attempt = attempt.saturating_add(1);

                tokio::select! {
                    _ = tokio::time::sleep(delay) => {}
                    () = mind_calls_offline(&ctx, &mut cache, &mut calls, &mut cmd_rx) => break,
                }
            }
        }
    }
    if let Some(relay) = &ctx.file_relay {
        relay.cancel_all();
    }
    abort_in_flight(
        &ctx,
        &mut cache,
        &mut calls.in_flight,
        "Call aborted: tinybots stopped",
    );
}

/// Calls outlive a connection: `offline_since` is set while they run without a
/// Hub that has confirmed it still wants them.
struct Calls {
    in_flight: HashMap<String, InFlightCall>,
    done_tx: mpsc::UnboundedSender<CallCompletion>,
    done_rx: mpsc::UnboundedReceiver<CallCompletion>,
    offline_since: Option<Instant>,
}

impl Calls {
    fn new() -> Self {
        let (done_tx, done_rx) = mpsc::unbounded_channel();
        Self {
            in_flight: HashMap::new(),
            done_tx,
            done_rx,
            offline_since: None,
        }
    }
}

/// Looks after kept calls while there is no connection. Results go to the cache
/// and are sent after the reconnect. Returns only when the node must stop.
async fn mind_calls_offline(
    ctx: &NodeContext,
    cache: &mut ResultCache,
    calls: &mut Calls,
    cmd_rx: &mut mpsc::UnboundedReceiver<ControlCmd>,
) {
    let (nowhere, _) = mpsc::unbounded_channel::<Frame>();
    loop {
        tokio::select! {
            cmd = cmd_rx.recv() => match cmd {
                Some(ControlCmd::Shutdown) | None => return,
                Some(ControlCmd::ForceDisconnect) => {}
                Some(ControlCmd::SetPaused(paused)) => {
                    ctx.metrics.set_paused(paused);
                    if paused {
                        if let Some(relay) = &ctx.file_relay {
                            relay.cancel_all_paused();
                        }
                        stop_in_flight_paused(ctx, cache, &nowhere, &mut calls.in_flight);
                    }
                }
            },
            Some(done) = calls.done_rx.recv() => {
                finish_call(ctx, cache, &nowhere, &mut calls.in_flight, done);
            }
            _ = tokio::time::sleep(Duration::from_millis(50)), if !calls.in_flight.is_empty() => {
                expire_calls(ctx, cache, &nowhere, &mut calls.in_flight);
                drop_calls_kept_too_long(ctx, cache, calls);
            }
        }
    }
}

fn drop_calls_kept_too_long(ctx: &NodeContext, cache: &mut ResultCache, calls: &mut Calls) {
    if calls
        .offline_since
        .is_some_and(|since| since.elapsed() >= ctx.config.keep_calls_for)
    {
        abort_in_flight(
            ctx,
            cache,
            &mut calls.in_flight,
            "Call aborted: no connection for too long",
        );
        calls.offline_since = None;
    }
}

/// The Hub said which calls it still waits for (`None`: an older Hub, which waits
/// for none). Stops the others, sends finished results again, and names the calls
/// this computer knows nothing about.
fn reconcile_calls(
    ctx: &NodeContext,
    cache: &mut ResultCache,
    out_tx: &mpsc::UnboundedSender<Frame>,
    calls: &mut Calls,
    open_calls: Option<&[String]>,
) {
    let open = open_calls.unwrap_or_default();
    if calls.offline_since.take().is_some() {
        abort_matching(
            ctx,
            cache,
            &mut calls.in_flight,
            "Call aborted: the Hub no longer waits for it",
            |id, _| !open.iter().any(|open_id| open_id == id),
        );
    }
    let mut lost = Vec::new();
    for id in open {
        if calls.in_flight.contains_key(id) {
            continue;
        }
        match cache.result(id) {
            Some(frame) => {
                let _ = out_tx.send(frame);
            }
            None => lost.push(id.clone()),
        }
    }
    if !lost.is_empty() {
        let _ = out_tx.send(Frame::LostCalls {
            m: ctx.config.machine_id.clone(),
            ids: lost,
        });
    }
}

async fn report_changed(receiver: &mut Option<watch::Receiver<Report>>) -> Option<Report> {
    let Some(receiver) = receiver else {
        return std::future::pending().await;
    };
    receiver.changed().await.ok()?;
    Some(receiver.borrow_and_update().clone())
}

async fn agent_usage_changed(receiver: &mut Option<watch::Receiver<u64>>) -> Option<u64> {
    let Some(receiver) = receiver else {
        return std::future::pending().await;
    };
    receiver.changed().await.ok()?;
    Some(*receiver.borrow_and_update())
}

fn send_agent_usage_if_due(
    ctx: &NodeContext,
    out_tx: &mpsc::UnboundedSender<Frame>,
    session: &mut AgentUsageSession,
) {
    let Some(link) = &ctx.config.agent_usage else {
        return;
    };
    if let Some(frame) = link.take_due_frame(&ctx.config.machine_id, session, now_unix_ms()) {
        let _ = out_tx.send(frame);
    }
}

/// `update_info` when the capability is new to this connection, otherwise the
/// running update's `update_status`.
fn send_report(
    ctx: &NodeContext,
    out_tx: &mpsc::UnboundedSender<Frame>,
    sent: &mut Report,
    report: Report,
) {
    let Some(capability) = &report.capability else {
        return;
    };
    let m = ctx.config.machine_id.clone();
    if sent.capability != report.capability {
        let _ = out_tx.send(Frame::UpdateInfo {
            m,
            remote: capability.remote,
            reason: capability.reason,
            target: capability.target.clone(),
            job: report.job.clone(),
        });
    } else if sent.job != report.job
        && let Some(job) = report.job.clone()
    {
        let _ = out_tx.send(Frame::UpdateStatus { m, job });
    }
    *sent = report;
}

fn build_status_frame(
    config: &NodeConfig,
    paused: bool,
    snapshot: &ToolSnapshot,
    hub_takes_file_relay: bool,
) -> Frame {
    if hub_takes_file_relay || !snapshot.tools.iter().any(|t| t.def.name == SHARE_FILE) {
        return Frame::Status {
            m: config.machine_id.clone(),
            paused,
            tools_hash: snapshot.tools_hash.clone(),
            tools: snapshot.tools.clone(),
        };
    }
    let tools: Vec<ToolDescriptor> = snapshot
        .tools
        .iter()
        .filter(|t| t.def.name != SHARE_FILE)
        .cloned()
        .collect();
    let tools_hash = compute_tools_hash(&tools);
    Frame::Status {
        m: config.machine_id.clone(),
        paused,
        tools_hash,
        tools,
    }
}

fn send_one_acp_event(
    out_tx: &mpsc::UnboundedSender<Frame>,
    machine_id: &str,
    sent: &mut HashMap<String, u64>,
    stored: crate::acp::hub::StoredEvent,
) {
    let last = sent.get(&stored.call_id).copied().unwrap_or(0);
    if stored.seq <= last {
        return;
    }
    sent.insert(stored.call_id.clone(), stored.seq);
    let _ = out_tx.send(Frame::CallEvent {
        m: machine_id.to_string(),
        id: stored.call_id,
        seq: stored.seq,
        ts: stored.ts,
        event: stored.event,
    });
}

fn replay_acp_events(
    out_tx: &mpsc::UnboundedSender<Frame>,
    machine_id: &str,
    sent: &mut HashMap<String, u64>,
) {
    for stored in crate::acp::hub::AcpHub::global().replay() {
        send_one_acp_event(out_tx, machine_id, sent, stored);
    }
}

async fn send_frame(ws: &mut NodeWsStream, frame: &Frame) -> Result<()> {
    let json = frame
        .to_json_string()
        .map_err(|err| anyhow!("could not serialize frame: {err}"))?;
    ws.send(Message::Text(json.into()))
        .await
        .map_err(|err| anyhow!("WebSocket send failed: {err}"))
}

/// The Hub refused this computer: its owner removed it.
#[derive(Debug)]
struct ComputerRemoved;

impl std::fmt::Display for ComputerRemoved {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the Hub no longer knows this computer")
    }
}

impl std::error::Error for ComputerRemoved {}

/// Also returns the pause state the first status frame reported.
async fn connect_and_authenticate(
    ctx: &NodeContext,
) -> Result<(NodeWsStream, watch::Receiver<u64>, bool)> {
    let connect = connect_outbound_ws(&ctx.config.ws_url, &ctx.config.proxy_mode);
    let (mut ws, _resolved_proxy) = tokio::time::timeout(ctx.config.connect_timeout, connect)
        .await
        .map_err(|_| anyhow!("connect timed out"))??;

    let hello = Frame::Hello {
        m: ctx.config.machine_id.clone(),
        hub_id: ctx.config.hub_id.clone(),
        platform: ctx.config.platform,
        node_version: ctx.config.node_version.clone(),
    };
    send_frame(&mut ws, &hello).await?;

    let incoming = tokio::time::timeout(ctx.config.handshake_timeout, ws.next())
        .await
        .map_err(|_| anyhow!("challenge timed out"))?;
    let text = match incoming {
        Some(Ok(Message::Text(text))) => text,
        Some(Ok(Message::Close(Some(close)))) if close.reason == "machine_not_active" => {
            return Err(ComputerRemoved.into());
        }
        Some(Ok(Message::Close(_))) | None => bail!("connection closed before challenge"),
        Some(Ok(_)) => {
            ctx.metrics
                .security_rejections
                .fetch_add(1, Ordering::SeqCst);
            bail!("expected text challenge frame");
        }
        Some(Err(err)) => bail!("WebSocket error before challenge: {err}"),
    };
    let nonce = match Frame::from_json_str(&text) {
        Ok(Frame::Challenge { nonce }) => nonce,
        Ok(_) => {
            ctx.metrics
                .security_rejections
                .fetch_add(1, Ordering::SeqCst);
            bail!("expected challenge frame");
        }
        Err(err) => {
            ctx.metrics
                .security_rejections
                .fetch_add(1, Ordering::SeqCst);
            bail!("invalid challenge frame: {err}");
        }
    };

    let sig = ctx
        .identity
        .sign_challenge(&nonce, &ctx.config.machine_id, &ctx.config.hub_id);
    send_frame(&mut ws, &Frame::Auth { sig }).await?;

    // Subscribe before taking the snapshot so no local policy change is missed.
    let mut policy_rx = ctx.policy.subscribe();
    let _ = policy_rx.borrow_and_update();
    let snapshot = ctx.policy.snapshot();
    let paused = ctx.metrics.is_paused();
    send_frame(
        &mut ws,
        &build_status_frame(&ctx.config, paused, &snapshot, false),
    )
    .await?;

    Ok((ws, policy_rx, paused))
}

struct InFlightCall {
    fingerprint: String,
    bot_id: String,
    bot: String,
    origin: Origin,
    tool_name: String,
    argument_summary: String,
    started: Instant,
    deadline: Option<Instant>,
    cancel: CancelToken,
    join: JoinHandle<()>,
    duplicate_waiters: usize,
    /// Held while the call runs so an update waits for it.
    _work: Option<WorkGuard>,
}

struct CallCompletion {
    call_id: String,
    outcome: ExecutionOutcome,
}

#[allow(clippy::too_many_arguments)]
fn write_audit_with_result(
    ctx: &NodeContext,
    bot: &str,
    origin: Origin,
    call_id: &str,
    tool: &str,
    argument_summary: &str,
    local_decision: &str,
    result: &str,
    duration_ms: u64,
    error: Option<&str>,
) {
    let record = AuditRecord {
        timestamp: ctx.audit.now_ms(),
        bot: bot.to_string(),
        origin,
        call_id: call_id.to_string(),
        tool: tool.to_string(),
        argument_summary: argument_summary.to_string(),
        local_decision: local_decision.to_string(),
        result: result.to_string(),
        duration_ms,
        error: error.map(str::to_string),
    };
    if let Err(err) = ctx.audit.append(&record) {
        eprintln!("tinybots: could not append audit record: {err}");
    }
}

#[allow(clippy::too_many_arguments)]
fn write_audit(
    ctx: &NodeContext,
    bot: &str,
    origin: Origin,
    call_id: &str,
    tool: &str,
    argument_summary: &str,
    local_decision: &str,
    status: ResultStatus,
    duration_ms: u64,
    error: Option<&str>,
) {
    write_audit_with_result(
        ctx,
        bot,
        origin,
        call_id,
        tool,
        argument_summary,
        local_decision,
        status_label(status),
        duration_ms,
        error,
    );
}

fn build_simple_result(
    ctx: &NodeContext,
    call_id: &str,
    status: ResultStatus,
    error: Option<String>,
) -> Frame {
    Frame::Result {
        m: ctx.config.machine_id.clone(),
        id: call_id.to_string(),
        status,
        ms: 0,
        mcp: None,
        error,
    }
}

/// Gives a cooperative executor a short grace period to observe the
/// cancellation token, then aborts the future if it ignores cancellation.
fn spawn_cancel_reaper(mut join: JoinHandle<()>) {
    if join.is_finished() {
        return;
    }
    tokio::spawn(async move {
        tokio::select! {
            _ = &mut join => {}
            _ = tokio::time::sleep(Duration::from_millis(100)) => join.abort(),
        }
    });
}

fn finalize_call(
    ctx: &NodeContext,
    cache: &mut ResultCache,
    out_tx: &mpsc::UnboundedSender<Frame>,
    call_id: String,
    meta: InFlightCall,
    outcome: ExecutionOutcome,
) {
    finalize_call_with_audit_label(ctx, cache, out_tx, call_id, meta, outcome, None);
}

fn finalize_call_with_audit_label(
    ctx: &NodeContext,
    cache: &mut ResultCache,
    out_tx: &mpsc::UnboundedSender<Frame>,
    call_id: String,
    meta: InFlightCall,
    outcome: ExecutionOutcome,
    audit_result: Option<&str>,
) {
    let outcome_status = outcome.status;
    ctx.metrics.remove_active_bot(&meta.bot_id);
    let InFlightCall {
        fingerprint,
        bot,
        origin,
        tool_name,
        argument_summary,
        started,
        duplicate_waiters,
        join,
        ..
    } = meta;
    let ms = started.elapsed().as_millis() as u64;
    let mcp = outcome.mcp.map(|mut resp| {
        resp.id = Some(JsonRpcId::String(call_id.clone()));
        resp
    });
    let raw_frame = Frame::Result {
        m: ctx.config.machine_id.clone(),
        id: call_id.clone(),
        status: outcome.status,
        ms,
        mcp,
        error: outcome.error,
    };
    let (frame, json) = encode_result_with_cap(raw_frame, ctx.config.max_result_frame_bytes);
    let (final_status, final_error) = match &frame {
        Frame::Result { status, error, .. } => (*status, error.clone()),
        _ => (outcome.status, None),
    };
    if final_status == ResultStatus::TooLarge {
        ctx.metrics.calls_too_large.fetch_add(1, Ordering::SeqCst);
    }
    cache.store(
        call_id.clone(),
        fingerprint,
        frame.clone(),
        json.len(),
        Instant::now(),
    );
    let audit_result = match audit_result {
        Some(label) if final_status == outcome_status => label,
        _ => status_label(final_status),
    };
    write_audit_with_result(
        ctx,
        &bot,
        origin,
        &call_id,
        &tool_name,
        &argument_summary,
        "allow",
        audit_result,
        ms,
        final_error.as_deref(),
    );
    spawn_cancel_reaper(join);
    let sends = 1 + duplicate_waiters;
    for _ in 0..sends {
        let _ = out_tx.send(frame.clone());
    }
    if duplicate_waiters > 0 {
        ctx.metrics
            .duplicates_replayed
            .fetch_add(duplicate_waiters as u64, Ordering::SeqCst);
    }
}

fn finish_call(
    ctx: &NodeContext,
    cache: &mut ResultCache,
    out_tx: &mpsc::UnboundedSender<Frame>,
    in_flight: &mut HashMap<String, InFlightCall>,
    done: CallCompletion,
) {
    // A call that was already cancelled, timed out or stopped has no entry.
    if let Some(call) = in_flight.remove(&done.call_id) {
        ctx.metrics.calls_executed.fetch_add(1, Ordering::SeqCst);
        finalize_call(ctx, cache, out_tx, done.call_id, call, done.outcome);
    }
}

fn expire_calls(
    ctx: &NodeContext,
    cache: &mut ResultCache,
    out_tx: &mpsc::UnboundedSender<Frame>,
    in_flight: &mut HashMap<String, InFlightCall>,
) {
    let now = Instant::now();
    let expired_ids: Vec<String> = in_flight
        .iter()
        .filter(|(_, call)| call.deadline.is_some_and(|deadline| now >= deadline))
        .map(|(id, _)| id.clone())
        .collect();
    for id in expired_ids {
        if let Some(call) = in_flight.remove(&id) {
            call.cancel.cancel();
            ctx.metrics.calls_timeout.fetch_add(1, Ordering::SeqCst);
            finalize_call(
                ctx,
                cache,
                out_tx,
                id,
                call,
                ExecutionOutcome::error(ResultStatus::Timeout, "Deadline exceeded"),
            );
        }
    }
}

fn stop_in_flight_paused(
    ctx: &NodeContext,
    cache: &mut ResultCache,
    out_tx: &mpsc::UnboundedSender<Frame>,
    in_flight: &mut HashMap<String, InFlightCall>,
) -> usize {
    let ids: Vec<String> = in_flight.keys().cloned().collect();
    let mut stopped = 0usize;
    for id in ids {
        if let Some(call) = in_flight.remove(&id) {
            call.cancel.cancel();
            finalize_call_with_audit_label(
                ctx,
                cache,
                out_tx,
                id,
                call,
                ExecutionOutcome::error(
                    ResultStatus::Cancelled,
                    "Stopped while running on this computer; the call may have partly finished and tinybots is now paused. Press Resume to accept calls",
                ),
                Some("stopped"),
            );
            stopped += 1;
        }
    }
    stopped
}

fn abort_in_flight(
    ctx: &NodeContext,
    cache: &mut ResultCache,
    in_flight: &mut HashMap<String, InFlightCall>,
    error: &str,
) -> usize {
    abort_matching(ctx, cache, in_flight, error, |_, _| true)
}

fn abort_matching(
    ctx: &NodeContext,
    cache: &mut ResultCache,
    in_flight: &mut HashMap<String, InFlightCall>,
    error: &str,
    matches: impl Fn(&str, &InFlightCall) -> bool,
) -> usize {
    let ids: Vec<String> = in_flight
        .iter()
        .filter(|(id, call)| matches(id, call))
        .map(|(id, _)| id.clone())
        .collect();
    let mut aborted = 0usize;
    for id in ids {
        if let Some(call) = in_flight.remove(&id) {
            call.cancel.cancel();
            ctx.metrics.remove_active_bot(&call.bot_id);
            spawn_cancel_reaper(call.join);
            let ms = call.started.elapsed().as_millis() as u64;
            cache.store_tombstone(id.clone(), call.fingerprint.clone(), Instant::now());
            write_audit(
                ctx,
                &call.bot,
                call.origin,
                &id,
                &call.tool_name,
                &call.argument_summary,
                "allow",
                ResultStatus::Cancelled,
                ms,
                Some(error),
            );
            aborted += 1;
        }
    }
    aborted
}

async fn run_single_session(
    ctx: &NodeContext,
    cache: &mut ResultCache,
    calls: &mut Calls,
    cmd_rx: &mut mpsc::UnboundedReceiver<ControlCmd>,
) -> SessionExit {
    let connect = connect_and_authenticate(ctx);
    tokio::pin!(connect);
    let connected = tokio::select! {
        connected = &mut connect => connected,
        () = mind_calls_offline(ctx, cache, calls, cmd_rx) => {
            // Stop the work at once; the half-made connection still ends in order.
            abort_in_flight(
                ctx,
                cache,
                &mut calls.in_flight,
                "Call aborted: tinybots stopped",
            );
            let _ = connect.await;
            return SessionExit::Shutdown;
        }
    };
    let (mut ws, mut policy_rx, reported_paused) = match connected {
        Ok(connected) => connected,
        Err(err) => {
            if err.is::<ComputerRemoved>() {
                abort_in_flight(
                    ctx,
                    cache,
                    &mut calls.in_flight,
                    "Call aborted: this computer was removed",
                );
            }
            return SessionExit::Disconnected {
                was_authenticated: false,
            };
        }
    };
    ctx.metrics.connected.store(true, Ordering::SeqCst);
    ctx.metrics.connect_count.fetch_add(1, Ordering::SeqCst);

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Frame>();
    // Paused or resumed while the connection was being made.
    if ctx.metrics.is_paused() != reported_paused {
        let _ = out_tx.send(build_status_frame(
            &ctx.config,
            ctx.metrics.is_paused(),
            &ctx.policy.snapshot(),
            false,
        ));
    }
    // This Hub waits for running calls when the connection drops.
    let mut hub_waits_for_calls = false;
    let mut lost_connection = "connection closed";
    let mut oldest_unanswered_ping: Option<Instant> = None;
    let mut last_ping_sent_at = Instant::now();
    let mut policy_watch_open = true;
    // Nothing about updates or agent usage is sent until the Hub says it
    // understands them: an older Hub closes the connection on unknown frames.
    let mut hub_takes_updates = false;
    let mut hub_takes_agent_usage = false;
    let mut hub_takes_file_relay = false;
    // ACP live activity is only sent after the Hub advertises `agent_acp`.
    let mut hub_takes_agent_acp = false;
    let mut hub_takes_machine_report = false;
    let mut machine_report_task: Option<tokio::task::JoinHandle<()>> = None;
    let mut acp_sent: HashMap<String, u64> = HashMap::new();
    let mut acp_events_rx = crate::acp::hub::AcpHub::global().subscribe();
    crate::acp::hub::set_hub_accepts_events(false);
    let mut report_rx = ctx.config.update.as_ref().map(|link| link.subscribe());
    let mut sent_report = Report::default();
    let mut agent_usage_rx = ctx.config.agent_usage.as_ref().map(|link| link.subscribe());
    let mut agent_usage_session = AgentUsageSession::default();
    let mut tick = tokio::time::interval(Duration::from_millis(20));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let exit = loop {
        tokio::select! {
            ev = acp_events_rx.recv() => {
                match ev {
                    Ok(stored) => {
                        if hub_takes_agent_acp {
                            send_one_acp_event(&out_tx, &ctx.config.machine_id, &mut acp_sent, stored);
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        if hub_takes_agent_acp {
                            replay_acp_events(&out_tx, &ctx.config.machine_id, &mut acp_sent);
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {}
                }
            }
            Some(out_frame) = out_rx.recv() => {
                if send_frame(&mut ws, &out_frame).await.is_err() {
                    break SessionExit::Disconnected { was_authenticated: true };
                }
            }
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(ControlCmd::Shutdown) | None => {
                        let _ = ws.close(None).await;
                        break SessionExit::Shutdown;
                    }
                    Some(ControlCmd::ForceDisconnect) => {
                        let _ = ws.close(None).await;
                        break SessionExit::Disconnected { was_authenticated: true };
                    }
                    Some(ControlCmd::SetPaused(paused)) => {
                        ctx.metrics.set_paused(paused);
                        if paused {
                            if let Some(relay) = &ctx.file_relay {
                                relay.cancel_all_paused();
                            }
                            stop_in_flight_paused(ctx, cache, &out_tx, &mut calls.in_flight);
                        }
                        let snapshot = ctx.policy.snapshot();
                        let _ = out_tx.send(build_status_frame(
                            &ctx.config,
                            paused,
                            &snapshot,
                            hub_takes_file_relay && ctx.file_relay.is_some(),
                        ));
                    }
                }
            }
            incoming = ws.next() => {
                let msg = match incoming {
                    Some(Ok(m)) => m,
                    _ => break SessionExit::Disconnected { was_authenticated: true },
                };
                match msg {
                    Message::Text(text) => {
                        let Ok(frame) = Frame::from_json_str(&text) else {
                            ctx.metrics.security_rejections.fetch_add(1, Ordering::SeqCst);
                            continue;
                        };
                        if let Err(rejection) = validate_authenticated_inbound(&frame, &ctx.config.machine_id) {
                            ctx.metrics.security_rejections.fetch_add(1, Ordering::SeqCst);
                            if rejection.is_connection_fatal() {
                                let _ = ws.close(None).await;
                                break SessionExit::Disconnected { was_authenticated: true };
                            }
                            continue;
                        }
                        match frame {
                            Frame::Pong { .. } => {
                                oldest_unanswered_ping = None;
                                ctx.metrics.pongs_received.fetch_add(1, Ordering::SeqCst);
                            }
                            Frame::Ping { ts } => {
                                oldest_unanswered_ping = None;
                                let _ = out_tx.send(Frame::Pong { ts });
                            }
                            Frame::HubFeatures {
                                remote_update,
                                agent_usage,
                                open_calls,
                                file_relay,
                                agent_acp,
                                machine_report,
                            } => {
                                hub_waits_for_calls = open_calls.is_some();
                                reconcile_calls(ctx, cache, &out_tx, calls, open_calls.as_deref());
                                hub_takes_updates = remote_update;
                                if remote_update && let Some(link) = &ctx.config.update {
                                    send_report(ctx, &out_tx, &mut sent_report, link.report());
                                }
                                hub_takes_agent_usage = agent_usage.unwrap_or(false);
                                if hub_takes_agent_usage {
                                    send_agent_usage_if_due(ctx, &out_tx, &mut agent_usage_session);
                                }
                                let next_file_relay = file_relay.unwrap_or(false);
                                if next_file_relay != hub_takes_file_relay {
                                    hub_takes_file_relay = next_file_relay;
                                    let snapshot = ctx.policy.snapshot();
                                    let _ = out_tx.send(build_status_frame(
                                        &ctx.config,
                                        ctx.metrics.is_paused(),
                                        &snapshot,
                                        hub_takes_file_relay && ctx.file_relay.is_some(),
                                    ));
                                }
                                let next_agent_acp = agent_acp.unwrap_or(false);
                                if next_agent_acp != hub_takes_agent_acp {
                                    hub_takes_agent_acp = next_agent_acp;
                                    crate::acp::hub::set_hub_accepts_events(next_agent_acp);
                                }
                                if hub_takes_agent_acp {
                                    replay_acp_events(
                                        &out_tx,
                                        &ctx.config.machine_id,
                                        &mut acp_sent,
                                    );
                                }
                                let next_machine_report = machine_report.unwrap_or(false);
                                if next_machine_report && !hub_takes_machine_report {
                                    hub_takes_machine_report = true;
                                    if let Some(link) = ctx.config.machine_report.clone() {
                                        let machine_id = ctx.config.machine_id.clone();
                                        let out_tx_clone = out_tx.clone();
                                        machine_report_task = Some(tokio::spawn(async move {
                                            let mut interval =
                                                tokio::time::interval(link.refresh_interval());
                                            interval.set_missed_tick_behavior(
                                                tokio::time::MissedTickBehavior::Delay,
                                            );
                                            loop {
                                                interval.tick().await;
                                                if out_tx_clone.is_closed() {
                                                    break;
                                                }
                                                let frame = link.build_frame(&machine_id).await;
                                                if out_tx_clone.send(frame).is_err() {
                                                    break;
                                                }
                                            }
                                        }));
                                    }
                                } else if !next_machine_report && hub_takes_machine_report {
                                    hub_takes_machine_report = false;
                                    if let Some(task) = machine_report_task.take() {
                                        task.abort();
                                    }
                                }
                            }
                            Frame::CallControl { id, action, .. } => {
                                if hub_takes_agent_acp {
                                    let _ = crate::acp::hub::AcpHub::global().control(&id, action);
                                }
                            }
                            Frame::FileFetch {
                                req_id,
                                file_id,
                                upload_url,
                                token,
                                range,
                            } => {
                                if hub_takes_file_relay {
                                    if ctx.metrics.is_paused() {
                                        send_file_error(
                                            &out_tx,
                                            &req_id,
                                            tinybots_protocol::FileErrorCode::Forbidden,
                                            ERR_MSG_PAUSED,
                                            None,
                                        );
                                    } else if let Some(relay) = &ctx.file_relay {
                                        relay.spawn_fetch(
                                            FileFetchRequest {
                                                req_id,
                                                file_id,
                                                upload_url,
                                                token,
                                                range,
                                            },
                                            out_tx.clone(),
                                        );
                                    } else {
                                        send_file_error(
                                            &out_tx,
                                            &req_id,
                                            tinybots_protocol::FileErrorCode::NotFound,
                                            ERR_MSG_NOT_FOUND,
                                            None,
                                        );
                                    }
                                }
                            }
                            Frame::FileCancel { req_id } => {
                                if let Some(relay) = &ctx.file_relay {
                                    relay.cancel(&req_id);
                                }
                            }
                            Frame::Update { id, version, .. } => {
                                if hub_takes_updates && let Some(link) = &ctx.config.update {
                                    link.request(id, version);
                                }
                            }
                            Frame::Revoked { .. } => {
                                if let Some(relay) = &ctx.file_relay {
                                    relay.cancel_all();
                                }
                                if let Some(registry) = &ctx.config.file_registry {
                                    let _ = registry.clear();
                                }
                                abort_in_flight(ctx, cache, &mut calls.in_flight, "Call aborted: machine revoked");
                                let _ = ctx.key_store.delete_private_key();
                                if let Some(path) = &ctx.config.credentials_path {
                                    let _ = std::fs::remove_file(path);
                                }
                                ctx.metrics.revoked.store(true, Ordering::SeqCst);
                                let _ = ws.close(None).await;
                                break SessionExit::Revoked;
                            }
                            Frame::Cancel { id, .. } => {
                                if let Some(call) = calls.in_flight.remove(&id) {
                                    call.cancel.cancel();
                                    ctx.metrics.calls_cancelled.fetch_add(1, Ordering::SeqCst);
                                    finalize_call(
                                        ctx,
                                        cache,
                                        &out_tx,
                                        id,
                                        call,
                                        ExecutionOutcome::error(ResultStatus::Cancelled, "Cancelled by Hub"),
                                    );
                                }
                            }
                            Frame::Call { id, bot, bot_name, bot_avatar, origin, deadline_ms, mcp, .. } => {
                                handle_call(
                                    ctx,
                                    cache,
                                    &out_tx,
                                    &calls.done_tx,
                                    &mut calls.in_flight,
                                    id,
                                    bot,
                                    bot_name,
                                    bot_avatar,
                                    origin,
                                    deadline_ms,
                                    mcp,
                                    hub_takes_file_relay && ctx.file_relay.is_some(),
                                    &mut oldest_unanswered_ping,
                                    &mut last_ping_sent_at,
                                );
                            }
                            _ => {}
                        }
                    }
                    Message::Close(_) => break SessionExit::Disconnected { was_authenticated: true },
                    Message::Ping(payload) => {
                        let _ = ws.send(Message::Pong(payload)).await;
                    }
                    Message::Pong(_) => {
                        oldest_unanswered_ping = None;
                    }
                    _ => {}
                }
            }
            Some(done) = calls.done_rx.recv() => {
                finish_call(ctx, cache, &out_tx, &mut calls.in_flight, done);
            }
            _ = tick.tick() => {
                let now = Instant::now();
                expire_calls(ctx, cache, &out_tx, &mut calls.in_flight);
                // Only until the Hub has said which calls it still waits for.
                drop_calls_kept_too_long(ctx, cache, calls);

                let has_in_flight = !calls.in_flight.is_empty();
                if let Some(sent_at) = oldest_unanswered_ping {
                    let timeout = if has_in_flight {
                        ctx.config.heartbeat_abort_timeout
                    } else {
                        ctx.config.idle_heartbeat_timeout
                    };
                    if now.duration_since(sent_at) >= timeout {
                        lost_connection = "heartbeat lost";
                        let _ = ws.close(None).await;
                        break SessionExit::Disconnected { was_authenticated: true };
                    }
                }

                if hub_takes_agent_usage
                    && let Some(link) = &ctx.config.agent_usage
                    && link.has_deferred(&agent_usage_session, now_unix_ms())
                {
                    send_agent_usage_if_due(ctx, &out_tx, &mut agent_usage_session);
                }

                let interval = if has_in_flight {
                    ctx.config.active_heartbeat
                } else {
                    ctx.config.idle_heartbeat
                };
                if now.duration_since(last_ping_sent_at) >= interval {
                    // Always static `{"t":"ping"}` with no `ts` (v7 §11 / Phase 0).
                    let _ = out_tx.send(Frame::Ping { ts: None });
                    last_ping_sent_at = now;
                    if oldest_unanswered_ping.is_none() {
                        oldest_unanswered_ping = Some(now);
                    }
                }
            }
            changed = report_changed(&mut report_rx), if hub_takes_updates => {
                match changed {
                    Some(report) => send_report(ctx, &out_tx, &mut sent_report, report),
                    None => report_rx = None,
                }
            }
            changed = agent_usage_changed(&mut agent_usage_rx), if hub_takes_agent_usage => {
                match changed {
                    Some(_) => send_agent_usage_if_due(ctx, &out_tx, &mut agent_usage_session),
                    None => agent_usage_rx = None,
                }
            }
            res = policy_rx.changed(), if policy_watch_open => {
                match res {
                    Ok(()) => {
                        if let Some(relay) = &ctx.file_relay
                            && relay.active_count() > 0
                        {
                            let relay = Arc::clone(relay);
                            let settings_path = ctx.config.settings_path.clone();
                            let home_dir = ctx.config.home_dir.clone();
                            let _ = tokio::task::spawn_blocking(move || {
                                let settings = match &settings_path {
                                    Some(path) => match load_settings(path) {
                                        state if state.valid => state.settings,
                                        _ => Settings::all_off(),
                                    },
                                    None => Settings::all_off(),
                                };
                                let config_dir = settings_path
                                    .as_deref()
                                    .and_then(|p| p.parent())
                                    .filter(|p| !p.as_os_str().is_empty());
                                relay.cancel_denied_by_policy(
                                    &settings,
                                    home_dir.as_deref(),
                                    config_dir,
                                );
                            });
                        }
                        let snapshot = ctx.policy.snapshot();
                        let _ = out_tx.send(build_status_frame(
                            &ctx.config,
                            ctx.metrics.is_paused(),
                            &snapshot,
                            hub_takes_file_relay && ctx.file_relay.is_some(),
                        ));
                    }
                    Err(_) => policy_watch_open = false,
                }
            }
        }
    };

    if let Some(task) = machine_report_task.take() {
        task.abort();
    }
    if let Some(relay) = &ctx.file_relay {
        relay.cancel_all();
    }
    let error = format!("Call aborted: {lost_connection}");
    let dropped = matches!(exit, SessionExit::Disconnected { .. });
    let aborted = if dropped && (hub_waits_for_calls || calls.offline_since.is_some()) {
        calls.offline_since.get_or_insert_with(Instant::now);
        let tools = ctx.policy.snapshot().tools;
        abort_matching(ctx, cache, &mut calls.in_flight, &error, |_, call| {
            // The screen may change while nobody watches, so it never waits.
            !tools
                .iter()
                .any(|tool| tool.def.name == call.tool_name && tool.kind != ToolKind::Screen)
        })
    } else {
        abort_in_flight(ctx, cache, &mut calls.in_flight, &error)
    };
    if lost_connection == "heartbeat lost" {
        ctx.metrics
            .calls_aborted_heartbeat
            .fetch_add(aborted as u64, Ordering::SeqCst);
    }
    exit
}

#[allow(clippy::too_many_arguments)]
fn handle_call(
    ctx: &NodeContext,
    cache: &mut ResultCache,
    out_tx: &mpsc::UnboundedSender<Frame>,
    done_tx: &mpsc::UnboundedSender<CallCompletion>,
    in_flight: &mut HashMap<String, InFlightCall>,
    id: String,
    bot: String,
    bot_name: Option<String>,
    bot_avatar: Option<String>,
    origin: Origin,
    deadline_ms: Option<u64>,
    mcp: McpToolsCallRequest,
    hub_takes_file_relay: bool,
    oldest_unanswered_ping: &mut Option<Instant>,
    last_ping_sent_at: &mut Instant,
) {
    let tool_name = mcp.params.name.clone();
    let arguments = mcp.params.arguments.clone();
    let summary = argument_summary(&tool_name, arguments.as_ref());
    let fingerprint = call_fingerprint(&bot, origin, deadline_ms, &mcp);
    let bot_display = display_bot_name(&bot, bot_name.as_deref());
    let now = Instant::now();

    if ctx.metrics.is_paused() {
        ctx.metrics.calls_paused.fetch_add(1, Ordering::SeqCst);
        let error = "tinybots is paused on this computer; the call was refused before it started and was not run. Press Resume to accept calls".to_string();
        write_audit(
            ctx,
            &bot_display,
            origin,
            &id,
            &tool_name,
            &summary,
            "reject",
            ResultStatus::Paused,
            0,
            Some(&error),
        );
        let _ = out_tx.send(build_simple_result(
            ctx,
            &id,
            ResultStatus::Paused,
            Some(error),
        ));
        return;
    }

    match cache.lookup(&id, &fingerprint, now) {
        CacheLookup::Cached(frame) => {
            let frame = *frame;
            ctx.metrics
                .duplicates_replayed
                .fetch_add(1, Ordering::SeqCst);
            let (status, error) = match &frame {
                Frame::Result { status, error, .. } => (*status, error.clone()),
                _ => (ResultStatus::Ok, None),
            };
            write_audit(
                ctx,
                &bot_display,
                origin,
                &id,
                &tool_name,
                &summary,
                "dedup",
                status,
                0,
                error.as_deref(),
            );
            let _ = out_tx.send(frame);
            return;
        }
        CacheLookup::Tombstone => {
            let error = "Duplicate call_id: cached result was evicted from bounded memory; not re-executing".to_string();
            write_audit(
                ctx,
                &bot_display,
                origin,
                &id,
                &tool_name,
                &summary,
                "reject",
                ResultStatus::RejectedLocal,
                0,
                Some(&error),
            );
            let _ = out_tx.send(build_simple_result(
                ctx,
                &id,
                ResultStatus::RejectedLocal,
                Some(error),
            ));
            return;
        }
        CacheLookup::Conflict => {
            let error = "call_id already used with different content".to_string();
            write_audit(
                ctx,
                &bot_display,
                origin,
                &id,
                &tool_name,
                &summary,
                "reject",
                ResultStatus::RejectedLocal,
                0,
                Some(&error),
            );
            let _ = out_tx.send(build_simple_result(
                ctx,
                &id,
                ResultStatus::RejectedLocal,
                Some(error),
            ));
            return;
        }
        CacheLookup::Miss => {}
    }

    if let Some(existing) = in_flight.get_mut(&id) {
        if existing.fingerprint != fingerprint {
            let error = "call_id already in flight with different content".to_string();
            write_audit(
                ctx,
                &bot_display,
                origin,
                &id,
                &tool_name,
                &summary,
                "reject",
                ResultStatus::RejectedLocal,
                0,
                Some(&error),
            );
            let _ = out_tx.send(build_simple_result(
                ctx,
                &id,
                ResultStatus::RejectedLocal,
                Some(error),
            ));
        } else {
            existing.duplicate_waiters += 1;
        }
        return;
    }

    // Gate `share_file` on `hub_features.file_relay === true`.
    if tool_name == SHARE_FILE && !hub_takes_file_relay {
        ctx.metrics
            .calls_rejected_local
            .fetch_add(1, Ordering::SeqCst);
        let reason = "File relay is not enabled on this Hub";
        write_audit(
            ctx,
            &bot_display,
            origin,
            &id,
            &tool_name,
            &summary,
            "reject",
            ResultStatus::RejectedLocal,
            0,
            Some(reason),
        );
        let _ = out_tx.send(build_simple_result(
            ctx,
            &id,
            ResultStatus::RejectedLocal,
            Some(reason.to_string()),
        ));
        return;
    }

    // Every call is judged by the local policy at execution time (v7 §5.2, §9.1).
    let decision = ctx.policy.evaluate(&tool_name, arguments.as_ref());
    if let Decision::Reject { reason } = decision {
        ctx.metrics
            .calls_rejected_local
            .fetch_add(1, Ordering::SeqCst);
        write_audit(
            ctx,
            &bot_display,
            origin,
            &id,
            &tool_name,
            &summary,
            "reject",
            ResultStatus::RejectedLocal,
            0,
            Some(&reason),
        );
        let _ = out_tx.send(build_simple_result(
            ctx,
            &id,
            ResultStatus::RejectedLocal,
            Some(reason),
        ));
        // A stale Hub tool-list cache causes at most one rejected call; report the current list now.
        let snapshot = ctx.policy.snapshot();
        let _ = out_tx.send(build_status_frame(
            &ctx.config,
            ctx.metrics.is_paused(),
            &snapshot,
            hub_takes_file_relay,
        ));
        return;
    }

    // Local tool concurrency is configurable from 1 to 64; clamp defensively
    // against a policy reporting something above the ceiling.
    let limit = ctx.policy.concurrency();
    if limit == 0 || in_flight.len() >= limit.min(crate::permissions::settings::MAX_CONCURRENCY) {
        ctx.metrics.calls_busy.fetch_add(1, Ordering::SeqCst);
        let error = "Local concurrency limit reached".to_string();
        write_audit(
            ctx,
            &bot_display,
            origin,
            &id,
            &tool_name,
            &summary,
            "reject",
            ResultStatus::Busy,
            0,
            Some(&error),
        );
        let _ = out_tx.send(build_simple_result(
            ctx,
            &id,
            ResultStatus::Busy,
            Some(error),
        ));
        return;
    }

    cache.prune(now);
    if cache.len() + in_flight.len() >= ctx.config.dedup_max_entries {
        ctx.metrics.calls_busy.fetch_add(1, Ordering::SeqCst);
        let error = "Local idempotency cache is full; retry later".to_string();
        write_audit(
            ctx,
            &bot_display,
            origin,
            &id,
            &tool_name,
            &summary,
            "reject",
            ResultStatus::Busy,
            0,
            Some(&error),
        );
        let _ = out_tx.send(build_simple_result(
            ctx,
            &id,
            ResultStatus::Busy,
            Some(error),
        ));
        return;
    }

    let work = match ctx.config.update.as_ref().map(|link| link.gate.enter()) {
        Some(None) => {
            ctx.metrics.calls_busy.fetch_add(1, Ordering::SeqCst);
            let error = INSTALLING_REFUSAL.to_string();
            write_audit(
                ctx,
                &bot_display,
                origin,
                &id,
                &tool_name,
                &summary,
                "reject",
                ResultStatus::Busy,
                0,
                Some(&error),
            );
            let _ = out_tx.send(build_simple_result(
                ctx,
                &id,
                ResultStatus::Busy,
                Some(error),
            ));
            return;
        }
        Some(guard) => guard,
        None => None,
    };

    // The first allowed call after a long quiet period tells the person at this
    // computer that a bot has started (v7 §5.1). Refused, paused, busy,
    // duplicate and replayed calls return above and never raise a notice. The
    // notice carries the bot's display name only and never blocks the call.
    ctx.notices.record_action(&bot_display);

    if in_flight.is_empty() {
        // An idle ping may still be outstanding; start a fresh active window now.
        *oldest_unanswered_ping = None;
        *last_ping_sent_at = now.checked_sub(ctx.config.active_heartbeat).unwrap_or(now);
    }

    let cancel = CancelToken::new();
    let request = ExecutionRequest {
        call_id: id.clone(),
        bot: bot.clone(),
        bot_name: bot_display.clone(),
        origin,
        tool_name: tool_name.clone(),
        arguments,
        mcp,
        cancel: cancel.clone(),
    };
    let executor = Arc::clone(&ctx.executor);
    let done_tx_task = done_tx.clone();
    let task_call_id = id.clone();
    let join = tokio::spawn(async move {
        let outcome = executor.execute(request).await;
        let _ = done_tx_task.send(CallCompletion {
            call_id: task_call_id,
            outcome,
        });
    });
    let deadline = deadline_ms.and_then(|ms| now.checked_add(Duration::from_millis(ms)));
    ctx.metrics
        .add_active_bot(&bot, &bot_display, bot_avatar.as_deref());
    in_flight.insert(
        id,
        InFlightCall {
            fingerprint,
            bot_id: bot,
            bot: bot_display,
            origin,
            tool_name,
            argument_summary: summary,
            started: now,
            deadline,
            cancel,
            join,
            duplicate_waiters: 0,
            _work: work,
        },
    );
    ctx.metrics.calls_started.fetch_add(1, Ordering::SeqCst);
}

/// Helper used by integration tests to build a tool descriptor.
pub fn sample_tool(
    name: &str,
    description: &str,
    kind: tinybots_protocol::ToolKind,
    readonly: bool,
) -> ToolDescriptor {
    let mut props = serde_json::Map::new();
    props.insert("x".to_string(), serde_json::json!({ "type": "number" }));
    let mut schema = serde_json::Map::new();
    schema.insert("type".to_string(), serde_json::json!("object"));
    schema.insert("properties".to_string(), serde_json::Value::Object(props));
    ToolDescriptor {
        def: tinybots_protocol::McpToolDefinition {
            name: name.to_string(),
            description: Some(description.to_string()),
            input_schema: schema,
            extra: Default::default(),
        },
        kind,
        readonly,
    }
}

/// Helper used by integration tests to build an MCP `tools/call` request.
pub fn dummy_call_request(
    tool_name: &str,
    arguments: serde_json::Map<String, serde_json::Value>,
) -> McpToolsCallRequest {
    McpToolsCallRequest {
        jsonrpc: "2.0".to_string(),
        id: JsonRpcId::Number(1),
        method: "tools/call".to_string(),
        params: tinybots_protocol::McpToolsCallParams {
            name: tool_name.to_string(),
            arguments: Some(arguments),
            extra: Default::default(),
        },
        extra: Default::default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presence_lists_the_newest_bot_first_and_keeps_it_after_its_call() {
        let metrics = NodeMetrics::default();
        metrics.add_active_bot("b1", "Sunny", Some("mint-deep"));
        metrics.add_active_bot("b2", "Pip", None);
        metrics.remove_active_bot("b1");

        let presence = metrics.bot_presence();
        let ids: Vec<&str> = presence.iter().map(|bot| bot.id.as_str()).collect();
        assert_eq!(ids, ["b2", "b1"]);
        assert!(presence[0].busy);
        assert!(!presence[1].busy);
        assert_eq!(presence[1].avatar.as_deref(), Some("mint-deep"));
        // A finished bot no longer counts as working for the tray.
        assert_eq!(metrics.active_bots(), ["Pip"]);
    }

    #[test]
    fn bot_display_name_falls_back_and_limits_length() {
        assert_eq!(display_bot_name("bot_c198", None), "bot_c198");
        assert_eq!(display_bot_name("bot_c198", Some("  Sunny  ")), "Sunny");
        assert_eq!(display_bot_name("bot_c198", Some(" \n\t ")), "bot_c198");
        assert_eq!(display_bot_name("bot_c198", Some("A\nB\0C")), "A B C");
        let long = "x".repeat(200);
        assert_eq!(
            display_bot_name("bot_c198", Some(&long)).chars().count(),
            MAX_BOT_NAME_CHARS
        );
    }

    #[test]
    fn backoff_is_exponential_and_jittered() {
        let initial = Duration::from_millis(100);
        let max = Duration::from_millis(1000);
        assert_eq!(
            backoff_delay(0, initial, max, 0.0),
            Duration::from_millis(50)
        );
        assert_eq!(
            backoff_delay(0, initial, max, 1.0),
            Duration::from_millis(100)
        );
        assert_eq!(
            backoff_delay(1, initial, max, 1.0),
            Duration::from_millis(200)
        );
        assert_eq!(
            backoff_delay(2, initial, max, 1.0),
            Duration::from_millis(400)
        );
        assert_eq!(
            backoff_delay(10, initial, max, 1.0),
            Duration::from_millis(1000)
        );
        assert_eq!(
            backoff_delay(10, initial, max, 0.0),
            Duration::from_millis(500)
        );
    }
}
