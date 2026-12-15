//! Discovers an installed Chromium-family browser binary or downloads Chromium for Testing's
//! `chrome-headless-shell` on demand into `<data_dir>/browser/`.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tracing::info;

const CHROME_FOR_TESTING_URL: &str = "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json";
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(180);
const METADATA_TIMEOUT: Duration = Duration::from_secs(15);

/// Result of resolving a usable Chromium executable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedBrowserBinary {
    pub path: PathBuf,
    pub is_headless_shell: bool,
}

/// Errors returned while locating or bootstrapping Chromium.
#[derive(Debug, Clone, thiserror::Error)]
pub enum BinaryError {
    #[error("no Chromium binary found and automatic download failed: {0}")]
    Unavailable(String),
    #[error("unsupported platform for managed chrome-headless-shell download: {0}")]
    UnsupportedPlatform(String),
    #[error("failed to extract managed chrome-headless-shell archive: {0}")]
    ExtractionFailed(String),
}

fn platform_slug() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Some("mac-arm64"),
        ("macos", "x86_64") => Some("mac-x64"),
        ("linux", "x86_64") => Some("linux64"),
        ("windows", "x86_64") => Some("win64"),
        ("windows", "x86") => Some("win32"),
        _ => None,
    }
}

fn managed_shell_executable_name() -> &'static str {
    if cfg!(windows) {
        "chrome-headless-shell.exe"
    } else {
        "chrome-headless-shell"
    }
}

/// Checks for a previously downloaded `chrome-headless-shell` under `<data_dir>/browser/`.
pub fn find_managed_headless_shell(data_dir: &Path) -> Option<PathBuf> {
    let Some(slug) = platform_slug() else {
        return None;
    };
    let candidate = data_dir
        .join("browser")
        .join("chrome-headless-shell")
        .join(format!("chrome-headless-shell-{slug}"))
        .join(managed_shell_executable_name());
    if candidate.is_file() {
        Some(candidate)
    } else {
        None
    }
}

fn find_on_path(names: &[&str]) -> Option<PathBuf> {
    let path_var = match std::env::var_os("PATH") {
        Some(val) => val,
        None => return None,
    };
    for dir in std::env::split_paths(&path_var) {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Synchronously searches for an already-installed Chromium executable without touching the network.
pub fn discover_local_browser(data_dir: &Path) -> Option<ResolvedBrowserBinary> {
    if let Ok(explicit) = std::env::var("KINGSCODE_BROWSER_EXECUTABLE") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            if path.is_file() {
                let is_headless_shell = trimmed
                    .to_ascii_lowercase()
                    .contains("chrome-headless-shell");
                return Some(ResolvedBrowserBinary {
                    path,
                    is_headless_shell,
                });
            }
        }
    }

    if let Some(managed) = find_managed_headless_shell(data_dir) {
        return Some(ResolvedBrowserBinary {
            path: managed,
            is_headless_shell: true,
        });
    }

    #[cfg(target_os = "macos")]
    {
        let candidates = [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
            "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ];
        for raw in candidates {
            let path = PathBuf::from(raw);
            if path.is_file() {
                return Some(ResolvedBrowserBinary {
                    path,
                    is_headless_shell: false,
                });
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            let user_chrome = PathBuf::from(&home)
                .join("Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
            if user_chrome.is_file() {
                return Some(ResolvedBrowserBinary {
                    path: user_chrome,
                    is_headless_shell: false,
                });
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        if let Some(path) = find_on_path(&[
            "google-chrome",
            "google-chrome-stable",
            "chromium",
            "chromium-browser",
            "brave-browser",
            "microsoft-edge",
        ]) {
            return Some(ResolvedBrowserBinary {
                path,
                is_headless_shell: false,
            });
        }
    }

    #[cfg(target_os = "windows")]
    {
        let mut roots: Vec<PathBuf> = Vec::new();
        for env_key in ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"] {
            if let Ok(val) = std::env::var(env_key) {
                roots.push(PathBuf::from(val));
            }
        }
        let rels = [
            "Google/Chrome/Application/chrome.exe",
            "Chromium/Application/chrome.exe",
            "Microsoft/Edge/Application/msedge.exe",
            "BraveSoftware/Brave-Browser/Application/brave.exe",
        ];
        for root in roots {
            for rel in rels {
                let candidate = root.join(rel);
                if candidate.is_file() {
                    return Some(ResolvedBrowserBinary {
                        path: candidate,
                        is_headless_shell: false,
                    });
                }
            }
        }
        if let Some(path) = find_on_path(&["chrome.exe", "msedge.exe", "chromium.exe"]) {
            return Some(ResolvedBrowserBinary {
                path,
                is_headless_shell: false,
            });
        }
    }

    // Fallback PATH check on macOS as well (e.g. Homebrew chromium).
    #[cfg(target_os = "macos")]
    {
        if let Some(path) = find_on_path(&["chromium", "google-chrome"]) {
            return Some(ResolvedBrowserBinary {
                path,
                is_headless_shell: false,
            });
        }
    }

    None
}

/// Ensures a Chromium binary is available, downloading `chrome-headless-shell` into
/// `<data_dir>/browser/chrome-headless-shell/` if no local browser was found.
pub async fn ensure_browser_binary(data_dir: &Path) -> Result<ResolvedBrowserBinary, BinaryError> {
    if let Some(found) = discover_local_browser(data_dir) {
        return Ok(found);
    }

    let Some(slug) = platform_slug() else {
        return Err(BinaryError::UnsupportedPlatform(format!(
            "{}/{}",
            std::env::consts::OS,
            std::env::consts::ARCH
        )));
    };

    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }

    let client = match reqwest::Client::builder()
        .user_agent("KingsCode-Browser/0.1")
        .connect_timeout(METADATA_TIMEOUT)
        .timeout(DOWNLOAD_TIMEOUT)
        .build()
    {
        Ok(c) => c,
        Err(err) => {
            return Err(BinaryError::Unavailable(format!(
                "failed to build HTTP client: {err}"
            )));
        }
    };

    info!(
        platform = slug,
        "downloading chrome-headless-shell for server browser"
    );

    let metadata_resp = match client.get(CHROME_FOR_TESTING_URL).send().await {
        Ok(resp) => resp,
        Err(err) => {
            return Err(BinaryError::Unavailable(format!(
                "failed to fetch Chromium for Testing metadata: {err}"
            )));
        }
    };
    if !metadata_resp.status().is_success() {
        return Err(BinaryError::Unavailable(format!(
            "Chromium for Testing metadata returned HTTP {}",
            metadata_resp.status()
        )));
    }
    let metadata_bytes = match metadata_resp.bytes().await {
        Ok(b) => b,
        Err(err) => {
            return Err(BinaryError::Unavailable(format!(
                "failed to read Chromium metadata body: {err}"
            )));
        }
    };
    let metadata: Value = match serde_json::from_slice(&metadata_bytes) {
        Ok(v) => v,
        Err(err) => {
            return Err(BinaryError::Unavailable(format!(
                "invalid Chromium metadata JSON: {err}"
            )));
        }
    };

    let download_url = metadata
        .get("channels")
        .and_then(|c| c.get("Stable"))
        .and_then(|s| s.get("downloads"))
        .and_then(|d| d.get("chrome-headless-shell"))
        .and_then(Value::as_array)
        .and_then(|entries| {
            entries.iter().find_map(|entry| {
                let Some(plat) = entry.get("platform").and_then(Value::as_str) else {
                    return None;
                };
                if plat == slug {
                    entry.get("url").and_then(Value::as_str).map(String::from)
                } else {
                    None
                }
            })
        });

    let Some(download_url) = download_url else {
        return Err(BinaryError::Unavailable(format!(
            "no chrome-headless-shell download URL for platform {slug}"
        )));
    };

    let install_root = data_dir.join("browser").join("chrome-headless-shell");
    if let Err(err) = tokio::fs::create_dir_all(&install_root).await {
        return Err(BinaryError::Unavailable(format!(
            "failed to create {}: {err}",
            install_root.display()
        )));
    }

    let zip_path = install_root.join(format!("chrome-headless-shell-{slug}.zip.tmp"));
    let download_resp = match client.get(&download_url).send().await {
        Ok(resp) => resp,
        Err(err) => {
            return Err(BinaryError::Unavailable(format!(
                "failed to download chrome-headless-shell: {err}"
            )));
        }
    };
    if !download_resp.status().is_success() {
        return Err(BinaryError::Unavailable(format!(
            "chrome-headless-shell download returned HTTP {}",
            download_resp.status()
        )));
    }
    let archive_bytes = match download_resp.bytes().await {
        Ok(b) => b,
        Err(err) => {
            return Err(BinaryError::Unavailable(format!(
                "failed to read chrome-headless-shell archive: {err}"
            )));
        }
    };

    let mut file = match tokio::fs::File::create(&zip_path).await {
        Ok(f) => f,
        Err(err) => {
            return Err(BinaryError::Unavailable(format!(
                "failed to create archive file: {err}"
            )));
        }
    };
    if let Err(err) = file.write_all(&archive_bytes).await {
        let _ = tokio::fs::remove_file(&zip_path).await;
        return Err(BinaryError::Unavailable(format!(
            "failed to write archive file: {err}"
        )));
    }
    let _ = file.flush().await;
    drop(file);

    let extract_result = extract_zip(&zip_path, &install_root).await;
    let _ = tokio::fs::remove_file(&zip_path).await;
    if let Err(err) = extract_result {
        return Err(err);
    }

    let Some(executable) = find_managed_headless_shell(data_dir) else {
        return Err(BinaryError::ExtractionFailed(format!(
            "extracted archive did not contain {}",
            managed_shell_executable_name()
        )));
    };

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = tokio::fs::metadata(&executable).await {
            let mut perms = meta.permissions();
            perms.set_mode(perms.mode() | 0o755);
            if let Err(err) = tokio::fs::set_permissions(&executable, perms).await {
                tracing::warn!(error = %err, "failed to chmod managed chrome-headless-shell");
            }
        }
    }

    info!(path = %executable.display(), "installed managed chrome-headless-shell");
    Ok(ResolvedBrowserBinary {
        path: executable,
        is_headless_shell: true,
    })
}

/// Windows' own `tar.exe` (bsdtar, Windows 10 1803 and later) reads ZIP archives. It is called
/// by full path because a GNU tar from Git for Windows earlier on `PATH` cannot.
#[cfg(windows)]
fn windows_tar() -> PathBuf {
    let root = match std::env::var_os("SystemRoot") {
        Some(root) if !root.is_empty() => PathBuf::from(root),
        _ => PathBuf::from(r"C:\Windows"),
    };
    root.join("System32").join("tar.exe")
}

/// Unpacks `zip_path` into `dest_dir`, replacing files that are already there. Paths go to the
/// extractor as arguments, never inside a script, so quotes or brackets in them (a profile such
/// as `C:\Users\O'Brien`) need no escaping.
async fn extract_zip(zip_path: &Path, dest_dir: &Path) -> Result<(), BinaryError> {
    #[cfg(windows)]
    let mut command = {
        // The daemon runs inside the desktop app, which has no console for tar to share.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut command = Command::new(windows_tar());
        command
            .arg("-xf")
            .arg(zip_path)
            .arg("-C")
            .arg(dest_dir)
            .creation_flags(CREATE_NO_WINDOW);
        command
    };

    #[cfg(not(windows))]
    let mut command = {
        let mut command = Command::new("unzip");
        command
            .arg("-o")
            .arg("-q")
            .arg(zip_path)
            .arg("-d")
            .arg(dest_dir);
        command
    };

    match command.stdin(Stdio::null()).output().await {
        Ok(output) if output.status.success() => Ok(()),
        Ok(output) => Err(BinaryError::ExtractionFailed(format!(
            "archive extractor exited with status {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ))),
        Err(err) => Err(BinaryError::ExtractionFailed(format!(
            "failed to launch archive extractor: {err}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::discover_local_browser;
    #[cfg(windows)]
    use super::{extract_zip, windows_tar};

    #[cfg(windows)]
    #[tokio::test]
    async fn extracts_into_a_windows_path_with_a_quote_and_brackets() {
        // The old PowerShell command put paths inside quotes, so this profile name broke it.
        let root = match tempfile::Builder::new().prefix("O'Brien [1] ").tempdir() {
            Ok(dir) => dir,
            Err(err) => panic!("tempdir failed: {err}"),
        };
        let source = root.path().join("source");
        let packed = source.join("chrome-headless-shell-win64");
        if let Err(err) = std::fs::create_dir_all(&packed) {
            panic!("create source dir failed: {err}");
        }
        if let Err(err) = std::fs::write(packed.join("chrome-headless-shell.exe"), b"stub") {
            panic!("write stub failed: {err}");
        }
        let zip_path = root.path().join("shell's [archive].zip");
        let created = std::process::Command::new(windows_tar())
            .args(["--format", "zip", "-cf"])
            .arg(&zip_path)
            .arg("-C")
            .arg(&source)
            .arg("chrome-headless-shell-win64")
            .status();
        assert!(matches!(created, Ok(status) if status.success()));

        let install = root.path().join("install");
        if let Err(err) = std::fs::create_dir_all(&install) {
            panic!("create install dir failed: {err}");
        }
        // Twice: a second download must replace what the first one left.
        for _ in 0..2 {
            if let Err(err) = extract_zip(&zip_path, &install).await {
                panic!("extract failed: {err}");
            }
        }
        let extracted = std::fs::read(
            install
                .join("chrome-headless-shell-win64")
                .join("chrome-headless-shell.exe"),
        );
        assert_eq!(extracted.ok().as_deref(), Some(&b"stub"[..]));
    }

    #[test]
    fn managed_shell_discovery_does_not_panic_on_empty_dir() {
        let dir = match tempfile::tempdir() {
            Ok(d) => d,
            Err(err) => panic!("tempdir failed: {err}"),
        };
        let _ = discover_local_browser(dir.path());
    }
}
