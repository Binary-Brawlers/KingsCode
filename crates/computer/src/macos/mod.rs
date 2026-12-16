//! macOS backend: Screen Recording and Accessibility permissions (CoreGraphics and
//! ApplicationServices), running apps (AppKit's `NSWorkspace`), screenshots (ScreenCaptureKit),
//! window contents (the Accessibility API) and input (CoreGraphics events).
//!
//! macOS grants these permissions to the app whose process asks, so they only mean something
//! when this code runs inside the KingsCode app. Positions are points in the global display
//! space: the origin is the main display's top left corner.

mod capture;
mod elements;
mod input;

use std::ffi::c_void;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};

use kingscode_protocol::{ComputerUsePermission, ComputerUsePermissionState};
use objc2::rc::Retained;
use objc2_app_kit::{NSApplicationActivationPolicy, NSRunningApplication, NSWorkspace};
use objc2_foundation::{NSDictionary, NSNumber, NSProcessInfo, NSString};

use crate::RunningApp;
pub(crate) use capture::capture;
pub(crate) use elements::{focus_element, locate_element, press_element};
pub(crate) use input::{
    drag_pointer, has_focus, last_input_at, move_pointer, owns_point, pointer_button,
    prepare_input, press_key, scroll, type_text,
};

/// Apple's one-shot screenshot API needs macOS 14.
const MINIMUM_MACOS_MAJOR_VERSION: isize = 14;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
}

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    static kAXTrustedCheckOptionPrompt: &'static NSString;
    /// Returns a C `Boolean` (an unsigned char), not a Rust `bool`.
    fn AXIsProcessTrusted() -> u8;
    fn AXIsProcessTrustedWithOptions(options: *const c_void) -> u8;
}

/// Whether this run of KingsCode already showed each system prompt. macOS shows a permission's
/// prompt once, so a later request opens System Settings instead.
static SCREEN_RECORDING_PROMPTED: AtomicBool = AtomicBool::new(false);
static ACCESSIBILITY_PROMPTED: AtomicBool = AtomicBool::new(false);

pub fn unsupported_reason() -> Option<String> {
    let version = NSProcessInfo::processInfo().operatingSystemVersion();
    if version.majorVersion < MINIMUM_MACOS_MAJOR_VERSION {
        Some(format!(
            "Computer use needs macOS {MINIMUM_MACOS_MAJOR_VERSION} or later. This Mac runs macOS {}.{}.",
            version.majorVersion, version.minorVersion
        ))
    } else {
        None
    }
}

/// Every Mac that supports computer use supports all of it.
pub fn limitation() -> Option<String> {
    None
}

/// Nothing stays open between calls on macOS.
pub fn release() {}

pub fn permissions() -> Vec<ComputerUsePermissionState> {
    vec![
        ComputerUsePermissionState {
            permission: ComputerUsePermission::ScreenRecording,
            granted: screen_recording_granted(),
        },
        ComputerUsePermissionState {
            permission: ComputerUsePermission::Accessibility,
            granted: accessibility_granted(),
        },
    ]
}

pub fn request_permission(permission: ComputerUsePermission) -> Result<(), String> {
    match permission {
        ComputerUsePermission::ScreenRecording => {
            if screen_recording_granted() {
                return Ok(());
            }
            if SCREEN_RECORDING_PROMPTED.swap(true, Ordering::SeqCst) {
                return open_privacy_pane("Privacy_ScreenCapture");
            }
            // SAFETY: takes no arguments; asks macOS to show its Screen Recording prompt for
            // this process. The answer arrives later, so the result is not used.
            unsafe { CGRequestScreenCaptureAccess() };
            Ok(())
        }
        ComputerUsePermission::Accessibility => {
            if accessibility_granted() {
                return Ok(());
            }
            if ACCESSIBILITY_PROMPTED.swap(true, Ordering::SeqCst) {
                return open_privacy_pane("Privacy_Accessibility");
            }
            // SAFETY: `kAXTrustedCheckOptionPrompt` is an immutable CFString constant exported
            // by ApplicationServices, valid for the life of the process.
            let prompt_key: &NSString = unsafe { kAXTrustedCheckOptionPrompt };
            let prompt = NSNumber::new_bool(true);
            let options = NSDictionary::from_slices(&[prompt_key], &[&*prompt]);
            // SAFETY: an NSDictionary is toll-free bridged to the CFDictionary this function
            // takes, and `options` stays alive for the call. The answer arrives later, so the
            // result is not used.
            unsafe { AXIsProcessTrustedWithOptions(Retained::as_ptr(&options).cast()) };
            Ok(())
        }
    }
}

/// Why the app cannot be seen or used yet, or `Ok` when both permissions are granted.
pub(crate) fn check_permissions() -> Result<(), String> {
    let missing = if !screen_recording_granted() {
        "Screen Recording"
    } else if !accessibility_granted() {
        "Accessibility"
    } else {
        return Ok(());
    };
    Err(format!(
        "KingsCode does not have the macOS {missing} permission. Ask the user to allow it in KingsCode Settings → Computer use."
    ))
}

/// The processes of a running app; several when it was opened more than once.
pub(crate) fn instances(app_id: &str) -> Vec<Retained<NSRunningApplication>> {
    NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(app_id))
        .to_vec()
}

pub fn running_apps() -> Vec<RunningApp> {
    let mut apps = Vec::new();
    for app in NSWorkspace::sharedWorkspace()
        .runningApplications()
        .to_vec()
    {
        // Background agents and menu bar extras have no windows to switch to.
        if app.isTerminated() || app.activationPolicy() != NSApplicationActivationPolicy::Regular {
            continue;
        }
        let Some(bundle_id) = app.bundleIdentifier() else {
            continue;
        };
        let app_id = bundle_id.to_string();
        let name = match app.localizedName() {
            Some(name) => name.to_string(),
            None => app_id.clone(),
        };
        apps.push(RunningApp {
            name,
            app_id,
            frontmost: app.isActive(),
            hidden: app.isHidden(),
        });
    }
    apps
}

fn screen_recording_granted() -> bool {
    // SAFETY: takes no arguments and only reads this process's permission state.
    unsafe { CGPreflightScreenCaptureAccess() }
}

fn accessibility_granted() -> bool {
    // SAFETY: takes no arguments and only reads this process's permission state.
    unsafe { AXIsProcessTrusted() != 0 }
}

/// Opens System Settings → Privacy & Security at `anchor`, where the user turns the
/// permission on for KingsCode.
fn open_privacy_pane(anchor: &str) -> Result<(), String> {
    let url = format!("x-apple.systempreferences:com.apple.preference.security?{anchor}");
    match Command::new("/usr/bin/open").arg(&url).status() {
        Ok(status) if status.success() => Ok(()),
        Ok(status) => Err(format!("Could not open System Settings ({status}).")),
        Err(err) => Err(format!("Could not open System Settings: {err}")),
    }
}
