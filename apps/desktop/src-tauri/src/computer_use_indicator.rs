//! Show the Stop control before the daemon may capture a window or send input.

use std::str::FromStr;
use std::sync::Arc;

use kingscode_daemon::{DaemonHandle, DaemonState};
use kingscode_protocol::ComputerUseActivity;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

pub(crate) const WINDOW_LABEL: &str = "computer-use-stop";
const DEFAULT_SHORTCUT: &str = if cfg!(target_os = "macos") {
    "CTRL+ALT+CMD+Period"
} else {
    "CTRL+ALT+SHIFT+Period"
};

/// Reserve the shortcut only while the agent is using the computer.
pub(crate) async fn start(app: tauri::AppHandle, daemon: Arc<DaemonHandle>) {
    let state = daemon.state();
    let mut activity = state.computer_use.subscribe_activity();
    let mut registered = None;
    while activity.changed().await.is_ok() {
        let current = activity.borrow_and_update().clone();
        if let Some(shortcut) = registered.take()
            && let Err(err) = app.global_shortcut().unregister(shortcut)
        {
            tracing::warn!(error = %err, "could not release computer use shortcut");
        }
        if let Some(window) = app.get_webview_window(WINDOW_LABEL)
            && let Err(err) = window.destroy()
        {
            tracing::warn!(error = %err, "could not dismiss computer use indicator");
        }
        if let Some(current) = current {
            let settings = state.background.ui_settings(&state.store).await;
            let shortcut = settings
                .value(kingscode_daemon::computer_use::STOP_SHORTCUT_KEY)
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty());
            registered = register_shortcut(&app, state, shortcut);
            if let Err(err) = show_bar(&app, state, &current, registered.is_some()) {
                tracing::error!(error = %err, "could not show computer use Stop bar");
            }
        }
    }
}

fn stop(state: &Arc<DaemonState>) {
    let state = Arc::clone(state);
    tauri::async_runtime::spawn(async move {
        kingscode_daemon::computer_use::stop(&state).await;
    });
}

fn register_shortcut(
    app: &tauri::AppHandle,
    state: &Arc<DaemonState>,
    configured: Option<&str>,
) -> Option<Shortcut> {
    let shortcut = match Shortcut::from_str(configured.map_or(DEFAULT_SHORTCUT, |value| value)) {
        Ok(shortcut) => shortcut,
        Err(err) => {
            tracing::warn!(error = %err, "invalid computer use shortcut");
            return None;
        }
    };
    let state = Arc::clone(state);
    match app
        .global_shortcut()
        .on_shortcut(shortcut, move |_, _, event| {
            if event.state == ShortcutState::Pressed {
                stop(&state);
            }
        }) {
        Ok(()) => Some(shortcut),
        Err(err) => {
            tracing::warn!(error = %err, "could not register computer use shortcut");
            None
        }
    }
}

fn show_bar(
    app: &tauri::AppHandle,
    state: &Arc<DaemonState>,
    activity: &ComputerUseActivity,
    has_shortcut: bool,
) -> tauri::Result<()> {
    let state = Arc::clone(state);
    let activity = activity.clone();
    let warning = if has_shortcut {
        ""
    } else {
        "Shortcut unavailable · "
    };
    let label = format!(
        "{warning}{} is using {}",
        activity.agent_name, activity.app_name
    );
    let script = format!(
        r#"
        window.addEventListener("DOMContentLoaded", () => {{
            const label = document.getElementById("activity");
            label.textContent = label.title = {};
            if (document.querySelector("a")) location.href = "https://kingscode-ready.invalid/";
        }}, {{once:true}});
    "#,
        serde_json::Value::String(label)
    );
    let builder = WebviewWindowBuilder::new(
        app,
        WINDOW_LABEL,
        WebviewUrl::App("computer-use.html".into()),
    )
    .title("KingsCode computer use")
    .inner_size(450.0, 56.0)
    .focused(false)
    .resizable(false)
    .minimizable(false)
    .closable(false)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .initialization_script(script)
    .on_navigation(move |url| {
        match url.host_str() {
            Some("kingscode-stop.invalid") => stop(&state),
            Some("kingscode-ready.invalid")
                if state.computer_use.activity().as_ref() == Some(&activity) =>
            {
                state.computer_use.set_indicator_ready(true);
            }
            _ => {
                return url.path() == "/computer-use.html"
                    && super::navigation::is_allowed_navigation_url(url, cfg!(debug_assertions));
            }
        }
        false
    });
    builder.build().map(|_| ())
}
