//! Local agent CLI tools: `agent_codex`, `agent_claude`, `agent_antigravity`,
//! `agent_opencode`, `agent_pi`, and `agent_grok`.
//!
//! All use fixed non-interactive templates, deliver `task` only over stdin,
//! run in any working folder that is not on the local deny list, use the
//! user's environment/PATH, and return the final answer plus success state.
//! Missing binaries and unauthenticated CLIs produce short actionable messages.
//! Credentials are never read or returned, and no active allowance/balance
//! probes are ever run.

use std::fs;
use std::io::{self, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tinybots_protocol::{
    AgentReadyState, AgentUsageConfidence, AgentUsageId, AgentUsageSource, AgentUsageStatus,
    ResultStatus,
};

use crate::agent_usage::{
    AgentRunObservation, AgentUsageLink, LOW_CONFIDENCE_EXHAUSTED_TTL_MS, now_unix_ms,
    round_down_10,
};
use crate::executor::{ExecutionOutcome, ExecutionRequest};
use crate::executors::path_env::ProgramResolver;
use crate::executors::process::{
    DEFAULT_MAX_OUTPUT_BYTES, ProcessError, ProcessOutcome, ProcessSpec, Tail, run_process,
    tail_from_bytes,
};
use crate::executors::{respond_with_meta, tool_error};
use crate::permissions::folders::authorize_working_directory;
use crate::permissions::settings::Settings;
use crate::provider_log::{classify_provider_reason, log_provider_error};

/// Raw stdout capture budget for structured JSONL agent streams so JSON
/// escaping/wrapper fields never truncate a 64 KiB final assistant message.
/// The extracted final answer is still capped strictly at `DEFAULT_MAX_OUTPUT_BYTES`.
const AGENT_JSON_CAPTURE_BYTES: usize = 256 * 1024;

/// Minimum reset delay (5 min) required before a `rate_limit` with a reset hint
/// is treated as quota exhaustion rather than a transient 429 retry.
const MIN_EXHAUSTION_RESET_DELAY_MS: u64 = 5 * 60 * 1000;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum AgentKind {
    Codex,
    Claude,
    Antigravity,
    Opencode,
    Pi,
    Grok,
}

impl AgentKind {
    fn binary_name(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Antigravity => "agy",
            Self::Opencode => "opencode",
            Self::Pi => "pi",
            Self::Grok => "grok",
        }
    }

    fn display_name(self) -> &'static str {
        match self {
            Self::Codex => "Codex CLI",
            Self::Claude => "Claude Code CLI",
            Self::Antigravity => "Antigravity CLI",
            Self::Opencode => "opencode CLI",
            Self::Pi => "Pi CLI",
            Self::Grok => "Grok Build",
        }
    }

    fn usage_id(self) -> AgentUsageId {
        match self {
            Self::Codex => AgentUsageId::Codex,
            Self::Claude => AgentUsageId::Claude,
            Self::Antigravity => AgentUsageId::Antigravity,
            Self::Opencode => AgentUsageId::Opencode,
            Self::Pi => AgentUsageId::Pi,
            Self::Grok => AgentUsageId::Grok,
        }
    }

    /// ACP v1 stdio entrypoint when one exists locally for this agent.
    fn acp_command(self) -> Option<(&'static str, Vec<&'static str>)> {
        match self {
            Self::Antigravity => Some(("agy", vec!["acp"])),
            Self::Opencode => Some(("opencode", vec!["acp"])),
            // Vendor-maintained adapters; absent adapters keep legacy CLI.
            Self::Claude => Some(("claude-agent-acp", Vec::new())),
            Self::Pi => Some(("pi-acp", Vec::new())),
            Self::Codex | Self::Grok => None,
        }
    }

    fn agent_id_str(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Antigravity => "antigravity",
            Self::Opencode => "opencode",
            Self::Pi => "pi",
            Self::Grok => "grok",
        }
    }

    fn from_tool(tool_name: &str) -> Option<Self> {
        match tool_name {
            "agent_codex" => Some(Self::Codex),
            "agent_claude" => Some(Self::Claude),
            "agent_antigravity" => Some(Self::Antigravity),
            "agent_opencode" => Some(Self::Opencode),
            "agent_pi" => Some(Self::Pi),
            "agent_grok" => Some(Self::Grok),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RateLimitEventStatus {
    Allowed,
    AllowedWarning,
    Rejected,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StructuredRateLimit {
    status: RateLimitEventStatus,
    reset_at: Option<u64>,
    remaining_pct: Option<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StructuredError {
    code: Option<String>,
    message: String,
    status: Option<u16>,
    reset_at: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedAgentRun {
    final_answer: String,
    output_ok: Option<bool>,
    used_tokens: Option<u64>,
    rate_limit_event: Option<StructuredRateLimit>,
    structured_errors: Vec<StructuredError>,
    parsed_structured: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ClassifiedRunSignal {
    observation: AgentRunObservation,
    limit_hit: bool,
}

pub async fn execute(
    request: &ExecutionRequest,
    settings: &Settings,
    home_dir: Option<&Path>,
    config_dir: Option<&Path>,
    resolver: &ProgramResolver,
    agent_usage: Option<&AgentUsageLink>,
    settings_path: Option<&Path>,
    audit: Option<&std::sync::Arc<crate::audit::AuditLog>>,
) -> ExecutionOutcome {
    let log_path = config_dir.map(|dir| dir.join("provider-errors.jsonl"));
    let provider = AgentKind::from_tool(&request.tool_name)
        .map(|kind| kind.binary_name())
        .unwrap_or("agent");
    let Some(kind) = AgentKind::from_tool(&request.tool_name) else {
        return tool_error(
            request,
            format!("unsupported agent tool '{}'", request.tool_name),
        );
    };
    let task = match required_string(request, "task") {
        Ok(task) => task,
        Err(reason) => return tool_error(request, reason),
    };
    let cwd = match required_string(request, "cwd") {
        Ok(cwd) => cwd,
        Err(reason) => return tool_error(request, reason),
    };
    if task.contains('\0') {
        return tool_error(request, "argument 'task' contains a NUL byte");
    }

    let enabled = match kind {
        AgentKind::Codex => settings.agents.codex,
        AgentKind::Claude => settings.agents.claude,
        AgentKind::Antigravity => settings.agents.antigravity,
        AgentKind::Opencode => settings.agents.opencode,
        AgentKind::Pi => settings.agents.pi,
        AgentKind::Grok => settings.agents.grok,
    };
    if !enabled {
        return tool_error(
            request,
            format!("{} is turned off in local settings", kind.display_name()),
        );
    }

    let settings_for_auth = settings.clone();
    let home = home_dir.map(Path::to_path_buf);
    let cwd_for_auth = cwd.clone();
    let resolved_cwd = match tokio::task::spawn_blocking(move || {
        authorize_working_directory(&settings_for_auth, home.as_deref(), &cwd_for_auth)
    })
    .await
    {
        Ok(Ok(path)) => path,
        Ok(Err(reason)) => return tool_error(request, reason),
        Err(_) => return tool_error(request, "could not authorize working directory"),
    };
    let path_env = resolver.path_env();
    let timeout_min = settings.agents.timeout_min.max(1);
    let timeout = Duration::from_secs(u64::from(timeout_min) * 60);

    // ---- ACP runtime selection (machine-local settings only) ----
    use crate::permissions::settings::{AgentApprovalSetting, AgentRuntimeSetting};
    let approval = settings.agents.approval;
    if approval == AgentApprovalSetting::Deny {
        return tool_error(
            request,
            format!(
                "{} is not allowed: agents.approval is set to deny in local settings",
                kind.display_name()
            ),
        );
    }
    let runtime = settings.agents.runtime;
    let acp_entry = kind.acp_command();
    let acp_program = match (runtime, acp_entry.as_ref()) {
        (AgentRuntimeSetting::Cli, _) => None,
        (_, Some((bin, _))) => resolver.resolve_async(bin).await,
        (_, None) => None,
    };
    let want_acp = match runtime {
        AgentRuntimeSetting::Cli => false,
        AgentRuntimeSetting::Acp => {
            if acp_entry.is_none() || acp_program.is_none() {
                return tool_error(
                    request,
                    format!(
                        "ACP runtime is requested for {} but its ACP entrypoint ({}) is not installed on this computer",
                        kind.display_name(),
                        acp_entry.map(|(bin, _)| bin).unwrap_or("none")
                    ),
                );
            }
            true
        }
        AgentRuntimeSetting::Auto => acp_program.is_some() && crate::acp::hub_accepts_events(),
    };
    if approval == AgentApprovalSetting::Ask
        && (!want_acp || !crate::acp::hub_accepts_events())
    {
        return tool_error(
            request,
            "agents.approval = ask requires the ACP runtime and a Hub that supports agent activity",
        );
    }
    if want_acp {
        let program = acp_program.expect("checked above");
        let (_, acp_args) = acp_entry.expect("checked above");
        let outcome = crate::acp::client::run_acp_call(
            crate::acp::hub::AcpHub::global_arc(),
            crate::acp::client::AcpLaunch {
                program,
                args: acp_args.iter().map(|arg| (*arg).to_string()).collect(),
                cwd: resolved_cwd.clone(),
                env_path: Some(path_env.clone()),
            },
            crate::acp::client::AcpCallConfig {
                call_id: request.call_id.clone(),
                agent_id: kind.agent_id_str().to_string(),
                session_cwd: resolved_cwd.clone(),
                task: task.clone(),
                timeout,
                settings_path: settings_path.map(Path::to_path_buf),
                initial_settings: settings.clone(),
                audit: audit.cloned(),
                bot: request.bot.clone(),
                origin: request.origin,
                tool_name: request.tool_name.clone(),
            },
            request.cancel.clone(),
        )
        .await;
        use crate::acp::client::AcpErrorKind;
        let startup_failed = outcome
            .error
            .as_ref()
            .is_some_and(|(kind, _)| kind.is_startup_failure());
        let fallback_ok = runtime == AgentRuntimeSetting::Auto
            && approval == AgentApprovalSetting::Auto
            && !outcome.started
            && startup_failed;
        if !fallback_ok {
            let now_ms = now_unix_ms();
            match outcome.error.as_ref() {
                Some((AcpErrorKind::AuthRequired, _)) => {
                    if let Some(link) = agent_usage {
                        link.record_signed_out(kind.usage_id(), now_ms);
                    }
                    log_provider_error(
                        log_path.as_deref(),
                        provider,
                        None,
                        None,
                        Some("unauthenticated"),
                        &unauthenticated_message(kind),
                        None,
                    );
                    return respond_with_meta(
                        request,
                        unauthenticated_message(kind),
                        true,
                        agent_meta_json(
                            &AgentRunObservation {
                                agent_id: kind.usage_id(),
                                ready: AgentReadyState::SignedOut,
                                status: AgentUsageStatus::Unknown,
                                remaining_pct: None,
                                used_tokens: None,
                                reset_at: None,
                                source: AgentUsageSource::RunError,
                                confidence: AgentUsageConfidence::High,
                            },
                            false,
                        ),
                    );
                }
                Some((AcpErrorKind::Cancelled, msg)) => {
                    return ExecutionOutcome::error(
                        ResultStatus::Cancelled,
                        format!("{} was cancelled ({msg})", kind.binary_name()),
                    );
                }
                Some((AcpErrorKind::Timeout, msg)) => {
                    return ExecutionOutcome::error(
                        ResultStatus::Timeout,
                        format!("{} timed out ({msg})", kind.binary_name()),
                    );
                }
                _ => {}
            }
            if outcome.error.is_none() && outcome.stop_reason.as_deref() == Some("cancelled") {
                return ExecutionOutcome::error(
                    ResultStatus::Cancelled,
                    format!("{} was cancelled", kind.display_name()),
                );
            }
            let succeeded =
                outcome.error.is_none() && outcome.stop_reason.as_deref() == Some("end_turn");
            let acp_detail = outcome
                .error
                .as_ref()
                .map(|(_, msg)| msg.as_str())
                .unwrap_or("");
            let signal = classify_acp_run_signal(
                kind.usage_id(),
                succeeded,
                outcome.used_tokens,
                acp_detail,
                now_ms,
            );
            if let Some(link) = agent_usage {
                link.record(signal.observation.clone(), now_ms);
            }
            if !succeeded {
                let detail = acp_detail.to_string();
                let code = detail_error_code(&detail);
                log_provider_error(
                    log_path.as_deref(),
                    provider,
                    None,
                    extract_http_status(&detail),
                    Some(&code),
                    &detail,
                    None,
                );
            }
            let text = acp_result_text(succeeded, &outcome.final_answer, acp_detail);
            return respond_with_meta(
                request,
                text,
                false,
                agent_meta_json(&signal.observation, signal.limit_hit),
            );
        }
        // startup failure in Auto mode: fall through once to the legacy CLI.
    }

    let Some(program) = resolver.resolve_async(kind.binary_name()).await else {
        let now_ms = now_unix_ms();
        if let Some(link) = agent_usage {
            link.record_not_installed(kind.usage_id(), now_ms);
        }
        log_provider_error(
            log_path.as_deref(),
            provider,
            None,
            None,
            Some("not_installed"),
            &missing_message(kind),
            None,
        );
        return respond_with_meta(
            request,
            missing_message(kind),
            true,
            agent_meta_json(
                &AgentRunObservation {
                    agent_id: kind.usage_id(),
                    ready: AgentReadyState::NotInstalled,
                    status: AgentUsageStatus::Unknown,
                    remaining_pct: None,
                    used_tokens: None,
                    reset_at: None,
                    source: AgentUsageSource::RunError,
                    confidence: AgentUsageConfidence::High,
                },
                false,
            ),
        );
    };
    // Created before the process guard so dropping/aborting the future kills
    // the child first, then removes the temporary output directory.
    let temp = if kind == AgentKind::Codex {
        match tokio::task::spawn_blocking(AgentTemp::new).await {
            Ok(Ok(temp)) => Some(temp),
            Ok(Err(err)) => {
                return tool_error(
                    request,
                    format!("could not create temporary output file for codex: {err}"),
                );
            }
            Err(_) => return tool_error(request, "could not create temporary output file"),
        }
    } else {
        None
    };

    let args = build_args(
        kind,
        &resolved_cwd,
        temp.as_ref().map(|temp| temp.path.as_path()),
        timeout_min,
        settings.agents.use_own_setup,
    );
    let stdin_data = build_stdin(kind, &task);
    let spec = ProcessSpec {
        program,
        args,
        cwd: resolved_cwd.clone(),
        path_env,
        stdin_data: Some(stdin_data),
        timeout,
        max_output: AGENT_JSON_CAPTURE_BYTES,
        keep_start: 0,
    };

    match run_process(spec, &request.cancel).await {
        Err(ProcessError::Spawn { source }) => {
            let message = format!(
                "could not start {}: {source}. Check that {} is installed and usable on this computer.",
                kind.binary_name(),
                kind.display_name()
            );
            log_provider_error(
                log_path.as_deref(),
                provider,
                None,
                None,
                Some("spawn_failed"),
                &message,
                None,
            );
            tool_error(request, message)
        }
        Ok(ProcessOutcome::TimedOut) => {
            let message = format!(
                "{} timed out after {timeout_min} minute(s) and was killed",
                kind.binary_name()
            );
            log_provider_error(
                log_path.as_deref(),
                provider,
                None,
                None,
                Some("timeout"),
                &message,
                None,
            );
            ExecutionOutcome::error(ResultStatus::Timeout, message)
        }
        Ok(ProcessOutcome::Cancelled) => ExecutionOutcome::error(
            ResultStatus::Cancelled,
            format!("{} was cancelled and killed", kind.binary_name()),
        ),
        Ok(ProcessOutcome::Exited {
            exit_code,
            stdout,
            stderr,
            ..
        }) => {
            let now_ms = now_unix_ms();
            let mut succeeded = exit_code == Some(0);
            if !succeeded && looks_unauthenticated(&stdout, &stderr) {
                let message = unauthenticated_message(kind);
                if let Some(link) = agent_usage {
                    link.record_signed_out(kind.usage_id(), now_ms);
                }
                log_provider_error(
                    log_path.as_deref(),
                    provider,
                    None,
                    None,
                    Some("unauthenticated"),
                    &message,
                    None,
                );
                return respond_with_meta(
                    request,
                    message,
                    true,
                    agent_meta_json(
                        &AgentRunObservation {
                            agent_id: kind.usage_id(),
                            ready: AgentReadyState::SignedOut,
                            status: AgentUsageStatus::Unknown,
                            remaining_pct: None,
                            used_tokens: None,
                            reset_at: None,
                            source: AgentUsageSource::RunError,
                            confidence: AgentUsageConfidence::High,
                        },
                        false,
                    ),
                );
            }

            let codex_output = temp.as_ref().map(|temp| temp.path.clone());
            let stderr_snapshot = stderr.text.clone();
            let stdout_snapshot = stdout.text.clone();
            let parsed = tokio::task::spawn_blocking(move || {
                parse_agent_output(
                    kind,
                    codex_output.as_deref(),
                    &stdout,
                    &stderr,
                    DEFAULT_MAX_OUTPUT_BYTES,
                )
            })
            .await
            .unwrap_or_else(|_| ParsedAgentRun {
                final_answer: "could not read final answer".to_string(),
                output_ok: None,
                used_tokens: None,
                rate_limit_event: None,
                structured_errors: Vec::new(),
                parsed_structured: false,
            });
            if parsed.output_ok == Some(false) {
                succeeded = false;
                let error_text = parsed
                    .structured_errors
                    .iter()
                    .map(|e| e.message.as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                let auth_check_stdout = if parsed.parsed_structured {
                    error_text.as_str()
                } else {
                    stdout_snapshot.as_str()
                };
                if looks_unauthenticated_text(auth_check_stdout, &stderr_snapshot) {
                    let message = unauthenticated_message(kind);
                    if let Some(link) = agent_usage {
                        link.record_signed_out(kind.usage_id(), now_ms);
                    }
                    log_provider_error(
                        log_path.as_deref(),
                        provider,
                        None,
                        None,
                        Some("unauthenticated"),
                        &message,
                        None,
                    );
                    return respond_with_meta(
                        request,
                        message,
                        true,
                        agent_meta_json(
                            &AgentRunObservation {
                                agent_id: kind.usage_id(),
                                ready: AgentReadyState::SignedOut,
                                status: AgentUsageStatus::Unknown,
                                remaining_pct: None,
                                used_tokens: None,
                                reset_at: None,
                                source: AgentUsageSource::RunError,
                                confidence: AgentUsageConfidence::High,
                            },
                            false,
                        ),
                    );
                }
            }

            let signal = classify_agent_run_signal(
                kind.usage_id(),
                succeeded,
                parsed.used_tokens,
                parsed.rate_limit_event.as_ref(),
                &parsed.structured_errors,
                &stderr_snapshot,
                now_ms,
            );
            if let Some(link) = agent_usage {
                link.record(signal.observation.clone(), now_ms);
            }

            let code = exit_code
                .map(|code| code.to_string())
                .unwrap_or_else(|| "terminated by signal".to_string());
            if !succeeded {
                let structured_detail = parsed
                    .structured_errors
                    .iter()
                    .map(|err| err.message.as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                let detail = if !structured_detail.trim().is_empty() {
                    structured_detail
                } else if !stderr_snapshot.trim().is_empty() {
                    stderr_snapshot
                } else {
                    String::new()
                };
                log_provider_error(
                    log_path.as_deref(),
                    provider,
                    None,
                    extract_http_status(&detail),
                    Some(&code),
                    &detail,
                    extract_request_id(&detail),
                );
            }
            let text = format!(
                "succeeded: {succeeded}\nexit_code: {code}\n\n{}",
                parsed.final_answer
            );
            respond_with_meta(
                request,
                text,
                false,
                agent_meta_json(&signal.observation, signal.limit_hit),
            )
        }
    }
}

fn agent_meta_json(obs: &AgentRunObservation, limit_hit: bool) -> Value {
    let mut map = serde_json::Map::new();
    map.insert(
        "agentId".to_string(),
        serde_json::to_value(obs.agent_id).unwrap_or(Value::Null),
    );
    map.insert(
        "ready".to_string(),
        serde_json::to_value(obs.ready).unwrap_or(Value::Null),
    );
    map.insert(
        "status".to_string(),
        serde_json::to_value(obs.status).unwrap_or(Value::Null),
    );
    map.insert("limitHit".to_string(), json!(limit_hit));
    map.insert(
        "source".to_string(),
        serde_json::to_value(obs.source).unwrap_or(Value::Null),
    );
    map.insert(
        "confidence".to_string(),
        serde_json::to_value(obs.confidence).unwrap_or(Value::Null),
    );
    if let Some(pct) = obs.remaining_pct {
        map.insert("remainingPct".to_string(), json!(pct));
    }
    if let Some(tokens) = obs.used_tokens {
        map.insert("usedTokens".to_string(), json!(tokens));
    }
    if let Some(reset_at) = obs.reset_at {
        map.insert("resetAt".to_string(), json!(reset_at));
    }
    Value::Object(map)
}

/// Formats an ACP tool result, bounding the final answer and including the
/// bounded failure detail on unsuccessful runs while preserving partial output.
fn acp_result_text(succeeded: bool, final_answer: &str, error_detail: &str) -> String {
    let code = if succeeded { "0" } else { "1" };
    let mut body = cap_text(final_answer, DEFAULT_MAX_OUTPUT_BYTES);
    if !succeeded {
        let detail = error_detail.trim();
        if !detail.is_empty() {
            let detail = cap_text(detail, DEFAULT_MAX_OUTPUT_BYTES);
            if !body.is_empty() {
                body.push_str("\n\n");
            }
            body.push_str(&detail);
        }
    }
    format!("succeeded: {succeeded}\nexit_code: {code}\n\n{body}")
}

/// Classifies an ACP run from its failure detail (the JSON-RPC error plus any
/// captured stderr tail). ACP has no structured CLI events, so the detail is
/// evaluated like stderr text: usage-limit hits are detected with low confidence.
fn classify_acp_run_signal(
    agent_id: AgentUsageId,
    succeeded: bool,
    used_tokens: Option<u64>,
    error_detail: &str,
    now_ms: u64,
) -> ClassifiedRunSignal {
    classify_agent_run_signal(
        agent_id,
        succeeded,
        used_tokens,
        None,
        &[],
        error_detail,
        now_ms,
    )
}

/// Strictly classifies a finished agent run into a privacy-safe status signal.
///
/// NEVER inspects assistant answer text: only structured CLI events
/// (`rate_limit_event`, structured error events) or stderr on a failed run.
fn classify_agent_run_signal(
    agent_id: AgentUsageId,
    succeeded: bool,
    used_tokens: Option<u64>,
    rate_limit_event: Option<&StructuredRateLimit>,
    structured_errors: &[StructuredError],
    stderr_text: &str,
    now_ms: u64,
) -> ClassifiedRunSignal {
    // 1. Structured CLI rate-limit / allowance event (e.g. Claude `rate_limit_event`).
    if let Some(event) = rate_limit_event {
        let (status, limit_hit) = match event.status {
            RateLimitEventStatus::Rejected => (AgentUsageStatus::Exhausted, true),
            RateLimitEventStatus::AllowedWarning => (AgentUsageStatus::Low, false),
            RateLimitEventStatus::Allowed => {
                if event.remaining_pct.is_some_and(|pct| pct <= 20) {
                    (AgentUsageStatus::Low, false)
                } else {
                    (AgentUsageStatus::Ok, false)
                }
            }
        };
        return ClassifiedRunSignal {
            observation: AgentRunObservation {
                agent_id,
                ready: AgentReadyState::Yes,
                status,
                remaining_pct: event.remaining_pct.map(round_down_10),
                used_tokens,
                reset_at: event.reset_at,
                source: AgentUsageSource::RunError,
                confidence: AgentUsageConfidence::High,
            },
            limit_hit,
        };
    }

    // 2. Failed run with structured error events from the CLI JSON stream.
    if !succeeded && !structured_errors.is_empty() {
        for err in structured_errors {
            let status_code = err.status.or_else(|| extract_http_status(&err.message));
            let reason = classify_provider_reason(&err.message, status_code, err.code.as_deref());
            let parsed_reset = err
                .reset_at
                .or_else(|| parse_reset_at_hint(&err.message, now_ms));
            if reason == "usage_limit" {
                return ClassifiedRunSignal {
                    observation: AgentRunObservation {
                        agent_id,
                        ready: AgentReadyState::Yes,
                        status: AgentUsageStatus::Exhausted,
                        remaining_pct: None,
                        used_tokens,
                        reset_at: parsed_reset,
                        source: AgentUsageSource::RunError,
                        confidence: AgentUsageConfidence::High,
                    },
                    limit_hit: true,
                };
            }
            if reason == "rate_limit"
                && let Some(reset_at) = parsed_reset
                && reset_at.saturating_sub(now_ms) >= MIN_EXHAUSTION_RESET_DELAY_MS
            {
                return ClassifiedRunSignal {
                    observation: AgentRunObservation {
                        agent_id,
                        ready: AgentReadyState::Yes,
                        status: AgentUsageStatus::Exhausted,
                        remaining_pct: None,
                        used_tokens,
                        reset_at: Some(reset_at),
                        source: AgentUsageSource::RunError,
                        confidence: AgentUsageConfidence::High,
                    },
                    limit_hit: true,
                };
            }
        }
    }

    // 3. Failed run with limit text on stderr ONLY (low confidence, expires after 30 min).
    if !succeeded && !stderr_text.trim().is_empty() {
        let status_code = extract_http_status(stderr_text);
        let reason = classify_provider_reason(stderr_text, status_code, None);
        let parsed_reset = parse_reset_at_hint(stderr_text, now_ms);
        if reason == "usage_limit" {
            let reset_at =
                parsed_reset.or(Some(now_ms.saturating_add(LOW_CONFIDENCE_EXHAUSTED_TTL_MS)));
            return ClassifiedRunSignal {
                observation: AgentRunObservation {
                    agent_id,
                    ready: AgentReadyState::Yes,
                    status: AgentUsageStatus::Exhausted,
                    remaining_pct: None,
                    used_tokens,
                    reset_at,
                    source: AgentUsageSource::RunError,
                    confidence: AgentUsageConfidence::Low,
                },
                limit_hit: true,
            };
        }
        if reason == "rate_limit"
            && let Some(reset_at) = parsed_reset
            && reset_at.saturating_sub(now_ms) >= MIN_EXHAUSTION_RESET_DELAY_MS
        {
            return ClassifiedRunSignal {
                observation: AgentRunObservation {
                    agent_id,
                    ready: AgentReadyState::Yes,
                    status: AgentUsageStatus::Exhausted,
                    remaining_pct: None,
                    used_tokens,
                    reset_at: Some(reset_at),
                    source: AgentUsageSource::RunError,
                    confidence: AgentUsageConfidence::Low,
                },
                limit_hit: true,
            };
        }
    }

    // 4. Normal completion or non-limit failure: never invent fake % from token counts.
    ClassifiedRunSignal {
        observation: AgentRunObservation {
            agent_id,
            ready: AgentReadyState::Yes,
            status: AgentUsageStatus::Unknown,
            remaining_pct: None,
            used_tokens,
            reset_at: None,
            source: AgentUsageSource::Unknown,
            confidence: AgentUsageConfidence::High,
        },
        limit_hit: false,
    }
}

fn build_stdin(kind: AgentKind, task: &str) -> Vec<u8> {
    match kind {
        AgentKind::Antigravity => {
            let mut line = serde_json::to_vec(&serde_json::json!({
                "event": "user",
                "message": {
                    "role": "user",
                    "content": task,
                }
            }))
            .unwrap_or_default();
            line.push(b'\n');
            line
        }
        _ => task.as_bytes().to_vec(),
    }
}

/// `own_setup` lets a CLI load the owner's own config, MCP servers and skills.
/// The write sandbox and the "never ask" flags stay the same either way.
/// Claude skips settings that come with a project folder; Codex uses them in
/// folders you already trust in Codex.
fn build_args(
    kind: AgentKind,
    cwd: &Path,
    output_file: Option<&Path>,
    timeout_min: u32,
    own_setup: bool,
) -> Vec<String> {
    let cwd = cwd.to_string_lossy().into_owned();
    let mut args = base_args(kind, cwd, output_file, timeout_min);
    let isolation: &[&str] = match kind {
        AgentKind::Codex => &["--ignore-user-config", "--ignore-rules"],
        AgentKind::Claude => &[
            "--restricted",
            "--strict-mcp-config",
            "--disable-slash-commands",
        ],
        AgentKind::Antigravity => &["--disable-slash-commands"],
        AgentKind::Opencode => &[],
        AgentKind::Pi => &["--no-mcp"],
        AgentKind::Grok => &["--no-memory"],
    };
    // After the leading `exec` or `-p`. Antigravity starts with an option.
    let at = usize::from(kind != AgentKind::Antigravity);
    if !own_setup {
        args.splice(at..at, isolation.iter().map(|flag| flag.to_string()));
    } else if kind == AgentKind::Claude {
        // Claude: the owner's settings only, not ones a project folder brings along.
        args.splice(
            at..at,
            ["--setting-sources".to_string(), "user".to_string()],
        );
    }
    args
}

fn base_args(
    kind: AgentKind,
    cwd: String,
    output_file: Option<&Path>,
    timeout_min: u32,
) -> Vec<String> {
    match kind {
        AgentKind::Codex => {
            let mut args = vec![
                "exec".to_string(),
                "--json".to_string(),
                "--sandbox".to_string(),
                "workspace-write".to_string(),
                "--cd".to_string(),
                cwd,
                "--skip-git-repo-check".to_string(),
                "--ephemeral".to_string(),
                "--color".to_string(),
                "never".to_string(),
                "-c".to_string(),
                "approval_policy=\"never\"".to_string(),
                "-c".to_string(),
                "sandbox_workspace_write.exclude_slash_tmp=true".to_string(),
                "-c".to_string(),
                "sandbox_workspace_write.exclude_tmpdir_env_var=true".to_string(),
            ];
            if let Some(output_file) = output_file {
                args.push("-o".to_string());
                args.push(output_file.to_string_lossy().into_owned());
            }
            args.push("-".to_string());
            args
        }
        AgentKind::Claude => vec![
            "-p".to_string(),
            "--permission-mode".to_string(),
            "acceptEdits".to_string(),
            "--permission-prompts".to_string(),
            "none".to_string(),
            "--no-session-persistence".to_string(),
            "--no-chrome".to_string(),
            "--input-format".to_string(),
            "text".to_string(),
            "--output-format".to_string(),
            "stream-json".to_string(),
            "--verbose".to_string(),
        ],
        AgentKind::Antigravity => vec![
            "--mode".to_string(),
            "accept-edits".to_string(),
            "--sandbox".to_string(),
            "--input-format".to_string(),
            "stream-json".to_string(),
            "--output-format".to_string(),
            "stream-json".to_string(),
            "--print-timeout".to_string(),
            format!("{timeout_min}m"),
        ],
        AgentKind::Opencode => vec![
            "run".to_string(),
            "--standalone".to_string(),
            "--auto".to_string(),
            "--format".to_string(),
            "json".to_string(),
        ],
        AgentKind::Pi => vec![
            "-p".to_string(),
            "--mode".to_string(),
            "json".to_string(),
            "--no-session".to_string(),
            "--no-approve".to_string(),
        ],
        AgentKind::Grok => vec![
            "-p".to_string(),
            "--output-format".to_string(),
            "json".to_string(),
            "--always-approve".to_string(),
            "--permission-mode".to_string(),
            "bypassPermissions".to_string(),
            "--no-auto-update".to_string(),
        ],
    }
}

fn parse_agent_output(
    kind: AgentKind,
    codex_output: Option<&Path>,
    stdout: &Tail,
    stderr: &Tail,
    cap: usize,
) -> ParsedAgentRun {
    let parsed = match kind {
        AgentKind::Codex => parse_codex_json(&stdout.text, codex_output, cap),
        AgentKind::Claude => parse_claude_stream_json(&stdout.text, cap),
        AgentKind::Antigravity => parse_antigravity_stream_json(&stdout.text, cap),
        AgentKind::Opencode => parse_opencode_json(&stdout.text, cap),
        AgentKind::Pi => parse_pi_json(&stdout.text, cap),
        AgentKind::Grok => parse_grok_json(&stdout.text, cap),
    };
    if let Some(run) = parsed {
        return run;
    }
    ParsedAgentRun {
        final_answer: final_answer(codex_output, stdout, stderr, cap),
        output_ok: None,
        used_tokens: None,
        rate_limit_event: None,
        structured_errors: Vec::new(),
        parsed_structured: false,
    }
}

fn cap_text(text: &str, cap: usize) -> String {
    let trimmed = text.trim_end();
    if trimmed.len() <= cap {
        trimmed.to_string()
    } else {
        tail_from_bytes(trimmed.as_bytes(), cap).rendered()
    }
}

fn extract_timestamp_ms(value: &Value) -> Option<u64> {
    if let Some(num) = value.as_u64() {
        return normalize_epoch_ms(num);
    }
    if let Some(num) = value.as_f64()
        && num.is_finite()
        && num > 0.0
    {
        return normalize_epoch_ms(num as u64);
    }
    if let Some(text) = value.as_str() {
        if let Ok(num) = text.trim().parse::<u64>() {
            return normalize_epoch_ms(num);
        }
        return parse_rfc3339_utc_ms(text.trim());
    }
    None
}

fn normalize_epoch_ms(raw: u64) -> Option<u64> {
    if (1_000_000_000..10_000_000_000).contains(&raw) {
        Some(raw.saturating_mul(1000))
    } else if raw >= 1_000_000_000_000 {
        Some(raw)
    } else {
        None
    }
}

fn extract_reset_field(obj: &Value) -> Option<u64> {
    for key in ["resetsAt", "resets_at", "reset_at", "resetAt"] {
        if let Some(val) = obj.get(key).and_then(extract_timestamp_ms) {
            return Some(val);
        }
    }
    None
}

fn extract_utilization_remaining_pct(obj: &Value) -> Option<u8> {
    let raw = obj
        .get("utilization")
        .or_else(|| obj.get("usedPercent"))
        .or_else(|| obj.get("used_percent"))
        .and_then(Value::as_f64)?;
    if !raw.is_finite() || raw < 0.0 {
        return None;
    }
    let used_pct = if raw <= 1.0 { raw * 100.0 } else { raw };
    let remaining = (100.0 - used_pct).clamp(0.0, 100.0).floor() as u8;
    Some(round_down_10(remaining))
}

fn extract_usage_tokens(obj: &Value) -> Option<u64> {
    if let Some(total) = obj
        .get("totalTokens")
        .or_else(|| obj.get("total_tokens"))
        .and_then(Value::as_u64)
        && total > 0
    {
        return Some(total);
    }
    let input = obj
        .get("input_tokens")
        .or_else(|| obj.get("input"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output = obj
        .get("output_tokens")
        .or_else(|| obj.get("output"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_creation = obj
        .get("cache_creation_input_tokens")
        .or_else(|| obj.get("cacheWrite"))
        .or_else(|| obj.get("cache").and_then(|c| c.get("write")))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_read = obj
        .get("cache_read_input_tokens")
        .or_else(|| obj.get("cacheRead"))
        .or_else(|| obj.get("cache").and_then(|c| c.get("read")))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let reasoning = obj
        .get("reasoning")
        .or_else(|| obj.get("reasoning_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let sum = input
        .saturating_add(output)
        .saturating_add(cache_creation)
        .saturating_add(cache_read)
        .saturating_add(reasoning);
    (sum > 0).then_some(sum)
}

fn extract_content_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| {
                let kind = block.get("type").and_then(Value::as_str);
                if matches!(kind, Some("text") | Some("output_text") | None) {
                    block.get("text").and_then(Value::as_str)
                } else {
                    None
                }
            })
            .filter(|t| !t.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn extract_structured_error(val: &Value) -> Option<StructuredError> {
    let err_obj = val.get("error").unwrap_or(val);
    let message = match err_obj {
        Value::String(s) => s.trim().to_string(),
        Value::Object(map) => map
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| map.get("error").and_then(Value::as_str))
            .map(|s| s.trim().to_string())
            .unwrap_or_default(),
        _ => String::new(),
    };
    let code = err_obj
        .get("code")
        .or_else(|| err_obj.get("type"))
        .or_else(|| val.get("code"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let status = err_obj
        .get("status")
        .or_else(|| err_obj.get("status_code"))
        .or_else(|| val.get("status"))
        .and_then(Value::as_u64)
        .and_then(|n| u16::try_from(n).ok());
    let reset_at = extract_reset_field(err_obj).or_else(|| extract_reset_field(val));
    if message.is_empty() && code.is_none() {
        return None;
    }
    Some(StructuredError {
        code,
        message,
        status,
        reset_at,
    })
}

fn parse_codex_json(raw: &str, codex_output: Option<&Path>, cap: usize) -> Option<ParsedAgentRun> {
    let mut saw_event = false;
    let mut saw_error = false;
    let mut messages: Vec<String> = Vec::new();
    let mut errors: Vec<StructuredError> = Vec::new();
    let mut total_tokens: u64 = 0;

    for line in raw.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(event_type) = value.get("type").and_then(Value::as_str) else {
            continue;
        };
        saw_event = true;
        match event_type {
            "turn.completed" => {
                if let Some(tokens) = value.get("usage").and_then(extract_usage_tokens) {
                    total_tokens = total_tokens.saturating_add(tokens);
                }
            }
            "item.completed" => {
                if let Some(item) = value.get("item") {
                    let item_type = item.get("type").and_then(Value::as_str);
                    if item_type == Some("agent_message") {
                        let text = item
                            .get("text")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .or_else(|| item.get("content").map(extract_content_text))
                            .unwrap_or_default();
                        if !text.trim().is_empty() {
                            messages.push(text);
                        }
                    } else if item_type == Some("message")
                        && item.get("role").and_then(Value::as_str) == Some("assistant")
                    {
                        let text = item
                            .get("content")
                            .map(extract_content_text)
                            .unwrap_or_default();
                        if !text.trim().is_empty() {
                            messages.push(text);
                        }
                    }
                }
            }
            "turn.failed" | "error" => {
                saw_error = true;
                if let Some(err) = extract_structured_error(&value) {
                    errors.push(err);
                }
            }
            _ => {}
        }
    }

    if !saw_event {
        return None;
    }

    // Prefer Codex's `-o` file when present and non-empty (exact final message,
    // completely immune to stdout JSONL truncation).
    let file_answer = codex_output
        .and_then(|path| read_tail_file(path, cap).ok())
        .filter(|tail| !tail.text.trim().is_empty())
        .map(|tail| tail.rendered());

    let answer = if let Some(text) = file_answer {
        text
    } else if !messages.is_empty() {
        cap_text(&messages.join("\n\n"), cap)
    } else if !errors.is_empty() {
        let joined = errors
            .iter()
            .filter(|e| !e.message.is_empty())
            .map(|e| e.message.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if joined.is_empty() {
            "(no output)".to_string()
        } else {
            cap_text(&joined, cap)
        }
    } else {
        "(no output)".to_string()
    };

    Some(ParsedAgentRun {
        final_answer: answer,
        output_ok: saw_error.then_some(false),
        used_tokens: (total_tokens > 0).then_some(total_tokens),
        rate_limit_event: None,
        structured_errors: errors,
        parsed_structured: true,
    })
}

fn parse_claude_stream_json(raw: &str, cap: usize) -> Option<ParsedAgentRun> {
    let mut saw_event = false;
    let mut result_text: Option<String> = None;
    let mut result_ok: Option<bool> = None;
    let mut result_tokens: Option<u64> = None;
    let mut assistant_tokens: u64 = 0;
    let mut last_assistant_text: Option<String> = None;
    let mut rate_limit_event: Option<StructuredRateLimit> = None;
    let mut errors: Vec<StructuredError> = Vec::new();

    for line in raw.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(event_type) = value.get("type").and_then(Value::as_str) else {
            continue;
        };
        saw_event = true;
        match event_type {
            "assistant" => {
                if let Some(msg) = value.get("message") {
                    if let Some(content) = msg.get("content") {
                        let text = extract_content_text(content);
                        if !text.trim().is_empty() {
                            last_assistant_text = Some(text);
                        }
                    }
                    if let Some(tokens) = msg.get("usage").and_then(extract_usage_tokens) {
                        assistant_tokens = assistant_tokens.saturating_add(tokens);
                    }
                }
            }
            "result" => {
                let is_error = value
                    .get("is_error")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let subtype = value.get("subtype").and_then(Value::as_str);
                let failed = is_error || subtype.is_some_and(|s| s.starts_with("error"));
                result_ok = Some(!failed);
                if let Some(text) = value.get("result").and_then(Value::as_str)
                    && !text.trim().is_empty()
                {
                    result_text = Some(text.to_string());
                }
                if let Some(tokens) = value.get("usage").and_then(extract_usage_tokens) {
                    result_tokens = Some(tokens);
                }
                if failed {
                    let msg = value
                        .get("result")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .or_else(|| {
                            value.get("errors").and_then(Value::as_array).map(|arr| {
                                arr.iter()
                                    .filter_map(Value::as_str)
                                    .collect::<Vec<_>>()
                                    .join("\n")
                            })
                        })
                        .unwrap_or_default();
                    if !msg.trim().is_empty() || subtype.is_some() {
                        errors.push(StructuredError {
                            code: subtype.map(str::to_string),
                            message: msg.trim().to_string(),
                            status: None,
                            reset_at: extract_reset_field(&value),
                        });
                    }
                }
            }
            "rate_limit_event" => {
                let info = value
                    .get("rate_limit_info")
                    .or_else(|| value.get("rate_limit"))
                    .unwrap_or(&value);
                let status = match info.get("status").and_then(Value::as_str) {
                    Some("rejected") => Some(RateLimitEventStatus::Rejected),
                    Some("allowed_warning") => Some(RateLimitEventStatus::AllowedWarning),
                    Some("allowed") => Some(RateLimitEventStatus::Allowed),
                    _ => None,
                };
                if let Some(status) = status {
                    let reset_at =
                        extract_reset_field(info).or_else(|| extract_reset_field(&value));
                    let remaining_pct = extract_utilization_remaining_pct(info)
                        .or_else(|| extract_utilization_remaining_pct(&value));
                    // Keep the tightest / most severe status seen during the run.
                    let should_replace = match &rate_limit_event {
                        None => true,
                        Some(prev) => {
                            let rank = |s: RateLimitEventStatus| match s {
                                RateLimitEventStatus::Allowed => 0,
                                RateLimitEventStatus::AllowedWarning => 1,
                                RateLimitEventStatus::Rejected => 2,
                            };
                            rank(status) >= rank(prev.status)
                        }
                    };
                    if should_replace {
                        rate_limit_event = Some(StructuredRateLimit {
                            status,
                            reset_at,
                            remaining_pct,
                        });
                    }
                }
            }
            "error" => {
                result_ok = Some(false);
                if let Some(err) = extract_structured_error(&value) {
                    errors.push(err);
                }
            }
            _ => {}
        }
    }

    if !saw_event {
        return None;
    }

    let answer = if let Some(text) = result_text {
        cap_text(&text, cap)
    } else if let Some(text) = last_assistant_text {
        cap_text(&text, cap)
    } else if !errors.is_empty() {
        let joined = errors
            .iter()
            .filter(|e| !e.message.is_empty())
            .map(|e| e.message.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if joined.is_empty() {
            "(no output)".to_string()
        } else {
            cap_text(&joined, cap)
        }
    } else {
        "(no output)".to_string()
    };

    let used_tokens = result_tokens.or_else(|| (assistant_tokens > 0).then_some(assistant_tokens));

    Some(ParsedAgentRun {
        final_answer: answer,
        output_ok: result_ok,
        used_tokens,
        rate_limit_event,
        structured_errors: errors,
        parsed_structured: true,
    })
}

fn inspect_pi_message(
    msg: &Value,
    tok_acc: &mut u64,
    last_assistant_text: &mut Option<String>,
    saw_error: &mut bool,
    errors: &mut Vec<StructuredError>,
) {
    if msg.get("role").and_then(Value::as_str) != Some("assistant") {
        return;
    }
    if let Some(content) = msg.get("content") {
        let text = extract_content_text(content);
        if !text.trim().is_empty() {
            *last_assistant_text = Some(text);
        }
    }
    if let Some(tokens) = msg.get("usage").and_then(extract_usage_tokens) {
        *tok_acc = tok_acc.saturating_add(tokens);
    }
    let stop_reason = msg
        .get("stopReason")
        .or_else(|| msg.get("stop_reason"))
        .and_then(Value::as_str);
    let err_msg = msg
        .get("errorMessage")
        .or_else(|| msg.get("error_message"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if stop_reason == Some("error") || err_msg.is_some() {
        *saw_error = true;
        errors.push(StructuredError {
            code: stop_reason.map(str::to_string),
            message: err_msg.unwrap_or_default().to_string(),
            status: None,
            reset_at: extract_reset_field(msg),
        });
    }
}

fn parse_pi_json(raw: &str, cap: usize) -> Option<ParsedAgentRun> {
    let mut saw_event = false;
    let mut saw_error = false;
    let mut last_assistant_text: Option<String> = None;
    let mut total_tokens: u64 = 0;
    let mut agent_end_tokens: u64 = 0;
    let mut errors: Vec<StructuredError> = Vec::new();

    for line in raw.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(event_type) = value.get("type").and_then(Value::as_str) else {
            continue;
        };
        saw_event = true;
        match event_type {
            "message_end" | "turn_end" => {
                if let Some(msg) = value.get("message") {
                    inspect_pi_message(
                        msg,
                        &mut total_tokens,
                        &mut last_assistant_text,
                        &mut saw_error,
                        &mut errors,
                    );
                }
            }
            "agent_end" => {
                if let Some(messages) = value.get("messages").and_then(Value::as_array) {
                    let mut sum = 0u64;
                    for msg in messages {
                        inspect_pi_message(
                            msg,
                            &mut sum,
                            &mut last_assistant_text,
                            &mut saw_error,
                            &mut errors,
                        );
                    }
                    if sum > 0 {
                        agent_end_tokens = sum;
                    }
                }
            }
            "error" => {
                saw_error = true;
                if let Some(err) = extract_structured_error(&value) {
                    errors.push(err);
                }
            }
            _ => {}
        }
    }

    if !saw_event {
        return None;
    }

    let answer = if let Some(text) = last_assistant_text {
        cap_text(&text, cap)
    } else if !errors.is_empty() {
        let joined = errors
            .iter()
            .filter(|e| !e.message.is_empty())
            .map(|e| e.message.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if joined.is_empty() {
            "(no output)".to_string()
        } else {
            cap_text(&joined, cap)
        }
    } else {
        "(no output)".to_string()
    };

    let used_tokens = if total_tokens > 0 {
        Some(total_tokens)
    } else if agent_end_tokens > 0 {
        Some(agent_end_tokens)
    } else {
        None
    };

    Some(ParsedAgentRun {
        final_answer: answer,
        output_ok: saw_error.then_some(false),
        used_tokens,
        rate_limit_event: None,
        structured_errors: errors,
        parsed_structured: true,
    })
}

struct AntigravityResult {
    status: Option<String>,
    response: String,
    error: String,
    used_tokens: Option<u64>,
    reset_at: Option<u64>,
}

fn parse_antigravity_stream_json(raw: &str, cap: usize) -> Option<ParsedAgentRun> {
    let mut last_result: Option<AntigravityResult> = None;
    for line in raw.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if value.get("event").and_then(Value::as_str) != Some("result") {
            continue;
        }
        let Some(result) = value.get("result") else {
            continue;
        };
        let status = result
            .get("status")
            .and_then(Value::as_str)
            .map(str::to_string);
        let response = result
            .get("response")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let error = result
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let tokens = result
            .get("usage")
            .or_else(|| result.get("stats"))
            .or_else(|| value.get("usage"))
            .and_then(extract_usage_tokens);
        let reset_at = extract_reset_field(result).or_else(|| extract_reset_field(&value));
        last_result = Some(AntigravityResult {
            status,
            response,
            error,
            used_tokens: tokens,
            reset_at,
        });
    }
    let AntigravityResult {
        status,
        response,
        error,
        used_tokens,
        reset_at,
    } = last_result?;
    let ok = status
        .as_deref()
        .map(|s| !s.eq_ignore_ascii_case("ERROR") && !s.eq_ignore_ascii_case("FAILED"));
    let mut structured_errors = Vec::new();
    if ok == Some(false) && !error.trim().is_empty() {
        structured_errors.push(StructuredError {
            code: status.clone(),
            message: error.trim().to_string(),
            status: None,
            reset_at,
        });
    }
    let final_answer = if ok == Some(false) && !error.trim().is_empty() {
        cap_text(&error, cap)
    } else if !response.trim().is_empty() {
        cap_text(&response, cap)
    } else if !error.trim().is_empty() {
        cap_text(&error, cap)
    } else {
        "(no output)".to_string()
    };
    Some(ParsedAgentRun {
        final_answer,
        output_ok: ok,
        used_tokens,
        rate_limit_event: None,
        structured_errors,
        parsed_structured: true,
    })
}

fn parse_opencode_json(raw: &str, cap: usize) -> Option<ParsedAgentRun> {
    let mut text_parts: Vec<String> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    let mut structured_errors: Vec<StructuredError> = Vec::new();
    let mut saw_event = false;
    let mut saw_error = false;
    let mut total_tokens: u64 = 0;

    for line in raw.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        match value.get("type").and_then(Value::as_str) {
            Some("text") => {
                saw_event = true;
                if let Some(text) = value
                    .get("part")
                    .and_then(|part| part.get("text"))
                    .and_then(Value::as_str)
                    && !text.is_empty()
                {
                    text_parts.push(text.to_string());
                }
            }
            Some("error") => {
                saw_event = true;
                saw_error = true;
                if let Some(err) = extract_structured_error(&value) {
                    if !err.message.is_empty() {
                        errors.push(err.message.clone());
                    }
                    structured_errors.push(err);
                } else {
                    let message = value
                        .get("error")
                        .and_then(|err| err.get("message").or(Some(err)))
                        .map(|val| match val {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        })
                        .unwrap_or_default();
                    if !message.trim().is_empty() {
                        errors.push(message.trim().to_string());
                        structured_errors.push(StructuredError {
                            code: None,
                            message: message.trim().to_string(),
                            status: None,
                            reset_at: extract_reset_field(&value),
                        });
                    }
                }
            }
            Some(_) => {
                saw_event = true;
                if let Some(tokens) = value
                    .get("part")
                    .and_then(|p| p.get("tokens").or_else(|| p.get("usage")))
                    .or_else(|| value.get("usage"))
                    .and_then(extract_usage_tokens)
                {
                    total_tokens = total_tokens.saturating_add(tokens);
                }
            }
            None => {}
        }
    }
    if !saw_event {
        return None;
    }
    let ok = saw_error.then_some(false);
    let final_answer = if !text_parts.is_empty() {
        let mut combined = text_parts.join("\n\n");
        if !errors.is_empty() {
            combined.push_str("\n\nError: ");
            combined.push_str(&errors.join("\n"));
        }
        cap_text(&combined, cap)
    } else if !errors.is_empty() {
        cap_text(&errors.join("\n"), cap)
    } else {
        "(no output)".to_string()
    };
    Some(ParsedAgentRun {
        final_answer,
        output_ok: ok,
        used_tokens: (total_tokens > 0).then_some(total_tokens),
        rate_limit_event: None,
        structured_errors,
        parsed_structured: true,
    })
}

fn parse_grok_json(raw: &str, cap: usize) -> Option<ParsedAgentRun> {
    let trimmed = raw.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let value = serde_json::from_str::<Value>(trimmed).ok()?;
    let event_type = value.get("type").and_then(Value::as_str)?;
    let used_tokens = value.get("usage").and_then(extract_usage_tokens);

    match event_type {
        "result" => {
            let is_error = value
                .get("is_error")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let subtype = value.get("subtype").and_then(Value::as_str);
            let failed = is_error
                || subtype.is_some_and(|s| {
                    s.eq_ignore_ascii_case("error")
                        || s.eq_ignore_ascii_case("failed")
                        || s.to_ascii_lowercase().starts_with("error")
                });
            let text = value
                .get("text")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    value
                        .get("result")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                });

            if !failed {
                let final_answer = text
                    .map(|t| cap_text(t, cap))
                    .filter(|t| !t.is_empty())
                    .unwrap_or_else(|| "(no output)".to_string());
                return Some(ParsedAgentRun {
                    final_answer,
                    output_ok: Some(true),
                    used_tokens,
                    rate_limit_event: None,
                    structured_errors: Vec::new(),
                    parsed_structured: true,
                });
            }

            let err_obj = value.get("error");
            let err_from_error = match err_obj {
                Some(Value::String(s)) => {
                    let s = s.trim();
                    (!s.is_empty()).then(|| s.to_string())
                }
                Some(Value::Object(map)) => map
                    .get("message")
                    .and_then(Value::as_str)
                    .or_else(|| map.get("error").and_then(Value::as_str))
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                _ => None,
            };
            let err_message = err_from_error
                .or_else(|| {
                    value
                        .get("message")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                })
                .or_else(|| {
                    value
                        .get("result")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                })
                .or_else(|| {
                    value
                        .get("text")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                })
                .unwrap_or_default();
            let code = err_obj
                .and_then(|e| e.get("code").or_else(|| e.get("type")))
                .or_else(|| value.get("code"))
                .and_then(Value::as_str)
                .or(subtype)
                .or_else(|| {
                    value
                        .get("stopReason")
                        .or_else(|| value.get("stop_reason"))
                        .and_then(Value::as_str)
                })
                .map(str::to_string);
            let status = err_obj
                .and_then(|e| e.get("status").or_else(|| e.get("status_code")))
                .or_else(|| value.get("status").or_else(|| value.get("status_code")))
                .and_then(Value::as_u64)
                .and_then(|n| u16::try_from(n).ok());
            let reset_at = err_obj
                .and_then(extract_reset_field)
                .or_else(|| extract_reset_field(&value));
            let mut structured_errors = Vec::new();
            if !err_message.is_empty() || code.is_some() {
                structured_errors.push(StructuredError {
                    code,
                    message: err_message.clone(),
                    status,
                    reset_at,
                });
            }
            let final_answer = if !err_message.is_empty() {
                cap_text(&err_message, cap)
            } else if let Some(t) = text {
                cap_text(t, cap)
            } else {
                "(no output)".to_string()
            };
            let final_answer = if final_answer.is_empty() {
                "(no output)".to_string()
            } else {
                final_answer
            };
            Some(ParsedAgentRun {
                final_answer,
                output_ok: Some(false),
                used_tokens,
                rate_limit_event: None,
                structured_errors,
                parsed_structured: true,
            })
        }
        "error" => {
            let mut structured_errors = Vec::new();
            let err_message = if let Some(err) = extract_structured_error(&value) {
                let msg = err.message.clone();
                structured_errors.push(err);
                msg
            } else {
                String::new()
            };
            let final_answer = if !err_message.is_empty() {
                cap_text(&err_message, cap)
            } else {
                "(no output)".to_string()
            };
            let final_answer = if final_answer.is_empty() {
                "(no output)".to_string()
            } else {
                final_answer
            };
            Some(ParsedAgentRun {
                final_answer,
                output_ok: Some(false),
                used_tokens,
                rate_limit_event: None,
                structured_errors,
                parsed_structured: true,
            })
        }
        _ => None,
    }
}

fn final_answer(codex_output: Option<&Path>, stdout: &Tail, stderr: &Tail, cap: usize) -> String {
    if let Some(path) = codex_output
        && let Ok(tail) = read_tail_file(path, cap)
        && !tail.text.is_empty()
    {
        return tail.rendered();
    }
    let stdout_text = stdout.rendered();
    if !stdout_text.trim().is_empty() {
        return cap_text(&stdout_text, cap);
    }
    let stderr_text = stderr.rendered();
    if !stderr_text.trim().is_empty() {
        return cap_text(&stderr_text, cap);
    }
    "(no output)".to_string()
}

fn read_tail_file(path: &Path, cap: usize) -> io::Result<Tail> {
    let mut file = fs::File::open(path)?;
    let len = file.metadata()?.len();
    let start = len.saturating_sub(cap as u64);
    if start > 0 {
        file.seek(SeekFrom::Start(start))?;
    }
    let mut bytes = Vec::new();
    use std::io::Read;
    file.read_to_end(&mut bytes)?;
    // For a file longer than the cap, keep the reported total length.
    let mut tail = tail_from_bytes(&bytes, cap);
    if start > 0 {
        tail.total_bytes = len;
        tail.truncated = true;
    }
    Ok(tail)
}

fn looks_unauthenticated(stdout: &Tail, stderr: &Tail) -> bool {
    looks_unauthenticated_text(&stdout.text, &stderr.text)
}

fn looks_unauthenticated_text(stdout: &str, stderr: &str) -> bool {
    let combined = format!("{stdout}\n{stderr}").to_ascii_lowercase();
    combined.contains("not logged in")
        || combined.contains("not signed in")
        || combined.contains("please run /login")
        || combined.contains("use /login")
        || combined.contains("codex login")
        || combined.contains("agy login")
        || combined.contains("opencode auth login")
        || combined.contains("pi auth login")
        || combined.contains("grok login")
        || combined.contains("codex_api_key")
        || combined.contains("anthropic_api_key")
        || combined.contains("xai_api_key")
        || combined.contains("no api key found")
        || combined.contains("authentication required")
        || combined.contains("login required")
        || combined.contains("please sign in")
}

/// Extracts an unambiguous reset timestamp (epoch ms) from an error string
/// when present: RFC3339 UTC timestamp (`2026-12-27T14:00:00Z`) or a clean
/// relative duration (`try again in 2 hours 30 minutes`, `resets in 45m`).
fn parse_reset_at_hint(text: &str, now_ms: u64) -> Option<u64> {
    // 1. Scan for an RFC3339 UTC timestamp token (YYYY-MM-DDTHH:MM:SSZ).
    for token in text.split(|ch: char| {
        ch.is_whitespace() || matches!(ch, '"' | '\'' | ',' | ';' | '(' | ')' | '[' | ']')
    }) {
        let trimmed = token.trim_end_matches('.');
        if trimmed.len() >= 20
            && trimmed.as_bytes().get(4) == Some(&b'-')
            && trimmed.as_bytes().get(10) == Some(&b'T')
            && let Some(ms) = parse_rfc3339_utc_ms(trimmed)
        {
            return Some(ms);
        }
    }

    // 2. Scan for relative duration after "in " / "after " (e.g. "try again in 2 hours 15 minutes", "resets in 45m").
    let lower = text.to_ascii_lowercase();
    for marker in [
        "resets in ",
        "reset in ",
        "try again in ",
        "retry in ",
        "retry after ",
    ] {
        if let Some(idx) = lower.find(marker) {
            let rest = &lower[idx + marker.len()..];
            if let Some(delta_ms) = parse_relative_duration_ms(rest) {
                return Some(now_ms.saturating_add(delta_ms));
            }
        }
    }
    None
}

fn parse_relative_duration_ms(rest: &str) -> Option<u64> {
    let mut total_secs: u64 = 0;
    let mut found = false;
    let mut tokens = rest
        .split(|ch: char| ch.is_whitespace() || matches!(ch, ',' | '.' | ';' | '!' | ')'))
        .filter(|s| !s.is_empty())
        .take(8)
        .peekable();

    while let Some(tok) = tokens.next() {
        if tok == "and" {
            continue;
        }
        // Compact form like "2h", "30m", "90s", "1d"
        let digits_len = tok.bytes().take_while(|b| b.is_ascii_digit()).count();
        if digits_len == 0 {
            if found {
                break;
            }
            continue;
        }
        let Ok(num) = tok[..digits_len].parse::<u64>() else {
            break;
        };
        let suffix = &tok[digits_len..];
        let unit = if !suffix.is_empty() {
            suffix
        } else if let Some(&next) = tokens.peek() {
            tokens.next();
            next
        } else {
            break;
        };
        let mult = match unit {
            "d" | "day" | "days" => 86_400,
            "h" | "hr" | "hrs" | "hour" | "hours" => 3_600,
            "m" | "min" | "mins" | "minute" | "minutes" => 60,
            "s" | "sec" | "secs" | "second" | "seconds" => 1,
            _ => {
                if found {
                    break;
                }
                continue;
            }
        };
        total_secs = total_secs.saturating_add(num.saturating_mul(mult));
        found = true;
    }

    if found && total_secs > 0 {
        Some(total_secs.saturating_mul(1000))
    } else {
        None
    }
}

/// Pure-std RFC3339 UTC timestamp parser (`YYYY-MM-DDTHH:MM:SS[.fff]Z`).
fn parse_rfc3339_utc_ms(input: &str) -> Option<u64> {
    let stripped = input
        .strip_suffix('Z')
        .or_else(|| input.strip_suffix('z'))?;
    let (date, time) = stripped
        .split_once('T')
        .or_else(|| stripped.split_once('t'))?;
    let mut d = date.split('-');
    let year: i64 = d.next()?.parse().ok()?;
    let month: u32 = d.next()?.parse().ok()?;
    let day: u32 = d.next()?.parse().ok()?;
    if d.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let time_no_frac = time.split('.').next()?;
    let mut t = time_no_frac.split(':');
    let hour: u64 = t.next()?.parse().ok()?;
    let minute: u64 = t.next()?.parse().ok()?;
    let second: u64 = t.next()?.parse().ok()?;
    if t.next().is_some() || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    // Howard Hinnant's days-from-civil algorithm (days since 1970-01-01).
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + (doe as i64) - 719_468;
    if days < 0 {
        return None;
    }
    let secs = (days as u64)
        .checked_mul(86_400)?
        .checked_add(hour * 3_600 + minute * 60 + second)?;
    secs.checked_mul(1000)
}

fn missing_message(kind: AgentKind) -> String {
    match kind {
        AgentKind::Codex => {
            "codex is not installed on this computer or not found on PATH. Install Codex CLI on this computer, then try again.".to_string()
        }
        AgentKind::Claude => {
            "claude is not installed on this computer or not found on PATH. Install Claude Code on this computer, then try again.".to_string()
        }
        AgentKind::Antigravity => {
            "agy is not installed on this computer or not found on PATH. Install Antigravity CLI on this computer, then try again.".to_string()
        }
        AgentKind::Opencode => {
            "opencode is not installed on this computer or not found on PATH. Install opencode CLI on this computer, then try again.".to_string()
        }
        AgentKind::Pi => {
            "pi is not installed on this computer or not found on PATH. Install Pi CLI on this computer, then try again.".to_string()
        }
        AgentKind::Grok => {
            "grok is not installed on this computer or not found on PATH. Install Grok Build on this computer, then try again.".to_string()
        }
    }
}

fn unauthenticated_message(kind: AgentKind) -> String {
    match kind {
        AgentKind::Codex => {
            "codex is not signed in on this computer. Open a terminal and run `codex login`, then try again.".to_string()
        }
        AgentKind::Claude => {
            "claude is not signed in on this computer. Open a terminal and run `claude` and sign in, then try again.".to_string()
        }
        AgentKind::Antigravity => {
            "agy is not signed in on this computer. Open a terminal and run `agy login`, then try again.".to_string()
        }
        AgentKind::Opencode => {
            "opencode is not signed in on this computer. Open a terminal and run `opencode auth login`, then try again.".to_string()
        }
        AgentKind::Pi => {
            "pi is not signed in on this computer. Open a terminal and run `pi auth login`, then try again.".to_string()
        }
        AgentKind::Grok => {
            "grok is not signed in on this computer. Open a terminal and run `grok login`, then try again.".to_string()
        }
    }
}

fn detail_error_code(detail: &str) -> String {
    if detail.trim().is_empty() {
        "1".to_string()
    } else {
        "1".to_string()
    }
}

fn extract_http_status(text: &str) -> Option<u16> {
    text.split(|ch: char| !ch.is_ascii_digit())
        .filter(|token| token.len() == 3)
        .find_map(|token| token.parse::<u16>().ok())
        .filter(|status| (400..=599).contains(status))
}

fn extract_request_id(text: &str) -> Option<&str> {
    for marker in [
        "x-request-id:",
        "request-id:",
        "openai-request-id:",
        "cf-aig-log-id:",
    ] {
        if let Some(index) = text.to_ascii_lowercase().find(marker) {
            let rest = text[index + marker.len()..].trim_start();
            let token = rest
                .split_whitespace()
                .next()?
                .trim_matches(|ch: char| matches!(ch, '"' | '\'' | ',' | ';'));
            if !token.is_empty() {
                return Some(token);
            }
        }
    }
    None
}

fn required_string(request: &ExecutionRequest, key: &str) -> Result<String, String> {
    match request.arguments.as_ref().and_then(|args| args.get(key)) {
        Some(Value::String(value)) => Ok(value.clone()),
        Some(_) => Err(format!("argument '{key}' must be a string")),
        None => Err(format!("missing required argument '{key}'")),
    }
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

struct AgentTemp {
    dir: PathBuf,
    path: PathBuf,
}

impl AgentTemp {
    fn new() -> io::Result<Self> {
        let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "tinybots-agent-{}-{nanos}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
        }
        let path = dir.join("last-message.txt");
        Ok(Self { dir, path })
    }
}

impl Drop for AgentTemp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn own_setup_off_starts_every_agent_without_the_owners_config() {
        let args = |kind, own_setup| {
            build_args(
                kind,
                Path::new("/work"),
                Some(Path::new("/out")),
                5,
                own_setup,
            )
            .join(" ")
        };
        for (kind, flags) in [
            (AgentKind::Codex, "--ignore-user-config --ignore-rules"),
            (
                AgentKind::Claude,
                "--restricted --strict-mcp-config --disable-slash-commands",
            ),
            (AgentKind::Antigravity, "--disable-slash-commands"),
            (AgentKind::Pi, "--no-mcp"),
            (AgentKind::Grok, "--no-memory"),
        ] {
            assert!(args(kind, false).contains(flags), "{}", args(kind, false));
            for flag in flags.split(' ') {
                assert!(!args(kind, true).contains(flag), "{}", args(kind, true));
            }
        }
        // These stay either way: write sandbox and no questions.
        for own_setup in [true, false] {
            let codex = args(AgentKind::Codex, own_setup);
            assert!(codex.starts_with("exec "), "{codex}");
            assert!(codex.ends_with(" -o /out -"), "{codex}");
            assert!(codex.contains("--sandbox workspace-write"), "{codex}");
            assert!(codex.contains("approval_policy=\"never\""), "{codex}");
            let claude = args(AgentKind::Claude, own_setup);
            assert!(claude.starts_with("-p "), "{claude}");
            assert!(claude.contains("--permission-mode acceptEdits"), "{claude}");
            assert!(claude.contains("--permission-prompts none"), "{claude}");
            let agy = args(AgentKind::Antigravity, own_setup);
            assert!(agy.contains("--mode accept-edits"), "{agy}");
            assert!(agy.contains("--sandbox"), "{agy}");
            assert!(args(AgentKind::Pi, own_setup).contains("--no-approve"));
            let grok = args(AgentKind::Grok, own_setup);
            assert!(grok.starts_with("-p "), "{grok}");
            assert!(grok.contains("--output-format json"), "{grok}");
            assert!(grok.contains("--always-approve"), "{grok}");
            assert!(
                grok.contains("--permission-mode bypassPermissions"),
                "{grok}"
            );
            assert!(grok.contains("--no-auto-update"), "{grok}");
        }
        assert!(args(AgentKind::Claude, true).contains("--setting-sources user"));
        assert_eq!(
            args(AgentKind::Opencode, true),
            args(AgentKind::Opencode, false)
        );
    }

    #[test]
    fn opencode_json_preserves_partial_text_and_error() {
        let raw = [
            r#"{"type":"step_start","sessionID":"s1"}"#,
            r#"{"type":"text","part":{"type":"text","text":"Started checking files."}}"#,
            r#"{"type":"step_finish","part":{"tokens":{"input":1200,"output":300,"reasoning":100,"cache":{"read":400,"write":0}}}}"#,
            r#"{"type":"error","error":{"type":"rate_limit","message":"Rate limit exceeded"}}"#,
        ]
        .join("\n");
        let parsed = parse_opencode_json(&raw, DEFAULT_MAX_OUTPUT_BYTES).expect("parsed");
        assert_eq!(parsed.output_ok, Some(false));
        assert_eq!(parsed.used_tokens, Some(2000));
        assert!(parsed.final_answer.contains("Started checking files."));
        assert!(parsed.final_answer.contains("Error: Rate limit exceeded"));
        assert_eq!(parsed.structured_errors.len(), 1);
    }

    #[test]
    fn opencode_json_marks_text_with_empty_error_as_failed() {
        let raw = [
            r#"{"type":"text","part":{"type":"text","text":"Partial"}}"#,
            r#"{"type":"error"}"#,
        ]
        .join("\n");
        let parsed = parse_opencode_json(&raw, DEFAULT_MAX_OUTPUT_BYTES).expect("parsed");
        assert_eq!(parsed.output_ok, Some(false));
        assert_eq!(parsed.final_answer, "Partial");
    }

    #[test]
    fn opencode_json_handles_text_only_error_only_and_non_json() {
        let text_only = r#"{"type":"text","part":{"type":"text","text":"All done"}}"#;
        let parsed = parse_opencode_json(text_only, DEFAULT_MAX_OUTPUT_BYTES).expect("text_only");
        assert_eq!(parsed.final_answer, "All done");
        assert_eq!(parsed.output_ok, None);

        let error_only = r#"{"type":"error","error":{"message":"Model unavailable"}}"#;
        let parsed = parse_opencode_json(error_only, DEFAULT_MAX_OUTPUT_BYTES).expect("error_only");
        assert_eq!(parsed.final_answer, "Model unavailable");
        assert_eq!(parsed.output_ok, Some(false));

        assert!(parse_opencode_json("plain text output", DEFAULT_MAX_OUTPUT_BYTES).is_none());
    }

    #[test]
    fn codex_json_keeps_final_answer_and_parses_usage_and_truncated_prefix() {
        let dir = tempfile::tempdir().expect("tempdir");
        let out_file = dir.path().join("last.txt");
        fs::write(&out_file, "Final Codex answer from -o file.").expect("write -o");

        // Simulate a truncated leading JSON line before valid events near the tail.
        let raw = [
            r#"truncated_prefix":"from_earlier_64k_event"}"#,
            r#"{"type":"item.completed","item":{"type":"agent_message","text":"Fallback text"}}"#,
            r#"{"type":"turn.completed","usage":{"input_tokens":14000,"cached_input_tokens":2000,"output_tokens":3500}}"#,
        ]
        .join("\n");
        let parsed =
            parse_codex_json(&raw, Some(&out_file), DEFAULT_MAX_OUTPUT_BYTES).expect("parsed");
        assert_eq!(parsed.final_answer, "Final Codex answer from -o file.");
        assert_eq!(parsed.used_tokens, Some(17500));
        assert_eq!(parsed.output_ok, None);
    }

    #[test]
    fn claude_stream_json_handles_large_output_near_64k_and_rate_limit_event() {
        let big_answer = format!("START-{}END", "a".repeat(DEFAULT_MAX_OUTPUT_BYTES + 1024));
        let raw = [
            r#"partial-truncated-line-before-tail"}"#,
            r#"{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning","utilization":0.84,"resetsAt":1798380000}}"#,
            &serde_json::json!({
                "type": "result",
                "subtype": "success",
                "is_error": false,
                "result": big_answer,
                "usage": {
                    "input_tokens": 5000,
                    "output_tokens": 1200,
                    "cache_read_input_tokens": 300
                }
            })
            .to_string(),
        ]
        .join("\n");

        let parsed = parse_claude_stream_json(&raw, DEFAULT_MAX_OUTPUT_BYTES).expect("parsed");
        assert_eq!(parsed.output_ok, Some(true));
        assert_eq!(parsed.used_tokens, Some(6500));
        assert!(parsed.final_answer.contains("[truncated:"));
        assert!(parsed.final_answer.ends_with("END"));
        assert!(parsed.final_answer.len() <= DEFAULT_MAX_OUTPUT_BYTES + 128);
        let rl = parsed.rate_limit_event.expect("rate_limit_event");
        assert_eq!(rl.status, RateLimitEventStatus::AllowedWarning);
        assert_eq!(rl.remaining_pct, Some(10));
        assert_eq!(rl.reset_at, Some(1_798_380_000_000));
    }

    #[test]
    fn pi_json_keeps_final_answer_near_64k_and_extracts_usage() {
        let body = format!("HEAD-{}TAIL", "x".repeat(DEFAULT_MAX_OUTPUT_BYTES - 128));
        let raw = [
            r#"{"broken_partial_line"#,
            &serde_json::json!({
                "type": "message_end",
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": body}],
                    "usage": {"input": 900, "output": 400, "totalTokens": 1300}
                }
            })
            .to_string(),
        ]
        .join("\n");
        let parsed = parse_pi_json(&raw, DEFAULT_MAX_OUTPUT_BYTES).expect("parsed");
        assert_eq!(parsed.output_ok, None);
        assert_eq!(parsed.used_tokens, Some(1300));
        assert!(parsed.final_answer.starts_with("HEAD-"));
        assert!(parsed.final_answer.ends_with("TAIL"));
    }

    #[test]
    fn classifier_ignores_quota_words_in_assistant_answer() {
        // Assistant wrote about quotas and usage limits, run succeeded -> never exhausted!
        let now = 1_798_372_800_000u64;
        let raw = serde_json::json!({
            "type": "result",
            "subtype": "success",
            "is_error": false,
            "result": "Your documentation mentions usage limit, quota exceeded, and 429 rate limit errors.",
            "usage": {"input_tokens": 100, "output_tokens": 50}
        })
        .to_string();
        let parsed = parse_claude_stream_json(&raw, DEFAULT_MAX_OUTPUT_BYTES).expect("parsed");
        let signal = classify_agent_run_signal(
            AgentUsageId::Claude,
            true,
            parsed.used_tokens,
            parsed.rate_limit_event.as_ref(),
            &parsed.structured_errors,
            "",
            now,
        );
        assert!(!signal.limit_hit);
        assert_eq!(signal.observation.status, AgentUsageStatus::Unknown);
        assert_eq!(signal.observation.remaining_pct, None);
    }

    #[test]
    fn classifier_marks_structured_usage_limit_high_confidence_and_stderr_low_confidence() {
        let now = 1_798_372_800_000u64;

        // Structured usage limit event -> high confidence, parsed reset_at.
        let structured = vec![StructuredError {
            code: Some("usage_limit_reached".to_string()),
            message: "Usage limit reached. Resets at 2026-12-27T14:00:00Z".to_string(),
            status: Some(429),
            reset_at: None,
        }];
        let high = classify_agent_run_signal(
            AgentUsageId::Codex,
            false,
            Some(5000),
            None,
            &structured,
            "",
            now,
        );
        assert!(high.limit_hit);
        assert_eq!(high.observation.status, AgentUsageStatus::Exhausted);
        assert_eq!(high.observation.confidence, AgentUsageConfidence::High);
        assert_eq!(
            high.observation.reset_at,
            parse_rfc3339_utc_ms("2026-12-27T14:00:00Z")
        );

        // Failed run with limit text on stderr only -> low confidence, 30 min expiry.
        let low = classify_agent_run_signal(
            AgentUsageId::Codex,
            false,
            None,
            None,
            &[],
            "Error: monthly quota exceeded for this plan",
            now,
        );
        assert!(low.limit_hit);
        assert_eq!(low.observation.status, AgentUsageStatus::Exhausted);
        assert_eq!(low.observation.confidence, AgentUsageConfidence::Low);
        assert_eq!(
            low.observation.reset_at,
            Some(now + LOW_CONFIDENCE_EXHAUSTED_TTL_MS)
        );
    }

    #[test]
    fn acp_result_text_bounds_large_final_answer_and_includes_failure_detail() {
        let big = format!("START-{}END", "a".repeat(DEFAULT_MAX_OUTPUT_BYTES + 4096));
        let text = acp_result_text(true, &big, "ignored detail");
        assert!(text.contains("[truncated:"));
        assert!(text.ends_with("END"));
        assert!(!text.contains("START-"));
        assert!(!text.contains("ignored detail"));
        assert!(text.len() <= DEFAULT_MAX_OUTPUT_BYTES + 256);

        let small = acp_result_text(false, "short", "");
        assert_eq!(small, "succeeded: false\nexit_code: 1\n\nshort");
    }

    #[test]
    fn acp_result_text_includes_failure_diagnostics() {
        let partial = acp_result_text(false, "partial answer", "agent error: quota exceeded");
        assert_eq!(
            partial,
            "succeeded: false\nexit_code: 1\n\npartial answer\n\nagent error: quota exceeded"
        );

        let only_error = acp_result_text(false, "", "session/new failed: boom");
        assert_eq!(
            only_error,
            "succeeded: false\nexit_code: 1\n\nsession/new failed: boom"
        );

        let ok = acp_result_text(true, "done", "ignored detail");
        assert_eq!(ok, "succeeded: true\nexit_code: 0\n\ndone");

        let huge_detail = format!("HEAD-{}TAIL", "e".repeat(DEFAULT_MAX_OUTPUT_BYTES + 512));
        let bounded = acp_result_text(false, "", &huge_detail);
        assert!(bounded.contains("[truncated:"));
        assert!(bounded.ends_with("TAIL"));
        assert!(bounded.len() <= DEFAULT_MAX_OUTPUT_BYTES + 256);
    }

    #[test]
    fn acp_failure_detail_detects_usage_limit_for_work_fallback() {
        let now = 1_798_372_800_000u64;
        let signal = classify_acp_run_signal(
            AgentUsageId::Antigravity,
            false,
            Some(1234),
            "agent error: monthly quota exceeded for this plan",
            now,
        );
        assert!(signal.limit_hit);
        assert_eq!(signal.observation.status, AgentUsageStatus::Exhausted);
        assert_eq!(signal.observation.confidence, AgentUsageConfidence::Low);
        assert_eq!(
            signal.observation.reset_at,
            Some(now + LOW_CONFIDENCE_EXHAUSTED_TTL_MS)
        );

        // A successful run is never classified from its answer text.
        let ok = classify_acp_run_signal(
            AgentUsageId::Antigravity,
            true,
            Some(10),
            "quota exceeded",
            now,
        );
        assert!(!ok.limit_hit);
    }

    #[test]
    fn classifier_does_not_mark_short_429_without_reset_time_as_exhausted() {
        let now = 1_798_372_800_000u64;
        let transient = vec![StructuredError {
            code: Some("rate_limit_error".to_string()),
            message: "HTTP 429 rate limit exceeded, try again in 15 seconds".to_string(),
            status: Some(429),
            reset_at: None,
        }];
        let signal = classify_agent_run_signal(
            AgentUsageId::Opencode,
            false,
            None,
            None,
            &transient,
            "429 rate limit",
            now,
        );
        assert!(!signal.limit_hit);
        assert_eq!(signal.observation.status, AgentUsageStatus::Unknown);
    }

    #[test]
    fn grok_args_and_stdin_keep_prompt_out_of_argv_and_toggle_no_memory() {
        let isolated = build_args(AgentKind::Grok, Path::new("/work"), None, 15, false);
        assert_eq!(
            isolated,
            vec![
                "-p",
                "--no-memory",
                "--output-format",
                "json",
                "--always-approve",
                "--permission-mode",
                "bypassPermissions",
                "--no-auto-update",
            ]
        );
        let own = build_args(AgentKind::Grok, Path::new("/work"), None, 15, true);
        assert_eq!(
            own,
            vec![
                "-p",
                "--output-format",
                "json",
                "--always-approve",
                "--permission-mode",
                "bypassPermissions",
                "--no-auto-update",
            ]
        );
        let task = "refactor foo --version";
        assert_eq!(build_stdin(AgentKind::Grok, task), task.as_bytes());
        assert!(!isolated.iter().any(|arg| arg.contains("refactor")));
        assert!(!own.iter().any(|arg| arg.contains("refactor")));
    }

    #[test]
    fn grok_json_parses_pretty_printed_success_large_output_and_errors() {
        let raw = serde_json::to_string_pretty(&serde_json::json!({
            "type": "result",
            "subtype": "success",
            "is_error": false,
            "text": "Grok Build finished the task.",
            "result": "fallback result",
            "stopReason": "end_turn",
            "sessionId": "sess_1",
            "session_id": "sess_1",
            "requestId": "req_1",
            "cwd": "/work",
            "num_turns": 2,
            "total_cost_usd": 0.012,
            "usage": {
                "input_tokens": 1200,
                "cache_read_input_tokens": 200,
                "cache_creation_input_tokens": 100,
                "output_tokens": 350,
                "reasoning_tokens": 150,
                "total_tokens": 2000
            }
        }))
        .expect("pretty json");
        let parsed = parse_grok_json(&raw, DEFAULT_MAX_OUTPUT_BYTES).expect("parsed");
        assert_eq!(parsed.output_ok, Some(true));
        assert_eq!(parsed.final_answer, "Grok Build finished the task.");
        assert_eq!(parsed.used_tokens, Some(2000));
        assert!(parsed.parsed_structured);
        assert!(parsed.structured_errors.is_empty());

        // Fallback to `result` when `text` is absent/empty.
        let fallback_raw = serde_json::json!({
            "type": "result",
            "subtype": "success",
            "is_error": false,
            "text": "",
            "result": "Answer from result field",
            "usage": {"input_tokens": 400, "output_tokens": 100, "reasoning_tokens": 50}
        })
        .to_string();
        let fallback = parse_grok_json(&fallback_raw, DEFAULT_MAX_OUTPUT_BYTES).expect("fallback");
        assert_eq!(fallback.output_ok, Some(true));
        assert_eq!(fallback.final_answer, "Answer from result field");
        assert_eq!(fallback.used_tokens, Some(550));

        // Large ~64 KiB output respects cap_text.
        let big_text = format!("START-{}END", "g".repeat(DEFAULT_MAX_OUTPUT_BYTES + 2048));
        let big_raw = serde_json::to_string_pretty(&serde_json::json!({
            "type": "result",
            "subtype": "success",
            "is_error": false,
            "text": big_text,
            "usage": {"total_tokens": 9000}
        }))
        .expect("big pretty json");
        let big = parse_grok_json(&big_raw, DEFAULT_MAX_OUTPUT_BYTES).expect("big");
        assert_eq!(big.output_ok, Some(true));
        assert_eq!(big.used_tokens, Some(9000));
        assert!(big.final_answer.contains("[truncated:"));
        assert!(big.final_answer.ends_with("END"));
        assert!(big.final_answer.len() <= DEFAULT_MAX_OUTPUT_BYTES + 128);

        // Non-Grok JSON or plain text returns None so raw fallback applies.
        assert!(parse_grok_json("plain text output", DEFAULT_MAX_OUTPUT_BYTES).is_none());
        assert!(
            parse_grok_json(r#"{"type":"other","text":"hi"}"#, DEFAULT_MAX_OUTPUT_BYTES).is_none()
        );
    }

    #[test]
    fn grok_json_parses_auth_and_usage_limit_errors_and_classifies_signal() {
        let now = 1_798_372_800_000u64;

        // Top-level type:"error" auth failure.
        let unauth_raw = serde_json::json!({
            "type": "error",
            "message": "Not signed in. Run `grok login --device-code` or set XAI_API_KEY."
        })
        .to_string();
        let unauth = parse_grok_json(&unauth_raw, DEFAULT_MAX_OUTPUT_BYTES).expect("unauth");
        assert_eq!(unauth.output_ok, Some(false));
        assert!(unauth.parsed_structured);
        assert_eq!(unauth.structured_errors.len(), 1);
        assert!(looks_unauthenticated_text(
            &unauth.structured_errors[0].message,
            ""
        ));
        assert!(looks_unauthenticated_text("Please run grok login", ""));
        assert!(looks_unauthenticated_text("Missing XAI_API_KEY", ""));

        // Result object with is_error: true and usage limit resetsAt.
        let limit_raw = serde_json::to_string_pretty(&serde_json::json!({
            "type": "result",
            "subtype": "error",
            "is_error": true,
            "stopReason": "usage_limit",
            "error": {
                "code": "usage_limit_reached",
                "message": "Usage limit reached. Resets at 2026-12-27T14:00:00Z",
                "status": 429
            },
            "usage": {"total_tokens": 3200}
        }))
        .expect("limit json");
        let limit = parse_grok_json(&limit_raw, DEFAULT_MAX_OUTPUT_BYTES).expect("limit");
        assert_eq!(limit.output_ok, Some(false));
        assert_eq!(limit.used_tokens, Some(3200));
        assert!(limit.final_answer.contains("Usage limit reached"));
        assert_eq!(limit.structured_errors.len(), 1);
        assert_eq!(
            limit.structured_errors[0].code.as_deref(),
            Some("usage_limit_reached")
        );
        assert_eq!(limit.structured_errors[0].status, Some(429));

        let signal = classify_agent_run_signal(
            AgentUsageId::Grok,
            false,
            limit.used_tokens,
            limit.rate_limit_event.as_ref(),
            &limit.structured_errors,
            "",
            now,
        );
        assert!(signal.limit_hit);
        assert_eq!(signal.observation.agent_id, AgentUsageId::Grok);
        assert_eq!(signal.observation.status, AgentUsageStatus::Exhausted);
        assert_eq!(signal.observation.confidence, AgentUsageConfidence::High);
        assert_eq!(
            signal.observation.reset_at,
            parse_rfc3339_utc_ms("2026-12-27T14:00:00Z")
        );
    }
}
