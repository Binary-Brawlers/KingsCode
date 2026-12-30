//! Shared transparent always-on-top desktop stage for active and pinned KingsCode agents.
//!
//! One click-through window covers the monitor's work area (taskbars and docks excluded).
//! The page reports the logical bounding boxes of interactive regions (`set_bot_stage_hit_rects`),
//! and a lightweight cursor poller toggles `set_ignore_cursor_events` only on transitions so empty
//! space always passes clicks straight through to apps underneath.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, RwLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::webview::NewWindowResponse;
use tauri::{LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::{navigation, preview};

pub(crate) const BOT_PET_LABEL: &str = "bot-pet";

/// Tracks whether `PetStage` has shown the stage window at least once, so `keep_pet_on_top`
/// never flashes a hidden boot window before its first paint.
static PET_SHOWN: AtomicBool = AtomicBool::new(false);

/// True while the user is actively dragging a floating agent inside the stage.
static STAGE_DRAGGING: AtomicBool = AtomicBool::new(false);

/// Logical-pixel interactive hit rects reported by the stage page.
static STAGE_HIT_RECTS: LazyLock<RwLock<Vec<HitRect>>> = LazyLock::new(|| RwLock::new(Vec::new()));

/// Maximum number of hit rects accepted from the webview in one update.
const MAX_HIT_RECTS: usize = 64;

/// Hysteresis margin (in logical pixels) applied while the stage is currently capturing the cursor
/// to avoid rapid flicker along the edge of an agent or pill.
const HIT_HYSTERESIS_PX: f64 = 4.0;

/// One interactive region on the stage, in logical pixels relative to the stage window's top-left.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct HitRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl HitRect {
    fn is_valid(self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
            && self.width > 0.0
            && self.height > 0.0
    }
}

/// A monitor's work area (the screen minus taskbars and docks) in logical pixels.
#[derive(Debug, Clone, Copy, PartialEq)]
struct WorkArea {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn stage_work_area(app: &tauri::AppHandle) -> Option<WorkArea> {
    let main_monitor = app
        .get_webview_window(preview::MAIN_WEBVIEW_LABEL)
        .and_then(|main| main.current_monitor().ok().flatten());
    let monitor = match main_monitor {
        Some(monitor) => monitor,
        None => match app.primary_monitor() {
            Ok(Some(monitor)) => monitor,
            _ => return None,
        },
    };
    let scale = monitor.scale_factor();
    if scale <= 0.0 || !scale.is_finite() {
        return None;
    }
    let area = monitor.work_area();
    Some(WorkArea {
        x: f64::from(area.position.x) / scale,
        y: f64::from(area.position.y) / scale,
        width: f64::from(area.size.width) / scale,
        height: f64::from(area.size.height) / scale,
    })
}

fn sync_window_to_work_area(window: &tauri::WebviewWindow, area: WorkArea) {
    let _ = window.set_position(LogicalPosition::new(area.x, area.y));
    let _ = window.set_size(LogicalSize::new(area.width, area.height));
}

fn clear_stage_hit_state() {
    STAGE_DRAGGING.store(false, Ordering::SeqCst);
    if let Ok(mut guard) = STAGE_HIT_RECTS.write() {
        guard.clear();
    }
}

/// Pure hit test: whether `cursor` (logical pixels relative to stage window) falls inside any
/// valid rect in `rects`, expanded outward by `margin`.
fn is_over_any_rect(cursor: (f64, f64), rects: &[HitRect], margin: f64) -> bool {
    let (cx, cy) = cursor;
    if !cx.is_finite() || !cy.is_finite() {
        return false;
    }
    rects.iter().any(|rect| {
        rect.is_valid()
            && cx >= rect.x - margin
            && cx <= rect.x + rect.width + margin
            && cy >= rect.y - margin
            && cy <= rect.y + rect.height + margin
    })
}

/// Converts physical cursor and window origin into logical coordinates relative to the window.
fn relative_logical_cursor(
    cursor_physical: (f64, f64),
    window_physical: (f64, f64),
    scale: f64,
) -> Option<(f64, f64)> {
    if scale <= 0.0 || !scale.is_finite() {
        return None;
    }
    Some((
        (cursor_physical.0 - window_physical.0) / scale,
        (cursor_physical.1 - window_physical.1) / scale,
    ))
}

fn sanitize_hit_rects(rects: Vec<HitRect>) -> Vec<HitRect> {
    rects
        .into_iter()
        .filter(|rect| rect.is_valid())
        .take(MAX_HIT_RECTS)
        .collect()
}

/// Computes whether the stage window should capture pointer events right now.
fn should_capture_cursor(cursor_logical: (f64, f64), rects: &[HitRect], dragging: bool, awake: bool) -> bool {
    if dragging {
        return true;
    }
    let margin = if awake { HIT_HYSTERESIS_PX } else { 0.0 };
    is_over_any_rect(cursor_logical, rects, margin)
}

/// Updates the interactive regions of the shared transparent stage.
/// Guarded strictly to the `bot-pet` stage webview.
#[tauri::command]
pub(crate) fn set_bot_stage_hit_rects(
    window: tauri::WebviewWindow,
    rects: Vec<HitRect>,
    dragging: bool,
) -> Result<(), String> {
    if window.label() != BOT_PET_LABEL {
        return Err("Only the desktop stage may update hit rects".into());
    }
    let sanitized = sanitize_hit_rects(rects);
    STAGE_DRAGGING.store(dragging, Ordering::SeqCst);
    if let Ok(mut guard) = STAGE_HIT_RECTS.write() {
        *guard = sanitized;
    }
    if dragging {
        let _ = window.set_ignore_cursor_events(false);
    }
    Ok(())
}

/// Polls cursor position relative to the stage and toggles click-through strictly on state
/// transitions, dispatching `kingscode:cursor-left` when the pointer leaves all interactive rects.
async fn poll_stage_cursor(app: tauri::AppHandle) {
    let mut awake = false;
    loop {
        tokio::time::sleep(Duration::from_millis(30)).await;
        let Some(window) = app.get_webview_window(BOT_PET_LABEL) else {
            clear_stage_hit_state();
            return;
        };
        let (Ok(cursor), Ok(position), Ok(scale)) = (
            app.cursor_position(),
            window.outer_position(),
            window.scale_factor(),
        ) else {
            continue;
        };
        let Some(cursor_logical) = relative_logical_cursor(
            (cursor.x, cursor.y),
            (f64::from(position.x), f64::from(position.y)),
            scale,
        ) else {
            continue;
        };
        let dragging = STAGE_DRAGGING.load(Ordering::SeqCst);
        let should_capture = match STAGE_HIT_RECTS.read() {
            Ok(rects) => should_capture_cursor(cursor_logical, &rects, dragging, awake),
            Err(_) => dragging,
        };
        if should_capture != awake {
            awake = should_capture;
            let _ = window.set_ignore_cursor_events(!awake);
            if !awake {
                let _ = window.eval("window.dispatchEvent(new Event('kingscode:cursor-left'))");
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn configure_macos_pet(window: &tauri::WebviewWindow) {
    let window_for_main = window.clone();
    let _ = window.run_on_main_thread(move || {
        use objc2_app_kit::{NSFloatingWindowLevel, NSWindow, NSWindowCollectionBehavior};

        let Ok(ptr) = window_for_main.ns_window() else {
            return;
        };
        if ptr.is_null() {
            return;
        }
        // SAFETY: `ns_window()` returns a valid `NSWindow` pointer owned by Tauri, accessed
        // here on the AppKit main thread.
        let ns_window = unsafe { &*(ptr.cast::<NSWindow>()) };
        ns_window.setHidesOnDeactivate(false);
        ns_window.setHasShadow(false);
        ns_window.setLevel(NSFloatingWindowLevel);
        ns_window.setCollectionBehavior(
            NSWindowCollectionBehavior::CanJoinAllSpaces
                | NSWindowCollectionBehavior::FullScreenAuxiliary
                | NSWindowCollectionBehavior::Stationary
                | NSWindowCollectionBehavior::IgnoresCycle,
        );
    });
}

fn apply_always_on_top(window: &tauri::WebviewWindow) {
    if matches!(window.is_minimized(), Ok(true)) {
        let _ = window.unminimize();
    }
    if !matches!(window.is_visible(), Ok(true)) {
        let _ = window.show();
    }
    let _ = window.set_always_on_top(true);
    let _ = window.set_visible_on_all_workspaces(true);
    #[cfg(target_os = "macos")]
    configure_macos_pet(window);
}

/// Re-asserts that an already-shown desktop stage stays visible and topmost across main-window
/// minimize and focus changes.
pub(crate) fn keep_pet_on_top(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window(BOT_PET_LABEL) else {
        return;
    };
    if matches!(window.is_visible(), Ok(true)) {
        PET_SHOWN.store(true, Ordering::SeqCst);
    } else if !PET_SHOWN.load(Ordering::SeqCst) {
        return;
    }
    apply_always_on_top(&window);
}

/// Opens the shared transparent stage spanning the main window's monitor work area (or primary
/// monitor fallback). Clicks fall straight through until interactive hit rects are reported.
#[tauri::command]
pub(crate) async fn open_bot_pet(app: tauri::AppHandle, channel: String) -> Result<(), String> {
    if channel.len() != 36 || !channel.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        return Err("Invalid pet channel".into());
    }
    if let Some(window) = app.get_webview_window(BOT_PET_LABEL) {
        if let Some(area) = stage_work_area(&app) {
            sync_window_to_work_area(&window, area);
        }
        PET_SHOWN.store(true, Ordering::SeqCst);
        apply_always_on_top(&window);
        return Ok(());
    }
    PET_SHOWN.store(false, Ordering::SeqCst);
    clear_stage_hit_state();

    let work_area = match stage_work_area(&app) {
        Some(area) => area,
        None => WorkArea {
            x: 0.0,
            y: 0.0,
            width: 1280.0,
            height: 720.0,
        },
    };

    let builder = WebviewWindowBuilder::new(
        &app,
        BOT_PET_LABEL,
        WebviewUrl::App(PathBuf::from("index.html")),
    )
    .title("KingsCode on your desktop")
    .initialization_script(format!("window.__KINGS_PET__ = '{channel}'"))
    .position(work_area.x, work_area.y)
    .inner_size(work_area.width, work_area.height)
    .decorations(false)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    // Opening the stage must not pull focus away from whatever the user is doing.
    .focused(false)
    .visible(false)
    .on_navigation(|url| navigation::is_allowed_navigation_url(url, cfg!(debug_assertions)))
    // See-through on macOS relies on `macOSPrivateApi` in tauri.conf.json.
    .transparent(true)
    .on_new_window(|_url, _features| NewWindowResponse::Deny);
    #[cfg(target_os = "windows")]
    let builder = builder.additional_browser_args(crate::WINDOWS_WEBVIEW_ARGS);
    let builder = crate::graphics::describe_to_page(builder);
    let window = match builder.build() {
        Ok(window) => window,
        Err(err) => return Err(format!("Failed to open the desktop stage: {err}")),
    };
    sync_window_to_work_area(&window, work_area);
    let _ = window.set_ignore_cursor_events(true);
    #[cfg(target_os = "macos")]
    configure_macos_pet(&window);

    let app_for_events = app.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Destroyed => {
            PET_SHOWN.store(false, Ordering::SeqCst);
            clear_stage_hit_state();
        }
        tauri::WindowEvent::Focused(false) => {
            keep_pet_on_top(&app_for_events);
        }
        _ => {}
    });

    tauri::async_runtime::spawn(poll_stage_cursor(app.clone()));

    let app_for_ready = app.clone();
    tauri::async_runtime::spawn(async move {
        for _ in 0..25 {
            tokio::time::sleep(Duration::from_millis(200)).await;
            let Some(pet) = app_for_ready.get_webview_window(BOT_PET_LABEL) else {
                return;
            };
            if matches!(pet.is_visible(), Ok(true)) {
                PET_SHOWN.store(true, Ordering::SeqCst);
                apply_always_on_top(&pet);
                return;
            }
        }
    });
    // The page shows the window once it has rendered, so the boot screen never flashes.
    Ok(())
}

/// Closes the desktop stage if it is open.
#[tauri::command]
pub(crate) fn close_bot_pet(app: tauri::AppHandle) -> Result<(), String> {
    PET_SHOWN.store(false, Ordering::SeqCst);
    clear_stage_hit_state();
    let Some(window) = app.get_webview_window(BOT_PET_LABEL) else {
        return Ok(());
    };
    match window.close() {
        Ok(()) => Ok(()),
        Err(err) => Err(format!("Failed to close the desktop stage: {err}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hit_rects_support_multiple_regions_and_hysteresis() {
        let rects = vec![
            HitRect {
                x: 100.0,
                y: 200.0,
                width: 140.0,
                height: 160.0,
            },
            HitRect {
                x: 400.0,
                y: 500.0,
                width: 80.0,
                height: 40.0,
            },
        ];
        assert!(is_over_any_rect((150.0, 250.0), &rects, 0.0));
        assert!(is_over_any_rect((440.0, 520.0), &rects, 0.0));
        assert!(!is_over_any_rect((300.0, 300.0), &rects, 0.0));
        // Outside by 3px: ignored when resting, kept when awake via hysteresis.
        assert!(!should_capture_cursor((97.0, 250.0), &rects, false, false));
        assert!(should_capture_cursor((97.0, 250.0), &rects, false, true));
        // Outside by 6px: released even when awake.
        assert!(!should_capture_cursor((94.0, 250.0), &rects, false, true));
        // Empty rects never capture unless dragging.
        assert!(!should_capture_cursor((100.0, 100.0), &[], false, false));
        assert!(should_capture_cursor((9999.0, 9999.0), &[], true, false));
    }

    #[test]
    fn sanitize_hit_rects_drops_invalid_and_caps_count() {
        let mut rects = vec![
            HitRect {
                x: f64::NAN,
                y: 0.0,
                width: 10.0,
                height: 10.0,
            },
            HitRect {
                x: 0.0,
                y: 0.0,
                width: 0.0,
                height: 10.0,
            },
            HitRect {
                x: 0.0,
                y: 0.0,
                width: 10.0,
                height: -5.0,
            },
        ];
        for i in 0..80 {
            rects.push(HitRect {
                x: f64::from(i),
                y: 0.0,
                width: 20.0,
                height: 20.0,
            });
        }
        let cleaned = sanitize_hit_rects(rects);
        assert_eq!(cleaned.len(), MAX_HIT_RECTS);
        assert!(cleaned.iter().all(|rect| rect.is_valid()));
    }

    #[test]
    fn relative_logical_cursor_scales_properly() {
        assert_eq!(
            relative_logical_cursor((1150.0, 650.0), (1000.0, 500.0), 1.5),
            Some((100.0, 100.0))
        );
        assert_eq!(relative_logical_cursor((10.0, 10.0), (0.0, 0.0), 0.0), None);
    }
}
