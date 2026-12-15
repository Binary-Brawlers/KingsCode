//! Reads and presses what is in an app's windows with the macOS Accessibility API.
//!
//! Every attribute is a message to the other app, which can be slow or stuck, so reads stop at
//! a size and time limit and each message has its own timeout.

use std::ptr::NonNull;
use std::time::{Duration, Instant};

use objc2::rc::autoreleasepool;
use objc2_application_services::{AXError, AXUIElement, AXValue, AXValueType};
use objc2_core_foundation::{
    CFArray, CFBoolean, CFNumber, CFRetained, CFString, CFType, CGPoint, CGRect, CGSize,
};

use super::instances;
use crate::view::{ElementRef, MAX_DEPTH, MAX_ELEMENTS, RawElement, ScreenRect, clean_text};

const READ_TIME_LIMIT: Duration = Duration::from_secs(4);
/// Seconds one message may take.
const MESSAGE_TIMEOUT_SECONDS: f32 = 1.0;

/// Containers that say nothing by themselves. Their contents are still read.
const LAYOUT_ROLES: &[&str] = &[
    "AXGroup",
    "AXUnknown",
    "AXSplitGroup",
    "AXSplitter",
    "AXScrollArea",
    "AXLayoutArea",
    "AXLayoutItem",
    "AXList",
    "AXRow",
    "AXColumn",
    "AXCell",
];

pub(super) fn attribute(element: &AXUIElement, name: &str) -> Option<CFRetained<CFType>> {
    let mut value: *const CFType = std::ptr::null();
    // SAFETY: `value` is a valid place for the result.
    let error = unsafe {
        element.copy_attribute_value(&CFString::from_str(name), NonNull::from(&mut value))
    };
    if error != AXError::Success {
        return None;
    }
    match NonNull::new(value.cast_mut()) {
        // SAFETY: a "copy" function hands over a reference, which the wrapper releases.
        Some(value) => Some(unsafe { CFRetained::from_raw(value) }),
        None => None,
    }
}

fn text_attribute(element: &AXUIElement, name: &str) -> Option<String> {
    let Some(value) = attribute(element, name) else {
        return None;
    };
    if let Some(text) = value.downcast_ref::<CFString>() {
        return clean_text(&text.to_string());
    }
    if let Some(flag) = value.downcast_ref::<CFBoolean>() {
        return Some(flag.as_bool().to_string());
    }
    match value.downcast_ref::<CFNumber>() {
        Some(number) => number.as_f64().map(|number| number.to_string()),
        None => None,
    }
}

fn flag_attribute(element: &AXUIElement, name: &str) -> Option<bool> {
    attribute(element, name)
        .and_then(|value| value.downcast_ref::<CFBoolean>().map(|flag| flag.as_bool()))
}

pub(super) fn element_attribute(
    element: &AXUIElement,
    name: &str,
) -> Option<CFRetained<AXUIElement>> {
    attribute(element, name).and_then(|value| value.downcast::<AXUIElement>().ok())
}

fn children(element: &AXUIElement) -> Vec<CFRetained<AXUIElement>> {
    let Some(value) = attribute(element, "AXChildren") else {
        return Vec::new();
    };
    let Ok(array) = value.downcast::<CFArray>() else {
        return Vec::new();
    };
    // SAFETY: the Accessibility API only puts Core Foundation objects in this array, and each
    // is checked again below.
    let array = unsafe { CFRetained::cast_unchecked::<CFArray<CFType>>(array) };
    array
        .to_vec()
        .into_iter()
        .filter_map(|child| child.downcast::<AXUIElement>().ok())
        .collect()
}

fn struct_attribute<T: Default>(element: &AXUIElement, name: &str, kind: AXValueType) -> Option<T> {
    let Some(value) = attribute(element, name) else {
        return None;
    };
    let Some(value) = value.downcast_ref::<AXValue>() else {
        return None;
    };
    let mut result = T::default();
    // SAFETY: callers pass the Rust type that matches `kind`, and the call fails without
    // writing when the value holds another kind.
    let copied = unsafe { value.value(kind, NonNull::from(&mut result).cast()) };
    if copied { Some(result) } else { None }
}

fn frame(element: &AXUIElement) -> Option<ScreenRect> {
    if let Some(rect) = struct_attribute::<CGRect>(element, "AXFrame", AXValueType::CGRect) {
        return Some(ScreenRect {
            x: rect.origin.x,
            y: rect.origin.y,
            width: rect.size.width,
            height: rect.size.height,
        });
    }
    let position = struct_attribute::<CGPoint>(element, "AXPosition", AXValueType::CGPoint);
    let size = struct_attribute::<CGSize>(element, "AXSize", AXValueType::CGSize);
    match (position, size) {
        (Some(position), Some(size)) => Some(ScreenRect {
            x: position.x,
            y: position.y,
            width: size.width,
            height: size.height,
        }),
        _ => None,
    }
}

/// The app's accessibility element; the first instance when it was opened more than once.
pub(super) fn app_element(app_id: &str) -> Option<CFRetained<AXUIElement>> {
    let apps = instances(app_id);
    let Some(app) = apps.first() else {
        return None;
    };
    // SAFETY: any process ID is accepted; messages to one that quit just fail.
    let element = unsafe { AXUIElement::new_application(app.processIdentifier()) };
    unsafe { element.set_messaging_timeout(MESSAGE_TIMEOUT_SECONDS) };
    Some(element)
}

fn identify(element: &AXUIElement) -> (String, Option<String>) {
    let role = match text_attribute(element, "AXRole") {
        Some(role) => role,
        None => "AXUnknown".to_string(),
    };
    let name = text_attribute(element, "AXTitle")
        .or_else(|| text_attribute(element, "AXDescription"))
        .or_else(|| text_attribute(element, "AXPlaceholderValue"));
    (role, name)
}

/// The elements inside `area`, and whether some were left out.
pub(super) fn read(app_id: &str, area: &ScreenRect) -> (Vec<RawElement>, bool) {
    let Some(app) = app_element(app_id) else {
        return (Vec::new(), false);
    };
    // Electron apps only build their accessibility tree when asked to. Others ignore it.
    // SAFETY: sets a boolean attribute to a boolean.
    unsafe {
        app.set_attribute_value(
            &CFString::from_str("AXManualAccessibility"),
            CFBoolean::new(true),
        )
    };
    let mut reader = Reader {
        area,
        deadline: Instant::now() + READ_TIME_LIMIT,
        elements: Vec::new(),
        truncated: false,
    };
    reader.read_children(&app, &mut Vec::new(), "AXApplication");
    (reader.elements, reader.truncated)
}

struct Reader<'a> {
    area: &'a ScreenRect,
    deadline: Instant,
    elements: Vec<RawElement>,
    truncated: bool,
}

impl Reader<'_> {
    fn read_children(&mut self, parent: &AXUIElement, path: &mut Vec<usize>, parent_role: &str) {
        if path.len() >= MAX_DEPTH {
            self.truncated = true;
            return;
        }
        for (index, child) in children(parent).iter().enumerate() {
            if self.elements.len() >= MAX_ELEMENTS || Instant::now() >= self.deadline {
                self.truncated = true;
                return;
            }
            path.push(index);
            self.read_element(child, path, parent_role);
            path.pop();
        }
    }

    fn read_element(&mut self, element: &AXUIElement, path: &mut Vec<usize>, parent_role: &str) {
        let (role, name) = identify(element);
        let frame = frame(element);
        // Scrolled-away list rows and the like. Menu bar items sit above the windows, and a
        // window may hold its contents outside its own frame, so those are always followed.
        let is_outside =
            frame.is_some_and(|frame| !frame.is_empty() && frame.intersection(self.area).is_none());
        let is_menu = role.starts_with("AXMenu");
        if is_outside && !is_menu && parent_role != "AXApplication" {
            return;
        }
        // A closed menu still lists every item in it; only an open one is worth reading.
        let is_closed_menu =
            role == "AXMenuBarItem" && flag_attribute(element, "AXSelected") != Some(true);
        let is_password =
            text_attribute(element, "AXSubrole").as_deref() == Some("AXSecureTextField");
        let value = if is_password {
            None
        } else {
            text_attribute(element, "AXValue")
        };
        let is_layout = LAYOUT_ROLES.contains(&role.as_str());
        if !is_layout || name.is_some() || value.is_some() {
            self.elements.push(RawElement {
                reference: ElementRef {
                    path: path.clone(),
                    role: role.clone(),
                    name,
                },
                value,
                enabled: flag_attribute(element, "AXEnabled") != Some(false),
                focused: flag_attribute(element, "AXFocused") == Some(true),
                frame,
            });
        }
        if !is_closed_menu {
            self.read_children(element, path, &role);
        }
    }
}

/// Finds the element a snapshot listed and checks it is still the same one.
fn find(app_id: &str, reference: &ElementRef) -> Result<CFRetained<AXUIElement>, String> {
    let Some(mut element) = app_element(app_id) else {
        return Err("The app is no longer running.".to_string());
    };
    for index in &reference.path {
        let next = children(&element).into_iter().nth(*index);
        element = match next {
            Some(child) => child,
            None => return Err(element_changed()),
        };
    }
    let (role, name) = identify(&element);
    if role == reference.role && name == reference.name {
        Ok(element)
    } else {
        Err(element_changed())
    }
}

fn element_changed() -> String {
    "The app's window changed since the last snapshot, so that element is gone. Take a new snapshot."
        .to_string()
}

pub(crate) fn locate_element(
    app_id: &str,
    reference: &ElementRef,
) -> Result<Option<ScreenRect>, String> {
    autoreleasepool(|_| match find(app_id, reference) {
        Ok(element) => Ok(frame(&element).filter(|frame| !frame.is_empty())),
        Err(message) => Err(message),
    })
}

/// Presses the element through the app itself. `false` when it has no press action.
pub(crate) fn press_element(app_id: &str, reference: &ElementRef) -> Result<bool, String> {
    autoreleasepool(|_| {
        let element = match find(app_id, reference) {
            Ok(element) => element,
            Err(message) => return Err(message),
        };
        // SAFETY: performs a named action; an element without it reports an error.
        let error = unsafe { element.perform_action(&CFString::from_str("AXPress")) };
        match error {
            // An app that opens a dialog answers only once the dialog closes, so a timeout
            // means the press arrived.
            AXError::Success | AXError::CannotComplete => Ok(true),
            _ => Ok(false),
        }
    })
}

/// Moves the keyboard focus to the element. `false` when the app does not let it.
pub(crate) fn focus_element(app_id: &str, reference: &ElementRef) -> Result<bool, String> {
    autoreleasepool(|_| {
        let element = match find(app_id, reference) {
            Ok(element) => element,
            Err(message) => return Err(message),
        };
        // SAFETY: sets a boolean attribute to a boolean.
        let error = unsafe {
            element.set_attribute_value(&CFString::from_str("AXFocused"), CFBoolean::new(true))
        };
        // Some apps accept the request and ignore it, so ask what happened.
        Ok(error == AXError::Success && flag_attribute(&element, "AXFocused") == Some(true))
    })
}
