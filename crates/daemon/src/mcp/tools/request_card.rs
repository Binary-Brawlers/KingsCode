//! Cards a tool call shows in its thread and waits on: secret requests, and computer use and
//! KingsCode Cloud approvals. All are ordinary user-input requests, so every client can show them.

use std::sync::Arc;

use kingscode_protocol::{
    DurableEvent, Thread, ThreadStatus, TurnStatus, UserInputAction, UserInputStatus,
};
use serde_json::Value;
use tracing::warn;

use crate::DaemonState;

/// An open card. It ends in the log and SQLite exactly once, even when the tool call is dropped
/// (the agent hung up) before the user answered.
pub(super) struct RequestCard {
    state: Arc<DaemonState>,
    thread_id: String,
    turn_id: Option<String>,
    request_id: String,
    finished: bool,
}

impl RequestCard {
    /// Shows a card in `thread`. `register` gets the card's ID before any client can answer it.
    ///
    /// # Errors
    /// When the card could not be stored or announced. The message is for the agent to read.
    pub async fn show(
        state: &Arc<DaemonState>,
        thread: &Thread,
        message: &str,
        schema: Value,
        register: impl FnOnce(&str),
    ) -> Result<Self, String> {
        let turn_id = thread.latest_turn_id.clone();
        let pending = match state
            .store
            .insert_pending_user_input(&thread.id, turn_id.as_deref(), message, schema)
            .await
        {
            Ok(pending) => pending,
            Err(err) => {
                warn!(error = %err, "failed to store a request card");
                return Err("KingsCode could not record the request".to_string());
            }
        };
        // From here dropping the card closes it. It must exist before the next await: an agent
        // that hangs up there would otherwise leave the card pending for good.
        let card = RequestCard {
            state: Arc::clone(state),
            thread_id: thread.id.clone(),
            turn_id: turn_id.clone(),
            request_id: pending.id.clone(),
            finished: false,
        };
        register(&pending.id);
        mark_waiting_for_user(state, &thread.id).await;
        if let Err(err) = state
            .store
            .append_durable_event(
                &thread.id,
                turn_id.as_deref(),
                DurableEvent::UserInputRequested {
                    thread_id: thread.id.clone(),
                    turn_id: turn_id.clone(),
                    request_id: pending.id,
                    message: pending.message,
                    requested_schema: pending.requested_schema,
                },
            )
            .await
        {
            warn!(error = %err, "failed to announce a request card");
            card.finish(UserInputStatus::Cancelled, None).await;
            return Err("KingsCode could not show the request".to_string());
        }
        Ok(card)
    }

    pub fn request_id(&self) -> &str {
        &self.request_id
    }

    /// Records how the card ended. `content` is the answer as it may appear in the event log;
    /// a secret must never be in it.
    pub async fn finish(mut self, status: UserInputStatus, content: Option<Value>) {
        self.finished = true;
        resolve_request(
            &self.state,
            &self.thread_id,
            self.turn_id.as_deref(),
            &self.request_id,
            status,
            content,
        )
        .await;
    }
}

impl Drop for RequestCard {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let state = Arc::clone(&self.state);
        let thread_id = self.thread_id.clone();
        let turn_id = self.turn_id.clone();
        let request_id = self.request_id.clone();
        runtime.spawn(async move {
            resolve_request(
                &state,
                &thread_id,
                turn_id.as_deref(),
                &request_id,
                UserInputStatus::Cancelled,
                None,
            )
            .await;
        });
    }
}

async fn resolve_request(
    state: &Arc<DaemonState>,
    thread_id: &str,
    turn_id: Option<&str>,
    request_id: &str,
    status: UserInputStatus,
    content: Option<Value>,
) {
    state.mcp.secrets.forget(request_id);
    state.computer_use.forget_request(request_id);
    state.cloud.forget_request(request_id);
    let action = match status {
        UserInputStatus::Answered => Some(UserInputAction::Accept),
        UserInputStatus::Declined => Some(UserInputAction::Decline),
        _ => None,
    };
    let stored = match action {
        Some(action) => state
            .store
            .resolve_pending_user_input(thread_id, request_id, action, content.clone())
            .await
            .map(|_| ()),
        None => state
            .store
            .cancel_pending_user_input(request_id)
            .await
            .map(|_| ()),
    };
    if let Err(err) = stored {
        warn!(error = %err, "failed to close a request card");
    }
    if let Err(err) = state
        .store
        .append_durable_event(
            thread_id,
            turn_id,
            DurableEvent::UserInputResolved {
                thread_id: thread_id.to_string(),
                turn_id: turn_id.map(str::to_string),
                request_id: request_id.to_string(),
                status,
                content,
            },
        )
        .await
    {
        warn!(error = %err, "failed to record how a request card ended");
    }
    resume_running_status(state, thread_id).await;
}

/// Shows the thread as waiting on the user while its card is open, like an agent's own question.
async fn mark_waiting_for_user(state: &Arc<DaemonState>, thread_id: &str) {
    let is_running = matches!(
        state.store.get_thread(thread_id).await,
        Ok(thread) if thread.status == ThreadStatus::Running
    );
    if is_running
        && let Err(err) = state
            .store
            .update_thread_status(thread_id, ThreadStatus::WaitingApproval, None)
            .await
    {
        warn!(error = %err, "failed to mark thread as waiting for the user");
    }
}

/// Puts the thread back to running once no request is left open and its turn still runs.
async fn resume_running_status(state: &Arc<DaemonState>, thread_id: &str) {
    let should_resume = matches!(
        state.store.get_thread(thread_id).await,
        Ok(thread) if thread.status == ThreadStatus::WaitingApproval
            && thread.pending_request_kind.is_none()
            && thread.latest_turn_status == Some(TurnStatus::Running)
    );
    if should_resume
        && let Err(err) = state
            .store
            .update_thread_status(thread_id, ThreadStatus::Running, None)
            .await
    {
        warn!(error = %err, "failed to mark thread as running again");
    }
}
