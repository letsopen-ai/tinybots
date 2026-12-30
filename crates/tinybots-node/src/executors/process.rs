//! Direct child-process execution with bounded output capture and whole-tree
//! termination on timeout, cancel, disconnect and future drop.
//!
//! Unix children run in their own session/process group (`setsid`), so
//! `kill(-pgid, SIGKILL)` reaches grandchildren. On macOS they are started with
//! `posix_spawn` and Darwin's `POSIX_SPAWN_SETSID`, never a fork from the
//! multi-threaded app. Windows children are assigned to a Job Object with
//! `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. The killing guard lives in the future
//! itself, so dropping or aborting the future cleans up without waiting for
//! another poll.

use std::ffi::OsString;
use std::io;
use std::path::PathBuf;
#[cfg(not(target_os = "macos"))]
use std::process::Stdio;
use std::time::Duration;

#[cfg(target_os = "macos")]
use super::macos_spawn::{self, Child};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
#[cfg(not(target_os = "macos"))]
use tokio::process::{Child, Command};
use tokio::task::JoinHandle;

use crate::executor::CancelToken;

/// Per-stream output cap (v7 §6.5: truncate text to 64 KiB).
pub const DEFAULT_MAX_OUTPUT_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Default)]
pub struct Tail {
    /// The start of the output, set only when the middle was dropped.
    pub start: Option<String>,
    pub text: String,
    pub total_bytes: u64,
    pub truncated: bool,
}

impl Tail {
    /// Renders the kept output with a clear marker where bytes were dropped.
    pub fn rendered(&self) -> String {
        if let Some(start) = &self.start {
            let kept = (start.len() + self.text.len()) as u64;
            format!(
                "{start}\n[... {} bytes omitted in the middle ...]\n{}",
                self.total_bytes.saturating_sub(kept),
                self.text
            )
        } else if self.truncated {
            format!(
                "[truncated: showing last {} of {} bytes]\n{}",
                self.text.len(),
                self.total_bytes,
                self.text
            )
        } else {
            self.text.clone()
        }
    }
}

#[derive(Debug, Default)]
struct TailCapture {
    /// The first bytes, when the caller wants to keep the start as well.
    start: Vec<u8>,
    bytes: Vec<u8>,
    total_bytes: u64,
}

pub struct ProcessSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub path_env: OsString,
    pub stdin_data: Option<Vec<u8>>,
    pub timeout: Duration,
    pub max_output: usize,
    /// How much of `max_output` is for the start of the output. With 0 only the
    /// end is kept.
    pub keep_start: usize,
}

/// A process a command left running, which ended together with the command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeftProcess {
    pub pid: u32,
    pub name: String,
}

#[derive(Debug)]
pub enum ProcessOutcome {
    Exited {
        exit_code: Option<i32>,
        stdout: Tail,
        stderr: Tail,
        /// What was still running after the program ended, and was stopped.
        stopped: Vec<LeftProcess>,
    },
    TimedOut,
    Cancelled,
}

#[derive(Debug)]
pub enum ProcessError {
    Spawn { source: io::Error },
}

/// Runs one program directly (never through a shell), capturing up to
/// `max_output` bytes of stdout and of stderr.
pub async fn run_process(
    spec: ProcessSpec,
    cancel: &CancelToken,
) -> Result<ProcessOutcome, ProcessError> {
    let child = spawn_child(&spec).map_err(|source| ProcessError::Spawn { source })?;
    let mut guard = ProcessGuard::new(child).map_err(|source| ProcessError::Spawn { source })?;

    let cap = spec.max_output.max(1);
    let keep_start = spec.keep_start.min(cap - 1);
    let stdin_pipe = guard.child_mut().stdin.take();
    let stdout_pipe = guard.child_mut().stdout.take();
    let stderr_pipe = guard.child_mut().stderr.take();

    let stdout_task = tokio::spawn(read_output(stdout_pipe, cap, keep_start));
    let stderr_task = tokio::spawn(read_output(stderr_pipe, cap, keep_start));
    let stdin_task = match (stdin_pipe, spec.stdin_data) {
        (Some(mut pipe), Some(data)) => Some(tokio::spawn(async move {
            let _ = pipe.write_all(&data).await;
            let _ = pipe.shutdown().await;
        })),
        _ => None,
    };

    enum WaitResult {
        Exited(io::Result<std::process::ExitStatus>),
        TimedOut,
        Cancelled,
    }

    let sleep = tokio::time::sleep(spec.timeout);
    tokio::pin!(sleep);

    let wait_result = tokio::select! {
        status = guard.child_mut().wait() => WaitResult::Exited(status),
        _ = &mut sleep => WaitResult::TimedOut,
        _ = cancel.cancelled() => WaitResult::Cancelled,
    };

    let mut stopped = Vec::new();
    match &wait_result {
        WaitResult::Exited(_) => {
            // Even after a normal exit, make sure no background descendant
            // outlives the call. The caller says which ones were stopped.
            stopped = guard.tree.running();
            guard.kill_tree();
        }
        WaitResult::TimedOut | WaitResult::Cancelled => {
            guard.kill_tree();
            let _ = tokio::time::timeout(Duration::from_secs(2), guard.child_mut().wait()).await;
            guard.kill_tree();
        }
    }

    if let Some(mut stdin_task) = stdin_task {
        stdin_task.abort();
        let _ = (&mut stdin_task).await;
    }

    let stdout = finalize_tail(stdout_task, cap, keep_start).await;
    let stderr = finalize_tail(stderr_task, cap, keep_start).await;

    Ok(match wait_result {
        WaitResult::Exited(Ok(status)) => ProcessOutcome::Exited {
            exit_code: status.code(),
            stdout,
            stderr,
            stopped,
        },
        WaitResult::Exited(Err(_)) => ProcessOutcome::Exited {
            exit_code: None,
            stdout,
            stderr,
            stopped,
        },
        WaitResult::TimedOut => ProcessOutcome::TimedOut,
        WaitResult::Cancelled => ProcessOutcome::Cancelled,
    })
}

#[cfg(target_os = "macos")]
pub(super) fn spawn_child(spec: &ProcessSpec) -> io::Result<Child> {
    let spawned = macos_spawn::spawn_setsid(
        spec.program.as_os_str(),
        &spec.args,
        Some(&spec.cwd),
        Some(&spec.path_env),
        if spec.stdin_data.is_some() {
            macos_spawn::ChildStdio::Piped
        } else {
            macos_spawn::ChildStdio::Null
        },
        macos_spawn::ChildStdio::Piped,
        macos_spawn::ChildStdio::Piped,
    )?;
    Child::from_spawned(spawned)
}

#[cfg(not(target_os = "macos"))]
pub(super) fn spawn_child(spec: &ProcessSpec) -> io::Result<Child> {
    let mut command = Command::new(&spec.program);
    crate::configure_background_tokio_command(&mut command);
    command
        .args(&spec.args)
        .current_dir(&spec.cwd)
        .stdin(if spec.stdin_data.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("PATH", &spec.path_env)
        .kill_on_drop(false);

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: `setsid` is async-signal-safe and only mutates the child.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }

    command.spawn()
}

/// Converts a byte slice into a UTF-8-safe tail no longer than `cap` bytes,
/// dropping leading bytes when needed. Used for agent final-message files too.
pub fn tail_from_bytes(bytes: &[u8], cap: usize) -> Tail {
    let cap = cap.max(1);
    let total = bytes.len() as u64;
    let truncated = bytes.len() > cap;
    let slice = if truncated {
        &bytes[bytes.len() - cap..]
    } else {
        bytes
    };
    let mut capture = TailCapture {
        start: Vec::new(),
        bytes: slice.to_vec(),
        total_bytes: total,
    };
    capture_to_tail(&mut capture, cap, 0)
}

/// The start and the end of `bytes`, with a marker where the middle was dropped.
pub(super) fn cut_middle(bytes: &[u8], cap: usize, keep_start: usize) -> String {
    if bytes.len() <= cap {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    let mut capture = TailCapture {
        start: bytes[..keep_start].to_vec(),
        bytes: bytes[bytes.len() - (cap - keep_start)..].to_vec(),
        total_bytes: bytes.len() as u64,
    };
    capture_to_tail(&mut capture, cap, keep_start).rendered()
}

async fn finalize_tail(mut handle: JoinHandle<TailCapture>, cap: usize, keep_start: usize) -> Tail {
    let mut capture = match tokio::time::timeout(Duration::from_secs(2), &mut handle).await {
        Ok(Ok(capture)) => capture,
        Ok(Err(_)) => TailCapture::default(),
        Err(_) => {
            handle.abort();
            TailCapture::default()
        }
    };
    capture_to_tail(&mut capture, cap, keep_start)
}

fn capture_to_tail(capture: &mut TailCapture, cap: usize, keep_start: usize) -> Tail {
    let mut start = None;
    let mut cap = cap;
    if !capture.start.is_empty() {
        if capture.total_bytes <= cap as u64 {
            let end = std::mem::take(&mut capture.bytes);
            capture.bytes = std::mem::take(&mut capture.start);
            capture.bytes.extend(end);
        } else {
            // Never leave half of a character at the cut.
            let bytes = &capture.start;
            let cut = match std::str::from_utf8(bytes) {
                Err(err) if err.error_len().is_none() => err.valid_up_to(),
                _ => bytes.len(),
            };
            start = Some(String::from_utf8_lossy(&bytes[..cut]).into_owned());
            cap -= keep_start;
        }
    }
    if capture.bytes.len() > cap {
        let excess = capture.bytes.len() - cap;
        capture.bytes.drain(..excess);
    }
    let dropped_tail = capture.total_bytes > capture.bytes.len() as u64;
    let mut text = String::from_utf8_lossy(&capture.bytes).into_owned();

    // A tail cut in the middle of a multi-byte UTF-8 sequence starts with
    // replacement characters; drop one if our cut caused it.
    if dropped_tail
        && !capture.bytes.is_empty()
        && (capture.bytes[0] & 0xC0) == 0x80
        && let Some(rest) = text.strip_prefix('\u{FFFD}')
    {
        text = rest.to_string();
    }

    if text.len() > cap {
        let mut start = text.len() - cap;
        while start < text.len() && !text.is_char_boundary(start) {
            start += 1;
        }
        text.drain(..start);
    }

    Tail {
        start,
        text,
        total_bytes: capture.total_bytes,
        truncated: dropped_tail,
    }
}

async fn read_output<R>(reader: Option<R>, cap: usize, keep_start: usize) -> TailCapture
where
    R: AsyncRead + Unpin,
{
    let Some(mut reader) = reader else {
        return TailCapture::default();
    };
    let mut capture = TailCapture {
        start: Vec::new(),
        bytes: Vec::with_capacity(cap.min(8192)),
        total_bytes: 0,
    };
    let mut buf = [0u8; 8192];
    let soft_limit = cap.saturating_mul(2).max(cap.saturating_add(8192));
    loop {
        match reader.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => {
                capture.total_bytes = capture.total_bytes.saturating_add(n as u64);
                let first = n.min(keep_start - capture.start.len());
                capture.start.extend_from_slice(&buf[..first]);
                capture.bytes.extend_from_slice(&buf[first..n]);
                if capture.bytes.len() > soft_limit {
                    let excess = capture.bytes.len() - cap;
                    capture.bytes.drain(..excess);
                }
            }
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    capture
}

struct ProcessGuard {
    child: Option<Child>,
    tree: ProcessTree,
}

impl ProcessGuard {
    fn new(mut child: Child) -> io::Result<Self> {
        match ProcessTree::attach(&child) {
            Ok(tree) => Ok(Self {
                child: Some(child),
                tree,
            }),
            Err(err) => {
                let _ = child.start_kill();
                Err(err)
            }
        }
    }

    fn child_mut(&mut self) -> &mut Child {
        self.child.as_mut().expect("child is present until drop")
    }

    fn kill_tree(&mut self) {
        self.tree.kill();
    }
}

impl Drop for ProcessGuard {
    fn drop(&mut self) {
        self.tree.kill();
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
        }
    }
}

#[cfg(unix)]
pub(super) struct ProcessTree {
    pgid: Option<u32>,
}

#[cfg(unix)]
impl ProcessTree {
    pub(super) fn attach(child: &Child) -> io::Result<Self> {
        Ok(Self { pgid: child.id() })
    }

    /// The live processes of the group.
    pub(super) fn running(&self) -> Vec<LeftProcess> {
        match self.pgid {
            Some(pgid) if pgid > 0 => group_processes(pgid),
            _ => Vec::new(),
        }
    }

    pub(super) fn kill(&mut self) {
        if let Some(pgid) = self.pgid.take()
            && pgid > 0
        {
            let pid = pgid as libc::pid_t;
            // SAFETY: signals are sent only to the process group created for
            // this child. The group kill already covers the child itself.
            unsafe {
                let _ = libc::kill(-pid, libc::SIGKILL);
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn group_processes(pgid: u32) -> Vec<LeftProcess> {
    use std::mem::{size_of, size_of_val, zeroed};
    /// `PROC_PGRP_ONLY` in `sys/proc_info.h`.
    const PROC_PGRP_ONLY: u32 = 2;
    const ZOMBIE: u32 = 5;

    let mut pids = [0 as libc::pid_t; 1024];
    // SAFETY: the buffer and its size in bytes belong together.
    let bytes = unsafe {
        libc::proc_listpids(
            PROC_PGRP_ONLY,
            pgid,
            pids.as_mut_ptr().cast(),
            size_of_val(&pids) as libc::c_int,
        )
    };
    let count = usize::try_from(bytes).unwrap_or(0) / size_of::<libc::pid_t>();
    pids[..count.min(pids.len())]
        .iter()
        .filter(|pid| **pid > 0)
        .filter_map(|pid| {
            let size = size_of::<libc::proc_bsdinfo>() as libc::c_int;
            // SAFETY: a plain C struct that proc_pidinfo fills, with its size.
            let (read, info) = unsafe {
                let mut info: libc::proc_bsdinfo = zeroed();
                let read = libc::proc_pidinfo(
                    *pid,
                    libc::PROC_PIDTBSDINFO,
                    0,
                    (&raw mut info).cast(),
                    size,
                );
                (read, info)
            };
            if read != size || info.pbi_status == ZOMBIE {
                return None;
            }
            let name: Vec<u8> = info
                .pbi_comm
                .iter()
                .map(|byte| *byte as u8)
                .take_while(|byte| *byte != 0)
                .collect();
            Some(LeftProcess {
                pid: *pid as u32,
                name: String::from_utf8_lossy(&name).into_owned(),
            })
        })
        .collect()
}

#[cfg(all(unix, not(target_os = "macos")))]
fn group_processes(pgid: u32) -> Vec<LeftProcess> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let pid: u32 = entry.file_name().to_str()?.parse().ok()?;
            let stat = std::fs::read_to_string(entry.path().join("stat")).ok()?;
            // `pid (name) state ppid pgrp ...`; the name may hold any character.
            let (before, after) = stat.rsplit_once(')')?;
            let mut fields = after.split_whitespace();
            let state = fields.next()?;
            let group: u32 = fields.nth(1)?.parse().ok()?;
            if group != pgid || matches!(state, "Z" | "X") {
                return None;
            }
            Some(LeftProcess {
                pid,
                name: before.split_once('(')?.1.to_string(),
            })
        })
        .collect()
}

#[cfg(windows)]
fn process_name(pid: u32) -> String {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
    };

    let mut buffer = [0u16; 1024];
    let mut length = buffer.len() as u32;
    // SAFETY: the handle is checked and closed; the buffer length is passed.
    let ok = unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return "process".to_string();
        }
        let ok = QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut length);
        CloseHandle(handle);
        ok
    };
    if ok == 0 {
        return "process".to_string();
    }
    let path = String::from_utf16_lossy(&buffer[..length as usize]);
    path.rsplit('\\').next().unwrap_or("process").to_string()
}

#[cfg(windows)]
pub(super) struct ProcessTree {
    job: Option<isize>,
}

#[cfg(windows)]
impl ProcessTree {
    pub(super) fn attach(child: &Child) -> io::Result<Self> {
        use core::ffi::c_void;
        use std::mem::size_of;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject,
        };

        let process_handle = child
            .raw_handle()
            .ok_or_else(|| io::Error::other("child has no raw process handle"))?;

        // SAFETY: Win32 calls use null attributes/name and a valid child handle.
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Err(io::Error::last_os_error());
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const c_void,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                let err = io::Error::last_os_error();
                CloseHandle(job);
                return Err(err);
            }
            if AssignProcessToJobObject(job, process_handle) == 0 {
                let err = io::Error::last_os_error();
                CloseHandle(job);
                return Err(err);
            }
            Ok(Self {
                job: Some(job as isize),
            })
        }
    }

    /// The live processes of the job, without the console host Windows adds.
    pub(super) fn running(&self) -> Vec<LeftProcess> {
        use core::ffi::c_void;
        use std::mem::size_of;
        use windows_sys::Win32::System::JobObjects::{
            JOBOBJECT_BASIC_PROCESS_ID_LIST, JobObjectBasicProcessIdList, QueryInformationJobObject,
        };

        let Some(job) = self.job else {
            return Vec::new();
        };
        // The struct ends in an array, so give it room for many process ids.
        let mut buffer = [0usize; 1024];
        // SAFETY: the buffer is aligned for the struct and its size is passed.
        let ids = unsafe {
            let ok = QueryInformationJobObject(
                job as *mut c_void,
                JobObjectBasicProcessIdList,
                buffer.as_mut_ptr().cast(),
                size_of::<[usize; 1024]>() as u32,
                std::ptr::null_mut(),
            );
            if ok == 0 {
                return Vec::new();
            }
            let list = buffer.as_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
            let count = (*list).NumberOfProcessIdsInList as usize;
            let first = std::ptr::addr_of!((*list).ProcessIdList).cast::<usize>();
            let room =
                buffer.len() - (first as usize - buffer.as_ptr() as usize) / size_of::<usize>();
            std::slice::from_raw_parts(first, count.min(room)).to_vec()
        };
        ids.into_iter()
            .map(|id| LeftProcess {
                pid: id as u32,
                name: process_name(id as u32),
            })
            .filter(|process| !process.name.eq_ignore_ascii_case("conhost.exe"))
            .collect()
    }

    pub(super) fn kill(&mut self) {
        use core::ffi::c_void;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;

        if let Some(job) = self.job.take() {
            let handle = job as *mut c_void;
            // SAFETY: `handle` is a live Job Object owned by this guard.
            unsafe {
                let _ = TerminateJobObject(handle, 1);
                let _ = CloseHandle(handle);
            }
        }
    }
}

#[cfg(all(not(unix), not(windows)))]
pub(super) struct ProcessTree;

#[cfg(all(not(unix), not(windows)))]
impl ProcessTree {
    pub(super) fn attach(_child: &Child) -> io::Result<Self> {
        Ok(Self)
    }

    pub(super) fn running(&self) -> Vec<LeftProcess> {
        Vec::new()
    }

    pub(super) fn kill(&mut self) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn grandchild_script(dir: &std::path::Path, pid_file: &std::path::Path) -> PathBuf {
        let script = dir.join("spawn-grandchild.sh");
        let body = format!(
            "#!/bin/sh\nsleep 60 &\necho $! > '{}'\nwait\n",
            pid_file.display()
        );
        std::fs::write(&script, body).expect("write script");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755))
                .expect("chmod script");
        }
        script
    }

    #[cfg(unix)]
    fn pid_alive(pid: i32) -> bool {
        // SAFETY: signal 0 only probes existence.
        let rc = unsafe { libc::kill(pid, 0) };
        if rc == 0 {
            return true;
        }
        io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }

    #[cfg(unix)]
    async fn wait_for_file(path: &std::path::Path) -> i32 {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Ok(raw) = std::fs::read_to_string(path)
                && let Ok(pid) = raw.trim().parse::<i32>()
            {
                return pid;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("pid file was not written");
    }

    #[cfg(unix)]
    fn wait_dead(pid: i32) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if !pid_alive(pid) {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("process {pid} is still alive");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn timeout_kills_grandchild_process_tree() {
        let dir = tempfile::tempdir().expect("tempdir");
        let pid_file = dir.path().join("grandchild.pid");
        let script = grandchild_script(dir.path(), &pid_file);
        let spec = ProcessSpec {
            program: script,
            args: Vec::new(),
            cwd: dir.path().to_path_buf(),
            path_env: std::env::var_os("PATH").unwrap_or_default(),
            stdin_data: None,
            timeout: Duration::from_secs(5),
            max_output: 4096,
            keep_start: 0,
        };
        let cancel = CancelToken::new();
        let started = Instant::now();
        let outcome = run_process(spec, &cancel).await.expect("spawn");
        assert!(matches!(outcome, ProcessOutcome::TimedOut));
        assert!(started.elapsed() < Duration::from_secs(15));
        let pid = wait_for_file(&pid_file).await;
        wait_dead(pid);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancel_and_abort_kill_grandchild_process_tree() {
        for abort in [false, true] {
            let dir = tempfile::tempdir().expect("tempdir");
            let pid_file = dir.path().join("grandchild.pid");
            let script = grandchild_script(dir.path(), &pid_file);
            let spec = ProcessSpec {
                program: script,
                args: Vec::new(),
                cwd: dir.path().to_path_buf(),
                path_env: std::env::var_os("PATH").unwrap_or_default(),
                stdin_data: None,
                timeout: Duration::from_secs(30),
                max_output: 4096,
                keep_start: 0,
            };
            let cancel = CancelToken::new();
            if abort {
                let handle = tokio::spawn(async move {
                    let _ = run_process(spec, &CancelToken::new()).await;
                });
                let pid = wait_for_file(&pid_file).await;
                handle.abort();
                let _ = handle.await;
                wait_dead(pid);
            } else {
                let cancel_for_task = cancel.clone();
                let handle = tokio::spawn(async move {
                    let _ = run_process(spec, &cancel_for_task).await;
                });
                let pid = wait_for_file(&pid_file).await;
                cancel.cancel();
                let _ = handle.await;
                wait_dead(pid);
            }
        }
    }
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn process_spawn_does_not_fork_on_macos() {
        crate::executors::fork_probe::run_probe("atfork_probe_process", "process");
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn atfork_probe_process() {
        let Some(case) = crate::executors::fork_probe::probe_case("TINYBOTS_FORK_PROBE") else {
            return;
        };
        assert_eq!(case, "process");
        let dir = tempfile::tempdir().expect("tempdir");
        let marker = dir.path().join("fork-marker");
        let marker_file = std::fs::File::create(&marker).expect("create marker");
        crate::executors::fork_probe::register(&marker_file);

        let cwd = dir.path().join("work");
        std::fs::create_dir_all(&cwd).expect("create cwd");
        let script = dir.path().join("probe.sh");
        std::fs::write(
            &script,
            "#!/bin/sh\n\
             printf 'PROGRAM_OK\\n'\n\
             printf 'CWD=%s\\n' \"$PWD\"\n\
             printf 'PATH=%s\\n' \"$PATH\"\n\
             printf 'ARG=%s\\n' \"$1\"\n\
             IFS= read -r line\n\
             printf 'STDIN=%s\\n' \"$line\"\n",
        )
        .expect("write probe script");
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755))
                .expect("chmod probe script");
        }
        let expected_cwd = std::fs::canonicalize(&cwd).expect("canonical cwd");
        let path_env = OsString::from("/tinybots/custom/path:/usr/bin:/bin");
        let spec = ProcessSpec {
            program: script,
            args: vec!["probe-arg".to_string()],
            cwd: cwd.clone(),
            path_env: path_env.clone(),
            stdin_data: Some(b"probe-stdin\n".to_vec()),
            timeout: Duration::from_secs(5),
            max_output: 4096,
            keep_start: 0,
        };
        let outcome = run_process(spec, &CancelToken::new()).await.expect("spawn");
        match outcome {
            ProcessOutcome::Exited {
                exit_code,
                stdout,
                stderr,
                ..
            } => {
                assert_eq!(exit_code, Some(0), "stderr: {}", stderr.text);
                assert!(stdout.text.contains("PROGRAM_OK"), "{}", stdout.text);
                assert!(
                    stdout
                        .text
                        .contains(&format!("CWD={}", expected_cwd.display())),
                    "{}",
                    stdout.text
                );
                assert!(
                    stdout
                        .text
                        .contains(&format!("PATH={}", path_env.to_string_lossy())),
                    "{}",
                    stdout.text
                );
                assert!(stdout.text.contains("ARG=probe-arg"), "{}", stdout.text);
                assert!(stdout.text.contains("STDIN=probe-stdin"), "{}", stdout.text);
            }
            other => panic!("unexpected outcome: {other:?}"),
        }
        drop(marker_file);
        crate::executors::fork_probe::assert_no_fork(&marker).expect("read marker");
    }
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn process_spawn_runs_script_without_shebang_on_macos() {
        let dir = tempfile::tempdir().expect("tempdir");
        let script = dir.path().join("no-shebang.sh");
        std::fs::write(&script, "printf 'NO_SHEBANG_OK\\n'\n").expect("write script");
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755))
                .expect("chmod script");
        }
        let spec = ProcessSpec {
            program: script,
            args: Vec::new(),
            cwd: dir.path().to_path_buf(),
            path_env: OsString::from("/usr/bin:/bin"),
            stdin_data: None,
            timeout: Duration::from_secs(5),
            max_output: 4096,
            keep_start: 0,
        };
        let outcome = run_process(spec, &CancelToken::new()).await.expect("spawn");
        match outcome {
            ProcessOutcome::Exited {
                exit_code,
                stdout,
                stderr,
                ..
            } => {
                assert_eq!(exit_code, Some(0), "stderr: {}", stderr.text);
                assert!(stdout.text.contains("NO_SHEBANG_OK"), "{}", stdout.text);
            }
            other => panic!("unexpected outcome: {other:?}"),
        }
    }
}
