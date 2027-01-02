//! Tools only bot chats get: notify the user, remember a durable note, forget one, keep the
//! bot's work items current, schedule the bot's own follow-ups, and look at the other bots.
//!
//! Each resolves the calling thread's bot and refuses in any other chat, so an ordinary agent
//! session can neither post a notification as a bot, edit a bot's memory, nor change its items.

use crate::bot_assignments as engine;
use kingscode_protocol::{
    BotAssignment, BotAssignmentArtifactInput, BotAssignmentStepStatus, BotDeliveryState, BotRun,
    BotRunStatus, RuntimeMode,
};
use std::path::Path;

use kingscode_core::automation::{iso_from_ms, ms_from_iso};
use kingscode_core::{BotItemPatch, NewBotItem, NewBotMessage, NewNotification};
use kingscode_protocol::{
    Bot, BotItem, BotItemLink, BotItemQuestion, BotItemStatus, BotMessageKind, BotResultsTo,
    BotRunsIn, BotScheduleUpsertInput, NotificationAction, NotificationLevel,
    NotificationSourceKind, ScheduledTaskUpsertSchedule, TaskModelSelection,
};
use serde_json::{Value, json};

use super::{ToolContext, ToolResult, ToolSpec, optional_text, required_text};
use crate::automation_hub::HubEvent;
use crate::bot_home;

const MAX_TITLE_CHARS: usize = 200;
const MAX_BODY_CHARS: usize = 4_000;
const MAX_URL_CHARS: usize = 2_000;
const MAX_NOTE_CHARS: usize = 1_000;
const MAX_ITEM_TITLE_CHARS: usize = 200;
const MAX_DONE_MEANS_CHARS: usize = 1_000;
const MAX_QUESTION_CHARS: usize = 1_000;
const MAX_OPTION_CHARS: usize = 100;
const MAX_QUESTION_OPTIONS: usize = 6;
pub(super) const MAX_COMMENT_CHARS: usize = 4_000;
pub(super) const MAX_SCHEDULE_TITLE_CHARS: usize = 120;
pub(super) const MAX_SCHEDULE_PROMPT_CHARS: usize = 4_000;
const MAX_REMINDER_CHARS: usize = 1_000;
pub(super) const MAX_ID_CHARS: usize = 200;
/// An ISO 8601 timestamp with an offset fits easily in this many characters.
const MAX_ISO_CHARS: usize = 40;
/// The fastest a bot may schedule itself, so a bot never polls more often than this.
const MIN_EVERY_MINUTES: i64 = 15;
/// A week: the longest interval a bot may set.
const MAX_EVERY_MINUTES: i64 = 10_080;
/// 366 days, the furthest out a reminder may be set.
const MAX_REMIND_MINUTES: i64 = 527_040;
/// How far in the future a one-time schedule may fall.
const MAX_SCHEDULE_HORIZON_MS: i64 = 366 * 24 * 60 * 60 * 1_000;

/// Maximum inter-agent collaboration hop depth before refusing further wakes.
pub(super) const MAX_COLLAB_DEPTH: i64 = 4;
/// Maximum non-status-check messages one agent may send in [`PEER_MESSAGE_WINDOW_MS`].
pub(super) const MAX_PEER_MESSAGES_PER_WINDOW: i64 = 12;
/// Rolling window (10 minutes) for inter-agent message rate limiting.
pub(super) const PEER_MESSAGE_WINDOW_MS: i64 = 10 * 60 * 1_000;
/// Minimum interval (30 seconds) between recorded `status_check` events for the same pair.
const STATUS_CHECK_RECORD_COOLDOWN_MS: i64 = 30_000;

const ONLY_IN_BOT_CHAT: &str = "This tool only works in a bot's chat.";

/// The bot whose chat the calling session belongs to. A thread that is not a bot chat gets a
/// refusal the agent can read.
async fn calling_bot(ctx: &ToolContext) -> Result<Bot, String> {
    let bot_id = match ctx.state.store.get_thread(&ctx.session.thread_id).await {
        Ok(thread) => match thread.bot_id {
            Some(bot_id) => bot_id,
            None => return Err(ONLY_IN_BOT_CHAT.to_string()),
        },
        // A session outlives its thread only briefly; treat it like a non-bot chat.
        Err(_) => return Err(ONLY_IN_BOT_CHAT.to_string()),
    };
    match ctx
        .state
        .store
        .get_bot(&bot_id, &bot_home::bots_root(ctx.state.store.data_dir()))
        .await
    {
        Ok(bot) => Ok(bot),
        Err(err) => Err(format!("Could not read this chat's bot: {err}")),
    }
}

/// Whether a notification may open `url`: only `http` and `https`, so a click never runs a
/// script or opens a local file.
fn is_http_url(url: &str) -> bool {
    url.starts_with("https://") || url.starts_with("http://")
}

/// The JSON schema of a bot schedule, as [`parse_bot_schedule`] reads it.
pub(super) fn schedule_input_schema() -> Value {
    json!({
        "type": "object",
        "description": "One of: interval { every_minutes, at least 15 }; fixed_time { time: HH:MM, weekdays: [0..6], 0 = Sunday }; once { at: ISO 8601 with an offset }.",
        "properties": {
            "type": {
                "type": "string",
                "enum": ["interval", "fixed_time", "once"],
            },
            "every_minutes": {
                "type": "integer",
                "description": "Minutes between runs, from 15 to 10080.",
            },
            "time": {
                "type": "string",
                "description": "Local time of day as HH:MM.",
            },
            "weekdays": {
                "type": "array",
                "items": { "type": "integer" },
                "description": "Days from 0 (Sunday) to 6; empty means every day.",
            },
            "at": {
                "type": "string",
                "description": "When it runs once, as ISO 8601 with an offset.",
            },
        },
        "required": ["type"],
    })
}

fn artifact_schema() -> Value {
    json!({"type":"object","properties":{"kind":{"enum":["image","link","file","report","pr","diff"]},"title":{"type":"string"},"path":{"type":"string"},"url":{"type":"string"},"note":{"type":"string"},"intended_for":{"type":"string"},"assignment_id":{"type":"string"}},"required":["kind","title"]})
}
pub(super) fn specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: "bot_notify",
            description: "Notify the user about this bot's work. Use it when a run finishes, when you need the user, or when you could not finish. The notification opens this chat, and the url when given.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "title": {
                        "type": "string",
                        "description": "One short line telling the user what happened (up to 200 characters).",
                        "maxLength": MAX_TITLE_CHARS,
                    },
                    "body": {
                        "type": "string",
                        "description": "Optional details (up to 4000 characters).",
                        "maxLength": MAX_BODY_CHARS,
                    },
                    "url": {
                        "type": "string",
                        "description": "Optional http(s) link to open with the notification (up to 2000 characters).",
                        "maxLength": MAX_URL_CHARS,
                    },
                },
                "required": ["title"],
            }),
        },
        ToolSpec {
            name: "bot_remember",
            description: "Add one durable note to this bot's MEMORY.md, so you recall it in every chat. Keep it to one short line.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "note": {
                        "type": "string",
                        "description": "One single-line note (up to 1000 characters).",
                        "maxLength": MAX_NOTE_CHARS,
                    },
                },
                "required": ["note"],
            }),
        },
        ToolSpec {
            name: "bot_forget",
            description: "Remove every note in this bot's MEMORY.md that contains the given text.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "text": {
                        "type": "string",
                        "description": "Text a remembered note must contain to be removed (up to 1000 characters).",
                        "maxLength": MAX_NOTE_CHARS,
                    },
                },
                "required": ["text"],
            }),
        },
        ToolSpec {
            name: "bot_item_add",
            description: "Add one item to your work tracker: a commitment you made or a question for the owner. A question makes the item wait on the owner. Returns the item's number.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "title": {
                        "type": "string",
                        "description": "One short line naming the item (up to 200 characters).",
                        "maxLength": MAX_ITEM_TITLE_CHARS,
                    },
                    "done_means": {
                        "type": "string",
                        "description": "How the owner can tell the item is finished (up to 1000 characters).",
                        "maxLength": MAX_DONE_MEANS_CHARS,
                    },
                    "status": {
                        "type": "string",
                        "enum": ["planned", "working", "waiting"],
                        "description": "Where the item starts; defaults to planned.",
                    },
                    "question": {
                        "type": "object",
                        "description": "A decision you need from the owner.",
                        "properties": {
                            "ask": {
                                "type": "string",
                                "description": "The question (up to 1000 characters).",
                                "maxLength": MAX_QUESTION_CHARS,
                            },
                            "options": {
                                "type": "array",
                                "description": "Short choices for the owner, at most 6.",
                                "items": {
                                    "type": "string",
                                    "maxLength": MAX_OPTION_CHARS,
                                },
                                "maxItems": MAX_QUESTION_OPTIONS,
                            },
                            "recommended": {
                                "type": "string",
                                "description": "The option you suggest, when you have a preference.",
                                "maxLength": MAX_OPTION_CHARS,
                            },
                        },
                        "required": ["ask"],
                    },
                },
                "required": ["title"],
            }),
        },
        ToolSpec {
            name: "bot_item_update",
            description: "Change one of your work items by number: its title, done means, status, question, or a comment in its history.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "number": {
                        "type": "integer",
                        "description": "The item's number, as bot_item_add returned it.",
                    },
                    "title": {
                        "type": "string",
                        "description": "A new name for the item (up to 200 characters).",
                        "maxLength": MAX_ITEM_TITLE_CHARS,
                    },
                    "done_means": {
                        "type": "string",
                        "description": "How the owner can tell the item is finished (up to 1000 characters).",
                        "maxLength": MAX_DONE_MEANS_CHARS,
                    },
                    "status": {
                        "type": "string",
                        "enum": ["planned", "working", "waiting", "needs_you", "done", "canceled"],
                        "description": "The item's new status.",
                    },
                    "question": {
                        "type": "object",
                        "description": "A decision you need from the owner; it makes the item needs_you.",
                        "properties": {
                            "ask": {
                                "type": "string",
                                "description": "The question (up to 1000 characters).",
                                "maxLength": MAX_QUESTION_CHARS,
                            },
                            "options": {
                                "type": "array",
                                "description": "Short choices for the owner, at most 6.",
                                "items": {
                                    "type": "string",
                                    "maxLength": MAX_OPTION_CHARS,
                                },
                                "maxItems": MAX_QUESTION_OPTIONS,
                            },
                            "recommended": {
                                "type": "string",
                                "description": "The option you suggest, when you have a preference.",
                                "maxLength": MAX_OPTION_CHARS,
                            },
                        },
                        "required": ["ask"],
                    },
                    "comment": {
                        "type": "string",
                        "description": "A note for the item's history (up to 4000 characters).",
                        "maxLength": MAX_COMMENT_CHARS,
                    },
                },
                "required": ["number"],
            }),
        },
        ToolSpec {
            name: "bot_item_list",
            description: "List your work items: open ones first, then closed ones when asked for.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "include_closed": {
                        "type": "boolean",
                        "description": "Also list done and canceled items.",
                    },
                },
            }),
        },
        ToolSpec {
            name: "bot_schedule_create",
            description: "Schedule one of your own follow-ups or recurring checks. You may schedule at most once every 15 minutes; webhook schedules are not available to bots.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "title": {
                        "type": "string",
                        "description": "One short line naming the schedule (up to 120 characters).",
                        "maxLength": MAX_SCHEDULE_TITLE_CHARS,
                    },
                    "prompt": {
                        "type": "string",
                        "description": "What to do when it fires (up to 4000 characters).",
                        "maxLength": MAX_SCHEDULE_PROMPT_CHARS,
                    },
                    "schedule": schedule_input_schema(),
                    "runs_in": {
                        "type": "string",
                        "enum": ["new_chat", "home_chat"],
                        "description": "Where the run works; defaults to new_chat.",
                    },
                    "results_to": {
                        "type": "string",
                        "enum": ["chat", "notification", "none"],
                        "description": "Where the outcome goes; defaults to notification.",
                    },
                },
                "required": ["title", "prompt", "schedule"],
            }),
        },
        ToolSpec {
            name: "bot_remind",
            description: "Set one reminder for yourself, either in a number of minutes or at one time. Like a once schedule, it wakes you in your home chat and notifies the owner.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "message": {
                        "type": "string",
                        "description": "What to be reminded of (up to 1000 characters).",
                        "maxLength": MAX_REMINDER_CHARS,
                    },
                    "in_minutes": {
                        "type": "integer",
                        "description": "Minutes from now, from 1 to 527040 (366 days).",
                    },
                    "at": {
                        "type": "string",
                        "description": "When to be reminded, as ISO 8601 with an offset.",
                    },
                },
                "required": ["message"],
            }),
        },
        ToolSpec {
            name: "bot_schedule_list",
            description: "List your own schedules and reminders.",
            input_schema: json!({
                "type": "object",
                "properties": {},
            }),
        },
        ToolSpec {
            name: "bot_schedule_delete",
            description: "Delete one of your own schedules or reminders by its id.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "id": {
                        "type": "string",
                        "description": "The schedule id a create or list returned.",
                        "maxLength": MAX_ID_CHARS,
                    },
                },
                "required": ["id"],
            }),
        },
        ToolSpec {
            name: "bot_list",
            description: "List every KingsCode agent: its id, name, slug, purpose, live status, active subject, open needs-you count, and whether it is paused.",
            input_schema: json!({
                "type": "object",
                "properties": {},
            }),
        },
        ToolSpec {
            name: "bot_check_peer",
            description: "Check another agent's live status, active run, last 3 runs, open work items, and recent messages between you two.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "bot": {
                        "type": "string",
                        "description": "The peer agent's id, slug, or name.",
                        "maxLength": MAX_ID_CHARS,
                    },
                },
                "required": ["bot"],
            }),
        },
        ToolSpec {
            name: "bot_assignment_status",
            description: "Read your assignment, steps, reports and visible artifacts.",
            input_schema: json!({"type":"object","properties":{"assignment_id":{"type":"string"}}}),
        },
        ToolSpec {
            name: "bot_artifact_attach",
            description: "Attach a versioned file, link or report to your assignment.",
            input_schema: artifact_schema(),
        },
        ToolSpec {
            name: "bot_assign_step",
            description: "Delegate a step to a Knight. By default you receive a review step when delegated work finishes. Pass depends_on with step IDs to wait for upstream steps before starting (fan-in supported). Pass worktree: true when delegating parallel code edits so teammates do not overwrite each other's files.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "assignment_id": {"type": "string"},
                    "acceptance_criteria": {"type": "string"},
                    "artifacts": {"type": "array", "items": artifact_schema()},
                    "notify_on_complete": {"type": "boolean", "default": true},
                    "depends_on": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Optional step IDs in this assignment that must finish before this Knight starts (fan-in supported)."
                    },
                    "worktree": {
                        "type": "boolean",
                        "description": "Run this Knight in an isolated git worktree so parallel code edits do not conflict."
                    },
                    "bot": {"type": "string"},
                    "instructions": {"type": "string", "maxLength": MAX_BODY_CHARS},
                    "role_label": {"type": "string", "description": "Use Correction only when sending a knight its own completed work back for fixes."},
                    "provider": {"type": "string"},
                    "model": {"type": "string"}
                },
                "required": ["bot", "instructions"]
            }),
        },
        ToolSpec {
            name: "bot_propose_knight",
            description: "Ask the owner on an approval card to create a missing specialist knight when a task calls for one that does not exist. Always waits for owner approval; access is capped at the caller's level (defaults to approval-required).",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "name": {"type": "string", "maxLength": 80},
                    "purpose": {"type": "string", "maxLength": 1000},
                    "instructions": {"type": "string", "maxLength": 16000, "description": "Proposed SOUL.md instructions for the specialist knight."},
                    "reason": {"type": "string", "maxLength": 1000, "description": "Why this specialist is needed for the current task."},
                    "project_ids": {"type": "array", "items": {"type": "string"}, "maxItems": 20},
                    "agent_id": {"type": "string", "maxLength": MAX_ID_CHARS},
                    "model": {"type": "string", "maxLength": MAX_ID_CHARS},
                    "access": {"type": "string", "enum": ["approval-required", "auto-accept-edits", "auto", "full-access"]}
                },
                "required": ["name", "purpose", "instructions"]
            }),
        },
        ToolSpec {
            name: "bot_request_unpause",
            description: "Ask the owner on an approval card to resume a paused knight so it can participate in the current task. Always waits for owner approval.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "bot": {"type": "string", "maxLength": MAX_ID_CHARS, "description": "The paused knight's id, slug, or name."},
                    "reason": {"type": "string", "maxLength": 1000, "description": "Why this knight should be resumed."}
                },
                "required": ["bot"]
            }),
        },
        ToolSpec {
            name: "bot_message_peer",
            description: "Send a message, handoff, or reply to another KingsCode agent. By default wakes the target agent to respond or continue work (subject to loop-depth and rate limits).",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "assignment_id": {"type": "string"},
                    "acceptance_criteria": {"type": "string"},
                    "artifacts": {"type": "array", "items": artifact_schema()},
                    "notify_on_complete": {"type": "boolean"},
                    "bot": {
                        "type": "string",
                        "description": "The peer agent's id, slug, or name.",
                        "maxLength": MAX_ID_CHARS,
                    },
                    "message": {
                        "type": "string",
                        "description": "Concise message, handoff brief, or reply (up to 4000 characters).",
                        "maxLength": MAX_BODY_CHARS,
                    },
                    "kind": {
                        "type": "string",
                        "enum": ["message", "handoff", "reply"],
                        "description": "Collaboration message type; defaults to message.",
                    },
                    "subject": {
                        "type": "string",
                        "description": "Optional short topic line (up to 200 characters).",
                        "maxLength": MAX_TITLE_CHARS,
                    },
                    "wake": {
                        "type": "boolean",
                        "description": "Whether to wake the peer agent right away; defaults to true.",
                    },
                    "provider": {
                        "type": "string",
                        "description": "Optional provider/agent id or name to run the peer on for this wake-up only (e.g. 'claude', 'codex', 'opencode'). Leaves the peer's saved default unchanged.",
                        "maxLength": MAX_ID_CHARS,
                    },
                    "model": {
                        "type": "string",
                        "description": "Optional model slug to run the peer on for this wake-up only (e.g. 'claude-sonnet-4-5', 'gpt-5'). Leaves the peer's saved default unchanged.",
                        "maxLength": MAX_ID_CHARS,
                    },
                },
                "required": ["bot", "message"],
            }),
        },
        ToolSpec {
            name: "bot_chats",
            description: "List your own chats, with the home chat marked.",
            input_schema: json!({
                "type": "object",
                "properties": {},
            }),
        },
    ]
}

pub(super) async fn bot_notify(ctx: &ToolContext, args: &Value) -> ToolResult {
    let bot = match calling_bot(ctx).await {
        Ok(bot) => bot,
        Err(message) => return ToolResult::Err(message),
    };
    let title = match required_text(args, "title", MAX_TITLE_CHARS) {
        Ok(title) => title,
        Err(message) => return ToolResult::Err(message),
    };
    let body = match optional_text(args, "body", MAX_BODY_CHARS) {
        Ok(body) => body,
        Err(message) => return ToolResult::Err(message),
    };
    let url = match optional_text(args, "url", MAX_URL_CHARS) {
        Ok(Some(url)) if is_http_url(&url) => Some(url),
        Ok(Some(_)) => {
            return ToolResult::Err("`url` must start with https:// or http://".to_string());
        }
        Ok(None) => None,
        Err(message) => return ToolResult::Err(message),
    };
    let mut actions = vec![NotificationAction::OpenThread {
        thread_id: ctx.session.thread_id.clone(),
    }];
    if let Some(url) = url {
        actions.push(NotificationAction::OpenUrl { url });
    }
    // The bot's notification policy chooses whether the inbox raises a desktop alert; it never
    // stops the bot from telling the user something itself.
    let input = NewNotification {
        source_kind: NotificationSourceKind::Bot,
        source_id: Some(bot.id),
        level: NotificationLevel::Info,
        title,
        body,
        actions,
        sound: None,
    };
    match crate::notifications::notify(&ctx.state, input).await {
        Ok(notification) => ToolResult::Ok(json!({ "notificationId": notification.id })),
        Err(err) => ToolResult::Err(format!("Could not send the notification: {err}")),
    }
}

pub(super) async fn bot_remember(ctx: &ToolContext, args: &Value) -> ToolResult {
    let bot = match calling_bot(ctx).await {
        Ok(bot) => bot,
        Err(message) => return ToolResult::Err(message),
    };
    let note = match required_text(args, "note", MAX_NOTE_CHARS) {
        Ok(note) => note,
        Err(message) => return ToolResult::Err(message),
    };
    match bot_home::remember(Path::new(&bot.home_path), &note).await {
        Ok(()) => ToolResult::Ok(json!({ "remembered": note })),
        Err(err) => ToolResult::Err(format!("Could not remember the note: {err}")),
    }
}

pub(super) async fn bot_forget(ctx: &ToolContext, args: &Value) -> ToolResult {
    let bot = match calling_bot(ctx).await {
        Ok(bot) => bot,
        Err(message) => return ToolResult::Err(message),
    };
    let text = match required_text(args, "text", MAX_NOTE_CHARS) {
        Ok(text) => text,
        Err(message) => return ToolResult::Err(message),
    };
    match bot_home::forget(Path::new(&bot.home_path), &text).await {
        Ok(removed) => ToolResult::Ok(json!({ "removed": removed })),
        Err(err) => ToolResult::Err(format!("Could not forget the note: {err}")),
    }
}

/// The wire word for an item status, as the web app and protocol spell it.
fn status_word(status: BotItemStatus) -> &'static str {
    match status {
        BotItemStatus::Planned => "planned",
        BotItemStatus::Working => "working",
        BotItemStatus::Waiting => "waiting",
        BotItemStatus::NeedsYou => "needs_you",
        BotItemStatus::Done => "done",
        BotItemStatus::Canceled => "canceled",
    }
}

/// Reads one of the item status words an agent may write.
pub(super) fn parse_status(text: &str) -> Result<BotItemStatus, String> {
    match text.trim().to_ascii_lowercase().as_str() {
        "planned" => Ok(BotItemStatus::Planned),
        "working" => Ok(BotItemStatus::Working),
        "waiting" => Ok(BotItemStatus::Waiting),
        "needs_you" => Ok(BotItemStatus::NeedsYou),
        "done" => Ok(BotItemStatus::Done),
        "canceled" | "cancelled" => Ok(BotItemStatus::Canceled),
        _ => Err(format!(
            "unknown status `{text}`: use planned, working, waiting, needs_you, done or canceled"
        )),
    }
}

/// A required whole-number argument; an item's `number` is the only one today.
pub(super) fn required_number(args: &Value, key: &str) -> Result<i64, String> {
    match args.get(key) {
        None | Some(Value::Null) => Err(format!("`{key}` is required")),
        Some(Value::Number(number)) => match number.as_i64() {
            Some(value) => Ok(value),
            None => Err(format!("`{key}` must be a whole number")),
        },
        Some(_) => Err(format!("`{key}` must be a whole number")),
    }
}

/// The current time in epoch milliseconds.
fn now_ms() -> i64 {
    jiff::Timestamp::now().as_millisecond()
}

/// The `weekdays` list of a fixed-time schedule: 0 (Sunday) to 6 (Saturday). Missing or empty
/// means every day; duplicates are dropped so the stored list stays tidy.
fn parse_weekdays(schedule: &Value) -> Result<Vec<u8>, String> {
    let values = match schedule.get("weekdays") {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(values)) => values,
        Some(_) => {
            return Err("`weekdays` must be a list of numbers from 0 (Sunday) to 6".to_string());
        }
    };
    let mut weekdays = Vec::with_capacity(values.len());
    for value in values {
        let Some(day) = value.as_u64() else {
            return Err("`weekdays` must be a list of numbers from 0 (Sunday) to 6".to_string());
        };
        if day > 6 {
            return Err("`weekdays` must be a list of numbers from 0 (Sunday) to 6".to_string());
        }
        let day = day as u8;
        if !weekdays.contains(&day) {
            weekdays.push(day);
        }
    }
    Ok(weekdays)
}

/// An ISO 8601 time with an offset, checked to be in the future and within 366 days. Returns the
/// same instant in the canonical form the scheduler stores.
fn future_iso(text: &str, now_ms: i64, what: &str) -> Result<String, String> {
    let at = match ms_from_iso(text) {
        Some(at) => at,
        None => {
            return Err(format!(
                "{what} needs an ISO 8601 date and time with an offset"
            ));
        }
    };
    if at <= now_ms {
        return Err(format!("{what} must be in the future"));
    }
    if at > now_ms.saturating_add(MAX_SCHEDULE_HORIZON_MS) {
        return Err(format!("{what} must be within 366 days"));
    }
    Ok(iso_from_ms(at))
}

/// The schedule from a `bot_schedule_create` argument, in the shape the scheduler stores.
///
/// Webhook schedules are refused: a bot must not open URLs into itself, so only the owner can
/// make those.
pub(super) fn parse_bot_schedule(schedule: &Value) -> Result<ScheduledTaskUpsertSchedule, String> {
    if !schedule.is_object() {
        return Err("`schedule` must be an object".to_string());
    }
    let kind = match schedule.get("type").and_then(Value::as_str) {
        Some(kind) => kind,
        None => return Err("`schedule.type` must be interval, fixed_time or once".to_string()),
    };
    match kind {
        "interval" => {
            let minutes = match required_number(schedule, "every_minutes") {
                Ok(minutes) => minutes,
                Err(message) => return Err(message),
            };
            if minutes < MIN_EVERY_MINUTES {
                return Err(format!(
                    "`every_minutes` must be at least {MIN_EVERY_MINUTES}: a bot must not poll faster."
                ));
            }
            if minutes > MAX_EVERY_MINUTES {
                return Err(format!(
                    "`every_minutes` must be at most {MAX_EVERY_MINUTES} (7 days)."
                ));
            }
            Ok(ScheduledTaskUpsertSchedule::Interval {
                every_ms: minutes.saturating_mul(60_000),
            })
        }
        "fixed_time" => {
            let time = match required_text(schedule, "time", MAX_ISO_CHARS) {
                Ok(time) => time,
                Err(message) => return Err(message),
            };
            if crate::scheduler::next_fixed_time_ms(&time, &[], 0).is_none() {
                return Err("`time` must be a 24-hour local time like 09:30".to_string());
            }
            let weekdays = match parse_weekdays(schedule) {
                Ok(weekdays) => weekdays,
                Err(message) => return Err(message),
            };
            Ok(ScheduledTaskUpsertSchedule::FixedTime {
                time_of_day: time,
                weekdays,
            })
        }
        "once" => {
            let at = match required_text(schedule, "at", MAX_ISO_CHARS) {
                Ok(at) => at,
                Err(message) => return Err(message),
            };
            match future_iso(&at, now_ms(), "`at`") {
                Ok(at) => Ok(ScheduledTaskUpsertSchedule::Once { run_at: at }),
                Err(message) => Err(message),
            }
        }
        "webhook" => Err(
            "A bot cannot create webhook schedules; use interval, fixed_time or once.".to_string(),
        ),
        other => Err(format!(
            "unknown schedule type `{other}`: use interval, fixed_time or once"
        )),
    }
}

/// The when of a `bot_remind` argument: exactly one of `in_minutes` or `at`, as ISO 8601.
fn parse_reminder_time(args: &Value, now_ms: i64) -> Result<String, String> {
    let in_minutes = match args.get("in_minutes") {
        None | Some(Value::Null) => None,
        Some(Value::Number(number)) => match number.as_i64() {
            Some(minutes) => Some(minutes),
            None => return Err("`in_minutes` must be a whole number".to_string()),
        },
        Some(_) => return Err("`in_minutes` must be a whole number".to_string()),
    };
    let at = match optional_text(args, "at", MAX_ISO_CHARS) {
        Ok(at) => at,
        Err(message) => return Err(message),
    };
    match (in_minutes, at) {
        (Some(_), Some(_)) => Err("give exactly one of `in_minutes` or `at`".to_string()),
        (None, None) => Err("give one of `in_minutes` or `at`".to_string()),
        (Some(minutes), None) => {
            if !(1..=MAX_REMIND_MINUTES).contains(&minutes) {
                return Err(format!(
                    "`in_minutes` must be between 1 and {MAX_REMIND_MINUTES}"
                ));
            }
            Ok(iso_from_ms(
                now_ms.saturating_add(minutes.saturating_mul(60_000)),
            ))
        }
        (None, Some(at)) => future_iso(&at, now_ms, "`at`"),
    }
}

/// Where a bot-created schedule's run works, defaulting to a fresh chat.
pub(super) fn schedule_runs_in(args: &Value) -> Result<BotRunsIn, String> {
    match optional_text(args, "runs_in", MAX_OPTION_CHARS) {
        Ok(Some(word)) => match word.as_str() {
            "new_chat" => Ok(BotRunsIn::NewChat),
            "home_chat" => Ok(BotRunsIn::HomeChat),
            _ => Err("`runs_in` must be new_chat or home_chat".to_string()),
        },
        Ok(None) => Ok(BotRunsIn::NewChat),
        Err(message) => Err(message),
    }
}

/// Where a bot-created schedule's outcome goes, defaulting to a notification.
pub(super) fn schedule_results_to(args: &Value) -> Result<BotResultsTo, String> {
    match optional_text(args, "results_to", MAX_OPTION_CHARS) {
        Ok(Some(word)) => match word.as_str() {
            "chat" => Ok(BotResultsTo::Chat),
            "notification" => Ok(BotResultsTo::Notification),
            "none" => Ok(BotResultsTo::None),
            _ => Err("`results_to` must be chat, notification or none".to_string()),
        },
        Ok(None) => Ok(BotResultsTo::Notification),
        Err(message) => Err(message),
    }
}

/// The `question` object, when the caller gives one.
fn parse_question(args: &Value) -> Result<Option<BotItemQuestion>, String> {
    let question = match args.get("question") {
        None | Some(Value::Null) => return Ok(None),
        Some(value @ Value::Object(_)) => value,
        Some(_) => return Err("`question` must be an object".to_string()),
    };
    let ask = match required_text(question, "ask", MAX_QUESTION_CHARS) {
        Ok(ask) => ask,
        Err(message) => return Err(message),
    };
    let options = match question.get("options") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(values)) => {
            if values.len() > MAX_QUESTION_OPTIONS {
                return Err(format!(
                    "`question.options` accepts at most {MAX_QUESTION_OPTIONS} choices"
                ));
            }
            let mut options = Vec::with_capacity(values.len());
            for value in values {
                let Value::String(text) = value else {
                    return Err("`question.options` must be strings".to_string());
                };
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    return Err("`question.options` choices cannot be empty".to_string());
                }
                if trimmed.chars().count() > MAX_OPTION_CHARS {
                    return Err(format!(
                        "`question.options` choices are at most {MAX_OPTION_CHARS} characters"
                    ));
                }
                options.push(trimmed.to_string());
            }
            options
        }
        Some(_) => return Err("`question.options` must be a list of strings".to_string()),
    };
    let recommended = match optional_text(question, "recommended", MAX_OPTION_CHARS) {
        Ok(recommended) => recommended,
        Err(message) => return Err(message),
    };
    Ok(Some(BotItemQuestion {
        ask,
        options,
        recommended,
        only_options: false,
    }))
}

/// One item as `bot_item_list` spells it: the number, title, status, and optional details.
pub(super) fn item_summary(item: &BotItem) -> Value {
    let mut summary = serde_json::Map::new();
    summary.insert("number".to_string(), json!(item.number));
    summary.insert("title".to_string(), json!(item.title));
    summary.insert("status".to_string(), json!(status_word(item.status)));
    if let Some(done_means) = &item.done_means {
        summary.insert("doneMeans".to_string(), json!(done_means));
    }
    if let Some(question) = &item.question {
        let mut shape = serde_json::Map::new();
        shape.insert("ask".to_string(), json!(question.ask));
        shape.insert("options".to_string(), json!(question.options));
        if let Some(recommended) = &question.recommended {
            shape.insert("recommended".to_string(), json!(recommended));
        }
        summary.insert("question".to_string(), Value::Object(shape));
    }
    Value::Object(summary)
}

/// Tells the owner about an item that now needs them, when the bot's policy asks for it.
async fn notify_needs_you(ctx: &ToolContext, bot: &Bot, item: &BotItem) {
    if let Ok(Some(run)) = ctx
        .state
        .store
        .active_bot_run_for_thread(&ctx.session.thread_id)
        .await
        && run.assignment_id.is_some()
    {
        let _ = ctx
            .state
            .store
            .set_bot_assignment_step_needs_you_by_run(&run.id, true)
            .await;
        ctx.state
            .automation_hub
            .publish(HubEvent::BotAssignmentsChanged);
    }
    if !bot.notifications.needs_you {
        return;
    }
    let Some(question) = &item.question else {
        return;
    };
    let input = NewNotification {
        source_kind: NotificationSourceKind::Bot,
        source_id: Some(bot.id.clone()),
        level: NotificationLevel::Attention,
        title: format!("{} needs you", bot.name),
        body: Some(question.ask.clone()),
        actions: vec![
            NotificationAction::OpenItem {
                bot_id: bot.id.clone(),
                item_id: item.id.clone(),
            },
            NotificationAction::OpenThread {
                thread_id: ctx.session.thread_id.clone(),
            },
        ],
        sound: None,
    };
    if let Err(err) = crate::notifications::notify(&ctx.state, input).await {
        tracing::warn!(error = %err, bot_id = %bot.id, "failed to post a needs-you notification");
    }
}

pub(super) async fn bot_item_add(ctx: &ToolContext, args: &Value) -> ToolResult {
    let bot = match calling_bot(ctx).await {
        Ok(bot) => bot,
        Err(message) => return ToolResult::Err(message),
    };
    let title = match required_text(args, "title", MAX_ITEM_TITLE_CHARS) {
        Ok(title) => title,
        Err(message) => return ToolResult::Err(message),
    };
    let done_means = match optional_text(args, "done_means", MAX_DONE_MEANS_CHARS) {
        Ok(done_means) => done_means,
        Err(message) => return ToolResult::Err(message),
    };
    let status = match optional_text(args, "status", MAX_OPTION_CHARS) {
        Ok(Some(text)) => match parse_status(&text) {
            Ok(status) => status,
            Err(message) => return ToolResult::Err(message),
        },
        Ok(None) => BotItemStatus::Planned,
        Err(message) => return ToolResult::Err(message),
    };
    // A new item starts open; a question alone makes it wait on the owner.
    if !matches!(
        status,
        BotItemStatus::Planned | BotItemStatus::Working | BotItemStatus::Waiting
    ) {
        return ToolResult::Err(
            "`status` must be planned, working or waiting; use bot_item_update to close an item"
                .to_string(),
        );
    }
    let question = match parse_question(args) {
        Ok(question) => question,
        Err(message) => return ToolResult::Err(message),
    };
    let input = NewBotItem {
        title,
        done_means,
        status,
        question,
        links: vec![BotItemLink::Thread {
            thread_id: ctx.session.thread_id.clone(),
        }],
    };
    let item = match ctx.state.store.create_bot_item(&bot.id, input, "bot").await {
        Ok(item) => item,
        Err(err) => return ToolResult::Err(format!("Could not add the item: {err}")),
    };
    ctx.state.automation_hub.publish(HubEvent::BotsChanged);
    // An added item never waited on the owner before, so a question is always worth telling them.
    if item.status == BotItemStatus::NeedsYou {
        if let Ok(Some(run)) = ctx
            .state
            .store
            .active_bot_run_for_thread(&ctx.session.thread_id)
            .await
            && let (Some(assignment_id), Some(step_id)) =
                (run.assignment_id.as_deref(), run.assignment_step_id.as_deref())
        {
            let _ = ctx
                .state
                .store
                .set_bot_item_assignment(&item.id, assignment_id, step_id)
                .await;
        }
        notify_needs_you(ctx, &bot, &item).await;
    }
    ToolResult::Ok(json!({
        "number": item.number,
        "status": status_word(item.status),
    }))
}

pub(super) async fn bot_item_update(ctx: &ToolContext, args: &Value) -> ToolResult {
    let bot = match calling_bot(ctx).await {
        Ok(bot) => bot,
        Err(message) => return ToolResult::Err(message),
    };
    let number = match required_number(args, "number") {
        Ok(number) => number,
        Err(message) => return ToolResult::Err(message),
    };
    let existing = match ctx
        .state
        .store
        .get_bot_item_by_number(&bot.id, number)
        .await
    {
        Ok(item) => item,
        Err(err) => return ToolResult::Err(format!("Could not read item #{number}: {err}")),
    };
    let title = match optional_text(args, "title", MAX_ITEM_TITLE_CHARS) {
        Ok(title) => title,
        Err(message) => return ToolResult::Err(message),
    };
    let done_means = match optional_text(args, "done_means", MAX_DONE_MEANS_CHARS) {
        Ok(done_means) => done_means,
        Err(message) => return ToolResult::Err(message),
    };
    let status = match optional_text(args, "status", MAX_OPTION_CHARS) {
        Ok(Some(text)) => match parse_status(&text) {
            Ok(status) => Some(status),
            Err(message) => return ToolResult::Err(message),
        },
        Ok(None) => None,
        Err(message) => return ToolResult::Err(message),
    };
    let question = match parse_question(args) {
        Ok(question) => question,
        Err(message) => return ToolResult::Err(message),
    };
    let comment = match optional_text(args, "comment", MAX_COMMENT_CHARS) {
        Ok(comment) => comment,
        Err(message) => return ToolResult::Err(message),
    };
    // The item remembers the chats it came from, so the owner can follow its history.
    let link = BotItemLink::Thread {
        thread_id: ctx.session.thread_id.clone(),
    };
    let add_links = if existing.links.contains(&link) {
        Vec::new()
    } else {
        vec![link]
    };
    let patch = BotItemPatch {
        title,
        done_means: done_means.map(Some),
        status,
        question: question.map(Some),
        add_links,
    };
    let item = match ctx
        .state
        .store
        .update_bot_item(&existing.id, patch, None, "bot")
        .await
    {
        Ok(item) => item,
        Err(err) => return ToolResult::Err(format!("Could not update item #{number}: {err}")),
    };
    if let Some(comment) = &comment
        && let Err(err) = ctx
            .state
            .store
            .add_bot_item_event(&item.id, "bot", "comment", Some(comment))
            .await
    {
        return ToolResult::Err(format!("Could not comment on item #{number}: {err}"));
    }
    ctx.state.automation_hub.publish(HubEvent::BotsChanged);
    if item.status == BotItemStatus::NeedsYou && existing.status != BotItemStatus::NeedsYou {
        if let Ok(Some(run)) = ctx
            .state
            .store
            .active_bot_run_for_thread(&ctx.session.thread_id)
            .await
            && let (Some(assignment_id), Some(step_id)) =
                (run.assignment_id.as_deref(), run.assignment_step_id.as_deref())
        {
            let _ = ctx
                .state
                .store
                .set_bot_item_assignment(&item.id, assignment_id, step_id)
                .await;
        }
        notify_needs_you(ctx, &bot, &item).await;
    }
    ToolResult::Ok(json!({
        "number": item.number,
        "status": status_word(item.status),
    }))
}

pub(super) async fn bot_item_list(ctx: &ToolContext, args: &Value) -> ToolResult {
    let bot = match calling_bot(ctx).await {
        Ok(bot) => bot,
        Err(message) => return ToolResult::Err(message),
    };
    let include_closed = match args.get("include_closed") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(include)) => *include,
        Some(_) => return ToolResult::Err("`include_closed` must be true or false".to_string()),
    };
    let items = match ctx
        .state
        .store
        .list_bot_items(&bot.id, include_closed)
        .await
    {
        Ok(items) => items,
        Err(err) => return ToolResult::Err(format!("Could not list the items: {err}")),
    };
    ToolResult::Ok(Value::Array(items.iter().map(item_summary).collect()))
}

pub(super) async fn bot_schedule_create(ctx: &ToolContext, args: &Value) -> ToolResult {
    let bot = match calling_bot(ctx).await {
        Ok(bot) => bot,
        Err(message) => return ToolResult::Err(message),
    };
    let title = match required_text(args, "title", MAX_SCHEDULE_TITLE_CHARS) {
        Ok(title) => title,
        Err(message) => return ToolResult::Err(message),
    };
    let prompt = match required_text(args, "prompt", MAX_SCHEDULE_PROMPT_CHARS) {
        Ok(prompt) => prompt,
        Err(message) => return ToolResult::Err(message),
    };
    let schedule = match args.get("schedule") {
        Some(schedule) => match parse_bot_schedule(schedule) {
            Ok(schedule) => schedule,
            Err(message) => return ToolResult::Err(message),
        },
        None => return ToolResult::Err("`schedule` is required".to_string()),
    };
    let runs_in = match schedule_runs_in(args) {
        Ok(runs_in) => runs_in,
        Err(message) => return ToolResult::Err(message),
    };
    let results_to = match schedule_results_to(args) {
        Ok(results_to) => results_to,
        Err(message) => return ToolResult::Err(message),
    };
    let input = BotScheduleUpsertInput {
        bot_id: bot.id,
        id: None,
        title,
        prompt,
        enabled: true,
        schedule,
        runs_in: Some(runs_in),
        results_to: Some(results_to),
    };
    match crate::bot_rpc::save_bot_schedule(&ctx.state, input).await {
        Ok(schedule) => ToolResult::Ok(json!({
            "id": schedule.task.id,
            "nextRunAt": schedule.task.next_run_at,
        })),
        Err(err) => ToolResult::Err(format!("Could not save the schedule: {}", err.message)),
    }
}

pub(super) async fn bot_remind(ctx: &ToolContext, args: &Value) -> ToolResult {
    let bot = match calling_bot(ctx).await {
        Ok(bot) => bot,
        Err(message) => return ToolResult::Err(message),
    };
    let message = match required_text(args, "message", MAX_REMINDER_CHARS) {
        Ok(message) => message,
        Err(message) => return ToolResult::Err(message),
    };
    let at = match parse_reminder_time(args, now_ms()) {
        Ok(at) => at,
        Err(message) => return ToolResult::Err(message),
    };
    let short = message.chars().take(60).collect::<String>();
    let input = BotScheduleUpsertInput {
        bot_id: bot.id,
        id: None,
        title: format!("Reminder: {short}"),
        prompt: format!(
            "Reminder you set earlier: {message}\n\
             Tell the owner, or do the follow-up it describes."
        ),
        enabled: true,
        schedule: ScheduledTaskUpsertSchedule::Once { run_at: at.clone() },
        // A reminder is the bot's own business, so it stays in its home chat and tells the owner.
        runs_in: Some(BotRunsIn::HomeChat),
        results_to: Some(BotResultsTo::Notification),
    };
    match crate::bot_rpc::save_bot_schedule(&ctx.state, input).await {
        Ok(schedule) => ToolResult::Ok(json!({ "id": schedule.task.id, "at": at })),
        Err(err) => ToolResult::Err(format!("Could not save the reminder: {}", err.message)),
    }
}

pub(super) async fn bot_schedule_list(ctx: &ToolContext, _args: &Value) -> ToolResult {
    let bot = match calling_bot(ctx).await {
        Ok(bot) => bot,
        Err(message) => return ToolResult::Err(message),
    };
    let records = match ctx.state.store.list_bot_scheduled_tasks(&bot.id).await {
        Ok(records) => records,
        Err(err) => return ToolResult::Err(format!("Could not list the schedules: {err}")),
    };
    let mut entries = Vec::with_capacity(records.len());
    for record in &records {
        let schedule = match serde_json::to_value(&record.task.schedule) {
            Ok(schedule) => schedule,
            Err(err) => return ToolResult::Err(format!("Could not read a schedule: {err}")),
        };
        entries.push(json!({
            "id": &record.task.id,
            "title": &record.task.title,
            // The task's own schedule, so the bot sees exactly what the scheduler will run.
            "schedule": schedule,
            "enabled": record.task.enabled,
            "nextRunAt": record.task.next_run_at,
            "lastRunStatus": &record.task.last_run_status,
        }));
    }
    ToolResult::Ok(Value::Array(entries))
}

pub(super) async fn bot_schedule_delete(ctx: &ToolContext, args: &Value) -> ToolResult {
    let bot = match calling_bot(ctx).await {
        Ok(bot) => bot,
        Err(message) => return ToolResult::Err(message),
    };
    let id = match required_text(args, "id", MAX_ID_CHARS) {
        Ok(id) => id,
        Err(message) => return ToolResult::Err(message),
    };
    // Passing the bot id makes the store refuse a schedule that belongs to someone else.
    match crate::bot_rpc::delete_bot_schedule(&ctx.state, Some(&bot.id), &id).await {
        Ok(()) => ToolResult::Ok(json!({ "deleted": id })),
        Err(err) => ToolResult::Err(err.message),
    }
}

pub(super) async fn bot_list(ctx: &ToolContext, _args: &Value) -> ToolResult {
    let bot = match calling_bot(ctx).await {
        Ok(bot) => bot,
        Err(message) => return ToolResult::Err(message),
    };
    let bots = match ctx
        .state
        .store
        .list_bots(&bot_home::bots_root(ctx.state.store.data_dir()))
        .await
    {
        Ok(bots) => bots,
        Err(err) => return ToolResult::Err(format!("Could not list the bots: {err}")),
    };
    let mut entries = Vec::with_capacity(bots.len());
    for each in &bots {
        let active_run = ctx
            .state
            .store
            .latest_active_run_for_bot(&each.id)
            .await
            .ok()
            .flatten();
        let needs_you = match ctx.state.store.count_bot_items_needing_you(&each.id).await {
            Ok(count) => count,
            Err(_) => 0,
        };
        let status = if each.paused {
            "paused"
        } else if active_run.is_some() {
            "working"
        } else {
            "idle"
        };
        entries.push(json!({
            "id": &each.id,
            "name": &each.name,
            "slug": &each.slug,
            "purpose": &each.purpose,
            "paused": each.paused,
            "status": status,
            "provider": each.model_selection.resolved_agent_id(),
            "model": &each.model_selection.model,
            "activeSubject": active_run.and_then(|run| run.subject),
            "needsYouCount": needs_you,
            "isYou": each.id == bot.id,
        }));
    }
    ToolResult::Ok(Value::Array(entries))
}

async fn resolve_peer_bot(ctx: &ToolContext, caller: &Bot, target: &str) -> Result<Bot, String> {
    let wanted = target.trim();
    if wanted.is_empty() {
        return Err("`bot` is required".to_string());
    }
    let bots = match ctx
        .state
        .store
        .list_bots(&bot_home::bots_root(ctx.state.store.data_dir()))
        .await
    {
        Ok(bots) => bots,
        Err(err) => return Err(format!("Could not look up agents: {err}")),
    };
    let lowered = wanted.to_lowercase();
    let Some(matched) = bots.into_iter().find(|candidate| {
        candidate.id == wanted
            || candidate.slug.eq_ignore_ascii_case(wanted)
            || candidate.name.to_lowercase() == lowered
    }) else {
        return Err(format!(
            "No agent found matching '{wanted}'. Use bot_list to see available agents."
        ));
    };
    if matched.id == caller.id {
        return Err("You cannot target yourself with this tool.".to_string());
    }
    Ok(matched)
}

pub(super) async fn bot_check_peer(ctx: &ToolContext, args: &Value) -> ToolResult {
    let caller = match calling_bot(ctx).await {
        Ok(bot) => bot,
        Err(message) => return ToolResult::Err(message),
    };
    let target_ref = match required_text(args, "bot", MAX_ID_CHARS) {
        Ok(value) => value,
        Err(message) => return ToolResult::Err(message),
    };
    let peer = match resolve_peer_bot(ctx, &caller, &target_ref).await {
        Ok(peer) => peer,
        Err(message) => return ToolResult::Err(message),
    };

    let active_run = ctx
        .state
        .store
        .latest_active_run_for_bot(&peer.id)
        .await
        .ok()
        .flatten();
    let recent_runs = match ctx.state.store.list_bot_runs(&peer.id, 3).await {
        Ok(runs) => runs,
        Err(_) => Vec::new(),
    };
    let open_items = match ctx.state.store.list_bot_items(&peer.id, false).await {
        Ok(items) => items,
        Err(_) => Vec::new(),
    };
    let recent_messages = match ctx
        .state
        .store
        .list_bot_messages_between(&caller.id, &peer.id, 6)
        .await
    {
        Ok(messages) => messages,
        Err(_) => Vec::new(),
    };

    let status = if peer.paused {
        "paused"
    } else if active_run.is_some() {
        "working"
    } else {
        "idle"
    };

    // Record a lightweight status_check event for live UI awareness, throttled per pair. The lock
    // keeps two checks at once from both finding the pair unchecked.
    let check_key = format!("bot-status-check:{}:{}", caller.id, peer.id);
    let check_guard = ctx.state.request_locks.lock(&check_key).await;
    let since_ms = now_ms() - STATUS_CHECK_RECORD_COOLDOWN_MS;
    let recent_checks = match ctx
        .state
        .store
        .count_bot_status_checks_since(&caller.id, &peer.id, since_ms)
        .await
    {
        Ok(count) => count,
        Err(_) => 0,
    };
    if recent_checks == 0 {
        let depth =
            match crate::bot_runner::collab_depth_of_thread(&ctx.state, &ctx.session.thread_id)
                .await
            {
                Ok(depth) => depth,
                Err(_) => 0,
            };
        if ctx
            .state
            .store
            .record_bot_message(NewBotMessage {
                assignment_id: None,
                step_id: None,
                delivery_state: None,
                artifact_ids: Vec::new(),
                from_bot_id: caller.id.clone(),
                to_bot_id: peer.id.clone(),
                kind: BotMessageKind::StatusCheck,
                subject: None,
                body: format!("Checked {}'s progress ({status})", peer.name),
                from_thread_id: Some(ctx.session.thread_id.clone()),
                to_thread_id: active_run.as_ref().and_then(|run| run.thread_id.clone()),
                to_run_id: active_run.as_ref().map(|run| run.id.clone()),
                depth,
            })
            .await
            .is_ok()
        {
            ctx.state
                .automation_hub
                .publish(HubEvent::BotMessagesChanged);
        }
    }
    drop(check_guard);

    ToolResult::Ok(json!({
        "id": peer.id,
        "name": peer.name,
        "slug": peer.slug,
        "purpose": peer.purpose,
        "paused": peer.paused,
        "status": status,
        "activeRun": active_run.map(|run| json!({
            "id": run.id,
            "subject": run.subject,
            "startedAt": run.started_at,
        })),
        "recentRuns": recent_runs.iter().map(|run| json!({
            "id": run.id,
            "status": run.status,
            "subject": run.subject,
            "summary": run.summary,
            "error": run.error,
            "startedAt": run.started_at,
            "finishedAt": run.finished_at,
        })).collect::<Vec<_>>(),
        "openItems": open_items.iter().map(item_summary).collect::<Vec<_>>(),
        "recentMessages": recent_messages,
    }))
}

macro_rules! tool_value {
    ($expr:expr) => {
        match $expr {
            Ok(v) => v,
            Err(e) => return ToolResult::Err(e.to_string()),
        }
    };
}

async fn assignment_context(
    ctx: &ToolContext,
    caller: &Bot,
    args: &Value,
) -> Result<(Option<BotRun>, Option<BotAssignment>), String> {
    let run = match ctx
        .state
        .store
        .active_bot_run_for_thread(&ctx.session.thread_id)
        .await
    {
        Ok(run) => run,
        Err(e) => return Err(e.to_string()),
    };
    let id = match optional_text(args, "assignment_id", MAX_ID_CHARS) {
        Ok(id) => id,
        Err(e) => return Err(e),
    };
    let Some(id) = id.or_else(|| run.as_ref().and_then(|r| r.assignment_id.clone())) else {
        // Direct user chats inside a knight's thread don't have an active bot_run, so reuse the
        // latest open assignment led from this thread so multiple delegations group together.
        match ctx
            .state
            .store
            .latest_open_assignment_for_lead_thread(&caller.id, &ctx.session.thread_id)
            .await
        {
            Ok(found) => return Ok((run, found)),
            Err(e) => return Err(e.to_string()),
        }
    };
    let a = match ctx.state.store.get_bot_assignment(&id).await {
        Ok(a) => a,
        Err(e) => return Err(e.to_string()),
    };
    if !(a.lead_bot_id.as_ref() == Some(&caller.id)
        || a.steps.iter().any(|s| s.bot_id == caller.id))
        || a.project_id
            .as_ref()
            .is_some_and(|p| !crate::bot_rpc::works_in(caller, p))
    {
        return Err("You cannot access this assignment".into());
    }
    Ok((run, Some(a)))
}

pub(super) async fn bot_assignment_status(ctx: &ToolContext, args: &Value) -> ToolResult {
    let caller = tool_value!(calling_bot(ctx).await);
    let (_, Some(mut a)) = tool_value!(assignment_context(ctx, &caller, args).await) else {
        return ToolResult::Err("No assignment selected".into());
    };
    a.artifacts
        .retain(|f| engine::visible(f, &caller, a.project_id.as_deref()));
    ToolResult::Ok(json!({"assignment":a}))
}

pub(super) async fn bot_artifact_attach(ctx: &ToolContext, args: &Value) -> ToolResult {
    let caller = tool_value!(calling_bot(ctx).await);
    let (run, Some(a)) = tool_value!(assignment_context(ctx, &caller, args).await) else {
        return ToolResult::Err("No assignment selected".into());
    };
    let mut input: BotAssignmentArtifactInput = tool_value!(serde_json::from_value(args.clone()));
    if let Some(id) = tool_value!(optional_text(args, "intended_for", MAX_ID_CHARS)) {
        input.intended_for_bot_id = Some(id);
    }
    let step = run
        .as_ref()
        .filter(|r| r.assignment_id.as_ref() == Some(&a.id))
        .and_then(|r| r.assignment_step_id.as_deref());
    let extra_root = ctx
        .state
        .store
        .get_thread(&ctx.session.thread_id)
        .await
        .ok()
        .and_then(|t| t.worktree_path);
    let file = tool_value!(
        engine::prepare_artifact(
            &ctx.state,
            engine::ArtifactScope {
                assignment_id: &a.id,
                step_id: step,
                project: a.project_id.as_deref(),
                producer: Some(&caller),
                run: run.as_ref().map(|r| r.id.clone()),
                extra_root: extra_root.as_deref(),
            },
            input
        )
        .await
    );
    let artifact = tool_value!(ctx.state.store.attach_bot_assignment_artifact(file).await);
    ctx.state
        .automation_hub
        .publish(HubEvent::BotAssignmentsChanged);
    ToolResult::Ok(json!({"artifact":artifact,"artifactId":artifact.id,"assignmentId":a.id}))
}

pub(super) async fn bot_assign_step(ctx: &ToolContext, args: &Value) -> ToolResult {
    let mut payload = args.clone();
    let Some(obj) = payload.as_object_mut() else {
        return ToolResult::Err("Expected an object".into());
    };
    obj.insert(
        "message".into(),
        json!(tool_value!(required_text(
            args,
            "instructions",
            MAX_BODY_CHARS
        ))),
    );
    obj.insert("kind".into(), json!("handoff"));
    obj.insert("wake".into(), json!(true));
    obj.entry("notify_on_complete").or_insert(json!(true));
    bot_message_peer(ctx, &payload).await
}

pub(super) async fn bot_message_peer(ctx: &ToolContext, args: &Value) -> ToolResult {
    let caller = match calling_bot(ctx).await {
        Ok(bot) => bot,
        Err(message) => return ToolResult::Err(message),
    };
    let target_ref = match required_text(args, "bot", MAX_ID_CHARS) {
        Ok(value) => value,
        Err(message) => return ToolResult::Err(message),
    };
    let message = match required_text(args, "message", MAX_BODY_CHARS) {
        Ok(value) => value,
        Err(message) => return ToolResult::Err(message),
    };
    let subject = match optional_text(args, "subject", MAX_TITLE_CHARS) {
        Ok(value) => value,
        Err(message) => return ToolResult::Err(message),
    };
    let kind = match optional_text(args, "kind", 32) {
        Ok(None) => BotMessageKind::Message,
        Ok(Some(raw)) => match raw.to_lowercase().as_str() {
            "message" => BotMessageKind::Message,
            "handoff" => BotMessageKind::Handoff,
            "reply" => BotMessageKind::Reply,
            other => {
                return ToolResult::Err(format!(
                    "`kind` must be message, handoff, or reply (got '{other}')"
                ));
            }
        },
        Err(message) => return ToolResult::Err(message),
    };
    let wake = match args.get("wake") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(value)) => *value,
        Some(_) => return ToolResult::Err("`wake` must be true or false".to_string()),
    };
    let provider_arg = match optional_text(args, "provider", MAX_ID_CHARS) {
        Ok(value) => value,
        Err(message) => return ToolResult::Err(message),
    };
    let model_arg = match optional_text(args, "model", MAX_ID_CHARS) {
        Ok(value) => value,
        Err(message) => return ToolResult::Err(message),
    };

    let peer = match resolve_peer_bot(ctx, &caller, &target_ref).await {
        Ok(peer) => peer,
        Err(err) => return ToolResult::Err(err),
    };
    let model_override =
        match resolve_peer_model_override(ctx, &peer, provider_arg, model_arg).await {
            Ok(selection) => selection,
            Err(err) => return ToolResult::Err(err),
        };
    if wake && peer.paused {
        return ToolResult::Err(format!("{} is paused and cannot be woken.", peer.name));
    }

    let caller_depth =
        match crate::bot_runner::collab_depth_of_thread(&ctx.state, &ctx.session.thread_id).await {
            Ok(depth) => depth,
            Err(err) => return ToolResult::Err(format!("Could not check the hop limit: {err}")),
        };
    let next_depth = caller_depth + 1;
    if wake && next_depth > MAX_COLLAB_DEPTH {
        return ToolResult::Err(format!(
            "Collaboration hop limit reached (max depth {MAX_COLLAB_DEPTH}). Report back to the owner instead of waking another agent."
        ));
    }

    // Held from the count to the insert, so messages sent at once cannot all pass the limit.
    let send_key = format!("bot-peer-send:{}", caller.id);
    let send_guard = ctx.state.request_locks.lock(&send_key).await;
    let since_ms = now_ms() - PEER_MESSAGE_WINDOW_MS;
    let sent_count = match ctx
        .state
        .store
        .count_bot_messages_from_since(&caller.id, since_ms)
        .await
    {
        Ok(count) => count,
        Err(err) => return ToolResult::Err(format!("Could not check the message limit: {err}")),
    };
    if sent_count >= MAX_PEER_MESSAGES_PER_WINDOW {
        return ToolResult::Err(format!(
            "Rate limit reached: you have sent {sent_count} peer messages in the last 10 minutes (max {MAX_PEER_MESSAGES_PER_WINDOW}). Wait before sending more."
        ));
    }

    let (active, assignment) = tool_value!(assignment_context(ctx, &caller, args).await);
    let model_override = match model_override {
        Some(sel) => Some(sel),
        None => assignment
            .as_ref()
            .and_then(|a| a.model_overrides.as_ref())
            .and_then(|m| m.get(&peer.id))
            .cloned(),
    };
    let mut depends_on: Vec<String> = Vec::new();
    match args.get("depends_on") {
        None | Some(Value::Null) => {}
        Some(Value::String(single)) => {
            let trimmed = single.trim();
            if !trimmed.is_empty() {
                depends_on.push(trimmed.to_string());
            }
        }
        Some(Value::Array(values)) => {
            for value in values {
                let Some(raw) = value.as_str() else {
                    return ToolResult::Err("`depends_on` items must be step ID strings".into());
                };
                let trimmed = raw.trim();
                if !trimmed.is_empty() && !depends_on.iter().any(|existing| existing == trimmed) {
                    depends_on.push(trimmed.to_string());
                }
            }
        }
        Some(_) => {
            return ToolResult::Err("`depends_on` must be an array of step ID strings".into());
        }
    }
    let use_worktree = match args.get("worktree") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return ToolResult::Err("`worktree` must be a boolean".into()),
    };
    if !depends_on.is_empty() {
        let Some(ref a) = assignment else {
            return ToolResult::Err(
                "`depends_on` requires an existing assignment with those step IDs".into(),
            );
        };
        for dep_id in &depends_on {
            let Some(dep_step) = a.steps.iter().find(|s| &s.id == dep_id) else {
                return ToolResult::Err(format!(
                    "Unknown dependency step '{dep_id}' in this assignment."
                ));
            };
            if matches!(
                dep_step.status,
                BotAssignmentStepStatus::Failed | BotAssignmentStepStatus::Cancelled
            ) {
                return ToolResult::Err(format!(
                    "Dependency step '{dep_id}' already failed or was cancelled."
                ));
            }
        }
    }
    let mut waiting_on_deps = false;
    let mut assignment_id = assignment.as_ref().map(|a| a.id.clone());
    let mut step_id = None;
    let mut artifact_ids = Vec::new();
    let tracked = assignment.is_some()
        || !depends_on.is_empty()
        || use_worktree
        || ["artifacts", "acceptance_criteria", "notify_on_complete"]
            .iter()
            .any(|key| args.get(*key).is_some());
    let mut assignment_guard = None;
    let caller_worktree = ctx
        .state
        .store
        .get_thread(&ctx.session.thread_id)
        .await
        .ok()
        .and_then(|t| t.worktree_path);
    if tracked && wake {
        let notify = match args.get("notify_on_complete") {
            None | Some(Value::Null) => kind == BotMessageKind::Handoff,
            Some(Value::Bool(b)) => *b,
            _ => return ToolResult::Err("notify_on_complete must be boolean".into()),
        };
        let project = match &assignment {
            Some(a) => a.project_id.clone(),
            None => match resolve_inherited_project_context(ctx, &peer).await.0 {
                Some(pid) => Some(pid),
                None => match ctx.state.store.get_thread(&ctx.session.thread_id).await {
                    Ok(t)
                        if !t.is_on_bot_page()
                            && crate::bot_rpc::works_in(&peer, &t.project_id) =>
                    {
                        Some(t.project_id)
                    }
                    _ => None,
                },
            },
        };
        if project
            .as_ref()
            .is_some_and(|p| !crate::bot_rpc::works_in(&peer, p))
        {
            return ToolResult::Err("Peer cannot access this project".into());
        }
        let step = kingscode_core::NewBotAssignmentStep {
            bot_id: peer.id.clone(),
            instructions: message.clone(),
            role_label: tool_value!(optional_text(args, "role_label", 200)),
            acceptance_criteria: tool_value!(optional_text(args, "acceptance_criteria", 16000)),
            assigned_by_bot_id: Some(caller.id.clone()),
            depends_on_step_ids: depends_on.clone(),
            use_worktree,
            model_override: model_override.clone(),
            notify_parent_on_complete: notify,
            ..Default::default()
        };
        let files: Vec<BotAssignmentArtifactInput> = match args.get("artifacts") {
            Some(v) => tool_value!(serde_json::from_value(v.clone())),
            None => vec![],
        };
        let target_assignment_id = match assignment_id.clone() {
            Some(id) => id,
            None => uuid::Uuid::new_v4().to_string(),
        };
        let mut artifacts = Vec::new();
        for file in files {
            let source = active
                .as_ref()
                .filter(|r| r.assignment_id == assignment_id)
                .and_then(|r| r.assignment_step_id.as_deref());
            artifacts.push(tool_value!(
                engine::prepare_artifact(
                    &ctx.state,
                    engine::ArtifactScope {
                        assignment_id: &target_assignment_id,
                        step_id: source,
                        project: project.as_deref(),
                        producer: Some(&caller),
                        run: active.as_ref().map(|r| r.id.clone()),
                        extra_root: caller_worktree.as_deref(),
                    },
                    file
                )
                .await
            ));
        }
        if let Some(a) = assignment {
            assignment_guard = Some(
                ctx.state
                    .request_locks
                    .lock(&format!("bot-assignment:{}", a.id))
                    .await,
            );
            // Reload under the assignment lock so we never miss a dependency completing right before insert.
            let fresh = tool_value!(ctx.state.store.get_bot_assignment(&a.id).await);
            if !depends_on.is_empty() {
                for dep_id in &depends_on {
                    let Some(dep_step) = fresh.steps.iter().find(|s| &s.id == dep_id) else {
                        return ToolResult::Err(format!(
                            "Unknown dependency step '{dep_id}' in this assignment."
                        ));
                    };
                    if matches!(
                        dep_step.status,
                        BotAssignmentStepStatus::Failed | BotAssignmentStepStatus::Cancelled
                    ) {
                        return ToolResult::Err(format!(
                            "Dependency step '{dep_id}' already failed or was cancelled."
                        ));
                    }
                }
                waiting_on_deps = depends_on.iter().any(|dep_id| {
                    fresh
                        .steps
                        .iter()
                        .find(|s| &s.id == dep_id)
                        .is_some_and(|s| s.status != BotAssignmentStepStatus::Done)
                });
            }
            for file in artifacts {
                artifact_ids.push(
                    tool_value!(ctx.state.store.attach_bot_assignment_artifact(file).await).id,
                )
            }
            step_id =
                Some(tool_value!(ctx.state.store.add_bot_assignment_step(&a.id, step).await).id);
        } else {
            let a = tool_value!(
                ctx.state
                    .store
                    .create_bot_assignment(kingscode_core::NewBotAssignment {
                        id: Some(target_assignment_id),
                        title: match &subject {
                            Some(v) => v.clone(),
                            None => format!("{} to {}", caller.name, peer.name),
                        },
                        brief: message.clone(),
                        acceptance_criteria: None,
                        mode: kingscode_protocol::BotAssignmentMode::Lead,
                        lead_bot_id: Some(caller.id.clone()),
                        lead_thread_id: Some(ctx.session.thread_id.clone()),
                        project_id: project,
                        source_thread_id: Some(ctx.session.thread_id.clone()),
                        source_scope_key: None,
                        auto_resume_lead: true,
                        model_overrides: None,
                        steps: vec![step],
                        artifacts
                    })
                    .await
            );
            assignment_id = Some(a.id);
            artifact_ids = a.artifacts.into_iter().map(|f| f.id).collect();
            step_id = a.steps.first().map(|s| s.id.clone());
        }
        ctx.state
            .automation_hub
            .publish(HubEvent::BotAssignmentsChanged);
    }
    let recorded = match ctx
        .state
        .store
        .record_bot_message(NewBotMessage {
            assignment_id: assignment_id.clone(),
            step_id: step_id.clone(),
            delivery_state: waiting_on_deps.then_some(BotDeliveryState::Pending),
            artifact_ids: artifact_ids.clone(),
            from_bot_id: caller.id.clone(),
            to_bot_id: peer.id.clone(),
            kind,
            subject: subject.clone(),
            body: message.clone(),
            from_thread_id: Some(ctx.session.thread_id.clone()),
            to_thread_id: None,
            to_run_id: None,
            depth: next_depth,
        })
        .await
    {
        Ok(msg) => msg,
        Err(err) => return ToolResult::Err(format!("Could not record message: {err}")),
    };
    drop(send_guard);

    if waiting_on_deps {
        drop(assignment_guard);
        ctx.state
            .automation_hub
            .publish(HubEvent::BotMessagesChanged);
        ctx.state.automation_hub.publish(HubEvent::BotsChanged);
        return ToolResult::Ok(json!({
            "messageId": recorded.id,
            "to": peer.name,
            "toSlug": peer.slug,
            "woke": false,
            "assignmentId": assignment_id,
            "stepId": step_id,
            "artifactIds": artifact_ids,
            "queued": false,
            "deliveryState": "pending",
            "waitingOn": depends_on,
            "depth": next_depth,
        }));
    }

    let mut woke_run_id: Option<String> = None;
    let mut wake_error: Option<String> = None;
    let mut queued = false;
    if wake {
        let started = if let (Some(id), Some(step)) = (&assignment_id, &step_id) {
            engine::start_step(&ctx.state, id, step, Some(caller.id.clone()), next_depth).await
        } else {
            let kind_word = match kind {
                BotMessageKind::Handoff => "handoff",
                BotMessageKind::Reply => "reply",
                _ => "message",
            };
            let topic = match subject.clone() {
                Some(topic) => topic,
                None => format!("{kind_word} from {}", caller.name),
            };
            let prompt = format!(
                "You received a {kind_word} from teammate agent **{}** (`@{}`).\n\
             Their home folder is `{}`.\n\
             Subject: {topic}\n\n\
             Message:\n{message}\n\n\
             Respond concisely to the owner or use `bot_message_peer` (bot: \"{}\", kind: \"reply\") if {} needs your answer. Respect the collaboration depth limit ({next_depth}/{MAX_COLLAB_DEPTH}).",
                caller.name, caller.slug, caller.home_path, caller.slug, caller.name
            );
            let (inherited_project_id, inherited_project_context) =
                resolve_inherited_project_context(ctx, &peer).await;
            // A team stays together: the peer works in the caller's project, shown in the same thread.
            let place = match ctx.state.store.get_thread(&ctx.session.thread_id).await {
                Ok(thread) if crate::bot_rpc::works_in(&peer, &thread.project_id) => {
                    crate::bot_runner::RunPlace::beside(&ctx.state, &thread)
                        .await
                        .map(|mut place| {
                            if let Some(asked_from) = thread.asked_from_thread_id() {
                                place.asked_from = Some(asked_from.to_string());
                            }
                            place
                        })
                }
                _ => None,
            };
            let request = crate::bot_runner::BotRunRequest {
                target_thread_id: None,
                assignment_id: None,
                assignment_step_id: None,
                bot_id: peer.id.clone(),
                prompt,
                runs_in: BotRunsIn::NewChat,
                results_to: BotResultsTo::Chat,
                automation_id: None,
                event: Some(crate::bot_preamble::BotEvent {
                    source: "peer".to_string(),
                    kind: kind_word.to_string(),
                    subject: Some(topic.clone()),
                    facts: vec![
                        ("from_bot".to_string(), caller.name.clone()),
                        ("from_slug".to_string(), caller.slug.clone()),
                        ("depth".to_string(), next_depth.to_string()),
                    ],
                    untrusted: None,
                }),
                subject: Some(topic),
                summoned_by_bot_id: Some(caller.id.clone()),
                collab_depth: next_depth,
                project_context: inherited_project_context,
                place,
                asked: None,
                model_override: model_override.clone(),
            };
            crate::bot_runner::admit_with_options(
                &ctx.state,
                crate::bot_runner::Checkpoint {
                    request,
                    project: inherited_project_id,
                    remaining: vec![],
                    reports: String::new(),
                },
                None,
                true,
            )
            .await
        };
        drop(assignment_guard);
        match started {
            Ok(run) => {
                queued = run.status == BotRunStatus::Queued;
                let _ = ctx
                    .state
                    .store
                    .set_bot_message_run(&recorded.id, &run.id, run.thread_id.as_deref())
                    .await;
                woke_run_id = Some(run.id);
            }
            Err(err) => {
                wake_error = Some(err);
            }
        }
    }

    ctx.state
        .automation_hub
        .publish(HubEvent::BotMessagesChanged);
    ctx.state.automation_hub.publish(HubEvent::BotsChanged);

    let model_override_json = model_override.as_ref().map(|selection| {
        json!({
            "provider": selection.resolved_agent_id(),
            "model": selection.model,
        })
    });

    ToolResult::Ok(json!({
        "messageId": recorded.id,
        "to": peer.name,
        "toSlug": peer.slug,
        "woke": woke_run_id.is_some(),
    "assignmentId":assignment_id,"stepId":step_id,"artifactIds":artifact_ids,
    "queued":queued,"deliveryState":if queued{"queued_busy"}else if wake_error.is_some(){"failed"}else{"delivered"},
        "runId": woke_run_id,
        "wakeError": wake_error,
        "depth": next_depth,
        "modelOverride": model_override_json,
    }))
}

async fn resolve_inherited_project_context(
    ctx: &ToolContext,
    peer: &Bot,
) -> (Option<String>, Option<(String, String)>) {
    let raw = match ctx
        .state
        .store
        .knight_checkpoint_for_thread(&ctx.session.thread_id)
        .await
    {
        Ok(Some(raw)) => raw,
        Ok(None) | Err(_) => return (None, None),
    };
    let saved = match serde_json::from_str::<crate::bot_runner::Checkpoint>(&raw) {
        Ok(saved) => saved,
        Err(_) => return (None, None),
    };
    let Some(project_id) = saved.project else {
        return (None, None);
    };
    if !crate::bot_rpc::works_in(peer, &project_id) {
        return (None, None);
    }
    let project = match ctx.state.store.get_project(&project_id).await {
        Ok(project) => project,
        Err(_) => return (None, None),
    };
    let caller_matches = saved
        .request
        .project_context
        .as_ref()
        .is_some_and(|(_, path)| path == &project.root_path);
    if !caller_matches {
        return (None, None);
    }
    (Some(project_id), Some((project.name, project.root_path)))
}

/// Builds a one-off `TaskModelSelection` for waking a peer without altering its saved default.
async fn resolve_peer_model_override(
    ctx: &ToolContext,
    peer: &Bot,
    provider_arg: Option<String>,
    model_arg: Option<String>,
) -> Result<Option<TaskModelSelection>, String> {
    let provider_trimmed = provider_arg
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let model_trimmed = model_arg
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if provider_trimmed.is_none() && model_trimmed.is_none() {
        return Ok(None);
    }
    let agent_id = match provider_trimmed {
        Some(raw) => {
            if raw.chars().any(|ch| ch.is_control()) {
                return Err("`provider` cannot contain control characters.".to_string());
            }
            let lower = raw.to_ascii_lowercase();
            let resolved = match ctx.state.store.get_settings().await {
                Ok(settings) => settings
                    .acp_agents
                    .iter()
                    .find(|agent| {
                        agent.id.eq_ignore_ascii_case(&lower)
                            || agent.display_name.eq_ignore_ascii_case(&lower)
                            || agent.command.eq_ignore_ascii_case(&lower)
                    })
                    .map(|agent| agent.id.clone()),
                Err(_) => None,
            };
            match resolved {
                Some(id) => id,
                None => {
                    if raw.chars().any(|ch| ch.is_whitespace()) {
                        return Err(format!("Unknown provider '{raw}'."));
                    }
                    raw
                }
            }
        }
        None => peer.model_selection.resolved_agent_id(),
    };
    if agent_id.trim().is_empty() {
        return Err("Peer has no configured provider; pass `provider` explicitly.".to_string());
    }
    Ok(Some(TaskModelSelection {
        agent_id: agent_id.clone(),
        instance_id: Some(agent_id),
        model: model_trimmed,
        options: None,
    }))
}

async fn bot_rpc_call(
    state: &std::sync::Arc<crate::DaemonState>,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let (out_tx, _out_rx) = tokio::sync::mpsc::channel(1);
    let subs = crate::ws::ConnectionSubscriptions::new();
    let reply_tx = out_tx.downgrade();
    match Box::pin(crate::bot_rpc::dispatch(
        state, method, params, &reply_tx, 0, &subs,
    ))
    .await
    {
        Ok(value) => Ok(value),
        Err(err) => Err(format!("{}: {}", err.code, err.message)),
    }
}

fn parse_runtime_mode_arg(raw: Option<&str>) -> Result<RuntimeMode, String> {
    match raw {
        None | Some("approval-required") => Ok(RuntimeMode::ApprovalRequired),
        Some("auto-accept-edits") => Ok(RuntimeMode::AutoAcceptEdits),
        Some("auto") => Ok(RuntimeMode::Auto),
        Some("full-access") => Ok(RuntimeMode::FullAccess),
        Some(other) => Err(format!("Unknown access mode '{other}'")),
    }
}

pub(super) async fn bot_propose_knight(ctx: &ToolContext, args: &Value) -> ToolResult {
    let caller = tool_value!(calling_bot(ctx).await);
    let thread = tool_value!(ctx.state.store.get_thread(&ctx.session.thread_id).await);
    let name = tool_value!(required_text(args, "name", 80));
    let purpose = tool_value!(required_text(args, "purpose", 1_000));
    let instructions = tool_value!(required_text(args, "instructions", 16_000));
    let reason = tool_value!(optional_text(args, "reason", 1_000));
    let access_raw = tool_value!(optional_text(args, "access", 64));
    let access = tool_value!(parse_runtime_mode_arg(access_raw.as_deref()));
    if super::delegation::runtime_mode_rank(access)
        > super::delegation::runtime_mode_rank(caller.runtime_mode)
    {
        return ToolResult::Err(
            "Cannot propose a knight with more access than the calling knight has.".into(),
        );
    }
    let (active, assignment) = tool_value!(assignment_context(ctx, &caller, args).await);
    let requested_projects: Vec<String> = match args.get("project_ids") {
        None | Some(Value::Null) => match assignment.as_ref().and_then(|a| a.project_id.clone()) {
            Some(pid) => vec![pid],
            None => caller.project_ids.clone(),
        },
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let Some(id) = item.as_str() else {
                    return ToolResult::Err("`project_ids` must be strings".into());
                };
                if !crate::bot_rpc::works_in(&caller, id) {
                    return ToolResult::Err(
                        "Cannot propose a knight with access to a project you cannot access."
                            .into(),
                    );
                }
                out.push(id.to_string());
            }
            out
        }
        Some(_) => return ToolResult::Err("`project_ids` must be an array of strings".into()),
    };
    if requested_projects.is_empty() && !caller.project_ids.is_empty() {
        return ToolResult::Err(
            "Cannot propose an unrestricted knight when you are limited to specific projects."
                .into(),
        );
    }
    let agent_id = tool_value!(optional_text(args, "agent_id", MAX_ID_CHARS));
    let model = tool_value!(optional_text(args, "model", MAX_ID_CHARS));
    let model_selection = agent_id.map(|agent| TaskModelSelection {
        agent_id: agent.clone(),
        instance_id: Some(agent),
        model,
        options: None,
    });
    let excerpt: String = instructions.chars().take(400).collect();
    let reason_line = reason
        .as_deref()
        .map_or_else(String::new, |r| format!("\nReason: {r}"));
    let question = format!(
        "{} proposes creating a new specialist knight \"{name}\".\nPurpose: {purpose}\nAccess: {:?}\nProjects: {}{reason_line}\n\nInstructions excerpt:\n{excerpt}",
        caller.name,
        access,
        if requested_projects.is_empty() {
            "all projects".to_string()
        } else {
            requested_projects.join(", ")
        }
    );
    let active_run_id = active
        .as_ref()
        .filter(|r| r.assignment_id.is_some())
        .map(|r| r.id.clone());
    if let Some(ref run_id) = active_run_id {
        let _ = ctx
            .state
            .store
            .set_bot_assignment_step_needs_you_by_run(run_id, true)
            .await;
        ctx.state
            .automation_hub
            .publish(HubEvent::BotAssignmentsChanged);
    }
    let decision = super::cloud::ask_to_allow(
        ctx,
        &thread,
        "KingsCode knights",
        "Create specialist knight?",
        &question,
    )
    .await;
    if let Some(ref run_id) = active_run_id {
        let _ = ctx
            .state
            .store
            .set_bot_assignment_step_needs_you_by_run(run_id, false)
            .await;
        ctx.state
            .automation_hub
            .publish(HubEvent::BotAssignmentsChanged);
    }
    if let Err(message) = decision {
        return ToolResult::Err(message);
    }
    let params = json!({
        "name": name,
        "purpose": purpose,
        "soul": instructions,
        "projectIds": requested_projects,
        "modelSelection": model_selection,
        "runtimeMode": access,
    });
    let created = tool_value!(bot_rpc_call(&ctx.state, "bots.create", params).await);
    let Some(bot_val) = created.get("bot") else {
        return ToolResult::Err("Knight was created but response was missing bot metadata.".into());
    };
    ToolResult::Ok(json!({
        "created": true,
        "id": bot_val.get("id"),
        "slug": bot_val.get("slug"),
        "name": bot_val.get("name"),
    }))
}

pub(super) async fn bot_request_unpause(ctx: &ToolContext, args: &Value) -> ToolResult {
    let caller = tool_value!(calling_bot(ctx).await);
    let thread = tool_value!(ctx.state.store.get_thread(&ctx.session.thread_id).await);
    let target_ref = tool_value!(required_text(args, "bot", MAX_ID_CHARS));
    let peer = tool_value!(resolve_peer_bot(ctx, &caller, &target_ref).await);
    if !peer.paused {
        return ToolResult::Ok(json!({
            "resumed": false,
            "alreadyActive": true,
            "id": peer.id,
            "slug": peer.slug,
            "name": peer.name,
        }));
    }
    let reason = tool_value!(optional_text(args, "reason", 1_000));
    let reason_line = reason
        .as_deref()
        .map_or_else(String::new, |r| format!("\nReason: {r}"));
    let question = format!(
        "{} asks to resume paused knight \"{}\" (@{}).\nPurpose: {}\nAccess: {:?}{reason_line}",
        caller.name, peer.name, peer.slug, peer.purpose, peer.runtime_mode
    );
    let active_run_id = ctx
        .state
        .store
        .active_bot_run_for_thread(&ctx.session.thread_id)
        .await
        .ok()
        .flatten()
        .filter(|r| r.assignment_id.is_some())
        .map(|r| r.id);
    if let Some(ref run_id) = active_run_id {
        let _ = ctx
            .state
            .store
            .set_bot_assignment_step_needs_you_by_run(run_id, true)
            .await;
        ctx.state
            .automation_hub
            .publish(HubEvent::BotAssignmentsChanged);
    }
    let decision = super::cloud::ask_to_allow(
        ctx,
        &thread,
        "KingsCode knights",
        "Resume paused knight?",
        &question,
    )
    .await;
    if let Some(ref run_id) = active_run_id {
        let _ = ctx
            .state
            .store
            .set_bot_assignment_step_needs_you_by_run(run_id, false)
            .await;
        ctx.state
            .automation_hub
            .publish(HubEvent::BotAssignmentsChanged);
    }
    if let Err(message) = decision {
        return ToolResult::Err(message);
    }
    let _ = tool_value!(
        bot_rpc_call(
            &ctx.state,
            "bots.setPaused",
            json!({ "id": peer.id, "paused": false })
        )
        .await
    );
    ToolResult::Ok(json!({
        "resumed": true,
        "id": peer.id,
        "slug": peer.slug,
        "name": peer.name,
    }))
}

pub(super) async fn bot_chats(ctx: &ToolContext, _args: &Value) -> ToolResult {
    let bot = match calling_bot(ctx).await {
        Ok(bot) => bot,
        Err(message) => return ToolResult::Err(message),
    };
    // `list_bot_threads` already skips archived chats, which is what the bot should see.
    let threads = match ctx.state.store.list_bot_threads(&bot.id).await {
        Ok(threads) => threads,
        Err(err) => return ToolResult::Err(format!("Could not list the chats: {err}")),
    };
    let entries = threads
        .iter()
        .map(|thread| {
            json!({
                "threadId": &thread.id,
                "title": &thread.title,
                "updatedAt": iso_from_ms(thread.updated_at_ms),
                "isHome": bot.home_thread_id.as_deref() == Some(thread.id.as_str()),
            })
        })
        .collect();
    ToolResult::Ok(Value::Array(entries))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_http_and_https_urls_are_allowed() {
        assert!(is_http_url("https://example.com/pr/1"));
        assert!(is_http_url("http://localhost:3000"));
        assert!(!is_http_url("file:///etc/passwd"));
        assert!(!is_http_url("javascript:alert(1)"));
        assert!(!is_http_url("example.com"));
    }

    #[test]
    fn parse_status_reads_every_status_word() {
        assert_eq!(
            parse_status("planned"),
            Ok(BotItemStatus::Planned),
            "planned"
        );
        assert_eq!(
            parse_status(" Working "),
            Ok(BotItemStatus::Working),
            "working"
        );
        assert_eq!(
            parse_status("waiting"),
            Ok(BotItemStatus::Waiting),
            "waiting"
        );
        assert_eq!(
            parse_status("needs_you"),
            Ok(BotItemStatus::NeedsYou),
            "needs_you"
        );
        assert_eq!(parse_status("done"), Ok(BotItemStatus::Done), "done");
        assert_eq!(
            parse_status("cancelled"),
            Ok(BotItemStatus::Canceled),
            "cancelled"
        );
        match parse_status("blocked") {
            Ok(status) => panic!("expected an unknown status to fail, got {status:?}"),
            Err(message) => assert!(message.contains("blocked"), "{message}"),
        }
    }

    #[test]
    fn parse_question_reads_ask_options_and_recommended() {
        let args = json!({
            "question": {
                "ask": " Which day? ",
                "options": ["Mon", " Fri "],
                "recommended": "Fri",
            }
        });
        let question = match parse_question(&args) {
            Ok(Some(question)) => question,
            other => panic!("expected a parsed question, got {other:?}"),
        };
        assert_eq!(question.ask, "Which day?");
        assert_eq!(question.options, vec!["Mon", "Fri"]);
        assert_eq!(question.recommended.as_deref(), Some("Fri"));

        let missing = json!({});
        match parse_question(&missing) {
            Ok(None) => {}
            other => panic!("expected no question, got {other:?}"),
        }

        let no_ask = json!({ "question": { "options": ["Mon"] } });
        match parse_question(&no_ask) {
            Ok(_) => panic!("a question without an ask must fail"),
            Err(message) => assert!(message.contains("ask"), "{message}"),
        }

        let too_many = json!({
            "question": {
                "ask": "Which?",
                "options": ["a", "b", "c", "d", "e", "f", "g"],
            }
        });
        match parse_question(&too_many) {
            Ok(_) => panic!("a question with seven choices must fail"),
            Err(message) => assert!(message.contains("at most"), "{message}"),
        }
    }

    #[test]
    fn parse_bot_schedule_reads_every_allowed_type() {
        let interval = match parse_bot_schedule(&json!({ "type": "interval", "every_minutes": 60 }))
        {
            Ok(schedule) => schedule,
            Err(message) => panic!("expected an interval schedule: {message}"),
        };
        assert_eq!(
            interval,
            ScheduledTaskUpsertSchedule::Interval {
                every_ms: 3_600_000
            }
        );

        let fixed = match parse_bot_schedule(&json!({
            "type": "fixed_time",
            "time": "09:30",
            "weekdays": [1, 3, 1],
        })) {
            Ok(schedule) => schedule,
            Err(message) => panic!("expected a fixed-time schedule: {message}"),
        };
        assert_eq!(
            fixed,
            ScheduledTaskUpsertSchedule::FixedTime {
                time_of_day: "09:30".to_string(),
                weekdays: vec![1, 3],
            }
        );

        // A fixed time without weekdays runs every day.
        let daily = match parse_bot_schedule(&json!({ "type": "fixed_time", "time": "07:00" })) {
            Ok(schedule) => schedule,
            Err(message) => panic!("expected a daily schedule: {message}"),
        };
        assert_eq!(
            daily,
            ScheduledTaskUpsertSchedule::FixedTime {
                time_of_day: "07:00".to_string(),
                weekdays: Vec::new(),
            }
        );

        let at = iso_from_ms(now_ms() + 3_600_000);
        let once = match parse_bot_schedule(&json!({ "type": "once", "at": at })) {
            Ok(schedule) => schedule,
            Err(message) => panic!("expected a one-time schedule: {message}"),
        };
        assert_eq!(once, ScheduledTaskUpsertSchedule::Once { run_at: at });
    }

    #[test]
    fn parse_bot_schedule_refuses_too_fast_webhook_and_bad_once() {
        match parse_bot_schedule(&json!({ "type": "interval", "every_minutes": 5 })) {
            Ok(schedule) => panic!("five minutes must be refused, got {schedule:?}"),
            Err(message) => assert!(message.contains("15"), "{message}"),
        }
        match parse_bot_schedule(&json!({ "type": "interval", "every_minutes": 10_081 })) {
            Ok(schedule) => panic!("more than a week must be refused, got {schedule:?}"),
            Err(message) => assert!(message.contains("10080"), "{message}"),
        }
        match parse_bot_schedule(&json!({ "type": "webhook" })) {
            Ok(schedule) => panic!("a webhook must be refused, got {schedule:?}"),
            Err(message) => assert!(message.contains("webhook"), "{message}"),
        }
        let past = iso_from_ms(now_ms() - 60_000);
        match parse_bot_schedule(&json!({ "type": "once", "at": past })) {
            Ok(schedule) => panic!("a past time must be refused, got {schedule:?}"),
            Err(message) => assert!(message.contains("future"), "{message}"),
        }
        let too_far = iso_from_ms(now_ms() + MAX_SCHEDULE_HORIZON_MS + 3_600_000);
        match parse_bot_schedule(&json!({ "type": "once", "at": too_far })) {
            Ok(schedule) => panic!("a time over a year out must be refused, got {schedule:?}"),
            Err(message) => assert!(message.contains("366"), "{message}"),
        }
        match parse_bot_schedule(&json!({ "type": "once", "at": "tomorrow" })) {
            Ok(schedule) => panic!("a bare word must be refused, got {schedule:?}"),
            Err(message) => assert!(message.contains("ISO 8601"), "{message}"),
        }
    }

    #[test]
    fn parse_reminder_time_needs_exactly_one_time() {
        let now = 1_000_000;
        let in_an_hour = match parse_reminder_time(&json!({ "in_minutes": 60 }), now) {
            Ok(at) => at,
            Err(message) => panic!("expected a reminder time: {message}"),
        };
        assert_eq!(in_an_hour, iso_from_ms(now + 3_600_000));

        let at_time = iso_from_ms(now + 3_600_000);
        let at = match parse_reminder_time(&json!({ "at": at_time }), now) {
            Ok(at) => at,
            Err(message) => panic!("expected the same reminder time: {message}"),
        };
        assert_eq!(at, at_time);

        match parse_reminder_time(&json!({}), now) {
            Ok(at) => panic!("a reminder needs a time, got {at}"),
            Err(message) => assert!(message.contains("in_minutes"), "{message}"),
        }
        match parse_reminder_time(
            &json!({ "in_minutes": 5, "at": iso_from_ms(now + 60_000) }),
            now,
        ) {
            Ok(at) => panic!("two times must be refused, got {at}"),
            Err(message) => assert!(message.contains("exactly one"), "{message}"),
        }
        match parse_reminder_time(&json!({ "in_minutes": 0 }), now) {
            Ok(at) => panic!("zero minutes must be refused, got {at}"),
            Err(message) => assert!(message.contains("between 1"), "{message}"),
        }
        match parse_reminder_time(&json!({ "at": iso_from_ms(now - 1) }), now) {
            Ok(at) => panic!("a past reminder must be refused, got {at}"),
            Err(message) => assert!(message.contains("future"), "{message}"),
        }
    }
}
