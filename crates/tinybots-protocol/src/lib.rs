//! Thin-envelope protocol types: the 10 frames of design v7 §6.4 plus four
//! for owner-started remote updates.
//!
//! Wire-level compatibility with `@tinybots/protocol` is verified by round-trip
//! unit tests against `packages/protocol/test-vectors/frames.json`.

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// The allowed thin-envelope frame types (design v7 §6.4, remote updates,
/// local agent availability/limit reporting, keep-calls, and file relay).
///
/// Explicitly excludes settings mutation, local rule edits, resume-from-pause,
/// telemetry toggles, and package installation frames. `update` only says
/// "update now"; it carries no address, key or package. `agent_usage` is
/// narrower than telemetry: operational agent availability state for the
/// owner's own Hub, derived locally and visible in the app. `file_fetch`,
/// `file_cancel` and `file_error` are control frames only — file bytes never
/// traverse the WebSocket.
pub const FRAME_TYPES: [&str; 19] = [
    "hello",
    "challenge",
    "auth",
    "status",
    "ping",
    "pong",
    "call",
    "result",
    "cancel",
    "revoked",
    "hub_features",
    "update",
    "update_info",
    "update_status",
    "agent_usage",
    "lost_calls",
    "file_fetch",
    "file_cancel",
    "file_error",
];

#[derive(Debug)]
pub enum ProtocolError {
    Json(serde_json::Error),
    Validation(String),
}

impl fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Json(err) => write!(f, "JSON protocol error: {err}"),
            Self::Validation(msg) => write!(f, "Protocol validation error: {msg}"),
        }
    }
}

impl std::error::Error for ProtocolError {}

impl From<serde_json::Error> for ProtocolError {
    fn from(value: serde_json::Error) -> Self {
        Self::Json(value)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Platform {
    Macos,
    Windows,
    Linux,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolKind {
    Screen,
    Fs,
    Run,
    Agent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Origin {
    Chat,
    Routine,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResultStatus {
    Ok,
    RejectedLocal,
    Paused,
    Busy,
    TooLarge,
    Cancelled,
    Timeout,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum JsonRpcId {
    String(String),
    Number(i64),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct McpToolDefinition {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(rename = "inputSchema")]
    pub input_schema: Map<String, Value>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolDescriptor {
    pub def: McpToolDefinition,
    pub kind: ToolKind,
    pub readonly: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct McpToolsCallParams {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arguments: Option<Map<String, Value>>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct McpToolsCallRequest {
    pub jsonrpc: String,
    pub id: JsonRpcId,
    pub method: String,
    pub params: McpToolsCallParams,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct McpJsonRpcResponse {
    pub jsonrpc: String,
    pub id: Option<JsonRpcId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdatePhase {
    Waiting,
    Downloading,
    Installing,
    Restarting,
    UpToDate,
    Failed,
}

impl UpdatePhase {
    /// Still running: another request joins this one instead of starting again.
    pub const fn is_active(self) -> bool {
        !matches!(self, Self::UpToDate | Self::Failed)
    }
}

/// One web-started update as the app reports it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateJob {
    pub id: String,
    pub phase: UpdatePhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateUnsupportedReason {
    Deb,
    UnsupportedPlatform,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentUsageId {
    Codex,
    Claude,
    Antigravity,
    Opencode,
    Pi,
    Grok,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentReadyState {
    Yes,
    NotInstalled,
    SignedOut,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentUsageStatus {
    Ok,
    Low,
    Exhausted,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentUsageSource {
    Probe,
    RunError,
    Manual,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentUsageConfidence {
    High,
    Low,
}

pub const MAX_AGENT_USAGE_ENTRIES: usize = 6;

/// Privacy-safe local agent availability and usage snapshot.
/// Fixed enums and numbers only: never carries task text, paths, outputs, or error strings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentUsageEntry {
    pub agent_id: AgentUsageId,
    pub ready: AgentReadyState,
    pub status: AgentUsageStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_pct: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<u64>,
    pub source: AgentUsageSource,
    pub confidence: AgentUsageConfidence,
    pub watching: bool,
    pub measured_at: u64,
}

/// Optional byte range for `file_fetch`: either `start` (with optional
/// inclusive `end >= start`), or trailing `suffix` (`bytes=-<suffix>`) alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FileRange {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suffix: Option<u64>,
}

/// Machine-readable error codes returned by `file_error` for pre-POST
/// rejections and upload failures (including non-2xx replies and I/O errors).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileErrorCode {
    NotFound,
    Forbidden,
    Revoked,
    RangeNotSatisfiable,
    IoError,
    InvalidUrl,
}

/// Request header on the node's WebSocket upgrade listing the extras it accepts.
pub const NODE_CAPS_HEADER: &str = "x-tinybots-node-caps";
pub const NODE_CAP_BOT_AVATAR: &str = "bot-avatar";
pub const NODE_CAP_AGENT_USAGE: &str = "agent-usage";
pub const NODE_CAP_KEEP_CALLS: &str = "keep-calls";
pub const NODE_CAP_FILE_RELAY: &str = "file-relay";
pub const NODE_CAPS: &str = "bot-avatar,agent-usage,keep-calls,file-relay";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case", deny_unknown_fields)]
pub enum Frame {
    Hello {
        m: String,
        hub_id: String,
        platform: Platform,
        node_version: String,
    },
    Challenge {
        nonce: String,
    },
    Auth {
        sig: String,
    },
    Status {
        m: String,
        paused: bool,
        tools_hash: String,
        tools: Vec<ToolDescriptor>,
    },
    Ping {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ts: Option<u64>,
    },
    Pong {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ts: Option<u64>,
    },
    Call {
        m: String,
        id: String,
        bot: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bot_name: Option<String>,
        /// Character id. Only sent to nodes that advertise `bot-avatar`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bot_avatar: Option<String>,
        origin: Origin,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        deadline_ms: Option<u64>,
        mcp: McpToolsCallRequest,
    },
    Result {
        m: String,
        id: String,
        status: ResultStatus,
        ms: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mcp: Option<McpJsonRpcResponse>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Cancel {
        m: String,
        id: String,
    },
    Revoked {
        m: String,
    },
    HubFeatures {
        remote_update: bool,
        /// Only sent to nodes that advertise `agent-usage`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent_usage: Option<bool>,
        /// Calls the Hub still waits for. Only sent to nodes that advertise
        /// `keep-calls`; its presence means the Hub waits out a short disconnect.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        open_calls: Option<Vec<String>>,
        /// Only sent to nodes that advertise `file-relay`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        file_relay: Option<bool>,
    },
    /// The `open_calls` this computer is not running and has no result for.
    LostCalls {
        m: String,
        ids: Vec<String>,
    },
    /// Hub → Node control frame asking the node to stream a shared file over outbound HTTPS POST.
    FileFetch {
        req_id: String,
        file_id: String,
        upload_url: String,
        token: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        range: Option<FileRange>,
    },
    /// Hub → Node control frame cancelling an active `file_fetch` stream.
    FileCancel {
        req_id: String,
    },
    /// Node → Hub control frame signalling pre-POST rejection or upload failure.
    FileError {
        req_id: String,
        code: FileErrorCode,
        message: String,
        /// Live file size in bytes when known (populated on `range_not_satisfiable`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        size: Option<u64>,
    },
    Update {
        m: String,
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        version: Option<String>,
    },
    UpdateInfo {
        m: String,
        remote: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<UpdateUnsupportedReason>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        job: Option<UpdateJob>,
    },
    UpdateStatus {
        m: String,
        job: UpdateJob,
    },
    AgentUsage {
        m: String,
        agents: Vec<AgentUsageEntry>,
    },
}

fn require_non_empty(field: &str, value: &str) -> Result<(), ProtocolError> {
    if value.is_empty() {
        return Err(ProtocolError::Validation(format!(
            "field '{field}' must be non-empty"
        )));
    }
    Ok(())
}

impl Frame {
    pub fn from_json_str(input: &str) -> Result<Self, ProtocolError> {
        let frame: Self = serde_json::from_str(input)?;
        frame.validate()?;
        Ok(frame)
    }

    pub fn from_json_value(value: Value) -> Result<Self, ProtocolError> {
        let frame: Self = serde_json::from_value(value)?;
        frame.validate()?;
        Ok(frame)
    }

    pub fn to_json_string(&self) -> Result<String, ProtocolError> {
        self.validate()?;
        Ok(serde_json::to_string(self)?)
    }

    pub fn to_json_value(&self) -> Result<Value, ProtocolError> {
        self.validate()?;
        Ok(serde_json::to_value(self)?)
    }

    pub fn validate(&self) -> Result<(), ProtocolError> {
        match self {
            Self::Hello {
                m,
                hub_id,
                node_version,
                ..
            } => {
                require_non_empty("m", m)?;
                require_non_empty("hub_id", hub_id)?;
                require_non_empty("node_version", node_version)?;
            }
            Self::Challenge { nonce } => {
                require_non_empty("nonce", nonce)?;
            }
            Self::Auth { sig } => {
                require_non_empty("sig", sig)?;
            }
            Self::Status {
                m,
                tools_hash,
                tools,
                ..
            } => {
                require_non_empty("m", m)?;
                require_non_empty("tools_hash", tools_hash)?;
                for tool in tools {
                    require_non_empty("def.name", &tool.def.name)?;
                }
            }
            Self::Ping { .. } | Self::Pong { .. } => {}
            Self::Call {
                m,
                id,
                bot,
                deadline_ms,
                mcp,
                ..
            } => {
                require_non_empty("m", m)?;
                require_non_empty("id", id)?;
                require_non_empty("bot", bot)?;
                if let Some(0) = deadline_ms {
                    return Err(ProtocolError::Validation(
                        "field 'deadline_ms' must be positive".to_string(),
                    ));
                }
                if mcp.jsonrpc != "2.0" {
                    return Err(ProtocolError::Validation(
                        "mcp.jsonrpc must be '2.0'".to_string(),
                    ));
                }
                if mcp.method != "tools/call" {
                    return Err(ProtocolError::Validation(
                        "mcp.method must be 'tools/call'".to_string(),
                    ));
                }
                require_non_empty("mcp.params.name", &mcp.params.name)?;
            }
            Self::Result { m, id, mcp, .. } => {
                require_non_empty("m", m)?;
                require_non_empty("id", id)?;
                if let Some(resp) = mcp {
                    if resp.jsonrpc != "2.0" {
                        return Err(ProtocolError::Validation(
                            "mcp.jsonrpc must be '2.0'".to_string(),
                        ));
                    }
                    if resp.result.is_some() == resp.error.is_some() {
                        return Err(ProtocolError::Validation(
                            "JSON-RPC response must contain exactly one of 'result' or 'error'"
                                .to_string(),
                        ));
                    }
                }
            }
            Self::Cancel { m, id } => {
                require_non_empty("m", m)?;
                require_non_empty("id", id)?;
            }
            Self::Revoked { m } => {
                require_non_empty("m", m)?;
            }
            Self::HubFeatures { open_calls, .. } => {
                for id in open_calls.iter().flatten() {
                    require_non_empty("open_calls", id)?;
                }
            }
            Self::LostCalls { m, ids } => {
                require_non_empty("m", m)?;
                if ids.is_empty() {
                    return Err(ProtocolError::Validation(
                        "field 'ids' must be non-empty".to_string(),
                    ));
                }
                for id in ids {
                    require_non_empty("ids", id)?;
                }
            }
            Self::Update { m, id, version } => {
                require_non_empty("m", m)?;
                require_non_empty("id", id)?;
                if let Some(version) = version {
                    require_non_empty("version", version)?;
                }
            }
            Self::UpdateInfo { m, job, .. } => {
                require_non_empty("m", m)?;
                if let Some(job) = job {
                    require_non_empty("job.id", &job.id)?;
                }
            }
            Self::UpdateStatus { m, job } => {
                require_non_empty("m", m)?;
                require_non_empty("job.id", &job.id)?;
            }
            Self::AgentUsage { m, agents } => {
                require_non_empty("m", m)?;
                if agents.len() > MAX_AGENT_USAGE_ENTRIES {
                    return Err(ProtocolError::Validation(format!(
                        "field 'agents' must contain at most {MAX_AGENT_USAGE_ENTRIES} entries"
                    )));
                }
                let mut seen = std::collections::BTreeSet::new();
                for entry in agents {
                    if !seen.insert(entry.agent_id) {
                        return Err(ProtocolError::Validation(
                            "field 'agents' must not contain duplicate agent_id entries"
                                .to_string(),
                        ));
                    }
                    if let Some(pct) = entry.remaining_pct
                        && pct > 100
                    {
                        return Err(ProtocolError::Validation(
                            "field 'remaining_pct' must be between 0 and 100".to_string(),
                        ));
                    }
                }
            }
            Self::FileFetch {
                req_id,
                file_id,
                upload_url,
                token,
                range,
            } => {
                require_non_empty("req_id", req_id)?;
                require_non_empty("file_id", file_id)?;
                require_non_empty("upload_url", upload_url)?;
                require_non_empty("token", token)?;
                if let Some(range) = range {
                    match (range.start, range.end, range.suffix) {
                        (None, None, Some(suffix)) => {
                            if suffix == 0 {
                                return Err(ProtocolError::Validation(
                                    "field 'range.suffix' must be positive".to_string(),
                                ));
                            }
                        }
                        (_, _, Some(_)) => {
                            return Err(ProtocolError::Validation(
                                "field 'range.suffix' is mutually exclusive with 'start'/'end'"
                                    .to_string(),
                            ));
                        }
                        (Some(start), Some(end), None) => {
                            if end < start {
                                return Err(ProtocolError::Validation(
                                    "field 'range.end' must be >= 'range.start'".to_string(),
                                ));
                            }
                        }
                        (Some(_), None, None) => {}
                        (None, _, None) => {
                            return Err(ProtocolError::Validation(
                                "range must specify 'start' or 'suffix'".to_string(),
                            ));
                        }
                    }
                }
            }
            Self::FileCancel { req_id } | Self::FileError { req_id, .. } => {
                require_non_empty("req_id", req_id)?;
            }
        }
        Ok(())
    }

    pub const fn frame_type(&self) -> &'static str {
        match self {
            Self::Hello { .. } => "hello",
            Self::Challenge { .. } => "challenge",
            Self::Auth { .. } => "auth",
            Self::Status { .. } => "status",
            Self::Ping { .. } => "ping",
            Self::Pong { .. } => "pong",
            Self::Call { .. } => "call",
            Self::Result { .. } => "result",
            Self::Cancel { .. } => "cancel",
            Self::Revoked { .. } => "revoked",
            Self::HubFeatures { .. } => "hub_features",
            Self::Update { .. } => "update",
            Self::UpdateInfo { .. } => "update_info",
            Self::UpdateStatus { .. } => "update_status",
            Self::AgentUsage { .. } => "agent_usage",
            Self::LostCalls { .. } => "lost_calls",
            Self::FileFetch { .. } => "file_fetch",
            Self::FileCancel { .. } => "file_cancel",
            Self::FileError { .. } => "file_error",
        }
    }

    pub fn machine_id(&self) -> Option<&str> {
        match self {
            Self::Hello { m, .. }
            | Self::Status { m, .. }
            | Self::Call { m, .. }
            | Self::Result { m, .. }
            | Self::Cancel { m, .. }
            | Self::Revoked { m }
            | Self::Update { m, .. }
            | Self::UpdateInfo { m, .. }
            | Self::UpdateStatus { m, .. }
            | Self::AgentUsage { m, .. }
            | Self::LostCalls { m, .. } => Some(m),
            Self::Challenge { .. }
            | Self::Auth { .. }
            | Self::Ping { .. }
            | Self::Pong { .. }
            | Self::HubFeatures { .. }
            | Self::FileFetch { .. }
            | Self::FileCancel { .. }
            | Self::FileError { .. } => None,
        }
    }

    pub fn call_id(&self) -> Option<&str> {
        match self {
            Self::Call { id, .. } | Self::Result { id, .. } | Self::Cancel { id, .. } => Some(id),
            _ => None,
        }
    }

    pub const fn is_node_to_hub(&self) -> bool {
        matches!(
            self,
            Self::Hello { .. }
                | Self::Auth { .. }
                | Self::Status { .. }
                | Self::Ping { .. }
                | Self::Pong { .. }
                | Self::Result { .. }
                | Self::UpdateInfo { .. }
                | Self::UpdateStatus { .. }
                | Self::AgentUsage { .. }
                | Self::LostCalls { .. }
                | Self::FileError { .. }
        )
    }

    pub const fn is_hub_to_node(&self) -> bool {
        matches!(
            self,
            Self::Challenge { .. }
                | Self::Ping { .. }
                | Self::Pong { .. }
                | Self::Call { .. }
                | Self::Cancel { .. }
                | Self::Revoked { .. }
                | Self::HubFeatures { .. }
                | Self::Update { .. }
                | Self::FileFetch { .. }
                | Self::FileCancel { .. }
        )
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use serde::Deserialize;
    use serde_json::Value;

    use super::*;

    const SHARED_VECTORS_JSON: &str =
        include_str!("../../../packages/protocol/test-vectors/frames.json");

    #[derive(Deserialize)]
    struct VectorFile {
        version: u32,
        valid: Vec<ValidVector>,
        invalid: Vec<InvalidVector>,
    }

    #[derive(Deserialize)]
    struct ValidVector {
        name: String,
        direction: String,
        frame: Value,
    }

    #[derive(Deserialize)]
    struct InvalidVector {
        name: String,
        reason: String,
        frame: Value,
    }

    #[test]
    fn shared_vectors_round_trip_with_wire_parity() {
        let vectors: VectorFile =
            serde_json::from_str(SHARED_VECTORS_JSON).expect("parse shared frames.json");
        assert_eq!(vectors.version, 1);

        let mut seen_types = BTreeSet::new();
        let mut seen_statuses = BTreeSet::new();
        let mut seen_kinds = BTreeSet::new();
        let mut seen_origins = BTreeSet::new();

        for vector in vectors.valid {
            let parsed = Frame::from_json_value(vector.frame.clone())
                .unwrap_or_else(|err| panic!("valid vector '{}' failed: {err}", vector.name));
            let round_tripped = parsed
                .to_json_value()
                .unwrap_or_else(|err| panic!("serialize vector '{}' failed: {err}", vector.name));

            assert_eq!(
                round_tripped, vector.frame,
                "wire-level round-trip mismatch for vector '{}'",
                vector.name
            );

            match vector.direction.as_str() {
                "node_to_hub" => {
                    assert!(parsed.is_node_to_hub(), "{}", vector.name);
                    assert!(!parsed.is_hub_to_node(), "{}", vector.name);
                }
                "hub_to_node" => {
                    assert!(parsed.is_hub_to_node(), "{}", vector.name);
                    assert!(!parsed.is_node_to_hub(), "{}", vector.name);
                }
                "both" => {
                    assert!(parsed.is_node_to_hub(), "{}", vector.name);
                    assert!(parsed.is_hub_to_node(), "{}", vector.name);
                }
                other => panic!("unexpected direction '{other}'"),
            }

            seen_types.insert(parsed.frame_type());
            if let Frame::Result { status, .. } = &parsed {
                seen_statuses.insert(*status);
            }
            if let Frame::Status { tools, .. } = &parsed {
                for tool in tools {
                    seen_kinds.insert(tool.kind);
                }
            }
            if let Frame::Call { origin, .. } = &parsed {
                seen_origins.insert(*origin);
            }
        }

        let expected_types: BTreeSet<&str> = FRAME_TYPES.into_iter().collect();
        assert_eq!(seen_types, expected_types);
        assert_eq!(seen_statuses.len(), 7);
        assert_eq!(seen_kinds.len(), 4);
        assert_eq!(seen_origins.len(), 2);
    }

    #[test]
    fn shared_invalid_vectors_are_rejected() {
        let vectors: VectorFile =
            serde_json::from_str(SHARED_VECTORS_JSON).expect("parse shared frames.json");

        for vector in vectors.invalid {
            let parsed = Frame::from_json_value(vector.frame);
            assert!(
                parsed.is_err(),
                "invalid vector '{}' ({}) should have been rejected",
                vector.name,
                vector.reason
            );
        }
    }
}
