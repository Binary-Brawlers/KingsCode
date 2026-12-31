//! Hardened Git CLI runner with non-interactive env, per-repo write locking,
//! strict branch/ref validation, bounded output capture, and timeouts.

use std::collections::{BTreeMap, HashMap};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime};

use parking_lot::Mutex;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard, watch};

use crate::GitError;
use crate::checkpoint::MAX_UNTRACKED_FILE_COUNT;

const MAX_GIT_OUTPUT_BYTES: usize = 16 * 1024 * 1024;
/// Maximum number of worktree metadata entries retained in memory before evicting the oldest.
const MAX_METADATA_CACHE_ENTRIES: usize = 256;
/// Prune unused `repo_locks` entries whenever the map reaches at least this many keys.
const REPO_LOCKS_PRUNE_THRESHOLD: usize = 32;
pub const DEFAULT_GIT_READ_TIMEOUT: Duration = Duration::from_secs(15);
pub const DEFAULT_GIT_WRITE_TIMEOUT: Duration = Duration::from_secs(60);

/// Prevents Windows from opening a visible console window for spawned CLI processes.
/// No-op on non-Windows targets.
pub fn hide_console_window(command: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

/// Terminates `pid` and its entire child process tree on Windows without flashing a console window.
#[cfg(windows)]
pub async fn kill_windows_process_tree(pid: u32) {
    let mut cmd = Command::new("taskkill");
    hide_console_window(&mut cmd);
    let _ = cmd
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await;
}

/// Non-blocking variant of [`kill_windows_process_tree`] for synchronous cancel hooks.
#[cfg(windows)]
pub fn spawn_kill_windows_process_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut cmd = std::process::Command::new("taskkill");
    cmd.creation_flags(CREATE_NO_WINDOW)
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let _ = cmd.spawn();
}

const ALLOWED_INHERITED_ENV_KEYS: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "LANG",
    "SSH_AUTH_SOCK",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    // Git for Windows needs these to find its config, temp files, and to use sockets/DNS.
    #[cfg(windows)]
    "SystemRoot",
    #[cfg(windows)]
    "USERPROFILE",
    #[cfg(windows)]
    "APPDATA",
    #[cfg(windows)]
    "LOCALAPPDATA",
    #[cfg(windows)]
    "TEMP",
    #[cfg(windows)]
    "TMP",
    #[cfg(windows)]
    "HOMEDRIVE",
    #[cfg(windows)]
    "HOMEPATH",
    #[cfg(windows)]
    "ProgramData",
    #[cfg(windows)]
    "PATHEXT",
    #[cfg(windows)]
    "ComSpec",
];

#[derive(Debug, Clone)]
pub struct GitOutput {
    pub status_code: i32,
    pub success: bool,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub truncated: bool,
}

impl GitOutput {
    pub fn stdout_lossy(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }

    pub fn stderr_lossy(&self) -> String {
        String::from_utf8_lossy(&self.stderr).into_owned()
    }
}

/// Raw output of an unlocked Git invocation: undecoded bytes plus the numeric exit code
/// (`None` when the process was terminated by a signal).
#[derive(Debug, Clone)]
pub struct RawGitOutput {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub exit_code: Option<i32>,
    pub truncated: bool,
}

impl RawGitOutput {
    pub fn success(&self) -> bool {
        self.exit_code == Some(0)
    }

    pub fn stderr_lossy(&self) -> String {
        String::from_utf8_lossy(&self.stderr).into_owned()
    }
}

/// Converts a single path printed by Git (trailing newline allowed) into a `PathBuf`,
/// preserving non-UTF-8 bytes on Unix. Returns `None` for empty output.
pub(crate) fn path_from_git_stdout(stdout: &[u8]) -> Option<PathBuf> {
    let trimmed = stdout.trim_ascii();
    if trimmed.is_empty() {
        return None;
    }
    Some(path_from_bytes(trimmed))
}

/// Converts raw path bytes emitted by Git into a `PathBuf` (lossless on Unix).
#[cfg(unix)]
pub(crate) fn path_from_bytes(bytes: &[u8]) -> PathBuf {
    use std::os::unix::ffi::OsStrExt;
    PathBuf::from(OsStr::from_bytes(bytes))
}

/// Converts raw path bytes emitted by Git into a `PathBuf` (lossy off Unix).
#[cfg(not(unix))]
pub(crate) fn path_from_bytes(bytes: &[u8]) -> PathBuf {
    PathBuf::from(String::from_utf8_lossy(bytes).into_owned())
}

fn describe_args<S: AsRef<OsStr>>(args: &[S]) -> String {
    args.iter()
        .map(|arg| arg.as_ref().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Drops an incomplete trailing UTF-8 multi-byte sequence produced when raw stdout bytes are
/// cut at an arbitrary byte cap, preserving char-boundary truncation semantics.
pub(crate) fn trim_incomplete_utf8_tail(bytes: &mut Vec<u8>) {
    let len = bytes.len();
    let check_start = len.saturating_sub(4);
    let Some(tail) = bytes.get(check_start..) else {
        return;
    };
    for offset in 0..tail.len() {
        let Some(candidate) = tail.get(offset..) else {
            break;
        };
        match std::str::from_utf8(candidate) {
            Ok(_) => return,
            Err(err) => {
                if err.error_len().is_none() {
                    let cut_at = check_start
                        .saturating_add(offset)
                        .saturating_add(err.valid_up_to());
                    bytes.truncate(cut_at);
                    return;
                }
            }
        }
    }
}

/// Reads at most `max_bytes` from `reader`, returning `(bytes, truncated)`.
///
/// When `stop_on_limit` is `true`, reading stops as soon as any byte beyond `max_bytes` is
/// observed rather than draining the remaining stream to EOF.
pub(crate) async fn read_bounded<R: AsyncRead + Unpin>(
    mut reader: R,
    max_bytes: usize,
    stop_on_limit: bool,
) -> Result<(Vec<u8>, bool), std::io::Error> {
    let mut buf = Vec::with_capacity(max_bytes.min(64 * 1024));
    let mut chunk = [0u8; 8192];
    let mut truncated = false;
    loop {
        let n = match reader.read(&mut chunk).await {
            Ok(n) => n,
            Err(err) => return Err(err),
        };
        if n == 0 {
            break;
        }
        let read_slice = match chunk.get(..n) {
            Some(s) => s,
            None => break,
        };
        if buf.len() < max_bytes {
            let remaining = max_bytes.saturating_sub(buf.len());
            let take = n.min(remaining);
            if let Some(part) = read_slice.get(..take) {
                buf.extend_from_slice(part);
            }
            if take < n {
                truncated = true;
                if stop_on_limit {
                    break;
                }
            }
        } else {
            truncated = true;
            if stop_on_limit {
                break;
            }
        }
    }
    Ok((buf, truncated))
}

/// Stable repository metadata cached per canonical worktree path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoMetadata {
    /// Canonical repository top-level directory (`--show-toplevel`).
    pub toplevel: PathBuf,
    /// Canonical per-worktree Git directory (`--git-dir`).
    pub git_dir: PathBuf,
    /// Canonical shared Git directory (`--git-common-dir`).
    pub common_dir: PathBuf,
    /// Detected default branch (e.g. `main` or `master`), if any.
    pub default_branch: Option<String>,
    /// Value of `remote.origin.url`, if configured.
    pub origin_remote_url: Option<String>,
}

/// Lightweight stat fingerprint of the Git files that determine [`RepoMetadata`].
/// Checked on cache reads so changes made without an active watcher still invalidate cleanly.
#[derive(Debug, Clone, PartialEq, Eq)]
struct MetadataFingerprint {
    head: Option<(Option<SystemTime>, u64)>,
    common_config: Option<(Option<SystemTime>, u64)>,
    worktree_config: Option<(Option<SystemTime>, u64)>,
    packed_refs: Option<(Option<SystemTime>, u64)>,
    origin_head: Option<(Option<SystemTime>, u64)>,
    heads_dir: Option<(Option<SystemTime>, u64)>,
}

fn file_stamp(path: &Path) -> Option<(Option<SystemTime>, u64)> {
    let Ok(meta) = std::fs::metadata(path) else {
        return None;
    };
    Some((meta.modified().ok(), meta.len()))
}

impl MetadataFingerprint {
    fn capture(git_dir: &Path, common_dir: &Path) -> Self {
        let worktree_config = if git_dir != common_dir {
            file_stamp(&git_dir.join("config"))
        } else {
            None
        };
        Self {
            head: file_stamp(&git_dir.join("HEAD")),
            common_config: file_stamp(&common_dir.join("config")),
            worktree_config,
            packed_refs: file_stamp(&common_dir.join("packed-refs")),
            origin_head: file_stamp(&common_dir.join("refs/remotes/origin/HEAD")),
            heads_dir: file_stamp(&common_dir.join("refs/heads")),
        }
    }
}

struct CachedRepoMetadataEntry {
    metadata: RepoMetadata,
    fingerprint: MetadataFingerprint,
    last_used_seq: u64,
}

/// Bounded in-memory cache of [`RepoMetadata`] keyed by canonical directory path.
/// Invalidated both proactively by filesystem watcher events on `.git/HEAD`, `.git/config`, and
/// `.git/refs`, and lazily via stat fingerprints for unwatched directories.
pub(crate) struct RepoMetadataCache {
    entries: Mutex<HashMap<PathBuf, CachedRepoMetadataEntry>>,
    max_entries: usize,
    access_seq: AtomicU64,
}

impl RepoMetadataCache {
    fn new(max_entries: usize) -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            max_entries: max_entries.max(1),
            access_seq: AtomicU64::new(1),
        }
    }

    fn next_seq(&self) -> u64 {
        self.access_seq.fetch_add(1, Ordering::Relaxed)
    }

    /// Returns cached metadata for `canonical_cwd` if present and its on-disk fingerprint still
    /// matches; drops and returns `None` when stale.
    fn get(&self, canonical_cwd: &Path) -> Option<RepoMetadata> {
        let candidate = {
            let mut guard = self.entries.lock();
            let Some(entry) = guard.get_mut(canonical_cwd) else {
                return None;
            };
            entry.last_used_seq = self.next_seq();
            (entry.metadata.clone(), entry.fingerprint.clone())
        };
        let (metadata, expected) = candidate;
        let current = MetadataFingerprint::capture(&metadata.git_dir, &metadata.common_dir);
        if current == expected {
            Some(metadata)
        } else {
            // Invalidate every worktree sharing this git/common dir once a stale fingerprint shows up.
            self.invalidate_for_git_dirs(&metadata.git_dir, &metadata.common_dir);
            None
        }
    }

    fn insert(
        &self,
        canonical_cwd: PathBuf,
        metadata: RepoMetadata,
        fingerprint: MetadataFingerprint,
    ) {
        let seq = self.next_seq();
        let mut guard = self.entries.lock();
        guard.insert(
            canonical_cwd,
            CachedRepoMetadataEntry {
                metadata,
                fingerprint,
                last_used_seq: seq,
            },
        );
        while guard.len() > self.max_entries {
            let oldest_key = guard
                .iter()
                .min_by_key(|(_, entry)| entry.last_used_seq)
                .map(|(key, _)| key.clone());
            match oldest_key {
                Some(key) => {
                    guard.remove(&key);
                }
                None => break,
            }
        }
    }

    /// Inserts `metadata` for `canonical_cwd` (and `toplevel` if distinct) only when the
    /// on-disk fingerprint captured before Git reads still matches `after_fingerprint`.
    fn insert_if_unmodified(
        &self,
        canonical_cwd: &Path,
        toplevel: &Path,
        metadata: &RepoMetadata,
        before_fingerprint: MetadataFingerprint,
        after_fingerprint: &MetadataFingerprint,
    ) -> bool {
        if before_fingerprint != *after_fingerprint {
            return false;
        }
        self.insert(
            canonical_cwd.to_path_buf(),
            metadata.clone(),
            before_fingerprint.clone(),
        );
        if toplevel != canonical_cwd {
            self.insert(toplevel.to_path_buf(), metadata.clone(), before_fingerprint);
        }
        true
    }

    /// Drops cached entries overlapping `path` (worktree path, repo root, or git directory).
    pub(crate) fn invalidate_for_path(&self, path: &Path) {
        let canonical = match dunce::canonicalize(path) {
            Ok(p) => p,
            Err(_) => path.to_path_buf(),
        };
        self.entries.lock().retain(|cached_cwd, entry| {
            let overlaps = |candidate: &Path| {
                candidate == canonical
                    || candidate.starts_with(&canonical)
                    || canonical.starts_with(candidate)
            };
            !overlaps(cached_cwd)
                && !overlaps(&entry.metadata.toplevel)
                && !overlaps(&entry.metadata.git_dir)
                && !overlaps(&entry.metadata.common_dir)
        });
    }

    /// Drops cached entries belonging to `git_dir` or sharing `common_dir`.
    pub(crate) fn invalidate_for_git_dirs(&self, git_dir: &Path, common_dir: &Path) {
        self.entries.lock().retain(|_, entry| {
            entry.metadata.git_dir != git_dir && entry.metadata.common_dir != common_dir
        });
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.lock().len()
    }
}

/// Receives raw stderr chunks while a `git` command is still running.
type StderrObserver = Box<dyn FnMut(&[u8]) + Send>;

/// Turns true when the user cancels the work a `git` command belongs to.
pub type CancelSignal = watch::Receiver<bool>;

/// Resolves once `cancel` fires, and never when it no longer can.
pub(crate) async fn wait_for_cancel(cancel: &mut CancelSignal) {
    if cancel.wait_for(|cancelled| *cancelled).await.is_err() {
        std::future::pending::<()>().await;
    }
}

/// How a caller follows and stops a running `git` command.
#[derive(Default)]
struct RunControl {
    stderr_observer: Option<StderrObserver>,
    cancel: Option<CancelSignal>,
    /// The repository's shared Git folder, checked for locks before the command is stopped.
    git_dir: Option<PathBuf>,
}

/// Whether a lock on the repository's refs or config exists.
#[cfg(unix)]
fn has_repo_lock(git_dir: &Path) -> bool {
    if git_dir.join("packed-refs.lock").exists() || git_dir.join("config.lock").exists() {
        return true;
    }
    let mut folders = vec![git_dir.join("refs")];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|ext| ext == "lock") {
                return true;
            }
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                folders.push(path);
            }
        }
    }
    false
}

/// Whether every process of a group has stopped running. Assumes so when `ps` can't tell.
#[cfg(unix)]
async fn is_paused(group: nix::unistd::Pid) -> bool {
    let listed = Command::new("ps")
        .args(["-A", "-o", "pgid=", "-o", "state="])
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output()
        .await;
    let Ok(listed) = listed else {
        return true;
    };
    let group = group.to_string();
    String::from_utf8_lossy(&listed.stdout).lines().all(|line| {
        let mut fields = line.split_whitespace();
        fields.next() != Some(group.as_str())
            || fields
                .next()
                .is_none_or(|state| state.starts_with(['T', 'Z']))
    })
}

/// Pauses a process group at a moment when the repository has no locks. Git makes a lock file
/// before it notes that it must remove it, so a signal in between leaves the lock behind and
/// blocks later changes to the repository. Gives up after two seconds, as the lock can be
/// another command's.
#[cfg(unix)]
async fn pause_without_locks(group: nix::unistd::Pid, git_dir: &Path) {
    use nix::sys::signal::{Signal, killpg};

    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while killpg(group, Signal::SIGSTOP).is_ok() {
        // The signal takes a moment to reach a process that is busy or waiting for its turn.
        let paused = async {
            while !is_paused(group).await {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        let _ = tokio::time::timeout_at(deadline, paused).await;
        if !has_repo_lock(git_dir) || tokio::time::Instant::now() >= deadline {
            return;
        }
        let _ = killpg(group, Signal::SIGCONT);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Stops a `git` started in its own process group, along with everything it started. SIGTERM
/// first, so Git removes its lock files.
async fn terminate_git_tree(child: &mut tokio::process::Child, git_dir: Option<&Path>) {
    #[cfg(unix)]
    if let Some(pid) = child.id()
        && let Ok(raw) = i32::try_from(pid)
    {
        let group = nix::unistd::Pid::from_raw(raw);
        if let Some(git_dir) = git_dir {
            pause_without_locks(group, git_dir).await;
        }
        let _ = nix::sys::signal::killpg(group, nix::sys::signal::Signal::SIGTERM);
        let _ = nix::sys::signal::killpg(group, nix::sys::signal::Signal::SIGCONT);
        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
        let _ = nix::sys::signal::killpg(group, nix::sys::signal::Signal::SIGKILL);
    }
    #[cfg(windows)]
    {
        let _ = git_dir;
        if let Some(pid) = child.id() {
            kill_windows_process_tree(pid).await;
        }
    }
    let _ = child.kill().await;
}

/// Passes everything read from `inner` to `observer` as it arrives.
struct ObservedReader<R> {
    inner: R,
    observer: Option<StderrObserver>,
}

impl<R: AsyncRead + Unpin> AsyncRead for ObservedReader<R> {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let this = self.get_mut();
        let before = buf.filled().len();
        let polled = std::pin::Pin::new(&mut this.inner).poll_read(cx, buf);
        if let std::task::Poll::Ready(Ok(())) = polled
            && let Some(observer) = this.observer.as_mut()
            && let Some(chunk) = buf.filled().get(before..)
            && !chunk.is_empty()
        {
            observer(chunk);
        }
        polled
    }
}

/// Finds the last complete `Updating files:  42% (...)` percentage in Git's checkout output.
fn last_checkout_percent(text: &str) -> Option<u8> {
    text.rsplit("Updating files:")
        .take(text.matches("Updating files:").count())
        .find_map(|rest| match rest.split_once('%') {
            Some((number, _)) => number.trim().parse::<u8>().ok().filter(|pct| *pct <= 100),
            None => None,
        })
}

/// Turns stderr chunks into checkout percentages, calling `on_percent` only when one changes.
/// Chunks may split a progress line anywhere, so a short unread tail is carried over.
fn checkout_percent_observer(on_percent: Arc<dyn Fn(u8) + Send + Sync>) -> StderrObserver {
    const CARRY_BYTES: usize = 64;
    let mut carry: Vec<u8> = Vec::new();
    let mut last: Option<u8> = None;
    Box::new(move |chunk| {
        carry.extend_from_slice(chunk);
        let percent = last_checkout_percent(&String::from_utf8_lossy(&carry));
        if percent.is_some() && percent != last {
            last = percent;
            if let Some(value) = percent {
                on_percent(value);
            }
        }
        let excess = carry.len().saturating_sub(CARRY_BYTES);
        carry.drain(..excess);
    })
}

/// Git's error text without the checkout progress lines that share stderr with it.
fn strip_checkout_progress(stderr: &str) -> String {
    stderr
        .split(['\r', '\n'])
        .map(str::trim_end)
        .filter(|line| !line.is_empty() && !line.starts_with("Updating files:"))
        .collect::<Vec<_>>()
        .join("\n")
}

struct ExecutedGit {
    exit_code: Option<i32>,
    success: bool,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    stdout_truncated: bool,
    stderr_truncated: bool,
}

/// Coordinates Git CLI invocations across repositories.
pub struct GitRunner {
    repo_locks: Mutex<HashMap<PathBuf, Arc<AsyncMutex<()>>>>,
    metadata_cache: Arc<RepoMetadataCache>,
    branch_stats_cache: Mutex<HashMap<BranchStatsKey, (String, BranchStats)>>,
    max_untracked_files: usize,
}

/// A worktree root and the default branch its stats compare against.
type BranchStatsKey = (PathBuf, String);

/// How the current branch differs from the default branch: commits ahead, then lines
/// inserted and deleted since their merge base.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct BranchStats {
    pub(crate) ahead_of_default_count: u32,
    pub(crate) insertions: u32,
    pub(crate) deletions: u32,
}

impl Default for GitRunner {
    fn default() -> Self {
        Self::new()
    }
}

impl GitRunner {
    pub fn new() -> Self {
        Self {
            repo_locks: Mutex::new(HashMap::new()),
            metadata_cache: Arc::new(RepoMetadataCache::new(MAX_METADATA_CACHE_ENTRIES)),
            branch_stats_cache: Mutex::new(HashMap::new()),
            max_untracked_files: MAX_UNTRACKED_FILE_COUNT,
        }
    }

    /// Replaces how many untracked files a checkpoint may hold (useful in tests).
    #[must_use]
    pub fn with_max_untracked_files(mut self, max: usize) -> Self {
        self.max_untracked_files = max;
        self
    }

    pub(crate) fn max_untracked_files(&self) -> usize {
        self.max_untracked_files
    }

    /// Branch stats last computed for `root` against `default_branch`, if every ref (HEAD
    /// included) still hashes to `refs_digest`. They depend only on those commits, so a working
    /// tree edit reuses them instead of re-running merge-base, rev-list and diff.
    pub(crate) fn cached_branch_stats(
        &self,
        root: &Path,
        default_branch: &str,
        refs_digest: &str,
    ) -> Option<BranchStats> {
        let cache = self.branch_stats_cache.lock();
        match cache.get(&(root.to_path_buf(), default_branch.to_string())) {
            Some((digest, stats)) if digest == refs_digest => Some(*stats),
            _ => None,
        }
    }

    /// Remembers branch stats for `root` against `default_branch` at `refs_digest`, replacing
    /// the older entry for the pair.
    pub(crate) fn store_branch_stats(
        &self,
        root: &Path,
        default_branch: &str,
        refs_digest: &str,
        stats: BranchStats,
    ) {
        let mut cache = self.branch_stats_cache.lock();
        if cache.len() >= MAX_METADATA_CACHE_ENTRIES {
            cache.clear();
        }
        cache.insert(
            (root.to_path_buf(), default_branch.to_string()),
            (refs_digest.to_string(), stats),
        );
    }

    pub(crate) fn metadata_cache_handle(&self) -> Arc<RepoMetadataCache> {
        Arc::clone(&self.metadata_cache)
    }

    /// Invalidates any cached repository metadata associated with `path`.
    pub fn invalidate_metadata_for_path(&self, path: &Path) {
        self.metadata_cache.invalidate_for_path(path);
    }

    /// Drops cached repository lock entries that are no longer referenced by any caller.
    /// Returns the number of pruned entries.
    pub fn prune_unused_repo_locks(&self) -> usize {
        let mut guard = self.repo_locks.lock();
        let before = guard.len();
        guard.retain(|_, lock| Arc::strong_count(lock) > 1);
        before.saturating_sub(guard.len())
    }

    /// Resolves the per-repository lock key: the canonical `--git-common-dir`, so every linked
    /// worktree of one repository shares a single mutation mutex. Falls back to canonical `cwd`.
    async fn repo_lock_key(&self, cwd: &Path) -> PathBuf {
        let canonical_cwd = match dunce::canonicalize(cwd) {
            Ok(p) => p,
            Err(_) => cwd.to_path_buf(),
        };
        if let Some(meta) = self.metadata_cache.get(&canonical_cwd) {
            return meta.common_dir;
        }
        let empty_env = BTreeMap::new();
        let output = self
            .execute(
                &canonical_cwd,
                &empty_env,
                &["--no-optional-locks", "rev-parse", "--git-common-dir"],
                true,
                DEFAULT_GIT_READ_TIMEOUT,
                None,
                &[],
                false,
                MAX_GIT_OUTPUT_BYTES,
                false,
                RunControl::default(),
            )
            .await;
        let Ok(output) = output else {
            return canonical_cwd;
        };
        if !output.success {
            return canonical_cwd;
        }
        let Some(common_dir) = path_from_git_stdout(&output.stdout) else {
            return canonical_cwd;
        };
        let absolute = if common_dir.is_absolute() {
            common_dir
        } else {
            canonical_cwd.join(common_dir)
        };
        match dunce::canonicalize(&absolute) {
            Ok(p) => p,
            Err(_) => canonical_cwd,
        }
    }

    fn lock_for_key(&self, key: PathBuf) -> Arc<AsyncMutex<()>> {
        let mut guard = self.repo_locks.lock();
        if let Some(lock) = guard.get(&key).cloned() {
            if guard.len() >= REPO_LOCKS_PRUNE_THRESHOLD {
                // Keep the requested lock plus any entry held elsewhere (`strong_count > 1`).
                guard.retain(|existing_key, entry| {
                    existing_key == &key || Arc::strong_count(entry) > 1
                });
            }
            return lock;
        }
        // Prune idle entries on every miss so ephemeral worktrees never accumulate indefinitely.
        guard.retain(|_, entry| Arc::strong_count(entry) > 1);
        let lock = Arc::new(AsyncMutex::new(()));
        guard.insert(key, Arc::clone(&lock));
        lock
    }

    /// Acquires the repository mutation mutex for a multi-step Git transaction (checkpoints,
    /// rollback). While held, issue commands only via `run_raw_unlocked`: `run` with
    /// `read_only == false` would wait on this same lock and deadlock.
    pub async fn lock_repo(&self, cwd: &Path) -> OwnedMutexGuard<()> {
        let key = self.repo_lock_key(cwd).await;
        self.lock_for_key(key).lock_owned().await
    }

    /// Runs `git` without taking the repository mutex and returns raw bytes plus exit code.
    ///
    /// Always sets `GIT_LITERAL_PATHSPECS=1` and `GIT_TERMINAL_PROMPT=0` (plus
    /// `GIT_OPTIONAL_LOCKS=0` when `read_only`); these override anything in `extra_env`.
    /// Callers performing writes must already hold `lock_repo`.
    pub(crate) async fn run_raw_unlocked<S: AsRef<OsStr>>(
        &self,
        cwd: &Path,
        args: &[S],
        stdin_bytes: Option<&[u8]>,
        extra_env: &[(&str, &OsStr)],
        read_only: bool,
        timeout: Duration,
    ) -> Result<RawGitOutput, GitError> {
        self.execute_raw(
            cwd,
            args,
            stdin_bytes,
            extra_env,
            read_only,
            timeout,
            true,
            MAX_GIT_OUTPUT_BYTES,
            false,
        )
        .await
    }

    /// Runs a read-only `git` command without the repository mutex, stopping stdout capture as
    /// soon as `max_stdout_bytes` is exceeded and terminating the child process early.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn run_raw_unlocked_with_stdout_limit<S: AsRef<OsStr>>(
        &self,
        cwd: &Path,
        args: &[S],
        stdin_bytes: Option<&[u8]>,
        extra_env: &[(&str, &OsStr)],
        read_only: bool,
        timeout: Duration,
        max_stdout_bytes: usize,
    ) -> Result<RawGitOutput, GitError> {
        self.execute_raw(
            cwd,
            args,
            stdin_bytes,
            extra_env,
            read_only,
            timeout,
            true,
            max_stdout_bytes,
            true,
        )
        .await
    }

    /// Runs read-only `git check-ignore --no-index -z --stdin` with `stdin_paths`.
    ///
    /// `check-ignore` rejects every pathspec magic, including `GIT_LITERAL_PATHSPECS`, so this is
    /// the one command run without it. Callers must prefix each path with `./` so names such
    /// as `:!keep` or `:(top)x` cannot be parsed as magic; Git echoes matches back verbatim.
    pub(crate) async fn run_check_ignore_unlocked(
        &self,
        cwd: &Path,
        stdin_paths: &[u8],
        timeout: Duration,
    ) -> Result<RawGitOutput, GitError> {
        self.execute_raw(
            cwd,
            &["check-ignore", "--no-index", "-z", "--stdin"],
            Some(stdin_paths),
            &[],
            true,
            timeout,
            false,
            MAX_GIT_OUTPUT_BYTES,
            false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_raw<S: AsRef<OsStr>>(
        &self,
        cwd: &Path,
        args: &[S],
        stdin_bytes: Option<&[u8]>,
        extra_env: &[(&str, &OsStr)],
        read_only: bool,
        timeout: Duration,
        literal_pathspecs: bool,
        max_stdout_bytes: usize,
        stop_on_stdout_limit: bool,
    ) -> Result<RawGitOutput, GitError> {
        let empty_env = BTreeMap::new();
        match self
            .execute(
                cwd,
                &empty_env,
                args,
                read_only,
                timeout,
                stdin_bytes,
                extra_env,
                literal_pathspecs,
                max_stdout_bytes,
                stop_on_stdout_limit,
                RunControl::default(),
            )
            .await
        {
            Ok(out) => {
                // When we intentionally stopped git early on stdout cap, report exit 0 so callers
                // distinguish valid truncated output from genuine git failures.
                let exit_code = if stop_on_stdout_limit && out.stdout_truncated {
                    Some(0)
                } else {
                    out.exit_code
                };
                Ok(RawGitOutput {
                    stdout: out.stdout,
                    stderr: out.stderr,
                    exit_code,
                    truncated: out.stdout_truncated || out.stderr_truncated,
                })
            }
            Err(err) => Err(err),
        }
    }

    /// Executes a `git` command in `cwd` using sanitized non-interactive environment variables.
    pub async fn run(
        &self,
        cwd: &Path,
        base_env: &BTreeMap<String, String>,
        args: &[&str],
        read_only: bool,
        timeout: Duration,
        stdin_bytes: Option<&[u8]>,
    ) -> Result<GitOutput, GitError> {
        self.run_inner(
            cwd,
            base_env,
            args,
            read_only,
            timeout,
            stdin_bytes,
            MAX_GIT_OUTPUT_BYTES,
            false,
            RunControl::default(),
        )
        .await
    }

    /// Executes a `git` command with a caller-specified stdout byte cap, stopping the reader and
    /// terminating `git` immediately once stdout exceeds `max_stdout_bytes`.
    pub async fn run_with_stdout_limit(
        &self,
        cwd: &Path,
        base_env: &BTreeMap<String, String>,
        args: &[&str],
        read_only: bool,
        timeout: Duration,
        max_stdout_bytes: usize,
    ) -> Result<GitOutput, GitError> {
        self.run_inner(
            cwd,
            base_env,
            args,
            read_only,
            timeout,
            None,
            max_stdout_bytes,
            true,
            RunControl::default(),
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_inner(
        &self,
        cwd: &Path,
        base_env: &BTreeMap<String, String>,
        args: &[&str],
        read_only: bool,
        timeout: Duration,
        stdin_bytes: Option<&[u8]>,
        max_stdout_bytes: usize,
        stop_on_stdout_limit: bool,
        mut control: RunControl,
    ) -> Result<GitOutput, GitError> {
        // Git holds progress back for two seconds unless told otherwise.
        let progress_env = [("GIT_PROGRESS_DELAY", OsStr::new("0"))];
        let extra_env: &[(&str, &OsStr)] = if control.stderr_observer.is_some() {
            &progress_env
        } else {
            &[]
        };
        let repo_lock = if read_only {
            None
        } else {
            let key = self.repo_lock_key(cwd).await;
            control.git_dir = Some(key.clone());
            Some(self.lock_for_key(key))
        };
        let mut waiting_cancel = control.cancel.clone();
        let _write_guard = match (&repo_lock, waiting_cancel.as_mut()) {
            (Some(lock), Some(cancel)) => tokio::select! {
                biased;
                () = wait_for_cancel(cancel) => return Err(GitError::Cancelled),
                guard = lock.lock() => Some(guard),
            },
            (Some(lock), None) => Some(lock.lock().await),
            (None, _) => None,
        };
        let result = self
            .execute(
                cwd,
                base_env,
                args,
                read_only,
                timeout,
                stdin_bytes,
                extra_env,
                false,
                max_stdout_bytes,
                stop_on_stdout_limit,
                control,
            )
            .await;
        if !read_only {
            self.metadata_cache.invalidate_for_path(cwd);
        }
        match result {
            Ok(out) => {
                let success = out.success || (stop_on_stdout_limit && out.stdout_truncated);
                let status_code = if stop_on_stdout_limit && out.stdout_truncated {
                    0
                } else {
                    match out.exit_code {
                        Some(code) => code,
                        None => -1,
                    }
                };
                Ok(GitOutput {
                    status_code,
                    success,
                    stdout: out.stdout,
                    stderr: out.stderr,
                    truncated: out.stdout_truncated || out.stderr_truncated,
                })
            }
            Err(err) => Err(err),
        }
    }

    pub(crate) fn apply_sanitized_env(cmd: &mut Command, base_env: &BTreeMap<String, String>) {
        cmd.env_clear();
        for key in ALLOWED_INHERITED_ENV_KEYS {
            if let Some(val) = base_env.get(*key) {
                cmd.env(key, val);
            } else if let Some(val) = std::env::var_os(key) {
                cmd.env(key, val);
            }
        }
        cmd.env("GIT_TERMINAL_PROMPT", "0");
        cmd.env("GIT_ASKPASS", "");
        cmd.env("SSH_ASKPASS", "");
        cmd.env("LC_ALL", "C");
    }

    /// Spawns `git -C <cwd> <args>` with a sanitized environment and bounded output capture.
    #[allow(clippy::too_many_arguments)]
    async fn execute<S: AsRef<OsStr>>(
        &self,
        cwd: &Path,
        base_env: &BTreeMap<String, String>,
        args: &[S],
        read_only: bool,
        timeout: Duration,
        stdin_bytes: Option<&[u8]>,
        extra_env: &[(&str, &OsStr)],
        literal_pathspecs: bool,
        max_stdout_bytes: usize,
        stop_on_stdout_limit: bool,
        control: RunControl,
    ) -> Result<ExecutedGit, GitError> {
        let RunControl {
            stderr_observer,
            mut cancel,
            git_dir,
        } = control;
        let mut cmd = Command::new("git");
        hide_console_window(&mut cmd);
        cmd.arg("-C").arg(cwd).args(args);
        #[cfg(unix)]
        if cancel.is_some() {
            cmd.process_group(0);
        }
        Self::apply_sanitized_env(&mut cmd, base_env);
        for (key, val) in extra_env {
            cmd.env(key, val);
        }
        if literal_pathspecs {
            cmd.env("GIT_LITERAL_PATHSPECS", "1");
        }
        if read_only {
            cmd.env("GIT_OPTIONAL_LOCKS", "0");
        }
        cmd.stdin(if stdin_bytes.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());

        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(err) => return Err(GitError::Io(format!("spawn git: {err}"))),
        };

        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();

        let (trunc_tx, trunc_rx) = tokio::sync::oneshot::channel::<()>();
        let stdout_task = tokio::spawn(async move {
            match stdout_pipe {
                Some(pipe) => {
                    let res = read_bounded(pipe, max_stdout_bytes, stop_on_stdout_limit).await;
                    if stop_on_stdout_limit && matches!(res, Ok((_, true))) {
                        let _ = trunc_tx.send(());
                    }
                    res
                }
                None => Ok((Vec::new(), false)),
            }
        });
        let stderr_task = tokio::spawn(async move {
            match stderr_pipe {
                Some(pipe) => {
                    let observed = ObservedReader {
                        inner: pipe,
                        observer: stderr_observer,
                    };
                    read_bounded(observed, MAX_GIT_OUTPUT_BYTES, false).await
                }
                None => Ok((Vec::new(), false)),
            }
        });

        // Feed stdin only after the output readers are running: Git may stream output while
        // still consuming stdin (e.g. `check-ignore --stdin`), and full pipes would deadlock.
        if let Some(input) = stdin_bytes
            && let Some(mut stdin) = child.stdin.take()
        {
            let write_res = tokio::time::timeout(timeout, stdin.write_all(input)).await;
            drop(stdin);
            let write_err = match write_res {
                Ok(Ok(())) => None,
                Ok(Err(err)) => Some(format!("write git stdin: {err}")),
                Err(_) => Some(format!(
                    "git {} timed out writing stdin after {}ms",
                    describe_args(args),
                    timeout.as_millis()
                )),
            };
            if let Some(message) = write_err {
                #[cfg(windows)]
                if let Some(pid) = child.id() {
                    kill_windows_process_tree(pid).await;
                }
                let _ = child.kill().await;
                return Err(GitError::Io(message));
            }
        }

        let mut was_cancelled = false;
        let wait_res = tokio::time::timeout(timeout, async {
            if let Some(cancel) = cancel.as_mut() {
                tokio::select! {
                    status = child.wait() => status,
                    () = wait_for_cancel(cancel) => {
                        was_cancelled = true;
                        Ok(std::process::ExitStatus::default())
                    }
                }
            } else if stop_on_stdout_limit {
                tokio::select! {
                    status = child.wait() => status,
                    _ = trunc_rx => {
                        // Terminate git immediately once stdout hits the byte cap so large
                        // diffs stop burning CPU and memory.
                        #[cfg(windows)]
                        if let Some(pid) = child.id() {
                            kill_windows_process_tree(pid).await;
                        }
                        let _ = child.kill().await;
                        child.wait().await
                    }
                }
            } else {
                child.wait().await
            }
        })
        .await;
        if was_cancelled {
            // Outside the timeout above, which could otherwise expire and leave Git paused.
            terminate_git_tree(&mut child, git_dir.as_deref()).await;
            return Err(GitError::Cancelled);
        }
        let status = match wait_res {
            Ok(Ok(status)) => status,
            Ok(Err(err)) => return Err(GitError::Io(format!("wait git: {err}"))),
            Err(_) => {
                if cancel.is_some() {
                    terminate_git_tree(&mut child, git_dir.as_deref()).await;
                }
                #[cfg(windows)]
                if let Some(pid) = child.id() {
                    kill_windows_process_tree(pid).await;
                }
                let _ = child.kill().await;
                return Err(GitError::Timeout(format!(
                    "git {} timed out after {}ms",
                    describe_args(args),
                    timeout.as_millis()
                )));
            }
        };

        let (stdout, out_trunc) = match stdout_task.await {
            Ok(Ok(pair)) => pair,
            Ok(Err(err)) => return Err(GitError::Io(format!("read git stdout: {err}"))),
            Err(err) => return Err(GitError::Io(format!("join stdout reader: {err}"))),
        };
        let (stderr, err_trunc) = match stderr_task.await {
            Ok(Ok(pair)) => pair,
            Ok(Err(err)) => return Err(GitError::Io(format!("read git stderr: {err}"))),
            Err(err) => return Err(GitError::Io(format!("join stderr reader: {err}"))),
        };

        Ok(ExecutedGit {
            exit_code: status.code(),
            success: status.success(),
            stdout,
            stderr,
            stdout_truncated: out_trunc,
            stderr_truncated: err_trunc,
        })
    }

    /// Like [`Self::run`] for a command that writes, returning [`GitError::Cancelled`] once
    /// `cancel` fires and the command has stopped.
    pub async fn run_cancellable(
        &self,
        cwd: &Path,
        base_env: &BTreeMap<String, String>,
        args: &[&str],
        timeout: Duration,
        cancel: Option<CancelSignal>,
    ) -> Result<GitOutput, GitError> {
        self.run_inner(
            cwd,
            base_env,
            args,
            false,
            timeout,
            None,
            MAX_GIT_OUTPUT_BYTES,
            false,
            RunControl {
                cancel,
                ..RunControl::default()
            },
        )
        .await
    }

    /// Like [`Self::run_ok`] for a command that checks out files, reporting how far along the
    /// checkout is as a percentage.
    pub(crate) async fn run_ok_with_checkout_progress(
        &self,
        cwd: &Path,
        base_env: &BTreeMap<String, String>,
        args: &[&str],
        timeout: Duration,
        on_percent: Arc<dyn Fn(u8) + Send + Sync>,
        cancel: Option<CancelSignal>,
    ) -> Result<GitOutput, GitError> {
        let out = match self
            .run_inner(
                cwd,
                base_env,
                args,
                false,
                timeout,
                None,
                MAX_GIT_OUTPUT_BYTES,
                false,
                RunControl {
                    stderr_observer: Some(checkout_percent_observer(on_percent)),
                    cancel,
                    ..RunControl::default()
                },
            )
            .await
        {
            Ok(o) => o,
            Err(err) => return Err(err),
        };
        if !out.success {
            let err_msg = strip_checkout_progress(&out.stderr_lossy());
            let detail = if err_msg.is_empty() {
                format!("git {} exited with {}", args.join(" "), out.status_code)
            } else {
                err_msg
            };
            return Err(GitError::CommandFailed(detail));
        }
        Ok(out)
    }

    pub async fn run_ok(
        &self,
        cwd: &Path,
        base_env: &BTreeMap<String, String>,
        args: &[&str],
        read_only: bool,
        timeout: Duration,
    ) -> Result<GitOutput, GitError> {
        let out = match self
            .run(cwd, base_env, args, read_only, timeout, None)
            .await
        {
            Ok(o) => o,
            Err(err) => return Err(err),
        };
        if !out.success {
            let err_msg = out.stderr_lossy().trim().to_string();
            let detail = if err_msg.is_empty() {
                format!("git {} exited with {}", args.join(" "), out.status_code)
            } else {
                err_msg
            };
            return Err(GitError::CommandFailed(detail));
        }
        Ok(out)
    }

    /// Validates a branch/ref name structurally and via `git check-ref-format --branch`.
    pub async fn validate_branch_name(
        &self,
        cwd: &Path,
        base_env: &BTreeMap<String, String>,
        raw_name: &str,
    ) -> Result<String, GitError> {
        let trimmed = raw_name.trim();
        if trimmed.is_empty()
            || trimmed.len() > 255
            || trimmed.starts_with('-')
            || trimmed.starts_with('/')
            || trimmed.ends_with('/')
            || trimmed.ends_with('.')
            || trimmed.ends_with(".lock")
            || trimmed.contains("..")
            || trimmed.contains("@{")
            || trimmed.chars().any(|c| {
                c.is_control()
                    || c.is_whitespace()
                    || matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\')
            })
        {
            return Err(GitError::InvalidRef(format!(
                "invalid branch name '{trimmed}'"
            )));
        }
        let res = match self
            .run(
                cwd,
                base_env,
                &["check-ref-format", "--branch", trimmed],
                true,
                DEFAULT_GIT_READ_TIMEOUT,
                None,
            )
            .await
        {
            Ok(r) => r,
            Err(err) => return Err(err),
        };
        if !res.success {
            return Err(GitError::InvalidRef(format!(
                "git rejected branch name '{trimmed}'"
            )));
        }
        Ok(trimmed.to_string())
    }

    /// Returns cached stable repository metadata (toplevel, git dirs, default branch, and origin
    /// remote URL) for `cwd`, refreshing from Git only on cache miss or invalidation.
    ///
    /// # Errors
    /// Returns [`GitError::NotARepository`] when `cwd` is outside a Git worktree, or I/O/timeout
    /// errors from spawning Git.
    pub async fn repo_metadata(
        &self,
        cwd: &Path,
        base_env: &BTreeMap<String, String>,
    ) -> Result<RepoMetadata, GitError> {
        let canonical_cwd = match dunce::canonicalize(cwd) {
            Ok(p) => p,
            Err(_) => cwd.to_path_buf(),
        };
        if let Some(cached) = self.metadata_cache.get(&canonical_cwd) {
            return Ok(cached);
        }

        let rev_out = match self
            .run(
                &canonical_cwd,
                base_env,
                &[
                    "rev-parse",
                    "--show-toplevel",
                    "--git-dir",
                    "--git-common-dir",
                ],
                true,
                DEFAULT_GIT_READ_TIMEOUT,
                None,
            )
            .await
        {
            Ok(o) => o,
            Err(err) => return Err(err),
        };
        if !rev_out.success {
            return Err(GitError::NotARepository(cwd.display().to_string()));
        }
        let rev_text = rev_out.stdout_lossy();
        let mut lines = rev_text.lines().map(str::trim);
        let (Some(raw_top), Some(raw_gd), Some(raw_common)) =
            (lines.next(), lines.next(), lines.next())
        else {
            return Err(GitError::NotARepository(cwd.display().to_string()));
        };
        if raw_top.is_empty() || raw_gd.is_empty() || raw_common.is_empty() {
            return Err(GitError::NotARepository(cwd.display().to_string()));
        }

        let resolve_path = |raw: &str, base: &Path| -> PathBuf {
            let path = Path::new(raw);
            let joined = if path.is_absolute() {
                path.to_path_buf()
            } else {
                base.join(path)
            };
            match dunce::canonicalize(&joined) {
                Ok(p) => p,
                Err(_) => joined,
            }
        };
        let toplevel = resolve_path(raw_top, &canonical_cwd);
        let git_dir = resolve_path(raw_gd, &canonical_cwd);
        let common_dir = resolve_path(raw_common, &canonical_cwd);

        let before_fingerprint = MetadataFingerprint::capture(&git_dir, &common_dir);

        let (sym_res, local_heads_res, remote_res) = tokio::join!(
            self.run(
                &toplevel,
                base_env,
                &[
                    "symbolic-ref",
                    "--quiet",
                    "--short",
                    "refs/remotes/origin/HEAD",
                ],
                true,
                DEFAULT_GIT_READ_TIMEOUT,
                None,
            ),
            self.run(
                &toplevel,
                base_env,
                &[
                    "for-each-ref",
                    "--format=%(refname:short)",
                    "refs/heads/main",
                    "refs/heads/master",
                ],
                true,
                DEFAULT_GIT_READ_TIMEOUT,
                None,
            ),
            self.run(
                &toplevel,
                base_env,
                &["config", "--get", "remote.origin.url"],
                true,
                DEFAULT_GIT_READ_TIMEOUT,
                None,
            ),
        );

        let default_branch = sym_res
            .ok()
            .filter(|out| out.success)
            .and_then(|out| {
                out.stdout_lossy()
                    .trim()
                    .strip_prefix("origin/")
                    .filter(|name| !name.is_empty())
                    .map(str::to_string)
            })
            .or_else(|| {
                let Some(out) = local_heads_res.ok().filter(|o| o.success) else {
                    return None;
                };
                let text = out.stdout_lossy();
                let mut has_master = false;
                for line in text.lines().map(str::trim) {
                    if line == "main" {
                        return Some("main".to_string());
                    }
                    if line == "master" {
                        has_master = true;
                    }
                }
                if has_master {
                    Some("master".to_string())
                } else {
                    None
                }
            });

        let origin_remote_url = remote_res
            .ok()
            .filter(|out| out.success)
            .map(|out| out.stdout_lossy().trim().to_string())
            .filter(|url| !url.is_empty());

        let metadata = RepoMetadata {
            toplevel: toplevel.clone(),
            git_dir: git_dir.clone(),
            common_dir: common_dir.clone(),
            default_branch,
            origin_remote_url,
        };
        let after_fingerprint = MetadataFingerprint::capture(&git_dir, &common_dir);
        self.metadata_cache.insert_if_unmodified(
            &canonical_cwd,
            &toplevel,
            &metadata,
            before_fingerprint,
            &after_fingerprint,
        );
        Ok(metadata)
    }

    /// Returns canonical repository top-level directory (`--show-toplevel`) if `cwd` is a repo.
    pub async fn repo_root(
        &self,
        cwd: &Path,
        base_env: &BTreeMap<String, String>,
    ) -> Result<PathBuf, GitError> {
        match self.repo_metadata(cwd, base_env).await {
            Ok(meta) => Ok(meta.toplevel),
            Err(err) => Err(err),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;
    use std::pin::Pin;
    use std::task::{Context, Poll};

    use super::*;

    /// Reader that counts total bytes pulled from it so tests can assert early-stop behavior.
    struct CountingReader {
        data: Cursor<Vec<u8>>,
        bytes_read: Arc<AtomicU64>,
    }

    impl AsyncRead for CountingReader {
        fn poll_read(
            mut self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            buf: &mut tokio::io::ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            let mut tmp = [0u8; 4096];
            let max = buf.remaining().min(tmp.len());
            let Some(slice) = tmp.get_mut(..max) else {
                return Poll::Ready(Ok(()));
            };
            match std::io::Read::read(&mut self.data, slice) {
                Ok(n) => {
                    self.bytes_read.fetch_add(n as u64, Ordering::Relaxed);
                    if let Some(filled) = slice.get(..n) {
                        buf.put_slice(filled);
                    }
                    Poll::Ready(Ok(()))
                }
                Err(err) => Poll::Ready(Err(err)),
            }
        }
    }

    /// Stands in for a Git that is told to stop just after it made a lock.
    #[cfg(unix)]
    #[tokio::test]
    async fn stopping_git_waits_until_it_holds_no_lock() {
        let dir = match tempfile::tempdir() {
            Ok(dir) => dir,
            Err(err) => panic!("create folder: {err}"),
        };
        let lock = dir.path().join("packed-refs.lock");
        let spawned = Command::new("sh")
            .args([
                "-c",
                "touch packed-refs.lock; sleep 0.3; rm packed-refs.lock; sleep 60",
            ])
            .current_dir(dir.path())
            .process_group(0)
            .kill_on_drop(true)
            .spawn();
        let mut child = match spawned {
            Ok(child) => child,
            Err(err) => panic!("start command: {err}"),
        };
        for _ in 0..500 {
            if lock.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(lock.exists());

        terminate_git_tree(&mut child, Some(dir.path())).await;
        assert!(!lock.exists());
    }

    #[tokio::test]
    async fn read_bounded_stops_early_and_preserves_exact_boundary() {
        let payload = vec![b'a'; 100 * 1024];
        let counter = Arc::new(AtomicU64::new(0));
        let reader = CountingReader {
            data: Cursor::new(payload.clone()),
            bytes_read: Arc::clone(&counter),
        };
        let res = read_bounded(reader, 1024, true).await;
        let (buf, truncated) = match res {
            Ok(pair) => pair,
            Err(err) => panic!("read_bounded failed: {err}"),
        };
        assert!(truncated);
        assert_eq!(buf.len(), 1024);
        // Must have stopped after the first chunk rather than draining all 100 KiB.
        assert!(counter.load(Ordering::Relaxed) < 16 * 1024);

        // Exact limit should not report truncation.
        let exact = read_bounded(Cursor::new(vec![b'x'; 512]), 512, true).await;
        let (buf_exact, trunc_exact) = match exact {
            Ok(pair) => pair,
            Err(err) => panic!("exact read_bounded failed: {err}"),
        };
        assert!(!trunc_exact);
        assert_eq!(buf_exact.len(), 512);

        // Zero cap reports truncation on non-empty input, and false on empty input.
        let zero_nonempty = read_bounded(Cursor::new(b"hi".to_vec()), 0, true).await;
        assert!(matches!(zero_nonempty, Ok((ref b, true)) if b.is_empty()));
        let zero_empty = read_bounded(Cursor::new(Vec::<u8>::new()), 0, true).await;
        assert!(matches!(zero_empty, Ok((ref b, false)) if b.is_empty()));
    }

    #[test]
    fn checkout_percent_observer_survives_split_chunks_and_errors_drop_progress() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        let mut observe = checkout_percent_observer(Arc::new(move |pct| sink.lock().push(pct)));
        for chunk in [
            "Preparing worktree (new branch 'x')\nUpdating fi",
            "les:   4",
            "% (4/100)\rUpdating files:   4% (4/100)\r",
            "Updating files:  57% (57/100)\rUpdating files:  5",
            "8% (58/100)\rUpdating files: 100% (100/100), done.\n",
        ] {
            observe(chunk.as_bytes());
        }
        assert_eq!(*seen.lock(), vec![4, 57, 100]);
        assert_eq!(
            strip_checkout_progress("Updating files:  10% (1/10)\rfatal: disk full\n"),
            "fatal: disk full"
        );
    }

    #[test]
    fn trim_incomplete_utf8_tail_drops_only_split_sequences() {
        let mut cut_euro = b"hello \xE2\x82".to_vec();
        trim_incomplete_utf8_tail(&mut cut_euro);
        assert_eq!(cut_euro, b"hello ");

        let mut complete_euro = "hello €".as_bytes().to_vec();
        trim_incomplete_utf8_tail(&mut complete_euro);
        assert_eq!(complete_euro, "hello €".as_bytes());

        let mut complete_then_cut = "ab€".as_bytes().to_vec();
        complete_then_cut.extend_from_slice(&[0xF0, 0x9F, 0x98]);
        trim_incomplete_utf8_tail(&mut complete_then_cut);
        assert_eq!(complete_then_cut, "ab€".as_bytes());
    }

    #[test]
    fn prune_unused_repo_locks_drops_only_unheld_entries() {
        let runner = GitRunner::new();
        let active_lock = Arc::new(AsyncMutex::new(()));
        let idle_lock_a = Arc::new(AsyncMutex::new(()));
        let idle_lock_b = Arc::new(AsyncMutex::new(()));
        {
            let mut guard = runner.repo_locks.lock();
            guard.insert(PathBuf::from("/repo/active"), Arc::clone(&active_lock));
            guard.insert(PathBuf::from("/repo/idle-a"), idle_lock_a);
            guard.insert(PathBuf::from("/repo/idle-b"), idle_lock_b);
        }
        let pruned = runner.prune_unused_repo_locks();
        assert_eq!(pruned, 2);
        let remaining = runner.repo_locks.lock();
        assert_eq!(remaining.len(), 1);
        assert!(remaining.contains_key(Path::new("/repo/active")));
        drop(remaining);
        drop(active_lock);
        assert_eq!(runner.prune_unused_repo_locks(), 1);
        assert!(runner.repo_locks.lock().is_empty());
    }

    #[test]
    fn metadata_cache_invalidates_on_git_changes_and_evicts_oldest() {
        let temp = match tempfile::tempdir() {
            Ok(dir) => dir,
            Err(err) => panic!("tempdir: {err}"),
        };
        let git_dir = temp.path().join(".git");
        if let Err(err) = std::fs::create_dir_all(git_dir.join("refs/heads")) {
            panic!("mkdir: {err}");
        }
        if let Err(err) = std::fs::write(git_dir.join("HEAD"), "ref: refs/heads/main\n") {
            panic!("write HEAD: {err}");
        }
        if let Err(err) = std::fs::write(git_dir.join("config"), "[core]\n") {
            panic!("write config: {err}");
        }

        let cache = RepoMetadataCache::new(2);
        let fp = MetadataFingerprint::capture(&git_dir, &git_dir);
        let meta = RepoMetadata {
            toplevel: temp.path().to_path_buf(),
            git_dir: git_dir.clone(),
            common_dir: git_dir.clone(),
            default_branch: Some("main".to_string()),
            origin_remote_url: Some("https://example.com/repo.git".to_string()),
        };
        cache.insert(temp.path().to_path_buf(), meta.clone(), fp.clone());
        assert_eq!(cache.get(temp.path()), Some(meta.clone()));

        // Updating `.git/config` invalidates the fingerprint lazily even without a watcher event.
        if let Err(err) = std::fs::write(
            git_dir.join("config"),
            "[core]\n[remote \"origin\"]\n\turl = https://example.com/new.git\n",
        ) {
            panic!("rewrite config: {err}");
        }
        assert_eq!(cache.get(temp.path()), None);

        // Explicit git-dir invalidation clears all worktrees sharing common_dir.
        let fp2 = MetadataFingerprint::capture(&git_dir, &git_dir);
        let wt_meta = RepoMetadata {
            toplevel: temp.path().join("wt1"),
            git_dir: git_dir.join("worktrees/wt1"),
            common_dir: git_dir.clone(),
            default_branch: Some("main".to_string()),
            origin_remote_url: None,
        };
        cache.insert(temp.path().to_path_buf(), meta.clone(), fp2.clone());
        cache.insert(wt_meta.toplevel.clone(), wt_meta.clone(), fp2.clone());
        assert_eq!(cache.len(), 2);
        cache.invalidate_for_git_dirs(&git_dir, &git_dir);
        assert_eq!(cache.len(), 0);

        // Capacity bound evicts the least-recently-used entry.
        cache.insert(PathBuf::from("/a"), meta.clone(), fp2.clone());
        cache.insert(PathBuf::from("/b"), meta.clone(), fp2.clone());
        cache.insert(PathBuf::from("/c"), meta, fp2);
        assert_eq!(cache.len(), 2);
        assert!(!cache.entries.lock().contains_key(Path::new("/a")));
    }

    #[test]
    fn metadata_cache_skips_insert_when_fingerprint_changes_mid_read() {
        let temp = match tempfile::tempdir() {
            Ok(dir) => dir,
            Err(err) => panic!("tempdir: {err}"),
        };
        let git_dir = temp.path().join(".git");
        if let Err(err) = std::fs::create_dir_all(git_dir.join("refs/heads")) {
            panic!("mkdir: {err}");
        }
        if let Err(err) = std::fs::write(git_dir.join("HEAD"), "ref: refs/heads/main\n") {
            panic!("write HEAD: {err}");
        }
        if let Err(err) = std::fs::write(git_dir.join("config"), "[core]\n") {
            panic!("write config: {err}");
        }

        let cache = RepoMetadataCache::new(4);
        let before_fp = MetadataFingerprint::capture(&git_dir, &git_dir);
        if let Err(err) = std::fs::write(
            git_dir.join("config"),
            "[core]\n[remote \"origin\"]\n\turl = https://example.com/updated.git\n",
        ) {
            panic!("rewrite config: {err}");
        }
        let after_fp = MetadataFingerprint::capture(&git_dir, &git_dir);
        assert_ne!(before_fp, after_fp);

        let stale_meta = RepoMetadata {
            toplevel: temp.path().to_path_buf(),
            git_dir: git_dir.clone(),
            common_dir: git_dir.clone(),
            default_branch: Some("main".to_string()),
            origin_remote_url: None,
        };
        assert!(!cache.insert_if_unmodified(
            temp.path(),
            temp.path(),
            &stale_meta,
            before_fp,
            &after_fp,
        ));
        assert_eq!(cache.len(), 0);
        assert_eq!(cache.get(temp.path()), None);

        // Unmodified fingerprint inserts cleanly.
        assert!(cache.insert_if_unmodified(
            temp.path(),
            temp.path(),
            &stale_meta,
            after_fp.clone(),
            &after_fp,
        ));
        assert_eq!(cache.len(), 1);
        assert_eq!(cache.get(temp.path()), Some(stale_meta));
    }
}
