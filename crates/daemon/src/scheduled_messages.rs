//! Sends scheduled messages ("Send Later") when they are due.
//!
//! A due message is claimed first, which stores a delivery ID. Storing the turn or queued message
//! that carries the prompt marks that delivery as sent in the same transaction, so a claim without
//! the mark was provably never sent and can be sent after a crash, and one with it never is again.
//! Everything else about a sent message is derived from that turn or queued message by
//! `CoreStore::reconcile_scheduled_deliveries`.

use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use kingscode_agents::AgentError;
use kingscode_core::queue::NewQueuedMessage;
use kingscode_core::scheduled_messages::{USAGE_RESET_GRACE_MS, UnadmittedOutcome, allows_more};
use kingscode_core::{CoreError, GlobalBroadcastItem, NewNotification};
use kingscode_protocol::{
    DurableEvent, NotificationAction, NotificationLevel, NotificationSourceKind, ScheduledMessage,
    ScheduledMessageDelivery, ScheduledMessageDeliveryCause, ScheduledMessageDestination,
    ScheduledMessageError, ScheduledMessageErrorCode, ScheduledMessageStatus,
    ScheduledMessageTrigger, Thread, ThreadCreateParams, ThreadStatus, WorkspaceMode,
};
use parking_lot::Mutex;
use tokio::sync::broadcast::error::RecvError;
use tracing::{info, warn};

use crate::DaemonState;
use crate::automation_hub::HubEvent;
use crate::background::UiSettingsView;
use crate::scheduler::DEFAULT_MISSED_RUN_GRACE_MS;

/// The UI setting that holds back every scheduled message until it is turned off again.
const PAUSED_SETTING: &str = "scheduledMessagesPaused";
/// How often a message waiting for a usage reset may find the limit still in place.
const MAX_POSTPONEMENTS: i64 = 3;
/// A thread that turned busy between the look and the send is tried again this often, this soon.
const BUSY_RETRIES: u32 = 5;
const BUSY_RETRY_DELAY: Duration = Duration::from_millis(200);
/// Thread updates come in bursts; look once per burst.
const EVENT_DEBOUNCE: Duration = Duration::from_millis(250);

/// Waits and caps for the dispatcher; `Default` is what the daemon runs with.
#[derive(Debug, Clone, Copy)]
pub struct DispatchTiming {
    /// How late a message may still be sent without asking; later than this it is missed.
    pub missed_grace_ms: i64,
    /// The most the loop sleeps between looks.
    pub poll_interval_ms: i64,
    /// After launch, messages wait this long so clients and agents come up first.
    pub startup_delay_ms: i64,
}

impl Default for DispatchTiming {
    fn default() -> Self {
        Self {
            missed_grace_ms: DEFAULT_MISSED_RUN_GRACE_MS,
            poll_interval_ms: 30_000,
            startup_delay_ms: 5_000,
        }
    }
}

/// Claimed messages being sent right now, by destination thread. One worker per thread sends
/// them one after the other, so messages for a thread arrive in the order they were due.
#[derive(Default)]
pub struct DeliveryLanes {
    lanes: Mutex<HashMap<String, VecDeque<ScheduledMessage>>>,
}

fn delivery_id(message: &ScheduledMessage) -> Option<&str> {
    message
        .delivery
        .as_ref()
        .map(|delivery| delivery.id.as_str())
}

/// Hands a claimed message to its thread's worker. Does nothing when that delivery is already
/// there.
pub(crate) fn admit(state: &Arc<DaemonState>, message: ScheduledMessage) {
    let thread_id = message.destination.target_thread_id().to_string();
    {
        let mut lanes = state.scheduled_deliveries.lanes.lock();
        if let Some(lane) = lanes.get_mut(&thread_id) {
            if !lane
                .iter()
                .any(|waiting| delivery_id(waiting) == delivery_id(&message))
            {
                lane.push_back(message);
            }
            return;
        }
        lanes.insert(thread_id.clone(), VecDeque::from([message]));
    }
    let state = Arc::clone(state);
    tokio::spawn(async move {
        loop {
            let next = {
                let mut lanes = state.scheduled_deliveries.lanes.lock();
                let front = lanes.get(&thread_id).and_then(|lane| lane.front()).cloned();
                if front.is_none() {
                    lanes.remove(&thread_id);
                }
                front
            };
            let Some(message) = next else {
                return;
            };
            let sent = deliver(&state, &message).await;
            let mut lanes = state.scheduled_deliveries.lanes.lock();
            if let Some(lane) = lanes.get_mut(&thread_id) {
                lane.pop_front();
                // The thread cannot take a message yet. The ones behind must not overtake it:
                // the next look picks all of them up again, in order.
                if !sent {
                    lane.clear();
                }
            }
        }
    });
}

/// When a claimed message was meant to go out, which is what its grace counts from.
fn wanted_at_ms(delivery: &ScheduledMessageDelivery) -> i64 {
    match (delivery.cause, delivery.due_at_ms) {
        (ScheduledMessageDeliveryCause::Trigger, Some(due_at_ms)) => due_at_ms,
        _ => delivery.claimed_at_ms,
    }
}

/// Why a claimed message was not sent.
enum Unsent {
    /// Nothing is wrong with it; try again soon.
    NotYet,
    Settled(UnadmittedOutcome),
}

fn review(code: ScheduledMessageErrorCode, message: impl Into<String>) -> Unsent {
    Unsent::Settled(UnadmittedOutcome::NeedsReview(ScheduledMessageError {
        code,
        message: message.into(),
    }))
}

/// Sends one claimed message and records the result. `false` when it has to be tried again.
async fn deliver(state: &Arc<DaemonState>, message: &ScheduledMessage) -> bool {
    let Some(delivery_id) = delivery_id(message) else {
        return true;
    };
    let outcome = send(state, message, delivery_id).await;
    let done = !matches!(outcome, Err(Unsent::NotYet));
    if let Err(Unsent::Settled(outcome)) = outcome {
        // Refused when the turn was stored after all, which reconcile below then finds.
        match state
            .store
            .settle_unadmitted_delivery(delivery_id, &outcome)
            .await
        {
            Ok(true) => notify_attention(state, &message.id).await,
            Ok(false) => {}
            Err(err) => {
                warn!(message_id = %message.id, error = %err, "could not record why a scheduled message was not sent");
            }
        }
    }
    if let Err(err) = reconcile(state).await {
        warn!(error = %err, "could not reconcile scheduled messages");
    }
    publish_changed(state);
    done
}

/// Brings sent messages in line with their turns, and tells the user about any the queue held
/// back. `true` when something changed.
async fn reconcile(state: &Arc<DaemonState>) -> Result<bool, CoreError> {
    let changed = match state.store.reconcile_scheduled_deliveries().await {
        Ok(changed) => changed,
        Err(err) => return Err(err),
    };
    notify_changed(state, &changed).await;
    Ok(!changed.is_empty())
}

/// Whether a message nobody asked to send now may still go out: not paused, and not too late.
async fn check_timing(state: &Arc<DaemonState>, message: &ScheduledMessage) -> Result<(), Unsent> {
    if message.delivery.as_ref().is_some_and(|delivery| {
        crate::now_ms().saturating_sub(wanted_at_ms(delivery)) > DEFAULT_MISSED_RUN_GRACE_MS
    }) {
        return Err(Unsent::Settled(UnadmittedOutcome::Missed));
    }
    if UiSettingsView::load(&state.store)
        .await
        .bool(PAUSED_SETTING, false)
    {
        return Err(Unsent::NotYet);
    }
    Ok(())
}

async fn send(
    state: &Arc<DaemonState>,
    message: &ScheduledMessage,
    delivery_id: &str,
) -> Result<(), Unsent> {
    let store = &state.store;
    let submission = &message.submission;
    let chosen_now = message
        .delivery
        .as_ref()
        .is_some_and(|delivery| delivery.cause == ScheduledMessageDeliveryCause::SendNow);
    // Looked at again here: it may have waited behind a slow one for the same thread.
    if !chosen_now && let Err(unsent) = check_timing(state, message).await {
        return Err(unsent);
    }
    let settings = match store.get_settings().await {
        Ok(settings) => settings,
        Err(err) => return Err(review(ScheduledMessageErrorCode::Internal, err.to_string())),
    };
    if !settings
        .acp_agents
        .iter()
        .any(|agent| agent.id == submission.provider_agent_id)
    {
        return Err(review(
            ScheduledMessageErrorCode::AgentUnavailable,
            "The agent it was written for is no longer set up.",
        ));
    }
    if !chosen_now {
        match store.scheduled_message_access_revoked(&message.id).await {
            Ok(false) => {}
            Ok(true) => {
                return Err(review(
                    ScheduledMessageErrorCode::AccessRevoked,
                    CoreError::ScheduledAccessRevoked.to_string(),
                ));
            }
            Err(err) => {
                return Err(review(ScheduledMessageErrorCode::Internal, err.to_string()));
            }
        }
        if let Err(unsent) = check_usage_limit(state, message).await {
            return Err(unsent);
        }
    }
    let thread = match destination_thread(state, message, delivery_id).await {
        Ok(thread) => thread,
        Err(unsent) => return Err(unsent),
    };
    if let Err(unsent) = check_thread(message, &thread, chosen_now) {
        return Err(unsent);
    }

    for _ in 0..BUSY_RETRIES {
        // And here: making the thread's worktree can take minutes.
        if !chosen_now && let Err(unsent) = check_timing(state, message).await {
            return Err(unsent);
        }
        let queued = NewQueuedMessage {
            text: submission.text.clone(),
            attachments: submission.attachments.clone(),
            message_id: Some(delivery_id.to_string()),
            model: submission.model.clone(),
            config_values: submission.config_values.clone(),
            provider_text: submission.provider_text.clone(),
            context_json: submission.context_json.clone(),
            provider_agent_id: Some(submission.provider_agent_id.clone()),
            scheduled_delivery_id: Some(delivery_id.to_string()),
            // The user is not there to watch.
            can_operate_computer: false,
        };
        match state.agent_manager.queue_message(&thread.id, queued).await {
            Ok(_) => {
                info!(message_id = %message.id, thread_id = %thread.id, "sent a scheduled message");
                return Ok(());
            }
            Err(AgentError::ThreadBusy) => tokio::time::sleep(BUSY_RETRY_DELAY).await,
            Err(AgentError::ShuttingDown) => return Err(Unsent::NotYet),
            Err(AgentError::Core(CoreError::ScheduledDeliveryAlreadyStarted(_))) => return Ok(()),
            Err(AgentError::Core(CoreError::NotFound(_)))
                if matches!(
                    store.get_thread(&thread.id).await,
                    Err(CoreError::NotFound(_))
                ) =>
            {
                return Err(Unsent::Settled(UnadmittedOutcome::TargetDeleted));
            }
            Err(err @ (AgentError::ActorUnavailable | AgentError::InvalidState(_))) => {
                return Err(review(
                    ScheduledMessageErrorCode::AgentUnavailable,
                    err.to_string(),
                ));
            }
            Err(err) => {
                let held = match &err {
                    AgentError::Core(reason) => reason.scheduled_hold_code(),
                    _ => None,
                };
                let code = match held {
                    Some(code) => code,
                    None => ScheduledMessageErrorCode::Internal,
                };
                return Err(review(code, err.to_string()));
            }
        }
    }
    Err(Unsent::NotYet)
}

/// Puts a message waiting for a usage reset off again while its agent is still limited.
async fn check_usage_limit(
    state: &Arc<DaemonState>,
    message: &ScheduledMessage,
) -> Result<(), Unsent> {
    if !matches!(message.trigger, ScheduledMessageTrigger::UsageReset { .. }) {
        return Ok(());
    }
    let reset_at_ms = match state
        .store
        .pending_usage_reset_at(&message.submission.provider_agent_id, crate::now_ms())
        .await
    {
        Ok(Some(reset_at_ms)) => reset_at_ms,
        Ok(None) => return Ok(()),
        Err(err) => return Err(review(ScheduledMessageErrorCode::Internal, err.to_string())),
    };
    match state
        .store
        .scheduled_message_postponements(&message.id)
        .await
    {
        Ok(count) if count < MAX_POSTPONEMENTS => {
            Err(Unsent::Settled(UnadmittedOutcome::Postponed {
                due_at_ms: reset_at_ms.saturating_add(USAGE_RESET_GRACE_MS),
            }))
        }
        Ok(_) => Err(review(
            ScheduledMessageErrorCode::UsageStillLimited,
            "The usage limit was still in place each time it was due.",
        )),
        Err(err) => Err(review(ScheduledMessageErrorCode::Internal, err.to_string())),
    }
}

/// The thread to send to, created under its reserved ID when the message starts a new one.
async fn destination_thread(
    state: &Arc<DaemonState>,
    message: &ScheduledMessage,
    delivery_id: &str,
) -> Result<Thread, Unsent> {
    // A thread under the reserved ID means an earlier try got as far as creating it.
    match state
        .store
        .get_thread(message.destination.target_thread_id())
        .await
    {
        Ok(thread) => return Ok(thread),
        Err(CoreError::NotFound(_)) => {}
        Err(err) => return Err(review(ScheduledMessageErrorCode::Internal, err.to_string())),
    }
    let ScheduledMessageDestination::NewThread {
        thread_id,
        title,
        runtime_mode,
        interaction_mode,
        workspace_mode,
        branch,
        base_ref,
        worktree_path,
        start_from_origin,
        worktree_submodules,
    } = &message.destination
    else {
        return Err(Unsent::Settled(UnadmittedOutcome::TargetDeleted));
    };
    // Or it was created and deleted since, which ended the message.
    match state.store.get_scheduled_message(&message.id).await {
        Ok(current)
            if current.status == ScheduledMessageStatus::Dispatching
                && self::delivery_id(&current) == Some(delivery_id) => {}
        Ok(_) | Err(CoreError::NotFound(_)) => {
            return Err(Unsent::Settled(UnadmittedOutcome::TargetDeleted));
        }
        Err(err) => return Err(review(ScheduledMessageErrorCode::Internal, err.to_string())),
    }
    let params = ThreadCreateParams {
        id: Some(thread_id.clone()),
        project_id: message.project_id.clone(),
        title: title.clone(),
        provider: None,
        provider_agent_id: Some(message.submission.provider_agent_id.clone()),
        model: message.submission.model.clone(),
        workspace_mode: Some(*workspace_mode),
        runtime_mode: Some(*runtime_mode),
        interaction_mode: Some(*interaction_mode),
        branch: branch.clone(),
        base_ref: base_ref.clone(),
        worktree_path: worktree_path.clone(),
        start_from_origin: *start_from_origin,
        initial_message: Some(message.submission.text.clone()),
        worktree_submodules: *worktree_submodules,
        group: None,
    };
    let error = match crate::ws::create_thread_internal(state, params.clone(), None).await {
        Ok(thread) => return Ok(thread),
        Err(err) => err,
    };
    if *workspace_mode != WorkspaceMode::Worktree {
        return Err(review(ScheduledMessageErrorCode::Internal, error.message));
    }
    if worktree_path.is_none()
        && let Some((path, branch)) = leftover_worktree(state, message, thread_id).await
    {
        let params = ThreadCreateParams {
            worktree_path: Some(path),
            branch: Some(branch),
            ..params
        };
        if let Ok(thread) = crate::ws::create_thread_internal(state, params, None).await {
            return Ok(thread);
        }
    }
    Err(review(
        ScheduledMessageErrorCode::WorkspaceUnavailable,
        error.message,
    ))
}

/// The worktree an earlier try made for this reserved thread before the daemon stopped, with its
/// branch. Only a clean one: an interrupted checkout looks like deleted files.
async fn leftover_worktree(
    state: &Arc<DaemonState>,
    message: &ScheduledMessage,
    thread_id: &str,
) -> Option<(String, String)> {
    let Ok(project) = state.store.get_project(&message.project_id).await else {
        return None;
    };
    let env = state.env_resolver.current_env();
    let git = async |cwd: &str, args: &'static [&'static str]| match state
        .git_runner
        .run(
            Path::new(cwd),
            &env,
            args,
            true,
            Duration::from_secs(30),
            None,
        )
        .await
    {
        Ok(out) if out.success => Some(out.stdout_lossy().to_string()),
        _ => None,
    };
    let Some(list) = git(&project.root_path, &["worktree", "list", "--porcelain"]).await else {
        return None;
    };
    let Some(found) = list
        .split("\n\n")
        .find_map(|entry| worktree_named(entry, thread_id))
    else {
        return None;
    };
    match git(&found.0, &["status", "--porcelain"]).await {
        Some(changes) if changes.trim().is_empty() => Some(found),
        _ => None,
    }
}

/// The path and branch of one `git worktree list --porcelain` entry whose folder is `name`.
fn worktree_named(entry: &str, name: &str) -> Option<(String, String)> {
    let value = |prefix: &str| entry.lines().find_map(|line| line.strip_prefix(prefix));
    match (value("worktree "), value("branch refs/heads/")) {
        (Some(path), Some(branch))
            if Path::new(path).file_name().and_then(|file| file.to_str()) == Some(name) =>
        {
            Some((path.to_string(), branch.to_string()))
        }
        _ => None,
    }
}

/// Whether the message may go to the thread as it is now. `chosen_now` is an explicit Send now,
/// which also accepted the thread's modes.
fn check_thread(
    message: &ScheduledMessage,
    thread: &Thread,
    chosen_now: bool,
) -> Result<(), Unsent> {
    if thread.project_id != message.project_id {
        return Err(review(
            ScheduledMessageErrorCode::ProjectUnavailable,
            "The thread belongs to another project now.",
        ));
    }
    if thread.archived {
        return Err(review(
            ScheduledMessageErrorCode::TargetArchived,
            "The thread is archived.",
        ));
    }
    let folder_missing = thread.workspace_mode == WorkspaceMode::Worktree
        && thread
            .worktree_path
            .as_deref()
            .is_some_and(|path| !Path::new(path).exists());
    if folder_missing || thread.status == ThreadStatus::WorktreeMissing {
        return Err(review(
            ScheduledMessageErrorCode::WorkspaceUnavailable,
            "The thread's worktree folder is missing.",
        ));
    }
    if chosen_now {
        return Ok(());
    }
    if thread.status == ThreadStatus::SetupFailed {
        return Err(review(
            ScheduledMessageErrorCode::WorkspaceUnavailable,
            "The thread's worktree setup failed.",
        ));
    }
    // Checked again when the turn starts; here so that it does not wait in the queue in vain.
    if allows_more(
        message.destination.modes(),
        (thread.runtime_mode, thread.interaction_mode),
    ) {
        return Err(review(
            ScheduledMessageErrorCode::PermissionChanged,
            CoreError::ScheduledPermissionLoosened.to_string(),
        ));
    }
    Ok(())
}

pub(crate) fn publish_changed(state: &Arc<DaemonState>) {
    state
        .automation_hub
        .publish(HubEvent::ScheduledMessagesChanged);
}

/// Tells the user about the ones among these changed messages that now wait for them.
pub(crate) async fn notify_changed(state: &Arc<DaemonState>, message_ids: &[String]) {
    for id in message_ids {
        notify_attention(state, id).await;
    }
}

/// Tells the user a message was not sent and waits for them. The prompt stays out of it:
/// notifications can leave the machine.
async fn notify_attention(state: &Arc<DaemonState>, message_id: &str) {
    let message = match state.store.get_scheduled_message(message_id).await {
        Ok(message) => message,
        Err(err) => {
            warn!(message_id, error = %err, "could not read a scheduled message to notify about");
            return;
        }
    };
    let (title, body) = match message.status {
        ScheduledMessageStatus::Missed => (
            "Scheduled message missed",
            "It was more than an hour late, so it was not sent.".to_string(),
        ),
        ScheduledMessageStatus::NeedsReview => (
            "Scheduled message needs your review",
            match message.error {
                Some(error) => error.message,
                None => String::new(),
            },
        ),
        _ => return,
    };
    let actions = match &message.destination {
        ScheduledMessageDestination::Thread { thread_id, .. } => {
            vec![NotificationAction::OpenThread {
                thread_id: thread_id.clone(),
            }]
        }
        ScheduledMessageDestination::NewThread { .. } => Vec::new(),
    };
    if let Err(err) = crate::notifications::notify(
        state,
        NewNotification {
            source_kind: NotificationSourceKind::System,
            source_id: Some(message.id),
            level: NotificationLevel::Attention,
            title: title.to_string(),
            body: Some(body),
            actions,
            sound: None,
        },
    )
    .await
    {
        warn!(error = %err, "could not notify about a scheduled message");
    }
}

/// Looks for messages that are due and sends them. Holds nothing the database does not.
pub struct MessageDispatcher {
    state: std::sync::Weak<DaemonState>,
    timing: DispatchTiming,
    started_at_ms: i64,
}

impl MessageDispatcher {
    pub fn new(
        state: std::sync::Weak<DaemonState>,
        timing: DispatchTiming,
        started_at_ms: i64,
    ) -> Self {
        Self {
            state,
            timing,
            started_at_ms,
        }
    }

    /// Sends every message due at `now_ms` and returns when the next one is, if any. Sending
    /// goes on in the background, so a slow agent start holds up only its own thread.
    pub async fn tick(&self, now_ms: i64) -> Option<i64> {
        let Some(state) = self.state.upgrade() else {
            return None;
        };
        let ready_ms = self
            .started_at_ms
            .saturating_add(self.timing.startup_delay_ms);
        if now_ms < ready_ms {
            return Some(ready_ms);
        }
        match self.look(&state, now_ms).await {
            Ok(next) => next,
            Err(err) => {
                warn!(error = %err, "could not look for due scheduled messages");
                None
            }
        }
    }

    async fn look(&self, state: &Arc<DaemonState>, now_ms: i64) -> Result<Option<i64>, CoreError> {
        let store = &state.store;
        let resolved = match store.resolve_scheduled_message_sources().await {
            Ok(ids) => ids,
            Err(err) => return Err(err),
        };
        for id in &resolved {
            notify_attention(state, id).await;
        }
        let mut changed = match reconcile(state).await {
            Ok(changed) => changed || !resolved.is_empty(),
            Err(err) => return Err(err),
        };
        let paused = UiSettingsView::load(store)
            .await
            .bool(PAUSED_SETTING, false);

        // Claimed but never sent: the daemon stopped in between, or the thread was not ready.
        let unsent = match store.unadmitted_scheduled_messages().await {
            Ok(messages) => messages,
            Err(err) => return Err(err),
        };
        for message in unsent {
            let Some(delivery) = message.delivery.as_ref() else {
                continue;
            };
            if paused && delivery.cause == ScheduledMessageDeliveryCause::Trigger {
                continue;
            }
            let late = now_ms.saturating_sub(wanted_at_ms(delivery)) > self.timing.missed_grace_ms;
            if !late || self.is_sending(state, &message) {
                admit(state, message);
                continue;
            }
            match store
                .settle_unadmitted_delivery(&delivery.id, &UnadmittedOutcome::Missed)
                .await
            {
                Ok(true) => {
                    changed = true;
                    notify_attention(state, &message.id).await;
                }
                Ok(false) => {}
                Err(err) => return Err(err),
            }
        }

        if paused {
            if changed {
                publish_changed(state);
            }
            return Ok(None);
        }

        let due = match store.due_scheduled_messages(now_ms).await {
            Ok(due) => due,
            Err(err) => return Err(err),
        };
        for (id, due_at_ms) in due {
            if now_ms.saturating_sub(due_at_ms) > self.timing.missed_grace_ms {
                match store.mark_scheduled_message_missed(&id, due_at_ms).await {
                    Ok(true) => {
                        changed = true;
                        notify_attention(state, &id).await;
                    }
                    Ok(false) => {}
                    Err(err) => return Err(err),
                }
                continue;
            }
            match store.claim_scheduled_message_trigger(&id, due_at_ms).await {
                Ok(Some(message)) => {
                    changed = true;
                    admit(state, message);
                }
                // The user edited, cancelled or sent it first.
                Ok(None) => {}
                Err(err) => return Err(err),
            }
        }
        if changed {
            publish_changed(state);
        }
        store.next_scheduled_message_due_at().await
    }

    fn is_sending(&self, state: &Arc<DaemonState>, message: &ScheduledMessage) -> bool {
        state
            .scheduled_deliveries
            .lanes
            .lock()
            .get(message.destination.target_thread_id())
            .is_some_and(|lane| {
                lane.iter()
                    .any(|waiting| delivery_id(waiting) == delivery_id(message))
            })
    }
}

/// Runs the dispatcher until shutdown: when a message is due, when one changes, when a thread
/// one depends on changes, and at least every poll interval.
pub fn spawn_dispatch_loop(state: Arc<DaemonState>, timing: DispatchTiming) {
    tokio::spawn(async move {
        let dispatcher = MessageDispatcher::new(Arc::downgrade(&state), timing, crate::now_ms());
        let mut updates = state.automation_hub.subscribe();
        let mut threads = state.store.bus().subscribe_global();
        let mut turn_ends = state.store.bus().subscribe_turn_ends();
        loop {
            if state.shutting_down.load(Ordering::SeqCst) {
                return;
            }
            let now_ms = crate::now_ms();
            let next_due_ms = dispatcher.tick(now_ms).await;
            // Unknown counts as watching, which only costs a look.
            let watching = !matches!(
                state.store.has_scheduled_messages_in_flight().await,
                Ok(false)
            );
            let wait_ms = match next_due_ms {
                Some(due_at_ms) => (due_at_ms - now_ms).clamp(50, timing.poll_interval_ms),
                None => timing.poll_interval_ms,
            };
            let wait = match u64::try_from(wait_ms) {
                Ok(wait_ms) => Duration::from_millis(wait_ms),
                Err(_) => Duration::from_secs(1),
            };
            let deadline = tokio::time::Instant::now() + wait;
            loop {
                tokio::select! {
                    () = tokio::time::sleep_until(deadline) => break,
                    update = updates.recv() => match update {
                        Ok(HubEvent::ScheduledMessagesChanged) | Err(RecvError::Lagged(_)) => break,
                        Ok(_) => {}
                        Err(RecvError::Closed) => return,
                    },
                    end = turn_ends.recv(), if watching => match end {
                        // The queue moves on at the same moment; look at where that got to.
                        Ok(_) | Err(RecvError::Lagged(_)) => {
                            tokio::time::sleep(EVENT_DEBOUNCE).await;
                            break;
                        }
                        Err(RecvError::Closed) => return,
                    },
                    update = threads.recv() => match update {
                        // Deleting a thread ends its messages in the same transaction.
                        Ok(GlobalBroadcastItem { event: DurableEvent::ThreadDeleted { .. }, .. }) => {
                            publish_changed(&state);
                            break;
                        }
                        Ok(GlobalBroadcastItem { event: DurableEvent::ThreadUpdated { .. }, .. })
                            if watching =>
                        {
                            tokio::time::sleep(EVENT_DEBOUNCE).await;
                            break;
                        }
                        Ok(_) => {}
                        Err(RecvError::Lagged(_)) => break,
                        Err(RecvError::Closed) => return,
                    },
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_worktree_made_for_a_reserved_thread() {
        let entry = "worktree /wt/repo/t1\nHEAD abc\nbranch refs/heads/kc/t1";
        assert_eq!(
            worktree_named(entry, "t1"),
            Some(("/wt/repo/t1".to_string(), "kc/t1".to_string()))
        );
        assert_eq!(worktree_named(entry, "t"), None);
        assert_eq!(
            worktree_named("worktree /wt/t1\nHEAD a\ndetached", "t1"),
            None
        );
    }
}
