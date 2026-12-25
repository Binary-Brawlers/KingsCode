//! Debounced worktree + linked gitdir (`HEAD`, `index`, `refs`) watcher
//! driving live VCS status updates over WebSocket subscriptions.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use ignore::WalkBuilder;
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use notify::event::{CreateKind, EventKind, ModifyKind, RenameMode};
use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::{Mutex, RwLock};
use tokio::sync::{broadcast, mpsc};
use tracing::{debug, info, warn};

use crate::runner::GitRunner;

const DEBOUNCE_WINDOW: Duration = Duration::from_millis(200);
/// Least time between two notifications for one worktree. Each notification triggers a
/// status refresh, so steady churn such as a build writing files must not trigger one per
/// debounce window.
const MIN_NOTIFY_INTERVAL: Duration = Duration::from_secs(1);

/// Least time between two folder scans of one worktree.
const RESCAN_INTERVAL: Duration = Duration::from_secs(1);

/// How a worktree that cannot be watched completely stays up to date.
#[derive(Clone, Copy)]
struct FallbackTiming {
    /// Time between two status refreshes.
    refresh: Duration,
    /// Every how many refreshes complete watching is tried again.
    refreshes_per_retry: u32,
}

const FALLBACK_TIMING: FallbackTiming = FallbackTiming {
    refresh: Duration::from_secs(15),
    refreshes_per_retry: 4,
};

/// Bounded, lock-free coalescing signal (capacity 1) from the synchronous `notify` thread to
/// the async debounce task so event bursts never accumulate in an unbounded queue.
#[derive(Clone)]
struct CoalescingSignalSender {
    tx: mpsc::Sender<()>,
}

impl CoalescingSignalSender {
    fn notify(&self) {
        // Capacity is 1: `Full` means a wakeup is already pending, so dropping is exact coalescing.
        let _ = self.tx.try_send(());
    }
}

struct CoalescingSignalReceiver {
    rx: mpsc::Receiver<()>,
}

impl CoalescingSignalReceiver {
    async fn recv(&mut self) -> Option<()> {
        self.rx.recv().await
    }

    fn drain(&mut self) {
        while self.rx.try_recv().is_ok() {}
    }
}

fn coalescing_signal() -> (CoalescingSignalSender, CoalescingSignalReceiver) {
    let (tx, rx) = mpsc::channel(1);
    (
        CoalescingSignalSender { tx },
        CoalescingSignalReceiver { rx },
    )
}

/// Ignore rules from the repository's root `.gitignore` and `info/exclude`, used to drop
/// filesystem events for ignored paths (`node_modules`, `target`, build output) that cannot
/// change `git status`. Nested `.gitignore` files are not read, which only lets more events
/// through. Rebuilt when a `.gitignore` changes.
struct IgnoreRules {
    repo_root: PathBuf,
    exclude_file: Option<PathBuf>,
    matcher: RwLock<Gitignore>,
}

impl IgnoreRules {
    fn new(repo_root: PathBuf, exclude_file: Option<PathBuf>) -> Self {
        let matcher = build_ignore_matcher(&repo_root, exclude_file.as_deref());
        Self {
            repo_root,
            exclude_file,
            matcher: RwLock::new(matcher),
        }
    }

    fn reload(&self) {
        *self.matcher.write() = build_ignore_matcher(&self.repo_root, self.exclude_file.as_deref());
    }

    fn is_ignored(&self, path: &Path) -> bool {
        let Ok(relative) = path.strip_prefix(&self.repo_root) else {
            return false;
        };
        if relative.as_os_str().is_empty() {
            return false;
        }
        // Check parent directories as dirs and the leaf as a file purely in memory first so paths
        // inside ignored directories (including non-existent/deleted files) avoid `stat()` calls.
        let (is_ignore, is_whitelist) = {
            let matcher = self.matcher.read();
            let leaf_as_file = matcher.matched_path_or_any_parents(relative, false);
            (leaf_as_file.is_ignore(), leaf_as_file.is_whitelist())
        };
        if is_ignore {
            return true;
        }
        if is_whitelist {
            return false;
        }
        if !path.is_dir() {
            return false;
        }
        self.matcher
            .read()
            .matched_path_or_any_parents(relative, true)
            .is_ignore()
    }
}

fn build_ignore_matcher(repo_root: &Path, exclude_file: Option<&Path>) -> Gitignore {
    let mut builder = GitignoreBuilder::new(repo_root);
    // Errors only mean a missing or partly invalid file; whatever parsed still applies.
    let _ = builder.add(repo_root.join(".gitignore"));
    if let Some(exclude) = exclude_file {
        let _ = builder.add(exclude);
    }
    match builder.build() {
        Ok(matcher) => matcher,
        Err(_) => Gitignore::empty(),
    }
}

/// Fast-path check rejecting paths inside `.git/objects` using only path components — no `stat`
/// syscalls.
pub(crate) fn has_fast_path_ignored_component(path: &Path) -> bool {
    path.components()
        .zip(path.components().skip(1))
        .any(|(parent, child)| parent.as_os_str() == ".git" && child.as_os_str() == "objects")
}

/// Whether `path` is a transient or no-op Git internal file (`FETCH_HEAD`, `*.lock`) that does
/// not alter what `git status` reports.
fn is_transient_git_file(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    name == "FETCH_HEAD" || name.ends_with(".lock")
}

/// Whether a filesystem event at `path` may change cached repository metadata (`.git/HEAD`,
/// `.git/config`, `.git/packed-refs`, or anything under `.git/refs`).
pub(crate) fn is_metadata_invalidation_path(
    path: &Path,
    git_dir: Option<&Path>,
    common_dir: Option<&Path>,
) -> bool {
    if is_transient_git_file(path) {
        return false;
    }
    let matches_git_root = |dir: &Path| -> bool {
        let Ok(rel) = path.strip_prefix(dir) else {
            return false;
        };
        let mut components = rel.components();
        match components.next() {
            Some(Component::Normal(first)) => matches!(
                first.to_str(),
                Some("HEAD" | "config" | "packed-refs" | "refs")
            ),
            _ => false,
        }
    };
    if git_dir.is_some_and(matches_git_root) || common_dir.is_some_and(matches_git_root) {
        return true;
    }
    path.components()
        .zip(path.components().skip(1))
        .any(|(parent, child)| {
            parent.as_os_str() == ".git"
                && child
                    .as_os_str()
                    .to_str()
                    .is_some_and(|name| matches!(name, "HEAD" | "config" | "packed-refs" | "refs"))
        })
}

/// Whether a filesystem event for `path` can change what `git status` reports.
fn is_relevant_event_path(
    path: &Path,
    git_dirs: &[PathBuf],
    git_object_dirs: &[PathBuf],
    ignore_rules: Option<&IgnoreRules>,
) -> bool {
    // Object and pack writes churn during fetches and commits; HEAD, index and refs carry the change.
    if git_object_dirs.iter().any(|dir| path.starts_with(dir)) {
        return false;
    }
    if has_fast_path_ignored_component(path) {
        return false;
    }
    if git_dirs.iter().any(|dir| path.starts_with(dir)) {
        return !is_transient_git_file(path);
    }
    match ignore_rules {
        Some(rules) => !rules.is_ignored(path),
        None => true,
    }
}

/// Linux watches one folder at a time and allows a user only so many. Elsewhere one watch covers
/// a whole tree.
const WATCHES_EACH_FOLDER: bool = cfg!(target_os = "linux");

/// The filesystem watches of one worktree.
struct WorktreeWatch {
    root: PathBuf,
    git_dirs: Vec<(PathBuf, RecursiveMode)>,
    on_event: Arc<dyn Fn(Result<Event, notify::Error>) + Send + Sync>,
    /// `None` until the system lets one be created. Never locked by `on_event`.
    watcher: Mutex<Option<RecommendedWatcher>>,
    /// The watched worktree folders, when each has its own watch. `on_event` removes folders
    /// that are gone, so this lock must not be held while calling into `watcher`.
    folders: Arc<Mutex<HashSet<PathBuf>>>,
    max_folders: Arc<AtomicUsize>,
    closed: AtomicBool,
}

impl WorktreeWatch {
    /// Brings the watches in line with the folders on disk. Returns why some changes may go
    /// unnoticed, or `None` when everything that matters is watched. Blocks on the filesystem.
    fn sync(&self) -> Option<String> {
        let mut slot = self.watcher.lock();
        let mut limited = None;
        if slot.is_none() {
            // Git tracks a symlink as a link, so what it points to never changes `git status`.
            // Following links also never finishes in practice when packages link to each other
            // in circles, as pnpm workspaces do.
            let config = Config::default().with_follow_symlinks(false);
            let on_event = Arc::clone(&self.on_event);
            let mut watcher = match RecommendedWatcher::new(move |event| on_event(event), config) {
                Ok(watcher) => watcher,
                Err(err) => return Some(format!("create fs watcher: {err}")),
            };
            if !WATCHES_EACH_FOLDER
                && let Err(err) = watcher.watch(&self.root, RecursiveMode::Recursive)
            {
                return Some(format!("watch worktree: {err}"));
            }
            for (dir, mode) in &self.git_dirs {
                if let Err(err) = watcher.watch(dir, *mode) {
                    debug!(path = %dir.display(), error = %err, "failed to watch auxiliary git dir");
                    if is_watch_limit(&err) {
                        limited = Some(err.to_string());
                    }
                }
            }
            self.folders.lock().clear();
            *slot = Some(watcher);
        }
        if !WATCHES_EACH_FOLDER {
            return limited;
        }
        let Some(watcher) = slot.as_mut() else {
            return limited;
        };

        let wanted = self.folders_to_watch();
        let unwanted: Vec<PathBuf> = {
            let folders = self.folders.lock();
            folders.difference(&wanted).cloned().collect()
        };
        for folder in unwanted {
            self.folders.lock().remove(&folder);
            // Fails when the folder is gone, which already ended its watch.
            let _ = watcher.unwatch(&folder);
        }
        for folder in wanted {
            if self.closed.load(Ordering::SeqCst) {
                return None;
            }
            {
                let mut folders = self.folders.lock();
                if folders.contains(&folder) {
                    continue;
                }
                if folders.len() >= self.max_folders.load(Ordering::SeqCst) {
                    return Some("too many folders to watch".to_string());
                }
                // Recorded first: were it deleted right after, `on_event` must find it here.
                folders.insert(folder.clone());
            }
            if let Err(err) = watcher.watch(&folder, RecursiveMode::NonRecursive) {
                self.folders.lock().remove(&folder);
                if is_watch_limit(&err) {
                    return Some(err.to_string());
                }
                // Other folders disappear or cannot be read; Git cannot read those either.
                if folder == self.root {
                    limited = Some(err.to_string());
                }
            }
        }
        limited
    }

    /// The worktree's folders whose files can change `git status`: not ignored ones, which hold
    /// most folders of a typical project (`node_modules`, `target`).
    fn folders_to_watch(&self) -> HashSet<PathBuf> {
        let mut walk = WalkBuilder::new(&self.root);
        walk.standard_filters(false)
            .parents(true)
            .git_ignore(true)
            .git_exclude(true)
            .follow_links(false)
            .filter_entry(|entry| entry.depth() == 0 || entry.file_name() != ".git");
        let mut folders = HashSet::from([self.root.clone()]);
        for entry in walk.build() {
            if self.closed.load(Ordering::SeqCst) {
                break;
            }
            if let Ok(entry) = entry
                && entry.file_type().is_some_and(|kind| kind.is_dir())
            {
                folders.insert(entry.into_path());
            }
        }
        folders
    }
}

fn is_watch_limit(err: &notify::Error) -> bool {
    match &err.kind {
        notify::ErrorKind::MaxFilesWatch => true,
        notify::ErrorKind::Io(err) => err.kind() == std::io::ErrorKind::StorageFull,
        _ => false,
    }
}

/// Keeps `folders` in step with folders that go away, and returns whether the worktree must be
/// scanned for folders that appeared.
fn needs_folder_scan(
    event: &Event,
    folders: &Mutex<HashSet<PathBuf>>,
    ignore_rules: Option<&IgnoreRules>,
) -> bool {
    if event.need_rescan() {
        // Events were lost, so any of these watches may be gone. Watching twice is harmless.
        folders.lock().clear();
        return true;
    }
    let is_ignored = |path: &PathBuf| ignore_rules.is_some_and(|rules| rules.is_ignored(path));
    match event.kind {
        EventKind::Remove(_) => {
            let mut folders = folders.lock();
            for path in &event.paths {
                folders.remove(path);
            }
            false
        }
        EventKind::Modify(ModifyKind::Name(RenameMode::From)) => {
            let mut folders = folders.lock();
            for path in &event.paths {
                if folders.contains(path) {
                    folders.retain(|folder| !folder.starts_with(path));
                }
            }
            false
        }
        EventKind::Create(CreateKind::Folder) => event.paths.iter().any(|path| !is_ignored(path)),
        // Editors save by renaming a file into place, which must not cost a scan.
        EventKind::Modify(ModifyKind::Name(RenameMode::To)) => event
            .paths
            .iter()
            .any(|path| path.is_dir() && !is_ignored(path)),
        _ => false,
    }
}

/// Scans for new folders when asked to. While the worktree cannot be watched completely, also
/// refreshes its status now and then, so it is late instead of wrong.
async fn keep_watching(
    watch: Arc<WorktreeWatch>,
    mut rescan_rx: CoalescingSignalReceiver,
    signal_tx: CoalescingSignalSender,
    mut is_limited: bool,
    timing: FallbackTiming,
) {
    let mut refreshes: u32 = 0;
    loop {
        if is_limited {
            tokio::select! {
                asked = rescan_rx.recv() => {
                    if asked.is_none() {
                        return;
                    }
                }
                () = tokio::time::sleep(timing.refresh) => {
                    signal_tx.notify();
                    refreshes = refreshes.saturating_add(1);
                    if refreshes < timing.refreshes_per_retry {
                        continue;
                    }
                }
            }
        } else if rescan_rx.recv().await.is_none() {
            return;
        }
        refreshes = 0;
        rescan_rx.drain();
        let scanned = Arc::clone(&watch);
        let Ok(limited) = tokio::task::spawn_blocking(move || scanned.sync()).await else {
            return;
        };
        // Files may have changed in a new folder before it was watched.
        signal_tx.notify();
        if limited.is_some() != is_limited {
            is_limited = limited.is_some();
            log_limit(&watch, limited.as_deref());
        }
        tokio::time::sleep(RESCAN_INTERVAL).await;
    }
}

fn log_limit(watch: &WorktreeWatch, limited: Option<&str>) {
    let folders = watch.folders.lock().len();
    match limited {
        Some(reason) => warn!(
            path = %watch.root.display(),
            folders,
            reason,
            "cannot watch every folder; refreshing the Git status periodically instead"
        ),
        None => info!(path = %watch.root.display(), folders, "watching every folder again"),
    }
}

struct WatchedEntry {
    watch: Arc<WorktreeWatch>,
    tasks: [tokio::task::JoinHandle<()>; 2],
    ref_count: usize,
}

impl Drop for WatchedEntry {
    fn drop(&mut self) {
        // A scan cannot be aborted, so it stops at its next folder.
        self.watch.closed.store(true, Ordering::SeqCst);
        for task in &self.tasks {
            task.abort();
        }
    }
}

/// Ref-counted pause registry keyed by canonical worktree path.
type PauseMap = Arc<Mutex<HashMap<PathBuf, usize>>>;

pub fn normalize_watch_path(path: &Path) -> PathBuf {
    match dunce::canonicalize(path) {
        Ok(p) => p,
        Err(_) => path.to_path_buf(),
    }
}

/// A watch is paused when any paused path overlaps it: equal to, inside, or containing the
/// watched worktree, so pausing a repo root also silences watchers on its subdirectories.
fn is_path_paused(paused: &PauseMap, watch_path: &Path) -> bool {
    paused.lock().iter().any(|(paused_path, count)| {
        *count > 0 && (watch_path.starts_with(paused_path) || paused_path.starts_with(watch_path))
    })
}

/// Suppresses `vcs.*` change notifications for a worktree while alive (e.g. during a
/// checkpoint capture or rollback). Dropping it resumes notifications; changes observed while
/// paused are coalesced into a single notification after the last guard drops.
#[must_use = "notifications resume as soon as the guard is dropped"]
pub struct WatcherPauseGuard {
    paused: PauseMap,
    key: PathBuf,
}

impl Drop for WatcherPauseGuard {
    fn drop(&mut self) {
        let mut guard = self.paused.lock();
        let remaining = match guard.get_mut(&self.key) {
            Some(count) => {
                *count = count.saturating_sub(1);
                *count
            }
            None => 0,
        };
        if remaining == 0 {
            guard.remove(&self.key);
        }
    }
}

/// Manages ref-counted filesystem + gitdir watchers keyed by normalized `cwd`.
pub struct WorkspaceWatcher {
    watched: Mutex<HashMap<String, WatchedEntry>>,
    tx: broadcast::Sender<String>,
    paused: PauseMap,
    max_folders: Arc<AtomicUsize>,
    fallback_timing: FallbackTiming,
}

impl Default for WorkspaceWatcher {
    fn default() -> Self {
        Self::new()
    }
}

impl WorkspaceWatcher {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(256);
        Self {
            watched: Mutex::new(HashMap::new()),
            tx,
            paused: Arc::new(Mutex::new(HashMap::new())),
            max_folders: Arc::new(AtomicUsize::new(usize::MAX)),
            fallback_timing: FALLBACK_TIMING,
        }
    }

    /// Pauses change notifications for `cwd` until the returned guard is dropped.
    /// Pauses nest: notifications resume only after every guard for the path is dropped.
    pub fn pause(&self, cwd: &Path) -> WatcherPauseGuard {
        let key = normalize_watch_path(cwd);
        {
            let mut guard = self.paused.lock();
            let count = guard.entry(key.clone()).or_insert(0);
            *count = count.saturating_add(1);
        }
        WatcherPauseGuard {
            paused: Arc::clone(&self.paused),
            key,
        }
    }

    /// Returns whether notifications for `cwd` are currently suppressed by a pause guard.
    pub fn is_paused(&self, cwd: &Path) -> bool {
        is_path_paused(&self.paused, &normalize_watch_path(cwd))
    }

    pub fn subscribe(&self) -> broadcast::Receiver<String> {
        self.tx.subscribe()
    }

    /// The folders currently watched (normalized `cwd` keys).
    pub fn watched_keys(&self) -> Vec<String> {
        self.watched.lock().keys().cloned().collect()
    }

    /// Adds a reference to an existing watch, returning whether there was one.
    fn retain_existing(&self, key: &str) -> bool {
        match self.watched.lock().get_mut(key) {
            Some(existing) => {
                existing.ref_count = existing.ref_count.saturating_add(1);
                true
            }
            None => false,
        }
    }

    /// Starts (or increments ref-count for) watching `cwd` plus its gitdir & `refs`.
    pub async fn watch(
        &self,
        runner: &GitRunner,
        cwd: &str,
        base_env: &BTreeMap<String, String>,
    ) -> Result<String, crate::GitError> {
        let canon = match dunce::canonicalize(cwd.trim()) {
            Ok(p) => p,
            Err(err) => {
                return Err(crate::GitError::NotFound(format!(
                    "watch path '{}': {err}",
                    cwd.trim()
                )));
            }
        };
        let key = canon.to_string_lossy().into_owned();

        // Discover linked gitdir / common git dir / repo root via the cached metadata lookup
        // before acquiring the watcher mutex across an await.
        let mut extra_dirs: Vec<(PathBuf, RecursiveMode)> = Vec::new();
        let mut git_dir_for_cache: Option<PathBuf> = None;
        let mut common_dir_for_cache: Option<PathBuf> = None;
        let mut ignore_rules: Option<Arc<IgnoreRules>> = None;

        if let Ok(meta) = runner.repo_metadata(&canon, base_env).await {
            if meta.git_dir.exists() {
                extra_dirs.push((meta.git_dir.clone(), RecursiveMode::NonRecursive));
                let refs_dir = meta.git_dir.join("refs");
                if refs_dir.exists() {
                    extra_dirs.push((refs_dir, RecursiveMode::Recursive));
                }
            }
            let common_refs = meta.common_dir.join("refs");
            if common_refs.exists() && meta.common_dir != meta.git_dir {
                extra_dirs.push((common_refs, RecursiveMode::Recursive));
            }
            if meta.common_dir != meta.git_dir && meta.common_dir.exists() {
                // Watch common_dir non-recursively so changes to shared `config` or `packed-refs`
                // invalidate cached metadata and refresh worktree status.
                extra_dirs.push((meta.common_dir.clone(), RecursiveMode::NonRecursive));
            }
            let exclude_file = Some(meta.common_dir.join("info").join("exclude"));
            ignore_rules = Some(Arc::new(IgnoreRules::new(meta.toplevel, exclude_file)));
            git_dir_for_cache = Some(meta.git_dir);
            common_dir_for_cache = Some(meta.common_dir);
        }

        let git_dirs: Vec<PathBuf> = extra_dirs.iter().map(|(dir, _)| dir.clone()).collect();
        let git_object_dirs: Vec<PathBuf> =
            git_dirs.iter().map(|dir| dir.join("objects")).collect();
        let metadata_cache = runner.metadata_cache_handle();

        if self.retain_existing(&key) {
            return Ok(key);
        }

        let (signal_tx, mut signal_rx) = coalescing_signal();
        let (rescan_tx, rescan_rx) = coalescing_signal();
        let folders = Arc::new(Mutex::new(HashSet::new()));
        let refresh_tx = signal_tx.clone();
        let watched_folders = Arc::clone(&folders);
        let watch_root_for_cb = canon.clone();
        let handle_event = move |res: Result<Event, notify::Error>| {
            // Linux reports opening and closing a file as events too. Reads never change
            // `git status`, and reacting to them would loop: reloading `.gitignore` opens it.
            if let Ok(event) = res
                && !event.kind.is_access()
            {
                let is_ignore_change = event
                    .paths
                    .iter()
                    .any(|p| p.file_name().is_some_and(|name| name == ".gitignore"));
                if is_ignore_change && let Some(rules) = ignore_rules.as_deref() {
                    rules.reload();
                }
                if WATCHES_EACH_FOLDER
                    && (needs_folder_scan(&event, &watched_folders, ignore_rules.as_deref())
                        || is_ignore_change)
                {
                    rescan_tx.notify();
                }
                if event.paths.iter().any(|p| {
                    is_metadata_invalidation_path(
                        p,
                        git_dir_for_cache.as_deref(),
                        common_dir_for_cache.as_deref(),
                    )
                }) {
                    match (
                        git_dir_for_cache.as_deref(),
                        common_dir_for_cache.as_deref(),
                    ) {
                        (Some(gd), Some(cd)) => metadata_cache.invalidate_for_git_dirs(gd, cd),
                        _ => metadata_cache.invalidate_for_path(&watch_root_for_cb),
                    }
                }
                let relevant = event.paths.iter().any(|p| {
                    is_relevant_event_path(p, &git_dirs, &git_object_dirs, ignore_rules.as_deref())
                });
                if relevant {
                    signal_tx.notify();
                }
            }
        };

        // Linux adds a watch for every folder before this returns, which takes a while in a large
        // worktree. Neither the async runtime nor the `watched` lock may wait on it.
        let watch = Arc::new(WorktreeWatch {
            root: canon.clone(),
            git_dirs: extra_dirs,
            on_event: Arc::new(handle_event),
            watcher: Mutex::new(None),
            folders,
            max_folders: Arc::clone(&self.max_folders),
            closed: AtomicBool::new(false),
        });
        let started = Arc::clone(&watch);
        let limited = match tokio::task::spawn_blocking(move || started.sync()).await {
            Ok(limited) => limited,
            Err(err) => return Err(crate::GitError::Io(format!("start fs watcher: {err}"))),
        };

        let mut guard = self.watched.lock();
        // Another caller may have started watching this folder in the meantime.
        if let Some(existing) = guard.get_mut(&key) {
            existing.ref_count = existing.ref_count.saturating_add(1);
            return Ok(key);
        }
        if limited.is_some() {
            log_limit(&watch, limited.as_deref());
        }
        let watch_task = tokio::spawn(keep_watching(
            Arc::clone(&watch),
            rescan_rx,
            refresh_tx,
            limited.is_some(),
            self.fallback_timing,
        ));

        let tx_out = self.tx.clone();
        let notify_key = key.clone();
        let paused = Arc::clone(&self.paused);
        let watch_path = canon.clone();
        let debounce_task = tokio::spawn(async move {
            let mut last_notified_at: Option<tokio::time::Instant> = None;
            while signal_rx.recv().await.is_some() {
                tokio::time::sleep(DEBOUNCE_WINDOW).await;
                if let Some(last) = last_notified_at {
                    tokio::time::sleep_until(last + MIN_NOTIFY_INTERVAL).await;
                }
                signal_rx.drain();
                // Hold notifications while a checkpoint/rollback/fetch pauses this worktree so
                // clients never refresh mid-transaction; emit one coalesced refresh once resumed.
                while is_path_paused(&paused, &watch_path) {
                    tokio::time::sleep(DEBOUNCE_WINDOW).await;
                    signal_rx.drain();
                }
                last_notified_at = Some(tokio::time::Instant::now());
                let _ = tx_out.send(notify_key.clone());
            }
        });

        guard.insert(
            key.clone(),
            WatchedEntry {
                watch,
                tasks: [debounce_task, watch_task],
                ref_count: 1,
            },
        );
        Ok(key)
    }

    pub fn unwatch(&self, normalized_key: &str) {
        let mut guard = self.watched.lock();
        let should_remove = match guard.get_mut(normalized_key) {
            Some(entry) => {
                entry.ref_count = entry.ref_count.saturating_sub(1);
                entry.ref_count == 0
            }
            None => false,
        };
        if should_remove {
            guard.remove(normalized_key);
        }
    }

    pub fn shutdown_all(&self) {
        self.watched.lock().clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok<T, E: std::fmt::Display>(result: Result<T, E>) -> T {
        match result {
            Ok(value) => value,
            Err(err) => panic!("{err}"),
        }
    }

    /// A repository with a watched `src/deep` and `.config`, and ignored folders at two levels.
    fn repo_with_folders() -> (tempfile::TempDir, PathBuf) {
        let repo = ok(tempfile::tempdir());
        let root = ok(dunce::canonicalize(repo.path()));
        for dir in ["src/deep", ".config", "node_modules/pkg/lib", "app/out/js"] {
            ok(std::fs::create_dir_all(root.join(dir)));
        }
        ok(std::fs::write(root.join(".gitignore"), "node_modules/\n"));
        ok(std::fs::write(root.join("app/.gitignore"), "out/\n"));
        let init = std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(&root)
            .status();
        assert!(ok(init).success());
        (repo, root)
    }

    async fn start(watcher: &WorkspaceWatcher, root: &Path) -> String {
        let runner = GitRunner::new();
        let cwd = root.to_string_lossy().into_owned();
        ok(watcher.watch(&runner, &cwd, &BTreeMap::new()).await)
    }

    #[cfg(target_os = "linux")]
    fn watched(watcher: &WorkspaceWatcher, root: &Path, key: &str) -> Vec<String> {
        let guard = watcher.watched.lock();
        let Some(entry) = guard.get(key) else {
            return Vec::new();
        };
        let mut folders: Vec<String> = entry
            .watch
            .folders
            .lock()
            .iter()
            .filter_map(|folder| folder.strip_prefix(root).ok())
            .map(|folder| folder.to_string_lossy().into_owned())
            .collect();
        folders.sort();
        folders
    }

    #[cfg(target_os = "linux")]
    async fn wait_until_watched(watcher: &WorkspaceWatcher, root: &Path, key: &str, want: &[&str]) {
        for _ in 0..200 {
            if watched(watcher, root, key) == want {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("watching {:?}, not {want:?}", watched(watcher, root, key));
    }

    /// Waits for earlier notifications to end, then checks that writing `file` causes one.
    #[cfg(target_os = "linux")]
    async fn assert_write_notifies(rx: &mut broadcast::Receiver<String>, file: PathBuf) {
        while let Ok(Ok(_)) = tokio::time::timeout(Duration::from_millis(1600), rx.recv()).await {}
        ok(std::fs::write(&file, "changed"));
        let notified = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await;
        assert!(matches!(notified, Ok(Ok(_))), "missed {}", file.display());
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn watches_only_folders_that_matter_and_follows_them_as_they_change() {
        let (_repo, root) = repo_with_folders();
        let watcher = WorkspaceWatcher::new();
        let mut rx = watcher.subscribe();
        let key = start(&watcher, &root).await;
        assert_eq!(
            watched(&watcher, &root, &key),
            ["", ".config", "app", "src", "src/deep"]
        );

        ok(std::fs::create_dir_all(root.join("new/a/b")));
        let with_new = [
            "", ".config", "app", "new", "new/a", "new/a/b", "src", "src/deep",
        ];
        wait_until_watched(&watcher, &root, &key, &with_new).await;
        assert_write_notifies(&mut rx, root.join("new/a/b/file.txt")).await;

        ok(std::fs::rename(root.join("new"), root.join("moved")));
        let moved = [
            "",
            ".config",
            "app",
            "moved",
            "moved/a",
            "moved/a/b",
            "src",
            "src/deep",
        ];
        wait_until_watched(&watcher, &root, &key, &moved).await;
        assert_write_notifies(&mut rx, root.join("moved/a/b/file.txt")).await;

        // Deleted and made again under the same name: the old watch ended with the old folder.
        ok(std::fs::remove_dir_all(root.join("moved")));
        wait_until_watched(
            &watcher,
            &root,
            &key,
            &["", ".config", "app", "src", "src/deep"],
        )
        .await;
        ok(std::fs::create_dir(root.join("moved")));
        let again = ["", ".config", "app", "moved", "src", "src/deep"];
        wait_until_watched(&watcher, &root, &key, &again).await;
        assert_write_notifies(&mut rx, root.join("moved/file.txt")).await;

        ok(std::fs::write(root.join("app/.gitignore"), "nothing\n"));
        ok(std::fs::write(
            root.join(".gitignore"),
            "node_modules/\nsrc/\n",
        ));
        let reignored = ["", ".config", "app", "app/out", "app/out/js", "moved"];
        wait_until_watched(&watcher, &root, &key, &reignored).await;
        assert_write_notifies(&mut rx, root.join("app/out/js/file.txt")).await;
        watcher.unwatch(&key);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn stays_up_to_date_when_not_every_folder_can_be_watched() {
        let (_repo, root) = repo_with_folders();
        let mut watcher = WorkspaceWatcher::new();
        watcher.fallback_timing = FallbackTiming {
            refresh: Duration::from_millis(300),
            refreshes_per_retry: 2,
        };
        watcher.max_folders.store(2, Ordering::SeqCst);
        let mut rx = watcher.subscribe();
        let key = start(&watcher, &root).await;
        assert_eq!(watched(&watcher, &root, &key).len(), 2);
        // Nothing changes on disk, yet the status keeps being refreshed.
        for _ in 0..3 {
            let refreshed = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await;
            assert!(matches!(refreshed, Ok(Ok(_))), "no periodic refresh");
        }

        watcher.max_folders.store(usize::MAX, Ordering::SeqCst);
        let all = ["", ".config", "app", "src", "src/deep"];
        wait_until_watched(&watcher, &root, &key, &all).await;
        while let Ok(Ok(_)) = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await {}
        assert_write_notifies(&mut rx, root.join("src/deep/file.txt")).await;
        watcher.unwatch(&key);
    }

    #[tokio::test]
    async fn stops_everything_when_the_last_user_leaves() {
        let (_repo, root) = repo_with_folders();
        let watcher = WorkspaceWatcher::new();
        let (first, second) = tokio::join!(start(&watcher, &root), start(&watcher, &root));
        assert_eq!(first, second);
        let watch = match watcher.watched.lock().get(&first) {
            Some(entry) => Arc::downgrade(&entry.watch),
            None => panic!("not watched"),
        };
        watcher.unwatch(&first);
        assert!(watch.upgrade().is_some(), "the second user still watches");
        watcher.unwatch(&first);
        for _ in 0..200 {
            if watch.upgrade().is_none() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the watch outlived its last user");
    }

    #[test]
    fn ignored_paths_are_not_relevant_but_git_dir_and_tracked_paths_are() {
        let repo = match tempfile::tempdir() {
            Ok(dir) => dir,
            Err(err) => panic!("tempdir: {err}"),
        };
        let root = repo.path().to_path_buf();
        let git_dir = root.join(".git");
        for dir in [
            git_dir.join("info"),
            root.join("node_modules/pkg"),
            root.join("src"),
        ] {
            if let Err(err) = std::fs::create_dir_all(&dir) {
                panic!("create {}: {err}", dir.display());
            }
        }
        if let Err(err) = std::fs::write(root.join(".gitignore"), "node_modules/\n*.log\n") {
            panic!("write .gitignore: {err}");
        }
        if let Err(err) = std::fs::write(git_dir.join("info/exclude"), "scratch/\n") {
            panic!("write exclude: {err}");
        }
        let rules = IgnoreRules::new(root.clone(), Some(git_dir.join("info/exclude")));
        let git_dirs = vec![git_dir.clone()];
        let git_object_dirs = vec![git_dir.join("objects")];
        let relevant = |path: PathBuf| {
            is_relevant_event_path(&path, &git_dirs, &git_object_dirs, Some(&rules))
        };

        assert!(!relevant(root.join("node_modules")));
        assert!(!relevant(root.join("node_modules/pkg/index.js")));
        assert!(!relevant(root.join("build.log")));
        assert!(!relevant(root.join("scratch/notes.txt")));
        assert!(!relevant(git_dir.join("objects/ab/cdef")));
        assert!(!relevant(git_dir.join("FETCH_HEAD")));
        assert!(!relevant(git_dir.join("index.lock")));
        assert!(relevant(root.join("src/main.rs")));
        assert!(relevant(root.join(".gitignore")));
        assert!(relevant(git_dir.join("index")));
        assert!(relevant(git_dir.join("HEAD")));

        // A new rule applies once the rules are reloaded after `.gitignore` changes.
        if let Err(err) = std::fs::write(root.join(".gitignore"), "node_modules/\n*.log\nsrc/\n") {
            panic!("rewrite .gitignore: {err}");
        }
        rules.reload();
        assert!(!relevant(root.join("src/main.rs")));
    }

    #[test]
    fn tracked_build_target_dist_paths_are_relevant_when_not_gitignored() {
        let repo = match tempfile::tempdir() {
            Ok(dir) => dir,
            Err(err) => panic!("tempdir: {err}"),
        };
        let root = repo.path().to_path_buf();
        let git_dir = root.join(".git");
        if let Err(err) = std::fs::create_dir_all(&git_dir) {
            panic!("create .git: {err}");
        }
        if let Err(err) = std::fs::write(root.join(".gitignore"), "*.log\n") {
            panic!("write .gitignore: {err}");
        }
        let rules = IgnoreRules::new(root.clone(), None);
        let git_dirs = vec![git_dir.clone()];
        let git_object_dirs = vec![git_dir.join("objects")];
        let relevant = |rel: &str| {
            is_relevant_event_path(&root.join(rel), &git_dirs, &git_object_dirs, Some(&rules))
        };

        for tracked in [
            "scripts/build/ci.sh",
            "src/target/mod.rs",
            "scripts/build",
            "dist/bundle.js",
        ] {
            assert!(relevant(tracked), "expected {tracked} to be relevant");
        }
    }

    #[test]
    fn gitignore_rejects_heavy_paths_without_existing_on_disk() {
        let repo = match tempfile::tempdir() {
            Ok(dir) => dir,
            Err(err) => panic!("tempdir: {err}"),
        };
        let root = repo.path().to_path_buf();
        let git_dir = root.join(".git");
        if let Err(err) = std::fs::create_dir_all(&git_dir) {
            panic!("create .git: {err}");
        }
        if let Err(err) = std::fs::write(
            root.join(".gitignore"),
            "node_modules/\ntarget/\ndist/\n.next/\nbuild/\n",
        ) {
            panic!("write .gitignore: {err}");
        }
        let rules = IgnoreRules::new(root.clone(), None);
        let git_dirs = vec![git_dir.clone()];
        let git_object_dirs = vec![git_dir.join("objects")];
        let relevant = |rel: &str| {
            is_relevant_event_path(&root.join(rel), &git_dirs, &git_object_dirs, Some(&rules))
        };

        for ignored in [
            "node_modules/pkg/index.js",
            "target/debug/deps/libfoo.rlib",
            "dist/bundle.js",
            ".next/cache/chunk.js",
            "build/output.o",
            "packages/web/node_modules/react/index.js",
        ] {
            assert!(
                !relevant(ignored),
                "expected {ignored} to be rejected from .gitignore without disk stat"
            );
        }
    }

    #[test]
    fn fast_path_filter_rejects_git_objects_only() {
        let root = Path::new("/tmp/build/my-repo");
        assert!(has_fast_path_ignored_component(
            &root.join(".git/objects/pack/pack-123.idx"),
        ));
        for allowed in [
            "src/main.rs",
            "build.rs",
            "scripts/build/ci.sh",
            "src/target/mod.rs",
            "dist/bundle.js",
            ".git/HEAD",
        ] {
            assert!(
                !has_fast_path_ignored_component(&root.join(allowed)),
                "did not expect fast-path ignore for {allowed}"
            );
        }
    }

    #[test]
    fn metadata_invalidation_path_matches_head_config_and_refs_only() {
        let git_dir = Path::new("/repo/.git/worktrees/wt1");
        let common_dir = Path::new("/repo/.git");
        assert!(is_metadata_invalidation_path(
            &git_dir.join("HEAD"),
            Some(git_dir),
            Some(common_dir)
        ));
        assert!(is_metadata_invalidation_path(
            &common_dir.join("config"),
            Some(git_dir),
            Some(common_dir)
        ));
        assert!(is_metadata_invalidation_path(
            &common_dir.join("refs/heads/main"),
            Some(git_dir),
            Some(common_dir)
        ));
        assert!(is_metadata_invalidation_path(
            &common_dir.join("packed-refs"),
            Some(git_dir),
            Some(common_dir)
        ));
        assert!(!is_metadata_invalidation_path(
            &git_dir.join("index"),
            Some(git_dir),
            Some(common_dir)
        ));
        assert!(!is_metadata_invalidation_path(
            &common_dir.join("objects/ab/cdef"),
            Some(git_dir),
            Some(common_dir)
        ));
        assert!(!is_metadata_invalidation_path(
            &common_dir.join("FETCH_HEAD"),
            Some(git_dir),
            Some(common_dir)
        ));
        assert!(!is_metadata_invalidation_path(
            &common_dir.join("config.lock"),
            Some(git_dir),
            Some(common_dir)
        ));
        assert!(!is_metadata_invalidation_path(
            Path::new("/repo/src/lib.rs"),
            Some(git_dir),
            Some(common_dir)
        ));
    }

    #[tokio::test]
    async fn coalescing_signal_collapses_bursts_to_single_wakeup() {
        let (tx, mut rx) = coalescing_signal();
        for _ in 0..10_000 {
            tx.notify();
        }
        assert_eq!(rx.recv().await, Some(()));
        // Channel must now be empty because all 10,000 bursts collapsed into slot 1.
        assert!(
            tokio::time::timeout(Duration::from_millis(20), rx.recv())
                .await
                .is_err()
        );
        // Subsequent notify after drain wakes cleanly, and dropping sender closes receiver.
        tx.notify();
        rx.drain();
        tx.notify();
        assert_eq!(rx.recv().await, Some(()));
        drop(tx);
        assert_eq!(rx.recv().await, None);
    }
}
