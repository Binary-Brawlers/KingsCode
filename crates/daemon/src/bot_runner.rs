//! Runs a bot once: pick a chat, send the run's prompt as an unattended turn, wait for it, then
//! record how it ended and tell the owner when the bot's notification policy asks for it.
//!
//! A turn runs on the bot's main model with its reasoning level. When that model is at its usage
//! limit the run moves to the bot's backup models in order, and may wait for a reset when all
//! of them are limited.
//!
//! [`start_bot_run`] only admits the run and records it as `running`; the turn itself continues in
//! the background so an RPC never waits on an agent. Every path through
//! [`drive_run`] finishes the run row, so a failed chat, a busy thread, or a failed turn ends as
//! `failed` rather than lingering as `running`. Two exceptions keep it open with its checkpoint:
//! a shutdown, and an interrupted outside action the owner has to decide about.

use std::sync::Arc;
use std::time::Duration;

use kingscode_core::uncertain::choice;
use kingscode_core::{NewBotItem, NewNotification, UncertainAction, UncertainStatus};
use kingscode_protocol::{
    Bot, BotItemLink, BotItemStatus, BotResultsTo, BotRun, BotRunStatus, BotRunsIn,
    NotificationAction, NotificationLevel, NotificationSourceKind, ProviderKind,
    TaskModelSelection, Thread, ThreadStatus, TurnStatus,
};

use crate::DaemonState;
use crate::automation_hub::HubEvent;
use crate::bot_preamble::{BotEvent, build_run_prompt, is_quiet_reply};

/// One wake-up to start: the bot, its prompt, where the work goes, and what woke it.
#[derive(serde::Serialize, serde::Deserialize)]
pub(crate) struct Checkpoint {
    pub request: BotRunRequest,
    pub project: Option<String>,
    pub remaining: Vec<kingscode_protocol::BotRunNowInput>,
    pub reports: String,
}

#[derive(serde::Serialize, serde::Deserialize)]
pub(crate) struct BotRunRequest {
    #[serde(default)]
    pub target_thread_id: Option<String>,
    #[serde(default)]
    pub assignment_id: Option<String>,
    #[serde(default)]
    pub assignment_step_id: Option<String>,
    pub bot_id: String,
    pub prompt: String,
    pub runs_in: BotRunsIn,
    pub results_to: BotResultsTo,
    pub automation_id: Option<String>,
    pub event: Option<BotEvent>,
    pub subject: Option<String>,
    pub summoned_by_bot_id: Option<String>,
    pub collab_depth: i64,
    /// Optional `(project_name, workspace_path)` injected as `<kingscode-context>`.
    pub project_context: Option<(String, String)>,
    /// Optional provider/model override for this single run (leaves saved default unchanged).
    pub model_override: Option<TaskModelSelection>,
    /// The project the work belongs to; its chat is one of that project's threads. Without one
    /// the chat stays on the knight's own page.
    #[serde(default)]
    pub place: Option<RunPlace>,
    /// The user's own words. The chat shows these, and the rest of the prompt stays hidden.
    #[serde(default)]
    pub asked: Option<String>,
}

/// Where a run's chat lives.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(crate) struct RunPlace {
    pub project_id: String,
    /// The folder the knight works in: the project's, or that of the thread it was asked from.
    /// `None` is the knight's own home, for a chat outside any project folder.
    pub folder: Option<String>,
    /// The thread that shows the work, when it was asked for in one.
    pub asked_from: Option<String>,
    #[serde(default)]
    pub use_worktree: bool,
    #[serde(default)]
    pub base_ref: Option<String>,
}

impl RunPlace {
    /// The place `thread` works in, for work asked for from there. `None` for a chat on a knight's
    /// own page, which belongs to no project.
    pub(crate) async fn beside(state: &Arc<DaemonState>, thread: &Thread) -> Option<Self> {
        if thread.is_on_bot_page() {
            return None;
        }
        let project = match state.store.get_project(&thread.project_id).await {
            Ok(project) => project,
            Err(_) => return None,
        };
        let folder = match thread.worktree_path.as_deref() {
            Some(path) if !path.trim().is_empty() => path.to_string(),
            _ => project.root_path,
        };
        let in_a_home =
            crate::bot_home::is_in_bots_root(state.store.data_dir(), std::path::Path::new(&folder));
        Some(Self {
            project_id: thread.project_id.clone(),
            folder: (!in_a_home).then_some(folder),
            asked_from: Some(thread.id.clone()),
            use_worktree: false,
            base_ref: None,
        })
    }
}

impl RunPlace {
    /// Whether `thread` works here. The thread a knight is asked from can move to another
    /// worktree, and the chat the knight has beside it does not move along.
    fn holds(&self, state: &Arc<DaemonState>, thread: &Thread) -> bool {
        let same_folder = match (self.folder.as_deref(), thread.worktree_path.as_deref()) {
            (Some(folder), Some(path)) => {
                dunce::simplified(std::path::Path::new(folder))
                    == dunce::simplified(std::path::Path::new(path))
            }
            (None, Some(path)) => {
                crate::bot_home::is_in_bots_root(state.store.data_dir(), std::path::Path::new(path))
            }
            (_, None) => false,
        };
        same_folder && thread.project_id == self.project_id
    }
}

/// How the turn part of a run ended, before the run row is finished.
enum RunOutcome {
    /// The turn finished; this is the assistant's last message, empty when it had none.
    Replied(String),
    /// The run could not do its work; this text says why.
    Failed(String),
}

/// Starts a run and returns it as soon as it is recorded; the turn continues in the background.
pub(crate) async fn start_bot_run(
    state: &Arc<DaemonState>,
    request: BotRunRequest,
) -> Result<BotRun, String> {
    admit_with_options(
        state,
        Checkpoint {
            request,
            project: None,
            remaining: vec![],
            reports: String::new(),
        },
        None,
        false,
    )
    .await
}

pub(crate) async fn admit(
    state: &Arc<DaemonState>,
    saved: Checkpoint,
    predecessor: Option<&str>,
) -> Result<BotRun, String> {
    admit_with_options(state, saved, predecessor, true).await
}

const MAX_QUEUED_RUNS_PER_BOT: i64 = 16;
pub(crate) async fn admit_with_options(
    state: &Arc<DaemonState>,
    saved: Checkpoint,
    predecessor: Option<&str>,
    queue_if_busy: bool,
) -> Result<BotRun, String> {
    let _guard = state
        .request_locks
        .lock(&format!("bot-admit:{}", saved.request.bot_id))
        .await;
    if state
        .shutting_down
        .load(std::sync::atomic::Ordering::SeqCst)
    {
        return Err("KingsCode is closing".into());
    }
    let checkpoint = match serde_json::to_string(&saved) {
        Ok(v) => v,
        Err(e) => return Err(e.to_string()),
    };
    let request = saved.request;
    let home_root = crate::bot_home::bots_root(state.store.data_dir());
    let bot = match state.store.get_bot(&request.bot_id, &home_root).await {
        Ok(bot) => bot,
        Err(err) => return Err(err.to_string()),
    };
    if bot.paused {
        return Err(format!("{} is paused.", bot.name));
    }
    let mut status = BotRunStatus::Running;
    let mut slot_free = false;
    if bot.limits.max_concurrent_runs > 0 {
        let running = match state.store.count_running_bot_runs(&bot.id).await {
            Ok(running) => running,
            Err(err) => return Err(err.to_string()),
        };
        if !queue_if_busy {
            if running >= bot.limits.max_concurrent_runs {
                return Err(format!("{} is already running {running} runs.", bot.name));
            }
        } else {
            let waiting = match state.store.count_queued_bot_runs(&bot.id).await {
                Ok(waiting) => waiting,
                Err(err) => return Err(err.to_string()),
            };
            // A free slot belongs to the work that already waits for one.
            if running + waiting >= bot.limits.max_concurrent_runs {
                if waiting >= MAX_QUEUED_RUNS_PER_BOT {
                    return Err(format!("{}'s queue is full.", bot.name));
                }
                status = BotRunStatus::Queued;
                slot_free = running < bot.limits.max_concurrent_runs;
            }
        }
    }
    if bot.limits.max_runs_per_hour > 0 {
        let since = crate::now_ms() - 3_600_000;
        let recent = match state.store.count_bot_runs_since(&bot.id, since).await {
            Ok(recent) => recent,
            Err(err) => return Err(err.to_string()),
        };
        if recent >= bot.limits.max_runs_per_hour {
            return Err(format!(
                "{} has already run {recent} times in the last hour.",
                bot.name
            ));
        }
    }

    let subject = request.subject.as_deref().or_else(|| {
        request
            .event
            .as_ref()
            .and_then(|event| event.subject.as_deref())
    });
    let run = match state
        .store
        .begin_checkpointed_run_full(
            &bot.id,
            request.automation_id.as_deref(),
            subject,
            request.summoned_by_bot_id.as_deref(),
            request.collab_depth,
            Some(&checkpoint),
            predecessor,
            request.asked.as_deref(),
            status,
            request.assignment_id.as_deref(),
            request.assignment_step_id.as_deref(),
        )
        .await
    {
        Ok(run) => run,
        Err(err) => return Err(err.to_string()),
    };
    // Project work opens its chat first, so whoever asked can show it right away.
    let run = if request.place.is_some() {
        let opened = match Box::pin(open_run_chat(state, &bot, &request, &run)).await {
            Ok(_) => match state.store.get_bot_run(&run.id).await {
                Ok(run) => Ok(run),
                Err(err) => Err(err.to_string()),
            },
            Err(message) => Err(message),
        };
        match opened {
            Ok(run) => run,
            Err(message) => {
                if let Err(err) = state
                    .store
                    .finish_bot_run(&run.id, BotRunStatus::Failed, None, Some(&message))
                    .await
                {
                    tracing::warn!(error = %err, run_id = %run.id, "could not finish a bot run");
                }
                state.automation_hub.publish(HubEvent::BotsChanged);
                return Err(message);
            }
        }
    } else {
        run
    };
    if run.assignment_id.is_some()
        && let Some(thread_id) = run.thread_id.as_deref()
    {
        // Return the host thread before admitting siblings or navigating away from a draft.
        if let Err(err) = state
            .store
            .set_bot_assignment_step_thread_by_run(&run.id, thread_id)
            .await
        {
            tracing::warn!(error = %err, run_id = %run.id, "could not link assignment thread");
        }
    }
    state.automation_hub.publish(HubEvent::BotsChanged);

    if run.assignment_id.is_some() {
        state
            .automation_hub
            .publish(HubEvent::BotAssignmentsChanged);
    }
    if status == BotRunStatus::Running {
        spawn_run(state, bot, request, run.clone());
    } else if slot_free {
        spawn_drain(state, bot.id);
    }
    Ok(run)
}

/// Starts waiting runs once the caller's admission lock is free.
fn spawn_drain(state: &Arc<DaemonState>, bot_id: String) {
    let state = Arc::clone(state);
    tokio::spawn(async move { drain_bot_queue(&state, &bot_id).await });
}

fn spawn_run(state: &Arc<DaemonState>, bot: Bot, request: BotRunRequest, run: BotRun) {
    let state = Arc::clone(state);
    tokio::spawn(async move {
        Box::pin(drive_run(state, bot, request, run)).await;
    });
}

pub(crate) fn publish_finished(state: &DaemonState, run: &BotRun, status: BotRunStatus) {
    state.automation_hub.publish(HubEvent::BotRunFinished {
        run_id: run.id.clone(),
        bot_id: run.bot_id.clone(),
        status,
    });
    state.automation_hub.publish(HubEvent::BotsChanged);
}

pub(crate) async fn authorized(state: &DaemonState, bot: &Bot, saved: &Checkpoint) -> bool {
    if let Some(place) = &saved.request.place
        && !crate::bot_rpc::works_at(state, bot, place).await
    {
        return false;
    }
    if saved.request.bot_id != bot.id {
        return false;
    }
    match (&saved.project, &saved.request.project_context) {
        (Some(id), Some((_, root))) => {
            crate::bot_rpc::works_in(bot, id)
                && state
                    .store
                    .get_project(id)
                    .await
                    .is_ok_and(|p| p.root_path == *root)
        }
        (None, None) => true,
        _ => false,
    }
}

pub(crate) async fn drain_bot_queue(state: &Arc<DaemonState>, bot_id: &str) {
    loop {
        let guard = state
            .request_locks
            .lock(&format!("bot-admit:{bot_id}"))
            .await;
        if state
            .shutting_down
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return;
        }
        let Ok(bot) = crate::bot_rpc::get_bot(state, bot_id).await else {
            return;
        };
        if bot.paused {
            return;
        }
        let (run, raw) = match state
            .store
            .claim_next_queued_bot_run(bot_id, bot.limits.max_concurrent_runs)
            .await
        {
            Ok(Some(pair)) => pair,
            Ok(None) => return,
            Err(e) => {
                tracing::warn!("Queue claim failed: {e}");
                return;
            }
        };
        drop(guard);
        if let Ok(saved) = serde_json::from_str::<Checkpoint>(&raw)
            && authorized(state, &bot, &saved).await
            && saved.request.assignment_id == run.assignment_id
            && saved.request.assignment_step_id == run.assignment_step_id
        {
            if run.assignment_id.is_some() {
                state
                    .automation_hub
                    .publish(HubEvent::BotAssignmentsChanged);
            }
            spawn_run(state, bot, saved.request, run);
            state.automation_hub.publish(HubEvent::BotsChanged);
        } else {
            let reason = "Unreadable checkpoint or project access changed";
            let _ = state
                .store
                .finish_bot_run(&run.id, BotRunStatus::Failed, None, Some(reason))
                .await;
            publish_finished(state, &run, BotRunStatus::Failed);
            crate::bot_assignments::on_run_finished(
                state,
                &run,
                BotRunStatus::Failed,
                None,
                Some(reason),
            )
            .await;
        }
        state.automation_hub.publish(HubEvent::BotMessagesChanged);
    }
}

/// When the run began; a time that cannot be read counts as later than everything.
fn run_start_ms(run: &BotRun) -> i64 {
    match run.started_at.parse::<jiff::Timestamp>() {
        Ok(start) => start.as_millisecond(),
        Err(_) => i64::MAX,
    }
}

/// Marks a run as driven for as long as this lives.
struct Driving {
    state: Arc<DaemonState>,
    run_id: String,
}

impl Driving {
    /// `None` while another task drives the run. One that is just handing over, such as a run
    /// whose owner answered at once, gets a moment to end.
    async fn start(state: &Arc<DaemonState>, run_id: &str) -> Option<Self> {
        for _ in 0..20 {
            if state.driven_bot_runs.lock().insert(run_id.to_string()) {
                return Some(Self {
                    state: Arc::clone(state),
                    run_id: run_id.to_string(),
                });
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        None
    }
}

impl Drop for Driving {
    fn drop(&mut self) {
        self.state.driven_bot_runs.lock().remove(&self.run_id);
    }
}

/// Whether the assignment a run belongs to was cancelled.
async fn assignment_cancelled(state: &DaemonState, run: &BotRun) -> bool {
    match run.assignment_id.as_deref() {
        Some(id) => state
            .store
            .get_bot_assignment(id)
            .await
            .is_ok_and(|a| a.status == kingscode_protocol::BotAssignmentStatus::Cancelled),
        None => false,
    }
}

/// Waits for a usage limit to reset. False when the run's assignment is cancelled meanwhile.
async fn wait_for_reset(state: &DaemonState, run: &BotRun, wait: Duration) -> bool {
    let mut events = state.automation_hub.subscribe();
    let reset = tokio::time::sleep(wait);
    tokio::pin!(reset);
    let mut listening = true;
    loop {
        if assignment_cancelled(state, run).await {
            return false;
        }
        tokio::select! {
            () = &mut reset => return !assignment_cancelled(state, run).await,
            event = events.recv(), if listening => {
                if matches!(event, Err(tokio::sync::broadcast::error::RecvError::Closed)) {
                    listening = false;
                }
            }
        }
    }
}

/// The turn after `turn_id` that a steered message of this chat started, if one did.
async fn steered_turn(state: &DaemonState, thread_id: &str, turn_id: &str) -> Option<String> {
    loop {
        let next = match state.steered_bot_turns.lock().get_mut(thread_id) {
            Some(steered) if !steered.is_empty() => Some(steered.remove(0)),
            _ => None,
        };
        let Some(outcome) = next else { return None };
        let Ok(Ok(result)) = tokio::time::timeout(STEERED_TURN_START, outcome).await else {
            continue;
        };
        match (result.turn, result.queued) {
            // A turn that took the message while running has no successor.
            (Some(turn), _) if turn.id != turn_id => return Some(turn.id),
            (None, Some(queued)) => {
                let started = turn_from_queue(state, thread_id, turn_id, &queued.id);
                if let Ok(Some(next)) = tokio::time::timeout(STEERED_TURN_START, started).await {
                    return Some(next);
                }
            }
            _ => {}
        }
    }
}

/// Waits for a queued message to start the turn after `turn_id`. `None` when it was withdrawn.
async fn turn_from_queue(
    state: &DaemonState,
    thread_id: &str,
    turn_id: &str,
    message_id: &str,
) -> Option<String> {
    loop {
        // Read first: a message leaves the queue only once its turn exists.
        let waiting = state
            .store
            .get_queued_message(thread_id, Some(message_id))
            .await;
        if let Ok(thread) = state.store.get_thread(thread_id).await
            && let Some(latest) = thread.latest_turn_id
            && latest != turn_id
        {
            return Some(latest);
        }
        if matches!(waiting, Ok(None)) {
            return None;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// How long an interrupted turn may take to make way for the message that interrupted it.
const STEERED_TURN_START: Duration = Duration::from_secs(30);

/// Does the run's work and records its outcome.
pub(crate) async fn drive_run(
    state: Arc<DaemonState>,
    bot: Bot,
    mut request: BotRunRequest,
    run: BotRun,
) {
    let Some(_driving) = Driving::start(&state, &run.id).await else {
        return;
    };
    // Another driver may have finished the run since this one was asked to start.
    if let Ok(current) = state.store.get_bot_run(&run.id).await
        && current.status != BotRunStatus::Running
    {
        return;
    }
    if assignment_cancelled(&state, &run).await {
        let _ = state
            .store
            .finish_bot_run(&run.id, BotRunStatus::Cancelled, None, None)
            .await;
        publish_finished(&state, &run, BotRunStatus::Cancelled);
        drain_bot_queue(&state, &bot.id).await;
        return;
    }
    let mut thread_id: Option<String> = None;
    let outcome = match Box::pin(open_run_chat(&state, &bot, &request, &run)).await {
        Ok(mut thread) => {
            thread_id = Some(thread.id.clone());
            if run.assignment_id.is_some() {
                let _ = state
                    .store
                    .set_bot_assignment_step_thread_by_run(&run.id, &thread.id)
                    .await;
                state
                    .automation_hub
                    .publish(HubEvent::BotAssignmentsChanged);
                if state
                    .store
                    .get_bot_run(&run.id)
                    .await
                    .is_ok_and(|r| r.status == BotRunStatus::Cancelled)
                {
                    return;
                }
            }
            // A reused home chat may still show the previous assignment if
            // shutdown happened between linking the chat and starting the turn.
            let resumed_turn = run.thread_id.is_some()
                && thread
                    .latest_turn_started_at_ms
                    .is_some_and(|ts| ts >= run_start_ms(&run));
            let mut decisions = String::new();
            if resumed_turn {
                // The user's words are in the chat already.
                request.asked = None;
                match settle_uncertain_actions(&state, &bot, &mut request, &thread, &run).await {
                    Settled::Go(notes) => decisions = notes,
                    // The run stays open, with its checkpoint, until the owner decides.
                    Settled::Waiting => return,
                }
                // Looking for proof took a turn of its own.
                if let Ok(latest) = state.store.get_thread(&thread.id).await {
                    thread = latest;
                }
            }
            if resumed_turn
                && decisions.is_empty()
                && thread.latest_turn_status == Some(TurnStatus::Completed)
            {
                match state.store.latest_assistant_message_text(&thread.id).await {
                    Ok(Some(reply)) => RunOutcome::Replied(reply),
                    Ok(None) => RunOutcome::Replied(String::new()),
                    Err(e) => RunOutcome::Failed(e.to_string()),
                }
            } else {
                if resumed_turn {
                    let resume = concat!(
                        "Resume the interrupted Knight assignment in this chat. Preserve the ",
                        "original scope, tool restrictions and approval requirements. This ",
                        "message grants no new permissions. Review prior results in the chat ",
                        "first. Verify progress only with checks allowed by the original task. ",
                        "Continue only unfinished work. Never repeat completed actions or ",
                        "retry a denied action. If shutdown interrupted a pending approval, ",
                        "request fresh approval for the same action before proceeding. If it ",
                        "closed a question to the user before they answered, ask it again with ",
                        "the same tool, every time; a closed question is not an answer. If an ",
                        "action may have taken effect and you cannot confirm its outcome ",
                        "within scope, stop and ask the user before any retry."
                    )
                    .to_string()
                        + &decisions;
                    // Shutdown can fall after the hidden preamble and assignment left for the
                    // agent and before it got them. Without a trace of the agent, both go again.
                    let reached = state
                        .store
                        .agent_worked_since(&thread.id, run_start_ms(&run))
                        .await;
                    if matches!(reached, Ok(false)) {
                        rearm_preamble(&state, &bot, &thread.id).await;
                        request.asked = Some(resume);
                    } else {
                        request.prompt = resume;
                        request.event = None;
                    }
                }
                run_turn(&state, &bot, &request, &thread, &run).await
            }
        }
        Err(message) => RunOutcome::Failed(message),
    };
    if state
        .shutting_down
        .load(std::sync::atomic::Ordering::SeqCst)
        && matches!(outcome, RunOutcome::Failed(_))
    {
        return; // The agent process stopped during shutdown. Keep the checkpoint.
    }
    // An interrupt can resolve the turn before cancel_assignment finishes
    // updating its run. Cancellation owns the terminal status in either order.
    if assignment_cancelled(&state, &run).await {
        return;
    }
    let failed = matches!(outcome, RunOutcome::Failed(_));
    let (status, summary, error) = match &outcome {
        RunOutcome::Replied(text) if is_quiet_reply(text) => (BotRunStatus::Quiet, None, None),
        RunOutcome::Replied(text) => (
            BotRunStatus::Done,
            Some(first_chars(text.trim(), 300)),
            None,
        ),
        RunOutcome::Failed(message) => (BotRunStatus::Failed, None, Some(message.clone())),
    };

    match &outcome {
        // A quiet run has nothing to report, so it posts nothing even in notification mode.
        RunOutcome::Replied(_) if status == BotRunStatus::Done => {
            if request.results_to == BotResultsTo::Notification && bot.notifications.task_complete {
                notify_owner(
                    &state,
                    NewNotification {
                        source_kind: NotificationSourceKind::Bot,
                        source_id: Some(bot.id.clone()),
                        level: NotificationLevel::Success,
                        title: bot.name.clone(),
                        body: summary.clone(),
                        actions: open_thread_actions(thread_id.as_deref()),
                        sound: None,
                    },
                )
                .await;
            }
        }
        RunOutcome::Replied(_) => {}
        RunOutcome::Failed(message) => {
            if bot.notifications.could_not_finish {
                notify_owner(
                    &state,
                    NewNotification {
                        source_kind: NotificationSourceKind::Bot,
                        source_id: Some(bot.id.clone()),
                        level: NotificationLevel::Error,
                        title: format!("{} couldn't finish", bot.name),
                        body: Some(message.clone()),
                        actions: open_thread_actions(thread_id.as_deref()),
                        sound: None,
                    },
                )
                .await;
            }
        }
    }

    // Journal first, so anyone who sees the run as finished also finds its journal line.
    let now = jiff::Zoned::now();
    let date = now.strftime("%Y-%m-%d").to_string();
    let time = now.strftime("%H:%M").to_string();
    let what = match run.subject.as_deref() {
        Some(subject) => first_chars(subject, 80),
        None => first_chars(&one_line(&request.prompt), 80),
    };
    let line = format!("{time} {}: {what}", status_word(status));
    if let Err(err) =
        crate::bot_home::append_journal(std::path::Path::new(&bot.home_path), &date, &line).await
    {
        tracing::warn!(error = %err, bot_id = %bot.id, "could not append to a bot's journal");
    }

    if let RunOutcome::Replied(text) = &outcome
        && status == BotRunStatus::Done
        && let Err(err) = state.store.set_bot_run_report(&run.id, text.trim()).await
    {
        tracing::warn!(error = %err, run_id = %run.id, "could not keep a bot run's report");
    }
    if let RunOutcome::Replied(text) = &outcome
        && status == BotRunStatus::Done
        && let Some(asked_from) = request
            .place
            .as_ref()
            .and_then(|place| place.asked_from.as_deref())
    {
        // The agent of the thread it was asked from reads the report with the user's next message.
        let report = format!(
            "{}{}",
            crate::bot_preamble::THREAD_REPORT_INTRO,
            crate::bot_preamble::finished_report(&bot.name, &bot.home_path, text)
        );
        if let Err(err) = state
            .store
            .add_to_thread_pending_preamble(asked_from, report.trim())
            .await
        {
            tracing::warn!(error = %err, run_id = %run.id, "could not pass a report to its thread");
        }
    }
    if let Err(err) = state
        .store
        .finish_bot_run(&run.id, status, summary.as_deref(), error.as_deref())
        .await
    {
        tracing::warn!(error = %err, run_id = %run.id, "could not finish a bot run");
        return;
    }
    match state.store.record_bot_run_result(&bot.id, failed).await {
        Ok(failure) if failure.paused_now => {
            notify_owner(
                &state,
                NewNotification {
                    source_kind: NotificationSourceKind::Bot,
                    source_id: Some(bot.id.clone()),
                    level: NotificationLevel::Attention,
                    title: format!("{} was paused", bot.name),
                    body: Some(format!(
                        "It failed {} runs in a row. Open the knight to resume it.",
                        failure.consecutive_failures
                    )),
                    actions: vec![NotificationAction::OpenBot {
                        bot_id: bot.id.clone(),
                    }],
                    sound: None,
                },
            )
            .await;
        }
        Ok(_) => {}
        Err(err) => {
            tracing::warn!(error = %err, bot_id = %bot.id, "could not record a bot run result");
        }
    }

    publish_finished(&state, &run, status);
    Box::pin(crate::bot_assignments::on_run_finished(
        &state,
        &run,
        status,
        summary.as_deref(),
        error.as_deref(),
    ))
    .await;
    drain_bot_queue(&state, &bot.id).await;
}

/// What is left to do about a resumed run's interrupted outside actions.
enum Settled {
    /// Nothing is open. The text tells the agent what was decided since its last turn; empty when
    /// nothing was.
    Go(String),
    Waiting,
}

/// Finds the outside actions the last shutdown cut off, lets the knight look for proof that one
/// went through, and asks the owner about whatever stays unknown. Nothing is sent again here.
async fn settle_uncertain_actions(
    state: &Arc<DaemonState>,
    bot: &Bot,
    request: &mut BotRunRequest,
    thread: &Thread,
    run: &BotRun,
) -> Settled {
    let Some(actions) = find_uncertain_actions(state, run, &thread.id).await else {
        // Without the record a repeat could not be prevented, so the run does not go on.
        return Settled::Waiting;
    };
    if let [action] = actions
        .iter()
        .filter(|action| action.status.is_open())
        .collect::<Vec<_>>()
        .as_slice()
        && action.status == UncertainStatus::Found
        && refuses_repeats(bot, request, thread)
    {
        let original = std::mem::replace(&mut request.prompt, look_for_proof_prompt(action));
        let event = request.event.take();
        let found = run_turn(state, bot, request, thread, run).await;
        request.prompt = original;
        request.event = event;
        if state
            .shutting_down
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Settled::Waiting;
        }
        if let RunOutcome::Replied(text) = found
            && says_confirmed(&text)
            && let Err(err) = state
                .store
                .settle_uncertain_action(action, UncertainStatus::Confirmed, None)
                .await
        {
            tracing::warn!(error = %err, "could not record a confirmed action");
        }
    }
    let Some(actions) = uncertain_actions(state, &run.id).await else {
        return Settled::Waiting;
    };
    if ask_about_open(state, bot, &actions).await {
        return Settled::Waiting;
    }
    let last_turn_at = match state.store.get_thread(&thread.id).await {
        Ok(Thread {
            latest_turn_started_at_ms: Some(at),
            ..
        }) => at,
        _ => 0,
    };
    let undelivered = actions
        .iter()
        .any(|action| action.resolved_at_ms.is_some_and(|at| at >= last_turn_at));
    // After another interruption the agent is told again, even though it heard it once.
    if !undelivered && thread.latest_turn_status == Some(TurnStatus::Completed) {
        return Settled::Go(String::new());
    }
    Settled::Go(actions.iter().map(decision_note).collect())
}

/// Asks the owner about every action of the run that is still open; whether there was one.
async fn ask_about_open(state: &Arc<DaemonState>, bot: &Bot, actions: &[UncertainAction]) -> bool {
    let mut waiting = false;
    for action in actions.iter().filter(|action| action.status.is_open()) {
        waiting = true;
        if let Err(message) = ask_owner(state, bot, action).await {
            tracing::error!(error = %message, "could not ask about an uncertain action");
        }
    }
    if waiting {
        state.automation_hub.publish(HubEvent::BotsChanged);
    }
    waiting
}

/// For a run that may not go on: asks about what it left uncertain, without waking the knight.
/// Whether the run now waits for the owner.
pub(crate) async fn ask_about_uncertain_actions(
    state: &Arc<DaemonState>,
    bot: &Bot,
    run: &BotRun,
) -> bool {
    let Some(thread_id) = run.thread_id.as_deref() else {
        return false;
    };
    match find_uncertain_actions(state, run, thread_id).await {
        Some(actions) => ask_about_open(state, bot, &actions).await,
        None => true,
    }
}

/// Records what the last shutdown cut off, then reads every interrupted action of the run.
async fn find_uncertain_actions(
    state: &Arc<DaemonState>,
    run: &BotRun,
    thread_id: &str,
) -> Option<Vec<UncertainAction>> {
    let started_at_ms = run
        .started_at
        .parse::<jiff::Timestamp>()
        .map_or(0, jiff::Timestamp::as_millisecond);
    if let Err(err) = state
        .store
        .record_uncertain_actions(&run.id, thread_id, started_at_ms)
        .await
    {
        tracing::error!(error = %err, run_id = %run.id, "could not check for uncertain actions");
        return None;
    }
    uncertain_actions(state, &run.id).await
}

async fn uncertain_actions(state: &Arc<DaemonState>, run_id: &str) -> Option<Vec<UncertainAction>> {
    match state.store.uncertain_actions(run_id).await {
        Ok(actions) => Some(actions),
        Err(err) => {
            tracing::error!(error = %err, run_id, "could not read uncertain actions");
            None
        }
    }
}

/// Whether KingsCode sees every call this run's models make, so it can refuse a repeat while the
/// knight looks around. Other agents may act without asking; for them the owner is asked at once.
fn refuses_repeats(bot: &Bot, request: &BotRunRequest, thread: &Thread) -> bool {
    thread.provider == ProviderKind::ClaudeCode
        && model_chain(bot, request.model_override.as_ref())
            .iter()
            .all(|candidate| candidate.agent_id == thread.provider_agent_id)
}

const CONFIRMED: &str = "Confirmed:";

fn says_confirmed(reply: &str) -> bool {
    reply
        .trim_start_matches(|c: char| c.is_whitespace() || c == '*')
        .starts_with(CONFIRMED)
}

fn look_for_proof_prompt(action: &UncertainAction) -> String {
    format!(
        "KingsCode closed while this was on its way, so its result was lost:\n{}\n{}\n\n\
         It may already have worked. Do not do it again, in any form. KingsCode refuses it, and \
         anything else that changes something outside this computer, until this is settled.\n\
         For now only look for proof, with read-only checks that the original assignment allows. \
         Do not go on with the rest of the assignment yet; that comes in the next message.\n\
         If you find proof that it worked, start your reply with \"{CONFIRMED}\" and give the \
         proof. An unanswered or missing lookup is not proof. Otherwise start your reply with \
         \"Not confirmed:\" and tell the user in two or three plain sentences what was sent, \
         that it may already have worked, and what a second attempt could cause. KingsCode asks \
         them what to do right after your reply, so do not list choices.",
        action.what(),
        action.title,
    )
}

/// What the agent must know about one settled action.
fn decision_note(action: &UncertainAction) -> String {
    let decision = match action.status {
        UncertainStatus::Confirmed => "It worked. Do not do it again.",
        UncertainStatus::Declined => {
            "The user chose not to retry it. Do not do it again in any form. Nobody knows whether \
             it worked: say so in your report, and finish only what does not depend on it."
        }
        UncertainStatus::Retry => {
            "The user chose to retry it, knowing that it could happen twice. Do it exactly once, as \
             a single request without automatic retries. This allows nothing else, and the \
             assignment's own limits still apply. If its result is unclear again, report that \
             instead of trying once more."
        }
        UncertainStatus::Retried => {
            "The one retry the user allowed has been used. Do not do it again."
        }
        UncertainStatus::Found | UncertainStatus::Asked => "It is not settled. Do not do it again.",
    };
    format!("\n\nAbout \"{}\": {decision}", action.what())
}

pub(crate) const RETRY: &str = "Retry anyway";
pub(crate) const DO_NOT_RETRY: &str = "Don't retry";
pub(crate) const VERIFY_MYSELF: &str = "I'll verify manually";
pub(crate) const IT_WORKED: &str = "It went through";
pub(crate) const IT_DID_NOT: &str = "It didn't, try again";

/// Puts the choice on the knight's card, once: a restart finds the same question still open.
async fn ask_owner(
    state: &Arc<DaemonState>,
    bot: &Bot,
    action: &UncertainAction,
) -> Result<(), String> {
    if state
        .store
        .get_bot_run(&action.run_id)
        .await
        .is_ok_and(|r| r.assignment_id.is_some())
    {
        let _ = state
            .store
            .set_bot_assignment_step_needs_you_by_run(&action.run_id, true)
            .await;
        state
            .automation_hub
            .publish(HubEvent::BotAssignmentsChanged);
    }
    if let Some(item_id) = action.item_id.as_deref()
        && let Ok(item) = state.store.get_bot_item(item_id).await
        && item.status == BotItemStatus::NeedsYou
    {
        return Ok(());
    }
    let what = action.what();
    let ask = format!(
        "KingsCode closed before I got an answer to this: {what}. It may already have worked, and \
         doing it again could make it happen twice. Should I retry?"
    );
    let item = match state
        .store
        .create_bot_item(
            &bot.id,
            NewBotItem {
                title: first_chars(&format!("Unconfirmed: {what}"), 120),
                done_means: None,
                status: BotItemStatus::NeedsYou,
                question: Some(choice(
                    ask.clone(),
                    &[VERIFY_MYSELF, DO_NOT_RETRY, RETRY],
                    Some(VERIFY_MYSELF),
                )),
                links: vec![BotItemLink::Thread {
                    thread_id: action.thread_id.clone(),
                }],
            },
            "bot",
        )
        .await
    {
        Ok(item) => item,
        Err(err) => return Err(err.to_string()),
    };
    if let Err(err) = state
        .store
        .ask_about_uncertain_action(&action.id, &item.id)
        .await
    {
        return Err(err.to_string());
    }
    if bot.notifications.needs_you {
        notify_owner(
            state,
            NewNotification {
                source_kind: NotificationSourceKind::Bot,
                source_id: Some(bot.id.clone()),
                level: NotificationLevel::Attention,
                title: format!("{} needs you", bot.name),
                body: Some(ask),
                actions: vec![
                    NotificationAction::OpenItem {
                        bot_id: bot.id.clone(),
                        item_id: item.id,
                    },
                    NotificationAction::OpenThread {
                        thread_id: action.thread_id.clone(),
                    },
                ],
                sound: None,
            },
        )
        .await;
    }
    Ok(())
}

/// The chat this run writes to: the home chat when asked for and usable, else a fresh chat. The
/// run records the chat, and a missing home chat is adopted so later runs land in it.
async fn open_run_chat(
    state: &Arc<DaemonState>,
    bot: &Bot,
    request: &BotRunRequest,
    run: &BotRun,
) -> Result<Thread, String> {
    if let Some(id) = run.thread_id.as_deref() {
        return match state.store.get_thread(id).await {
            Ok(thread) if !thread.archived && thread.bot_id.as_deref() == Some(&bot.id) => {
                Ok(thread)
            }
            _ => Err("Knight chat no longer available".into()),
        };
    }
    let target = if let Some(id) = request.target_thread_id.as_deref()
        && let Ok(thread) = state.store.get_thread(id).await
        && !thread.archived
        && match &request.place {
            Some(place) if place.use_worktree => {
                thread.project_id == place.project_id
                    && thread.worktree_path.is_some()
                    && thread.asked_from_thread_id() == place.asked_from.as_deref()
            }
            Some(place) => {
                place.holds(state, &thread)
                    && thread.asked_from_thread_id() == place.asked_from.as_deref()
            }
            None => thread.is_on_bot_page(),
        }
        && thread.bot_id.as_deref() == Some(bot.id.as_str())
        && !matches!(
            thread.status,
            ThreadStatus::Running | ThreadStatus::WaitingApproval
        )
        // A waiting run of this knight may hold the chat already.
        && matches!(
            state.store.is_bot_chat_reserved(&thread.id, &run.id).await,
            Ok(false)
        )
        && !state.agent_manager.is_thread_session_busy(&thread.id).await
    {
        Some(thread)
    } else {
        None
    };
    if let Some(place) = &request.place {
        let thread = if let Some(thread) = target {
            thread
        } else {
            match open_project_chat(state, bot, place, run).await {
                Ok(thread) => thread,
                Err(message) => return Err(message),
            }
        };
        if let Err(err) = state.store.set_bot_run_thread(&run.id, &thread.id).await {
            return Err(err.to_string());
        }
        if request.summoned_by_bot_id.is_some() {
            state.automation_hub.publish(HubEvent::BotMessagesChanged);
        }
        return Ok(thread);
    }
    let home = usable_home_thread(state, bot).await;
    let bot_had_home = home.is_some();
    let thread = match (target, request.runs_in, home) {
        (Some(thread), _, _) | (_, BotRunsIn::HomeChat, Some(thread)) => thread,
        _ => {
            let title = run_title(run);
            match crate::bot_rpc::open_bot_chat(state, bot, Some(title), None).await {
                Ok(thread) => thread,
                Err(err) => return Err(err.message),
            }
        }
    };
    if let Err(err) = state.store.set_bot_run_thread(&run.id, &thread.id).await {
        return Err(err.to_string());
    }
    if request.summoned_by_bot_id.is_some() {
        // The message that woke this run now names its chat.
        state.automation_hub.publish(HubEvent::BotMessagesChanged);
    }
    if !bot_had_home && let Err(err) = state.store.set_bot_home_thread(&bot.id, &thread.id).await {
        return Err(err.to_string());
    }
    Ok(thread)
}

/// The project thread a run works in. Asking a knight again from the same thread carries on the
/// chat it already has there, so it remembers what was said.
async fn open_project_chat(
    state: &Arc<DaemonState>,
    bot: &Bot,
    place: &RunPlace,
    run: &BotRun,
) -> Result<Thread, String> {
    if !place.use_worktree
        && let Some(asked_from) = place.asked_from.as_deref()
    {
        match state
            .store
            .free_bot_chat_asked_from(&bot.id, asked_from)
            .await
        {
            Ok(Some(id)) => match state.store.get_thread(&id).await {
                Ok(thread)
                    if place.holds(state, &thread)
                        && !state.agent_manager.is_thread_session_busy(&thread.id).await =>
                {
                    return Ok(thread);
                }
                Ok(_) => {}
                Err(err) => return Err(err.to_string()),
            },
            Ok(None) => {}
            Err(err) => return Err(err.to_string()),
        }
    }
    let title = match run.subject.as_deref() {
        Some(subject) if !subject.trim().is_empty() => one_line(subject),
        _ => bot.name.clone(),
    };
    match crate::bot_rpc::open_bot_chat(state, bot, Some(title), Some(place)).await {
        Ok(thread) => Ok(thread),
        Err(err) => Err(err.message),
    }
}

/// The bot's home chat, when it still exists and was not archived.
async fn usable_home_thread(state: &Arc<DaemonState>, bot: &Bot) -> Option<Thread> {
    let Some(id) = bot.home_thread_id.as_deref() else {
        return None;
    };
    match state.store.get_thread(id).await {
        Ok(thread) if !thread.archived => Some(thread),
        _ => None,
    }
}

/// A run's new chat title: what it is about and when it started, in local time.
fn run_title(run: &BotRun) -> String {
    let what = match run.subject.as_deref() {
        Some(subject) => subject,
        None => "Run",
    };
    format!("{what} · {}", jiff::Zoned::now().strftime("%Y-%m-%d %H:%M"))
}

/// How long a run whose every model is at its usage limit may wait for the first reset.
const MAX_LIMIT_WAIT_MS: i64 = 6 * 3_600_000;
/// How long after a reset the run tries again, so the limit has really reset.
const LIMIT_RESET_GRACE_MS: i64 = 30_000;
/// How long an agent counts as limited when its limit gave no reset time.
const UNKNOWN_RESET_MS: i64 = 15 * 60_000;
/// What a backup model is told when it takes over a run.
const BACKUP_TAKEOVER_PROMPT: &str = "The previous model hit its usage limit before it finished. \
Carry on with the task from where it stopped.";

/// One model a run may use: the bot's main model or one of its backups.
struct Candidate<'a> {
    selection: &'a TaskModelSelection,
    agent_id: String,
    backup: bool,
}

/// The models a run tries, in order: the temporary override (if given), then the bot's saved
/// main model, then each backup. Repeats of an earlier agent and model are left out.
fn model_chain<'a>(
    bot: &'a Bot,
    model_override: Option<&'a TaskModelSelection>,
) -> Vec<Candidate<'a>> {
    let mut chain: Vec<Candidate<'a>> = Vec::new();
    let has_override = match model_override {
        Some(selection) => !selection.resolved_agent_id().trim().is_empty(),
        None => false,
    };
    let primary: Option<(&'a TaskModelSelection, bool)> = if has_override {
        model_override.map(|selection| (selection, false))
    } else {
        None
    };
    let all = primary
        .into_iter()
        .chain(std::iter::once((&bot.model_selection, has_override)))
        .chain(
            bot.fallback
                .models
                .iter()
                .map(|selection| (selection, true)),
        );
    for (selection, backup) in all {
        let agent_id = selection.resolved_agent_id();
        if agent_id.trim().is_empty() {
            continue;
        }
        let repeat = chain.iter().any(|earlier| {
            earlier.agent_id == agent_id && earlier.selection.model == selection.model
        });
        if !repeat {
            chain.push(Candidate {
                selection,
                agent_id,
                backup,
            });
        }
    }
    chain
}

/// How one turn on one model ended.
enum Attempt {
    /// The turn finished; this is the assistant's last message, empty when it had none.
    Replied(String),
    /// The model hit its usage limit; the limit resets at this time (epoch ms) when known.
    Limited(Option<i64>),
    /// The turn could not do its work; this text says why.
    Failed(String),
}

/// The key a candidate's remembered limit is kept under: its agent and model. Some limits cover
/// one model only (a weekly limit on the largest model, say), so another model of the same
/// agent is still worth trying.
fn limit_key(candidate: &Candidate<'_>) -> String {
    match candidate.selection.model.as_deref() {
        Some(model) => format!("{}\u{0}{model}", candidate.agent_id),
        None => candidate.agent_id.clone(),
    }
}

/// When `candidate`'s remembered usage limit resets, while it has not yet.
fn known_limit(state: &DaemonState, candidate: &Candidate<'_>, now_ms: i64) -> Option<i64> {
    let key = limit_key(candidate);
    let mut limits = state.bot_agent_limits.lock();
    match limits.get(&key).copied() {
        Some(reset_at_ms) if reset_at_ms > now_ms => Some(reset_at_ms),
        Some(_) => {
            limits.remove(&key);
            None
        }
        None => None,
    }
}

/// Remembers that `candidate` is limited until `reset_at_ms`, and returns that time.
fn remember_limit(state: &DaemonState, candidate: &Candidate<'_>, reset_at_ms: Option<i64>) -> i64 {
    let until = match reset_at_ms {
        Some(reset_at_ms) => reset_at_ms,
        None => crate::now_ms().saturating_add(UNKNOWN_RESET_MS),
    };
    state
        .bot_agent_limits
        .lock()
        .insert(limit_key(candidate), until);
    until
}

/// Sends the run's prompt and waits for its turn, on the bot's main model with its reasoning
/// level. When that model is at its usage limit the run moves to the next backup, which picks up
/// the conversation; when every model is limited it waits for the first reset (if the bot allows
/// it and the reset is near) and tries once more. The thread is marked as automation-started,
/// so no turn of the run can trigger another automation.
async fn run_turn(
    state: &Arc<DaemonState>,
    bot: &Bot,
    request: &BotRunRequest,
    thread: &Thread,
    run: &BotRun,
) -> RunOutcome {
    let thread = match state.store.get_thread(&thread.id).await {
        Ok(thread) => thread,
        Err(err) => return RunOutcome::Failed(format!("The chat is unavailable: {err}")),
    };
    if matches!(
        thread.status,
        ThreadStatus::Running | ThreadStatus::WaitingApproval
    ) {
        return RunOutcome::Failed("The chat is busy.".to_string());
    }

    let chain = model_chain(bot, request.model_override.as_ref());
    if chain.is_empty() {
        return RunOutcome::Failed("The knight has no model to run on.".to_string());
    }
    let mut full_prompt = match request.asked.as_deref() {
        // The user's words follow as the message itself, so the hidden part leaves them out.
        Some(asked) if asked.trim() == request.prompt.trim() => {
            build_run_prompt("", request.event.as_ref())
        }
        _ => build_run_prompt(&request.prompt, request.event.as_ref()),
    };
    let workspace = match (&request.project_context, &request.place) {
        (Some((name, _)), Some(place)) => place.folder.as_ref().map(|folder| (name, folder)),
        (Some((name, path)), None) => Some((name, path)),
        (None, _) => None,
    };
    if let Some((project_name, workspace_path)) = workspace {
        full_prompt.push_str(&format!(
            "\n\n<kingscode-context>\nproject: {}\nworkspace: {}\nYou were summoned from this project. You may read or create artifacts in `{}` when relevant to the task, while keeping your own notes and guides in your home folder.\n</kingscode-context>",
            one_line(project_name),
            plain_path(workspace_path),
            plain_path(workspace_path),
        ));
    }
    let (mut prompt, mut hidden) = match request.asked.as_deref() {
        Some(asked) => (asked.trim().to_string(), Some(full_prompt)),
        None => (full_prompt, None),
    };
    let assignment = hidden.clone();
    let mut current_agent = thread.provider_agent_id.clone();
    let mut waited = false;
    loop {
        let mut earliest_reset: Option<i64> = None;
        let mut last_failure: Option<String> = None;
        for candidate in &chain {
            if assignment_cancelled(state, run).await {
                return RunOutcome::Failed("The assignment was cancelled.".to_string());
            }
            if let Some(reset_at_ms) = known_limit(state, candidate, crate::now_ms()) {
                earliest_reset = Some(earliest(earliest_reset, reset_at_ms));
                continue;
            }
            if candidate.agent_id != current_agent {
                // The hidden preamble is not part of the conversation a new agent is handed, so
                // the bot's instructions go with it again.
                rearm_preamble(state, bot, &thread.id).await;
                hidden.clone_from(&assignment);
            }
            if let Some(text) = hidden.take()
                && let Err(err) = state
                    .store
                    .add_to_thread_pending_preamble(&thread.id, text.trim())
                    .await
            {
                return RunOutcome::Failed(format!("The assignment could not be saved: {err}"));
            }
            if let Err(err) = state
                .store
                .set_bot_run_model(
                    &run.id,
                    &candidate.agent_id,
                    candidate.selection.model.as_deref(),
                    candidate.backup,
                )
                .await
            {
                tracing::warn!(error = %err, run_id = %run.id, "could not record a bot run's model");
            }
            state.automation_hub.publish(HubEvent::BotsChanged);
            let attempt = attempt_turn(
                state,
                bot,
                &thread.id,
                prompt.clone(),
                candidate,
                run.collab_depth,
            )
            .await;
            current_agent = candidate.agent_id.clone();
            match attempt {
                Attempt::Replied(text) => return RunOutcome::Replied(text),
                // The main model failing for any reason but a limit is the run's failure; a
                // backup that cannot run leaves the next backup to try.
                Attempt::Failed(message) if !candidate.backup => {
                    return RunOutcome::Failed(message);
                }
                Attempt::Failed(message) => {
                    tracing::warn!(bot_id = %bot.id, agent_id = %candidate.agent_id, error = %message, "a bot's backup model could not run");
                    last_failure = Some(message);
                }
                Attempt::Limited(reset_at_ms) => {
                    let until = remember_limit(state, candidate, reset_at_ms);
                    earliest_reset = Some(earliest(earliest_reset, until));
                    prompt = BACKUP_TAKEOVER_PROMPT.to_string();
                }
            }
        }

        let Some(reset_at_ms) = earliest_reset else {
            return RunOutcome::Failed(match last_failure {
                Some(message) => message,
                None => "The knight's models could not run.".to_string(),
            });
        };
        let wait_ms = reset_at_ms
            .saturating_add(LIMIT_RESET_GRACE_MS)
            .saturating_sub(crate::now_ms())
            .max(0);
        if waited || !bot.fallback.wait_for_reset || wait_ms > MAX_LIMIT_WAIT_MS {
            return RunOutcome::Failed(limited_message(chain.len(), reset_at_ms));
        }
        // The run resumes the chat itself, so the daemon's own resume of limited chats stays out.
        opt_out_of_auto_resume(state, &thread.id).await;
        let wait = match u64::try_from(wait_ms) {
            Ok(wait_ms) => Duration::from_millis(wait_ms),
            Err(_) => Duration::ZERO,
        };
        if !wait_for_reset(state, run, wait).await {
            return RunOutcome::Failed("The assignment was cancelled.".to_string());
        }
        waited = true;
        prompt = crate::usage_limit_resume::USAGE_LIMIT_CONTINUATION_PROMPT.to_string();
    }
}

/// Starts one turn on `candidate` and waits for it to end.
async fn attempt_turn(
    state: &Arc<DaemonState>,
    bot: &Bot,
    thread_id: &str,
    prompt: String,
    candidate: &Candidate<'_>,
    collab_depth: i64,
) -> Attempt {
    // Subscribe before the turn starts, so its end cannot be missed.
    let mut ends = crate::turn_wait::subscribe(&state.store);
    state.steered_bot_turns.lock().remove(thread_id);
    // Mark the thread first: the turn's id is only known once the send returns, and a turn that
    // ends before then must still not trigger automations.
    state.automation_hub.begin_starting(thread_id);
    let sent = state
        .agent_manager
        .send_turn_on_agent(
            thread_id,
            prompt,
            Vec::new(),
            candidate.selection.model.clone(),
            candidate.selection.config_values(),
            None,
            None,
            None,
            Some(candidate.agent_id.clone()),
        )
        .await;
    let mut turn_id = match sent {
        Ok(turn) => {
            state.automation_hub.note_caused_turn(&turn.id);
            note_turn_depth(state, thread_id, &turn.id, collab_depth);
            turn.id
        }
        Err(err) => {
            state.automation_hub.finish_starting(thread_id);
            return Attempt::Failed(err.to_string());
        }
    };
    state.automation_hub.finish_starting(thread_id);

    let seconds = bot.limits.max_runtime_seconds.clamp(60, 21_600);
    let timeout = match u64::try_from(seconds) {
        Ok(seconds) => Duration::from_secs(seconds),
        Err(_) => Duration::from_secs(21_600),
    };
    let end = loop {
        let end = crate::turn_wait::wait_for_turn_end(&state.store, ends, &turn_id, timeout).await;
        if !matches!(
            end,
            crate::turn_wait::TurnEnd::Failed | crate::turn_wait::TurnEnd::TimedOut
        ) {
            ends = crate::turn_wait::subscribe(&state.store);
            if let Some(next) = steered_turn(state, thread_id, &turn_id).await {
                state.automation_hub.note_caused_turn(&next);
                note_turn_depth(state, thread_id, &next, collab_depth);
                turn_id = next;
                continue;
            }
        }
        break end;
    };
    state.steered_bot_turns.lock().remove(thread_id);
    if end == crate::turn_wait::TurnEnd::Failed
        && let Some(reset_at_ms) = usage_limit_of(state, thread_id, &turn_id).await
    {
        return Attempt::Limited(reset_at_ms);
    }
    if !end.succeeded() {
        return Attempt::Failed(end.describe().to_string());
    }
    match state.store.latest_assistant_message_text(thread_id).await {
        Ok(Some(text)) => Attempt::Replied(text),
        Ok(None) => Attempt::Replied(String::new()),
        Err(err) => Attempt::Failed(format!("The reply could not be read: {err}")),
    }
}

/// `Some(reset time)` when `turn_id` ended on a usage limit; the inner value is `None` when the
/// agent gave no reset time.
async fn usage_limit_of(
    state: &Arc<DaemonState>,
    thread_id: &str,
    turn_id: &str,
) -> Option<Option<i64>> {
    match state.store.get_thread(thread_id).await {
        Ok(thread) => match thread.usage_limit.as_deref() {
            Some(limit) if limit.turn_id == turn_id => Some(limit.reset_at_ms),
            _ => None,
        },
        Err(_) => None,
    }
}

/// Remembers how many hops deep the turn now running on `thread_id` is.
fn note_turn_depth(state: &DaemonState, thread_id: &str, turn_id: &str, collab_depth: i64) {
    let mut depths = state.bot_turn_depths.lock();
    if collab_depth > 0 {
        depths.insert(thread_id.to_string(), (turn_id.to_string(), collab_depth));
    } else {
        depths.remove(thread_id);
    }
}

/// How many agent-to-agent hops led to the work now running on `thread_id`; 0 when a person
/// started it. A summoned turn keeps its depth until it ends, even after its run timed out.
pub(crate) async fn collab_depth_of_thread(
    state: &Arc<DaemonState>,
    thread_id: &str,
) -> Result<i64, String> {
    let run_depth = match state.store.active_bot_run_for_thread(thread_id).await {
        Ok(Some(run)) => run.collab_depth,
        Ok(None) => 0,
        Err(err) => return Err(err.to_string()),
    };
    let noted = state.bot_turn_depths.lock().get(thread_id).cloned();
    let Some((turn_id, turn_depth)) = noted else {
        return Ok(run_depth);
    };
    let running = match state.store.get_turn(&turn_id).await {
        Ok(Some(turn)) => turn.status == TurnStatus::Running,
        Ok(None) => false,
        Err(err) => return Err(err.to_string()),
    };
    if running {
        return Ok(run_depth.max(turn_depth));
    }
    let mut depths = state.bot_turn_depths.lock();
    if depths
        .get(thread_id)
        .is_some_and(|(noted, _)| *noted == turn_id)
    {
        depths.remove(thread_id);
    }
    Ok(run_depth)
}

/// Primes the chat's next turn with the bot's preamble again, logging when it cannot.
pub(crate) async fn rearm_preamble(state: &Arc<DaemonState>, bot: &Bot, thread_id: &str) {
    let home = std::path::Path::new(&bot.home_path);
    let folder = match state.store.get_thread(thread_id).await {
        Ok(thread) => thread.worktree_path,
        Err(_) => None,
    };
    let preamble =
        match crate::bot_rpc::bot_preamble_text(state, bot, home, folder.as_deref()).await {
            Ok(preamble) => preamble,
            Err(err) => {
                tracing::warn!(error = %err, bot_id = %bot.id, "could not read a bot's preamble");
                return;
            }
        };
    if let Err(err) = state
        .store
        .set_thread_pending_preamble(thread_id, Some(&preamble))
        .await
    {
        tracing::warn!(error = %err, bot_id = %bot.id, "could not prime a bot chat's preamble");
    }
}

/// Tells the daemon's resume of limited chats to leave this chat's current limit alone.
async fn opt_out_of_auto_resume(state: &Arc<DaemonState>, thread_id: &str) {
    let thread = match state.store.get_thread(thread_id).await {
        Ok(thread) => thread,
        Err(_) => return,
    };
    let Some(limit) = thread.usage_limit.as_deref() else {
        return;
    };
    let Some(reset_at_ms) = limit.reset_at_ms else {
        return;
    };
    if let Err(err) = state
        .store
        .set_limit_recovery(thread_id, &limit.turn_id, reset_at_ms, Some(false), None)
        .await
    {
        tracing::warn!(error = %err, thread_id = %thread_id, "could not opt a bot chat out of auto-resume");
    }
}

/// The earlier of a known time and another one.
fn earliest(current: Option<i64>, candidate: i64) -> i64 {
    match current {
        Some(current) => current.min(candidate),
        None => candidate,
    }
}

/// Why a run stopped with every model at its limit, with when the first one resets.
fn limited_message(model_count: usize, reset_at_ms: i64) -> String {
    let when = match jiff::Timestamp::from_millisecond(reset_at_ms) {
        Ok(timestamp) => timestamp
            .to_zoned(jiff::tz::TimeZone::system())
            .strftime("%Y-%m-%d %H:%M")
            .to_string(),
        Err(_) => "later".to_string(),
    };
    if model_count > 1 {
        format!(
            "Every model this knight can use is at its usage limit. The first resets at {when}."
        )
    } else {
        format!(
            "The knight's model is at its usage limit until {when}. Add a backup model to keep it working."
        )
    }
}

/// Adds one notification, logging rather than failing the run when the inbox write fails.
async fn notify_owner(state: &Arc<DaemonState>, input: NewNotification) {
    if let Err(err) = crate::notifications::notify(state, input).await {
        tracing::warn!(error = %err, "failed to post a bot notification");
    }
}

/// The actions for a notification about a run: open its chat, when the run got one.
fn open_thread_actions(thread_id: Option<&str>) -> Vec<NotificationAction> {
    match thread_id {
        Some(thread_id) => vec![NotificationAction::OpenThread {
            thread_id: thread_id.to_string(),
        }],
        None => Vec::new(),
    }
}

/// The journal word for a run's status.
fn status_word(status: BotRunStatus) -> &'static str {
    match status {
        BotRunStatus::Queued => "queued",
        BotRunStatus::Running => "running",
        BotRunStatus::Done => "done",
        BotRunStatus::Quiet => "quiet",
        BotRunStatus::Failed => "failed",
        BotRunStatus::Cancelled => "cancelled",
    }
}

/// `text` cut to at most `max_chars` characters, never splitting one.
fn first_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

/// A folder as people write it, on one line: Windows also has a long form, `\\?\C:\dir`.
fn plain_path(path: &str) -> String {
    one_line(&dunce::simplified(std::path::Path::new(path)).to_string_lossy())
}

/// `text` on one line, so a multi-line prompt cannot break a journal entry.
fn one_line(text: &str) -> String {
    text.replace(['\n', '\r'], " ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn selection(agent_id: &str, model: Option<&str>) -> TaskModelSelection {
        TaskModelSelection {
            agent_id: agent_id.to_string(),
            instance_id: None,
            model: model.map(str::to_string),
            options: None,
        }
    }

    fn chain_of(bot: &Bot) -> Vec<(String, Option<String>, bool)> {
        model_chain(bot, None)
            .iter()
            .map(|candidate| {
                (
                    candidate.agent_id.clone(),
                    candidate.selection.model.clone(),
                    candidate.backup,
                )
            })
            .collect()
    }

    #[test]
    fn a_run_override_leads_the_chain_and_keeps_saved_model_as_backup() {
        let mut bot = crate::bot_preamble::tests::sample_bot();
        bot.fallback.models = vec![selection("opencode", None)];
        let override_sel = selection("codex", Some("gpt-5"));
        let result: Vec<_> = model_chain(&bot, Some(&override_sel))
            .iter()
            .map(|candidate| {
                (
                    candidate.agent_id.clone(),
                    candidate.selection.model.clone(),
                    candidate.backup,
                )
            })
            .collect();
        assert_eq!(
            result,
            vec![
                ("codex".to_string(), Some("gpt-5".to_string()), false),
                ("claude".to_string(), None, true),
                ("opencode".to_string(), None, true),
            ]
        );
        // Same model as default deduplicates cleanly.
        let same_sel = selection("claude", None);
        let deduped: Vec<_> = model_chain(&bot, Some(&same_sel))
            .iter()
            .map(|candidate| {
                (
                    candidate.agent_id.clone(),
                    candidate.selection.model.clone(),
                    candidate.backup,
                )
            })
            .collect();
        assert_eq!(
            deduped,
            vec![
                ("claude".to_string(), None, false),
                ("opencode".to_string(), None, true),
            ]
        );
        // Saved bot model is unchanged.
        assert_eq!(bot.model_selection.agent_id, "claude");
        assert_eq!(bot.model_selection.model, None);
    }

    #[test]
    fn the_chain_is_the_main_model_then_each_backup() {
        let mut bot = crate::bot_preamble::tests::sample_bot();
        bot.fallback.models = vec![
            selection("codex", Some("gpt-5")),
            selection("opencode", None),
        ];
        assert_eq!(
            chain_of(&bot),
            vec![
                ("claude".to_string(), None, false),
                ("codex".to_string(), Some("gpt-5".to_string()), true),
                ("opencode".to_string(), None, true),
            ]
        );
    }

    #[test]
    fn a_backup_that_repeats_a_model_or_names_no_agent_is_skipped() {
        let mut bot = crate::bot_preamble::tests::sample_bot();
        bot.fallback.models = vec![
            selection("claude", None),
            selection("", Some("x")),
            selection("claude", Some("claude-haiku")),
        ];
        assert_eq!(
            chain_of(&bot),
            vec![
                ("claude".to_string(), None, false),
                ("claude".to_string(), Some("claude-haiku".to_string()), true),
            ]
        );
    }

    #[test]
    fn the_limit_message_suggests_a_backup_only_without_one() {
        assert!(limited_message(1, 0).contains("Add a backup model"));
        assert!(limited_message(2, 0).starts_with("Every model"));
    }
}
