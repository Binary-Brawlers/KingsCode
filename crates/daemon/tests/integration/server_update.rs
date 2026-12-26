//! Updates a real `kingscode` daemon end to end: `server.update_start`, the installer, the
//! updater that outlives the daemon, and rollback. Everything runs in a temporary HOME under a
//! fake service manager (`tests/fixtures/server-update.sh`).
#![cfg(target_os = "linux")]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sqlx::sqlite::SqliteConnectOptions;
use sqlx::{Connection as _, SqliteConnection};

use crate::remote_auth::{connect_ws_authenticated, ws_rpc_raw};

struct Server {
    dir: tempfile::TempDir,
    home: PathBuf,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = Command::new(self.home.join("bin/systemctl"))
            .args(["--user", "stop", "kingscode.service"])
            .env("HOME", &self.home)
            .status();
        if std::thread::panicking() {
            for log in ["manager/daemon.log", "data/server-update/updater.log"] {
                match fs::read_to_string(self.home.join(log)) {
                    Ok(text) => eprintln!("--- {log}\n{text}"),
                    Err(err) => eprintln!("--- {log}: {err}"),
                }
            }
        }
        let _ = self.dir.path();
    }
}

fn text(value: &Value, key: &str) -> String {
    match value.get(key).and_then(Value::as_str) {
        Some(text) => text.to_string(),
        None => panic!("no {key} in {value}"),
    }
}

impl Server {
    async fn start() -> Self {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let Ok(dir) = tempfile::tempdir() else {
            panic!("temporary home")
        };
        let Ok(home) = dir.path().canonicalize() else {
            panic!("canonical home")
        };
        let server = Self { dir, home };
        let status = Command::new("sh")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/fixtures/server-update.sh"
            ))
            .arg(env!("CARGO_BIN_EXE_kingscode"))
            .arg(&server.home)
            .status();
        assert!(status.is_ok_and(|status| status.success()), "fixture");
        server.wait_for("1.0.0").await;
        server
    }

    fn runtime(&self) -> Option<Value> {
        match fs::read(self.home.join("data/runtime.json")) {
            Ok(raw) => serde_json::from_slice(&raw).ok(),
            Err(_) => None,
        }
    }

    /// The public descriptor of the running daemon, once it runs `version`.
    async fn wait_for(&self, version: &str) -> Value {
        let deadline = Instant::now() + Duration::from_secs(60);
        while Instant::now() < deadline {
            if let Some(runtime) = self.runtime() {
                let url = format!(
                    "{}/.well-known/kingscode/environment",
                    text(&runtime, "httpUrl").trim_end_matches('/')
                );
                if let Ok(response) = reqwest::get(url).await
                    && let Ok(body) = response.bytes().await
                    && let Ok(descriptor) = serde_json::from_slice::<Value>(&body)
                    && text(&descriptor, "serverVersion") == version
                {
                    return descriptor;
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("the server never ran {version}")
    }

    /// Sends one request over its own connection, which closes with the reply.
    async fn rpc(&self, method: &str, params: Value) -> Result<Value, String> {
        let Some(runtime) = self.runtime() else {
            return Err("not running".to_string());
        };
        let url = text(&runtime, "httpUrl").replacen("http", "ws", 1);
        let url = format!("{}/ws", url.trim_end_matches('/'));
        let mut ws = connect_ws_authenticated(&url, &text(&runtime, "token")).await;
        ws_rpc_raw(&mut ws, "1", method, params)
            .await
            .map_err(|err| err.message)
    }

    async fn update(&self, version: &str) -> Result<Value, String> {
        self.rpc("server.update_start", json!({ "targetVersion": version }))
            .await
    }

    /// The outcome of update `id`, asked again after every restart like a client would.
    async fn outcome(&self, id: &str) -> Value {
        let deadline = Instant::now() + Duration::from_secs(90);
        while Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(200)).await;
            // While the daemon restarts there is nothing to connect to.
            let Some(runtime) = self.runtime() else {
                continue;
            };
            if reqwest::get(text(&runtime, "httpUrl")).await.is_err() {
                continue;
            }
            if let Ok(report) = self.rpc("server.update_status", json!({})).await
                && let Some(update) = report.get("update")
                && !["downloading", "installing"].contains(&text(update, "status").as_str())
            {
                assert_eq!(text(update, "id"), id);
                return update.clone();
            }
        }
        panic!("update {id} never ended")
    }

    async fn set_worktrees_dir(&self, value: &str) {
        let Ok(current) = self.rpc("system.settings_get", json!({})).await else {
            panic!("read settings")
        };
        let mut settings = current;
        if let Some(fields) = settings.get_mut("settings").and_then(Value::as_object_mut) {
            fields.insert("worktreesDir".to_string(), json!(value));
        }
        let saved = self.rpc("system.settings_set", settings).await;
        assert!(saved.is_ok(), "{saved:?}");
    }

    async fn worktrees_dir(&self) -> Option<String> {
        self.rpc("system.settings_get", json!({}))
            .await
            .ok()
            .and_then(|result| {
                result
                    .pointer("/settings/worktreesDir")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
    }

    fn root(&self) -> PathBuf {
        self.home.join(".local/lib/kingscode")
    }

    fn unit(&self) -> String {
        match fs::read_to_string(self.home.join(".config/systemd/user/kingscode.service")) {
            Ok(unit) => unit,
            Err(err) => panic!("service definition: {err}"),
        }
    }

    async fn assert_installed(&self, version: &str) {
        assert_eq!(
            fs::read_link(self.root().join("current")).ok(),
            Some(self.root().join("versions").join(version))
        );
        // The updater reports the outcome first, then releases the lock as its last step.
        let lock = self.root().join(".ssh-update");
        let deadline = Instant::now() + Duration::from_secs(10);
        while lock.exists() {
            assert!(Instant::now() < deadline, "lock left behind");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

fn environment_id(descriptor: &Value) -> String {
    text(descriptor, "environmentId")
}

#[tokio::test]
async fn updates_itself_to_the_requested_version_once() {
    let server = Server::start().await;
    let before = server.wait_for("1.0.0").await;
    assert_eq!(
        before.pointer("/capabilities/serverSelfUpdate"),
        Some(&json!("boot-service"))
    );
    server.set_worktrees_dir("/kept").await;

    // Nothing but a newer release version gets anywhere near the installer.
    for invalid in [
        "",
        "latest",
        "1.0.0",
        "0.9.9",
        "1.1",
        "1.1.0+build",
        "../1.1.0",
        "1.1.0;id",
        "https://example.com/1.1.0",
    ] {
        assert!(server.update(invalid).await.is_err(), "accepted {invalid}");
    }
    let url = json!({ "targetVersion": "1.1.0", "downloadBase": "file:///tmp" });
    assert!(server.rpc("server.update_start", url).await.is_err());

    // The SSH updater holds the same lock.
    let lock = server.root().join(".ssh-update");
    assert!(fs::create_dir(&lock).is_ok());
    let busy = server.update("1.1.0").await;
    assert!(
        busy.as_ref()
            .is_err_and(|message| message.contains("Another update is running")),
        "{busy:?}"
    );
    assert!(fs::remove_dir(&lock).is_ok());

    // Two clients click together, then both lose their connection.
    let (first, second) = tokio::join!(server.update("1.1.0"), server.update("1.1.0"));
    let (Ok(first), Ok(second)) = (first, second) else {
        panic!("both clients should follow the same update")
    };
    let id = text(&first, "id");
    assert_eq!(id, text(&second, "id"));

    let after = server.wait_for("1.1.0").await;
    assert_eq!(text(&server.outcome(&id).await, "status"), "committed");
    assert_eq!(environment_id(&before), environment_id(&after));
    assert_eq!(server.worktrees_dir().await.as_deref(), Some("/kept"));
    server.assert_installed("1.1.0").await;
    let unit = server.unit();
    assert!(!unit.contains("/versions/"), "still pinned: {unit}");
    assert!(unit.contains("--no-web"), "lost its options: {unit}");
    assert_eq!(
        after.pointer("/capabilities/serverSelfUpdate"),
        Some(&json!("boot-service"))
    );
    let backup = server.home.join("data/server-update/kingscode.db");
    let mode = fs::metadata(backup).map(|meta| meta.permissions().mode() & 0o777);
    assert_eq!(mode.ok(), Some(0o600));
}

/// What a newer release's migration leaves behind: a schema the old release refuses to open.
async fn migrated_copy(live: &Path, copy: &Path) {
    let copied = kingscode_core::CoreDb::snapshot_into(live, copy).await;
    assert!(copied.is_ok(), "{copied:?}");
    let options = SqliteConnectOptions::new().filename(copy);
    let Ok(mut db) = SqliteConnection::connect_with(&options).await else {
        panic!("open the copy")
    };
    let migrated = sqlx::raw_sql(
        "UPDATE environment_meta SET label = 'migrated';
         INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time)
         VALUES (99999999, 'future', TRUE, x'00', 0);",
    )
    .execute(&mut db)
    .await;
    assert!(migrated.is_ok(), "{migrated:?}");
    let _ = db.close().await;
}

#[tokio::test]
async fn a_broken_release_leaves_the_old_version_and_its_data() {
    let server = Server::start().await;
    let before = server.wait_for("1.0.0").await;
    let unit = server.unit();
    let pid = server
        .runtime()
        .and_then(|runtime| runtime.get("pid").cloned());

    let Ok(update) = server.update("1.0.1").await else {
        panic!("start the update")
    };
    let outcome = server.outcome(&text(&update, "id")).await;
    assert_eq!(text(&outcome, "status"), "failed");
    assert!(
        text(&outcome, "reason").contains("checksum mismatch"),
        "{outcome}"
    );
    // The download failed, so the daemon never stopped.
    assert_eq!(
        server
            .runtime()
            .and_then(|runtime| runtime.get("pid").cloned()),
        pid
    );
    server.assert_installed("1.0.0").await;

    for (kept, migrates) in [("/before", false), ("/before-migration", true)] {
        if migrates {
            let live = server.home.join("data/kingscode.db");
            migrated_copy(&live, &server.home.join("migrated.db")).await;
        }
        server.set_worktrees_dir(kept).await;
        let Ok(update) = server.update("1.0.2").await else {
            panic!("start the update")
        };
        let outcome = server.outcome(&text(&update, "id")).await;
        assert_eq!(text(&outcome, "status"), "rolled-back", "{outcome}");
        assert!(
            text(&outcome, "reason").contains("Restored KingsCode 1.0.0"),
            "{outcome}"
        );
        let after = server.wait_for("1.0.0").await;
        assert_eq!(environment_id(&before), environment_id(&after));
        assert_eq!(text(&before, "label"), text(&after, "label"));
        assert_eq!(server.worktrees_dir().await.as_deref(), Some(kept));
        assert_eq!(server.unit(), unit);
        server.assert_installed("1.0.0").await;
    }
}

#[tokio::test]
async fn only_a_service_from_the_installer_offers_updates() {
    let server = Server::start().await;
    let stopped = Command::new(server.home.join("bin/systemctl"))
        .args(["--user", "stop", "kingscode.service"])
        .env("HOME", &server.home)
        .status();
    assert!(stopped.is_ok_and(|status| status.success()));
    let _ = fs::remove_file(server.home.join("data/runtime.json"));
    let unit = server.home.join(".config/systemd/user/kingscode.service");
    let release = server.root().join("versions/1.0.0");
    let copy = server.home.join("copy/1.0.0");
    let Some(copy_parent) = copy.parent() else {
        panic!("copy parent")
    };
    assert!(fs::create_dir(copy_parent).is_ok());
    let copied = Command::new("cp")
        .arg("-r")
        .args([&release, &copy])
        .status();
    assert!(copied.is_ok_and(|status| status.success()));

    for (exe, installed, blocked) in [
        (&copy, true, "custom-install"),
        (&release, true, "service-mismatch"),
        (&release, false, "no-service"),
    ] {
        if !installed {
            assert!(fs::remove_file(&unit).is_ok());
        }
        let spawned = Command::new("sh")
            .arg(server.home.join("manager/env"))
            .arg(exe.join("bin/kingscode"))
            .args(["serve", "--port", "0", "--no-web", "--data-dir"])
            .arg(server.home.join("data"))
            .spawn();
        let Ok(mut daemon) = spawned else {
            panic!("start {}", exe.display())
        };
        let descriptor = server.wait_for("1.0.0").await;
        assert_eq!(
            descriptor.pointer("/capabilities/serverSelfUpdateBlocked"),
            Some(&json!(blocked)),
        );
        assert_eq!(descriptor.pointer("/capabilities/serverSelfUpdate"), None);
        assert!(server.update("1.1.0").await.is_err());
        let _ = daemon.kill();
        let _ = daemon.wait();
        let _ = fs::remove_file(server.home.join("data/runtime.json"));
    }
}
