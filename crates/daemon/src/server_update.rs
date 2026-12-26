//! Updates this server to an exact release on request (`server.update_start`).
//!
//! The running daemon downloads and verifies the release with `scripts/install.sh`, then hands
//! over to `crates/ssh/src/update.sh`, the script the SSH updater also uses. Restarting the
//! service kills everything in its cgroup (systemd) or job (launchd), so that script runs as a
//! separate transient unit or job. It reports back through files in `<data_dir>/server-update`,
//! which whichever daemon runs next reads.

pub mod database;
#[path = "../../ssh/src/version.rs"]
mod version;

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tracing::{info, warn};

/// Under the data directory: the update's request, outcome, log and database backup.
pub const UPDATE_DIR: &str = "server-update";

const INSTALLER: &str = include_str!("../../../scripts/install.sh");
const UPDATE: &str = include_str!("../../ssh/src/update.sh");
const BOOTSTRAP: &str = include_str!("../../ssh/src/bootstrap.sh");

/// The transient systemd unit, and the launchd job, the updater runs as.
const UPDATER_UNIT: &str = "kingscode-update";
const UPDATER_LABEL: &str = "com.kingscode.daemon.update";
const COMMAND_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a launched updater may take to write its PID before it counts as dead.
const UPDATER_START_MS: i64 = 30_000;

/// Set only by the headless `kingscode serve`. The desktop app updates itself.
#[derive(Debug, Clone, Default)]
pub struct ServerUpdateConfig {
    /// Where releases come from instead of GitHub, chosen on the server (`KINGSCODE_DOWNLOAD_BASE`).
    pub download_base: Option<String>,
}

/// Why this server cannot update itself. Public, so it names no paths.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Blocked {
    DesktopApp,
    UnsupportedPlatform,
    CustomInstall,
    NoService,
    ServiceDisabled,
    ServiceMismatch,
    MissingTools,
}

impl Blocked {
    fn message(self) -> &'static str {
        match self {
            Self::DesktopApp => {
                "This server runs inside the KingsCode app. Update the app instead."
            }
            Self::UnsupportedPlatform => "Servers can only update themselves on Linux and macOS.",
            Self::CustomInstall => "This server was not installed with install.sh.",
            Self::NoService => "This server does not run as a KingsCode service.",
            Self::ServiceDisabled => "The KingsCode service is disabled.",
            Self::ServiceMismatch => "The KingsCode service does not manage this server.",
            Self::MissingTools => "This server lacks a tool the update needs.",
        }
    }
}

/// An `install.sh` layout whose `current` release is the running one.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Install {
    root: PathBuf,
    /// The executable named by the service definition, which may pin a version.
    service_executable: PathBuf,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Phase {
    Downloading,
    Installing,
}

/// `request.json`: the last accepted update.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    id: String,
    from_version: String,
    target_version: String,
    phase: Phase,
    /// When `phase` began, in epoch milliseconds.
    at_ms: i64,
}

/// The last update as clients see it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub id: String,
    pub from_version: String,
    pub target_version: String,
    /// `downloading`, `installing`, `committed`, `rolled-back` or `failed`.
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl UpdateStatus {
    fn is_pending(&self) -> bool {
        matches!(self.status.as_str(), "downloading" | "installing")
    }
}

pub struct ServerUpdates {
    data_dir: PathBuf,
    environment_id: String,
    version: String,
    config: ServerUpdateConfig,
    install: Result<Install, Blocked>,
    started_at_ms: i64,
    /// Held while a request is checked and accepted, so two clicks cannot both start one.
    accepting: tokio::sync::Mutex<()>,
}

impl ServerUpdates {
    pub async fn detect(
        config: Option<ServerUpdateConfig>,
        data_dir: &Path,
        environment_id: &str,
        version: &str,
    ) -> Self {
        let install = match &config {
            Some(config) => detect_install(config, data_dir, version).await,
            None => Err(Blocked::DesktopApp),
        };
        let updates = Self {
            data_dir: data_dir.to_path_buf(),
            environment_id: environment_id.to_string(),
            version: version.to_string(),
            config: match config {
                Some(config) => config,
                None => ServerUpdateConfig::default(),
            },
            install,
            started_at_ms: crate::now_ms(),
            accepting: tokio::sync::Mutex::new(()),
        };
        // Downloads run inside the daemon, so one that was under way died with the last one.
        if let Some(request) = updates.read_request()
            && request.phase == Phase::Downloading
            && updates.read_outcome(&request.id).is_none()
        {
            updates.settle(
                &request.id,
                "failed",
                "The server stopped during the download.",
            );
        }
        updates
    }

    /// Adds this server's update support to its public capabilities.
    pub fn describe(&self, capabilities: &mut serde_json::Map<String, Value>) {
        match &self.install {
            Ok(_) => {
                capabilities.insert("serverSelfUpdate".to_string(), json!("boot-service"));
                capabilities.insert("serverSelfUpdateProgress".to_string(), json!(true));
            }
            Err(blocked) => {
                capabilities.insert("serverSelfUpdateBlocked".to_string(), json!(blocked));
            }
        }
    }

    fn dir(&self) -> PathBuf {
        self.data_dir.join(UPDATE_DIR)
    }

    fn read_request(&self) -> Option<Request> {
        match fs::read(self.dir().join("request.json")) {
            Ok(raw) => serde_json::from_slice(&raw).ok(),
            Err(_) => None,
        }
    }

    fn write_request(&self, request: &Request) -> Result<(), String> {
        let raw = match serde_json::to_vec(request) {
            Ok(raw) => raw,
            Err(err) => return Err(err.to_string()),
        };
        write_private(&self.dir().join("request.json"), &raw)
    }

    /// The outcome of update `id`: its status, then its reason.
    fn read_outcome(&self, id: &str) -> Option<(String, Option<String>)> {
        let Ok(raw) = fs::read_to_string(self.dir().join("outcome")) else {
            return None;
        };
        let mut lines = raw.splitn(3, '\n');
        let (Some(for_id), Some(status), reason) = (lines.next(), lines.next(), lines.next())
        else {
            return None;
        };
        if for_id != id || !matches!(status, "committed" | "rolled-back" | "failed") {
            return None;
        }
        let reason = reason
            .map(str::trim)
            .filter(|reason| !reason.is_empty())
            .map(str::to_string);
        Some((status.to_string(), reason))
    }

    /// Ends update `id` for an updater that cannot, and frees its lock.
    fn settle(&self, id: &str, status: &str, reason: &str) {
        let outcome = format!("{id}\n{status}\n{reason}\n");
        if let Err(err) = write_private(&self.dir().join("outcome"), outcome.as_bytes()) {
            warn!(error = %err, "could not record the outcome of a server update");
        }
        if let Ok(install) = &self.install {
            unlock(&install.root, id);
        }
    }

    /// Whether the updater for this data directory is still running.
    fn updater_alive(&self, request: &Request) -> bool {
        let pid = fs::read_to_string(self.dir().join("updater.pid"))
            .ok()
            .and_then(|raw| raw.trim().parse::<u32>().ok());
        let Some(pid) = pid else {
            return crate::now_ms().saturating_sub(request.at_ms) < UPDATER_START_MS;
        };
        // After a reboot the PID can belong to anything, so match the script it runs.
        let script = self.dir().join("updater.sh");
        let pid = sysinfo::Pid::from_u32(pid);
        let mut system = sysinfo::System::new();
        system.refresh_processes_specifics(
            sysinfo::ProcessesToUpdate::Some(&[pid]),
            true,
            sysinfo::ProcessRefreshKind::nothing().with_cmd(sysinfo::UpdateKind::Always),
        );
        system
            .process(pid)
            .is_some_and(|process| process.cmd().iter().any(|arg| arg == script.as_os_str()))
    }

    /// The last update, pending until its updater has said how it ended.
    pub fn status(&self) -> Option<UpdateStatus> {
        let Some(request) = self.read_request() else {
            return None;
        };
        let describe = |status: &str, reason: Option<String>| UpdateStatus {
            id: request.id.clone(),
            from_version: request.from_version.clone(),
            target_version: request.target_version.clone(),
            status: status.to_string(),
            reason,
        };
        if let Some((status, reason)) = self.read_outcome(&request.id) {
            return Some(describe(&status, reason));
        }
        if request.phase == Phase::Downloading {
            return Some(describe("downloading", None));
        }
        if self.updater_alive(&request) {
            return Some(describe("installing", None));
        }
        // It may have finished between the two checks above.
        if self.read_outcome(&request.id).is_none() {
            if self.version == request.target_version {
                self.settle(&request.id, "committed", "");
            } else {
                self.settle(
                    &request.id,
                    "failed",
                    "The updater stopped before it finished, for example because the server lost power.",
                );
            }
        }
        self.read_outcome(&request.id)
            .map(|(status, reason)| describe(&status, reason))
    }

    /// The `server.update_status` result.
    pub fn report(&self) -> Value {
        json!({ "startedAtMs": self.started_at_ms, "update": self.status() })
    }

    /// Accepts an update to exactly `target` and returns its id. The work outlives the caller's
    /// connection. Asking again for the version already under way joins that update.
    pub async fn start(self: &Arc<Self>, target: &str) -> Result<UpdateStatus, String> {
        let install = match &self.install {
            Ok(install) => install.clone(),
            Err(blocked) => return Err(blocked.message().to_string()),
        };
        if let Err(message) = check_target(&self.version, target) {
            return Err(message);
        }
        let _accepting = self.accepting.lock().await;
        if let Some(current) = self.status().filter(UpdateStatus::is_pending) {
            return if current.target_version == target {
                Ok(current)
            } else {
                Err(format!(
                    "This server is already updating to {}.",
                    current.target_version
                ))
            };
        }
        let request = Request {
            id: uuid::Uuid::new_v4().to_string(),
            from_version: self.version.clone(),
            target_version: target.to_string(),
            phase: Phase::Downloading,
            at_ms: crate::now_ms(),
        };
        if let Err(message) = lock(&install.root, &request.id) {
            return Err(message);
        }
        let accepted = database::ensure_update_dir(&self.data_dir).and_then(|dir| {
            for stale in ["outcome", "updater.pid"] {
                match fs::remove_file(dir.join(stale)) {
                    Err(err) if err.kind() != ErrorKind::NotFound => return Err(err.to_string()),
                    _ => {}
                }
            }
            self.write_request(&request)
        });
        if let Err(message) = accepted {
            unlock(&install.root, &request.id);
            return Err(format!("Cannot prepare the update: {message}"));
        }
        info!(target, id = %request.id, "updating this server");
        let updates = Arc::clone(self);
        let id = request.id.clone();
        tokio::spawn(async move {
            if let Err(message) = updates.stage_and_hand_over(&install, request).await {
                warn!(error = %message, "server update failed");
                updates.settle(&id, "failed", &message);
            }
        });
        match self.status() {
            Some(status) => Ok(status),
            None => Err("Cannot read the update that was just started.".to_string()),
        }
    }

    async fn stage_and_hand_over(
        &self,
        install: &Install,
        mut request: Request,
    ) -> Result<(), String> {
        if let Err(message) = database::check(&self.data_dir) {
            return Err(message);
        }
        if let Err(message) = self.stage(install, &request.target_version).await {
            return Err(message);
        }
        let script = self.dir().join("updater.sh");
        let source = self.updater_script(install, &request);
        if let Err(message) = write_private(&script, source.as_bytes()) {
            return Err(message);
        }
        // Recorded first: the updater can stop this daemon as soon as it launches.
        request.phase = Phase::Installing;
        request.at_ms = crate::now_ms();
        if let Err(message) = self.write_request(&request) {
            return Err(message);
        }
        launch_updater(&script).await
    }

    /// Downloads and verifies the release into `versions/<target>` without activating it.
    async fn stage(&self, install: &Install, target: &str) -> Result<(), String> {
        let mut command = Command::new("/bin/sh");
        command
            .arg("-s")
            .env("KINGSCODE_VERSION", target)
            .env("KINGSCODE_STAGE_ONLY", "1")
            .env("KINGSCODE_INSTALL_DIR", &install.root)
            .env_remove("KINGSCODE_BIN_DIR")
            .env_remove("KINGSCODE_DOWNLOAD_BASE")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        if let Some(base) = &self.config.download_base {
            command.env("KINGSCODE_DOWNLOAD_BASE", base);
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(err) => return Err(format!("Cannot run the installer: {err}")),
        };
        // A stalled download must end, or it would hold the update lock forever.
        let script = format!(
            "if command -v curl >/dev/null 2>&1; then\n\
             curl() {{ command curl --connect-timeout 30 --max-time 1200 \"$@\"; }}\n\
             elif command -v wget >/dev/null 2>&1; then\n\
             wget() {{ command wget -T 60 -t 2 \"$@\"; }}\n\
             fi\n{INSTALLER}"
        );
        if let Some(mut stdin) = child.stdin.take() {
            // The exit status below reports an installer that stopped reading.
            let _ = stdin.write_all(script.as_bytes()).await;
        }
        let output = match child.wait_with_output().await {
            Ok(output) => output,
            Err(err) => return Err(format!("Cannot run the installer: {err}")),
        };
        if output.status.success() {
            return Ok(());
        }
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail = match stderr.lines().rev().find(|line| !line.trim().is_empty()) {
            Some(line) => line.trim().trim_start_matches("error: ").to_string(),
            None => "the installer failed".to_string(),
        };
        Err(format!("Could not download KingsCode {target}: {detail}"))
    }

    fn updater_script(&self, install: &Install, request: &Request) -> String {
        use std::fmt::Write as _;
        let mut script = String::new();
        let mut export = |name: &str, value: &str| {
            let _ = writeln!(script, "export {name}={}", shell_quote(value));
        };
        // Neither a transient unit nor a launchd job inherits this daemon's environment.
        for name in [
            "HOME",
            "PATH",
            "XDG_CONFIG_HOME",
            "XDG_RUNTIME_DIR",
            "DBUS_SESSION_BUS_ADDRESS",
        ] {
            if let Ok(value) = std::env::var(name)
                && !value.is_empty()
            {
                export(name, &value);
            }
        }
        export("KINGSCODE_UPDATE_ID", &request.id);
        export("KINGSCODE_VERSION", &request.target_version);
        export("KINGSCODE_SSH_PREVIOUS", &request.from_version);
        export("KINGSCODE_SSH_PID", &std::process::id().to_string());
        export("KINGSCODE_INSTALL_DIR", &install.root.to_string_lossy());
        export("KINGSCODE_SSH_DATA_DIR", &self.data_dir.to_string_lossy());
        export(
            "KINGSCODE_SSH_SERVICE_BIN",
            &install.service_executable.to_string_lossy(),
        );
        export(
            "KINGSCODE_SSH_ENVIRONMENT_JSON",
            &json!(self.environment_id).to_string(),
        );
        let log = self.dir().join("updater.log");
        let _ = writeln!(
            script,
            "umask 077\nexec >{} 2>&1 </dev/null",
            shell_quote(&log.to_string_lossy())
        );
        format!("{script}set -- self-update\n{UPDATE}{BOOTSTRAP}")
    }
}

/// Accepts only an exact, newer release version.
fn check_target(current: &str, target: &str) -> Result<(), String> {
    let parsed = if target.len() <= 64 && !target.contains('+') {
        version::parse(target)
    } else {
        None
    };
    match (parsed, version::parse(current)) {
        (None, _) => Err("Invalid KingsCode release version.".to_string()),
        (_, None) => Err(format!("This server runs a development build ({current}).")),
        (Some(target_version), Some(current_version)) if target_version > current_version => Ok(()),
        _ => Err(format!(
            "This server already runs KingsCode {current}, which is not older than {target}."
        )),
    }
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn write_private(path: &Path, contents: &[u8]) -> Result<(), String> {
    use std::io::Write as _;
    let tmp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = options
        .open(&tmp)
        .and_then(|mut file| file.write_all(contents))
        .and_then(|()| fs::rename(&tmp, path));
    if let Err(err) = result {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Cannot write {}: {err}", path.display()));
    }
    Ok(())
}

fn lock_dir(root: &Path) -> PathBuf {
    root.join(".ssh-update")
}

/// Takes the lock the SSH updater uses. `owner` lets a later daemon free only its own.
fn lock(root: &Path, id: &str) -> Result<(), String> {
    let dir = lock_dir(root);
    match fs::create_dir(&dir) {
        Ok(()) => {}
        Err(err) if err.kind() == ErrorKind::AlreadyExists => {
            return Err(format!(
                "Another update is running on this server. If none is, remove {} there and retry.",
                dir.display()
            ));
        }
        Err(err) => return Err(format!("Cannot lock {}: {err}", dir.display())),
    }
    if let Err(message) = write_private(&dir.join("owner"), id.as_bytes()) {
        let _ = fs::remove_dir(&dir);
        return Err(message);
    }
    Ok(())
}

fn unlock(root: &Path, id: &str) {
    let dir = lock_dir(root);
    if fs::read_to_string(dir.join("owner")).is_ok_and(|owner| owner.trim() == id) {
        for file in ["link", "owner"] {
            let _ = fs::remove_file(dir.join(file));
        }
        let _ = fs::remove_dir(&dir);
    }
}

/// Finds the `install.sh` root of `exe`, spelled the way the installer wrote `current`.
fn find_root(exe: &Path, version: &str) -> Option<PathBuf> {
    let Ok(exe) = exe.canonicalize() else {
        return None;
    };
    let Some(root) = exe.ancestors().nth(4) else {
        return None;
    };
    let relative = Path::new("versions").join(version);
    if exe != root.join(&relative).join("bin/kingscode") {
        return None;
    }
    let Ok(active) = fs::read_link(root.join("current")) else {
        return None;
    };
    if !active.is_absolute() || !active.ends_with(&relative) {
        return None;
    }
    let Some(spelled) = active.ancestors().nth(2) else {
        return None;
    };
    (spelled.canonicalize().ok().as_deref() == Some(root)).then(|| spelled.to_path_buf())
}

fn in_path(program: &str) -> bool {
    std::env::var_os("PATH")
        .is_some_and(|path| std::env::split_paths(&path).any(|dir| dir.join(program).is_file()))
}

async fn output(command: &mut Command) -> Option<String> {
    command.stdin(Stdio::null()).kill_on_drop(true);
    match tokio::time::timeout(COMMAND_TIMEOUT, command.output()).await {
        Ok(Ok(output)) if output.status.success() => {
            Some(String::from_utf8_lossy(&output.stdout).into_owned())
        }
        _ => None,
    }
}

/// `gui/<uid>`, the launchd domain of the installed agent.
async fn launchd_domain() -> Option<String> {
    output(Command::new("id").arg("-u"))
        .await
        .map(|uid| format!("gui/{}", uid.trim()))
}

async fn service_pid() -> Option<u32> {
    if cfg!(target_os = "linux") {
        return output(Command::new("systemctl").args([
            "--user",
            "show",
            "kingscode.service",
            "--property=MainPID",
            "--value",
        ]))
        .await
        .and_then(|pid| pid.trim().parse().ok());
    }
    let Some(domain) = launchd_domain().await else {
        return None;
    };
    output(Command::new("launchctl").args(["print", &format!("{domain}/com.kingscode.daemon")]))
        .await
        .and_then(|job| {
            job.lines()
                .find_map(|line| line.trim().strip_prefix("pid = "))
                .and_then(|pid| pid.trim().parse().ok())
        })
}

/// What `kingscode service status --json` says about the installed service.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServiceStatus {
    installed: bool,
    enabled: Option<bool>,
    data_dir_matches: Option<bool>,
    executable: Option<PathBuf>,
}

fn check_service(status: ServiceStatus, exe: &Path, runs_here: bool) -> Result<PathBuf, Blocked> {
    if !status.installed {
        return Err(Blocked::NoService);
    }
    if status.enabled != Some(true) {
        return Err(Blocked::ServiceDisabled);
    }
    match status.executable {
        Some(executable)
            if runs_here
                && status.data_dir_matches == Some(true)
                && matches!((executable.canonicalize(), exe.canonicalize()), (Ok(a), Ok(b)) if a == b) =>
        {
            Ok(executable)
        }
        _ => Err(Blocked::ServiceMismatch),
    }
}

async fn detect_install(
    config: &ServerUpdateConfig,
    data_dir: &Path,
    version: &str,
) -> Result<Install, Blocked> {
    if !cfg!(any(target_os = "linux", target_os = "macos")) {
        return Err(Blocked::UnsupportedPlatform);
    }
    let Ok(exe) = std::env::current_exe() else {
        return Err(Blocked::CustomInstall);
    };
    let Some(root) = find_root(&exe, version) else {
        return Err(Blocked::CustomInstall);
    };
    let status = output(
        Command::new(&exe)
            .args(["service", "status", "--json", "--data-dir"])
            .arg(data_dir),
    )
    .await
    .and_then(|raw| serde_json::from_str::<ServiceStatus>(&raw).ok());
    let Some(status) = status else {
        return Err(Blocked::ServiceMismatch);
    };
    let runs_here = service_pid().await == Some(std::process::id());
    let service_executable = match check_service(status, &exe, runs_here) {
        Ok(executable) => executable,
        Err(blocked) => return Err(blocked),
    };
    let downloads = in_path("curl")
        || in_path("wget")
        || config
            .download_base
            .as_deref()
            .is_some_and(|base| base.starts_with("file://"));
    let checksums = in_path("sha256sum") || in_path("shasum");
    let launches = !cfg!(target_os = "linux") || in_path("systemd-run");
    if !(downloads && checksums && launches) {
        return Err(Blocked::MissingTools);
    }
    Ok(Install {
        root,
        service_executable,
    })
}

/// Starts the updater outside this daemon's own service.
async fn launch_updater(script: &Path) -> Result<(), String> {
    let mut command = if cfg!(target_os = "linux") {
        let mut command = Command::new("systemd-run");
        command
            .args(["--user", "--collect", "--quiet"])
            .arg(format!("--unit={UPDATER_UNIT}"))
            .arg("--description=KingsCode server update")
            .arg("/bin/sh")
            .arg(script);
        command
    } else {
        let Some(domain) = launchd_domain().await else {
            return Err("Cannot find the launchd domain of this user.".to_string());
        };
        // Outside ~/Library/LaunchAgents, so launchd never runs it again at login.
        let plist = script.with_extension("plist");
        if let Err(message) = write_private(&plist, updater_plist(script).as_bytes()) {
            return Err(message);
        }
        // A finished job stays loaded until logout and would refuse the new one.
        let _ = output(
            Command::new("launchctl").args(["bootout", &format!("{domain}/{UPDATER_LABEL}")]),
        )
        .await;
        let mut command = Command::new("launchctl");
        command.args(["bootstrap", &domain]).arg(plist);
        command
    };
    command.stdin(Stdio::null());
    match tokio::time::timeout(COMMAND_TIMEOUT, command.output()).await {
        Ok(Ok(output)) if output.status.success() => Ok(()),
        Ok(Ok(output)) => Err(format!(
            "Could not start the updater: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )),
        Ok(Err(err)) => Err(format!("Could not start the updater: {err}")),
        Err(_) => Err("Could not start the updater: the service manager did not answer.".into()),
    }
}

fn updater_plist(script: &Path) -> String {
    let script = script
        .to_string_lossy()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{UPDATER_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>{script}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
"#
    )
}
