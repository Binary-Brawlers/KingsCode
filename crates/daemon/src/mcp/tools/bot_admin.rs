//! Normal user threads can manage knights with approval cards. Trusted managers may make
//! routine edits directly. Only trusted managers may delete. Bot chats and delegated threads cannot use these tools.
//!
//! Creating or deleting a bot always asks the user on a card. So does anything that would let a
//! thread act through a bot with more access than it has itself: giving a bot that access, or
//! steering one that already has it. A card that gives a bot such access also shows what the bot
//! was told before, since that may not have needed a card. A card nobody answers times out, and
//! nothing happens.

use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use base64::{Engine, engine::general_purpose::STANDARD};
use kingscode_core::ScheduledTaskRecord;
use kingscode_protocol::{
    AutomationCondition, AutomationTrigger, Bot, BotEventTriggerUpsertInput, BotHomeFile,
    BotItemStatus, BotScheduleUpsertInput, InteractionMode, RuntimeMode,
    ScheduledTaskUpsertSchedule, TaskModelSelection, Thread,
};
use kingscode_protocol::{BotKnowledgeEntry, BotKnowledgeKind};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use tokio::io::AsyncReadExt;

use super::bots::{
    MAX_COMMENT_CHARS, MAX_ID_CHARS, MAX_SCHEDULE_PROMPT_CHARS, MAX_SCHEDULE_TITLE_CHARS,
    item_summary, parse_bot_schedule, parse_status, required_number, schedule_input_schema,
    schedule_results_to, schedule_runs_in,
};
use super::cloud::{ask_to_allow, on_one_line};
use super::delegation::runtime_mode_rank;
use super::{
    ToolContext, ToolResult, ToolSpec, model_choice, optional_text, required_text,
    resolve_enabled_agent_id,
};
use crate::ws::ConnectionSubscriptions;
use crate::{DaemonState, bot_home, bot_rpc};

const CARD_LABEL: &str = "KingsCode knights";
const MAX_NAME_CHARS: usize = 80;
const MAX_PURPOSE_CHARS: usize = 1_000;
const MAX_INSTRUCTIONS_CHARS: usize = 16_000;
const MAX_PROMPT_CHARS: usize = 4_000;
const MAX_MODEL_CHARS: usize = 200;
const MAX_WORD_CHARS: usize = 100;
const MAX_PROJECTS: usize = 50;
const MAX_CONDITIONS: usize = 10;
/// Recent runs `bots_status` returns.
const STATUS_RUNS: i64 = 10;
/// Most text a card shows for a bot with more access than the thread. Longer text is refused,
/// never cut short: the user must see all of what such a bot will be told.
const MAX_CARD_CHARS: usize = 4_000;
/// How much of a new bot's instructions its card quotes when the bot has no extra access.
const CARD_EXCERPT_CHARS: usize = 400;

const MAX_KNOWLEDGE_FILES_PER_CALL: usize = 10;
const MAX_KNOWLEDGE_LINKS_PER_CALL: usize = 10;
const MAX_KNOWLEDGE_TOTAL_BYTES: usize = 10 * 1024 * 1024;

const NOT_ALLOWED: &str =
    "This thread cannot manage knights or its management permission was revoked.";
const PLAN_MODE: &str = "Plan-mode threads can look at knights (bots) but not change them.";
const BOT_CHANGED: &str = "The knight changed while waiting for the user. Nothing was changed.";

/// Whether `thread` may use these tools at all.
pub(super) fn can_access(thread: &Thread) -> bool {
    thread.bot_id.is_none() && thread.subagent.is_none()
}

pub(super) fn is_trusted_manager(thread: &Thread) -> bool {
    can_access(thread) && thread.can_manage_bots == Some(true)
}

fn bot_id_schema() -> Value {
    json!({ "type": "string", "maxLength": MAX_ID_CHARS, "description": "The bot's id, from bots_list." })
}

fn access_schema(description: &str) -> Value {
    json!({
        "type": "string",
        "enum": ["approval-required", "auto-accept-edits", "auto", "full-access"],
        "description": description,
    })
}

/// The fields `bots_create` and `bots_update` share.
fn profile_properties(access: &str) -> Map<String, Value> {
    let mut properties = Map::new();
    for (name, schema) in [
        (
            "name",
            json!({ "type": "string", "maxLength": MAX_NAME_CHARS }),
        ),
        (
            "purpose",
            json!({ "type": "string", "maxLength": MAX_PURPOSE_CHARS, "description": "One or two sentences on what the bot is for." }),
        ),
        (
            "instructions",
            json!({ "type": "string", "maxLength": MAX_INSTRUCTIONS_CHARS, "description": "The bot's SOUL.md in full: who it is, how it works, its rules." }),
        ),
        (
            "project_ids",
            json!({ "type": "array", "maxItems": MAX_PROJECTS, "items": { "type": "string", "maxLength": MAX_ID_CHARS }, "description": "Projects it works in, from project_list. Empty means every project." }),
        ),
        (
            "agent_id",
            json!({ "type": "string", "maxLength": MAX_ID_CHARS, "description": "The agent it runs on, from orchestrator_capabilities." }),
        ),
        (
            "model",
            json!({ "type": "string", "maxLength": MAX_MODEL_CHARS, "description": "A model that agent offers." }),
        ),
        ("options", model_choice::options_schema()),
        ("access", access_schema(access)),
    ] {
        properties.insert(name.to_string(), schema);
    }
    properties
}

pub(super) fn specs(trusted_manager: bool) -> Vec<ToolSpec> {
    let mut create =
        profile_properties("What it may do without asking. Defaults to approval-required.");
    let metadata = json!({"title":{"type":"string","maxLength":160},"note":{"type":"string","maxLength":1000},"tag":{"type":"string","maxLength":64}});
    let mut file = metadata.clone();
    let mut link = metadata;
    if let Some(props) = file.as_object_mut() {
        props.extend([
            ("path".into(),json!({"type":"string","description":"Project, worktree or current thread attachment path."})),
            ("file_name".into(),json!({"type":"string","description":"Safe basename. Required for inline content."})),
            ("content".into(),json!({"type":"string","description":"Inline text or markdown instead of a path."})),
            ("kind".into(),json!({"type":"string","enum":["file","image"]})),
        ]);
    }
    if let Some(props) = link.as_object_mut() {
        props.insert("url".into(), json!({"type":"string"}));
        props.insert("snapshot".into(), json!({"type":"boolean","default":false}));
    }
    create.insert("knowledge_files".into(),json!({"type":"array","maxItems":MAX_KNOWLEDGE_FILES_PER_CALL,"items":{"type":"object","properties":file}}));
    create.insert("knowledge_links".into(),json!({"type":"array","maxItems":MAX_KNOWLEDGE_LINKS_PER_CALL,"items":{"type":"object","properties":link,"required":["url"]}}));
    let mut add = serde_json::Map::new();
    add.insert("bot_id".into(), bot_id_schema());
    for fields in [file, link] {
        if let Value::Object(props) = fields {
            add.extend(props);
        }
    }
    let mut update = profile_properties(
        "What it may do without asking. More than this thread has needs the user's approval.",
    );
    update.insert("bot_id".to_string(), bot_id_schema());
    let mut specs = vec![
        ToolSpec {
            name: "bots_list",
            description: "List every knight. A knight is the user's own specialist agent; the app calls it a knight, these tools call it a bot. Gives its id, purpose, access, whether it is paused, and how many of its items wait on the user.",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
        ToolSpec {
            name: "bots_status",
            description: "Show how one bot is doing: its settings, recent runs, work items, schedules and event triggers.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "bot_id": bot_id_schema(),
                    "include_closed": { "type": "boolean", "description": "Also list done and canceled items." },
                    "include_instructions": { "type": "boolean", "description": "Also return its instructions (SOUL.md). Read them before replacing them." },
                },
                "required": ["bot_id"],
            }),
        },
        ToolSpec {
            name: "bots_create",
            description: "Create any specialist or lead/boss knight directly from chat with user approval on a card. Write comprehensive instructions (SOUL.md). For boss, lead or reviewer knights explain peer collaboration with bot_list, bot_assign_step, bot_check_peer, bot_artifact_attach and bot_message_peer. Attach .md or reference files via knowledge_files (path or file_name + content, 3 MB each, 10 MiB total) and URLs via knowledge_links. Reply with [Customize appearance](customizeLink) using the returned URL and the @slug handle to summon the knight.",
            input_schema: json!({
                "type": "object",
                "properties": create,
                "required": ["name", "purpose"],
            }),
        },
        ToolSpec {
            name: "bots_knowledge_list",
            description: "List a knight's knowledge entries and their ids.",
            input_schema: json!({"type":"object","properties":{"bot_id":bot_id_schema()},"required":["bot_id"]}),
        },
        ToolSpec {
            name: "bots_knowledge_add",
            description: "Attach one reference to a knight. Supply a path, inline content with file_name, or an HTTP(S) url.",
            input_schema: json!({"type":"object","properties":add,"required":["bot_id"]}),
        },
        ToolSpec {
            name: "bots_knowledge_delete",
            description: "Remove one knowledge entry from a knight.",
            input_schema: json!({"type":"object","properties":{"bot_id":bot_id_schema(),"entry_id":{"type":"string"}},"required":["bot_id","entry_id"]}),
        },
        ToolSpec {
            name: "bots_update",
            description: "Change a bot. Fields you leave out stay as they are; instructions are replaced in full.",
            input_schema: json!({
                "type": "object",
                "properties": update,
                "required": ["bot_id"],
            }),
        },
        ToolSpec {
            name: "bots_delete",
            description: "Delete a bot, its schedules and triggers, and archive its chats. The user approves it on a card. To stop a bot for now, pause it instead.",
            input_schema: json!({
                "type": "object",
                "properties": { "bot_id": bot_id_schema() },
                "required": ["bot_id"],
            }),
        },
        ToolSpec {
            name: "bots_set_paused",
            description: "Pause a bot so nothing wakes it, or resume it.",
            input_schema: json!({
                "type": "object",
                "properties": { "bot_id": bot_id_schema(), "paused": { "type": "boolean" } },
                "required": ["bot_id", "paused"],
            }),
        },
        ToolSpec {
            name: "bots_run_now",
            description: "Start a run of a bot now, in a new chat. It works on its own; check on it with bots_status.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "bot_id": bot_id_schema(),
                    "prompt": { "type": "string", "maxLength": MAX_PROMPT_CHARS, "description": "What to do this time. Defaults to its usual work." },
                },
                "required": ["bot_id"],
            }),
        },
        ToolSpec {
            name: "bots_assign",
            description: "Start a tracked Knight assignment (single or team) in the current project from a normal chat. Use this when the user asks knights by name to collaborate, delegate, or review.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "brief": { "type": "string", "maxLength": MAX_INSTRUCTIONS_CHARS, "description": "The full task brief." },
                    "lead_bot": { "type": "string", "maxLength": MAX_ID_CHARS, "description": "Lead knight id, slug, or name (required for lead mode)." },
                    "teammates": { "type": "array", "maxItems": 24, "items": { "type": "string", "maxLength": MAX_ID_CHARS }, "description": "Optional teammate knight ids, slugs, or names." },
                    "mode": { "type": "string", "enum": ["lead", "ordered", "parallel"], "description": "Assignment mode; defaults to lead." },
                    "title": { "type": "string", "maxLength": MAX_SCHEDULE_TITLE_CHARS },
                    "acceptance_criteria": { "type": "string", "maxLength": MAX_INSTRUCTIONS_CHARS },
                    "project_id": { "type": "string", "maxLength": MAX_ID_CHARS, "description": "Optional project id; defaults to this thread's project when non-scratch." }
                },
                "required": ["brief"],
            }),
        },
        ToolSpec {
            name: "bots_schedule_save",
            description: "Add a schedule that wakes a bot, or change one by id. When changing, fields you leave out stay as they are.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "bot_id": bot_id_schema(),
                    "id": { "type": "string", "maxLength": MAX_ID_CHARS, "description": "The schedule to change, from bots_status. Leave out to add one." },
                    "title": { "type": "string", "maxLength": MAX_SCHEDULE_TITLE_CHARS },
                    "prompt": { "type": "string", "maxLength": MAX_SCHEDULE_PROMPT_CHARS, "description": "What to do when it fires." },
                    "schedule": schedule_input_schema(),
                    "enabled": { "type": "boolean" },
                    "runs_in": runs_in_schema(),
                    "results_to": results_to_schema(),
                },
                "required": ["bot_id"],
            }),
        },
        ToolSpec {
            name: "bots_schedule_delete",
            description: "Delete one of a bot's schedules.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "bot_id": bot_id_schema(),
                    "id": { "type": "string", "maxLength": MAX_ID_CHARS },
                },
                "required": ["bot_id", "id"],
            }),
        },
        ToolSpec {
            name: "bots_trigger_save",
            description: "Add an event that wakes a bot, such as a merged pull request, or change one by id. When changing, fields you leave out stay as they are.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "bot_id": bot_id_schema(),
                    "id": { "type": "string", "maxLength": MAX_ID_CHARS, "description": "The trigger to change, from bots_status. Leave out to add one." },
                    "name": { "type": "string", "maxLength": MAX_SCHEDULE_TITLE_CHARS },
                    "prompt": { "type": "string", "maxLength": MAX_SCHEDULE_PROMPT_CHARS, "description": "What to do when it fires." },
                    "trigger": {
                        "type": "object",
                        "description": "One of: pull_request_state { state: open, merged, closed, checks_failed, checks_passed or any }; turn_ended { outcome: completed, failed or interrupted; any when left out }; thread_status { status: settled or any }; scheduled_task_ran { taskId }.",
                        "properties": {
                            "type": { "type": "string", "enum": ["pull_request_state", "turn_ended", "thread_status", "scheduled_task_ran"] },
                            "state": { "type": "string" },
                            "outcome": { "type": "string" },
                            "status": { "type": "string" },
                            "taskId": { "type": "string" },
                        },
                        "required": ["type"],
                    },
                    "conditions": {
                        "type": "array",
                        "maxItems": MAX_CONDITIONS,
                        "description": "All must match: project_is { projectId }, thread_title_contains { text }, agent_is { agentId }, detail_contains { text }.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "type": { "type": "string", "enum": ["project_is", "thread_title_contains", "agent_is", "detail_contains"] },
                                "projectId": { "type": "string" },
                                "agentId": { "type": "string" },
                                "text": { "type": "string" },
                            },
                            "required": ["type"],
                        },
                    },
                    "enabled": { "type": "boolean" },
                    "runs_in": runs_in_schema(),
                    "results_to": results_to_schema(),
                },
                "required": ["bot_id"],
            }),
        },
        ToolSpec {
            name: "bots_trigger_delete",
            description: "Delete one of a bot's event triggers.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "bot_id": bot_id_schema(),
                    "id": { "type": "string", "maxLength": MAX_ID_CHARS },
                },
                "required": ["bot_id", "id"],
            }),
        },
        ToolSpec {
            name: "bots_item_update",
            description: "Update one of a bot's work items: set its status, comment on it, or answer its question. An answer wakes the bot and reaches it as the user's own decision, so only pass on what the user told you.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "bot_id": bot_id_schema(),
                    "number": { "type": "integer", "description": "The item's number, from bots_status." },
                    "status": { "type": "string", "enum": ["planned", "working", "waiting", "done", "canceled"] },
                    "comment": { "type": "string", "maxLength": MAX_COMMENT_CHARS },
                    "answer": { "type": "string", "maxLength": MAX_COMMENT_CHARS, "description": "The user's answer to the item's question." },
                },
                "required": ["bot_id", "number"],
            }),
        },
    ];
    if !trusted_manager {
        specs.retain(|tool| !tool.name.contains("delete"));
    }
    specs
}

fn runs_in_schema() -> Value {
    json!({ "type": "string", "enum": ["new_chat", "home_chat"], "description": "Where a run works; new_chat unless set." })
}

fn results_to_schema() -> Value {
    json!({ "type": "string", "enum": ["chat", "notification", "none"], "description": "Where the outcome goes; notification unless set." })
}

/// Runs a `bots_*` tool; `None` when there is no such tool.
pub(super) async fn call(ctx: &ToolContext, name: &str, args: &Value) -> Option<ToolResult> {
    let Some(tool) = start(ctx, name, args) else {
        return None;
    };
    Some(match tool.await {
        Ok(value) => ToolResult::Ok(value),
        Err(message) => ToolResult::Err(message),
    })
}

type ToolFuture<'a> = Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>>;

/// The tool's work, not yet begun. The tools' futures are large. Making them here, outside an
/// async function, keeps them off the stack while one runs; Windows overflows it otherwise.
fn start<'a>(ctx: &'a ToolContext, name: &str, args: &'a Value) -> Option<ToolFuture<'a>> {
    Some(match name {
        "bots_list" => Box::pin(list(ctx)),
        "bots_status" => Box::pin(status(ctx, args)),
        "bots_create" => Box::pin(create(ctx, args)),
        "bots_knowledge_list" => Box::pin(knowledge_list(ctx, args)),
        "bots_knowledge_add" => Box::pin(knowledge_add(ctx, args)),
        "bots_knowledge_delete" => Box::pin(knowledge_delete(ctx, args)),
        "bots_update" => Box::pin(update(ctx, args)),
        "bots_delete" => Box::pin(delete(ctx, args)),
        "bots_set_paused" => Box::pin(set_paused(ctx, args)),
        "bots_run_now" => Box::pin(run_now(ctx, args)),
        "bots_assign" => Box::pin(assign(ctx, args)),
        "bots_schedule_save" => Box::pin(schedule_save(ctx, args)),
        "bots_schedule_delete" => Box::pin(schedule_delete(ctx, args)),
        "bots_trigger_save" => Box::pin(trigger_save(ctx, args)),
        "bots_trigger_delete" => Box::pin(trigger_delete(ctx, args)),
        "bots_item_update" => Box::pin(item_update(ctx, args)),
        _ => return None,
    })
}

/// Runs a `bots.*` RPC, returning its result or a readable failure. It goes straight to the bot
/// handlers: the app's full dispatcher needs far more stack, on top of what the tool already uses.
async fn rpc(state: &Arc<DaemonState>, method: &str, params: Value) -> Result<Value, String> {
    if state.shutting_down.load(Ordering::SeqCst) {
        return Err("KingsCode is shutting down".to_string());
    }
    // These methods open no subscriptions, so the channel and bookkeeping stay unused.
    let (out_tx, _out_rx) = tokio::sync::mpsc::channel(1);
    let subs = ConnectionSubscriptions::new();
    let reply_tx = out_tx.downgrade();
    match Box::pin(bot_rpc::dispatch(
        state, method, params, &reply_tx, 0, &subs,
    ))
    .await
    {
        Ok(value) => Ok(value),
        Err(err) => Err(format!("{}: {}", err.code, err.message)),
    }
}

/// Recheck the caller even when the provider cached its tool list.
async fn reader(ctx: &ToolContext) -> Result<Thread, String> {
    match ctx.state.store.get_thread(&ctx.session.thread_id).await {
        Ok(thread) if can_access(&thread) => Ok(thread),
        _ => Err(NOT_ALLOWED.to_string()),
    }
}

/// [`reader`], for a call that changes something.
async fn writer(ctx: &ToolContext) -> Result<Thread, String> {
    match reader(ctx).await {
        Ok(thread) if thread.interaction_mode == InteractionMode::Plan => {
            Err(PLAN_MODE.to_string())
        }
        other => other,
    }
}

/// Deletion requires explicit management permission, even for cached tool calls.
async fn trusted_writer(ctx: &ToolContext) -> Result<Thread, String> {
    match reader(ctx).await {
        Ok(thread) if !is_trusted_manager(&thread) => Err(NOT_ALLOWED.to_string()),
        Ok(thread) if thread.interaction_mode == InteractionMode::Plan => {
            Err(PLAN_MODE.to_string())
        }
        other => other,
    }
}

async fn recheck_writer(ctx: &ToolContext, was_trusted: bool) -> Result<(), String> {
    match writer(ctx).await {
        Ok(now) if was_trusted && !is_trusted_manager(&now) => Err(NOT_ALLOWED.to_string()),
        Ok(_) => Ok(()),
        Err(message) => Err(message),
    }
}

async fn bot_by_id(ctx: &ToolContext, id: &str) -> Result<Bot, String> {
    let root = bot_home::bots_root(ctx.state.store.data_dir());
    match ctx.state.store.get_bot(id, &root).await {
        Ok(bot) => Ok(bot),
        Err(kingscode_core::CoreError::NotFound(_)) => {
            Err("No bot has that id. Use bots_list to find it.".to_string())
        }
        Err(err) => Err(format!("Could not read the bot: {err}")),
    }
}

async fn bot_arg(ctx: &ToolContext, args: &Value) -> Result<Bot, String> {
    match required_text(args, "bot_id", MAX_ID_CHARS) {
        Ok(id) => bot_by_id(ctx, &id).await,
        Err(message) => Err(message),
    }
}

fn optional_bool(args: &Value, key: &str) -> Result<Option<bool>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(flag)) => Ok(Some(*flag)),
        Some(_) => Err(format!("`{key}` must be true or false")),
    }
}

/// An access level as the app names it.
fn access_name(mode: RuntimeMode) -> &'static str {
    match mode {
        RuntimeMode::ApprovalRequired => "asks before acting",
        RuntimeMode::AutoAcceptEdits => "edits files without asking",
        RuntimeMode::Auto => "auto",
        RuntimeMode::FullAccess => "full access",
    }
}

fn access_arg(args: &Value) -> Result<Option<RuntimeMode>, String> {
    match optional_text(args, "access", MAX_WORD_CHARS) {
        Ok(Some(word)) => match serde_json::from_value(json!(word)) {
            Ok(mode) => Ok(Some(mode)),
            Err(_) => Err(
                "`access` must be approval-required, auto-accept-edits, auto or full-access"
                    .to_string(),
            ),
        },
        Ok(None) => Ok(None),
        Err(message) => Err(message),
    }
}

/// The `project_ids` argument, each checked to exist.
async fn projects_arg(
    ctx: &ToolContext,
    args: &Value,
) -> Result<Option<Vec<kingscode_protocol::Project>>, String> {
    let ids = match args.get("project_ids") {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Array(ids)) if ids.len() <= MAX_PROJECTS => ids,
        Some(_) => {
            return Err(format!(
                "`project_ids` must be a list of at most {MAX_PROJECTS} project ids"
            ));
        }
    };
    let mut projects: Vec<kingscode_protocol::Project> = Vec::with_capacity(ids.len());
    for id in ids {
        let Some(id) = id.as_str() else {
            return Err("`project_ids` must be a list of project ids".to_string());
        };
        match ctx.state.store.get_project(id).await {
            Ok(project) => {
                if !projects.iter().any(|known| known.id == project.id) {
                    projects.push(project);
                }
            }
            Err(_) => return Err(format!("No project has the id `{id}`")),
        }
    }
    Ok(Some(projects))
}

/// The agent, model and options the arguments ask for, checked against what the agent offers.
/// Without `agent_id` the choice is for `current`'s agent, else the app's default one.
async fn model_arg(
    ctx: &ToolContext,
    args: &Value,
    current: Option<&TaskModelSelection>,
) -> Result<Option<TaskModelSelection>, String> {
    // Re-sending the bot's own agent is no change, even when that agent is disabled now.
    let agent_id = match optional_text(args, "agent_id", MAX_ID_CHARS) {
        Ok(agent_id) => {
            agent_id.filter(|id| current.is_none_or(|current| current.resolved_agent_id() != *id))
        }
        Err(message) => return Err(message),
    };
    let model = match optional_text(args, "model", MAX_MODEL_CHARS) {
        Ok(model) => model,
        Err(message) => return Err(message),
    };
    let options = match model_choice::parse_options_arg(args.get("options")) {
        Ok(options) => options,
        Err(message) => return Err(message),
    };
    if agent_id.is_none() && model.is_none() && options.is_empty() {
        return Ok(None);
    }
    let settings = match ctx.state.store.get_settings().await {
        Ok(settings) => settings,
        Err(err) => return Err(format!("Could not read settings: {err}")),
    };
    let agent_id = match agent_id.as_deref() {
        Some(requested) => match resolve_enabled_agent_id(&settings, requested) {
            Some(id) => Some(id),
            None => return Err(format!("`{requested}` is not an enabled agent")),
        },
        None => None,
    };
    // An alias of the bot's own agent changes nothing either, so its model stays too.
    let agent_id =
        agent_id.filter(|id| current.is_none_or(|current| current.resolved_agent_id() != *id));
    if agent_id.is_none() && model.is_none() && options.is_empty() {
        return Ok(None);
    }
    // Options belong to a model, so naming only options keeps the bot's model.
    let kept_model = match (&agent_id, &model, current) {
        (None, None, Some(current)) => current.model.clone(),
        _ => None,
    };
    let agent_id = match (agent_id, current) {
        (Some(agent_id), _) => agent_id.to_string(),
        (None, Some(current)) => current.resolved_agent_id(),
        (None, None) => settings.default_agent_id.clone(),
    };
    let wanted_model = model.or(kept_model);
    let selection = match model_choice::check(
        &ctx.state,
        &settings,
        &agent_id,
        wanted_model.as_deref(),
        &options,
    )
    .await
    {
        Ok(selection) => selection,
        Err(message) => return Err(message),
    };
    let options: Vec<Value> = selection
        .config_values
        .iter()
        .map(|option| json!({ "id": option.config_id, "value": option.value }))
        .collect();
    Ok(Some(TaskModelSelection {
        agent_id,
        instance_id: None,
        model: selection.model,
        options: (!options.is_empty()).then_some(Value::Array(options)),
    }))
}

/// What a change says to or about a bot, as its card shows it.
type CardLines<'a> = [(&'a str, &'a str)];

/// `lines` in full, or an error when they are too long for the user to be shown all of them.
fn full_card_text(lines: &CardLines<'_>) -> Result<String, String> {
    let text = lines
        .iter()
        .map(|(label, value)| format!(" {label}: {}.", on_one_line(value)))
        .collect::<String>();
    if text.chars().count() > MAX_CARD_CHARS {
        return Err(format!(
            "The user must see all of this before a bot with more access than this thread gets it, and it is longer than {MAX_CARD_CHARS} characters. Make it shorter."
        ));
    }
    Ok(text)
}

fn routine_card_text(lines: &CardLines<'_>) -> String {
    lines
        .iter()
        .map(|(label, value)| format!(" {label}: {}.", on_one_line(&excerpt(value))))
        .collect()
}

/// Whether acting through a bot with `access` would reach further than `caller` can itself.
fn exceeds(access: RuntimeMode, caller: &Thread) -> bool {
    runtime_mode_rank(access) > runtime_mode_rank(caller.runtime_mode)
}

/// The most access a run of `bot` can have. A chat keeps the access it was opened with, so lowering
/// the bot's own leaves its home chat, where runs can also land, as it was.
async fn reach(ctx: &ToolContext, bot: &Bot) -> Result<RuntimeMode, String> {
    let chats = match ctx.state.store.list_bot_threads(&bot.id).await {
        Ok(chats) => chats,
        Err(err) => return Err(format!("Could not read the bot's chats: {err}")),
    };
    Ok(chats
        .iter()
        .map(|chat| chat.runtime_mode)
        .fold(bot.runtime_mode, |most, mode| {
            if runtime_mode_rank(mode) > runtime_mode_rank(most) {
                mode
            } else {
                most
            }
        }))
}

/// Only trusted managers can skip approval, and only within their own access.
async fn allow_change(
    ctx: &ToolContext,
    caller: &Thread,
    bot: &Bot,
    action: &str,
    new_access: Option<RuntimeMode>,
    lines: &CardLines<'_>,
) -> Result<(), String> {
    let reach_before = match reach(ctx, bot).await {
        Ok(reach) => reach,
        Err(message) => return Err(message),
    };
    let raised = new_access.filter(|access| exceeds(*access, caller));
    let needs_escalation_card = exceeds(reach_before, caller) || raised.is_some();
    let was_trusted = is_trusted_manager(caller);
    if !needs_escalation_card && was_trusted {
        return Ok(());
    }
    let name = on_one_line(&bot.name);
    let question = if needs_escalation_card {
        let details = match full_card_text(lines) {
            Ok(details) => details,
            Err(message) => return Err(message),
        };
        let access = match raised {
            Some(access) => format!(
                "It would get more access than this thread: {}.",
                access_name(access)
            ),
            None if reach_before != bot.runtime_mode => format!(
                "One of its chats has more access than this thread: {}.",
                access_name(reach_before)
            ),
            None => format!(
                "It has more access than this thread: {}.",
                access_name(bot.runtime_mode)
            ),
        };
        format!("{action} the knight \"{name}\". {access}{details}")
    } else {
        format!(
            "{action} the knight \"{name}\".{}",
            routine_card_text(lines)
        )
    };
    if let Err(message) = ask_to_allow(
        ctx,
        caller,
        CARD_LABEL,
        "Allow this change to a knight?",
        &question,
    )
    .await
    {
        return Err(message);
    }
    still_allowed(ctx, bot, reach_before, was_trusted).await
}

/// Checks nothing the user's yes rested on changed while the card was open.
async fn still_allowed(
    ctx: &ToolContext,
    bot: &Bot,
    reach_before: RuntimeMode,
    was_trusted: bool,
) -> Result<(), String> {
    if let Err(message) = recheck_writer(ctx, was_trusted).await {
        return Err(message);
    }
    let now = match bot_by_id(ctx, &bot.id).await {
        Ok(now) => now,
        Err(message) => return Err(message),
    };
    match reach(ctx, &now).await {
        Ok(reach) if reach == reach_before && now.runtime_mode == bot.runtime_mode => Ok(()),
        Ok(_) => Err(BOT_CHANGED.to_string()),
        Err(message) => Err(message),
    }
}

/// What a bot works on and was told before, as a card names it. Off schedules and triggers count
/// too: turning one on later says nothing about its prompt.
async fn told_so_far(
    ctx: &ToolContext,
    bot_id: &str,
) -> Result<Vec<(&'static str, String)>, String> {
    let bot = match bot_by_id(ctx, bot_id).await {
        Ok(bot) => bot,
        Err(message) => return Err(message),
    };
    let home = std::path::Path::new(&bot.home_path);
    let instructions = match bot_home::read_home_file(home, BotHomeFile::Soul).await {
        Ok(soul) => soul,
        Err(message) => return Err(message),
    };
    let schedules = match ctx.state.store.list_bot_scheduled_tasks(&bot.id).await {
        Ok(records) => records,
        Err(err) => return Err(format!("Could not list the schedules: {err}")),
    };
    let triggers = match triggers_of(ctx, &bot).await {
        Ok(triggers) => triggers,
        Err(message) => return Err(message),
    };
    let mut projects = Vec::with_capacity(bot.project_ids.len());
    for id in &bot.project_ids {
        match ctx.state.store.get_project(id).await {
            Ok(project) => projects.push(project),
            Err(err) => return Err(format!("Could not read the bot's projects: {err}")),
        }
    }

    let mut told = vec![
        ("Purpose", bot.purpose.clone()),
        ("Works in", project_names(&projects)),
        ("Instructions", instructions),
    ];
    for record in &schedules {
        let when = json!(record.schedule);
        told.push((
            "Schedule",
            format!("{} {when}: {}", record.task.title, record.prompt),
        ));
    }
    for trigger in &triggers {
        let text = |pointer: &str| trigger.pointer(pointer).and_then(Value::as_str);
        let (Some(name), Some(event), Some(prompt)) = (
            text("/automation/name"),
            trigger.pointer("/automation/trigger"),
            text("/prompt"),
        ) else {
            return Err("Could not read one of the bot's triggers.".to_string());
        };
        told.push(("Trigger", format!("{name} {event}: {prompt}")));
    }
    told.retain(|(_, text)| !text.trim().is_empty());
    Ok(told)
}

fn bot_json(bot: &Bot) -> Map<String, Value> {
    let mut summary = Map::new();
    for (key, value) in [
        ("botId", json!(bot.id)),
        ("slug", json!(bot.slug)),
        (
            "profileLink",
            json!(format!("kingscode-knight://{}", bot.id)),
        ),
        (
            "customizeLink",
            json!(format!(
                "kingscode-knight://{}?tab=setup&section=profile",
                bot.id
            )),
        ),
        ("name", json!(bot.name)),
        ("purpose", json!(bot.purpose)),
        ("paused", json!(bot.paused)),
        ("access", json!(bot.runtime_mode)),
        ("agentId", json!(bot.model_selection.resolved_agent_id())),
        ("model", json!(bot.model_selection.model)),
        ("projectIds", json!(bot.project_ids)),
    ] {
        summary.insert(key.to_string(), value);
    }
    if let Some(reason) = &bot.disabled_reason {
        summary.insert("disabledReason".to_string(), json!(reason));
    }
    summary
}

async fn list(ctx: &ToolContext) -> Result<Value, String> {
    if let Err(message) = reader(ctx).await {
        return Err(message);
    }
    let store = &ctx.state.store;
    let bots = match store
        .list_bots(&bot_home::bots_root(store.data_dir()))
        .await
    {
        Ok(bots) => bots,
        Err(err) => return Err(format!("Could not list the bots: {err}")),
    };
    let mut entries = Vec::with_capacity(bots.len());
    for bot in &bots {
        let mut entry = bot_json(bot);
        let running = match store.count_running_bot_runs(&bot.id).await {
            Ok(count) => count,
            Err(err) => return Err(format!("Could not count a bot's runs: {err}")),
        };
        let waiting = match store.count_bot_items_needing_you(&bot.id).await {
            Ok(count) => count,
            Err(err) => return Err(format!("Could not count a bot's items: {err}")),
        };
        entry.insert("runningNow".to_string(), json!(running));
        entry.insert("itemsNeedingUser".to_string(), json!(waiting));
        entries.push(Value::Object(entry));
    }
    Ok(json!({ "bots": entries }))
}

fn schedule_json(record: &ScheduledTaskRecord) -> Value {
    json!({
        "id": record.task.id,
        "title": record.task.title,
        "prompt": record.prompt,
        "schedule": record.schedule,
        "enabled": record.task.enabled,
        "nextRunAt": record.task.next_run_at,
        "lastRunStatus": record.task.last_run_status,
    })
}

/// The bot's event triggers, as `bots.eventTriggers.list` returns them.
async fn triggers_of(ctx: &ToolContext, bot: &Bot) -> Result<Vec<Value>, String> {
    match rpc(
        &ctx.state,
        "bots.eventTriggers.list",
        json!({ "id": bot.id }),
    )
    .await
    {
        Ok(result) => Ok(match result.get("triggers") {
            Some(Value::Array(triggers)) => triggers.clone(),
            _ => Vec::new(),
        }),
        Err(message) => Err(message),
    }
}

async fn status(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    if let Err(message) = reader(ctx).await {
        return Err(message);
    }
    let bot = match bot_arg(ctx, args).await {
        Ok(bot) => bot,
        Err(message) => return Err(message),
    };
    let include_closed = match optional_bool(args, "include_closed") {
        Ok(flag) => flag == Some(true),
        Err(message) => return Err(message),
    };
    let include_instructions = match optional_bool(args, "include_instructions") {
        Ok(flag) => flag == Some(true),
        Err(message) => return Err(message),
    };
    let store = &ctx.state.store;
    let runs = match store.list_bot_runs(&bot.id, STATUS_RUNS).await {
        Ok(runs) => runs,
        Err(err) => return Err(format!("Could not list the runs: {err}")),
    };
    let items = match store.list_bot_items(&bot.id, include_closed).await {
        Ok(items) => items,
        Err(err) => return Err(format!("Could not list the items: {err}")),
    };
    let schedules = match store.list_bot_scheduled_tasks(&bot.id).await {
        Ok(records) => records,
        Err(err) => return Err(format!("Could not list the schedules: {err}")),
    };
    let triggers = match triggers_of(ctx, &bot).await {
        Ok(triggers) => triggers,
        Err(message) => return Err(message),
    };
    let mut result = bot_json(&bot);
    match knowledge_entries(ctx, &bot.id).await {
        Ok(entries) => result.insert("knowledge".into(), Value::Array(entries)),
        Err(message) => return Err(message),
    };
    let runs: Vec<Value> = runs
        .iter()
        .map(|run| {
            json!({
                "status": run.status,
                "subject": run.subject,
                "summary": run.summary,
                "error": run.error,
                "threadId": run.thread_id,
                "startedAt": run.started_at,
                "finishedAt": run.finished_at,
            })
        })
        .collect();
    let triggers: Vec<Value> = triggers
        .iter()
        .map(|trigger| {
            json!({
                "id": trigger.pointer("/automation/id"),
                "name": trigger.pointer("/automation/name"),
                "enabled": trigger.pointer("/automation/enabled"),
                "trigger": trigger.pointer("/automation/trigger"),
                "conditions": trigger.pointer("/automation/conditions"),
                "prompt": trigger.get("prompt"),
            })
        })
        .collect();
    for (key, value) in [
        ("recentRuns", Value::Array(runs)),
        (
            "items",
            Value::Array(items.iter().map(item_summary).collect()),
        ),
        (
            "schedules",
            Value::Array(schedules.iter().map(schedule_json).collect()),
        ),
        ("triggers", Value::Array(triggers)),
    ] {
        result.insert(key.to_string(), value);
    }
    if include_instructions {
        let home = std::path::Path::new(&bot.home_path);
        match bot_home::read_home_file(home, BotHomeFile::Soul).await {
            Ok(soul) => result.insert("instructions".to_string(), json!(soul)),
            Err(message) => return Err(message),
        };
    }
    Ok(Value::Object(result))
}

/// The projects a bot works in, as a card names them.
fn project_names(projects: &[kingscode_protocol::Project]) -> String {
    if projects.is_empty() {
        return "every project".to_string();
    }
    projects
        .iter()
        .map(|project| project.name.as_str())
        .collect::<Vec<_>>()
        .join(", ")
}

/// The agent and model a bot runs on, as a card names them.
fn model_name(selection: &TaskModelSelection) -> String {
    match &selection.model {
        Some(model) => format!("{} ({model})", selection.resolved_agent_id()),
        None => selection.resolved_agent_id(),
    }
}

/// The opening of `text`, saying so when it is not all of it.
fn excerpt(text: &str) -> String {
    let total = text.chars().count();
    if total <= CARD_EXCERPT_CHARS {
        return text.to_string();
    }
    let opening: String = text.chars().take(CARD_EXCERPT_CHARS).collect();
    format!("{opening}… (the first {CARD_EXCERPT_CHARS} of {total} characters)")
}

/// Keep the reviewed bytes in memory. Never reopen a path after approval.
struct PreparedKnowledge {
    params: Map<String, Value>,
    bytes: Option<Vec<u8>>,
    description: String,
}

impl PreparedKnowledge {
    fn card_lines(&self, show_text: bool) -> Vec<(&str, &str)> {
        let mut lines = vec![("Knowledge", self.description.as_str())];
        for (key, label) in [("title", "Title"), ("note", "Note"), ("tag", "Tag")] {
            if let Some(text) = self.params.get(key).and_then(Value::as_str) {
                lines.push((label, text));
            }
        }
        // Check the actual bytes, even when a caller renamed a text file as an image.
        if show_text
            && let Some(bytes) = &self.bytes
            && let Ok(text) = std::str::from_utf8(bytes)
        {
            lines.push(("Content", text));
        }
        lines
    }

    async fn attach(mut self, ctx: &ToolContext, id: &str) -> Result<Value, String> {
        self.params.insert("id".into(), json!(id));
        let method = if let Some(bytes) = self.bytes {
            self.params.insert(
                "contentBase64".into(),
                Value::String(STANDARD.encode(bytes)),
            );
            "bots.knowledge.addFile"
        } else {
            "bots.knowledge.addLink"
        };
        match rpc(&ctx.state, method, Value::Object(self.params)).await {
            Ok(result) => {
                match typed::<kingscode_protocol::BotKnowledgeMutationResult>(result, "knowledge") {
                    Ok(result) => Ok(knowledge_summary(&result.entry, false)),
                    Err(message) => Err(message),
                }
            }
            Err(message) => Err(format!("{}: {message}", self.description)),
        }
    }
}

fn knowledge_metadata(spec: &Value) -> Result<Map<String, Value>, String> {
    let mut params = Map::new();
    for (key, limit) in [("title", 160), ("note", 1000), ("tag", 64)] {
        match optional_text(spec, key, limit) {
            Ok(Some(text)) => {
                params.insert(key.into(), Value::String(text));
            }
            Ok(None) => {}
            Err(message) => return Err(message),
        }
    }
    Ok(params)
}

async fn knowledge_roots(ctx: &ToolContext, caller: &Thread) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(worktree) = &caller.worktree_path
        && let Ok(root) = tokio::fs::canonicalize(worktree).await
    {
        roots.push(root);
    }
    if let Ok(project) = ctx.state.store.get_project(&caller.project_id).await
        && let Ok(root) = tokio::fs::canonicalize(project.root_path).await
    {
        roots.push(root);
    }
    if !caller.id.is_empty()
        && caller
            .id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        && let Ok(root) =
            tokio::fs::canonicalize(ctx.state.store.db().blobs_dir().join(&caller.id)).await
    {
        roots.push(root);
    }
    roots
}

async fn read_knowledge_file(roots: &[PathBuf], path: &Path) -> Result<(String, Vec<u8>), String> {
    for root in roots {
        let Ok(resolved) = tokio::fs::canonicalize(root.join(path)).await else {
            continue;
        };
        if !resolved.starts_with(root)
            || !tokio::fs::metadata(&resolved)
                .await
                .is_ok_and(|m| m.is_file())
        {
            continue;
        }
        let Some(name) = resolved.file_name().and_then(|s| s.to_str()) else {
            return Err("Invalid knowledge file name.".into());
        };
        let file = match crate::confined_file::open(root, &resolved).await {
            Ok(file) => file,
            Err(err) => return Err(format!("Could not open {name}: {err}")),
        };
        let mut bytes = Vec::new();
        return match file
            .take((bot_home::MAX_KNOWLEDGE_FILE_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .await
        {
            Ok(_) => Ok((name.to_string(), bytes)),
            Err(err) => Err(format!("Could not read {name}: {err}")),
        };
    }
    Err("Knowledge path must be a regular file inside the worktree, project or this thread's attachments.".into())
}

fn knowledge_mime(name: &str, inline: bool) -> &'static str {
    let extension = Path::new(name)
        .extension()
        .and_then(|s| s.to_str())
        .map(str::to_ascii_lowercase);
    match extension.as_deref() {
        Some("md" | "markdown") => "text/markdown",
        Some("txt") => "text/plain",
        Some("json") => "application/json",
        Some("yaml" | "yml") => "application/yaml",
        Some("csv") => "text/csv",
        Some("pdf") => "application/pdf",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        _ if inline => "text/plain",
        _ => "application/octet-stream",
    }
}

async fn prepare_knowledge_files(
    ctx: &ToolContext,
    caller: &Thread,
    specs: &[Value],
) -> Result<Vec<PreparedKnowledge>, String> {
    if specs.len() > MAX_KNOWLEDGE_FILES_PER_CALL {
        return Err("At most 10 knowledge files per call.".into());
    }
    let roots = if specs.iter().any(|s| s.get("path").is_some()) {
        knowledge_roots(ctx, caller).await
    } else {
        Vec::new()
    };
    let mut files = Vec::new();
    let mut total = 0;
    for spec in specs {
        let mut params = match knowledge_metadata(spec) {
            Ok(params) => params,
            Err(message) => return Err(message),
        };
        let inline = spec.get("content").is_some();
        let (basename, bytes) = match (spec.get("path"), spec.get("content"), spec.get("url")) {
            (Some(Value::String(path)), None, None) => {
                match read_knowledge_file(&roots, Path::new(path)).await {
                    Ok(file) => file,
                    Err(message) => return Err(message),
                }
            }
            (None, Some(Value::String(content)), None) => {
                (String::new(), content.as_bytes().to_vec())
            }
            _ => return Err("Supply exactly one file path or inline content.".into()),
        };
        total += bytes.len();
        if bytes.is_empty()
            || bytes.len() > bot_home::MAX_KNOWLEDGE_FILE_BYTES
            || total > MAX_KNOWLEDGE_TOTAL_BYTES
        {
            return Err(
                "Knowledge files must be nonempty, at most 3 MB each and 10 MiB total.".into(),
            );
        }
        let name = match spec.get("file_name") {
            None => basename.as_str(),
            Some(Value::String(name)) => name.as_str(),
            _ => return Err("Invalid file_name.".into()),
        };
        if name.trim().is_empty()
            || name == "."
            || name.contains(['/', '\\'])
            || name.contains("..")
            || name.chars().any(char::is_control)
        {
            return Err("Provide a safe file_name without path components.".into());
        }
        let mime = knowledge_mime(name, inline);
        let kind = match spec.get("kind") {
            None if !inline && mime.starts_with("image/") => BotKnowledgeKind::Image,
            None => BotKnowledgeKind::File,
            Some(Value::String(kind)) if kind == "file" => BotKnowledgeKind::File,
            Some(Value::String(kind)) if kind == "image" && !inline => BotKnowledgeKind::Image,
            _ => return Err("Use file or image for paths and file for inline content.".into()),
        };
        let size = if bytes.len() < 1024 {
            format!("{} B", bytes.len())
        } else {
            format!("{:.1} KB", bytes.len() as f64 / 1024.0)
        };
        let label = if kind == BotKnowledgeKind::Image {
            "image"
        } else {
            "file"
        };
        params.insert("fileName".into(), json!(name));
        params.insert("mimeType".into(), json!(mime));
        params.insert("kind".into(), json!(kind));
        files.push(PreparedKnowledge {
            params,
            bytes: Some(bytes),
            description: format!("{label} {name} ({size})"),
        });
    }
    Ok(files)
}

fn prepare_knowledge_links(specs: &[Value]) -> Result<Vec<PreparedKnowledge>, String> {
    if specs.len() > MAX_KNOWLEDGE_LINKS_PER_CALL {
        return Err("At most 10 knowledge links per call.".into());
    }
    let mut links = Vec::new();
    for spec in specs {
        let Some(url) = spec.get("url").and_then(Value::as_str) else {
            return Err("A knowledge link requires a URL.".into());
        };
        if spec.get("path").is_some()
            || spec.get("content").is_some()
            || url.chars().any(char::is_control)
        {
            return Err(
                "Provide an HTTP(S) URL without file content, path or control characters.".into(),
            );
        }
        let url = match bot_rpc::validate_public_http_url(url) {
            Ok(url) => url,
            Err(message) => return Err(message),
        };
        let snapshot = match optional_bool(spec, "snapshot") {
            Ok(value) => value == Some(true),
            Err(message) => return Err(message),
        };
        let mut params = match knowledge_metadata(spec) {
            Ok(params) => params,
            Err(message) => return Err(message),
        };
        params.insert("url".into(), json!(url.as_str()));
        params.insert("snapshot".into(), json!(snapshot));
        let description = if snapshot {
            format!("Snapshot of {url}")
        } else {
            url.to_string()
        };
        links.push(PreparedKnowledge {
            params,
            bytes: None,
            description,
        });
    }
    Ok(links)
}

fn knowledge_summary(entry: &BotKnowledgeEntry, detailed: bool) -> Value {
    let file_name = entry
        .path
        .as_deref()
        .and_then(|p| Path::new(p).file_name())
        .and_then(|s| s.to_str());
    let mut summary = json!({"id":entry.id,"kind":entry.kind,"title":entry.title,"fileName":file_name,"url":entry.url});
    if detailed && let Some(fields) = summary.as_object_mut() {
        fields.insert("note".into(), json!(entry.note));
        fields.insert("tag".into(), json!(entry.tag));
        fields.insert("sizeBytes".into(), json!(entry.size_bytes));
    }
    summary
}

async fn knowledge_entries(ctx: &ToolContext, id: &str) -> Result<Vec<Value>, String> {
    let result = match rpc(&ctx.state, "bots.knowledge.list", json!({"id":id})).await {
        Ok(result) => result,
        Err(message) => return Err(message),
    };
    match typed::<kingscode_protocol::BotKnowledgeListResult>(result, "knowledge") {
        Ok(result) => Ok(result
            .entries
            .iter()
            .map(|entry| knowledge_summary(entry, true))
            .collect()),
        Err(message) => Err(message),
    }
}

async fn knowledge_list(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    if let Err(message) = reader(ctx).await {
        return Err(message);
    }
    let bot = match bot_arg(ctx, args).await {
        Ok(bot) => bot,
        Err(message) => return Err(message),
    };
    knowledge_entries(ctx, &bot.id)
        .await
        .map(|entries| json!({"entries":entries}))
}

async fn knowledge_add(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let caller = match writer(ctx).await {
        Ok(caller) => caller,
        Err(message) => return Err(message),
    };
    let bot = match bot_arg(ctx, args).await {
        Ok(bot) => bot,
        Err(message) => return Err(message),
    };
    let spec = std::slice::from_ref(args);
    let prepared = if args.get("url").is_some() {
        prepare_knowledge_links(spec)
    } else {
        prepare_knowledge_files(ctx, &caller, spec).await
    };
    let entry = match prepared {
        Ok(mut entries) => match entries.pop() {
            Some(entry) => entry,
            None => return Err("Provide one reference.".into()),
        },
        Err(message) => return Err(message),
    };
    let lines = entry.card_lines(true);
    if let Err(message) =
        allow_change(ctx, &caller, &bot, "Attach knowledge to", None, &lines).await
    {
        return Err(message);
    }
    entry.attach(ctx, &bot.id).await
}

async fn knowledge_delete(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let caller = match trusted_writer(ctx).await {
        Ok(caller) => caller,
        Err(message) => return Err(message),
    };
    let bot = match bot_arg(ctx, args).await {
        Ok(bot) => bot,
        Err(message) => return Err(message),
    };
    let id = match required_text(args, "entry_id", MAX_ID_CHARS) {
        Ok(id) => id,
        Err(message) => return Err(message),
    };
    let entries = match knowledge_entries(ctx, &bot.id).await {
        Ok(entries) => entries,
        Err(message) => return Err(message),
    };
    let Some(entry) = entries
        .iter()
        .find(|entry| entry.get("id").and_then(Value::as_str) == Some(&id))
    else {
        return Err("That knight has no knowledge entry with that id.".into());
    };
    let description = entry.to_string();
    if let Err(message) = allow_change(
        ctx,
        &caller,
        &bot,
        "Remove knowledge from",
        None,
        &[("Entry", &description)],
    )
    .await
    {
        return Err(message);
    }
    rpc(
        &ctx.state,
        "bots.knowledge.delete",
        json!({"id":bot.id,"entryId":id}),
    )
    .await
}

async fn create(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let caller = match writer(ctx).await {
        Ok(caller) => caller,
        Err(message) => return Err(message),
    };
    let name = match required_text(args, "name", MAX_NAME_CHARS) {
        Ok(name) => name,
        Err(message) => return Err(message),
    };
    let purpose = match required_text(args, "purpose", MAX_PURPOSE_CHARS) {
        Ok(purpose) => purpose,
        Err(message) => return Err(message),
    };
    let instructions = match optional_text(args, "instructions", MAX_INSTRUCTIONS_CHARS) {
        Ok(instructions) => instructions,
        Err(message) => return Err(message),
    };
    let access = match access_arg(args) {
        Ok(Some(access)) => access,
        Ok(None) => RuntimeMode::ApprovalRequired,
        Err(message) => return Err(message),
    };
    let projects = match projects_arg(ctx, args).await {
        Ok(Some(projects)) => projects,
        Ok(None) => Vec::new(),
        Err(message) => return Err(message),
    };
    let model_selection = match model_arg(ctx, args, None).await {
        Ok(selection) => selection,
        Err(message) => return Err(message),
    };

    let has_extra_access = exceeds(access, &caller);
    let project_names = project_names(&projects);
    let model_name = model_selection.as_ref().map(model_name);
    let files = match args.get("knowledge_files") {
        None => &[] as &[Value],
        Some(Value::Array(files)) => files.as_slice(),
        _ => return Err("knowledge_files must be an array.".into()),
    };
    let mut knowledge = match prepare_knowledge_files(ctx, &caller, files).await {
        Ok(files) => files,
        Err(message) => return Err(message),
    };
    if let Some(links) = args.get("knowledge_links") {
        let Some(links) = links.as_array() else {
            return Err("knowledge_links must be an array.".into());
        };
        match prepare_knowledge_links(links) {
            Ok(links) => knowledge.extend(links),
            Err(message) => return Err(message),
        }
    }
    let mut lines = vec![("Purpose", purpose.as_str()), ("Works in", &project_names)];
    if let Some(model) = &model_name {
        lines.push(("Runs on", model));
    }
    if let Some(text) = &instructions {
        lines.push(("Instructions", text));
    }
    for item in &knowledge {
        lines.extend(item.card_lines(has_extra_access));
    }
    let details = if has_extra_access {
        match full_card_text(&lines) {
            Ok(details) => details,
            Err(message) => return Err(message),
        }
    } else {
        routine_card_text(&lines)
    };
    let question = format!(
        "Create the knight \"{}\". Access: {}{}.{details}",
        on_one_line(&name),
        access_name(access),
        if has_extra_access {
            ", more than this thread has"
        } else {
            ""
        },
    );
    if let Err(message) =
        ask_to_allow(ctx, &caller, CARD_LABEL, "Create this knight?", &question).await
    {
        return Err(message);
    }
    if let Err(message) = recheck_writer(ctx, is_trusted_manager(&caller)).await {
        return Err(message);
    }

    let project_ids: Vec<&str> = projects.iter().map(|project| project.id.as_str()).collect();
    let params = json!({
        "name": name,
        "purpose": purpose,
        "soul": instructions,
        "projectIds": project_ids,
        "modelSelection": model_selection,
        "runtimeMode": access,
    });
    let created = match rpc(&ctx.state, "bots.create", params).await {
        Ok(created) => created,
        Err(message) => return Err(format!("Could not create the bot ({message})")),
    };
    let bot = match read_bot(created) {
        Ok(bot) => bot,
        Err(message) => return Err(message),
    };
    let mut summary = bot_json(&bot);
    let mut attached = Vec::new();
    let mut errors = Vec::new();
    for item in knowledge {
        match item.attach(ctx, &bot.id).await {
            Ok(entry) => attached.push(entry),
            Err(message) => errors.push(message),
        }
    }
    summary.insert("attachedKnowledge".into(), Value::Array(attached));
    if !errors.is_empty() {
        summary.insert("knowledgeErrors".into(), json!(errors));
    }
    Ok(Value::Object(summary))
}

/// The `{ bot }` a `bots.*` change returns, in the shape these tools use.
fn bot_result(result: Value) -> Result<Value, String> {
    read_bot(result).map(|bot| Value::Object(bot_json(&bot)))
}

fn read_bot(result: Value) -> Result<Bot, String> {
    match result
        .get("bot")
        .cloned()
        .map(serde_json::from_value::<Bot>)
    {
        Some(Ok(bot)) => Ok(bot),
        _ => Err("KingsCode could not read the bot back. Check it with bots_list.".to_string()),
    }
}

async fn update(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let caller = match writer(ctx).await {
        Ok(caller) => caller,
        Err(message) => return Err(message),
    };
    let bot = match bot_arg(ctx, args).await {
        Ok(bot) => bot,
        Err(message) => return Err(message),
    };
    let name = match optional_text(args, "name", MAX_NAME_CHARS) {
        Ok(name) => name,
        Err(message) => return Err(message),
    };
    let purpose = match optional_text(args, "purpose", MAX_PURPOSE_CHARS) {
        Ok(purpose) => purpose,
        Err(message) => return Err(message),
    };
    let instructions = match optional_text(args, "instructions", MAX_INSTRUCTIONS_CHARS) {
        Ok(instructions) => instructions,
        Err(message) => return Err(message),
    };
    let access = match access_arg(args) {
        Ok(access) => access,
        Err(message) => return Err(message),
    };
    let projects = match projects_arg(ctx, args).await {
        Ok(projects) => projects,
        Err(message) => return Err(message),
    };
    let model_selection = match model_arg(ctx, args, Some(&bot.model_selection)).await {
        Ok(selection) => selection,
        Err(message) => return Err(message),
    };

    let mut settings = Map::new();
    let mut lines: Vec<(&str, &str)> = Vec::new();
    let project_names = projects.as_deref().map(project_names);
    let model_name = model_selection.as_ref().map(model_name);
    if let Some(name) = &name {
        settings.insert("name".to_string(), json!(name));
        lines.push(("New name", name));
    }
    if let Some(purpose) = &purpose {
        settings.insert("purpose".to_string(), json!(purpose));
        lines.push(("Purpose", purpose));
    }
    if let (Some(projects), Some(names)) = (&projects, &project_names) {
        let ids: Vec<&str> = projects.iter().map(|project| project.id.as_str()).collect();
        settings.insert("projectIds".to_string(), json!(ids));
        lines.push(("Works in", names));
    }
    if let (Some(selection), Some(name)) = (&model_selection, &model_name) {
        settings.insert("modelSelection".to_string(), json!(selection));
        lines.push(("Runs on", name));
    }
    if let Some(access) = access {
        settings.insert("runtimeMode".to_string(), json!(access));
        lines.push(("Access", access_name(access)));
    }
    if let Some(text) = &instructions {
        lines.push(("Instructions", text));
    }
    if lines.is_empty() {
        return Err("Nothing to change: give at least one field besides `bot_id`.".to_string());
    }
    // The bot takes what it was told before into its new access, so the user sees that as well.
    let is_raised = access.is_some_and(|access| exceeds(access, &caller));
    let told = if is_raised {
        match told_so_far(ctx, &bot.id).await {
            Ok(told) => told,
            Err(message) => return Err(message),
        }
    } else {
        Vec::new()
    };
    let replaced: Vec<&str> = lines.iter().map(|(label, _)| *label).collect();
    for (label, text) in &told {
        if !replaced.contains(label) {
            lines.push((*label, text));
        }
    }
    if let Err(message) = allow_change(ctx, &caller, &bot, "Change", access, &lines).await {
        return Err(message);
    }
    if is_raised {
        match told_so_far(ctx, &bot.id).await {
            Ok(now) if now == told => {}
            Ok(_) => return Err(BOT_CHANGED.to_string()),
            Err(message) => return Err(message),
        }
    }

    // Instructions first: a failed write must not leave a bot with new access and old rules.
    if let Some(text) = &instructions
        && let Err(message) = rpc(
            &ctx.state,
            "bots.writeHome",
            json!({ "id": bot.id, "file": BotHomeFile::Soul, "content": text }),
        )
        .await
    {
        return Err(format!("Could not save the instructions ({message})"));
    }
    if settings.is_empty() {
        return Ok(Value::Object(bot_json(&bot)));
    }
    settings.insert("id".to_string(), json!(bot.id));
    match rpc(&ctx.state, "bots.update", Value::Object(settings)).await {
        Ok(updated) => bot_result(updated),
        Err(message) => Err(format!("Could not change the bot ({message})")),
    }
}

async fn delete(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let caller = match trusted_writer(ctx).await {
        Ok(caller) => caller,
        Err(message) => return Err(message),
    };
    let bot = match bot_arg(ctx, args).await {
        Ok(bot) => bot,
        Err(message) => return Err(message),
    };
    let question = format!(
        "Delete the knight \"{}\", with its schedules and triggers. Its chats are archived.",
        on_one_line(&bot.name)
    );
    if let Err(message) =
        ask_to_allow(ctx, &caller, CARD_LABEL, "Delete this knight?", &question).await
    {
        return Err(message);
    }
    if let Err(message) = recheck_writer(ctx, is_trusted_manager(&caller)).await {
        return Err(message);
    }
    match rpc(&ctx.state, "bots.delete", json!({ "id": bot.id })).await {
        Ok(_) => Ok(json!({ "deleted": bot.id })),
        Err(message) => Err(format!("Could not delete the bot ({message})")),
    }
}

async fn set_paused(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let caller = match writer(ctx).await {
        Ok(caller) => caller,
        Err(message) => return Err(message),
    };
    let bot = match bot_arg(ctx, args).await {
        Ok(bot) => bot,
        Err(message) => return Err(message),
    };
    let paused = match optional_bool(args, "paused") {
        Ok(Some(paused)) => paused,
        Ok(None) => return Err("`paused` is required".to_string()),
        Err(message) => return Err(message),
    };
    // Stopping a bot never reaches further than the thread; letting it run again might.
    let action = if paused { "Pause" } else { "Resume" };
    if (!paused || !is_trusted_manager(&caller))
        && let Err(message) = allow_change(ctx, &caller, &bot, action, None, &[]).await
    {
        return Err(message);
    }
    match rpc(
        &ctx.state,
        "bots.setPaused",
        json!({ "id": bot.id, "paused": paused }),
    )
    .await
    {
        Ok(result) => bot_result(result),
        Err(message) => Err(format!("Could not change the bot ({message})")),
    }
}

async fn resolve_bot_ref(ctx: &ToolContext, wanted: &str) -> Result<Bot, String> {
    let trimmed = wanted.trim();
    if trimmed.is_empty() {
        return Err("Knight reference cannot be empty.".to_string());
    }
    let bots = match ctx
        .state
        .store
        .list_bots(&bot_home::bots_root(ctx.state.store.data_dir()))
        .await
    {
        Ok(bots) => bots,
        Err(err) => return Err(format!("Could not list knights: {err}")),
    };
    let slug = trimmed.trim_start_matches('@');
    let lowered = trimmed.to_lowercase();
    bots.into_iter()
        .find(|b| b.id == trimmed || b.slug.eq_ignore_ascii_case(slug) || b.name.to_lowercase() == lowered)
        .ok_or_else(|| format!("No knight found matching '{trimmed}'. Use bots_list to see available knights."))
}

async fn assign(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let caller = match writer(ctx).await {
        Ok(caller) => caller,
        Err(message) => return Err(message),
    };
    let brief = match required_text(args, "brief", MAX_INSTRUCTIONS_CHARS) {
        Ok(brief) => brief,
        Err(message) => return Err(message),
    };
    let mode_raw = match optional_text(args, "mode", 32) {
        Ok(mode) => mode,
        Err(message) => return Err(message),
    };
    let mode = match mode_raw.as_deref() {
        None | Some("lead") => kingscode_protocol::BotAssignmentMode::Lead,
        Some("ordered") => kingscode_protocol::BotAssignmentMode::Ordered,
        Some("parallel") => kingscode_protocol::BotAssignmentMode::Parallel,
        Some(other) => return Err(format!("Unknown mode '{other}': use lead, ordered, or parallel")),
    };
    let title = match optional_text(args, "title", MAX_SCHEDULE_TITLE_CHARS) {
        Ok(t) => t,
        Err(message) => return Err(message),
    };
    let acceptance_criteria = match optional_text(args, "acceptance_criteria", MAX_INSTRUCTIONS_CHARS) {
        Ok(c) => c,
        Err(message) => return Err(message),
    };
    let project_id = match optional_text(args, "project_id", MAX_ID_CHARS) {
        Ok(Some(pid)) => Some(pid),
        Ok(None) => match ctx.state.store.get_project(&caller.project_id).await {
            Ok(p) if !crate::scratch::is_scratch_root(ctx.state.store.data_dir(), &p.root_path) => {
                Some(p.id)
            }
            _ => None,
        },
        Err(message) => return Err(message),
    };
    let lead = match optional_text(args, "lead_bot", MAX_ID_CHARS) {
        Ok(Some(ref_str)) => match resolve_bot_ref(ctx, &ref_str).await {
            Ok(bot) => Some(bot),
            Err(message) => return Err(message),
        },
        Ok(None) => None,
        Err(message) => return Err(message),
    };
    if mode == kingscode_protocol::BotAssignmentMode::Lead && lead.is_none() {
        return Err("`lead_bot` is required when mode is 'lead'.".to_string());
    }
    let mut teammates = Vec::new();
    if let Some(Value::Array(items)) = args.get("teammates") {
        for item in items {
            let Some(ref_str) = item.as_str() else {
                return Err("`teammates` entries must be strings.".to_string());
            };
            let bot = match resolve_bot_ref(ctx, ref_str).await {
                Ok(bot) => bot,
                Err(message) => return Err(message),
            };
            if lead.as_ref().is_some_and(|l| l.id == bot.id)
                || teammates.iter().any(|b: &Bot| b.id == bot.id)
            {
                continue;
            }
            teammates.push(bot);
        }
    }
    let mut all_involved = Vec::new();
    if let Some(ref l) = lead {
        all_involved.push(l);
    }
    all_involved.extend(teammates.iter());
    if all_involved.is_empty() {
        return Err("Specify `lead_bot` or at least one knight in `teammates`.".to_string());
    }
    for bot in &all_involved {
        if bot.paused {
            return Err(format!("{} is paused and cannot be assigned.", bot.name));
        }
        if let Some(ref pid) = project_id
            && !bot_rpc::works_in(bot, pid)
        {
            return Err(format!("{} cannot work in project '{pid}'.", bot.name));
        }
        let lines = [("Brief", brief.as_str())];
        if let Err(message) = allow_change(ctx, &caller, bot, "Assign", None, &lines).await {
            return Err(message);
        }
    }
    let steps = if mode == kingscode_protocol::BotAssignmentMode::Lead {
        let Some(ref lead_bot) = lead else {
            return Err("`lead_bot` is required when mode is 'lead'.".to_string());
        };
        let mut lines = Vec::new();
        if teammates.is_empty() {
            lines.push(format!(
                "You are @{}, the Lead Knight. Coordinate the brief, delegate steps using bot_assign_step to relevant eligible Knights from your assignment roster, and consolidate their reports into a final answer.",
                lead_bot.slug
            ));
        } else {
            lines.push(format!(
                "You are @{}, the Lead Knight. Coordinate the brief, delegate steps using bot_assign_step to the named teammates below and any other relevant eligible Knights from your assignment roster, and consolidate their reports into a final answer.",
                lead_bot.slug
            ));
            for b in &teammates {
                lines.push(format!("- @{} — {} ({})", b.slug, b.name, b.purpose));
            }
        }
        lines.push(String::new());
        lines.push("Original brief".to_string());
        lines.push(brief.clone());
        vec![kingscode_protocol::BotAssignmentStepInput {
            bot_id: lead_bot.id.clone(),
            role_label: Some("Lead".to_string()),
            instructions: Some(lines.join("\n")),
            acceptance_criteria: None,
            model_override: None,
            depends_on_step_ids: Vec::new(),
            use_worktree: None,
        }]
    } else {
        all_involved
            .iter()
            .map(|b| kingscode_protocol::BotAssignmentStepInput {
                bot_id: b.id.clone(),
                role_label: lead
                    .as_ref()
                    .filter(|l| l.id == b.id && all_involved.len() > 1)
                    .map(|_| "Lead".to_string()),
                instructions: Some(brief.clone()),
                acceptance_criteria: None,
                model_override: None,
                depends_on_step_ids: Vec::new(),
                use_worktree: None,
            })
            .collect()
    };
    let input = kingscode_protocol::BotAssignmentCreateInput {
        title,
        brief,
        acceptance_criteria,
        mode,
        lead_bot_id: lead.as_ref().map(|l| l.id.clone()),
        auto_resume_lead: Some(
            mode == kingscode_protocol::BotAssignmentMode::Lead
                || (lead.is_some() && all_involved.len() > 1),
        ),
        project_id,
        source_thread_id: Some(ctx.session.thread_id.clone()),
        source_scope_key: None,
        model_overrides: None,
        steps,
        artifacts: Vec::new(),
    };
    let assignment = match crate::bot_assignments::create_and_start_assignment(&ctx.state, input).await {
        Ok(a) => a,
        Err(message) => return Err(message),
    };
    Ok(json!({
        "assignmentId": assignment.id,
        "status": assignment.status,
        "mode": assignment.mode,
        "steps": assignment.steps.iter().map(|s| json!({
            "stepId": s.id,
            "bot": s.bot_slug,
            "status": s.status,
            "threadId": s.thread_id,
        })).collect::<Vec<_>>(),
    }))
}

async fn run_now(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let caller = match writer(ctx).await {
        Ok(caller) => caller,
        Err(message) => return Err(message),
    };
    let bot = match bot_arg(ctx, args).await {
        Ok(bot) => bot,
        Err(message) => return Err(message),
    };
    let prompt = match optional_text(args, "prompt", MAX_PROMPT_CHARS) {
        Ok(prompt) => prompt,
        Err(message) => return Err(message),
    };
    let mut lines = Vec::new();
    if let Some(prompt) = &prompt {
        lines.push(("Prompt", prompt.as_str()));
    }
    if let Err(message) = allow_change(ctx, &caller, &bot, "Run", None, &lines).await {
        return Err(message);
    }
    match rpc(
        &ctx.state,
        "bots.runNow",
        json!({ "id": bot.id, "prompt": prompt }),
    )
    .await
    {
        Ok(result) => Ok(json!({
            "started": true,
            "status": result.pointer("/run/status"),
        })),
        Err(message) => Err(format!("Could not start a run ({message})")),
    }
}

/// `value` read as `T`, or an error naming the argument it came from.
fn typed<T: DeserializeOwned>(value: Value, key: &str) -> Result<T, String> {
    match serde_json::from_value(value) {
        Ok(typed) => Ok(typed),
        Err(err) => Err(format!("`{key}` is not valid: {err}")),
    }
}

async fn schedule_save(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let caller = match writer(ctx).await {
        Ok(caller) => caller,
        Err(message) => return Err(message),
    };
    let bot = match bot_arg(ctx, args).await {
        Ok(bot) => bot,
        Err(message) => return Err(message),
    };
    let id = match optional_text(args, "id", MAX_ID_CHARS) {
        Ok(id) => id,
        Err(message) => return Err(message),
    };
    let existing = match &id {
        Some(id) => match ctx.state.store.list_bot_scheduled_tasks(&bot.id).await {
            Ok(records) => match records.into_iter().find(|record| record.task.id == *id) {
                Some(record) => Some(record),
                None => return Err("That bot has no schedule with that id.".to_string()),
            },
            Err(err) => return Err(format!("Could not read the schedule: {err}")),
        },
        None => None,
    };
    let title = match optional_text(args, "title", MAX_SCHEDULE_TITLE_CHARS) {
        Ok(Some(title)) => title,
        Ok(None) => match &existing {
            Some(record) => record.task.title.clone(),
            None => return Err("`title` is required for a new schedule".to_string()),
        },
        Err(message) => return Err(message),
    };
    let prompt = match optional_text(args, "prompt", MAX_SCHEDULE_PROMPT_CHARS) {
        Ok(Some(prompt)) => prompt,
        Ok(None) => match &existing {
            Some(record) => record.prompt.clone(),
            None => return Err("`prompt` is required for a new schedule".to_string()),
        },
        Err(message) => return Err(message),
    };
    let schedule: ScheduledTaskUpsertSchedule = match (args.get("schedule"), &existing) {
        (Some(schedule), _) if !schedule.is_null() => match parse_bot_schedule(schedule) {
            Ok(schedule) => schedule,
            Err(message) => return Err(message),
        },
        // Saved as it is. A webhook keeps its URL and secret, which are stored apart.
        (_, Some(record)) => match typed(json!(record.schedule), "schedule") {
            Ok(schedule) => schedule,
            Err(message) => return Err(message),
        },
        (_, None) => return Err("`schedule` is required for a new schedule".to_string()),
    };
    let enabled = match optional_bool(args, "enabled") {
        Ok(Some(enabled)) => enabled,
        Ok(None) => existing.as_ref().is_none_or(|record| record.task.enabled),
        Err(message) => return Err(message),
    };
    let runs_in = match (&existing, args.get("runs_in")) {
        (Some(record), None | Some(Value::Null)) => record.bot_runs_in,
        _ => match schedule_runs_in(args) {
            Ok(runs_in) => runs_in,
            Err(message) => return Err(message),
        },
    };
    let results_to = match (&existing, args.get("results_to")) {
        (Some(record), None | Some(Value::Null)) => record.bot_results_to,
        _ => match schedule_results_to(args) {
            Ok(results_to) => results_to,
            Err(message) => return Err(message),
        },
    };
    let when = json!(schedule).to_string();
    let lines = [
        ("Title", title.as_str()),
        ("When", when.as_str()),
        ("Prompt", prompt.as_str()),
        ("Turned on", if enabled { "yes" } else { "no" }),
    ];
    if let Err(message) = allow_change(ctx, &caller, &bot, "Schedule", None, &lines).await {
        return Err(message);
    }
    let input = BotScheduleUpsertInput {
        bot_id: bot.id,
        id,
        title,
        prompt,
        enabled,
        schedule,
        runs_in: Some(runs_in),
        results_to: Some(results_to),
    };
    match bot_rpc::save_bot_schedule(&ctx.state, input).await {
        Ok(schedule) => Ok(json!({
            "id": schedule.task.id,
            "enabled": schedule.task.enabled,
            "nextRunAt": schedule.task.next_run_at,
        })),
        Err(err) => Err(format!("Could not save the schedule: {}", err.message)),
    }
}

async fn schedule_delete(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let caller = match trusted_writer(ctx).await {
        Ok(caller) => caller,
        Err(message) => return Err(message),
    };
    let bot = match bot_arg(ctx, args).await {
        Ok(bot) => bot,
        Err(message) => return Err(message),
    };
    let id = match required_text(args, "id", MAX_ID_CHARS) {
        Ok(id) => id,
        Err(message) => return Err(message),
    };
    let lines = [("Schedule to delete", id.as_str())];
    if let Err(message) = allow_change(ctx, &caller, &bot, "Change", None, &lines).await {
        return Err(message);
    }
    match bot_rpc::delete_bot_schedule(&ctx.state, Some(&bot.id), &id).await {
        Ok(()) => Ok(json!({ "deleted": id })),
        Err(err) => Err(err.message),
    }
}

async fn trigger_save(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let caller = match writer(ctx).await {
        Ok(caller) => caller,
        Err(message) => return Err(message),
    };
    let bot = match bot_arg(ctx, args).await {
        Ok(bot) => bot,
        Err(message) => return Err(message),
    };
    let id = match optional_text(args, "id", MAX_ID_CHARS) {
        Ok(id) => id,
        Err(message) => return Err(message),
    };
    let existing = match &id {
        Some(id) => match trigger_of(ctx, &bot, id).await {
            Ok(trigger) => Some(trigger),
            Err(message) => return Err(message),
        },
        None => None,
    };
    let saved = |pointer: &str| {
        existing
            .as_ref()
            .and_then(|trigger| trigger.pointer(pointer))
            .cloned()
    };
    let saved_text = |pointer: &str| saved(pointer).and_then(|v| v.as_str().map(str::to_string));
    let given = |key: &str| args.get(key).filter(|value| !value.is_null()).cloned();

    let name = match optional_text(args, "name", MAX_SCHEDULE_TITLE_CHARS) {
        Ok(name) => match name.or_else(|| saved_text("/automation/name")) {
            Some(name) => name,
            None => return Err("`name` is required for a new trigger".to_string()),
        },
        Err(message) => return Err(message),
    };
    let prompt = match optional_text(args, "prompt", MAX_SCHEDULE_PROMPT_CHARS) {
        Ok(prompt) => match prompt.or_else(|| saved_text("/prompt")) {
            Some(prompt) => prompt,
            None => return Err("`prompt` is required for a new trigger".to_string()),
        },
        Err(message) => return Err(message),
    };
    let trigger: AutomationTrigger = match given("trigger").or_else(|| saved("/automation/trigger"))
    {
        Some(trigger) => match typed(trigger, "trigger") {
            Ok(AutomationTrigger::Manual) => {
                return Err(
                    "A trigger needs an event; use bots_run_now to run a bot once.".to_string(),
                );
            }
            Ok(trigger) => trigger,
            Err(message) => return Err(message),
        },
        None => return Err("`trigger` is required for a new trigger".to_string()),
    };
    let conditions: Vec<AutomationCondition> =
        match given("conditions").or_else(|| saved("/automation/conditions")) {
            Some(conditions) => match typed(conditions, "conditions") {
                Ok(conditions) => conditions,
                Err(message) => return Err(message),
            },
            None => Vec::new(),
        };
    if conditions.len() > MAX_CONDITIONS {
        return Err(format!("`conditions` accepts at most {MAX_CONDITIONS}"));
    }
    let enabled = match optional_bool(args, "enabled") {
        Ok(Some(enabled)) => enabled,
        Ok(None) => saved("/automation/enabled") != Some(Value::Bool(false)),
        Err(message) => return Err(message),
    };
    let runs_in = match (given("runs_in"), saved("/runsIn")) {
        (None, Some(runs_in)) => typed(runs_in, "runs_in"),
        _ => schedule_runs_in(args),
    };
    let runs_in = match runs_in {
        Ok(runs_in) => runs_in,
        Err(message) => return Err(message),
    };
    let results_to = match (given("results_to"), saved("/resultsTo")) {
        (None, Some(results_to)) => typed(results_to, "results_to"),
        _ => schedule_results_to(args),
    };
    let results_to = match results_to {
        Ok(results_to) => results_to,
        Err(message) => return Err(message),
    };

    let event = json!(trigger).to_string();
    let only_when = json!(conditions).to_string();
    let lines = [
        ("Trigger", name.as_str()),
        ("Event", event.as_str()),
        ("Only when", only_when.as_str()),
        ("Prompt", prompt.as_str()),
        ("Turned on", if enabled { "yes" } else { "no" }),
    ];
    if let Err(message) = allow_change(ctx, &caller, &bot, "Add a trigger to", None, &lines).await {
        return Err(message);
    }
    let input = BotEventTriggerUpsertInput {
        bot_id: bot.id,
        id,
        name,
        enabled,
        trigger,
        conditions,
        prompt,
        runs_in: Some(runs_in),
        results_to: Some(results_to),
    };
    match rpc(&ctx.state, "bots.eventTriggers.upsert", json!(input)).await {
        Ok(result) => Ok(json!({
            "id": result.pointer("/trigger/automation/id"),
            "enabled": result.pointer("/trigger/automation/enabled"),
        })),
        Err(message) => Err(format!("Could not save the trigger ({message})")),
    }
}

/// The bot's own trigger `id`. Another bot's looks missing.
async fn trigger_of(ctx: &ToolContext, bot: &Bot, id: &str) -> Result<Value, String> {
    let triggers = match triggers_of(ctx, bot).await {
        Ok(triggers) => triggers,
        Err(message) => return Err(message),
    };
    match triggers
        .into_iter()
        .find(|trigger| trigger.pointer("/automation/id").and_then(Value::as_str) == Some(id))
    {
        Some(trigger) => Ok(trigger),
        None => Err("That bot has no trigger with that id.".to_string()),
    }
}

async fn trigger_delete(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let caller = match trusted_writer(ctx).await {
        Ok(caller) => caller,
        Err(message) => return Err(message),
    };
    let bot = match bot_arg(ctx, args).await {
        Ok(bot) => bot,
        Err(message) => return Err(message),
    };
    let id = match required_text(args, "id", MAX_ID_CHARS) {
        Ok(id) => id,
        Err(message) => return Err(message),
    };
    // The RPC deletes any bot's trigger, so check whose it is here.
    if let Err(message) = trigger_of(ctx, &bot, &id).await {
        return Err(message);
    }
    let lines = [("Trigger to delete", id.as_str())];
    if let Err(message) = allow_change(ctx, &caller, &bot, "Change", None, &lines).await {
        return Err(message);
    }
    match rpc(&ctx.state, "bots.eventTriggers.delete", json!({ "id": id })).await {
        Ok(_) => Ok(json!({ "deleted": id })),
        Err(message) => Err(format!("Could not delete the trigger ({message})")),
    }
}

async fn item_update(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let caller = match writer(ctx).await {
        Ok(caller) => caller,
        Err(message) => return Err(message),
    };
    let bot = match bot_arg(ctx, args).await {
        Ok(bot) => bot,
        Err(message) => return Err(message),
    };
    let number = match required_number(args, "number") {
        Ok(number) => number,
        Err(message) => return Err(message),
    };
    let status = match optional_text(args, "status", MAX_WORD_CHARS) {
        Ok(Some(word)) => match parse_status(&word) {
            Ok(BotItemStatus::NeedsYou) => {
                return Err("Only the bot can ask the user a question.".to_string());
            }
            Ok(status) => Some(status),
            Err(message) => return Err(message),
        },
        Ok(None) => None,
        Err(message) => return Err(message),
    };
    let comment = match optional_text(args, "comment", MAX_COMMENT_CHARS) {
        Ok(comment) => comment,
        Err(message) => return Err(message),
    };
    let answer = match optional_text(args, "answer", MAX_COMMENT_CHARS) {
        Ok(answer) => answer,
        Err(message) => return Err(message),
    };
    if status.is_none() && comment.is_none() && answer.is_none() {
        return Err("Give a `status`, `comment` or `answer`.".to_string());
    }
    if status.is_some() && answer.is_some() {
        return Err(
            "An answer sets the item to working, so give either it or `status`.".to_string(),
        );
    }
    let store = &ctx.state.store;
    let item = match store.get_bot_item_by_number(&bot.id, number).await {
        Ok(item) => item,
        Err(err) => return Err(format!("Could not read item #{number}: {err}")),
    };
    if answer.is_some() && item.status != BotItemStatus::NeedsYou {
        return Err(format!("Item #{number} is not waiting on an answer."));
    }
    // A status says nothing new to the bot. Text does, and an answer also wakes it.
    let mut lines = vec![("Item", item.title.as_str())];
    if let Some(comment) = &comment {
        lines.push(("Comment", comment));
    }
    if let Some(answer) = &answer {
        lines.push(("Answer in your name", answer));
    }
    let status_text = status.map(|s| json!(s).to_string());
    if let Some(text) = &status_text {
        lines.push(("Status", text));
    }
    let reply = comment.is_some() || answer.is_some();
    let action = if reply { "Reply to" } else { "Update" };
    if (reply || !is_trusted_manager(&caller))
        && let Err(message) = allow_change(ctx, &caller, &bot, action, None, &lines).await
    {
        return Err(message);
    }
    for (method, params) in [
        (
            "bots.items.comment",
            comment.map(|body| json!({ "id": item.id, "body": body })),
        ),
        (
            "bots.items.answer",
            answer.map(|answer| json!({ "id": item.id, "answer": answer })),
        ),
        (
            "bots.items.setStatus",
            status.map(|status| json!({ "id": item.id, "status": status })),
        ),
    ] {
        if let Some(params) = params
            && let Err(message) = rpc(&ctx.state, method, params).await
        {
            return Err(format!("Could not update item #{number} ({message})"));
        }
    }
    match store.get_bot_item(&item.id).await {
        Ok(item) => Ok(item_summary(&item)),
        Err(err) => Err(format!("Could not read item #{number} back: {err}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_card_shows_all_of_the_text_or_refuses_it() {
        // Line breaks from the agent could fake more of the card.
        assert_eq!(
            full_card_text(&[("Prompt", "one\n\ntwo")]),
            Ok(" Prompt: one two.".to_string())
        );
        let long = "x".repeat(MAX_CARD_CHARS);
        assert!(full_card_text(&[("Prompt", &long)]).is_err());
    }

    #[test]
    fn an_excerpt_says_it_is_one() {
        assert_eq!(excerpt("short"), "short");
        let long = "é".repeat(CARD_EXCERPT_CHARS + 1);
        let shown = excerpt(&long);
        assert!(shown.contains("the first 400 of 401 characters"), "{shown}");
    }
}
