//! A small always-on-top bot that sits in a screen corner while the main window is hidden.
//! The page only shows state the main window broadcasts and calls no KingsCode commands.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tauri::webview::NewWindowResponse;
use tauri::{LogicalPosition, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::{navigation, preview};

pub(crate) const BOT_PET_LABEL: &str = "bot-pet";

/// Tracks whether `PetStage` has shown the pet window at least once, so `keep_pet_on_top`
/// never flashes a hidden boot window before its first paint.
static PET_SHOWN: AtomicBool = AtomicBool::new(false);

/// Room for the avatar and a speech bubble above it with a question and its answer buttons.
const PET_SIZE: (f64, f64) = (240.0, 300.0);
/// Gap kept between the pet and the edges of the work area, in logical pixels.
const PET_MARGIN: f64 = 16.0;

/// A monitor's work area (the screen minus taskbars and docks) in logical pixels.
#[derive(Debug, Clone, Copy, PartialEq)]
struct WorkArea {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// The top-left corner that puts a `size` window in the bottom-right of `work_area`. On a work
/// area too small for it the window starts at the area's top-left instead of off screen.
fn bottom_right_corner(work_area: WorkArea, size: (f64, f64)) -> (f64, f64) {
    let x = work_area.x + work_area.width - size.0 - PET_MARGIN;
    let y = work_area.y + work_area.height - size.1 - PET_MARGIN;
    (x.max(work_area.x), y.max(work_area.y))
}

/// The work area of the monitor showing the main window, or else the primary monitor.
fn pet_work_area(app: &tauri::AppHandle) -> Option<WorkArea> {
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
    if scale <= 0.0 {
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
    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }
    if !window.is_visible().unwrap_or(false) {
        let _ = window.show();
    }
    let _ = window.set_always_on_top(true);
    let _ = window.set_visible_on_all_workspaces(true);
    #[cfg(target_os = "macos")]
    configure_macos_pet(window);
}

/// Re-asserts that an already-shown desktop pet stays visible and topmost across main-window
/// minimize and focus changes.
pub(crate) fn keep_pet_on_top(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window(BOT_PET_LABEL) else {
        return;
    };
    if window.is_visible().unwrap_or(false) {
        PET_SHOWN.store(true, Ordering::SeqCst);
    } else if !PET_SHOWN.load(Ordering::SeqCst) {
        return;
    }
    apply_always_on_top(&window);
}

/// Opens the pet in the bottom-right corner of the main window's screen. An open pet keeps the
/// place it was dragged to.
#[tauri::command]
pub(crate) async fn open_bot_pet(app: tauri::AppHandle, channel: String) -> Result<(), String> {
    if channel.len() != 36 || !channel.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        return Err("Invalid pet channel".into());
    }
    if let Some(window) = app.get_webview_window(BOT_PET_LABEL) {
        PET_SHOWN.store(true, Ordering::SeqCst);
        apply_always_on_top(&window);
        return Ok(());
    }
    PET_SHOWN.store(false, Ordering::SeqCst);
    let builder = WebviewWindowBuilder::new(
        &app,
        BOT_PET_LABEL,
        WebviewUrl::App(PathBuf::from("index.html")),
    )
    .title("KingsCode Pet")
    .initialization_script(format!("window.__KINGS_PET__ = '{channel}'"))
    .inner_size(PET_SIZE.0, PET_SIZE.1)
    .decorations(false)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    // Opening the pet must not pull focus away from whatever the user is doing.
    .focused(false)
    .visible(false)
    .on_navigation(|url| navigation::is_allowed_navigation_url(url, cfg!(debug_assertions)))
    // See-through on macOS relies on `macOSPrivateApi` in tauri.conf.json.
    .transparent(true)
    .on_new_window(|_url, _features| NewWindowResponse::Deny);
    #[cfg(target_os = "windows")]
    let builder = builder.additional_browser_args(crate::WINDOWS_WEBVIEW_ARGS);
    let window = match builder.build() {
        Ok(window) => window,
        Err(err) => return Err(format!("Failed to open the desktop pet: {err}")),
    };
    if let Some(work_area) = pet_work_area(&app) {
        let (x, y) = bottom_right_corner(work_area, PET_SIZE);
        let _ = window.set_position(LogicalPosition::new(x, y));
    }
    #[cfg(target_os = "macos")]
    configure_macos_pet(&window);
    let window_for_events = window.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Destroyed => {
            PET_SHOWN.store(false, Ordering::SeqCst);
        }
        tauri::WindowEvent::Focused(false) => {
            if PET_SHOWN.load(Ordering::SeqCst)
                || window_for_events.is_visible().unwrap_or(false)
            {
                PET_SHOWN.store(true, Ordering::SeqCst);
                apply_always_on_top(&window_for_events);
            }
        }
        _ => {}
    });
    let app_for_ready = app.clone();
    tauri::async_runtime::spawn(async move {
        for _ in 0..25 {
            tokio::time::sleep(Duration::from_millis(200)).await;
            let Some(pet) = app_for_ready.get_webview_window(BOT_PET_LABEL) else {
                return;
            };
            if pet.is_visible().unwrap_or(false) {
                PET_SHOWN.store(true, Ordering::SeqCst);
                apply_always_on_top(&pet);
                return;
            }
        }
    });
    // The page shows the window once it has drawn the bot, so the boot screen never flashes.
    Ok(())
}

/// Closes the pet if it is open.
#[tauri::command]
pub(crate) fn close_bot_pet(app: tauri::AppHandle) -> Result<(), String> {
    PET_SHOWN.store(false, Ordering::SeqCst);
    let Some(window) = app.get_webview_window(BOT_PET_LABEL) else {
        return Ok(());
    };
    match window.close() {
        Ok(()) => Ok(()),
        Err(err) => Err(format!("Failed to close the desktop pet: {err}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FULL_HD: WorkArea = WorkArea {
        x: 0.0,
        y: 0.0,
        width: 1920.0,
        height: 1040.0,
    };

    #[test]
    fn the_pet_sits_in_the_bottom_right_corner_above_the_taskbar() {
        assert_eq!(bottom_right_corner(FULL_HD, PET_SIZE), (1664.0, 724.0));
    }

    #[test]
    fn the_pet_follows_a_secondary_monitor_left_of_or_above_the_primary() {
        let left = WorkArea {
            x: -1280.0,
            y: -200.0,
            width: 1280.0,
            height: 1000.0,
        };
        assert_eq!(bottom_right_corner(left, PET_SIZE), (-256.0, 484.0));
    }

    #[test]
    fn a_tiny_work_area_keeps_the_pet_on_screen() {
        let tiny = WorkArea {
            x: 10.0,
            y: 20.0,
            width: 150.0,
            height: 100.0,
        };
        assert_eq!(bottom_right_corner(tiny, PET_SIZE), (10.0, 20.0));
    }
}
