//! Outbound HTTP streaming uploader for computer file relay.
//!
//! File bytes never travel over the WebSocket. The Hub sends a tiny `file_fetch`
//! control frame with a single-use token and an `upload_url` that must match
//! this node's paired Hub origin. The node re-authorizes the stored local path
//! against live `settings.toml`, opens the file, and streams bytes directly from
//! disk over HTTPS POST (HTTP is permitted only for loopback test/dev origins).

use std::collections::HashMap;
use std::fmt::Write as _;
use std::io::{self, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Instant;

use futures_util::stream;
use reqwest::header::{AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE, HeaderMap, HeaderValue};
use serde_json::json;
use tinybots_protocol::{FileErrorCode, FileRange, Frame, Origin};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::mpsc;
use url::Url;

use crate::audit::{AuditLog, AuditRecord};
use crate::executor::CancelToken;
use crate::file_registry::FileRegistry;
use crate::permissions::folders::authorize_file_path;
use crate::permissions::settings::{Settings, load_settings};
use crate::proxy::is_loopback_host;

/// Stream read buffer size (64 KiB) so large files never buffer in memory.
pub const STREAM_CHUNK_BYTES: usize = 64 * 1024;

pub const HEADER_FILE_SIZE: &str = "x-file-size";
pub const HEADER_FILE_NAME: &str = "x-file-name";
pub const HEADER_FILE_STATUS: &str = "x-file-status";
pub const HEADER_CONTENT_RANGE: &str = "x-content-range";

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
}

/// Validates a `file_fetch.upload_url` against the node's paired Hub origin.
/// Must be `https:` (or `http:` only when both the Hub origin and upload URL are
/// loopback) with matching scheme, host and port, no userinfo, and no fragment.
pub fn validate_upload_url(upload_url: &str, allowed_origin: &HubOrigin) -> Result<Url, String> {
    let url = Url::parse(upload_url).map_err(|err| format!("invalid upload_url: {err}"))?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("upload_url must not contain credentials".to_string());
    }
    if url.fragment().is_some() {
        return Err("upload_url must not contain a fragment".to_string());
    }
    let scheme = url.scheme();
    let host = url
        .host_str()
        .ok_or_else(|| "upload_url is missing a host".to_string())?
        .to_ascii_lowercase();
    let port = match scheme {
        "https" => url.port().unwrap_or(443),
        "http" => {
            if !is_loopback_host(&host) {
                return Err("upload_url must use https for non-loopback hosts".to_string());
            }
            url.port().unwrap_or(80)
        }
        other => return Err(format!("upload_url scheme '{other}' is not allowed")),
    };
    if scheme != allowed_origin.scheme || host != allowed_origin.host || port != allowed_origin.port
    {
        return Err("upload_url origin does not match paired Hub origin".to_string());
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
/// `total_size` bytes. Returns `Err` when the requested range is out of bounds.
pub fn resolve_range(total_size: u64, range: Option<FileRange>) -> Result<ResolvedRange, String> {
    let Some(range) = range else {
        return Ok(ResolvedRange {
            status: 200,
            start: 0,
            length: total_size,
            content_range: None,
        });
    };
    if total_size == 0 || range.start >= total_size {
        return Err(format!(
            "requested range start {} is out of bounds for file size {}",
            range.start, total_size
        ));
    }
    let end = match range.end {
        Some(end) if end < range.start => {
            return Err("range.end must be >= range.start".to_string());
        }
        Some(end) => end.min(total_size - 1),
        None => total_size - 1,
    };
    let length = end - range.start + 1;
    Ok(ResolvedRange {
        status: 206,
        start: range.start,
        length,
        content_range: Some(format!("bytes {}-{end}/{total_size}", range.start)),
    })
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

impl FileRelayConfig {
    pub fn new(
        registry: Arc<FileRegistry>,
        settings_path: Option<PathBuf>,
        home_dir: Option<PathBuf>,
        audit: Arc<AuditLog>,
        machine_id: impl Into<String>,
        allowed_origin: HubOrigin,
    ) -> Self {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            registry,
            settings_path,
            home_dir,
            audit,
            machine_id: machine_id.into(),
            allowed_origin,
            http,
        }
    }
}

struct ActiveTransfer {
    seq: u64,
    cancel: CancelToken,
}

/// Tracks active asynchronous `file_fetch` uploads so they never block the WS
/// loop or heartbeat and can be cancelled immediately by `file_cancel`.
pub struct FileRelayTransfers {
    config: FileRelayConfig,
    next_seq: AtomicU64,
    active: Arc<StdMutex<HashMap<String, ActiveTransfer>>>,
    pub transfers_started: Arc<AtomicU64>,
    pub transfers_completed: Arc<AtomicU64>,
    pub transfers_cancelled: Arc<AtomicU64>,
    pub transfers_failed: Arc<AtomicU64>,
    pub bytes_uploaded: Arc<AtomicU64>,
}

impl FileRelayTransfers {
    pub fn new(config: FileRelayConfig) -> Self {
        Self {
            config,
            next_seq: AtomicU64::new(1),
            active: Arc::new(StdMutex::new(HashMap::new())),
            transfers_started: Arc::new(AtomicU64::new(0)),
            transfers_completed: Arc::new(AtomicU64::new(0)),
            transfers_cancelled: Arc::new(AtomicU64::new(0)),
            transfers_failed: Arc::new(AtomicU64::new(0)),
            bytes_uploaded: Arc::new(AtomicU64::new(0)),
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
        let seq = self.next_seq.fetch_add(1, Ordering::SeqCst);
        let cancel = CancelToken::new();

        {
            let mut guard = self
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(prev) = guard.insert(
                req_id.clone(),
                ActiveTransfer {
                    seq,
                    cancel: cancel.clone(),
                },
            ) {
                prev.cancel.cancel();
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
            let outcome = run_transfer(&config, &req, &cancel, &out_tx).await;
            {
                let mut guard = active
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if guard.get(&req_id).is_some_and(|entry| entry.seq == seq) {
                    guard.remove(&req_id);
                }
            }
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

    /// Cancels an active upload immediately. Returns `true` if a transfer existed.
    pub fn cancel(&self, req_id: &str) -> bool {
        let cancel = {
            let guard = self
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.get(req_id).map(|entry| entry.cancel.clone())
        };
        if let Some(token) = cancel {
            token.cancel();
            true
        } else {
            false
        }
    }

    /// Cancels all active uploads (called on disconnect, revocation, or shutdown).
    pub fn cancel_all(&self) {
        let tokens: Vec<CancelToken> = {
            let guard = self
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.values().map(|entry| entry.cancel.clone()).collect()
        };
        for token in tokens {
            token.cancel();
        }
    }
}

enum TransferKind {
    Completed,
    Cancelled,
    Failed,
}

struct TransferOutcome {
    kind: TransferKind,
    decision: &'static str,
    status_label: String,
    mime: Option<String>,
    total_size: Option<u64>,
    bytes_sent: u64,
    duration_ms: u64,
    error: Option<String>,
}

fn send_file_error(
    out_tx: &mpsc::UnboundedSender<Frame>,
    req_id: &str,
    code: FileErrorCode,
    message: impl Into<String>,
) {
    let _ = out_tx.send(Frame::FileError {
        req_id: req_id.to_string(),
        code,
        message: message.into(),
    });
}

fn write_relay_audit(config: &FileRelayConfig, req: &FileFetchRequest, outcome: &TransferOutcome) {
    // Safe metadata summary only — never local path, never upload token, never content.
    let summary = json!({
        "file_id": req.file_id,
        "mime": outcome.mime,
        "size": outcome.total_size,
        "bytes_sent": outcome.bytes_sent,
        "status": outcome.status_label,
    })
    .to_string();
    let record = AuditRecord {
        timestamp: config.audit.now_ms(),
        bot: config.machine_id.clone(),
        origin: Origin::Chat,
        call_id: req.req_id.clone(),
        tool: "file_relay".to_string(),
        argument_summary: summary,
        local_decision: outcome.decision.to_string(),
        result: outcome.status_label.clone(),
        duration_ms: outcome.duration_ms,
        error: outcome.error.clone(),
    };
    let _ = config.audit.append(&record);
}

fn classify_auth_error(path: &Path, reason: &str) -> FileErrorCode {
    if reason.starts_with("The user has forbidden") {
        return FileErrorCode::Forbidden;
    }
    if reason.contains("is not accessible:") && !path.exists() {
        return FileErrorCode::NotFound;
    }
    FileErrorCode::Forbidden
}

struct StreamState {
    file: tokio::fs::File,
    remaining: u64,
    cancel: CancelToken,
    bytes_sent: Arc<AtomicU64>,
}

async fn run_transfer(
    config: &FileRelayConfig,
    req: &FileFetchRequest,
    cancel: &CancelToken,
    out_tx: &mpsc::UnboundedSender<Frame>,
) -> TransferOutcome {
    let started = Instant::now();
    let fail = |code: FileErrorCode,
                decision: &'static str,
                label: &str,
                mime: Option<String>,
                total_size: Option<u64>,
                msg: String| {
        send_file_error(out_tx, &req.req_id, code, msg.clone());
        TransferOutcome {
            kind: TransferKind::Failed,
            decision,
            status_label: label.to_string(),
            mime,
            total_size,
            bytes_sent: 0,
            duration_ms: started.elapsed().as_millis() as u64,
            error: Some(msg),
        }
    };

    // 1. Validate upload_url against the paired Hub origin BEFORE touching disk.
    let upload_url = match validate_upload_url(&req.upload_url, &config.allowed_origin) {
        Ok(url) => url,
        Err(msg) => {
            return fail(
                FileErrorCode::InvalidUrl,
                "reject",
                "invalid_url",
                None,
                None,
                msg,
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
            "shared file not found".to_string(),
        );
    };
    if record.revoked {
        return fail(
            FileErrorCode::Revoked,
            "reject",
            "revoked",
            Some(record.mime),
            Some(record.size),
            "shared file has been revoked".to_string(),
        );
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
            "Files are turned off on this computer".to_string(),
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
            let code = classify_auth_error(&record.path, &reason);
            let label = match code {
                FileErrorCode::NotFound => "not_found",
                _ => "forbidden",
            };
            return fail(
                code,
                "reject",
                label,
                Some(record.mime),
                Some(record.size),
                reason,
            );
        }
        Err(_) => {
            return fail(
                FileErrorCode::IoError,
                "reject",
                "io_error",
                Some(record.mime),
                Some(record.size),
                "authorization check failed".to_string(),
            );
        }
    };

    if cancel.is_cancelled() {
        return TransferOutcome {
            kind: TransferKind::Cancelled,
            decision: "allow",
            status_label: "cancelled".to_string(),
            mime: Some(record.mime),
            total_size: Some(record.size),
            bytes_sent: 0,
            duration_ms: started.elapsed().as_millis() as u64,
            error: Some("cancelled".to_string()),
        };
    }

    // 4. Open file and inspect live size on the open handle (avoids TOCTOU).
    let mut file = match tokio::fs::File::open(&resolved_path).await {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            return fail(
                FileErrorCode::NotFound,
                "allow",
                "not_found",
                Some(record.mime),
                Some(record.size),
                "shared file no longer exists".to_string(),
            );
        }
        Err(err) => {
            return fail(
                FileErrorCode::IoError,
                "allow",
                "io_error",
                Some(record.mime),
                Some(record.size),
                format!("cannot open file: {err}"),
            );
        }
    };
    let metadata = match file.metadata().await {
        Ok(meta) => meta,
        Err(err) => {
            return fail(
                FileErrorCode::IoError,
                "allow",
                "io_error",
                Some(record.mime),
                Some(record.size),
                format!("cannot inspect file: {err}"),
            );
        }
    };
    if !metadata.is_file() {
        return fail(
            FileErrorCode::Forbidden,
            "reject",
            "forbidden",
            Some(record.mime),
            None,
            "shared path is no longer a regular file".to_string(),
        );
    }
    let total_size = metadata.len();

    // 5. Resolve byte range against live file size.
    let resolved_range = match resolve_range(total_size, req.range) {
        Ok(range) => range,
        Err(msg) => {
            return fail(
                FileErrorCode::RangeNotSatisfiable,
                "allow",
                "range_not_satisfiable",
                Some(record.mime),
                Some(total_size),
                msg,
            );
        }
    };

    if resolved_range.start > 0
        && let Err(err) = file.seek(SeekFrom::Start(resolved_range.start)).await
    {
        return fail(
            FileErrorCode::IoError,
            "allow",
            "io_error",
            Some(record.mime),
            Some(total_size),
            format!("cannot seek file: {err}"),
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
                Some(record.mime),
                Some(total_size),
                "invalid relay token header value".to_string(),
            );
        }
    };
    headers.insert(AUTHORIZATION, auth_value);
    if let Ok(v) = HeaderValue::from_str(&record.mime) {
        headers.insert(CONTENT_TYPE, v);
    }
    headers.insert(CONTENT_LENGTH, HeaderValue::from(resolved_range.length));
    headers.insert(HEADER_FILE_SIZE, HeaderValue::from(total_size));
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

    let bytes_sent_counter = Arc::new(AtomicU64::new(0));
    let state = StreamState {
        file,
        remaining: resolved_range.length,
        cancel: cancel.clone(),
        bytes_sent: Arc::clone(&bytes_sent_counter),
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
            Ok(0) => None,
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

    // 7. Stream POST with cooperative cancellation.
    let send_fut = config.http.post(upload_url).headers(headers).body(body).send();
    let result = tokio::select! {
        () = cancel.cancelled() => {
            return TransferOutcome {
                kind: TransferKind::Cancelled,
                decision: "allow",
                status_label: "cancelled".to_string(),
                mime: Some(record.mime),
                total_size: Some(total_size),
                bytes_sent: bytes_sent_counter.load(Ordering::Relaxed),
                duration_ms: started.elapsed().as_millis() as u64,
                error: Some("cancelled by Hub".to_string()),
            };
        }
        res = send_fut => res,
    };

    let bytes_sent = bytes_sent_counter.load(Ordering::Relaxed);
    let duration_ms = started.elapsed().as_millis() as u64;
    match result {
        Ok(resp) if resp.status().is_success() => TransferOutcome {
            kind: TransferKind::Completed,
            decision: "allow",
            status_label: format!("ok_{}", resolved_range.status),
            mime: Some(record.mime),
            total_size: Some(total_size),
            bytes_sent,
            duration_ms,
            error: None,
        },
        Ok(resp) => {
            let status = resp.status().as_u16();
            TransferOutcome {
                kind: TransferKind::Failed,
                decision: "allow",
                status_label: format!("http_{status}"),
                mime: Some(record.mime),
                total_size: Some(total_size),
                bytes_sent,
                duration_ms,
                error: Some(format!("relay upload returned HTTP {status}")),
            }
        }
        Err(err) => {
            if cancel.is_cancelled() {
                TransferOutcome {
                    kind: TransferKind::Cancelled,
                    decision: "allow",
                    status_label: "cancelled".to_string(),
                    mime: Some(record.mime),
                    total_size: Some(total_size),
                    bytes_sent,
                    duration_ms,
                    error: Some("cancelled by Hub".to_string()),
                }
            } else {
                TransferOutcome {
                    kind: TransferKind::Failed,
                    decision: "allow",
                    status_label: "upload_error".to_string(),
                    mime: Some(record.mime),
                    total_size: Some(total_size),
                    bytes_sent,
                    duration_ms,
                    error: Some(err.to_string()),
                }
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
        // Reject wrong host, scheme downgrade, port mismatch, userinfo, fragment.
        assert!(validate_upload_url("https://evil.example/upload", &https_hub).is_err());
        assert!(validate_upload_url("http://hub.tinybots.app/upload", &https_hub).is_err());
        assert!(validate_upload_url("https://hub.tinybots.app:8443/upload", &https_hub).is_err());
        assert!(validate_upload_url("https://user:pass@hub.tinybots.app/upload", &https_hub).is_err());
        assert!(validate_upload_url("https://hub.tinybots.app/upload#frag", &https_hub).is_err());
        assert!(validate_upload_url("file:///etc/passwd", &https_hub).is_err());

        // Remote plaintext ws:// / http:// hub origins are refused.
        assert!(HubOrigin::from_hub_or_ws_url("ws://remote.example.com/ws").is_err());
        assert!(HubOrigin::from_hub_or_ws_url("http://remote.example.com").is_err());

        // Loopback http:// allowed only when matching loopback hub origin.
        let local_hub = HubOrigin::from_hub_or_ws_url("ws://127.0.0.1:8787/ws").expect("local");
        assert!(validate_upload_url("http://127.0.0.1:8787/upload/1", &local_hub).is_ok());
        assert!(validate_upload_url("http://127.0.0.1:9999/upload/1", &local_hub).is_err());
        assert!(validate_upload_url("http://localhost:8787/upload/1", &local_hub).is_err());
    }

    #[test]
    fn resolve_range_handles_full_open_closed_clamped_and_oob() {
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
            resolve_range(100, Some(FileRange { start: 10, end: Some(19) })).expect("closed"),
            ResolvedRange {
                status: 206,
                start: 10,
                length: 10,
                content_range: Some("bytes 10-19/100".to_string()),
            }
        );
        assert_eq!(
            resolve_range(100, Some(FileRange { start: 80, end: None })).expect("open"),
            ResolvedRange {
                status: 206,
                start: 80,
                length: 20,
                content_range: Some("bytes 80-99/100".to_string()),
            }
        );
        // Clamp end past EOF per RFC 9110.
        assert_eq!(
            resolve_range(100, Some(FileRange { start: 90, end: Some(500) })).expect("clamped"),
            ResolvedRange {
                status: 206,
                start: 90,
                length: 10,
                content_range: Some("bytes 90-99/100".to_string()),
            }
        );
        assert!(resolve_range(100, Some(FileRange { start: 100, end: None })).is_err());
        assert!(resolve_range(0, Some(FileRange { start: 0, end: Some(0) })).is_err());
        assert!(resolve_range(100, Some(FileRange { start: 50, end: Some(40) })).is_err());
    }

    #[test]
    fn header_name_percent_encoding_is_ascii_safe() {
        assert_eq!(percent_encode_header_value("demo_1.mp3"), "demo_1.mp3");
        assert_eq!(
            percent_encode_header_value("my song\r\n测试.mp3"),
            "my%20song%0D%0A%E6%B5%8B%E8%AF%95.mp3"
        );
    }
}
