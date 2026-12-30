//! Integration tests for `kingscode-git`: root confinement (blocking `..` and symlink
//! escapes), search, managed locked worktrees + checkpoint ref cleanup, diffs, and watcher.

use std::collections::BTreeMap;
use std::fmt::Debug;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use kingscode_git::{
    GitError, GitRunner, SetupScriptRunner, WorkspaceWatcher, diff, workspace_fs, worktree,
    worktree::WorktreeCreateProgress,
};

fn ok_or_panic<T, E: Debug>(res: Result<T, E>, ctx: &str) -> T {
    match res {
        Ok(val) => val,
        Err(err) => panic!("{ctx}: {err:?}"),
    }
}

fn run_git_sync(cwd: &Path, args: &[&str]) {
    let output = ok_or_panic(
        Command::new("git").arg("-C").arg(cwd).args(args).output(),
        "run git",
    );
    if !output.status.success() {
        panic!(
            "git {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

fn git_stdout(cwd: &Path, args: &[&str]) -> String {
    let output = ok_or_panic(
        Command::new("git").arg("-C").arg(cwd).args(args).output(),
        "run git",
    );
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn init_test_repo() -> tempfile::TempDir {
    let dir = ok_or_panic(tempfile::tempdir(), "repo tempdir");
    run_git_sync(dir.path(), &["init", "-b", "main"]);
    run_git_sync(
        dir.path(),
        &["config", "user.email", "test@kingscode.local"],
    );
    run_git_sync(dir.path(), &["config", "user.name", "KingsCode Test"]);
    ok_or_panic(
        fs::write(dir.path().join("README.md"), "# Hello\nline2\n"),
        "write README",
    );
    ok_or_panic(fs::create_dir_all(dir.path().join("src")), "mkdir src");
    ok_or_panic(
        fs::write(dir.path().join("src/app.ts"), "export const answer = 42;\n"),
        "write app.ts",
    );
    ok_or_panic(
        fs::write(dir.path().join(".gitignore"), "ignored.log\n"),
        "write gitignore",
    );
    ok_or_panic(
        fs::write(dir.path().join("ignored.log"), "secret log line\n"),
        "write ignored",
    );
    run_git_sync(dir.path(), &["add", "."]);
    run_git_sync(dir.path(), &["commit", "-m", "initial commit"]);
    ok_or_panic(
        fs::write(dir.path().join("ignored.log"), "secret log line\n"),
        "re-write untracked ignored",
    );
    dir
}

#[test]
fn workspace_fs_blocks_traversal_and_symlink_escapes_and_searches_respecting_gitignore() {
    let repo = init_test_repo();
    let outside = ok_or_panic(tempfile::tempdir(), "outside dir");
    let secret_file = outside.path().join("secret.txt");
    ok_or_panic(fs::write(&secret_file, "top secret"), "write secret");

    #[cfg(unix)]
    {
        ok_or_panic(
            std::os::unix::fs::symlink(&secret_file, repo.path().join("escape_link.txt")),
            "create symlink",
        );
    }

    let cwd = repo.path().to_string_lossy().into_owned();
    assert!(matches!(
        workspace_fs::read_file(&cwd, "../escape.txt", false),
        Err(GitError::OutsideRoot(_))
    ));
    assert!(matches!(
        workspace_fs::write_file(&cwd, "../escape.txt", "oops"),
        Err(GitError::OutsideRoot(_))
    ));
    assert!(matches!(
        workspace_fs::write_file(&cwd, ".git/config", "oops"),
        Err(GitError::OutsideRoot(_))
    ));
    #[cfg(unix)]
    assert!(matches!(
        workspace_fs::read_file(&cwd, "escape_link.txt", false),
        Err(GitError::OutsideRoot(_))
    ));

    let missing = ok_or_panic(
        workspace_fs::read_file(&cwd, "absent.txt", true),
        "allow_missing",
    );
    assert!(!missing.exists);

    ok_or_panic(
        workspace_fs::write_file(&cwd, "nested/new_file.txt", "alpha beta\ngamma\n"),
        "write confined",
    );
    let read_back = ok_or_panic(
        workspace_fs::read_file(&cwd, "nested/new_file.txt", false),
        "read back",
    );
    assert!(read_back.exists);
    assert!(read_back.contents.contains("alpha beta"));

    let (entries, _) = ok_or_panic(
        workspace_fs::search_entries(&cwd, "app", 50, None, false),
        "search entries",
    );
    assert!(entries.iter().any(|e| e.path == "src/app.ts"));

    // Ignored files must not show up in content search.
    let contents = ok_or_panic(
        workspace_fs::search_contents(&cwd, "secret", 50, false, false, false),
        "search contents",
    );
    assert!(contents.matches.is_empty());

    let invalid_re = ok_or_panic(
        workspace_fs::search_contents(&cwd, "[unclosed", 50, false, false, true),
        "invalid regex fallback",
    );
    assert!(invalid_re.regex_fallback_error.is_some());

    ok_or_panic(
        fs::write(repo.path().join("bin.dat"), b"abc\0def"),
        "write binary",
    );
    assert!(matches!(
        workspace_fs::read_file(&cwd, "bin.dat", false),
        Err(GitError::BinaryFile(_))
    ));
}

#[test]
fn workspace_fs_reads_host_media_outside_root_and_rejects_unsafe_types_and_symlinks() {
    let repo = init_test_repo();
    let outside = ok_or_panic(tempfile::tempdir(), "outside dir");
    let png_path = outside.path().join("01-services-list.png");
    let png_bytes = b"\x89PNG\r\n\x1a\nfake-png-data";
    ok_or_panic(fs::write(&png_path, png_bytes), "write host png");

    let secret_path = outside.path().join("secret.txt");
    ok_or_panic(fs::write(&secret_path, "do not serve"), "write secret txt");

    let cwd = repo.path().to_string_lossy().into_owned();
    let png_str = png_path.to_string_lossy().into_owned();
    let secret_str = secret_path.to_string_lossy().into_owned();

    // Workspace-confined asset reader must reject files outside cwd.
    assert!(matches!(
        workspace_fs::read_asset_file_bytes(&cwd, &png_str),
        Err(GitError::OutsideRoot(_))
    ));

    // Host media asset reader allows previewable images outside cwd.
    let (resolved, bytes, mime) = ok_or_panic(
        workspace_fs::read_host_media_asset_file_bytes(Some(&cwd), &png_str),
        "read host png",
    );
    assert_eq!(bytes, png_bytes);
    assert_eq!(mime, "image/png");
    assert_eq!(
        resolved.file_name().and_then(|n| n.to_str()),
        Some("01-services-list.png")
    );

    // Non-previewable files outside cwd must be rejected.
    assert!(matches!(
        workspace_fs::read_host_media_asset_file_bytes(Some(&cwd), &secret_str),
        Err(GitError::InvalidInput(_))
    ));

    // Relative path traversal stays confined to cwd even for media extensions.
    assert!(matches!(
        workspace_fs::read_host_media_asset_file_bytes(Some(&cwd), "../01-services-list.png"),
        Err(GitError::OutsideRoot(_))
    ));

    // A symlink with a .png name pointing to a non-previewable file must be rejected.
    #[cfg(unix)]
    {
        let evil_link = outside.path().join("evil.png");
        ok_or_panic(
            std::os::unix::fs::symlink(&secret_path, &evil_link),
            "create evil symlink",
        );
        let evil_str = evil_link.to_string_lossy().into_owned();
        assert!(matches!(
            workspace_fs::read_host_media_asset_file_bytes(Some(&cwd), &evil_str),
            Err(GitError::InvalidInput(_))
        ));
    }
}

#[tokio::test]
async fn worktree_create_lock_diff_branch_merge_and_remove_cleanup() {
    let repo = init_test_repo();
    let wt_base = ok_or_panic(tempfile::tempdir(), "worktrees base");
    let runner = GitRunner::new();
    let env = BTreeMap::new();

    // Branch name validation rejects unsafe names.
    assert!(matches!(
        runner.validate_branch_name(repo.path(), &env, "-bad").await,
        Err(GitError::InvalidRef(_))
    ));
    assert!(matches!(
        runner
            .validate_branch_name(repo.path(), &env, "feat..oops")
            .await,
        Err(GitError::InvalidRef(_))
    ));

    let created = ok_or_panic(
        worktree::create_worktree(
            &runner,
            repo.path(),
            &env,
            wt_base.path(),
            "thread-wt-1",
            "main",
            Some("feat/wt-test"),
            Some("main"),
            None,
            false,
        )
        .await,
        "create worktree",
    );
    let wt_path = Path::new(&created.path);
    assert!(wt_path.exists());
    assert_eq!(created.branch, "feat/wt-test");

    // Verify worktree is locked by KingsCode.
    let list_out = ok_or_panic(
        runner
            .run_ok(
                repo.path(),
                &env,
                &["worktree", "list", "--porcelain"],
                true,
                Duration::from_secs(5),
            )
            .await,
        "worktree list",
    );
    assert!(
        list_out
            .stdout_lossy()
            .contains("locked kingscode:thread-wt-1")
    );

    // Create a checkpoint ref in this thread namespace to verify removal cleans it up.
    let head_sha = ok_or_panic(
        runner
            .run_ok(
                wt_path,
                &env,
                &["rev-parse", "HEAD"],
                true,
                Duration::from_secs(5),
            )
            .await,
        "rev-parse HEAD",
    );
    ok_or_panic(
        runner
            .run_ok(
                repo.path(),
                &env,
                &[
                    "update-ref",
                    "refs/kingscode/checkpoints/thread-wt-1/pre-1",
                    head_sha.stdout_lossy().trim(),
                ],
                false,
                Duration::from_secs(5),
            )
            .await,
        "set checkpoint ref",
    );

    // Edit and write untracked file in worktree, inspect status + diff_preview + diff_file_contents.
    ok_or_panic(
        fs::write(wt_path.join("README.md"), "# Hello\nline2\nedited line 3\n"),
        "edit README",
    );
    ok_or_panic(
        fs::write(wt_path.join("untracked.txt"), "brand new\n"),
        "write untracked",
    );

    let st = ok_or_panic(diff::status(&runner, wt_path, &env).await, "git status");
    assert!(st.is_repo);
    assert!(st.has_working_tree_changes);
    assert_eq!(st.ref_name.as_deref(), Some("feat/wt-test"));
    assert!(st.files.iter().any(|f| f.path == "README.md"));
    assert!(st.files.iter().any(|f| f.path == "untracked.txt"));

    let preview = ok_or_panic(
        diff::diff_preview(
            &runner,
            wt_path,
            &env,
            Some("main"),
            None,
            None,
            false,
            Some("working-tree"),
            false,
            None,
        )
        .await,
        "diff preview",
    );
    assert_eq!(preview.len(), 1);
    let src = match preview.first() {
        Some(s) => s,
        None => panic!("expected working-tree diff source"),
    };
    assert!(src.diff.contains("edited line 3"));
    assert!(src.diff.contains("brand new"));

    let contents = ok_or_panic(
        diff::diff_file_contents(
            &runner,
            wt_path,
            &env,
            "working-tree",
            "change",
            None,
            None,
            "README.md",
            "README.md",
        )
        .await,
        "diff file contents",
    );
    assert!(!contents.old_contents.contains("edited line 3"));
    assert!(contents.new_contents.contains("edited line 3"));

    // Merged check before unmerged commit vs after commit.
    assert!(ok_or_panic(
        worktree::is_branch_merged(&runner, repo.path(), &env, "feat/wt-test", Some("main")).await,
        "merged before commit"
    ));

    let commit_out = ok_or_panic(
        diff::run_stacked_action(
            &runner,
            wt_path,
            &env,
            "commit",
            Some("feat: add wt changes"),
            false,
            None,
        )
        .await,
        "commit worktree",
    );
    assert_eq!(commit_out.commit_status, "created");
    assert!(!ok_or_panic(
        worktree::is_branch_merged(&runner, repo.path(), &env, "feat/wt-test", Some("main")).await,
        "unmerged after commit"
    ));

    // Discard test on clean README modification.
    ok_or_panic(
        fs::write(wt_path.join("README.md"), "dirty"),
        "dirty README",
    );
    ok_or_panic(
        diff::discard_file(&runner, wt_path, &env, "README.md").await,
        "discard",
    );
    let restored = ok_or_panic(
        fs::read_to_string(wt_path.join("README.md")),
        "read restored",
    );
    assert!(restored.contains("edited line 3"));

    // Remove worktree, clean checkpoints, force-delete unmerged branch.
    ok_or_panic(
        worktree::remove_worktree(
            &runner,
            repo.path(),
            &env,
            &created.path,
            Some("thread-wt-1"),
            true,
            Some("feat/wt-test"),
            true,
        )
        .await,
        "remove worktree",
    );
    assert!(!wt_path.exists());
    let cp_check = ok_or_panic(
        runner
            .run_ok(
                repo.path(),
                &env,
                &["for-each-ref", "refs/kingscode/checkpoints/thread-wt-1"],
                true,
                Duration::from_secs(5),
            )
            .await,
        "check checkpoint cleanup",
    );
    assert!(cp_check.stdout_lossy().trim().is_empty());
}

/// Reloading `.gitignore` opens it, which Linux reports as another event. Reacting to that
/// kept the watcher thread busy forever and froze the daemon.
#[tokio::test]
async fn workspace_watcher_settles_after_gitignore_changes() {
    let repo = init_test_repo();
    let gitignore = repo.path().join(".gitignore");
    ok_or_panic(fs::write(&gitignore, "target/\n"), "write .gitignore");
    let runner = GitRunner::new();
    let watcher = WorkspaceWatcher::new();
    let mut rx = watcher.subscribe();
    let watch_key = ok_or_panic(
        watcher
            .watch(&runner, &repo.path().to_string_lossy(), &BTreeMap::new())
            .await,
        "watch repo",
    );
    // macOS can still deliver events from before the watch started.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    while rx.try_recv().is_ok() {}

    ok_or_panic(
        fs::write(&gitignore, "target/\n*.log\n"),
        "change .gitignore",
    );
    let changed = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await;
    assert!(matches!(changed, Ok(Ok(ref key)) if key == &watch_key));

    // One write can span two notifications, so let the change settle first.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    while rx.try_recv().is_ok() {}
    // A watcher that keeps reporting does so at least every 1.2 s.
    let after_settling = tokio::time::timeout(Duration::from_millis(1500), rx.recv()).await;
    assert!(
        after_settling.is_err(),
        "the watcher kept reporting changes"
    );
    watcher.unwatch(&watch_key);
}

/// pnpm workspaces link packages to each other in circles. Following those links kept the watcher
/// scanning for minutes while the daemon could not answer.
#[cfg(unix)]
#[tokio::test]
async fn workspace_watcher_does_not_follow_symlinks() {
    let repo = init_test_repo();
    let outside = ok_or_panic(tempfile::tempdir(), "create linked folder");
    ok_or_panic(
        std::os::unix::fs::symlink(outside.path(), repo.path().join("linked")),
        "link folder",
    );
    let runner = GitRunner::new();
    let watcher = WorkspaceWatcher::new();
    let mut rx = watcher.subscribe();
    let watch_key = ok_or_panic(
        watcher
            .watch(&runner, &repo.path().to_string_lossy(), &BTreeMap::new())
            .await,
        "watch repo",
    );
    // macOS can still deliver events from before the watch started.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    while rx.try_recv().is_ok() {}

    ok_or_panic(
        fs::write(outside.path().join("file.txt"), "changed"),
        "write through linked folder",
    );
    let linked_change = tokio::time::timeout(Duration::from_millis(1500), rx.recv()).await;
    assert!(linked_change.is_err(), "the watcher followed a symlink");

    ok_or_panic(
        fs::write(repo.path().join("README.md"), "changed"),
        "change README",
    );
    let own_change = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await;
    assert!(matches!(own_change, Ok(Ok(ref key)) if key == &watch_key));
    watcher.unwatch(&watch_key);
}

#[tokio::test]
async fn setup_script_runner_and_workspace_watcher_work() {
    let repo = init_test_repo();
    let runner = GitRunner::new();
    let env = BTreeMap::new();

    let watcher = WorkspaceWatcher::new();
    let mut rx = watcher.subscribe();
    let watch_key = ok_or_panic(
        watcher
            .watch(&runner, &repo.path().to_string_lossy(), &env)
            .await,
        "watch repo",
    );
    tokio::time::sleep(Duration::from_millis(50)).await;
    ok_or_panic(
        fs::write(repo.path().join("README.md"), "changed"),
        "touch README",
    );
    let got_event = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await;
    assert!(matches!(got_event, Ok(Ok(ref key)) if key == &watch_key));
    watcher.unwatch(&watch_key);
    watcher.shutdown_all();

    let setup_runner = Arc::new(SetupScriptRunner::new());
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    let done_holder = Arc::new(parking_lot::Mutex::new(Some(done_tx)));
    let finish_cb: Arc<dyn Fn(Result<(), String>) + Send + Sync> = Arc::new(move |res| {
        if let Some(tx) = done_holder.lock().take() {
            let _ = tx.send(res);
        }
    });
    setup_runner.spawn_setup_script(
        "t-setup-1".to_string(),
        repo.path().to_string_lossy().into_owned(),
        Some("main".to_string()),
        Some("main".to_string()),
        "echo setup_ok".to_string(),
        env,
        finish_cb,
    );
    let res = ok_or_panic(
        tokio::time::timeout(Duration::from_secs(5), done_rx).await,
        "wait setup",
    );
    assert!(matches!(res, Ok(Ok(()))));
    setup_runner.shutdown_all().await;
}

#[tokio::test]
async fn worktree_creation_publishes_its_steps_and_a_retry_outranks_a_failure() {
    let repo = init_test_repo();
    let base_dir = ok_or_panic(tempfile::tempdir(), "worktrees dir");
    let runner = GitRunner::new();
    let setup = Arc::new(SetupScriptRunner::new());
    let mut updates = setup.subscribe();
    let tid = "t-progress-1";
    setup.begin_setup(tid, None, None, None, &["fetch", "checkout", "agent"]);
    let progress: worktree::WorktreeProgressFn = {
        let setup = Arc::clone(&setup);
        Arc::new(move |event| setup.record_create_progress(tid, event))
    };
    // The test repo has no `origin`, so the fetch falls back to the local branch.
    ok_or_panic(
        worktree::create_worktree_with_progress(
            &runner,
            repo.path(),
            &BTreeMap::new(),
            base_dir.path(),
            tid,
            "main",
            Some("progress-branch"),
            Some("main"),
            None,
            true,
            progress,
            setup.begin_git_steps(tid),
        )
        .await,
        "create worktree",
    );
    assert!(!setup.end_git_steps(tid));
    setup.complete_setup(tid);

    let mut seen = Vec::new();
    let mut last_sequence = 0;
    while let Ok(snap) = updates.try_recv() {
        assert!(snap.sequence > last_sequence);
        last_sequence = snap.sequence;
        let statuses: Vec<String> = snap.stages.iter().map(|s| s.status.clone()).collect();
        if seen.last() != Some(&statuses) {
            seen.push(statuses);
        }
    }
    assert_eq!(
        seen,
        vec![
            vec!["pending", "pending", "pending"],
            vec!["running", "pending", "pending"],
            vec!["warning", "pending", "pending"],
            vec!["warning", "running", "pending"],
            vec!["warning", "done", "pending"],
            vec!["warning", "done", "done"],
        ]
    );

    setup.begin_setup(tid, None, None, None, &["checkout", "agent"]);
    setup.start_stage(tid, "checkout");
    setup.fail_setup(tid, "disk full");
    let failed = match setup.latest_snapshot(tid) {
        Some(snap) => snap,
        None => panic!("expected a failed snapshot"),
    };
    assert_eq!(failed.phase, "failed");
    assert_eq!(
        failed.stages.first().map(|s| s.status.as_str()),
        Some("failed")
    );
    setup.begin_setup(tid, None, None, None, &["checkout", "agent"]);
    assert!(setup.is_setting_up(tid));
    assert!(
        setup
            .latest_snapshot(tid)
            .is_some_and(|snap| snap.sequence > failed.sequence)
    );
}

#[tokio::test]
async fn branch_range_diff_preview_on_default_branch_includes_working_tree_and_file_contents() {
    let repo = init_test_repo();
    let runner = GitRunner::new();
    let env = BTreeMap::new();

    ok_or_panic(
        fs::write(
            repo.path().join("README.md"),
            "# Hello\nline2\nBRANCH_RANGE_EDIT\n",
        ),
        "edit README on main",
    );
    ok_or_panic(
        fs::write(repo.path().join("notes.txt"), "untracked note\n"),
        "write untracked note",
    );

    let meta_sources = ok_or_panic(
        diff::diff_preview(
            &runner,
            repo.path(),
            &env,
            None,
            None,
            None,
            false,
            Some("branch-range"),
            true,
            None,
        )
        .await,
        "branch-range metadata_only preview",
    );
    assert_eq!(meta_sources.len(), 1);
    let meta = match meta_sources.first() {
        Some(s) => s,
        None => panic!("expected branch-range source"),
    };
    assert_eq!(meta.kind, "branch-range");
    assert_eq!(meta.base_ref, None);
    assert_eq!(meta.merge_base.as_deref(), Some("HEAD"));
    assert!(meta.patches_deferred);
    assert!(meta.diff.is_empty());
    assert!(meta.files.iter().any(|f| f.path == "README.md"));
    assert!(meta.files.iter().any(|f| f.path == "notes.txt"));

    let empty_sources = ok_or_panic(
        diff::diff_preview(
            &runner,
            repo.path(),
            &env,
            None,
            None,
            None,
            false,
            Some("branch-range"),
            true,
            Some(("nonexistent.txt", None, "branch-range")),
        )
        .await,
        "branch-range empty filter",
    );
    let empty_hash = match empty_sources.first() {
        Some(s) => s.diff_hash.as_str(),
        None => panic!("expected filtered branch-range source"),
    };
    assert_ne!(meta.diff_hash, empty_hash);

    let full_sources = ok_or_panic(
        diff::diff_preview(
            &runner,
            repo.path(),
            &env,
            None,
            None,
            None,
            false,
            Some("branch-range"),
            false,
            Some(("README.md", None, "branch-range")),
        )
        .await,
        "branch-range file filter preview",
    );
    let full = match full_sources.first() {
        Some(s) => s,
        None => panic!("expected filtered branch-range source"),
    };
    assert!(!full.patches_deferred);
    assert!(full.diff.contains("BRANCH_RANGE_EDIT"));
    assert!(!full.diff.contains("untracked note"));

    let contents = ok_or_panic(
        diff::diff_file_contents(
            &runner,
            repo.path(),
            &env,
            "branch-range",
            "change",
            None,
            None,
            "README.md",
            "README.md",
        )
        .await,
        "branch-range diff_file_contents",
    );
    assert!(!contents.old_contents.contains("BRANCH_RANGE_EDIT"));
    assert!(contents.new_contents.contains("BRANCH_RANGE_EDIT"));
}

#[tokio::test]
async fn commit_context_describes_the_commit_without_touching_the_index() {
    let repo = init_test_repo();
    let runner = GitRunner::new();
    ok_or_panic(
        fs::write(repo.path().join("README.md"), "# Hello\nchanged\n"),
        "edit README",
    );
    ok_or_panic(
        fs::write(repo.path().join("new.txt"), "brand new\n"),
        "write new",
    );

    let all = ok_or_panic(
        diff::prepare_commit_context(&runner, repo.path(), None).await,
        "context for all changes",
    );
    let Some(all) = all else {
        panic!("expected changes to commit");
    };
    assert_eq!(all.branch.as_deref(), Some("main"));
    assert_eq!(all.staged_summary, "M\tREADME.md\nA\tnew.txt");
    assert!(all.staged_patch.contains("+changed"));
    assert!(all.staged_patch.contains("+brand new"));

    let only_readme = ok_or_panic(
        diff::prepare_commit_context(&runner, repo.path(), Some(&["README.md".to_string()])).await,
        "context for one path",
    );
    assert_eq!(
        only_readme.map(|context| context.staged_summary),
        Some("M\tREADME.md".to_string())
    );

    // The real index is untouched: the new file is still untracked.
    let status = ok_or_panic(
        Command::new("git")
            .arg("-C")
            .arg(repo.path())
            .args(["status", "--porcelain"])
            .output(),
        "git status",
    );
    assert_eq!(
        String::from_utf8_lossy(&status.stdout),
        " M README.md\n?? new.txt\n"
    );

    run_git_sync(repo.path(), &["checkout", "--", "README.md"]);
    ok_or_panic(fs::remove_file(repo.path().join("new.txt")), "remove new");
    let clean = ok_or_panic(
        diff::prepare_commit_context(&runner, repo.path(), None).await,
        "context for a clean tree",
    );
    assert_eq!(clean, None);
}

#[tokio::test]
async fn status_branch_stats_follow_new_commits_but_not_working_tree_edits() {
    let repo = init_test_repo();
    let runner = GitRunner::new();
    let env = BTreeMap::new();
    run_git_sync(repo.path(), &["checkout", "-b", "feat/stats"]);
    ok_or_panic(
        fs::write(repo.path().join("feature.txt"), "one\ntwo\n"),
        "write feature",
    );
    run_git_sync(repo.path(), &["add", "feature.txt"]);
    run_git_sync(repo.path(), &["commit", "-m", "feature"]);

    let first = ok_or_panic(diff::status(&runner, repo.path(), &env).await, "status");
    assert_eq!(first.default_base_ref.as_deref(), Some("main"));
    assert_eq!(first.ahead_of_default_count, 1);
    assert_eq!((first.branch_insertions, first.branch_deletions), (2, 0));

    // A working-tree edit leaves the commits alone, so the stats stay the same.
    ok_or_panic(
        fs::write(repo.path().join("feature.txt"), "one\ntwo\nthree\n"),
        "edit feature",
    );
    let edited = ok_or_panic(diff::status(&runner, repo.path(), &env).await, "status");
    assert_eq!(edited.ahead_of_default_count, 1);
    assert_eq!((edited.branch_insertions, edited.branch_deletions), (2, 0));

    // A new commit moves HEAD, so the stats are computed again.
    run_git_sync(repo.path(), &["commit", "-am", "more"]);
    let committed = ok_or_panic(diff::status(&runner, repo.path(), &env).await, "status");
    assert_eq!(committed.ahead_of_default_count, 2);
    assert_eq!(
        (committed.branch_insertions, committed.branch_deletions),
        (3, 0)
    );
}

/// Cancels a creation at its first checkout step and checks what is left of it.
#[tokio::test]
async fn cancelling_checkout_removes_the_worktree_and_only_a_branch_it_made() {
    let repo = init_test_repo();
    let base_dir = ok_or_panic(tempfile::tempdir(), "worktrees dir");
    let runner = GitRunner::new();
    let env = BTreeMap::new();
    for index in 0..3000 {
        ok_or_panic(
            fs::write(repo.path().join(format!("file-{index}.txt")), "x\n"),
            "write file",
        );
    }
    run_git_sync(repo.path(), &["add", "-A"]);
    run_git_sync(repo.path(), &["commit", "-qm", "many files"]);
    run_git_sync(repo.path(), &["branch", "kept-branch"]);
    let branches = || git_stdout(repo.path(), &["branch", "--format=%(refname:short)"]);
    let worktrees = || git_stdout(repo.path(), &["worktree", "list", "--porcelain"]);
    let (branches_before, worktrees_before) = (branches(), worktrees());

    // A new branch, then an existing one that must survive.
    for (tid, ref_name, new_branch) in [
        ("t-cancel-new", "main", Some("made-by-cancelled-run")),
        ("t-cancel-existing", "kept-branch", None),
    ] {
        for cancel_at in [
            WorktreeCreateProgress::CheckoutStarted,
            WorktreeCreateProgress::CheckoutPercent(10),
            WorktreeCreateProgress::CheckoutFinished,
        ] {
            let (tx, rx) = tokio::sync::watch::channel(false);
            let progress: worktree::WorktreeProgressFn = Arc::new(move |event| {
                if event == cancel_at {
                    let _ = tx.send(true);
                }
            });
            let result = worktree::create_worktree_with_progress(
                &runner,
                repo.path(),
                &env,
                base_dir.path(),
                tid,
                ref_name,
                new_branch,
                None,
                None,
                false,
                progress,
                rx,
            )
            .await;
            if cancel_at == WorktreeCreateProgress::CheckoutFinished {
                // Too late to stop here: the caller learns of it from `end_git_steps`.
                let made = ok_or_panic(result, "finished worktree");
                assert_eq!(made.created_branch, new_branch.is_some());
                ok_or_panic(
                    worktree::remove_worktree(
                        &runner,
                        repo.path(),
                        &env,
                        &made.path,
                        None,
                        true,
                        made.created_branch.then_some(made.branch.as_str()),
                        true,
                    )
                    .await,
                    "remove worktree",
                );
            } else {
                assert!(matches!(result, Err(GitError::Cancelled)), "{result:?}");
            }
            assert_eq!(branches(), branches_before);
            assert_eq!(worktrees(), worktrees_before);
        }
    }

    let setup = SetupScriptRunner::new();
    assert!(!setup.cancel("t-steps").await);
    let mut signal = setup.begin_git_steps("t-steps");
    assert!(setup.cancel("t-steps").await);
    assert!(*signal.borrow_and_update());
    assert!(setup.end_git_steps("t-steps"));
    assert!(!setup.cancel("t-steps").await);
}
