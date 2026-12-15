//! Windows backend: window lists and screenshots (Windows Graphics Capture), window contents (UI Automation) and
//! input (`SendInput`).
//!
//! Windows asks the user nothing before one app controls another, so the daemon's approvals and
//! [`crate::blocked_reason`] are the only gate. Windows itself keeps normal apps from sending
//! input to apps running as administrator; [`input::prepare_input`] reports that.
//!
//! Positions are physical pixels of the virtual desktop. The KingsCode app is aware of
//! per-monitor scaling, so Windows never converts them.

mod capture;
mod elements;
mod input;
mod windows_list;

use std::path::Path;

use kingscode_protocol::{ComputerUsePermission, ComputerUsePermissionState};

use crate::RunningApp;
use crate::image::join_windows;
use crate::view::RawCapture;
pub(crate) use elements::{focus_element, locate_element, press_element};
pub(crate) use input::{
    drag_pointer, has_focus, last_input_at, move_pointer, owns_point, pointer_button,
    prepare_input, press_key, scroll, type_text,
};
use windows_list::{
    app_windows, capture_window, foreground_app, is_hidden, switchable_windows, window_app,
};

pub fn unsupported_reason() -> Option<String> {
    (!capture::is_supported()).then(|| {
        "Window capture requires Windows 10 version 1903 or later and graphics capture support."
            .to_string()
    })
}

pub fn limitation() -> Option<String> {
    None
}

/// Nothing stays open between calls on Windows.
pub fn release() {}

/// Windows has no permission for this.
pub fn permissions() -> Vec<ComputerUsePermissionState> {
    Vec::new()
}

pub fn request_permission(_permission: ComputerUsePermission) -> Result<(), String> {
    Err("Windows needs no permission for computer use.".to_string())
}

pub fn running_apps() -> Vec<RunningApp> {
    let frontmost = foreground_app();
    let mut apps: Vec<RunningApp> = Vec::new();
    for window in switchable_windows() {
        let Some(app_id) = window_app(window) else {
            continue;
        };
        let hidden = is_hidden(window);
        if let Some(known) = apps.iter_mut().find(|app| app.app_id == app_id) {
            known.hidden &= hidden;
            continue;
        }
        let name = match Path::new(&app_id).file_stem() {
            Some(stem) => stem.to_string_lossy().into_owned(),
            None => app_id.clone(),
        };
        apps.push(RunningApp {
            name,
            frontmost: frontmost.as_deref() == Some(app_id.as_str()),
            app_id,
            hidden,
        });
    }
    apps
}

pub(crate) fn capture(app_id: &str) -> Result<RawCapture, String> {
    let windows = app_windows(app_id);
    // Windows are listed top to bottom and drawn bottom to top.
    let images: Vec<_> = windows
        .iter()
        .rev()
        .filter_map(|window| capture_window(*window, app_id))
        .collect();
    let Some((area, canvas)) = join_windows(&images) else {
        return Err(
            "The app has no window on screen. It may be minimized, on another desktop, or not running."
                .to_string(),
        );
    };
    let screenshot = match canvas.to_screenshot() {
        Ok(screenshot) => screenshot,
        Err(message) => return Err(message),
    };
    let (elements, truncated) = elements::read(&windows);
    Ok(RawCapture {
        png: screenshot.png,
        image_width: screenshot.width,
        image_height: screenshot.height,
        area,
        elements,
        truncated,
    })
}
