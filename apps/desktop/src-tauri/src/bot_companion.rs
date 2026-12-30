//! The knights' hall in a window of its own.
//!
//! The window has no title bar: the page moves it when the picture is dragged and draws its own
//! controls. Its size and place are kept in a file here rather than by the window-state plugin,
//! which would also remember the full-screen size and bring the window back that large.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::webview::NewWindowResponse;
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::window_bounds::{WorkArea, clamp_window_to_work_area, sync_webview_bounds};

pub(crate) const BOT_COMPANION_LABEL: &str = "bot-companion";
/// Sent to the main window when the companion is gone, however it was closed.
const CLOSED_EVENT: &str = "bot-companion-closed";
const BOUNDS_FILE: &str = "bot-companion-window.json";
const DEFAULT_SIZE: (f64, f64) = (560.0, 360.0);
const MIN_SIZE: (f64, f64) = (280.0, 190.0);
/// The gap between a new window and the corner of the screen, in logical pixels.
const CORNER_GAP: f64 = 24.0;

/// Where the window was, in physical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct Bounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

impl Bounds {
    /// How many of the window's pixels are inside `area`.
    fn overlap(self, area: WorkArea) -> i64 {
        let span = |start: i32, length: u32, from: i32, size: u32| {
            let end = (i64::from(start) + i64::from(length)).min(i64::from(from) + i64::from(size));
            (end - i64::from(start.max(from))).max(0)
        };
        span(self.x, self.width, area.x, area.width)
            * span(self.y, self.height, area.y, area.height)
    }
}

/// The saved bounds, moved fully onto the screen that holds most of the window. `None` when that
/// screen is no longer there.
fn fit_to_screens(saved: Bounds, min_size: (u32, u32), screens: &[WorkArea]) -> Option<Bounds> {
    let area = screens
        .iter()
        .copied()
        .max_by_key(|area| saved.overlap(*area))
        .filter(|area| saved.overlap(*area) > 0);
    let Some(area) = area else {
        return None;
    };
    let fitted = clamp_window_to_work_area(
        (saved.width, saved.height),
        (saved.x, saved.y),
        min_size,
        (0, 0),
        area,
    );
    Some(Bounds {
        x: fitted.outer_x,
        y: fitted.outer_y,
        width: fitted.inner_width,
        height: fitted.inner_height,
    })
}

/// A new window sits in the bottom right corner, out of the way of the work.
fn corner_of(area: WorkArea, size: (u32, u32), gap: u32) -> Bounds {
    let far_edge = |start: i32, span: u32, length: u32| {
        let at = i64::from(start) + i64::from(span) - i64::from(length) - i64::from(gap);
        match i32::try_from(at) {
            Ok(at) => at,
            Err(_) => start,
        }
    };
    let fitted = clamp_window_to_work_area(
        size,
        (
            far_edge(area.x, area.width, size.0),
            far_edge(area.y, area.height, size.1),
        ),
        (1, 1),
        (0, 0),
        area,
    );
    Bounds {
        x: fitted.outer_x,
        y: fitted.outer_y,
        width: fitted.inner_width,
        height: fitted.inner_height,
    }
}

fn work_area_of(monitor: &tauri::Monitor) -> WorkArea {
    let area = monitor.work_area();
    WorkArea {
        x: area.position.x,
        y: area.position.y,
        width: area.size.width,
        height: area.size.height,
    }
}

fn bounds_file(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .or_else(|| {
            // Follow the daemon's fallback for profiles without a config directory.
            std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .map(|home| PathBuf::from(home).join(".kingscode"))
        })
        .map(|dir| dir.join(BOUNDS_FILE))
}

fn read_bounds(app: &tauri::AppHandle) -> Option<Bounds> {
    let Some(file) = bounds_file(app) else {
        return None;
    };
    match std::fs::read_to_string(file) {
        Ok(text) => serde_json::from_str(&text).ok(),
        Err(_) => None,
    }
}

/// Where the window is now, unless it is minimized or fills a screen.
fn current_bounds(window: &WebviewWindow) -> Option<Bounds> {
    let (Ok(false), Ok(false), Ok(false)) = (
        window.is_minimized(),
        window.is_fullscreen(),
        window.is_maximized(),
    ) else {
        return None;
    };
    let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size()) else {
        return None;
    };
    if size.width == 0 || size.height == 0 {
        return None;
    }
    // While a window goes to or from full screen it can have that size before it says so.
    if let Ok(Some(monitor)) = window.current_monitor()
        && size.width >= monitor.size().width
        && size.height >= monitor.size().height
    {
        return None;
    }
    Some(Bounds {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
    })
}

fn save_bounds(app: &tauri::AppHandle, bounds: Bounds) {
    let Some(file) = bounds_file(app) else {
        return;
    };
    let Ok(text) = serde_json::to_string(&bounds) else {
        return;
    };
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Err(err) = std::fs::write(&file, text) {
        tracing::warn!(error = %err, "could not remember where the companion window was");
    }
}

/// Puts a new window where it was last time, or in the corner of the screen the app is on.
fn place_window(app: &tauri::AppHandle, window: &WebviewWindow) {
    let monitors = match window.available_monitors() {
        Ok(monitors) => monitors,
        Err(_) => return,
    };
    let main_monitor = app
        .get_window(crate::preview::MAIN_WEBVIEW_LABEL)
        .and_then(|main| main.current_monitor().ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten());
    let scale = main_monitor
        .as_ref()
        .map_or(1.0, tauri::Monitor::scale_factor);
    let screens: Vec<WorkArea> = monitors.iter().map(work_area_of).collect();
    let physical = |size: (f64, f64)| -> (u32, u32) {
        let size: tauri::PhysicalSize<u32> =
            tauri::LogicalSize::new(size.0, size.1).to_physical(scale);
        (size.width, size.height)
    };
    let saved =
        read_bounds(app).and_then(|saved| fit_to_screens(saved, physical(MIN_SIZE), &screens));
    let bounds = match (saved, main_monitor) {
        (Some(saved), _) => saved,
        (None, Some(monitor)) => {
            let (gap, _) = physical((CORNER_GAP, CORNER_GAP));
            corner_of(work_area_of(&monitor), physical(DEFAULT_SIZE), gap)
        }
        (None, None) => return,
    };
    // The place first: a screen with another scale resizes the window as it arrives.
    let _ = window.set_position(tauri::PhysicalPosition::new(bounds.x, bounds.y));
    let _ = window.set_size(tauri::PhysicalSize::new(bounds.width, bounds.height));
}

// A full app exit can skip the window's Destroyed event.
pub(crate) fn save_before_exit(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window(BOT_COMPANION_LABEL)
        && let Some(bounds) = current_bounds(&window)
    {
        save_bounds(app, bounds);
    }
}

fn watch_window(window: &WebviewWindow) {
    let watched = window.clone();
    let last = std::sync::Mutex::new(None::<Bounds>);
    window.on_window_event(move |event| {
        match event {
            tauri::WindowEvent::Resized(size) if size.width > 0 && size.height > 0 => {
                sync_webview_bounds(&watched);
            }
            tauri::WindowEvent::ScaleFactorChanged { .. } => sync_webview_bounds(&watched),
            _ => {}
        }
        let app = watched.app_handle();
        match event {
            tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_) => {
                if let Some(bounds) = current_bounds(&watched)
                    && let Ok(mut last) = last.lock()
                {
                    *last = Some(bounds);
                }
            }
            tauri::WindowEvent::Destroyed => {
                if let Ok(last) = last.lock()
                    && let Some(bounds) = *last
                {
                    save_bounds(app, bounds);
                }
                let _ = app.emit_to(crate::preview::MAIN_WEBVIEW_LABEL, CLOSED_EVENT, ());
            }
            _ => {}
        }
    });
}

/// Opens or reuses the companion window. Monitor indices match Tauri's availableMonitors order.
#[tauri::command]
pub(crate) async fn open_bot_companion(
    app: tauri::AppHandle,
    monitor_index: Option<usize>,
) -> Result<(), String> {
    let monitor_position = if let Some(index) = monitor_index {
        let monitors = match app.available_monitors() {
            Ok(monitors) => monitors,
            Err(err) => return Err(format!("Failed to list monitors: {err}")),
        };
        match monitors.get(index) {
            Some(monitor) => {
                let position = monitor.position();
                Some(tauri::PhysicalPosition::new(
                    f64::from(position.x),
                    f64::from(position.y),
                ))
            }
            None => return Err(format!("Monitor index {index} is unavailable")),
        }
    } else {
        None
    };

    let window = if let Some(window) = app.get_webview_window(BOT_COMPANION_LABEL) {
        window
    } else {
        let builder = WebviewWindowBuilder::new(
            &app,
            BOT_COMPANION_LABEL,
            WebviewUrl::App(PathBuf::from("index.html")),
        )
        .title("KingsCode Knights")
        .decorations(false)
        .resizable(true)
        .visible(false)
        .inner_size(DEFAULT_SIZE.0, DEFAULT_SIZE.1)
        .min_inner_size(MIN_SIZE.0, MIN_SIZE.1)
        .on_navigation(|url| {
            crate::navigation::is_allowed_navigation_url(url, cfg!(debug_assertions))
        })
        .on_new_window(|_url, _features| NewWindowResponse::Deny);
        #[cfg(target_os = "windows")]
        let builder = builder.additional_browser_args(crate::WINDOWS_WEBVIEW_ARGS);
        let builder = crate::graphics::describe_to_page(builder);
        match builder.build() {
            Ok(window) => {
                watch_window(&window);
                place_window(&app, &window);
                window
            }
            Err(err) => return Err(format!("Failed to open companion window: {err}")),
        }
    };
    sync_webview_bounds(&window);

    let fullscreen_result = match monitor_position {
        Some(position) => window.set_fullscreen_on_monitor(position),
        None => window.set_fullscreen(false),
    };
    if let Err(err) = fullscreen_result {
        return Err(format!("Failed to set companion fullscreen state: {err}"));
    }
    if let Err(err) = window.unminimize() {
        return Err(format!("Failed to restore companion window: {err}"));
    }
    if let Err(err) = window.show() {
        return Err(format!("Failed to show companion window: {err}"));
    }
    match window.set_focus() {
        Ok(()) => Ok(()),
        Err(err) => Err(format!("Failed to focus companion window: {err}")),
    }
}

#[tauri::command]
pub(crate) fn close_bot_companion(app: tauri::AppHandle) -> Result<(), String> {
    match app.get_webview_window(BOT_COMPANION_LABEL) {
        Some(window) => match window.close() {
            Ok(()) => Ok(()),
            Err(err) => Err(format!("Failed to close companion window: {err}")),
        },
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LAPTOP: WorkArea = WorkArea {
        x: 0,
        y: 0,
        width: 1920,
        height: 1040,
    };
    const BESIDE: WorkArea = WorkArea {
        x: -2560,
        y: 0,
        width: 2560,
        height: 1400,
    };
    const SAVED: Bounds = Bounds {
        x: -700,
        y: 900,
        width: 560,
        height: 360,
    };

    #[test]
    fn a_window_returns_to_the_screen_it_was_on() {
        assert_eq!(
            fit_to_screens(SAVED, (280, 190), &[LAPTOP, BESIDE]),
            Some(SAVED)
        );
    }

    #[test]
    fn a_window_on_a_screen_that_is_gone_starts_over() {
        assert_eq!(fit_to_screens(SAVED, (280, 190), &[LAPTOP]), None);
        assert_eq!(fit_to_screens(SAVED, (280, 190), &[]), None);
    }

    #[test]
    fn a_window_half_off_the_screen_is_brought_back() {
        let off = Bounds {
            x: 1800,
            y: 1000,
            width: 560,
            height: 360,
        };
        assert_eq!(
            fit_to_screens(off, (280, 190), &[LAPTOP]),
            Some(Bounds {
                x: 1360,
                y: 680,
                width: 560,
                height: 360,
            })
        );
    }

    #[test]
    fn a_new_window_sits_in_the_corner() {
        assert_eq!(
            corner_of(LAPTOP, (560, 360), 24),
            Bounds {
                x: 1336,
                y: 656,
                width: 560,
                height: 360,
            }
        );
    }
}
