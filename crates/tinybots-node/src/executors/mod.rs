//! Local tool executors: files, deny-listed commands, local agent CLIs and
//! the routing executor that sends native tools to the file/command executors
//! and everything else to the screen executor (#16).
//!
//! `LocalExecutor` reads `settings.toml` on every call (via the same live
//! settings file as `PermissionEngine`) so edits apply to the next call.

mod agents;
mod background;
mod commands;
mod folders;
#[cfg(target_os = "macos")]
mod macos_spawn;
mod path_env;
mod process;

#[cfg(all(test, target_os = "macos"))]
mod fork_probe;

use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::Arc;

#[cfg(test)]
use serde_json::Value;
use serde_json::json;
use tinybots_protocol::{JsonRpcId, McpJsonRpcResponse};

use crate::agent_usage::AgentUsageLink;
use crate::file_registry::FileRegistry;

use crate::executor::{
    ExecutionOutcome, ExecutionRequest, ExecutorFuture, NoToolsExecutor, ToolExecutor,
};
use crate::permissions::engine::{PermissionEngine, default_home_dir};
use crate::permissions::settings::{Settings, load_settings};
use crate::permissions::tools::{
    AGENT_ANTIGRAVITY, AGENT_CLAUDE, AGENT_CODEX, AGENT_GROK, AGENT_OPENCODE, AGENT_PI, FS_LIST,
    FS_READ, FS_WRITE, RUN_EXEC, SHARE_FILE,
};

use background::BackgroundCommands;

pub use background::BackgroundCommand;
pub use path_env::ProgramResolver;

/// Tool names implemented by the native local executor (v7 §5.2).
pub const NATIVE_TOOL_NAMES: &[&str] = &[
    FS_LIST,
    FS_READ,
    FS_WRITE,
    SHARE_FILE,
    RUN_EXEC,
    AGENT_CODEX,
    AGENT_CLAUDE,
    AGENT_ANTIGRAVITY,
    AGENT_OPENCODE,
    AGENT_PI,
    AGENT_GROK,
];

/// Native executor for folders, commands and local agent CLIs.
///
/// Construct with `LocalExecutor::from_engine` to share the live
/// `PermissionEngine`'s settings path and home directory and warm the login
/// PATH in the background. Isolated callers and tests can use
/// `new_with_search_path` / `from_engine_with_search_path` for an explicit PATH.
pub struct LocalExecutor {
    settings_path: PathBuf,
    home_dir: Option<PathBuf>,
    resolver: ProgramResolver,
    agent_usage: Option<Arc<AgentUsageLink>>,
    file_registry: Arc<FileRegistry>,
    background: Arc<BackgroundCommands>,
    audit: Option<Arc<crate::audit::AuditLog>>,
}

fn default_file_registry_for_settings(settings_path: &std::path::Path) -> Arc<FileRegistry> {
    match settings_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        Some(dir) => Arc::new(FileRegistry::in_dir(dir)),
        None => Arc::new(FileRegistry::in_memory()),
    }
}

impl LocalExecutor {
    pub fn new(settings_path: impl Into<PathBuf>) -> Self {
        let settings_path = settings_path.into();
        let file_registry = default_file_registry_for_settings(&settings_path);
        let resolver = ProgramResolver::login_default();
        resolver.start_warmup();
        Self {
            settings_path,
            home_dir: default_home_dir(),
            resolver,
            agent_usage: None,
            file_registry,
            background: Arc::default(),
            audit: None,
        }
    }

    /// Explicit PATH variant of `new`, mainly for tests and isolated callers.
    pub fn new_with_search_path(
        settings_path: impl Into<PathBuf>,
        path: impl Into<OsString>,
    ) -> Self {
        let settings_path = settings_path.into();
        let file_registry = default_file_registry_for_settings(&settings_path);
        Self {
            settings_path,
            home_dir: default_home_dir(),
            resolver: ProgramResolver::explicit(path.into()),
            agent_usage: None,
            file_registry,
            background: Arc::default(),
            audit: None,
        }
    }

    /// Uses the same settings file and home directory as a live engine.
    pub fn from_engine(engine: &PermissionEngine) -> Self {
        let settings_path = engine.settings_path().to_path_buf();
        let file_registry = default_file_registry_for_settings(&settings_path);
        let resolver = ProgramResolver::login_default();
        resolver.start_warmup();
        Self {
            settings_path,
            home_dir: engine.home_dir().map(PathBuf::from),
            resolver,
            agent_usage: None,
            file_registry,
            background: Arc::default(),
            audit: None,
        }
    }

    /// Explicit PATH variant of `from_engine`, mainly for tests and isolated callers.
    pub fn from_engine_with_search_path(
        engine: &PermissionEngine,
        path: impl Into<OsString>,
    ) -> Self {
        let settings_path = engine.settings_path().to_path_buf();
        let file_registry = default_file_registry_for_settings(&settings_path);
        Self {
            settings_path,
            home_dir: engine.home_dir().map(PathBuf::from),
            resolver: ProgramResolver::explicit(path.into()),
            agent_usage: None,
            file_registry,
            background: Arc::default(),
            audit: None,
        }
    }

    pub fn with_agent_usage(mut self, link: Arc<AgentUsageLink>) -> Self {
        self.agent_usage = Some(link);
        self
    }

    /// Local audit sink for ACP filesystem and terminal bridges.
    pub fn with_audit(mut self, audit: Arc<crate::audit::AuditLog>) -> Self {
        self.audit = Some(audit);
        self
    }

    pub fn with_file_registry(mut self, registry: Arc<FileRegistry>) -> Self {
        self.file_registry = registry;
        self
    }

    pub fn file_registry(&self) -> Arc<FileRegistry> {
        Arc::clone(&self.file_registry)
    }

    /// Commands that run on after their call, oldest first.
    pub fn background_commands(&self) -> Vec<BackgroundCommand> {
        self.background.list()
    }

    /// Stops all background commands now.
    pub fn stop_background_commands(&self) {
        self.background.stop_all();
    }

    /// Stops all background commands now and starts none until resumed.
    pub fn set_paused(&self, paused: bool) {
        self.background.set_paused(paused);
    }

    pub fn remove_background_logs(&self) {
        self.background.remove_logs();
    }

    pub fn with_home_dir(mut self, home_dir: Option<PathBuf>) -> Self {
        self.home_dir = home_dir;
        self
    }

    /// Overrides PATH lookup and the child `PATH` with an explicit PATH-style
    /// value (used for deterministic tests, bypassing the login shell).
    pub fn with_search_path(mut self, path: impl Into<OsString>) -> Self {
        self.resolver = ProgramResolver::explicit(path.into());
        self
    }

    pub fn settings_path(&self) -> &std::path::Path {
        &self.settings_path
    }

    /// Whether a plain program name is found on the resolved PATH.
    pub async fn program_found(&self, name: &str) -> bool {
        self.resolver.resolve_async(name).await.is_some()
    }
}

impl ToolExecutor for LocalExecutor {
    fn execute(&self, request: ExecutionRequest) -> ExecutorFuture {
        let settings_path = self.settings_path.clone();
        let home_dir = self.home_dir.clone();
        let resolver = self.resolver.clone();
        let agent_usage = self.agent_usage.clone();
        let file_registry = Arc::clone(&self.file_registry);
        let background = Arc::clone(&self.background);
        let audit = self.audit.clone();
        let settings_path_for_agents = settings_path.clone();
        Box::pin(async move {
            let config_dir = settings_path
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .map(PathBuf::from);
            let settings =
                match tokio::task::spawn_blocking(move || load_settings(&settings_path)).await {
                    Ok(state) if state.valid => state.settings,
                    _ => Settings::all_off(),
                };
            let home = home_dir.as_deref();
            match request.tool_name.as_str() {
                FS_LIST | FS_READ | FS_WRITE => {
                    let blocking_request = request.clone();
                    let blocking_settings = settings.clone();
                    let blocking_home = home_dir.clone();
                    let blocking_config = config_dir.clone();
                    match tokio::task::spawn_blocking(move || {
                        folders::execute(
                            &blocking_request,
                            &blocking_settings,
                            blocking_home.as_deref(),
                            blocking_config.as_deref(),
                        )
                    })
                    .await
                    {
                        Ok(outcome) => outcome,
                        Err(_) => tool_error(&request, "folder operation failed"),
                    }
                }
                SHARE_FILE => {
                    let blocking_request = request.clone();
                    let blocking_settings = settings.clone();
                    let blocking_home = home_dir.clone();
                    let blocking_config = config_dir.clone();
                    match tokio::task::spawn_blocking(move || {
                        folders::share_file(
                            &blocking_request,
                            &blocking_settings,
                            blocking_home.as_deref(),
                            blocking_config.as_deref(),
                            &file_registry,
                        )
                    })
                    .await
                    {
                        Ok(outcome) => outcome,
                        Err(_) => tool_error(&request, "share_file operation failed"),
                    }
                }
                RUN_EXEC => {
                    commands::execute(
                        &request,
                        &settings,
                        home,
                        config_dir.as_deref(),
                        &resolver,
                        &background,
                    )
                    .await
                }
                AGENT_CODEX | AGENT_CLAUDE | AGENT_ANTIGRAVITY | AGENT_OPENCODE | AGENT_PI
                | AGENT_GROK => {
                    agents::execute(
                        &request,
                        &settings,
                        home,
                        config_dir.as_deref(),
                        &resolver,
                        agent_usage.as_deref(),
                        Some(settings_path_for_agents.as_path()),
                        audit.as_ref(),
                    )
                    .await
                }
                other => tool_error(
                    &request,
                    format!("Tool '{other}' is not a native local tool"),
                ),
            }
        })
    }
}

/// Routes native local tools to the first executor and everything else (screen
/// tools) to the second. Until #16 merges, callers pass `NoToolsExecutor` as
/// the screen executor.
pub struct AppExecutor {
    native: std::sync::Arc<dyn ToolExecutor>,
    screen: std::sync::Arc<dyn ToolExecutor>,
}

impl AppExecutor {
    pub fn new(
        native: std::sync::Arc<dyn ToolExecutor>,
        screen: std::sync::Arc<dyn ToolExecutor>,
    ) -> Self {
        Self { native, screen }
    }

    /// Convenience constructor before the screen executor (#16) is wired in.
    pub fn with_no_screen(native: std::sync::Arc<dyn ToolExecutor>) -> Self {
        Self::new(native, std::sync::Arc::new(NoToolsExecutor))
    }
}

impl ToolExecutor for AppExecutor {
    fn execute(&self, request: ExecutionRequest) -> ExecutorFuture {
        if is_native_tool(&request.tool_name) {
            self.native.execute(request)
        } else {
            self.screen.execute(request)
        }
    }
}

pub fn is_native_tool(tool_name: &str) -> bool {
    NATIVE_TOOL_NAMES.contains(&tool_name)
}

pub(crate) fn respond(
    request: &ExecutionRequest,
    text: impl Into<String>,
    is_error: bool,
) -> ExecutionOutcome {
    respond_with_id(&request.mcp.id, text, is_error)
}

pub(crate) fn respond_with_meta(
    request: &ExecutionRequest,
    text: impl Into<String>,
    is_error: bool,
    agent_meta: serde_json::Value,
) -> ExecutionOutcome {
    let response = McpJsonRpcResponse {
        jsonrpc: "2.0".to_string(),
        id: Some(request.mcp.id.clone()),
        result: Some(json!({
            "content": [{
                "type": "text",
                "text": text.into(),
            }],
            "isError": is_error,
            "agentMeta": agent_meta,
        })),
        error: None,
        extra: Default::default(),
    };
    ExecutionOutcome::ok(response)
}

pub(crate) fn tool_error(
    request: &ExecutionRequest,
    message: impl Into<String>,
) -> ExecutionOutcome {
    respond(request, message, true)
}

fn respond_with_id(id: &JsonRpcId, text: impl Into<String>, is_error: bool) -> ExecutionOutcome {
    let response = McpJsonRpcResponse {
        jsonrpc: "2.0".to_string(),
        id: Some(id.clone()),
        result: Some(json!({
            "content": [{
                "type": "text",
                "text": text.into(),
            }],
            "isError": is_error,
        })),
        error: None,
        extra: Default::default(),
    };
    ExecutionOutcome::ok(response)
}

#[cfg(test)]
pub(crate) fn test_request(tool_name: &str, arguments: Value) -> ExecutionRequest {
    use crate::executor::CancelToken;
    use serde_json::Map;
    use tinybots_protocol::{McpToolsCallParams, McpToolsCallRequest, Origin};

    let arguments: Map<String, Value> = match arguments {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    ExecutionRequest {
        call_id: "call:test".to_string(),
        bot: "bot_test".to_string(),
        bot_name: "Test bot".to_string(),
        origin: Origin::Chat,
        tool_name: tool_name.to_string(),
        arguments: Some(arguments.clone()),
        mcp: McpToolsCallRequest {
            jsonrpc: "2.0".to_string(),
            id: JsonRpcId::Number(1),
            method: "tools/call".to_string(),
            params: McpToolsCallParams {
                name: tool_name.to_string(),
                arguments: Some(arguments),
                extra: Default::default(),
            },
            extra: Default::default(),
        },
        cancel: CancelToken::new(),
    }
}
