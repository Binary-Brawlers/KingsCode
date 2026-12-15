//! Platforms whose computer use backend has not shipped yet (Windows and Linux).

use kingscode_protocol::{ComputerUsePermission, ComputerUsePermissionState};

use crate::RunningApp;

pub fn unsupported_reason() -> Option<String> {
    Some(format!(
        "Computer use is not available on {} yet.",
        platform_label()
    ))
}

pub fn permissions() -> Vec<ComputerUsePermissionState> {
    Vec::new()
}

pub fn request_permission(_permission: ComputerUsePermission) -> Result<(), String> {
    Err(format!(
        "Computer use is not available on {} yet.",
        platform_label()
    ))
}

pub fn running_apps() -> Vec<RunningApp> {
    Vec::new()
}

fn platform_label() -> &'static str {
    match std::env::consts::OS {
        "windows" => "Windows",
        "linux" => "Linux",
        _ => "this operating system",
    }
}
