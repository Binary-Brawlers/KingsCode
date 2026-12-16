//! Reads and presses what is in an app's windows through AT-SPI, the accessibility bus that GTK,
//! Qt, Firefox and Chromium apps share on X11 and Wayland.
//!
//! A path starts with the app's process ID, then follows child positions. Apps report positions
//! inside their own window; the display system (X11 or Wayland) knows where the window is.

use std::time::{Duration, Instant};

use serde::Serialize;
use zbus::blocking::Connection;
use zbus::blocking::connection::Builder;
use zbus::message::Message;
use zbus::zvariant::{DynamicDeserialize, DynamicType, OwnedObjectPath, OwnedValue, Value};

use crate::view::{
    ElementRef, MAX_DEPTH, MAX_ELEMENTS, MAX_TEXT_CHARS, MAX_VISITED_NODES, RawElement, ScreenRect,
    clean_text,
};

const READ_TIME_LIMIT: Duration = Duration::from_millis(1_200);
/// A hung app must not hang every snapshot.
const CALL_TIMEOUT: Duration = Duration::from_secs(2);

const ACCESSIBLE: &str = "org.a11y.atspi.Accessible";
const COMPONENT: &str = "org.a11y.atspi.Component";
const ACTION: &str = "org.a11y.atspi.Action";
const TEXT: &str = "org.a11y.atspi.Text";
/// `ATSPI_COORD_TYPE_WINDOW`. Wayland apps do not know their place on screen, and GTK 4 does not
/// say it on X11 either.
const WINDOW_COORDINATES: u32 = 1;

const STATE_ACTIVE: u32 = 1;
const STATE_EDITABLE: u32 = 7;
const STATE_ENABLED: u32 = 8;
const STATE_FOCUSED: u32 = 12;
const STATE_SENSITIVE: u32 = 24;
const STATE_SHOWING: u32 = 25;

/// Containers that say nothing by themselves. Their contents are still read.
const LAYOUT_ROLES: &[&str] = &[
    "filler",
    "panel",
    "section",
    "grouping",
    "redundant object",
    "unknown",
    "",
];

/// First actions that mean "press this". Others, such as a text field's, submit a form.
const PRESS_ACTIONS: &[&str] = &[
    "click", "clicked", "press", "toggle", "jump", "open", "select", "activate",
];

const CHANGED: &str = "The app's window changed since the last snapshot, so that element is gone. Take a new snapshot.";

type WindowOrigin<'a> = dyn Fn(&str, (f64, f64)) -> Option<(f64, f64)> + 'a;

/// Which accessible apps belong to the app being used, and where its windows are.
pub(super) struct AppWindows<'a> {
    /// Whether a process, with the name it gives itself, is the app.
    pub is_app: &'a dyn Fn(u32, &str) -> bool,
    /// The top left corner in screen units of the window with a title and size.
    pub window_origin: &'a WindowOrigin<'a>,
}

/// An app on the accessibility bus.
pub(super) struct AccessibleApp {
    pub process_id: u32,
    /// The name the app gives itself.
    pub name: String,
    /// One of its windows has the keyboard.
    pub is_active: bool,
    node: Node,
}

#[derive(Debug, Clone)]
struct Node {
    bus_name: String,
    path: OwnedObjectPath,
}

pub(super) struct AccessibilityBus {
    connection: Connection,
}

/// The reply's contents, or `None` when the call failed or answered something else.
pub(super) fn read_reply<R>(reply: zbus::Result<Message>) -> Option<R>
where
    R: for<'d> DynamicDeserialize<'d>,
{
    let message = match reply {
        Ok(message) => message,
        Err(_) => return None,
    };
    let body = message.body();
    let contents = body.deserialize::<R>();
    contents.ok()
}

impl AccessibilityBus {
    /// Connects to the bus and tells apps an assistive tool is running. Qt and Chromium publish
    /// their windows only then.
    pub fn connect() -> Option<Self> {
        let session = match Builder::session() {
            Ok(builder) => builder,
            Err(_) => return None,
        };
        let session = match session.method_timeout(CALL_TIMEOUT).build() {
            Ok(session) => session,
            Err(_) => return None,
        };
        let _ = session.call_method(
            Some("org.a11y.Bus"),
            "/org/a11y/bus",
            Some("org.freedesktop.DBus.Properties"),
            "Set",
            &("org.a11y.Status", "IsEnabled", Value::from(true)),
        );
        let address: Option<String> = read_reply(session.call_method(
            Some("org.a11y.Bus"),
            "/org/a11y/bus",
            Some("org.a11y.Bus"),
            "GetAddress",
            &(),
        ));
        let Some(address) = address else {
            return None;
        };
        let builder = match Builder::address(address.as_str()) {
            Ok(builder) => builder,
            Err(_) => return None,
        };
        match builder.method_timeout(CALL_TIMEOUT).build() {
            Ok(connection) => Some(AccessibilityBus { connection }),
            Err(_) => None,
        }
    }

    fn call<B, R>(&self, node: &Node, interface: &str, method: &str, arguments: &B) -> Option<R>
    where
        B: Serialize + DynamicType,
        R: for<'d> DynamicDeserialize<'d>,
    {
        read_reply(self.connection.call_method(
            Some(node.bus_name.as_str()),
            node.path.as_str(),
            Some(interface),
            method,
            arguments,
        ))
    }

    fn children(&self, node: &Node) -> Vec<Node> {
        let children: Option<Vec<(String, OwnedObjectPath)>> =
            self.call(node, ACCESSIBLE, "GetChildren", &());
        match children {
            Some(children) => children
                .into_iter()
                .map(|(bus_name, path)| Node { bus_name, path })
                .collect(),
            None => Vec::new(),
        }
    }

    fn name(&self, node: &Node) -> String {
        let value: Option<OwnedValue> = self.call(
            node,
            "org.freedesktop.DBus.Properties",
            "Get",
            &(ACCESSIBLE, "Name"),
        );
        match value.as_deref() {
            Some(Value::Str(name)) => name.to_string(),
            _ => String::new(),
        }
    }

    fn role(&self, node: &Node) -> String {
        match self.call::<_, String>(node, ACCESSIBLE, "GetRoleName", &()) {
            Some(role) => role.trim().to_lowercase(),
            None => String::new(),
        }
    }

    fn states(&self, node: &Node) -> States {
        match self.call(node, ACCESSIBLE, "GetState", &()) {
            Some(words) => States(words),
            None => States(Vec::new()),
        }
    }

    /// The node's position inside its window.
    fn extents(&self, node: &Node) -> Option<ScreenRect> {
        let extents: Option<(i32, i32, i32, i32)> =
            self.call(node, COMPONENT, "GetExtents", &WINDOW_COORDINATES);
        match extents {
            Some((x, y, width, height)) if width > 0 && height > 0 => Some(ScreenRect {
                x: f64::from(x),
                y: f64::from(y),
                width: f64::from(width),
                height: f64::from(height),
            }),
            _ => None,
        }
    }

    /// The text of a field people can edit. Password fields have their own role.
    fn value(&self, node: &Node, role: &str, states: &States) -> Option<String> {
        if !states.has(STATE_EDITABLE) || role.contains("password") {
            return None;
        }
        // One more than is returned, so `clean_text` can tell that there is more.
        let last = MAX_TEXT_CHARS as i32 + 1;
        match self.call::<_, String>(node, TEXT, "GetText", &(0_i32, last)) {
            Some(text) => clean_text(&text),
            None => None,
        }
    }

    /// Every app on the bus that has a window.
    pub fn apps(&self) -> Vec<AccessibleApp> {
        let Ok(root_path) = OwnedObjectPath::try_from("/org/a11y/atspi/accessible/root") else {
            return Vec::new();
        };
        let registry = Node {
            bus_name: "org.a11y.atspi.Registry".to_string(),
            path: root_path,
        };
        let mut apps = Vec::new();
        for node in self.children(&registry) {
            let process_id: Option<u32> = read_reply(self.connection.call_method(
                Some("org.freedesktop.DBus"),
                "/org/freedesktop/DBus",
                Some("org.freedesktop.DBus"),
                "GetConnectionUnixProcessID",
                &node.bus_name.as_str(),
            ));
            let Some(process_id) = process_id else {
                continue;
            };
            let windows = self.children(&node);
            if windows.is_empty() {
                continue;
            }
            apps.push(AccessibleApp {
                process_id,
                name: self.name(&node),
                is_active: windows
                    .iter()
                    .any(|window| self.states(window).has(STATE_ACTIVE)),
                node,
            });
        }
        apps
    }

    /// The elements of an app's windows, and whether some were left out.
    pub fn read(&self, windows: &AppWindows<'_>) -> (Vec<RawElement>, bool) {
        let mut reader = Reader {
            bus: self,
            deadline: Instant::now() + READ_TIME_LIMIT,
            elements: Vec::new(),
            visited: 0,
            truncated: false,
        };
        for app in self.apps() {
            if !(windows.is_app)(app.process_id, &app.name) {
                continue;
            }
            for (index, window) in self.children(&app.node).iter().enumerate() {
                let mut path = vec![app.process_id as usize, index];
                let origin = self.window_origin(windows, window);
                reader.read_element(window, origin, &mut path);
            }
        }
        (reader.elements, reader.truncated)
    }

    fn window_origin(&self, windows: &AppWindows<'_>, window: &Node) -> Option<(f64, f64)> {
        match self.extents(window) {
            Some(extents) => {
                (windows.window_origin)(&self.name(window), (extents.width, extents.height))
            }
            None => None,
        }
    }

    /// Finds the element a snapshot listed, with its window's position, and checks it is still
    /// the same one.
    fn find(
        &self,
        windows: &AppWindows<'_>,
        reference: &ElementRef,
    ) -> Result<(Node, Option<(f64, f64)>), String> {
        let Some((process_id, path)) = reference.path.split_first() else {
            return Err(CHANGED.to_string());
        };
        let app = self.apps().into_iter().find(|app| {
            app.process_id as usize == *process_id && (windows.is_app)(app.process_id, &app.name)
        });
        let Some(app) = app else {
            return Err(CHANGED.to_string());
        };
        let mut node = app.node;
        let mut origin = None;
        for (depth, index) in path.iter().enumerate() {
            node = match self.children(&node).into_iter().nth(*index) {
                Some(child) => child,
                None => return Err(CHANGED.to_string()),
            };
            if depth == 0 {
                origin = self.window_origin(windows, &node);
            }
        }
        if self.role(&node) == reference.role && clean_text(&self.name(&node)) == reference.name {
            Ok((node, origin))
        } else {
            Err(CHANGED.to_string())
        }
    }

    /// Where an element is on screen now, when the app and the display system say.
    pub fn locate(
        &self,
        windows: &AppWindows<'_>,
        reference: &ElementRef,
    ) -> Result<Option<ScreenRect>, String> {
        match self.find(windows, reference) {
            Ok((node, origin)) => Ok(place(self.extents(&node), origin)),
            Err(message) => Err(message),
        }
    }

    /// Presses the element through the app itself. `false` when it offers no press.
    pub fn press(&self, windows: &AppWindows<'_>, reference: &ElementRef) -> Result<bool, String> {
        let node = match self.find(windows, reference) {
            Ok((node, _)) => node,
            Err(message) => return Err(message),
        };
        if self.states(&node).has(STATE_EDITABLE) {
            return Ok(false);
        }
        let can_press = match self.call::<_, String>(&node, ACTION, "GetName", &0_i32) {
            Some(name) => PRESS_ACTIONS.contains(&name.trim().to_lowercase().as_str()),
            None => false,
        };
        Ok(can_press && self.call::<_, bool>(&node, ACTION, "DoAction", &0_i32) == Some(true))
    }

    /// Moves the keyboard focus to the element. `false` when the app does not let it.
    pub fn focus(&self, windows: &AppWindows<'_>, reference: &ElementRef) -> Result<bool, String> {
        let node = match self.find(windows, reference) {
            Ok((node, _)) => node,
            Err(message) => return Err(message),
        };
        let grabbed = self.call::<_, bool>(&node, COMPONENT, "GrabFocus", &()) == Some(true);
        Ok(grabbed && self.states(&node).has(STATE_FOCUSED))
    }
}

/// `AtspiStateSet`: 64 flags in two words.
struct States(Vec<u32>);

impl States {
    fn has(&self, state: u32) -> bool {
        match self.0.get((state / 32) as usize) {
            Some(word) => word & (1 << (state % 32)) != 0,
            None => false,
        }
    }
}

/// Moves a position inside a window to where the window is on screen.
fn place(extents: Option<ScreenRect>, origin: Option<(f64, f64)>) -> Option<ScreenRect> {
    match (extents, origin) {
        (Some(extents), Some((x, y))) => Some(ScreenRect {
            x: extents.x + x,
            y: extents.y + y,
            ..extents
        }),
        _ => None,
    }
}

struct Reader<'a> {
    bus: &'a AccessibilityBus,
    deadline: Instant,
    elements: Vec<RawElement>,
    visited: usize,
    truncated: bool,
}

impl Reader<'_> {
    fn read_element(&mut self, node: &Node, origin: Option<(f64, f64)>, path: &mut Vec<usize>) {
        if path.len() > MAX_DEPTH
            || self.elements.len() >= MAX_ELEMENTS
            || self.visited >= MAX_VISITED_NODES
            || Instant::now() >= self.deadline
        {
            self.truncated = true;
            return;
        }
        self.visited += 1;
        let states = self.bus.states(node);
        // Closed menus, other tabs and scrolled-away rows.
        if !states.has(STATE_SHOWING) && path.len() > 2 {
            return;
        }
        let role = self.bus.role(node);
        let name = clean_text(&self.bus.name(node));
        let value = self.bus.value(node, &role, &states);
        if !LAYOUT_ROLES.contains(&role.as_str()) || name.is_some() || value.is_some() {
            self.elements.push(RawElement {
                reference: ElementRef {
                    path: path.clone(),
                    role,
                    name,
                },
                value,
                // Toolkits set one or the other.
                enabled: states.has(STATE_ENABLED) || states.has(STATE_SENSITIVE),
                focused: states.has(STATE_FOCUSED),
                frame: place(self.bus.extents(node), origin),
            });
        }
        for (index, child) in self.bus.children(node).iter().enumerate() {
            if self.truncated {
                return;
            }
            path.push(index);
            self.read_element(child, origin, path);
            path.pop();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn states_are_read_from_both_words() {
        let states = States(vec![1 << STATE_FOCUSED, 1 << 1]);
        assert!(states.has(STATE_FOCUSED));
        assert!(states.has(33));
        assert!(!states.has(STATE_EDITABLE));
        assert!(!States(Vec::new()).has(STATE_ACTIVE));
    }

    #[test]
    fn elements_have_no_position_until_the_window_has_one() {
        let inside = ScreenRect {
            x: 10.0,
            y: 20.0,
            width: 5.0,
            height: 5.0,
        };
        assert_eq!(place(Some(inside), None), None);
        let placed = place(Some(inside), Some((100.0, 200.0)));
        assert_eq!(placed.map(|rect| (rect.x, rect.y)), Some((110.0, 220.0)));
    }
}
