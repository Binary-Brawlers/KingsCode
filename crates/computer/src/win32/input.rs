//! Mouse and keyboard input with `SendInput`, and the checks that it reaches the approved app.

use std::time::{Duration, Instant};

use windows::Win32::Foundation::POINT;
use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetLastInputInfo, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, LASTINPUTINFO, MOUSE_EVENT_FLAGS,
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN,
    MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT, SendInput,
    VIRTUAL_KEY, VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN, VK_END, VK_ESCAPE, VK_F1, VK_HOME,
    VK_LEFT, VK_LWIN, VK_MENU, VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT, VK_SHIFT, VK_SPACE, VK_TAB,
    VK_UP, VkKeyScanW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GA_ROOT, GetAncestor, GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SW_RESTORE, SetForegroundWindow, ShowWindow,
    WindowFromPoint,
};

use super::windows_list::{
    foreground_app, is_hidden, is_protected, switchable_windows, window_app, window_process,
};
use crate::act::{MouseButton, wheel_notches};
use crate::keys::{Key, KeyPress, NamedKey};

/// How long an app may take to come to the front.
const ACTIVATION_TIMEOUT: Duration = Duration::from_secs(2);
/// One notch of a mouse wheel.
const WHEEL_NOTCH: i32 = 120;

/// Brings KingsCode itself back to the front after driving another app.
pub(crate) fn activate_current_app() {
    // Windows only lets the process that sent the last input change the foreground window.
    // Send a zero-delta mouse event even if our main window is currently on another virtual
    // desktop so Tauri's subsequent `set_focus()` is allowed to take the foreground.
    let _ = send(&[mouse(0, 0, 0, MOUSE_EVENT_FLAGS(0))]);
    let pid = std::process::id();
    if let Some(window) = switchable_windows()
        .into_iter()
        .find(|window| window_process(*window) == Some(pid))
    {
        // SAFETY: calls with our own top-level HWND; Windows validates foreground changes.
        unsafe {
            if is_hidden(window) {
                let _ = ShowWindow(window, SW_RESTORE);
            }
            let _ = SetForegroundWindow(window);
        }
    }
}

/// Brings the app to the front and waits until it has the keyboard.
pub(crate) fn prepare_input(app_id: &str) -> Result<(), String> {
    let Some(window) = switchable_windows()
        .into_iter()
        .find(|window| window_app(*window).as_deref() == Some(app_id))
    else {
        return Err("The app has no window open.".to_string());
    };
    if window_process(window).is_some_and(is_protected) {
        return Err(
            "The app runs as administrator, and Windows does not let KingsCode control it. Ask the user to restart it normally."
                .to_string(),
        );
    }
    if has_focus(app_id) == Ok(true) {
        return Ok(());
    }
    // SAFETY: calls with a window handle, which Windows checks itself.
    unsafe {
        if is_hidden(window) {
            let _ = ShowWindow(window, SW_RESTORE);
        }
        // Windows only lets the process that sent the last input change the foreground window.
        // An empty mouse event moves nothing and makes that KingsCode.
        let _ = send(&[mouse(0, 0, 0, MOUSE_EVENT_FLAGS(0))]);
        let _ = SetForegroundWindow(window);
    }
    let deadline = Instant::now() + ACTIVATION_TIMEOUT;
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(15));
        if has_focus(app_id) == Ok(true) {
            return Ok(());
        }
    }
    Err("The app could not be brought to the front.".to_string())
}

/// Whether typed keys would go to the app.
pub(crate) fn has_focus(app_id: &str) -> Result<bool, String> {
    Ok(foreground_app().as_deref() == Some(app_id))
}

/// Whether the topmost window at a point is the app's.
pub(crate) fn owns_point(app_id: &str, x: f64, y: f64) -> Result<bool, String> {
    // SAFETY: calls that only read the window at a point.
    let window = unsafe {
        GetAncestor(
            WindowFromPoint(POINT {
                x: x.round() as i32,
                y: y.round() as i32,
            }),
            GA_ROOT,
        )
    };
    Ok(!window.is_invalid() && window_app(window).as_deref() == Some(app_id))
}

/// When any input last happened. Windows counts KingsCode's own input too.
pub(crate) fn last_input_at() -> Option<Instant> {
    let mut info = LASTINPUTINFO {
        cbSize: size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    // SAFETY: `info` is a valid place for the result and says its own size.
    if !unsafe { GetLastInputInfo(&mut info) }.as_bool() {
        return None;
    }
    // The tick count restarts from zero every 49 days.
    let idle_ms = unsafe { GetTickCount() }.wrapping_sub(info.dwTime);
    Instant::now().checked_sub(Duration::from_millis(u64::from(idle_ms)))
}

fn send(events: &[INPUT]) -> Result<(), String> {
    // SAFETY: the slice and element size describe initialized events.
    let sent = unsafe { SendInput(events, size_of::<INPUT>() as i32) };
    if sent as usize == events.len() {
        Ok(())
    } else {
        Err("Windows blocked the input. The app may run as administrator.".to_string())
    }
}

fn mouse(dx: i32, dy: i32, data: i32, flags: MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                // Scroll amounts are signed but travel in an unsigned field.
                mouseData: data as u32,
                dwFlags: flags,
                ..MOUSEINPUT::default()
            },
        },
    }
}

pub(crate) fn move_pointer(x: f64, y: f64) -> Result<(), String> {
    // SAFETY: reads system metrics.
    let (left, top, width, height) = unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    };
    send(&[mouse(
        to_absolute(x, left, width),
        to_absolute(y, top, height),
        0,
        MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
    )])
}

/// A pixel as `SendInput` wants it: 0 to 65535 across the whole desktop.
fn to_absolute(position: f64, start: i32, length: i32) -> i32 {
    let last_pixel = f64::from((length - 1).max(1));
    ((position - f64::from(start)) * 65_535.0 / last_pixel).round() as i32
}

/// Windows has no separate drag event: the pointer moves with the button held.
pub(crate) fn drag_pointer(x: f64, y: f64) -> Result<(), String> {
    move_pointer(x, y)
}

/// Presses or releases a button where the pointer is. Windows counts double clicks itself.
pub(crate) fn pointer_button(
    _x: f64,
    _y: f64,
    button: MouseButton,
    pressed: bool,
    _click: u8,
) -> Result<(), String> {
    let flags = match (button, pressed) {
        (MouseButton::Left, true) => MOUSEEVENTF_LEFTDOWN,
        (MouseButton::Left, false) => MOUSEEVENTF_LEFTUP,
        (MouseButton::Right, true) => MOUSEEVENTF_RIGHTDOWN,
        (MouseButton::Right, false) => MOUSEEVENTF_RIGHTUP,
        (MouseButton::Middle, true) => MOUSEEVENTF_MIDDLEDOWN,
        (MouseButton::Middle, false) => MOUSEEVENTF_MIDDLEUP,
    };
    send(&[mouse(0, 0, 0, flags)])
}

/// Scrolls where the pointer is. Windows counts up and right as positive.
pub(crate) fn scroll(_x: f64, _y: f64, lines_down: i32, lines_right: i32) -> Result<(), String> {
    let mut events = Vec::new();
    if lines_down != 0 {
        let amount = -wheel_notches(lines_down) * WHEEL_NOTCH;
        events.push(mouse(0, 0, amount, MOUSEEVENTF_WHEEL));
    }
    if lines_right != 0 {
        let amount = wheel_notches(lines_right) * WHEEL_NOTCH;
        events.push(mouse(0, 0, amount, MOUSEEVENTF_HWHEEL));
    }
    send(&events)
}

fn keyboard(key: VIRTUAL_KEY, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: key,
                wScan: scan,
                dwFlags: flags,
                ..KEYBDINPUT::default()
            },
        },
    }
}

/// Types text by its characters, whatever the keyboard layout.
pub(crate) fn type_text(text: &str) -> Result<(), String> {
    let events: Vec<INPUT> = text
        .encode_utf16()
        .flat_map(|unit| {
            [
                keyboard(VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE),
                keyboard(VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP),
            ]
        })
        .collect();
    send(&events)
}

pub(crate) fn press_key(press: &KeyPress) -> Result<(), String> {
    let (key, needs_shift) = match press.key {
        Key::Named(named) => (named_key(named), false),
        Key::Character(character) => match character_key(character) {
            Some(found) => found,
            None => return Err("That key is not on this keyboard layout.".to_string()),
        },
    };
    let mut held = Vec::new();
    if press.modifiers.command {
        held.push(VK_LWIN);
    }
    if press.modifiers.control {
        held.push(VK_CONTROL);
    }
    if press.modifiers.alt {
        held.push(VK_MENU);
    }
    if press.modifiers.shift || needs_shift {
        held.push(VK_SHIFT);
    }
    held.push(key);
    let pressed = held.iter().map(|key| keyboard(*key, 0, key_flags(*key)));
    let released = held
        .iter()
        .rev()
        .map(|key| keyboard(*key, 0, key_flags(*key) | KEYEVENTF_KEYUP));
    // One call, so nothing else can come between a modifier and its key.
    let events: Vec<INPUT> = pressed.chain(released).collect();
    send(&events)
}

/// The key that types a character on the current layout, and whether it needs Shift. `None`
/// when no key does, or only with AltGr, which would turn the press into another shortcut.
fn character_key(character: char) -> Option<(VIRTUAL_KEY, bool)> {
    let mut units = [0; 2];
    let Some(unit) = character.encode_utf16(&mut units).first().copied() else {
        return None;
    };
    // SAFETY: looks a character up in the keyboard layout.
    let [key, shift_state] = unsafe { VkKeyScanW(unit) }.to_le_bytes();
    if key == 0xFF || shift_state > 1 {
        return None;
    }
    Some((VIRTUAL_KEY(u16::from(key)), shift_state == 1))
}

fn named_key(key: NamedKey) -> VIRTUAL_KEY {
    match key {
        NamedKey::Enter => VK_RETURN,
        NamedKey::Tab => VK_TAB,
        NamedKey::Space => VK_SPACE,
        NamedKey::Backspace => VK_BACK,
        NamedKey::Delete => VK_DELETE,
        NamedKey::Escape => VK_ESCAPE,
        NamedKey::Left => VK_LEFT,
        NamedKey::Right => VK_RIGHT,
        NamedKey::Up => VK_UP,
        NamedKey::Down => VK_DOWN,
        NamedKey::Home => VK_HOME,
        NamedKey::End => VK_END,
        NamedKey::PageUp => VK_PRIOR,
        NamedKey::PageDown => VK_NEXT,
        // F1 to F12 have consecutive codes.
        NamedKey::Function(number) => VIRTUAL_KEY(VK_F1.0 + u16::from(number.max(1)) - 1),
    }
}

/// Arrow and navigation keys share codes with the number pad and need a flag to differ.
fn key_flags(key: VIRTUAL_KEY) -> KEYBD_EVENT_FLAGS {
    let is_extended = [
        VK_DELETE, VK_LEFT, VK_RIGHT, VK_UP, VK_DOWN, VK_HOME, VK_END, VK_PRIOR, VK_NEXT, VK_LWIN,
    ]
    .contains(&key);
    if is_extended {
        KEYEVENTF_EXTENDEDKEY
    } else {
        KEYBD_EVENT_FLAGS(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pixels_map_onto_the_whole_desktop() {
        // A second monitor left of the main one makes the desktop start below zero.
        assert_eq!(to_absolute(-1920.0, -1920, 3840), 0);
        assert_eq!(to_absolute(1919.0, -1920, 3840), 65_535);
    }
}
