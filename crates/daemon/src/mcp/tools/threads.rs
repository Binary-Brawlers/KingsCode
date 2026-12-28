//! Thread tools: list projects, and list, read, launch, message and interrupt threads.
//!
//! They call the same RPC handlers the UI uses (`thread.list`, `thread.create`, `turn.queue_add`,
//! `turn.interrupt`), so every rule of those paths (worktrees, busy checks, queueing) applies.
//!
//! Scope: a thread reaches threads in every project, defaulting to its own, because they are all
//! the same user's. A bot's chat is the exception: it runs unattended, often on webhooks and other
//! outside events, so it stays in its own project. Permission never grows along the way: a
//! launched thread gets its launcher's runtime mode, a thread in another project with more
//! runtime permission than the sender cannot be messaged, and every message is untrusted for
//! computer use (see `ws::dispatch_rpc`). There is no tool that deletes anything.

use std::sync::Arc;

use kingscode_protocol::{
    PendingRequestKind, Thread, ThreadGroup, ThreadOrganizeAction, ThreadStatus, TurnStatus,
};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::delegation::runtime_mode_rank;
use super::{ToolContext, ToolResult, ToolSpec, model_choice, optional_text, required_text};
use crate::DaemonState;
use crate::background::UiSettingsView;
use crate::spawn_group;
use crate::ws::{self, ConnectionSubscriptions};

pub(super) const MAX_ID_CHARS: usize = 128;
pub(super) const MAX_TITLE_CHARS: usize = 120;
pub(super) const MAX_MODEL_CHARS: usize = 200;
pub(super) const MAX_REF_CHARS: usize = 200;
/// Longest prompt or message one call may send.
pub(super) const MAX_PROMPT_CHARS: usize = 20_000;
pub(super) const DEFAULT_LIST_LIMIT: usize = 25;
pub(super) const MAX_LIST_LIMIT: usize = 100;
pub(super) const DEFAULT_READ_LIMIT: usize = 20;
/// Longest message text `thread_read` returns per message.
const MAX_READ_TEXT_CHARS: usize = 4_000;

/// A thread or project the caller cannot reach answers exactly like a missing one, so a bot's chat
/// learns nothing about other projects.
const THREAD_NOT_FOUND: &str = "That thread does not exist or this thread cannot reach it";
/// Only for callers that reach every project, where "not here" reveals nothing.
const THREAD_NOT_ON_THIS_MACHINE: &str = "That thread is not on this machine. It may be on another of the user's machines: call peer_thread_read with only this threadId to look on every linked machine.";
const PROJECT_NOT_FOUND: &str = "That project does not exist or this thread cannot reach it";

pub(super) fn specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: "project_list",
            description: "List the projects whose threads this thread can list, read, launch and message, most recently updated first. Pass a `projectId` from here to thread_list or thread_launch.",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
        ToolSpec {
            name: "thread_list",
            description: "List the threads in a project, newest first: this thread's project unless projectId names another one (see project_list).",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "projectId": { "type": "string", "maxLength": MAX_ID_CHARS, "description": "A project from project_list. Defaults to this thread's project." },
                    "includeArchived": { "type": "boolean", "description": "Include archived threads. Default false." },
                    "limit": {
                        "type": "integer", "minimum": 1, "maximum": MAX_LIST_LIMIT,
                        "description": "How many threads to return. Default 25.",
                    },
                },
            }),
        },
        ToolSpec {
            name: "thread_read",
            description: "Read the most recent messages of a thread in any project, oldest first. Page backwards with beforeSeq. For a thread on another of the user's machines use peer_thread_read.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "threadId": { "type": "string", "maxLength": MAX_ID_CHARS },
                    "limit": {
                        "type": "integer", "minimum": 1, "maximum": 50,
                        "description": "How many messages. Default 20.",
                    },
                    "beforeSeq": {
                        "type": "integer", "minimum": 1,
                        "description": "Only messages older than this position (the `nextBeforeSeq` of the previous page).",
                    },
                },
                "required": ["threadId"],
            }),
        },
        ToolSpec {
            name: "thread_launch",
            description: "Start a new thread with a prompt in this project, or in another one with projectId (see project_list), optionally on another agent or model. It never has more permissions than this thread. Without worktree it works in the project folder alongside other threads there; set worktree to true to keep its changes apart.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "prompt": { "type": "string", "maxLength": MAX_PROMPT_CHARS, "description": "The first message of the new thread." },
                    "projectId": { "type": "string", "maxLength": MAX_ID_CHARS, "description": "A project from project_list. Defaults to this thread's project." },
                    "title": { "type": "string", "maxLength": MAX_TITLE_CHARS },
                    "agentId": { "type": "string", "maxLength": MAX_ID_CHARS, "description": "Which agent runs it (for example \"claude-code\", \"codex\", \"opencode\"). Defaults to the app's default agent." },
                    "model": { "type": "string", "maxLength": MAX_MODEL_CHARS, "description": "A `models[].id` the agent offers, from `orchestrator_capabilities`." },
                    "options": model_choice::options_schema(),
                    "worktree": { "type": "boolean", "description": "Run it in its own git worktree. Default false." },
                    "baseRef": { "type": "string", "maxLength": MAX_REF_CHARS, "description": "Git ref a worktree starts from (with worktree: true)." },
                },
                "required": ["prompt"],
            }),
        },
        ToolSpec {
            name: "thread_send",
            description: "Send a message to another thread in any project. It starts right away when that thread is idle and is queued behind its current turn otherwise. A thread in another project with more runtime permission than this one cannot be messaged.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "threadId": { "type": "string", "maxLength": MAX_ID_CHARS },
                    "message": { "type": "string", "maxLength": MAX_PROMPT_CHARS },
                },
                "required": ["threadId", "message"],
            }),
        },
        ToolSpec {
            name: "thread_interrupt",
            description: "Interrupt the running turn of another thread in any project.",
            input_schema: json!({
                "type": "object",
                "properties": { "threadId": { "type": "string", "maxLength": MAX_ID_CHARS } },
                "required": ["threadId"],
            }),
        },
    ]
}

pub(super) fn group_spec() -> ToolSpec {
    ToolSpec {
        name: "thread_group",
        description: "Put a thread into a sidebar group or remove it from its group. Reuse a group id across projects or linked machines to join the same group. To move a thread that is already in a different group, ungroup it first.",
        input_schema: json!({
            "type": "object",
            "properties": {
                "threadId": { "type": "string", "maxLength": MAX_ID_CHARS },
                "action": { "enum": ["group", "ungroup"] },
                "group": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "maxLength": 64, "description": "Stable group id (letters, digits, hyphens, underscores)." },
                        "name": { "type": "string", "maxLength": 80, "description": "Display name shown in the sidebar." },
                        "icon": { "type": "object", "description": "Optional group icon override." },
                    },
                    "required": ["id", "name"],
                },
            },
            "required": ["threadId", "action"],
        }),
    }
}

/// Runs a UI RPC handler for the tool, returning its result or a readable failure.
pub(super) async fn rpc(
    state: &Arc<DaemonState>,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    // These methods open no subscriptions, so the channel and bookkeeping stay unused.
    let (out_tx, _out_rx) = mpsc::channel(1);
    let subs = ConnectionSubscriptions::new();
    let reply_tx = out_tx.downgrade();
    match ws::dispatch_rpc(state, method, params, &reply_tx, &subs, 0).await {
        Ok(value) => Ok(value),
        Err(err) => Err(format!("{}: {}", err.code, err.message)),
    }
}

/// The calling thread when it may reach every project: any thread but a bot's chat. A caller
/// that cannot be read stays in its own project too, so the check fails closed. Read on every
/// call, so a thread that just became a bot's chat loses its reach at once.
pub(super) async fn cross_project_caller(ctx: &ToolContext) -> Option<Thread> {
    match ctx.state.store.get_thread(&ctx.session.thread_id).await {
        Ok(caller) if caller.bot_id.is_none() => Some(caller),
        _ => None,
    }
}

async fn can_reach_project(ctx: &ToolContext, project_id: &str) -> bool {
    project_id == ctx.session.project_id || cross_project_caller(ctx).await.is_some()
}

/// The thread `id` when the caller may reach it. An unreachable thread answers exactly like a
/// missing one.
async fn thread_in_scope(ctx: &ToolContext, id: &str) -> Result<Thread, String> {
    match ctx.state.store.get_thread(id).await {
        Ok(thread) if can_reach_project(ctx, &thread.project_id).await => Ok(thread),
        _ => Err(THREAD_NOT_FOUND.to_string()),
    }
}

/// The `projectId` argument when it names a project the caller may reach, else the caller's own
/// project.
async fn project_id_arg(ctx: &ToolContext, args: &Value) -> Result<String, String> {
    let project_id = match optional_text(args, "projectId", MAX_ID_CHARS) {
        Ok(Some(project_id)) => project_id,
        Ok(None) => return Ok(ctx.session.project_id.clone()),
        Err(message) => return Err(message),
    };
    if !can_reach_project(ctx, &project_id).await {
        return Err(PROJECT_NOT_FOUND.to_string());
    }
    match ctx.state.store.get_project(&project_id).await {
        Ok(project) => Ok(project.id),
        Err(_) => Err(PROJECT_NOT_FOUND.to_string()),
    }
}

pub(super) fn thread_id_arg(args: &Value) -> Result<String, String> {
    required_text(args, "threadId", MAX_ID_CHARS)
}

pub(super) fn limit_arg(args: &Value, default: usize, max: usize) -> Result<usize, String> {
    match args.get("limit") {
        None | Some(Value::Null) => Ok(default),
        Some(value) => match value.as_u64().and_then(|n| usize::try_from(n).ok()) {
            Some(n) if (1..=max).contains(&n) => Ok(n),
            _ => Err(format!("`limit` must be a whole number from 1 to {max}")),
        },
    }
}

pub(super) fn bool_arg(args: &Value, key: &str, default: bool) -> Result<bool, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Bool(flag)) => Ok(*flag),
        Some(_) => Err(format!("`{key}` must be a boolean")),
    }
}

fn status_name(status: ThreadStatus) -> &'static str {
    match status {
        ThreadStatus::Idle => "idle",
        ThreadStatus::SetupRunning => "setup_running",
        ThreadStatus::SetupFailed => "setup_failed",
        ThreadStatus::Running => "running",
        ThreadStatus::WaitingApproval => "waiting_approval",
        ThreadStatus::WorktreeMissing => "worktree_missing",
        ThreadStatus::Error => "error",
    }
}

/// A plain-language state for outside agents: `running`, `waiting_for_input` (a permission or a
/// question is open), `done`, `stopped` (interrupted), `failed`, or `idle` (no turn yet).
pub(super) fn activity_state(thread: &Thread) -> &'static str {
    if thread.pending_request_kind.is_some() || thread.status == ThreadStatus::WaitingApproval {
        return "waiting_for_input";
    }
    match thread.status {
        ThreadStatus::Running | ThreadStatus::SetupRunning => return "running",
        ThreadStatus::Error | ThreadStatus::SetupFailed | ThreadStatus::WorktreeMissing => {
            return "failed";
        }
        ThreadStatus::Idle | ThreadStatus::WaitingApproval => {}
    }
    match thread.latest_turn_status {
        Some(TurnStatus::Running) => "running",
        Some(TurnStatus::Failed) => "failed",
        Some(TurnStatus::Interrupted) => "stopped",
        Some(TurnStatus::Completed | TurnStatus::Superseded) => "done",
        None => "idle",
    }
}

fn pending_kind_name(kind: PendingRequestKind) -> &'static str {
    match kind {
        PendingRequestKind::Permission => "permission",
        PendingRequestKind::UserInput => "question",
    }
}

fn thread_summary(thread: &Thread, current_thread_id: Option<&str>, include_group: bool) -> Value {
    let mut summary = json!({
        "threadId": thread.id,
        "projectId": thread.project_id,
        "title": thread.title,
        "status": status_name(thread.status),
        "state": activity_state(thread),
        "pendingRequest": thread.pending_request_kind.map(pending_kind_name),
        "agentId": thread.provider_agent_id,
        "model": thread.model,
        "permissionMode": thread.runtime_mode,
        "archived": thread.archived,
        "updatedAtMs": thread.updated_at_ms,
    });
    if let Some(fields) = summary.as_object_mut() {
        if let Some(id) = current_thread_id {
            fields.insert("isThisThread".to_string(), json!(thread.id == id));
        }
        if include_group
            && let Some(group) = thread
                .organization
                .as_deref()
                .and_then(|org| org.group.as_ref())
        {
            fields.insert("group".to_string(), json!(group));
        }
    }
    summary
}

pub(super) fn truncated(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut cut: String = text.chars().take(max_chars).collect();
    cut.push_str("… [truncated]");
    cut
}

pub(super) async fn project_list(ctx: &ToolContext) -> ToolResult {
    let projects = match ctx.state.store.list_projects().await {
        Ok(projects) => projects,
        Err(err) => return ToolResult::Err(format!("Could not list projects: {err}")),
    };
    let reaches_every_project = cross_project_caller(ctx).await.is_some();
    let listed: Vec<Value> = projects
        .iter()
        .filter(|project| reaches_every_project || project.id == ctx.session.project_id)
        .map(|project| {
            json!({
                "projectId": project.id,
                "name": project.name,
                "rootPath": project.root_path,
                "isThisProject": project.id == ctx.session.project_id,
            })
        })
        .collect();
    ToolResult::Ok(json!({ "projects": listed }))
}

pub(super) async fn thread_list(ctx: &ToolContext, args: &Value) -> ToolResult {
    let include_archived = match bool_arg(args, "includeArchived", false) {
        Ok(flag) => flag,
        Err(message) => return ToolResult::Err(message),
    };
    let limit = match limit_arg(args, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT) {
        Ok(limit) => limit,
        Err(message) => return ToolResult::Err(message),
    };
    let project_id = match project_id_arg(ctx, args).await {
        Ok(project_id) => project_id,
        Err(message) => return ToolResult::Err(message),
    };
    list_project_threads(
        &ctx.state,
        &project_id,
        Some(&ctx.session.thread_id),
        include_archived,
        limit,
    )
    .await
}

pub(super) async fn list_project_threads(
    state: &DaemonState,
    project_id: &str,
    current_thread_id: Option<&str>,
    include_archived: bool,
    limit: usize,
) -> ToolResult {
    let threads = match state
        .store
        .list_threads(Some(project_id), include_archived)
        .await
    {
        Ok(threads) => threads,
        Err(err) => {
            return ToolResult::Err(match current_thread_id {
                Some(_) => format!("Could not list threads: {err}"),
                None => "Could not list threads.".to_string(),
            });
        }
    };
    let include_group = UiSettingsView::load(&state.store)
        .await
        .thread_groups_enabled();
    let listed: Vec<Value> = threads
        .iter()
        .take(limit)
        .map(|thread| thread_summary(thread, current_thread_id, include_group))
        .collect();
    ToolResult::Ok(json!({ "threads": listed, "total": threads.len() }))
}

pub(super) fn before_seq_arg(args: &Value) -> Result<Option<i64>, String> {
    match args.get("beforeSeq") {
        None | Some(Value::Null) => Ok(None),
        Some(value) => match value.as_i64() {
            Some(seq) if seq >= 1 => Ok(Some(seq)),
            _ => Err("`beforeSeq` must be a positive whole number".to_string()),
        },
    }
}

pub(super) async fn thread_read(ctx: &ToolContext, args: &Value) -> ToolResult {
    let thread_id = match thread_id_arg(args) {
        Ok(id) => id,
        Err(message) => return ToolResult::Err(message),
    };
    let limit = match limit_arg(args, DEFAULT_READ_LIMIT, 50) {
        Ok(limit) => limit,
        Err(message) => return ToolResult::Err(message),
    };
    let before_seq = match before_seq_arg(args) {
        Ok(seq) => seq,
        Err(message) => return ToolResult::Err(message),
    };
    let thread = match thread_in_scope(ctx, &thread_id).await {
        Ok(thread) => thread,
        Err(message) => {
            return ToolResult::Err(match cross_project_caller(ctx).await {
                Some(_) => THREAD_NOT_ON_THIS_MACHINE.to_string(),
                None => message,
            });
        }
    };
    read_thread_messages(
        &ctx.state,
        &thread,
        Some(&ctx.session.thread_id),
        before_seq,
        limit,
    )
    .await
}

pub(super) async fn read_thread_messages(
    state: &DaemonState,
    thread: &Thread,
    current_thread_id: Option<&str>,
    before_seq: Option<i64>,
    limit: usize,
) -> ToolResult {
    let messages = match state
        .store
        .recent_thread_messages(&thread.id, before_seq, limit)
        .await
    {
        Ok(messages) => messages,
        Err(err) => {
            return ToolResult::Err(match current_thread_id {
                Some(_) => format!("Could not read the thread: {err}"),
                None => "Could not read the thread.".to_string(),
            });
        }
    };
    let next_before_seq = if messages.len() == limit {
        messages.first().map(|message| message.seq)
    } else {
        None
    };
    let messages: Vec<Value> = messages
        .iter()
        .map(|message| {
            json!({
                "seq": message.seq,
                "role": message.role,
                "text": if current_thread_id.is_some() {
                    truncated(&message.text, MAX_READ_TEXT_CHARS)
                } else {
                    message.text.chars().take(MAX_READ_TEXT_CHARS).collect::<String>()
                },
                "createdAtMs": message.created_at_ms,
            })
        })
        .collect();
    let include_group = UiSettingsView::load(&state.store)
        .await
        .thread_groups_enabled();
    ToolResult::Ok(json!({
        "thread": thread_summary(thread, current_thread_id, include_group),
        "messages": messages,
        "nextBeforeSeq": next_before_seq,
    }))
}

/// What a thread is waiting on and the subagents it delegated, for `thread_read` callers outside
/// this machine. Only children in `visible_project_ids` are listed (all when `None`). Texts are
/// cut short and remain untrusted agent output.
pub(super) async fn thread_activity(
    state: &DaemonState,
    thread: &Thread,
    visible_project_ids: Option<&[String]>,
) -> Value {
    const MAX_ACTIVITY_TEXT_CHARS: usize = 1_000;
    let mut pending = Vec::new();
    if let Ok(approvals) = state.store.list_pending_approvals(Some(&thread.id)).await {
        for approval in approvals {
            pending.push(json!({
                "kind": "permission",
                "toolName": approval.tool_name,
                "summary": truncated(&approval.summary, MAX_ACTIVITY_TEXT_CHARS),
                "createdAtMs": approval.created_at_ms,
            }));
        }
    }
    if let Ok(inputs) = state.store.list_pending_user_inputs(Some(&thread.id)).await {
        for input in inputs {
            pending.push(json!({
                "kind": "question",
                "message": truncated(&input.message, MAX_ACTIVITY_TEXT_CHARS),
                "createdAtMs": input.created_at_ms,
            }));
        }
    }
    let children = match state.store.list_subagent_children(&thread.id).await {
        Ok(children) => children,
        Err(_) => Vec::new(),
    };
    let subagents: Vec<Value> = children
        .iter()
        .filter(|child| {
            visible_project_ids.is_none_or(|ids| ids.iter().any(|id| id == &child.project_id))
        })
        .map(|child| {
            let meta = child.subagent.as_deref();
            json!({
                "threadId": child.id,
                "projectId": child.project_id,
                "title": child.title,
                "state": activity_state(child),
                "pendingRequest": child.pending_request_kind.map(pending_kind_name),
                "agentId": child.provider_agent_id,
                "role": meta.and_then(|meta| meta.role.as_deref()),
                "task": meta.map(|meta| truncated(&meta.prompt, MAX_ACTIVITY_TEXT_CHARS)),
                "resultSummary": meta
                    .and_then(|meta| meta.result_summary.as_deref())
                    .map(|text| truncated(text, MAX_ACTIVITY_TEXT_CHARS)),
                "updatedAtMs": child.updated_at_ms,
            })
        })
        .collect();
    json!({"pendingRequests": pending, "subagents": subagents})
}

pub(super) async fn thread_launch(ctx: &ToolContext, args: &Value) -> ToolResult {
    let prompt = match required_text(args, "prompt", MAX_PROMPT_CHARS) {
        Ok(prompt) => prompt,
        Err(message) => return ToolResult::Err(message),
    };
    let title = match optional_text(args, "title", MAX_TITLE_CHARS) {
        Ok(title) => title,
        Err(message) => return ToolResult::Err(message),
    };
    let agent_id = match optional_text(args, "agentId", MAX_ID_CHARS) {
        Ok(agent_id) => agent_id,
        Err(message) => return ToolResult::Err(message),
    };
    let model = match optional_text(args, "model", MAX_MODEL_CHARS) {
        Ok(model) => model,
        Err(message) => return ToolResult::Err(message),
    };
    let base_ref = match optional_text(args, "baseRef", MAX_REF_CHARS) {
        Ok(base_ref) => base_ref,
        Err(message) => return ToolResult::Err(message),
    };
    let worktree = match bool_arg(args, "worktree", false) {
        Ok(flag) => flag,
        Err(message) => return ToolResult::Err(message),
    };
    let options = match model_choice::parse_options_arg(args.get("options")) {
        Ok(options) => options,
        Err(message) => return ToolResult::Err(message),
    };
    let project_id = match project_id_arg(ctx, args).await {
        Ok(project_id) => project_id,
        Err(message) => return ToolResult::Err(message),
    };
    let state = &ctx.state;
    let parent = match state.store.get_thread(&ctx.session.thread_id).await {
        Ok(parent) => parent,
        Err(_) => return ToolResult::Err("This thread no longer exists".to_string()),
    };
    let settings = match state.store.get_settings().await {
        Ok(settings) => settings,
        Err(err) => return ToolResult::Err(format!("Could not read settings: {err}")),
    };
    if let Some(agent_id) = &agent_id {
        let known = settings
            .acp_agents
            .iter()
            .any(|agent| agent.enabled && agent.id == *agent_id);
        if !known {
            return ToolResult::Err(format!("`{agent_id}` is not an enabled agent"));
        }
    }
    // Without `agentId`, `thread.create` uses the app's default agent.
    let target_agent = match agent_id.as_deref() {
        Some(agent_id) => agent_id,
        None => settings.default_agent_id.as_str(),
    };
    let selection =
        match model_choice::check(state, &settings, target_agent, model.as_deref(), &options).await
        {
            Ok(selection) => selection,
            Err(message) => return ToolResult::Err(message),
        };
    let base_ref = if worktree { base_ref } else { None };
    let create = json!({
        "projectId": project_id,
        "title": title,
        "providerAgentId": agent_id,
        "model": selection.model,
        "workspaceMode": if worktree { "worktree" } else { "local" },
        // Never more permission than the launcher has.
        "runtimeMode": parent.runtime_mode,
        "baseRef": base_ref,
    });
    let created = match rpc(state, "thread.create", create).await {
        Ok(created) => created,
        Err(message) => return ToolResult::Err(format!("Could not create the thread ({message})")),
    };
    let Some(new_thread_id) = created
        .pointer("/thread/id")
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        return ToolResult::Err("The thread was created without an id".to_string());
    };
    let sent = rpc(
        state,
        "turn.send",
        json!({
            "threadId": new_thread_id,
            "text": prompt,
            "configValues": selection.config_values,
        }),
    )
    .await;
    // Only group after launch succeeds; a failed launch creates no group.
    if sent.is_ok() {
        let state_for_join = Arc::clone(state);
        let child_id = new_thread_id.clone();
        spawn_group::group_spawned_thread(
            state,
            &ctx.session.thread_id,
            None,
            move |group| async move {
                spawn_group::join_local_spawn_group(&state_for_join, &child_id, group).await
            },
        )
        .await;
    }
    let mut started = serde_json::Map::new();
    started.insert("threadId".to_string(), json!(new_thread_id));
    started.insert("started".to_string(), json!(true));
    if let Some(model) = &selection.model {
        started.insert("model".to_string(), json!(model));
    }
    if !selection.config_values.is_empty() {
        started.insert(
            "options".to_string(),
            model_choice::options_json(&selection.config_values),
        );
    }
    match sent {
        Ok(_) => ToolResult::Ok(Value::Object(started)),
        Err(message) => ToolResult::Err(format!(
            "Created thread {new_thread_id} but could not start it ({message})"
        )),
    }
}

pub(super) async fn thread_send(ctx: &ToolContext, args: &Value) -> ToolResult {
    let thread_id = match thread_id_arg(args) {
        Ok(id) => id,
        Err(message) => return ToolResult::Err(message),
    };
    let message = match required_text(args, "message", MAX_PROMPT_CHARS) {
        Ok(message) => message,
        Err(message) => return ToolResult::Err(message),
    };
    if thread_id == ctx.session.thread_id {
        return ToolResult::Err("Use this thread's own turn to talk to itself".to_string());
    }
    let thread = match thread_in_scope(ctx, &thread_id).await {
        Ok(thread) => thread,
        Err(message) => return ToolResult::Err(message),
    };
    // A message asks its thread to act, so a sender must not borrow more runtime permission from
    // a thread in another project. Messages within the caller's own project were never checked
    // and stay that way, so existing workflows keep working.
    if thread.project_id != ctx.session.project_id {
        let Some(caller) = cross_project_caller(ctx).await else {
            return ToolResult::Err(THREAD_NOT_FOUND.to_string());
        };
        if runtime_mode_rank(thread.runtime_mode) > runtime_mode_rank(caller.runtime_mode) {
            return ToolResult::Err(
                "That thread has more runtime permission than this one, so this thread cannot message it from another project".to_string(),
            );
        }
    }
    match rpc(
        &ctx.state,
        "turn.queue_add",
        json!({ "threadId": thread.id, "text": message }),
    )
    .await
    {
        Ok(result) => {
            let started = result.get("turn").is_some_and(|turn| !turn.is_null());
            ToolResult::Ok(json!({
                "threadId": thread.id,
                "delivery": if started { "started" } else { "queued" },
            }))
        }
        Err(message) => ToolResult::Err(format!("Could not send the message ({message})")),
    }
}

pub(super) async fn thread_interrupt(ctx: &ToolContext, args: &Value) -> ToolResult {
    let thread_id = match thread_id_arg(args) {
        Ok(id) => id,
        Err(message) => return ToolResult::Err(message),
    };
    if thread_id == ctx.session.thread_id {
        return ToolResult::Err("A thread cannot interrupt itself".to_string());
    }
    let thread = match thread_in_scope(ctx, &thread_id).await {
        Ok(thread) => thread,
        Err(message) => return ToolResult::Err(message),
    };
    match rpc(
        &ctx.state,
        "turn.interrupt",
        json!({ "threadId": thread.id }),
    )
    .await
    {
        Ok(result) => ToolResult::Ok(json!({
            "threadId": thread.id,
            "interrupted": result.get("interrupted").and_then(Value::as_bool).is_some_and(|flag| flag),
        })),
        Err(message) => ToolResult::Err(format!("Could not interrupt the thread ({message})")),
    }
}

pub(super) async fn apply_thread_group_action(
    state: &Arc<DaemonState>,
    thread: &Thread,
    action: &str,
    group: Option<ThreadGroup>,
) -> ToolResult {
    if !UiSettingsView::load_thread_groups_enabled(&state.store).await {
        return ToolResult::Err(
            "Thread groups is off on this machine. Turn it on in Settings → Labs.".to_string(),
        );
    }
    let current = thread
        .organization
        .as_deref()
        .and_then(|org| org.group.clone());
    let organize_action = match action {
        "group" => {
            let Some(mut target) = group else {
                return ToolResult::Err("`group` requires an id and name.".to_string());
            };
            if let Some(existing) = current.as_ref()
                && existing.id != target.id
            {
                return ToolResult::Err(format!(
                    "Thread is already in the group \"{}\" ({}). Use ungroup first to move it.",
                    existing.name, existing.id
                ));
            }
            if target.icon.is_none()
                && let Some(existing) = current.as_ref()
                && existing.id == target.id
            {
                target.icon = existing.icon.clone();
            }
            ThreadOrganizeAction::SetGroup {
                group: Some(target),
                expected_group: kingscode_protocol::ExpectedThreadGroup::Expect(current),
            }
        }
        "ungroup" => ThreadOrganizeAction::SetGroup {
            group: None,
            expected_group: kingscode_protocol::ExpectedThreadGroup::Unchecked,
        },
        _ => return ToolResult::Err("`action` must be \"group\" or \"ungroup\".".to_string()),
    };
    match state
        .store
        .organize_thread(&thread.id, organize_action)
        .await
    {
        Ok(updated) => ToolResult::Ok(json!({
            "threadId": updated.id,
            "group": updated.organization.as_deref().and_then(|org| org.group.as_ref()),
        })),
        Err(err) => ToolResult::Err(format!("Could not update thread group: {err}")),
    }
}

pub(super) fn parse_thread_group_args(
    args: &Value,
) -> Result<(String, Option<ThreadGroup>), String> {
    let action = match required_text(args, "action", 16) {
        Ok(action) => action,
        Err(err) => return Err(err),
    };
    if action != "group" && action != "ungroup" {
        return Err("`action` must be \"group\" or \"ungroup\".".to_string());
    }
    let group = match args.get("group") {
        None | Some(Value::Null) => None,
        Some(raw) => match serde_json::from_value::<ThreadGroup>(raw.clone()) {
            Ok(group) => Some(group),
            Err(err) => return Err(format!("Invalid `group`: {err}")),
        },
    };
    if action == "group" && group.is_none() {
        return Err(
            "`group` with `id` and `name` is required when `action` is \"group\".".to_string(),
        );
    }
    Ok((action, group))
}

pub(super) async fn thread_group(ctx: &ToolContext, args: &Value) -> ToolResult {
    let thread_id = match thread_id_arg(args) {
        Ok(id) => id,
        Err(message) => return ToolResult::Err(message),
    };
    let (action, group) = match parse_thread_group_args(args) {
        Ok(parsed) => parsed,
        Err(message) => return ToolResult::Err(message),
    };
    let thread = match thread_in_scope(ctx, &thread_id).await {
        Ok(thread) => thread,
        Err(message) => return ToolResult::Err(message),
    };
    apply_thread_group_action(&ctx.state, &thread, &action, group).await
}
