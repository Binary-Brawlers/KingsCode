//! Top-level windows: which app owns each, where it is, and what it shows.

use std::ffi::c_void;

use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Dwm::{
    DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DWMWINDOWATTRIBUTE, DwmGetWindowAttribute,
};
use windows::Win32::System::Threading::{
    OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
    QueryFullProcessImageNameW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, EnumWindows, GWL_EXSTYLE, GetForegroundWindow, GetWindowLongPtrW,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, WS_EX_TOOLWINDOW,
};
use windows::core::{BOOL, PWSTR};

use crate::image::Pixels;
use crate::view::ScreenRect;

/// Longest path Windows returns for an executable.
const MAX_PATH_UNITS: usize = 32_768;

/// Adds each window Windows reports to the `Vec<HWND>` that `list` points to.
unsafe extern "system" fn collect_window(window: HWND, list: LPARAM) -> BOOL {
    // SAFETY: both callers pass a pointer to a live `Vec<HWND>` and use it on this thread only.
    if let Some(windows) = unsafe { (list.0 as *mut Vec<HWND>).as_mut() } {
        windows.push(window);
    }
    BOOL(1)
}

/// Visible top-level windows, topmost first.
fn visible_windows() -> Vec<HWND> {
    let mut windows: Vec<HWND> = Vec::new();
    let list = LPARAM(std::ptr::from_mut(&mut windows) as isize);
    // SAFETY: `list` outlives the call, which runs the callback before returning. A failure
    // leaves the list short, which reads as "no windows".
    let _ = unsafe { EnumWindows(Some(collect_window), list) };
    windows.retain(|window| unsafe { IsWindowVisible(*window) }.as_bool() && !is_cloaked(*window));
    windows
}

/// Windows keeps windows of other virtual desktops and suspended apps "visible" but cloaked.
fn is_cloaked(window: HWND) -> bool {
    matches!(
        window_attribute::<u32>(window, DWMWA_CLOAKED),
        Some(reason) if reason != 0
    )
}

fn window_attribute<T: Default>(window: HWND, attribute: DWMWINDOWATTRIBUTE) -> Option<T> {
    let mut value = T::default();
    // SAFETY: the pointer and size describe `value`, whose type callers match to `attribute`.
    let read = unsafe {
        DwmGetWindowAttribute(
            window,
            attribute,
            std::ptr::from_mut(&mut value).cast::<c_void>(),
            size_of::<T>() as u32,
        )
    };
    match read {
        Ok(()) => Some(value),
        Err(_) => None,
    }
}

pub(super) fn is_hidden(window: HWND) -> bool {
    // SAFETY: any window handle is accepted.
    unsafe { IsIconic(window) }.as_bool()
}

/// Windows the user can switch to: titled, and not a floating palette.
pub(super) fn switchable_windows() -> Vec<HWND> {
    let mut windows = visible_windows();
    windows.retain(|window| {
        let mut title = [0_u16; 2];
        // SAFETY: the buffer is a valid slice.
        let has_title = unsafe { GetWindowTextW(*window, &mut title) } > 0;
        // SAFETY: any window handle is accepted.
        let style = unsafe { GetWindowLongPtrW(*window, GWL_EXSTYLE) } as u32;
        has_title && style & WS_EX_TOOLWINDOW.0 == 0
    });
    windows
}

/// The app's windows on screen, topmost first, with its menus and dialogs.
pub(super) fn app_windows(app_id: &str) -> Vec<HWND> {
    let mut windows = visible_windows();
    windows.retain(|window| !is_hidden(*window) && window_app(*window).as_deref() == Some(app_id));
    windows
}

pub(super) fn foreground_app() -> Option<String> {
    // SAFETY: takes no arguments.
    let window = unsafe { GetForegroundWindow() };
    if window.is_invalid() {
        None
    } else {
        window_app(window)
    }
}

pub(super) fn window_process(window: HWND) -> Option<u32> {
    let mut process_id = 0;
    // SAFETY: `process_id` is a valid place for the result.
    unsafe { GetWindowThreadProcessId(window, Some(&mut process_id)) };
    if process_id == 0 {
        None
    } else {
        Some(process_id)
    }
}

/// The path of the app a window belongs to. Store apps are drawn inside a window of a shared
/// host process, so for those it is the app inside: approving one must not approve them all.
pub(super) fn window_app(window: HWND) -> Option<String> {
    let Some(process_id) = window_process(window) else {
        return None;
    };
    let Some(path) = process_path(process_id) else {
        return None;
    };
    if !path.to_lowercase().ends_with("\\applicationframehost.exe") {
        return Some(path);
    }
    let mut children: Vec<HWND> = Vec::new();
    let list = LPARAM(std::ptr::from_mut(&mut children) as isize);
    // SAFETY: `list` outlives the call, which runs the callback before returning. The result
    // has no meaning for this function.
    let _ = unsafe { EnumChildWindows(Some(window), Some(collect_window), list) };
    children
        .into_iter()
        .filter_map(window_process)
        .find(|child| *child != process_id)
        .and_then(process_path)
}

fn process_path(process_id: u32) -> Option<String> {
    // SAFETY: opens a handle that is closed below.
    let process = match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process_id) }
    {
        Ok(process) => process,
        Err(_) => return None,
    };
    let mut buffer = vec![0_u16; MAX_PATH_UNITS];
    let mut length = buffer.len() as u32;
    // SAFETY: the pointer and length describe `buffer`.
    let read = unsafe {
        QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            PWSTR(buffer.as_mut_ptr()),
            &mut length,
        )
    };
    // SAFETY: the handle was opened above and is not used again.
    let _ = unsafe { CloseHandle(process) };
    match (read, buffer.get(..length as usize)) {
        (Ok(()), Some(path)) => Some(String::from_utf16_lossy(path)),
        _ => None,
    }
}

/// Whether Windows keeps KingsCode from controlling the process: it runs as administrator and
/// KingsCode does not.
pub(super) fn is_protected(process_id: u32) -> bool {
    // SAFETY: opens a handle that is closed right away.
    match unsafe { OpenProcess(PROCESS_QUERY_INFORMATION, false, process_id) } {
        Ok(process) => {
            // SAFETY: the handle was just opened and is not used again.
            let _ = unsafe { CloseHandle(process) };
            false
        }
        Err(_) => true,
    }
}

fn to_screen_rect(rect: &RECT) -> ScreenRect {
    ScreenRect {
        x: f64::from(rect.left),
        y: f64::from(rect.top),
        width: f64::from(rect.right - rect.left),
        height: f64::from(rect.bottom - rect.top),
    }
}

/// The window's visible screen rectangle, when Windows reports it.
pub(super) fn window_rect(window: HWND) -> Option<ScreenRect> {
    window_attribute::<RECT>(window, DWMWA_EXTENDED_FRAME_BOUNDS)
        .map(|rect| to_screen_rect(&rect))
        .filter(|rect| !rect.is_empty())
}

/// The window's own picture, even where another window covers it, and where it is.
pub(super) fn capture_window(window: HWND, app_id: &str) -> Option<(ScreenRect, Pixels)> {
    let Some(visible) = window_attribute::<RECT>(window, DWMWA_EXTENDED_FRAME_BOUNDS) else {
        return None;
    };
    let pixels = super::capture::window_pixels(window);
    // A window handle can be reused between enumeration and capture.
    if window_app(window).as_deref() != Some(app_id) {
        return None;
    }
    pixels.map(|pixels| (to_screen_rect(&visible), pixels))
}
