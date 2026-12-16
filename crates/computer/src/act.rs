//! Performs one action in one app, checking before every input event that it is still allowed
//! to: nobody pressed Stop, the user has not taken over, and the approved app has the focus.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use crate::backend;
use crate::keys::{Key, KeyPress, Modifiers, NamedKey};
use crate::view::{AppView, RawElement};

/// How long the user's hands must be off the mouse and keyboard before an action starts.
const USER_IDLE_BEFORE_ACTING: Duration = Duration::from_millis(300);
/// How long to wait for that before giving up.
const USER_IDLE_TIMEOUT: Duration = Duration::from_secs(5);
/// Lets non-macOS systems process our own event before reading when the last input happened.
#[cfg(not(target_os = "macos"))]
const EVENT_SETTLE: Duration = Duration::from_millis(12);
/// Small pacing delay between drag steps on macOS so apps register continuous pointer movement.
#[cfg(target_os = "macos")]
const DRAG_STEP_DELAY: Duration = Duration::from_millis(4);
/// Input later than the last one we know of by more than this came from the user. Covers the
/// millisecond rounding in "time since last input" counters.
const INPUT_CLOCK_JITTER: Duration = Duration::from_millis(60);
/// Characters typed between two stop/focus checks.
const TYPE_CHUNK_CHARS: usize = 80;
/// Pointer positions a drag passes through, so apps see a movement rather than a jump.
const DRAG_STEPS: u32 = 8;
/// Granularity for checking Stop and user takeover during an explicit wait step.
const WAIT_POLL_INTERVAL: Duration = Duration::from_millis(50);

const STOPPED: &str = "The user stopped computer use.";
const USER_TOOK_OVER: &str = "The user moved the mouse or typed, so the action stopped. Ask before trying again; the app may be in a half-finished state.";
const USER_BUSY: &str = "The user is using the computer right now. Wait, or ask them to pause.";

/// A mouse button.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

/// What a click is aimed at: an element of the last view, or a pixel of its screenshot.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Target {
    Element(usize),
    Point { x: f64, y: f64 },
}

/// One thing to do in an app. Positions are screenshot pixels of the [`AppView`] given to [`act`].
#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    /// A single left click on an element uses the app's own "press" when it has one, which works
    /// even when the element is covered.
    Click {
        target: Target,
        button: MouseButton,
        count: u8,
    },
    /// Gives an element the keyboard focus.
    Focus {
        element: usize,
    },
    /// Types into whatever has the focus, after focusing `element` when given.
    Type {
        element: Option<usize>,
        text: String,
    },
    PressKey(KeyPress),
    /// Scrolls at a place by a number of lines; positive is down and right.
    Scroll {
        target: Target,
        lines_down: i32,
        lines_right: i32,
    },
    Drag {
        from: Target,
        to: Target,
    },
    /// Pauses briefly between batched steps (e.g. waiting for a menu or animation), still
    /// stopping immediately on Stop or user input.
    Wait {
        ms: u64,
    },
}

/// Failure during [`act_sequence`], reporting how many earlier steps succeeded before the error.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SequenceError {
    pub completed: usize,
    pub message: String,
}

/// How many lines apps scroll by default for one notch of a mouse wheel.
#[cfg(any(target_os = "linux", target_os = "windows"))]
const LINES_PER_NOTCH: i32 = 3;

/// Whole wheel notches for a number of lines, since many apps ignore part of one.
#[cfg(any(target_os = "linux", target_os = "windows"))]
pub(crate) fn wheel_notches(lines: i32) -> i32 {
    lines.signum() * ((lines.abs() + LINES_PER_NOTCH - 1) / LINES_PER_NOTCH)
}

/// Performs `action` in `app_id`, seen last as `view`. `stop` ends it early from another thread.
///
/// # Errors
/// When the app cannot take input, the target is gone or belongs to another app, the user took
/// over, or `stop` was set. The message says which, for the agent to read.
pub fn act(app_id: &str, view: &AppView, action: &Action, stop: &AtomicBool) -> Result<(), String> {
    match act_sequence(app_id, view, std::slice::from_ref(action), stop) {
        Ok(()) => Ok(()),
        Err(err) => Err(err.message),
    }
}

/// Performs a sequence of actions in `app_id` under one focus/idle check and one [`GuardedInput`]
/// guard, stopping immediately if a step fails, the user takes over, or `stop` is triggered.
///
/// # Errors
/// Returns [`SequenceError`] with the number of completed steps and the reason it stopped.
pub fn act_sequence(
    app_id: &str,
    view: &AppView,
    actions: &[Action],
    stop: &AtomicBool,
) -> Result<(), SequenceError> {
    if actions.is_empty() {
        return Ok(());
    }
    if let Err(message) = wait_for_idle_user(stop) {
        return Err(SequenceError {
            completed: 0,
            message,
        });
    }
    if let Err(message) = backend::prepare_input(app_id) {
        return Err(SequenceError {
            completed: 0,
            message,
        });
    }
    let mut input = GuardedInput {
        app_id,
        stop,
        known_input: backend::last_input_at(),
    };
    for (index, action) in actions.iter().enumerate() {
        if let Err(message) = run_one(app_id, view, action, &mut input) {
            return Err(SequenceError {
                completed: index,
                message,
            });
        }
    }
    Ok(())
}

fn run_one(
    app_id: &str,
    view: &AppView,
    action: &Action,
    input: &mut GuardedInput<'_>,
) -> Result<(), String> {
    match action {
        Action::Click {
            target: Target::Element(id),
            button: MouseButton::Left,
            count: 1,
        } => {
            let element = match view.element(*id) {
                Ok(element) => element,
                Err(message) => return Err(message),
            };
            if let Err(message) = input.check() {
                return Err(message);
            }
            match backend::press_element(app_id, element) {
                Ok(true) => Ok(()),
                Ok(false) => match element_center(app_id, element) {
                    Ok(point) => input.click(point, MouseButton::Left, 1),
                    Err(message) => Err(message),
                },
                Err(message) => Err(message),
            }
        }
        Action::Click {
            target,
            button,
            count,
        } => match resolve(app_id, view, target) {
            Ok(point) => input.click(point, *button, *count),
            Err(message) => Err(message),
        },
        Action::Focus { element } => input.focus(view, *element),
        Action::Type { element, text } => {
            if let Some(element) = element
                && let Err(message) = input.focus(view, *element)
            {
                return Err(message);
            }
            input.type_text(text)
        }
        Action::PressKey(press) => input.send(|| backend::press_key(press)),
        Action::Scroll {
            target,
            lines_down,
            lines_right,
        } => {
            let (x, y) = match resolve(app_id, view, target) {
                Ok(point) => point,
                Err(message) => return Err(message),
            };
            if let Err(message) = input.move_to(x, y) {
                return Err(message);
            }
            input.send(|| backend::scroll(x, y, *lines_down, *lines_right))
        }
        Action::Drag { from, to } => {
            let from = match resolve(app_id, view, from) {
                Ok(point) => point,
                Err(message) => return Err(message),
            };
            let to = match resolve(app_id, view, to) {
                Ok(point) => point,
                Err(message) => return Err(message),
            };
            input.drag(from, to)
        }
        Action::Wait { ms } => input.wait(Duration::from_millis(*ms)),
    }
}

/// Where a target is on screen now.
fn resolve(app_id: &str, view: &AppView, target: &Target) -> Result<(f64, f64), String> {
    match target {
        Target::Point { x, y } => view.to_screen(*x, *y),
        Target::Element(id) => match view.element(*id) {
            Ok(element) => element_center(app_id, element),
            Err(message) => Err(message),
        },
    }
}

/// Reads the element's position again, since its window may have moved since the snapshot.
fn element_center(app_id: &str, element: &RawElement) -> Result<(f64, f64), String> {
    match backend::locate_element(app_id, element) {
        Ok(Some(frame)) => Ok(frame.center()),
        Ok(None) => Err(
            "The app does not say where that element is. Use a point from the screenshot instead."
                .to_string(),
        ),
        Err(message) => Err(message),
    }
}

fn wait_for_idle_user(stop: &AtomicBool) -> Result<(), String> {
    let deadline = Instant::now() + USER_IDLE_TIMEOUT;
    loop {
        if stop.load(Ordering::SeqCst) {
            return Err(STOPPED.to_string());
        }
        let sleep_for = match backend::last_input_at() {
            Some(at) => {
                let elapsed = at.elapsed();
                if elapsed >= USER_IDLE_BEFORE_ACTING {
                    return Ok(());
                }
                USER_IDLE_BEFORE_ACTING
                    .saturating_sub(elapsed)
                    .min(WAIT_POLL_INTERVAL)
            }
            None => return Ok(()),
        };
        if Instant::now() >= deadline {
            return Err(USER_BUSY.to_string());
        }
        std::thread::sleep(sleep_for);
    }
}

/// Whether input at `latest` came from someone other than us, given the last input we know of.
fn is_user_input(known: Option<Instant>, latest: Option<Instant>) -> bool {
    match (known, latest) {
        (Some(known), Some(latest)) => latest > known + INPUT_CLOCK_JITTER,
        // The counter started reporting only now, so something just happened that we did not do.
        (None, Some(_)) => true,
        (_, None) => false,
    }
}

/// Sends input events one at a time, checking before each.
struct GuardedInput<'a> {
    app_id: &'a str,
    stop: &'a AtomicBool,
    /// When the last input we know of happened: ours, or the user's before the action began.
    known_input: Option<Instant>,
}

impl GuardedInput<'_> {
    fn check(&self) -> Result<(), String> {
        if self.stop.load(Ordering::SeqCst) {
            return Err(STOPPED.to_string());
        }
        if is_user_input(self.known_input, backend::last_input_at()) {
            return Err(USER_TOOK_OVER.to_string());
        }
        match backend::has_focus(self.app_id) {
            Ok(true) => Ok(()),
            Ok(false) => Err(
                "Another app came to the front, so the action stopped. Take a new snapshot first."
                    .to_string(),
            ),
            Err(message) => Err(message),
        }
    }

    fn send(&mut self, event: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
        if let Err(message) = self.check() {
            return Err(message);
        }
        let sent = event();
        self.note_own_input();
        sent
    }

    fn note_own_input(&mut self) {
        // macOS reports hardware input separately (`HIDSystemState` excludes synthetic events), so
        // sleeping here adds pure latency without affecting takeover detection.
        #[cfg(not(target_os = "macos"))]
        {
            std::thread::sleep(EVENT_SETTLE);
            self.known_input = backend::last_input_at();
        }
    }

    fn wait(&self, duration: Duration) -> Result<(), String> {
        let deadline = Instant::now() + duration;
        loop {
            if let Err(message) = self.check() {
                return Err(message);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(());
            }
            std::thread::sleep(remaining.min(WAIT_POLL_INTERVAL));
        }
    }

    fn move_to(&mut self, x: f64, y: f64) -> Result<(), String> {
        match backend::owns_point(self.app_id, x, y) {
            Ok(true) => self.send(|| backend::move_pointer(x, y)),
            Ok(false) => Err(
                "Another app's window is at that point, and only the approved app may be used."
                    .to_string(),
            ),
            Err(message) => Err(message),
        }
    }

    fn click(&mut self, (x, y): (f64, f64), button: MouseButton, count: u8) -> Result<(), String> {
        if let Err(message) = self.move_to(x, y) {
            return Err(message);
        }
        for click in 1..=count {
            // A click can open another window under the cursor before a double click ends.
            if !matches!(backend::owns_point(self.app_id, x, y), Ok(true)) {
                return Err("The approved app no longer owns that point.".to_string());
            }
            // Press and release go out together, so a stop never leaves the button held.
            let sent = self.send(|| {
                let pressed = backend::pointer_button(x, y, button, true, click);
                let released = backend::pointer_button(x, y, button, false, click);
                pressed.and(released)
            });
            if let Err(message) = sent {
                return Err(message);
            }
        }
        Ok(())
    }

    fn drag(&mut self, from: (f64, f64), to: (f64, f64)) -> Result<(), String> {
        // Both ends must be the approved app's, or a drop could hand something to another app.
        match backend::owns_point(self.app_id, to.0, to.1) {
            Ok(true) => {}
            Ok(false) => {
                return Err(
                    "The drag would end in another app, and only the approved app may be used."
                        .to_string(),
                );
            }
            Err(message) => return Err(message),
        }
        if let Err(message) = self.move_to(from.0, from.1) {
            return Err(message);
        }
        let pressed =
            self.send(|| backend::pointer_button(from.0, from.1, MouseButton::Left, true, 1));
        let mut dragged = pressed;
        let mut position = from;
        for step in 1..=DRAG_STEPS {
            if dragged.is_err() {
                break;
            }
            let progress = f64::from(step) / f64::from(DRAG_STEPS);
            let next = (
                from.0 + (to.0 - from.0) * progress,
                from.1 + (to.1 - from.1) * progress,
            );
            if !matches!(backend::owns_point(self.app_id, next.0, next.1), Ok(true)) {
                dragged = Err("The drag would cross another app.".to_string());
                break;
            }
            dragged = self.send(|| backend::drag_pointer(next.0, next.1));
            if dragged.is_ok() {
                position = next;
                #[cfg(target_os = "macos")]
                std::thread::sleep(DRAG_STEP_DELAY);
            }
        }
        // The button is let go however the drag ended.
        let released = backend::pointer_button(position.0, position.1, MouseButton::Left, false, 1);
        self.note_own_input();
        dragged.and(released)
    }

    fn focus(&mut self, view: &AppView, id: usize) -> Result<(), String> {
        let element = match view.element(id) {
            Ok(element) => element,
            Err(message) => return Err(message),
        };
        if let Err(message) = self.check() {
            return Err(message);
        }
        match backend::focus_element(self.app_id, element) {
            Ok(true) => Ok(()),
            Ok(false) => match element_center(self.app_id, element) {
                Ok(point) => self.click(point, MouseButton::Left, 1),
                Err(message) => Err(message),
            },
            Err(message) => Err(message),
        }
    }

    fn type_text(&mut self, text: &str) -> Result<(), String> {
        for piece in typing_pieces(text) {
            let sent = match &piece {
                TypingPiece::Text(chunk) => self.send(|| backend::type_text(chunk)),
                TypingPiece::Key(key) => {
                    let press = KeyPress {
                        modifiers: Modifiers::default(),
                        key: Key::Named(*key),
                    };
                    self.send(|| backend::press_key(&press))
                }
            };
            if let Err(message) = sent {
                return Err(message);
            }
        }
        Ok(())
    }
}

#[derive(Debug, PartialEq, Eq)]
enum TypingPiece {
    Text(String),
    Key(NamedKey),
}

/// Splits text into short runs, with line breaks and tabs as real key presses. Other control
/// characters are dropped: they are not typing.
fn typing_pieces(text: &str) -> Vec<TypingPiece> {
    let mut pieces = Vec::new();
    let mut run = String::new();
    let mut run_chars = 0;
    for character in text.chars() {
        let key = match character {
            '\n' => Some(NamedKey::Enter),
            '\t' => Some(NamedKey::Tab),
            _ => None,
        };
        if character.is_control() && key.is_none() {
            continue;
        }
        if key.is_none() {
            run.push(character);
            run_chars += 1;
        }
        if (key.is_some() || run_chars == TYPE_CHUNK_CHARS) && !run.is_empty() {
            pieces.push(TypingPiece::Text(std::mem::take(&mut run)));
            run_chars = 0;
        }
        if let Some(key) = key {
            pieces.push(TypingPiece::Key(key));
        }
    }
    if !run.is_empty() {
        pieces.push(TypingPiece::Text(run));
    }
    pieces
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(target_os = "linux", target_os = "windows"))]
    #[test]
    fn lines_round_up_to_whole_notches() {
        assert_eq!(wheel_notches(0), 0);
        assert_eq!(wheel_notches(1), 1);
        assert_eq!(wheel_notches(3), 1);
        assert_eq!(wheel_notches(4), 2);
        assert_eq!(wheel_notches(-4), -2);
    }

    #[test]
    fn text_is_typed_in_short_runs_with_real_enter_and_tab() {
        assert_eq!(
            typing_pieces("a\tb\r\nc\u{7}"),
            vec![
                TypingPiece::Text("a".to_string()),
                TypingPiece::Key(NamedKey::Tab),
                TypingPiece::Text("b".to_string()),
                TypingPiece::Key(NamedKey::Enter),
                TypingPiece::Text("c".to_string()),
            ]
        );
        let long = typing_pieces(&"é".repeat(TYPE_CHUNK_CHARS + 1));
        assert_eq!(long.len(), 2);
        assert_eq!(long.last(), Some(&TypingPiece::Text("é".to_string())));
        assert!(typing_pieces("").is_empty());
    }

    #[test]
    fn only_input_after_our_own_counts_as_the_user() {
        let ours = Instant::now();
        let rounding = ours + Duration::from_millis(20);
        let later = ours + Duration::from_millis(300);
        assert!(!is_user_input(Some(ours), Some(ours)));
        assert!(!is_user_input(Some(ours), Some(rounding)));
        assert!(is_user_input(Some(ours), Some(later)));
        assert!(is_user_input(None, Some(ours)));
        // Platforms that cannot tell never report it.
        assert!(!is_user_input(None, None));
    }
}
