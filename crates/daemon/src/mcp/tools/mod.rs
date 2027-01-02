//! The tools KingsCode offers every agent session.
//!
//! To add a tool: write its `specs()` entry and `call` function in a module here (or a new one),
//! then list the specs in [`list`] and the name in [`call`]. Every tool acts only for the
//! calling session's thread ([`ToolContext::session`]); inputs are validated and size-limited
//! before anything happens.
//!
//! [`list`] is async because some tools are offered only to some chats: the bot tools appear
//! only when the calling thread is a bot's chat, and the tools that manage bots only in a thread the
//! user allowed to.

mod background_tasks;
pub(crate) mod board;
mod board_semantic;
mod bot_admin;
mod bots;
mod cloud;
mod computer;
mod delegation;
mod html_render;
mod html_render_bootstrap;
pub(super) mod machines;
mod model_choice;
pub(crate) mod peers;
mod preview;
pub(crate) mod projects;
mod request_card;
mod secrets;
mod threads;
mod user;

use std::pin::Pin;
use std::sync::Arc;

use kingscode_protocol::AppSettings;
use serde_json::{Value, json};
use tokio::sync::watch;

use super::sessions::McpSessionInfo;
use crate::DaemonState;

pub(super) use background_tasks::BackgroundTaskRegistry;
pub(super) use computer::read_decision;
pub(super) use secrets::{AnswerError, SecretAnswer, SecretRequests};

/// Who is calling and what they may do.
pub struct ToolContext {
    pub state: Arc<DaemonState>,
    pub session: Arc<McpSessionInfo>,
    /// Flips to `true` when the session ends, so calls waiting on the user stop.
    pub ended: watch::Receiver<bool>,
}

/// Base64-encoded image returned alongside JSON tool metadata (e.g. `preview_snapshot`).
pub struct ToolImage {
    pub mime_type: &'static str,
    pub data: String,
}

/// A tool's outcome. `Err` is a failure the agent should read and adapt to (bad input, missing
/// thread, ...), reported as an MCP tool error rather than a protocol error.
pub enum ToolResult {
    Ok(Value),
    OkWithImages {
        value: Value,
        images: Vec<ToolImage>,
    },
    Err(String),
}

/// One tool's catalogue entry.
pub(super) struct ToolSpec {
    pub name: &'static str,
    pub description: &'static str,
    pub input_schema: Value,
}

impl ToolSpec {
    fn to_json(&self) -> Value {
        json!({
            "name": self.name,
            "description": self.description,
            "inputSchema": self.input_schema,
        })
    }
}

/// The names of all tools, whoever may use them, to recognize their calls in a thread's history.
pub(crate) fn names() -> Vec<&'static str> {
    [
        secrets::specs(),
        user::specs(),
        html_render::specs(),
        board::specs(),
        preview::specs(),
        threads::specs(),
        delegation::specs(),
        background_tasks::specs(),
        cloud::specs(),
        bots::specs(),
        bot_admin::specs(true),
        computer::specs(),
        peers::outbound_specs(true, true),
        vec![threads::group_spec(), projects::spec()],
    ]
    .into_iter()
    .flatten()
    .map(|spec| spec.name)
    .collect()
}

/// Every tool the calling session may use, for `tools/list`.
pub async fn list(ctx: &ToolContext) -> Vec<Value> {
    let mut specs: Vec<ToolSpec> = [
        secrets::specs(),
        user::specs(),
        html_render::specs(),
        board::specs(),
        preview::specs(),
        threads::specs(),
        delegation::specs(),
        background_tasks::specs(),
        cloud::specs(),
    ]
    .into_iter()
    .flatten()
    .collect();
    let groups_enabled = crate::background::UiSettingsView::load(&ctx.state.store)
        .await
        .thread_groups_enabled();
    if groups_enabled {
        specs.push(threads::group_spec());
    }
    // Bot-only tools stay off the list for ordinary chats, so their agents never try them. A
    // thread that cannot be read is treated as an ordinary one.
    let (is_bot_chat, bot_management, peer_writes, computer_tools) =
        match ctx.state.store.get_thread(&ctx.session.thread_id).await {
            Ok(thread) => (
                thread.bot_id.is_some(),
                bot_admin::can_access(&thread).then(|| bot_admin::is_trusted_manager(&thread)),
                thread.interaction_mode != kingscode_protocol::InteractionMode::Plan,
                thread.bot_id.is_none() && thread.subagent.is_none(),
            ),
            Err(_) => (false, None, false, false),
        };
    // A bot's chat stays in its own project, so it never reaches another machine.
    if is_bot_chat {
        specs.extend(bots::specs());
    } else {
        specs.push(projects::spec());
        specs.extend(peers::outbound_specs(peer_writes, groups_enabled));
    }
    if let Some(trusted_manager) = bot_management {
        specs.extend(bot_admin::specs(trusted_manager));
    }
    // Providers can cache this list for the whole session. Turn authority and Plan mode
    // can change mid-session, so enforce them on each call, including computer_apps.
    if computer_tools
        && ctx.state.runs_in_desktop_app
        && crate::computer_use::is_enabled(&ctx.state).await
    {
        specs.extend(computer::specs());
    }
    specs.into_iter().map(|spec| spec.to_json()).collect()
}

/// Runs the named tool; `None` when there is no such tool.
pub async fn call(ctx: &ToolContext, name: &str, args: Value) -> Option<ToolResult> {
    if let Some(tool) = start(ctx, name, &args) {
        return Some(tool.await);
    }
    match name {
        "thread_group" => {
            if !crate::background::UiSettingsView::load(&ctx.state.store)
                .await
                .thread_groups_enabled()
            {
                return None;
            }
            Some(threads::thread_group(ctx, &args).await)
        }
        name if name.starts_with("bots_") => bot_admin::call(ctx, name, &args).await,
        _ => peers::outbound_call(ctx, name, &args).await,
    }
}

type ToolFuture<'a> = Pin<Box<dyn Future<Output = ToolResult> + Send + 'a>>;

/// The tool's work, not yet begun. The tools' futures are large, and awaiting them by name would
/// hold room for every one on the stack of each call. Making them here, outside an async function,
/// avoids that; Windows overflows its stack otherwise.
fn start<'a>(ctx: &'a ToolContext, name: &str, args: &'a Value) -> Option<ToolFuture<'a>> {
    Some(match name {
        "request_secret" => Box::pin(secrets::request_secret(ctx, args)),
        "send_to_user" => Box::pin(user::send_to_user(ctx, args)),
        "html_render" => Box::pin(html_render::html_render(ctx, args)),
        "board_list" => Box::pin(board::board_list(ctx, args)),
        "board_read" => Box::pin(board::board_read(ctx, args)),
        "board_create" => Box::pin(board::board_create(ctx, args)),
        "board_update" => Box::pin(board::board_update(ctx, args)),
        "board_export_file" => Box::pin(board::board_export_file(ctx, args)),
        "preview_status" => Box::pin(preview::preview_status(ctx, args)),
        "preview_open" => Box::pin(preview::preview_open(ctx, args)),
        "preview_navigate" => Box::pin(preview::preview_navigate(ctx, args)),
        "preview_snapshot" => Box::pin(preview::preview_snapshot(ctx, args)),
        "preview_act" => Box::pin(preview::preview_act(ctx, args)),
        "preview_evaluate" => Box::pin(preview::preview_evaluate(ctx, args)),
        "preview_wait_for" => Box::pin(preview::preview_wait_for(ctx, args)),
        "preview_resize" => Box::pin(preview::preview_resize(ctx, args)),
        "preview_set_appearance" => Box::pin(preview::preview_set_appearance(ctx, args)),
        "preview_dialog" => Box::pin(preview::preview_dialog(ctx, args)),
        "kingscode_preview_close" | "t3_preview_close" => {
            Box::pin(preview::preview_close(ctx, args))
        }
        "project_list" => Box::pin(threads::project_list(ctx)),
        "project_add" => Box::pin(projects::project_add(ctx, args)),
        "thread_list" => Box::pin(threads::thread_list(ctx, args)),
        "thread_read" => Box::pin(threads::thread_read(ctx, args)),
        "thread_launch" => Box::pin(threads::thread_launch(ctx, args)),
        "thread_send" => Box::pin(threads::thread_send(ctx, args)),
        "thread_interrupt" => Box::pin(threads::thread_interrupt(ctx, args)),
        "orchestrator_capabilities" => Box::pin(delegation::orchestrator_capabilities(ctx)),
        "delegate_task" => Box::pin(delegation::delegate_task(ctx, args)),
        "task_status" => Box::pin(delegation::task_status(ctx, args)),
        "task_cancel" => Box::pin(delegation::task_cancel(ctx, args)),
        "report_background_task" => Box::pin(background_tasks::report_background_task(ctx, args)),
        "deploy_project" => Box::pin(cloud::deploy_project(ctx, args)),
        "cloud_tools" => Box::pin(cloud::cloud_tools(ctx, args)),
        "cloud_call" => Box::pin(cloud::cloud_call(ctx, args)),
        "computer_status" => Box::pin(computer::computer_status(ctx)),
        "computer_apps" => Box::pin(computer::computer_apps(ctx, args)),
        "computer_snapshot" => Box::pin(computer::computer_snapshot(ctx, args)),
        "computer_act" => Box::pin(computer::computer_act(ctx, args)),
        "bot_notify" => Box::pin(bots::bot_notify(ctx, args)),
        "bot_remember" => Box::pin(bots::bot_remember(ctx, args)),
        "bot_forget" => Box::pin(bots::bot_forget(ctx, args)),
        "bot_item_add" => Box::pin(bots::bot_item_add(ctx, args)),
        "bot_item_update" => Box::pin(bots::bot_item_update(ctx, args)),
        "bot_item_list" => Box::pin(bots::bot_item_list(ctx, args)),
        "bot_schedule_create" => Box::pin(bots::bot_schedule_create(ctx, args)),
        "bot_remind" => Box::pin(bots::bot_remind(ctx, args)),
        "bot_schedule_list" => Box::pin(bots::bot_schedule_list(ctx, args)),
        "bot_schedule_delete" => Box::pin(bots::bot_schedule_delete(ctx, args)),
        "bot_list" => Box::pin(bots::bot_list(ctx, args)),
        "bot_check_peer" => Box::pin(bots::bot_check_peer(ctx, args)),
        "bot_assignment_status" => Box::pin(bots::bot_assignment_status(ctx, args)),
        "bot_assign_step" => Box::pin(bots::bot_assign_step(ctx, args)),
        "bot_propose_knight" => Box::pin(bots::bot_propose_knight(ctx, args)),
        "bot_request_unpause" => Box::pin(bots::bot_request_unpause(ctx, args)),
        "bot_artifact_attach" => Box::pin(bots::bot_artifact_attach(ctx, args)),
        "bot_message_peer" => Box::pin(bots::bot_message_peer(ctx, args)),
        "bot_chats" => Box::pin(bots::bot_chats(ctx, args)),
        _ => return None,
    })
}

/// Resolves an enabled agent ID, preferring an exact match over a built-in alias.
fn resolve_enabled_agent_id<'a>(settings: &'a AppSettings, requested: &str) -> Option<&'a str> {
    let mut enabled_agents = settings.acp_agents.iter().filter(|agent| agent.enabled);
    if let Some(exact) = enabled_agents.clone().find(|agent| agent.id == requested) {
        return Some(exact.id.as_str());
    }
    let alias_id = match requested.to_ascii_lowercase().as_str() {
        "claudeagent" | "claude" | "claude-code" => "claude-code",
        "codex" | "codex-acp" => "codex-acp",
        "antigravity" | "antigravity-acp" | "agy" => "antigravity-acp",
        "opencode" => "opencode",
        _ => return None,
    };
    enabled_agents
        .find(|agent| agent.id == alias_id)
        .map(|agent| agent.id.as_str())
}

/// A required string argument, trimmed, non-empty and at most `max_chars` characters.
pub(super) fn required_text(args: &Value, key: &str, max_chars: usize) -> Result<String, String> {
    match optional_text(args, key, max_chars) {
        Ok(Some(text)) => Ok(text),
        Ok(None) => Err(format!("`{key}` is required")),
        Err(message) => Err(message),
    }
}

/// An optional string argument; empty counts as absent.
pub(super) fn optional_text(
    args: &Value,
    key: &str,
    max_chars: usize,
) -> Result<Option<String>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else if trimmed.chars().count() > max_chars {
                Err(format!("`{key}` is longer than {max_chars} characters"))
            } else {
                Ok(Some(trimmed.to_string()))
            }
        }
        Some(_) => Err(format!("`{key}` must be a string")),
    }
}
