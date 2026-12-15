//! Computer use on the machine running the daemon: its status, and whether a thread's agent may
//! use it.
//!
//! The operating system work lives in `kingscode-computer`. This module adds what only the
//! daemon knows: the user's setting, whether the daemon runs inside the desktop app, and the
//! thread asking. Settings (`computer.status`) and the agent tools (`computer_*`) both read it,
//! so they always agree.

use kingscode_protocol::{ComputerUseStatus, InteractionMode};

use crate::DaemonState;

/// Settings key of the switch in Settings → Computer use. Off unless the user turns it on.
pub const SETTING_KEY: &str = "computerUseEnabled";

/// Why computer use is unavailable when the daemon is not the desktop app's.
const NOT_IN_DESKTOP_APP: &str = "Computer use only works in the KingsCode desktop app.";

/// Whether the user turned computer use on.
pub async fn is_enabled(state: &DaemonState) -> bool {
    state
        .background
        .ui_settings(&state.store)
        .await
        .bool(SETTING_KEY, false)
}

/// Computer use status with the setting at `enabled`. A daemon outside the desktop app reports
/// it unsupported and checks no permissions, since the operating system would grant them to
/// whatever process launched it.
pub fn status(enabled: bool, runs_in_desktop_app: bool) -> ComputerUseStatus {
    let (unsupported_reason, permissions) = if runs_in_desktop_app {
        (
            kingscode_computer::unsupported_reason(),
            kingscode_computer::permissions(),
        )
    } else {
        (Some(NOT_IN_DESKTOP_APP.to_string()), Vec::new())
    };
    ComputerUseStatus {
        enabled,
        supported: unsupported_reason.is_none(),
        unsupported_reason,
        platform: kingscode_computer::platform().to_string(),
        permissions,
    }
}

/// Why an agent in a thread may not use computer use, or `None` when it may.
///
/// Missing operating system permissions do not withhold it: the `computer_status` tool reports
/// them so the agent can tell the user what to grant.
pub fn withheld_reason(
    status: &ComputerUseStatus,
    is_bot_chat: bool,
    interaction_mode: InteractionMode,
) -> Option<String> {
    if !status.enabled {
        return Some(
            "Computer use is off. The user can turn it on in Settings → Computer use.".to_string(),
        );
    }
    if let Some(reason) = &status.unsupported_reason {
        return Some(reason.clone());
    }
    // Bots run unattended on schedules, with nobody watching the screen.
    if is_bot_chat {
        return Some("Computer use is not available in bot chats.".to_string());
    }
    if interaction_mode == InteractionMode::Plan {
        return Some("Computer use is not available in Plan mode.".to_string());
    }
    None
}

#[cfg(test)]
mod tests {
    use kingscode_protocol::{ComputerUseStatus, InteractionMode};

    use super::{status, withheld_reason};

    fn supported(enabled: bool) -> ComputerUseStatus {
        ComputerUseStatus {
            enabled,
            supported: true,
            unsupported_reason: None,
            platform: "macos".to_string(),
            permissions: Vec::new(),
        }
    }

    #[test]
    fn offered_when_enabled_supported_and_an_ordinary_chat() {
        assert_eq!(
            withheld_reason(&supported(true), false, InteractionMode::Default),
            None
        );
    }

    #[test]
    fn withheld_while_the_setting_is_off() {
        let reason = withheld_reason(&supported(false), false, InteractionMode::Default);
        assert!(matches!(reason, Some(text) if text.contains("Settings → Computer use")));
    }

    #[test]
    fn withheld_where_unsupported_with_the_platform_reason() {
        let mut unsupported = supported(true);
        unsupported.supported = false;
        unsupported.unsupported_reason = Some("Needs macOS 14.".to_string());
        assert_eq!(
            withheld_reason(&unsupported, false, InteractionMode::Default),
            Some("Needs macOS 14.".to_string())
        );
    }

    #[test]
    fn withheld_from_bot_chats_and_plan_mode() {
        assert!(withheld_reason(&supported(true), true, InteractionMode::Default).is_some());
        assert!(withheld_reason(&supported(true), false, InteractionMode::Plan).is_some());
    }

    #[test]
    fn a_daemon_outside_the_desktop_app_is_unsupported_and_checks_no_permissions() {
        let headless = status(true, false);
        assert!(!headless.supported);
        assert!(headless.permissions.is_empty());
        assert!(matches!(
            withheld_reason(&headless, false, InteractionMode::Default),
            Some(text) if text.contains("desktop app")
        ));
    }
}
