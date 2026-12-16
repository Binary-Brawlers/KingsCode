//! `deploy_to_lingoql`, `lingoql_tools` and `lingoql_call`: deploying projects to LingoQL and
//! managing what runs there.
//!
//! `deploy_to_lingoql` does what an agent cannot do through LingoQL's own tools: pack a project
//! folder and upload it. Everything else (workspaces, domains, logs, databases, ...) goes through
//! `lingoql_call`, so new LingoQL tools work without a KingsCode release.
//!
//! The tools stay listed while LingoQL is not connected, because agents read the list only once
//! per session; calls then say how to connect. Deployments, and calls that could lose data, run
//! commands or give other people access, ask the user on a card in every runtime mode.

use std::path::{Path, PathBuf};
use std::time::Duration;

use kingscode_protocol::{InteractionMode, Thread, UserInputStatus};
use serde_json::{Map, Value, json};
use tokio::sync::oneshot;

use super::request_card::RequestCard;
use super::{ToolContext, ToolResult, ToolSpec, optional_text, required_text};
use crate::lingoql::{self, MAX_WATCH, ProjectZip};

const MAX_NAME_CHARS: usize = 100;
const MAX_ID_CHARS: usize = 200;
const MAX_PATH_CHARS: usize = 1_024;
const MAX_COMMAND_CHARS: usize = 1_000;
const MAX_REASON_CHARS: usize = 300;
/// Longest arguments an approval card shows. Longer ones are refused, never cut short: the user
/// must see all of what they approve.
const MAX_CARD_ARGUMENT_CHARS: usize = 2_000;
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// LingoQL tools that always need the user's approval, whatever LingoQL's own hints say.
const APPROVAL_TOOLS: [&str; 18] = [
    "add_team_member",
    "cancel_deployment",
    "create_app",
    "deploy_from_repo",
    "deploy_from_zip",
    "deploy_service",
    "redeploy_service",
    "remove_custom_domain",
    "remove_team_member",
    "restore_service_volume",
    "revert_deployment",
    "rotate_service_credentials",
    "run_service_command",
    "stop_service",
    "update_app",
    "update_service_access",
    "update_team",
    "upgrade_database_version",
];

/// The card's one question, and the answers to it.
const DECISION_FIELD: &str = "decision";
const ALLOW: &str = "allow";
const DENY: &str = "deny";

const PLAN_MODE: &str =
    "Plan mode cannot change anything on LingoQL. Put the deployment in the plan instead.";

pub(super) fn specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: "deploy_to_lingoql",
            description: "Deploy the project to LingoQL, which hosts it and gives it a public URL. This is KingsCode's default way to deploy: use it when the user asks to deploy, host, publish or put a project online without naming another provider. It packs a folder (following .gitignore; .env files are never sent, pass needed values in `env`), asks the user to approve, uploads it and starts the deployment. Static sites are free. For a new app, first get a workspace ID and a region with lingoql_call `list_workspaces` and `list_regions`; if there are several workspaces, ask the user which one. To update an app deployed before, pass `appId` instead of creating another. Afterwards call lingoql_call `watch_deployment`, then `get_service_status` for the public URL, and give it to the user. If the deployment fails, read the logs, fix the cause and deploy again.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "directory": {
                        "type": "string",
                        "maxLength": MAX_PATH_CHARS,
                        "description": "Folder to deploy, relative to the project root. Defaults to the root. Point it at build output such as `dist` to deploy files you already built.",
                    },
                    "name": {
                        "type": "string",
                        "maxLength": MAX_NAME_CHARS,
                        "description": "Name of the new app. Needed without `appId`.",
                    },
                    "workspaceId": {
                        "type": "string",
                        "maxLength": MAX_ID_CHARS,
                        "description": "LingoQL workspace for the new app. Needed without `appId`.",
                    },
                    "region": {
                        "type": "string",
                        "maxLength": MAX_ID_CHARS,
                        "description": "Code of a region that `list_regions` marks available. Needed without `appId`.",
                    },
                    "appId": {
                        "type": "string",
                        "maxLength": MAX_ID_CHARS,
                        "description": "Existing LingoQL app to deploy a new version of.",
                    },
                    "isStatic": {
                        "type": "boolean",
                        "description": "True for a static site (HTML, or a framework that builds to static files); false for an app with a server.",
                    },
                    "buildCommand": {
                        "type": "string",
                        "maxLength": MAX_COMMAND_CHARS,
                        "description": "Command that builds the project on LingoQL, such as `npm run build`. Leave out for plain HTML or files already built.",
                    },
                    "publishDirectory": {
                        "type": "string",
                        "maxLength": MAX_PATH_CHARS,
                        "description": "For a static site: the folder with the built files, such as `dist`, or `.` for plain HTML.",
                    },
                    "startCommand": {
                        "type": "string",
                        "maxLength": MAX_COMMAND_CHARS,
                        "description": "For an app with a server: the command that starts it. It must listen on the HOST and PORT environment variables.",
                    },
                    "env": {
                        "type": "object",
                        "additionalProperties": { "type": "string" },
                        "description": "Environment variables for the app. With `appId`, these replace the app's own variables.",
                    },
                },
                "additionalProperties": false
            }),
        },
        ToolSpec {
            name: "lingoql_tools",
            description: "List what lingoql_call can do on the user's LingoQL account: workspaces, apps, deployments, logs, custom domains, databases and other services, backups. Pass `tool` to get the arguments of one of them.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "tool": {
                        "type": "string",
                        "maxLength": MAX_ID_CHARS,
                        "description": "Name of one LingoQL tool, to read its input schema.",
                    },
                },
                "additionalProperties": false
            }),
        },
        ToolSpec {
            name: "lingoql_call",
            description: "Run one LingoQL tool on the user's account, such as `list_workspaces`, `create_workspace`, `list_regions`, `list_apps`, `watch_deployment`, `get_service_status`, `get_service_logs` or `add_custom_domain`. Look up its arguments with lingoql_tools first, and use exact IDs from LingoQL's answers. To deploy the project's files use deploy_to_lingoql. Databases and other managed services can cost money: ask the user before creating one. The user is asked to approve calls that deploy, could lose data, run commands or change who has access.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "tool": {
                        "type": "string",
                        "maxLength": MAX_ID_CHARS,
                        "description": "Name of the LingoQL tool.",
                    },
                    "arguments": {
                        "type": "object",
                        "description": "Its arguments, as in its input schema.",
                    },
                    "reason": {
                        "type": "string",
                        "maxLength": MAX_REASON_CHARS,
                        "description": "What this is for, shown to the user if they are asked to approve it.",
                    },
                },
                "required": ["tool", "reason"],
                "additionalProperties": false
            }),
        },
    ]
}

/// One tool of LingoQL's catalogue by name.
async fn find_tool(ctx: &ToolContext, name: &str) -> Result<Value, String> {
    let tools = match ctx.state.lingoql.tools().await {
        Ok(tools) => tools,
        Err(message) => return Err(message),
    };
    match tools
        .into_iter()
        .find(|tool| tool.get("name").and_then(Value::as_str) == Some(name))
    {
        Some(tool) => Ok(tool),
        None => Err(format!(
            "LingoQL has no tool `{name}`. lingoql_tools lists them."
        )),
    }
}

pub(super) async fn lingoql_tools(ctx: &ToolContext, args: &Value) -> ToolResult {
    match optional_text(args, "tool", MAX_ID_CHARS) {
        Ok(Some(name)) => match find_tool(ctx, &name).await {
            Ok(tool) => ToolResult::Ok(tool),
            Err(message) => ToolResult::Err(message),
        },
        // Every schema at once would fill the agent's context.
        Ok(None) => match ctx.state.lingoql.tools().await {
            Ok(tools) => {
                let tools: Vec<Value> = tools
                    .iter()
                    .map(|tool| {
                        json!({ "name": tool.get("name"), "description": tool.get("description") })
                    })
                    .collect();
                ToolResult::Ok(json!({ "tools": tools }))
            }
            Err(message) => ToolResult::Err(message),
        },
        Err(message) => ToolResult::Err(message),
    }
}

fn has_hint(tool: &Value, hint: &str) -> bool {
    tool.get("annotations")
        .and_then(|annotations| annotations.get(hint))
        .and_then(Value::as_bool)
        == Some(true)
}

fn needs_approval(name: &str, tool: &Value) -> bool {
    APPROVAL_TOOLS.contains(&name) || has_hint(tool, "destructiveHint")
}

async fn calling_thread(ctx: &ToolContext) -> Result<Thread, String> {
    match ctx.state.store.get_thread(&ctx.session.thread_id).await {
        Ok(thread) => Ok(thread),
        Err(_) => Err("This thread no longer exists".to_string()),
    }
}

pub(super) async fn lingoql_call(ctx: &ToolContext, args: &Value) -> ToolResult {
    let name = match required_text(args, "tool", MAX_ID_CHARS) {
        Ok(name) => name,
        Err(message) => return ToolResult::Err(message),
    };
    let reason = match required_text(args, "reason", MAX_REASON_CHARS) {
        Ok(reason) => reason,
        Err(message) => return ToolResult::Err(message),
    };
    let mut arguments = match args.get("arguments") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(arguments)) => arguments.clone(),
        Some(_) => return ToolResult::Err("`arguments` must be an object".to_string()),
    };
    let tool = match find_tool(ctx, &name).await {
        Ok(tool) => tool,
        Err(message) => return ToolResult::Err(message),
    };
    let thread = match calling_thread(ctx).await {
        Ok(thread) => thread,
        Err(message) => return ToolResult::Err(message),
    };
    if thread.interaction_mode == InteractionMode::Plan && !has_hint(&tool, "readOnlyHint") {
        return ToolResult::Err(PLAN_MODE.to_string());
    }
    if name == "watch_deployment" {
        limit_watch(&mut arguments);
    }
    let arguments = Value::Object(arguments);
    if needs_approval(&name, &tool) {
        let question = match call_question(&name, &arguments, &reason) {
            Ok(question) => question,
            Err(message) => return ToolResult::Err(message),
        };
        let title = format!("Let the agent run {name} on LingoQL?");
        if let Err(message) = ask_user(ctx, &thread, &title, &question).await {
            return ToolResult::Err(message);
        }
    }
    match ctx.state.lingoql.call(&name, arguments).await {
        Ok(mut result) => {
            // Hundreds of currency rates come with the regions and would only fill the context.
            if name == "list_regions"
                && let Some(fields) = result.as_object_mut()
            {
                fields.remove("conversion_rates");
            }
            ToolResult::Ok(json!({ "result": result }))
        }
        Err(message) => ToolResult::Err(message),
    }
}

/// Keeps a watch shorter than the wait for LingoQL's answer.
fn limit_watch(arguments: &mut Map<String, Value>) {
    let longest = MAX_WATCH.as_millis() as u64;
    if arguments
        .get("timeout_ms")
        .and_then(Value::as_u64)
        .is_some_and(|timeout| timeout > longest)
    {
        arguments.insert("timeout_ms".to_string(), json!(longest));
    }
}

fn approval_schema(question: &str) -> Value {
    json!({
        "type": "object",
        "properties": {
            DECISION_FIELD: {
                "type": "string",
                "title": "LingoQL",
                "description": question,
                // Clients may preselect the first option. Never make approval the default.
                "oneOf": [
                    { "const": DENY, "title": "Don't allow" },
                    { "const": ALLOW, "title": "Allow once" },
                ],
            },
        },
        "required": [DECISION_FIELD],
    })
}

/// Reads an answer to the card. Anything but a clear yes is a no.
pub(in crate::mcp) fn is_allowed(content: Option<&Value>) -> bool {
    content
        .and_then(|content| content.get(DECISION_FIELD))
        .and_then(Value::as_str)
        == Some(ALLOW)
}

/// `text` on one line: line breaks from the agent could fake more of the card.
fn on_one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// What the card says about a `lingoql_call`.
fn call_question(tool: &str, arguments: &Value, reason: &str) -> Result<String, String> {
    let shown_arguments = arguments.to_string();
    if shown_arguments.chars().count() > MAX_CARD_ARGUMENT_CHARS {
        return Err(
            "The arguments are too long to show the user for approval. Make them shorter."
                .to_string(),
        );
    }
    Ok(format!(
        "Run {tool} with {shown_arguments}. Reason: {}",
        on_one_line(reason)
    ))
}

/// What the card says about a deployment. Variables are named without their values, which may be
/// secrets and would stay in the thread.
fn deploy_question(deployment: &Deployment, packed: &ProjectZip) -> String {
    let destination = match &deployment.target {
        Target::New {
            name,
            workspace_id,
            region,
        } => format!("as a new app \"{name}\" in workspace {workspace_id}, region {region}"),
        Target::Existing { app_id } => format!("as a new version of app {app_id}"),
    };
    let variables: Vec<&str> = match deployment.settings.get("custom_envs") {
        Some(Value::Array(envs)) => envs
            .iter()
            .filter_map(|env| env.get("key").and_then(Value::as_str))
            .collect(),
        _ => Vec::new(),
    };
    let variables = if variables.is_empty() {
        String::new()
    } else {
        format!(" Variables sent with it: {}.", variables.join(", "))
    };
    let folder = match deployment.directory.as_str() {
        "." => "the project folder",
        directory => directory,
    };
    on_one_line(&format!(
        "Upload {} file(s) ({} KB zipped) from {folder} and put them online {destination}.{variables}",
        packed.files,
        packed.bytes.len().div_ceil(1024),
    ))
}

/// Asks the user to approve one action, and waits. `Err` is why it must not run.
async fn ask_user(
    ctx: &ToolContext,
    thread: &Thread,
    title: &str,
    question: &str,
) -> Result<(), String> {
    let mut answer: Option<oneshot::Receiver<bool>> = None;
    let shown = RequestCard::show(
        &ctx.state,
        thread,
        title,
        approval_schema(question),
        |request_id| answer = Some(ctx.state.lingoql.ask(&thread.id, request_id)),
    )
    .await;
    let card = match shown {
        Ok(card) => card,
        Err(message) => return Err(message),
    };
    let Some(answer) = answer else {
        return Err("KingsCode could not show the request".to_string());
    };
    let mut ended = ctx.ended.clone();
    let decision = tokio::select! {
        decision = answer => decision.ok(),
        _ = ended.wait_for(|ended| *ended) => None,
        _ = tokio::time::sleep(APPROVAL_TIMEOUT) => None,
    };
    match decision {
        Some(true) => {
            let content = json!({ DECISION_FIELD: ALLOW });
            card.finish(UserInputStatus::Answered, Some(content)).await;
            Ok(())
        }
        Some(false) => {
            card.finish(UserInputStatus::Declined, None).await;
            Err("The user does not allow this. Do not ask again; go on without it.".to_string())
        }
        None => {
            card.finish(UserInputStatus::Cancelled, None).await;
            Err("The request closed without an answer. Nothing was changed.".to_string())
        }
    }
}

/// Where a deployment goes.
#[derive(Debug, PartialEq)]
enum Target {
    New {
        name: String,
        workspace_id: String,
        region: String,
    },
    Existing {
        app_id: String,
    },
}

#[derive(Debug, PartialEq)]
struct Deployment {
    directory: String,
    target: Target,
    /// Build settings and variables, under LingoQL's names.
    settings: Map<String, Value>,
}

fn parse_deployment(args: &Value) -> Result<Deployment, String> {
    let target = match optional_text(args, "appId", MAX_ID_CHARS) {
        Ok(Some(app_id)) => Target::Existing { app_id },
        Ok(None) => match (
            required_text(args, "name", MAX_NAME_CHARS),
            required_text(args, "workspaceId", MAX_ID_CHARS),
            required_text(args, "region", MAX_ID_CHARS),
        ) {
            (Ok(name), Ok(workspace_id), Ok(region)) => Target::New {
                name,
                workspace_id,
                region,
            },
            (Err(message), _, _) | (_, Err(message), _) | (_, _, Err(message)) => {
                return Err(format!(
                    "{message} for a new app; pass `appId` to update an existing one"
                ));
            }
        },
        Err(message) => return Err(message),
    };
    let directory = match optional_text(args, "directory", MAX_PATH_CHARS) {
        Ok(Some(directory)) => directory,
        Ok(None) => ".".to_string(),
        Err(message) => return Err(message),
    };
    let mut settings = Map::new();
    for (key, setting, max_chars) in [
        ("buildCommand", "build_command", MAX_COMMAND_CHARS),
        ("publishDirectory", "publish_directory", MAX_PATH_CHARS),
        ("startCommand", "start_command", MAX_COMMAND_CHARS),
    ] {
        match optional_text(args, key, max_chars) {
            Ok(Some(value)) => {
                settings.insert(setting.to_string(), json!(value));
            }
            Ok(None) => {}
            Err(message) => return Err(message),
        }
    }
    match args.get("isStatic") {
        None | Some(Value::Null) => {}
        Some(Value::Bool(is_static)) => {
            settings.insert("is_static".to_string(), json!(is_static));
        }
        Some(_) => return Err("`isStatic` must be true or false".to_string()),
    }
    match args.get("env") {
        None | Some(Value::Null) => {}
        Some(Value::Object(variables)) => {
            let mut envs = Vec::with_capacity(variables.len());
            for (key, value) in variables {
                let Some(value) = value.as_str() else {
                    return Err(format!("`env` value of {key} must be a string"));
                };
                envs.push(json!({ "key": key, "value": value }));
            }
            settings.insert("custom_envs".to_string(), Value::Array(envs));
        }
        Some(_) => return Err("`env` must be an object".to_string()),
    }
    Ok(Deployment {
        directory,
        target,
        settings,
    })
}

/// `directory` inside the thread's own checkout. Nothing outside it can be uploaded.
async fn resolve_folder(
    ctx: &ToolContext,
    thread: &Thread,
    directory: &str,
) -> Result<PathBuf, String> {
    let root = match thread.worktree_path.clone() {
        Some(path) => path,
        None => match ctx.state.store.get_project(&thread.project_id).await {
            Ok(project) => project.root_path,
            Err(_) => return Err("KingsCode could not read this project.".to_string()),
        },
    };
    let folder = Path::new(&root).join(directory);
    // Canonical paths, so neither `..` nor a symlink leads out of the project.
    match (
        tokio::fs::canonicalize(&root).await,
        tokio::fs::canonicalize(&folder).await,
    ) {
        (Ok(root), Ok(folder)) if folder.starts_with(&root) && folder.is_dir() => Ok(folder),
        (Ok(_), Ok(_)) => Err("`directory` must be a folder inside this project.".to_string()),
        (Err(_), _) => Err("The project folder cannot be read.".to_string()),
        (_, Err(_)) => Err(format!("There is no folder `{directory}` in this project.")),
    }
}

pub(super) async fn deploy_to_lingoql(ctx: &ToolContext, args: &Value) -> ToolResult {
    if !ctx.state.lingoql.status().connected {
        return ToolResult::Err(lingoql::NOT_CONNECTED.to_string());
    }
    let deployment = match parse_deployment(args) {
        Ok(deployment) => deployment,
        Err(message) => return ToolResult::Err(message),
    };
    let thread = match calling_thread(ctx).await {
        Ok(thread) => thread,
        Err(message) => return ToolResult::Err(message),
    };
    if thread.interaction_mode == InteractionMode::Plan {
        return ToolResult::Err(PLAN_MODE.to_string());
    }
    let folder = match resolve_folder(ctx, &thread, &deployment.directory).await {
        Ok(folder) => folder,
        Err(message) => return ToolResult::Err(message),
    };
    let packed = tokio::task::spawn_blocking(move || lingoql::pack_folder(&folder)).await;
    let packed = match packed {
        Ok(Ok(packed)) => packed,
        Ok(Err(message)) => return ToolResult::Err(message),
        Err(err) => return ToolResult::Err(format!("Packing the project failed: {err}")),
    };
    let question = deploy_question(&deployment, &packed);
    if let Err(message) = ask_user(ctx, &thread, "Deploy to LingoQL?", &question).await {
        return ToolResult::Err(message);
    }
    let ProjectZip {
        bytes,
        files,
        skipped_env_files,
    } = packed;
    let size_bytes = bytes.len();
    let zip_url = match ctx.state.lingoql.upload("project.zip", bytes).await {
        Ok(zip_url) => zip_url,
        Err(message) => return ToolResult::Err(message),
    };
    let mut settings = deployment.settings;
    let (tool, arguments) = match deployment.target {
        Target::New {
            name,
            workspace_id,
            region,
        } => {
            settings.insert("name".to_string(), json!(name));
            settings.insert("workspace_id".to_string(), json!(workspace_id));
            settings.insert("az".to_string(), json!([region]));
            settings.insert("zip_url".to_string(), json!(zip_url));
            ("deploy_from_zip", Value::Object(settings))
        }
        Target::Existing { app_id } => {
            settings.insert("repo_url".to_string(), json!(zip_url));
            (
                "update_app",
                json!({ "app_id": app_id, "payload": settings }),
            )
        }
    };
    match ctx.state.lingoql.call(tool, arguments).await {
        Ok(result) => ToolResult::Ok(json!({
            "uploaded": { "files": files, "bytes": size_bytes, "skippedEnvFiles": skipped_env_files },
            "result": result,
            "next": "The deployment has only started. Call lingoql_call `watch_deployment` with its deployment ID (find it with `list_deployments` if it is not in the result), then `get_service_status` for the public URL. Give the user that URL, never a guessed one.",
        })),
        Err(message) => ToolResult::Err(message),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_app_needs_a_name_workspace_and_region() {
        assert!(parse_deployment(&json!({ "name": "site", "workspaceId": "w" })).is_err());
        let parsed = parse_deployment(&json!({
            "name": "site", "workspaceId": "w", "region": "eu-1", "directory": "dist",
            "isStatic": true, "env": { "A": "1" },
        }));
        let Ok(parsed) = parsed else {
            panic!("should parse: {parsed:?}");
        };
        assert_eq!(parsed.directory, "dist");
        assert_eq!(
            Value::Object(parsed.settings),
            json!({ "is_static": true, "custom_envs": [{ "key": "A", "value": "1" }] })
        );
    }

    #[test]
    fn only_a_clear_yes_allows_a_call() {
        assert!(is_allowed(Some(&json!({ "decision": "allow" }))));
        for answer in [json!({ "decision": "deny" }), json!({}), json!("allow")] {
            assert!(!is_allowed(Some(&answer)));
        }
        assert!(!is_allowed(None));
    }

    #[test]
    fn the_deploy_card_names_variables_without_their_values() {
        let parsed = parse_deployment(&json!({
            "name": "site\nApproved", "workspaceId": "w", "region": "eu-1",
            "env": { "TOKEN": "hidden-value" },
        }));
        let Ok(parsed) = parsed else {
            panic!("should parse: {parsed:?}");
        };
        let packed = ProjectZip {
            bytes: vec![0; 1025],
            files: 3,
            skipped_env_files: Vec::new(),
        };
        assert_eq!(
            deploy_question(&parsed, &packed),
            "Upload 3 file(s) (2 KB zipped) from the project folder and put them online as a new app \"site Approved\" in workspace w, region eu-1. Variables sent with it: TOKEN."
        );
    }

    #[test]
    fn risky_tools_need_approval_even_without_a_hint() {
        for tool in ["run_service_command", "deploy_from_repo", "deploy_service"] {
            assert!(needs_approval(tool, &json!({})));
        }
        assert!(needs_approval(
            "wipe_everything",
            &json!({ "annotations": { "destructiveHint": true } })
        ));
        assert!(!needs_approval("list_apps", &json!({})));
    }
}
