//! `computer_status` and `computer_apps`: the read-only start of desktop computer use.
//!
//! Both are offered only when [`crate::computer_use::withheld_reason`] allows the calling
//! thread, and each call checks again, since the setting can change after the tool list was
//! sent. Neither looks at the screen: `computer_apps` lists app names and IDs only.

use serde_json::json;

use super::{ToolContext, ToolResult, ToolSpec};
use crate::computer_use;

pub(super) fn specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: "computer_status",
            description: "Check computer use on the user's computer: whether it is supported there, and which operating system permissions it needs (on macOS, Screen Recording and Accessibility) and whether each is granted. Call it before other computer_* tools. If a permission is missing, ask the user to grant it in KingsCode Settings → Computer use.",
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
        },
        ToolSpec {
            name: "computer_apps",
            description: "List the apps running on the user's computer that they can switch to: each app's name, its app ID (the bundle ID on macOS, e.g. com.apple.finder), whether it is frontmost and whether it is hidden. Frontmost first, then by name. It does not look at the screen.",
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
        },
    ]
}

/// Why the calling thread may not use computer use, or `None` when it may. A thread that cannot
/// be read gets no access.
pub(super) async fn withheld_reason(ctx: &ToolContext) -> Option<String> {
    let thread = match ctx.state.store.get_thread(&ctx.session.thread_id).await {
        Ok(thread) => thread,
        Err(_) => {
            return Some("Computer use is unavailable: this thread could not be read.".to_string());
        }
    };
    let status = computer_use::status(
        computer_use::is_enabled(&ctx.state).await,
        ctx.state.runs_in_desktop_app,
    );
    computer_use::withheld_reason(&status, thread.bot_id.is_some(), thread.interaction_mode)
}

pub(super) async fn computer_status(ctx: &ToolContext) -> ToolResult {
    if let Some(reason) = withheld_reason(ctx).await {
        return ToolResult::Err(reason);
    }
    // The gate above passed, so the setting is on.
    let status = computer_use::status(true, ctx.state.runs_in_desktop_app);
    match serde_json::to_value(status) {
        Ok(status) => ToolResult::Ok(status),
        Err(err) => ToolResult::Err(format!("Reading computer use status failed: {err}")),
    }
}

pub(super) async fn computer_apps(ctx: &ToolContext) -> ToolResult {
    if let Some(reason) = withheld_reason(ctx).await {
        return ToolResult::Err(reason);
    }
    let apps = match tokio::task::spawn_blocking(kingscode_computer::running_apps).await {
        Ok(apps) => apps,
        Err(err) => return ToolResult::Err(format!("Listing running apps failed: {err}")),
    };
    match serde_json::to_value(apps) {
        Ok(apps) => ToolResult::Ok(json!({ "apps": apps })),
        Err(err) => ToolResult::Err(format!("Listing running apps failed: {err}")),
    }
}
