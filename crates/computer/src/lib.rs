//! Desktop computer use for KingsCode agents.
//!
//! The same functions exist on every platform; each platform's module implements them with
//! that operating system's public APIs. macOS is implemented first. Elsewhere every call reports
//! that computer use is not available yet, so callers never need their own `cfg` checks.
//!
//! This crate only talks to the operating system. Whether an agent may use it at all (the
//! setting, bot chats, Plan mode, approvals) is decided by the daemon.

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
use macos as backend;

#[cfg(not(target_os = "macos"))]
mod unsupported;
#[cfg(not(target_os = "macos"))]
use unsupported as backend;

use kingscode_protocol::{ComputerUsePermission, ComputerUsePermissionState};
use serde::Serialize;

/// An app running on this computer that the user can switch to (it has a Dock icon on macOS).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningApp {
    /// The name the system shows for the app, e.g. `Finder`.
    pub name: String,
    /// The stable ID later tools use to name this app: the bundle ID on macOS.
    pub app_id: String,
    /// It is the app receiving keyboard input.
    pub frontmost: bool,
    /// The user hid it, so its windows are not on screen.
    pub hidden: bool,
}

/// This computer's operating system as Rust names it: `macos`, `windows` or `linux`.
pub fn platform() -> &'static str {
    std::env::consts::OS
}

/// Why computer use cannot run on this computer, for people to read, or `None` when it can
/// (permissions aside).
pub fn unsupported_reason() -> Option<String> {
    backend::unsupported_reason()
}

/// The permissions computer use needs here and whether KingsCode holds each. Empty where the
/// operating system asks for none.
pub fn permissions() -> Vec<ComputerUsePermissionState> {
    backend::permissions()
}

/// Asks the operating system for `permission`: the system prompt the first time, then the
/// System Settings pane where the user can turn it on.
///
/// # Errors
/// When the platform has no such permission or System Settings could not be opened.
pub fn request_permission(permission: ComputerUsePermission) -> Result<(), String> {
    backend::request_permission(permission)
}

/// Running apps the user can switch to, frontmost first, then by name. Empty where computer use
/// is not available.
pub fn running_apps() -> Vec<RunningApp> {
    let mut apps = backend::running_apps();
    sort_apps(&mut apps);
    apps
}

fn sort_apps(apps: &mut [RunningApp]) {
    apps.sort_by(|left, right| {
        right
            .frontmost
            .cmp(&left.frontmost)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });
}

#[cfg(test)]
mod tests {
    use super::{RunningApp, sort_apps};

    fn app(name: &str, frontmost: bool) -> RunningApp {
        RunningApp {
            name: name.to_string(),
            app_id: format!("com.example.{}", name.to_lowercase()),
            frontmost,
            hidden: false,
        }
    }

    #[test]
    fn apps_sort_frontmost_first_then_by_name_ignoring_case() {
        let mut apps = vec![
            app("safari", false),
            app("Xcode", true),
            app("Finder", false),
        ];
        sort_apps(&mut apps);
        let names: Vec<&str> = apps.iter().map(|app| app.name.as_str()).collect();
        assert_eq!(names, vec!["Xcode", "Finder", "safari"]);
    }
}
