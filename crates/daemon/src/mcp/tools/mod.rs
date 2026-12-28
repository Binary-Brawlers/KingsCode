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
    let (is_bot_chat, manages_bots, peer_writes, computer_tools) =
        match ctx.state.store.get_thread(&ctx.session.thread_id).await {
            Ok(thread) => (
                thread.bot_id.is_some(),
                bot_admin::is_manager(&thread),
                thread.interaction_mode != kingscode_protocol::InteractionMode::Plan,
                thread.bot_id.is_none() && thread.subagent.is_none(),
            ),
            Err(_) => (false, false, false, false),
        };
    // A bot's chat stays in its own project, so it never reaches another machine.
    if is_bot_chat {
        specs.extend(bots::specs());
    } else {
        specs.push(projects::spec());
        specs.extend(peers::outbound_specs(peer_writes, groups_enabled));
    }
    if manages_bots {
        specs.extend(bot_admin::specs());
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
    Some(match name {
        "request_secret" => secrets::request_secret(ctx, &args).await,
        "send_to_user" => user::send_to_user(ctx, &args).await,
        "html_render" => html_render::html_render(ctx, &args).await,
        "board_list" => board::board_list(ctx, &args).await,
        "board_read" => board::board_read(ctx, &args).await,
        "board_create" => board::board_create(ctx, &args).await,
        "board_update" => board::board_update(ctx, &args).await,
        "board_export_file" => board::board_export_file(ctx, &args).await,
        "preview_status" => preview::preview_status(ctx, &args).await,
        "preview_open" => preview::preview_open(ctx, &args).await,
        "preview_navigate" => preview::preview_navigate(ctx, &args).await,
        "preview_snapshot" => preview::preview_snapshot(ctx, &args).await,
        "preview_act" => preview::preview_act(ctx, &args).await,
        "preview_evaluate" => preview::preview_evaluate(ctx, &args).await,
        "preview_wait_for" => preview::preview_wait_for(ctx, &args).await,
        "preview_resize" => preview::preview_resize(ctx, &args).await,
        "preview_set_appearance" => preview::preview_set_appearance(ctx, &args).await,
        "preview_dialog" => preview::preview_dialog(ctx, &args).await,
        "kingscode_preview_close" | "t3_preview_close" => preview::preview_close(ctx, &args).await,
        "project_list" => threads::project_list(ctx).await,
        "project_add" => projects::project_add(ctx, &args).await,
        "thread_list" => threads::thread_list(ctx, &args).await,
        "thread_read" => threads::thread_read(ctx, &args).await,
        "thread_launch" => threads::thread_launch(ctx, &args).await,
        "thread_send" => threads::thread_send(ctx, &args).await,
        "thread_interrupt" => threads::thread_interrupt(ctx, &args).await,
        "thread_group" => {
            if !crate::background::UiSettingsView::load(&ctx.state.store)
                .await
                .thread_groups_enabled()
            {
                return None;
            }
            threads::thread_group(ctx, &args).await
        }
        "orchestrator_capabilities" => delegation::orchestrator_capabilities(ctx).await,
        "delegate_task" => delegation::delegate_task(ctx, &args).await,
        "task_status" => delegation::task_status(ctx, &args).await,
        "task_cancel" => delegation::task_cancel(ctx, &args).await,
        "report_background_task" => background_tasks::report_background_task(ctx, &args).await,
        "deploy_project" => cloud::deploy_project(ctx, &args).await,
        "cloud_tools" => cloud::cloud_tools(ctx, &args).await,
        "cloud_call" => cloud::cloud_call(ctx, &args).await,
        "computer_status" => computer::computer_status(ctx).await,
        "computer_apps" => computer::computer_apps(ctx, &args).await,
        "computer_snapshot" => computer::computer_snapshot(ctx, &args).await,
        "computer_act" => computer::computer_act(ctx, &args).await,
        "bot_notify" => bots::bot_notify(ctx, &args).await,
        "bot_remember" => bots::bot_remember(ctx, &args).await,
        "bot_forget" => bots::bot_forget(ctx, &args).await,
        "bot_item_add" => bots::bot_item_add(ctx, &args).await,
        "bot_item_update" => bots::bot_item_update(ctx, &args).await,
        "bot_item_list" => bots::bot_item_list(ctx, &args).await,
        "bot_schedule_create" => bots::bot_schedule_create(ctx, &args).await,
        "bot_remind" => bots::bot_remind(ctx, &args).await,
        "bot_schedule_list" => bots::bot_schedule_list(ctx, &args).await,
        "bot_schedule_delete" => bots::bot_schedule_delete(ctx, &args).await,
        "bot_list" => bots::bot_list(ctx, &args).await,
        "bot_chats" => bots::bot_chats(ctx, &args).await,
        name if name.starts_with("bots_") => return bot_admin::call(ctx, name, &args).await,
        _ => return peers::outbound_call(ctx, name, &args).await,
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
