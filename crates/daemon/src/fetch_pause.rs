//! Keeps background `git fetch` away from a project while it is being copied to another machine.
//! A fetch rewrites `FETCH_HEAD` and remote refs even when nothing new arrived, which the copy
//! cannot tell from the user changing files.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use parking_lot::Mutex;
use tokio::sync::Notify;

#[derive(Default)]
struct Inner {
    /// Folders being copied, with how many copies each has.
    paused: HashMap<PathBuf, usize>,
    /// Shared Git directories a fetch is writing to right now.
    fetching: HashMap<PathBuf, usize>,
}

#[derive(Default)]
struct Shared {
    inner: Mutex<Inner>,
    fetch_ended: Notify,
}

#[derive(Default, Clone)]
pub struct FetchPauses(Arc<Shared>);

fn release(counts: &mut HashMap<PathBuf, usize>, key: &Path) {
    if let Some(count) = counts.get_mut(key) {
        *count = count.saturating_sub(1);
        if *count == 0 {
            counts.remove(key);
        }
    }
}

/// Background fetches skip the folder until this is dropped.
pub(crate) struct FetchPause {
    pauses: FetchPauses,
    root: PathBuf,
}

impl Drop for FetchPause {
    fn drop(&mut self) {
        release(&mut self.pauses.0.inner.lock().paused, &self.root);
    }
}

/// A fetch in progress. New pauses wait for it to be dropped.
pub(crate) struct FetchInProgress {
    pauses: FetchPauses,
    git_dir: PathBuf,
}

impl Drop for FetchInProgress {
    fn drop(&mut self) {
        release(&mut self.pauses.0.inner.lock().fetching, &self.git_dir);
        self.pauses.0.fetch_ended.notify_waiters();
    }
}

impl FetchPauses {
    /// Stops new background fetches that would write inside `root`, then waits for one already
    /// running there. Everything is matched by where a repository keeps its Git data, so this
    /// covers its linked worktrees elsewhere, and submodules and other checkouts inside `root`.
    pub(crate) async fn pause(&self, root: &Path) -> FetchPause {
        let root = match dunce::canonicalize(root) {
            Ok(path) => path,
            Err(_) => root.to_path_buf(),
        };
        *self.0.inner.lock().paused.entry(root.clone()).or_insert(0) += 1;
        // Made before waiting, so a caller that goes away meanwhile still ends the pause.
        let pause = FetchPause {
            pauses: self.clone(),
            root,
        };
        loop {
            // `notify_waiters` reaches futures created before it, so this comes before the check.
            let ended = self.0.fetch_ended.notified();
            let busy = self
                .0
                .inner
                .lock()
                .fetching
                .keys()
                .any(|git_dir| git_dir.starts_with(&pause.root));
            if !busy {
                return pause;
            }
            ended.await;
        }
    }

    /// Claims the shared Git directory `git_dir` for a fetch, or `None` while it is paused.
    pub(crate) fn begin_fetch(&self, git_dir: &Path) -> Option<FetchInProgress> {
        let mut inner = self.0.inner.lock();
        if inner.paused.keys().any(|root| git_dir.starts_with(root)) {
            return None;
        }
        *inner.fetching.entry(git_dir.to_path_buf()).or_insert(0) += 1;
        Some(FetchInProgress {
            pauses: self.clone(),
            git_dir: git_dir.to_path_buf(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::background::fetch_watched_repositories;
    use crate::project_transfer::Transfers;
    use crate::{DaemonConfig, DaemonHandle};
    use serde_json::{Value, json};
    use std::fmt::Debug;
    use std::time::Duration;

    fn ok<T, E: Debug>(value: Result<T, E>) -> T {
        match value {
            Ok(value) => value,
            Err(err) => panic!("{err:?}"),
        }
    }

    fn git(root: &Path, args: &[&str]) -> String {
        let output = ok(std::process::Command::new("git")
            .current_dir(root)
            .args(["-c", "user.name=Test", "-c", "user.email=test@localhost"])
            .args(["-c", "commit.gpgsign=false"])
            .args(args)
            .output());
        assert!(output.status.success(), "{args:?} failed");
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    #[tokio::test]
    async fn pause_waits_for_a_running_fetch_and_blocks_only_that_folder() {
        let pauses = FetchPauses::default();
        let root = Path::new("/no/such/project");
        let fetch = pauses.begin_fetch(&root.join(".git"));
        assert!(fetch.is_some());
        let waiting = tokio::spawn({
            let pauses = pauses.clone();
            async move { pauses.pause(root).await }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!waiting.is_finished());
        // No new fetch may start ahead of the waiting pause.
        assert!(pauses.begin_fetch(&root.join(".git")).is_none());
        drop(fetch);
        let first = ok(ok(
            tokio::time::timeout(Duration::from_secs(5), waiting).await
        ));

        assert!(pauses.begin_fetch(&root.join(".git/modules/dep")).is_none());
        assert!(
            pauses
                .begin_fetch(Path::new("/no/such/project-2/.git"))
                .is_some()
        );
        let second = pauses.pause(root).await;
        drop(first);
        assert!(pauses.begin_fetch(&root.join(".git")).is_none());
        drop(second);
        assert!(pauses.begin_fetch(&root.join(".git")).is_some());
    }

    /// Runs the real background fetch around real transfers. Each round pushes a commit, so
    /// `origin/main` moving tells whether the fetch ran.
    #[tokio::test]
    async fn background_fetch_skips_a_project_while_it_moves_and_resumes_after() {
        let temp = ok(tempfile::tempdir());
        let base = ok(dunce::canonicalize(temp.path()));
        let (origin, root) = (base.join("origin"), base.join("project"));
        ok(std::fs::create_dir(&origin));
        git(&origin, &["init", "-q", "-b", "main"]);
        git(&origin, &["commit", "-q", "--allow-empty", "-m", "first"]);
        git(&base, &["clone", "-q", "origin", "project"]);
        ok(std::fs::write(root.join("file"), "content"));

        let listener = ok(tokio::net::TcpListener::bind("127.0.0.1:0").await);
        let config = DaemonConfig::new(base.join("data"), "0.1.0-test");
        let daemon = ok(DaemonHandle::start(listener, config).await);
        let state = daemon.state();
        let project = ok(state
            .store
            .add_project(ok(serde_json::from_value(
                json!({ "rootPath": root.to_string_lossy(), "name": "Moving" }),
            )))
            .await);
        let env = state.env_resolver.current_env();
        ok(state
            .workspace_watcher
            .watch(&state.git_runner, &root.to_string_lossy(), &env)
            .await);

        // Whether a background fetch started now brings in a new commit.
        let fetches = async || {
            git(&origin, &["commit", "-q", "--allow-empty", "-m", "next"]);
            fetch_watched_repositories(state).await;
            git(&root, &["rev-parse", "origin/main"]) == git(&origin, &["rev-parse", "main"])
        };
        let call = async |transfers: &Transfers, method: &str, params: Value| {
            transfers
                .dispatch(state, &format!("filesystem.transfer.{method}"), params)
                .await
        };
        assert!(fetches().await);

        for ending in ["finished", "released", "failed", "disconnected"] {
            let transfers = Transfers::default();
            let scan = ok(call(&transfers, "scan", json!({ "projectId": project.id })).await);
            let scan: Value = ok(serde_json::from_str(scan.as_str()));
            let id = json!({ "id": scan.get("id") });
            assert!(!fetches().await, "fetched while moving ({ending})");
            match ending {
                "finished" => {
                    ok(call(&transfers, "read", id.clone()).await);
                    ok(call(&transfers, "check", id.clone()).await);
                    assert!(!fetches().await, "fetched before the move was closed");
                    ok(call(&transfers, "release", id).await);
                }
                "released" => {
                    ok(call(&transfers, "release", id).await);
                }
                "failed" => {
                    ok(std::fs::remove_file(root.join("file")));
                    assert!(call(&transfers, "read", id).await.is_err());
                    ok(std::fs::write(root.join("file"), "content"));
                }
                _ => drop(transfers),
            }
            assert!(fetches().await, "still paused after the move {ending}");
        }

        // A repository with linked worktrees cannot move, and the refused scan leaves no pause.
        let linked = base.join("linked");
        git(&root, &["worktree", "add", "-q", &linked.to_string_lossy()]);
        let transfers = Transfers::default();
        assert!(
            call(&transfers, "scan", json!({ "projectId": project.id }))
                .await
                .is_err()
        );
        assert!(fetches().await);
        // A fetch started from such a worktree writes to the same Git data, so it pauses too.
        state.workspace_watcher.unwatch(&root.to_string_lossy());
        ok(state
            .workspace_watcher
            .watch(&state.git_runner, &linked.to_string_lossy(), &env)
            .await);
        let pause = state.fetch_pauses.pause(&root).await;
        assert!(!fetches().await);
        drop(pause);
        assert!(fetches().await);
        daemon.shutdown().await;
    }
}
