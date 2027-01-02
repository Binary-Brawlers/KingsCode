//! The `bots.*` RPCs: creating, editing and deleting bots, their home files, and their chats.
//!
//! A bot is a store row plus a home folder, so every mutation here keeps those two in step:
//! creating a bot makes its folder and its first chat, and deleting one archives its chats before
//! retiring the folder. Clients subscribe on topic `bots` and re-read the list on `BotsChanged`.

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use kingscode_core::{AutomationRecord, BotChatShown, BotItemPatch, BotPatch, NewBot};
use kingscode_protocol::{
    AutomationAction, AutomationRunNowInput, AutomationUpsertInput, Bot,
    BotAssignmentArtifactMutationResult, BotAssignmentAttachArtifactInput, BotAssignmentGetInput,
    BotAssignmentMutationResult, BotAssignmentReadArtifactInput, BotAssignmentsListInput,
    BotAssignmentsListResult, BotChatsListInput, BotChatsListResult, BotChatsNewInput,
    BotChatsNewResult, BotCreateInput, BotDeleteInput, BotDeleteResult, BotDiscoverableSkill,
    BotEventTrigger, BotEventTriggerDeleteInput, BotEventTriggerDeleteResult,
    BotEventTriggerMutationResult, BotEventTriggerRunNowInput, BotEventTriggerUpsertInput,
    BotEventTriggersListInput, BotEventTriggersListResult, BotFallback, BotHomeFile,
    BotItemAnswerInput, BotItemCommentInput, BotItemMutationResult, BotItemSetStatusInput,
    BotItemShowInput, BotItemShowResult, BotItemStatus, BotItemsListInput, BotItemsListResult,
    BotKnowledgeAddFileInput, BotKnowledgeAddFolderInput, BotKnowledgeAddLinkInput,
    BotKnowledgeDeleteInput, BotKnowledgeDeleteResult, BotKnowledgeKind, BotKnowledgeListInput,
    BotKnowledgeListResult, BotKnowledgeMutationResult, BotKnowledgeReadPreviewInput,
    BotKnowledgeUpdateInput, BotListResult, BotMessagesListInput, BotMessagesListResult,
    BotMutationResult, BotReadHomeInput, BotReadHomeResult, BotResultsTo, BotRunNowInput,
    BotRunNowResult, BotRunsForThreadInput, BotRunsForThreadResult, BotRunsIn, BotRunsListInput,
    BotRunsListResult, BotSchedule, BotScheduleDeleteInput, BotScheduleDeleteResult,
    BotScheduleMutationResult, BotScheduleRunNowInput, BotScheduleUpsertInput,
    BotSchedulesListInput, BotSchedulesListResult, BotSetPausedInput, BotSkill,
    BotSkillCatalogInput, BotSkillCatalogResult, BotSkillCompanionFile, BotSkillDeleteInput,
    BotSkillDeleteResult, BotSkillImportPreview, BotSkillImportToBotInput,
    BotSkillImportToBotResult, BotSkillPreviewImportInput, BotSkillWriteInput, BotSkillWriteResult,
    BotSkillsListInput, BotSkillsListResult, BotSummariesListInput, BotSummariesListResult,
    BotSummarySnapshot, BotTemplatesResult, BotUpdateInput, BotWriteHomeInput, BotWriteHomeResult,
    InteractionMode, RpcError, RuntimeMode, ScheduledTaskUpsertInput, TaskModelSelection,
    TaskThreadMode, Thread, ThreadCreateParams, WorkspaceMode,
};
use serde::Serialize;
use serde_json::Value;
use tokio::io::AsyncReadExt;
use tokio::sync::mpsc;

use crate::DaemonState;
use crate::automation_hub::HubEvent;
use crate::ws::{WsOutbound, map_core_error};

/// The topic a subscribed client receives bot-list snapshots on.
pub const TOPIC_BOTS: &str = "bots";

/// The topic a subscribed client receives inter-agent collaboration message snapshots on.
pub const TOPIC_BOT_MESSAGES: &str = "bot_messages";

/// How many inter-agent messages `bots.messages.list` returns when the caller names no limit.
const DEFAULT_MESSAGES_LIMIT: i64 = 40;

/// How many runs `bots.runs.list` returns when the caller names no limit.
const DEFAULT_RUNS_LIMIT: i64 = 50;

/// How much text an item comment or answer may carry.
const MAX_ITEM_BODY_CHARS: usize = 4_000;

/// The prompt for `bots.runNow` when the caller does not write one.
const DEFAULT_RUN_NOW_PROMPT: &str = "This is a manual run. Do what your SOUL.md says you do when \
                                       you wake up, then report briefly.";

const TOPIC_BOT_SUMMARIES: &str = "bot_summaries";
const TOPIC_BOT_ASSIGNMENTS: &str = "bot_assignments";

macro_rules! rpc_value {
    ($expr:expr) => {
        match $expr {
            Ok(v) => v,
            Err(e) => return Err(e),
        }
    };
}

async fn summaries(
    state: &Arc<DaemonState>,
    input: BotSummariesListInput,
) -> Result<Value, RpcError> {
    let bots = rpc_value!(bots_snapshot(state).await).bots;
    let mut summaries: Vec<_> = bots
        .into_iter()
        .map(|b| BotSummarySnapshot {
            bot_id: b.id,
            runs: vec![],
            items: vec![],
            schedules: vec![],
            triggers: vec![],
        })
        .collect();
    let mut by_id: std::collections::HashMap<_, _> = summaries
        .iter_mut()
        .map(|s| (s.bot_id.clone(), s))
        .collect();
    for run in rpc_value!(
        state
            .store
            .list_recent_bot_runs_all(match input.runs_limit {
                Some(v) => v,
                None => 5,
            })
            .await
            .map_err(map_core_error)
    ) {
        if let Some(s) = by_id.get_mut(&run.bot_id) {
            s.runs.push(run)
        }
    }
    for item in rpc_value!(
        state
            .store
            .list_open_bot_items_all()
            .await
            .map_err(map_core_error)
    ) {
        if let Some(s) = by_id.get_mut(&item.bot_id) {
            s.items.push(item)
        }
    }
    for task in rpc_value!(
        state
            .store
            .list_all_bot_scheduled_tasks()
            .await
            .map_err(map_core_error)
    ) {
        if let Some(s) = task.bot_id.as_ref().and_then(|id| by_id.get_mut(id)) {
            s.schedules.push(schedule_from_record(task))
        }
    }
    for record in rpc_value!(
        state
            .store
            .list_all_bot_automations()
            .await
            .map_err(map_core_error)
    ) {
        if let Some(s) = record.bot_id.as_ref().and_then(|id| by_id.get_mut(id))
            && let Some(trigger) = event_trigger_from_record(record)
        {
            s.triggers.push(trigger)
        }
    }
    serialize(BotSummariesListResult { summaries })
}

async fn assignments(
    state: &Arc<DaemonState>,
    input: BotAssignmentsListInput,
) -> Result<Value, RpcError> {
    let filter = kingscode_core::BotAssignmentFilter {
        project_id: input.project_id,
        source_thread_id: input.source_thread_id,
        source_scope_key: input.source_scope_key,
        include_closed: input.include_closed == Some(true),
    };
    let assignments = rpc_value!(
        state
            .store
            .list_bot_assignments(
                filter,
                match input.limit {
                    Some(v) => v,
                    None => 50,
                }
            )
            .await
            .map_err(map_core_error)
    );
    serialize(BotAssignmentsListResult { assignments })
}

async fn assignment_rpc(
    state: &Arc<DaemonState>,
    method: &str,
    params: Value,
) -> Result<Value, RpcError> {
    use crate::bot_assignments as engine;
    let assignment = match method {
        "bots.assignments.get" => {
            let input: BotAssignmentGetInput = rpc_value!(parse(params));
            rpc_value!(
                state
                    .store
                    .get_bot_assignment(&input.id)
                    .await
                    .map_err(map_core_error)
            )
        }
        "bots.assignments.create" => rpc_value!(
            Box::pin(engine::create_and_start_assignment(
                state,
                rpc_value!(parse(params))
            ))
            .await
            .map_err(invalid_params)
        ),
        "bots.assignments.steer" => rpc_value!(
            Box::pin(engine::steer_assignment(state, rpc_value!(parse(params))))
                .await
                .map_err(invalid_params)
        ),
        "bots.assignments.retryStep" => rpc_value!(
            Box::pin(engine::retry_assignment_step(
                state,
                rpc_value!(parse(params))
            ))
            .await
            .map_err(invalid_params)
        ),
        "bots.assignments.cancel" => rpc_value!(
            Box::pin(engine::cancel_assignment(state, rpc_value!(parse(params))))
                .await
                .map_err(invalid_params)
        ),
        "bots.assignments.readArtifact" => {
            let input: BotAssignmentReadArtifactInput = rpc_value!(parse(params));
            return serialize(rpc_value!(
                engine::read_artifact_preview(state, &input.assignment_id, &input.artifact_id)
                    .await
            ));
        }
        "bots.assignments.attachArtifact" => {
            let input: BotAssignmentAttachArtifactInput = rpc_value!(parse(params));
            let a = rpc_value!(
                state
                    .store
                    .get_bot_assignment(&input.assignment_id)
                    .await
                    .map_err(map_core_error)
            );
            let file = rpc_value!(
                engine::prepare_artifact(
                    state,
                    engine::ArtifactScope {
                        assignment_id: &a.id,
                        step_id: input.step_id.as_deref(),
                        project: a.project_id.as_deref(),
                        producer: None,
                        run: None,
                        extra_root: None,
                    },
                    input.artifact
                )
                .await
                .map_err(invalid_params)
            );
            let artifact = rpc_value!(
                state
                    .store
                    .attach_bot_assignment_artifact(file)
                    .await
                    .map_err(map_core_error)
            );
            state
                .automation_hub
                .publish(HubEvent::BotAssignmentsChanged);
            return serialize(BotAssignmentArtifactMutationResult { artifact });
        }
        _ => return Err(invalid_params("Unknown assignment method")),
    };
    serialize(BotAssignmentMutationResult { assignment })
}

fn parse<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, RpcError> {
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

fn internal_error(message: String) -> RpcError {
    RpcError {
        code: "internal_error".to_string(),
        message,
    }
}

/// The most backup models a bot may keep.
const MAX_BACKUP_MODELS: usize = 3;

/// Checks a bot's backup models: each names an agent, and there are at most
/// [`MAX_BACKUP_MODELS`].
fn validate_fallback(fallback: BotFallback) -> Result<BotFallback, RpcError> {
    if fallback.models.len() > MAX_BACKUP_MODELS {
        return Err(invalid_params(format!(
            "A knight can keep at most {MAX_BACKUP_MODELS} backup models."
        )));
    }
    if fallback
        .models
        .iter()
        .any(|model| model.resolved_agent_id().trim().is_empty())
    {
        return Err(invalid_params("Each backup model needs an agent."));
    }
    Ok(fallback)
}

pub(crate) fn invalid_params(message: impl Into<String>) -> RpcError {
    RpcError {
        code: "invalid_params".to_string(),
        message: message.into(),
    }
}

/// The folder bot homes live in under the data directory.
fn home_root(state: &Arc<DaemonState>) -> PathBuf {
    crate::bot_home::bots_root(state.store.data_dir())
}

/// Whether `method` is one of this module's.
pub fn handles(method: &str) -> bool {
    method.starts_with("bots.")
}

/// Reads a bot, or the RPC error its missing row maps to.
pub(crate) async fn get_bot(state: &Arc<DaemonState>, id: &str) -> Result<Bot, RpcError> {
    match state.store.get_bot(id, &home_root(state)).await {
        Ok(bot) => Ok(bot),
        Err(err) => Err(map_core_error(err)),
    }
}

/// Deletes a bot row that could not be finished, so no half-made bot is left behind.
///
/// The original error is the one the caller returns; a failed cleanup is only logged.
async fn delete_half_made_bot(state: &Arc<DaemonState>, id: &str) {
    if let Err(err) = state.store.delete_bot(id).await {
        tracing::warn!(error = %err, bot_id = %id, "failed to delete a half-made bot");
    }
}

/// Creates a bot's chat, tagged with the bot id and primed with the hidden preamble: a thread of
/// `place`'s project, or without one a Scratch thread whose working directory is the bot's home.
pub(crate) async fn open_bot_chat(
    state: &Arc<DaemonState>,
    bot: &Bot,
    title: Option<String>,
    place: Option<&crate::bot_runner::RunPlace>,
) -> Result<Thread, RpcError> {
    // `ensure_bot_home` never overwrites the user's edited SOUL.md, so re-running it is safe.
    let home = match crate::bot_home::ensure_bot_home(
        state.store.data_dir(),
        &bot.slug,
        &bot.name,
        &bot.purpose,
    )
    .await
    {
        Ok(home) => home,
        Err(err) => return Err(internal_error(err)),
    };
    let title = match title {
        Some(title) => title,
        None => bot.name.clone(),
    };
    let (project_id, folder) = match place {
        Some(place) => (
            place.project_id.clone(),
            match &place.folder {
                Some(folder) => folder.clone(),
                None => home.to_string_lossy().into_owned(),
            },
        ),
        None => {
            let scratch_root = crate::scratch::scratch_root(state.store.data_dir());
            match state.store.ensure_scratch_project(&scratch_root).await {
                Ok(project) => (project.id, home.to_string_lossy().into_owned()),
                Err(err) => return Err(map_core_error(err)),
            }
        }
    };
    let use_worktree = place.is_some_and(|p| p.use_worktree);
    let params = ThreadCreateParams {
        id: None,
        project_id,
        title: Some(title),
        provider: None,
        provider_agent_id: Some(bot.model_selection.resolved_agent_id()),
        model: bot.model_selection.model.clone(),
        workspace_mode: Some(if use_worktree {
            WorkspaceMode::Worktree
        } else {
            WorkspaceMode::Local
        }),
        runtime_mode: Some(bot.runtime_mode),
        interaction_mode: None,
        branch: None,
        base_ref: if use_worktree {
            place.and_then(|p| p.base_ref.clone())
        } else {
            None
        },
        worktree_path: if use_worktree {
            None
        } else {
            Some(folder.clone())
        },
        start_from_origin: None,
        initial_message: None,
        worktree_submodules: None,
        group: None,
    };
    let thread = match Box::pin(crate::ws::create_thread_internal(state, params, None)).await {
        Ok(thread) => thread,
        Err(err) => return Err(err),
    };
    let preamble_folder = thread.worktree_path.as_deref().or(Some(folder.as_str()));
    let preamble = match bot_preamble_text(state, bot, &home, preamble_folder).await {
        Ok(preamble) => preamble,
        Err(err) => return Err(internal_error(err)),
    };
    match state
        .store
        .assign_thread_to_bot(
            &thread.id,
            &bot.id,
            Some(&preamble),
            match place {
                None => BotChatShown::BotPage,
                Some(place) => match place.asked_from.as_deref() {
                    Some(asked_from) => BotChatShown::AskedFrom(asked_from),
                    None => BotChatShown::Project,
                },
            },
        )
        .await
    {
        Ok(thread) => Ok(thread),
        Err(err) => Err(map_core_error(err)),
    }
}

pub(crate) async fn run_place(
    state: &Arc<DaemonState>,
    source_thread_id: Option<&str>,
    project_id: Option<&str>,
    project_context: Option<&(String, String)>,
) -> Option<crate::bot_runner::RunPlace> {
    let source = match source_thread_id {
        Some(id) => state.store.get_thread(id).await.ok(),
        None => None,
    };
    let beside = match &source {
        Some(thread) => crate::bot_runner::RunPlace::beside(state, thread).await,
        None => None,
    };
    match (project_id, project_context) {
        (Some(project_id), Some((_, root_path))) => Some(match beside {
            Some(place) if place.project_id == project_id => place,
            beside => crate::bot_runner::RunPlace {
                project_id: project_id.to_string(),
                // Scratch is no project of its own, so a knight works from its home there.
                folder: (!crate::scratch::is_scratch_root(state.store.data_dir(), root_path))
                    .then(|| root_path.clone()),
                asked_from: beside.and_then(|place| place.asked_from),
                use_worktree: false,
                base_ref: None,
            },
        }),
        // A chat outside any project, such as a Scratch one, still shows the work asked for in it.
        _ => beside,
    }
}

/// Whether the owner lets `bot` work in a project. No chosen projects means all of them.
pub(crate) fn works_in(bot: &Bot, project_id: &str) -> bool {
    bot.project_ids.is_empty() || bot.project_ids.iter().any(|id| id == project_id)
}

/// Whether the owner lets `bot` work in a run's place. Scratch is no project of its own.
pub(crate) async fn works_at(
    state: &DaemonState,
    bot: &Bot,
    place: &crate::bot_runner::RunPlace,
) -> bool {
    works_in(bot, &place.project_id)
        || state
            .store
            .get_project(&place.project_id)
            .await
            .is_ok_and(|project| {
                crate::scratch::is_scratch_root(state.store.data_dir(), &project.root_path)
            })
}

/// The hidden preamble a bot chat's next turn starts with: who the bot is, from its SOUL.md,
/// MEMORY.md, guides in `skills/`, and references in `knowledge.json`. `folder` is where the chat
/// works.
pub(crate) async fn bot_preamble_text(
    state: &Arc<DaemonState>,
    bot: &Bot,
    home: &Path,
    folder: Option<&str>,
) -> Result<String, String> {
    let workspace = folder.filter(|folder| {
        !crate::bot_home::is_in_bots_root(state.store.data_dir(), Path::new(folder))
    });
    let mut allowed_projects = Vec::with_capacity(bot.project_ids.len());
    for id in &bot.project_ids {
        // A project that was removed since has nothing left to work in.
        if let Ok(project) = state.store.get_project(id).await {
            allowed_projects.push(format!("{} ({})", project.name, project.root_path));
        }
    }
    let soul = match crate::bot_home::read_home_file(home, BotHomeFile::Soul).await {
        Ok(soul) => soul,
        Err(err) => return Err(err),
    };
    let memory = match crate::bot_home::read_home_file(home, BotHomeFile::Memory).await {
        Ok(memory) => memory,
        Err(err) => return Err(err),
    };
    let skills = match crate::bot_home::list_skills(home).await {
        Ok(skills) => skills,
        Err(_) => Vec::new(),
    };
    let knowledge = match crate::bot_home::list_knowledge(home).await {
        Ok(entries) => entries,
        Err(_) => Vec::new(),
    };
    Ok(crate::bot_preamble::build_preamble(
        bot,
        workspace,
        &allowed_projects,
        &soul,
        &memory,
        &skills,
        &knowledge,
    ))
}

/// Recent inter-agent collaboration messages, newest first.
async fn bot_messages_snapshot(
    state: &Arc<DaemonState>,
    bot_id: Option<&str>,
    limit: i64,
) -> Result<BotMessagesListResult, RpcError> {
    let messages = match state.store.list_bot_messages(bot_id, limit).await {
        Ok(messages) => messages,
        Err(err) => return Err(map_core_error(err)),
    };
    Ok(BotMessagesListResult { messages })
}

async fn list_messages(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotMessagesListInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let limit = match input.limit {
        Some(limit) => limit,
        None => DEFAULT_MESSAGES_LIMIT,
    };
    let snapshot = match bot_messages_snapshot(state, input.bot_id.as_deref(), limit).await {
        Ok(snapshot) => snapshot,
        Err(err) => return Err(err),
    };
    serialize(snapshot)
}

/// Every bot, in sidebar order.
async fn bots_snapshot(state: &Arc<DaemonState>) -> Result<BotListResult, RpcError> {
    let bots = match state.store.list_bots(&home_root(state)).await {
        Ok(bots) => bots,
        Err(err) => return Err(map_core_error(err)),
    };
    Ok(BotListResult { bots })
}

/// `bots.templates`: the starter bots the gallery offers, in catalog order.
fn list_templates() -> Result<Value, RpcError> {
    let templates = crate::bot_templates::templates()
        .into_iter()
        .map(|template| template.template)
        .collect();
    serialize(BotTemplatesResult { templates })
}

/// Creates the schedules and event triggers a template ships with, all off. The owner turns on
/// the ones they want in the bot's Triggers tab, so a new bot never wakes up unasked.
async fn create_template_triggers(
    state: &Arc<DaemonState>,
    bot: &Bot,
    template: &crate::bot_templates::Template,
    enabled: &[String],
) -> Result<(), RpcError> {
    let starts_on = |name: &str| enabled.iter().any(|wanted| wanted == name);
    for entry in &template.template.schedules {
        let input = BotScheduleUpsertInput {
            bot_id: bot.id.clone(),
            id: None,
            title: entry.title.clone(),
            prompt: entry.prompt.clone(),
            enabled: starts_on(&entry.title),
            schedule: entry.schedule.clone(),
            runs_in: Some(entry.runs_in),
            results_to: Some(entry.results_to),
        };
        if let Err(err) = save_bot_schedule(state, input).await {
            return Err(err);
        }
    }
    for entry in &template.template.event_triggers {
        let input = BotEventTriggerUpsertInput {
            bot_id: bot.id.clone(),
            id: None,
            name: entry.name.clone(),
            enabled: starts_on(&entry.name),
            trigger: entry.trigger.clone(),
            conditions: Vec::new(),
            prompt: entry.prompt.clone(),
            runs_in: Some(entry.runs_in),
            results_to: Some(entry.results_to),
        };
        let params = match serialize(input) {
            Ok(params) => params,
            Err(err) => return Err(err),
        };
        if let Err(err) = upsert_event_trigger(state, params).await {
            return Err(err);
        }
    }
    Ok(())
}

/// `bots.create`: stores the row, makes the home folder, and opens the bot's first chat. A
/// template also seeds SOUL.md and its skills, and adds its triggers: the ones the owner picked
/// start on, the rest off.
async fn create_bot(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotCreateInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let template = match input.template_id.as_deref() {
        Some(id) => match crate::bot_templates::find_template(id) {
            Some(template) => Some(template),
            None => return Err(invalid_params(format!("Unknown knight template '{id}'."))),
        },
        None => None,
    };
    let root = home_root(state);
    let model_selection = match input.model_selection {
        Some(model_selection) => model_selection,
        None => {
            let settings = match state.store.get_settings().await {
                Ok(settings) => settings,
                Err(err) => return Err(map_core_error(err)),
            };
            TaskModelSelection {
                agent_id: settings.default_agent_id,
                instance_id: None,
                model: None,
                options: None,
            }
        }
    };
    let fallback = match input.fallback {
        Some(fallback) => match validate_fallback(fallback) {
            Ok(fallback) => fallback,
            Err(err) => return Err(err),
        },
        None => BotFallback::default(),
    };
    let runtime_mode = match input.runtime_mode {
        Some(runtime_mode) => runtime_mode,
        None => RuntimeMode::default(),
    };
    let purpose = match input.purpose {
        Some(purpose) => purpose,
        None => match &template {
            Some(template) => template.template.summary.clone(),
            None => String::new(),
        },
    };
    let avatar = match input.avatar {
        Some(avatar) => Some(avatar),
        None => template
            .as_ref()
            .map(|template| template.template.avatar.clone()),
    };
    let project_ids = match input.project_ids {
        Some(project_ids) => project_ids,
        None => Vec::new(),
    };
    let new_bot = NewBot {
        name: input.name,
        purpose,
        avatar,
        template_id: input.template_id,
        project_ids,
        model_selection,
        fallback,
        runtime_mode,
        home_root: root.clone(),
    };
    let bot = match state.store.create_bot(new_bot).await {
        Ok(bot) => bot,
        Err(err) => return Err(map_core_error(err)),
    };
    let home = match crate::bot_home::ensure_bot_home(
        state.store.data_dir(),
        &bot.slug,
        &bot.name,
        &bot.purpose,
    )
    .await
    {
        Ok(home) => home,
        Err(message) => {
            delete_half_made_bot(state, &bot.id).await;
            return Err(internal_error(message));
        }
    };
    if let Some(template) = &template {
        let soul = template.soul.replace("{Name}", &bot.name);
        if let Err(err) = crate::bot_home::write_home_file(&home, BotHomeFile::Soul, &soul).await {
            delete_half_made_bot(state, &bot.id).await;
            return Err(internal_error(err));
        }
        for (file_name, body) in &template.skills {
            if let Err(err) = crate::bot_home::write_skill(&home, file_name, body).await {
                delete_half_made_bot(state, &bot.id).await;
                return Err(internal_error(err));
            }
        }
    }
    if let Some(custom_soul) = input.soul.as_deref()
        && !custom_soul.trim().is_empty()
        && let Err(err) =
            crate::bot_home::write_home_file(&home, BotHomeFile::Soul, custom_soul).await
    {
        delete_half_made_bot(state, &bot.id).await;
        return Err(invalid_params(err));
    }
    let thread = match open_bot_chat(state, &bot, None, None).await {
        Ok(thread) => thread,
        Err(err) => {
            delete_half_made_bot(state, &bot.id).await;
            return Err(err);
        }
    };
    if let Err(err) = state.store.set_bot_home_thread(&bot.id, &thread.id).await {
        delete_half_made_bot(state, &bot.id).await;
        return Err(map_core_error(err));
    }
    let enabled_triggers = match input.enabled_template_triggers {
        Some(names) => names,
        None => Vec::new(),
    };
    if let Some(template) = &template
        && let Err(err) = create_template_triggers(state, &bot, template, &enabled_triggers).await
    {
        delete_half_made_bot(state, &bot.id).await;
        return Err(err);
    }
    // Re-read so the result carries the home thread id the store just wrote.
    let bot = match state.store.get_bot(&bot.id, &root).await {
        Ok(bot) => bot,
        Err(err) => return Err(map_core_error(err)),
    };
    state.automation_hub.publish(HubEvent::BotsChanged);
    serialize(BotMutationResult { bot })
}

/// `bots.update`: applies the given fields and keeps the slug.
async fn update_bot(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotUpdateInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let fallback = match input.fallback {
        Some(fallback) => match validate_fallback(fallback) {
            Ok(fallback) => Some(fallback),
            Err(err) => return Err(err),
        },
        None => None,
    };
    let limits_changed = input.limits.is_some();
    let patch = BotPatch {
        name: input.name,
        purpose: input.purpose,
        // The UI only sends an avatar to set one, so a sent value always replaces it.
        avatar: input.avatar.map(Some),
        project_ids: input.project_ids,
        model_selection: input.model_selection,
        fallback,
        runtime_mode: input.runtime_mode,
        tools: input.tools,
        notifications: input.notifications,
        limits: input.limits,
        sidebar_order: input.sidebar_order.map(Some),
    };
    let bot = match state
        .store
        .update_bot(&input.id, patch, &home_root(state))
        .await
    {
        Ok(bot) => bot,
        Err(err) => return Err(map_core_error(err)),
    };
    if limits_changed {
        crate::bot_runner::drain_bot_queue(state, &bot.id).await;
    }
    state.automation_hub.publish(HubEvent::BotsChanged);
    serialize(BotMutationResult { bot })
}

/// `bots.setPaused`: pauses or resumes a bot.
async fn set_paused(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotSetPausedInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match state
        .store
        .set_bot_paused(&input.id, input.paused, &home_root(state))
        .await
    {
        Ok(bot) => bot,
        Err(err) => return Err(map_core_error(err)),
    };
    if !bot.paused {
        crate::bot_runner::drain_bot_queue(state, &bot.id).await;
    }
    state.automation_hub.publish(HubEvent::BotsChanged);
    serialize(BotMutationResult { bot })
}

/// `bots.delete`: archives the bot's chats, deletes the row, then retires the home folder.
async fn delete_bot(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotDeleteInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    // Asked first, so a refusal leaves the knight's chats alone.
    match state.store.bot_has_open_assignment(&bot.id).await {
        Ok(false) => {}
        Ok(true) => return Err(invalid_params(kingscode_core::OPEN_ASSIGNMENT)),
        Err(err) => return Err(map_core_error(err)),
    }
    let threads = match state.store.list_bot_threads(&bot.id).await {
        Ok(threads) => threads,
        Err(err) => return Err(map_core_error(err)),
    };
    for thread in &threads {
        // Archived chats leave the sidebar, so they never reappear as unowned "No project" chats.
        if let Err(err) = state.store.archive_thread(&thread.id, true).await {
            return Err(map_core_error(err));
        }
    }
    if let Err(err) = state.store.delete_bot(&bot.id).await {
        return Err(map_core_error(err));
    }
    if let Err(err) = crate::bot_home::retire_bot_home(state.store.data_dir(), &bot.slug).await {
        // The bot is already gone; a folder the user can recover is better than a failed delete.
        tracing::warn!(error = %err, bot_id = %bot.id, "failed to retire a deleted bot home");
    }
    state.automation_hub.publish(HubEvent::BotsChanged);
    serialize(BotDeleteResult { id: input.id })
}

/// `bots.readHome`: reads SOUL.md or MEMORY.md.
async fn read_home(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotReadHomeInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    let content = match crate::bot_home::read_home_file(Path::new(&bot.home_path), input.file).await
    {
        Ok(content) => content,
        Err(err) => return Err(internal_error(err)),
    };
    serialize(BotReadHomeResult {
        file: input.file,
        content,
    })
}

/// `bots.writeHome`: replaces SOUL.md or MEMORY.md, and clears the first-run flag once the user
/// has written their own SOUL.md.
async fn write_home(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotWriteHomeInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    if let Err(err) =
        crate::bot_home::write_home_file(Path::new(&bot.home_path), input.file, &input.content)
            .await
    {
        return Err(RpcError {
            code: "invalid_params".to_string(),
            message: err,
        });
    }
    let wrote_soul = input.file == BotHomeFile::Soul && !input.content.is_empty();
    if wrote_soul
        && bot.first_run
        && let Err(err) = state.store.set_bot_first_run(&bot.id, false).await
    {
        return Err(map_core_error(err));
    }
    state.automation_hub.publish(HubEvent::BotsChanged);
    serialize(BotWriteHomeResult { file: input.file })
}

/// `bots.skills.list`: every markdown playbook in the bot's `skills/` folder.
async fn list_skills(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotSkillsListInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    let rows = match crate::bot_home::list_skills(Path::new(&bot.home_path)).await {
        Ok(rows) => rows,
        Err(err) => return Err(internal_error(err)),
    };
    let skills = rows
        .into_iter()
        .map(|(name, content)| BotSkill { name, content })
        .collect();
    serialize(BotSkillsListResult { skills })
}

/// `bots.skills.write`: creates or replaces a markdown playbook in `skills/`.
async fn write_skill(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotSkillWriteInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    if let Err(err) =
        crate::bot_home::write_skill(Path::new(&bot.home_path), &input.name, &input.content).await
    {
        return Err(invalid_params(err));
    }
    state.automation_hub.publish(HubEvent::BotsChanged);
    serialize(BotSkillWriteResult {
        skill: BotSkill {
            name: input.name,
            content: input.content,
        },
    })
}

/// `bots.skills.delete`: removes a markdown playbook from `skills/`.
async fn delete_skill(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotSkillDeleteInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    if let Err(err) = crate::bot_home::delete_skill(Path::new(&bot.home_path), &input.name).await {
        return Err(invalid_params(err));
    }
    state.automation_hub.publish(HubEvent::BotsChanged);
    serialize(BotSkillDeleteResult { name: input.name })
}

// ---------------------------------------------------------------------------------------------
// Knowledge packs & Skill-to-Specialist import
// ---------------------------------------------------------------------------------------------

const MAX_REMOTE_FETCH_BYTES: usize = 256 * 1024;
const MAX_REMOTE_REDIRECTS: usize = 5;
/// The whole fetch: name lookups, redirects and the body.
const REMOTE_FETCH_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_SKILL_COMPANIONS: usize = 20;
const MAX_SKILL_COMPANION_BYTES: u64 = 2 * 1024 * 1024;

/// Whether `ip` is an address on the public internet, rather than this machine, its network, or a
/// reserved range.
fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => {
            // Addresses that carry an IPv4 one inside reach that address.
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public_ipv4(v4);
            }
            let [s0, s1, s2, s3, s4, s5, s6, s7] = v6.segments();
            let embedded = |high: u16, low: u16| {
                let [a, b] = high.to_be_bytes();
                let [c, d] = low.to_be_bytes();
                Ipv4Addr::new(a, b, c, d)
            };
            if s0 == 0x64 && s1 == 0xff9b && (s2, s3, s4, s5) == (0, 0, 0, 0) {
                return is_public_ipv4(embedded(s6, s7));
            }
            if s0 == 0x2002 {
                return is_public_ipv4(embedded(s1, s2));
            }
            // Only 2000::/3 is handed out for the public internet; Teredo (2001::/32) and the
            // documentation range (2001:db8::/32) inside it are not destinations.
            (s0 & 0xe000) == 0x2000 && !(s0 == 0x2001 && (s1 == 0 || s1 == 0x0db8))
        }
    }
}

fn is_public_ipv4(v4: Ipv4Addr) -> bool {
    let [a, b, c, _] = v4.octets();
    !(v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast()
        || v4.is_documentation()
        || a == 0
        || a >= 240
        || (a == 100 && (64..128).contains(&b))
        || (a == 192 && b == 0 && c == 0)
        || (a == 198 && (b == 18 || b == 19)))
}

/// Checks that a URL uses http/https and does not name a local address. A name can still resolve
/// to one, so a fetch also checks what it resolves to ([`resolve_public_addrs`]).
pub(crate) fn validate_public_http_url(raw: &str) -> Result<url::Url, String> {
    let parsed = match url::Url::parse(raw.trim()) {
        Ok(url) => url,
        Err(err) => return Err(format!("invalid URL: {err}")),
    };
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err("only http:// and https:// URLs are allowed".to_string());
    }
    let ip = match parsed.host() {
        None => return Err("URL must include a hostname".to_string()),
        Some(url::Host::Domain(domain)) => {
            let name = domain.trim_end_matches('.').to_ascii_lowercase();
            if name.is_empty()
                || name == "localhost"
                || name.ends_with(".localhost")
                || name.ends_with(".local")
            {
                return Err("local addresses are not allowed for remote fetch".to_string());
            }
            return Ok(parsed);
        }
        Some(url::Host::Ipv4(v4)) => IpAddr::V4(v4),
        Some(url::Host::Ipv6(v6)) => IpAddr::V6(v6),
    };
    if !is_public_ip(ip) {
        return Err("private or loopback IP addresses are not allowed".to_string());
    }
    Ok(parsed)
}

/// Resolves a validated URL's host, refusing it when any address it resolves to is not public.
async fn resolve_public_addrs(url: &url::Url) -> Result<Vec<SocketAddr>, String> {
    let Some(port) = url.port_or_known_default() else {
        return Err("URL must include a port".to_string());
    };
    let domain = match url.host() {
        Some(url::Host::Domain(domain)) => domain,
        Some(url::Host::Ipv4(v4)) => return Ok(vec![SocketAddr::new(IpAddr::V4(v4), port)]),
        Some(url::Host::Ipv6(v6)) => return Ok(vec![SocketAddr::new(IpAddr::V6(v6), port)]),
        None => return Err("URL must include a hostname".to_string()),
    };
    let addrs: Vec<SocketAddr> = match tokio::net::lookup_host((domain, port)).await {
        Ok(addrs) => addrs.collect(),
        Err(err) => return Err(format!("could not look up {domain}: {err}")),
    };
    if addrs.is_empty() {
        return Err(format!("could not look up {domain}"));
    }
    if addrs.iter().any(|addr| !is_public_ip(addr.ip())) {
        return Err(format!("{domain} points to a private or local address"));
    }
    Ok(addrs)
}

/// Maps GitHub repository/blob/tree URLs to candidate raw `SKILL.md` download URLs.
fn normalize_skill_url(parsed: &url::Url) -> Vec<String> {
    let is_github = parsed
        .host_str()
        .is_some_and(|host| host.eq_ignore_ascii_case("github.com"));
    if !is_github {
        return vec![parsed.as_str().to_string()];
    }
    let segments: Vec<&str> = match parsed.path_segments() {
        Some(iter) => iter.filter(|seg| !seg.is_empty()).collect(),
        None => return vec![parsed.as_str().to_string()],
    };
    let (Some(owner), Some(repo)) = (segments.first(), segments.get(1)) else {
        return vec![parsed.as_str().to_string()];
    };
    let repo_clean = repo.trim_end_matches(".git");
    if segments.len() >= 4
        && let (Some(kind), Some(branch)) = (segments.get(2), segments.get(3))
    {
        let rest: Vec<&str> = segments.iter().skip(4).copied().collect();
        if *kind == "blob" && !rest.is_empty() {
            return vec![format!(
                "https://raw.githubusercontent.com/{owner}/{repo_clean}/{branch}/{}",
                rest.join("/")
            )];
        }
        if *kind == "tree" {
            let suffix = if rest.is_empty() {
                "SKILL.md".to_string()
            } else {
                format!("{}/SKILL.md", rest.join("/"))
            };
            return vec![format!(
                "https://raw.githubusercontent.com/{owner}/{repo_clean}/{branch}/{suffix}"
            )];
        }
    }
    if segments.len() == 2 {
        return vec![
            format!("https://raw.githubusercontent.com/{owner}/{repo_clean}/main/SKILL.md"),
            format!("https://raw.githubusercontent.com/{owner}/{repo_clean}/master/SKILL.md"),
        ];
    }
    vec![parsed.as_str().to_string()]
}

/// Fetches UTF-8 text from a public HTTP URL, keeping at most `max_bytes`. Every redirect is
/// checked like the first address.
async fn fetch_text_capped(
    url: &str,
    max_bytes: usize,
) -> Result<(String, Option<String>), String> {
    match tokio::time::timeout(REMOTE_FETCH_TIMEOUT, fetch_text(url, max_bytes)).await {
        Ok(result) => result,
        Err(_) => Err(format!("fetching {url} took too long")),
    }
}

async fn fetch_text(url: &str, max_bytes: usize) -> Result<(String, Option<String>), String> {
    let mut current = match validate_public_http_url(url) {
        Ok(url) => url,
        Err(err) => return Err(err),
    };
    for _ in 0..=MAX_REMOTE_REDIRECTS {
        let addrs = match resolve_public_addrs(&current).await {
            Ok(addrs) => addrs,
            Err(err) => return Err(err),
        };
        // Connect only to the addresses just checked: no second lookup, and no proxy that would
        // do its own.
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .user_agent("KingsCode/1.0");
        if let Some(domain) = current.domain() {
            builder = builder.resolve_to_addrs(domain, &addrs);
        }
        let client = match builder.build() {
            Ok(client) => client,
            Err(err) => return Err(format!("failed to build HTTP client: {err}")),
        };
        let mut response = match client.get(current.clone()).send().await {
            Ok(response) => response,
            Err(err) => return Err(format!("failed to fetch {current}: {err}")),
        };
        if response.status().is_redirection() {
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok());
            let Some(location) = location else {
                return Err(format!("fetch failed with HTTP {}", response.status()));
            };
            let target = match current.join(location) {
                Ok(target) => target,
                Err(err) => return Err(format!("invalid redirect: {err}")),
            };
            current = match validate_public_http_url(target.as_str()) {
                Ok(url) => url,
                Err(err) => return Err(err),
            };
            continue;
        }
        if !response.status().is_success() {
            return Err(format!("fetch failed with HTTP {}", response.status()));
        }
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        let mut body: Vec<u8> = Vec::new();
        while body.len() < max_bytes {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    body.extend(chunk.iter().take(max_bytes.saturating_sub(body.len())));
                }
                Ok(None) => break,
                Err(err) => return Err(format!("failed to read response body: {err}")),
            }
        }
        return Ok((String::from_utf8_lossy(&body).into_owned(), content_type));
    }
    Err(format!("{url} redirects too many times"))
}

/// Reads a local skill file, refusing one larger than [`MAX_REMOTE_FETCH_BYTES`].
async fn read_local_skill(path: &Path) -> Result<String, String> {
    let file = match tokio::fs::File::open(path).await {
        Ok(file) => file,
        Err(err) => return Err(format!("Failed to read {}: {err}", path.display())),
    };
    let mut bytes = Vec::new();
    let limit = MAX_REMOTE_FETCH_BYTES as u64;
    if let Err(err) = file.take(limit + 1).read_to_end(&mut bytes).await {
        return Err(format!("Failed to read {}: {err}", path.display()));
    }
    if bytes.len() > MAX_REMOTE_FETCH_BYTES {
        return Err(format!("{} is larger than 256 KB", path.display()));
    }
    match String::from_utf8(bytes) {
        Ok(text) => Ok(text),
        Err(_) => Err(format!("{} is not a text file", path.display())),
    }
}

/// Waits for any other change to this bot's knowledge. `knowledge.json` is read, edited and
/// replaced whole, so two changes at once would drop one of them.
async fn lock_knowledge(state: &Arc<DaemonState>, bot: &Bot) -> tokio::sync::OwnedMutexGuard<()> {
    let key = format!("bot-knowledge:{}", bot.id);
    state.request_locks.lock(&key).await
}

/// Tells clients the bot's knowledge or guides changed, and has its home chat's next turn carry
/// the new list: a chat is only given the preamble it was last primed with.
async fn knowledge_changed(state: &Arc<DaemonState>, bot: &Bot) {
    if let Some(thread_id) = bot.home_thread_id.as_deref() {
        crate::bot_runner::rearm_preamble(state, bot, thread_id).await;
    }
    state.automation_hub.publish(HubEvent::BotsChanged);
}

/// Strips script/style blocks and HTML tags into readable plain/markdown text for link snapshots.
fn html_to_readable_markdown(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len());
    let mut rest = raw;
    while !rest.is_empty() {
        let lower = rest.to_ascii_lowercase();
        let next_script = lower.find("<script");
        let next_style = lower.find("<style");
        let skip = match (next_script, next_style) {
            (Some(a), Some(b)) => {
                if a <= b {
                    Some((a, "</script>"))
                } else {
                    Some((b, "</style>"))
                }
            }
            (Some(a), None) => Some((a, "</script>")),
            (None, Some(b)) => Some((b, "</style>")),
            (None, None) => None,
        };
        let Some((start, close_tag)) = skip else {
            cleaned.push_str(rest);
            break;
        };
        if let Some(before) = rest.get(..start) {
            cleaned.push_str(before);
        }
        let after_open = match rest.get(start..) {
            Some(s) => s,
            None => break,
        };
        let lower_after = after_open.to_ascii_lowercase();
        match lower_after.find(close_tag) {
            Some(close_pos) => {
                let advance = close_pos + close_tag.len();
                rest = match after_open.get(advance..) {
                    Some(tail) => tail,
                    None => break,
                };
            }
            None => break,
        }
    }
    let mut out = String::with_capacity(cleaned.len());
    let mut in_tag = false;
    for ch in cleaned.chars() {
        if ch == '<' {
            in_tag = true;
            out.push('\n');
        } else if ch == '>' {
            in_tag = false;
        } else if !in_tag {
            out.push(ch);
        }
    }
    let decoded = out
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ");
    let lines: Vec<String> = decoded
        .lines()
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|line| !line.is_empty())
        .collect();
    lines.join("\n")
}

fn to_kebab_slug(input: &str) -> String {
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in input.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !slug.is_empty() {
            slug.push('-');
            last_dash = true;
        }
        if slug.len() >= 48 {
            break;
        }
    }
    let trimmed = slug.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "imported-skill".to_string()
    } else {
        trimmed
    }
}

fn to_title_case(input: &str) -> String {
    let words: Vec<String> = input
        .split(['-', '_', ' '])
        .filter(|word| !word.trim().is_empty())
        .map(|word| {
            let mut chars = word.chars();
            match chars.next() {
                Some(first) => {
                    let mut out = String::new();
                    out.push(first.to_ascii_uppercase());
                    out.push_str(chars.as_str());
                    out
                }
                None => String::new(),
            }
        })
        .collect();
    if words.is_empty() {
        "Custom knight".to_string()
    } else {
        words.join(" ")
    }
}

fn strip_frontmatter(raw: &str) -> &str {
    let trimmed = raw.trim_start_matches('\u{feff}');
    let Some(after_open) = trimmed
        .strip_prefix("---\r\n")
        .or_else(|| trimmed.strip_prefix("---\n"))
    else {
        return trimmed;
    };
    let mut offset = 0;
    for line in after_open.split_inclusive('\n') {
        if line.trim() == "---" {
            let end = offset + line.len();
            return match after_open.get(end..) {
                Some(body) => body.trim_start(),
                None => "",
            };
        }
        offset += line.len();
    }
    trimmed
}

fn first_heading(body: &str) -> Option<String> {
    for line in body.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix('#') {
            let title = rest.trim_start_matches('#').trim();
            if !title.is_empty() {
                return Some(title.chars().take(80).collect());
            }
        }
    }
    None
}

fn first_paragraph(body: &str) -> Option<String> {
    let mut collected = Vec::new();
    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            if !collected.is_empty() {
                break;
            }
            continue;
        }
        if trimmed.starts_with('#') || trimmed.starts_with("```") {
            continue;
        }
        collected.push(trimmed);
        if collected.join(" ").chars().count() >= 220 {
            break;
        }
    }
    if collected.is_empty() {
        None
    } else {
        Some(collected.join(" ").chars().take(240).collect())
    }
}

fn parse_skill_markdown(
    raw: &str,
    fallback_stem: Option<&str>,
    source_label: String,
    companion_files: Vec<BotSkillCompanionFile>,
) -> BotSkillImportPreview {
    let fields = kingscode_agents::skills::parse_frontmatter(raw);
    let fm_name = fields
        .iter()
        .find(|(k, _)| k == "name")
        .map(|(_, v)| v.as_str())
        .filter(|v| !v.is_empty());
    let fm_desc = fields
        .iter()
        .find(|(k, _)| k == "description")
        .map(|(_, v)| v.as_str())
        .filter(|v| !v.is_empty());
    let body = strip_frontmatter(raw).trim().to_string();
    let heading = first_heading(&body);
    let base_name = match fm_name {
        Some(name) => to_title_case(name),
        None => match heading {
            Some(h) => h,
            None => match fallback_stem {
                Some(stem) => to_title_case(stem.trim_end_matches(".md")),
                None => "Custom knight".to_string(),
            },
        },
    };
    let suggested_purpose = match fm_desc {
        Some(desc) => desc.chars().take(240).collect(),
        None => match first_paragraph(&body) {
            Some(p) => p,
            None => format!("Works with the {base_name} skill."),
        },
    };
    let skill_stem = match fm_name {
        Some(name) => to_kebab_slug(name),
        None => to_kebab_slug(&base_name),
    };
    let skill_file_name = format!("{skill_stem}.md");
    let soul_draft = format!(
        "# {base_name}\n\n\
         ## Purpose\n{suggested_purpose}\n\n\
         ## How you work\n\
         - Follow your attached `{skill_file_name}` playbook closely on every task.\n\
         - Inspect any attached files, visual references, links, and live workspace folders listed under **Knowledge & References**.\n\
         - Save durable user preferences and decisions to `MEMORY.md`.\n\n\
         ## Rules\n\
         - Separate observed facts from assumptions.\n\
         - Ask concise clarifying questions only when critical context is missing.\n"
    );
    BotSkillImportPreview {
        suggested_name: base_name,
        suggested_purpose,
        skill_file_name,
        soul_draft,
        skill_body: body,
        companion_files,
        source_label,
    }
}

fn should_skip_skill_entry(name: &str) -> bool {
    name.starts_with('.') || name == "node_modules" || name == "target" || name == "__pycache__"
}

fn collect_companions_recursive(
    root: &Path,
    dir: &Path,
    depth: usize,
    out: &mut Vec<(PathBuf, String, u64)>,
) {
    if depth > 3 || out.len() >= MAX_SKILL_COMPANIONS {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|entry| entry.path()).collect();
    paths.sort();
    for path in paths {
        if out.len() >= MAX_SKILL_COMPANIONS {
            break;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if should_skip_skill_entry(name) {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            collect_companions_recursive(root, &path, depth + 1, out);
        } else if meta.is_file() {
            if depth == 0 && name.eq_ignore_ascii_case("SKILL.md") {
                continue;
            }
            if meta.len() == 0 || meta.len() > MAX_SKILL_COMPANION_BYTES {
                continue;
            }
            if let Ok(rel) = path.strip_prefix(root) {
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                out.push((path, rel_str, meta.len()));
            }
        }
    }
}

fn count_skill_companions(skill_dir: &Path) -> i64 {
    let mut found = Vec::new();
    collect_companions_recursive(skill_dir, skill_dir, 0, &mut found);
    match i64::try_from(found.len()) {
        Ok(count) => count,
        Err(_) => 0,
    }
}

struct ResolvedSkillSource {
    preview: BotSkillImportPreview,
    full_markdown: String,
    companion_paths: Vec<(PathBuf, String)>,
}

async fn resolve_skill_source(
    source_path: Option<&str>,
    source_url: Option<&str>,
    raw_markdown: Option<&str>,
    file_name: Option<&str>,
) -> Result<ResolvedSkillSource, RpcError> {
    if let Some(raw) = raw_markdown
        && !raw.trim().is_empty()
    {
        if raw.len() > MAX_REMOTE_FETCH_BYTES {
            return Err(invalid_params("skill markdown exceeds 256 KB limit"));
        }
        let label = match file_name {
            Some(name) if !name.trim().is_empty() => name.trim().to_string(),
            _ => "Pasted SKILL.md".to_string(),
        };
        let preview = parse_skill_markdown(raw, file_name, label, Vec::new());
        return Ok(ResolvedSkillSource {
            preview,
            full_markdown: raw.to_string(),
            companion_paths: Vec::new(),
        });
    }
    if let Some(raw_url) = source_url
        && !raw_url.trim().is_empty()
    {
        let parsed = match validate_public_http_url(raw_url) {
            Ok(url) => url,
            Err(err) => return Err(invalid_params(err)),
        };
        let candidates = normalize_skill_url(&parsed);
        let mut last_err = "no candidate URL matched".to_string();
        for candidate in candidates {
            match fetch_text_capped(&candidate, MAX_REMOTE_FETCH_BYTES).await {
                Ok((text, _)) if !text.trim().is_empty() => {
                    let stem = parsed
                        .path_segments()
                        .and_then(|mut s| s.next_back())
                        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("SKILL.md"));
                    let preview = parse_skill_markdown(&text, stem, candidate.clone(), Vec::new());
                    return Ok(ResolvedSkillSource {
                        preview,
                        full_markdown: text,
                        companion_paths: Vec::new(),
                    });
                }
                Ok(_) => last_err = format!("{candidate} returned empty content"),
                Err(err) => last_err = err,
            }
        }
        return Err(invalid_params(format!(
            "Could not load skill from URL: {last_err}"
        )));
    }
    if let Some(path_str) = source_path
        && !path_str.trim().is_empty()
    {
        let input_path = Path::new(path_str.trim());
        let skill_file = if input_path.is_dir() {
            input_path.join("SKILL.md")
        } else {
            input_path.to_path_buf()
        };
        if !skill_file.is_file() {
            return Err(invalid_params(format!(
                "No SKILL.md found at {}",
                skill_file.display()
            )));
        }
        let text = match read_local_skill(&skill_file).await {
            Ok(text) => text,
            Err(err) => return Err(invalid_params(err)),
        };
        let mut companions_raw = Vec::new();
        if let Some(parent) = skill_file.parent()
            && skill_file
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case("SKILL.md"))
        {
            collect_companions_recursive(parent, parent, 0, &mut companions_raw);
        }
        let companion_files: Vec<BotSkillCompanionFile> = companions_raw
            .iter()
            .map(|(_, rel, len)| BotSkillCompanionFile {
                relative_path: rel.clone(),
                size_bytes: match i64::try_from(*len) {
                    Ok(v) => v,
                    Err(_) => 0,
                },
            })
            .collect();
        let companion_paths: Vec<(PathBuf, String)> = companions_raw
            .into_iter()
            .map(|(abs, rel, _)| (abs, rel))
            .collect();
        let stem = skill_file
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str());
        let preview = parse_skill_markdown(
            &text,
            stem,
            skill_file.to_string_lossy().into_owned(),
            companion_files,
        );
        return Ok(ResolvedSkillSource {
            preview,
            full_markdown: text,
            companion_paths,
        });
    }
    Err(invalid_params(
        "Provide a local skill path, a skill URL, or markdown content.",
    ))
}

fn user_home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

/// `bots.skills.catalog`: scans standard user and project `SKILL.md` directories.
async fn list_skill_catalog(params: Value) -> Result<Value, RpcError> {
    let input: BotSkillCatalogInput = match parse(params) {
        Ok(input) => input,
        Err(_) => BotSkillCatalogInput { project_cwd: None },
    };
    let mut dirs: Vec<(PathBuf, &'static str, &'static str)> = Vec::new();
    if let Some(cwd) = input.project_cwd.as_deref() {
        let cwd_path = Path::new(cwd);
        if cwd_path.is_dir() {
            dirs.push((cwd_path.join(".agents").join("skills"), "project", "agents"));
            dirs.push((cwd_path.join(".claude").join("skills"), "project", "claude"));
            dirs.push((cwd_path.join(".codex").join("skills"), "project", "codex"));
            dirs.push((
                cwd_path.join(".opencode").join("skills"),
                "project",
                "opencode",
            ));
        }
    }
    if let Some(home) = user_home_dir() {
        dirs.push((home.join(".agents").join("skills"), "user", "agents"));
        dirs.push((home.join(".claude").join("skills"), "user", "claude"));
        dirs.push((home.join(".codex").join("skills"), "user", "codex"));
        dirs.push((
            home.join(".config").join("opencode").join("skills"),
            "user",
            "opencode",
        ));
        dirs.push((
            home.join(".config").join("opencode").join("skill"),
            "user",
            "opencode",
        ));
    }
    let mut seen = HashSet::new();
    let mut skills = Vec::new();
    for (dir, scope, family) in dirs {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut folders: Vec<PathBuf> = entries.flatten().map(|entry| entry.path()).collect();
        folders.sort();
        for folder in folders.into_iter().take(256) {
            let file = folder.join("SKILL.md");
            if !file.is_file() {
                continue;
            }
            let Ok(meta) = std::fs::metadata(&file) else {
                continue;
            };
            if meta.len() > MAX_REMOTE_FETCH_BYTES as u64 {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&file) else {
                continue;
            };
            let fields = kingscode_agents::skills::parse_frontmatter(&text);
            let folder_name = match folder.file_name() {
                Some(name) => name.to_string_lossy().into_owned(),
                None => continue,
            };
            let name = match fields.iter().find(|(k, _)| k == "name") {
                Some((_, value)) if !value.trim().is_empty() => value.trim().to_string(),
                _ => folder_name,
            };
            if !seen.insert(name.to_ascii_lowercase()) {
                continue;
            }
            let description = fields
                .iter()
                .find(|(k, _)| k == "description")
                .map(|(_, value)| value.trim().to_string())
                .filter(|value| !value.is_empty());
            skills.push(BotDiscoverableSkill {
                name,
                description,
                path: file.to_string_lossy().into_owned(),
                scope: scope.to_string(),
                family: family.to_string(),
                companion_count: count_skill_companions(&folder),
            });
        }
    }
    skills.sort_by_key(|a| a.name.to_ascii_lowercase());
    serialize(BotSkillCatalogResult { skills })
}

/// `bots.skills.previewImport`: parses a local, remote, or pasted `SKILL.md` into a specialist draft.
async fn preview_skill_import(params: Value) -> Result<Value, RpcError> {
    let input: BotSkillPreviewImportInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let resolved = match resolve_skill_source(
        input.source_path.as_deref(),
        input.source_url.as_deref(),
        input.raw_markdown.as_deref(),
        input.file_name.as_deref(),
    )
    .await
    {
        Ok(resolved) => resolved,
        Err(err) => return Err(err),
    };
    serialize(resolved.preview)
}

/// `bots.skills.importToBot`: writes a `SKILL.md` into `skills/` and copies companion files into Knowledge.
async fn import_skill_to_bot(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotSkillImportToBotInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    let resolved = match resolve_skill_source(
        input.source_path.as_deref(),
        input.source_url.as_deref(),
        input.raw_markdown.as_deref(),
        input.file_name.as_deref(),
    )
    .await
    {
        Ok(resolved) => resolved,
        Err(err) => return Err(err),
    };
    if resolved.full_markdown.len() > crate::bot_home::MAX_HOME_FILE_BYTES {
        return Err(invalid_params(format!(
            "Skill file exceeds the {} KB limit; trim it before importing.",
            crate::bot_home::MAX_HOME_FILE_BYTES / 1024
        )));
    }
    let home = Path::new(&bot.home_path);
    if let Err(err) = crate::bot_home::write_skill(
        home,
        &resolved.preview.skill_file_name,
        &resolved.full_markdown,
    )
    .await
    {
        return Err(invalid_params(err));
    }
    let mut imported_companions = Vec::new();
    let mut warnings = Vec::new();
    let knowledge_guard = lock_knowledge(state, &bot).await;
    for (abs_path, rel_path) in resolved.companion_paths {
        let bytes = match tokio::fs::read(&abs_path).await {
            Ok(bytes) => bytes,
            Err(err) => {
                warnings.push(format!("{rel_path} was not added to Knowledge: {err}"));
                continue;
            }
        };
        let lower = rel_path.to_ascii_lowercase();
        let is_image = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"]
            .iter()
            .any(|ext| lower.ends_with(ext));
        let kind = if is_image {
            BotKnowledgeKind::Image
        } else {
            BotKnowledgeKind::File
        };
        let mime = if is_image {
            Some(crate::bot_home::guess_image_mime(&rel_path).to_string())
        } else {
            None
        };
        let file_name = rel_path.replace('/', "-");
        match crate::bot_home::add_knowledge_file(
            home,
            kind,
            &file_name,
            &bytes,
            mime,
            Some(rel_path.clone()),
            Some(format!(
                "Imported companion from skill '{}'",
                resolved.preview.suggested_name
            )),
            Some("skill_asset".to_string()),
        )
        .await
        {
            Ok(entry) => imported_companions.push(entry),
            Err(err) => warnings.push(format!("{rel_path} was not added to Knowledge: {err}")),
        }
    }
    drop(knowledge_guard);
    if input.append_to_soul == Some(true)
        && let Err(err) = append_skill_to_soul(home, &resolved.preview).await
    {
        warnings.push(format!("SOUL.md was not changed: {err}"));
    }
    knowledge_changed(state, &bot).await;
    serialize(BotSkillImportToBotResult {
        skill: BotSkill {
            name: resolved.preview.skill_file_name,
            content: resolved.full_markdown,
        },
        imported_companions,
        warnings,
    })
}

/// Adds a short summary of an imported skill to SOUL.md, unless it is already there.
async fn append_skill_to_soul(home: &Path, preview: &BotSkillImportPreview) -> Result<(), String> {
    let existing = match crate::bot_home::read_home_file(home, BotHomeFile::Soul).await {
        Ok(soul) => soul,
        Err(err) => return Err(err),
    };
    let heading = format!("## Imported Skill: {}", preview.suggested_name);
    if existing.contains(&heading) {
        return Ok(());
    }
    let combined = format!(
        "{}\n{heading}\n{}\n- Full playbook: `skills/{}`\n",
        existing.trim_end(),
        preview.suggested_purpose,
        preview.skill_file_name
    );
    if combined.len() > crate::bot_home::MAX_HOME_FILE_BYTES {
        return Err(format!(
            "it would grow past {} KB",
            crate::bot_home::MAX_HOME_FILE_BYTES / 1024
        ));
    }
    crate::bot_home::write_home_file(home, BotHomeFile::Soul, &combined).await
}

/// `bots.knowledge.list`: returns every file, image, link, and live folder in `knowledge.json`.
async fn list_knowledge_rpc(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotKnowledgeListInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    let entries = match crate::bot_home::list_knowledge(Path::new(&bot.home_path)).await {
        Ok(entries) => entries,
        Err(err) => return Err(internal_error(err)),
    };
    serialize(BotKnowledgeListResult { entries })
}

/// `bots.knowledge.addFile`: stores a base64-uploaded file or visual reference image.
async fn add_knowledge_file_rpc(
    state: &Arc<DaemonState>,
    params: Value,
) -> Result<Value, RpcError> {
    let input: BotKnowledgeAddFileInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    let bytes = match base64::engine::general_purpose::STANDARD.decode(input.content_base64.trim())
    {
        Ok(bytes) => bytes,
        Err(err) => return Err(invalid_params(format!("invalid base64 payload: {err}"))),
    };
    let guard = lock_knowledge(state, &bot).await;
    let entry = match crate::bot_home::add_knowledge_file(
        Path::new(&bot.home_path),
        input.kind,
        &input.file_name,
        &bytes,
        input.mime_type,
        input.title,
        input.note,
        input.tag,
    )
    .await
    {
        Ok(entry) => entry,
        Err(err) => return Err(invalid_params(err)),
    };
    drop(guard);
    knowledge_changed(state, &bot).await;
    serialize(BotKnowledgeMutationResult { entry })
}

/// `bots.knowledge.addLink`: saves a reference URL and optionally caches a markdown snapshot.
async fn add_knowledge_link_rpc(
    state: &Arc<DaemonState>,
    params: Value,
) -> Result<Value, RpcError> {
    let input: BotKnowledgeAddLinkInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    let parsed = match validate_public_http_url(&input.url) {
        Ok(url) => url,
        Err(err) => return Err(invalid_params(err)),
    };
    let snapshot_text = if input.snapshot == Some(true) {
        match fetch_text_capped(parsed.as_str(), MAX_REMOTE_FETCH_BYTES).await {
            Ok((body, content_type)) => {
                let is_html = content_type
                    .as_deref()
                    .is_some_and(|ct| ct.to_ascii_lowercase().contains("text/html"))
                    || body
                        .trim_start()
                        .to_ascii_lowercase()
                        .starts_with("<!doctype")
                    || body.trim_start().to_ascii_lowercase().starts_with("<html");
                let text = if is_html {
                    html_to_readable_markdown(&body)
                } else {
                    body
                };
                if text.trim().is_empty() {
                    None
                } else {
                    Some(text)
                }
            }
            Err(err) => {
                tracing::warn!(url = %parsed, error = %err, "link snapshot fetch failed; saving URL without snapshot");
                None
            }
        }
    } else {
        None
    };
    let guard = lock_knowledge(state, &bot).await;
    let entry = match crate::bot_home::add_knowledge_link(
        Path::new(&bot.home_path),
        parsed.as_str(),
        input.title,
        input.note,
        input.tag,
        snapshot_text.as_deref(),
    )
    .await
    {
        Ok(entry) => entry,
        Err(err) => return Err(invalid_params(err)),
    };
    drop(guard);
    knowledge_changed(state, &bot).await;
    serialize(BotKnowledgeMutationResult { entry })
}

/// `bots.knowledge.addFolder`: mounts an existing local directory as read-only live context.
async fn add_knowledge_folder_rpc(
    state: &Arc<DaemonState>,
    params: Value,
) -> Result<Value, RpcError> {
    let input: BotKnowledgeAddFolderInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    let guard = lock_knowledge(state, &bot).await;
    let entry = match crate::bot_home::add_knowledge_folder(
        Path::new(&bot.home_path),
        &input.path,
        input.title,
        input.note,
    )
    .await
    {
        Ok(entry) => entry,
        Err(err) => return Err(invalid_params(err)),
    };
    drop(guard);
    knowledge_changed(state, &bot).await;
    serialize(BotKnowledgeMutationResult { entry })
}

/// `bots.knowledge.update`: edits an entry's title, note, or tag.
async fn update_knowledge_rpc(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotKnowledgeUpdateInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    let guard = lock_knowledge(state, &bot).await;
    let entry = match crate::bot_home::update_knowledge_entry(
        Path::new(&bot.home_path),
        &input.entry_id,
        input.title,
        input.note,
        input.tag,
    )
    .await
    {
        Ok(entry) => entry,
        Err(err) => return Err(invalid_params(err)),
    };
    drop(guard);
    knowledge_changed(state, &bot).await;
    serialize(BotKnowledgeMutationResult { entry })
}

/// `bots.knowledge.delete`: removes an entry from `knowledge.json` (and deletes managed copies only).
async fn delete_knowledge_rpc(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotKnowledgeDeleteInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    let guard = lock_knowledge(state, &bot).await;
    if let Err(err) =
        crate::bot_home::delete_knowledge_entry(Path::new(&bot.home_path), &input.entry_id).await
    {
        return Err(invalid_params(err));
    }
    drop(guard);
    knowledge_changed(state, &bot).await;
    serialize(BotKnowledgeDeleteResult {
        entry_id: input.entry_id,
    })
}

/// `bots.knowledge.readPreview`: returns inline image data or a short text/directory preview.
async fn read_knowledge_preview_rpc(
    state: &Arc<DaemonState>,
    params: Value,
) -> Result<Value, RpcError> {
    let input: BotKnowledgeReadPreviewInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    let preview =
        match crate::bot_home::read_knowledge_preview(Path::new(&bot.home_path), &input.entry_id)
            .await
        {
            Ok(preview) => preview,
            Err(err) => return Err(invalid_params(err)),
        };
    serialize(preview)
}

/// `bots.chats.list`: the bot's home thread and its chats.
async fn list_chats(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotChatsListInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    let threads = match state.store.list_bot_threads(&bot.id).await {
        Ok(threads) => threads,
        Err(err) => return Err(map_core_error(err)),
    };
    serialize(BotChatsListResult {
        home_thread_id: bot.home_thread_id,
        threads,
    })
}

/// `bots.chats.new`: opens one more chat for the bot.
async fn new_chat(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotChatsNewInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    let thread = match open_bot_chat(state, &bot, input.title, None).await {
        Ok(thread) => thread,
        Err(err) => return Err(err),
    };
    state.automation_hub.publish(HubEvent::BotsChanged);
    serialize(BotChatsNewResult { thread })
}

/// `bots.runs.list`: the bot's runs, newest first.
async fn list_runs(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotRunsListInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let limit = match input.limit {
        Some(limit) => limit,
        None => DEFAULT_RUNS_LIMIT,
    };
    let runs = match state.store.list_bot_runs(&input.id, limit).await {
        Ok(runs) => runs,
        Err(err) => return Err(map_core_error(err)),
    };
    serialize(BotRunsListResult { runs })
}

/// `bots.runs.forThread`: the work knights were asked for in one thread, with their reports.
async fn list_runs_for_thread(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotRunsForThreadInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    match state.store.list_thread_bot_work(&input.thread_id).await {
        Ok(work) => serialize(BotRunsForThreadResult { work }),
        Err(err) => Err(map_core_error(err)),
    }
}

/// `bots.items.list`: the bot's items, open ones first.
async fn list_items(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotItemsListInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let include_closed = match input.include_closed {
        Some(include_closed) => include_closed,
        None => false,
    };
    let items = match state.store.list_bot_items(&input.id, include_closed).await {
        Ok(items) => items,
        Err(err) => return Err(map_core_error(err)),
    };
    serialize(BotItemsListResult { items })
}

/// `bots.items.show`: one item and its history.
async fn show_item(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotItemShowInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let item = match state.store.get_bot_item(&input.id).await {
        Ok(item) => item,
        Err(err) => return Err(map_core_error(err)),
    };
    let events = match state.store.list_bot_item_events(&item.id).await {
        Ok(events) => events,
        Err(err) => return Err(map_core_error(err)),
    };
    serialize(BotItemShowResult { item, events })
}

/// `bots.items.setStatus`: the owner moves an item, as the bot can with its own tools.
async fn set_item_status(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotItemSetStatusInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let patch = BotItemPatch {
        status: Some(input.status),
        ..BotItemPatch::default()
    };
    let item = match state
        .store
        .update_bot_item(&input.id, patch, None, "user")
        .await
    {
        Ok(item) => item,
        Err(err) => return Err(map_core_error(err)),
    };
    state.automation_hub.publish(HubEvent::BotsChanged);
    serialize(BotItemMutationResult { item })
}

/// Reads a comment or answer body: trimmed, non-empty and length-limited.
fn item_body(text: String, what: &str) -> Result<String, RpcError> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(invalid_params(format!("An item {what} cannot be empty.")));
    }
    if trimmed.chars().count() > MAX_ITEM_BODY_CHARS {
        return Err(invalid_params(format!(
            "An item {what} is at most {MAX_ITEM_BODY_CHARS} characters."
        )));
    }
    Ok(trimmed.to_string())
}

/// `bots.items.comment`: adds the owner's note to an item's history.
async fn comment_item(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotItemCommentInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let body = match item_body(input.body, "comment") {
        Ok(body) => body,
        Err(err) => return Err(err),
    };
    if let Err(err) = state
        .store
        .add_bot_item_event(&input.id, "user", "comment", Some(&body))
        .await
    {
        return Err(map_core_error(err));
    }
    let item = match state.store.get_bot_item(&input.id).await {
        Ok(item) => item,
        Err(err) => return Err(map_core_error(err)),
    };
    state.automation_hub.publish(HubEvent::BotsChanged);
    serialize(BotItemMutationResult { item })
}

/// `bots.items.answer`: records the owner's answer, clears the question and wakes the bot so it
/// can continue. A run the bot's limits refuse still leaves the answer saved.
async fn answer_item(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotItemAnswerInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let answer = match item_body(input.answer, "answer") {
        Ok(answer) => answer,
        Err(err) => return Err(err),
    };
    let item = match state.store.get_bot_item(&input.id).await {
        Ok(item) => item,
        Err(err) => return Err(map_core_error(err)),
    };
    if item.status != BotItemStatus::NeedsYou {
        return Err(invalid_params("That item is not waiting on an answer."));
    }
    if item
        .question
        .as_ref()
        .is_some_and(|question| question.only_options)
    {
        return answer_choice(state, item, &answer).await;
    }
    let ask = match &item.question {
        Some(question) => question.ask.clone(),
        // The store keeps the two together, so a `needs_you` item always has its question.
        None => {
            return Err(internal_error(format!(
                "item '{}' is needs_you without a question",
                item.id
            )));
        }
    };
    if let Err(err) = state
        .store
        .add_bot_item_event(&item.id, "user", "answer", Some(&answer))
        .await
    {
        return Err(map_core_error(err));
    }
    let patch = BotItemPatch {
        status: Some(BotItemStatus::Working),
        ..BotItemPatch::default()
    };
    let item = match state
        .store
        .update_bot_item(&item.id, patch, None, "user")
        .await
    {
        Ok(item) => item,
        Err(err) => return Err(map_core_error(err)),
    };
    state.automation_hub.publish(HubEvent::BotsChanged);

    // The owner's answer is their own words, so it rides in the prompt unfenced.
    let prompt = format!(
        "The owner answered item #{} ({}).\nQuestion: {}\nAnswer: {}\nContinue that work.",
        item.number, item.title, ask, answer
    );
    // If this item paused a knight assignment step, resume that exact step & thread instead of
    // waking a detached HomeChat run.
    if let Ok(Some((assignment_id, step_id))) =
        state.store.get_bot_item_assignment(&item.id).await
    {
        match crate::bot_assignments::resume_step_after_answer(
            state,
            &assignment_id,
            &step_id,
            &prompt,
        )
        .await
        {
            Ok(true) => return serialize(BotItemMutationResult { item }),
            Ok(false) => {}
            Err(err) => {
                tracing::warn!(error = %err, item_id = %item.id, "could not resume assignment step after answer");
            }
        }
    }
    let request = crate::bot_runner::BotRunRequest {
        target_thread_id: None,
        assignment_id: None,
        assignment_step_id: None,
        bot_id: item.bot_id.clone(),
        prompt,
        runs_in: BotRunsIn::HomeChat,
        results_to: BotResultsTo::Chat,
        automation_id: None,
        event: Some(crate::bot_preamble::BotEvent {
            source: "user".to_string(),
            kind: "item_answered".to_string(),
            subject: Some(format!("item:{}", item.id)),
            facts: Vec::new(),
            untrusted: None,
        }),
        subject: None,
        summoned_by_bot_id: None,
        collab_depth: 0,
        project_context: None,
        place: None,
        asked: None,
        model_override: None,
    };
    if let Ok(0) = state.store.count_bot_items_needing_you(&item.bot_id).await
        && let Ok(assignments) = state.store.list_open_bot_assignments().await
    {
        for step in assignments.iter().flat_map(|a| &a.steps).filter(|s| {
            s.bot_id == item.bot_id
                && s.status == kingscode_protocol::BotAssignmentStepStatus::NeedsYou
        }) {
            if let Some(run) = &step.run_id {
                let _ = state
                    .store
                    .set_bot_assignment_step_needs_you_by_run(run, false)
                    .await;
            }
        }
        state
            .automation_hub
            .publish(HubEvent::BotAssignmentsChanged);
    }
    if let Err(message) = crate::bot_runner::admit_with_options(
        state,
        crate::bot_runner::Checkpoint {
            request,
            project: None,
            remaining: vec![],
            reports: String::new(),
        },
        None,
        true,
    )
    .await
    {
        // The answer is saved either way; a paused bot or a reached limit only stops the wake-up.
        tracing::warn!(error = %message, item_id = %item.id, "could not wake a bot for an answered item");
    }
    serialize(BotItemMutationResult { item })
}

/// The owner's choice about an outside action that may already have worked. The first answer
/// counts; a second one, or one from a screen that is out of date, changes nothing.
async fn answer_choice(
    state: &Arc<DaemonState>,
    item: kingscode_protocol::BotItem,
    answer: &str,
) -> Result<Value, RpcError> {
    use crate::bot_runner::{DO_NOT_RETRY, IT_DID_NOT, IT_WORKED, RETRY, VERIFY_MYSELF};
    use kingscode_core::UncertainStatus;

    let action = match state.store.uncertain_action_for_item(&item.id).await {
        Ok(Some(action)) => action,
        Ok(None) => return Err(invalid_params("This question is no longer open.")),
        Err(err) => return Err(map_core_error(err)),
    };
    if !item
        .question
        .as_ref()
        .is_some_and(|question| question.options.iter().any(|option| option == answer))
    {
        return Err(invalid_params("Choose one of the answers."));
    }
    let to = match answer {
        RETRY | IT_DID_NOT => UncertainStatus::Retry,
        DO_NOT_RETRY => UncertainStatus::Declined,
        IT_WORKED => UncertainStatus::Confirmed,
        VERIFY_MYSELF => {
            // The owner goes to look. Nothing starts until they come back with what they found.
            let question = kingscode_core::uncertain::choice(
                format!("Did this go through? {}", action.what()),
                &[IT_WORKED, IT_DID_NOT, DO_NOT_RETRY],
                None,
            );
            if let Err(err) = state.store.reword_choice(&item.id, &question).await {
                return Err(map_core_error(err));
            }
            return changed_item(state, &item.id).await;
        }
        _ => return Err(invalid_params("Choose one of the answers.")),
    };

    let bot = match get_bot(state, &item.bot_id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    if bot.paused {
        return Err(invalid_params(format!(
            "{} is paused. Resume it, then answer.",
            bot.name
        )));
    }
    if state
        .store
        .get_thread(&action.thread_id)
        .await
        .is_ok_and(|thread| {
            matches!(
                thread.status,
                kingscode_protocol::ThreadStatus::Running
                    | kingscode_protocol::ThreadStatus::WaitingApproval
            )
        })
    {
        return Err(invalid_params(format!(
            "{} is replying in that chat. Answer when it is done.",
            bot.name
        )));
    }
    match state
        .store
        .settle_uncertain_action(&action, to, Some(answer))
        .await
    {
        Ok(Some(0)) => {
            let _ = state
                .store
                .set_bot_assignment_step_needs_you_by_run(&action.run_id, false)
                .await;
            state
                .automation_hub
                .publish(HubEvent::BotAssignmentsChanged);
            resume_knight(state, &action.run_id).await
        }
        // Another action of the same run still waits for its own answer.
        Ok(Some(_)) => {}
        Ok(None) => return Err(invalid_params("This question was already answered.")),
        Err(err) => return Err(map_core_error(err)),
    }
    changed_item(state, &item.id).await
}

async fn changed_item(state: &Arc<DaemonState>, item_id: &str) -> Result<Value, RpcError> {
    state.automation_hub.publish(HubEvent::BotsChanged);
    match state.store.get_bot_item(item_id).await {
        Ok(item) => serialize(BotItemMutationResult { item }),
        Err(err) => Err(map_core_error(err)),
    }
}

/// One saved task as the bot's schedule shape.
fn schedule_from_record(record: kingscode_core::ScheduledTaskRecord) -> BotSchedule {
    let runs_in = record.bot_runs_in;
    let results_to = record.bot_results_to;
    BotSchedule {
        task: record.task,
        runs_in,
        results_to,
    }
}

/// `bots.schedules.list`: the bot's own time, reminder and webhook triggers.
async fn list_schedules(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotSchedulesListInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    let records = match state.store.list_bot_scheduled_tasks(&bot.id).await {
        Ok(records) => records,
        Err(err) => return Err(map_core_error(err)),
    };
    serialize(BotSchedulesListResult {
        schedules: records.into_iter().map(schedule_from_record).collect(),
    })
}

/// Saves a scheduled task in the bot's scratch project and binds it to the bot, so firing it
/// wakes the bot instead of prompting a thread.
///
/// Shared by `bots.schedules.upsert` and the bot's own `bot_schedule_create` tool.
pub(crate) async fn save_bot_schedule(
    state: &Arc<DaemonState>,
    input: BotScheduleUpsertInput,
) -> Result<BotSchedule, RpcError> {
    let bot = match get_bot(state, &input.bot_id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    // An edit may only change one of this bot's own schedules.
    if let Some(id) = input.id.as_deref() {
        let existing = match state.store.get_scheduled_task(id).await {
            Ok(record) => record,
            Err(err) => return Err(map_core_error(err)),
        };
        match existing.bot_id.as_deref() {
            Some(owner) if owner == bot.id.as_str() => {}
            _ => {
                return Err(RpcError {
                    code: "invalid_params".to_string(),
                    message: "That schedule does not belong to this knight.".to_string(),
                });
            }
        }
    }
    let runs_in = match input.runs_in {
        Some(runs_in) => runs_in,
        None => BotRunsIn::default(),
    };
    let results_to = match input.results_to {
        Some(results_to) => results_to,
        None => BotResultsTo::default(),
    };
    let scratch_root = crate::scratch::scratch_root(state.store.data_dir());
    let project = match state.store.ensure_scratch_project(&scratch_root).await {
        Ok(project) => project,
        Err(err) => return Err(map_core_error(err)),
    };
    let upsert = ScheduledTaskUpsertInput {
        id: input.id.clone(),
        require_existing: input.id.as_ref().map(|_| true),
        title: input.title,
        prompt: input.prompt,
        enabled: input.enabled,
        schedule: input.schedule,
        project_id: project.id,
        thread_id: None,
        unbind_thread: None,
        thread_mode: Some(TaskThreadMode::NewThread),
        workspace_strategy: None,
        model_selection: bot.model_selection.clone(),
        runtime_mode: bot.runtime_mode,
        interaction_mode: InteractionMode::Default,
        created_by: Some("user".to_string()),
        creation_source: Some("bot".to_string()),
    };
    let task = match crate::automation_rpc::save_scheduled_task(state, upsert).await {
        Ok(task) => task,
        Err(err) => return Err(err),
    };
    if let Err(err) = state
        .store
        .set_scheduled_task_bot(&task.id, &bot.id, runs_in, results_to)
        .await
    {
        return Err(map_core_error(err));
    }
    // The save's result is re-read so it carries the bot binding just written.
    let record = match state.store.get_scheduled_task(&task.id).await {
        Ok(record) => record,
        Err(err) => return Err(map_core_error(err)),
    };
    crate::automation_hub::publish_task(&state.automation_hub, &record.task);
    state.automation_hub.publish(HubEvent::BotsChanged);
    Ok(schedule_from_record(record))
}

/// `bots.schedules.upsert`: saves one of the bot's schedules and returns it.
async fn upsert_schedule(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotScheduleUpsertInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let schedule = match save_bot_schedule(state, input).await {
        Ok(schedule) => schedule,
        Err(err) => return Err(err),
    };
    serialize(BotScheduleMutationResult { schedule })
}

/// Deletes one saved bot schedule. `Some(bot_id)` additionally requires the task to belong to
/// that bot, so a bot can only delete its own.
pub(crate) async fn delete_bot_schedule(
    state: &Arc<DaemonState>,
    bot_id: Option<&str>,
    task_id: &str,
) -> Result<(), RpcError> {
    let record = match state.store.get_scheduled_task(task_id).await {
        Ok(record) => record,
        Err(err) => return Err(map_core_error(err)),
    };
    let owner = match record.bot_id.as_deref() {
        Some(owner) => owner,
        None => {
            return Err(RpcError {
                code: "invalid_params".to_string(),
                message: "That task is not a knight's schedule.".to_string(),
            });
        }
    };
    if let Some(bot_id) = bot_id
        && owner != bot_id
    {
        return Err(RpcError {
            code: "invalid_params".to_string(),
            message: "That schedule does not belong to this knight.".to_string(),
        });
    }
    match state.store.delete_scheduled_task(task_id).await {
        Ok(()) => {
            state
                .automation_hub
                .publish(HubEvent::ScheduledTaskRemoved(task_id.to_string()));
            state.automation_hub.publish(HubEvent::BotsChanged);
            Ok(())
        }
        Err(err) => Err(map_core_error(err)),
    }
}

/// `bots.schedules.delete`: removes one of the bot's schedules.
async fn delete_schedule(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotScheduleDeleteInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    match delete_bot_schedule(state, None, &input.id).await {
        Ok(()) => serialize(BotScheduleDeleteResult { id: input.id }),
        Err(err) => Err(err),
    }
}

/// `bots.schedules.runNow`: wakes the bot for one of its schedules at once, leaving the
/// schedule itself alone.
async fn run_schedule_now(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotScheduleRunNowInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let record = match state.store.get_scheduled_task(&input.id).await {
        Ok(record) => record,
        Err(err) => return Err(map_core_error(err)),
    };
    if record.bot_id.is_none() {
        return Err(RpcError {
            code: "invalid_params".to_string(),
            message: "That task is not a knight's schedule.".to_string(),
        });
    }
    match crate::automation_rpc::run_task_now(state, &input.id).await {
        Ok(task) => serialize(BotScheduleMutationResult {
            schedule: BotSchedule {
                task,
                runs_in: record.bot_runs_in,
                results_to: record.bot_results_to,
            },
        }),
        Err(err) => Err(err),
    }
}

// One user-authorized assignment. The daemon owns the continuation, never
// the lifetime of an RPC connection, chat component or browser timer.
async fn run_order(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let team: Vec<BotRunNowInput> = match parse(params) {
        Ok(v) => v,
        Err(err) => return Err(err),
    };
    let first = match team.first() {
        Some(v) if (2..=24).contains(&team.len()) => v,
        _ => return Err(invalid_params("Choose between 2 and 24 Knights.")),
    };
    let mut ids = HashSet::new();
    for step in &team {
        if !ids.insert(&step.id)
            || step.project_id != first.project_id
            || step.source_thread_id != first.source_thread_id
            || step.runs_in.is_some()
        {
            return Err(invalid_params(
                "Use different Knights in the same project and chat.",
            ));
        }
        let bot = match get_bot(state, &step.id).await {
            Ok(v) => v,
            Err(err) => return Err(err),
        };
        if bot.paused
            || step
                .project_id
                .as_ref()
                .is_some_and(|id| !works_in(&bot, id))
        {
            return Err(invalid_params(format!(
                "{} is unavailable in this project.",
                bot.name
            )));
        }
    }
    let tail = team.iter().skip(1).cloned().collect::<Vec<_>>();
    let mut opening = first.clone();
    add_to_step(&mut opening, crate::bot_preamble::HANDOVER_REQUEST);
    let started = match start_manual(state, opening, tail.clone(), String::new(), None).await {
        Ok(v) => v,
        Err(err) => return Err(err),
    };
    continue_order(state, started.clone(), tail, String::new());
    serialize(BotRunNowResult { run: started })
}

/// Adds to what a step asks for, on top of the usual request when it came without words.
fn add_to_step(step: &mut BotRunNowInput, text: &str) {
    let asked = match step.prompt.as_deref() {
        Some(prompt) if !prompt.trim().is_empty() => prompt,
        _ => DEFAULT_RUN_NOW_PROMPT,
    };
    step.prompt = Some(format!("{asked}{text}"));
}

/// The thread a team's work shows in: the one it was asked from, else the first knight's own.
async fn team_thread(
    state: &Arc<DaemonState>,
    previous: &kingscode_protocol::BotRun,
) -> Option<String> {
    let Some(id) = previous.thread_id.as_deref() else {
        return None;
    };
    match state.store.get_thread(id).await {
        Ok(thread) => match thread.asked_from_thread_id() {
            Some(asked_from) => Some(asked_from.to_string()),
            None => Some(thread.id),
        },
        Err(_) => None,
    }
}

/// What the next knight gets from a finished run: the whole final message, which the run itself
/// only keeps the start of, and the folder its writer works in.
async fn report_for_next(state: &Arc<DaemonState>, run: &kingscode_protocol::BotRun) -> String {
    // Read by run, not from the chat, which may have taken another question since. A quiet run has
    // neither, because it had nothing to say.
    let saved = match state.store.bot_run_report(&run.id).await {
        Ok(saved) => saved,
        Err(err) => {
            tracing::warn!("Passing on a shortened Knight report: {err}");
            None
        }
    };
    let report = match saved.or_else(|| run.summary.clone()) {
        Some(report) => report,
        None => String::new(),
    };
    match get_bot(state, &run.bot_id).await {
        Ok(bot) => crate::bot_preamble::finished_report(&bot.name, &bot.home_path, &report),
        // Deleted since: its words still count, its folder is gone.
        Err(_) => crate::bot_preamble::finished_report("a former Knight", "(deleted)", &report),
    }
}

fn continue_order(
    state: &Arc<DaemonState>,
    mut previous: kingscode_protocol::BotRun,
    steps: Vec<BotRunNowInput>,
    mut reports: String,
) {
    use kingscode_protocol::{BotMessageKind, BotRunStatus};
    let state = Arc::clone(state);
    tokio::spawn(async move {
        let mut events = state.automation_hub.subscribe();
        let mut pending = steps.into_iter();
        while let Some(mut step) = pending.next() {
            if let Ok(current) = state.store.get_bot_run(&previous.id).await {
                previous = current;
            }
            loop {
                match previous.status {
                    BotRunStatus::Done | BotRunStatus::Quiet => break,
                    BotRunStatus::Failed | BotRunStatus::Cancelled => return,
                    BotRunStatus::Queued | BotRunStatus::Running => {}
                }
                let _ = tokio::time::timeout(Duration::from_secs(30), async {
                    while let Ok(event) = events.recv().await {
                        if let HubEvent::BotRunFinished {
                            run_id,
                            bot_id,
                            status,
                        } = event
                            && run_id == previous.id
                            && bot_id == previous.bot_id
                            && !matches!(status, BotRunStatus::Running | BotRunStatus::Queued)
                        {
                            break;
                        }
                    }
                })
                .await;
                previous = match state.store.get_bot_run(&previous.id).await {
                    Ok(run) => run,
                    Err(err) => {
                        tracing::warn!("Knight order stopped: {err}");
                        return;
                    }
                };
            }
            let report = match previous.summary.as_deref() {
                Some(report) => report,
                None => "",
            };
            reports.push_str(&report_for_next(&state, &previous).await);
            if !pending.as_slice().is_empty() {
                add_to_step(&mut step, crate::bot_preamble::HANDOVER_REQUEST);
            }
            add_to_step(&mut step, crate::bot_preamble::REPORTS_INTRO);
            add_to_step(&mut step, &reports);
            if step.source_thread_id.is_none() && step.project_id.is_some() {
                // Asked for in a new chat: the first knight's thread is where the team works.
                step.source_thread_id = team_thread(&state, &previous).await;
            }
            let target = step.id.clone();
            if state
                .shutting_down
                .load(std::sync::atomic::Ordering::SeqCst)
            {
                return;
            }
            let result = start_manual(
                &state,
                step,
                pending.as_slice().to_vec(),
                reports.clone(),
                Some(&previous.id),
            )
            .await;
            if result.is_err() {
                if state
                    .shutting_down
                    .load(std::sync::atomic::Ordering::SeqCst)
                {
                    return;
                }
                let _ = state.store.clear_knight_checkpoint(&previous.id).await;
            }
            let (kind, body) = match &result {
                Ok(_) => (
                    BotMessageKind::Handoff,
                    if report.is_empty() {
                        "Step completed".to_string()
                    } else {
                        report.chars().take(4000).collect()
                    },
                ),
                Err(e) => (
                    BotMessageKind::Message,
                    format!("Assignment stopped: {}", e.message),
                ),
            };
            let message = kingscode_core::NewBotMessage {
                assignment_id: None,
                step_id: None,
                delivery_state: Some(match &result {
                    Ok(run) if run.status == BotRunStatus::Queued => {
                        kingscode_protocol::BotDeliveryState::QueuedBusy
                    }
                    Ok(_) => kingscode_protocol::BotDeliveryState::Delivered,
                    Err(_) => kingscode_protocol::BotDeliveryState::Failed,
                }),
                artifact_ids: Vec::new(),
                from_bot_id: previous.bot_id.clone(),
                to_bot_id: target,
                kind,
                subject: previous.subject.clone(),
                body,
                from_thread_id: previous.thread_id.clone(),
                to_thread_id: result.as_ref().ok().and_then(|r| r.thread_id.clone()),
                to_run_id: result.as_ref().ok().map(|r| r.id.clone()),
                depth: 0,
            };
            match state.store.record_bot_message(message).await {
                Ok(_) => state
                    .automation_hub
                    .publish(crate::automation_hub::HubEvent::BotMessagesChanged),
                Err(err) => tracing::warn!("Could not display Knight handoff: {err}"),
            }
            previous = match result {
                Ok(run) => run,
                Err(_) => return,
            };
        }
    });
}

/// `bots.runNow`: starts a manual run in a fresh chat (or home chat), with optional project context.
async fn run_now(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotRunNowInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    match start_manual(state, input, vec![], String::new(), None).await {
        Ok(run) => serialize(BotRunNowResult { run }),
        Err(err) => Err(err),
    }
}

async fn start_manual(
    state: &Arc<DaemonState>,
    input: BotRunNowInput,
    remaining: Vec<BotRunNowInput>,
    reports: String,
    predecessor: Option<&str>,
) -> Result<kingscode_protocol::BotRun, RpcError> {
    let prompt = match input.prompt {
        Some(prompt) if !prompt.trim().is_empty() => prompt,
        _ => DEFAULT_RUN_NOW_PROMPT.to_string(),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    let outside_its_projects = || {
        invalid_params(format!(
            "{} only works in the projects you chose for it. Add this project in its setup to use it here.",
            bot.name
        ))
    };
    if input
        .project_id
        .as_ref()
        .is_some_and(|project_id| !works_in(&bot, project_id))
    {
        return Err(outside_its_projects());
    }
    let project_context = match input.project_id.as_deref() {
        Some(project_id) => match state.store.get_project(project_id).await {
            Ok(project) => Some((project.name, project.root_path)),
            Err(_) => return Err(invalid_params("The Knight project is no longer available.")),
        },
        None => None,
    };
    let place = run_place(
        state,
        input.source_thread_id.as_deref(),
        input.project_id.as_deref(),
        project_context.as_ref(),
    )
    .await;
    // The thread it was asked from may name a project the request did not.
    if let Some(place) = &place
        && !works_at(state, &bot, place).await
    {
        return Err(outside_its_projects());
    }
    let mut facts = Vec::new();
    if let Some(thread_id) = input.source_thread_id.as_deref() {
        facts.push(("source_thread".to_string(), thread_id.to_string()));
    }
    let model_override = match input.model_override {
        Some(selection) => {
            if selection.resolved_agent_id().trim().is_empty() {
                return Err(invalid_params("Model override needs a provider/agent id."));
            }
            Some(selection)
        }
        None => None,
    };
    let request = crate::bot_runner::BotRunRequest {
        target_thread_id: None,
        assignment_id: None,
        assignment_step_id: None,
        bot_id: input.id,
        prompt,
        runs_in: match input.runs_in {
            Some(runs_in) => runs_in,
            None => BotRunsIn::NewChat,
        },
        results_to: BotResultsTo::Chat,
        automation_id: None,
        event: Some(crate::bot_preamble::BotEvent {
            source: "manual".to_string(),
            kind: "run_now".to_string(),
            subject: input.subject.clone(),
            facts,
            untrusted: None,
        }),
        subject: input.subject,
        summoned_by_bot_id: None,
        collab_depth: 0,
        project_context,
        place,
        asked: input.asked.filter(|asked| !asked.trim().is_empty()),
        model_override,
    };
    match crate::bot_runner::admit(
        state,
        crate::bot_runner::Checkpoint {
            request,
            remaining,
            reports,
            project: input.project_id,
        },
        predecessor,
    )
    .await
    {
        Ok(run) => Ok(run),
        // An admission refusal is something the caller can fix, such as a paused bot.
        Err(message) => Err(RpcError {
            code: "invalid_params".to_string(),
            message,
        }),
    }
}

/// One saved automation as the event-trigger shape, or `None` when it is not exactly one
/// `RunBot` action (a row the bot's page cannot show or save).
fn event_trigger_from_record(record: AutomationRecord) -> Option<BotEventTrigger> {
    let mut actions = record.actions.into_iter();
    let Some(AutomationAction::RunBot {
        prompt,
        runs_in,
        results_to,
        ..
    }) = actions.next()
    else {
        tracing::warn!(automation_id = %record.automation.id, "bot automation is not a run_bot action");
        return None;
    };
    if actions.next().is_some() {
        tracing::warn!(automation_id = %record.automation.id, "bot automation has more than one action");
        return None;
    }
    Some(BotEventTrigger {
        automation: record.automation,
        prompt,
        runs_in,
        results_to,
    })
}

/// `bots.eventTriggers.list`: the bot's own event triggers.
async fn list_event_triggers(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotEventTriggersListInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    let records = match state.store.list_bot_automations(&bot.id).await {
        Ok(records) => records,
        Err(err) => return Err(map_core_error(err)),
    };
    serialize(BotEventTriggersListResult {
        triggers: records
            .into_iter()
            .filter_map(event_trigger_from_record)
            .collect(),
    })
}

/// `bots.eventTriggers.upsert`: saves a `RunBot` automation owned by the bot, so an event wakes
/// the bot instead of acting on a thread.
async fn upsert_event_trigger(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotEventTriggerUpsertInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let bot = match get_bot(state, &input.bot_id).await {
        Ok(bot) => bot,
        Err(err) => return Err(err),
    };
    if input.name.trim().is_empty() {
        return Err(invalid_params("An event trigger needs a name."));
    }
    if input.prompt.trim().is_empty() {
        return Err(invalid_params("An event trigger needs a prompt."));
    }
    // An edit may only change one of this bot's own triggers.
    if let Some(id) = input.id.as_deref() {
        let existing = match state.store.get_automation(id).await {
            Ok(record) => record,
            Err(err) => return Err(map_core_error(err)),
        };
        match existing.bot_id.as_deref() {
            Some(owner) if owner == bot.id.as_str() => {}
            _ => {
                return Err(invalid_params(
                    "That event trigger does not belong to this knight.",
                ));
            }
        }
    }
    let runs_in = match input.runs_in {
        Some(runs_in) => runs_in,
        None => BotRunsIn::default(),
    };
    let results_to = match input.results_to {
        Some(results_to) => results_to,
        None => BotResultsTo::default(),
    };
    let upsert = AutomationUpsertInput {
        id: input.id,
        // Any project scoping is a condition, so a trigger can be one bot's for every project.
        project_id: None,
        name: input.name,
        enabled: input.enabled,
        trigger: input.trigger,
        conditions: input.conditions,
        actions: vec![AutomationAction::RunBot {
            bot_id: bot.id.clone(),
            prompt: input.prompt,
            runs_in,
            results_to,
        }],
        max_iterations: None,
    };
    let automation = match crate::automation_rpc::save_automation(state, upsert).await {
        Ok(automation) => automation,
        Err(err) => return Err(err),
    };
    if let Err(err) = state
        .store
        .set_automation_bot(&automation.id, &bot.id)
        .await
    {
        return Err(map_core_error(err));
    }
    // The save's result is re-read so it carries the bot binding just written.
    let record = match state.store.get_automation(&automation.id).await {
        Ok(record) => record,
        Err(err) => return Err(map_core_error(err)),
    };
    let trigger = match event_trigger_from_record(record) {
        Some(trigger) => trigger,
        None => {
            return Err(internal_error(
                "the saved trigger is not a run_bot action".to_string(),
            ));
        }
    };
    state.automation_hub.publish(HubEvent::BotsChanged);
    serialize(BotEventTriggerMutationResult { trigger })
}

/// `bots.eventTriggers.delete`: removes one of the bot's own event triggers.
async fn delete_event_trigger(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotEventTriggerDeleteInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let record = match state.store.get_automation(&input.id).await {
        Ok(record) => record,
        Err(err) => return Err(map_core_error(err)),
    };
    if record.bot_id.is_none() {
        return Err(invalid_params(
            "That automation is not a knight's event trigger.",
        ));
    }
    match state.store.delete_automation(&input.id).await {
        Ok(()) => {
            state.automation_hub.reset_runs(&input.id);
            state
                .automation_hub
                .publish(HubEvent::AutomationRemoved(input.id.clone()));
            state.automation_hub.publish(HubEvent::BotsChanged);
            serialize(BotEventTriggerDeleteResult { id: input.id })
        }
        Err(err) => Err(map_core_error(err)),
    }
}

/// `bots.eventTriggers.runNow`: wakes the bot for one of its triggers at once, leaving the
/// trigger's record of events alone.
async fn run_event_trigger_now(state: &Arc<DaemonState>, params: Value) -> Result<Value, RpcError> {
    let input: BotEventTriggerRunNowInput = match parse(params) {
        Ok(input) => input,
        Err(err) => return Err(err),
    };
    let record = match state.store.get_automation(&input.id).await {
        Ok(record) => record,
        Err(err) => return Err(map_core_error(err)),
    };
    if record.bot_id.is_none() {
        return Err(invalid_params(
            "That automation is not a knight's event trigger.",
        ));
    }
    match crate::automation_rpc::run_automation_now(
        state,
        AutomationRunNowInput {
            id: input.id.clone(),
            thread_id: None,
        },
    )
    .await
    {
        // `run_automation_now` records the run; the trigger is re-read so its run count is fresh.
        Ok(_run) => match state.store.get_automation(&input.id).await {
            Ok(record) => match event_trigger_from_record(record) {
                Some(trigger) => serialize(BotEventTriggerMutationResult { trigger }),
                None => Err(internal_error(
                    "the triggered automation is not a run_bot action".to_string(),
                )),
            },
            Err(err) => Err(map_core_error(err)),
        },
        Err(err) => Err(err),
    }
}

/// Dispatches one `bots.*` RPC. `reply_tx`/`req_seq` are for the streaming methods.
pub(crate) async fn dispatch(
    state: &Arc<DaemonState>,
    method: &str,
    params: Value,
    reply_tx: &mpsc::WeakSender<WsOutbound>,
    req_seq: u64,
    subs: &crate::ws::ConnectionSubscriptions,
) -> Result<Value, RpcError> {
    match method {
        "bots.summaries.list" | "bots.summaries.subscribe" => {
            let input: BotSummariesListInput = rpc_value!(parse(params));
            let rx = state.automation_hub.subscribe();
            let initial = rpc_value!(summaries(state, input.clone()).await);
            if method.ends_with(".subscribe") {
                crate::automation_rpc::spawn_topic_forwarder(
                    state,
                    reply_tx,
                    subs,
                    req_seq,
                    rx,
                    TOPIC_BOT_SUMMARIES,
                    |e| matches!(e, HubEvent::BotsChanged | HubEvent::BotRunFinished { .. }),
                    move |state| {
                        let input = input.clone();
                        async move { summaries(&state, input).await.ok() }
                    },
                );
            }
            Ok(initial)
        }
        "bots.assignments.list" | "bots.assignments.subscribe" => {
            let input: BotAssignmentsListInput = rpc_value!(parse(params));
            let rx = state.automation_hub.subscribe();
            let initial = rpc_value!(assignments(state, input.clone()).await);
            if method.ends_with(".subscribe") {
                crate::automation_rpc::spawn_topic_forwarder(
                    state,
                    reply_tx,
                    subs,
                    req_seq,
                    rx,
                    TOPIC_BOT_ASSIGNMENTS,
                    |e| {
                        matches!(
                            e,
                            HubEvent::BotAssignmentsChanged | HubEvent::BotRunFinished { .. }
                        )
                    },
                    move |state| {
                        let input = input.clone();
                        async move { assignments(&state, input).await.ok() }
                    },
                );
            }
            Ok(initial)
        }
        method if method.starts_with("bots.assignments.") => {
            // Keep the nested assignment and admission futures off the RPC dispatcher stack.
            Box::pin(assignment_rpc(state, method, params)).await
        }
        "bots.subscribe" => {
            let snapshot = match bots_snapshot(state).await {
                Ok(snapshot) => snapshot,
                Err(err) => return Err(err),
            };
            crate::automation_rpc::spawn_topic_forwarder(
                state,
                reply_tx,
                subs,
                req_seq,
                state.automation_hub.subscribe(),
                TOPIC_BOTS,
                |event| matches!(event, HubEvent::BotsChanged),
                |state| async move {
                    match bots_snapshot(&state).await {
                        Ok(snapshot) => serde_json::to_value(snapshot).ok(),
                        Err(_) => None,
                    }
                },
            );
            serialize(snapshot)
        }
        "bots.templates" => list_templates(),
        "bots.create" => create_bot(state, params).await,
        "bots.update" => update_bot(state, params).await,
        "bots.setPaused" => set_paused(state, params).await,
        "bots.delete" => delete_bot(state, params).await,
        "bots.readHome" => read_home(state, params).await,
        "bots.writeHome" => write_home(state, params).await,
        "bots.skills.list" => list_skills(state, params).await,
        "bots.skills.write" => write_skill(state, params).await,
        "bots.skills.delete" => delete_skill(state, params).await,
        "bots.skills.catalog" => list_skill_catalog(params).await,
        "bots.skills.previewImport" => preview_skill_import(params).await,
        "bots.skills.importToBot" => import_skill_to_bot(state, params).await,
        "bots.knowledge.list" => list_knowledge_rpc(state, params).await,
        "bots.knowledge.addFile" => add_knowledge_file_rpc(state, params).await,
        "bots.knowledge.addLink" => add_knowledge_link_rpc(state, params).await,
        "bots.knowledge.addFolder" => add_knowledge_folder_rpc(state, params).await,
        "bots.knowledge.update" => update_knowledge_rpc(state, params).await,
        "bots.knowledge.delete" => delete_knowledge_rpc(state, params).await,
        "bots.knowledge.readPreview" => read_knowledge_preview_rpc(state, params).await,
        "bots.chats.list" => list_chats(state, params).await,
        "bots.chats.new" => new_chat(state, params).await,
        "bots.schedules.list" => list_schedules(state, params).await,
        "bots.schedules.upsert" => upsert_schedule(state, params).await,
        "bots.schedules.delete" => delete_schedule(state, params).await,
        "bots.schedules.runNow" => run_schedule_now(state, params).await,
        "bots.runs.forThread" => list_runs_for_thread(state, params).await,
        "bots.runs.list" => list_runs(state, params).await,
        "bots.runOrder" => run_order(state, params).await,
        "bots.runNow" => run_now(state, params).await,
        "bots.items.list" => list_items(state, params).await,
        "bots.items.show" => show_item(state, params).await,
        "bots.items.setStatus" => set_item_status(state, params).await,
        "bots.items.comment" => comment_item(state, params).await,
        "bots.items.answer" => answer_item(state, params).await,
        "bots.eventTriggers.list" => list_event_triggers(state, params).await,
        "bots.eventTriggers.upsert" => upsert_event_trigger(state, params).await,
        "bots.eventTriggers.delete" => delete_event_trigger(state, params).await,
        "bots.eventTriggers.runNow" => run_event_trigger_now(state, params).await,
        "bots.messages.list" => list_messages(state, params).await,
        "bots.messages.subscribe" => {
            let input: BotMessagesListInput = match parse(params) {
                Ok(input) => input,
                Err(_) => BotMessagesListInput {
                    bot_id: None,
                    limit: None,
                },
            };
            let limit = match input.limit {
                Some(limit) => limit,
                None => DEFAULT_MESSAGES_LIMIT,
            };
            // Listen first, so a message recorded while the snapshot is read is not missed.
            let events = state.automation_hub.subscribe();
            let snapshot = match bot_messages_snapshot(state, input.bot_id.as_deref(), limit).await
            {
                Ok(snapshot) => snapshot,
                Err(err) => return Err(err),
            };
            let filter_bot_id = input.bot_id;
            crate::automation_rpc::spawn_topic_forwarder(
                state,
                reply_tx,
                subs,
                req_seq,
                events,
                TOPIC_BOT_MESSAGES,
                |event| matches!(event, HubEvent::BotMessagesChanged),
                move |state| {
                    let filter = filter_bot_id.clone();
                    async move {
                        match bot_messages_snapshot(&state, filter.as_deref(), limit).await {
                            Ok(snapshot) => serde_json::to_value(snapshot).ok(),
                            Err(_) => None,
                        }
                    }
                },
            );
            serialize(snapshot)
        }
        other => Err(RpcError {
            code: "internal_error".to_string(),
            message: format!("no bots handler for {other}"),
        }),
    }
}

/// Take ownership before the generic thread restart worker can send a second turn.
pub(crate) async fn recover_knights(state: &Arc<DaemonState>, threads: &mut Vec<String>) {
    use kingscode_protocol::BotRunStatus;
    let rows = match state.store.knight_checkpoints().await {
        Ok(rows) => rows,
        Err(err) => {
            tracing::warn!("Cannot load Knight checkpoints: {err}");
            return;
        }
    };
    for (id, raw) in rows {
        let Ok(run) = state.store.get_bot_run(&id).await else {
            continue;
        };
        if let Some(thread) = run.thread_id.as_ref() {
            threads.retain(|t| t != thread);
        }

        let Ok(saved) = serde_json::from_str::<crate::bot_runner::Checkpoint>(&raw) else {
            if run.status == BotRunStatus::Queued {
                // Only the queue owner may fail a queued request.
                continue;
            }
            let _ = state
                .store
                .finish_bot_run(
                    &id,
                    BotRunStatus::Failed,
                    None,
                    Some("Unreadable Knight checkpoint"),
                )
                .await;
            continue;
        };
        // A run that ended during this loop may have let the queue start this one already.
        if run.status == BotRunStatus::Running && !state.driven_bot_runs.lock().contains(&id) {
            resume_knight(state, &id).await;
        }
        if !saved.remaining.is_empty() {
            continue_order(state, run, saved.remaining, saved.reports);
        }
    }
    if let Ok(ids) = state.store.list_bots_with_queued_runs().await {
        for id in ids {
            crate::bot_runner::drain_bot_queue(state, &id).await;
        }
    }
    crate::bot_assignments::recover_assignments(state).await;
}

/// Carries on with a run from its checkpoint, unless what it was allowed to do has changed since.
async fn resume_knight(state: &Arc<DaemonState>, run_id: &str) {
    use kingscode_protocol::BotRunStatus;
    let rows = match state.store.knight_checkpoints().await {
        Ok(rows) => rows,
        Err(err) => {
            tracing::warn!("Cannot load a Knight checkpoint: {err}");
            return;
        }
    };
    let Some((id, raw)) = rows.into_iter().find(|(id, _)| id == run_id) else {
        return;
    };
    let Ok(run) = state.store.get_bot_run(&id).await else {
        return;
    };
    let Ok(saved) = serde_json::from_str::<crate::bot_runner::Checkpoint>(&raw) else {
        return;
    };
    let Ok(bot) = get_bot(state, &run.bot_id).await else {
        return;
    };
    if bot.paused || !crate::bot_runner::authorized(state, &bot, &saved).await {
        // The knight may not work now, but the owner still learns what may already have happened.
        if crate::bot_runner::ask_about_uncertain_actions(state, &bot, &run).await {
            return;
        }
        let _ = state
            .store
            .finish_bot_run(
                &id,
                BotRunStatus::Failed,
                None,
                Some("Knight paused or project access changed"),
            )
            .await;
        return;
    }
    tokio::spawn(crate::bot_runner::drive_run(
        Arc::clone(state),
        bot,
        saved.request,
        run,
    ));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_public_addresses_may_be_fetched() {
        for local in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "255.255.255.255",
            "::1",
            "::",
            "::ffff:127.0.0.1",
            "64:ff9b::7f00:1",
            "2002:7f00:1::",
            "fe80::1",
            "fd00::1",
            "ff02::1",
            "2001:db8::1",
        ] {
            let ip = match local.parse::<IpAddr>() {
                Ok(ip) => ip,
                Err(err) => panic!("{local}: {err}"),
            };
            assert!(!is_public_ip(ip), "{local} is not public");
        }
        for public in [
            "1.1.1.1",
            "140.82.112.3",
            "2606:4700:4700::1111",
            "64:ff9b::101:101",
        ] {
            let ip = match public.parse::<IpAddr>() {
                Ok(ip) => ip,
                Err(err) => panic!("{public}: {err}"),
            };
            assert!(is_public_ip(ip), "{public} is public");
        }
    }

    #[test]
    fn urls_naming_a_local_host_are_refused() {
        for url in [
            "http://localhost/x",
            "http://localhost./x",
            "http://api.localhost/x",
            "http://printer.local/x",
            "http://127.1/x",
            "http://2130706433/x",
            "http://[::ffff:10.0.0.1]/x",
            "file:///etc/passwd",
        ] {
            assert!(validate_public_http_url(url).is_err(), "{url}");
        }
        assert!(validate_public_http_url("https://example.com/a").is_ok());
    }

    #[tokio::test]
    async fn a_name_that_resolves_to_this_machine_is_refused() {
        // Skips the name check on purpose: what it resolves to has to be refused on its own.
        let url = match url::Url::parse("http://localhost:80/") {
            Ok(url) => url,
            Err(err) => panic!("{err}"),
        };
        assert!(resolve_public_addrs(&url).await.is_err());
    }
}
