//! Managed Git worktree lifecycle (`~/.kingscode/worktrees/<repo>/<thread>`),
//! locking, branch-merge checks, checkpoint ref cleanup, and setup script execution.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{broadcast, watch};
use uuid::Uuid;

use crate::GitError;
use crate::checkpoint::delete_thread_checkpoint_refs;
use crate::runner::{CancelSignal, DEFAULT_GIT_READ_TIMEOUT, DEFAULT_GIT_WRITE_TIMEOUT, GitRunner};
use crate::workspace_fs::expand_tilde;

const MAX_TAIL_LINES: usize = 20;
const MAX_TAIL_LINE_CHARS: usize = 400;
const MAX_ERROR_CHARS: usize = 1000;
const MAX_DETAIL_CHARS: usize = 200;
pub const SETUP_CANCELLED_MESSAGE: &str = "Worktree setup cancelled";
/// Grace period finished setup snapshots remain readable for late-subscribing clients before removal.
pub const FINISHED_SNAPSHOT_RETENTION: Duration = Duration::from_secs(10 * 60);
/// Upper bound on stored setup snapshots; oldest finished entries are evicted past this cap.
const MAX_STORED_SETUP_SNAPSHOTS: usize = 128;

/// Shell that runs a worktree setup script on macOS and Linux: `zsh` on macOS, otherwise the
/// user's `$SHELL` when it is POSIX-compatible, else `bash`, else `sh`.
#[cfg(not(windows))]
fn unix_setup_shell() -> String {
    if cfg!(target_os = "macos") {
        return "/bin/zsh".to_string();
    }
    if let Ok(shell) = std::env::var("SHELL") {
        let name = Path::new(shell.trim())
            .file_name()
            .and_then(|n| n.to_str())
            .map(str::to_string);
        if let Some(name) = name
            && matches!(name.as_str(), "bash" | "zsh" | "sh" | "dash" | "ksh")
        {
            return shell.trim().to_string();
        }
    }
    if Path::new("/bin/bash").is_file() {
        "/bin/bash".to_string()
    } else {
        "/bin/sh".to_string()
    }
}

/// Builds the command that runs a setup script through the platform shell. Windows uses
/// `%COMSPEC%` (`cmd.exe`) because it understands `&&` chains, which Windows PowerShell 5.1
/// does not, and the script is passed verbatim so `cmd` sees its own quoting.
fn setup_script_command(script: &str) -> Command {
    #[cfg(windows)]
    {
        let comspec = match std::env::var("COMSPEC") {
            Ok(val) if !val.trim().is_empty() => val,
            _ => "cmd.exe".to_string(),
        };
        let mut cmd = Command::new(comspec);
        crate::runner::hide_console_window(&mut cmd);
        cmd.args(["/d", "/s", "/c"]);
        cmd.raw_arg(format!("\"{script}\""));
        cmd
    }
    #[cfg(not(windows))]
    {
        let mut cmd = Command::new(unix_setup_shell());
        cmd.arg("-lc").arg(script);
        cmd
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatedWorktree {
    pub path: String,
    pub branch: String,
    pub base_ref: String,
    /// Whether `branch` was made for this worktree rather than existing before it.
    pub created_branch: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeSetupStageState {
    pub id: &'static str,
    pub status: String,
    pub started_at_ms: Option<i64>,
    pub ended_at_ms: Option<i64>,
    pub percent: Option<u8>,
    pub detail: Option<String>,
    pub tail: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetupSnapshotUpdate {
    pub thread_id: String,
    pub phase: String,
    pub started_at_ms: i64,
    pub ended_at_ms: Option<i64>,
    pub branch: Option<String>,
    pub base_ref: Option<String>,
    pub worktree_path: Option<String>,
    pub setup_script_command: Option<String>,
    pub stages: Vec<WorktreeSetupStageState>,
    pub error: Option<String>,
    pub sequence: u64,
}

/// What [`create_worktree_with_progress`] is doing right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorktreeCreateProgress {
    FetchStarted,
    /// The remote base was not fetched, so the worktree starts from the local branch instead.
    FetchFellBack,
    FetchFinished,
    CheckoutStarted,
    CheckoutPercent(u8),
    /// Copying ignored files and dependencies from the main checkout.
    SeedStarted,
    CheckoutFinished,
}

pub type WorktreeProgressFn = Arc<dyn Fn(WorktreeCreateProgress) + Send + Sync>;

struct ActiveSetupHandle {
    pgid: Arc<Mutex<Option<i32>>>,
    cancelled: Arc<AtomicBool>,
    /// Stops the Git steps, which have no process group here.
    git_cancel: Option<watch::Sender<bool>>,
}

struct StoredSetupSnapshot {
    snapshot: SetupSnapshotUpdate,
    finished_at: Option<Instant>,
}

/// Manages per-thread worktree setup script execution and live stage broadcasts.
pub struct SetupScriptRunner {
    active: Mutex<HashMap<String, ActiveSetupHandle>>,
    snapshots: Mutex<HashMap<String, StoredSetupSnapshot>>,
    tx: broadcast::Sender<SetupSnapshotUpdate>,
    finished_retention: Duration,
    max_snapshots: usize,
}

impl Default for SetupScriptRunner {
    fn default() -> Self {
        Self::new()
    }
}

impl SetupScriptRunner {
    pub fn new() -> Self {
        Self::with_limits(FINISHED_SNAPSHOT_RETENTION, MAX_STORED_SETUP_SNAPSHOTS)
    }

    /// Creates a runner with custom finished-snapshot retention and capacity cap.
    pub fn with_limits(finished_retention: Duration, max_snapshots: usize) -> Self {
        let (tx, _) = broadcast::channel(128);
        Self {
            active: Mutex::new(HashMap::new()),
            snapshots: Mutex::new(HashMap::new()),
            tx,
            finished_retention,
            max_snapshots: max_snapshots.max(1),
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<SetupSnapshotUpdate> {
        self.tx.subscribe()
    }

    /// Returns the number of snapshots currently retained in memory.
    pub fn snapshot_count(&self) -> usize {
        self.snapshots.lock().len()
    }

    /// Removes finished snapshots older than the configured retention grace period at `now`.
    /// Returns the number of pruned snapshots.
    pub fn prune_finished_at(&self, now: Instant) -> usize {
        let mut guard = self.snapshots.lock();
        let before = guard.len();
        guard.retain(|_, stored| match stored.finished_at {
            Some(done_at) => now.saturating_duration_since(done_at) < self.finished_retention,
            None => true,
        });
        before.saturating_sub(guard.len())
    }

    fn prune_finished_entry_if_sequence(&self, thread_id: &str, expected_sequence: u64) {
        let mut guard = self.snapshots.lock();
        let should_remove = match guard.get(thread_id) {
            Some(stored) => {
                stored.finished_at.is_some() && stored.snapshot.sequence == expected_sequence
            }
            None => false,
        };
        if should_remove {
            guard.remove(thread_id);
        }
    }

    pub fn latest_snapshot(&self, thread_id: &str) -> Option<SetupSnapshotUpdate> {
        let now = Instant::now();
        let mut guard = self.snapshots.lock();
        let expired = match guard.get(thread_id) {
            Some(stored) => match stored.finished_at {
                Some(done_at) => now.saturating_duration_since(done_at) >= self.finished_retention,
                None => false,
            },
            None => return None,
        };
        if expired {
            guard.remove(thread_id);
            return None;
        }
        guard.get(thread_id).map(|stored| stored.snapshot.clone())
    }

    /// Returns `(thread_id, pgid)` for every currently running setup script process group.
    pub fn active_process_groups(&self) -> Vec<(String, u32)> {
        let guard = self.active.lock();
        let mut groups = Vec::with_capacity(guard.len());
        for (thread_id, handle) in guard.iter() {
            if let Some(pgid) = *handle.pgid.lock()
                && let Ok(pgid_u32) = u32::try_from(pgid)
                && pgid_u32 > 0
            {
                groups.push((thread_id.clone(), pgid_u32));
            }
        }
        groups
    }

    fn publish(&self, snap: SetupSnapshotUpdate) {
        self.publish_at(snap, Instant::now());
    }

    fn publish_at(&self, snap: SetupSnapshotUpdate, now: Instant) {
        let finished_at = if snap.ended_at_ms.is_some() {
            Some(now)
        } else {
            None
        };
        {
            let mut guard = self.snapshots.lock();
            guard.retain(|_, stored| match stored.finished_at {
                Some(done_at) => now.saturating_duration_since(done_at) < self.finished_retention,
                None => true,
            });
            guard.insert(
                snap.thread_id.clone(),
                StoredSetupSnapshot {
                    snapshot: snap.clone(),
                    finished_at,
                },
            );
            // Evict oldest finished snapshots if over capacity; never evict active runs.
            while guard.len() > self.max_snapshots {
                let oldest_finished = guard
                    .iter()
                    .filter_map(|(id, stored)| stored.finished_at.map(|done| (id.clone(), done)))
                    .min_by_key(|(_, done)| *done)
                    .map(|(id, _)| id);
                match oldest_finished {
                    Some(evict_id) => {
                        guard.remove(&evict_id);
                    }
                    None => break,
                }
            }
        }
        let _ = self.tx.send(snap);
    }

    /// Lets [`Self::cancel`] stop the Git steps of `thread_id` until [`Self::end_git_steps`].
    pub fn begin_git_steps(&self, thread_id: &str) -> CancelSignal {
        let (tx, rx) = watch::channel(false);
        self.active.lock().insert(
            thread_id.to_string(),
            ActiveSetupHandle {
                pgid: Arc::new(Mutex::new(None)),
                cancelled: Arc::new(AtomicBool::new(false)),
                git_cancel: Some(tx),
            },
        );
        rx
    }

    /// Ends what [`Self::begin_git_steps`] started. Returns whether it was cancelled, in which
    /// case the caller must undo those steps: whoever cancelled was told it worked.
    pub fn end_git_steps(&self, thread_id: &str) -> bool {
        match self.active.lock().remove(thread_id) {
            Some(handle) => handle.cancelled.load(Ordering::SeqCst),
            None => false,
        }
    }

    /// Cancels a setup in progress: stops its Git steps, or signals its setup script's process
    /// group (`SIGTERM` -> `SIGKILL`). Returns whether there was anything to cancel.
    pub async fn cancel(&self, thread_id: &str) -> bool {
        // Marked under the lock, so `end_git_steps` cannot miss a cancel reported as done.
        let pgid = {
            let guard = self.active.lock();
            let Some(handle) = guard.get(thread_id) else {
                return false;
            };
            handle.cancelled.store(true, Ordering::SeqCst);
            if let Some(git_cancel) = &handle.git_cancel {
                let _ = git_cancel.send(true);
            }
            Arc::clone(&handle.pgid)
        };
        let pgid_opt = *pgid.lock();
        #[cfg(unix)]
        if let Some(pgid_raw) = pgid_opt {
            let pgid = nix::unistd::Pid::from_raw(pgid_raw);
            let _ = nix::sys::signal::killpg(pgid, nix::sys::signal::Signal::SIGTERM);
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            let _ = nix::sys::signal::killpg(pgid, nix::sys::signal::Signal::SIGKILL);
        }
        // Windows has no process groups: `taskkill /T` ends the script and everything it started.
        #[cfg(windows)]
        if let Some(pid) = pgid_opt
            && let Ok(pid_u32) = u32::try_from(pid)
        {
            crate::runner::kill_windows_process_tree(pid_u32).await;
        }
        true
    }

    /// Stops all active setup script process groups during daemon shutdown.
    pub async fn shutdown_all(&self) {
        let thread_ids: Vec<String> = self.active.lock().keys().cloned().collect();
        for tid in thread_ids {
            let _ = self.cancel(&tid).await;
        }
    }

    /// Starts tracking setup for `thread_id` with the steps it will go through, all pending.
    /// Replaces an earlier finished setup of the same thread.
    pub fn begin_setup(
        &self,
        thread_id: &str,
        branch: Option<String>,
        base_ref: Option<String>,
        setup_script_command: Option<String>,
        stage_ids: &[&'static str],
    ) {
        let started_at_ms = now_epoch_ms();
        let previous = self
            .snapshots
            .lock()
            .get(thread_id)
            .map(|stored| stored.snapshot.sequence);
        self.publish(SetupSnapshotUpdate {
            thread_id: thread_id.to_string(),
            phase: "running".to_string(),
            started_at_ms,
            ended_at_ms: None,
            branch,
            base_ref,
            worktree_path: None,
            setup_script_command,
            stages: stage_ids.iter().map(|id| pending_stage(id)).collect(),
            error: None,
            // Clients keep the highest sequence they saw. Starting from the clock keeps a retry
            // ahead of the attempt before it even after that snapshot was pruned.
            sequence: match previous {
                Some(seq) => seq.saturating_add(1),
                None => 0,
            }
            .max(started_at_ms.unsigned_abs()),
        });
    }

    /// Whether `thread_id` has a setup that has not finished.
    pub fn is_setting_up(&self, thread_id: &str) -> bool {
        self.snapshots
            .lock()
            .get(thread_id)
            .is_some_and(|stored| stored.finished_at.is_none())
    }

    /// Applies `change` to a setup still in progress and publishes the result.
    pub fn update_setup(&self, thread_id: &str, change: impl FnOnce(&mut SetupSnapshotUpdate)) {
        let current = {
            let guard = self.snapshots.lock();
            match guard.get(thread_id) {
                Some(stored) if stored.finished_at.is_none() => stored.snapshot.clone(),
                _ => return,
            }
        };
        let mut next = current;
        change(&mut next);
        next.sequence = next.sequence.saturating_add(1);
        self.publish(next);
    }

    /// Marks a step as running, adding it when it was not announced up front.
    pub fn start_stage(&self, thread_id: &str, id: &'static str) {
        self.update_setup(thread_id, |snap| {
            if !snap.stages.iter().any(|stage| stage.id == id) {
                let at = snap
                    .stages
                    .iter()
                    .position(|stage| matches!(stage.id, "setup-script" | "agent"));
                let index = match at {
                    Some(index) => index,
                    None => snap.stages.len(),
                };
                snap.stages.insert(index, pending_stage(id));
            }
            if let Some(stage) = find_stage(snap, id) {
                stage.status = "running".to_string();
                stage.started_at_ms = Some(now_epoch_ms());
            }
        });
    }

    /// Updates how far along a running step is.
    pub fn set_stage_progress(
        &self,
        thread_id: &str,
        id: &'static str,
        percent: Option<u8>,
        detail: Option<String>,
    ) {
        self.update_setup(thread_id, |snap| {
            if let Some(stage) = find_stage(snap, id) {
                stage.percent = percent;
                stage.detail = detail;
            }
        });
    }

    /// Ends a step with `status` (`done`, `warning`, `skipped`, or `failed`).
    pub fn finish_stage(
        &self,
        thread_id: &str,
        id: &'static str,
        status: &str,
        detail: Option<String>,
    ) {
        self.update_setup(thread_id, |snap| {
            if let Some(stage) = find_stage(snap, id) {
                stage.status = status.to_string();
                stage.ended_at_ms = Some(now_epoch_ms());
                stage.percent = None;
                stage.detail = detail.map(|text| clamp_str(&text, MAX_DETAIL_CHARS));
            }
        });
    }

    /// Ends a setup successfully. Does nothing when `thread_id` has none in progress.
    pub fn complete_setup(&self, thread_id: &str) {
        self.update_setup(thread_id, |snap| {
            let now = now_epoch_ms();
            if let Some(stage) = find_stage(snap, "agent") {
                stage.status = "done".to_string();
                stage.started_at_ms = Some(now);
                stage.ended_at_ms = Some(now);
            }
            snap.phase = "done".to_string();
            snap.ended_at_ms = Some(now);
        });
    }

    /// Ends a setup that failed, marking the step it was on. Does nothing when `thread_id` has
    /// none in progress.
    pub fn fail_setup(&self, thread_id: &str, error: &str) {
        self.end_unfinished(thread_id, "failed", error);
    }

    /// Ends a setup the user cancelled. Does nothing when `thread_id` has none in progress.
    pub fn cancel_setup(&self, thread_id: &str) {
        self.end_unfinished(thread_id, "cancelled", SETUP_CANCELLED_MESSAGE);
    }

    fn end_unfinished(&self, thread_id: &str, phase: &str, error: &str) {
        self.update_setup(thread_id, |snap| {
            let now = now_epoch_ms();
            for stage in &mut snap.stages {
                if stage.status == "running" {
                    stage.status = "failed".to_string();
                    stage.ended_at_ms = Some(now);
                    stage.percent = None;
                    stage.detail = None;
                }
            }
            snap.phase = phase.to_string();
            snap.ended_at_ms = Some(now);
            snap.error = Some(clamp_str(error, MAX_ERROR_CHARS));
        });
    }

    /// Records `event` from [`create_worktree_with_progress`] on the setup of `thread_id`.
    pub fn record_create_progress(&self, thread_id: &str, event: WorktreeCreateProgress) {
        match event {
            WorktreeCreateProgress::FetchStarted => self.start_stage(thread_id, "fetch"),
            WorktreeCreateProgress::FetchFellBack => self.finish_stage(
                thread_id,
                "fetch",
                "warning",
                Some("Using the local branch".to_string()),
            ),
            WorktreeCreateProgress::FetchFinished => {
                self.finish_stage(thread_id, "fetch", "done", None);
            }
            WorktreeCreateProgress::CheckoutStarted => self.start_stage(thread_id, "checkout"),
            WorktreeCreateProgress::CheckoutPercent(percent) => {
                self.set_stage_progress(thread_id, "checkout", Some(percent), None);
            }
            WorktreeCreateProgress::SeedStarted => self.set_stage_progress(
                thread_id,
                "checkout",
                None,
                Some("Copying local files".to_string()),
            ),
            WorktreeCreateProgress::CheckoutFinished => {
                self.finish_stage(thread_id, "checkout", "done", None);
            }
        }
    }

    /// Launches a project's `setup_script` inside `worktree_path` in its own process group
    /// and returns a channel/task result via callback updates.
    #[allow(clippy::too_many_arguments)]
    pub fn spawn_setup_script(
        self: &Arc<Self>,
        thread_id: String,
        worktree_path: String,
        branch: Option<String>,
        base_ref: Option<String>,
        setup_script: String,
        env_map: BTreeMap<String, String>,
        on_finish: Arc<dyn Fn(Result<(), String>) + Send + Sync>,
    ) {
        let runner = Arc::clone(self);
        tokio::spawn(async move {
            if !runner.is_setting_up(&thread_id) {
                runner.begin_setup(
                    &thread_id,
                    branch,
                    base_ref,
                    Some(setup_script.clone()),
                    &["setup-script", "agent"],
                );
            }

            let pgid_holder = Arc::new(Mutex::new(None));
            let cancelled = Arc::new(AtomicBool::new(false));
            runner.active.lock().insert(
                thread_id.clone(),
                ActiveSetupHandle {
                    pgid: Arc::clone(&pgid_holder),
                    cancelled: Arc::clone(&cancelled),
                    git_cancel: None,
                },
            );
            runner.update_setup(&thread_id, |snap| {
                snap.worktree_path = Some(worktree_path.clone());
            });
            // Clients offer Cancel once this step runs, so the handle above must exist first.
            runner.start_stage(&thread_id, "setup-script");

            let mut cmd = setup_script_command(&setup_script);
            cmd.current_dir(&worktree_path);
            cmd.env_clear();
            for (k, v) in &env_map {
                cmd.env(k, v);
            }
            cmd.stdin(Stdio::null());
            cmd.stdout(Stdio::piped());
            cmd.stderr(Stdio::piped());
            #[cfg(unix)]
            cmd.process_group(0);

            let outcome: Result<(), String> = match cmd.spawn() {
                Err(err) => Err(format!("Failed to launch setup script: {err}")),
                Ok(mut child) => {
                    if let Some(pid) = child.id()
                        && let Ok(pgid) = i32::try_from(pid)
                    {
                        *pgid_holder.lock() = Some(pgid);
                    }
                    let stdout = child.stdout.take();
                    let stderr = child.stderr.take();
                    let (line_tx, mut line_rx) = tokio::sync::mpsc::channel::<String>(64);

                    if let Some(out) = stdout {
                        let tx_out = line_tx.clone();
                        tokio::spawn(async move {
                            let mut reader = BufReader::new(out).lines();
                            while let Ok(Some(line)) = reader.next_line().await {
                                if tx_out.send(line).await.is_err() {
                                    break;
                                }
                            }
                        });
                    }
                    if let Some(err) = stderr {
                        let tx_err = line_tx.clone();
                        tokio::spawn(async move {
                            let mut reader = BufReader::new(err).lines();
                            while let Ok(Some(line)) = reader.next_line().await {
                                if tx_err.send(line).await.is_err() {
                                    break;
                                }
                            }
                        });
                    }
                    drop(line_tx);

                    let mut tail = VecDeque::with_capacity(MAX_TAIL_LINES);
                    while let Some(line) = line_rx.recv().await {
                        if tail.len() >= MAX_TAIL_LINES {
                            let _ = tail.pop_front();
                        }
                        tail.push_back(clamp_str(&line, MAX_TAIL_LINE_CHARS));
                        runner.update_setup(&thread_id, |snap| {
                            if let Some(stage) = find_stage(snap, "setup-script") {
                                stage.tail = tail.iter().cloned().collect();
                            }
                        });
                    }

                    match child.wait().await {
                        Ok(status) if status.success() => Ok(()),
                        Ok(status) => {
                            let code = match status.code() {
                                Some(c) => c,
                                None => -1,
                            };
                            Err(format!("Setup script exited with status {code}"))
                        }
                        Err(err) => Err(format!("Failed waiting for setup script: {err}")),
                    }
                }
            };

            runner.active.lock().remove(&thread_id);
            let result = if cancelled.load(Ordering::SeqCst) {
                runner.cancel_setup(&thread_id);
                Err(SETUP_CANCELLED_MESSAGE.to_string())
            } else {
                match outcome {
                    Ok(()) => {
                        runner.finish_stage(&thread_id, "setup-script", "done", None);
                        runner.complete_setup(&thread_id);
                        Ok(())
                    }
                    Err(message) => {
                        runner.fail_setup(&thread_id, &message);
                        Err(clamp_str(&message, MAX_ERROR_CHARS))
                    }
                }
            };

            // Drop the finished snapshot after the grace period even if no new setup runs occur.
            if let Some(finished) = runner.latest_snapshot(&thread_id) {
                let weak_runner = Arc::downgrade(&runner);
                let retention = runner.finished_retention;
                tokio::spawn(async move {
                    tokio::time::sleep(retention).await;
                    if let Some(strong) = weak_runner.upgrade() {
                        strong.prune_finished_entry_if_sequence(&thread_id, finished.sequence);
                    }
                });
            }

            on_finish(result);
        });
    }
}

fn pending_stage(id: &'static str) -> WorktreeSetupStageState {
    WorktreeSetupStageState {
        id,
        status: "pending".to_string(),
        started_at_ms: None,
        ended_at_ms: None,
        percent: None,
        detail: None,
        tail: Vec::new(),
    }
}

fn find_stage<'a>(
    snap: &'a mut SetupSnapshotUpdate,
    id: &str,
) -> Option<&'a mut WorktreeSetupStageState> {
    snap.stages.iter_mut().find(|stage| stage.id == id)
}

fn clamp_str(input: &str, max_len: usize) -> String {
    if input.len() <= max_len {
        return input.to_string();
    }
    let mut end = max_len;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    match input.get(..end) {
        Some(slice) => slice.to_string(),
        None => String::new(),
    }
}

fn now_epoch_ms() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(dur) => match i64::try_from(dur.as_millis()) {
            Ok(ms) => ms,
            Err(_) => i64::MAX,
        },
        Err(_) => 0,
    }
}

pub fn default_worktrees_base_dir(configured: Option<&str>) -> PathBuf {
    if let Some(raw) = configured.map(str::trim).filter(|s| !s.is_empty()) {
        return expand_tilde(raw);
    }
    expand_tilde("~/.kingscode/worktrees")
}

fn repo_slug(repo_root: &Path) -> String {
    let dir_name = match repo_root.file_name().and_then(|n| n.to_str()) {
        Some(name) => name,
        None => "repo",
    };
    let mut clean = String::new();
    for ch in dir_name.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            clean.push(ch);
        } else {
            clean.push('-');
        }
        if clean.len() >= 32 {
            break;
        }
    }
    let trimmed = clean.trim_matches('-');
    let label = if trimmed.is_empty() { "repo" } else { trimmed };
    let digest = Sha256::digest(repo_root.to_string_lossy().as_bytes());
    let mut short_hex = String::with_capacity(8);
    for idx in 0..4 {
        if let Some(byte) = digest.get(idx) {
            let _ = write!(short_hex, "{byte:02x}");
        }
    }
    format!("{label}-{short_hex}")
}

pub(crate) fn validate_segment(raw: &str, label: &str) -> Result<(), GitError> {
    if raw.is_empty()
        || raw.len() > 128
        || !raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(GitError::InvalidInput(format!(
            "{label} '{raw}' contains invalid characters"
        )));
    }
    Ok(())
}

/// Creates a managed Git worktree under `<worktrees_base_dir>/<repo_slug>/<thread_id>`
/// (unless an explicit destination `requested_path` inside allowed paths is given)
/// and locks it with `--reason kingscode:<thread_id>`.
#[allow(clippy::too_many_arguments)]
pub async fn create_worktree(
    runner: &GitRunner,
    cwd: &Path,
    base_env: &BTreeMap<String, String>,
    worktrees_base_dir: &Path,
    thread_id: &str,
    ref_name: &str,
    new_branch_name: Option<&str>,
    base_ref_override: Option<&str>,
    requested_path: Option<&str>,
    start_from_origin: bool,
) -> Result<CreatedWorktree, GitError> {
    create_worktree_with_progress(
        runner,
        cwd,
        base_env,
        worktrees_base_dir,
        thread_id,
        ref_name,
        new_branch_name,
        base_ref_override,
        requested_path,
        start_from_origin,
        Arc::new(|_| {}),
        never_cancelled(),
    )
    .await
}

/// A signal for work nobody can cancel.
fn never_cancelled() -> CancelSignal {
    watch::channel(false).1
}

/// What a cancelled [`create_worktree_with_progress`] has to take back.
#[derive(Default)]
struct CreatedSoFar {
    repo_root: PathBuf,
    /// Set once Git may have started writing there. Nothing existed at this path before.
    dest: Option<PathBuf>,
    /// Set only for a branch that did not exist before.
    branch: Option<String>,
}

/// Removes a half-made worktree and its new branch. Best effort: leftovers are logged.
async fn undo_create(
    runner: &GitRunner,
    base_env: &BTreeMap<String, String>,
    created: CreatedSoFar,
) {
    let Some(dest) = created.dest else {
        return;
    };
    let dest_str = dest.to_string_lossy().into_owned();
    // Twice `--force`: Git keeps a worktree locked while it is still filling it.
    let remove = ["worktree", "remove", "--force", "--force", &dest_str];
    for _ in 0..3 {
        let _ = runner
            .run(
                &created.repo_root,
                base_env,
                &remove,
                false,
                DEFAULT_GIT_WRITE_TIMEOUT,
                None,
            )
            .await;
        if !dest.exists() {
            break;
        }
        // Git refuses a directory it had not finished registering. Once it is gone, the next
        // `worktree remove` clears whatever was registered.
        let doomed = dest.clone();
        let _ = tokio::task::spawn_blocking(move || fs::remove_dir_all(doomed)).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if dest.exists() {
        tracing::warn!(dest = %dest.display(), "could not remove a cancelled worktree");
    }
    if let Some(branch) = created.branch {
        // Fails harmlessly when Git was stopped before it made the branch.
        let deleted = runner
            .run(
                &created.repo_root,
                base_env,
                &["branch", "-D", &branch],
                false,
                DEFAULT_GIT_WRITE_TIMEOUT,
                None,
            )
            .await;
        if let Ok(out) = deleted
            && !out.success
            && local_branch_exists(runner, &created.repo_root, base_env, &branch).await
        {
            let error = String::from_utf8_lossy(&out.stderr);
            tracing::warn!(branch, %error, "could not delete a cancelled worktree's branch");
        }
    }
}

async fn local_branch_exists(
    runner: &GitRunner,
    repo_root: &Path,
    base_env: &BTreeMap<String, String>,
    branch: &str,
) -> bool {
    runner
        .run(
            repo_root,
            base_env,
            &[
                "show-ref",
                "--verify",
                "--quiet",
                &format!("refs/heads/{branch}"),
            ],
            true,
            DEFAULT_GIT_READ_TIMEOUT,
            None,
        )
        .await
        .is_ok_and(|out| out.success)
}

/// [`create_worktree`], calling `progress` as each step starts and ends. When `cancel` fires it
/// removes what it made so far and returns [`GitError::Cancelled`].
#[allow(clippy::too_many_arguments)]
pub async fn create_worktree_with_progress(
    runner: &GitRunner,
    cwd: &Path,
    base_env: &BTreeMap<String, String>,
    worktrees_base_dir: &Path,
    thread_id: &str,
    ref_name: &str,
    new_branch_name: Option<&str>,
    base_ref_override: Option<&str>,
    requested_path: Option<&str>,
    start_from_origin: bool,
    progress: WorktreeProgressFn,
    cancel: CancelSignal,
) -> Result<CreatedWorktree, GitError> {
    let mut created = CreatedSoFar::default();
    let result = create_worktree_steps(
        runner,
        cwd,
        base_env,
        worktrees_base_dir,
        thread_id,
        ref_name,
        new_branch_name,
        base_ref_override,
        requested_path,
        start_from_origin,
        progress,
        cancel,
        &mut created,
    )
    .await;
    if matches!(result, Err(GitError::Cancelled)) {
        undo_create(runner, base_env, created).await;
    }
    result
}

#[allow(clippy::too_many_arguments)]
async fn create_worktree_steps(
    runner: &GitRunner,
    cwd: &Path,
    base_env: &BTreeMap<String, String>,
    worktrees_base_dir: &Path,
    thread_id: &str,
    ref_name: &str,
    new_branch_name: Option<&str>,
    base_ref_override: Option<&str>,
    requested_path: Option<&str>,
    start_from_origin: bool,
    progress: WorktreeProgressFn,
    mut cancel: CancelSignal,
    created: &mut CreatedSoFar,
) -> Result<CreatedWorktree, GitError> {
    if let Err(err) = validate_segment(thread_id, "thread_id") {
        return Err(err);
    }
    let repo_root = match runner.repo_root(cwd, base_env).await {
        Ok(root) => root,
        Err(err) => return Err(err),
    };

    let dest_path = match requested_path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(custom) => expand_tilde(custom),
        None => {
            let slug = repo_slug(&repo_root);
            worktrees_base_dir.join(slug).join(thread_id)
        }
    };
    if dest_path.exists() {
        return Err(GitError::InvalidInput(format!(
            "worktree destination '{}' already exists",
            dest_path.display()
        )));
    }
    if let Some(parent) = dest_path.parent()
        && !parent.exists()
        && let Err(err) = fs::create_dir_all(parent)
    {
        return Err(GitError::Io(format!(
            "create worktrees parent dir '{}': {err}",
            parent.display()
        )));
    }

    let base_ref_raw = match base_ref_override.map(str::trim).filter(|s| !s.is_empty()) {
        Some(b) => b,
        None => ref_name,
    };
    let validated_base_ref = match runner
        .validate_branch_name(&repo_root, base_env, base_ref_raw)
        .await
    {
        Ok(r) => r,
        Err(err) => return Err(err),
    };

    let effective_start_ref = if start_from_origin && !validated_base_ref.contains('/') {
        let remote_candidate = format!("origin/{validated_base_ref}");
        progress(WorktreeCreateProgress::FetchStarted);
        let fetch_out = runner
            .run_cancellable(
                &repo_root,
                base_env,
                &["fetch", "--quiet", "origin", &validated_base_ref],
                DEFAULT_GIT_WRITE_TIMEOUT,
                Some(cancel.clone()),
            )
            .await;
        if matches!(fetch_out, Err(GitError::Cancelled)) {
            return Err(GitError::Cancelled);
        }
        if let Ok(out) = fetch_out
            && out.success
        {
            progress(WorktreeCreateProgress::FetchFinished);
            remote_candidate
        } else {
            progress(WorktreeCreateProgress::FetchFellBack);
            validated_base_ref.clone()
        }
    } else {
        validated_base_ref.clone()
    };

    progress(WorktreeCreateProgress::CheckoutStarted);
    let on_percent: Arc<dyn Fn(u8) + Send + Sync> = {
        let progress = Arc::clone(&progress);
        Arc::new(move |percent| progress(WorktreeCreateProgress::CheckoutPercent(percent)))
    };
    let dest_str = dest_path.to_string_lossy().into_owned();
    created.repo_root.clone_from(&repo_root);
    created.dest = Some(dest_path.clone());
    let target_branch = match new_branch_name.map(str::trim).filter(|s| !s.is_empty()) {
        Some(new_br) => {
            let valid_new = match runner
                .validate_branch_name(&repo_root, base_env, new_br)
                .await
            {
                Ok(b) => b,
                Err(err) => return Err(err),
            };
            if !local_branch_exists(runner, &repo_root, base_env, &valid_new).await {
                created.branch = Some(valid_new.clone());
            }
            if let Err(err) = runner
                .run_ok_with_checkout_progress(
                    &repo_root,
                    base_env,
                    &[
                        "worktree",
                        "add",
                        "-b",
                        &valid_new,
                        &dest_str,
                        &effective_start_ref,
                    ],
                    DEFAULT_GIT_WRITE_TIMEOUT,
                    Arc::clone(&on_percent),
                    Some(cancel.clone()),
                )
                .await
            {
                return Err(err);
            }
            valid_new
        }
        None => {
            // If caller supplied no new branch name, check whether ref_name is an existing local
            // branch not currently checked out anywhere else; otherwise create a thread branch.
            let valid_ref = match runner
                .validate_branch_name(&repo_root, base_env, ref_name)
                .await
            {
                Ok(b) => b,
                Err(err) => return Err(err),
            };
            let local_exists = local_branch_exists(runner, &repo_root, base_env, &valid_ref).await;
            let add_attempt = if local_exists {
                runner
                    .run_ok_with_checkout_progress(
                        &repo_root,
                        base_env,
                        &["worktree", "add", &dest_str, &valid_ref],
                        DEFAULT_GIT_WRITE_TIMEOUT,
                        Arc::clone(&on_percent),
                        Some(cancel.clone()),
                    )
                    .await
            } else {
                Err(GitError::CommandFailed("branch not local".to_string()))
            };
            match add_attempt {
                Ok(_) => valid_ref,
                Err(GitError::Cancelled) => return Err(GitError::Cancelled),
                Err(_) => {
                    let short_uid = Uuid::new_v4().to_string();
                    let short_suffix = match short_uid.get(..8) {
                        Some(s) => s,
                        None => "wt",
                    };
                    let generated_branch = format!("kc/{thread_id}/{short_suffix}");
                    created.branch = Some(generated_branch.clone());
                    if let Err(err) = runner
                        .run_ok_with_checkout_progress(
                            &repo_root,
                            base_env,
                            &[
                                "worktree",
                                "add",
                                "-b",
                                &generated_branch,
                                &dest_str,
                                &effective_start_ref,
                            ],
                            DEFAULT_GIT_WRITE_TIMEOUT,
                            Arc::clone(&on_percent),
                            Some(cancel.clone()),
                        )
                        .await
                    {
                        return Err(err);
                    }
                    generated_branch
                }
            }
        }
    };

    let lock_reason = format!("kingscode:{thread_id}");
    if let Err(err) = runner
        .run_ok(
            &repo_root,
            base_env,
            &["worktree", "lock", "--reason", &lock_reason, &dest_str],
            false,
            DEFAULT_GIT_WRITE_TIMEOUT,
        )
        .await
    {
        let _ = runner
            .run(
                &repo_root,
                base_env,
                &["worktree", "remove", "--force", &dest_str],
                false,
                DEFAULT_GIT_WRITE_TIMEOUT,
                None,
            )
            .await;
        return Err(err);
    }

    let canon_dest_path = match dunce::canonicalize(&dest_path) {
        Ok(p) => p,
        Err(_) => dest_path.clone(),
    };

    // Best-effort post-creation seeding (.worktreeinclude ignored files + CoW node_modules)
    // before returning so any subsequent setup script sees the seeded files and dependencies.
    if repo_root.join(".worktreeinclude").exists() || repo_root.join("node_modules").exists() {
        progress(WorktreeCreateProgress::SeedStarted);
    }
    crate::worktree_seed::seed_worktree(
        runner,
        &repo_root,
        &canon_dest_path,
        base_env,
        &mut cancel,
    )
    .await;
    if *cancel.borrow() {
        return Err(GitError::Cancelled);
    }

    progress(WorktreeCreateProgress::CheckoutFinished);

    let canon_dest = canon_dest_path.to_string_lossy().into_owned();

    Ok(CreatedWorktree {
        path: canon_dest,
        branch: target_branch,
        base_ref: validated_base_ref,
        created_branch: created.branch.is_some(),
    })
}

/// Checks if `branch` is an ancestor of `base_ref` (or `HEAD` when omitted).
pub async fn is_branch_merged(
    runner: &GitRunner,
    cwd: &Path,
    base_env: &BTreeMap<String, String>,
    branch: &str,
    base_ref: Option<&str>,
) -> Result<bool, GitError> {
    let repo_root = match runner.repo_root(cwd, base_env).await {
        Ok(root) => root,
        Err(err) => return Err(err),
    };
    let valid_branch = match runner
        .validate_branch_name(&repo_root, base_env, branch)
        .await
    {
        Ok(b) => b,
        Err(err) => return Err(err),
    };
    let target = match base_ref.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => match runner.validate_branch_name(&repo_root, base_env, raw).await {
            Ok(b) => b,
            Err(err) => return Err(err),
        },
        None => "HEAD".to_string(),
    };
    let out = match runner
        .run(
            &repo_root,
            base_env,
            &["merge-base", "--is-ancestor", &valid_branch, &target],
            true,
            DEFAULT_GIT_READ_TIMEOUT,
            None,
        )
        .await
    {
        Ok(o) => o,
        Err(err) => return Err(err),
    };
    Ok(out.success)
}

/// Removes a worktree (`unlock` -> `remove [--force]`), deletes `refs/kingscode/checkpoints/<thread_id>/*`
/// refs when `thread_id` is supplied, and optionally deletes the worktree's branch.
#[allow(clippy::too_many_arguments)]
pub async fn remove_worktree(
    runner: &GitRunner,
    cwd: &Path,
    base_env: &BTreeMap<String, String>,
    worktree_path: &str,
    thread_id: Option<&str>,
    force: bool,
    branch_to_delete: Option<&str>,
    force_delete_branch: bool,
) -> Result<(), GitError> {
    let repo_root = match runner.repo_root(cwd, base_env).await {
        Ok(root) => root,
        Err(err) => return Err(err),
    };
    let wt_trimmed = worktree_path.trim();
    if wt_trimmed.is_empty() {
        return Err(GitError::InvalidInput(
            "worktree_path must not be empty".to_string(),
        ));
    }
    let wt_canon = match dunce::canonicalize(wt_trimmed) {
        Ok(p) => p,
        Err(_) => PathBuf::from(wt_trimmed),
    };
    if wt_canon == repo_root {
        return Err(GitError::InvalidInput(
            "cannot remove the primary repository root as a worktree".to_string(),
        ));
    }
    let wt_str = wt_canon.to_string_lossy().into_owned();

    // Best-effort unlock before remove.
    let _ = runner
        .run(
            &repo_root,
            base_env,
            &["worktree", "unlock", &wt_str],
            false,
            DEFAULT_GIT_WRITE_TIMEOUT,
            None,
        )
        .await;

    let remove_args: &[&str] = if force {
        &["worktree", "remove", "--force", &wt_str]
    } else {
        &["worktree", "remove", &wt_str]
    };
    if let Err(err) = runner
        .run_ok(
            &repo_root,
            base_env,
            remove_args,
            false,
            DEFAULT_GIT_WRITE_TIMEOUT,
        )
        .await
    {
        return Err(err);
    }

    // Best-effort cleanup of checkpoint refs stored for this thread.
    if let Some(tid) = thread_id {
        let _ = delete_thread_checkpoint_refs(runner, &repo_root, tid).await;
    }

    if let Some(branch) = branch_to_delete.map(str::trim).filter(|s| !s.is_empty()) {
        let valid_branch = match runner
            .validate_branch_name(&repo_root, base_env, branch)
            .await
        {
            Ok(b) => b,
            Err(err) => return Err(err),
        };
        let flag = if force_delete_branch { "-D" } else { "-d" };
        if let Err(err) = runner
            .run_ok(
                &repo_root,
                base_env,
                &["branch", flag, &valid_branch],
                false,
                DEFAULT_GIT_WRITE_TIMEOUT,
            )
            .await
        {
            return Err(err);
        }
    }

    runner.invalidate_metadata_for_path(&wt_canon);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_snapshot(thread_id: &str, ended_at_ms: Option<i64>, seq: u64) -> SetupSnapshotUpdate {
        SetupSnapshotUpdate {
            thread_id: thread_id.to_string(),
            phase: if ended_at_ms.is_some() {
                "done".to_string()
            } else {
                "running".to_string()
            },
            started_at_ms: 1000,
            ended_at_ms,
            branch: None,
            base_ref: None,
            worktree_path: None,
            setup_script_command: None,
            stages: Vec::new(),
            error: None,
            sequence: seq,
        }
    }

    #[test]
    fn setup_snapshots_prune_finished_after_grace_period_and_keep_running() {
        let runner = SetupScriptRunner::with_limits(Duration::from_secs(60), 2);
        let t0 = Instant::now();

        runner.publish_at(make_snapshot("running-1", None, 1), t0);
        runner.publish_at(make_snapshot("done-1", Some(2000), 2), t0);
        assert_eq!(runner.snapshot_count(), 2);

        // A 3rd snapshot evicts the oldest finished entry (`done-1`), keeping `running-1`.
        runner.publish_at(
            make_snapshot("done-2", Some(3000), 3),
            t0 + Duration::from_secs(10),
        );
        assert_eq!(runner.snapshot_count(), 2);
        assert!(runner.latest_snapshot("running-1").is_some());
        assert!(runner.latest_snapshot("done-1").is_none());
        assert!(runner.latest_snapshot("done-2").is_some());

        // After the grace period, `done-2` is pruned while `running-1` stays intact.
        let pruned = runner.prune_finished_at(t0 + Duration::from_secs(75));
        assert_eq!(pruned, 1);
        assert_eq!(runner.snapshot_count(), 1);
        assert!(runner.latest_snapshot("running-1").is_some());
    }
}
