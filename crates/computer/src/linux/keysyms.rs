//! X keysyms, the key names X11 and the Wayland remote desktop portal share.

use crate::keys::{KeyPress, NamedKey};

pub(super) const SHIFT: u32 = 0xffe1;
const CONTROL: u32 = 0xffe3;
const ALT: u32 = 0xffe9;
const SUPER: u32 = 0xffeb;

/// The keysym that types a character.
pub(super) fn for_character(character: char) -> u32 {
    let code = u32::from(character);
    // Latin-1 keysyms equal their characters; the rest of Unicode has an offset.
    if code < 0x100 {
        code
    } else {
        0x0100_0000 | code
    }
}

pub(super) fn for_named_key(key: NamedKey) -> u32 {
    match key {
        NamedKey::Enter => 0xff0d,
        NamedKey::Tab => 0xff09,
        NamedKey::Space => 0x20,
        NamedKey::Backspace => 0xff08,
        NamedKey::Delete => 0xffff,
        NamedKey::Escape => 0xff1b,
        NamedKey::Left => 0xff51,
        NamedKey::Right => 0xff53,
        NamedKey::Up => 0xff52,
        NamedKey::Down => 0xff54,
        NamedKey::Home => 0xff50,
        NamedKey::End => 0xff57,
        NamedKey::PageUp => 0xff55,
        NamedKey::PageDown => 0xff56,
        // F1 to F12 are consecutive.
        NamedKey::Function(number) => 0xffbe + u32::from(number.max(1)) - 1,
    }
}

/// The modifier keys held during a key press.
pub(super) fn for_modifiers(press: &KeyPress) -> Vec<u32> {
    [
        (press.modifiers.command, SUPER),
        (press.modifiers.control, CONTROL),
        (press.modifiers.alt, ALT),
        (press.modifiers.shift, SHIFT),
    ]
    .into_iter()
    .filter(|(held, _)| *held)
    .map(|(_, keysym)| keysym)
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn characters_and_function_keys_map_to_keysyms() {
        assert_eq!(for_character('a'), 0x61);
        assert_eq!(for_character('é'), 0xe9);
        assert_eq!(for_character('€'), 0x0100_20ac);
        assert_eq!(for_named_key(NamedKey::Function(12)), 0xffc9);
    }
}
