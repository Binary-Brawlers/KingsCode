//! Key presses as agents write them (`cmd+shift+s`, `enter`, `f5`) and the combinations that
//! would leave the approved app.

/// Held keys of a [`KeyPress`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Modifiers {
    /// Command on macOS, the Windows key, Super on Linux.
    pub command: bool,
    pub control: bool,
    /// Option on macOS, Alt elsewhere.
    pub alt: bool,
    pub shift: bool,
}

/// Keys without a character of their own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NamedKey {
    Enter,
    Tab,
    Space,
    Backspace,
    Delete,
    Escape,
    Left,
    Right,
    Up,
    Down,
    Home,
    End,
    PageUp,
    PageDown,
    /// `F1` to `F12`.
    Function(u8),
}

/// The key a [`KeyPress`] presses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Key {
    /// A printable ASCII character, letters in lower case.
    Character(char),
    Named(NamedKey),
}

/// One key with the modifiers held around it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyPress {
    pub modifiers: Modifiers,
    pub key: Key,
}

impl KeyPress {
    /// Reads a combination such as `cmd+shift+s`. `+` itself is written `plus`.
    ///
    /// # Errors
    /// When a key is unknown, no key or several keys are given, or the combination belongs to
    /// the system rather than the app (switching apps, opening a launcher, locking the screen).
    pub fn parse(text: &str) -> Result<KeyPress, String> {
        let mut modifiers = Modifiers::default();
        let mut key = None;
        for part in text.split('+') {
            let part = part.trim().to_lowercase();
            match part.as_str() {
                "cmd" | "command" | "meta" | "win" | "windows" | "super" => {
                    modifiers.command = true;
                }
                "ctrl" | "control" => modifiers.control = true,
                "alt" | "option" | "opt" => modifiers.alt = true,
                "shift" => modifiers.shift = true,
                _ => {
                    if key.is_some() {
                        return Err(format!("`{text}` names more than one key"));
                    }
                    key = match parse_key(&part) {
                        Some(parsed) => Some(parsed),
                        None => return Err(format!("`{part}` is not a key KingsCode knows")),
                    };
                }
            }
        }
        let Some(key) = key else {
            return Err(format!("`{text}` has no key to press"));
        };
        let press = KeyPress { modifiers, key };
        if leaves_the_app(std::env::consts::OS, &press) {
            return Err(format!(
                "`{text}` is a system shortcut, which would act outside the approved app"
            ));
        }
        Ok(press)
    }
}

fn parse_key(name: &str) -> Option<Key> {
    let named = match name {
        "enter" | "return" => NamedKey::Enter,
        "tab" => NamedKey::Tab,
        "space" => NamedKey::Space,
        "backspace" => NamedKey::Backspace,
        "delete" | "del" => NamedKey::Delete,
        "escape" | "esc" => NamedKey::Escape,
        "left" | "arrowleft" => NamedKey::Left,
        "right" | "arrowright" => NamedKey::Right,
        "up" | "arrowup" => NamedKey::Up,
        "down" | "arrowdown" => NamedKey::Down,
        "home" => NamedKey::Home,
        "end" => NamedKey::End,
        "pageup" => NamedKey::PageUp,
        "pagedown" => NamedKey::PageDown,
        "plus" => return Some(Key::Character('+')),
        _ => {
            if let Some(number) = name.strip_prefix('f')
                && let Ok(number) = number.parse::<u8>()
            {
                return if (1..=12).contains(&number) {
                    Some(Key::Named(NamedKey::Function(number)))
                } else {
                    None
                };
            }
            let mut characters = name.chars();
            return match (characters.next(), characters.next()) {
                (Some(only), None) if only.is_ascii_graphic() => Some(Key::Character(only)),
                _ => None,
            };
        }
    };
    Some(Key::Named(named))
}

/// Whether the system, not the app in front, acts on `press`. Text typed after one of these
/// would land in whatever the system opened.
fn leaves_the_app(platform: &str, press: &KeyPress) -> bool {
    let Modifiers {
        command,
        control,
        alt,
        shift,
    } = press.modifiers;
    let named = match press.key {
        Key::Named(named) => Some(named),
        Key::Character(_) => None,
    };
    if platform == "macos" {
        return match press.key {
            // Spotlight, the app switcher, Force Quit and input sources.
            Key::Named(NamedKey::Space) => command || control,
            Key::Named(NamedKey::Tab | NamedKey::Escape) => command,
            // Mission Control and its neighbours.
            Key::Named(NamedKey::Up | NamedKey::Down | NamedKey::Left | NamedKey::Right) => control,
            // Lock screen and log out.
            Key::Character('q') => command && (control || shift),
            // Screenshots, which would capture other apps.
            Key::Character('3' | '4' | '5' | '6') => command && shift,
            _ => false,
        };
    }
    // The Windows and Super keys only reach the system.
    command
        || (alt && matches!(named, Some(NamedKey::Tab | NamedKey::Escape | NamedKey::Space)))
        || (control && matches!(named, Some(NamedKey::Escape)))
        // Secure screen on Windows, terminals and consoles on Linux.
        || (control && alt)
        // Run dialogs on Linux desktops.
        || (platform == "linux" && alt && matches!(named, Some(NamedKey::Function(1..=3))))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn press(modifiers: Modifiers, key: Key) -> KeyPress {
        KeyPress { modifiers, key }
    }

    #[test]
    fn combinations_parse_in_any_case_and_order() {
        assert_eq!(
            KeyPress::parse("Ctrl+Shift+S"),
            Ok(press(
                Modifiers {
                    control: true,
                    shift: true,
                    ..Modifiers::default()
                },
                Key::Character('s')
            ))
        );
        assert_eq!(
            KeyPress::parse("return"),
            Ok(press(Modifiers::default(), Key::Named(NamedKey::Enter)))
        );
        assert_eq!(
            KeyPress::parse("f5"),
            Ok(press(
                Modifiers::default(),
                Key::Named(NamedKey::Function(5))
            ))
        );
        assert_eq!(
            KeyPress::parse("f"),
            Ok(press(Modifiers::default(), Key::Character('f')))
        );
        assert_eq!(
            KeyPress::parse("ctrl+plus").map(|press| press.key),
            Ok(Key::Character('+'))
        );
    }

    #[test]
    fn unclear_combinations_are_refused() {
        for text in ["", "ctrl", "a+b", "f13", "hyperspace", "ctrl++", "é"] {
            assert!(KeyPress::parse(text).is_err(), "`{text}` must be refused");
        }
    }

    #[test]
    fn system_shortcuts_never_leave_the_approved_app() {
        let command = Modifiers {
            command: true,
            ..Modifiers::default()
        };
        let alt = Modifiers {
            alt: true,
            ..Modifiers::default()
        };
        let space = Key::Named(NamedKey::Space);
        let tab = Key::Named(NamedKey::Tab);
        assert!(leaves_the_app("macos", &press(command, space)));
        assert!(leaves_the_app("macos", &press(command, tab)));
        assert!(leaves_the_app(
            "windows",
            &press(command, Key::Character('r'))
        ));
        assert!(leaves_the_app("windows", &press(alt, tab)));
        assert!(leaves_the_app(
            "linux",
            &press(alt, Key::Named(NamedKey::Function(2)))
        ));

        // Everyday shortcuts of the app itself still work.
        assert!(!leaves_the_app(
            "macos",
            &press(command, Key::Character('c'))
        ));
        let control = Modifiers {
            control: true,
            ..Modifiers::default()
        };
        assert!(!leaves_the_app(
            "windows",
            &press(control, Key::Character('c'))
        ));
        assert!(!leaves_the_app(
            "windows",
            &press(alt, Key::Named(NamedKey::Function(4)))
        ));
    }
}
