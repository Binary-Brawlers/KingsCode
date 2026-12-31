//! Show the Stop control before the daemon may capture a window or send input, and bring
//! KingsCode back to the front (with a clickable fallback prompt where the OS blocks focus
//! stealing, such as Wayland) when a computer-use turn needs user attention or finishes.

use std::str::FromStr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use kingscode_daemon::computer_use::{ComputerUseAttention, ComputerUseAttentionKind};
use kingscode_daemon::{DaemonHandle, DaemonState};
use kingscode_protocol::ComputerUseActivity;
use serde::Serialize;
use tauri::{Emitter, Manager, UserAttentionType, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

pub(crate) const WINDOW_LABEL: &str = "computer-use-stop";
/// Tells the main webview to take the computer-use thread that needs attention and open it.
pub(crate) const OPEN_THREAD_EVENT: &str = "kingscode://computer-use-open-thread";
/// How long to wait for the previous Stop bar to close before showing the next.
const DISMISS_TIMEOUT: Duration = Duration::from_secs(2);
/// Grace period after requesting focus before assuming the OS blocked focus stealing (e.g.
/// Wayland) and falling back to taskbar attention + clickable handoff prompt.
const FOCUS_VERIFY_TIMEOUT: Duration = Duration::from_millis(300);
const DEFAULT_SHORTCUT: &str = if cfg!(target_os = "macos") {
    "CTRL+ALT+CMD+Period"
} else {
    "CTRL+ALT+SHIFT+Period"
};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenThreadPayload {
    thread_id: String,
    environment_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BarPresentation {
    mode: &'static str,
    primary: String,
    secondary: String,
    action_label: &'static str,
    action_href: &'static str,
}

/// The thread the main webview still has to open. An event sent while that webview reloads is
/// lost, so the thread waits here until the webview takes it.
#[derive(Default)]
pub(crate) struct PendingOpenThread(parking_lot::Mutex<Option<OpenThreadPayload>>);

/// Hands the main webview the thread to open, once.
#[tauri::command]
pub(crate) fn take_computer_use_open_thread(
    webview: tauri::Webview,
    pending: tauri::State<'_, PendingOpenThread>,
) -> Option<OpenThreadPayload> {
    if webview.label() != crate::preview::MAIN_WEBVIEW_LABEL {
        return None;
    }
    pending.0.lock().take()
}

/// Reserve the shortcut and passive double-Escape monitor only while the agent is using the
/// computer. Keeps a single Stop bar WebView alive and hides/reuses it across calls so switching
/// apps, updating the live step label, or switching to the focus-fallback handoff prompt does not
/// pay a full WKWebView teardown/rebuild.
pub(crate) async fn start(
    app: tauri::AppHandle,
    daemon: Arc<DaemonHandle>,
    mut main_focused: tokio::sync::watch::Receiver<bool>,
) {
    let state = daemon.state();
    let mut activity = state.computer_use.subscribe_activity();
    let mut step_label = state.computer_use.subscribe_step_label();
    let mut attention = state.computer_use.subscribe_attention();
    let mut registered = None;
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    let mut double_esc: Option<kingscode_computer::DoubleEscGuard> = None;
    let mut active_activity: Option<ComputerUseActivity> = None;
    let mut pending_attention: Option<ComputerUseAttention> = None;
    let mut focus_verify_deadline: Option<tokio::time::Instant> = None;
    let mut showing_attention_bar = false;
    let page_loaded = Arc::new(AtomicBool::new(false));

    loop {
        tokio::select! {
            changed = activity.changed() => {
                if changed.is_err() {
                    break;
                }
                let current = activity.borrow_and_update().clone();
                if let Some(shortcut) = registered.take()
                    && let Err(err) = app.global_shortcut().unregister(shortcut)
                {
                    tracing::warn!(error = %err, "could not release computer use shortcut");
                }
                active_activity = current.clone();
                match current {
                    Some(current) => {
                        pending_attention = None;
                        focus_verify_deadline = None;
                        showing_attention_bar = false;
                        clear_main_window_attention(&app);
                        let settings = state.background.ui_settings(&state.store).await;
                        let shortcut = settings
                            .value(kingscode_daemon::computer_use::STOP_SHORTCUT_KEY)
                            .and_then(serde_json::Value::as_str)
                            .map(str::trim)
                            .filter(|value| !value.is_empty());
                        registered = register_shortcut(&app, state, shortcut);
                        #[cfg(any(target_os = "macos", target_os = "windows"))]
                        if double_esc.is_none() {
                            let stop_state = Arc::clone(state);
                            if let Ok(guard) = tauri::async_runtime::spawn_blocking(move || {
                                kingscode_computer::start_double_esc_monitor(Arc::new(move || {
                                    stop(&stop_state);
                                }))
                            })
                            .await
                            {
                                double_esc = guard;
                            }
                        }
                        let current_step = step_label.borrow().clone();
                        let presentation = stop_presentation(
                            &current,
                            registered.is_some(),
                            current_step.as_deref(),
                        );
                        let reused = page_loaded.load(Ordering::SeqCst)
                            && reuse_bar(&app, &presentation);
                        if reused {
                            if state.computer_use.activity().as_ref() == Some(&current) {
                                state.computer_use.set_indicator_ready(true);
                            }
                        } else {
                            dismiss_bar(&app).await;
                            page_loaded.store(false, Ordering::SeqCst);
                            if let Err(err) = show_bar(
                                &app,
                                state,
                                &presentation,
                                Some(current),
                                Arc::clone(&page_loaded),
                            ) {
                                tracing::error!(error = %err, "could not show computer use Stop bar");
                            }
                        }
                    }
                    None => {
                        #[cfg(any(target_os = "macos", target_os = "windows"))]
                        if let Some(guard) = double_esc.take() {
                            tauri::async_runtime::spawn_blocking(move || drop(guard));
                        }
                        if !showing_attention_bar {
                            hide_or_dismiss_bar(&app, &page_loaded).await;
                        }
                    }
                }
            }
            changed = step_label.changed() => {
                if changed.is_err() {
                    break;
                }
                let current_step = step_label.borrow_and_update().clone();
                if active_activity.is_some()
                    && !showing_attention_bar
                    && page_loaded.load(Ordering::SeqCst)
                {
                    update_step_text(&app, current_step.as_deref());
                }
            }
            changed = attention.changed() => {
                if changed.is_err() {
                    break;
                }
                let current = attention.borrow_and_update().clone();
                match current {
                    Some(attn) => {
                        emit_open_thread(&app, &state.environment_id, &attn.thread_id);
                        if is_main_window_focused(&app) {
                            clear_main_window_attention(&app);
                            pending_attention = None;
                            focus_verify_deadline = None;
                            state.computer_use.clear_attention(attn.seq);
                            if showing_attention_bar {
                                showing_attention_bar = false;
                                if active_activity.is_none() {
                                    hide_or_dismiss_bar(&app, &page_loaded).await;
                                }
                            }
                            continue;
                        }
                        pending_attention = Some(attn.clone());
                        bring_main_window_to_front(&app).await;
                        if is_main_window_focused(&app) {
                            clear_main_window_attention(&app);
                            pending_attention = None;
                            focus_verify_deadline = None;
                            state.computer_use.clear_attention(attn.seq);
                            if showing_attention_bar {
                                showing_attention_bar = false;
                                if active_activity.is_none() {
                                    hide_or_dismiss_bar(&app, &page_loaded).await;
                                }
                            }
                        } else if showing_attention_bar && active_activity.is_none() {
                            request_main_window_attention(&app);
                            present_attention_bar(&app, state, &attn, &page_loaded).await;
                        } else {
                            focus_verify_deadline =
                                Some(tokio::time::Instant::now() + FOCUS_VERIFY_TIMEOUT);
                        }
                    }
                    None => {
                        pending_attention = None;
                        focus_verify_deadline = None;
                        clear_main_window_attention(&app);
                        if showing_attention_bar {
                            showing_attention_bar = false;
                            if active_activity.is_none() {
                                hide_or_dismiss_bar(&app, &page_loaded).await;
                            }
                        }
                    }
                }
            }
            changed = main_focused.changed() => {
                if changed.is_err() {
                    break;
                }
                if *main_focused.borrow_and_update() {
                    clear_main_window_attention(&app);
                    focus_verify_deadline = None;
                    if let Some(attn) = pending_attention.take() {
                        state.computer_use.clear_attention(attn.seq);
                    }
                    if showing_attention_bar {
                        showing_attention_bar = false;
                        if active_activity.is_none() {
                            hide_or_dismiss_bar(&app, &page_loaded).await;
                        }
                    }
                }
            }
            _ = async {
                if let Some(deadline) = focus_verify_deadline {
                    tokio::time::sleep_until(deadline).await;
                }
            }, if focus_verify_deadline.is_some() => {
                focus_verify_deadline = None;
                let Some(attn) = pending_attention.clone() else {
                    continue;
                };
                if is_main_window_focused(&app) {
                    clear_main_window_attention(&app);
                    pending_attention = None;
                    state.computer_use.clear_attention(attn.seq);
                } else if active_activity.is_none() {
                    request_main_window_attention(&app);
                    present_attention_bar(&app, state, &attn, &page_loaded).await;
                    showing_attention_bar = true;
                }
            }
        }
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    if let Some(guard) = double_esc.take() {
        let _ = tauri::async_runtime::spawn_blocking(move || drop(guard)).await;
    }
}

fn bar_label(activity: &ComputerUseActivity, has_shortcut: bool) -> String {
    let warning = if has_shortcut {
        ""
    } else {
        "Shortcut unavailable · "
    };
    format!(
        "{warning}{} is using {}",
        activity.agent_name, activity.app_name
    )
}

fn clean_agent_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let normalized = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if normalized.is_empty() {
        "The agent".to_string()
    } else {
        normalized
    }
}

fn stop_presentation(
    activity: &ComputerUseActivity,
    has_shortcut: bool,
    step: Option<&str>,
) -> BarPresentation {
    BarPresentation {
        mode: "stop",
        primary: bar_label(activity, has_shortcut),
        secondary: match step {
            Some(step) => step.to_string(),
            None => String::new(),
        },
        action_label: "Stop",
        action_href: "https://kingscode-stop.invalid/",
    }
}

fn attention_presentation(attention: &ComputerUseAttention) -> BarPresentation {
    let agent = clean_agent_name(&attention.agent_name);
    let (primary, secondary) = match attention.kind {
        ComputerUseAttentionKind::InputNeeded => {
            (format!("{agent} has a question"), "Open KingsCode to reply")
        }
        ComputerUseAttentionKind::ApprovalNeeded => (
            format!("{agent} needs approval"),
            "Open KingsCode to review",
        ),
        ComputerUseAttentionKind::TurnCompleted => {
            (format!("{agent} finished"), "Open KingsCode to view")
        }
        ComputerUseAttentionKind::TurnFailed => {
            (format!("{agent} failed"), "Open KingsCode to view error")
        }
    };
    BarPresentation {
        mode: "attention",
        primary,
        secondary: secondary.to_string(),
        action_label: "Open KingsCode",
        action_href: "https://kingscode-open.invalid/",
    }
}

fn apply_presentation_script(presentation: &BarPresentation) -> String {
    format!(
        r#"(() => {{
            if (document.body) document.body.dataset.mode = {};
            const el = document.getElementById("activity");
            if (el) el.textContent = el.title = {};
            const step = document.getElementById("step");
            if (step) step.textContent = step.title = {};
            const action = document.querySelector("a");
            if (action) {{
                action.textContent = {};
                action.setAttribute("href", {});
            }}
        }})()"#,
        serde_json::Value::String(presentation.mode.to_string()),
        serde_json::Value::String(presentation.primary.clone()),
        serde_json::Value::String(presentation.secondary.clone()),
        serde_json::Value::String(presentation.action_label.to_string()),
        serde_json::Value::String(presentation.action_href.to_string()),
    )
}

fn emit_open_thread(app: &tauri::AppHandle, environment_id: &str, thread_id: &str) {
    let Some(pending) = app.try_state::<PendingOpenThread>() else {
        return;
    };
    *pending.0.lock() = Some(OpenThreadPayload {
        thread_id: thread_id.to_string(),
        environment_id: environment_id.to_string(),
    });
    let _ = app.emit_to(
        tauri::EventTarget::webview(crate::preview::MAIN_WEBVIEW_LABEL),
        OPEN_THREAD_EVENT,
        (),
    );
}

fn is_main_window_focused(app: &tauri::AppHandle) -> bool {
    app.get_webview_window(crate::preview::MAIN_WEBVIEW_LABEL)
        .is_some_and(|window| matches!(window.is_focused(), Ok(true)))
}

async fn bring_main_window_to_front(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window(crate::preview::MAIN_WEBVIEW_LABEL) {
        if matches!(window.is_minimized(), Ok(true)) {
            let _ = window.unminimize();
        }
        let _ = window.show();
    }
    let _ = tauri::async_runtime::spawn_blocking(kingscode_computer::activate_current_app).await;
    if let Some(window) = app.get_webview_window(crate::preview::MAIN_WEBVIEW_LABEL) {
        if matches!(window.is_minimized(), Ok(true)) {
            let _ = window.unminimize();
        }
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn request_main_window_attention(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window(crate::preview::MAIN_WEBVIEW_LABEL) {
        let _ = window.request_user_attention(Some(UserAttentionType::Informational));
    }
}

fn clear_main_window_attention(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window(crate::preview::MAIN_WEBVIEW_LABEL) {
        let _ = window.request_user_attention(None);
    }
}

async fn hide_or_dismiss_bar(app: &tauri::AppHandle, page_loaded: &Arc<AtomicBool>) {
    if !page_loaded.load(Ordering::SeqCst) || !hide_bar(app) {
        dismiss_bar(app).await;
        page_loaded.store(false, Ordering::SeqCst);
    }
}

async fn present_attention_bar(
    app: &tauri::AppHandle,
    state: &Arc<DaemonState>,
    attention: &ComputerUseAttention,
    page_loaded: &Arc<AtomicBool>,
) {
    let presentation = attention_presentation(attention);
    if page_loaded.load(Ordering::SeqCst) && reuse_bar(app, &presentation) {
        return;
    }
    dismiss_bar(app).await;
    page_loaded.store(false, Ordering::SeqCst);
    if let Err(err) = show_bar(app, state, &presentation, None, Arc::clone(page_loaded)) {
        tracing::error!(error = %err, "could not show computer use handoff bar");
    }
}

/// Updates only the secondary step line without re-running the readiness handshake or touching the
/// global shortcut.
fn update_step_text(app: &tauri::AppHandle, step: Option<&str>) {
    let Some(window) = app.get_webview_window(WINDOW_LABEL) else {
        return;
    };
    let text = match step {
        Some(step) => step,
        None => "",
    };
    let script = format!(
        r#"(() => {{ const el = document.getElementById("step"); if (el) el.textContent = el.title = {}; }})()"#,
        serde_json::Value::String(text.to_string())
    );
    let _ = window.eval(&script);
}

/// Updates the existing bar's mode/labels and shows it without rebuilding the WebView.
fn reuse_bar(app: &tauri::AppHandle, presentation: &BarPresentation) -> bool {
    let Some(window) = app.get_webview_window(WINDOW_LABEL) else {
        return false;
    };
    let script = apply_presentation_script(presentation);
    if window.eval(&script).is_err() || window.show().is_err() {
        return false;
    }
    let _ = window.set_always_on_top(true);
    true
}

/// Hides the Stop bar while keeping its WebView warm for instant reuse.
fn hide_bar(app: &tauri::AppHandle) -> bool {
    let Some(window) = app.get_webview_window(WINDOW_LABEL) else {
        return true;
    };
    window.hide().is_ok()
}

/// Closes the Stop bar and waits until Tauri frees its label. `destroy` only queues the close,
/// and building the next bar under the same label fails until the window is gone.
async fn dismiss_bar(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window(WINDOW_LABEL) else {
        return;
    };
    let (destroyed_sender, destroyed) = tokio::sync::oneshot::channel();
    let destroyed_sender = parking_lot::Mutex::new(Some(destroyed_sender));
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed)
            && let Some(sender) = destroyed_sender.lock().take()
        {
            // Nobody waits any more once the timeout below passed.
            let _ = sender.send(());
        }
    });
    if let Err(err) = window.destroy() {
        tracing::warn!(error = %err, "could not dismiss computer use indicator");
        return;
    }
    if tokio::time::timeout(DISMISS_TIMEOUT, destroyed)
        .await
        .is_err()
    {
        tracing::warn!("computer use indicator was not destroyed in time");
    }
}

fn stop(state: &Arc<DaemonState>) {
    let state = Arc::clone(state);
    tauri::async_runtime::spawn(async move {
        kingscode_daemon::computer_use::stop(&state).await;
    });
}

fn open_kingscode_from_bar(app: &tauri::AppHandle, state: &Arc<DaemonState>) {
    let app = app.clone();
    let state = Arc::clone(state);
    tauri::async_runtime::spawn(async move {
        let current = state.computer_use.attention();
        if let Some(ref attn) = current {
            emit_open_thread(&app, &state.environment_id, &attn.thread_id);
        }
        bring_main_window_to_front(&app).await;
        clear_main_window_attention(&app);
        if let Some(attn) = current {
            state.computer_use.clear_attention(attn.seq);
        } else if state.computer_use.activity().is_none() {
            let _ = hide_bar(&app);
        }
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

/// Builds the bar. `stops` is the activity its Stop button is shown for; a handoff prompt has none.
fn show_bar(
    app: &tauri::AppHandle,
    state: &Arc<DaemonState>,
    presentation: &BarPresentation,
    stops: Option<ComputerUseActivity>,
    page_loaded: Arc<AtomicBool>,
) -> tauri::Result<()> {
    let state = Arc::clone(state);
    let apply = apply_presentation_script(presentation);
    let script = format!(
        r#"
        window.addEventListener("DOMContentLoaded", () => {{
            {apply};
            if (document.querySelector("a")) location.href = "https://kingscode-ready.invalid/";
        }}, {{once:true}});
    "#
    );
    let app_for_nav = app.clone();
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
            Some("kingscode-open.invalid") => open_kingscode_from_bar(&app_for_nav, &state),
            Some("kingscode-ready.invalid") => {
                page_loaded.store(true, Ordering::SeqCst);
                let activity = state.computer_use.activity();
                if activity.is_some() {
                    // A page made for a handoff prompt or another activity shows no Stop control
                    // for this one. The main loop follows the change and puts it up first.
                    if activity != stops {
                        return false;
                    }
                    state.computer_use.set_indicator_ready(true);
                    // Re-apply the latest step label in case it changed before DOMContentLoaded.
                    let latest_step = state.computer_use.step_label();
                    let app_handle = app_for_nav.clone();
                    tauri::async_runtime::spawn(async move {
                        update_step_text(&app_handle, latest_step.as_deref());
                    });
                } else if let Some(attn) = state.computer_use.attention() {
                    let presentation = attention_presentation(&attn);
                    let app_handle = app_for_nav.clone();
                    let state = Arc::clone(&state);
                    tauri::async_runtime::spawn(async move {
                        // Never replace the Stop control of an activity that began meanwhile.
                        if state.computer_use.activity().is_none() {
                            let _ = reuse_bar(&app_handle, &presentation);
                        }
                    });
                }
            }
            _ => {
                return url.path() == "/computer-use.html"
                    && super::navigation::is_allowed_navigation_url(url, cfg!(debug_assertions));
            }
        }
        false
    });
    #[cfg(target_os = "windows")]
    let builder = builder.additional_browser_args(crate::WINDOWS_WEBVIEW_ARGS);
    builder.build().map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_attention(kind: ComputerUseAttentionKind) -> ComputerUseAttention {
        ComputerUseAttention {
            seq: 1,
            thread_id: "thr-1".to_string(),
            turn_id: Some("turn-1".to_string()),
            request_id: Some("req-1".to_string()),
            agent_name: "Codex\nAgent".to_string(),
            kind,
        }
    }

    #[test]
    fn attention_presentations_sanitize_agent_name_and_use_open_action() {
        let input =
            attention_presentation(&sample_attention(ComputerUseAttentionKind::InputNeeded));
        assert_eq!(input.mode, "attention");
        assert_eq!(input.primary, "Codex Agent has a question");
        assert_eq!(input.secondary, "Open KingsCode to reply");
        assert_eq!(input.action_label, "Open KingsCode");
        assert_eq!(input.action_href, "https://kingscode-open.invalid/");

        let approval =
            attention_presentation(&sample_attention(ComputerUseAttentionKind::ApprovalNeeded));
        assert_eq!(approval.primary, "Codex Agent needs approval");
        assert_eq!(approval.secondary, "Open KingsCode to review");

        let done =
            attention_presentation(&sample_attention(ComputerUseAttentionKind::TurnCompleted));
        assert_eq!(done.primary, "Codex Agent finished");
        assert_eq!(done.secondary, "Open KingsCode to view");

        let failed =
            attention_presentation(&sample_attention(ComputerUseAttentionKind::TurnFailed));
        assert_eq!(failed.primary, "Codex Agent failed");
        assert_eq!(failed.secondary, "Open KingsCode to view error");
    }

    #[test]
    fn blank_agent_name_falls_back_cleanly() {
        assert_eq!(clean_agent_name(" \t\n "), "The agent");
    }

    #[test]
    fn open_thread_payload_serializes_camel_case() {
        let serialized = serde_json::to_value(OpenThreadPayload {
            thread_id: "t-1".to_string(),
            environment_id: "env-1".to_string(),
        });
        assert_eq!(
            serialized.ok(),
            Some(serde_json::json!({ "threadId": "t-1", "environmentId": "env-1" }))
        );
    }
}
