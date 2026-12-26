use super::source::OPTIONAL_BYTES;
use super::*;
use std::collections::HashSet;
use std::fmt::Debug;
use std::process::Command;

fn ok<T, E: Debug>(value: std::result::Result<T, E>) -> T {
    match value {
        Ok(value) => value,
        Err(e) => panic!("{e:?}"),
    }
}

fn fixture() -> (tempfile::TempDir, PathBuf, PathBuf) {
    let temp = ok(tempfile::tempdir());
    let base = ok(dunce::canonicalize(temp.path()));
    let source = base.join("source");
    ok(fs::create_dir(&source));
    (temp, source, base.join("destination"))
}

fn git(root: &Path, args: &[&str]) -> Vec<u8> {
    let output = ok(Command::new("git")
        .current_dir(root)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@localhost",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output());
    assert!(output.status.success(), "{args:?} failed");
    output.stdout
}

fn transfer(source: &mut Source, dest: &Path) -> Result<()> {
    let mut receiver = checked!(Receiver::begin(dest.into(), source.total, source.mode));
    loop {
        let batch = checked!(source.read());
        let done = batch.done;
        checked!(receiver.write(batch));
        if done {
            break;
        }
    }
    let Checked::Unchanged(hash) = checked!(source.check()) else {
        return Err("source changed".into());
    };
    checked!(receiver.commit(&hash));
    Ok(())
}

#[test]
fn project_transfer_round_trip_preserves_git_binary_links_modes_and_empty_folders() {
    let (_temp, root, dest) = fixture();
    git(&root, &["init", "-q"]);
    ok(fs::write(
        root.join(".gitignore"),
        ".env\nnode_modules/\ntarget/\n",
    ));
    ok(fs::write(root.join("tracked"), "committed"));
    ok(fs::create_dir(root.join("target")));
    ok(fs::write(
        root.join("target/tracked"),
        "tracked even though ignored",
    ));
    git(
        &root,
        &["add", "-f", ".gitignore", "tracked", "target/tracked"],
    );
    git(&root, &["commit", "-qm", "local"]);
    git(&root, &["branch", "local-only"]);
    ok(fs::write(root.join("tracked"), "stashed"));
    git(&root, &["stash", "push", "-q"]);
    ok(fs::write(root.join("tracked"), "staged"));
    git(&root, &["add", "tracked"]);
    ok(fs::write(root.join("tracked"), "dirty"));
    ok(fs::write(root.join(".env"), "private"));
    ok(fs::write(root.join("script"), "#!/bin/sh\n"));
    ok(fs::create_dir_all(root.join("empty/child")));
    ok(fs::create_dir(root.join("node_modules")));
    ok(fs::write(root.join("node_modules/file"), "ignored"));
    let binary: Vec<_> = (0..=255u8).cycle().take(BYTES * 3 + 17).collect();
    ok(fs::write(root.join("binary"), &binary));
    for i in 0..220 {
        ok(fs::write(root.join(format!("file-{i}")), []));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{PermissionsExt, symlink};
        ok(fs::set_permissions(
            root.join(".env"),
            fs::Permissions::from_mode(0o600),
        ));
        ok(fs::set_permissions(
            root.join("script"),
            fs::Permissions::from_mode(0o751),
        ));
        ok(symlink("../tracked", root.join("empty/link")));
    }
    let mut source = ok(Source::scan(root.clone()));
    assert!(
        source
            .folders
            .get("node_modules")
            .is_some_and(|f| f.bytes == 7)
    );
    assert!(!source.folders.contains_key("target"));
    ok(fs::create_dir(&dest));
    ok(transfer(&mut source, &dest));
    ok(source.unchanged());
    for args in [
        ["status", "--porcelain=v1", "-uall"].as_slice(),
        &["show-ref"],
        &["stash", "list"],
        &["diff"],
        &["diff", "--cached"],
    ] {
        assert_eq!(git(&root, args), git(&dest, args));
    }
    assert_eq!(ok(fs::read(dest.join("binary"))), binary);
    assert_eq!(ok(fs::read(dest.join(".env"))), b"private");
    assert_eq!(ok(fs::read(dest.join("node_modules/file"))), b"ignored");
    assert!(dest.join("empty/child").is_dir());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            ok(fs::read_link(dest.join("empty/link"))),
            Path::new("../tracked")
        );
        for (name, mode) in [(".env", 0o600), ("script", 0o751)] {
            assert_eq!(
                ok(fs::metadata(dest.join(name))).permissions().mode() & 0o777,
                mode
            );
        }
    }
}

#[test]
fn project_transfer_rejects_unsafe_paths_links_and_existing_content() {
    let (_temp, root, dest) = fixture();
    for path in [
        "/etc",
        "../escape",
        "dir/../../escape",
        "C:/dir",
        "\\\\host\\x",
        "dir\\..\\x",
        "./file",
        "a:b",
        "",
    ] {
        assert!(entry_path(&root, path).is_err());
    }
    ok(fs::write(root.join("important"), "safe"));
    assert!(Receiver::begin(root.clone(), Totals::default(), 0o700).is_err());
    assert!(
        Receiver::begin(
            dest.clone(),
            Totals {
                bytes: u64::MAX,
                files: 1
            },
            0o700
        )
        .is_err()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        ok(symlink(&root, &dest));
        assert!(Receiver::begin(dest.clone(), Totals::default(), 0o700).is_err());
        assert!(host_path(&dest.join("through").to_string_lossy()).is_err());
        ok(fs::remove_file(&dest));
        ok(symlink("../outside", root.join("escape")));
        let mut source = ok(Source::scan(root.clone()));
        assert!(transfer(&mut source, &dest).is_err());
        assert!(!dest.exists());
        assert!(entry_path(&root, "escape/file").is_err());
    }
    assert_eq!(ok(fs::read(root.join("important"))), b"safe");
}

#[test]
fn project_transfer_cancel_disconnect_corruption_and_source_changes_clean_up() {
    let (temp, root, dest) = fixture();
    ok(fs::write(root.join("big"), vec![34; BYTES + 1]));
    for failure in ["cancel", "disconnect", "corrupt", "changed", "destination"] {
        let mut source = ok(Source::scan(root.clone()));
        let jobs = Transfers::default();
        let begin = ok(jobs.run(
            "filesystem.transfer.begin",
            json!({"path":dest,"total":source.total,"mode":source.mode}),
            None,
        ));
        let id = ok(field(&begin, "id"));
        let batch = ok(source.read());
        assert!(!batch.done);
        ok(jobs.run(
            "filesystem.transfer.write",
            json!({"id":id,"batch":batch}),
            None,
        ));
        assert!(!dest.exists());
        match failure {
            "disconnect" => drop(jobs),
            "corrupt" => {
                let mut last = ok(source.read());
                last.checksum.clear();
                assert!(
                    jobs.run(
                        "filesystem.transfer.write",
                        json!({"id":id,"batch":last}),
                        None
                    )
                    .is_err()
                );
            }
            "destination" => {
                let last = ok(source.read());
                let Checked::Unchanged(checksum) = ok(source.check()) else {
                    panic!("source changed");
                };
                ok(jobs.run(
                    "filesystem.transfer.write",
                    json!({"id":id,"batch":last}),
                    None,
                ));
                ok(fs::create_dir(&dest));
                ok(fs::write(dest.join("winner"), "safe"));
                assert!(
                    jobs.run(
                        "filesystem.transfer.commit",
                        json!({"id":id,"checksum":checksum}),
                        None
                    )
                    .is_err()
                );
                assert_eq!(ok(fs::read(dest.join("winner"))), b"safe");
                ok(fs::remove_dir_all(&dest));
            }
            _ => {
                if failure == "changed" {
                    ok(fs::write(root.join("added"), "new"));
                    ok(source.read());
                    assert!(source.check().is_err());
                    assert!(root.join("added").exists());
                }
                ok(jobs.run("filesystem.transfer.cancel", begin, None));
            }
        }
        assert_eq!(ok(fs::read_dir(temp.path())).count(), 1);
        assert_eq!(ok(fs::read(root.join("big"))), vec![34; BYTES + 1]);
    }
    ok(fs::write(
        root.join(".git"),
        "gitdir: ../main/.git/worktrees/other",
    ));
    assert!(Source::scan(root).is_err());
}

#[test]
fn project_transfer_two_connections_skip_only_the_selected_build_tree() {
    let (_temp, root, dest) = fixture();
    git(&root, &["init", "-q"]);
    ok(fs::write(root.join(".gitignore"), "node_modules/\n.env\n"));
    ok(fs::create_dir_all(root.join("app/node_modules")));
    ok(fs::write(root.join("app/node_modules/cache"), "rebuild"));
    ok(fs::write(root.join(".env"), "secret"));
    let source = Transfers::default();
    let receiver = Transfers::default();
    let scan = ok(source.run(
        "filesystem.transfer.scan",
        json!({}),
        Some(root.to_string_lossy().into_owned()),
    ));
    let id = ok(field(&scan, "id"));
    let mut total: Totals = ok(serde_json::from_value(match scan.get("total") {
        Some(value) => value.clone(),
        None => panic!("missing counts"),
    }));
    total.files -= 1;
    total.bytes -= 7;
    let begin = ok(receiver.run(
        "filesystem.transfer.begin",
        json!({"path":dest,"total":total,"mode":scan.get("mode")}),
        None,
    ));
    let stage = ok(field(&begin, "id"));
    assert!(
        source
            .run("filesystem.transfer.cancel", begin.clone(), None)
            .is_ok()
    );
    let mut skip = Some(vec!["app/node_modules"]);
    loop {
        let mut params = json!({"id":id});
        if let (Some(skip), Some(map)) = (skip.take(), params.as_object_mut()) {
            map.insert("skip".into(), json!(skip));
        }
        let batch = ok(source.run("filesystem.transfer.read", params, None));
        ok(receiver.run(
            "filesystem.transfer.write",
            json!({"id":stage,"batch":batch}),
            None,
        ));
        if batch.get("done").and_then(Value::as_bool) == Some(true) {
            break;
        }
    }
    let checked = ok(source.run("filesystem.transfer.check", json!({"id":id}), None));
    let checksum = ok(field(&checked, "checksum"));
    ok(receiver.run(
        "filesystem.transfer.commit",
        json!({"id":stage,"checksum":checksum}),
        None,
    ));
    assert!(!dest.join("app/node_modules").exists());
    assert!(dest.join("app").is_dir());
    assert_eq!(
        ok(fs::read(dest.join(".env"))),
        ok(fs::read(root.join(".env")))
    );
    ok(fs::write(root.join(".env"), "changed after verification"));
    assert!(
        source
            .run(
                "filesystem.transfer.trash",
                json!({"id":id,"checksum":checksum,"confirmed":true}),
                None
            )
            .is_err()
    );
    assert!(root.join("app/node_modules/cache").exists());
}

/// Copies like the app does with two current machines, sending changed files again.
fn sync(source: &mut Source, receiver: &mut Receiver) -> Result<String> {
    loop {
        while !source.done {
            checked!(receiver.write(checked!(source.read())));
        }
        match checked!(source.check()) {
            Checked::Unchanged(checksum) => return Ok(checksum),
            Checked::Changed(amendment) => checked!(receiver.amend(amendment)),
        }
    }
}

#[test]
fn project_transfer_applies_overtaken_batches_in_order() {
    let (_temp, root, dest) = fixture();
    let content: Vec<_> = (0..=255u8).cycle().take(BYTES * 5 + 3).collect();
    ok(fs::write(root.join("big"), &content));
    let mut source = ok(Source::scan(root));
    let mut batches = Vec::new();
    while !source.done {
        batches.push(ok(source.read()));
    }
    let mut receiver = ok(Receiver::begin(dest.clone(), source.total, source.mode));
    for batch in batches.into_iter().rev() {
        assert_eq!(receiver.next, 0);
        ok(receiver.write(batch));
    }
    assert_eq!(receiver.next, 6);
    let checksum = ok(sync(&mut source, &mut receiver));
    ok(receiver.commit(&checksum));
    assert_eq!(ok(fs::read(dest.join("big"))), content);

    // A gap wider than the window means the app lost a batch.
    let mut receiver = ok(Receiver::begin(
        dest.with_extension("gap"),
        Totals::default(),
        0o700,
    ));
    let ahead = Batch {
        records: Vec::new(),
        checksum: String::new(),
        done: false,
        seq: Some(WINDOW),
    };
    assert!(receiver.write(ahead).is_err());
}

#[test]
fn project_transfer_sends_again_what_changed_during_the_copy() {
    let (_temp, root, dest) = fixture();
    git(&root, &["init", "-q"]);
    ok(fs::write(root.join(".gitignore"), "node_modules/\n"));
    ok(fs::create_dir_all(root.join("node_modules")));
    ok(fs::create_dir_all(root.join("gone/deep")));
    ok(fs::write(root.join("a-big"), vec![1; BYTES * 2]));
    ok(fs::write(root.join("edited"), "old"));
    ok(fs::write(root.join("gone/deep/file"), "old"));
    ok(fs::write(root.join("swapped"), "a file"));
    ok(fs::write(root.join("z-unsent"), "old"));
    let mut source = ok(Source::scan(root.clone()));
    ok(source.exclude(HashSet::from(["node_modules".to_owned()])));
    source.resend = true;
    let mut receiver = ok(Receiver::begin(dest.clone(), source.total, source.mode));

    // Halfway through the first large file.
    ok(receiver.write(ok(source.read())));
    ok(fs::write(root.join("a-big"), vec![2; BYTES]));
    ok(fs::remove_file(root.join("z-unsent")));
    while !source.done {
        ok(receiver.write(ok(source.read())));
    }
    ok(fs::write(root.join("edited"), "new"));
    ok(fs::remove_dir_all(root.join("gone")));
    ok(fs::remove_file(root.join("swapped")));
    ok(fs::create_dir(root.join("swapped")));
    ok(fs::write(root.join("swapped/child"), "now a folder"));
    ok(fs::write(root.join("node_modules/cache"), "ignored"));
    let checksum = ok(sync(&mut source, &mut receiver));
    ok(receiver.commit(&checksum));

    assert_eq!(ok(fs::read(dest.join("a-big"))), vec![2; BYTES]);
    assert_eq!(ok(fs::read(dest.join("edited"))), b"new");
    assert_eq!(ok(fs::read(dest.join("swapped/child"))), b"now a folder");
    for missing in ["gone", "z-unsent", "node_modules"] {
        assert!(!dest.join(missing).exists(), "{missing}");
    }
    assert_eq!(
        git(&root, &["status", "--porcelain=v1", "-uall"]),
        git(&dest, &["status", "--porcelain=v1", "-uall"])
    );
    // A build may go on in a folder the copy left out. Anything else still stops the removal.
    ok(fs::write(root.join("node_modules/cache"), "rebuilt"));
    ok(source.unchanged());
    ok(fs::write(root.join("edited"), "newer"));
    assert!(source.unchanged().is_err());
}

#[test]
fn project_transfer_gives_up_on_a_project_that_keeps_changing() {
    let (temp, root, dest) = fixture();
    ok(fs::write(root.join("log"), "0"));
    let mut source = ok(Source::scan(root.clone()));
    source.resend = true;
    let mut receiver = ok(Receiver::begin(dest, source.total, source.mode));
    let mut rounds = 0;
    loop {
        while !source.done {
            ok(receiver.write(ok(source.read())));
        }
        rounds += 1;
        ok(fs::write(root.join("log"), "0".repeat(rounds + 1)));
        match source.check() {
            Ok(Checked::Changed(amendment)) => ok(receiver.amend(amendment)),
            Ok(Checked::Unchanged(_)) => panic!("missed a change"),
            Err(message) => {
                assert!(message.contains("changed during transfer"));
                break;
            }
        }
        assert!(rounds < 20);
    }
    drop(receiver);
    assert_eq!(ok(fs::read_dir(temp.path())).count(), 1);
}

#[test]
fn project_transfer_only_skips_build_folders_by_default() {
    let (_temp, root, _dest) = fixture();
    let nested = root.join("nested");
    ok(fs::create_dir(&nested));
    for repo in [&root, &nested] {
        git(repo, &["init", "-q"]);
        ok(fs::write(
            repo.join(".gitignore"),
            "dist/\nbuild/\nuploads/\nsmall/\nios/\n",
        ));
    }
    let large = vec![0; OPTIONAL_BYTES as usize];
    for (path, content) in [
        ("dist/bundle", b"built".as_slice()),
        ("build/tracked", b"kept"),
        ("src/build/output", b"built"),
        ("uploads/photo", &large),
        ("small/note", b"note"),
        ("ios/Pods/pod", &large),
        ("ios/App/app", b"app"),
        ("nested/dist/bundle", b"built"),
        ("coverage/report", b"not ignored"),
    ] {
        let path = root.join(path);
        if let Some(parent) = path.parent() {
            ok(fs::create_dir_all(parent));
        }
        ok(fs::write(path, content));
    }
    git(&root, &["add", "-f", "build/tracked"]);
    let mut source = ok(Source::scan(root));
    let names = |set: &std::collections::BTreeMap<String, Totals>| {
        set.keys().cloned().collect::<Vec<_>>().join(" ")
    };
    assert_eq!(
        names(&source.folders),
        "dist ios/Pods nested/dist src/build"
    );
    assert_eq!(names(&source.optional), "uploads");
    assert!(source.exclude(HashSet::from(["small".to_owned()])).is_err());
    ok(source.exclude(HashSet::from(["uploads".to_owned()])));
}

#[test]
fn project_transfer_accepts_concurrent_requests_and_older_apps() {
    let (temp, root, dest) = fixture();
    let content = vec![7; BYTES * 20];
    ok(fs::write(root.join("big"), &content));
    let jobs = Transfers::default();
    let scan = ok(jobs.run(
        "filesystem.transfer.scan",
        json!({}),
        Some(root.to_string_lossy().into_owned()),
    ));
    assert_eq!(scan.get("window"), Some(&json!(WINDOW)));
    let begin = ok(jobs.run(
        "filesystem.transfer.begin",
        json!({"path":dest,"total":scan.get("total"),"mode":scan.get("mode")}),
        None,
    ));
    let (source, stage) = (ok(field(&scan, "id")), ok(field(&begin, "id")));
    let copy = || {
        loop {
            let batch = ok(jobs.run("filesystem.transfer.read", json!({"id":source}), None));
            if batch.get("end").is_some() {
                return;
            }
            ok(jobs.run(
                "filesystem.transfer.write",
                json!({"id":stage,"batch":batch}),
                None,
            ));
        }
    };
    std::thread::scope(|scope| {
        for _ in 0..3 {
            scope.spawn(copy);
        }
    });
    let checked = ok(jobs.run("filesystem.transfer.check", json!({"id":source}), None));
    ok(jobs.run(
        "filesystem.transfer.commit",
        json!({"id":stage,"checksum":checked.get("checksum")}),
        None,
    ));
    assert_eq!(ok(fs::read(dest.join("big"))), content);

    // One batch at a time, without numbers.
    let second = dest.with_extension("second");
    let mut old = ok(Source::scan(root));
    let mut receiver = ok(Receiver::begin(second.clone(), old.total, old.mode));
    while !old.done {
        let mut batch = ok(old.read());
        batch.seq = None;
        ok(receiver.write(batch));
    }
    let checksum = ok(sync(&mut old, &mut receiver));
    ok(receiver.commit(&checksum));
    assert_eq!(ok(fs::read(second.join("big"))), content);
    assert_eq!(ok(fs::read_dir(temp.path())).count(), 3);
}

#[test]
fn project_transfer_never_leaves_out_files_a_repository_tracks() {
    let (_temp, root, dest) = fixture();
    git(&root, &["init", "-q"]);
    ok(fs::write(
        root.join(".gitignore"),
        "target/*\n!target/keep\nvendor/\nbuild/\ndist/\n",
    ));
    for path in [
        "target/output",
        "vendor/nested/dist/tracked",
        "build/checkout/work",
        "dist/bundle",
    ] {
        let path = root.join(path);
        if let Some(parent) = path.parent() {
            ok(fs::create_dir_all(parent));
        }
        ok(fs::write(path, "content"));
    }
    git(&root.join("vendor/nested"), &["init", "-q"]);
    git(&root.join("vendor/nested"), &["add", "-f", "dist/tracked"]);
    git(&root.join("build/checkout"), &["init", "-q"]);
    let mut source = ok(Source::scan(root.clone()));
    // `target` has an exception, and the others hold repositories.
    assert_eq!(source.folders.keys().collect::<Vec<_>>(), ["dist"]);

    // Git starts to track a file in a folder the copy leaves out.
    ok(source.exclude(HashSet::from(["dist".to_owned()])));
    source.resend = true;
    let total = Totals {
        files: source.total.files - 1,
        bytes: source.total.bytes - 7,
    };
    let mut receiver = ok(Receiver::begin(dest, total, source.mode));
    while !source.done {
        ok(receiver.write(ok(source.read())));
    }
    git(&root, &["add", "-f", "dist/bundle"]);
    assert!(source.check().is_err());
}

#[test]
fn project_transfer_keeps_a_busy_transfer() {
    let slots = Slots::default();
    let id = slots.insert(1);
    ok(slots.with(&id, |_| {
        assert!(slots.take(&id).is_err());
        Ok(())
    }));
    assert_eq!(ok(slots.take(&id)), 1);
    assert!(slots.take(&id).is_err());
}
