//! X11: window lists, screenshots (Composite), input (XTEST) and focus.
//!
//! X11 asks the user nothing before one app controls another, so the daemon's approvals and
//! [`crate::blocked_reason`] are the only gate. Positions are pixels of the root window.

use std::time::{Duration, Instant};

use x11rb::connection::Connection;
use x11rb::cookie::{Cookie, VoidCookie};
use x11rb::errors::ConnectionError;
use x11rb::protocol::composite::ConnectionExt as _;
use x11rb::protocol::screensaver::ConnectionExt as _;
use x11rb::protocol::xproto::{
    Atom, AtomEnum, BUTTON_PRESS_EVENT, BUTTON_RELEASE_EVENT, ClientMessageEvent,
    ConnectionExt as _, Drawable, EventMask, ImageFormat, ImageOrder, KEY_PRESS_EVENT,
    KEY_RELEASE_EVENT, KeyButMask, Keycode, MOTION_NOTIFY_EVENT, MapState, Window,
};
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;
use x11rb::x11_utils::TryParse;

use super::keysyms;
use crate::RunningApp;
use crate::act::{MouseButton, wheel_notches};
use crate::image::{Pixels, join_windows};
use crate::keys::{Key, KeyPress};
use crate::view::ScreenRect;

/// How long an app may take to come to the front.
const ACTIVATION_TIMEOUT: Duration = Duration::from_secs(2);
/// Lets apps read a changed keyboard mapping before and after a key that uses it.
const MAPPING_SETTLE: Duration = Duration::from_millis(30);
/// Longest window property read, in 32-bit units.
const MAX_PROPERTY_LENGTH: u32 = 4096;
/// Levels between a window manager's frame and the app's window in it.
const MAX_FRAME_DEPTH: usize = 3;
/// The app ID of this process's own windows, whatever their class says, so they stay blocked.
const OWN_APP_ID: &str = "KingsCode";

/// A connection to the X server.
pub(super) struct Display {
    connection: RustConnection,
    screen: usize,
    root: Window,
}

/// A window directly on the screen.
struct TopLevel {
    /// The window manager's frame, or the app's own window when it has none.
    outer: Window,
    app_id: Option<String>,
    frame: ScreenRect,
}

/// An app's window as its accessibility data needs it.
pub(super) struct AppWindow {
    pub title: String,
    pub process_id: Option<u32>,
    pub frame: ScreenRect,
}

type Request<'a, R> = Result<Cookie<'a, RustConnection, R>, ConnectionError>;

fn reply<R: TryParse>(request: Request<'_, R>) -> Option<R> {
    match request {
        Ok(cookie) => cookie.reply().ok(),
        Err(_) => None,
    }
}

fn check(request: Result<VoidCookie<'_, RustConnection>, ConnectionError>) -> Result<(), String> {
    match request {
        Ok(cookie) => match cookie.check() {
            Ok(()) => Ok(()),
            Err(err) => Err(format!("The X server refused: {err}")),
        },
        Err(err) => Err(format!("The X server refused: {err}")),
    }
}

impl Display {
    pub fn open() -> Result<Self, String> {
        let (connection, screen) = match x11rb::connect(None) {
            Ok(opened) => opened,
            Err(err) => return Err(format!("The X server is not reachable: {err}")),
        };
        let Some(root) = connection.setup().roots.get(screen).map(|found| found.root) else {
            return Err("The X server has no screen.".to_string());
        };
        Ok(Display {
            connection,
            screen,
            root,
        })
    }

    fn atom(&self, name: &str) -> Atom {
        match reply(self.connection.intern_atom(false, name.as_bytes())) {
            Some(atom) => atom.atom,
            // Properties named 0 do not exist, so they read as absent.
            None => x11rb::NONE,
        }
    }

    /// A property made of 32-bit numbers; empty when the window has none.
    fn numbers(&self, window: Window, property: Atom) -> Vec<u32> {
        let found = reply(self.connection.get_property(
            false,
            window,
            property,
            AtomEnum::ANY,
            0,
            MAX_PROPERTY_LENGTH,
        ));
        match found.as_ref().and_then(|found| found.value32()) {
            Some(values) => values.collect(),
            None => Vec::new(),
        }
    }

    fn text(&self, window: Window, property: Atom) -> Option<String> {
        let found = reply(self.connection.get_property(
            false,
            window,
            property,
            AtomEnum::ANY,
            0,
            MAX_PROPERTY_LENGTH,
        ));
        match found {
            Some(found) if !found.value.is_empty() => {
                Some(String::from_utf8_lossy(&found.value).into_owned())
            }
            _ => None,
        }
    }

    fn process_id(&self, window: Window) -> Option<u32> {
        self.numbers(window, self.atom("_NET_WM_PID"))
            .first()
            .copied()
    }

    /// The app a window belongs to: its class, or that of the window it was opened for.
    fn app_of(&self, window: Window) -> Option<String> {
        if self.process_id(window) == Some(std::process::id()) {
            return Some(OWN_APP_ID.to_string());
        }
        if let Some(class) = self.class(window) {
            return Some(class);
        }
        match self
            .numbers(window, AtomEnum::WM_TRANSIENT_FOR.into())
            .first()
        {
            Some(owner) if *owner != window => self.class(*owner),
            _ => None,
        }
    }

    /// `WM_CLASS` holds an instance name and a class name, each ended by a zero byte.
    fn class(&self, window: Window) -> Option<String> {
        match self.text(window, AtomEnum::WM_CLASS.into()) {
            Some(text) => text
                .split('\0')
                .nth(1)
                .filter(|class| !class.is_empty())
                .map(str::to_string),
            None => None,
        }
    }

    /// Windows of apps as the window manager lists them, bottom to top, hidden ones included.
    fn client_windows(&self) -> Vec<Window> {
        self.numbers(self.root, self.atom("_NET_CLIENT_LIST_STACKING"))
    }

    fn is_hidden(&self, window: Window) -> bool {
        let hidden = self.atom("_NET_WM_STATE_HIDDEN");
        self.numbers(window, self.atom("_NET_WM_STATE"))
            .contains(&hidden)
    }

    /// The app's window inside a window manager's frame.
    fn client_inside(&self, window: Window, clients: &[Window], depth: usize) -> Option<Window> {
        if clients.contains(&window) {
            return Some(window);
        }
        if depth == 0 {
            return None;
        }
        match reply(self.connection.query_tree(window)) {
            Some(tree) => tree
                .children
                .into_iter()
                .find_map(|child| self.client_inside(child, clients, depth - 1)),
            None => None,
        }
    }

    /// The app owning a window that is directly on the screen. Menus and tooltips are not in
    /// the window manager's list and name their app themselves.
    fn app_of_top_level(&self, outer: Window, clients: &[Window]) -> Option<String> {
        match self.client_inside(outer, clients, MAX_FRAME_DEPTH) {
            Some(client) => self.app_of(client),
            None => self.app_of(outer),
        }
    }

    /// Every window showing on the screen, bottom to top.
    fn top_levels(&self) -> Vec<TopLevel> {
        let clients = self.client_windows();
        let Some(tree) = reply(self.connection.query_tree(self.root)) else {
            return Vec::new();
        };
        let mut windows = Vec::new();
        for outer in tree.children {
            let is_viewable = matches!(
                reply(self.connection.get_window_attributes(outer)),
                Some(attributes) if attributes.map_state == MapState::VIEWABLE
            );
            if !is_viewable {
                continue;
            }
            let Some(geometry) = reply(self.connection.get_geometry(outer)) else {
                continue;
            };
            let border = f64::from(geometry.border_width) * 2.0;
            windows.push(TopLevel {
                outer,
                app_id: self.app_of_top_level(outer, &clients),
                frame: ScreenRect {
                    x: f64::from(geometry.x),
                    y: f64::from(geometry.y),
                    width: f64::from(geometry.width) + border,
                    height: f64::from(geometry.height) + border,
                },
            });
        }
        windows
    }

    pub fn running_apps(&self) -> Vec<RunningApp> {
        let skip_taskbar = self.atom("_NET_WM_STATE_SKIP_TASKBAR");
        let state = self.atom("_NET_WM_STATE");
        let frontmost = self.active_app();
        let mut apps: Vec<RunningApp> = Vec::new();
        for window in self.client_windows() {
            // Panels, docks and the desktop itself.
            if self.numbers(window, state).contains(&skip_taskbar) {
                continue;
            }
            let Some(app_id) = self.app_of(window) else {
                continue;
            };
            let hidden = self.is_hidden(window);
            if let Some(known) = apps.iter_mut().find(|app| app.app_id == app_id) {
                known.hidden &= hidden;
                continue;
            }
            apps.push(RunningApp {
                name: app_id.clone(),
                frontmost: frontmost.as_deref() == Some(app_id.as_str()),
                app_id,
                hidden,
            });
        }
        apps
    }

    /// The app's windows with their titles, for finding them on the accessibility bus.
    pub fn app_windows(&self, app_id: &str) -> Vec<AppWindow> {
        let mut windows = Vec::new();
        for window in self.client_windows() {
            if self.app_of(window).as_deref() != Some(app_id) {
                continue;
            }
            let (Some(geometry), Some(origin)) = (
                reply(self.connection.get_geometry(window)),
                reply(
                    self.connection
                        .translate_coordinates(window, self.root, 0, 0),
                ),
            ) else {
                continue;
            };
            let title = match self.text(window, self.atom("_NET_WM_NAME")) {
                Some(title) => title,
                None => match self.text(window, AtomEnum::WM_NAME.into()) {
                    Some(title) => title,
                    None => String::new(),
                },
            };
            windows.push(AppWindow {
                title,
                process_id: self.process_id(window),
                frame: ScreenRect {
                    x: f64::from(origin.dst_x),
                    y: f64::from(origin.dst_y),
                    width: f64::from(geometry.width),
                    height: f64::from(geometry.height),
                },
            });
        }
        windows
    }

    /// Draws the app's windows, and only them, on one image.
    pub fn capture(&self, app_id: &str) -> Result<(ScreenRect, Pixels), String> {
        let compositor = self.atom(&format!("_NET_WM_CM_S{}", self.screen));
        let has_compositor = matches!(
            reply(self.connection.get_selection_owner(compositor)),
            Some(owner) if owner.owner != x11rb::NONE
        );
        // The extension refuses other requests until a client has said which version it speaks.
        let _ = reply(self.connection.composite_query_version(0, 4));
        let top_levels = self.top_levels();
        let mut images = Vec::new();
        for (index, window) in top_levels.iter().enumerate() {
            if window.app_id.as_deref() != Some(app_id) {
                continue;
            }
            let stored = if has_compositor {
                self.stored_pixels(window)
            } else {
                None
            };
            let image = match stored {
                Some(pixels) => Some((window.frame, pixels)),
                None => {
                    let above = top_levels.iter().skip(index + 1);
                    self.visible_pixels(window, above.map(|other| &other.frame))
                }
            };
            images.extend(image);
        }
        match join_windows(&images) {
            Some(joined) => Ok(joined),
            None => Err(
                "The app has no window on screen. It may be minimized, on another workspace, or not running."
                    .to_string(),
            ),
        }
    }

    /// A window's own contents, complete even where other windows cover it. Only exists while
    /// a compositor runs.
    fn stored_pixels(&self, window: &TopLevel) -> Option<Pixels> {
        let Ok(pixmap) = self.connection.generate_id() else {
            return None;
        };
        let named = self
            .connection
            .composite_name_window_pixmap(window.outer, pixmap);
        if check(named).is_err() {
            return None;
        }
        let size = (window.frame.width as u16, window.frame.height as u16);
        let pixels = self.read_pixels(pixmap, (0, 0), size);
        let _ = check(self.connection.free_pixmap(pixmap));
        pixels
    }

    /// What the screen shows of a window, with the parts under other windows left empty.
    fn visible_pixels<'a>(
        &self,
        window: &TopLevel,
        above: impl Iterator<Item = &'a ScreenRect>,
    ) -> Option<(ScreenRect, Pixels)> {
        let Some(screen) = reply(self.connection.get_geometry(self.root)) else {
            return None;
        };
        let screen = ScreenRect {
            x: 0.0,
            y: 0.0,
            width: f64::from(screen.width),
            height: f64::from(screen.height),
        };
        let Some(visible) = window.frame.intersection(&screen) else {
            return None;
        };
        // Never read the root desktop. The stacking order can change between
        // enumeration and capture, exposing a newly opened window.
        let start = (
            (visible.x - window.frame.x) as i16,
            (visible.y - window.frame.y) as i16,
        );
        let size = (visible.width as u16, visible.height as u16);
        let Some(mut pixels) = self.read_pixels(window.outer, start, size) else {
            return None;
        };
        for covered in above.filter_map(|other| other.intersection(&visible)) {
            let empty = Pixels::new(covered.width as u32, covered.height as u32);
            let left = (covered.x - visible.x) as i32;
            pixels.draw(&empty, left, (covered.y - visible.y) as i32);
        }
        Some((visible, pixels))
    }

    fn read_pixels(
        &self,
        drawable: Drawable,
        (x, y): (i16, i16),
        (width, height): (u16, u16),
    ) -> Option<Pixels> {
        if u64::from(width) * u64::from(height) > crate::image::MAX_PIXELS {
            return None;
        }
        let Some(image) = reply(self.connection.get_image(
            ImageFormat::Z_PIXMAP,
            drawable,
            x,
            y,
            width,
            height,
            u32::MAX,
        )) else {
            return None;
        };
        let setup = self.connection.setup();
        let is_bgrx = matches!(image.depth, 24 | 32)
            && setup.image_byte_order == ImageOrder::LSB_FIRST
            && setup
                .pixmap_formats
                .iter()
                .any(|format| format.depth == image.depth && format.bits_per_pixel == 32);
        if !is_bgrx {
            return None;
        }
        Pixels::from_bgrx(u32::from(width), u32::from(height), &image.data)
    }

    /// The app with the keyboard.
    fn active_app(&self) -> Option<String> {
        match self
            .numbers(self.root, self.atom("_NET_ACTIVE_WINDOW"))
            .first()
        {
            Some(window) if *window != x11rb::NONE => self.app_of(*window),
            _ => None,
        }
    }

    pub fn has_focus(&self, app_id: &str) -> bool {
        self.active_app().as_deref() == Some(app_id)
    }

    /// Brings a normal (non-skip-taskbar) window belonging to `pid` to the front via EWMH.
    pub fn activate_pid(&self, pid: u32) -> Result<(), String> {
        let skip_taskbar = self.atom("_NET_WM_STATE_SKIP_TASKBAR");
        let state = self.atom("_NET_WM_STATE");
        let Some(window) = self.client_windows().into_iter().rev().find(|window| {
            self.process_id(*window) == Some(pid)
                && !self.numbers(*window, state).contains(&skip_taskbar)
        }) else {
            return Err("No window open for process.".to_string());
        };
        let message =
            ClientMessageEvent::new(32, window, self.atom("_NET_ACTIVE_WINDOW"), [2, 0, 0, 0, 0]);
        let sent = self.connection.send_event(
            false,
            self.root,
            EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY,
            message,
        );
        check(sent)
    }

    /// Brings the app to the front and waits until it has the keyboard.
    pub fn activate(&self, app_id: &str) -> Result<(), String> {
        if self.has_focus(app_id) {
            return Ok(());
        }
        // The last one is the topmost.
        let Some(window) = self
            .client_windows()
            .into_iter()
            .rev()
            .find(|window| self.app_of(*window).as_deref() == Some(app_id))
        else {
            return Err("The app has no window open.".to_string());
        };
        // Source 2 means a tool acting for the user, which window managers do not hold back.
        let message =
            ClientMessageEvent::new(32, window, self.atom("_NET_ACTIVE_WINDOW"), [2, 0, 0, 0, 0]);
        let sent = self.connection.send_event(
            false,
            self.root,
            EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY,
            message,
        );
        if let Err(message) = check(sent) {
            return Err(message);
        }
        let deadline = Instant::now() + ACTIVATION_TIMEOUT;
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(15));
            if self.has_focus(app_id) {
                return Ok(());
            }
        }
        Err("The app could not be brought to the front.".to_string())
    }

    /// Whether the topmost window at a point is the app's.
    pub fn owns_point(&self, app_id: &str, x: f64, y: f64) -> bool {
        let (x, y) = (x.round() as i16, y.round() as i16);
        let found = reply(
            self.connection
                .translate_coordinates(self.root, self.root, x, y),
        );
        match found {
            Some(found) if found.child != x11rb::NONE => {
                let clients = self.client_windows();
                self.app_of_top_level(found.child, &clients).as_deref() == Some(app_id)
            }
            _ => false,
        }
    }

    /// When any input last happened. X11 counts KingsCode's own input too.
    pub fn last_input_at(&self) -> Option<Instant> {
        match reply(self.connection.screensaver_query_info(self.root)) {
            Some(info) => {
                let idle = Duration::from_millis(u64::from(info.ms_since_user_input));
                Instant::now().checked_sub(idle)
            }
            None => None,
        }
    }

    fn send_input(&self, event: u8, detail: u8, x: i16, y: i16) -> Result<(), String> {
        let sent = self
            .connection
            .xtest_fake_input(event, detail, 0, self.root, x, y, 0);
        check(sent)
    }

    pub fn move_pointer(&self, x: f64, y: f64) -> Result<(), String> {
        self.send_input(MOTION_NOTIFY_EVENT, 0, x.round() as i16, y.round() as i16)
    }

    /// Presses or releases a button where the pointer is.
    pub fn pointer_button(&self, button: MouseButton, pressed: bool) -> Result<(), String> {
        let button = match button {
            MouseButton::Left => 1,
            MouseButton::Middle => 2,
            MouseButton::Right => 3,
        };
        let event = if pressed {
            BUTTON_PRESS_EVENT
        } else {
            BUTTON_RELEASE_EVENT
        };
        self.send_input(event, button, 0, 0)
    }

    /// X11 has buttons for the wheel: 4 up, 5 down, 6 left, 7 right, one press per notch.
    pub fn scroll(&self, lines_down: i32, lines_right: i32) -> Result<(), String> {
        for (lines, back, forward) in [(lines_down, 4, 5), (lines_right, 6, 7)] {
            let notches = wheel_notches(lines);
            let button = if notches < 0 { back } else { forward };
            for _ in 0..notches.abs() {
                let pressed = self.send_input(BUTTON_PRESS_EVENT, button, 0, 0);
                let released = self.send_input(BUTTON_RELEASE_EVENT, button, 0, 0);
                if let Err(message) = pressed.and(released) {
                    return Err(message);
                }
            }
        }
        Ok(())
    }

    fn keyboard(&self) -> Result<Keyboard, String> {
        let setup = self.connection.setup();
        let first_keycode = setup.min_keycode;
        let count = (setup.max_keycode - first_keycode).saturating_add(1);
        let mapping = reply(self.connection.get_keyboard_mapping(first_keycode, count));
        let state = reply(self.connection.query_pointer(self.root));
        let (Some(mapping), Some(state)) = (mapping, state) else {
            return Err("The X server did not describe the keyboard.".to_string());
        };
        let modifiers = u16::from(state.mask);
        Ok(Keyboard {
            first_keycode,
            keysyms_per_keycode: usize::from(mapping.keysyms_per_keycode.max(1)),
            keysyms: mapping.keysyms,
            // XKB reports the current layout in these two bits.
            layout: usize::from((modifiers >> 13) & 3),
            has_caps_lock: modifiers & u16::from(KeyButMask::LOCK) != 0,
        })
    }

    /// Presses keys in order and lets them go in reverse.
    fn press_together(&self, keycodes: &[Keycode]) -> Result<(), String> {
        let mut result = Ok(());
        for keycode in keycodes {
            result = result.and(self.send_input(KEY_PRESS_EVENT, *keycode, 0, 0));
        }
        // Every key is let go even when a press failed.
        for keycode in keycodes.iter().rev() {
            result = result.and(self.send_input(KEY_RELEASE_EVENT, *keycode, 0, 0));
        }
        result
    }

    /// Types text. Characters missing from the keyboard layout borrow an unused key.
    pub fn type_text(&self, text: &str) -> Result<(), String> {
        let keyboard = match self.keyboard() {
            Ok(keyboard) => keyboard,
            Err(message) => return Err(message),
        };
        let shift = keyboard.find_anywhere(keysyms::SHIFT);
        for character in text.chars() {
            let keysym = keysyms::for_character(character);
            let typed = match (keyboard.find_character(character, false), shift) {
                (Some((keycode, false)), _) => self.press_together(&[keycode]),
                (Some((keycode, true)), Some(shift)) => self.press_together(&[shift, keycode]),
                _ => self.type_with_spare_key(&keyboard, keysym),
            };
            if let Err(message) = typed {
                return Err(message);
            }
        }
        Ok(())
    }

    fn type_with_spare_key(&self, keyboard: &Keyboard, keysym: u32) -> Result<(), String> {
        let Some(keycode) = keyboard.spare_keycode() else {
            return Err("The keyboard layout cannot type one of the characters.".to_string());
        };
        let per_keycode = keyboard.keysyms_per_keycode as u8;
        let set_key = |keysym: u32| {
            let keysyms = vec![keysym; keyboard.keysyms_per_keycode];
            check(
                self.connection
                    .change_keyboard_mapping(1, keycode, per_keycode, &keysyms),
            )
        };
        if let Err(message) = set_key(keysym) {
            return Err(message);
        }
        std::thread::sleep(MAPPING_SETTLE);
        let typed = self.press_together(&[keycode]);
        std::thread::sleep(MAPPING_SETTLE);
        typed.and(set_key(0))
    }

    pub fn press_key(&self, press: &KeyPress) -> Result<(), String> {
        let keyboard = match self.keyboard() {
            Ok(keyboard) => keyboard,
            Err(message) => return Err(message),
        };
        let mut held = keysyms::for_modifiers(press);
        let is_shortcut = press.modifiers.control || press.modifiers.alt || press.modifiers.command;
        let keycode = match press.key {
            Key::Named(named) => keyboard.find_anywhere(keysyms::for_named_key(named)),
            Key::Character(character) => match keyboard.find_character(character, is_shortcut) {
                Some((keycode, needs_shift)) => {
                    if needs_shift && !press.modifiers.shift {
                        held.push(keysyms::SHIFT);
                    }
                    Some(keycode)
                }
                // Shortcuts use the Latin letters even while another layout is active.
                None => keyboard.find_anywhere(keysyms::for_character(character)),
            },
        };
        let mut keycodes = Vec::new();
        for modifier in held {
            match keyboard.find_anywhere(modifier) {
                Some(modifier) => keycodes.push(modifier),
                None => return Err("The keyboard layout lacks a modifier key.".to_string()),
            }
        }
        match keycode {
            Some(keycode) => keycodes.push(keycode),
            None => return Err("That key is not on this keyboard layout.".to_string()),
        }
        let pressed = self.press_together(&keycodes);
        let _ = self.connection.sync();
        pressed
    }
}

/// Which key types what. Each key has a row of keysyms: plain and with Shift, per layout.
struct Keyboard {
    first_keycode: Keycode,
    keysyms_per_keycode: usize,
    keysyms: Vec<u32>,
    layout: usize,
    has_caps_lock: bool,
}

impl Keyboard {
    fn rows(&self) -> impl Iterator<Item = (Keycode, &[u32])> {
        self.keysyms
            .chunks(self.keysyms_per_keycode)
            .enumerate()
            .map(move |(index, row)| (self.first_keycode.saturating_add(index as u8), row))
    }

    /// The key typing a character in the current layout, and whether it needs Shift. Caps Lock
    /// flips Shift for letters when typing, but not in a shortcut: with Caps Lock on, ctrl+a must
    /// stay ctrl+a.
    fn find_character(&self, character: char, is_shortcut: bool) -> Option<(Keycode, bool)> {
        let keysym = keysyms::for_character(character);
        for (column, with_shift) in [(self.layout * 2, false), (self.layout * 2 + 1, true)] {
            let found = self
                .rows()
                .find(|(_, row)| row.get(column) == Some(&keysym));
            if let Some((keycode, _)) = found {
                let is_flipped = self.has_caps_lock && !is_shortcut && character.is_alphabetic();
                return Some((keycode, with_shift != is_flipped));
            }
        }
        None
    }

    fn find_anywhere(&self, keysym: u32) -> Option<Keycode> {
        self.rows()
            .find(|(_, row)| row.contains(&keysym))
            .map(|(keycode, _)| keycode)
    }

    /// A key that types nothing.
    fn spare_keycode(&self) -> Option<Keycode> {
        self.rows()
            .filter(|(_, row)| row.iter().all(|keysym| *keysym == 0))
            .last()
            .map(|(keycode, _)| keycode)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keyboard(layout: usize, has_caps_lock: bool) -> Keyboard {
        Keyboard {
            first_keycode: 8,
            keysyms_per_keycode: 4,
            // a/A with a Cyrillic second layout, 1/! in both, an empty key.
            keysyms: vec![
                0x61, 0x41, 0x6c6, 0x6e6, //
                0x31, 0x21, 0x31, 0x21, //
                0, 0, 0, 0,
            ],
            layout,
            has_caps_lock,
        }
    }

    #[test]
    fn characters_use_the_current_layout_and_shift() {
        let latin = keyboard(0, false);
        assert_eq!(latin.find_character('a', false), Some((8, false)));
        assert_eq!(latin.find_character('A', false), Some((8, true)));
        assert_eq!(latin.find_character('!', false), Some((9, true)));
        assert_eq!(latin.find_character('é', false), None);
        assert_eq!(keyboard(1, false).find_character('a', false), None);
        assert_eq!(latin.spare_keycode(), Some(10));
    }

    #[test]
    fn caps_lock_flips_shift_for_typed_letters_only() {
        let locked = keyboard(0, true);
        assert_eq!(locked.find_character('a', false), Some((8, true)));
        assert_eq!(locked.find_character('A', false), Some((8, false)));
        assert_eq!(locked.find_character('1', false), Some((9, false)));
        assert_eq!(locked.find_character('a', true), Some((8, false)));
    }
}
