//! `run_exec`: run any command found on PATH or an absolute path directly (no
//! shell) with an optional working folder and a process-tree timeout, or in the
//! background with a log file. Denied
//! commands, arguments pointing inside denied folders, and denied words or
//! paths inside shell/env wrappers are refused before spawn.

use std::ffi::OsString;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tinybots_protocol::ResultStatus;

use crate::executor::{ExecutionOutcome, ExecutionRequest};
use crate::executors::background::{BackgroundCommands, Started};
use crate::executors::path_env::ProgramResolver;
use crate::executors::process::{
    LeftProcess, ProcessError, ProcessOutcome, ProcessSpec, cut_middle, run_process,
};
use crate::executors::{respond, tool_error};
use crate::permissions::commands::{
    command_denied_reason, validate_command_argument, wrapper_denied_reason,
};
use crate::permissions::folders::{
    PathGuard, authorize_working_directory, looks_like_path, resolve_user_path,
};
use crate::permissions::settings::Settings;

/// Per stream. A little under the Hub's 64 KiB, so the Hub does not cut the same
/// output a second time.
const MAX_OUTPUT_BYTES: usize = 60 * 1024;
/// The share for the start of long output, the same as in the Hub.
const KEEP_START_BYTES: usize = MAX_OUTPUT_BYTES / 10 * 7;

pub(super) async fn execute(
    request: &ExecutionRequest,
    settings: &Settings,
    home_dir: Option<&Path>,
    config_dir: Option<&Path>,
    resolver: &ProgramResolver,
    background: &Arc<BackgroundCommands>,
) -> ExecutionOutcome {
    if !settings.commands.enabled {
        return tool_error(request, "Commands are turned off on this computer");
    }
    let cmd = match required_string(request, "cmd") {
        Ok(cmd) => cmd,
        Err(reason) => return tool_error(request, reason),
    };
    let args = match string_array(request, "args") {
        Ok(args) => args,
        Err(reason) => return tool_error(request, reason),
    };
    let cwd = match optional_cwd(request) {
        Ok(Some(cwd)) => cwd,
        Ok(None) => "~".to_string(),
        Err(reason) => return tool_error(request, reason),
    };
    let in_background = match optional_bool(request, "background") {
        Ok(value) => value.unwrap_or(false),
        Err(reason) => return tool_error(request, reason),
    };
    if let Err(reason) = validate_command_argument(&cmd) {
        return tool_error(request, format!("command '{cmd}' is not valid: {reason}"));
    }
    for argument in &args {
        if argument.contains('\0') {
            return tool_error(request, "argument contains a NUL byte");
        }
    }

    // All filesystem checks for cwd, arguments and denied rules run on a
    // blocking worker, never on an async Tokio worker.
    let check_settings = settings.clone();
    let check_home = home_dir.map(Path::to_path_buf);
    let check_config = config_dir.map(Path::to_path_buf);
    let check_cmd = cmd.clone();
    let check_args = args.clone();
    let check_cwd = cwd.clone();
    let checked = tokio::task::spawn_blocking(
        move || -> Result<(std::path::PathBuf, PathGuard, Option<std::path::PathBuf>), String> {
            let home = check_home.as_deref();
            let config = check_config.as_deref();
            if let Some(reason) = command_denied_reason(&check_settings, home, &check_cmd, None) {
                return Err(reason);
            }
            let resolved_cwd = authorize_working_directory(&check_settings, home, &check_cwd)?;
            let guard = PathGuard::new(&check_settings, home, config);
            for argument in &check_args {
                guard.check_argument_path(home, &resolved_cwd, argument)?;
            }
            let path_target = if looks_like_path(&check_cmd) {
                Some(resolve_user_path(&check_cmd, home)?)
            } else {
                None
            };
            Ok((resolved_cwd, guard, path_target))
        },
    )
    .await;
    let (resolved_cwd, guard, path_target) = match checked {
        Ok(Ok(value)) => value,
        Ok(Err(reason)) => return tool_error(request, reason),
        Err(_) => return tool_error(request, "could not check command paths"),
    };

    let program = match path_target {
        Some(path) => path,
        None => match resolver.resolve_async(&cmd).await {
            Some(path) => path,
            None => {
                return tool_error(
                    request,
                    format!(
                        "command '{cmd}' was not found on PATH. Check that it is installed on this computer."
                    ),
                );
            }
        },
    };

    let wrapper_settings = settings.clone();
    let wrapper_home = home_dir.map(Path::to_path_buf);
    let wrapper_cmd = cmd.clone();
    let wrapper_args = args.clone();
    let wrapper_cwd = resolved_cwd.clone();
    let wrapper_program = program.clone();
    let wrapper_check = tokio::task::spawn_blocking(move || -> Result<(), String> {
        let home = wrapper_home.as_deref();
        if let Some(reason) = command_denied_reason(
            &wrapper_settings,
            home,
            &wrapper_cmd,
            Some(&wrapper_program),
        ) {
            return Err(reason);
        }
        if let Some(reason) = wrapper_denied_reason(
            &wrapper_settings,
            &guard,
            home,
            &wrapper_cwd,
            &wrapper_cmd,
            Some(&wrapper_program),
            &wrapper_args,
        ) {
            return Err(reason);
        }
        Ok(())
    })
    .await;
    match wrapper_check {
        Ok(Ok(())) => {}
        Ok(Err(reason)) => return tool_error(request, reason),
        Err(_) => return tool_error(request, "could not check command wrapper"),
    }

    let path_env = resolver.path_env();
    if in_background {
        return run_in_background(
            request,
            &cmd,
            program,
            args,
            resolved_cwd,
            path_env,
            background,
        )
        .await;
    }
    let timeout_min = settings.commands.timeout_min.max(1);
    let timeout = Duration::from_secs(u64::from(timeout_min) * 60);
    run_exec_with_timeout(
        request,
        &cmd,
        program,
        args,
        resolved_cwd,
        path_env,
        timeout,
        timeout_min,
    )
    .await
}

async fn run_in_background(
    request: &ExecutionRequest,
    cmd: &str,
    program: std::path::PathBuf,
    args: Vec<String>,
    cwd: std::path::PathBuf,
    path_env: OsString,
    background: &Arc<BackgroundCommands>,
) -> ExecutionOutcome {
    let spec = ProcessSpec {
        program,
        args,
        cwd,
        path_env,
        stdin_data: None,
        timeout: Duration::MAX,
        max_output: MAX_OUTPUT_BYTES,
        keep_start: KEEP_START_BYTES,
    };
    match background
        .start(spec, request.bot_name.clone(), &request.cancel)
        .await
    {
        Err(err) => tool_error(request, format!("could not start '{cmd}': {err}")),
        Ok(Started::Cancelled) => {
            ExecutionOutcome::error(ResultStatus::Cancelled, "command was cancelled and killed")
        }
        Ok(Started::Ended { exit_code, log }) => {
            let output = tokio::fs::read(&log).await.unwrap_or_default();
            respond(
                request,
                format!(
                    "The command ended at once and is not running.\nexit_code: {}\noutput:\n{}",
                    exit_code_text(exit_code),
                    cut_middle(&output, MAX_OUTPUT_BYTES, KEEP_START_BYTES)
                ),
                false,
            )
        }
        Ok(Started::Running { pid, log }) => {
            let stop = if cfg!(windows) {
                format!("taskkill /PID {pid} /T /F")
            } else {
                format!("kill -TERM -- -{pid}")
            };
            respond(
                request,
                format!(
                    "Running in the background.\npid: {pid}\nlog: {}\nIt has no time limit. Stop it with: {stop}\nIt also stops when the user presses Stop or quits tinybots on this computer.",
                    log.display()
                ),
                false,
            )
        }
    }
}

fn exit_code_text(exit_code: Option<i32>) -> String {
    exit_code
        .map(|code| code.to_string())
        .unwrap_or_else(|| "terminated by signal".to_string())
}

fn stopped_text(stopped: &[LeftProcess]) -> String {
    const NAMED: usize = 10;
    let mut names: Vec<String> = stopped
        .iter()
        .take(NAMED)
        .map(|process| format!("{} (pid {})", process.name, process.pid))
        .collect();
    if stopped.len() > NAMED {
        names.push(format!("{} more", stopped.len() - NAMED));
    }
    format!(
        "stopped: {}. The command left this running, and it was stopped when the command ended. To keep a command running, use background: true.",
        names.join(", ")
    )
}

#[allow(clippy::too_many_arguments)]
async fn run_exec_with_timeout(
    request: &ExecutionRequest,
    cmd: &str,
    program: std::path::PathBuf,
    args: Vec<String>,
    cwd: std::path::PathBuf,
    path_env: OsString,
    timeout: Duration,
    timeout_min: u32,
) -> ExecutionOutcome {
    let spec = ProcessSpec {
        program,
        args,
        cwd,
        path_env,
        stdin_data: None,
        timeout,
        max_output: MAX_OUTPUT_BYTES,
        keep_start: KEEP_START_BYTES,
    };
    let (program, args, cwd) = (spec.program.clone(), spec.args.clone(), spec.cwd.clone());
    let new_folders = tokio::task::spawn_blocking(move || {
        let folders = missing_mkdir_folders(&program, &args, &cwd);
        (folders, cwd)
    })
    .await;
    match run_process(spec, &request.cancel).await {
        Err(ProcessError::Spawn { source }) => {
            tool_error(request, format!("could not start '{cmd}': {source}"))
        }
        Ok(ProcessOutcome::TimedOut) => ExecutionOutcome::error(
            ResultStatus::Timeout,
            format!("command timed out after {timeout_min} minute(s) and was killed"),
        ),
        Ok(ProcessOutcome::Cancelled) => {
            ExecutionOutcome::error(ResultStatus::Cancelled, "command was cancelled and killed")
        }
        Ok(ProcessOutcome::Exited {
            exit_code,
            stdout,
            stderr,
            stopped,
        }) => {
            let code = exit_code_text(exit_code);
            let mut text = format!("exit_code: {code}\nstdout:\n{}", stdout.rendered());
            if !text.ends_with('\n') {
                text.push('\n');
            }
            text.push_str("stderr:\n");
            text.push_str(&stderr.rendered());
            if !stopped.is_empty() {
                if !text.ends_with('\n') {
                    text.push('\n');
                }
                text.push_str(&stopped_text(&stopped));
            }
            let mut outcome = respond(request, text, false);
            if let (Some(0), Ok((folders, cwd))) = (exit_code, new_folders) {
                report_created_folders(&mut outcome, &cwd, folders);
            }
            outcome
        }
    }
}

/// For a direct `mkdir`, the first part of each folder path that is not there
/// yet, written the way the command wrote it. The Hub lets the bot delete what
/// it made itself, and `mkdir -p` also succeeds for a folder that was there.
fn missing_mkdir_folders(program: &Path, args: &[String], cwd: &Path) -> Vec<String> {
    if program.file_stem().is_none_or(|name| name != "mkdir") {
        return Vec::new();
    }
    let mut folders = Vec::new();
    let mut only_paths = false;
    for arg in args.iter().take(100) {
        if !only_paths && arg.starts_with('-') {
            only_paths = arg == "--";
            continue;
        }
        let ends = arg
            .char_indices()
            .filter(|(at, letter)| *letter == '/' && *at > 0)
            .map(|(at, _)| at)
            .chain([arg.len()]);
        for end in ends {
            let part = &arg[..end];
            match std::fs::symlink_metadata(cwd.join(part)) {
                Ok(_) => continue,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    folders.push(part.to_string());
                }
                Err(_) => {}
            }
            break;
        }
    }
    folders
}

fn report_created_folders(outcome: &mut ExecutionOutcome, cwd: &Path, folders: Vec<String>) {
    let created: Vec<Value> = folders
        .into_iter()
        .filter(|folder| {
            std::fs::symlink_metadata(cwd.join(folder)).is_ok_and(|found| found.is_dir())
        })
        .map(Value::String)
        .collect();
    let result = outcome
        .mcp
        .as_mut()
        .and_then(|response| response.result.as_mut())
        .and_then(Value::as_object_mut);
    if let (false, Some(result)) = (created.is_empty(), result) {
        result.insert("createdDirs".to_string(), Value::Array(created));
    }
}

fn required_string(request: &ExecutionRequest, key: &str) -> Result<String, String> {
    match request.arguments.as_ref().and_then(|args| args.get(key)) {
        Some(Value::String(value)) => Ok(value.clone()),
        Some(_) => Err(format!("argument '{key}' must be a string")),
        None => Err(format!("missing required argument '{key}'")),
    }
}

fn optional_cwd(request: &ExecutionRequest) -> Result<Option<String>, String> {
    match request.arguments.as_ref().and_then(|args| args.get("cwd")) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err("argument 'cwd' must be a string".to_string()),
    }
}

fn optional_bool(request: &ExecutionRequest, key: &str) -> Result<Option<bool>, String> {
    match request.arguments.as_ref().and_then(|args| args.get(key)) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(format!("argument '{key}' must be true or false")),
    }
}

fn string_array(request: &ExecutionRequest, key: &str) -> Result<Vec<String>, String> {
    match request.arguments.as_ref().and_then(|args| args.get(key)) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => {
            let mut values = Vec::with_capacity(items.len());
            for item in items {
                match item {
                    Value::String(value) => values.push(value.clone()),
                    _ => return Err(format!("argument '{key}' must be an array of strings")),
                }
            }
            Ok(values)
        }
        Some(_) => Err(format!("argument '{key}' must be an array of strings")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::executor::ExecutionRequest;
    use crate::executors::test_request;
    use serde_json::json;
    use std::time::Instant;

    #[cfg(unix)]
    #[tokio::test]
    async fn timeout_min_execution_kills_grandchild_tree() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        let pid_file = dir.path().join("grandchild.pid");
        let script = dir.path().join("slow-command");
        std::fs::write(
            &script,
            format!(
                "#!/bin/sh\nsleep 60 &\necho $! > '{}'\nwait\n",
                pid_file.display()
            ),
        )
        .expect("write script");
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        let mut path_dirs = vec![dir.path().join("bin")];
        path_dirs.extend(std::env::split_paths(
            &std::env::var_os("PATH").unwrap_or_default(),
        ));
        let resolver =
            ProgramResolver::explicit(std::env::join_paths(path_dirs).expect("join test PATH"));
        let request: ExecutionRequest =
            test_request("run_exec", json!({"cmd": "slow", "args": [], "cwd": "~/"}));
        let timeout = Duration::from_secs(5);
        let started = Instant::now();
        let outcome = run_exec_with_timeout(
            &request,
            "slow",
            script,
            Vec::new(),
            dir.path().to_path_buf(),
            resolver.path_env(),
            timeout,
            1,
        )
        .await;
        assert!(started.elapsed() < Duration::from_secs(15));
        assert!(
            matches!(outcome.status, tinybots_protocol::ResultStatus::Timeout),
            "unexpected outcome: {outcome:?}"
        );
        let raw = std::fs::read_to_string(&pid_file).expect("pid file");
        let pid: i32 = raw.trim().parse().expect("pid");
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut alive = true;
        while Instant::now() < deadline {
            let rc = unsafe { libc::kill(pid, 0) };
            if rc != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
                alive = false;
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!alive, "grandchild survived command timeout");
    }
}
