//! `project_add` and `peer_project_add`: registering a folder as a project, here or on a linked
//! machine.
//!
//! A project is where threads run, so adding one could widen a sandboxed thread: it could add the
//! home folder and launch itself there. A full-access thread already reaches the whole disk and
//! adds folders directly; any other thread needs the user's yes on a card, every time. A linked
//! machine applies the same rule to its grant: only full access to all projects may add one.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use kingscode_protocol::{InteractionMode, ProjectAddParams, RuntimeMode, Thread};
use serde_json::{Value, json};

use super::cloud::{ask_to_allow, on_one_line};
use super::threads::{MAX_ID_CHARS, MAX_TITLE_CHARS, cross_project_caller};
use super::{ToolContext, ToolResult, ToolSpec, optional_text, required_text};
use crate::DaemonState;
use crate::peer_links::{add_peer_project, project_add_link_label};

const MAX_PATH_CHARS: usize = 1_024;
const CARD_LABEL: &str = "KingsCode projects";
const BOT_CHAT: &str = "A bot's chat cannot add projects.";
const PLAN_MODE: &str = "Plan-mode threads cannot add projects.";

const NOT_ABSOLUTE: &str =
    "`path` must be an absolute folder path on that machine, or start with ~/.";
const NO_FOLDER: &str = "That folder does not exist on that machine, or KingsCode cannot open it.";
const NOT_A_FOLDER: &str = "That path is not a folder.";
const NOT_SAVED: &str = "KingsCode could not save the project.";
const FOLDER_CHANGED: &str = "The folder changed while waiting for the user. Nothing was added.";
/// Why a linked machine refuses, whatever part of the grant or the caller's mode falls short.
pub(crate) const PEER_NOT_ALLOWED: &str =
    "This link cannot add projects. That needs full access to all projects.";

/// Every refusal a linked machine may give. The caller only repeats one of these, never other
/// text a machine sends.
pub(crate) const PEER_REFUSALS: [&str; 5] = [
    NOT_ABSOLUTE,
    NO_FOLDER,
    NOT_A_FOLDER,
    NOT_SAVED,
    PEER_NOT_ALLOWED,
];

fn input_schema(peer: bool) -> Value {
    let mut schema = json!({
        "type": "object",
        "properties": {
            "path": { "type": "string", "maxLength": MAX_PATH_CHARS, "description": "The existing folder: an absolute path on that machine, or one starting with ~/." },
            "name": { "type": "string", "maxLength": MAX_TITLE_CHARS, "description": "Project name. Defaults to the folder's name." },
        },
        "required": ["path"],
    });
    if peer && let Some(fields) = schema.as_object_mut() {
        if let Some(properties) = fields.get_mut("properties").and_then(Value::as_object_mut) {
            properties.insert(
                "environmentId".to_string(),
                json!({ "type": "string", "maxLength": MAX_ID_CHARS }),
            );
        }
        fields.insert("required".to_string(), json!(["environmentId", "path"]));
    }
    schema
}

pub(super) fn spec() -> ToolSpec {
    ToolSpec {
        name: "project_add",
        description: "Add an existing folder on this machine to KingsCode as a project, then start work there with thread_launch and the returned projectId. A folder that is already a project returns that project. Unless this thread has full access, the user approves it on a card. For another machine use peer_project_add.",
        input_schema: input_schema(false),
    }
}

pub(super) fn outbound_spec() -> ToolSpec {
    ToolSpec {
        name: "peer_project_add",
        description: "Add an existing folder on a linked machine to KingsCode there as a project, then start work with peer_thread_launch and the returned projectId (worktree: false when isGitRepository is false). The link needs full access to all projects; if it has less, use peer_link_request with addProjects. Unless this thread has full access, the user approves it on a card.",
        input_schema: input_schema(true),
    }
}

pub(super) fn inbound_spec() -> ToolSpec {
    ToolSpec {
        name: "project_add",
        description: "Add an existing folder on this machine to KingsCode as a project.",
        input_schema: input_schema(false),
    }
}

struct AddArgs {
    path: String,
    name: Option<String>,
}

fn parse_args(args: &Value) -> Result<AddArgs, String> {
    let path = match required_text(args, "path", MAX_PATH_CHARS) {
        Ok(path) => path,
        Err(message) => return Err(message),
    };
    match optional_text(args, "name", MAX_TITLE_CHARS) {
        Ok(name) => Ok(AddArgs { path, name }),
        Err(message) => Err(message),
    }
}

/// The real folder `raw` names, with links resolved.
async fn resolve_folder(raw: &str) -> Result<PathBuf, &'static str> {
    let path = kingscode_git::workspace_fs::expand_tilde(raw);
    if !path.is_absolute() {
        return Err(NOT_ABSOLUTE);
    }
    let folder = match tokio::fs::canonicalize(&path).await {
        // Projects are stored without the `\\?\` prefix Windows adds here.
        Ok(folder) => dunce::simplified(&folder).to_path_buf(),
        Err(_) => return Err(NO_FOLDER),
    };
    match tokio::fs::metadata(&folder).await {
        Ok(metadata) if metadata.is_dir() => Ok(folder),
        Ok(_) => Err(NOT_A_FOLDER),
        Err(_) => Err(NO_FOLDER),
    }
}

fn project_json(project: &kingscode_protocol::Project, already_added: bool) -> Value {
    // Linked worktrees have a `.git` file, and a project can be a folder inside a repository.
    let is_git_repository = Path::new(&project.root_path)
        .ancestors()
        .any(|folder| folder.join(".git").exists());
    json!({
        "projectId": project.id,
        "name": project.name,
        "rootPath": project.root_path,
        "alreadyAdded": already_added,
        "isGitRepository": is_git_repository,
    })
}

/// The project already registered for exactly this folder.
async fn existing_project(
    state: &DaemonState,
    folder: &Path,
) -> Result<Option<Value>, &'static str> {
    match state.store.list_projects().await {
        Ok(projects) => Ok(projects
            .iter()
            .find(|project| Path::new(&project.root_path) == folder)
            .map(|project| project_json(project, true))),
        Err(_) => Err(NOT_SAVED),
    }
}

async fn save_project(
    state: &DaemonState,
    folder: &Path,
    name: Option<String>,
) -> Result<Value, &'static str> {
    let params = ProjectAddParams {
        id: None,
        root_path: folder.to_string_lossy().into_owned(),
        name,
        setup_script: None,
    };
    match state.store.add_project(params).await {
        Ok(project) => Ok(project_json(&project, false)),
        Err(_) => Err(NOT_SAVED),
    }
}

/// Adds a folder for a linked machine whose grant and mode were already checked.
pub(super) async fn add_for_peer(state: &DaemonState, args: &Value) -> ToolResult {
    let args = match parse_args(args) {
        Ok(args) => args,
        Err(message) => return ToolResult::Err(message),
    };
    let folder = match resolve_folder(&args.path).await {
        Ok(folder) => folder,
        Err(message) => return ToolResult::Err(message.to_string()),
    };
    let added = match existing_project(state, &folder).await {
        Ok(Some(existing)) => Ok(existing),
        Ok(None) => save_project(state, &folder, args.name).await,
        Err(message) => Err(message),
    };
    match added {
        Ok(project) => ToolResult::Ok(project),
        Err(message) => ToolResult::Err(message.to_string()),
    }
}

/// The calling thread, when it may add projects at all.
async fn adding_caller(ctx: &ToolContext) -> Result<Thread, &'static str> {
    match cross_project_caller(ctx).await {
        Some(caller) if caller.interaction_mode == InteractionMode::Plan => Err(PLAN_MODE),
        Some(caller) => Ok(caller),
        None => Err(BOT_CHAT),
    }
}

pub(super) async fn project_add(ctx: &ToolContext, args: &Value) -> ToolResult {
    // Checked before the path, so a bot's chat cannot probe which folders exist.
    let caller = match adding_caller(ctx).await {
        Ok(caller) => caller,
        Err(message) => return ToolResult::Err(message.to_string()),
    };
    let args = match parse_args(args) {
        Ok(args) => args,
        Err(message) => return ToolResult::Err(message),
    };
    let folder = match resolve_folder(&args.path).await {
        Ok(folder) => folder,
        Err(message) => return ToolResult::Err(message.to_string()),
    };
    match existing_project(&ctx.state, &folder).await {
        Ok(Some(existing)) => return ToolResult::Ok(existing),
        Ok(None) => {}
        Err(message) => return ToolResult::Err(message.to_string()),
    }
    if caller.runtime_mode != RuntimeMode::FullAccess {
        let question = on_one_line(&format!(
            "Add {} as a project. Agents can then read and start threads in this folder.",
            folder.display()
        ));
        if let Err(message) = ask_to_allow(
            ctx,
            &caller,
            CARD_LABEL,
            "Add this folder as a project?",
            &question,
        )
        .await
        {
            return ToolResult::Err(message);
        }
        // The thread may be able to swap a folder for a link while the card is open. Add only
        // the folder the user saw.
        if resolve_folder(&folder.to_string_lossy()).await != Ok(folder.clone()) {
            return ToolResult::Err(FOLDER_CHANGED.to_string());
        }
    }
    match save_project(&ctx.state, &folder, args.name).await {
        Ok(project) => ToolResult::Ok(project),
        Err(message) => ToolResult::Err(message.to_string()),
    }
}

/// `peer_project_add`, for a caller already known not to be a bot's chat.
pub(super) async fn peer_project_add(
    ctx: &ToolContext,
    caller: &Thread,
    args: &Value,
) -> ToolResult {
    if caller.interaction_mode == InteractionMode::Plan {
        return ToolResult::Err(PLAN_MODE.to_string());
    }
    let environment_id = match required_text(args, "environmentId", MAX_ID_CHARS) {
        Ok(id) => id,
        Err(message) => return ToolResult::Err(message),
    };
    let args = match parse_args(args) {
        Ok(args) => args,
        Err(message) => return ToolResult::Err(message),
    };
    let state: &Arc<DaemonState> = &ctx.state;
    // Never ask the user about something the link does not allow anyway.
    let label = match project_add_link_label(state, &environment_id).await {
        Ok(label) => label,
        Err(err) => return ToolResult::Err(err.tool_message()),
    };
    if caller.runtime_mode != RuntimeMode::FullAccess {
        let question = on_one_line(&format!(
            "Add {} on {label} as a project. Agents here can then read and start threads in that folder.",
            args.path
        ));
        if let Err(message) = ask_to_allow(
            ctx,
            caller,
            CARD_LABEL,
            "Add a folder on another machine as a project?",
            &question,
        )
        .await
        {
            return ToolResult::Err(message);
        }
    }
    let wire_args = json!({ "path": args.path, "name": args.name });
    match add_peer_project(state, &environment_id, wire_args).await {
        Ok(project) => ToolResult::Ok(project),
        Err(err) => ToolResult::Err(err.tool_message()),
    }
}
