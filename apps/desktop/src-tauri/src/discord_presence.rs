//! Discord Rich Presence: shows which agents are working on the user's Discord profile.
//!
//! The web UI decides what to show and only calls in while the setting is on. All Discord IPC
//! happens on one dedicated thread, because its reads and writes block.

use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use discord_rich_presence::{
    DiscordIpc, DiscordIpcClient,
    activity::{Activity, StatusDisplayType, Timestamps},
};
use parking_lot::Mutex;
use serde::Deserialize;

/// The public ID of the "KingsCode" application in the Discord Developer Portal, whose name and
/// icon Discord shows. It is not a secret.
const DISCORD_APPLICATION_ID: &str = "1586766885272158310";

/// Discord rejects longer text.
const MAX_TEXT_CHARS: usize = 128;

const OPCODE_FRAME: u32 = 1;
const OPCODE_CLOSE: u32 = 2;
const OPCODE_PING: u32 = 3;
const OPCODE_PONG: u8 = 4;

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceActivity {
    details: String,
    state: Option<String>,
    started_at_ms: Option<i64>,
}

/// Holds the worker's channel. The worker starts with the first activity, so nothing runs for
/// people who leave the setting off.
#[derive(Default)]
pub struct DiscordPresence {
    updates: Mutex<Option<Sender<Option<PresenceActivity>>>>,
}

impl DiscordPresence {
    fn set(&self, activity: Option<PresenceActivity>) {
        let mut updates = self.updates.lock();
        let activity = match updates.as_ref() {
            Some(sender) => match sender.send(activity) {
                Ok(()) => return,
                Err(mpsc::SendError(activity)) => activity,
            },
            None => activity,
        };
        if activity.is_none() {
            return;
        }
        let (sender, receiver) = mpsc::channel();
        let spawned = std::thread::Builder::new()
            .name("discord-presence".into())
            .spawn(move || run_worker(DiscordTransport::new(), &receiver, Timing::default()));
        match spawned {
            Ok(_) => {
                let _ = sender.send(activity);
                *updates = Some(sender);
            }
            Err(err) => tracing::warn!(error = %err, "could not start Discord presence"),
        }
    }
}

/// Shows `activity` on the user's Discord profile, or removes it when null.
#[tauri::command]
pub fn set_discord_presence(
    presence: tauri::State<'_, DiscordPresence>,
    activity: Option<PresenceActivity>,
) {
    presence.set(activity);
}

struct Timing {
    /// Discord drops updates past five in twenty seconds.
    between_updates: Duration,
    retry: Duration,
    /// Sending the same activity again notices that Discord restarted.
    refresh: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            between_updates: Duration::from_secs(5),
            retry: Duration::from_secs(30),
            refresh: Duration::from_secs(60),
        }
    }
}

trait Transport {
    fn connect(&mut self) -> Result<(), String>;
    fn show(&mut self, activity: &PresenceActivity) -> Result<(), String>;
    /// Discord removes the activity when its connection closes.
    fn disconnect(&mut self);
}

fn run_worker(
    mut transport: impl Transport,
    updates: &Receiver<Option<PresenceActivity>>,
    timing: Timing,
) {
    let mut wanted: Option<PresenceActivity> = None;
    let mut shown: Option<PresenceActivity> = None;
    let mut connected = false;
    let mut next_send = Instant::now();

    loop {
        // Only the newest activity matters, so updates that arrive during the wait replace it.
        let received = if wanted.is_none() && !connected {
            match updates.recv() {
                Ok(update) => Ok(update),
                Err(_) => Err(RecvTimeoutError::Disconnected),
            }
        } else {
            let wake_at = if wanted == shown {
                next_send + timing.refresh
            } else {
                next_send
            };
            updates.recv_timeout(wake_at.saturating_duration_since(Instant::now()))
        };
        match received {
            Ok(update) => {
                wanted = update;
                // Turning the setting off takes effect at once.
                if wanted.is_none() && connected {
                    transport.disconnect();
                    connected = false;
                    shown = None;
                }
                continue;
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }

        let Some(activity) = wanted.as_ref() else {
            continue;
        };
        let result = if connected {
            transport.show(activity)
        } else {
            match transport.connect() {
                Ok(()) => {
                    connected = true;
                    transport.show(activity)
                }
                Err(err) => Err(err),
            }
        };
        match result {
            Ok(()) => {
                shown = wanted.clone();
                next_send = Instant::now() + timing.between_updates;
            }
            Err(err) => {
                // Expected whenever Discord is not running.
                tracing::debug!(error = %err, "Discord presence is not available");
                if connected {
                    transport.disconnect();
                    connected = false;
                }
                shown = None;
                next_send = Instant::now() + timing.retry;
            }
        }
    }
    if connected {
        transport.disconnect();
    }
}

struct DiscordTransport {
    client: DiscordIpcClient,
}

impl DiscordTransport {
    fn new() -> Self {
        Self {
            client: DiscordIpcClient::new(DISCORD_APPLICATION_ID),
        }
    }

    /// Reads up to the reply to the last command, so replies never fill the socket.
    fn read_reply(&mut self) -> Result<(), String> {
        loop {
            match self.client.recv() {
                Ok((OPCODE_FRAME, reply)) => {
                    let event = reply.get("evt").and_then(serde_json::Value::as_str);
                    if event == Some("ERROR") {
                        tracing::warn!(reply = %reply, "Discord refused the activity");
                    }
                    return Ok(());
                }
                Ok((OPCODE_PING, payload)) => {
                    if let Err(err) = self.client.send(payload, OPCODE_PONG) {
                        return Err(err.to_string());
                    }
                }
                Ok((OPCODE_CLOSE, reason)) => {
                    return Err(format!("Discord closed the connection: {reason}"));
                }
                Ok(_) => {}
                Err(err) => return Err(err.to_string()),
            }
        }
    }
}

impl Transport for DiscordTransport {
    fn connect(&mut self) -> Result<(), String> {
        match self.client.connect() {
            Ok(()) => Ok(()),
            Err(err) => Err(err.to_string()),
        }
    }

    fn show(&mut self, activity: &PresenceActivity) -> Result<(), String> {
        // Without this the member list only says "KingsCode".
        let mut payload = Activity::new()
            .details(clamp_text(&activity.details))
            .status_display_type(StatusDisplayType::Details);
        if let Some(state) = activity.state.as_deref() {
            payload = payload.state(clamp_text(state));
        }
        if let Some(started_at_ms) = activity.started_at_ms {
            payload = payload.timestamps(Timestamps::new().start(started_at_ms));
        }
        match self.client.set_activity(payload) {
            Ok(()) => self.read_reply(),
            Err(err) => Err(err.to_string()),
        }
    }

    fn disconnect(&mut self) {
        let _ = self.client.close();
    }
}

fn clamp_text(text: &str) -> String {
    if text.chars().count() <= MAX_TEXT_CHARS {
        return text.to_owned();
    }
    let mut clamped: String = text.chars().take(MAX_TEXT_CHARS - 1).collect();
    clamped.push('…');
    clamped
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, PartialEq, Eq)]
    enum Call {
        Connect,
        Show(String),
        Disconnect,
    }

    /// Reports every call, and fails the calls whose position is listed.
    struct FakeTransport {
        calls: Sender<Call>,
        failing: Vec<usize>,
        count: usize,
    }

    impl FakeTransport {
        fn record(&mut self, call: Call) -> Result<(), String> {
            let position = self.count;
            self.count += 1;
            let _ = self.calls.send(call);
            if self.failing.contains(&position) {
                Err("Discord is gone".into())
            } else {
                Ok(())
            }
        }
    }

    impl Transport for FakeTransport {
        fn connect(&mut self) -> Result<(), String> {
            self.record(Call::Connect)
        }
        fn show(&mut self, activity: &PresenceActivity) -> Result<(), String> {
            self.record(Call::Show(activity.details.clone()))
        }
        fn disconnect(&mut self) {
            let _ = self.record(Call::Disconnect);
        }
    }

    fn activity(details: &str) -> Option<PresenceActivity> {
        Some(PresenceActivity {
            details: details.into(),
            state: None,
            started_at_ms: None,
        })
    }

    fn show(details: &str) -> Call {
        Call::Show(details.into())
    }

    struct Worker {
        updates: Sender<Option<PresenceActivity>>,
        calls: Receiver<Call>,
    }

    impl Worker {
        fn start(failing: Vec<usize>, timing: Timing) -> Self {
            let (updates, receiver) = mpsc::channel();
            let (calls_tx, calls) = mpsc::channel();
            std::thread::spawn(move || {
                let transport = FakeTransport {
                    calls: calls_tx,
                    failing,
                    count: 0,
                };
                run_worker(transport, &receiver, timing);
            });
            Self { updates, calls }
        }

        fn send(&self, activity: Option<PresenceActivity>) {
            assert!(self.updates.send(activity).is_ok(), "worker stopped");
        }

        fn expect(&self, expected: &[Call]) {
            for call in expected {
                match self.calls.recv_timeout(Duration::from_secs(10)) {
                    Ok(actual) => assert_eq!(&actual, call),
                    Err(err) => panic!("expected {call:?}: {err}"),
                }
            }
        }
    }

    const NEVER: Duration = Duration::from_secs(3600);

    /// Without a real ID, Discord refuses every connection and the setting does nothing.
    #[test]
    fn the_application_id_is_set() {
        let digits = DISCORD_APPLICATION_ID
            .chars()
            .filter(char::is_ascii_digit)
            .count();
        assert_eq!(digits, DISCORD_APPLICATION_ID.len());
        assert!((17..=20).contains(&digits), "set DISCORD_APPLICATION_ID");
    }

    #[test]
    fn sends_only_the_newest_update_after_the_wait() {
        let worker = Worker::start(
            Vec::new(),
            Timing {
                between_updates: Duration::from_millis(300),
                retry: NEVER,
                refresh: NEVER,
            },
        );
        worker.send(activity("first"));
        worker.expect(&[Call::Connect, show("first")]);
        worker.send(activity("skipped"));
        worker.send(activity("last"));
        worker.expect(&[show("last")]);
    }

    #[test]
    fn clearing_disconnects_without_waiting() {
        let worker = Worker::start(
            Vec::new(),
            Timing {
                between_updates: NEVER,
                retry: NEVER,
                refresh: NEVER,
            },
        );
        worker.send(activity("working"));
        worker.expect(&[Call::Connect, show("working")]);
        worker.send(None);
        worker.expect(&[Call::Disconnect]);
    }

    #[test]
    fn retries_until_discord_starts() {
        let worker = Worker::start(
            vec![0, 1],
            Timing {
                between_updates: NEVER,
                retry: Duration::from_millis(5),
                refresh: NEVER,
            },
        );
        worker.send(activity("working"));
        worker.expect(&[Call::Connect, Call::Connect, Call::Connect, show("working")]);
    }

    #[test]
    fn a_refresh_reconnects_after_discord_restarts() {
        let worker = Worker::start(
            vec![2],
            Timing {
                between_updates: Duration::from_millis(5),
                retry: Duration::from_millis(5),
                refresh: Duration::from_millis(5),
            },
        );
        worker.send(activity("working"));
        worker.expect(&[
            Call::Connect,
            show("working"),
            show("working"),
            Call::Disconnect,
            Call::Connect,
            show("working"),
        ]);
    }

    #[test]
    fn long_text_is_cut_to_what_discord_accepts() {
        assert_eq!(clamp_text("Opus"), "Opus");
        let clamped = clamp_text(&"é".repeat(200));
        assert_eq!(clamped.chars().count(), MAX_TEXT_CHARS);
        assert!(clamped.ends_with('…'));
    }
}
