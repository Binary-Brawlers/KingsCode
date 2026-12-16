//! Apps no approval can unlock.
//!
//! An agent that could drive these could approve itself, grant itself system permissions, or
//! read stored passwords. Windows and X11 ask the user nothing before one app controls another,
//! so there this list and the approval card are the only protection.

/// Parts of app IDs on every platform, compared in lower case. Password managers keep the same
/// product name in their bundle ID, executable and window class.
const PASSWORD_MANAGERS: &[&str] = &[
    "1password",
    "agilebits",
    "bitwarden",
    "dashlane",
    "enpass",
    "keepass",
    "lastpass",
    "nordpass",
    "protonpass",
    "proton.pass",
    "proton pass",
    "roboform",
    "strongbox",
];

/// macOS bundle IDs: System Settings, the password and permission prompts, the login window and
/// the system's password stores.
const MACOS_SYSTEM_APPS: &[&str] = &[
    "com.apple.systempreferences",
    "com.apple.securityagent",
    "com.apple.usernotificationcenter",
    "com.apple.coreservices.uiagent",
    "com.apple.loginwindow",
    "com.apple.keychainaccess",
    "com.apple.passwords",
    "com.apple.localauthentication.uiagent",
];

/// Windows executables: Settings, Control Panel and its hosts, UAC and sign-in prompts,
/// Credential Manager, the registry and policy editors.
const WINDOWS_SYSTEM_APPS: &[&str] = &[
    "systemsettings.exe",
    "systemsettingsadminflows.exe",
    "control.exe",
    "rundll32.exe",
    "consent.exe",
    "credentialuibroker.exe",
    "credwiz.exe",
    "logonui.exe",
    "lockapp.exe",
    "mmc.exe",
    "regedit.exe",
    "securityhealthsystray.exe",
    "sechealthui.exe",
];

/// Parts of Linux window classes and executables: desktop settings, the shell, polkit password
/// dialogs and the keyrings.
const LINUX_SYSTEM_APPS: &[&str] = &[
    "gnome-control-center",
    "org.gnome.settings",
    "systemsettings",
    "xfce4-settings",
    "cinnamon-settings",
    "mate-control-center",
    "lxqt-config",
    "gnome-shell",
    "plasmashell",
    "ksmserver",
    "polkit",
    "gcr-prompter",
    "pinentry",
    "seahorse",
    "kwallet",
    "ksshaskpass",
    "xdg-desktop-portal",
];

/// Why `app_id` can never be used, for the agent to read, or `None` when the user may approve it.
/// `user_blocked` holds the app IDs the user added in Settings.
pub fn blocked_reason(app_id: &str, user_blocked: &[String]) -> Option<String> {
    blocked_on(std::env::consts::OS, app_id, user_blocked)
}

fn blocked_on(platform: &str, app_id: &str, user_blocked: &[String]) -> Option<String> {
    let id = app_id.trim().to_lowercase();
    // On Windows the ID is a path; the rules name the executable.
    let file_name = match id.rsplit(['\\', '/']).next() {
        Some(name) => name,
        None => id.as_str(),
    };
    if file_name.contains("kingscode") || id.starts_with("com.kingscode.") {
        return Some("KingsCode cannot be controlled by its own agents.".to_string());
    }
    if PASSWORD_MANAGERS
        .iter()
        .any(|manager| file_name.contains(manager))
    {
        return Some("Password managers cannot be used with computer use.".to_string());
    }
    let is_system_app = match platform {
        "macos" => MACOS_SYSTEM_APPS.contains(&id.as_str()),
        "windows" => WINDOWS_SYSTEM_APPS.contains(&file_name),
        _ => LINUX_SYSTEM_APPS.iter().any(|app| file_name.contains(app)),
    };
    if is_system_app {
        return Some(
            "System settings, password prompts and password stores cannot be used with computer use."
                .to_string(),
        );
    }
    if user_blocked
        .iter()
        .any(|blocked| blocked.trim().to_lowercase() == id)
    {
        return Some("The user blocked this app in Settings → Computer use.".to_string());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::blocked_on;

    #[test]
    fn kingscode_settings_and_password_stores_are_always_blocked() {
        for (platform, app_id) in [
            ("macos", "com.kingscode.app"),
            ("macos", "com.kingscode.app.dev"),
            ("macos", "com.apple.systempreferences"),
            ("macos", "com.apple.SecurityAgent"),
            ("macos", "com.1password.1password"),
            ("windows", r"C:\Program Files\KingsCode\KingsCode.exe"),
            (
                "windows",
                r"C:\Windows\ImmersiveControlPanel\SystemSettings.exe",
            ),
            ("windows", r"C:\Windows\System32\consent.exe"),
            ("windows", r"C:\Program Files\KeePassXC\KeePassXC.exe"),
            ("linux", "Kingscode-desktop"),
            ("linux", "org.gnome.Settings"),
            ("linux", "polkit-gnome-authentication-agent-1"),
            ("linux", "KeePassXC"),
        ] {
            assert!(
                blocked_on(platform, app_id, &[]).is_some(),
                "{app_id} on {platform} must be blocked"
            );
        }
    }

    #[test]
    fn ordinary_apps_can_be_approved() {
        for (platform, app_id) in [
            ("macos", "com.apple.finder"),
            ("macos", "com.google.Chrome"),
            ("windows", r"C:\Windows\explorer.exe"),
            // The folder name does not matter, only the executable.
            ("windows", r"C:\Users\kingscode\notepad.exe"),
            ("linux", "firefox"),
        ] {
            assert_eq!(blocked_on(platform, app_id, &[]), None, "{app_id}");
        }
    }

    #[test]
    fn the_user_can_block_more_apps() {
        let blocked = vec![" com.apple.MobileSMS ".to_string()];
        assert!(blocked_on("macos", "com.apple.mobilesms", &blocked).is_some());
        assert_eq!(blocked_on("macos", "com.apple.notes", &blocked), None);
    }
}
