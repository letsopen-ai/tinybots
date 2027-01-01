//! Outbound HTTP streaming uploader for computer file relay.
//!
//! File bytes never travel over the WebSocket. The Hub sends a tiny `file_fetch`
//! control frame with a single-use token and an `upload_url` that must match
//! this node's paired Hub origin. The node re-authorizes the stored local path
//! against live `settings.toml`, opens the file safely (with `O_NONBLOCK` on Unix
//! so a replaced FIFO cannot hang a worker), re-sniffs MIME on the open handle,
//! and streams bytes directly from disk over HTTPS POST (HTTP is permitted only
//! for loopback test/dev origins).

use std::collections::HashMap;
use std::fmt::Write as _;
use std::io::{self, Read, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use futures_util::stream;
use reqwest::header::{AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE, HeaderMap, HeaderValue};
use serde_json::json;
use tinybots_protocol::{FileErrorCode, FileRange, Frame, Origin};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::mpsc;
use url::Url;

use crate::audit::{AuditLog, AuditRecord};
use crate::executor::CancelToken;
use crate::file_registry::{FileRegistry, detect_mime, metadata_mtime_ms};
use crate::permissions::folders::{authorize_file_path, paths_equal};
use crate::permissions::settings::{Settings, load_settings};
use crate::proxy::{
    ProxyEnvSnapshot, ProxyMode, classify_proxy_url, is_loopback_host, resolve_proxy_for_url,
};

/// Stream read buffer size (64 KiB) so large files never buffer in memory.
pub const STREAM_CHUNK_BYTES: usize = 64 * 1024;
/// Connect timeout for outbound relay POSTs (no total transfer timeout).
pub const UPLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// TCP keepalive interval for outbound relay connections (no disk-read stall timer,
/// since reading naturally pauses when socket buffers fill or viewers pause).
pub const UPLOAD_TCP_KEEPALIVE: Duration = Duration::from_secs(45);

pub const HEADER_FILE_SIZE: &str = "x-file-size";
pub const HEADER_FILE_NAME: &str = "x-file-name";
pub const HEADER_FILE_STATUS: &str = "x-file-status";
pub const HEADER_FILE_MTIME: &str = "x-file-mtime";
pub const HEADER_CONTENT_RANGE: &str = "x-content-range";

// Fixed safe strings for `file_error.message` (never include local paths or raw URLs).
pub const ERR_MSG_NOT_FOUND: &str = "shared file not found";
pub const ERR_MSG_DELETED: &str = "shared file no longer exists";
pub const ERR_MSG_FORBIDDEN: &str = "sharing this file is not allowed on this computer";
pub const ERR_MSG_PAUSED: &str = "tinybots is paused on this computer";
pub const ERR_MSG_REVOKED: &str = "shared file has been revoked";
pub const ERR_MSG_RANGE: &str = "requested byte range is out of bounds";
pub const ERR_MSG_INVALID_URL: &str = "upload URL is not allowed";
pub const ERR_MSG_IO: &str = "cannot read shared file";
pub const ERR_MSG_UPLOAD_FAILED: &str = "upload failed";

/// Normalized HTTP(S) origin used to pin `upload_url` to the paired Hub.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HubOrigin {
    scheme: String,
    host: String,
    port: u16,
}

impl HubOrigin {
    /// Parses an HTTP/HTTPS Hub URL or a WS/WSS node URL into its corresponding
    /// HTTP(S) upload origin (`wss` → `https`, `ws` → `http`).
    ///
    /// Rejects non-loopback plaintext `http://` / `ws://` origins so file bytes
    /// never leave a computer unencrypted over a remote network.
    pub fn from_hub_or_ws_url(raw: &str) -> Result<Self, String> {
        let parsed = Url::parse(raw).map_err(|err| format!("invalid hub URL: {err}"))?;
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err("hub URL must not contain userinfo".to_string());
        }
        let scheme = match parsed.scheme() {
            "https" | "wss" => "https",
            "http" | "ws" => "http",
            other => return Err(format!("unsupported hub URL scheme '{other}'")),
        };
        let host = parsed
            .host_str()
            .ok_or_else(|| "hub URL is missing a host".to_string())?
            .to_ascii_lowercase();
        let port = parsed
            .port()
            .unwrap_or(if scheme == "https" { 443 } else { 80 });
        if scheme == "http" && !is_loopback_host(&host) {
            return Err("plaintext http upload origin is allowed only for loopback".to_string());
        }
        Ok(Self {
            scheme: scheme.to_string(),
            host,
            port,
        })
    }

    pub fn scheme(&self) -> &str {
        &self.scheme
    }

    pub fn host(&self) -> &str {
        &self.host
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    fn as_url(&self) -> Result<Url, String> {
        Url::parse(&format!("{}://{}:{}", self.scheme, self.host, self.port))
            .map_err(|err| format!("invalid origin URL: {err}"))
    }
}

/// Validates a `file_fetch.upload_url` against the node's paired Hub origin.
/// Must be `https:` (or `http:` only when both the Hub origin and upload URL are
/// loopback) with matching scheme, host and port, no userinfo, and no fragment.
pub fn validate_upload_url(upload_url: &str, allowed_origin: &HubOrigin) -> Result<Url, String> {
    let url = Url::parse(upload_url).map_err(|_| ERR_MSG_INVALID_URL.to_string())?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(ERR_MSG_INVALID_URL.to_string());
    }
    if url.fragment().is_some() {
        return Err(ERR_MSG_INVALID_URL.to_string());
    }
    let scheme = url.scheme();
    let host = url
        .host_str()
        .ok_or_else(|| ERR_MSG_INVALID_URL.to_string())?
        .to_ascii_lowercase();
    let port = match scheme {
        "https" => url.port().unwrap_or(443),
        "http" => {
            if !is_loopback_host(&host) {
                return Err(ERR_MSG_INVALID_URL.to_string());
            }
            url.port().unwrap_or(80)
        }
        _ => return Err(ERR_MSG_INVALID_URL.to_string()),
    };
    if scheme != allowed_origin.scheme || host != allowed_origin.host || port != allowed_origin.port
    {
        return Err(ERR_MSG_INVALID_URL.to_string());
    }
    Ok(url)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedRange {
    pub status: u16,
    pub start: u64,
    pub length: u64,
    pub content_range: Option<String>,
}

/// Computes the concrete byte window and status (`200` or `206`) for a file of
/// `total_size` bytes. Supports full, closed, open-ended, and trailing suffix
/// ranges. Returns `Err` when the requested range is out of bounds.
pub fn resolve_range(total_size: u64, range: Option<FileRange>) -> Result<ResolvedRange, String> {
    let Some(range) = range else {
        return Ok(ResolvedRange {
            status: 200,
            start: 0,
            length: total_size,
            content_range: None,
        });
    };
    match (range.start, range.end, range.suffix) {
        (None, None, Some(suffix)) => {
            if suffix == 0 || total_size == 0 {
                return Err(ERR_MSG_RANGE.to_string());
            }
            let length = suffix.min(total_size);
            let start = total_size - length;
            let end = total_size - 1;
            Ok(ResolvedRange {
                status: 206,
                start,
                length,
                content_range: Some(format!("bytes {start}-{end}/{total_size}")),
            })
        }
        (_, _, Some(_)) => Err(ERR_MSG_RANGE.to_string()),
        (Some(start), end, None) => {
            if total_size == 0 || start >= total_size {
                return Err(ERR_MSG_RANGE.to_string());
            }
            let end = match end {
                Some(end) if end < start => return Err(ERR_MSG_RANGE.to_string()),
                Some(end) => end.min(total_size - 1),
                None => total_size - 1,
            };
            let length = end - start + 1;
            Ok(ResolvedRange {
                status: 206,
                start,
                length,
                content_range: Some(format!("bytes {start}-{end}/{total_size}")),
            })
        }
        (None, _, None) => Err(ERR_MSG_RANGE.to_string()),
    }
}

/// RFC 3986 percent-encoding for ASCII-safe `X-File-Name` header values.
pub fn percent_encode_header_value(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(*byte as char);
        } else {
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

/// Request arguments for one outbound file relay transfer.
#[derive(Debug, Clone)]
pub struct FileFetchRequest {
    pub req_id: String,
    pub file_id: String,
    pub upload_url: String,
    pub token: String,
    pub range: Option<FileRange>,
}

/// Shared configuration required to serve `file_fetch` requests safely.
#[derive(Clone)]
pub struct FileRelayConfig {
    pub registry: Arc<FileRegistry>,
    pub settings_path: Option<PathBuf>,
    pub home_dir: Option<PathBuf>,
    pub audit: Arc<AuditLog>,
    pub machine_id: String,
    pub allowed_origin: HubOrigin,
    http: reqwest::Client,
}

fn build_relay_http_client(
    allowed_origin: &HubOrigin,
    proxy_mode: &ProxyMode,
    connect_timeout: Duration,
    tcp_keepalive: Duration,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(connect_timeout)
        .tcp_keepalive(tcp_keepalive);

    match proxy_mode {
        ProxyMode::Direct => {
            builder = builder.no_proxy();
        }
        ProxyMode::Explicit(raw) => {
            let (_kind, normalized) = classify_proxy_url(raw);
            let proxy = reqwest::Proxy::all(&normalized)
                .map_err(|err| format!("invalid explicit relay proxy: {}", err.without_url()))?;
            builder = builder.proxy(proxy);
        }
        ProxyMode::Auto => {
            let target_url = allowed_origin.as_url()?;
            let snap = ProxyEnvSnapshot::from_system();
            let resolved = resolve_proxy_for_url(&target_url, &snap);
            if let Some(proxy_url) = resolved.proxy_url {
                let proxy = reqwest::Proxy::all(&proxy_url)
                    .map_err(|err| format!("invalid system relay proxy: {}", err.without_url()))?;
                builder = builder.proxy(proxy);
            } else {
                builder = builder.no_proxy();
            }
        }
    }

    builder
        .build()
        .map_err(|err| format!("failed to build relay HTTP client: {}", err.without_url()))
}

impl FileRelayConfig {
    /// Builds a fail-closed relay configuration honoring `proxy_mode`.
    /// Returns `Err` if the HTTP client cannot be constructed (never falls back
    /// to a default client that follows redirects).
    pub fn try_new(
        registry: Arc<FileRegistry>,
        settings_path: Option<PathBuf>,
        home_dir: Option<PathBuf>,
        audit: Arc<AuditLog>,
        machine_id: impl Into<String>,
        allowed_origin: HubOrigin,
        proxy_mode: &ProxyMode,
    ) -> Result<Self, String> {
        let http = build_relay_http_client(
            &allowed_origin,
            proxy_mode,
            UPLOAD_CONNECT_TIMEOUT,
            UPLOAD_TCP_KEEPALIVE,
        )?;
        Ok(Self {
            registry,
            settings_path,
            home_dir,
            audit,
            machine_id: machine_id.into(),
            allowed_origin,
            http,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CancelReason {
    HubCancel,
    Paused,
    Revoked,
    PolicyDenied,
    Shutdown,
}

type CancelReasonSlot = Arc<StdMutex<Option<CancelReason>>>;

#[derive(Default)]
struct TransferMeta {
    bot: Option<String>,
    mime: Option<String>,
    total_size: Option<u64>,
}

type TransferMetaSlot = Arc<StdMutex<TransferMeta>>;

struct ActiveTransfer {
    seq: u64,
    file_id: String,
    path: Option<PathBuf>,
    cancel: CancelToken,
    reason: CancelReasonSlot,
}

fn trigger_cancel(cancel: &CancelToken, reason_slot: &CancelReasonSlot, reason: CancelReason) {
    {
        let mut guard = reason_slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.is_none() {
            *guard = Some(reason);
        }
    }
    cancel.cancel();
}

type ActiveMap = Arc<StdMutex<HashMap<String, ActiveTransfer>>>;

struct TransferGuard {
    active: ActiveMap,
    req_id: String,
    seq: u64,
}

impl Drop for TransferGuard {
    fn drop(&mut self) {
        let mut guard = self
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard
            .get(&self.req_id)
            .is_some_and(|entry| entry.seq == self.seq)
        {
            guard.remove(&self.req_id);
        }
    }
}

/// Tracks active asynchronous `file_fetch` uploads so they never block the WS
/// loop or heartbeat and can be cancelled immediately by `file_cancel`, pause,
/// revocation, clear/unpair, or policy changes.
pub struct FileRelayTransfers {
    config: FileRelayConfig,
    next_seq: AtomicU64,
    active: ActiveMap,
    pub transfers_started: Arc<AtomicU64>,
    pub transfers_completed: Arc<AtomicU64>,
    pub transfers_cancelled: Arc<AtomicU64>,
    pub transfers_failed: Arc<AtomicU64>,
    pub bytes_uploaded: Arc<AtomicU64>,
    _revoke_hook: Arc<dyn Fn(&str) + Send + Sync>,
    _clear_hook: Arc<dyn Fn() + Send + Sync>,
}

impl FileRelayTransfers {
    /// Creates a new tracker and attaches weak revoke/clear listeners to
    /// `config.registry` so `registry.revoke(id)` and `registry.clear()` stop
    /// matching in-flight uploads immediately.
    pub fn new(config: FileRelayConfig) -> Self {
        let active: ActiveMap = Arc::new(StdMutex::new(HashMap::new()));
        let active_for_revoke = Arc::clone(&active);
        let revoke_hook: Arc<dyn Fn(&str) + Send + Sync> = Arc::new(move |file_id: &str| {
            let targets: Vec<(CancelToken, CancelReasonSlot)> = {
                let guard = active_for_revoke
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard
                    .values()
                    .filter(|entry| entry.file_id == file_id)
                    .map(|entry| (entry.cancel.clone(), Arc::clone(&entry.reason)))
                    .collect()
            };
            for (token, reason) in targets {
                trigger_cancel(&token, &reason, CancelReason::Revoked);
            }
        });
        let active_for_clear = Arc::clone(&active);
        let clear_hook: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            cancel_all_in(&active_for_clear, CancelReason::Revoked);
        });
        config
            .registry
            .add_revoke_listener(Arc::downgrade(&revoke_hook));
        config
            .registry
            .add_clear_listener(Arc::downgrade(&clear_hook));

        Self {
            config,
            next_seq: AtomicU64::new(1),
            active,
            transfers_started: Arc::new(AtomicU64::new(0)),
            transfers_completed: Arc::new(AtomicU64::new(0)),
            transfers_cancelled: Arc::new(AtomicU64::new(0)),
            transfers_failed: Arc::new(AtomicU64::new(0)),
            bytes_uploaded: Arc::new(AtomicU64::new(0)),
            _revoke_hook: revoke_hook,
            _clear_hook: clear_hook,
        }
    }

    pub fn active_count(&self) -> usize {
        self.active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }

    /// Spawns an independent tokio task to validate, authorize, and stream the
    /// requested file without blocking the WebSocket loop.
    pub fn spawn_fetch(&self, req: FileFetchRequest, out_tx: mpsc::UnboundedSender<Frame>) {
        let req_id = req.req_id.clone();
        let file_id = req.file_id.clone();
        let seq = self.next_seq.fetch_add(1, Ordering::SeqCst);
        let cancel = CancelToken::new();
        let reason_slot: CancelReasonSlot = Arc::new(StdMutex::new(None));
        let bytes_sent_counter = Arc::new(AtomicU64::new(0));
        let meta_slot: TransferMetaSlot = Arc::new(StdMutex::new(TransferMeta::default()));

        {
            let mut guard = self
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(prev) = guard.insert(
                req_id.clone(),
                ActiveTransfer {
                    seq,
                    file_id,
                    path: None,
                    cancel: cancel.clone(),
                    reason: Arc::clone(&reason_slot),
                },
            ) {
                trigger_cancel(&prev.cancel, &prev.reason, CancelReason::HubCancel);
            }
        }

        self.transfers_started.fetch_add(1, Ordering::SeqCst);
        let config = self.config.clone();
        let active = Arc::clone(&self.active);
        let completed = Arc::clone(&self.transfers_completed);
        let cancelled = Arc::clone(&self.transfers_cancelled);
        let failed = Arc::clone(&self.transfers_failed);
        let bytes_uploaded = Arc::clone(&self.bytes_uploaded);

        tokio::spawn(async move {
            let _guard = TransferGuard {
                active: Arc::clone(&active),
                req_id: req_id.clone(),
                seq,
            };
            let started = Instant::now();
            let cancel_for_select = cancel.clone();
            let outcome = tokio::select! {
                biased;
                () = cancel_for_select.cancelled() => {
                    let bytes_sent = bytes_sent_counter.load(Ordering::Relaxed);
                    let (bot, mime, total_size) = {
                        let meta = meta_slot
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        (meta.bot.clone(), meta.mime.clone(), meta.total_size)
                    };
                    let reason = reason_slot
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .unwrap_or(CancelReason::HubCancel);
                    let (status_label, err_text) = match reason {
                        CancelReason::Paused => {
                            send_file_error(
                                &out_tx,
                                &req.req_id,
                                FileErrorCode::Forbidden,
                                ERR_MSG_PAUSED,
                                total_size,
                            );
                            ("cancelled_paused", "cancelled: paused")
                        }
                        CancelReason::Revoked => {
                            send_file_error(
                                &out_tx,
                                &req.req_id,
                                FileErrorCode::Revoked,
                                ERR_MSG_REVOKED,
                                total_size,
                            );
                            ("cancelled_revoked", "cancelled: revoked")
                        }
                        CancelReason::PolicyDenied => {
                            send_file_error(
                                &out_tx,
                                &req.req_id,
                                FileErrorCode::Forbidden,
                                ERR_MSG_FORBIDDEN,
                                total_size,
                            );
                            ("cancelled_policy", "cancelled: policy denied")
                        }
                        CancelReason::HubCancel | CancelReason::Shutdown => {
                            ("cancelled", "cancelled")
                        }
                    };
                    TransferOutcome {
                        kind: TransferKind::Cancelled,
                        bot,
                        decision: "allow",
                        status_label: status_label.to_string(),
                        http_status: None,
                        mime,
                        total_size,
                        bytes_sent,
                        duration_ms: started.elapsed().as_millis() as u64,
                        error: Some(err_text.to_string()),
                    }
                }
                res = run_transfer(
                    &config,
                    &req,
                    seq,
                    &active,
                    &cancel,
                    &bytes_sent_counter,
                    &meta_slot,
                    &out_tx,
                    started,
                ) => res,
            };
            drop(_guard);

            bytes_uploaded.fetch_add(outcome.bytes_sent, Ordering::SeqCst);
            match outcome.kind {
                TransferKind::Completed => {
                    completed.fetch_add(1, Ordering::SeqCst);
                }
                TransferKind::Cancelled => {
                    cancelled.fetch_add(1, Ordering::SeqCst);
                }
                TransferKind::Failed => {
                    failed.fetch_add(1, Ordering::SeqCst);
                }
            }
            write_relay_audit(&config, &req, &outcome);
        });
    }

    /// Cancels an active upload by `req_id` (Hub-initiated; stays silent).
    /// Returns `true` if a transfer existed.
    pub fn cancel(&self, req_id: &str) -> bool {
        let target = {
            let guard = self
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard
                .get(req_id)
                .map(|entry| (entry.cancel.clone(), Arc::clone(&entry.reason)))
        };
        if let Some((token, reason)) = target {
            trigger_cancel(&token, &reason, CancelReason::HubCancel);
            true
        } else {
            false
        }
    }

    /// Cancels all active uploads for a given `file_id` (emits `file_error(revoked)`).
    pub fn cancel_file(&self, file_id: &str) -> usize {
        let targets: Vec<(CancelToken, CancelReasonSlot)> = {
            let guard = self
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard
                .values()
                .filter(|entry| entry.file_id == file_id)
                .map(|entry| (entry.cancel.clone(), Arc::clone(&entry.reason)))
                .collect()
        };
        let count = targets.len();
        for (token, reason) in targets {
            trigger_cancel(&token, &reason, CancelReason::Revoked);
        }
        count
    }

    /// Re-checks every active upload against updated `settings.toml` and cancels
    /// any transfer whose group was turned off or whose path is now denied
    /// (emitting `file_error(forbidden)`).
    pub fn cancel_denied_by_policy(
        &self,
        settings: &Settings,
        home_dir: Option<&Path>,
        config_dir: Option<&Path>,
    ) -> usize {
        if !settings.files.enabled {
            return cancel_all_in(&self.active, CancelReason::PolicyDenied);
        }
        let entries: Vec<(PathBuf, CancelToken, CancelReasonSlot)> = {
            let guard = self
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard
                .values()
                .filter_map(|entry| {
                    entry
                        .path
                        .clone()
                        .map(|p| (p, entry.cancel.clone(), Arc::clone(&entry.reason)))
                })
                .collect()
        };
        let mut cancelled = 0usize;
        for (path, token, reason) in entries {
            let raw = path.to_string_lossy();
            let allowed = authorize_file_path(settings, home_dir, config_dir, &raw, true, false)
                .is_ok_and(|resolved| paths_equal(&resolved, &path));
            if !allowed {
                trigger_cancel(&token, &reason, CancelReason::PolicyDenied);
                cancelled += 1;
            }
        }
        cancelled
    }

    /// Cancels all active uploads because tinybots was paused (emits `file_error(forbidden)`).
    pub fn cancel_all_paused(&self) {
        cancel_all_in(&self.active, CancelReason::Paused);
    }

    /// Cancels all active uploads silently (called on disconnect, revocation, or shutdown).
    pub fn cancel_all(&self) {
        cancel_all_in(&self.active, CancelReason::Shutdown);
    }
}

fn cancel_all_in(active: &ActiveMap, reason: CancelReason) -> usize {
    let targets: Vec<(CancelToken, CancelReasonSlot)> = {
        let guard = active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .values()
            .map(|entry| (entry.cancel.clone(), Arc::clone(&entry.reason)))
            .collect()
    };
    let count = targets.len();
    for (token, slot) in targets {
        trigger_cancel(&token, &slot, reason);
    }
    count
}

enum TransferKind {
    Completed,
    Cancelled,
    Failed,
}

struct TransferOutcome {
    kind: TransferKind,
    bot: Option<String>,
    decision: &'static str,
    status_label: String,
    http_status: Option<u16>,
    mime: Option<String>,
    total_size: Option<u64>,
    bytes_sent: u64,
    duration_ms: u64,
    error: Option<String>,
}

pub(crate) fn send_file_error(
    out_tx: &mpsc::UnboundedSender<Frame>,
    req_id: &str,
    code: FileErrorCode,
    message: &str,
    size: Option<u64>,
) {
    let _ = out_tx.send(Frame::FileError {
        req_id: req_id.to_string(),
        code,
        message: message.to_string(),
        size,
    });
}

fn write_relay_audit(config: &FileRelayConfig, req: &FileFetchRequest, outcome: &TransferOutcome) {
    // Safe metadata summary only — never local path, never upload token, never URL, never content.
    let mut summary_obj = serde_json::Map::new();
    summary_obj.insert("file_id".to_string(), json!(req.file_id));
    summary_obj.insert("mime".to_string(), json!(outcome.mime));
    summary_obj.insert("size".to_string(), json!(outcome.total_size));
    summary_obj.insert("bytes_sent".to_string(), json!(outcome.bytes_sent));
    summary_obj.insert("status".to_string(), json!(outcome.status_label));
    if let Some(http_status) = outcome.http_status {
        summary_obj.insert("http_status".to_string(), json!(http_status));
    }
    let summary = serde_json::Value::Object(summary_obj).to_string();
    let bot = outcome
        .bot
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("")
        .to_string();
    let record = AuditRecord {
        timestamp: config.audit.now_ms(),
        bot,
        origin: Origin::Chat,
        call_id: req.req_id.clone(),
        tool: "file_relay".to_string(),
        argument_summary: summary,
        local_decision: outcome.decision.to_string(),
        result: outcome.status_label.clone(),
        duration_ms: outcome.duration_ms,
        error: outcome.error.clone(),
    };
    if let Err(err) = config.audit.append(&record) {
        eprintln!("tinybots: could not append file relay audit record: {err}");
    }
}

fn classify_auth_error(path: &Path, reason: &str) -> (FileErrorCode, &'static str, &'static str) {
    if reason.starts_with("The user has forbidden") {
        return (FileErrorCode::Forbidden, "forbidden", ERR_MSG_FORBIDDEN);
    }
    if reason.contains("is not accessible:") && !path.exists() {
        return (FileErrorCode::NotFound, "not_found", ERR_MSG_DELETED);
    }
    (FileErrorCode::Forbidden, "forbidden", ERR_MSG_FORBIDDEN)
}

fn open_regular_file_nonblocking(path: &Path) -> Result<(std::fs::File, std::fs::Metadata), FileErrorCode> {
    let pre = std::fs::symlink_metadata(path).map_err(|err| {
        if err.kind() == io::ErrorKind::NotFound {
            FileErrorCode::NotFound
        } else {
            FileErrorCode::IoError
        }
    })?;
    if !pre.file_type().is_file() {
        return Err(FileErrorCode::Forbidden);
    }

    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NONBLOCK);
    }
    let file = opts.open(path).map_err(|err| {
        if err.kind() == io::ErrorKind::NotFound {
            FileErrorCode::NotFound
        } else {
            FileErrorCode::IoError
        }
    })?;
    let metadata = file.metadata().map_err(|_| FileErrorCode::IoError)?;
    if !metadata.is_file() {
        return Err(FileErrorCode::Forbidden);
    }
    Ok((file, metadata))
}

struct StreamState {
    file: tokio::fs::File,
    remaining: u64,
    cancel: CancelToken,
    bytes_sent: Arc<AtomicU64>,
}

#[allow(clippy::too_many_arguments)]
async fn run_transfer(
    config: &FileRelayConfig,
    req: &FileFetchRequest,
    seq: u64,
    active: &ActiveMap,
    cancel: &CancelToken,
    bytes_sent_counter: &Arc<AtomicU64>,
    meta_slot: &TransferMetaSlot,
    out_tx: &mpsc::UnboundedSender<Frame>,
    started: Instant,
) -> TransferOutcome {
    let fail = |code: FileErrorCode,
                decision: &'static str,
                label: &str,
                mime: Option<String>,
                total_size: Option<u64>,
                err_size: Option<u64>,
                safe_msg: &'static str,
                audit_err: String| {
        let bot = meta_slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .bot
            .clone();
        send_file_error(out_tx, &req.req_id, code, safe_msg, err_size);
        TransferOutcome {
            kind: TransferKind::Failed,
            bot,
            decision,
            status_label: label.to_string(),
            http_status: None,
            mime,
            total_size,
            bytes_sent: 0,
            duration_ms: started.elapsed().as_millis() as u64,
            error: Some(audit_err),
        }
    };

    // 1. Validate upload_url against the paired Hub origin BEFORE touching disk.
    let upload_url = match validate_upload_url(&req.upload_url, &config.allowed_origin) {
        Ok(url) => url,
        Err(_) => {
            return fail(
                FileErrorCode::InvalidUrl,
                "reject",
                "invalid_url",
                None,
                None,
                None,
                ERR_MSG_INVALID_URL,
                ERR_MSG_INVALID_URL.to_string(),
            );
        }
    };

    // 2. Look up file_id in the local registry.
    let Some(record) = config.registry.get(&req.file_id) else {
        return fail(
            FileErrorCode::NotFound,
            "reject",
            "not_found",
            None,
            None,
            None,
            ERR_MSG_NOT_FOUND,
            ERR_MSG_NOT_FOUND.to_string(),
        );
    };
    if let Some(bot) = record.bot.clone() {
        let mut meta = meta_slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        meta.bot = Some(bot);
    }
    if record.revoked {
        return fail(
            FileErrorCode::Revoked,
            "reject",
            "revoked",
            Some(record.mime),
            Some(record.size),
            None,
            ERR_MSG_REVOKED,
            ERR_MSG_REVOKED.to_string(),
        );
    }

    // Record the local path on the active entry so live policy updates can cancel it.
    {
        let mut guard = active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entry) = guard.get_mut(&req.req_id)
            && entry.seq == seq
        {
            entry.path = Some(record.path.clone());
        }
    }

    // 3. Reload live settings.toml and re-authorize the stored path.
    let settings = match &config.settings_path {
        Some(path) => {
            let path = path.clone();
            match tokio::task::spawn_blocking(move || load_settings(&path)).await {
                Ok(state) if state.valid => state.settings,
                _ => Settings::all_off(),
            }
        }
        None => Settings::all_off(),
    };
    if !settings.files.enabled {
        return fail(
            FileErrorCode::Forbidden,
            "reject",
            "forbidden",
            Some(record.mime),
            Some(record.size),
            None,
            ERR_MSG_FORBIDDEN,
            "files disabled".to_string(),
        );
    }
    let config_dir = config
        .settings_path
        .as_deref()
        .and_then(|p| p.parent())
        .filter(|p| !p.as_os_str().is_empty())
        .map(PathBuf::from);
    let home_dir = config.home_dir.clone();
    let stored_path = record.path.clone();
    let auth_result = tokio::task::spawn_blocking(move || {
        let raw = stored_path.to_string_lossy().into_owned();
        authorize_file_path(
            &settings,
            home_dir.as_deref(),
            config_dir.as_deref(),
            &raw,
            true,
            false,
        )
    })
    .await;
    let resolved_path = match auth_result {
        Ok(Ok(path)) => path,
        Ok(Err(reason)) => {
            let (code, label, safe_msg) = classify_auth_error(&record.path, &reason);
            return fail(
                code,
                "reject",
                label,
                Some(record.mime),
                Some(record.size),
                None,
                safe_msg,
                safe_msg.to_string(),
            );
        }
        Err(_) => {
            return fail(
                FileErrorCode::IoError,
                "reject",
                "io_error",
                Some(record.mime),
                Some(record.size),
                None,
                ERR_MSG_IO,
                "authorization task failed".to_string(),
            );
        }
    };

    // L4: refuse if path now resolves to a different file (e.g. swapped symlink).
    if !paths_equal(&resolved_path, &record.path) {
        return fail(
            FileErrorCode::Forbidden,
            "reject",
            "forbidden",
            Some(record.mime),
            Some(record.size),
            None,
            ERR_MSG_FORBIDDEN,
            "path target changed".to_string(),
        );
    }

    // 4. Open safely with O_NONBLOCK (Unix) and verify regular file on handle.
    let open_path = resolved_path.clone();
    let open_res = tokio::task::spawn_blocking(move || {
        let (mut std_file, metadata) = open_regular_file_nonblocking(&open_path)?;
        let mut header = [0u8; 32];
        let n = std_file.read(&mut header).map_err(|_| FileErrorCode::IoError)?;
        let mime = detect_mime(&open_path, &header[..n]).to_string();
        Ok::<_, FileErrorCode>((std_file, metadata, mime))
    })
    .await;

    let (std_file, metadata, mime) = match open_res {
        Ok(Ok(opened)) => opened,
        Ok(Err(FileErrorCode::NotFound)) => {
            return fail(
                FileErrorCode::NotFound,
                "allow",
                "not_found",
                Some(record.mime),
                Some(record.size),
                None,
                ERR_MSG_DELETED,
                ERR_MSG_DELETED.to_string(),
            );
        }
        Ok(Err(FileErrorCode::Forbidden)) => {
            return fail(
                FileErrorCode::Forbidden,
                "reject",
                "forbidden",
                Some(record.mime),
                None,
                None,
                ERR_MSG_FORBIDDEN,
                ERR_MSG_FORBIDDEN.to_string(),
            );
        }
        _ => {
            return fail(
                FileErrorCode::IoError,
                "allow",
                "io_error",
                Some(record.mime),
                Some(record.size),
                None,
                ERR_MSG_IO,
                ERR_MSG_IO.to_string(),
            );
        }
    };

    let total_size = metadata.len();
    let mtime_ms = metadata_mtime_ms(&metadata);
    {
        let mut meta = meta_slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        meta.mime = Some(mime.clone());
        meta.total_size = Some(total_size);
    }

    // 5. Resolve byte range against live file size (report live size on 416).
    let resolved_range = match resolve_range(total_size, req.range) {
        Ok(range) => range,
        Err(_) => {
            return fail(
                FileErrorCode::RangeNotSatisfiable,
                "allow",
                "range_not_satisfiable",
                Some(mime),
                Some(total_size),
                Some(total_size),
                ERR_MSG_RANGE,
                ERR_MSG_RANGE.to_string(),
            );
        }
    };

    let mut file = tokio::fs::File::from_std(std_file);
    // Always seek after sniffing the first 32 bytes.
    if let Err(_) = file.seek(SeekFrom::Start(resolved_range.start)).await {
        return fail(
            FileErrorCode::IoError,
            "allow",
            "io_error",
            Some(mime),
            Some(total_size),
            Some(total_size),
            ERR_MSG_IO,
            ERR_MSG_IO.to_string(),
        );
    }

    // 6. Build headers and streaming body.
    let mut headers = HeaderMap::new();
    let auth_value = match HeaderValue::from_str(&format!("Bearer {}", req.token)) {
        Ok(v) => v,
        Err(_) => {
            return fail(
                FileErrorCode::InvalidUrl,
                "reject",
                "invalid_token",
                Some(mime),
                Some(total_size),
                None,
                ERR_MSG_INVALID_URL,
                "invalid relay token".to_string(),
            );
        }
    };
    headers.insert(AUTHORIZATION, auth_value);
    if let Ok(v) = HeaderValue::from_str(&mime) {
        headers.insert(CONTENT_TYPE, v);
    }
    headers.insert(CONTENT_LENGTH, HeaderValue::from(resolved_range.length));
    headers.insert(HEADER_FILE_SIZE, HeaderValue::from(total_size));
    headers.insert(HEADER_FILE_MTIME, HeaderValue::from(mtime_ms));
    let encoded_name = percent_encode_header_value(&record.name);
    if let Ok(v) = HeaderValue::from_str(&encoded_name) {
        headers.insert(HEADER_FILE_NAME, v);
    }
    headers.insert(HEADER_FILE_STATUS, HeaderValue::from(resolved_range.status));
    if let Some(content_range) = &resolved_range.content_range
        && let Ok(v) = HeaderValue::from_str(content_range)
    {
        headers.insert(HEADER_CONTENT_RANGE, v);
    }

    let state = StreamState {
        file,
        remaining: resolved_range.length,
        cancel: cancel.clone(),
        bytes_sent: Arc::clone(bytes_sent_counter),
    };
    let body_stream = stream::unfold(state, |mut st| async move {
        if st.cancel.is_cancelled() {
            return Some((
                Err(io::Error::new(io::ErrorKind::Interrupted, "cancelled")),
                st,
            ));
        }
        if st.remaining == 0 {
            return None;
        }
        let to_read = st.remaining.min(STREAM_CHUNK_BYTES as u64) as usize;
        let mut buf = vec![0u8; to_read];
        let read_res = tokio::select! {
            () = st.cancel.cancelled() => {
                return Some((
                    Err(io::Error::new(io::ErrorKind::Interrupted, "cancelled")),
                    st,
                ));
            }
            res = st.file.read(&mut buf) => res,
        };
        match read_res {
            Ok(0) => Some((
                Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "file truncated during read",
                )),
                st,
            )),
            Ok(n) => {
                buf.truncate(n);
                st.remaining = st.remaining.saturating_sub(n as u64);
                st.bytes_sent.fetch_add(n as u64, Ordering::Relaxed);
                Some((Ok(buf), st))
            }
            Err(err) => Some((Err(err), st)),
        }
    });
    let body = reqwest::Body::wrap_stream(body_stream);

    // 7. Stream POST directly (no disk-read stall timer or total cap; dead Hubs
    // are detected via WS heartbeat + TCP keepalive, departed viewers via file_cancel).
    let result = config
        .http
        .post(upload_url)
        .headers(headers)
        .body(body)
        .send()
        .await;

    let bytes_sent = bytes_sent_counter.load(Ordering::Relaxed);
    let duration_ms = started.elapsed().as_millis() as u64;
    let bot = record.bot.clone();
    match result {
        Ok(resp) if resp.status().is_success() => TransferOutcome {
            kind: TransferKind::Completed,
            bot,
            decision: "allow",
            status_label: "ok".to_string(),
            http_status: Some(resolved_range.status),
            mime: Some(mime),
            total_size: Some(total_size),
            bytes_sent,
            duration_ms,
            error: None,
        },
        Ok(resp) => {
            let status = resp.status().as_u16();
            send_file_error(
                out_tx,
                &req.req_id,
                FileErrorCode::IoError,
                ERR_MSG_UPLOAD_FAILED,
                Some(total_size),
            );
            TransferOutcome {
                kind: TransferKind::Failed,
                bot,
                decision: "allow",
                status_label: format!("http_{status}"),
                http_status: Some(status),
                mime: Some(mime),
                total_size: Some(total_size),
                bytes_sent,
                duration_ms,
                error: Some(format!("relay upload returned HTTP {status}")),
            }
        }
        Err(err) => {
            send_file_error(
                out_tx,
                &req.req_id,
                FileErrorCode::IoError,
                ERR_MSG_UPLOAD_FAILED,
                Some(total_size),
            );
            TransferOutcome {
                kind: TransferKind::Failed,
                bot,
                decision: "allow",
                status_label: "upload_error".to_string(),
                http_status: None,
                mime: Some(mime),
                total_size: Some(total_size),
                bytes_sent,
                duration_ms,
                error: Some(err.without_url().to_string()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_validation_pins_hub_origin_and_blocks_ssrf() {
        let https_hub = HubOrigin::from_hub_or_ws_url("wss://hub.tinybots.app/ws/machines")
            .expect("https hub");
        assert_eq!(https_hub.scheme(), "https");
        assert_eq!(https_hub.host(), "hub.tinybots.app");
        assert_eq!(https_hub.port(), 443);

        assert!(
            validate_upload_url(
                "https://hub.tinybots.app/api/files/relay/upload/req_1",
                &https_hub
            )
            .is_ok()
        );
        assert!(
            validate_upload_url(
                "https://hub.tinybots.app:443/api/files/relay/upload/req_1",
                &https_hub
            )
            .is_ok()
        );
        assert!(validate_upload_url("https://evil.example/upload", &https_hub).is_err());
        assert!(validate_upload_url("http://hub.tinybots.app/upload", &https_hub).is_err());
        assert!(validate_upload_url("https://hub.tinybots.app:8443/upload", &https_hub).is_err());
        assert!(validate_upload_url("https://user:pass@hub.tinybots.app/upload", &https_hub).is_err());
        assert!(validate_upload_url("https://hub.tinybots.app/upload#frag", &https_hub).is_err());
        assert!(validate_upload_url("file:///etc/passwd", &https_hub).is_err());

        assert!(HubOrigin::from_hub_or_ws_url("ws://remote.example.com/ws").is_err());
        assert!(HubOrigin::from_hub_or_ws_url("http://remote.example.com").is_err());

        let local_hub = HubOrigin::from_hub_or_ws_url("ws://127.0.0.1:8787/ws").expect("local");
        assert!(validate_upload_url("http://127.0.0.1:8787/upload/1", &local_hub).is_ok());
        assert!(validate_upload_url("http://127.0.0.1:9999/upload/1", &local_hub).is_err());
        assert!(validate_upload_url("http://localhost:8787/upload/1", &local_hub).is_err());
    }

    #[test]
    fn resolve_range_handles_full_open_closed_clamped_suffix_and_oob() {
        assert_eq!(
            resolve_range(100, None).expect("full"),
            ResolvedRange {
                status: 200,
                start: 0,
                length: 100,
                content_range: None,
            }
        );
        assert_eq!(
            resolve_range(0, None).expect("empty"),
            ResolvedRange {
                status: 200,
                start: 0,
                length: 0,
                content_range: None,
            }
        );
        assert_eq!(
            resolve_range(
                100,
                Some(FileRange {
                    start: Some(10),
                    end: Some(19),
                    suffix: None
                })
            )
            .expect("closed"),
            ResolvedRange {
                status: 206,
                start: 10,
                length: 10,
                content_range: Some("bytes 10-19/100".to_string()),
            }
        );
        assert_eq!(
            resolve_range(
                100,
                Some(FileRange {
                    start: Some(80),
                    end: None,
                    suffix: None
                })
            )
            .expect("open"),
            ResolvedRange {
                status: 206,
                start: 80,
                length: 20,
                content_range: Some("bytes 80-99/100".to_string()),
            }
        );
        assert_eq!(
            resolve_range(
                100,
                Some(FileRange {
                    start: Some(90),
                    end: Some(500),
                    suffix: None
                })
            )
            .expect("clamped"),
            ResolvedRange {
                status: 206,
                start: 90,
                length: 10,
                content_range: Some("bytes 90-99/100".to_string()),
            }
        );
        assert_eq!(
            resolve_range(
                100,
                Some(FileRange {
                    start: None,
                    end: None,
                    suffix: Some(25)
                })
            )
            .expect("suffix"),
            ResolvedRange {
                status: 206,
                start: 75,
                length: 25,
                content_range: Some("bytes 75-99/100".to_string()),
            }
        );
        // Suffix larger than file clamps to full file.
        assert_eq!(
            resolve_range(
                100,
                Some(FileRange {
                    start: None,
                    end: None,
                    suffix: Some(500)
                })
            )
            .expect("suffix clamped"),
            ResolvedRange {
                status: 206,
                start: 0,
                length: 100,
                content_range: Some("bytes 0-99/100".to_string()),
            }
        );
        assert!(
            resolve_range(
                100,
                Some(FileRange {
                    start: Some(100),
                    end: None,
                    suffix: None
                })
            )
            .is_err()
        );
        assert!(
            resolve_range(
                0,
                Some(FileRange {
                    start: None,
                    end: None,
                    suffix: Some(10)
                })
            )
            .is_err()
        );
        assert!(
            resolve_range(
                100,
                Some(FileRange {
                    start: Some(50),
                    end: Some(40),
                    suffix: None
                })
            )
            .is_err()
        );
    }

    #[test]
    fn header_name_percent_encoding_is_ascii_safe() {
        assert_eq!(percent_encode_header_value("demo_1.mp3"), "demo_1.mp3");
        assert_eq!(
            percent_encode_header_value("my song\r\n测试.mp3"),
            "my%20song%0D%0A%E6%B5%8B%E8%AF%95.mp3"
        );
    }

    #[test]
    fn relay_audit_logs_ok_result_http_status_and_owning_bot_not_machine_id() {
        let dir = tempfile::tempdir().expect("tempdir");
        let audit_path = dir.path().join("audit.jsonl");
        let audit = Arc::new(AuditLog::new(
            &audit_path,
            Arc::new(crate::clock::ManualClock::new(1_700_000_000_000)),
        ));
        let cfg = FileRelayConfig::try_new(
            Arc::new(FileRegistry::in_memory()),
            None,
            None,
            Arc::clone(&audit),
            "m_01jxyz_raw_machine_id",
            HubOrigin::from_hub_or_ws_url("http://127.0.0.1:8787").expect("origin"),
            &ProxyMode::Direct,
        )
        .expect("relay cfg");

        let req = FileFetchRequest {
            req_id: "req_1".to_string(),
            file_id: "fl_abc".to_string(),
            upload_url: "http://127.0.0.1:8787/upload/1".to_string(),
            token: "secret".to_string(),
            range: None,
        };
        write_relay_audit(
            &cfg,
            &req,
            &TransferOutcome {
                kind: TransferKind::Completed,
                bot: Some("nauty".to_string()),
                decision: "allow",
                status_label: "ok".to_string(),
                http_status: Some(206),
                mime: Some("application/pdf".to_string()),
                total_size: Some(2_048),
                bytes_sent: 512,
                duration_ms: 42,
                error: None,
            },
        );
        // Unknown / legacy file without owning bot falls back to empty string, never machine_id.
        write_relay_audit(
            &cfg,
            &FileFetchRequest {
                req_id: "req_2".to_string(),
                ..req
            },
            &TransferOutcome {
                kind: TransferKind::Completed,
                bot: None,
                decision: "allow",
                status_label: "ok".to_string(),
                http_status: Some(200),
                mime: Some("text/plain".to_string()),
                total_size: Some(12),
                bytes_sent: 12,
                duration_ms: 5,
                error: None,
            },
        );

        let records = audit.read_all().expect("read audit");
        assert_eq!(records.len(), 2);

        assert_eq!(records[0].bot, "nauty");
        assert_eq!(records[0].result, "ok");
        assert_eq!(records[0].call_id, "req_1");
        let summary0: serde_json::Value =
            serde_json::from_str(&records[0].argument_summary).expect("summary 0");
        assert_eq!(summary0["http_status"], 206);
        assert_eq!(summary0["bytes_sent"], 512);
        assert_eq!(summary0["size"], 2048);

        assert_eq!(records[1].bot, "");
        assert_ne!(records[1].bot, "m_01jxyz_raw_machine_id");
        assert_eq!(records[1].result, "ok");
        let summary1: serde_json::Value =
            serde_json::from_str(&records[1].argument_summary).expect("summary 1");
        assert_eq!(summary1["http_status"], 200);
    }
}
