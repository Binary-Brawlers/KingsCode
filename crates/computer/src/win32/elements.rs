//! Reads and presses what is in an app's windows with UI Automation.
//!
//! A path starts with the window handle, since the stacking order changes as windows come
//! forward, then follows child positions.

use std::ffi::c_void;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, ExpandCollapseState_Expanded, IUIAutomation, IUIAutomationElement,
    IUIAutomationExpandCollapsePattern, IUIAutomationInvokePattern,
    IUIAutomationSelectionItemPattern, IUIAutomationTogglePattern, IUIAutomationTreeWalker,
    IUIAutomationValuePattern, UIA_ExpandCollapsePatternId, UIA_InvokePatternId,
    UIA_SelectionItemPatternId, UIA_TogglePatternId, UIA_ValuePatternId,
};

use super::windows_list::app_windows;
use crate::view::{
    ElementRef, MAX_DEPTH, MAX_ELEMENTS, MAX_VISITED_NODES, RawElement, ScreenRect, clean_text,
};

const READ_TIME_LIMIT: Duration = Duration::from_millis(1_200);

/// Containers that say nothing by themselves. Their contents are still read.
const LAYOUT_ROLES: &[&str] = &["pane", "group", "custom", ""];

struct Automation {
    root: IUIAutomation,
    walker: IUIAutomationTreeWalker,
}

impl Automation {
    fn start() -> Result<Self, String> {
        // SAFETY: plain COM start-up. A thread that already started COM keeps its mode, which
        // works too, and COM stays on for the thread's life since it may be used again.
        let root: IUIAutomation = match unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
        } {
            Ok(root) => root,
            Err(err) => return Err(format!("Windows UI Automation is unavailable: {err}")),
        };
        // SAFETY: a method call on a live COM object, as are all below.
        match unsafe { root.ControlViewWalker() } {
            Ok(walker) => Ok(Automation { root, walker }),
            Err(err) => Err(format!("Windows UI Automation is unavailable: {err}")),
        }
    }

    fn first_child(&self, element: &IUIAutomationElement) -> Option<IUIAutomationElement> {
        unsafe { self.walker.GetFirstChildElement(element) }.ok()
    }

    fn next_sibling(&self, element: &IUIAutomationElement) -> Option<IUIAutomationElement> {
        unsafe { self.walker.GetNextSiblingElement(element) }.ok()
    }

    /// Finds the element a snapshot listed and checks it is still the same one.
    fn find(&self, app_id: &str, reference: &ElementRef) -> Result<IUIAutomationElement, String> {
        let changed = || {
            "The app's window changed since the last snapshot, so that element is gone. Take a new snapshot."
                .to_string()
        };
        let Some((handle, path)) = reference.path.split_first() else {
            return Err(changed());
        };
        let window = HWND(*handle as *mut c_void);
        if !app_windows(app_id).contains(&window) {
            return Err(changed());
        }
        let mut element = match unsafe { self.root.ElementFromHandle(window) } {
            Ok(element) => element,
            Err(_) => return Err(changed()),
        };
        for index in path {
            let mut child = self.first_child(&element);
            for _ in 0..*index {
                child = child.and_then(|child| self.next_sibling(&child));
            }
            element = match child {
                Some(child) => child,
                None => return Err(changed()),
            };
        }
        let (role, name) = identify(&element);
        if role == reference.role && name == reference.name {
            Ok(element)
        } else {
            Err(changed())
        }
    }
}

fn identify(element: &IUIAutomationElement) -> (String, Option<String>) {
    let role = match unsafe { element.CurrentLocalizedControlType() } {
        Ok(role) => role.to_string().trim().to_lowercase(),
        Err(_) => String::new(),
    };
    let name = match unsafe { element.CurrentName() } {
        Ok(name) => clean_text(&name.to_string()),
        Err(_) => None,
    };
    (role, name)
}

fn frame(element: &IUIAutomationElement) -> Option<ScreenRect> {
    match unsafe { element.CurrentBoundingRectangle() } {
        Ok(rect) if rect.right > rect.left && rect.bottom > rect.top => Some(ScreenRect {
            x: f64::from(rect.left),
            y: f64::from(rect.top),
            width: f64::from(rect.right - rect.left),
            height: f64::from(rect.bottom - rect.top),
        }),
        _ => None,
    }
}

fn value(element: &IUIAutomationElement) -> Option<String> {
    // An element that cannot say whether it holds a password is treated as if it does.
    let is_password = match unsafe { element.CurrentIsPassword() } {
        Ok(flag) => flag.as_bool(),
        Err(_) => true,
    };
    if is_password {
        return None;
    }
    let pattern = match unsafe {
        element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
    } {
        Ok(pattern) => pattern,
        Err(_) => return None,
    };
    match unsafe { pattern.CurrentValue() } {
        Ok(value) => clean_text(&value.to_string()),
        Err(_) => None,
    }
}

/// The elements of these windows, and whether some were left out. Empty when UI Automation is
/// unavailable: the screenshot alone is still useful.
pub(super) fn read(windows: &[HWND]) -> (Vec<RawElement>, bool) {
    let automation = match Automation::start() {
        Ok(automation) => automation,
        Err(_) => return (Vec::new(), true),
    };
    let mut reader = Reader {
        automation: &automation,
        deadline: Instant::now() + READ_TIME_LIMIT,
        elements: Vec::new(),
        visited: 0,
        truncated: false,
    };
    for window in windows {
        if let Ok(element) = unsafe { automation.root.ElementFromHandle(*window) } {
            reader.read_element(&element, &mut vec![window.0 as usize]);
        }
    }
    (reader.elements, reader.truncated)
}

struct Reader<'a> {
    automation: &'a Automation,
    deadline: Instant,
    elements: Vec<RawElement>,
    visited: usize,
    truncated: bool,
}

impl Reader<'_> {
    fn read_element(&mut self, element: &IUIAutomationElement, path: &mut Vec<usize>) {
        if path.len() > MAX_DEPTH
            || self.elements.len() >= MAX_ELEMENTS
            || self.visited >= MAX_VISITED_NODES
            || Instant::now() >= self.deadline
        {
            self.truncated = true;
            return;
        }
        self.visited += 1;
        // Scrolled-away list rows and the like.
        let is_offscreen = match unsafe { element.CurrentIsOffscreen() } {
            Ok(flag) => flag.as_bool(),
            Err(_) => false,
        };
        if is_offscreen && path.len() > 1 {
            return;
        }
        let (role, name) = identify(element);
        let value = value(element);
        if !LAYOUT_ROLES.contains(&role.as_str()) || name.is_some() || value.is_some() {
            self.elements.push(RawElement {
                reference: ElementRef {
                    path: path.clone(),
                    role,
                    name,
                },
                value,
                enabled: match unsafe { element.CurrentIsEnabled() } {
                    Ok(flag) => flag.as_bool(),
                    Err(_) => true,
                },
                focused: match unsafe { element.CurrentHasKeyboardFocus() } {
                    Ok(flag) => flag.as_bool(),
                    Err(_) => false,
                },
                frame: frame(element),
            });
        }
        let mut child = self.automation.first_child(element);
        let mut index = 0;
        while let Some(current) = child {
            if self.truncated {
                return;
            }
            path.push(index);
            self.read_element(&current, path);
            path.pop();
            index += 1;
            child = self.automation.next_sibling(&current);
        }
    }
}

pub(crate) fn locate_element(app_id: &str, raw: &RawElement) -> Result<Option<ScreenRect>, String> {
    let automation = match Automation::start() {
        Ok(automation) => automation,
        Err(message) => return Err(message),
    };
    match automation.find(app_id, &raw.reference) {
        Ok(element) => Ok(frame(&element)),
        Err(message) => Err(message),
    }
}

/// Presses the element through the app itself: invokes a button, flips a checkbox, selects a
/// list item or opens a menu. `false` when it offers none of those.
pub(crate) fn press_element(app_id: &str, raw: &RawElement) -> Result<bool, String> {
    let automation = match Automation::start() {
        Ok(automation) => automation,
        Err(message) => return Err(message),
    };
    let element = match automation.find(app_id, &raw.reference) {
        Ok(element) => element,
        Err(message) => return Err(message),
    };
    // SAFETY: method calls on live COM objects.
    unsafe {
        if let Ok(pattern) =
            element.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
        {
            return Ok(pattern.Invoke().is_ok());
        }
        if let Ok(pattern) =
            element.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
        {
            return Ok(pattern.Toggle().is_ok());
        }
        if let Ok(pattern) = element
            .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
        {
            return Ok(pattern.Select().is_ok());
        }
        if let Ok(pattern) = element
            .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId)
        {
            let is_expanded = matches!(
                pattern.CurrentExpandCollapseState(),
                Ok(state) if state == ExpandCollapseState_Expanded
            );
            let changed = if is_expanded {
                pattern.Collapse()
            } else {
                pattern.Expand()
            };
            return Ok(changed.is_ok());
        }
    }
    Ok(false)
}

/// Moves the keyboard focus to the element. `false` when the app does not let it.
pub(crate) fn focus_element(app_id: &str, raw: &RawElement) -> Result<bool, String> {
    let automation = match Automation::start() {
        Ok(automation) => automation,
        Err(message) => return Err(message),
    };
    let element = match automation.find(app_id, &raw.reference) {
        Ok(element) => element,
        Err(message) => return Err(message),
    };
    // SAFETY: method calls on live COM objects.
    let focused = unsafe {
        element.SetFocus().is_ok()
            && matches!(element.CurrentHasKeyboardFocus(), Ok(flag) if flag.as_bool())
    };
    Ok(focused)
}
