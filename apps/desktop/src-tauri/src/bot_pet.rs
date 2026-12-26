//! A small always-on-top bot that sits in a screen corner while the main window is hidden.
//! The page only shows state the main window broadcasts and calls no KingsCode commands.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::webview::NewWindowResponse;
use tauri::{LogicalPosition, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder};

use crate::{navigation, preview};

pub(crate) const BOT_PET_LABEL: &str = "bot-pet";

/// Tracks whether `PetStage` has shown the pet window at least once, so `keep_pet_on_top`
/// never flashes a hidden boot window before its first paint.
static PET_SHOWN: AtomicBool = AtomicBool::new(false);

/// Counts window moves, so only the last one of a drag is written to disk.
static PET_MOVES: AtomicU64 = AtomicU64::new(0);

/// The bot, and below it one row for the controls that show on hover.
const PET_SIZE: (f64, f64) = (224.0, 200.0);
/// Gap kept between the pet and the edges of the work area, in logical pixels.
const PET_MARGIN: f64 = 8.0;
/// The part of the window the bot itself covers: left, top, right, bottom in logical pixels.
/// Keep in step with the avatar's box in `PetStage.tsx`.
#[cfg(any(target_os = "windows", test))]
const PET_BODY: (f64, f64, f64, f64) = (40.0, 0.0, 184.0, 144.0);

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

/// Where the user last dropped the pet, in physical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct SavedPosition {
    x: i32,
    y: i32,
}

fn position_file(app: &tauri::AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_config_dir().ok();
    dir.map(|dir| dir.join("bot-pet-position.json"))
}

/// Whether the bot would land on one of `areas` (x, y, width, height), so a pet dropped on a
/// monitor that is gone comes back to its corner instead of staying out of reach.
fn is_on_screen(position: SavedPosition, areas: &[(i32, i32, u32, u32)]) -> bool {
    // The bot sits in the middle of the window's top edge. A point inside it is enough.
    let x = i64::from(position.x) + PET_SIZE.0 as i64 / 2;
    let y = i64::from(position.y) + PET_SIZE.1 as i64 / 3;
    areas.iter().any(|&(left, top, width, height)| {
        let (left, top) = (i64::from(left), i64::from(top));
        x >= left && x < left + i64::from(width) && y >= top && y < top + i64::from(height)
    })
}

fn saved_position(app: &tauri::AppHandle) -> Option<SavedPosition> {
    let text = position_file(app).and_then(|file| std::fs::read_to_string(file).ok());
    let position = text.and_then(|text| serde_json::from_str::<SavedPosition>(&text).ok());
    let (Some(position), Ok(monitors)) = (position, app.available_monitors()) else {
        return None;
    };
    let areas: Vec<_> = monitors
        .iter()
        .map(|monitor| {
            let area = monitor.work_area();
            (
                area.position.x,
                area.position.y,
                area.size.width,
                area.size.height,
            )
        })
        .collect();
    is_on_screen(position, &areas).then_some(position)
}

/// Remembers a drop once the window has rested, not every step of the drag.
fn remember_position(app: &tauri::AppHandle, position: SavedPosition) {
    let Some(file) = position_file(app) else {
        return;
    };
    let moves = PET_MOVES.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(400)).await;
        if PET_MOVES.load(Ordering::SeqCst) != moves {
            return;
        }
        let Ok(text) = serde_json::to_string(&position) else {
            return;
        };
        if let Some(dir) = file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Err(err) = std::fs::write(&file, text) {
            tracing::warn!(%err, "could not remember where the desktop pet was dropped");
        }
    });
}

/// Whether `cursor` is over `area` of a window whose corner is at `window`. Both points are in
/// physical pixels, and `area` is left, top, right, bottom in logical ones.
#[cfg(any(target_os = "windows", test))]
fn is_over(cursor: (f64, f64), window: (f64, f64), scale: f64, area: (f64, f64, f64, f64)) -> bool {
    let x = (cursor.0 - window.0) / scale;
    let y = (cursor.1 - window.1) / scale;
    x >= area.0 && x < area.2 && y >= area.1 && y < area.3
}

/// At rest the page lets clicks fall through its see-through window, which also hides the cursor
/// from it. This gives the cursor back once it reaches the bot. A cursor that only darts across
/// can be gone before the page sees it, so the page is also told when the cursor has left.
#[cfg(target_os = "windows")]
async fn wake_on_hover(app: tauri::AppHandle) {
    let mut awake = false;
    loop {
        tokio::time::sleep(Duration::from_millis(40)).await;
        let Some(window) = app.get_webview_window(BOT_PET_LABEL) else {
            return;
        };
        let (Ok(cursor), Ok(position), Ok(scale)) = (
            app.cursor_position(),
            window.outer_position(),
            window.scale_factor(),
        ) else {
            continue;
        };
        let corner = (f64::from(position.x), f64::from(position.y));
        let cursor = (cursor.x, cursor.y);
        if is_over(cursor, corner, scale, PET_BODY) {
            awake = true;
            let _ = window.set_ignore_cursor_events(false);
        } else if awake && !is_over(cursor, corner, scale, (0.0, 0.0, PET_SIZE.0, PET_SIZE.1)) {
            awake = false;
            let _ = window.eval("window.dispatchEvent(new Event('kingscode:cursor-left'))");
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

/// Re-asserts that an already-shown desktop pet stays visible and topmost across main-window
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

/// Opens the pet where it was last dropped, or else in the bottom-right corner of the main
/// window's screen.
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
    let builder = crate::graphics::describe_to_page(builder);
    let window = match builder.build() {
        Ok(window) => window,
        Err(err) => return Err(format!("Failed to open the desktop pet: {err}")),
    };
    if let Some(saved) = saved_position(&app) {
        let _ = window.set_position(PhysicalPosition::new(saved.x, saved.y));
    } else if let Some(work_area) = pet_work_area(&app) {
        let (x, y) = bottom_right_corner(work_area, PET_SIZE);
        let _ = window.set_position(LogicalPosition::new(x, y));
    }
    #[cfg(target_os = "macos")]
    configure_macos_pet(&window);
    let app_for_events = app.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Destroyed => {
            PET_SHOWN.store(false, Ordering::SeqCst);
        }
        tauri::WindowEvent::Focused(false) => {
            keep_pet_on_top(&app_for_events);
        }
        // Placing the window before it is first shown is not the user moving it.
        tauri::WindowEvent::Moved(position) if PET_SHOWN.load(Ordering::SeqCst) => {
            remember_position(
                &app_for_events,
                SavedPosition {
                    x: position.x,
                    y: position.y,
                },
            );
        }
        _ => {}
    });
    #[cfg(target_os = "windows")]
    tauri::async_runtime::spawn(wake_on_hover(app.clone()));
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
        assert_eq!(bottom_right_corner(FULL_HD, PET_SIZE), (1688.0, 832.0));
    }

    #[test]
    fn the_pet_follows_a_secondary_monitor_left_of_or_above_the_primary() {
        let left = WorkArea {
            x: -1280.0,
            y: -200.0,
            width: 1280.0,
            height: 1000.0,
        };
        assert_eq!(bottom_right_corner(left, PET_SIZE), (-232.0, 592.0));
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
    #[test]
    fn a_dropped_pet_returns_only_to_a_monitor_that_is_still_there() {
        let primary = (0, 0, 1920, 1040);
        let left = (-1280, 0, 1280, 1000);
        let dropped = SavedPosition { x: -900, y: 300 };
        assert!(is_on_screen(dropped, &[primary, left]));
        assert!(!is_on_screen(dropped, &[primary]));
        // Its empty side may hang over the edge as long as the bot stays in reach.
        assert!(is_on_screen(SavedPosition { x: -50, y: 0 }, &[primary]));
        assert!(!is_on_screen(SavedPosition { x: 100, y: 1030 }, &[primary]));
    }

    #[test]
    fn only_the_bot_itself_takes_the_cursor_back() {
        let window = (1000.0, 500.0);
        assert!(is_over((1112.0, 570.0), window, 1.0, PET_BODY));
        assert!(is_over((1040.0, 570.0), window, 1.0, PET_BODY));
        assert!(is_over((1183.0, 570.0), window, 1.0, PET_BODY));
        assert!(!is_over((1184.0, 570.0), window, 1.0, PET_BODY));
        assert!(!is_over((1010.0, 570.0), window, 1.0, PET_BODY));
        assert!(!is_over((1112.0, 690.0), window, 1.0, PET_BODY));
        assert!(!is_over((990.0, 570.0), window, 1.0, PET_BODY));
        // At 150% scaling the same spot is further from the window's corner.
        assert!(!is_over((1059.0, 570.0), window, 1.5, PET_BODY));
        assert!(is_over((1060.0, 570.0), window, 1.5, PET_BODY));
        assert!(is_over((1168.0, 605.0), window, 1.5, PET_BODY));
    }
}
