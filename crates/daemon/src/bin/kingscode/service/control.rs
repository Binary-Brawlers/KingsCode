//! Machine-readable inspection and guarded startup of an existing user service.
use std::path::{Path, PathBuf};
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::process::Command;

use serde::Serialize;
use serde_json::json;

#[cfg(any(target_os = "linux", target_os = "macos"))]
use super::definition::{Definition, stable_executable};
use crate::args::InfoArgs;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    schema: u8,
    supported: bool,
    manager: Option<&'static str>,
    installed: bool,
    enabled: Option<bool>,
    state: &'static str,
    data_dir: Option<PathBuf>,
    data_dir_matches: Option<bool>,
    executable: Option<PathBuf>,
    executable_stable: Option<bool>,
    definition_path: Option<PathBuf>,
    linger: Option<bool>,
    detail: Option<&'static str>,
    #[cfg(target_os = "linux")]
    #[serde(skip)]
    runtime_dir: Option<PathBuf>,
    #[cfg(target_os = "macos")]
    #[serde(skip)]
    loaded: bool,
}

impl Status {
    fn new(definition_path: Option<PathBuf>) -> Self {
        let manager = match std::env::consts::OS {
            "linux" => Some("systemd"),
            "macos" => Some("launchd"),
            _ => None,
        };
        Self {
            schema: 1,
            supported: manager.is_some(),
            manager,
            installed: definition_path.is_some(),
            enabled: None,
            state: "unknown",
            data_dir: None,
            data_dir_matches: None,
            executable: None,
            executable_stable: None,
            definition_path,
            linger: None,
            detail: None,
            #[cfg(target_os = "linux")]
            runtime_dir: None,
            #[cfg(target_os = "macos")]
            loaded: false,
        }
    }

    fn inspect(requested: &Path) -> Self {
        let mut status = Self::new(super::installed_service_path());
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            if let Some(path) = &status.definition_path {
                if let Ok(text) = std::fs::read_to_string(path)
                    && let Some(definition) = Definition::parse(&text)
                {
                    status.read_definition(definition, requested);
                } else {
                    status.detail = Some("Cannot read the service definition.");
                }
            }
            status.query_manager();
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        {
            let _ = requested;
            status.detail = Some("User services are unsupported on this platform.");
        }
        status
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn read_definition(&mut self, definition: Definition, requested: &Path) {
        self.executable_stable =
            Some(stable_executable(&definition.executable) == definition.executable);
        self.executable = Some(definition.executable);
        // Reuse serve's tilde expansion, --flag=value handling and precedence rules.
        let mut args = definition.args;
        if let Some(dir) = definition.env_data_dir.filter(|v| !v.trim().is_empty())
            && !args.is_empty()
        {
            args.insert(1, format!("--data-dir={dir}"));
        }
        if let Ok(crate::args::CliAction::Serve(serve)) = crate::args::parse_args(args) {
            let dir = canonical(&serve.data_dir);
            self.data_dir_matches = Some(dir == canonical(requested));
            self.data_dir = Some(dir);
        } else {
            self.detail = Some("Cannot determine the service data directory.");
        }
    }

    #[cfg(target_os = "linux")]
    fn query_manager(&mut self) {
        let uid = user_id();
        if let Some(uid) = uid
            && let Some(linger) = output(Command::new("loginctl").args([
                "show-user",
                &uid.to_string(),
                "-p",
                "Linger",
            ]))
        {
            self.linger = match linger.trim() {
                "Linger=yes" => Some(true),
                "Linger=no" => Some(false),
                _ => None,
            };
        }
        let show = |status: &Self| {
            output(systemctl(status.runtime_dir.as_deref()).args([
                "show",
                super::SYSTEMD_UNIT_NAME,
                "--property=LoadState,ActiveState,UnitFileState",
            ]))
        };
        let mut properties = show(self);
        if properties.is_none()
            && let Some(uid) = uid
        {
            self.runtime_dir = Some(PathBuf::from(format!("/run/user/{uid}")));
            properties = show(self);
        }
        if let Some(properties) = properties {
            (self.state, self.enabled) = systemd_properties(&properties);
        }
        if self.state == "unknown" {
            self.detail = Some("Could not determine unit state from the systemd user manager.");
        }
    }

    #[cfg(target_os = "macos")]
    fn query_manager(&mut self) {
        let previous = self
            .detail
            .replace("Could not reach the launchd GUI domain.");
        let Ok(domain) = super::macos_gui_domain() else {
            return;
        };
        let Some(disabled) = output(Command::new("launchctl").args(["print-disabled", &domain]))
        else {
            return;
        };
        self.enabled = Some(!launchd_disabled(&disabled));
        let target = format!("{domain}/{}", super::LAUNCHD_LABEL);
        let Ok(job) = Command::new("launchctl").args(["print", &target]).output() else {
            return;
        };
        self.loaded = job.status.success();
        self.state = if self.loaded {
            launchd_state(&String::from_utf8_lossy(&job.stdout))
        } else if String::from_utf8_lossy(&job.stderr).contains("Could not find service") {
            "inactive"
        } else {
            "unknown"
        };
        if self.state != "unknown" {
            self.detail = previous;
        }
    }

    fn start_error(&self) -> Option<(&'static str, &'static str)> {
        if !self.supported {
            return Some((
                "manager-unavailable",
                "User services are unsupported on this platform.",
            ));
        }
        if !self.installed {
            return Some(("not-installed", "No KingsCode user service is installed."));
        }
        if self.enabled == Some(false) {
            return Some(("disabled", "The KingsCode service is disabled."));
        }
        if self.data_dir_matches == Some(false) {
            return Some((
                "data-dir-mismatch",
                "The installed service uses a different data directory.",
            ));
        }
        if self.enabled.is_none() || self.state == "unknown" {
            return Some((
                "manager-unavailable",
                "Cannot determine the user service state or whether it is enabled.",
            ));
        }
        if self.data_dir_matches.is_none() {
            return Some((
                "data-dir-mismatch",
                "Cannot verify the installed service data directory.",
            ));
        }
        None
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn request_start(&self) -> bool {
        #[cfg(target_os = "linux")]
        {
            output(systemctl(self.runtime_dir.as_deref()).args(["start", super::SYSTEMD_UNIT_NAME]))
                .is_some()
        }
        #[cfg(target_os = "macos")]
        {
            let Ok(domain) = super::macos_gui_domain() else {
                return false;
            };
            let mut cmd = Command::new("launchctl");
            if self.loaded {
                cmd.args(["kickstart", &format!("{domain}/{}", super::LAUNCHD_LABEL)]);
            } else if let Some(path) = &self.definition_path {
                cmd.args(["bootstrap", &domain]).arg(path);
            } else {
                return false;
            }
            output(&mut cmd).is_some()
        }
    }
}

#[cfg(target_os = "linux")]
fn user_id() -> Option<u32> {
    output(Command::new("id").arg("-u")).and_then(|s| s.trim().parse().ok())
}

#[cfg(target_os = "linux")]
fn systemctl(runtime_dir: Option<&Path>) -> Command {
    let mut cmd = Command::new("systemctl");
    cmd.arg("--user");
    if let Some(dir) = runtime_dir {
        cmd.env("XDG_RUNTIME_DIR", dir)
            .env_remove("DBUS_SESSION_BUS_ADDRESS");
    }
    cmd
}

#[cfg(target_os = "linux")]
pub(super) fn reload() -> bool {
    if output(systemctl(None).arg("daemon-reload")).is_some() {
        return true;
    }
    let Some(uid) = user_id() else { return false };
    let dir = PathBuf::from(format!("/run/user/{uid}"));
    output(systemctl(Some(&dir)).arg("daemon-reload")).is_some()
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn canonical(path: &Path) -> PathBuf {
    match path.canonicalize() {
        Ok(path) => path,
        Err(_) => super::absolutize_path(path),
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn output(cmd: &mut Command) -> Option<String> {
    match cmd.output() {
        Ok(out) if out.status.success() => Some(String::from_utf8_lossy(&out.stdout).into_owned()),
        _ => None,
    }
}

#[cfg(any(target_os = "linux", test))]
fn systemd_properties(text: &str) -> (&'static str, Option<bool>) {
    let mut state = "unknown";
    let mut enabled = None;
    for line in text.lines() {
        match line.trim().split_once('=') {
            Some(("ActiveState", "active" | "reloading" | "refreshing")) => state = "active",
            Some(("ActiveState", "activating")) => state = "activating",
            Some(("ActiveState", "inactive")) => state = "inactive",
            Some(("ActiveState", "failed")) => state = "failed",
            Some(("UnitFileState", "enabled" | "enabled-runtime")) => enabled = Some(true),
            Some((
                "UnitFileState",
                "disabled" | "masked" | "masked-runtime" | "static" | "indirect",
            )) => enabled = Some(false),
            _ => {}
        }
    }
    (state, enabled)
}

#[cfg(any(target_os = "macos", test))]
fn launchd_disabled(text: &str) -> bool {
    text.lines().any(|line| {
        let Some((name, value)) = line.split_once("=>") else {
            return false;
        };
        name.trim().trim_matches('"') == "com.kingscode.daemon"
            && matches!(value.trim(), "disabled" | "true")
    })
}

#[cfg(any(target_os = "macos", test))]
fn launchd_state(text: &str) -> &'static str {
    let field = |prefix: &str| {
        text.lines()
            .find_map(|line| line.trim().strip_prefix(prefix))
    };
    match field("state = ") {
        Some("running") => "active",
        Some("spawn scheduled" | "starting" | "spawned") => "activating",
        Some("not running" | "waiting" | "exited") => match field("last exit code = ") {
            Some(code) if code.parse::<i32>().is_ok_and(|n| n != 0) => "failed",
            _ => "inactive",
        },
        _ => "unknown",
    }
}

pub(super) fn status(requested: &Path) -> i32 {
    println!("{}", json!(Status::inspect(requested)));
    0
}

fn result(json: bool, code: &str, message: &str) -> i32 {
    let ok = matches!(code, "started" | "already-running");
    if json {
        println!("{}", json!({ "ok": ok, "code": code, "message": message }));
    } else if ok {
        println!("{message}");
    } else {
        eprintln!("Error: {message}");
    }
    i32::from(!ok)
}

pub(super) async fn start(args: InfoArgs) -> i32 {
    let status = Status::inspect(&args.data_dir);
    if let Some((code, message)) = status.start_error() {
        return result(args.json, code, message);
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let running = status.state == "active";
        let failure = if !running && status.state != "activating" && !status.request_start() {
            ("start-failed", "The manager failed to start KingsCode.")
        } else if !super::wait_for_healthy_daemon(&args.data_dir).await {
            ("unhealthy", "KingsCode did not become healthy within 10s.")
        } else if running {
            return result(
                args.json,
                "already-running",
                "KingsCode is already running.",
            );
        } else {
            return result(args.json, "started", "KingsCode started.");
        };
        let message = format!("{}{}", failure.1, log_tail(&args.data_dir));
        result(args.json, failure.0, &message)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    result(
        args.json,
        "manager-unavailable",
        "Unsupported user service manager.",
    )
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn log_tail(_dir: &Path) -> String {
    #[cfg(target_os = "linux")]
    let log = output(Command::new("journalctl").args([
        "--user",
        "-u",
        super::SYSTEMD_UNIT_NAME,
        "-n",
        "5",
        "--no-pager",
        "-o",
        "cat",
    ]));
    #[cfg(target_os = "macos")]
    let log = output(
        Command::new("tail")
            .args(["-n", "5"])
            .arg(super::macos_log_path(_dir)),
    );
    match log.as_deref().map(safe_tail) {
        Some(lines) if !lines.is_empty() => format!(" Recent service log: {lines}"),
        _ => " No recent service log available.".to_string(),
    }
}

// Logs can contain arbitrary credentials, including bootstrap JSON. Only return
// fixed diagnostic fragments, never an untrusted suffix, URL or environment value.
#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn safe_tail(text: &str) -> String {
    const DIAGNOSTICS: &[&str] = &[
        "Address already in use",
        "Permission denied",
        "No such file or directory",
        "database is locked",
        "Failed to bind",
        "Failed to start KingsCode daemon",
        "KingsCode is already running",
        "Failed to enable Tailscale Serve",
        "Failed at step EXEC",
        "Main process exited",
        "Failed with result",
        "Start request repeated too quickly",
        "Failed to start",
        "KingsCode daemon listening",
    ];
    text.lines()
        .rev()
        .take(5)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .map(|line| {
            for diagnostic in DIAGNOSTICS {
                if line.contains(diagnostic) {
                    return *diagnostic;
                }
            }
            "[redacted]"
        })
        .collect::<Vec<_>>()
        .join(" | ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manager_properties_distinguish_disabled_unavailable_and_transitional_states() {
        assert_eq!(
            systemd_properties("UnitFileState=enabled\nLoadState=loaded\nActiveState=activating\n"),
            ("activating", Some(true))
        );
        assert_eq!(
            systemd_properties("ActiveState=failed\nUnitFileState=disabled\n"),
            ("failed", Some(false))
        );
        assert_eq!(
            systemd_properties("ActiveState=inactive\nUnitFileState=masked"),
            ("inactive", Some(false))
        );
        assert_eq!(
            systemd_properties("UnitFileState=enabled-runtime\nActiveState=active"),
            ("active", Some(true))
        );
        assert_eq!(systemd_properties(""), ("unknown", None));
        assert!(launchd_disabled("  \"com.kingscode.daemon\" => disabled"));
        assert!(!launchd_disabled("\"com.kingscode.daemon\" => enabled"));
        assert_eq!(
            launchd_state("state = running\nlast exit code = 1"),
            "active"
        );
        assert_eq!(
            launchd_state("state = exited\nlast exit code = 1"),
            "failed"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn status_uses_canonical_serve_directory_and_only_public_fields() {
        let Ok(dir) = tempfile::tempdir() else {
            panic!("tempdir")
        };
        let alias = dir.path().join("data link");
        assert!(std::os::unix::fs::symlink(dir.path(), &alias).is_ok());
        let mut status = Status::new(Some("/tmp/kingscode.service".into()));
        let unit = format!(
            "[Service]\nEnvironment=KINGSCODE_DATA_DIR=/other\nExecStart=/bin/kingscode serve --data-dir '{}'\n",
            alias.display()
        );
        let Some(def) = Definition::parse(&unit) else {
            panic!("parse unit")
        };
        status.read_definition(def, dir.path());
        assert_eq!(
            json!(status),
            json!({
                "schema": 1, "supported": true, "manager": "systemd", "installed": true,
                "enabled": null, "state": "unknown", "dataDir": canonical(dir.path()),
                "dataDirMatches": true, "executable": "/bin/kingscode", "executableStable": true,
                "definitionPath": "/tmp/kingscode.service", "linger": null, "detail": null,
            })
        );
        let Some(def) = Definition::parse(
            "[Service]\nEnvironment=KINGSCODE_DATA_DIR=/other\nExecStart=/bin/kingscode serve",
        ) else {
            panic!("parse unit")
        };
        status.read_definition(def, dir.path());
        assert_eq!(status.data_dir_matches, Some(false));
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn start_requires_an_enabled_known_service_and_matching_directory() {
        let mut status = Status::new(None);
        assert!(matches!(status.start_error(), Some(("not-installed", _))));
        status.installed = true;
        assert!(matches!(
            status.start_error(),
            Some(("manager-unavailable", _))
        ));
        status.state = "inactive";
        status.enabled = Some(false);
        status.data_dir_matches = Some(true);
        assert!(matches!(status.start_error(), Some(("disabled", _))));
        status.enabled = Some(true);
        assert!(status.start_error().is_none());
        for matches in [Some(false), None] {
            status.data_dir_matches = matches;
            assert!(matches!(
                status.start_error(),
                Some(("data-dir-mismatch", _))
            ));
        }
    }

    #[test]
    fn failure_log_never_copies_arbitrary_service_output() {
        assert_eq!(
            safe_tail(
                "untrusted output\nFailed to bind: Address already in use (extra)\n{\"token\":\"example\"}"
            ),
            "[redacted] | Address already in use | [redacted]"
        );
    }
}
