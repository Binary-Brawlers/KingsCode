//! The `scheduledMessages.*` RPC handlers.
//!
//! Inputs are validated here, never trusted from the client. Every mutation publishes a
//! `ScheduledMessagesChanged` hub event only after its store transaction committed.

use std::sync::Arc;

use kingscode_core::CoreError;
use kingscode_protocol::{
    RpcError, ScheduledMessage, ScheduledMessageCancelInput, ScheduledMessageCreateInput,
    ScheduledMessageDeleteInput, ScheduledMessageDeleteResult, ScheduledMessageDestination,
    ScheduledMessageDestinationInput, ScheduledMessageErrorCode, ScheduledMessageGetInput,
    ScheduledMessageGetResult, ScheduledMessageListInput, ScheduledMessageListResult,
    ScheduledMessageMutationResult, ScheduledMessageSendNowInput, ScheduledMessageSubmission,
    ScheduledMessageSubscribeResult, ScheduledMessageSummary, ScheduledMessageTrigger,
    ScheduledMessageUpdateInput, TurnStatus,
};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;
use tokio::sync::mpsc;

use crate::DaemonState;
use crate::automation_hub::HubEvent;
use crate::scheduled_messages::{admit, publish_changed};
use crate::ws::WsOutbound;

pub const TOPIC_SCHEDULED_MESSAGES: &str = "scheduledMessages";

/// How far in the past a scheduled time is still accepted for clock skew.
const PAST_TOLERANCE_MS: i64 = 5_000;
/// The furthest ahead a scheduled message may be set.
const MAX_AHEAD_MS: i64 = 365 * 24 * 60 * 60 * 1_000;
const MAX_CLIENT_REQUEST_ID_CHARS: usize = 256;
const MAX_SUBMISSION_TEXT_CHARS: usize = 100_000;

fn parse<T: DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(|err| RpcError {
        code: "invalid_params".to_string(),
        message: format!("Invalid RPC params: {err}"),
    })
}

fn serialize<T: Serialize>(value: T) -> Result<Value, RpcError> {
    serde_json::to_value(value).map_err(|err| RpcError {
        code: "internal_error".to_string(),
        message: format!("Failed to serialize RPC result: {err}"),
    })
}

fn invalid_params(message: impl Into<String>) -> RpcError {
    RpcError {
        code: "invalid_params".to_string(),
        message: message.into(),
    }
}

fn internal(message: impl Into<String>) -> RpcError {
    RpcError {
        code: "internal_error".to_string(),
        message: message.into(),
    }
}

fn map_store_error(err: CoreError) -> RpcError {
    let code = match err {
        CoreError::NotFound(_) => "not_found",
        CoreError::InvalidInput(_)
        | CoreError::InvalidState(_)
        | CoreError::ScheduledPermissionLoosened
        | CoreError::ScheduledAccessRevoked => "invalid_params",
        CoreError::RequestIdReused(_) => "request_id_reused",
        CoreError::RevisionConflict(_) => "revision_conflict",
        CoreError::AlreadyClaimed(_) | CoreError::ScheduledDeliveryAlreadyStarted(_) => {
            "already_claimed"
        }
        CoreError::Database(_) | CoreError::Io(_) | CoreError::Serialization(_) => "internal_error",
    };
    RpcError {
        code: code.to_string(),
        message: err.to_string(),
    }
}

fn creator_id(auth: &crate::auth::AuthContext) -> String {
    match &auth.principal {
        crate::auth::Principal::Owner => "owner".to_string(),
        crate::auth::Principal::Client { client_id, .. } => format!("client:{client_id}"),
    }
}

fn unsupported_payload(message: impl Into<String>) -> RpcError {
    RpcError {
        code: "unsupported_payload".to_string(),
        message: message.into(),
    }
}

/// Checks a submission to be sent to `thread_id` (`None` for a new thread).
async fn validate_submission(
    state: &Arc<DaemonState>,
    submission: &ScheduledMessageSubmission,
    thread_id: Option<&str>,
) -> Result<(), RpcError> {
    let plain = submission.attachments.is_empty()
        && submission.provider_text.is_none()
        && submission.context_json.is_none();
    match submission.version {
        1 if plain => {}
        1 => {
            return Err(unsupported_payload(
                "Attachments, provider text and structured context require payload version 2.",
            ));
        }
        2 => {}
        other => {
            return Err(unsupported_payload(format!(
                "Unsupported scheduled message payload version {other}"
            )));
        }
    }
    if submission.text.trim().is_empty() && plain {
        return Err(invalid_params("A scheduled message needs prompt text."));
    }
    for text in [Some(&submission.text), submission.provider_text.as_ref()]
        .into_iter()
        .flatten()
    {
        if text.chars().count() > MAX_SUBMISSION_TEXT_CHARS {
            return Err(invalid_params(format!(
                "A scheduled message is at most {MAX_SUBMISSION_TEXT_CHARS} characters."
            )));
        }
    }
    for attachment in &submission.attachments {
        match state.store.get_blob(&attachment.id).await {
            Ok(blob) if blob.thread_id.is_none() || blob.thread_id.as_deref() == thread_id => {}
            Ok(_) => {
                return Err(invalid_params(format!(
                    "The attachment '{}' belongs to another thread. Add it again.",
                    attachment.name
                )));
            }
            Err(CoreError::NotFound(_)) => {
                return Err(invalid_params(format!(
                    "The attachment '{}' is no longer available. Add it again.",
                    attachment.name
                )));
            }
            Err(err) => return Err(map_store_error(err)),
        }
    }
    let agent_id = submission.provider_agent_id.as_str();
    let settings = match state.store.get_settings().await {
        Ok(settings) => settings,
        Err(err) => return Err(map_store_error(err)),
    };
    if !settings.acp_agents.iter().any(|agent| agent.id == agent_id) {
        return Err(invalid_params(format!(
            "Unknown agent '{agent_id}' for a scheduled message."
        )));
    }
    Ok(())
}

fn validate_time(at_ms: i64) -> Result<(), RpcError> {
    let now_ms = crate::now_ms();
    if at_ms < now_ms.saturating_sub(PAST_TOLERANCE_MS) {
        return Err(invalid_params(
            "A scheduled message time must be in the future.",
        ));
    }
    if at_ms > now_ms.saturating_add(MAX_AHEAD_MS) {
        return Err(invalid_params(
            "A scheduled message time can be at most one year ahead.",
        ));
    }
    Ok(())
}

/// Checks a trigger for a message to `thread_id` (`None` for a new thread).
async fn validate_trigger(
    state: &Arc<DaemonState>,
    trigger: &ScheduledMessageTrigger,
    thread_id: Option<&str>,
) -> Result<(), RpcError> {
    match trigger {
        ScheduledMessageTrigger::At {
            send_at_ms,
            time_zone,
        } => {
            if time_zone.trim().is_empty() || jiff::tz::TimeZone::get(time_zone).is_err() {
                return Err(invalid_params(
                    "The scheduled message's time zone must be a valid IANA zone.",
                ));
            }
            validate_time(*send_at_ms)
        }
        ScheduledMessageTrigger::UsageReset {
            source_thread_id,
            source_turn_id,
            expected_at_ms,
            ..
        } => {
            match (source_thread_id, source_turn_id) {
                (None, None) => {}
                (Some(source_thread_id), Some(source_turn_id)) => {
                    let source = match state.store.get_thread(source_thread_id).await {
                        Ok(thread) => thread,
                        Err(err) => return Err(map_store_error(err)),
                    };
                    if source
                        .usage_limit
                        .is_none_or(|limit| &limit.turn_id != source_turn_id)
                    {
                        return Err(invalid_params(
                            "That thread is no longer stopped by the usage limit.",
                        ));
                    }
                }
                _ => {
                    return Err(invalid_params(
                        "A usage reset names both the limited thread and its turn, or neither.",
                    ));
                }
            }
            validate_time(*expected_at_ms)
        }
        ScheduledMessageTrigger::AfterTurn {
            source_thread_id,
            source_turn_id,
        } => {
            if thread_id == Some(source_thread_id) {
                return Err(invalid_params(
                    "A message to the same thread is queued, not scheduled after its own turn.",
                ));
            }
            let turn = match state.store.get_turn(source_turn_id).await {
                Ok(Some(turn)) if &turn.thread_id == source_thread_id => turn,
                Ok(_) => {
                    return Err(RpcError {
                        code: "not_found".to_string(),
                        message: "The turn to wait for no longer exists.".to_string(),
                    });
                }
                Err(err) => return Err(map_store_error(err)),
            };
            match turn.status {
                TurnStatus::Running | TurnStatus::Completed => Ok(()),
                _ => Err(invalid_params(
                    "The turn to wait for did not finish successfully.",
                )),
            }
        }
    }
}

/// The stored form of a requested destination, with a thread ID reserved for a new thread.
fn stored_destination(
    destination: ScheduledMessageDestinationInput,
) -> Result<ScheduledMessageDestination, RpcError> {
    match destination {
        ScheduledMessageDestinationInput::Thread {
            thread_id,
            runtime_mode,
            interaction_mode,
        } => Ok(ScheduledMessageDestination::Thread {
            thread_id,
            runtime_mode,
            interaction_mode,
        }),
        ScheduledMessageDestinationInput::NewThread {
            thread_id: Some(_), ..
        } => Err(invalid_params(
            "A new-thread destination must not include a threadId.",
        )),
        ScheduledMessageDestinationInput::NewThread {
            thread_id: None,
            title,
            runtime_mode,
            interaction_mode,
            workspace_mode,
            branch,
            base_ref,
            worktree_path,
            start_from_origin,
            worktree_submodules,
        } => Ok(ScheduledMessageDestination::NewThread {
            thread_id: uuid::Uuid::new_v4().to_string(),
            title,
            runtime_mode,
            interaction_mode,
            workspace_mode,
            branch,
            base_ref,
            worktree_path,
            start_from_origin,
            worktree_submodules,
        }),
    }
}

/// The existing thread a message replies to.
fn reply_thread_id(destination: &ScheduledMessageDestination) -> Option<&str> {
    match destination {
        ScheduledMessageDestination::Thread { thread_id, .. } => Some(thread_id),
        ScheduledMessageDestination::NewThread { .. } => None,
    }
}

async fn validate_reply(
    state: &Arc<DaemonState>,
    project_id: &str,
    thread_id: &str,
) -> Result<(), RpcError> {
    let thread = match state.store.get_thread(thread_id).await {
        Ok(thread) => thread,
        Err(err) => return Err(map_store_error(err)),
    };
    if thread.project_id != project_id {
        return Err(invalid_params(
            "The reply thread belongs to another project.",
        ));
    }
    if thread.archived {
        return Err(invalid_params(
            "Cannot schedule a reply to an archived thread.",
        ));
    }
    Ok(())
}

/// Rescheduling a message held back because its thread's permissions grew accepts them: this is
/// its destination with the thread's modes as they are now.
async fn accepted_destination(
    state: &Arc<DaemonState>,
    message: &ScheduledMessage,
) -> Option<ScheduledMessageDestination> {
    let held_back = message
        .error
        .as_ref()
        .is_some_and(|error| error.code == ScheduledMessageErrorCode::PermissionChanged);
    if !held_back {
        return None;
    }
    let thread = match state
        .store
        .get_thread(message.destination.target_thread_id())
        .await
    {
        Ok(thread) => thread,
        Err(_) => return None,
    };
    let mut accepted = message.destination.clone();
    match &mut accepted {
        ScheduledMessageDestination::Thread {
            runtime_mode,
            interaction_mode,
            ..
        }
        | ScheduledMessageDestination::NewThread {
            runtime_mode,
            interaction_mode,
            ..
        } => {
            *runtime_mode = thread.runtime_mode;
            *interaction_mode = thread.interaction_mode;
        }
    }
    Some(accepted)
}

/// Claims a message the user wants sent now. If its thread exists, they see its modes, so those
/// are what the message may run with.
async fn claim_now(
    state: &Arc<DaemonState>,
    input: &ScheduledMessageSendNowInput,
) -> Result<ScheduledMessage, CoreError> {
    let store = &state.store;
    let message = match store
        .claim_scheduled_message_now(&input.id, input.expected_revision)
        .await
    {
        Ok(message) => message,
        Err(err) => return Err(err),
    };
    let Some(delivery) = message.delivery.as_ref() else {
        return Ok(message);
    };
    let thread = match store
        .get_thread(message.destination.target_thread_id())
        .await
    {
        Ok(thread) => thread,
        Err(CoreError::NotFound(_)) => return Ok(message),
        Err(err) => return Err(err),
    };
    match store
        .accept_scheduled_delivery_modes(
            &delivery.id,
            (thread.runtime_mode, thread.interaction_mode),
        )
        .await
    {
        Ok(()) => store.get_scheduled_message(&message.id).await,
        Err(err) => Err(err),
    }
}

async fn open_snapshot(
    state: &Arc<DaemonState>,
) -> Result<ScheduledMessageSubscribeResult, RpcError> {
    let messages = match state.store.list_open_scheduled_messages().await {
        Ok(messages) => messages,
        Err(err) => return Err(map_store_error(err)),
    };
    Ok(ScheduledMessageSubscribeResult {
        messages: messages.iter().map(ScheduledMessage::summary).collect(),
    })
}

fn summaries(messages: &[ScheduledMessage]) -> Vec<ScheduledMessageSummary> {
    messages.iter().map(ScheduledMessage::summary).collect()
}

/// Whether `method` is one of this module's.
pub fn handles(method: &str) -> bool {
    method.starts_with("scheduledMessages.")
}

pub(crate) async fn dispatch(
    state: &Arc<DaemonState>,
    auth: &crate::auth::AuthContext,
    method: &str,
    params: Value,
    reply_tx: &mpsc::WeakSender<WsOutbound>,
    req_seq: u64,
    subs: &crate::ws::ConnectionSubscriptions,
) -> Result<Value, RpcError> {
    match method {
        "scheduledMessages.create" => {
            let input: ScheduledMessageCreateInput = match parse(params) {
                Ok(input) => input,
                Err(err) => return Err(err),
            };
            if input.client_request_id.trim().is_empty()
                || input.client_request_id.chars().count() > MAX_CLIENT_REQUEST_ID_CHARS
            {
                return Err(invalid_params(
                    "clientRequestId must be a non-empty ID of at most 256 characters.",
                ));
            }
            let creator = creator_id(auth);
            let destination = match stored_destination(input.destination) {
                Ok(destination) => destination,
                Err(err) => return Err(err),
            };
            // Before validating: a client that lost the first reply asks again, maybe after
            // the time has passed.
            match state
                .store
                .find_scheduled_message_request(
                    &creator,
                    &input.client_request_id,
                    &input.project_id,
                    &destination,
                    &input.trigger,
                    &input.submission,
                )
                .await
            {
                Ok(Some(message)) => {
                    return serialize(ScheduledMessageMutationResult { message });
                }
                Ok(None) => {}
                Err(err) => return Err(map_store_error(err)),
            }
            if let Err(err) = state.store.get_project(&input.project_id).await {
                return Err(map_store_error(err));
            }
            let thread_id = reply_thread_id(&destination);
            if let Some(thread_id) = thread_id
                && let Err(err) = validate_reply(state, &input.project_id, thread_id).await
            {
                return Err(err);
            }
            if let Err(err) = validate_submission(state, &input.submission, thread_id).await {
                return Err(err);
            }
            if let Err(err) = validate_trigger(state, &input.trigger, thread_id).await {
                return Err(err);
            }
            let message = match state
                .store
                .create_scheduled_message(
                    &creator,
                    &input.client_request_id,
                    &input.project_id,
                    &destination,
                    &input.trigger,
                    &input.submission,
                )
                .await
            {
                Ok(message) => message,
                Err(err) => return Err(map_store_error(err)),
            };
            publish_changed(state);
            serialize(ScheduledMessageMutationResult { message })
        }
        "scheduledMessages.get" => {
            let input: ScheduledMessageGetInput = match parse(params) {
                Ok(input) => input,
                Err(err) => return Err(err),
            };
            let message = match state.store.get_scheduled_message(&input.id).await {
                Ok(message) => message,
                Err(err) => return Err(map_store_error(err)),
            };
            serialize(ScheduledMessageGetResult { message })
        }
        "scheduledMessages.list" => {
            let input: ScheduledMessageListInput = match parse(params) {
                Ok(input) => input,
                Err(err) => return Err(err),
            };
            let (messages, next_cursor) = match state
                .store
                .list_scheduled_messages(
                    input.project_id.as_deref(),
                    input.thread_id.as_deref(),
                    input.view,
                    input.limit,
                    input.cursor.as_deref(),
                )
                .await
            {
                Ok(page) => page,
                Err(err) => return Err(map_store_error(err)),
            };
            serialize(ScheduledMessageListResult {
                messages: summaries(&messages),
                next_cursor,
            })
        }
        "scheduledMessages.subscribe" => {
            if !params.is_null() && !params.as_object().is_some_and(|object| object.is_empty()) {
                return Err(invalid_params(
                    "scheduledMessages.subscribe takes no parameters.",
                ));
            }
            // Before the snapshot, so a change in between is still pushed.
            let changes = state.automation_hub.subscribe();
            let snapshot = match open_snapshot(state).await {
                Ok(snapshot) => snapshot,
                Err(err) => return Err(err),
            };
            crate::automation_rpc::spawn_topic_forwarder(
                state,
                reply_tx,
                subs,
                req_seq,
                changes,
                TOPIC_SCHEDULED_MESSAGES,
                |event| matches!(event, HubEvent::ScheduledMessagesChanged),
                |state| async move {
                    match open_snapshot(&state).await {
                        Ok(snapshot) => serde_json::to_value(snapshot).ok(),
                        Err(_) => None,
                    }
                },
            );
            serialize(snapshot)
        }
        "scheduledMessages.update" => {
            let input: ScheduledMessageUpdateInput = match parse(params) {
                Ok(input) => input,
                Err(err) => return Err(err),
            };
            let current = match state.store.get_scheduled_message(&input.id).await {
                Ok(message) => message,
                Err(err) => return Err(map_store_error(err)),
            };
            let thread_id = reply_thread_id(&current.destination);
            if let Some(trigger) = input.trigger.as_ref()
                && let Err(err) = validate_trigger(state, trigger, thread_id).await
            {
                return Err(err);
            }
            if let Some(submission) = input.submission.as_ref()
                && let Err(err) = validate_submission(state, submission, thread_id).await
            {
                return Err(err);
            }
            let destination = match input.trigger {
                Some(_) => accepted_destination(state, &current).await,
                None => None,
            };
            let message = match state
                .store
                .update_scheduled_message(
                    &creator_id(auth),
                    &input.id,
                    input.expected_revision,
                    destination.as_ref(),
                    input.trigger.as_ref(),
                    input.submission.as_ref(),
                )
                .await
            {
                Ok(message) => message,
                Err(err) => return Err(map_store_error(err)),
            };
            publish_changed(state);
            serialize(ScheduledMessageMutationResult { message })
        }
        "scheduledMessages.cancel" => {
            let input: ScheduledMessageCancelInput = match parse(params) {
                Ok(input) => input,
                Err(err) => return Err(err),
            };
            let message = match state
                .store
                .cancel_scheduled_message(&input.id, input.expected_revision)
                .await
            {
                Ok(message) => message,
                Err(err) => return Err(map_store_error(err)),
            };
            publish_changed(state);
            serialize(ScheduledMessageMutationResult { message })
        }
        "scheduledMessages.sendNow" => {
            let input: ScheduledMessageSendNowInput = match parse(params) {
                Ok(input) => input,
                Err(err) => return Err(err),
            };
            let message = match claim_now(state, &input).await {
                Ok(message) => message,
                Err(err) => return Err(map_store_error(err)),
            };
            // Starting an agent can take a while; the stream reports how it went.
            admit(state, message.clone());
            publish_changed(state);
            serialize(ScheduledMessageMutationResult { message })
        }
        "scheduledMessages.delete" => {
            let input: ScheduledMessageDeleteInput = match parse(params) {
                Ok(input) => input,
                Err(err) => return Err(err),
            };
            match state.store.delete_scheduled_message(&input.id).await {
                Ok(()) => {}
                Err(err) => return Err(map_store_error(err)),
            }
            publish_changed(state);
            serialize(ScheduledMessageDeleteResult { id: input.id })
        }
        other => Err(internal(format!(
            "no scheduled message handler for {other}"
        ))),
    }
}
