//! Wayland: the desktop's own screen-sharing and remote-control portal.
//!
//! The user picks the window to share in a dialog of the desktop, and KingsCode gets only that
//! window. Positions are units of that shared window. Frames come through PipeWire; the
//! `gst-launch-1.0` program decodes them, so KingsCode does not have to link PipeWire, which
//! would stop it from starting on computers without it.

use std::collections::HashMap;
use std::io::Read as _;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak, mpsc};
use std::time::{Duration, Instant};

use serde::Serialize;
use zbus::blocking::connection::Builder;
use zbus::blocking::{Connection, MessageIterator};
use zbus::zvariant::{DynamicType, OwnedFd, OwnedObjectPath, OwnedValue, Value};

use super::atspi::{AccessibilityBus, AccessibleApp, read_reply};
use super::keysyms;
use crate::act::{MouseButton, wheel_notches};
use crate::image::Pixels;
use crate::keys::{Key, KeyPress};
use crate::view::ScreenRect;
use crate::{CaptureSession, RunningApp};

const PORTAL: &str = "org.freedesktop.portal.Desktop";
const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
const SCREEN_CAST: &str = "org.freedesktop.portal.ScreenCast";
const REMOTE_DESKTOP: &str = "org.freedesktop.portal.RemoteDesktop";

/// Portal source type "window".
const WINDOW_SOURCE: u32 = 2;
/// Portal device types "keyboard" and "pointer".
const KEYBOARD_AND_POINTER: u32 = 1 | 2;

/// How long the user has to answer the desktop's sharing dialog.
const DIALOG_TIMEOUT: Duration = Duration::from_secs(120);
const CALL_TIMEOUT: Duration = Duration::from_secs(10);
const FRAME_TIMEOUT: Duration = Duration::from_secs(10);
/// How far a window's own idea of its size may be from the shared one, in pixels.
const SIZE_TOLERANCE: f64 = 2.0;

const FRAME_PROGRAM: &str = "gst-launch-1.0";
const SHARING_ENDED: &str =
    "The window is no longer shared. Take a new snapshot to ask the user again.";

/// Programs that run other programs: the executable says nothing about the app.
const LAUNCHERS: &[&str] = &[
    "bwrap",
    "electron",
    "gjs",
    "java",
    "node",
    "perl",
    "python",
    "xdg-dbus-proxy",
];

/// The window being shared. Only one at a time: one agent uses one app at a time.
static SHARE: Mutex<Option<Share>> = Mutex::new(None);
/// Counts calls to [`release`], so a dialog answered after one does not start sharing.
static RELEASES: AtomicU64 = AtomicU64::new(0);
static NEXT_TOKEN: AtomicU64 = AtomicU64::new(0);

fn current_share() -> MutexGuard<'static, Option<Share>> {
    match SHARE.lock() {
        Ok(share) => share,
        Err(poisoned) => poisoned.into_inner(),
    }
}

pub(super) fn unsupported_reason() -> Option<String> {
    let portal = match Portal::connect() {
        Ok(portal) => portal,
        Err(message) => return Some(message),
    };
    let sources = match portal.property(SCREEN_CAST, "AvailableSourceTypes") {
        Some(sources) => sources,
        None => 0,
    };
    portal.close();
    if sources & WINDOW_SOURCE == 0 {
        return Some("This desktop cannot share a single window with an app.".to_string());
    }
    let has_frame_program = Command::new(FRAME_PROGRAM)
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    if has_frame_program {
        None
    } else {
        Some(
            "Screenshots need GStreamer and its PipeWire plugin. Install your system's GStreamer tools and PipeWire GStreamer packages."
                .to_string(),
        )
    }
}

pub(super) fn limitation() -> String {
    let can_control = match Portal::connect() {
        Ok(portal) => {
            let can_control = portal.can_control();
            portal.close();
            can_control
        }
        Err(_) => false,
    };
    if can_control {
        "Your desktop asks which window to share, and KingsCode cannot notice when you use the mouse or keyboard yourself. Press Stop before you take over."
            .to_string()
    } else {
        "This desktop lets apps see windows but not control them, so agents can look at apps but not click or type."
            .to_string()
    }
}

/// The app behind a process on the accessibility bus: its executable's name, or what it calls
/// itself when a launcher runs it.
pub(super) fn app_id_of(process_id: u32, name: &str) -> String {
    if process_id == std::process::id() {
        return "KingsCode".to_string();
    }
    let executable = match std::fs::read_link(format!("/proc/{process_id}/exe")) {
        Ok(path) => match path.file_name() {
            Some(file_name) => file_name.to_string_lossy().into_owned(),
            None => String::new(),
        },
        Err(_) => String::new(),
    };
    app_id(&executable, name)
}

fn app_id(executable: &str, name: &str) -> String {
    // An updated app keeps running from its removed file.
    let executable = executable.trim_end_matches(" (deleted)");
    let is_launcher = LAUNCHERS
        .iter()
        .any(|launcher| executable.starts_with(launcher));
    if (executable.is_empty() || is_launcher) && !name.is_empty() {
        name.to_string()
    } else {
        executable.to_string()
    }
}

fn accessible_apps() -> Vec<AccessibleApp> {
    match AccessibilityBus::connect() {
        Some(bus) => bus.apps(),
        None => Vec::new(),
    }
}

/// Wayland does not list other apps' windows, so these are the apps on the accessibility bus.
pub(super) fn running_apps() -> Vec<RunningApp> {
    let mut apps: Vec<RunningApp> = Vec::new();
    for found in accessible_apps() {
        let app_id = app_id_of(found.process_id, &found.name);
        if app_id.is_empty() {
            continue;
        }
        if let Some(known) = apps.iter_mut().find(|app| app.app_id == app_id) {
            known.frontmost |= found.is_active;
            continue;
        }
        apps.push(RunningApp {
            name: if found.name.is_empty() {
                app_id.clone()
            } else {
                found.name
            },
            app_id,
            frontmost: found.is_active,
            hidden: false,
        });
    }
    apps
}

pub(super) fn has_focus(app_id: &str) -> Result<bool, String> {
    Ok(accessible_apps()
        .iter()
        .any(|app| app.is_active && app_id_of(app.process_id, &app.name) == app_id))
}

/// Wayland lets no app bring another to the front, so the user has to.
pub(super) fn prepare_input(app_id: &str) -> Result<(), String> {
    match current_share().as_ref() {
        Some(share) if share.app_id == app_id && share.can_control => {}
        Some(share) if share.app_id == app_id => {
            return Err("This desktop does not let KingsCode click or type.".to_string());
        }
        _ => return Err(SHARING_ENDED.to_string()),
    }
    match has_focus(app_id) {
        Ok(true) => Ok(()),
        Ok(false) => Err(
            "The app is not in front, and this desktop does not let KingsCode bring it there. Ask the user to click its window."
                .to_string(),
        ),
        Err(message) => Err(message),
    }
}

/// The size of the app's shared window, when there is one.
pub(super) fn shared_window_size(app_id: &str) -> Option<(f64, f64)> {
    match current_share().as_ref() {
        Some(share) if share.app_id == app_id => share.size,
        _ => None,
    }
}

/// Where a window's elements start in the shared window: at its corner when both have the same
/// size. Otherwise it is another window, or one shared with its shadow, whose width is unknown.
pub(super) fn window_origin(
    shared_size: Option<(f64, f64)>,
    (width, height): (f64, f64),
) -> Option<(f64, f64)> {
    match shared_size {
        Some((shared_width, shared_height))
            if (shared_width - width).abs() <= SIZE_TOLERANCE
                && (shared_height - height).abs() <= SIZE_TOLERANCE =>
        {
            Some((0.0, 0.0))
        }
        _ => None,
    }
}

/// The portal delivers pointer positions to the shared window itself.
pub(super) fn is_in_shared_window(app_id: &str, x: f64, y: f64) -> bool {
    match shared_window_size(app_id) {
        Some((width, height)) => (0.0..width).contains(&x) && (0.0..height).contains(&y),
        None => false,
    }
}

/// Ends sharing, and any sharing dialog still open.
pub(super) fn release() {
    RELEASES.fetch_add(1, Ordering::SeqCst);
    let share = current_share().take();
    if let Some(share) = share {
        // Detach the exact old share before a new thread can start. D-Bus close can block.
        std::thread::spawn(move || share.close());
    }
}

pub(super) fn capture(
    app_id: &str,
    approval: &Arc<CaptureSession>,
) -> Result<(ScreenRect, Pixels), String> {
    let is_shared = matches!(current_share().as_ref(), Some(share) if share.app_id == app_id && share.approval.ptr_eq(&Arc::downgrade(approval)));
    if !is_shared {
        // Another app's window, if one is shared.
        release();
        let releases = RELEASES.load(Ordering::SeqCst);
        let share = match Share::start(app_id, releases, approval) {
            Ok(share) => share,
            Err(message) => return Err(message),
        };
        *current_share() = Some(share);
        // Released between the user's answer and now.
        if RELEASES.load(Ordering::SeqCst) != releases {
            release();
            return Err(SHARING_ENDED.to_string());
        }
    }
    let remote = match current_share().as_ref() {
        Some(share) => share.open_video(),
        None => Err(SHARING_ENDED.to_string()),
    };
    let pixels = match remote {
        Ok((remote, stream)) => read_frame(remote, stream),
        Err(message) => Err(message),
    };
    let pixels = match pixels {
        Ok(pixels) => pixels,
        Err(message) => {
            release();
            return Err(message);
        }
    };
    let pixel_size = (f64::from(pixels.width), f64::from(pixels.height));
    let (width, height) = match current_share().as_mut() {
        Some(share) => *share.size.get_or_insert(pixel_size),
        None => return Err(SHARING_ENDED.to_string()),
    };
    let area = ScreenRect {
        x: 0.0,
        y: 0.0,
        width,
        height,
    };
    Ok((area, pixels))
}

/// Answers of the portal to one request: 0 for success, and its results.
struct Answer {
    request: String,
    code: u32,
    results: HashMap<String, OwnedValue>,
}

struct Portal {
    connection: Connection,
}

type Options<'a> = HashMap<&'a str, Value<'a>>;

impl Portal {
    fn connect() -> Result<Self, String> {
        let unavailable = |err: zbus::Error| format!("The desktop portal is unavailable: {err}");
        let builder = match Builder::session() {
            Ok(builder) => builder,
            Err(err) => return Err(unavailable(err)),
        };
        match builder.method_timeout(CALL_TIMEOUT).build() {
            Ok(connection) => Ok(Portal { connection }),
            Err(err) => Err(unavailable(err)),
        }
    }

    fn close(self) {
        // Nothing is left to do for a connection that does not close.
        let _ = self.connection.close();
    }

    fn property(&self, interface: &str, name: &str) -> Option<u32> {
        let value: Option<OwnedValue> = read_reply(self.connection.call_method(
            Some(PORTAL),
            PORTAL_PATH,
            Some("org.freedesktop.DBus.Properties"),
            "Get",
            &(interface, name),
        ));
        match value.as_deref() {
            Some(Value::U32(number)) => Some(*number),
            _ => None,
        }
    }

    fn can_control(&self) -> bool {
        matches!(
            self.property(REMOTE_DESKTOP, "AvailableDeviceTypes"),
            Some(devices) if devices & KEYBOARD_AND_POINTER == KEYBOARD_AND_POINTER
        )
    }

    /// Starts listening for answers. Ends when the connection closes.
    fn listen(&self) -> Result<mpsc::Receiver<Answer>, String> {
        let answers = match MessageIterator::for_match_rule(
            "type='signal',interface='org.freedesktop.portal.Request',member='Response'",
            &self.connection,
            None,
        ) {
            Ok(answers) => answers,
            Err(err) => return Err(format!("The desktop portal is unavailable: {err}")),
        };
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            for message in answers {
                let Ok(message) = message else {
                    return;
                };
                let request = match message.header().path() {
                    Some(path) => path.to_string(),
                    None => continue,
                };
                let body = message.body();
                let contents = body.deserialize::<(u32, HashMap<String, OwnedValue>)>();
                let Ok((code, results)) = contents else {
                    continue;
                };
                let answer = Answer {
                    request,
                    code,
                    results,
                };
                if sender.send(answer).is_err() {
                    return;
                }
            }
        });
        Ok(receiver)
    }

    /// Calls a portal method that answers later, and waits for the answer. Gives up when
    /// [`release`] is called meanwhile.
    fn request<B>(
        &self,
        answers: &mpsc::Receiver<Answer>,
        releases: u64,
        interface: &str,
        method: &str,
        token: &str,
        arguments: &B,
    ) -> Result<HashMap<String, OwnedValue>, String>
    where
        B: Serialize + DynamicType,
    {
        let called = self.connection.call_method(
            Some(PORTAL),
            PORTAL_PATH,
            Some(interface),
            method,
            arguments,
        );
        if let Err(err) = called {
            return Err(format!("The desktop refused to share a window: {err}"));
        }
        let deadline = Instant::now() + DIALOG_TIMEOUT;
        while Instant::now() < deadline {
            if RELEASES.load(Ordering::SeqCst) != releases {
                return Err("The user stopped computer use.".to_string());
            }
            match answers.recv_timeout(Duration::from_millis(250)) {
                Ok(answer) if answer.request.ends_with(&format!("/{token}")) => {
                    return if answer.code == 0 {
                        Ok(answer.results)
                    } else {
                        Err("The user did not share a window.".to_string())
                    };
                }
                Ok(_) | Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err("The desktop portal closed the connection.".to_string());
                }
            }
        }
        Err("The user did not answer the desktop's sharing dialog.".to_string())
    }
}

/// A name for a portal object, unique in this process.
fn new_token() -> String {
    let number = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
    format!("kingscode_{}_{number}", std::process::id())
}

/// One window the user shares.
struct Share {
    approval: Weak<CaptureSession>,
    portal: Portal,
    session: OwnedObjectPath,
    app_id: String,
    /// The PipeWire node showing the window.
    stream: u32,
    /// In the window's own units, which are larger than pixels on scaled screens.
    size: Option<(f64, f64)>,
    can_control: bool,
}

impl Share {
    /// Asks the user, through the desktop, for a window.
    fn start(app_id: &str, releases: u64, approval: &Arc<CaptureSession>) -> Result<Self, String> {
        let portal = match Portal::connect() {
            Ok(portal) => portal,
            Err(message) => return Err(message),
        };
        match open_session(&portal, releases, approval) {
            Ok(opened) => Ok(Share {
                approval: Arc::downgrade(approval),
                portal,
                session: opened.session,
                app_id: app_id.to_string(),
                stream: opened.stream,
                size: opened.size,
                can_control: opened.can_control,
            }),
            Err(message) => {
                // Closing the connection also closes its dialog.
                portal.close();
                Err(message)
            }
        }
    }

    fn close(self) {
        let _ = self.portal.connection.call_method(
            Some(PORTAL),
            self.session.as_str(),
            Some("org.freedesktop.portal.Session"),
            "Close",
            &(),
        );
        self.portal.close();
    }

    /// A new connection to the desktop's video, and the node to read. Each can be used once.
    fn open_video(&self) -> Result<(OwnedFd, u32), String> {
        let remote: Option<OwnedFd> = read_reply(self.portal.connection.call_method(
            Some(PORTAL),
            PORTAL_PATH,
            Some(SCREEN_CAST),
            "OpenPipeWireRemote",
            &(&self.session, Options::new()),
        ));
        match remote {
            Some(remote) => Ok((remote, self.stream)),
            None => Err(SHARING_ENDED.to_string()),
        }
    }

    fn send_input<B>(&self, method: &str, arguments: &B) -> Result<(), String>
    where
        B: Serialize + DynamicType,
    {
        let sent = self.portal.connection.call_method(
            Some(PORTAL),
            PORTAL_PATH,
            Some(REMOTE_DESKTOP),
            method,
            arguments,
        );
        match sent {
            Ok(_) => Ok(()),
            Err(err) => Err(format!("The desktop refused the input: {err}")),
        }
    }

    fn send_key(&self, keysym: u32, pressed: bool) -> Result<(), String> {
        self.send_input(
            "NotifyKeyboardKeysym",
            &(
                &self.session,
                Options::new(),
                keysym as i32,
                u32::from(pressed),
            ),
        )
    }
}

struct OpenedSession {
    session: OwnedObjectPath,
    stream: u32,
    size: Option<(f64, f64)>,
    can_control: bool,
}

/// Goes through the portal's steps: a session, what it may do, and the user's choice.
fn open_session(
    portal: &Portal,
    releases: u64,
    approval: &CaptureSession,
) -> Result<OpenedSession, String> {
    let answers = match portal.listen() {
        Ok(answers) => answers,
        Err(message) => return Err(message),
    };
    let can_control = portal.can_control();
    let main_interface = if can_control {
        REMOTE_DESKTOP
    } else {
        SCREEN_CAST
    };
    // RemoteDesktop owns persistence for combined capture and input sessions.
    let minimum_version = if can_control { 2 } else { 4 };
    let mut persistence = Options::new();
    if portal
        .property(main_interface, "version")
        .is_some_and(|version| version >= minimum_version)
    {
        persistence.insert("persist_mode", Value::from(1_u32));
        if let Ok(mut saved) = approval.restore_token.lock()
            && let Some(token) = saved.take()
        {
            persistence.insert("restore_token", Value::from(token));
        }
    }
    let token = new_token();
    let options = Options::from([
        ("handle_token", Value::from(token.clone())),
        ("session_handle_token", Value::from(new_token())),
    ]);
    let created = portal.request(
        &answers,
        releases,
        main_interface,
        "CreateSession",
        &token,
        &options,
    );
    let session = match created {
        Ok(results) => match results.get("session_handle").and_then(session_path) {
            Some(session) => session,
            None => return Err("The desktop did not start a sharing session.".to_string()),
        },
        Err(message) => return Err(message),
    };
    if can_control {
        let token = new_token();
        let mut options = Options::from([
            ("handle_token", Value::from(token.clone())),
            ("types", Value::from(KEYBOARD_AND_POINTER)),
        ]);
        options.extend(persistence.drain());
        let selected = portal.request(
            &answers,
            releases,
            REMOTE_DESKTOP,
            "SelectDevices",
            &token,
            &(&session, options),
        );
        if let Err(message) = selected {
            return Err(message);
        }
    }
    let token = new_token();
    let mut options = Options::from([
        ("handle_token", Value::from(token.clone())),
        ("types", Value::from(WINDOW_SOURCE)),
        ("multiple", Value::from(false)),
    ]);
    options.extend(persistence);
    let selected = portal.request(
        &answers,
        releases,
        SCREEN_CAST,
        "SelectSources",
        &token,
        &(&session, options),
    );
    if let Err(message) = selected {
        return Err(message);
    }
    let token = new_token();
    let options = Options::from([("handle_token", Value::from(token.clone()))]);
    let started = portal.request(
        &answers,
        releases,
        main_interface,
        "Start",
        &token,
        &(&session, "", options),
    );
    let results = match started {
        Ok(results) => results,
        Err(message) => return Err(message),
    };
    let Some((stream, size)) = results.get("streams").and_then(|value| first_stream(value)) else {
        return Err("The user did not share a window.".to_string());
    };
    if let Some(Value::Str(token)) = results.get("restore_token").map(|value| &**value)
        && let Ok(mut saved) = approval.restore_token.lock()
    {
        *saved = Some(token.as_str().to_owned());
    }
    // The user can allow seeing the window but not controlling it.
    let granted = match results.get("devices").map(|value| &**value) {
        Some(Value::U32(devices)) => *devices,
        _ => 0,
    };
    Ok(OpenedSession {
        session,
        stream,
        size,
        can_control: can_control && granted & KEYBOARD_AND_POINTER == KEYBOARD_AND_POINTER,
    })
}

/// The portal documents the handle as an object path but sends a string.
fn session_path(value: &OwnedValue) -> Option<OwnedObjectPath> {
    match &**value {
        Value::Str(path) => OwnedObjectPath::try_from(path.as_str()).ok(),
        Value::ObjectPath(path) => Some(OwnedObjectPath::from(path.clone())),
        _ => None,
    }
}

fn without_variant<'a>(value: &'a Value<'a>) -> &'a Value<'a> {
    match value {
        Value::Value(inner) => without_variant(inner),
        other => other,
    }
}

/// Reads the first stream from `a(ua{sv})`: its PipeWire node, and its size when given.
fn first_stream(value: &Value<'_>) -> Option<(u32, Option<(f64, f64)>)> {
    let Value::Array(streams) = without_variant(value) else {
        return None;
    };
    let Some(Value::Structure(stream)) = streams.inner().first() else {
        return None;
    };
    let [Value::U32(node), Value::Dict(properties)] = stream.fields() else {
        return None;
    };
    let size = properties
        .iter()
        .find(|(name, _)| matches!(name, Value::Str(name) if name.as_str() == "size"))
        .and_then(|(_, size)| match without_variant(size) {
            Value::Structure(size) => match size.fields() {
                [Value::I32(width), Value::I32(height)] if *width > 0 && *height > 0 => {
                    Some((f64::from(*width), f64::from(*height)))
                }
                _ => None,
            },
            _ => None,
        });
    Some((*node, size))
}

/// Reads one frame of a PipeWire node.
fn read_frame(remote: OwnedFd, node: u32) -> Result<Pixels, String> {
    let spawned = Command::new(FRAME_PROGRAM)
        .arg("-q")
        // The connection is passed as the program's standard input.
        .args(["pipewiresrc", "fd=0"])
        .arg(format!("path={node}"))
        .args(["num-buffers=1", "always-copy=true"])
        .args(["!", "videoconvert", "!", "video/x-raw,format=RGBA"])
        .args(["!", "pngenc", "!", "fdsink", "fd=1"])
        .stdin(Stdio::from(std::os::fd::OwnedFd::from(remote)))
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(err) => return Err(format!("{FRAME_PROGRAM} could not be started: {err}")),
    };
    let Some(mut output) = child.stdout.take() else {
        return Err(format!("{FRAME_PROGRAM} has no output."));
    };
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut png = Vec::new();
        let read = output.read_to_end(&mut png);
        // The receiver is gone after the timeout.
        let _ = sender.send(read.map(|_| png));
    });
    let png = receiver.recv_timeout(FRAME_TIMEOUT);
    // Ends the program when it hangs; it has already ended otherwise.
    let _ = child.kill();
    let _ = child.wait();
    let decoded = match png {
        Ok(Ok(png)) => decode_png(&png),
        _ => None,
    };
    match decoded {
        Some(pixels) => Ok(pixels),
        None => Err(
            "The desktop sent no picture of the window. It may be minimized, or GStreamer's PipeWire plugin is missing."
                .to_string(),
        ),
    }
}

fn decode_png(png: &[u8]) -> Option<Pixels> {
    let mut reader = match png::Decoder::new(std::io::Cursor::new(png)).read_info() {
        Ok(reader) => reader,
        Err(_) => return None,
    };
    let Some(length) = reader.output_buffer_size() else {
        return None;
    };
    if length > crate::image::MAX_PIXELS as usize * 4 {
        return None;
    }
    let mut rgba = vec![0; length];
    match reader.next_frame(&mut rgba) {
        Ok(frame)
            if frame.color_type == png::ColorType::Rgba
                && frame.bit_depth == png::BitDepth::Eight =>
        {
            Some(Pixels {
                width: frame.width,
                height: frame.height,
                rgba,
            })
        }
        _ => None,
    }
}

/// Sends input through the current share.
fn with_share(send: impl FnOnce(&Share) -> Result<(), String>) -> Result<(), String> {
    match current_share().as_ref() {
        Some(share) => send(share),
        None => Err(SHARING_ENDED.to_string()),
    }
}

pub(super) fn move_pointer(x: f64, y: f64) -> Result<(), String> {
    with_share(|share| {
        share.send_input(
            "NotifyPointerMotionAbsolute",
            &(&share.session, Options::new(), share.stream, x, y),
        )
    })
}

pub(super) fn pointer_button(button: MouseButton, pressed: bool) -> Result<(), String> {
    // Linux input event codes.
    let code: i32 = match button {
        MouseButton::Left => 0x110,
        MouseButton::Right => 0x111,
        MouseButton::Middle => 0x112,
    };
    with_share(|share| {
        share.send_input(
            "NotifyPointerButton",
            &(&share.session, Options::new(), code, u32::from(pressed)),
        )
    })
}

pub(super) fn scroll(lines_down: i32, lines_right: i32) -> Result<(), String> {
    with_share(|share| {
        // Axis 0 is vertical, 1 horizontal.
        for (axis, lines) in [(0_u32, lines_down), (1, lines_right)] {
            let notches = wheel_notches(lines);
            if notches == 0 {
                continue;
            }
            let sent = share.send_input(
                "NotifyPointerAxisDiscrete",
                &(&share.session, Options::new(), axis, notches),
            );
            if let Err(message) = sent {
                return Err(message);
            }
        }
        Ok(())
    })
}

pub(super) fn press_key(press: &KeyPress) -> Result<(), String> {
    let mut keys = keysyms::for_modifiers(press);
    keys.push(match press.key {
        Key::Named(named) => keysyms::for_named_key(named),
        Key::Character(character) => keysyms::for_character(character),
    });
    with_share(|share| {
        let mut result = Ok(());
        for keysym in &keys {
            result = result.and(share.send_key(*keysym, true));
        }
        // Every key is let go even when a press failed.
        for keysym in keys.iter().rev() {
            result = result.and(share.send_key(*keysym, false));
        }
        result
    })
}

pub(super) fn type_text(text: &str) -> Result<(), String> {
    with_share(|share| {
        for character in text.chars() {
            let keysym = keysyms::for_character(character);
            let pressed = share.send_key(keysym, true);
            let released = share.send_key(keysym, false);
            if let Err(message) = pressed.and(released) {
                return Err(message);
            }
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apps_run_by_a_launcher_use_their_own_name() {
        assert_eq!(app_id("firefox", "Firefox"), "firefox");
        assert_eq!(app_id("gedit (deleted)", "gedit"), "gedit");
        assert_eq!(app_id("python3.12", "Tweaks"), "Tweaks");
        assert_eq!(app_id("xdg-dbus-proxy", "Bitwarden"), "Bitwarden");
        assert_eq!(app_id("", ""), "");
    }

    #[test]
    fn elements_are_placed_only_in_a_window_of_the_shared_size() {
        let shared = Some((800.0, 600.0));
        assert_eq!(window_origin(shared, (801.0, 600.0)), Some((0.0, 0.0)));
        assert_eq!(window_origin(shared, (852.0, 652.0)), None);
        assert_eq!(window_origin(None, (800.0, 600.0)), None);
    }

    #[test]
    fn the_shared_window_is_read_from_the_portals_answer() {
        let properties = HashMap::from([
            ("source_type", Value::from(2_u32)),
            ("size", Value::from((800_i32, 600_i32))),
        ]);
        let streams = Value::from(vec![(42_u32, properties)]);
        assert_eq!(first_stream(&streams), Some((42, Some((800.0, 600.0)))));
        assert_eq!(first_stream(&Value::from(1_u32)), None);
    }
}
