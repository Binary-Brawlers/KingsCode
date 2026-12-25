//! Remote daemon inspection, release installation, launch, and pairing.

use std::path::Path;
use std::time::Duration;

use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::time::{sleep, timeout};
use url::Url;

use crate::manager::SshManager;
use crate::process::{COMMAND_TIMEOUT, io_error};
use crate::{
    RemoteServerKind, SshError, SshServiceInstallResult, SshServiceStatus, SshTarget, version,
};

const RESULT_MARKER: &str = "KINGSCODE_SSH_RESULT\n";
const INSTALL_TIMEOUT: Duration = Duration::from_secs(120);
const INSTALLER: &str = include_str!("../../../scripts/install.sh");
const BOOTSTRAP: &str = include_str!("bootstrap.sh");

pub(crate) struct Remote<'a> {
    manager: &'a SshManager,
    target: &'a SshTarget,
    socket: &'a Path,
}

#[derive(Deserialize)]
struct DaemonInfo {
    running: bool,
    port: Option<u16>,
    version: Option<String>,
    pid: Option<u32>,
    #[serde(rename = "dataDir")]
    data_dir: Option<String>,
}

struct Inspection {
    version: Option<String>,
    daemon: DaemonInfo,
}

#[derive(Clone)]
pub(crate) struct Daemon {
    pub port: u16,
    pub kind: RemoteServerKind,
    pub version: Option<String>,
    pub pid: Option<u32>,
}

impl DaemonInfo {
    fn running_daemon(&self, kind: RemoteServerKind) -> Result<Option<Daemon>, SshError> {
        match (self.running, self.port) {
            (false, _) => Ok(None),
            (true, Some(port)) if port != 0 => Ok(Some(Daemon {
                port,
                kind,
                version: self.version.clone(),
                pid: self.pid,
            })),
            _ => Err(SshError::InvalidResponse(
                "read the running KingsCode daemon port",
            )),
        }
    }
}

impl<'a> Remote<'a> {
    pub(crate) fn new(manager: &'a SshManager, target: &'a SshTarget, socket: &'a Path) -> Self {
        Self {
            manager,
            target,
            socket,
        }
    }

    pub(crate) async fn ensure_daemon(&self) -> Result<Daemon, SshError> {
        let inspection = match self.inspect().await {
            Ok(inspection) => inspection,
            Err(error) => return Err(error),
        };
        match inspection.daemon.running_daemon(RemoteServerKind::External) {
            Ok(Some(server)) => return Ok(server),
            Ok(None) => {}
            Err(error) => return Err(error),
        }

        let version = self.manager.config.app_version.trim_start_matches('v');
        match needs_install(inspection.version.as_deref(), version) {
            Err(error) => return Err(error),
            Ok(true) => {
                if let Err(error) = self.install(version).await {
                    return Err(match error {
                        SshError::UnsupportedPlatform(_)
                        | SshError::Timeout(_)
                        | SshError::MissingAsset { .. } => error,
                        _ => SshError::InstallFailed(error.to_string()),
                    });
                }
                let installed = match self.inspect().await {
                    Ok(inspection) => inspection,
                    Err(error) => return Err(error),
                };
                match installed.daemon.running_daemon(RemoteServerKind::External) {
                    Ok(Some(server)) => return Ok(server),
                    Ok(None) => {}
                    Err(error) => return Err(error),
                }
                if !matches!(
                    needs_install(installed.version.as_deref(), version),
                    Ok(false)
                ) {
                    return Err(SshError::InstallFailed(format!(
                        "The remote kingscode executable did not report version {version} or later after installation."
                    )));
                }
            }
            Ok(false) => {}
        }

        let kind = match self.start_service().await {
            Ok(true) => RemoteServerKind::External,
            Ok(false) => {
                if let Err(error) = self
                    .action(
                        "start",
                        "start the remote KingsCode daemon",
                        &[],
                        COMMAND_TIMEOUT,
                    )
                    .await
                {
                    return Err(error);
                }
                RemoteServerKind::Managed
            }
            Err(error) => return Err(error),
        };
        match timeout(Duration::from_secs(15), self.wait_for_port(kind)).await {
            Ok(result) => result,
            Err(_) if kind == RemoteServerKind::External => Err(SshError::ServiceFailed(
                "The remote KingsCode service did not become healthy.".into(),
            )),
            Err(_) => Err(SshError::DaemonUnresponsive(
                "The remote KingsCode daemon did not become healthy. Check ssh-daemon.log in its data directory.".into(),
            )),
        }
    }

    async fn service_status(&self) -> Result<Option<SshServiceStatus>, SshError> {
        const ACTION: &str = "inspect the remote KingsCode service";
        let output = match self
            .action("service-status", ACTION, &[], COMMAND_TIMEOUT)
            .await
        {
            Ok(output) => output,
            Err(error) => return Err(SshError::ServiceFailed(error.to_string())),
        };
        let payload = match result_payload(&output, ACTION) {
            Ok(payload) => payload.trim(),
            Err(error) => return Err(error),
        };
        if !payload.starts_with('{') {
            return Ok(None);
        }
        match serde_json::from_str::<SshServiceStatus>(payload) {
            Ok(status) if status.schema == 1 => Ok(Some(status)),
            _ => Err(SshError::ServiceFailed(
                "Invalid remote KingsCode service status.".into(),
            )),
        }
    }

    pub(crate) async fn require_service_status(&self) -> Result<SshServiceStatus, SshError> {
        match self.service_status().await {
            Ok(Some(status)) => Ok(status),
            Ok(None) => Err(SshError::ServiceFailed(
                "Update the remote KingsCode CLI to inspect and install its service.".into(),
            )),
            Err(error) => Err(error),
        }
    }

    pub(crate) async fn install_service(
        &self,
        managed_pid: Option<u32>,
    ) -> Result<(SshServiceInstallResult, Option<RemoteServerKind>), SshError> {
        const ACTION: &str = "install the remote KingsCode service";
        let status = match self.require_service_status().await {
            Ok(status) => status,
            Err(error) => return Err(error),
        };
        let refused = |code: &str, message: &str| {
            Ok((
                SshServiceInstallResult {
                    ok: false,
                    code: code.into(),
                    message: message.into(),
                    linger_enabled: status.linger,
                },
                None,
            ))
        };
        if status.installed {
            return refused(
                "already-installed",
                "A KingsCode service is already installed.",
            );
        }
        if !status.supported {
            return refused(
                "unsupported-platform",
                "The host does not support a KingsCode user service.",
            );
        }
        let info = match self.inspect().await {
            Ok(inspection) => inspection.daemon,
            Err(error) => return Err(error),
        };
        let Some(data_dir) = info
            .data_dir
            .filter(|dir| !dir.is_empty() && !dir.contains('\0'))
        else {
            return Err(SshError::InvalidResponse(
                "identify the remote KingsCode data directory",
            ));
        };
        let pid = match (info.running, info.pid) {
            (true, Some(pid @ 2..=2_147_483_647)) => pid.to_string(),
            (false, None) => String::new(),
            _ => return refused("daemon-conflict", "Cannot verify the current daemon PID."),
        };
        let managed = if managed_pid.is_some() && info.pid == managed_pid {
            "yes"
        } else {
            "no"
        };
        let output = match self
            .action(
                "service-install",
                ACTION,
                &[
                    ("KINGSCODE_SSH_DATA_DIR", &data_dir),
                    ("KINGSCODE_SSH_PID", &pid),
                    ("KINGSCODE_SSH_MANAGED", managed),
                ],
                Duration::from_secs(60),
            )
            .await
        {
            Ok(output) => output,
            Err(error) => return Err(error),
        };
        let payload = match result_payload(&output, ACTION) {
            Ok(payload) => payload,
            Err(error) => return Err(error),
        };
        let Some((code, message)) = payload.split_once('\n') else {
            return Err(SshError::InvalidResponse(ACTION));
        };
        let restart = match code {
            "installed" => Some(RemoteServerKind::External),
            "install-failed" if !pid.is_empty() => Some(RemoteServerKind::Managed),
            "install-failed" | "daemon-conflict" | "stop-failed" | "already-installed" => None,
            _ => return Err(SshError::InvalidResponse(ACTION)),
        };
        let linger_enabled = match self.service_status().await {
            Ok(Some(status)) => status.linger,
            _ => None,
        };
        Ok((
            SshServiceInstallResult {
                ok: code == "installed",
                code: code.to_owned(),
                message: message.trim().to_owned(),
                linger_enabled,
            },
            restart,
        ))
    }

    // Only a confirmed absence or a definition for another data directory permits
    // a detached launch. A service manager failure must never compete for the lock.
    async fn start_service(&self) -> Result<bool, SshError> {
        const ACTION: &str = "start the remote KingsCode service";
        let legacy = match self.service_status().await {
            Ok(Some(status)) => {
                if !status.installed || status.data_dir_matches == Some(false) {
                    return Ok(false);
                }
                if status.enabled == Some(false) {
                    let message = match status.detail {
                        Some(detail) if !detail.trim().is_empty() => detail,
                        _ => "The remote KingsCode service is disabled.".into(),
                    };
                    return Err(SshError::ServiceDisabled(message));
                }
                if status.data_dir_matches.is_none() {
                    return Err(SshError::ServiceFailed(
                        "Cannot verify the installed KingsCode service's data directory.".into(),
                    ));
                }
                false
            }
            Ok(None) => true,
            Err(error) => return Err(error),
        };
        let command = if legacy {
            "legacy-service-start"
        } else {
            "service-start"
        };
        let output = match self
            .action(command, ACTION, &[], Duration::from_secs(30))
            .await
        {
            Ok(output) => output,
            Err(error) => return Err(SshError::ServiceFailed(error.to_string())),
        };
        let payload = match result_payload(&output, ACTION) {
            Ok(payload) => payload.trim(),
            Err(error) => return Err(error),
        };
        if legacy {
            return match payload {
                "started" => Ok(true),
                "absent" => Ok(false),
                _ => Err(SshError::InvalidResponse(ACTION)),
            };
        }
        #[derive(Deserialize)]
        struct StartResult {
            ok: bool,
            code: String,
            message: String,
        }
        let Some((exit, json)) = payload.split_once('\n') else {
            return Err(SshError::ServiceFailed(
                "Missing service start result.".into(),
            ));
        };
        match serde_json::from_str::<StartResult>(json) {
            Ok(result) if result.ok && exit == "success" => Ok(true),
            Ok(result) if result.code == "disabled" => {
                Err(SshError::ServiceDisabled(result.message))
            }
            Ok(result) => Err(SshError::ServiceFailed(result.message)),
            Err(_) => Err(SshError::ServiceFailed(
                "Invalid service start result.".into(),
            )),
        }
    }
}

pub(crate) async fn pair(
    manager: &SshManager,
    target: &SshTarget,
    socket: &Path,
    port: u16,
) -> Result<String, SshError> {
    const ACTION: &str = "create a remote KingsCode pairing code";
    let remote = Remote {
        manager,
        target,
        socket,
    };
    let label = format!("KingsCode Desktop ({})", manager.config.local_hostname);
    let output = match remote
        .action(
            "pair",
            ACTION,
            &[
                ("KINGSCODE_SSH_PAIR_LABEL", &label),
                ("KINGSCODE_SSH_REMOTE_PORT", &port.to_string()),
            ],
            COMMAND_TIMEOUT,
        )
        .await
    {
        Ok(output) => output,
        Err(error) => return Err(error),
    };
    parse_pairing_code(match result_payload(&output, ACTION) {
        Ok(payload) => payload,
        Err(error) => return Err(error),
    })
}

impl Remote<'_> {
    async fn action(
        &self,
        name: &'static str,
        action: &'static str,
        overrides: &[(&str, &str)],
        duration: Duration,
    ) -> Result<String, SshError> {
        let mut script = String::new();
        for (name, value) in &self.manager.config.remote_env {
            if !valid_variable_name(name) || value.contains('\0') {
                return Err(SshError::Bootstrap(
                    "Invalid remote environment variable.".into(),
                ));
            }
            export_variable(&mut script, name, value);
        }
        for (name, value) in overrides {
            export_variable(&mut script, name, value);
        }
        if name == "install" {
            script.push_str(
                "install_kingscode() (\n\
                 if command -v curl >/dev/null 2>&1; then\n\
                     curl() { command curl --max-time 40 \"$@\"; }\n\
                 fi\n\
                 if command -v wget >/dev/null 2>&1; then\n\
                     wget() { command wget -T 30 -t 1 \"$@\"; }\n\
                 fi\n",
            );
            script.push_str(INSTALLER);
            script.push_str("\n)\n");
        }
        script.push_str(BOOTSTRAP);
        let command = format!("sh -s -- {name}");
        self.execute(action, &command, Some(script.as_bytes()), duration)
            .await
    }

    async fn execute(
        &self,
        action: &'static str,
        command: &str,
        input: Option<&[u8]>,
        duration: Duration,
    ) -> Result<String, SshError> {
        match self
            .manager
            .remote(self.target, self.socket, action, command, input, duration)
            .await
        {
            Ok(output) => {
                String::from_utf8(output.stdout).map_err(|_| SshError::InvalidResponse(action))
            }
            Err(error) => Err(error),
        }
    }

    async fn inspect(&self) -> Result<Inspection, SshError> {
        const ACTION: &str = "inspect the remote KingsCode daemon";
        let output = match self.action("inspect", ACTION, &[], COMMAND_TIMEOUT).await {
            Ok(output) => output,
            Err(error) => return Err(error),
        };
        let payload = match result_payload(&output, ACTION) {
            Ok(payload) => payload,
            Err(error) => return Err(error),
        };
        let Some((version, daemon_json)) = payload.split_once('\n') else {
            return Err(SshError::InvalidResponse(ACTION));
        };
        let version = match version.strip_prefix("installed ") {
            Some(version) => Some(version.to_owned()),
            None if version == "missing" => None,
            None => return Err(SshError::InvalidResponse(ACTION)),
        };
        serde_json::from_str(daemon_json)
            .map(|daemon| Inspection { version, daemon })
            .map_err(|_| SshError::InvalidResponse(ACTION))
    }

    pub(crate) async fn wait_for_port(&self, kind: RemoteServerKind) -> Result<Daemon, SshError> {
        loop {
            let inspection = match self.inspect().await {
                Ok(inspection) => inspection,
                Err(error) => return Err(error),
            };
            match inspection.daemon.running_daemon(kind) {
                Ok(Some(daemon)) => return Ok(daemon),
                Ok(None) => sleep(Duration::from_millis(300)).await,
                Err(error) => return Err(error),
            }
        }
    }

    async fn install(&self, version: &str) -> Result<(), SshError> {
        const ACTION: &str = "install KingsCode on the remote host";
        let base = match release_base(&self.manager.config.asset_base_url, version) {
            Ok(base) => base,
            Err(error) => return Err(error),
        };

        let online_error = if base.scheme() == "https" {
            match self
                .action(
                    "install",
                    ACTION,
                    &[
                        ("KINGSCODE_VERSION", version),
                        ("KINGSCODE_DOWNLOAD_BASE", base.as_str()),
                    ],
                    INSTALL_TIMEOUT,
                )
                .await
            {
                Ok(_) => return Ok(()),
                Err(error) => Some(error),
            }
        } else {
            None
        };

        let label = match self.platform().await {
            Ok(label) => label,
            Err(error) => return Err(error),
        };
        let filename = format!("kingscode-daemon-{version}-{label}.tar.gz");
        let assets = match load_assets(&base, &filename).await {
            Ok(assets) => assets,
            Err(AssetError::Missing) => {
                return Err(SshError::MissingAsset {
                    version: version.to_string(),
                    label: label.to_string(),
                });
            }
            Err(AssetError::Failed(error)) => {
                return Err(match online_error {
                    Some(online_error) => SshError::Bootstrap(format!(
                        "{error} Remote installation also failed: {online_error}"
                    )),
                    None => error,
                });
            }
        };
        self.install_from_upload(version, &filename, assets).await
    }

    async fn platform(&self) -> Result<String, SshError> {
        const ACTION: &str = "detect the remote operating system and architecture";
        let output = match self.action("platform", ACTION, &[], COMMAND_TIMEOUT).await {
            Ok(output) => output,
            Err(SshError::Command { detail, .. })
                if detail.contains("does not ship a server package") =>
            {
                return Err(SshError::UnsupportedPlatform(detail));
            }
            Err(error) => return Err(error),
        };
        let payload = match result_payload(&output, ACTION) {
            Ok(payload) => payload,
            Err(error) => return Err(error),
        };
        match payload.trim() {
            label @ ("linux-x64" | "linux-arm64" | "macos-x64" | "macos-arm64") => {
                Ok(label.to_string())
            }
            _ => Err(SshError::InvalidResponse(ACTION)),
        }
    }

    async fn install_from_upload(
        &self,
        version: &str,
        filename: &str,
        assets: Assets,
    ) -> Result<(), SshError> {
        const ACTION: &str = "create a remote KingsCode staging directory";
        let output = match self.execute(
            ACTION,
            "dir=$(mktemp -d /tmp/kingscode-ssh.XXXXXXXXXX) && printf 'KINGSCODE_SSH_RESULT\\n%s\\n' \"$dir\"",
            None,
            COMMAND_TIMEOUT,
        ).await {
            Ok(output) => output,
            Err(error) => return Err(error),
        };
        let directory = match result_payload(&output, ACTION) {
            Ok(directory) => directory.trim_end_matches('\n'),
            Err(error) => return Err(error),
        };
        if !directory
            .strip_prefix("/tmp/kingscode-ssh.")
            .is_some_and(|suffix| {
                suffix.len() == 10 && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
            })
        {
            return Err(SshError::InvalidResponse(ACTION));
        }
        let result = self
            .upload_and_install(version, filename, directory, assets)
            .await;
        let cleanup = format!("rm -rf -- {}", shell_quote(directory));
        let _ = self
            .execute(
                "remove the remote KingsCode staging directory",
                &cleanup,
                None,
                COMMAND_TIMEOUT,
            )
            .await;
        result
    }

    async fn upload_and_install(
        &self,
        version: &str,
        filename: &str,
        directory: &str,
        assets: Assets,
    ) -> Result<(), SshError> {
        for (filename, bytes) in [
            (filename, assets.tarball),
            ("SHA256SUMS.txt", assets.checksums),
        ] {
            let path = shell_quote(&format!("{directory}/{filename}"));
            let command = format!("umask 077; cat > {path}");
            if let Err(error) = self
                .execute(
                    "upload the KingsCode server package",
                    &command,
                    Some(&bytes),
                    INSTALL_TIMEOUT,
                )
                .await
            {
                return Err(error);
            }
        }
        let base = format!("file://{directory}");
        self.action(
            "install",
            "install the uploaded KingsCode server package",
            &[
                ("KINGSCODE_VERSION", version),
                ("KINGSCODE_DOWNLOAD_BASE", &base),
            ],
            INSTALL_TIMEOUT,
        )
        .await
        .map(|_| ())
    }
}

fn result_payload<'a>(output: &'a str, action: &'static str) -> Result<&'a str, SshError> {
    if let Some(payload) = output.strip_prefix(RESULT_MARKER) {
        return Ok(payload);
    }
    match output.split_once("\nKINGSCODE_SSH_RESULT\n") {
        Some((_, payload)) => Ok(payload),
        None => Err(SshError::InvalidResponse(action)),
    }
}

fn parse_pairing_code(json: &str) -> Result<String, SshError> {
    #[derive(Deserialize)]
    struct PairResponse {
        code: String,
    }
    match serde_json::from_str::<PairResponse>(json) {
        Ok(response) if !response.code.trim().is_empty() => Ok(response.code),
        _ => Err(SshError::InvalidResponse(
            "read the remote KingsCode pairing code",
        )),
    }
}

fn needs_install(reported: Option<&str>, desktop: &str) -> Result<bool, SshError> {
    let Some(desktop) = version::parse(desktop) else {
        return Err(SshError::InstallFailed(
            "Invalid KingsCode release version.".into(),
        ));
    };
    let Some(reported) = reported else {
        return Ok(true);
    };
    let reported = reported.trim();
    let reported = match reported.strip_prefix("kingscode ") {
        Some(value) => value,
        None => reported,
    };
    let reported = match reported.strip_prefix('v') {
        Some(value) => value,
        None => reported,
    };
    match version::parse(reported) {
        Some(remote) => Ok(remote < desktop),
        None => Err(SshError::InstallFailed(
            "Cannot determine the remote KingsCode version. The executable was left untouched."
                .into(),
        )),
    }
}

fn valid_variable_name(name: &str) -> bool {
    name.starts_with(|character: char| character.is_ascii_alphabetic() || character == '_')
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

fn export_variable(script: &mut String, name: &str, value: &str) {
    use std::fmt::Write as _;
    let _ = writeln!(script, "export {name}={}", shell_quote(value));
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn release_base(override_url: &Option<String>, version: &str) -> Result<Url, SshError> {
    let default_url =
        format!("https://github.com/Binary-Brawlers/KingsCode/releases/download/v{version}/");
    let base = match override_url {
        Some(base) => base.as_str(),
        None => default_url.as_str(),
    };
    let parsed = Url::parse(&format!("{}/", base.trim_end_matches('/')));
    match parsed {
        Ok(base)
            if matches!(base.scheme(), "https" | "file")
                && base.username().is_empty()
                && base.password().is_none()
                && base.query().is_none()
                && base.fragment().is_none() =>
        {
            Ok(base)
        }
        _ => Err(SshError::Bootstrap(
            "The KingsCode server package base must be a file or HTTPS URL.".into(),
        )),
    }
}

struct Assets {
    tarball: Vec<u8>,
    checksums: Vec<u8>,
}

enum AssetError {
    Missing,
    Failed(SshError),
}

async fn load_assets(base: &Url, filename: &str) -> Result<Assets, AssetError> {
    let client = if base.scheme() == "https" {
        let _ = rustls::crypto::ring::default_provider().install_default();
        match reqwest::Client::builder()
            .https_only(true)
            .timeout(INSTALL_TIMEOUT)
            .build()
        {
            Ok(client) => Some(client),
            Err(error) => return Err(asset_error("prepare the KingsCode release download", error)),
        }
    } else {
        None
    };
    let checksums = match load_asset(base, client.as_ref(), "SHA256SUMS.txt").await {
        Ok(checksums) => checksums,
        Err(error) => return Err(error),
    };
    let sums = match std::str::from_utf8(&checksums) {
        Ok(sums) => sums,
        Err(error) => return Err(asset_error("read KingsCode release checksums", error)),
    };
    let expected = sums.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        let checksum = parts.next();
        if parts.next() == Some(filename) {
            checksum
        } else {
            None
        }
    });
    let Some(expected) = expected else {
        return Err(AssetError::Missing);
    };
    let tarball = match load_asset(base, client.as_ref(), filename).await {
        Ok(tarball) => tarball,
        Err(error) => return Err(error),
    };
    if format!("{:x}", Sha256::digest(&tarball)) != expected {
        return Err(AssetError::Failed(SshError::Bootstrap(format!(
            "SHA-256 verification failed for {filename}."
        ))));
    }
    Ok(Assets { tarball, checksums })
}

async fn load_asset(
    base: &Url,
    client: Option<&reqwest::Client>,
    name: &str,
) -> Result<Vec<u8>, AssetError> {
    let url = match base.join(name) {
        Ok(url) => url,
        Err(error) => return Err(asset_error("form the KingsCode release URL", error)),
    };
    if let Some(client) = client {
        let response = match client
            .get(url)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
        {
            Ok(response) => response,
            Err(error)
                if matches!(
                    error.status(),
                    Some(reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::GONE)
                ) =>
            {
                return Err(AssetError::Missing);
            }
            Err(error) => {
                return Err(asset_error(
                    "download the KingsCode release",
                    error.without_url(),
                ));
            }
        };
        return response
            .bytes()
            .await
            .map(|bytes| bytes.to_vec())
            .map_err(|error| {
                asset_error("read the KingsCode release download", error.without_url())
            });
    }
    let Ok(path) = url.to_file_path() else {
        return Err(AssetError::Failed(SshError::Bootstrap(
            "Invalid local KingsCode release directory.".into(),
        )));
    };
    match timeout(INSTALL_TIMEOUT, tokio::fs::read(path)).await {
        Ok(Ok(bytes)) => Ok(bytes),
        Ok(Err(error)) if error.kind() == std::io::ErrorKind::NotFound => Err(AssetError::Missing),
        Ok(Err(error)) => Err(AssetError::Failed(io_error(
            "read the local KingsCode release",
            error,
        ))),
        Err(_) => Err(AssetError::Failed(SshError::Timeout(
            "read the local KingsCode release",
        ))),
    }
}

fn asset_error(action: &'static str, detail: impl std::fmt::Display) -> AssetError {
    AssetError::Failed(SshError::Command {
        action,
        detail: detail.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn maps_platforms_like_the_installer() {
        use tokio::process::Command;
        for (system, machine, translated, label) in [
            ("Linux", "amd64", "0", "linux-x64"),
            ("Linux", "aarch64", "0", "linux-arm64"),
            ("Darwin", "arm64", "0", "macos-arm64"),
            ("Darwin", "x86_64", "1", "macos-arm64"),
            ("Darwin", "x86_64", "0", "macos-x64"),
        ] {
            let script = format!(
                "uname() {{ case \"$1\" in -s) echo {system};; -m) echo {machine};; esac; }}\n\
                 sysctl() {{ echo {translated}; }}\n{BOOTSTRAP}"
            );
            let mut command = Command::new("sh");
            command.args(["-s", "--", "platform"]);
            let Ok(output) = crate::process::run(
                command,
                "map release label",
                COMMAND_TIMEOUT,
                Some(script.as_bytes()),
            )
            .await
            else {
                panic!("could not run the platform fixture");
            };
            assert!(output.status.success());
            assert_eq!(
                output.stdout,
                format!("{RESULT_MARKER}{label}\n").into_bytes()
            );
        }
    }

    #[tokio::test]
    async fn old_cli_uses_the_native_manager_for_existing_definitions() {
        for (path, expected) in [
            (
                "xdg/systemd/user/kingscode.service",
                "systemctl --user start kingscode.service /run/user/123",
            ),
            (
                "Library/LaunchAgents/com.kingscode.daemon.plist",
                "launchctl kickstart gui/123/com.kingscode.daemon",
            ),
        ] {
            let Ok(home) = tempfile::tempdir() else {
                panic!("temporary home")
            };
            let definition = home.path().join(path);
            let Some(parent) = definition.parent() else {
                panic!("definition parent")
            };
            assert!(std::fs::create_dir_all(parent).is_ok());
            assert!(std::fs::write(definition, "").is_ok());
            // No external commands on PATH, including the real service managers.
            let script = format!(
                "id() {{ echo 123; }}\n\
                 systemctl() {{ echo \"systemctl $* $XDG_RUNTIME_DIR\"; }}\n\
                 launchctl() {{ echo \"launchctl $*\"; }}\n\
                 PATH=/nonexistent\n{BOOTSTRAP}"
            );
            let mut command = tokio::process::Command::new("sh");
            command
                .env_clear()
                .env("HOME", home.path())
                .env("XDG_CONFIG_HOME", home.path().join("xdg"))
                .args(["-s", "--", "legacy-service-start"]);
            let Ok(output) = crate::process::run(
                command,
                "start fixture service",
                COMMAND_TIMEOUT,
                Some(script.as_bytes()),
            )
            .await
            else {
                panic!("could not run the service fixture");
            };
            assert!(output.status.success());
            assert_eq!(String::from_utf8_lossy(&output.stderr).trim(), expected);
            assert_eq!(
                output.stdout,
                format!("{RESULT_MARKER}started\n").into_bytes()
            );
        }
    }

    #[test]
    fn installs_only_missing_or_older_releases() {
        assert!(matches!(needs_install(None, "1.0.0"), Ok(true)));
        assert!(matches!(
            needs_install(Some("kingscode v1.0.0+foo"), "1.0.0+bar"),
            Ok(false)
        ));
        let versions = [
            "1.0.0-alpha",
            "1.0.0-alpha.1",
            "1.0.0-alpha.beta",
            "1.0.0-beta.2",
            "1.0.0-beta.11",
            "1.0.0-rc.1",
            "1.0.0",
            "1.0.10",
            "1.10.0",
            "2.0.0",
        ];
        for pair in versions.windows(2) {
            let [older, newer] = pair else { unreachable!() };
            assert!(matches!(needs_install(Some(older), newer), Ok(true)));
            assert!(matches!(needs_install(Some(newer), older), Ok(false)));
        }
        for invalid in [
            "",
            "dev",
            "1.0",
            "1.0.01",
            "1.0.0-01",
            "1.0.0-a..b",
            "1.0.0+",
            "1.0.0++b",
        ] {
            assert!(needs_install(Some(invalid), "1.0.0").is_err());
        }
    }

    #[test]
    fn parses_the_cli_pairing_code_without_exposing_bad_output() {
        assert!(
            matches!(parse_pairing_code(r#"{"code":"test-code","url":"unused"}"#), Ok(code) if code == "test-code")
        );
        assert!(matches!(
            parse_pairing_code(r#"{"credential":"test-code"}"#),
            Err(SshError::InvalidResponse(_))
        ));
        assert!(parse_pairing_code(r#"{"code":" "}"#).is_err());
    }
}
