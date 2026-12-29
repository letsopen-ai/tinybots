//! Commands the bot asked to keep running (`run_exec` with `background: true`).
//!
//! They live outside a tool call: a lost connection or the end of the chat does
//! not stop them. They end on their own, when the bot stops them by process ID,
//! or when the user presses Stop or quits. Their output goes through this app
//! into a log file, so none of them can fill the disk.

use std::collections::{BTreeMap, VecDeque};
use std::io::{self, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::Serialize;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::oneshot;

use crate::agent_usage::now_unix_ms;
use crate::executor::CancelToken;

use super::process::{ProcessSpec, ProcessTree, spawn_child};

/// A command that ends this soon is answered with its output, not as running.
const EARLY_END: Duration = Duration::from_secs(1);
/// How often to look whether what a command started is still running.
const TREE_POLL: Duration = Duration::from_secs(1);
/// A log over this size keeps only its newest part.
const MAX_LOG_BYTES: u64 = 16 * 1024 * 1024;
const KEPT_LOG_BYTES: u64 = 1024 * 1024;
/// Logs of ended commands that stay readable.
const KEPT_ENDED_LOGS: usize = 20;

/// One running background command, as the window lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BackgroundCommand {
    pub pid: u32,
    pub bot: String,
    /// Only the program: arguments may hold something private.
    pub program: String,
    pub folder: String,
    pub started_ms: u64,
}

pub(super) enum Started {
    Running {
        pid: u32,
        log: PathBuf,
    },
    Ended {
        exit_code: Option<i32>,
        log: PathBuf,
    },
    Cancelled,
}

#[derive(Default)]
pub(super) struct BackgroundCommands {
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    paused: bool,
    last_id: u64,
    running: BTreeMap<u64, Running>,
    ended_logs: VecDeque<PathBuf>,
    folder: Option<PathBuf>,
}

struct Running {
    command: BackgroundCommand,
    tree: Arc<Mutex<ProcessTree>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Ends the processes when the task that looks after them is dropped.
struct KillOnDrop(Arc<Mutex<ProcessTree>>);

impl Drop for KillOnDrop {
    fn drop(&mut self) {
        lock(&self.0).kill();
    }
}

impl BackgroundCommands {
    pub(super) fn list(&self) -> Vec<BackgroundCommand> {
        lock(&self.state)
            .running
            .values()
            .map(|running| running.command.clone())
            .collect()
    }

    /// Stops every background command at once.
    pub(super) fn stop_all(&self) {
        let running = std::mem::take(&mut lock(&self.state).running);
        for command in running.values() {
            lock(&command.tree).kill();
        }
    }

    /// While paused, a call that was already on its way starts nothing either.
    pub(super) fn set_paused(&self, paused: bool) {
        lock(&self.state).paused = paused;
        if paused {
            self.stop_all();
        }
    }

    pub(super) fn remove_logs(&self) {
        if let Some(folder) = lock(&self.state).folder.take() {
            let _ = std::fs::remove_dir_all(folder);
        }
    }

    pub(super) async fn start(
        self: &Arc<Self>,
        spec: ProcessSpec,
        bot: String,
        cancel: &CancelToken,
    ) -> io::Result<Started> {
        let (id, log) = self.new_log()?;
        let file = tokio::fs::File::options()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&log)
            .await?;
        let mut child = spawn_child(&spec)?;
        let pid = child.id().unwrap_or_default();
        let tree = match ProcessTree::attach(&child) {
            Ok(tree) => Arc::new(Mutex::new(tree)),
            Err(err) => {
                let _ = child.start_kill();
                return Err(err);
            }
        };
        let kill = KillOnDrop(Arc::clone(&tree));
        {
            let mut state = lock(&self.state);
            if state.paused || cancel.is_cancelled() {
                return Ok(Started::Cancelled);
            }
            state.running.insert(
                id,
                Running {
                    command: BackgroundCommand {
                        pid,
                        bot,
                        program: spec
                            .program
                            .file_stem()
                            .map(|name| name.to_string_lossy().into_owned())
                            .unwrap_or_default(),
                        folder: spec.cwd.to_string_lossy().into_owned(),
                        started_ms: now_unix_ms(),
                    },
                    tree: Arc::clone(&tree),
                },
            );
        }

        let (ended_tx, ended_rx) = oneshot::channel();
        let commands = Arc::clone(self);
        let task_log = log.clone();
        tokio::spawn(async move {
            let writer = tokio::spawn(write_log(child.stdout.take(), child.stderr.take(), file));
            let exit_code = child.wait().await.ok().and_then(|status| status.code());
            // A script may end and leave its server running.
            while !lock(&tree).running().is_empty() {
                tokio::time::sleep(TREE_POLL).await;
            }
            drop(kill);
            // Something that left the group may hold the output open for ever.
            let abort = writer.abort_handle();
            if tokio::time::timeout(Duration::from_secs(2), writer)
                .await
                .is_err()
            {
                abort.abort();
            }
            commands.ended(id, task_log);
            let _ = ended_tx.send(exit_code);
        });

        tokio::select! {
            ended = ended_rx => match ended {
                Ok(exit_code) if !cancel.is_cancelled() => Ok(Started::Ended { exit_code, log }),
                _ => Ok(Started::Cancelled),
            },
            () = cancel.cancelled() => {
                // The bot never hears of this command, so it can not stay.
                self.stop(id);
                Ok(Started::Cancelled)
            }
            () = tokio::time::sleep(EARLY_END) => Ok(Started::Running { pid, log }),
        }
    }

    fn stop(&self, id: u64) {
        let running = lock(&self.state).running.remove(&id);
        if let Some(running) = running {
            lock(&running.tree).kill();
        }
    }

    fn new_log(&self) -> io::Result<(u64, PathBuf)> {
        let mut state = lock(&self.state);
        state.last_id += 1;
        let id = state.last_id;
        let folder = match state.folder.clone().filter(|folder| folder.is_dir()) {
            Some(folder) => folder,
            None => {
                let folder = std::env::temp_dir().join(format!(
                    "tinybots-background-{}-{:016x}",
                    std::process::id(),
                    rand::random::<u64>()
                ));
                private_folder(&folder)?;
                state.folder = Some(folder.clone());
                folder
            }
        };
        Ok((id, folder.join(format!("command-{id}.log"))))
    }

    fn ended(&self, id: u64, log: PathBuf) {
        let mut state = lock(&self.state);
        state.running.remove(&id);
        state.ended_logs.push_back(log);
        while state.ended_logs.len() > KEPT_ENDED_LOGS {
            if let Some(old) = state.ended_logs.pop_front() {
                let _ = std::fs::remove_file(old);
            }
        }
    }
}

/// Fails when the folder exists, so nobody else can have prepared it.
fn private_folder(folder: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().mode(0o700).create(folder)
    }
    #[cfg(not(unix))]
    std::fs::create_dir(folder)
}

async fn next<R: AsyncRead + Unpin>(pipe: &mut Option<R>, buf: &mut [u8]) -> usize {
    match pipe {
        Some(reader) => reader.read(buf).await.unwrap_or(0),
        None => std::future::pending().await,
    }
}

async fn write_log<O, E>(mut stdout: Option<O>, mut stderr: Option<E>, mut file: tokio::fs::File)
where
    O: AsyncRead + Unpin,
    E: AsyncRead + Unpin,
{
    let mut out = [0u8; 8192];
    let mut err = [0u8; 8192];
    let mut size = 0u64;
    while stdout.is_some() || stderr.is_some() {
        let bytes = tokio::select! {
            read = next(&mut stdout, &mut out) => {
                if read == 0 {
                    stdout = None;
                }
                &out[..read]
            }
            read = next(&mut stderr, &mut err) => {
                if read == 0 {
                    stderr = None;
                }
                &err[..read]
            }
        };
        // A full disk must not block the command: its output is read all the same.
        if file.write_all(bytes).await.is_ok() && file.flush().await.is_ok() {
            size += bytes.len() as u64;
        }
        if size > MAX_LOG_BYTES {
            size = keep_newest(&mut file).await.unwrap_or(0);
        }
    }
}

async fn keep_newest(file: &mut tokio::fs::File) -> io::Result<u64> {
    let mut newest = b"[older output was removed]\n".to_vec();
    file.seek(SeekFrom::End(-(KEPT_LOG_BYTES as i64))).await?;
    file.read_to_end(&mut newest).await?;
    file.set_len(0).await?;
    file.seek(SeekFrom::Start(0)).await?;
    file.write_all(&newest).await?;
    file.flush().await?;
    Ok(newest.len() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_long_log_keeps_its_newest_part() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("a.log");
        let file = tokio::fs::File::options()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&path)
            .await
            .expect("create");
        let mut output = vec![b'a'; MAX_LOG_BYTES as usize];
        output.extend_from_slice(&[b'b'; 9000]);
        output.extend_from_slice(b"last line");
        write_log(Some(&output[..]), None::<&[u8]>, file).await;
        let log = std::fs::read(&path).expect("read");
        assert!(log.starts_with(b"[older output was removed]\n"));
        assert!(log.ends_with(b"last line"));
        assert!(log.len() < 2 * KEPT_LOG_BYTES as usize, "{}", log.len());
    }
}
