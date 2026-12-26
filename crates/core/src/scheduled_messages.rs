//! Persistence for Send Later scheduled messages and their delivery attempts.
//!
//! A claim moves one message to `dispatching`, bumps its revision, and records a delivery row in
//! one transaction. After admission, a message's state is derived from the turn or queued row
//! carrying its delivery ID by [`CoreStore::reconcile_scheduled_deliveries`].

use kingscode_protocol::{
    InteractionMode, RuntimeMode, ScheduledMessage, ScheduledMessageDelivery,
    ScheduledMessageDeliveryCause, ScheduledMessageDestination, ScheduledMessageError,
    ScheduledMessageErrorCode, ScheduledMessageListView, ScheduledMessageStatus,
    ScheduledMessageSubmission, ScheduledMessageTrigger,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::sqlite::SqliteRow;
use sqlx::{Sqlite, Transaction};
use uuid::Uuid;

use crate::CoreError;
use crate::store::{
    CoreStore, db_err, now_epoch_ms, row_i64, row_opt_i64, row_opt_str, row_str, runtime_mode_rank,
};

const MESSAGE_LIST_LIMIT_DEFAULT: i64 = 50;
const MESSAGE_LIST_LIMIT_MAX: i64 = 200;

const OPEN_STATUSES: &str =
    "'pending', 'dispatching', 'queued', 'running', 'missed', 'needs_review', 'agent_failed'";
const UPCOMING_STATUSES: &str = "'pending', 'dispatching', 'queued', 'running'";
const ATTENTION_STATUSES: &str = "'missed', 'needs_review', 'agent_failed'";
const HISTORY_STATUSES: &str =
    "'completed', 'agent_failed', 'interrupted', 'cancelled', 'removed_from_queue'";
const EDITABLE_STATUSES: &str = "'pending', 'missed', 'needs_review'";
/// Storing the turn or queue row that carries a delivery marks it admitted in the same
/// transaction, so the mark outlives a row the user removes. Every write that says a delivery was
/// never sent checks it in the same statement, since a send can fail after its turn was stored.
const NOT_ADMITTED: &str = "NOT EXISTS (SELECT 1 FROM scheduled_message_deliveries a \
     WHERE a.id = scheduled_messages.latest_delivery_id AND a.admitted_at_ms IS NOT NULL)";

/// How long after a usage limit resets a message waiting for it is sent, so it really has reset.
pub const USAGE_RESET_GRACE_MS: i64 = 30_000;

const MESSAGE_SELECT_FIELDS: &str = "m.id, m.client_request_id, m.project_id, \
    m.destination_json, m.trigger_json, m.submission_json, m.status, m.revision, m.due_at_ms, \
    m.error_code, m.error_message, m.created_at_ms, m.updated_at_ms, \
    d.id AS delivery_id, d.attempt AS delivery_attempt, d.cause AS delivery_cause, \
    d.due_at_ms AS delivery_due_at_ms, d.claimed_at_ms AS delivery_claimed_at_ms, \
    d.admitted_at_ms AS delivery_admitted_at_ms, d.started_at_ms AS delivery_started_at_ms, \
    d.finished_at_ms AS delivery_finished_at_ms, d.thread_id AS delivery_thread_id, \
    d.turn_id AS delivery_turn_id, d.queued_message_id AS delivery_queued_message_id, \
    d.error_code AS delivery_error_code, d.error_message AS delivery_error_message";
const LATEST_DELIVERY_JOIN: &str =
    "LEFT JOIN scheduled_message_deliveries d ON d.id = m.latest_delivery_id";

fn message_select(where_clause: &str) -> String {
    format!(
        "SELECT {MESSAGE_SELECT_FIELDS} FROM scheduled_messages m \
         {LATEST_DELIVERY_JOIN} {where_clause}"
    )
}

fn encode_json<T: Serialize>(value: &T, what: &str) -> Result<String, CoreError> {
    match serde_json::to_string(value) {
        Ok(raw) => Ok(raw),
        Err(err) => Err(CoreError::Serialization(format!("encode {what}: {err}"))),
    }
}

fn decode_json<T: DeserializeOwned>(raw: &str, what: &str) -> Result<T, CoreError> {
    match serde_json::from_str(raw) {
        Ok(value) => Ok(value),
        Err(err) => Err(CoreError::Serialization(format!("decode {what}: {err}"))),
    }
}

fn decode_row<T: DeserializeOwned>(row: &SqliteRow, col: &str, what: &str) -> Result<T, CoreError> {
    match row_str(row, col) {
        Ok(raw) => decode_json(&raw, what),
        Err(err) => Err(err),
    }
}

fn status_str(status: ScheduledMessageStatus) -> &'static str {
    match status {
        ScheduledMessageStatus::Pending => "pending",
        ScheduledMessageStatus::Missed => "missed",
        ScheduledMessageStatus::NeedsReview => "needs_review",
        ScheduledMessageStatus::Dispatching => "dispatching",
        ScheduledMessageStatus::Queued => "queued",
        ScheduledMessageStatus::Running => "running",
        ScheduledMessageStatus::Completed => "completed",
        ScheduledMessageStatus::AgentFailed => "agent_failed",
        ScheduledMessageStatus::Interrupted => "interrupted",
        ScheduledMessageStatus::Cancelled => "cancelled",
        ScheduledMessageStatus::RemovedFromQueue => "removed_from_queue",
    }
}

fn parse_status(raw: &str) -> Result<ScheduledMessageStatus, CoreError> {
    match raw {
        "pending" => Ok(ScheduledMessageStatus::Pending),
        "missed" => Ok(ScheduledMessageStatus::Missed),
        "needs_review" => Ok(ScheduledMessageStatus::NeedsReview),
        "dispatching" => Ok(ScheduledMessageStatus::Dispatching),
        "queued" => Ok(ScheduledMessageStatus::Queued),
        "running" => Ok(ScheduledMessageStatus::Running),
        "completed" => Ok(ScheduledMessageStatus::Completed),
        "agent_failed" => Ok(ScheduledMessageStatus::AgentFailed),
        "interrupted" => Ok(ScheduledMessageStatus::Interrupted),
        "cancelled" => Ok(ScheduledMessageStatus::Cancelled),
        "removed_from_queue" => Ok(ScheduledMessageStatus::RemovedFromQueue),
        other => Err(CoreError::InvalidState(format!(
            "unknown scheduled message status '{other}'"
        ))),
    }
}

fn error_code_str(code: ScheduledMessageErrorCode) -> &'static str {
    match code {
        ScheduledMessageErrorCode::TargetDeleted => "target_deleted",
        ScheduledMessageErrorCode::TargetArchived => "target_archived",
        ScheduledMessageErrorCode::ProjectUnavailable => "project_unavailable",
        ScheduledMessageErrorCode::PermissionChanged => "permission_changed",
        ScheduledMessageErrorCode::AccessRevoked => "access_revoked",
        ScheduledMessageErrorCode::AgentUnavailable => "agent_unavailable",
        ScheduledMessageErrorCode::WorkspaceUnavailable => "workspace_unavailable",
        ScheduledMessageErrorCode::AttachmentUnavailable => "attachment_unavailable",
        ScheduledMessageErrorCode::SourceFailed => "source_failed",
        ScheduledMessageErrorCode::SourceUnavailable => "source_unavailable",
        ScheduledMessageErrorCode::UsageStillLimited => "usage_still_limited",
        ScheduledMessageErrorCode::Internal => "internal",
    }
}

fn parse_error_code(raw: &str) -> Result<ScheduledMessageErrorCode, CoreError> {
    match raw {
        "target_deleted" => Ok(ScheduledMessageErrorCode::TargetDeleted),
        "target_archived" => Ok(ScheduledMessageErrorCode::TargetArchived),
        "project_unavailable" => Ok(ScheduledMessageErrorCode::ProjectUnavailable),
        "permission_changed" => Ok(ScheduledMessageErrorCode::PermissionChanged),
        "access_revoked" => Ok(ScheduledMessageErrorCode::AccessRevoked),
        "agent_unavailable" => Ok(ScheduledMessageErrorCode::AgentUnavailable),
        "workspace_unavailable" => Ok(ScheduledMessageErrorCode::WorkspaceUnavailable),
        "attachment_unavailable" => Ok(ScheduledMessageErrorCode::AttachmentUnavailable),
        "source_failed" => Ok(ScheduledMessageErrorCode::SourceFailed),
        "source_unavailable" => Ok(ScheduledMessageErrorCode::SourceUnavailable),
        "usage_still_limited" => Ok(ScheduledMessageErrorCode::UsageStillLimited),
        "internal" => Ok(ScheduledMessageErrorCode::Internal),
        other => Err(CoreError::InvalidState(format!(
            "unknown scheduled message error code '{other}'"
        ))),
    }
}

fn cause_str(cause: ScheduledMessageDeliveryCause) -> &'static str {
    match cause {
        ScheduledMessageDeliveryCause::Trigger => "trigger",
        ScheduledMessageDeliveryCause::SendNow => "send_now",
    }
}

fn parse_cause(raw: &str) -> Result<ScheduledMessageDeliveryCause, CoreError> {
    match raw {
        "trigger" => Ok(ScheduledMessageDeliveryCause::Trigger),
        "send_now" => Ok(ScheduledMessageDeliveryCause::SendNow),
        other => Err(CoreError::InvalidState(format!(
            "unknown scheduled message delivery cause '{other}'"
        ))),
    }
}

/// The columns a trigger is stored in besides its JSON.
struct TriggerColumns<'a> {
    kind: &'static str,
    due_at_ms: Option<i64>,
    source_thread_id: Option<&'a str>,
    source_turn_id: Option<&'a str>,
}

fn trigger_columns(trigger: &ScheduledMessageTrigger) -> TriggerColumns<'_> {
    match trigger {
        ScheduledMessageTrigger::At { send_at_ms, .. } => TriggerColumns {
            kind: "at",
            due_at_ms: Some(*send_at_ms),
            source_thread_id: None,
            source_turn_id: None,
        },
        ScheduledMessageTrigger::UsageReset {
            source_thread_id,
            source_turn_id,
            expected_at_ms,
            ..
        } => TriggerColumns {
            kind: "usage_reset",
            due_at_ms: Some(expected_at_ms.saturating_add(USAGE_RESET_GRACE_MS)),
            source_thread_id: source_thread_id.as_deref(),
            source_turn_id: source_turn_id.as_deref(),
        },
        ScheduledMessageTrigger::AfterTurn {
            source_thread_id,
            source_turn_id,
        } => TriggerColumns {
            kind: "after_turn",
            due_at_ms: None,
            source_thread_id: Some(source_thread_id),
            source_turn_id: Some(source_turn_id),
        },
    }
}

/// Identifies what a create request asked for. The ID reserved for a new thread differs on every
/// try, so it does not count.
fn request_hash(
    project_id: &str,
    destination: &ScheduledMessageDestination,
    trigger: &ScheduledMessageTrigger,
    submission: &ScheduledMessageSubmission,
) -> Result<String, CoreError> {
    let mut destination = destination.clone();
    if let ScheduledMessageDestination::NewThread { thread_id, .. } = &mut destination {
        thread_id.clear();
    }
    match encode_json(
        &(project_id, &destination, trigger, submission),
        "create request",
    ) {
        Ok(raw) => Ok(format!("{:x}", Sha256::digest(raw.as_bytes()))),
        Err(err) => Err(err),
    }
}

fn parse_error(
    code: Option<String>,
    message: Option<String>,
) -> Result<Option<ScheduledMessageError>, CoreError> {
    let message = match message {
        Some(message) => message,
        None => String::new(),
    };
    match code {
        Some(raw) => match parse_error_code(&raw) {
            Ok(code) => Ok(Some(ScheduledMessageError { code, message })),
            Err(err) => Err(err),
        },
        None => Ok(None),
    }
}

fn row_to_delivery(row: &SqliteRow) -> Result<ScheduledMessageDelivery, CoreError> {
    let id = match row_str(row, "delivery_id") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let attempt = match row_i64(row, "delivery_attempt") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let cause_raw = match row_str(row, "delivery_cause") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let cause = match parse_cause(&cause_raw) {
        Ok(cause) => cause,
        Err(err) => return Err(err),
    };
    let due_at_ms = match row_opt_i64(row, "delivery_due_at_ms") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let claimed_at_ms = match row_i64(row, "delivery_claimed_at_ms") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let admitted_at_ms = match row_opt_i64(row, "delivery_admitted_at_ms") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let started_at_ms = match row_opt_i64(row, "delivery_started_at_ms") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let finished_at_ms = match row_opt_i64(row, "delivery_finished_at_ms") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let thread_id = match row_opt_str(row, "delivery_thread_id") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let turn_id = match row_opt_str(row, "delivery_turn_id") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let queued_message_id = match row_opt_str(row, "delivery_queued_message_id") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let error_code = match row_opt_str(row, "delivery_error_code") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let error_message = match row_opt_str(row, "delivery_error_message") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let error = match parse_error(error_code, error_message) {
        Ok(error) => error,
        Err(err) => return Err(err),
    };
    Ok(ScheduledMessageDelivery {
        id,
        attempt,
        cause,
        due_at_ms,
        claimed_at_ms,
        admitted_at_ms,
        started_at_ms,
        finished_at_ms,
        thread_id,
        turn_id,
        queued_message_id,
        error,
    })
}

fn row_to_message(row: &SqliteRow) -> Result<ScheduledMessage, CoreError> {
    let id = match row_str(row, "id") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let client_request_id = match row_str(row, "client_request_id") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let project_id = match row_str(row, "project_id") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let destination: ScheduledMessageDestination =
        match decode_row(row, "destination_json", "destination") {
            Ok(value) => value,
            Err(err) => return Err(err),
        };
    let trigger: ScheduledMessageTrigger = match decode_row(row, "trigger_json", "trigger") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let submission: ScheduledMessageSubmission =
        match decode_row(row, "submission_json", "submission") {
            Ok(value) => value,
            Err(err) => return Err(err),
        };
    let status_raw = match row_str(row, "status") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let status = match parse_status(&status_raw) {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let revision = match row_i64(row, "revision") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let due_at_ms = match row_opt_i64(row, "due_at_ms") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let error_code = match row_opt_str(row, "error_code") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let error_message = match row_opt_str(row, "error_message") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let error = match parse_error(error_code, error_message) {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let created_at_ms = match row_i64(row, "created_at_ms") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let updated_at_ms = match row_i64(row, "updated_at_ms") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let delivery_id = match row_opt_str(row, "delivery_id") {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let delivery = match delivery_id {
        Some(_) => match row_to_delivery(row) {
            Ok(delivery) => Some(delivery),
            Err(err) => return Err(err),
        },
        None => None,
    };
    Ok(ScheduledMessage {
        id,
        client_request_id,
        project_id,
        revision,
        destination,
        trigger,
        submission,
        status,
        due_at_ms,
        error,
        delivery,
        created_at_ms,
        updated_at_ms,
    })
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListCursor {
    sort_ms: i64,
    created_at_ms: i64,
    id: String,
}

fn encode_cursor(
    message: &ScheduledMessage,
    view: ScheduledMessageListView,
) -> Result<String, CoreError> {
    let cursor = ListCursor {
        sort_ms: match view {
            ScheduledMessageListView::History => message.updated_at_ms,
            _ => match message.due_at_ms {
                Some(due_at_ms) => due_at_ms,
                None => i64::MAX,
            },
        },
        created_at_ms: message.created_at_ms,
        id: message.id.clone(),
    };
    encode_json(&cursor, "scheduled message cursor")
}

fn decode_cursor(raw: &str) -> Result<ListCursor, CoreError> {
    match decode_json::<ListCursor>(raw, "scheduled message cursor") {
        Ok(cursor) => Ok(cursor),
        Err(_) => Err(CoreError::InvalidInput(
            "invalid scheduled message cursor".to_string(),
        )),
    }
}

fn status_filter(view: ScheduledMessageListView) -> &'static str {
    match view {
        ScheduledMessageListView::Upcoming => UPCOMING_STATUSES,
        ScheduledMessageListView::Attention => ATTENTION_STATUSES,
        ScheduledMessageListView::History => HISTORY_STATUSES,
    }
}

fn rows_to_messages(rows: Vec<SqliteRow>) -> Result<Vec<ScheduledMessage>, CoreError> {
    let mut messages = Vec::with_capacity(rows.len());
    for row in &rows {
        match row_to_message(row) {
            Ok(message) => messages.push(message),
            Err(err) => return Err(err),
        }
    }
    Ok(messages)
}

/// The turn a delivery started, as far as the message's state depends on it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct TurnFact {
    id: String,
    status: String,
    started_at_ms: i64,
    finished_at_ms: Option<i64>,
}

/// The queue row a delivery is waiting in.
#[derive(Debug, Clone, PartialEq, Eq)]
struct QueueFact {
    id: String,
    created_at_ms: i64,
}

fn target_deleted() -> ScheduledMessageError {
    ScheduledMessageError {
        code: ScheduledMessageErrorCode::TargetDeleted,
        message: "The thread was deleted.".to_string(),
    }
}

/// What a claimed message's state is, given the turn or queue row that carries its delivery.
/// `None` when that says nothing: the claim was never admitted, and deciding what to do about it
/// is the dispatcher's job. With `thread_deleted`, the rows are about to go.
fn derive_admitted_state(
    status: ScheduledMessageStatus,
    delivery: &ScheduledMessageDelivery,
    thread_id: &str,
    turn: Option<&TurnFact>,
    queued: Option<&QueueFact>,
    thread_deleted: bool,
    now_ms: i64,
) -> Option<(
    ScheduledMessageStatus,
    Option<ScheduledMessageError>,
    ScheduledMessageDelivery,
)> {
    let mut next = delivery.clone();
    let ended_now = delivery.finished_at_ms.or(Some(now_ms));
    if turn.is_some() || queued.is_some() {
        next.thread_id = Some(thread_id.to_string());
    }
    if let Some(queued) = queued {
        next.queued_message_id = Some(queued.id.clone());
        next.admitted_at_ms = delivery.admitted_at_ms.or(Some(queued.created_at_ms));
    }
    if let Some(turn) = turn {
        next.turn_id = Some(turn.id.clone());
        next.started_at_ms = Some(turn.started_at_ms);
        next.admitted_at_ms = next.admitted_at_ms.or(Some(turn.started_at_ms));
        let status = match turn.status.as_str() {
            "running" if thread_deleted => {
                next.finished_at_ms = ended_now;
                return Some((
                    ScheduledMessageStatus::Interrupted,
                    Some(target_deleted()),
                    next,
                ));
            }
            "running" => {
                next.finished_at_ms = None;
                return Some((ScheduledMessageStatus::Running, None, next));
            }
            "completed" => ScheduledMessageStatus::Completed,
            "failed" => ScheduledMessageStatus::AgentFailed,
            _ => ScheduledMessageStatus::Interrupted,
        };
        next.finished_at_ms = turn.finished_at_ms.or(ended_now);
        return Some((status, None, next));
    }
    if queued.is_some() && !thread_deleted {
        return Some((ScheduledMessageStatus::Queued, None, next));
    }
    let mut error = thread_deleted.then(target_deleted);
    let admitted = queued.is_some()
        || delivery.admitted_at_ms.is_some()
        || status == ScheduledMessageStatus::Queued;
    let status = if status == ScheduledMessageStatus::Running || delivery.turn_id.is_some() {
        ScheduledMessageStatus::Interrupted
    } else if admitted && !thread_deleted && delivery.error.is_some() {
        // Taken out of the queue by `hold_queued_scheduled_message`.
        error.clone_from(&delivery.error);
        ScheduledMessageStatus::NeedsReview
    } else if admitted {
        ScheduledMessageStatus::RemovedFromQueue
    } else if thread_deleted {
        ScheduledMessageStatus::Cancelled
    } else {
        return None;
    };
    next.finished_at_ms = ended_now;
    Some((status, error, next))
}

/// Brings claimed messages in line with their turn and queue rows, all of them or only those of a
/// thread that is being deleted in this transaction. Returns the IDs that changed.
async fn reconcile_claimed(
    tx: &mut Transaction<'_, Sqlite>,
    deleted_thread_id: Option<&str>,
    now_ms: i64,
) -> Result<Vec<String>, CoreError> {
    let rows = match sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT {MESSAGE_SELECT_FIELDS}, t.id AS fact_turn_id, t.status AS fact_turn_status, \
         t.started_at_ms AS fact_turn_started, t.finished_at_ms AS fact_turn_finished, \
         q.id AS fact_queue_id, q.created_at_ms AS fact_queue_created \
         FROM scheduled_messages m \
         JOIN scheduled_message_deliveries d ON d.id = m.latest_delivery_id \
         LEFT JOIN turns t ON t.scheduled_delivery_id = d.id \
         LEFT JOIN queued_messages q ON q.scheduled_delivery_id = d.id \
         WHERE m.status IN ('dispatching', 'queued', 'running') \
         AND (?1 IS NULL OR m.thread_id = ?1)"
    )))
    .bind(deleted_thread_id)
    .fetch_all(&mut **tx)
    .await
    {
        Ok(rows) => rows,
        Err(err) => return Err(db_err("read claimed scheduled messages", err)),
    };
    let mut changed = Vec::new();
    for row in &rows {
        let message = match row_to_message(row) {
            Ok(message) => message,
            Err(err) => return Err(err),
        };
        let Some(delivery) = message.delivery.as_ref() else {
            continue;
        };
        let (turn, queued) = match (row_to_turn_fact(row), row_to_queue_fact(row)) {
            (Ok(turn), Ok(queued)) => (turn, queued),
            (Err(err), _) | (_, Err(err)) => return Err(err),
        };
        let Some((status, error, next)) = derive_admitted_state(
            message.status,
            delivery,
            message.destination.target_thread_id(),
            turn.as_ref(),
            queued.as_ref(),
            deleted_thread_id.is_some(),
            now_ms,
        ) else {
            continue;
        };
        if status == message.status && error == message.error && next == *delivery {
            continue;
        }
        if let Err(err) = sqlx::query(
            "UPDATE scheduled_messages SET status = ?, error_code = ?, error_message = ?, \
             revision = revision + 1, updated_at_ms = ? WHERE id = ?",
        )
        .bind(status_str(status))
        .bind(error.as_ref().map(|error| error_code_str(error.code)))
        .bind(error.as_ref().map(|error| error.message.as_str()))
        .bind(now_ms)
        .bind(&message.id)
        .execute(&mut **tx)
        .await
        {
            return Err(db_err("update a claimed scheduled message", err));
        }
        if let Err(err) = sqlx::query(
            "UPDATE scheduled_message_deliveries SET admitted_at_ms = ?, started_at_ms = ?, \
             finished_at_ms = ?, thread_id = ?, turn_id = ?, queued_message_id = ?, \
             error_code = ?, error_message = ? WHERE id = ?",
        )
        .bind(next.admitted_at_ms)
        .bind(next.started_at_ms)
        .bind(next.finished_at_ms)
        .bind(&next.thread_id)
        .bind(&next.turn_id)
        .bind(&next.queued_message_id)
        .bind(error.as_ref().map(|error| error_code_str(error.code)))
        .bind(error.as_ref().map(|error| error.message.as_str()))
        .bind(&next.id)
        .execute(&mut **tx)
        .await
        {
            return Err(db_err("update a scheduled delivery", err));
        }
        changed.push(message.id);
    }
    Ok(changed)
}

fn row_to_turn_fact(row: &SqliteRow) -> Result<Option<TurnFact>, CoreError> {
    let id = match row_opt_str(row, "fact_turn_id") {
        Ok(Some(id)) => id,
        Ok(None) => return Ok(None),
        Err(err) => return Err(err),
    };
    match (
        row_str(row, "fact_turn_status"),
        row_i64(row, "fact_turn_started"),
        row_opt_i64(row, "fact_turn_finished"),
    ) {
        (Ok(status), Ok(started_at_ms), Ok(finished_at_ms)) => Ok(Some(TurnFact {
            id,
            status,
            started_at_ms,
            finished_at_ms,
        })),
        (Err(err), _, _) | (_, Err(err), _) | (_, _, Err(err)) => Err(err),
    }
}

fn row_to_queue_fact(row: &SqliteRow) -> Result<Option<QueueFact>, CoreError> {
    match (
        row_opt_str(row, "fact_queue_id"),
        row_opt_i64(row, "fact_queue_created"),
    ) {
        (Ok(Some(id)), Ok(Some(created_at_ms))) => Ok(Some(QueueFact { id, created_at_ms })),
        (Ok(_), Ok(_)) => Ok(None),
        (Err(err), _) | (_, Err(err)) => Err(err),
    }
}

/// Ends every message aimed at a thread, inside the transaction that deletes the thread.
pub(crate) async fn settle_scheduled_messages_for_deleted_thread(
    tx: &mut Transaction<'_, Sqlite>,
    thread_id: &str,
    now_ms: i64,
) -> Result<(), CoreError> {
    if let Err(err) = reconcile_claimed(tx, Some(thread_id), now_ms).await {
        return Err(err);
    }
    let deleted = target_deleted();
    match sqlx::query(sqlx::AssertSqlSafe(format!(
        "UPDATE scheduled_messages SET status = 'cancelled', error_code = ?, error_message = ?, \
         revision = revision + 1, updated_at_ms = ? \
         WHERE thread_id = ? AND status IN ({EDITABLE_STATUSES})"
    )))
    .bind(error_code_str(deleted.code))
    .bind(&deleted.message)
    .bind(now_ms)
    .bind(thread_id)
    .execute(&mut **tx)
    .await
    {
        Ok(_) => Ok(()),
        Err(err) => Err(db_err("cancel messages of a deleted thread", err)),
    }
}

impl CoreError {
    /// Why a scheduled message waits for the user when starting it failed with this error, if it
    /// does.
    #[must_use]
    pub fn scheduled_hold_code(&self) -> Option<ScheduledMessageErrorCode> {
        match self {
            Self::ScheduledPermissionLoosened => Some(ScheduledMessageErrorCode::PermissionChanged),
            Self::ScheduledAccessRevoked => Some(ScheduledMessageErrorCode::AccessRevoked),
            _ => None,
        }
    }
}

/// Whether a thread lets the agent do more on its own now than the saved modes did.
pub fn allows_more(
    saved: (RuntimeMode, InteractionMode),
    current: (RuntimeMode, InteractionMode),
) -> bool {
    runtime_mode_rank(current.0) > runtime_mode_rank(saved.0)
        || (saved.1 == InteractionMode::Plan && current.1 != InteractionMode::Plan)
}

/// Refuses a delivery that was sent before and is no longer waiting in the queue: it started, or
/// the user took it out. Checked in the transaction that would store another row for it.
pub(crate) async fn refuse_sent_delivery(
    tx: &mut Transaction<'_, Sqlite>,
    delivery_id: &str,
) -> Result<(), CoreError> {
    match sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM scheduled_message_deliveries d \
         WHERE d.id = ? AND d.admitted_at_ms IS NOT NULL AND NOT EXISTS (\
         SELECT 1 FROM queued_messages q WHERE q.scheduled_delivery_id = d.id))",
    )
    .bind(delivery_id)
    .fetch_one(&mut **tx)
    .await
    {
        Ok(false) => Ok(()),
        Ok(true) => Err(CoreError::ScheduledDeliveryAlreadyStarted(
            delivery_id.to_string(),
        )),
        Err(err) => Err(db_err("look for a sent scheduled delivery", err)),
    }
}

/// Marks a delivery as sent, inside the transaction that stores the row carrying it.
pub(crate) async fn mark_admitted(
    tx: &mut Transaction<'_, Sqlite>,
    delivery_id: &str,
    thread_id: &str,
    turn_id: Option<&str>,
    queued_message_id: Option<&str>,
    now_ms: i64,
) -> Result<(), CoreError> {
    match sqlx::query(
        "UPDATE scheduled_message_deliveries SET \
         admitted_at_ms = COALESCE(admitted_at_ms, ?), thread_id = ?, \
         turn_id = COALESCE(?, turn_id), \
         queued_message_id = COALESCE(?, queued_message_id) WHERE id = ?",
    )
    .bind(now_ms)
    .bind(thread_id)
    .bind(turn_id)
    .bind(queued_message_id)
    .bind(delivery_id)
    .execute(&mut **tx)
    .await
    {
        Ok(_) => Ok(()),
        Err(err) => Err(db_err("mark a scheduled delivery admitted", err)),
    }
}

/// Refuses a usage-reset trigger whose thread already moved on. Checked in the transaction that
/// saves the message, so the automatic continuation and the message never both go out.
async fn check_limited_source(
    tx: &mut Transaction<'_, Sqlite>,
    trigger: &ScheduledMessageTrigger,
) -> Result<(), CoreError> {
    let ScheduledMessageTrigger::UsageReset {
        source_thread_id: Some(thread_id),
        source_turn_id: Some(turn_id),
        ..
    } = trigger
    else {
        return Ok(());
    };
    match sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM threads WHERE id = ? AND usage_limit_turn_id = ? \
         AND limit_resume_pending = 0)",
    )
    .bind(thread_id)
    .bind(turn_id)
    .fetch_one(&mut **tx)
    .await
    {
        Ok(true) => Ok(()),
        Ok(false) => Err(CoreError::InvalidInput(
            "That thread is no longer stopped by the usage limit.".to_string(),
        )),
        Err(err) => Err(db_err("check the limited thread", err)),
    }
}

/// Replaces the uploads a message holds on to.
async fn hold_blobs(
    tx: &mut Transaction<'_, Sqlite>,
    message_id: &str,
    submission: &ScheduledMessageSubmission,
) -> Result<(), CoreError> {
    if let Err(err) =
        sqlx::query("DELETE FROM scheduled_message_blobs WHERE scheduled_message_id = ?")
            .bind(message_id)
            .execute(&mut **tx)
            .await
    {
        return Err(db_err("release scheduled message uploads", err));
    }
    for attachment in &submission.attachments {
        // Checked in the transaction that takes the hold, so cleanup cannot get in between.
        match sqlx::query(
            "INSERT OR IGNORE INTO scheduled_message_blobs (scheduled_message_id, blob_id) \
             SELECT ?, id FROM blobs WHERE id = ?",
        )
        .bind(message_id)
        .bind(&attachment.id)
        .execute(&mut **tx)
        .await
        {
            Ok(_) => {}
            Err(err) => return Err(db_err("hold scheduled message uploads", err)),
        }
        match sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM scheduled_message_blobs \
             WHERE scheduled_message_id = ? AND blob_id = ?",
        )
        .bind(message_id)
        .bind(&attachment.id)
        .fetch_one(&mut **tx)
        .await
        {
            Ok(0) => {
                return Err(CoreError::InvalidInput(format!(
                    "The attachment '{}' is no longer available. Add it again.",
                    attachment.name
                )));
            }
            Ok(_) => {}
            Err(err) => return Err(db_err("check scheduled message uploads", err)),
        }
    }
    Ok(())
}

/// Where a claimed message that was never admitted goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UnadmittedOutcome {
    /// The user has to look at it; they can send, reschedule or cancel it.
    NeedsReview(ScheduledMessageError),
    /// It was claimed, but the daemon stopped and came back too late to send it unasked.
    Missed,
    /// Its thread is gone.
    TargetDeleted,
    /// The usage limit still applies: wait again, until the given time.
    Postponed { due_at_ms: i64 },
}

impl CoreStore {
    /// The message already saved for this request, or `None`. Fails when the request ID was used
    /// for something else. Look here before validating: a client that lost the reply asks again,
    /// maybe after the time has passed.
    pub async fn find_scheduled_message_request(
        &self,
        creator: &str,
        client_request_id: &str,
        project_id: &str,
        destination: &ScheduledMessageDestination,
        trigger: &ScheduledMessageTrigger,
        submission: &ScheduledMessageSubmission,
    ) -> Result<Option<ScheduledMessage>, CoreError> {
        let row = match sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT {MESSAGE_SELECT_FIELDS}, m.request_hash AS request_hash FROM scheduled_messages m \
             {LATEST_DELIVERY_JOIN} WHERE m.creator = ? AND m.client_request_id = ?"
        )))
        .bind(creator)
        .bind(client_request_id)
        // The writer, so a create that just lost to another one sees the winner.
        .fetch_optional(self.db().writer())
        .await
        {
            Ok(Some(row)) => row,
            Ok(None) => return Ok(None),
            Err(err) => return Err(db_err("find_scheduled_message_request", err)),
        };
        let existing = match row_to_message(&row) {
            Ok(message) => message,
            Err(err) => return Err(err),
        };
        let same = match (
            row_str(&row, "request_hash"),
            request_hash(project_id, destination, trigger, submission),
        ) {
            (Ok(saved), Ok(requested)) => saved == requested,
            (Err(err), _) | (_, Err(err)) => return Err(err),
        };
        if same {
            Ok(Some(existing))
        } else {
            Err(CoreError::RequestIdReused(client_request_id.to_string()))
        }
    }

    /// Saves a message to send later. Saving the same request twice returns the first message.
    pub async fn create_scheduled_message(
        &self,
        creator: &str,
        client_request_id: &str,
        project_id: &str,
        destination: &ScheduledMessageDestination,
        trigger: &ScheduledMessageTrigger,
        submission: &ScheduledMessageSubmission,
    ) -> Result<ScheduledMessage, CoreError> {
        let now_ms = now_epoch_ms();
        let id = Uuid::new_v4().to_string();
        let (destination_json, trigger_json, submission_json) = match (
            encode_json(destination, "destination"),
            encode_json(trigger, "trigger"),
            encode_json(submission, "submission"),
        ) {
            (Ok(destination), Ok(trigger), Ok(submission)) => (destination, trigger, submission),
            (Err(err), _, _) | (_, Err(err), _) | (_, _, Err(err)) => return Err(err),
        };
        let request_hash = match request_hash(project_id, destination, trigger, submission) {
            Ok(hash) => hash,
            Err(err) => return Err(err),
        };
        let columns = trigger_columns(trigger);
        let mut tx = match self.db().writer().begin().await {
            Ok(tx) => tx,
            Err(err) => return Err(db_err("begin create_scheduled_message tx", err)),
        };
        let inserted = match sqlx::query(
            "INSERT INTO scheduled_messages (id, client_request_id, creator, project_id, \
             thread_id, destination_json, trigger_type, trigger_json, source_thread_id, \
             source_turn_id, submission_json, status, due_at_ms, created_at_ms, updated_at_ms, \
             authorized_by, request_hash) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'pending', ?12, ?13, ?13, ?3, \
             ?14) \
             ON CONFLICT(creator, client_request_id) DO NOTHING",
        )
        .bind(&id)
        .bind(client_request_id)
        .bind(creator)
        .bind(project_id)
        .bind(destination.target_thread_id())
        .bind(&destination_json)
        .bind(columns.kind)
        .bind(&trigger_json)
        .bind(columns.source_thread_id)
        .bind(columns.source_turn_id)
        .bind(&submission_json)
        .bind(columns.due_at_ms)
        .bind(now_ms)
        .bind(&request_hash)
        .execute(&mut *tx)
        .await
        {
            Ok(result) => result.rows_affected() == 1,
            Err(err) => return Err(db_err("insert scheduled message", err)),
        };
        if !inserted {
            let _ = tx.rollback().await;
            return match self
                .find_scheduled_message_request(
                    creator,
                    client_request_id,
                    project_id,
                    destination,
                    trigger,
                    submission,
                )
                .await
            {
                Ok(Some(existing)) => Ok(existing),
                Ok(None) => Err(CoreError::NotFound("scheduled message".to_string())),
                Err(err) => Err(err),
            };
        }
        if let Err(err) = check_limited_source(&mut tx, trigger).await {
            return Err(err);
        }
        if let Err(err) = hold_blobs(&mut tx, &id, submission).await {
            return Err(err);
        }
        if let Err(err) = tx.commit().await {
            return Err(db_err("commit create_scheduled_message tx", err));
        }
        self.get_scheduled_message(&id).await
    }

    pub async fn get_scheduled_message(&self, id: &str) -> Result<ScheduledMessage, CoreError> {
        let row = match sqlx::query(sqlx::AssertSqlSafe(message_select("WHERE m.id = ?")))
            .bind(id)
            .fetch_optional(self.db().reader())
            .await
        {
            Ok(Some(row)) => row,
            Ok(None) => {
                return Err(CoreError::NotFound(format!("scheduled message '{id}'")));
            }
            Err(err) => return Err(db_err("get_scheduled_message", err)),
        };
        row_to_message(&row)
    }

    /// One page of a view: history newest first, the others by deadline. Creation time and ID
    /// break ties, and the cursor is the last returned row's key, so pages never skip a row.
    pub async fn list_scheduled_messages(
        &self,
        project_id: Option<&str>,
        thread_id: Option<&str>,
        view: ScheduledMessageListView,
        limit: Option<u32>,
        cursor: Option<&str>,
    ) -> Result<(Vec<ScheduledMessage>, Option<String>), CoreError> {
        let requested = match limit {
            Some(value) => i64::from(value).clamp(1, MESSAGE_LIST_LIMIT_MAX),
            None => MESSAGE_LIST_LIMIT_DEFAULT,
        };
        let decode = match cursor {
            Some(raw) => Some(match decode_cursor(raw) {
                Ok(value) => value,
                Err(err) => return Err(err),
            }),
            None => None,
        };
        let (sort_key, direction, after) = match view {
            ScheduledMessageListView::History => ("m.updated_at_ms", "DESC", "<"),
            _ => ("COALESCE(m.due_at_ms, 9223372036854775807)", "ASC", ">"),
        };
        let mut query_sql = format!(
            "SELECT {MESSAGE_SELECT_FIELDS} FROM scheduled_messages m {LATEST_DELIVERY_JOIN} \
             WHERE m.status IN ({})",
            status_filter(view)
        );
        if project_id.is_some() {
            query_sql.push_str(" AND m.project_id = ?");
        }
        if thread_id.is_some() {
            query_sql.push_str(" AND m.thread_id = ?");
        }
        if decode.is_some() {
            query_sql.push_str(&format!(
                " AND ({sort_key}, m.created_at_ms, m.id) {after} (?, ?, ?)"
            ));
        }
        query_sql.push_str(&format!(
            " ORDER BY {sort_key} {direction}, m.created_at_ms {direction}, m.id {direction} \
             LIMIT ?"
        ));
        let fetch_limit = match requested.checked_add(1) {
            Some(value) => value,
            None => requested,
        };
        let mut query = sqlx::query(sqlx::AssertSqlSafe(query_sql));
        if let Some(project_id) = project_id {
            query = query.bind(project_id);
        }
        if let Some(thread_id) = thread_id {
            query = query.bind(thread_id);
        }
        if let Some(cursor) = decode.as_ref() {
            query = query.bind(cursor.sort_ms);
            query = query.bind(cursor.created_at_ms);
            query = query.bind(&cursor.id);
        }
        let rows = match query.bind(fetch_limit).fetch_all(self.db().reader()).await {
            Ok(rows) => rows,
            Err(err) => return Err(db_err("list_scheduled_messages", err)),
        };
        let mut messages = match rows_to_messages(rows) {
            Ok(list) => list,
            Err(err) => return Err(err),
        };
        let more = usize::try_from(requested).is_ok_and(|page| messages.len() > page);
        if more {
            messages.pop();
        }
        let next_cursor = if more {
            match messages.last() {
                Some(last) => match encode_cursor(last, view) {
                    Ok(cursor) => Some(cursor),
                    Err(err) => return Err(err),
                },
                None => None,
            }
        } else {
            None
        };
        Ok((messages, next_cursor))
    }

    /// Every open item (Upcoming and Attention), for the live stream snapshot.
    pub async fn list_open_scheduled_messages(&self) -> Result<Vec<ScheduledMessage>, CoreError> {
        let sql = message_select(&format!(
            "WHERE m.status IN ({OPEN_STATUSES}) \
             ORDER BY COALESCE(m.due_at_ms, 9223372036854775807) ASC, \
             m.created_at_ms ASC, m.id ASC"
        ));
        let rows = match sqlx::query(sqlx::AssertSqlSafe(sql))
            .fetch_all(self.db().reader())
            .await
        {
            Ok(rows) => rows,
            Err(err) => return Err(db_err("list_open_scheduled_messages", err)),
        };
        rows_to_messages(rows)
    }

    /// The earliest pending deadline, if any.
    pub async fn next_scheduled_message_due_at(&self) -> Result<Option<i64>, CoreError> {
        match sqlx::query_scalar::<_, Option<i64>>(
            "SELECT MIN(due_at_ms) FROM scheduled_messages \
             WHERE status = 'pending' AND due_at_ms IS NOT NULL",
        )
        .fetch_one(self.db().reader())
        .await
        {
            Ok(value) => Ok(value),
            Err(err) => Err(db_err("next_scheduled_message_due_at", err)),
        }
    }

    /// The ID and deadline of every pending message due by `now_ms`, in the order to send them.
    pub async fn due_scheduled_messages(
        &self,
        now_ms: i64,
    ) -> Result<Vec<(String, i64)>, CoreError> {
        match sqlx::query_as::<_, (String, i64)>(
            "SELECT id, due_at_ms FROM scheduled_messages \
             WHERE status = 'pending' AND due_at_ms <= ? \
             ORDER BY due_at_ms ASC, created_at_ms ASC, id ASC",
        )
        .bind(now_ms)
        .fetch_all(self.db().reader())
        .await
        {
            Ok(due) => Ok(due),
            Err(err) => Err(db_err("due_scheduled_messages", err)),
        }
    }

    /// Changes when a message is sent, what it says, or both. A new trigger puts a missed or
    /// paused message back on the schedule. `destination` replaces the saved permission modes
    /// once the user has seen that the thread's changed. `editor` answers for it from here on.
    pub async fn update_scheduled_message(
        &self,
        editor: &str,
        id: &str,
        expected_revision: i64,
        destination: Option<&ScheduledMessageDestination>,
        trigger: Option<&ScheduledMessageTrigger>,
        submission: Option<&ScheduledMessageSubmission>,
    ) -> Result<ScheduledMessage, CoreError> {
        let now_ms = now_epoch_ms();
        let trigger_json = match trigger
            .map(|value| encode_json(value, "trigger"))
            .transpose()
        {
            Ok(json) => json,
            Err(err) => return Err(err),
        };
        let submission_json = match submission
            .map(|value| encode_json(value, "submission"))
            .transpose()
        {
            Ok(json) => json,
            Err(err) => return Err(err),
        };
        let destination_json = match destination
            .map(|value| encode_json(value, "destination"))
            .transpose()
        {
            Ok(json) => json,
            Err(err) => return Err(err),
        };
        let columns = trigger.map(trigger_columns);
        let mut tx = match self.db().writer().begin().await {
            Ok(tx) => tx,
            Err(err) => return Err(db_err("begin update_scheduled_message tx", err)),
        };
        let updated = match sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE scheduled_messages SET submission_json = COALESCE(?1, submission_json), \
             trigger_json = COALESCE(?2, trigger_json), \
             trigger_type = COALESCE(?3, trigger_type), \
             source_thread_id = CASE WHEN ?2 IS NULL THEN source_thread_id ELSE ?4 END, \
             source_turn_id = CASE WHEN ?2 IS NULL THEN source_turn_id ELSE ?5 END, \
             due_at_ms = CASE WHEN ?2 IS NULL THEN due_at_ms ELSE ?6 END, \
             postponements = CASE WHEN ?2 IS NULL THEN postponements ELSE 0 END, \
             status = CASE WHEN ?2 IS NULL THEN status ELSE 'pending' END, \
             error_code = CASE WHEN ?2 IS NULL THEN error_code END, \
             error_message = CASE WHEN ?2 IS NULL THEN error_message END, \
             destination_json = COALESCE(?10, destination_json), \
             authorized_by = ?11, \
             revision = revision + 1, updated_at_ms = ?7 \
             WHERE id = ?8 AND revision = ?9 AND status IN ({EDITABLE_STATUSES})"
        )))
        .bind(&submission_json)
        .bind(&trigger_json)
        .bind(columns.as_ref().map(|columns| columns.kind))
        .bind(
            columns
                .as_ref()
                .and_then(|columns| columns.source_thread_id),
        )
        .bind(columns.as_ref().and_then(|columns| columns.source_turn_id))
        .bind(columns.as_ref().and_then(|columns| columns.due_at_ms))
        .bind(now_ms)
        .bind(id)
        .bind(expected_revision)
        .bind(&destination_json)
        .bind(editor)
        .execute(&mut *tx)
        .await
        {
            Ok(result) => result.rows_affected() == 1,
            Err(err) => return Err(db_err("update_scheduled_message", err)),
        };
        if !updated {
            let _ = tx.rollback().await;
            return Err(self.transition_failure(id, expected_revision).await);
        }
        if let Some(trigger) = trigger
            && let Err(err) = check_limited_source(&mut tx, trigger).await
        {
            return Err(err);
        }
        if let Some(submission) = submission
            && let Err(err) = hold_blobs(&mut tx, id, submission).await
        {
            return Err(err);
        }
        if let Err(err) = tx.commit().await {
            return Err(db_err("commit update_scheduled_message tx", err));
        }
        self.get_scheduled_message(id).await
    }

    /// Cancels an editable message with compare-and-set on the revision.
    pub async fn cancel_scheduled_message(
        &self,
        id: &str,
        expected_revision: i64,
    ) -> Result<ScheduledMessage, CoreError> {
        let now_ms = now_epoch_ms();
        let result = match sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE scheduled_messages SET status = 'cancelled', error_code = NULL, \
             error_message = NULL, revision = revision + 1, updated_at_ms = ? \
             WHERE id = ? AND revision = ? AND status IN ({EDITABLE_STATUSES})"
        )))
        .bind(now_ms)
        .bind(id)
        .bind(expected_revision)
        .execute(self.db().writer())
        .await
        {
            Ok(result) => result,
            Err(err) => return Err(db_err("cancel_scheduled_message", err)),
        };
        if result.rows_affected() == 0 {
            return Err(self.transition_failure(id, expected_revision).await);
        }
        self.get_scheduled_message(id).await
    }

    async fn transition_failure(&self, id: &str, expected_revision: i64) -> CoreError {
        match self.get_scheduled_message(id).await {
            Ok(message) => {
                if message.revision != expected_revision {
                    CoreError::RevisionConflict(format!(
                        "scheduled message '{id}' is at revision {}",
                        message.revision
                    ))
                } else {
                    CoreError::AlreadyClaimed(format!(
                        "scheduled message '{id}' is {}",
                        status_str(message.status)
                    ))
                }
            }
            Err(err) => err,
        }
    }

    /// Moves a message to `dispatching` and records the attempt. `guard` is what must still hold,
    /// with one parameter, so exactly one of the timer, Send now, an edit and Cancel wins.
    async fn claim_scheduled_message(
        &self,
        id: &str,
        cause: ScheduledMessageDeliveryCause,
        guard: &str,
        guard_value: i64,
    ) -> Result<Option<ScheduledMessage>, CoreError> {
        let now_ms = now_epoch_ms();
        let delivery_id = Uuid::new_v4().to_string();
        let mut tx = match self.db().writer().begin().await {
            Ok(tx) => tx,
            Err(err) => return Err(db_err("begin claim_scheduled_message tx", err)),
        };
        match sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE scheduled_messages SET status = 'dispatching', latest_delivery_id = ?, \
             error_code = NULL, error_message = NULL, revision = revision + 1, \
             updated_at_ms = ? WHERE id = ? AND {guard}"
        )))
        .bind(&delivery_id)
        .bind(now_ms)
        .bind(id)
        .bind(guard_value)
        .execute(&mut *tx)
        .await
        {
            Ok(result) if result.rows_affected() == 1 => {}
            Ok(_) => {
                let _ = tx.rollback().await;
                return Ok(None);
            }
            Err(err) => return Err(db_err("claim_scheduled_message", err)),
        }
        if let Err(err) = sqlx::query(
            "INSERT INTO scheduled_message_deliveries (id, scheduled_message_id, attempt, cause, \
             due_at_ms, claimed_at_ms) SELECT ?1, id, \
             (SELECT COALESCE(MAX(attempt), 0) + 1 FROM scheduled_message_deliveries \
             WHERE scheduled_message_id = ?2), ?3, due_at_ms, ?4 \
             FROM scheduled_messages WHERE id = ?2",
        )
        .bind(&delivery_id)
        .bind(id)
        .bind(cause_str(cause))
        .bind(now_ms)
        .execute(&mut *tx)
        .await
        {
            return Err(db_err("insert scheduled message delivery", err));
        }
        if let Err(err) = tx.commit().await {
            return Err(db_err("commit claim_scheduled_message tx", err));
        }
        match self.get_scheduled_message(id).await {
            Ok(message) => Ok(Some(message)),
            Err(err) => Err(err),
        }
    }

    /// Claims a pending message whose deadline is still exactly `due_at_ms`. `None` when another
    /// action won first.
    pub async fn claim_scheduled_message_trigger(
        &self,
        id: &str,
        due_at_ms: i64,
    ) -> Result<Option<ScheduledMessage>, CoreError> {
        self.claim_scheduled_message(
            id,
            ScheduledMessageDeliveryCause::Trigger,
            "status = 'pending' AND due_at_ms = ?",
            due_at_ms,
        )
        .await
    }

    /// Claims a message the user wants sent now, at the revision they saw.
    pub async fn claim_scheduled_message_now(
        &self,
        id: &str,
        expected_revision: i64,
    ) -> Result<ScheduledMessage, CoreError> {
        match self
            .claim_scheduled_message(
                id,
                ScheduledMessageDeliveryCause::SendNow,
                "status IN ('pending', 'missed', 'needs_review') AND revision = ?",
                expected_revision,
            )
            .await
        {
            Ok(Some(message)) => Ok(message),
            Ok(None) => Err(self.transition_failure(id, expected_revision).await),
            Err(err) => Err(err),
        }
    }

    /// Marks a pending message missed if its deadline is still the one that passed: the user may
    /// have moved it in the meantime.
    pub async fn mark_scheduled_message_missed(
        &self,
        id: &str,
        due_at_ms: i64,
    ) -> Result<bool, CoreError> {
        match sqlx::query(
            "UPDATE scheduled_messages SET status = 'missed', error_code = NULL, \
             error_message = NULL, revision = revision + 1, updated_at_ms = ? \
             WHERE id = ? AND status = 'pending' AND due_at_ms = ?",
        )
        .bind(now_epoch_ms())
        .bind(id)
        .bind(due_at_ms)
        .execute(self.db().writer())
        .await
        {
            Ok(result) => Ok(result.rows_affected() == 1),
            Err(err) => Err(db_err("mark_scheduled_message_missed", err)),
        }
    }

    /// Gives up on a claimed delivery that was never admitted. `false`, changing nothing, when a
    /// turn or queued message carries it after all, or a later attempt replaced it; reconcile
    /// then has the real state.
    pub async fn settle_unadmitted_delivery(
        &self,
        delivery_id: &str,
        outcome: &UnadmittedOutcome,
    ) -> Result<bool, CoreError> {
        let now_ms = now_epoch_ms();
        let deleted = target_deleted();
        let still_limited = ScheduledMessageError {
            code: ScheduledMessageErrorCode::UsageStillLimited,
            message: "The usage limit had not reset yet.".to_string(),
        };
        // The attempt records why it ended; a message that simply waits again shows no error.
        let (status, message_error, delivery_error, due_at_ms) = match outcome {
            UnadmittedOutcome::NeedsReview(error) => {
                ("needs_review", Some(error), Some(error), None)
            }
            UnadmittedOutcome::Missed => ("missed", None, None, None),
            UnadmittedOutcome::TargetDeleted => ("cancelled", Some(&deleted), Some(&deleted), None),
            UnadmittedOutcome::Postponed { due_at_ms } => {
                ("pending", None, Some(&still_limited), Some(*due_at_ms))
            }
        };
        let mut tx = match self.db().writer().begin().await {
            Ok(tx) => tx,
            Err(err) => return Err(db_err("begin settle_unadmitted_delivery tx", err)),
        };
        match sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE scheduled_messages SET status = ?1, error_code = ?2, error_message = ?3, \
             due_at_ms = COALESCE(?4, due_at_ms), \
             postponements = postponements + (?4 IS NOT NULL), \
             revision = revision + 1, updated_at_ms = ?5 \
             WHERE latest_delivery_id = ?6 AND status = 'dispatching' AND {NOT_ADMITTED}"
        )))
        .bind(status)
        .bind(message_error.map(|error| error_code_str(error.code)))
        .bind(message_error.map(|error| error.message.as_str()))
        .bind(due_at_ms)
        .bind(now_ms)
        .bind(delivery_id)
        .execute(&mut *tx)
        .await
        {
            Ok(result) if result.rows_affected() == 1 => {}
            Ok(_) => {
                let _ = tx.rollback().await;
                return Ok(false);
            }
            Err(err) => return Err(db_err("settle_unadmitted_delivery", err)),
        }
        if let Err(err) = sqlx::query(
            "UPDATE scheduled_message_deliveries SET finished_at_ms = ?, error_code = ?, \
             error_message = ? WHERE id = ?",
        )
        .bind(now_ms)
        .bind(delivery_error.map(|error| error_code_str(error.code)))
        .bind(delivery_error.map(|error| error.message.as_str()))
        .bind(delivery_id)
        .execute(&mut *tx)
        .await
        {
            return Err(db_err("settle scheduled delivery row", err));
        }
        match tx.commit().await {
            Ok(()) => Ok(true),
            Err(err) => Err(db_err("commit settle_unadmitted_delivery tx", err)),
        }
    }

    /// Claimed messages that were never sent, in the order they were due.
    pub async fn unadmitted_scheduled_messages(&self) -> Result<Vec<ScheduledMessage>, CoreError> {
        match sqlx::query(sqlx::AssertSqlSafe(message_select(
            "WHERE m.status = 'dispatching' AND d.admitted_at_ms IS NULL \
             ORDER BY d.claimed_at_ms ASC, m.due_at_ms ASC, m.created_at_ms ASC, m.id ASC",
        )))
        .fetch_all(self.db().reader())
        .await
        {
            Ok(rows) => rows_to_messages(rows),
            Err(err) => Err(db_err("unadmitted_scheduled_messages", err)),
        }
    }

    /// Accepts a thread's modes for the message a delivery sends: the user asked for it to go out
    /// now, and sees them. From then on it is theirs, even if it was due before and queued since.
    pub async fn accept_scheduled_delivery_modes(
        &self,
        delivery_id: &str,
        modes: (RuntimeMode, InteractionMode),
    ) -> Result<(), CoreError> {
        let (runtime_mode, interaction_mode) = match (
            encode_json(&modes.0, "runtime mode"),
            encode_json(&modes.1, "interaction mode"),
        ) {
            (Ok(runtime_mode), Ok(interaction_mode)) => (runtime_mode, interaction_mode),
            (Err(err), _) | (_, Err(err)) => return Err(err),
        };
        let mut tx = match self.db().writer().begin().await {
            Ok(tx) => tx,
            Err(err) => return Err(db_err("begin accept_scheduled_delivery_modes tx", err)),
        };
        if let Err(err) = sqlx::query(
            "UPDATE scheduled_messages SET destination_json = json_set(\
             destination_json, '$.runtimeMode', json(?), '$.interactionMode', json(?)) \
             WHERE latest_delivery_id = ?",
        )
        .bind(runtime_mode)
        .bind(interaction_mode)
        .bind(delivery_id)
        .execute(&mut *tx)
        .await
        {
            return Err(db_err("accept_scheduled_delivery_modes", err));
        }
        if let Err(err) =
            sqlx::query("UPDATE scheduled_message_deliveries SET cause = 'send_now' WHERE id = ?")
                .bind(delivery_id)
                .execute(&mut *tx)
                .await
        {
            return Err(db_err("mark a scheduled delivery as sent now", err));
        }
        match tx.commit().await {
            Ok(()) => Ok(()),
            Err(err) => Err(db_err("commit accept_scheduled_delivery_modes tx", err)),
        }
    }

    /// Fails with [`CoreError::ScheduledPermissionLoosened`] when a thread with these modes lets
    /// the agent do more than the user agreed to for the message this delivery sends, and with
    /// [`CoreError::ScheduledAccessRevoked`] when it would go out unasked although the client that
    /// approved it lost its access.
    pub async fn check_scheduled_delivery(
        &self,
        delivery_id: &str,
        current: (RuntimeMode, InteractionMode),
    ) -> Result<(), CoreError> {
        let (raw, revoked) = match sqlx::query_as::<_, (String, bool)>(
            "SELECT m.destination_json, d.cause = 'trigger' AND EXISTS (\
             SELECT 1 FROM auth_clients c \
             WHERE m.authorized_by = 'client:' || c.id AND c.revoked_at_ms IS NOT NULL) \
             FROM scheduled_messages m \
             JOIN scheduled_message_deliveries d ON d.id = m.latest_delivery_id WHERE d.id = ?",
        )
        .bind(delivery_id)
        .fetch_optional(self.db().reader())
        .await
        {
            Ok(Some(row)) => row,
            Ok(None) => return Ok(()),
            Err(err) => return Err(db_err("check_scheduled_delivery", err)),
        };
        if revoked {
            return Err(CoreError::ScheduledAccessRevoked);
        }
        match decode_json::<ScheduledMessageDestination>(&raw, "destination") {
            Ok(saved) if allows_more(saved.modes(), current) => {
                Err(CoreError::ScheduledPermissionLoosened)
            }
            Ok(_) => Ok(()),
            Err(err) => Err(err),
        }
    }

    /// Takes a scheduled message out of the queue because [`Self::check_scheduled_delivery`]
    /// refused it with `reason`. The next reconcile puts it up for review.
    pub async fn hold_queued_scheduled_message(
        &self,
        thread_id: &str,
        queued_message_id: &str,
        delivery_id: &str,
        reason: &CoreError,
    ) -> Result<(), CoreError> {
        let Some(code) = reason.scheduled_hold_code() else {
            return Err(CoreError::InvalidInput(format!(
                "a scheduled message is not held for: {reason}"
            )));
        };
        let mut tx = match self.db().writer().begin().await {
            Ok(tx) => tx,
            Err(err) => return Err(db_err("begin hold_queued_scheduled_message tx", err)),
        };
        match sqlx::query("DELETE FROM queued_messages WHERE id = ? AND thread_id = ?")
            .bind(queued_message_id)
            .bind(thread_id)
            .execute(&mut *tx)
            .await
        {
            Ok(result) if result.rows_affected() == 1 => {}
            // The user removed it first.
            Ok(_) => return Ok(()),
            Err(err) => return Err(db_err("hold_queued_scheduled_message", err)),
        }
        if let Err(err) = sqlx::query(
            "UPDATE scheduled_message_deliveries SET error_code = ?, error_message = ? \
             WHERE id = ?",
        )
        .bind(error_code_str(code))
        .bind(reason.to_string())
        .bind(delivery_id)
        .execute(&mut *tx)
        .await
        {
            return Err(db_err("record why a scheduled message was held", err));
        }
        if let Err(err) = tx.commit().await {
            return Err(db_err("commit hold_queued_scheduled_message tx", err));
        }
        match self.publish_queue(thread_id).await {
            Ok(_) => Ok(()),
            Err(err) => Err(err),
        }
    }

    /// Whether the client that last approved a message had its access revoked since.
    pub async fn scheduled_message_access_revoked(&self, id: &str) -> Result<bool, CoreError> {
        match sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (SELECT 1 FROM scheduled_messages m \
             JOIN auth_clients c ON m.authorized_by = 'client:' || c.id \
             WHERE m.id = ? AND c.revoked_at_ms IS NOT NULL)",
        )
        .bind(id)
        .fetch_one(self.db().reader())
        .await
        {
            Ok(revoked) => Ok(revoked),
            Err(err) => Err(db_err("scheduled_message_access_revoked", err)),
        }
    }

    /// Whether a thread ID is set aside for the new thread of a scheduled message. A reply's
    /// thread is an ordinary one.
    pub async fn is_reserved_thread_id(&self, thread_id: &str) -> Result<bool, CoreError> {
        match sqlx::query_scalar::<_, bool>(sqlx::AssertSqlSafe(format!(
            "SELECT EXISTS (SELECT 1 FROM scheduled_messages \
             WHERE thread_id = ? AND status IN ({OPEN_STATUSES}) \
             AND json_extract(destination_json, '$.type') = 'new_thread')"
        )))
        .bind(thread_id)
        .fetch_one(self.db().reader())
        .await
        {
            Ok(reserved) => Ok(reserved),
            Err(err) => Err(db_err("is_reserved_thread_id", err)),
        }
    }

    /// Whether any message's state depends on what happens to a thread, so the dispatcher only
    /// looks at thread events while one does.
    pub async fn has_scheduled_messages_in_flight(&self) -> Result<bool, CoreError> {
        match sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (SELECT 1 FROM scheduled_messages \
             WHERE status IN ('dispatching', 'queued', 'running') \
             OR (status = 'pending' AND trigger_type <> 'at'))",
        )
        .fetch_one(self.db().reader())
        .await
        {
            Ok(value) => Ok(value),
            Err(err) => Err(db_err("has_scheduled_messages_in_flight", err)),
        }
    }

    /// Applies what is known about the turns pending messages wait for: a finished turn makes its
    /// message due, one that ended any other way pauses it, and a revised usage reset moves it.
    pub async fn resolve_scheduled_message_sources(&self) -> Result<Vec<String>, CoreError> {
        let now_ms = now_epoch_ms();
        let mut changed = match sqlx::query_scalar::<_, String>(
            "UPDATE scheduled_messages SET \
             due_at_ms = CASE WHEN s.status = 'completed' THEN COALESCE(s.finished_at_ms, ?1) END, \
             status = CASE WHEN s.status = 'completed' THEN 'pending' ELSE 'needs_review' END, \
             error_code = CASE WHEN s.status = 'completed' THEN NULL \
             WHEN s.status IS NULL THEN 'source_unavailable' ELSE 'source_failed' END, \
             error_message = CASE WHEN s.status = 'completed' THEN NULL \
             WHEN s.status IS NULL THEN 'The turn it was waiting for no longer exists.' \
             ELSE 'The turn it was waiting for did not finish successfully.' END, \
             revision = revision + 1, updated_at_ms = ?1 \
             FROM (SELECT m.id AS message_id, t.status AS status, \
             t.finished_at_ms AS finished_at_ms FROM scheduled_messages m \
             LEFT JOIN turns t ON t.id = m.source_turn_id \
             WHERE m.status = 'pending' AND m.trigger_type = 'after_turn' \
             AND m.due_at_ms IS NULL AND t.status IS NOT 'running') s \
             WHERE scheduled_messages.id = s.message_id RETURNING id",
        )
        .bind(now_ms)
        .fetch_all(self.db().writer())
        .await
        {
            Ok(ids) => ids,
            Err(err) => return Err(db_err("resolve finished source turns", err)),
        };
        match sqlx::query_scalar::<_, String>(
            "UPDATE scheduled_messages SET due_at_ms = s.reset_at_ms + ?1, \
             revision = revision + 1, updated_at_ms = ?2 \
             FROM (SELECT t.id AS thread_id, t.usage_limit_turn_id AS turn_id, \
             t.usage_limit_reset_at_ms AS reset_at_ms FROM threads t \
             WHERE t.usage_limit_reset_at_ms IS NOT NULL) s \
             WHERE scheduled_messages.source_thread_id = s.thread_id \
             AND scheduled_messages.source_turn_id = s.turn_id \
             AND scheduled_messages.status = 'pending' \
             AND scheduled_messages.trigger_type = 'usage_reset' \
             AND scheduled_messages.postponements = 0 \
             AND scheduled_messages.due_at_ms IS NOT s.reset_at_ms + ?1 \
             RETURNING scheduled_messages.id",
        )
        .bind(USAGE_RESET_GRACE_MS)
        .bind(now_ms)
        .fetch_all(self.db().writer())
        .await
        {
            Ok(ids) => changed.extend(ids),
            Err(err) => return Err(db_err("follow revised usage resets", err)),
        }
        Ok(changed)
    }

    /// The latest reset still ahead among the threads this agent's usage limit stopped.
    pub async fn pending_usage_reset_at(
        &self,
        provider_agent_id: &str,
        now_ms: i64,
    ) -> Result<Option<i64>, CoreError> {
        match sqlx::query_scalar::<_, Option<i64>>(
            "SELECT MAX(usage_limit_reset_at_ms) FROM threads \
             WHERE provider_agent_id = ? AND usage_limit_turn_id IS NOT NULL \
             AND usage_limit_reset_at_ms > ?",
        )
        .bind(provider_agent_id)
        .bind(now_ms)
        .fetch_one(self.db().reader())
        .await
        {
            Ok(value) => Ok(value),
            Err(err) => Err(db_err("pending_usage_reset_at", err)),
        }
    }

    /// How often this message was already put off because the limit still applied.
    pub async fn scheduled_message_postponements(&self, id: &str) -> Result<i64, CoreError> {
        match sqlx::query_scalar::<_, i64>(
            "SELECT postponements FROM scheduled_messages WHERE id = ?",
        )
        .bind(id)
        .fetch_one(self.db().reader())
        .await
        {
            Ok(value) => Ok(value),
            Err(err) => Err(db_err("scheduled_message_postponements", err)),
        }
    }

    /// Brings every claimed message in line with the turn or queued message that carries it.
    /// Safe to run at any time; returns the IDs that changed.
    pub async fn reconcile_scheduled_deliveries(&self) -> Result<Vec<String>, CoreError> {
        let mut tx = match self.db().writer().begin().await {
            Ok(tx) => tx,
            Err(err) => return Err(db_err("begin reconcile_scheduled_deliveries tx", err)),
        };
        let changed = match reconcile_claimed(&mut tx, None, now_epoch_ms()).await {
            Ok(changed) => changed,
            Err(err) => return Err(err),
        };
        match tx.commit().await {
            Ok(()) => Ok(changed),
            Err(err) => Err(db_err("commit reconcile_scheduled_deliveries tx", err)),
        }
    }

    /// Removes a message from history. One that can still be sent has to be cancelled first.
    pub async fn delete_scheduled_message(&self, id: &str) -> Result<(), CoreError> {
        match sqlx::query(sqlx::AssertSqlSafe(format!(
            "DELETE FROM scheduled_messages WHERE id = ? AND status IN ({HISTORY_STATUSES})"
        )))
        .bind(id)
        .execute(self.db().writer())
        .await
        {
            Ok(result) if result.rows_affected() == 1 => return Ok(()),
            Ok(_) => {}
            Err(err) => return Err(db_err("delete_scheduled_message", err)),
        }
        match self.get_scheduled_message(id).await {
            Ok(message) => Err(CoreError::InvalidState(format!(
                "scheduled message '{id}' is {}, not history",
                status_str(message.status)
            ))),
            Err(err) => Err(err),
        }
    }

    /// Deletes history that has not changed since `cutoff_ms`. Unsent messages are kept.
    pub async fn prune_scheduled_message_history(&self, cutoff_ms: i64) -> Result<u64, CoreError> {
        match sqlx::query(sqlx::AssertSqlSafe(format!(
            "DELETE FROM scheduled_messages \
             WHERE status IN ({HISTORY_STATUSES}) AND updated_at_ms < ?"
        )))
        .bind(cutoff_ms)
        .execute(self.db().writer())
        .await
        {
            Ok(result) => Ok(result.rows_affected()),
            Err(err) => Err(db_err("prune_scheduled_message_history", err)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 9_000;

    fn delivery() -> ScheduledMessageDelivery {
        ScheduledMessageDelivery {
            id: "delivery".to_string(),
            attempt: 1,
            cause: ScheduledMessageDeliveryCause::Trigger,
            due_at_ms: Some(1_000),
            claimed_at_ms: 1_000,
            admitted_at_ms: None,
            started_at_ms: None,
            finished_at_ms: None,
            thread_id: None,
            turn_id: None,
            queued_message_id: None,
            error: None,
        }
    }

    #[test]
    fn only_a_looser_thread_needs_another_look() {
        use InteractionMode::{Default as Build, Plan};
        use RuntimeMode::{ApprovalRequired, Auto, FullAccess};
        assert!(!allows_more((Auto, Build), (Auto, Build)));
        assert!(allows_more((ApprovalRequired, Build), (FullAccess, Build)));
        assert!(!allows_more((FullAccess, Build), (ApprovalRequired, Build)));
        assert!(allows_more((FullAccess, Plan), (FullAccess, Build)));
        assert!(!allows_more((FullAccess, Build), (FullAccess, Plan)));
        // Stricter in one way does not make up for looser in the other.
        assert!(allows_more((Auto, Plan), (ApprovalRequired, Build)));
    }

    #[test]
    fn state_follows_the_turn_then_the_queue_and_says_nothing_about_an_unadmitted_claim() {
        use ScheduledMessageStatus as S;
        let deleted = Some(ScheduledMessageErrorCode::TargetDeleted);
        // (stored status, turn status, in queue, thread deleted) -> (status, error)
        let cases = [
            (S::Dispatching, None, false, false, None),
            (S::Dispatching, None, true, false, Some((S::Queued, None))),
            (
                S::Dispatching,
                Some("running"),
                false,
                false,
                Some((S::Running, None)),
            ),
            // A turn wins over the queue row it has not removed yet.
            (
                S::Queued,
                Some("running"),
                true,
                false,
                Some((S::Running, None)),
            ),
            (
                S::Queued,
                None,
                false,
                false,
                Some((S::RemovedFromQueue, None)),
            ),
            (
                S::Running,
                Some("completed"),
                false,
                false,
                Some((S::Completed, None)),
            ),
            (
                S::Running,
                Some("failed"),
                false,
                false,
                Some((S::AgentFailed, None)),
            ),
            (
                S::Running,
                Some("interrupted"),
                false,
                false,
                Some((S::Interrupted, None)),
            ),
            (
                S::Running,
                Some("superseded"),
                false,
                false,
                Some((S::Interrupted, None)),
            ),
            (S::Running, None, false, false, Some((S::Interrupted, None))),
            (
                S::Dispatching,
                None,
                false,
                true,
                Some((S::Cancelled, deleted)),
            ),
            (
                S::Dispatching,
                None,
                true,
                true,
                Some((S::RemovedFromQueue, deleted)),
            ),
            (
                S::Queued,
                None,
                true,
                true,
                Some((S::RemovedFromQueue, deleted)),
            ),
            (
                S::Dispatching,
                Some("running"),
                false,
                true,
                Some((S::Interrupted, deleted)),
            ),
            (
                S::Running,
                Some("completed"),
                false,
                true,
                Some((S::Completed, None)),
            ),
        ];
        for (status, turn_status, in_queue, thread_deleted, expected) in cases {
            let turn = turn_status.map(|status| TurnFact {
                id: "turn".to_string(),
                status: status.to_string(),
                started_at_ms: 2_000,
                finished_at_ms: (status != "running").then_some(3_000),
            });
            let queued = in_queue.then(|| QueueFact {
                id: "queued".to_string(),
                created_at_ms: 1_500,
            });
            let derived = derive_admitted_state(
                status,
                &delivery(),
                "thread",
                turn.as_ref(),
                queued.as_ref(),
                thread_deleted,
                NOW,
            );
            let got = derived
                .as_ref()
                .map(|(status, error, _)| (*status, error.as_ref().map(|error| error.code)));
            assert_eq!(
                got, expected,
                "{status:?} turn={turn_status:?} queue={in_queue} deleted={thread_deleted}"
            );
            // Running it again on its own result changes nothing.
            if let Some((next_status, error, next)) = derived
                && !thread_deleted
                && (turn.is_some() || queued.is_some())
            {
                assert_eq!(
                    derive_admitted_state(
                        next_status,
                        &next,
                        "thread",
                        turn.as_ref(),
                        queued.as_ref(),
                        false,
                        NOW + 1_000,
                    ),
                    Some((next_status, error, next))
                );
            }
        }
    }
}
