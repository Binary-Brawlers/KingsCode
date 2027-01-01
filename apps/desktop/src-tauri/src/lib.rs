mod app_nap;
mod bot_companion;
mod bot_pet;
mod computer_use_cursor;
mod computer_use_indicator;
mod dev_data;
mod discord_presence;
#[cfg(target_os = "linux")]
mod downloads;
mod editor;
mod file_log;
mod graphics;
mod local_fs;
mod native_io;
mod navigation;
mod notifications;
mod pocket_pack;
mod pocket_voice;
mod preview;
mod preview_tunnel;
mod resources;
mod runtime_watchdog;
mod ssh;
mod update_channel;
mod window_bounds;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::Value;

use kingscode_daemon::{DaemonConfig, DaemonHandle};
use kingscode_protocol::DaemonBootstrap;
use serde::{Deserialize, Serialize};
use tauri::webview::NewWindowResponse;
use tauri::{Emitter, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::UpdaterExt;

/// Shared WebView2 browser arguments on Windows so minimizing the main window never throttles
/// live updates to the desktop pet, while keeping every window on the same WebView2 environment.
#[cfg(target_os = "windows")]
pub(crate) const WINDOWS_WEBVIEW_ARGS: &str = concat!(
    "--disable-backgrounding-occluded-windows --disable-renderer-backgrounding ",
    "--disable-background-timer-throttling --autoplay-policy=no-user-gesture-required ",
    "--disable-features=CalculateNativeWinOcclusion,msWebOOUI,msPdfOOUI,msSmartScreenProtection",
);

/// Loopback port returned when opening a desktop preview connection.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalPreviewPort {
    local_port: u16,
}

#[cfg(target_os = "macos")]
use tauri::{
    TitleBarStyle,
    menu::{Menu, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder},
};

/// Menu item id for Quit. The webview decides (Settings → General → Quit shortcut behavior)
/// whether a press quits, and calls `quit_app` when it does.
#[cfg(target_os = "macos")]
const QUIT_MENU_ID: &str = "kingscode.quit";
/// Menu items whose id starts with this are forwarded to the webview's `onMenuAction`.
#[cfg(target_os = "macos")]
const MENU_ACTION_PREFIX: &str = "menu-action:";
#[cfg(target_os = "macos")]
/// Event the webview listens to for Quit presses.
const QUIT_REQUESTED_EVENT: &str = "kingscode://quit-requested";
#[cfg(target_os = "macos")]
/// Event carrying a menu action id to the webview.
const MENU_ACTION_EVENT: &str = "kingscode://menu-action";
#[cfg(target_os = "macos")]
/// Presses within this window that the webview ignored (it hung) quit directly.
const QUIT_FALLBACK_WINDOW: Duration = Duration::from_secs(3);
#[cfg(target_os = "macos")]
const QUIT_FALLBACK_PRESSES: usize = 3;

#[cfg(target_os = "macos")]
/// Recent Quit presses, for the hung-webview fallback.
#[derive(Default)]
struct QuitPresses(parking_lot::Mutex<Vec<std::time::Instant>>);

#[cfg(target_os = "macos")]
impl QuitPresses {
    /// Records a press; true when enough recent presses went unanswered to quit natively.
    fn record(&self, now: std::time::Instant) -> bool {
        let mut presses = self.0.lock();
        presses.retain(|at| now.duration_since(*at) <= QUIT_FALLBACK_WINDOW);
        presses.push(now);
        presses.len() >= QUIT_FALLBACK_PRESSES
    }
}

/// Event delivering `kingscode://` deep links to the main webview's `webLinks.onOpen`.
const WEB_LINK_EVENT: &str = "kingscode://web-link";

#[derive(Default)]
struct WebLinkQueueInner {
    ready: bool,
    pending: Vec<String>,
}

/// Queues `kingscode://` deep links arriving before the webview marks `webLinks` ready.
#[derive(Default)]
struct WebLinkQueue {
    inner: parking_lot::Mutex<WebLinkQueueInner>,
}

fn parse_kingscode_deep_link(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = match url::Url::parse(trimmed) {
        Ok(url) => url,
        Err(_) => return None,
    };
    if parsed.scheme().eq_ignore_ascii_case("kingscode") {
        Some(parsed.to_string())
    } else {
        None
    }
}

impl WebLinkQueue {
    /// Returns the URL to emit immediately when the webview is ready, otherwise queues it.
    fn enqueue_or_take_ready(&self, raw_url: &str) -> Option<String> {
        let Some(normalized) = parse_kingscode_deep_link(raw_url) else {
            return None;
        };
        let mut guard = self.inner.lock();
        if guard.ready {
            Some(normalized)
        } else {
            guard.pending.push(normalized);
            None
        }
    }

    /// Updates readiness and drains any queued URLs when transitioning to ready.
    fn set_ready(&self, ready: bool) -> Vec<String> {
        let mut guard = self.inner.lock();
        guard.ready = ready;
        if ready {
            std::mem::take(&mut guard.pending)
        } else {
            Vec::new()
        }
    }
}

fn deliver_web_link(app: &tauri::AppHandle, raw_url: &str) {
    let Some(queue) = app.try_state::<WebLinkQueue>() else {
        return;
    };
    if let Some(url) = queue.enqueue_or_take_ready(raw_url) {
        let _ = app.emit_to(
            tauri::EventTarget::webview(preview::MAIN_WEBVIEW_LABEL),
            WEB_LINK_EVENT,
            url,
        );
    }
    if parse_kingscode_deep_link(raw_url).is_some()
        && let Some(win) = app.get_window("main")
    {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

/// Marks the main webview ready to receive `kingscode://` deep links and flushes queued ones.
#[tauri::command]
fn set_web_links_ready(app: tauri::AppHandle, ready: bool) {
    let Some(queue) = app.try_state::<WebLinkQueue>() else {
        return;
    };
    let queued = queue.set_ready(ready);
    for url in queued {
        let _ = app.emit_to(
            tauri::EventTarget::webview(preview::MAIN_WEBVIEW_LABEL),
            WEB_LINK_EVENT,
            url,
        );
    }
}

const DEFAULT_MAIN_INNER_SIZE: (f64, f64) = (1280.0, 820.0);
const MIN_MAIN_INNER_SIZE: (f64, f64) = (900.0, 600.0);

struct DesktopDaemonState {
    /// Filled once the embedded daemon is up. It starts while the window loads, so commands wait
    /// on it; the sender is dropped without a value when startup fails.
    daemon: tokio::sync::watch::Receiver<Option<Arc<DaemonHandle>>>,
    app_nap: Arc<app_nap::AppNapGuard>,
    runtime_handle: tokio::runtime::Handle,
    shutdown_started: AtomicBool,
    shutdown_done: AtomicBool,
}

/// Basic runtime metadata exposed to the WebView shell.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub name: &'static str,
    pub version: &'static str,
    pub platform: &'static str,
    pub debug: bool,
}

/// Quits through `RunEvent::ExitRequested`, which shuts the daemon down first.
#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

#[tauri::command]
fn get_app_info() -> AppInfo {
    AppInfo {
        name: "KingsCode",
        version: env!("CARGO_PKG_VERSION"),
        platform: std::env::consts::OS,
        debug: cfg!(debug_assertions),
    }
}

#[tauri::command]
fn open_external_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let validated = match navigation::validate_external_http_url(&url) {
        Ok(parsed) => parsed,
        Err(err) => return Err(err),
    };

    match app.opener().open_url(validated.as_str(), None::<&str>) {
        Ok(()) => Ok(()),
        Err(err) => Err(format!("Failed to open external URL: {err}")),
    }
}

#[tauri::command]
fn open_remote_editor(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let validated = match navigation::validate_remote_editor_url(&url) {
        Ok(parsed) => parsed,
        Err(err) => return Err(err),
    };
    app.opener()
        .open_url(validated.as_str(), None::<&str>)
        .map_err(|err| format!("Failed to open remote editor: {err}"))
}

/// Largest theme file the picker will read into memory.
const MAX_PICKED_THEME_FILE_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PickedThemeFile {
    name: String,
    size: u64,
    text: String,
}

/// Shows the native file picker for theme files and returns their text contents.
#[tauri::command]
async fn pick_theme_files(app: tauri::AppHandle) -> Result<Option<Vec<PickedThemeFile>>, String> {
    use tauri_plugin_dialog::DialogExt;

    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("Choose theme files")
            .add_filter("Theme files", &["json"])
            .blocking_pick_files()
    })
    .await;
    let paths = match picked {
        Ok(Some(paths)) => paths,
        Ok(None) => return Ok(None),
        Err(err) => return Err(format!("File picker failed: {err}")),
    };

    let read_result = tauri::async_runtime::spawn_blocking(move || {
        let mut files = Vec::new();
        for file_path in paths {
            let path = match file_path.into_path() {
                Ok(path) => path,
                Err(err) => return Err(format!("Unsupported file location: {err}")),
            };
            let metadata = match std::fs::metadata(&path) {
                Ok(metadata) => metadata,
                Err(err) => return Err(format!("Could not read file: {err}")),
            };
            if metadata.len() > MAX_PICKED_THEME_FILE_BYTES {
                return Err("Theme file is too large.".to_string());
            }
            let text = match std::fs::read_to_string(&path) {
                Ok(text) => text,
                Err(err) => return Err(format!("Could not read file: {err}")),
            };
            let name = match path.file_name() {
                Some(name) => name.to_string_lossy().into_owned(),
                None => continue,
            };
            files.push(PickedThemeFile {
                name,
                size: metadata.len(),
                text,
            });
        }
        Ok(Some(files))
    })
    .await;
    match read_result {
        Ok(result) => result,
        Err(err) => Err(format!("Could not read theme files: {err}")),
    }
}

/// Asks the user where to save `contents` and writes it there. Returns whether a file was saved.
/// The destination always comes from the native save dialog, never from the webview.
#[tauri::command]
async fn save_text_file(
    app: tauri::AppHandle,
    suggested_name: String,
    contents: String,
) -> Result<bool, String> {
    use tauri_plugin_dialog::DialogExt;

    let chosen = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_file_name(suggested_name)
            .blocking_save_file()
    })
    .await;
    let file_path = match chosen {
        Ok(Some(file_path)) => file_path,
        Ok(None) => return Ok(false),
        Err(err) => return Err(format!("Save dialog failed: {err}")),
    };
    let path = match file_path.into_path() {
        Ok(path) => path,
        Err(err) => return Err(format!("Unsupported file location: {err}")),
    };
    let write_result =
        tauri::async_runtime::spawn_blocking(move || std::fs::write(&path, contents)).await;
    match write_result {
        Ok(Ok(())) => Ok(true),
        Ok(Err(err)) => Err(format!("Could not save file: {err}")),
        Err(err) => Err(format!("Could not save file: {err}")),
    }
}

/// Absolute paths of the files in the drag currently (or most recently) over the window.
///
/// WKWebView hands HTML5 drop handlers `File` objects without paths, and Tauri's native
/// drag-drop handler would swallow HTML5 drag events, so the webview asks for the drag
/// pasteboard's file URLs instead.
#[tauri::command]
fn get_drag_pasteboard_paths() -> Vec<String> {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSPasteboard, NSPasteboardNameDrag, NSPasteboardTypeFileURL};

        let mut paths = Vec::new();
        let pasteboard = unsafe { NSPasteboard::pasteboardWithName(NSPasteboardNameDrag) };
        let Some(items) = pasteboard.pasteboardItems() else {
            return paths;
        };
        for item in items.iter() {
            let Some(raw) = (unsafe { item.stringForType(NSPasteboardTypeFileURL) }) else {
                continue;
            };
            let Ok(url) = url::Url::parse(&raw.to_string()) else {
                continue;
            };
            let Ok(path) = url.to_file_path() else {
                continue;
            };
            paths.push(path.to_string_lossy().into_owned());
        }
        paths
    }
    #[cfg(not(target_os = "macos"))]
    {
        Vec::new()
    }
}

/// Waits for the embedded daemon to finish starting.
///
/// # Errors
/// When startup failed; the app exits on its own in that case.
async fn wait_for_daemon(
    mut daemon: tokio::sync::watch::Receiver<Option<Arc<DaemonHandle>>>,
) -> Result<Arc<DaemonHandle>, String> {
    match daemon.wait_for(Option::is_some).await {
        Ok(ready) => match ready.as_ref() {
            Some(handle) => Ok(Arc::clone(handle)),
            None => Err("KingsCode embedded daemon is not running".to_string()),
        },
        Err(_) => Err("KingsCode embedded daemon failed to start".to_string()),
    }
}

impl DesktopDaemonState {
    async fn daemon(&self) -> Result<Arc<DaemonHandle>, String> {
        wait_for_daemon(self.daemon.clone()).await
    }
}

#[tauri::command]
async fn get_daemon_bootstrap(
    state: tauri::State<'_, DesktopDaemonState>,
) -> Result<DaemonBootstrap, String> {
    match state.daemon().await {
        Ok(daemon) => Ok(daemon.bootstrap()),
        Err(err) => Err(err),
    }
}

#[tauri::command]
async fn list_available_editors(
    state: tauri::State<'_, DesktopDaemonState>,
    refresh: Option<bool>,
) -> Result<Vec<editor::ExternalEditor>, String> {
    let daemon = match state.daemon().await {
        Ok(daemon) => daemon,
        Err(err) => return Err(err),
    };
    let env = daemon.state().env_resolver.current_env();
    let force_refresh = matches!(refresh, Some(true));
    match tauri::async_runtime::spawn_blocking(move || {
        editor::detect_installed_editors_cached(&env, force_refresh)
    })
    .await
    {
        Ok(editors) => Ok(editors),
        Err(err) => Err(format!("Failed to detect installed editors: {err}")),
    }
}

#[tauri::command]
async fn open_in_editor(
    state: tauri::State<'_, DesktopDaemonState>,
    editor_id: editor::ExternalEditor,
    path: String,
    reveal: Option<bool>,
) -> Result<(), String> {
    let daemon = match state.daemon().await {
        Ok(daemon) => daemon,
        Err(err) => return Err(err),
    };
    let mut roots: Vec<PathBuf> = match daemon.state().store.list_workspace_roots().await {
        Ok(list) => list.into_iter().map(PathBuf::from).collect(),
        Err(err) => return Err(format!("Failed to list registered workspaces: {err}")),
    };
    // Settings → Keybindings opens the daemon's keybindings.json, outside any workspace. Only
    // that one file is allowed, not the rest of the data folder.
    roots.push(kingscode_daemon::keybindings_file::keybindings_path(
        &daemon.state().data_dir,
    ));

    let env = daemon.state().env_resolver.current_env();
    let launch_result = tauri::async_runtime::spawn_blocking(move || {
        editor::open_in_editor(
            editor_id,
            Path::new(&path),
            &roots,
            &env,
            reveal == Some(true),
        )
    })
    .await;
    match launch_result {
        Ok(result) => result,
        Err(err) => Err(format!("Failed to launch external editor: {err}")),
    }
}

async fn registered_workspace_roots(state: &DesktopDaemonState) -> Result<Vec<String>, String> {
    let daemon = match state.daemon().await {
        Ok(daemon) => daemon,
        Err(err) => return Err(err),
    };
    match daemon.state().store.list_workspace_roots().await {
        Ok(roots) => Ok(roots),
        Err(error) => Err(format!("Could not list registered workspaces: {error}")),
    }
}

#[tauri::command]
async fn projects_list_entries(
    state: tauri::State<'_, DesktopDaemonState>,
    cwd: String,
    directory_path: Option<String>,
) -> Result<Value, String> {
    let directory_path = match directory_path {
        Some(path) => path,
        None => String::new(),
    };
    let roots = match registered_workspace_roots(&state).await {
        Ok(roots) => roots,
        Err(error) => return Err(error),
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        local_fs::list_project_entries(&cwd, &directory_path, &roots)
    })
    .await;
    match result {
        Ok(listing) => listing,
        Err(error) => Err(format!("Could not list project entries: {error}")),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VcsListRefsCommandInput {
    cwd: String,
    query: Option<String>,
    cursor: Option<usize>,
    include_matching_remote_refs: Option<bool>,
    ref_kind: Option<String>,
    limit: Option<usize>,
    refresh: Option<bool>,
}

#[tauri::command]
async fn vcs_list_refs(
    state: tauri::State<'_, DesktopDaemonState>,
    input: VcsListRefsCommandInput,
) -> Result<Value, String> {
    // This command always reads Git directly, so the cache refresh hint needs no extra handling.
    let _ = input.refresh;
    let cwd = input.cwd;
    let query = match input.query {
        Some(query) => query,
        None => String::new(),
    };
    let cursor = match input.cursor {
        Some(cursor) => cursor,
        None => 0,
    };
    let include_matching_remote_refs = match input.include_matching_remote_refs {
        Some(include) => include,
        None => false,
    };
    let ref_kind = match input.ref_kind {
        Some(kind) => kind,
        None => "all".to_string(),
    };
    let limit = match input.limit {
        Some(limit) => limit,
        None => 100,
    };
    let roots = match registered_workspace_roots(&state).await {
        Ok(roots) => roots,
        Err(error) => return Err(error),
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        local_fs::list_git_refs(
            &cwd,
            &query,
            cursor,
            limit,
            include_matching_remote_refs,
            &ref_kind,
            &roots,
        )
    })
    .await;
    match result {
        Ok(refs) => refs,
        Err(error) => Err(format!("Could not list Git refs: {error}")),
    }
}

const UPDATE_STATE_EVENT: &str = "kingscode://update-state";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct DesktopUpdateReleaseNote {
    version: String,
    items: Vec<String>,
    total_items: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    released_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopUpdateState {
    enabled: bool,
    status: &'static str,
    channel: &'static str,
    current_version: String,
    host_arch: &'static str,
    app_arch: &'static str,
    running_under_arm64_translation: bool,
    available_version: Option<String>,
    downloaded_version: Option<String>,
    release_notes: Vec<DesktopUpdateReleaseNote>,
    omitted_release_count: usize,
    download_percent: Option<f64>,
    checked_at: Option<String>,
    message: Option<String>,
    error_context: Option<&'static str>,
    can_retry: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopUpdateCheckResult {
    checked: bool,
    state: DesktopUpdateState,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopUpdateActionResult {
    accepted: bool,
    completed: bool,
    state: DesktopUpdateState,
}

struct DesktopUpdaterState {
    configured: bool,
    /// Directory holding the saved update track.
    config_dir: PathBuf,
    /// The saved track and its guarded-switch minimum version.
    settings: parking_lot::Mutex<update_channel::ChannelSettings>,
    state: parking_lot::Mutex<DesktopUpdateState>,
    pending_update: parking_lot::Mutex<Option<tauri_plugin_updater::Update>>,
    check_gate: parking_lot::Mutex<UpdateCheckGate>,
    operation_lock: tokio::sync::Mutex<()>,
}

fn current_runtime_arch() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        _ => "other",
    }
}

fn initial_update_state(configured: bool) -> DesktopUpdateState {
    let arch = current_runtime_arch();
    DesktopUpdateState {
        enabled: configured,
        status: if configured { "idle" } else { "disabled" },
        channel: "stable",
        current_version: env!("CARGO_PKG_VERSION").to_string(),
        host_arch: arch,
        app_arch: arch,
        running_under_arm64_translation: false,
        available_version: None,
        downloaded_version: None,
        release_notes: Vec::new(),
        omitted_release_count: 0,
        download_percent: None,
        checked_at: None,
        message: None,
        error_context: None,
        can_retry: false,
    }
}

fn is_updater_configured(app: &tauri::AppHandle) -> bool {
    let Some(updater_cfg) = app.config().plugins.0.get("updater") else {
        return false;
    };
    let Some(pubkey) = updater_cfg.get("pubkey").and_then(Value::as_str) else {
        return false;
    };
    !pubkey.trim().is_empty()
}

fn format_unix_seconds_iso8601(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    // Howard Hinnant's civil-from-days algorithm in UTC.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn now_iso8601_utc() -> String {
    let secs = match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        Ok(dur) => dur.as_secs(),
        Err(_) => 0,
    };
    format_unix_seconds_iso8601(secs)
}

/// Turns a feed's release notes into popover/modal items. Release notes keep the full changelog in
/// a collapsed `<details>` block after the highlights; only the highlights are shown in the app, so
/// reading stops there, and headings / HTML lines are skipped.
fn build_release_notes(
    version: &str,
    body: Option<&str>,
    released_at: Option<String>,
) -> Vec<DesktopUpdateReleaseNote> {
    let Some(raw_body) = body else {
        return Vec::new();
    };
    let items: Vec<String> = raw_body
        .lines()
        .map(str::trim)
        .take_while(|line| !line.starts_with("<details"))
        .filter(|line| !line.is_empty() && !line.starts_with('#') && !line.starts_with('<'))
        .map(|line| {
            let trimmed = line.trim_start_matches(['-', '*', '•']).trim();
            if trimmed.is_empty() {
                line.to_string()
            } else {
                trimmed.to_string()
            }
        })
        .collect();
    if items.is_empty() {
        return Vec::new();
    }
    let total_items = items.len();
    vec![DesktopUpdateReleaseNote {
        version: version.to_string(),
        items,
        total_items,
        released_at,
    }]
}

fn emit_update_state(app: &tauri::AppHandle, state: &DesktopUpdateState) {
    let _ = app.emit_to(
        tauri::EventTarget::webview(preview::MAIN_WEBVIEW_LABEL),
        UPDATE_STATE_EVENT,
        state,
    );
}

#[tauri::command]
fn get_desktop_update_state(updater: tauri::State<'_, DesktopUpdaterState>) -> DesktopUpdateState {
    updater.state.lock().clone()
}

/// Builds an updater reading the saved track's feed and applying its version rule. The error
/// carries a message and whether retrying could help (a missing feed cannot be fixed by retrying).
fn build_channel_updater(
    app: &tauri::AppHandle,
    updater_state: &DesktopUpdaterState,
) -> Result<tauri_plugin_updater::Updater, (String, bool)> {
    let settings = updater_state.settings.lock().clone();
    let config_endpoints: Vec<String> = match app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|cfg| cfg.get("endpoints"))
        .and_then(Value::as_array)
    {
        Some(list) => list
            .iter()
            .filter_map(|value| value.as_str().map(str::to_string))
            .collect(),
        None => Vec::new(),
    };
    let endpoints = update_channel::endpoints_for(settings.channel, &config_endpoints);
    if endpoints.is_empty() {
        return Err((
            update_channel::missing_endpoint_message(settings.channel),
            false,
        ));
    }
    let minimum = match settings
        .minimum_version
        .as_deref()
        .map(semver::Version::parse)
    {
        Some(Ok(version)) => Some(version),
        _ => None,
    };
    let selected = settings.channel;
    let builder = match app.updater_builder().endpoints(endpoints) {
        Ok(builder) => builder,
        Err(err) => return Err((err.to_string(), false)),
    };
    match builder
        .version_comparator(move |current, release| {
            update_channel::accepts_release(&current, &release.version, selected, minimum.as_ref())
        })
        .build()
    {
        Ok(updater) => Ok(updater),
        Err(err) => Err((err.to_string(), true)),
    }
}

/// Saves the update track and, when a guarded switch gives a minimum version, re-checks that
/// track's feed so the web can offer the matching build right away.
#[tauri::command]
async fn set_desktop_update_channel(
    app: tauri::AppHandle,
    channel: String,
    minimum_version: Option<String>,
) -> Result<DesktopUpdateState, String> {
    let Some(channel) = update_channel::UpdateChannel::parse(&channel) else {
        return Err(format!("Unknown update track: {channel}"));
    };
    let minimum_version = minimum_version.filter(|version| !version.trim().is_empty());
    if let Some(version) = &minimum_version
        && semver::Version::parse(version).is_err()
    {
        return Err(format!("Invalid minimum version: {version}"));
    }
    let wanted = update_channel::ChannelSettings {
        channel,
        minimum_version,
    };
    let updater_state = app.state::<DesktopUpdaterState>();
    {
        let _guard = updater_state.operation_lock.lock().await;
        let changed = *updater_state.settings.lock() != wanted;
        if changed {
            if let Err(error) = update_channel::save_settings(&updater_state.config_dir, &wanted) {
                return Err(error);
            }
            *updater_state.settings.lock() = wanted.clone();
            *updater_state.pending_update.lock() = None;
            let snapshot = {
                let mut guard = updater_state.state.lock();
                guard.channel = channel.as_str();
                // An installed-and-waiting build stays; everything else belonged to the old feed.
                if guard.status != "downloaded" && guard.status != "downloading" {
                    guard.status = if updater_state.configured {
                        "idle"
                    } else {
                        "disabled"
                    };
                    guard.available_version = None;
                    guard.release_notes = Vec::new();
                    guard.omitted_release_count = 0;
                    guard.download_percent = None;
                    guard.message = None;
                    guard.error_context = None;
                    guard.can_retry = false;
                }
                guard.clone()
            };
            emit_update_state(&app, &snapshot);
        }
    }
    if updater_state.configured && wanted.minimum_version.is_some() {
        return Ok(check_desktop_update(app.clone()).await.state);
    }
    let snapshot = updater_state.state.lock().clone();
    Ok(snapshot)
}

async fn check_desktop_update(app: tauri::AppHandle) -> DesktopUpdateCheckResult {
    run_desktop_update_check(app, false).await
}

/// First automatic check after launch; later quiet checks run only when the window regains focus
/// after the cooldown has elapsed, so an idle or minimized app never polls in the background.
const LAUNCH_UPDATE_CHECK_DELAY: std::time::Duration = std::time::Duration::from_secs(20);
const FOCUS_UPDATE_CHECK_COOLDOWN: std::time::Duration =
    std::time::Duration::from_secs(4 * 60 * 60);
const FOCUS_UPDATE_RETRY_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(30 * 60);
/// A backwards wall-clock adjustment larger than this resets the gate instead of stalling checks.
const MAX_UPDATE_CHECK_CLOCK_SKEW: std::time::Duration =
    std::time::Duration::from_secs(5 * 60 * 60);

struct UpdateCheckGate {
    next_auto_check_at: std::time::SystemTime,
    in_flight: bool,
}

impl UpdateCheckGate {
    fn new(now: std::time::SystemTime) -> Self {
        Self {
            next_auto_check_at: now + LAUNCH_UPDATE_CHECK_DELAY,
            in_flight: false,
        }
    }

    fn try_claim_auto(&mut self, now: std::time::SystemTime) -> bool {
        if self.in_flight {
            return false;
        }
        let ready = match now.duration_since(self.next_auto_check_at) {
            Ok(_) => true,
            Err(err) => err.duration() > MAX_UPDATE_CHECK_CLOCK_SKEW,
        };
        if !ready {
            return false;
        }
        self.in_flight = true;
        true
    }

    fn is_claimed(&self) -> bool {
        self.in_flight
    }

    fn record_outcome(&mut self, now: std::time::SystemTime, cooldown: std::time::Duration) {
        self.in_flight = false;
        self.next_auto_check_at = now + cooldown;
    }

    fn release_without_check(&mut self) {
        self.in_flight = false;
    }
}

/// Schedules a single quiet check shortly after launch; later quiet checks are driven by window
/// focus via `maybe_trigger_quiet_update_check`.
fn spawn_launch_update_check(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(LAUNCH_UPDATE_CHECK_DELAY).await;
        maybe_trigger_quiet_update_check(app);
    });
}

/// Runs a quiet update check when the updater is idle and the cooldown gate has elapsed.
fn maybe_trigger_quiet_update_check(app: tauri::AppHandle) {
    let Some(updater_state) = app.try_state::<DesktopUpdaterState>() else {
        return;
    };
    if !updater_state.configured {
        return;
    }
    let status = updater_state.state.lock().status;
    if matches!(status, "checking" | "downloading" | "downloaded") {
        return;
    }
    let claimed = updater_state
        .check_gate
        .lock()
        .try_claim_auto(std::time::SystemTime::now());
    if !claimed {
        return;
    }
    tauri::async_runtime::spawn(async move {
        run_desktop_update_check(app, true).await;
    });
}

/// A `quiet` check is an automatic one: it leaves a download in progress or waiting for restart
/// alone, shows no "checking" state, and on failure keeps the previous state and only logs, so a
/// flaky network never surfaces as an error nobody asked about.
async fn run_desktop_update_check(app: tauri::AppHandle, quiet: bool) -> DesktopUpdateCheckResult {
    let updater_state = app.state::<DesktopUpdaterState>();
    let _guard = updater_state.operation_lock.lock().await;

    if quiet {
        let current = updater_state.state.lock().clone();
        if !updater_state.check_gate.lock().is_claimed() {
            return DesktopUpdateCheckResult {
                checked: false,
                state: current,
            };
        }
        if !updater_state.configured
            || matches!(current.status, "checking" | "downloading" | "downloaded")
        {
            updater_state.check_gate.lock().release_without_check();
            return DesktopUpdateCheckResult {
                checked: false,
                state: current,
            };
        }
    }

    if !updater_state.configured {
        updater_state.check_gate.lock().release_without_check();
        let snapshot = {
            let mut guard = updater_state.state.lock();
            *guard = initial_update_state(false);
            guard.clone()
        };
        return DesktopUpdateCheckResult {
            checked: false,
            state: snapshot,
        };
    }

    if !quiet {
        let checking_snapshot = {
            let mut guard = updater_state.state.lock();
            guard.status = "checking";
            guard.message = None;
            guard.error_context = None;
            guard.can_retry = false;
            guard.clone()
        };
        emit_update_state(&app, &checking_snapshot);
    }

    let updater = match build_channel_updater(&app, &updater_state) {
        Ok(instance) => instance,
        Err((message, can_retry)) if quiet => {
            let cooldown = if can_retry {
                FOCUS_UPDATE_RETRY_COOLDOWN
            } else {
                FOCUS_UPDATE_CHECK_COOLDOWN
            };
            updater_state
                .check_gate
                .lock()
                .record_outcome(std::time::SystemTime::now(), cooldown);
            tracing::info!(%message, "Automatic update check skipped");
            return DesktopUpdateCheckResult {
                checked: false,
                state: updater_state.state.lock().clone(),
            };
        }
        Err((message, can_retry)) => {
            let cooldown = if can_retry {
                FOCUS_UPDATE_RETRY_COOLDOWN
            } else {
                FOCUS_UPDATE_CHECK_COOLDOWN
            };
            updater_state
                .check_gate
                .lock()
                .record_outcome(std::time::SystemTime::now(), cooldown);
            let snapshot = {
                let mut guard = updater_state.state.lock();
                guard.status = "error";
                guard.checked_at = Some(now_iso8601_utc());
                guard.message = Some(message);
                guard.error_context = Some("check");
                guard.can_retry = can_retry;
                guard.clone()
            };
            emit_update_state(&app, &snapshot);
            return DesktopUpdateCheckResult {
                checked: false,
                state: snapshot,
            };
        }
    };

    match updater.check().await {
        Ok(Some(update)) => {
            let version = update.version.clone();
            let released_at = match update.date {
                Some(date) => match u64::try_from(date.unix_timestamp()) {
                    Ok(secs) => Some(format_unix_seconds_iso8601(secs)),
                    Err(_) => None,
                },
                None => None,
            };
            let notes = build_release_notes(&version, update.body.as_deref(), released_at);
            *updater_state.pending_update.lock() = Some(update);
            updater_state
                .check_gate
                .lock()
                .record_outcome(std::time::SystemTime::now(), FOCUS_UPDATE_CHECK_COOLDOWN);
            let snapshot = {
                let mut guard = updater_state.state.lock();
                guard.status = "available";
                guard.available_version = Some(version);
                guard.release_notes = notes;
                guard.omitted_release_count = 0;
                guard.download_percent = None;
                guard.checked_at = Some(now_iso8601_utc());
                guard.message = None;
                guard.error_context = None;
                guard.can_retry = false;
                guard.clone()
            };
            emit_update_state(&app, &snapshot);
            DesktopUpdateCheckResult {
                checked: true,
                state: snapshot,
            }
        }
        Ok(None) => {
            *updater_state.pending_update.lock() = None;
            updater_state
                .check_gate
                .lock()
                .record_outcome(std::time::SystemTime::now(), FOCUS_UPDATE_CHECK_COOLDOWN);
            let snapshot = {
                let mut guard = updater_state.state.lock();
                guard.status = "up-to-date";
                guard.available_version = None;
                guard.release_notes = Vec::new();
                guard.omitted_release_count = 0;
                guard.download_percent = None;
                guard.checked_at = Some(now_iso8601_utc());
                guard.message = None;
                guard.error_context = None;
                guard.can_retry = false;
                guard.clone()
            };
            emit_update_state(&app, &snapshot);
            DesktopUpdateCheckResult {
                checked: true,
                state: snapshot,
            }
        }
        Err(err) => {
            let is_missing_release = matches!(err, tauri_plugin_updater::Error::ReleaseNotFound);
            let message = match err {
                // Every feed URL answered without a release, e.g. the track has none yet.
                tauri_plugin_updater::Error::ReleaseNotFound => {
                    update_channel::no_release_message(updater_state.settings.lock().channel)
                }
                other => other.to_string(),
            };
            let cooldown = if is_missing_release {
                FOCUS_UPDATE_CHECK_COOLDOWN
            } else {
                FOCUS_UPDATE_RETRY_COOLDOWN
            };
            updater_state
                .check_gate
                .lock()
                .record_outcome(std::time::SystemTime::now(), cooldown);
            if quiet {
                tracing::info!(%message, "Automatic update check failed");
                return DesktopUpdateCheckResult {
                    checked: false,
                    state: updater_state.state.lock().clone(),
                };
            }
            let snapshot = {
                let mut guard = updater_state.state.lock();
                guard.status = "error";
                guard.checked_at = Some(now_iso8601_utc());
                guard.message = Some(message);
                guard.error_context = Some("check");
                guard.can_retry = true;
                guard.clone()
            };
            emit_update_state(&app, &snapshot);
            DesktopUpdateCheckResult {
                checked: false,
                state: snapshot,
            }
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DownloadAndInstallInput {
    expected_version: Option<String>,
    restart: Option<bool>,
}

async fn download_and_install_desktop_update(
    app: tauri::AppHandle,
    expected_version: Option<String>,
    restart: Option<bool>,
) -> DesktopUpdateActionResult {
    let updater_state = app.state::<DesktopUpdaterState>();
    let _guard = updater_state.operation_lock.lock().await;
    let should_restart = match restart {
        Some(flag) => flag,
        None => false,
    };

    if !updater_state.configured {
        let snapshot = updater_state.state.lock().clone();
        return DesktopUpdateActionResult {
            accepted: false,
            completed: false,
            state: snapshot,
        };
    }

    // If a previous call already downloaded and installed the update on disk, restart cleanly.
    {
        let guard = updater_state.state.lock();
        if should_restart && guard.status == "downloaded" {
            if let Some(ref expected) = expected_version
                && guard.downloaded_version.as_deref() != Some(expected.as_str())
            {
                return DesktopUpdateActionResult {
                    accepted: false,
                    completed: false,
                    state: guard.clone(),
                };
            }
            let snapshot = guard.clone();
            drop(guard);
            let app_for_restart = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(150)).await;
                app_for_restart.restart();
            });
            return DesktopUpdateActionResult {
                accepted: true,
                completed: true,
                state: snapshot,
            };
        }
    }

    let pending_update = updater_state.pending_update.lock().clone();
    let Some(update) = pending_update else {
        let snapshot = updater_state.state.lock().clone();
        return DesktopUpdateActionResult {
            accepted: false,
            completed: false,
            state: snapshot,
        };
    };

    if let Some(ref expected) = expected_version
        && update.version != *expected
    {
        let snapshot = updater_state.state.lock().clone();
        return DesktopUpdateActionResult {
            accepted: false,
            completed: false,
            state: snapshot,
        };
    }

    let downloading_snapshot = {
        let mut guard = updater_state.state.lock();
        guard.status = "downloading";
        guard.download_percent = Some(0.0);
        guard.message = None;
        guard.error_context = None;
        guard.can_retry = false;
        guard.clone()
    };
    emit_update_state(&app, &downloading_snapshot);

    let mut downloaded_bytes: u64 = 0;
    let mut last_emitted_percent: Option<u32> = Some(0);
    let app_for_progress = app.clone();
    let app_for_finish = app.clone();
    let update_version = update.version.clone();

    let install_result = update
        .download_and_install(
            |chunk_len, content_length| {
                downloaded_bytes = downloaded_bytes.saturating_add(chunk_len as u64);
                if let Some(total) = content_length
                    && total > 0
                {
                    let pct = ((downloaded_bytes as f64 / total as f64) * 100.0).min(100.0);
                    let rounded = pct.floor() as u32;
                    if last_emitted_percent != Some(rounded) {
                        last_emitted_percent = Some(rounded);
                        if let Some(state_ref) = app_for_progress.try_state::<DesktopUpdaterState>()
                        {
                            let snapshot = {
                                let mut guard = state_ref.state.lock();
                                guard.download_percent = Some(pct);
                                guard.clone()
                            };
                            emit_update_state(&app_for_progress, &snapshot);
                        }
                    }
                }
            },
            || {
                if let Some(state_ref) = app_for_finish.try_state::<DesktopUpdaterState>() {
                    let snapshot = {
                        let mut guard = state_ref.state.lock();
                        guard.download_percent = Some(100.0);
                        guard.clone()
                    };
                    emit_update_state(&app_for_finish, &snapshot);
                }
            },
        )
        .await;

    match install_result {
        Ok(()) => {
            *updater_state.pending_update.lock() = None;
            let snapshot = {
                let mut guard = updater_state.state.lock();
                guard.status = "downloaded";
                guard.downloaded_version = Some(update_version);
                guard.download_percent = Some(100.0);
                guard.message = None;
                guard.error_context = None;
                guard.can_retry = false;
                guard.clone()
            };
            emit_update_state(&app, &snapshot);
            if should_restart {
                let app_for_restart = app.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    app_for_restart.restart();
                });
            }
            DesktopUpdateActionResult {
                accepted: true,
                completed: true,
                state: snapshot,
            }
        }
        Err(err) => {
            let snapshot = {
                let mut guard = updater_state.state.lock();
                guard.status = "error";
                guard.download_percent = None;
                guard.message = Some(err.to_string());
                guard.error_context = Some("download");
                guard.can_retry = true;
                guard.clone()
            };
            emit_update_state(&app, &snapshot);
            DesktopUpdateActionResult {
                accepted: false,
                completed: false,
                state: snapshot,
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn build_macos_menu(app: &tauri::AppHandle) -> Result<Menu<tauri::Wry>, tauri::Error> {
    let about = match PredefinedMenuItem::about(app, Some("About KingsCode"), None) {
        Ok(item) => item,
        Err(err) => return Err(err),
    };
    let services = match PredefinedMenuItem::services(app, None) {
        Ok(item) => item,
        Err(err) => return Err(err),
    };
    let hide = match PredefinedMenuItem::hide(app, None) {
        Ok(item) => item,
        Err(err) => return Err(err),
    };
    let hide_others = match PredefinedMenuItem::hide_others(app, None) {
        Ok(item) => item,
        Err(err) => return Err(err),
    };
    let show_all = match PredefinedMenuItem::show_all(app, None) {
        Ok(item) => item,
        Err(err) => return Err(err),
    };
    // A custom item instead of the predefined Quit, which terminates without asking the webview.
    let quit = match MenuItemBuilder::with_id(QUIT_MENU_ID, "Quit KingsCode")
        .accelerator("CmdOrCtrl+Q")
        .build(app)
    {
        Ok(item) => item,
        Err(err) => return Err(err),
    };
    // No accelerators: the webview owns its (user-configurable) keybindings.
    let settings =
        match MenuItemBuilder::with_id(format!("{MENU_ACTION_PREFIX}open-settings"), "Settings…")
            .build(app)
        {
            Ok(item) => item,
            Err(err) => return Err(err),
        };

    let app_submenu = match SubmenuBuilder::new(app, "KingsCode")
        .item(&about)
        .separator()
        .item(&settings)
        .separator()
        .item(&services)
        .separator()
        .item(&hide)
        .item(&hide_others)
        .item(&show_all)
        .separator()
        .item(&quit)
        .build()
    {
        Ok(submenu) => submenu,
        Err(err) => return Err(err),
    };

    let undo = match PredefinedMenuItem::undo(app, None) {
        Ok(item) => item,
        Err(err) => return Err(err),
    };
    let redo = match PredefinedMenuItem::redo(app, None) {
        Ok(item) => item,
        Err(err) => return Err(err),
    };
    let cut = match PredefinedMenuItem::cut(app, None) {
        Ok(item) => item,
        Err(err) => return Err(err),
    };
    let copy = match PredefinedMenuItem::copy(app, None) {
        Ok(item) => item,
        Err(err) => return Err(err),
    };
    let paste = match PredefinedMenuItem::paste(app, None) {
        Ok(item) => item,
        Err(err) => return Err(err),
    };
    let select_all = match PredefinedMenuItem::select_all(app, None) {
        Ok(item) => item,
        Err(err) => return Err(err),
    };
    let paste_as_text = match MenuItemBuilder::with_id(
        format!("{MENU_ACTION_PREFIX}paste-as-text"),
        "Paste as Plain Text",
    )
    .accelerator("CmdOrCtrl+Alt+Shift+V")
    .build(app)
    {
        Ok(item) => item,
        Err(err) => return Err(err),
    };
    let toggle_sidebar = match MenuItemBuilder::with_id(
        format!("{MENU_ACTION_PREFIX}sidebar.toggle"),
        "Toggle Sidebar",
    )
    .build(app)
    {
        Ok(item) => item,
        Err(err) => return Err(err),
    };
    let toggle_right_panel = match MenuItemBuilder::with_id(
        format!("{MENU_ACTION_PREFIX}rightPanel.toggle"),
        "Toggle Side Panel",
    )
    .build(app)
    {
        Ok(item) => item,
        Err(err) => return Err(err),
    };
    let reopen_closed = match MenuItemBuilder::with_id(
        format!("{MENU_ACTION_PREFIX}view.reopenClosed"),
        "Reopen Closed View",
    )
    .build(app)
    {
        Ok(item) => item,
        Err(err) => return Err(err),
    };
    let view_submenu = match SubmenuBuilder::new(app, "View")
        .item(&toggle_sidebar)
        .item(&toggle_right_panel)
        .separator()
        .item(&reopen_closed)
        .build()
    {
        Ok(submenu) => submenu,
        Err(err) => return Err(err),
    };

    // Predefined Edit items are required on macOS so WKWebView text inputs retain Cmd+C/V/X/A/Z.
    let edit_submenu = match SubmenuBuilder::new(app, "Edit")
        .item(&undo)
        .item(&redo)
        .separator()
        .item(&cut)
        .item(&copy)
        .item(&paste)
        .item(&paste_as_text)
        .item(&select_all)
        .build()
    {
        Ok(submenu) => submenu,
        Err(err) => return Err(err),
    };

    let minimize = match PredefinedMenuItem::minimize(app, None) {
        Ok(item) => item,
        Err(err) => return Err(err),
    };
    let maximize = match PredefinedMenuItem::maximize(app, None) {
        Ok(item) => item,
        Err(err) => return Err(err),
    };

    // Intentionally omit CloseWindow (Cmd+W) so closing an inner panel does not exit the app.
    let window_submenu = match SubmenuBuilder::new(app, "Window")
        .item(&minimize)
        .item(&maximize)
        .build()
    {
        Ok(submenu) => submenu,
        Err(err) => return Err(err),
    };

    MenuBuilder::new(app)
        .item(&app_submenu)
        .item(&edit_submenu)
        .item(&view_submenu)
        .item(&window_submenu)
        .build()
}

/// Name of the bundle resource directory holding the built web app; must match the target in
/// `tauri.web-ui.conf.json`.
const WEB_UI_RESOURCE_DIR: &str = "web";

/// Returns the bundled web app directory when this build ships one. Dev and plain cargo builds
/// have no bundled copy, so the daemon stays API-only there.
fn bundled_web_dir(app: &tauri::App) -> Option<PathBuf> {
    let dir = match app.path().resource_dir() {
        Ok(resources) => resources.join(WEB_UI_RESOURCE_DIR),
        Err(err) => {
            tracing::warn!(%err, "could not resolve the resource directory; web UI not served");
            return None;
        }
    };
    if kingscode_daemon::web_ui::has_index_html(&dir) {
        tracing::info!(dir = %dir.display(), "serving the bundled web UI from the daemon");
        Some(dir)
    } else {
        tracing::debug!(dir = %dir.display(), "no bundled web UI; daemon serves the API only");
        None
    }
}

fn resolve_data_dir(app: &tauri::App) -> Result<PathBuf, Box<dyn std::error::Error>> {
    if let Ok(dir) = app.path().app_data_dir() {
        return Ok(dir);
    }
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        return Ok(PathBuf::from(home).join(".kingscode"));
    }
    Err(Box::new(std::io::Error::new(
        std::io::ErrorKind::NotFound,
        "Could not resolve KingsCode app data directory",
    )))
}

// `tauri::generate_handler!` expands async commands with `?`.
#[allow(clippy::question_mark_used)]
fn base_invoke_handler() -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static
{
    tauri::generate_handler![
        get_app_info,
        resources::workspace_resources,
        resources::workspace_memory,
        resources::release_idle_resources,
        resources::set_resource_limits,
        quit_app,
        bot_companion::open_bot_companion,
        bot_companion::close_bot_companion,
        bot_pet::open_bot_pet,
        bot_pet::close_bot_pet,
        bot_pet::set_bot_stage_hit_rects,
        discord_presence::set_discord_presence,
        pocket_voice::pocket_status,
        pocket_voice::pocket_install,
        pocket_voice::pocket_cancel_install,
        pocket_voice::pocket_remove,
        pocket_voice::pocket_synthesize,
        pocket_voice::pocket_stop,
        open_external_url,
        open_remote_editor,
        set_web_links_ready,
        computer_use_indicator::take_computer_use_open_thread,
        ssh::discover_ssh_hosts,
        ssh::resolve_ssh_host,
        ssh::ensure_ssh_environment,
        ssh::get_ssh_service_status,
        ssh::install_ssh_service,
        ssh::update_ssh_environment,
        ssh::disconnect_ssh_environment,
        ssh::open_ssh_preview_forward,
        ssh::close_ssh_preview_forward,
        ssh::open_ssh_peer_route,
        ssh::resolve_ssh_password_prompt,
        pick_theme_files,
        save_text_file,
        get_drag_pasteboard_paths,
        get_daemon_bootstrap,
        list_available_editors,
        open_in_editor,
        projects_list_entries,
        vcs_list_refs,
        get_desktop_update_state,
        set_desktop_update_channel,
        notifications::show_thread_notification,
        notifications::close_thread_notification,
        native_io::start_file_drag,
        native_io::read_clipboard_text,
        preview::preview_create_tab,
        preview::preview_close_tab,
        preview::preview_set_bounds,
        preview::preview_set_visible,
        preview::preview_navigate,
        preview::preview_go_back,
        preview::preview_go_forward,
        preview::preview_reload,
        preview::preview_hard_reload,
        preview::preview_stop_loading,
        preview::preview_set_zoom,
        preview::preview_set_color_scheme,
        preview::preview_open_devtools,
        preview::preview_focus,
        preview::preview_clear_browsing_data,
        preview::preview_pick_element,
        preview::preview_cancel_pick_element,
        preview::preview_set_annotation_send_enabled,
        preview_tunnel::open_preview_tunnel_proxy,
        preview_tunnel::close_preview_tunnel_proxy,
    ]
}

/// Starts the KingsCode Tauri desktop application with an embedded Tokio daemon.
pub fn run() {
    let filter = match tracing_subscriber::EnvFilter::try_from_default_env() {
        Ok(env_filter) => env_filter,
        // The Discord crate warns on every attempt while Discord is not running.
        Err(_) => tracing_subscriber::EnvFilter::new("info,discord_rich_presence=off"),
    };
    {
        use tracing_subscriber::layer::SubscriberExt;
        use tracing_subscriber::util::SubscriberInitExt;
        // stderr for `pnpm tauri dev`; the file for apps opened from Finder, whose stderr is lost.
        let _ = tracing_subscriber::registry()
            .with(filter)
            .with(tracing_subscriber::fmt::layer())
            .with(
                tracing_subscriber::fmt::layer()
                    .with_ansi(false)
                    .with_writer(file_log::FileLogMakeWriter),
            )
            .try_init();
    }

    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("Failed to initialize Tokio runtime: {err}");
            std::process::exit(1);
        }
    };
    let runtime_handle = runtime.handle().clone();
    // Register the single unified runtime BEFORE constructing Tauri so background tasks share one reactor.
    tauri::async_runtime::set(runtime_handle.clone());

    graphics::start_detection();

    // Debug builds (`pnpm tauri dev`) get their own identifier, and with it their own data
    // directory, so in-progress migrations never touch the installed app's database.
    let mut context = tauri::generate_context!();
    let dev_seed_from = if cfg!(debug_assertions) {
        Some(dev_data::apply_dev_identity(context.config_mut()))
    } else {
        None
    };

    let base_handler = Arc::new(base_invoke_handler());
    let preview_commands = preview::PreviewCommandQueue::start();
    let setup_runtime = runtime_handle.clone();
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // On Windows and Linux, OS-level `kingscode://` launches invoke a secondary instance
            // whose argv carries the deep link URL.
            for arg in args.iter().skip(1) {
                deliver_web_link(app, arg);
            }
            if let Some(win) = app.get_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .skip_initial_state(preview::MAIN_WEBVIEW_LABEL)
                .with_denylist(&[
                    bot_companion::BOT_COMPANION_LABEL,
                    bot_pet::BOT_PET_LABEL,
                    computer_use_cursor::WINDOW_LABEL,
                    computer_use_indicator::WINDOW_LABEL,
                ])
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(move |invoke| {
            // Defense in depth alongside webview-scoped capabilities: preview child webviews
            // may never invoke any KingsCode command, even in debug builds. The desktop stage may
            // report where it can be clicked, and nothing else.
            let from_stage = invoke.message.webview().label() == bot_pet::BOT_PET_LABEL
                && invoke.message.command() == "set_bot_stage_hit_rects";
            if invoke.message.webview().label() != preview::MAIN_WEBVIEW_LABEL && !from_stage {
                invoke
                    .resolver
                    .reject("IPC commands are restricted to the main webview");
                return true;
            }
            match invoke.message.command() {
                "check_desktop_update" => {
                    let app = invoke.message.webview().app_handle().clone();
                    invoke.resolver.respond_async_serialized(async move {
                        let result = check_desktop_update(app).await;
                        match tauri::ipc::IpcResponse::body(result) {
                            Ok(body) => Ok(body),
                            Err(err) => Err(tauri::ipc::InvokeError::from_error(err)),
                        }
                    });
                    true
                }
                "download_and_install_desktop_update" => {
                    let app = invoke.message.webview().app_handle().clone();
                    let input = match invoke.message.payload() {
                        tauri::ipc::InvokeBody::Json(value) => {
                            match serde_json::from_value::<DownloadAndInstallInput>(value.clone()) {
                                Ok(parsed) => parsed,
                                Err(_) => DownloadAndInstallInput::default(),
                            }
                        }
                        tauri::ipc::InvokeBody::Raw(_) => DownloadAndInstallInput::default(),
                    };
                    invoke.resolver.respond_async_serialized(async move {
                        let result = download_and_install_desktop_update(
                            app,
                            input.expected_version,
                            input.restart,
                        )
                        .await;
                        match tauri::ipc::IpcResponse::body(result) {
                            Ok(body) => Ok(body),
                            Err(err) => Err(tauri::ipc::InvokeError::from_error(err)),
                        }
                    });
                    true
                }
                command if preview::runs_after_request(command) => {
                    let app = invoke.message.webview().app_handle().clone();
                    let handler = Arc::clone(&base_handler);
                    let resolver = invoke.resolver.clone();
                    let queued = preview_commands.push(move || {
                        let run = move || {
                            let resolver = invoke.resolver.clone();
                            if !handler(invoke) {
                                resolver.reject("Unknown preview command");
                            }
                        };
                        if let Err(err) = app.run_on_main_thread(run) {
                            tracing::warn!(error = %err, "failed to run a preview command");
                        }
                    });
                    if !queued {
                        resolver
                            .reject("Previews are unavailable. Restart KingsCode to try again.");
                    }
                    true
                }
                _ => base_handler(invoke),
            }
        })
        .setup(move |app| {
            let data_dir = match resolve_data_dir(app) {
                Ok(dir) => dir,
                Err(err) => return Err(err),
            };
            app.manage(pocket_voice::PocketVoice::new(
                data_dir.join("voices/pocket-en"),
            ));
            file_log::init(&data_dir.join("logs"));
            tracing::info!(version = env!("CARGO_PKG_VERSION"), "KingsCode starting");
            if let Some(release_identifier) = dev_seed_from.as_deref() {
                dev_data::seed_from_release(&setup_runtime, &data_dir, release_identifier);
            }
            let data_dir_fallback = data_dir.clone();
            runtime_watchdog::spawn(setup_runtime.clone(), data_dir.clone());

            // Zero-race bootstrap: bind loopback synchronously BEFORE creating the WebView window.
            let std_listener = match std::net::TcpListener::bind("127.0.0.1:0") {
                Ok(listener) => listener,
                Err(err) => return Err(Box::new(err)),
            };
            if let Err(err) = std_listener.set_nonblocking(true) {
                return Err(Box::new(err));
            }

            let app_nap = Arc::new(app_nap::AppNapGuard::new());
            let app_nap_hook = Arc::clone(&app_nap);
            let mut daemon_config = DaemonConfig::new(data_dir, env!("CARGO_PKG_VERSION"));
            daemon_config.active_turns_hook = Some(Arc::new(move |active_turns| {
                app_nap_hook.set_active_turns(active_turns);
            }));
            // This binary doubles as the MCP stdio bridge (see `main.rs`) for ACP agents
            // without HTTP MCP support.
            daemon_config.mcp_stdio_bridge =
                kingscode_daemon::mcp_stdio_bridge::StdioBridgeCommand::current_exe();
            // Release bundles ship the built web app as a resource so the daemon can serve it to
            // browsers on this machine and, once network access is enabled, other devices.
            daemon_config.web_dir = bundled_web_dir(app);
            // Screen and input permissions belong to this app process, so only this daemon may
            // offer agents computer use.
            daemon_config.runs_in_desktop_app = true;

            // The daemon starts while the window and its boot splash load, instead of before them;
            // commands that need it (including `get_daemon_bootstrap`) wait on `daemon_rx`.
            let setup_started = std::time::Instant::now();
            let (daemon_tx, daemon_rx) = tokio::sync::watch::channel(None);
            let indicator_daemon_rx = daemon_rx.clone();
            let indicator_app = app.handle().clone();
            let startup_app = app.handle().clone();
            setup_runtime.spawn(async move {
                let started = match tokio::net::TcpListener::from_std(std_listener) {
                    Ok(listener) => match DaemonHandle::start(listener, daemon_config).await {
                        Ok(handle) => Ok(handle),
                        Err(err) => Err(err.to_string()),
                    },
                    Err(err) => Err(format!("Convert loopback listener: {err}")),
                };
                match started {
                    Ok(handle) => {
                        tracing::info!(
                            elapsed_ms = setup_started.elapsed().as_millis(),
                            "KingsCode embedded daemon ready"
                        );
                        let _ = daemon_tx.send(Some(handle));
                    }
                    Err(err) => {
                        // Startup failing used to abort app setup; exit the same way now that the
                        // window is already open. Dropping `daemon_tx` fails waiting commands.
                        tracing::error!(error = %err, "Failed to start KingsCode embedded daemon");
                        eprintln!("Failed to start KingsCode embedded daemon: {err}");
                        drop(daemon_tx);
                        if let Some(state) = startup_app.try_state::<DesktopDaemonState>() {
                            state.shutdown_done.store(true, Ordering::SeqCst);
                        }
                        startup_app.exit(1);
                    }
                }
            });

            app.manage(DesktopDaemonState {
                daemon: daemon_rx,
                app_nap,
                runtime_handle: setup_runtime.clone(),
                shutdown_started: AtomicBool::new(false),
                shutdown_done: AtomicBool::new(false),
            });
            let (main_focused_tx, main_focused_rx) = tokio::sync::watch::channel(true);
            setup_runtime.spawn(async move {
                match wait_for_daemon(indicator_daemon_rx).await {
                    Ok(daemon) => {
                        let cursor_app = indicator_app.clone();
                        let cursor_daemon = Arc::clone(&daemon);
                        tauri::async_runtime::spawn(async move {
                            computer_use_cursor::start(cursor_app, cursor_daemon).await;
                        });
                        computer_use_indicator::start(indicator_app, daemon, main_focused_rx).await;
                    }
                    Err(err) => {
                        tracing::warn!(error = %err, "computer use indicator could not start")
                    }
                }
            });

            let updater_configured = is_updater_configured(app.handle());
            if updater_configured {
                if let Err(err) = app
                    .handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())
                {
                    return Err(Box::new(err));
                }
                tracing::info!("KingsCode desktop updater plugin enabled");
            } else {
                tracing::info!(
                    "KingsCode desktop updater disabled (no plugins.updater.pubkey configured)"
                );
            }
            let update_config_dir = match app.path().app_config_dir() {
                Ok(dir) => dir,
                Err(_) => data_dir_fallback.clone(),
            };
            let channel_settings =
                update_channel::load_settings(&update_config_dir, env!("CARGO_PKG_VERSION"));
            let mut initial_state = initial_update_state(updater_configured);
            initial_state.channel = channel_settings.channel.as_str();
            app.manage(DesktopUpdaterState {
                configured: updater_configured,
                config_dir: update_config_dir,
                settings: parking_lot::Mutex::new(channel_settings),
                state: parking_lot::Mutex::new(initial_state),
                pending_update: parking_lot::Mutex::new(None),
                check_gate: parking_lot::Mutex::new(UpdateCheckGate::new(
                    std::time::SystemTime::now(),
                )),
                operation_lock: tokio::sync::Mutex::new(()),
            });
            if updater_configured {
                spawn_launch_update_check(app.handle().clone());
            }

            app.manage(preview::PreviewManager::default());
            app.manage(resources::ResourceSampler::default());
            app.manage(preview_tunnel::PreviewTunnelProxies::default());
            app.manage(ssh::SshState::new(app.handle()));
            app.manage(WebLinkQueue::default());
            app.manage(computer_use_indicator::PendingOpenThread::default());
            app.manage(discord_presence::DiscordPresence::default());
            for arg in std::env::args_os().skip(1) {
                if let Some(url) = arg.to_str() {
                    deliver_web_link(app.handle(), url);
                }
            }
            notifications::install(app.handle());

            #[cfg(target_os = "macos")]
            {
                let menu = match build_macos_menu(app.handle()) {
                    Ok(menu) => menu,
                    Err(err) => return Err(Box::new(err)),
                };
                if let Err(err) = app.set_menu(menu) {
                    return Err(Box::new(err));
                }
                app.manage(QuitPresses::default());
                app.on_menu_event(|app, event| {
                    let id = event.id().as_ref();
                    if id == QUIT_MENU_ID {
                        let hung = app
                            .try_state::<QuitPresses>()
                            .is_some_and(|presses| presses.record(std::time::Instant::now()));
                        if hung
                            || app
                                .emit_to(
                                    tauri::EventTarget::webview(preview::MAIN_WEBVIEW_LABEL),
                                    QUIT_REQUESTED_EVENT,
                                    (),
                                )
                                .is_err()
                        {
                            app.exit(0);
                        }
                    } else if let Some(action) = id.strip_prefix(MENU_ACTION_PREFIX) {
                        let _ = app.emit_to(
                            tauri::EventTarget::webview(preview::MAIN_WEBVIEW_LABEL),
                            MENU_ACTION_EVENT,
                            action,
                        );
                    }
                });
            }

            let window_builder = WebviewWindowBuilder::new(
                app,
                preview::MAIN_WEBVIEW_LABEL,
                WebviewUrl::App(PathBuf::from("index.html")),
            )
            .title(if cfg!(debug_assertions) {
                dev_data::window_title()
            } else {
                "KingsCode"
            })
            .visible(false)
            .prevent_overflow()
            .inner_size(DEFAULT_MAIN_INNER_SIZE.0, DEFAULT_MAIN_INNER_SIZE.1)
            .min_inner_size(MIN_MAIN_INNER_SIZE.0, MIN_MAIN_INNER_SIZE.1)
            .on_navigation(|url| {
                #[cfg(target_os = "linux")]
                if downloads::may_be_download(url) {
                    return true;
                }
                navigation::is_allowed_navigation_url(url, cfg!(debug_assertions))
            })
            .on_new_window(|_url, _features| NewWindowResponse::Deny)
            // Tauri's native drag-drop handler swallows HTML5 drag events on every platform.
            // KingsCode relies on them (composer mentions, theme drops, sidebar folder drops);
            // absolute file paths come from `get_drag_pasteboard_paths` instead.
            .disable_drag_drop_handler();

            #[cfg(target_os = "macos")]
            let window_builder = window_builder
                .title_bar_style(TitleBarStyle::Overlay)
                .hidden_title(true);

            #[cfg(target_os = "linux")]
            let window_builder = downloads::save_from_page(window_builder);

            #[cfg(target_os = "windows")]
            let window_builder = window_builder.additional_browser_args(WINDOWS_WEBVIEW_ARGS);

            let window_builder = graphics::describe_to_page(window_builder);

            let window = match window_builder.build() {
                Ok(window) => window,
                Err(err) => return Err(Box::new(err)),
            };

            #[cfg(target_os = "linux")]
            downloads::refuse_blob_pages(&window);

            let _ = tauri_plugin_window_state::WindowExt::restore_state(
                &window,
                tauri_plugin_window_state::StateFlags::all()
                    - tauri_plugin_window_state::StateFlags::VISIBLE,
            );
            window_bounds::clamp_main_window_to_monitor(&window, MIN_MAIN_INNER_SIZE);
            window_bounds::sync_webview_bounds(&window);

            let window_for_events = window.clone();
            window.on_window_event(move |event| match event {
                tauri::WindowEvent::Destroyed => {
                    let app = window_for_events.app_handle();
                    for label in [bot_companion::BOT_COMPANION_LABEL, bot_pet::BOT_PET_LABEL] {
                        if let Some(display) = app.get_webview_window(label) {
                            let _ = display.close();
                        }
                    }
                }
                tauri::WindowEvent::Resized(size) => {
                    #[cfg(not(target_os = "macos"))]
                    if size.width > 0 && size.height > 0 {
                        window_bounds::sync_webview_bounds(&window_for_events);
                    }
                    if (size.width == 0 && size.height == 0)
                        || matches!(window_for_events.is_minimized(), Ok(true))
                    {
                        let app = window_for_events.app_handle().clone();
                        bot_pet::keep_pet_on_top(&app);
                        // Windows DWM minimize animation can lower topmost windows after the initial event.
                        tauri::async_runtime::spawn(async move {
                            for delay_ms in [150, 300] {
                                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                                bot_pet::keep_pet_on_top(&app);
                            }
                        });
                    }
                }
                tauri::WindowEvent::Focused(focused) => {
                    let _ = main_focused_tx.send(*focused);
                    if *focused {
                        maybe_trigger_quiet_update_check(window_for_events.app_handle().clone());
                    } else {
                        bot_pet::keep_pet_on_top(window_for_events.app_handle());
                    }
                }
                tauri::WindowEvent::ScaleFactorChanged { .. } => {
                    window_bounds::sync_webview_bounds(&window_for_events);
                }
                _ => {}
            });

            let _ = window.show();
            let _ = window.set_focus();
            window_bounds::sync_webview_bounds(&window);

            Ok(())
        });

    let app = match builder.build(context) {
        Ok(app) => app,
        Err(err) => {
            eprintln!("Failed to build KingsCode desktop shell: {err}");
            std::process::exit(1);
        }
    };

    app.run(move |app_handle, event| match event {
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
        RunEvent::Opened { urls } => {
            for url in urls {
                deliver_web_link(app_handle, url.as_str());
            }
        }
        RunEvent::ExitRequested { api, .. } => {
            bot_companion::save_before_exit(app_handle);
            if let Some(state) = app_handle.try_state::<DesktopDaemonState>() {
                if state.shutdown_done.load(Ordering::SeqCst) {
                    return;
                }
                api.prevent_exit();

                if !state.shutdown_started.swap(true, Ordering::SeqCst) {
                    preview::close_all_preview_tabs(app_handle);
                    let daemon_rx = state.daemon.clone();
                    let app_nap = Arc::clone(&state.app_nap);
                    let handle_clone = app_handle.clone();
                    state.runtime_handle.spawn(async move {
                        // A quit during startup waits for the daemon so it still shuts down cleanly
                        // (releasing its lock and checkpointing SQLite), within the same 5s budget.
                        let shutdown_daemon = async move {
                            if let Ok(daemon) = wait_for_daemon(daemon_rx).await {
                                daemon.shutdown().await;
                            }
                        };
                        let _ = tokio::join!(
                            tokio::time::timeout(Duration::from_secs(5), shutdown_daemon),
                            ssh::shutdown(&handle_clone),
                            preview_tunnel::shutdown(&handle_clone),
                        );
                        app_nap.set_active_turns(0);
                        if let Some(desktop_state) = handle_clone.try_state::<DesktopDaemonState>()
                        {
                            desktop_state.shutdown_done.store(true, Ordering::SeqCst);
                        }
                        handle_clone.exit(0);
                    });
                }
            }
        }
        _ => {}
    });

    drop(runtime);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn quit_presses_fall_back_after_unanswered_presses() {
        let presses = QuitPresses::default();
        let start = std::time::Instant::now();
        assert!(!presses.record(start));
        assert!(!presses.record(start + Duration::from_millis(500)));
        assert!(presses.record(start + Duration::from_millis(900)));
        let later = start + Duration::from_secs(10);
        assert!(!presses.record(later));
    }

    #[test]
    fn initial_update_state_reflects_configuration() {
        let disabled = initial_update_state(false);
        assert!(!disabled.enabled);
        assert_eq!(disabled.status, "disabled");
        assert_eq!(disabled.channel, "stable");
        assert_eq!(disabled.current_version, env!("CARGO_PKG_VERSION"));
        assert_eq!(disabled.host_arch, current_runtime_arch());
        assert_eq!(disabled.app_arch, current_runtime_arch());

        let enabled = initial_update_state(true);
        assert!(enabled.enabled);
        assert_eq!(enabled.status, "idle");
    }

    #[test]
    fn format_unix_seconds_iso8601_formats_utc_dates() {
        assert_eq!(format_unix_seconds_iso8601(0), "1970-01-01T00:00:00Z");
        assert_eq!(
            format_unix_seconds_iso8601(1_735_689_600),
            "2025-01-01T00:00:00Z"
        );
    }

    #[test]
    fn build_release_notes_splits_and_cleans_bullets() {
        let notes = build_release_notes(
            "0.2.0",
            Some("- First fix\n\n* Second feature\n"),
            Some("2026-01-01T00:00:00Z".to_string()),
        );
        assert_eq!(
            notes,
            vec![DesktopUpdateReleaseNote {
                version: "0.2.0".to_string(),
                items: vec!["First fix".to_string(), "Second feature".to_string()],
                total_items: 2,
                released_at: Some("2026-01-01T00:00:00Z".to_string()),
            }]
        );
        assert!(build_release_notes("0.2.0", None, None).is_empty());
    }

    #[test]
    fn build_release_notes_keeps_only_highlights_before_the_full_changelog() {
        let body = "## Highlights\n\n- **Faster startup.** Opens in half the time.\n\n<details>\n<summary>Full changelog</summary>\n\n* fix: something by @someone\n</details>\n";
        let notes = build_release_notes("0.2.0", Some(body), None);
        assert_eq!(
            notes,
            vec![DesktopUpdateReleaseNote {
                version: "0.2.0".to_string(),
                items: vec!["**Faster startup.** Opens in half the time.".to_string()],
                total_items: 1,
                released_at: None,
            }]
        );
    }

    #[test]
    fn update_check_gate_respects_launch_delay_in_flight_and_cooldown() {
        let start = std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let mut gate = UpdateCheckGate::new(start);

        // Focus during the initial launch delay must not preempt the launch check.
        assert!(!gate.is_claimed());
        assert!(!gate.try_claim_auto(start + Duration::from_secs(5)));
        assert!(gate.try_claim_auto(start + LAUNCH_UPDATE_CHECK_DELAY));
        assert!(gate.is_claimed());
        // Concurrent focus events while in flight are ignored.
        assert!(!gate.try_claim_auto(start + LAUNCH_UPDATE_CHECK_DELAY + Duration::from_secs(1)));

        // Releasing without completing a check allows a later focus to retry immediately.
        gate.release_without_check();
        assert!(!gate.is_claimed());
        assert!(gate.try_claim_auto(start + LAUNCH_UPDATE_CHECK_DELAY + Duration::from_secs(2)));

        // Completing a check enforces the cooldown window.
        let checked_at = start + Duration::from_secs(30);
        gate.record_outcome(checked_at, FOCUS_UPDATE_CHECK_COOLDOWN);
        assert!(!gate.is_claimed());
        assert!(!gate.try_claim_auto(checked_at + Duration::from_secs(60)));
        assert!(
            !gate.try_claim_auto(checked_at + FOCUS_UPDATE_CHECK_COOLDOWN - Duration::from_secs(1))
        );
        assert!(gate.try_claim_auto(checked_at + FOCUS_UPDATE_CHECK_COOLDOWN));

        // Transient failure uses the shorter retry cooldown.
        let failed_at = checked_at + FOCUS_UPDATE_CHECK_COOLDOWN + Duration::from_secs(10);
        gate.record_outcome(failed_at, FOCUS_UPDATE_RETRY_COOLDOWN);
        assert!(!gate.try_claim_auto(failed_at + Duration::from_secs(10 * 60)));
        assert!(gate.try_claim_auto(failed_at + FOCUS_UPDATE_RETRY_COOLDOWN));

        // Large backwards wall-clock jumps recover instead of stalling forever.
        let future = failed_at + FOCUS_UPDATE_RETRY_COOLDOWN;
        gate.record_outcome(future, FOCUS_UPDATE_CHECK_COOLDOWN);
        let rolled_back = future - MAX_UPDATE_CHECK_CLOCK_SKEW - Duration::from_secs(60);
        assert!(gate.try_claim_auto(rolled_back));
    }

    #[test]
    fn web_link_queue_filters_non_kingscode_urls_and_flushes_on_ready() {
        let queue = WebLinkQueue::default();
        assert_eq!(
            queue.enqueue_or_take_ready("https://example.com/pair"),
            None
        );
        assert_eq!(
            queue.enqueue_or_take_ready("kingscode://pair?pairingUrl=https%3A%2F%2Fbox.ts.net"),
            None
        );
        let flushed = queue.set_ready(true);
        assert_eq!(
            flushed,
            vec!["kingscode://pair?pairingUrl=https%3A%2F%2Fbox.ts.net".to_string()]
        );
        assert_eq!(
            queue.enqueue_or_take_ready("kingscode://pair?pairingUrl=https%3A%2F%2Fbox2.ts.net"),
            Some("kingscode://pair?pairingUrl=https%3A%2F%2Fbox2.ts.net".to_string())
        );
    }
}
