//! Live, opt-in smoke tests against locally installed ACP agents.
//! Run with: cargo test -p tinybots-node --test acp_live -- --ignored --nocapture
//! They send one tiny prompt to the real agent (small subscription usage).

use std::ffi::OsString;
use std::sync::Arc;
use std::time::Duration;

use tinybots_node::acp::client::{run_acp_call, AcpCallConfig, AcpLaunch};
use tinybots_node::acp::hub::AcpHub;
use tinybots_node::executor::CancelToken;
use tinybots_node::permissions::settings::{Settings, AgentApprovalSetting, AgentRuntimeSetting};
use tinybots_protocol::{CallEventPayload, Origin};

fn live_settings(agent: &str) -> Settings {
    let mut settings = Settings::default();
    settings.agents.use_own_setup = false;
    settings.agents.runtime = AgentRuntimeSetting::Auto;
    settings.agents.approval = AgentApprovalSetting::Auto;
    match agent {
        "antigravity" => settings.agents.antigravity = true,
        "opencode" => settings.agents.opencode = true,
        _ => {}
    }
    settings
}

async fn run_live(agent: &str, program: &str, args: &[&str]) {
    let dir = tempfile::tempdir().expect("tempdir");
    let hub = Arc::new(AcpHub::new());
    let settings = live_settings(agent);
    let call_id = format!("live-{agent}");
    let cfg = AcpCallConfig {
        call_id: call_id.clone(),
        agent_id: agent.to_string(),
        session_cwd: dir.path().to_path_buf(),
        task: "Reply with the single word: pong".to_string(),
        timeout: Duration::from_secs(120),
        settings_path: None,
        initial_settings: settings,
        audit: None,
        bot: "bot_live".to_string(),
        origin: Origin::Chat,
        tool_name: format!("agent_{agent}"),
    };
    let outcome = run_acp_call(
        Arc::clone(&hub),
        AcpLaunch {
            program: program.into(),
            args: args.iter().map(|s| s.to_string()).collect(),
            cwd: dir.path().to_path_buf(),
            env_path: std::env::var_os("PATH").map(OsString::from),
        },
        cfg,
        CancelToken::new(),
    )
    .await;
    let events = hub.replay();
    let kinds: Vec<&'static str> = events
        .iter()
        .map(|e| match &e.event {
            CallEventPayload::Started { .. } => "started",
            CallEventPayload::MessageDelta { .. } => "message",
            CallEventPayload::ThoughtDelta { .. } => "thought",
            CallEventPayload::ToolCall { .. } => "tool",
            CallEventPayload::Plan { .. } => "plan",
            CallEventPayload::Usage { .. } => "usage",
            CallEventPayload::Status { .. } => "status",
            CallEventPayload::PermissionRequest { .. } => "permission_request",
            CallEventPayload::PermissionResolved { .. } => "permission_resolved",
            CallEventPayload::SteerResolved { .. } => "steer_resolved",
        })
        .collect();
    eprintln!(
        "[{agent}] started={} error={:?} stop_reason={:?} answer={:?} events={:?}",
        outcome.started, outcome.error, outcome.stop_reason, outcome.final_answer, kinds
    );
    assert!(outcome.started, "{agent}: prompt was not dispatched: {:?}", outcome.error);
    assert!(outcome.error.is_none(), "{agent}: {:?}", outcome.error);
    assert!(!outcome.final_answer.trim().is_empty(), "{agent}: expected an answer");
    assert!(kinds.contains(&"started"));
    assert!(kinds.contains(&"message"));
    assert!(kinds.contains(&"status"));
}

#[tokio::test]
#[ignore]
async fn live_antigravity_acp_turn() {
    run_live("antigravity", "agy", &["acp"]).await;
}

#[tokio::test]
#[ignore]
async fn live_opencode_acp_turn() {
    run_live("opencode", "opencode", &["acp"]).await;
}
