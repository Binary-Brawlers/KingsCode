//! `deploy_project`, `cloud_tools` and `cloud_call`: deploying projects to KingsCode Cloud and
//! managing what runs there.
//!
//! `deploy_project` does what an agent cannot do through Cloud's own tools: pack a project folder
//! and upload it. Everything else (apps, logs, databases, ...) goes through `cloud_call`, so new
//! Cloud tools work without a KingsCode release.
//!
//! The tools stay listed while this KingsCode is signed out, because agents read the list only
//! once per session; calls then say how to sign in. Paid calls are quoted first and carry the
//! quoted price as a cap: when the quote has a wallet charge (`price_micros > 0`), the user sees
//! the price on a card and approves it; free (`$0`) calls proceed automatically without a card,
//! except the few in `FREE_TOOLS_NEEDING_APPROVAL`, which can lose data or take an app offline.
//!
//! When the first deployment of an app `deploy_project` created succeeds, the watch that sees it
//! offers the user a nicer `*.kingscode.site` address on a card before it answers.
//!
//! Each project folder is linked to the app it was last deployed to, so deploying it again updates
//! that app. An app's own variables (`custom_envs`) can hold secrets: agents see only their names,
//! and because Cloud replaces the whole list, updates are merged into the current one here.

use std::path::{Path, PathBuf};
use std::time::Duration;

use kingscode_core::CloudAppLink;
use kingscode_protocol::{InteractionMode, Thread, UserInputStatus};
use serde_json::{Map, Value, json};
use tokio::sync::oneshot;
use tracing::warn;

use super::request_card::RequestCard;
use super::secrets::{self, MAX_FIELD_NAME_CHARS, MAX_FIELDS};
use super::{ToolContext, ToolResult, ToolSpec, optional_text, required_text};
use crate::cloud::{self, NewSite, PENDING_UPLOAD, ProjectZip, Quote, ReadCardAnswer};

const MAX_NAME_CHARS: usize = 100;
const MAX_ID_CHARS: usize = 200;
const MAX_PATH_CHARS: usize = 1_024;
const MAX_COMMAND_CHARS: usize = 1_000;
const MAX_REASON_CHARS: usize = 300;
/// Longest arguments an approval card shows. Longer ones are refused, never cut short: the user
/// must see all of what they approve.
const MAX_CARD_ARGUMENT_CHARS: usize = 2_000;
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// Cloud holds each `watch_deployment` answer at most this long, inside its own deadline for the
/// upstream call; the daemon repeats the watch so the agent makes one call.
const WATCH_STEP_MS: u64 = 50_000;
/// One `cloud_call watch_deployment` waits at most this long, over at most this many watches
/// (well under Cloud's 60 calls a minute).
const MAX_WATCH: Duration = Duration::from_secs(10 * 60);
const MAX_WATCHES: usize = 12;
/// Deployment states that mean "not finished yet"; any other state ends the watch.
const IN_PROGRESS_STATES: [&str; 12] = [
    "queued",
    "pending",
    "created",
    "waiting",
    "initializing",
    "provisioning",
    "uploading",
    "building",
    "build_in_progress",
    "deploying",
    "starting",
    "in_progress",
];

/// Deployment states that mean the app is live.
const LIVE_STATES: [&str; 2] = ["deployed", "live"];

/// Cloud tools that can charge the wallet. Each is quoted first; calls with a charge (`> $0`)
/// show their price on a card and wait for approval, while `$0` calls proceed with a `$0` cap.
const PAID_TOOLS: [&str; 14] = [
    "backup_service_volume",
    "create_app",
    "create_service_operation",
    "deploy_from_image",
    "deploy_from_repo",
    "deploy_from_zip",
    "deploy_service",
    "redeploy_service",
    "release_environment",
    "resize_instance",
    "restart_service",
    "revert_deployment",
    "update_app",
    "update_autoscaling_policy",
];

/// Free, but each can lose data or take a live app offline, so the user approves it on a card.
const FREE_TOOLS_NEEDING_APPROVAL: [&str; 7] = [
    "connect_storage",
    "delete_storage_file",
    "remove_custom_domain",
    "restore_service_volume",
    "run_service_command",
    "stop_service",
    "upgrade_database_version",
];

/// Cloud's look-up tools, the only ones Plan mode allows. Exact names, so a later `get_*` tool that
/// changes something is not let through.
const LOOK_UP_TOOLS: [&str; 25] = [
    "diff_infra_versions",
    "get_app",
    "get_autoscaling_policy",
    "get_deployment",
    "get_deployment_logs",
    "get_environment",
    "get_infra_version",
    "get_operation",
    "get_scaling_eligibility",
    "get_service_logs",
    "get_service_metrics",
    "get_service_status",
    "get_service_topology",
    "get_workspace",
    "list_apps",
    "list_custom_domains",
    "list_deployables",
    "list_deployments",
    "list_environments",
    "list_infra_versions",
    "list_regions",
    "list_storage",
    "list_storage_files",
    "list_workspaces",
    "watch_deployment",
];

/// `deploy_project`'s size arguments, Cloud's names for them, and Cloud's defaults.
const SIZE_SETTINGS: [(&str, &str, u64); 4] = [
    ("memoryMb", "ram", 512),
    ("processors", "vcpu", 1),
    ("storageGb", "volume", 1),
    ("trafficGb", "egress", 1),
];

/// Preferred fallback region when neither the tool call nor Settings specifies a region.
const PREFERRED_FALLBACK_REGION: &str = "weur";

/// Answer fields holding storage addresses, which carry upload permission and never reach a
/// thread.
const STORAGE_URL_FIELDS: [&str; 2] = ["upload_url", "zip_url"];

/// The card's one question, and the answers to it.
const DECISION_FIELD: &str = "decision";
const ALLOW: &str = "allow";
const DENY: &str = "deny";

/// Cloud's tool that gives a site another name. An older Cloud does not have it.
const SET_SITE_ADDRESS: &str = "set_site_address";
const SITE_DOMAIN: &str = ".kingscode.site";
/// The address card's one choice, and the text field clients join to it: by convention
/// `<field>_custom` holds the user's own answer to `<field>`.
const ADDRESS_FIELD: &str = "address";
const ADDRESS_NAME_FIELD: &str = "address_custom";
/// Not a possible site name, so typing "keep" picks that name.
const KEEP_ADDRESS: &str = "keep_current";
/// Tells clients to draw a text field with this fixed text after it. Clients that do not know it
/// show an ordinary question.
const ANSWER_SUFFIX_MARKER: &str = "x-kingscode-answer-suffix";

const PLAN_MODE: &str =
    "Plan mode cannot change anything on KingsCode Cloud. Put the deployment in the plan instead.";

pub(super) fn specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: "deploy_project",
            description: "Deploy the project to KingsCode Cloud, which hosts it at a public `*.kingscode.site` URL. This is KingsCode's default way to deploy: use it whenever the user asks to deploy, host, publish or put a project online without naming another provider. It packs a folder (following .gitignore; .env files are never sent, so pass needed values in `env`, and name secret ones in `privateEnv` for the user to enter), quotes the price, asks the user only if there is a wallet charge (free deployments proceed automatically), uploads it and starts the deployment. Static sites are free within the account's monthly limit. Apps with a server are charged for 30 days up front from the user's KingsCode Cloud wallet. For a new app, omit `region` to use the default region unless the user asked for a specific one from cloud_call `list_regions`. KingsCode remembers which app each folder deploys to: deploying the folder again updates that app, so leave out `name` and `region`. Pass `newApp: true` only when the user wants another app, or `appId` to update a different existing app; the folder is then linked to that one. Afterwards, call cloud_call `watch_deployment` (it waits until the deployment ends, up to 10 minutes), then `get_service_status` for the public URL, and give it to the user. When a new site goes live, KingsCode itself offers the user a nicer address during that watch and the result says which URL to give them, so do not ask about it. If the deployment fails, read `get_service_logs`, fix the cause and deploy again. If KingsCode Cloud refuses (for example, a low balance), tell the user its message and do not retry.",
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
                        "description": "Name of the new app. Needed for a folder's first deployment and with `newApp`; leave it out when updating.",
                    },
                    "region": {
                        "type": "string",
                        "maxLength": MAX_ID_CHARS,
                        "description": "Optional region code from cloud_call `list_regions`. Omit for a new app unless the user requested a specific region.",
                    },
                    "appId": {
                        "type": "string",
                        "maxLength": MAX_ID_CHARS,
                        "description": "Existing KingsCode Cloud app to deploy a new version of, from cloud_call `list_apps`. Only needed when the folder is not linked to it yet. Links the folder to it.",
                    },
                    "newApp": {
                        "type": "boolean",
                        "description": "True to create another app although this folder is already linked to one. Links the folder to the new app; the old one keeps running. Not together with `appId`.",
                    },
                    "isStatic": {
                        "type": "boolean",
                        "description": "True for a static site (HTML, or a framework that builds to static files); false for an app with a server.",
                    },
                    "buildCommand": {
                        "type": "string",
                        "maxLength": MAX_COMMAND_CHARS,
                        "description": "Command that builds the project on KingsCode Cloud, such as `npm run build`. Leave out for plain HTML or files already built.",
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
                        "additionalProperties": { "type": ["string", "null"] },
                        "description": "Environment variables for the app. An update keeps the app's other variables; null removes one. Do not put secrets here: use `privateEnv`.",
                    },
                    "privateEnv": {
                        "type": "array",
                        "maxItems": MAX_FIELDS,
                        "items": { "type": "string", "maxLength": MAX_FIELD_NAME_CHARS },
                        "description": "Names of environment variables with secret values, such as API keys. The user enters the values on a secure card and they go straight to KingsCode Cloud; you never see them, so do not ask for them in chat or with request_secret. An update keeps the values already set, so name only new or changed ones.",
                    },
                    "memoryMb": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Memory in MB for an app with a server. Default 512. 256 is the smallest and cheapest and suits small apps. A bigger size costs more, so pick the smallest that fits. When updating an app, leave out any size to keep the current one.",
                    },
                    "processors": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Number of processors for an app with a server. Default 1, which suits most apps.",
                    },
                    "storageGb": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Storage in GB for an app with a server. Default 1. Pick the smallest that fits.",
                    },
                    "trafficGb": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Network traffic in GB for an app with a server. Default 1. Pick the smallest that fits.",
                    },
                },
                "additionalProperties": false
            }),
        },
        ToolSpec {
            name: "cloud_tools",
            description: "List what cloud_call can do on the user's KingsCode Cloud account: regions, apps, deployments, logs, databases and other services, backups, free kingscode.site addresses and custom domains. Pass `tool` to get the arguments of one of them. If a KingsCode Cloud app needs uploads and cloud_tools lists list_storage, create or pick a store, connect it to the app. In a Node.js 22+ app, use @kingscode/storage. In other runtimes, call the storage REST API at https://cloud.kingscode.dev/v1/storage from the server. Keep KINGSCODE_STORAGE_KEY server-only. Never put it in browser code or ask for it in chat. A static site needs a separate server to accept visitor uploads.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "tool": {
                        "type": "string",
                        "maxLength": MAX_ID_CHARS,
                        "description": "Name of one KingsCode Cloud tool, to read its input schema.",
                    },
                },
                "additionalProperties": false
            }),
        },
        ToolSpec {
            name: "cloud_call",
            description: "Run one KingsCode Cloud tool on the user's account, such as `list_regions`, `list_apps`, `watch_deployment`, `get_service_status` or `get_service_logs`. Look up its arguments with cloud_tools first, and use exact IDs from KingsCode Cloud's answers. To deploy the project's files use deploy_project. The values of an app's `custom_envs` are hidden in every answer. `update_app` with `payload.custom_envs` keeps the variables you leave out: `{\"key\": \"X\", \"value\": \"1\"}` sets one, a null value removes it, and an entry without `value` keeps its current value. `watch_deployment` waits until the deployment ends, up to 10 minutes, in one call. To change the address of a site when the user asks, call `set_site_address` with its `service_tag` and `name`, only the part before `.kingscode.site`; it is free, and choosing again replaces the earlier chosen name. For the user's own domain or subdomain (on every plan, for any deployed static site or server app), find the service and the plan's limit with `list_custom_domains`, then call `add_custom_domain`. At the user's DNS provider, add exactly the records it returns, with any DNS proxy turned off: a CNAME to `edge.kingscode.site` and a TXT at `_kingscode-cloud.<hostname>`. If the user asks you to add them on their computer, use the computer_* tools in the browser where they are signed in; otherwise give them the records. If the computer tools are unavailable, ask the user to enable Settings → Computer use and grant the required OS permissions, or give them the records for manual entry; never type passwords. Ask before changing or deleting existing DNS records. Then call `verify_custom_domain` to connect the domain; if the records have not propagated yet, wait before trying again. Calls that incur a wallet charge show the user the price and ask first. `connect_storage` (changes environment variables and may restart the app), `delete_storage_file` (permanent), `remove_custom_domain`, `restore_service_volume`, `run_service_command`, `stop_service` and `upgrade_database_version` are free but also ask first; other free calls proceed automatically. If KingsCode Cloud refuses (for example, a low balance), tell the user its message and do not retry.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "tool": {
                        "type": "string",
                        "maxLength": MAX_ID_CHARS,
                        "description": "Name of the KingsCode Cloud tool.",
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

/// Cloud can add tools independently of the daemon. Keep AI spending and keys in Settings.
fn is_ai_account_tool(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    let mut words = name.split(['_', '.', '-']);
    words.clone().any(|word| word == "ai")
        && words.any(|word| {
            matches!(
                word,
                "credit" | "credits" | "limit" | "limits" | "key" | "keys"
            )
        })
}

/// One tool of Cloud's catalogue by name. Cloud can gain tools while KingsCode runs, so a name
/// missing from the kept catalogue is looked up once more in a fresh one.
async fn find_tool(ctx: &ToolContext, name: &str) -> Result<Value, String> {
    if is_ai_account_tool(name) {
        return Err("AI credits, daily limits and keys are unavailable to agents.".to_string());
    }
    for is_retry in [false, true] {
        if is_retry {
            ctx.state.cloud.forget_tools();
        }
        let tools = match ctx.state.cloud.tools().await {
            Ok(tools) => tools,
            Err(message) => return Err(message),
        };
        if let Some(tool) = tools
            .into_iter()
            .find(|tool| tool.get("name").and_then(Value::as_str) == Some(name))
        {
            return Ok(tool);
        }
    }
    Err(format!(
        "KingsCode Cloud has no tool `{name}`. cloud_tools lists them."
    ))
}

pub(super) async fn cloud_tools(ctx: &ToolContext, args: &Value) -> ToolResult {
    match optional_text(args, "tool", MAX_ID_CHARS) {
        Ok(Some(name)) => match find_tool(ctx, &name).await {
            Ok(tool) => ToolResult::Ok(tool),
            Err(message) => ToolResult::Err(message),
        },
        // Every schema at once would fill the agent's context.
        Ok(None) => match ctx.state.cloud.tools().await {
            Ok(tools) => {
                let tools: Vec<Value> = tools
                    .iter()
                    .filter(|tool| tool.get("name").and_then(Value::as_str).is_some_and(|name| !is_ai_account_tool(name)))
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

fn is_paid(name: &str) -> bool {
    PAID_TOOLS.contains(&name)
}

/// Whether Plan mode allows a tool. Cloud's own hints are not used: a wrong one would let a plan
/// change something.
fn is_read_only(name: &str) -> bool {
    LOOK_UP_TOOLS.contains(&name)
}

async fn calling_thread(ctx: &ToolContext) -> Result<Thread, String> {
    match ctx.state.store.get_thread(&ctx.session.thread_id).await {
        Ok(thread) => Ok(thread),
        Err(_) => Err("This thread no longer exists".to_string()),
    }
}

/// Cloud's price for a paid call, or the refusal to relay without asking the user anything.
async fn quote(
    ctx: &ToolContext,
    session: u64,
    tool: &str,
    arguments: &Value,
) -> Result<Quote, String> {
    match ctx.state.cloud.quote(Some(session), tool, arguments).await {
        Ok(Quote {
            refusal: Some(refusal),
            ..
        }) => Err(refusal),
        other => other,
    }
}

pub(super) async fn cloud_call(ctx: &ToolContext, args: &Value) -> ToolResult {
    let name = match required_text(args, "tool", MAX_ID_CHARS) {
        Ok(name) => name,
        Err(message) => return ToolResult::Err(message),
    };
    let reason = match required_text(args, "reason", MAX_REASON_CHARS) {
        Ok(reason) => reason,
        Err(message) => return ToolResult::Err(message),
    };
    let arguments = match args.get("arguments") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(arguments)) => arguments.clone(),
        Some(_) => return ToolResult::Err("`arguments` must be an object".to_string()),
    };
    if let Err(message) = find_tool(ctx, &name).await {
        return ToolResult::Err(message);
    }
    let thread = match calling_thread(ctx).await {
        Ok(thread) => thread,
        Err(message) => return ToolResult::Err(message),
    };
    if thread.interaction_mode == InteractionMode::Plan && !is_read_only(&name) {
        return ToolResult::Err(PLAN_MODE.to_string());
    }
    if name == "watch_deployment" {
        return watch_deployment(ctx, arguments).await;
    }
    // The quote and the cards use the agent's own arguments: the merged ones hold private values.
    let arguments = Value::Object(arguments);
    let mut sent_arguments = arguments.clone();
    let variable_changes = if name == "update_app" {
        match take_variable_changes(&mut sent_arguments) {
            Ok(changes) => changes,
            Err(message) => return ToolResult::Err(message),
        }
    } else {
        Vec::new()
    };
    let mut user_approved = false;
    let mut max_charge_micros = None;
    // The quote and approval are for this account; the call is refused if it changes meanwhile.
    let session = ctx.state.cloud.session_id();
    let title = format!("Let the agent run {name} on KingsCode Cloud?");
    if is_paid(&name) {
        let quote = match quote(ctx, session, &name, &arguments).await {
            Ok(quote) => quote,
            Err(message) => return ToolResult::Err(message),
        };
        max_charge_micros = Some(quote.price_micros);
        if quote.price_micros > 0 {
            let question = match call_question(&name, &arguments, &reason) {
                Ok(question) => format!("{question} {}", price_line(&quote)),
                Err(message) => return ToolResult::Err(message),
            };
            if let Err(message) = ask_user(ctx, &thread, &title, &question).await {
                return ToolResult::Err(message);
            }
            user_approved = true;
        }
    } else if FREE_TOOLS_NEEDING_APPROVAL.contains(&name.as_str()) {
        let question = match call_question(&name, &arguments, &reason) {
            Ok(question) => question,
            Err(message) => return ToolResult::Err(message),
        };
        if let Err(message) = ask_user(ctx, &thread, &title, &question).await {
            return ToolResult::Err(message);
        }
        user_approved = true;
    }
    let mut sent_variables = Vec::new();
    let mut _app_changes = None;
    if !variable_changes.is_empty() {
        _app_changes = Some(ctx.state.cloud.lock_app_changes().await);
        let app_id = match required_text(&arguments, "app_id", MAX_ID_CHARS) {
            Ok(app_id) => app_id,
            Err(message) => return ToolResult::Err(message),
        };
        sent_variables = match updated_variables(ctx, session, &app_id, &variable_changes).await {
            Ok(variables) => variables,
            Err(message) => return ToolResult::Err(message),
        };
        if let Some(Value::Object(payload)) = sent_arguments.get_mut("payload") {
            payload.insert("custom_envs".to_string(), custom_envs(&sent_variables));
        }
    }
    match ctx
        .state
        .cloud
        .call_with_approval(
            Some(session),
            &name,
            sent_arguments,
            max_charge_micros,
            user_approved,
        )
        .await
    {
        Ok(mut result) => {
            // Hundreds of currency rates would only fill the context.
            if name == "list_regions"
                && let Some(fields) = result.as_object_mut()
            {
                fields.remove("conversion_rates");
            }
            remove_storage_urls(&mut result, None);
            hide_custom_variables(&mut result);
            ToolResult::Ok(json!({ "result": result }))
        }
        Err(message) => ToolResult::Err(blank_values(&message, &sent_variables)),
    }
}

/// Repeats Cloud's short watch until the deployment ends, `MAX_WATCH` passes (even mid-request),
/// `MAX_WATCHES` answers arrive or the session ends, and returns the last answer.
async fn watch_deployment(ctx: &ToolContext, mut arguments: Map<String, Value>) -> ToolResult {
    arguments.insert("timeout_ms".to_string(), json!(WATCH_STEP_MS));
    let deadline = tokio::time::Instant::now() + MAX_WATCH;
    let mut ended = ctx.ended.clone();
    let mut last_running: Option<Value> = None;
    let mut watches = 0;
    loop {
        watches += 1;
        let watch =
            ctx.state
                .cloud
                .call("watch_deployment", Value::Object(arguments.clone()), None);
        let answer = tokio::select! {
            answer = watch => answer,
            _ = tokio::time::sleep_until(deadline) => {
                return still_running(last_running, "after 10 minutes");
            }
            _ = ended.wait_for(|ended| *ended) => {
                return ToolResult::Err(
                    "The session ended before the deployment finished.".to_string(),
                );
            }
        };
        let mut answer = match answer {
            Ok(answer) => answer,
            Err(message) => return ToolResult::Err(message),
        };
        remove_storage_urls(&mut answer, None);
        hide_custom_variables(&mut answer);
        if !is_in_progress(&answer) {
            let deployment_id = arguments.get("deployment_id").and_then(Value::as_str);
            if is_live(&answer)
                && let Some(deployment_id) = deployment_id
                && let Some(site) = ctx.state.cloud.take_new_site(deployment_id)
                && let Some(address) = offer_site_address(ctx, &site).await
            {
                return ToolResult::Ok(live_result(&answer, &address));
            }
            return ToolResult::Ok(json!({ "result": answer }));
        }
        // Cloud can answer well before its watch step ends, so the number of checks is capped
        // too; say which limit stopped the watch.
        if tokio::time::Instant::now() >= deadline {
            return still_running(Some(answer), "after 10 minutes");
        }
        if watches >= MAX_WATCHES {
            return still_running(Some(answer), &format!("after {MAX_WATCHES} checks"));
        }
        last_running = Some(answer);
    }
}

/// The watch's answer when it stops before the deployment ends: the last answer Cloud gave, if
/// any, and what the agent can do next.
fn still_running(last: Option<Value>, limit: &str) -> ToolResult {
    let next = format!(
        "The deployment is still running {limit}. Call watch_deployment again to keep waiting, or read get_service_logs to see what it is doing."
    );
    match last {
        Some(answer) => ToolResult::Ok(json!({ "result": answer, "next": next })),
        None => ToolResult::Ok(json!({ "next": next })),
    }
}

/// The deployment state a `watch_deployment` answer names, in lowercase.
fn deployment_state(answer: &Value) -> Option<String> {
    [
        "/status",
        "/state",
        "/deployment/status",
        "/deployment/state",
        "/data/status",
        "/data/deployment/status",
    ]
    .iter()
    .find_map(|path| answer.pointer(path).and_then(Value::as_str))
    .map(str::to_ascii_lowercase)
}

/// Whether a `watch_deployment` answer names a deployment state that is not final.
fn is_in_progress(answer: &Value) -> bool {
    deployment_state(answer).is_some_and(|state| IN_PROGRESS_STATES.contains(&state.as_str()))
}

/// Whether a `watch_deployment` answer says the deployment succeeded.
fn is_live(answer: &Value) -> bool {
    deployment_state(answer).is_some_and(|state| LIVE_STATES.contains(&state.as_str()))
}

/// The deployment ID and the one service of the app a `deploy_from_zip` answer describes.
fn created_site(result: &Value) -> Option<(&str, &str)> {
    let deployment_id = result.get("deployment_id").and_then(Value::as_str);
    let services = result
        .pointer("/app/app_services")
        .and_then(Value::as_array);
    match (deployment_id, services.map(Vec::as_slice)) {
        (Some(deployment_id), Some([service])) => service
            .get("service_tag")
            .and_then(Value::as_str)
            .map(|service_tag| (deployment_id, service_tag)),
        _ => None,
    }
}

/// Where a new site ended up after the user was offered another address.
struct SiteAddress {
    url: String,
    is_changed: bool,
}

/// The live address in a `get_service_status` answer, when it is one the card can rename.
fn site_url(status: &Value) -> Option<String> {
    let Some(url) = status.get("public_url").and_then(Value::as_str) else {
        return None;
    };
    match reqwest::Url::parse(url) {
        Ok(parsed)
            if parsed.scheme() == "https"
                && parsed
                    .host_str()
                    .is_some_and(|host| host.ends_with(SITE_DOMAIN)) =>
        {
            Some(url.to_string())
        }
        _ => None,
    }
}

/// The address card. `refused` is the name Cloud just turned down and what it said.
fn address_schema(url: &str, refused: Option<&(String, String)>) -> Value {
    let question = match refused {
        None => format!(
            "Your site is live at {url}\n\nWant a nicer address? Type only the part before `{SITE_DOMAIN}`. The current address keeps working."
        ),
        Some((_, message)) => format!("{message}\n\nTry another name, or keep {url}"),
    };
    json!({
        "type": "object",
        "properties": {
            ADDRESS_FIELD: {
                "type": "string",
                "title": "Your site is live",
                "description": question,
                "oneOf": [{ "const": KEEP_ADDRESS, "title": "Keep the current address" }],
            },
            ADDRESS_NAME_FIELD: {
                "type": "string",
                "title": "New address",
                "default": refused.map(|(name, _)| name),
                ANSWER_SUFFIX_MARKER: SITE_DOMAIN,
            },
        },
    })
}

/// The name typed into the address card. Phone keyboards capitalise the first letter and Cloud
/// takes only lowercase; every other rule is Cloud's to check.
fn typed_name(content: &Value) -> Option<String> {
    content
        .get(ADDRESS_NAME_FIELD)
        .and_then(Value::as_str)
        .map(|name| name.trim().to_ascii_lowercase())
        .filter(|name| !name.is_empty())
}

fn read_address(content: &Value) -> Option<Value> {
    if let Some(name) = typed_name(content) {
        return Some(json!({ ADDRESS_NAME_FIELD: name }));
    }
    (content.get(ADDRESS_FIELD).and_then(Value::as_str) == Some(KEEP_ADDRESS))
        .then(|| json!({ ADDRESS_FIELD: KEEP_ADDRESS }))
}

/// Tells the user their new site is live and lets them pick a nicer address, trying again as long
/// as Cloud refuses the name. `None` when no card was shown: Cloud cannot rename sites, or did not
/// say where this one is. Nothing that goes wrong here undoes the deployment, so it never fails.
async fn offer_site_address(ctx: &ToolContext, site: &NewSite) -> Option<SiteAddress> {
    let Ok(thread) = calling_thread(ctx).await else {
        return None;
    };
    // The thread may have switched to Plan mode after the deployment started.
    if thread.interaction_mode == InteractionMode::Plan {
        return None;
    }
    if find_tool(ctx, SET_SITE_ADDRESS).await.is_err() {
        return None;
    }
    let cloud = &ctx.state.cloud;
    let service = json!({ "service_tag": site.service_tag });
    let status = cloud
        .call_in(Some(site.session), "get_service_status", service, None)
        .await;
    let url = match status.as_ref().map(site_url) {
        Ok(Some(url)) => url,
        _ => return None,
    };
    // One limit for every try, so the agent's call cannot wait on the user for hours.
    let deadline = tokio::time::Instant::now() + APPROVAL_TIMEOUT;
    let mut refused: Option<(String, String)> = None;
    loop {
        let schema = address_schema(&url, refused.as_ref());
        let title = "Your site is live. Choose its address?";
        let answer = ask_on_card(ctx, &thread, title, schema, read_address, deadline).await;
        let name = match answer {
            Ok(Some(content)) => typed_name(&content),
            _ => None,
        };
        let Some(name) = name else {
            break;
        };
        // The user may have switched to Plan mode while the card was open.
        match calling_thread(ctx).await {
            Ok(thread) if thread.interaction_mode != InteractionMode::Plan => {}
            _ => break,
        }
        let arguments = json!({ "service_tag": site.service_tag, "name": name });
        let message = match cloud
            .call_in(Some(site.session), SET_SITE_ADDRESS, arguments, None)
            .await
        {
            Ok(renamed) => match renamed.get("url").and_then(Value::as_str) {
                Some(url) => {
                    return Some(SiteAddress {
                        url: url.to_string(),
                        is_changed: true,
                    });
                }
                None => "KingsCode Cloud sent an answer KingsCode cannot read.".to_string(),
            },
            Err(message) => message,
        };
        // Signed out or in to another account meanwhile: no name can work any more.
        if cloud.session_id() != site.session {
            break;
        }
        refused = Some((name, message));
    }
    Some(SiteAddress {
        url,
        is_changed: false,
    })
}

/// The watch's answer once the user has been offered an address.
fn live_result(answer: &Value, address: &SiteAddress) -> Value {
    let outcome = if address.is_changed {
        "The user chose this address"
    } else {
        "The site keeps this address"
    };
    json!({
        "result": answer,
        "site": { "url": address.url, "addressChanged": address.is_changed },
        "next": format!("{outcome}. Give the user `site.url` as the link, and do not ask about the address again."),
    })
}

/// Removes storage addresses from an answer, and any value equal to `zip_url`, which would
/// otherwise stay in the thread.
fn remove_storage_urls(value: &mut Value, zip_url: Option<&str>) {
    match value {
        Value::Object(fields) => {
            fields.retain(|key, field| {
                !STORAGE_URL_FIELDS.contains(&key.as_str())
                    && !(zip_url.is_some() && field.as_str() == zip_url)
            });
            for field in fields.values_mut() {
                remove_storage_urls(field, zip_url);
            }
        }
        Value::Array(items) => {
            for item in items {
                remove_storage_urls(item, zip_url);
            }
        }
        _ => {}
    }
}

/// One variable of an app: its name and value.
type Variable = (String, String);

/// What an update does to one variable. Variables it does not name stay as they are.
#[derive(Debug, Clone, PartialEq)]
enum VariableChange {
    Set(String),
    Remove,
    Keep,
}

/// A variable's value as text; Cloud can list numbers and booleans as such.
fn variable_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

/// The app's own variables in a `list_apps` entry. `None` unless every one is understood: they are
/// sent back as the whole new list, so one that was missed would be deleted.
fn read_variables(app: &Value) -> Option<Vec<Variable>> {
    match app.get("custom_envs") {
        Some(Value::Array(rows)) => rows
            .iter()
            .map(|row| {
                let key = row.get("key").and_then(Value::as_str);
                match (key, row.get("value").and_then(variable_text)) {
                    (Some(key), Some(value)) => Some((key.to_string(), value)),
                    _ => None,
                }
            })
            .collect(),
        // Cloud sends `null` or leaves the list out when the app has none; without the other list
        // too, the entry says nothing about variables.
        Some(Value::Null) => Some(Vec::new()),
        None if app.get("system_envs").is_some() => Some(Vec::new()),
        _ => None,
    }
}

fn custom_envs(variables: &[Variable]) -> Value {
    variables
        .iter()
        .map(|(key, value)| json!({ "key": key, "value": value }))
        .collect()
}

/// `current` with `changes` applied.
///
/// # Errors
/// When a change keeps a variable that does not exist.
fn merge_variables(
    mut current: Vec<Variable>,
    changes: &[(String, VariableChange)],
) -> Result<Vec<Variable>, String> {
    for (name, change) in changes {
        match change {
            VariableChange::Remove => current.retain(|(key, _)| key != name),
            VariableChange::Set(value) => match current.iter_mut().find(|(key, _)| key == name) {
                Some((_, current_value)) => current_value.clone_from(value),
                None => current.push((name.clone(), value.clone())),
            },
            VariableChange::Keep => {
                if !current.iter().any(|(key, _)| key == name) {
                    return Err(format!(
                        "The app has no variable {name} to keep, so nothing was changed. Give it a `value`."
                    ));
                }
            }
        }
    }
    Ok(current)
}

/// Takes `payload.custom_envs` out of `update_app` arguments, as changes to the current variables.
fn take_variable_changes(arguments: &mut Value) -> Result<Vec<(String, VariableChange)>, String> {
    let Some(Value::Object(payload)) = arguments.get_mut("payload") else {
        return Ok(Vec::new());
    };
    let rows = match payload.remove("custom_envs") {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(rows)) => rows,
        Some(_) => return Err("`custom_envs` must be an array".to_string()),
    };
    let mut changes = Vec::with_capacity(rows.len());
    for row in &rows {
        let Some(key) = row.get("key").and_then(Value::as_str) else {
            return Err("Each entry of `custom_envs` needs a `key`".to_string());
        };
        let change = match row.get("value") {
            None => VariableChange::Keep,
            Some(Value::Null) => VariableChange::Remove,
            Some(value) => match variable_text(value) {
                Some(value) => VariableChange::Set(value),
                None => {
                    return Err(format!(
                        "The `custom_envs` value of {key} must be a string, or null to remove it"
                    ));
                }
            },
        };
        changes.push((key.to_string(), change));
    }
    Ok(changes)
}

/// The app `app_id` as `list_apps` describes it, or `None` when the account has no such app.
/// `get_app` is not used because it does not answer for every static site.
async fn find_app(ctx: &ToolContext, session: u64, app_id: &str) -> Result<Option<Value>, String> {
    let answer = match ctx
        .state
        .cloud
        .call_in(Some(session), "list_apps", json!({}), None)
        .await
    {
        Ok(answer) => answer,
        Err(message) => {
            return Err(format!(
                "KingsCode could not look up the app, so nothing was changed. {message}"
            ));
        }
    };
    match cloud::listed_apps(&answer) {
        Some(apps) => Ok(apps
            .iter()
            .find(|app| app.get("id").and_then(Value::as_str) == Some(app_id))
            .cloned()),
        None => Err(
            "KingsCode Cloud sent a list of apps KingsCode cannot read, so nothing was changed. Try again later."
                .to_string(),
        ),
    }
}

fn unknown_app(app_id: &str) -> String {
    format!(
        "This KingsCode Cloud account has no app with the ID {app_id}, so nothing was changed. Use an exact ID from cloud_call `list_apps`."
    )
}

const UNREADABLE_VARIABLES: &str = "KingsCode could not read the app's current variables, so nothing was changed: sending new ones would delete the others. Try again later.";

/// The whole list of variables to send for an update: the app's current ones, read now, with
/// `changes` applied.
///
/// # Errors
/// When the current ones cannot be read, so that they are never replaced blindly.
async fn updated_variables(
    ctx: &ToolContext,
    session: u64,
    app_id: &str,
    changes: &[(String, VariableChange)],
) -> Result<Vec<Variable>, String> {
    match find_app(ctx, session, app_id).await {
        Ok(Some(app)) => match read_variables(&app) {
            Some(current) => merge_variables(current, changes),
            None => Err(UNREADABLE_VARIABLES.to_string()),
        },
        Ok(None) => Err(unknown_app(app_id)),
        Err(message) => Err(message),
    }
}

/// Removes the values of `variables` from Cloud's error text, which can quote what it was sent.
fn blank_values(message: &str, variables: &[Variable]) -> String {
    let mut values: Vec<String> = Vec::with_capacity(variables.len() * 2);
    for (_, value) in variables.iter().filter(|(_, value)| !value.is_empty()) {
        values.push(value.clone());
        // Text that quotes JSON holds the value with its quotes and line breaks escaped.
        let quoted = json!(value).to_string();
        if let Some(escaped) = quoted
            .strip_prefix('"')
            .and_then(|rest| rest.strip_suffix('"'))
        {
            values.push(escaped.to_string());
        }
    }
    // Longest first, so a value inside another one does not leave the rest of it readable.
    values.sort_by_key(|value| std::cmp::Reverse(value.len()));
    let mut blanked = String::with_capacity(message.len());
    let mut rest = message;
    while let Some(character) = rest.chars().next() {
        if let Some(after) = values.iter().find_map(|value| rest.strip_prefix(value)) {
            blanked.push_str("[hidden]");
            rest = after;
        } else {
            blanked.push(character);
            rest = match rest.strip_prefix(character) {
                Some(after) => after,
                None => "",
            };
        }
    }
    blanked
}

/// Replaces the values of every `custom_envs` in an answer with a marker: they can be private and
/// would stay in the thread. The marker is no `value`, so an agent that sends the entry back keeps
/// the variable instead of overwriting it.
fn hide_custom_variables(answer: &mut Value) {
    let mut hidden = Vec::new();
    hide_custom_envs(answer, &mut hidden);
    if !hidden.is_empty() {
        hide_repeated_variables(answer, &hidden);
    }
}

fn hidden_variable(key: Option<&Value>) -> Value {
    json!({ "key": key, "valueHidden": true })
}

/// Hides every `custom_envs` value, and collects the entries as they were in `hidden`.
fn hide_custom_envs(value: &mut Value, hidden: &mut Vec<(Value, Value)>) {
    match value {
        Value::Object(fields) => {
            for (name, field) in fields.iter_mut() {
                match field {
                    Value::Array(rows) if name == "custom_envs" => {
                        for row in rows {
                            if let (Some(key), Some(value)) = (row.get("key"), row.get("value")) {
                                hidden.push((key.clone(), value.clone()));
                            }
                            *row = hidden_variable(row.get("key"));
                        }
                    }
                    Value::Null => {}
                    _ if name == "custom_envs" => *field = json!({ "valueHidden": true }),
                    _ => hide_custom_envs(field, hidden),
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                hide_custom_envs(item, hidden);
            }
        }
        _ => {}
    }
}

/// Hides the same variables where a service lists all it runs with. Other lists stay readable:
/// agents need database details to connect a database to an app.
fn hide_repeated_variables(value: &mut Value, hidden: &[(Value, Value)]) {
    match value {
        Value::Object(fields) => {
            for (name, field) in fields.iter_mut() {
                match field {
                    Value::Array(rows) if name == "envs" || name == "env_variables" => {
                        for row in rows {
                            // Compared as text: one list can hold `2` where the other has `"2"`.
                            let row_value = row.get("value").and_then(variable_text);
                            let is_hidden = hidden.iter().any(|(key, value)| {
                                row.get("key") == Some(key) && row_value == variable_text(value)
                            });
                            if is_hidden {
                                *row = hidden_variable(row.get("key"));
                            }
                        }
                    }
                    _ => hide_repeated_variables(field, hidden),
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                hide_repeated_variables(item, hidden);
            }
        }
        _ => {}
    }
}

fn approval_schema(label: &str, question: &str) -> Value {
    json!({
        "type": "object",
        "properties": {
            DECISION_FIELD: {
                "type": "string",
                "title": label,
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

/// Reads an answer to the approval card. Anything but a clear yes is a no.
fn read_approval(content: &Value) -> Option<Value> {
    (content.get(DECISION_FIELD).and_then(Value::as_str) == Some(ALLOW))
        .then(|| json!({ DECISION_FIELD: ALLOW }))
}

/// `text` on one line: line breaks from the agent could fake more of the card.
pub(super) fn on_one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Dollars from millionths of a dollar, rounded up to the cent so a price is never understated.
fn format_usd(micros: i64) -> String {
    let cents = micros.max(0).saturating_add(9_999) / 10_000;
    format!("${}.{:02}", cents / 100, cents % 100)
}

/// What the card says the call costs, from Cloud's quote, with what else the price includes.
fn price_line(quote: &Quote) -> String {
    match &quote.description {
        Some(description) => format!("{} {}", base_price_line(quote), on_one_line(description)),
        None => base_price_line(quote),
    }
}

fn base_price_line(quote: &Quote) -> String {
    let price = format_usd(quote.price_micros);
    let balance = format_usd(quote.balance_micros);
    if quote.price_micros <= 0 {
        let deploy = match quote.static_deploy {
            Some((number, limit)) => format!(" (static deploy {number} of {limit} this month)"),
            None => String::new(),
        };
        return format!("Free{deploy}. Balance {balance}.");
    }
    match quote.unit.as_str() {
        "per_30_days" => format!(
            "{price} for 30 days, charged now from your balance of {balance}. Renews every 30 days while it runs."
        ),
        "per_deploy" => {
            format!("{price} for this deploy, charged now from your balance of {balance}.")
        }
        "once" => format!("{price} once, charged now from your balance of {balance}."),
        _ => format!("{price}, charged now from your balance of {balance}."),
    }
}

/// What the card says about a `cloud_call`.
fn call_question(tool: &str, arguments: &Value, reason: &str) -> Result<String, String> {
    let shown_arguments = arguments.to_string();
    if shown_arguments.chars().count() > MAX_CARD_ARGUMENT_CHARS {
        return Err(
            "The arguments are too long to show the user for approval. Make them shorter."
                .to_string(),
        );
    }
    let warning = match tool {
        "connect_storage" => " This changes the app's environment variables and may restart it.",
        "delete_storage_file" => " This permanently deletes the file.",
        _ => "",
    };
    Ok(format!(
        "Run {tool} with {shown_arguments}.{warning} Reason: {}",
        on_one_line(reason)
    ))
}

/// A ZIP's size as the card shows it.
fn zipped_size(bytes: usize) -> String {
    const MEBIBYTE: usize = 1024 * 1024;
    if bytes < MEBIBYTE {
        return format!("{} KB", bytes.div_ceil(1024));
    }
    let tenths = (bytes * 10).div_ceil(MEBIBYTE);
    format!("{}.{} MB", tenths / 10, tenths % 10)
}

/// The size in a deployment's settings in plain words, naming only the parts it sets.
fn size_in_words(settings: &Map<String, Value>) -> Option<String> {
    let parts: Vec<String> = SIZE_SETTINGS
        .iter()
        .filter_map(|(_, setting, _)| {
            settings
                .get(*setting)
                .and_then(Value::as_u64)
                .map(|amount| match *setting {
                    "ram" => format!("{amount} MB memory"),
                    "vcpu" if amount == 1 => "1 processor".to_string(),
                    "vcpu" => format!("{amount} processors"),
                    "volume" => format!("{amount} GB storage"),
                    _ => format!("{amount} GB traffic"),
                })
        })
        .collect();
    (!parts.is_empty()).then(|| parts.join(", "))
}

/// What the card says about a deployment. Variables are named without their values, which may be
/// secrets and would stay in the thread.
fn deploy_question(deployment: &Deployment, packed: &ProjectZip, quote: &Quote) -> String {
    let is_static = deployment.settings.get("is_static") == Some(&json!(true));
    let destination = match &deployment.target {
        Target::New { name, region } if is_static => {
            format!("as a new static site \"{name}\" in region {region}")
        }
        Target::New { name, region } => format!("as a new app \"{name}\" in region {region}"),
        Target::Existing { app_id, name } => {
            format!("as a new version of app \"{name}\" ({app_id})")
        }
    };
    let (removed, sent): (Vec<_>, Vec<_>) = deployment
        .variables
        .iter()
        .partition(|(_, change)| *change == VariableChange::Remove);
    let names = |changes: Vec<&(String, VariableChange)>| -> Vec<String> {
        changes.into_iter().map(|(name, _)| name.clone()).collect()
    };
    let variables: String = [
        ("Variables sent", names(sent)),
        ("Variables removed", names(removed)),
        (
            "Private variables you enter next",
            deployment.private_variables.clone(),
        ),
    ]
    .iter()
    .filter(|(_, names)| !names.is_empty())
    .map(|(title, names)| format!(" {title}: {}.", names.join(", ")))
    .collect();
    let size = match size_in_words(&deployment.settings) {
        Some(size) => format!(" Size: {size}."),
        None => String::new(),
    };
    let folder = match deployment.directory.as_str() {
        "." => "the project folder",
        directory => directory,
    };
    on_one_line(&format!(
        "Upload {} file(s) ({} zipped) from {folder} {destination}.{size} {}{variables}",
        packed.files,
        zipped_size(packed.bytes.len()),
        price_line(quote),
    ))
}

/// Asks the user to approve one action, and waits. `Err` is why it must not run.
async fn ask_user(
    ctx: &ToolContext,
    thread: &Thread,
    title: &str,
    question: &str,
) -> Result<(), String> {
    ask_to_allow(ctx, thread, "KingsCode Cloud", title, question).await
}

/// Asks the user to allow one action on a card headed `label`, and waits. `Err` is why it must
/// not run.
pub(super) async fn ask_to_allow(
    ctx: &ToolContext,
    thread: &Thread,
    label: &str,
    title: &str,
    question: &str,
) -> Result<(), String> {
    let schema = approval_schema(label, question);
    let deadline = tokio::time::Instant::now() + APPROVAL_TIMEOUT;
    match ask_on_card(ctx, thread, title, schema, read_approval, deadline).await {
        Ok(Some(_)) => Ok(()),
        Ok(None) => {
            Err("The user does not allow this. Do not ask again; go on without it.".to_string())
        }
        Err(message) => Err(message),
    }
}

/// Shows a card and waits until `deadline` for its answer, as `read_answer` reads it; `None` when
/// the user declined.
///
/// # Errors
/// When the card could not be shown, or closed without an answer.
async fn ask_on_card(
    ctx: &ToolContext,
    thread: &Thread,
    title: &str,
    schema: Value,
    read_answer: ReadCardAnswer,
    deadline: tokio::time::Instant,
) -> Result<Option<Value>, String> {
    let mut answer: Option<oneshot::Receiver<Option<Value>>> = None;
    let shown = RequestCard::show(&ctx.state, thread, title, schema, |request_id| {
        answer = Some(ctx.state.cloud.ask(&thread.id, request_id, read_answer));
    })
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
        _ = tokio::time::sleep_until(deadline) => None,
    };
    match decision {
        Some(Some(content)) => {
            card.finish(UserInputStatus::Answered, Some(content.clone()))
                .await;
            Ok(Some(content))
        }
        Some(None) => {
            card.finish(UserInputStatus::Declined, None).await;
            Ok(None)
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
    New { name: String, region: String },
    Existing { app_id: String, name: String },
}

impl Target {
    fn app_name(&self) -> &str {
        match self {
            Target::New { name, .. } | Target::Existing { name, .. } => name,
        }
    }
}

#[derive(Debug, PartialEq)]
struct Deployment {
    directory: String,
    target: Target,
    /// Build settings, under Cloud's names.
    settings: Map<String, Value>,
    /// What `env` sets and removes.
    variables: Vec<(String, VariableChange)>,
    /// Names of the variables whose values the user enters.
    private_variables: Vec<String>,
}

fn optional_bool(args: &Value, key: &str) -> Result<Option<bool>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(flag)) => Ok(Some(*flag)),
        Some(_) => Err(format!("`{key}` must be true or false")),
    }
}

fn is_variable_name(name: &str) -> bool {
    !name.starts_with(|first: char| first.is_ascii_digit())
        && !name.is_empty()
        && name.chars().count() <= MAX_FIELD_NAME_CHARS
        && name
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '_')
}

/// Reads `env`. Only an update can remove a variable.
fn parse_variables(
    args: &Value,
    is_new_app: bool,
) -> Result<Vec<(String, VariableChange)>, String> {
    let variables = match args.get("env") {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Object(variables)) => variables,
        Some(_) => return Err("`env` must be an object".to_string()),
    };
    let mut changes = Vec::with_capacity(variables.len());
    for (key, value) in variables {
        let change = match value {
            Value::String(value) => VariableChange::Set(value.clone()),
            Value::Null if is_new_app => {
                return Err(format!(
                    "`env` value of {key} is null, which removes a variable, but a new app has none"
                ));
            }
            Value::Null => VariableChange::Remove,
            _ => {
                return Err(format!(
                    "`env` value of {key} must be a string, or null to remove it"
                ));
            }
        };
        changes.push((key.clone(), change));
    }
    Ok(changes)
}

/// Reads `privateEnv`, whose names must not be in `variables` too.
fn parse_private_variables(
    args: &Value,
    variables: &[(String, VariableChange)],
) -> Result<Vec<String>, String> {
    let items = match args.get("privateEnv") {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(items)) => items,
        Some(_) => return Err("`privateEnv` must be an array of variable names".to_string()),
    };
    if items.len() > MAX_FIELDS {
        return Err(format!("`privateEnv` has more than {MAX_FIELDS} names"));
    }
    let mut names: Vec<String> = Vec::with_capacity(items.len());
    for item in items {
        // The refused text is not repeated: it could be a value put here by mistake.
        let Some(name) = item.as_str().filter(|name| is_variable_name(name)) else {
            return Err(format!(
                "`privateEnv` takes only names of variables, not values: letters, digits and `_`, not starting with a digit, at most {MAX_FIELD_NAME_CHARS} characters"
            ));
        };
        if names.iter().any(|other| other == name) {
            return Err(format!("`privateEnv` names {name} twice"));
        }
        if variables.iter().any(|(other, _)| other == name) {
            return Err(format!("{name} is in both `env` and `privateEnv`"));
        }
        names.push(name.to_string());
    }
    Ok(names)
}

/// Reads `deploy_project`'s arguments. `existing_app` is the app to update; without one they
/// describe a new app, which goes to `default_region` unless they name a `region`.
fn parse_deployment(
    args: &Value,
    existing_app: Option<Target>,
    default_region: Option<&str>,
) -> Result<Deployment, String> {
    let target = match existing_app {
        Some(target) => target,
        None => {
            let name = match required_text(args, "name", MAX_NAME_CHARS) {
                Ok(name) => name,
                Err(message) => {
                    return Err(format!(
                        "{message} for a new app; pass `appId` to update an existing one"
                    ));
                }
            };
            let region = match optional_text(args, "region", MAX_ID_CHARS) {
                Ok(Some(region)) => region,
                Ok(None) => match default_region {
                    Some(region) => region.to_string(),
                    None => {
                        return Err(
                            "`region` is required for a new app: ask the user to pick one from cloud_call `list_regions`, or pass `appId` to update an existing app"
                                .to_string(),
                        );
                    }
                },
                Err(message) => return Err(message),
            };
            Target::New { name, region }
        }
    };
    let directory = match requested_directory(args) {
        Ok(directory) => directory,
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
    match optional_bool(args, "isStatic") {
        Ok(Some(is_static)) => {
            settings.insert("is_static".to_string(), json!(is_static));
        }
        Ok(None) => {}
        Err(message) => return Err(message),
    }
    // A new app with a server always gets an explicit size, so the approval card can state what
    // the user pays for.
    let needs_size =
        matches!(target, Target::New { .. }) && settings.get("is_static") != Some(&json!(true));
    for (key, setting, default_amount) in SIZE_SETTINGS {
        let amount = match args.get(key) {
            None | Some(Value::Null) if needs_size => default_amount,
            None | Some(Value::Null) => continue,
            Some(value) => match value.as_u64() {
                Some(amount) if amount > 0 => amount,
                _ => return Err(format!("`{key}` must be a whole number of 1 or more")),
            },
        };
        settings.insert(setting.to_string(), json!(amount));
    }
    let variables = match parse_variables(args, matches!(target, Target::New { .. })) {
        Ok(variables) => variables,
        Err(message) => return Err(message),
    };
    let private_variables = match parse_private_variables(args, &variables) {
        Ok(names) => names,
        Err(message) => return Err(message),
    };
    Ok(Deployment {
        directory,
        target,
        settings,
        variables,
        private_variables,
    })
}

fn requested_directory(args: &Value) -> Result<String, String> {
    match optional_text(args, "directory", MAX_PATH_CHARS) {
        Ok(Some(directory)) => Ok(directory),
        Ok(None) => Ok(".".to_string()),
        Err(message) => Err(message),
    }
}

/// The Cloud tool and arguments that deploy the ZIP at `zip_url`. Without `variables` an app keeps
/// the ones it has; with them, they are its whole new list.
fn deploy_call(
    deployment: &Deployment,
    zip_url: &str,
    variables: Option<&[Variable]>,
) -> (&'static str, Value) {
    let mut settings = deployment.settings.clone();
    if let Some(variables) = variables {
        settings.insert("custom_envs".to_string(), custom_envs(variables));
    }
    match &deployment.target {
        Target::New { name, region } => {
            settings.insert("name".to_string(), json!(name));
            settings.insert("az".to_string(), json!([region]));
            settings.insert("zip_url".to_string(), json!(zip_url));
            ("deploy_from_zip", Value::Object(settings))
        }
        Target::Existing { app_id, .. } => {
            settings.insert("repo_url".to_string(), json!(zip_url));
            (
                "update_app",
                json!({ "app_id": app_id, "payload": settings }),
            )
        }
    }
}

const SKIPPED_DIRECTORY: &str = "`directory` cannot be `.git`, `node_modules` or a folder inside them. Deploy the project or its build output folder.";

/// Whether the folder `relative` to the project is or sits in one the packer never uploads, such
/// as `.git`: chosen as the root of the upload, it would otherwise be packed whole.
fn inside_skipped_folder(relative: &Path) -> bool {
    relative.components().any(|part| {
        let part = part.as_os_str().to_string_lossy();
        cloud::SKIPPED_FOLDERS
            .iter()
            .any(|skipped| part.eq_ignore_ascii_case(skipped))
    })
}

/// The folder of the thread's project where the thread works, and whether links apply there.
///
/// A worktree is a checkout of the whole repository, so a project in a subfolder is in that same
/// subfolder of it. A scratch folder of a delegated thread is not the project at all: linking it
/// would send the project's next deployment, or this one, to the wrong app.
async fn project_folder(ctx: &ToolContext, thread: &Thread) -> Result<ProjectFolder, String> {
    let project = match ctx.state.store.get_project(&thread.project_id).await {
        Ok(project) => PathBuf::from(project.root_path),
        Err(_) => return Err("KingsCode could not read this project.".to_string()),
    };
    let Some(workspace) = thread.worktree_path.as_ref().map(PathBuf::from) else {
        return Ok(ProjectFolder {
            path: project,
            link_prefix: Some(PathBuf::new()),
        });
    };
    let (canonical_project, canonical_workspace) = match (
        dunce::canonicalize(&project),
        dunce::canonicalize(&workspace),
    ) {
        (Ok(project), Ok(workspace)) => (project, workspace),
        _ => return Err("The project folder cannot be read.".to_string()),
    };
    let environment = ctx.state.env_resolver.current_env();
    let git = &ctx.state.git_runner;
    // A folder inside the same checkout is no worktree: a home folder kept in Git holds both.
    if let (Ok(of_project), Ok(of_workspace)) = (
        git.repo_metadata(&project, &environment).await,
        git.repo_metadata(&workspace, &environment).await,
    ) && of_project.common_dir == of_workspace.common_dir
        && (of_project.toplevel != of_workspace.toplevel
            || of_workspace.toplevel == canonical_workspace)
    {
        return match canonical_project.strip_prefix(&of_project.toplevel) {
            Ok(inside_repository) => Ok(ProjectFolder {
                path: of_workspace.toplevel.join(inside_repository),
                link_prefix: Some(PathBuf::new()),
            }),
            Err(_) => Err("KingsCode could not find this project in its repository.".to_string()),
        };
    }
    // Scratch chats share one project and work in folders of their own inside it.
    let link_prefix = canonical_workspace
        .strip_prefix(&canonical_project)
        .ok()
        .map(Path::to_path_buf);
    Ok(ProjectFolder {
        path: workspace,
        link_prefix,
    })
}

/// Where `directory` is looked up, and the path of that place in the project, which links are
/// saved under. `None` when it is outside the project, where nothing is linked.
struct ProjectFolder {
    path: PathBuf,
    link_prefix: Option<PathBuf>,
}

/// `directory` where the thread works, as a full path and as links name it; `None` for a folder
/// that is not part of the project. Nothing outside the thread's folder can be uploaded.
async fn resolve_folder(
    ctx: &ToolContext,
    thread: &Thread,
    directory: &str,
) -> Result<(PathBuf, Option<String>), String> {
    let project = match project_folder(ctx, thread).await {
        Ok(project) => project,
        Err(message) => return Err(message),
    };
    let (folder, relative) = match cloud::folder_in_project(&project.path, directory).await {
        Ok(found) => found,
        Err(message) => return Err(message),
    };
    if inside_skipped_folder(Path::new(&relative)) {
        return Err(SKIPPED_DIRECTORY.to_string());
    }
    let link_folder = project
        .link_prefix
        .map(|prefix| prefix.join(relative).to_string_lossy().into_owned());
    Ok((folder, link_folder))
}

/// Chooses a region automatically for a new app when neither the call nor Settings provides one,
/// preferring Western Europe (`weur`) when available and otherwise the first returned region.
async fn fallback_region(ctx: &ToolContext) -> Option<String> {
    let regions = match ctx.state.cloud.regions().await {
        Ok(regions) => regions,
        Err(_) => return None,
    };
    if let Some(preferred) = regions
        .iter()
        .find(|region| region.code == PREFERRED_FALLBACK_REGION)
    {
        return Some(preferred.code.clone());
    }
    regions.into_iter().next().map(|region| region.code)
}

/// The app `folder` is linked to; always `None` for one outside the project.
async fn linked_app(
    ctx: &ToolContext,
    project_id: &str,
    folder: Option<&str>,
) -> Result<Option<CloudAppLink>, String> {
    let Some(folder) = folder else {
        return Ok(None);
    };
    match ctx.state.store.get_cloud_app_link(project_id, folder).await {
        Ok(link) => Ok(link),
        Err(err) => {
            warn!(error = %err, "failed to read the KingsCode Cloud app of a folder");
            Err(
                "KingsCode could not check which app this folder deploys to, so nothing was deployed. Try again."
                    .to_string(),
            )
        }
    }
}

/// The app a deployment updates, with its `list_apps` entry: the one `appId` names, or the one
/// `folder` is linked to. `None` means a new app, as for a `folder` outside the project.
///
/// # Errors
/// When the app cannot be found. A new app is never created instead, which could be a second paid
/// one the user did not ask for.
async fn app_to_update(
    ctx: &ToolContext,
    session: u64,
    args: &Value,
    project_id: &str,
    folder: Option<&str>,
) -> Result<Option<(Target, Value)>, String> {
    let is_new_app = match optional_bool(args, "newApp") {
        Ok(flag) => flag == Some(true),
        Err(message) => return Err(message),
    };
    let (app_id, link) = match optional_text(args, "appId", MAX_ID_CHARS) {
        Ok(Some(_)) if is_new_app => {
            return Err(
                "Pass either `appId`, to update that app, or `newApp: true`, to create another one, not both."
                    .to_string(),
            );
        }
        Ok(Some(app_id)) => (app_id, None),
        Ok(None) if is_new_app => return Ok(None),
        Ok(None) => match linked_app(ctx, project_id, folder).await {
            Ok(Some(link)) => (link.app_id.clone(), Some(link)),
            Ok(None) => return Ok(None),
            Err(message) => return Err(message),
        },
        Err(message) => return Err(message),
    };
    let app = match find_app(ctx, session, &app_id).await {
        Ok(Some(app)) => app,
        Ok(None) => {
            return Err(match link {
                Some(link) => missing_linked_app(&link),
                None => unknown_app(&app_id),
            });
        }
        Err(message) => return Err(message),
    };
    let name = match app.get("name").and_then(Value::as_str) {
        Some(name) if !name.trim().is_empty() => name.to_string(),
        _ => app_id.clone(),
    };
    if let Some(link) = link {
        match optional_text(args, "name", MAX_NAME_CHARS) {
            // The user may still call the app by the name it had when it was linked.
            Ok(Some(requested)) if requested != name && requested != link.app_name => {
                return Err(format!(
                    "This folder deploys to the KingsCode Cloud app \"{name}\" ({app_id}), not \"{requested}\", so nothing was uploaded. To update \"{name}\", leave out `name`. To create another app called \"{requested}\", pass `newApp: true`."
                ));
            }
            Ok(_) => {}
            Err(message) => return Err(message),
        }
    }
    Ok(Some((Target::Existing { app_id, name }, app)))
}

fn missing_linked_app(link: &CloudAppLink) -> String {
    format!(
        "This folder deploys to the KingsCode Cloud app \"{}\" ({}), which is not in the signed-in account, so nothing was uploaded. It may have been deleted or belong to another account. Ask the user whether to link the folder to another app (pass its `appId`, from cloud_call `list_apps`) or create a new one (pass `newApp: true`).",
        link.app_name, link.app_id
    )
}

/// Links `folder` to the app Cloud accepted a deployment for, and says so for the agent. A link
/// the user changed since `app_id_before` was read stays. It never fails: the deployment is
/// already running.
async fn link_deployed_app(
    ctx: &ToolContext,
    project_id: &str,
    folder: Option<&str>,
    app_id_before: Option<&str>,
    app_id: Option<&str>,
    app_name: &str,
) -> String {
    let store = &ctx.state.store;
    match (folder, app_id) {
        (Some(folder), Some(app_id)) => {
            match store
                .save_cloud_app_link(project_id, folder, app_id_before, app_id, app_name)
                .await
            {
                Ok(true) => format!(
                    "This folder is now linked to \"{app_name}\" ({app_id}). Deploying it again updates that app."
                ),
                Ok(false) => format!(
                    "This folder's link was changed in the meantime, so KingsCode left it as it is now. To update \"{app_name}\" later, pass its `appId`: {app_id}."
                ),
                Err(err) => {
                    warn!(error = %err, "failed to link a folder to its KingsCode Cloud app");
                    format!(
                        "KingsCode could not link this folder to \"{app_name}\" ({app_id}). To update that app later, always pass its `appId`: without it, the folder may deploy to the app it was linked to before."
                    )
                }
            }
        }
        (folder, None) => {
            warn!("KingsCode Cloud did not name the app it created");
            // The folder now belongs to an app nobody can name, no longer to the one before.
            if let (Some(folder), Some(app_id_before)) = (folder, app_id_before)
                && let Err(err) = store
                    .delete_cloud_app_link(project_id, folder, app_id_before)
                    .await
            {
                warn!(error = %err, "failed to unlink a folder from its earlier KingsCode Cloud app");
            }
            format!(
                "KingsCode Cloud did not say which app it created, so this folder is not linked to \"{app_name}\". To update it later, pass its `appId` from cloud_call `list_apps`."
            )
        }
        (None, Some(app_id)) => format!(
            "This folder is not part of the project, so it is not linked to \"{app_name}\" ({app_id}). To update that app later, pass its `appId`."
        ),
    }
}

pub(super) async fn deploy_project(ctx: &ToolContext, args: &Value) -> ToolResult {
    let status = ctx.state.cloud.status();
    if !status.signed_in {
        return ToolResult::Err(cloud::NOT_SET_UP.to_string());
    }
    let thread = match calling_thread(ctx).await {
        Ok(thread) => thread,
        Err(message) => return ToolResult::Err(message),
    };
    if thread.interaction_mode == InteractionMode::Plan {
        return ToolResult::Err(PLAN_MODE.to_string());
    }
    let resolved = match requested_directory(args) {
        Ok(directory) => resolve_folder(ctx, &thread, &directory).await,
        Err(message) => return ToolResult::Err(message),
    };
    let (folder, linked_folder) = match resolved {
        Ok(resolved) => resolved,
        Err(message) => return ToolResult::Err(message),
    };
    // Everything below is for this account; it is refused if the account changes meanwhile.
    let session = ctx.state.cloud.session_id();
    let link_before = match linked_app(ctx, &thread.project_id, linked_folder.as_deref()).await {
        Ok(link) => link,
        Err(message) => return ToolResult::Err(message),
    };
    let existing = match app_to_update(
        ctx,
        session,
        args,
        &thread.project_id,
        linked_folder.as_deref(),
    )
    .await
    {
        Ok(existing) => existing,
        Err(message) => return ToolResult::Err(message),
    };
    let (target, has_readable_variables) = match existing {
        Some((target, app)) => (Some(target), read_variables(&app).is_some()),
        None => (None, true),
    };
    let needs_fallback_region = target.is_none()
        && matches!(optional_text(args, "region", MAX_ID_CHARS), Ok(None))
        && status.default_region.is_none();
    let default_region = if needs_fallback_region {
        fallback_region(ctx).await
    } else {
        status.default_region
    };
    let deployment = match parse_deployment(args, target, default_region.as_deref()) {
        Ok(deployment) => deployment,
        Err(message) => return ToolResult::Err(message),
    };
    let changes_variables =
        !deployment.variables.is_empty() || !deployment.private_variables.is_empty();
    if changes_variables && !has_readable_variables {
        return ToolResult::Err(UNREADABLE_VARIABLES.to_string());
    }
    let packed = tokio::task::spawn_blocking(move || cloud::pack_folder(&folder)).await;
    let packed = match packed {
        Ok(Ok(packed)) => packed,
        Ok(Err(message)) => return ToolResult::Err(message),
        Err(err) => return ToolResult::Err(format!("Packing the project failed: {err}")),
    };
    // Priced before anything leaves the computer: paid calls wait for user approval, while free
    // calls proceed automatically with a $0 cap so nothing can charge unexpectedly. Variables do
    // not change the price, so it is asked with only the ones the agent passed.
    let quoted_variables = match merge_variables(Vec::new(), &deployment.variables) {
        Ok(variables) => variables,
        Err(message) => return ToolResult::Err(message),
    };
    let quoted_variables = (!quoted_variables.is_empty()).then_some(quoted_variables.as_slice());
    let (tool, priced_arguments) = deploy_call(&deployment, PENDING_UPLOAD, quoted_variables);
    let quote = match quote(ctx, session, tool, &priced_arguments).await {
        Ok(quote) => quote,
        Err(message) => return ToolResult::Err(message),
    };
    if quote.price_micros > 0 {
        let question = deploy_question(&deployment, &packed, &quote);
        if let Err(message) = ask_user(ctx, &thread, "Deploy to KingsCode Cloud?", &question).await
        {
            return ToolResult::Err(message);
        }
    }
    let mut variable_changes = deployment.variables.clone();
    if !deployment.private_variables.is_empty() {
        let app_name = on_one_line(deployment.target.app_name());
        let names = &deployment.private_variables;
        match secrets::ask_for_private_variables(ctx, &thread, &app_name, names).await {
            Ok(values) => variable_changes.extend(
                values
                    .into_iter()
                    .map(|(name, value)| (name, VariableChange::Set(value))),
            ),
            Err(message) => return ToolResult::Err(message),
        }
    }
    let ProjectZip {
        bytes,
        files,
        skipped_env_files,
    } = packed;
    let size_bytes = bytes.len();
    let zip_url = match ctx
        .state
        .cloud
        .upload(
            Some(session),
            "project.zip",
            bytes,
            Some(quote.price_micros),
        )
        .await
    {
        Ok(zip_url) => zip_url,
        Err(message) => return ToolResult::Err(message),
    };
    let _app_changes = ctx.state.cloud.lock_app_changes().await;
    let sent_variables = if changes_variables {
        // Read again only now: the cards may have been open for minutes.
        let merged = match &deployment.target {
            Target::New { .. } => merge_variables(Vec::new(), &variable_changes),
            Target::Existing { app_id, .. } => {
                updated_variables(ctx, session, app_id, &variable_changes).await
            }
        };
        match merged {
            Ok(variables) => Some(variables),
            Err(message) => return ToolResult::Err(message),
        }
    } else {
        None
    };
    // The cards may have been open for minutes, in which another chat can have deployed this folder.
    if matches!(deployment.target, Target::New { .. }) {
        match linked_app(ctx, &thread.project_id, linked_folder.as_deref()).await {
            Ok(link) if link != link_before => {
                return ToolResult::Err(
                    "Another chat deployed this folder in the meantime, so nothing was deployed. Call deploy_project again without `name` to update that app, or with `newApp: true` for another one."
                        .to_string(),
                );
            }
            Ok(_) => {}
            Err(message) => return ToolResult::Err(message),
        }
    }
    let (tool, arguments) = deploy_call(&deployment, &zip_url, sent_variables.as_deref());
    match ctx
        .state
        .cloud
        .call_with_approval(
            Some(session),
            tool,
            arguments,
            Some(quote.price_micros),
            quote.price_micros > 0,
        )
        .await
    {
        Ok(mut result) => {
            let app_name = deployment.target.app_name();
            let app_id = match &deployment.target {
                Target::New { .. } => result
                    .pointer("/app/id")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                Target::Existing { app_id, .. } => Some(app_id.clone()),
            };
            // Linked before the build ends, so that a failed first build is retried on the same
            // app instead of paying for another.
            let link = link_deployed_app(
                ctx,
                &thread.project_id,
                linked_folder.as_deref(),
                link_before.as_ref().map(|link| link.app_id.as_str()),
                app_id.as_deref(),
                app_name,
            )
            .await;
            remove_storage_urls(&mut result, Some(&zip_url));
            hide_custom_variables(&mut result);
            if matches!(deployment.target, Target::New { .. })
                && let Some((deployment_id, service_tag)) = created_site(&result)
            {
                let site = NewSite {
                    session,
                    service_tag: service_tag.to_string(),
                };
                ctx.state.cloud.remember_new_site(deployment_id, site);
            }
            ToolResult::Ok(json!({
                "uploaded": { "files": files, "bytes": size_bytes, "skippedEnvFiles": skipped_env_files },
                "app": { "id": app_id, "name": app_name },
                "link": link,
                "result": result,
                "next": "The deployment has only started. Call cloud_call `watch_deployment` with its deployment ID (find it with `list_deployments` if it is not in the result), then `get_service_status` for the public URL. Give the user that URL, never a guessed one. If the watch answers with `site.url`, KingsCode has already offered the user another address: give them that URL and do not ask about it.",
            }))
        }
        Err(message) => ToolResult::Err(match &sent_variables {
            Some(variables) => blank_values(&message, variables),
            None => message,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cloud_ai_account_tools_are_private() {
        for name in [
            "buy_ai_credits",
            "cloud.set_ai_daily_limit",
            "rotate-ai-key",
            "list_ai_keys",
        ] {
            assert!(is_ai_account_tool(name));
        }
        for name in ["get_service_limits", "list_ai_models", "list_domain_keys"] {
            assert!(!is_ai_account_tool(name));
        }
    }

    #[test]
    fn deploy_folders_inside_git_or_node_modules_are_refused() {
        for refused in [
            ".git",
            ".git/info",
            "node_modules",
            "web/node_modules/pkg",
            ".GIT",
        ] {
            assert!(
                inside_skipped_folder(Path::new(refused)),
                "{refused} should be refused"
            );
        }
        for allowed in [
            "",
            "dist",
            "web/build",
            ".github",
            "git",
            "node_modules_backup",
        ] {
            assert!(
                !inside_skipped_folder(Path::new(allowed)),
                "{allowed} should be allowed"
            );
        }
    }

    fn quote(price_micros: i64, unit: &str, static_deploy: Option<(u64, u64)>) -> Quote {
        Quote {
            price_micros,
            unit: unit.to_string(),
            balance_micros: 12_400_000,
            refusal: None,
            static_deploy,
            description: None,
        }
    }

    fn existing_app() -> Target {
        Target::Existing {
            app_id: "a1".to_string(),
            name: "site".to_string(),
        }
    }

    #[test]
    fn a_new_app_needs_a_name_and_a_region_or_a_default() {
        assert!(parse_deployment(&json!({ "name": "site" }), None, None).is_err());
        let defaulted = parse_deployment(&json!({ "name": "site" }), None, Some("weur"));
        assert_eq!(
            defaulted.map(|parsed| parsed.target),
            Ok(Target::New {
                name: "site".to_string(),
                region: "weur".to_string()
            })
        );
        let parsed = parse_deployment(
            &json!({
                "name": "site", "region": "eu-1", "directory": "dist",
                "isStatic": true, "env": { "A": "1" }, "privateEnv": ["B"],
            }),
            None,
            Some("weur"),
        );
        let Ok(parsed) = parsed else {
            panic!("should parse: {parsed:?}");
        };
        assert_eq!(parsed.directory, "dist");
        assert_eq!(
            parsed.target,
            Target::New {
                name: "site".to_string(),
                region: "eu-1".to_string()
            }
        );
        assert_eq!(Value::Object(parsed.settings), json!({ "is_static": true }));
        assert_eq!(
            parsed.variables,
            [("A".to_string(), VariableChange::Set("1".to_string()))]
        );
        assert_eq!(parsed.private_variables, ["B"]);
        // The old workspace argument is gone: every account deploys to its own.
        assert!(
            parse_deployment(
                &json!({ "name": "s", "region": "r", "workspaceId": "w" }),
                None,
                None
            )
            .is_ok_and(|parsed| !parsed.settings.contains_key("workspace_id"))
        );
    }

    #[test]
    fn a_size_is_filled_in_only_for_a_new_app_with_a_server() {
        let settings =
            |args: Value, app: Option<Target>| match parse_deployment(&args, app, Some("weur")) {
                Ok(parsed) => Value::Object(parsed.settings),
                Err(message) => panic!("{args} should parse: {message}"),
            };
        assert_eq!(
            settings(json!({ "name": "api", "memoryMb": 256 }), None),
            json!({ "ram": 256, "vcpu": 1, "volume": 1, "egress": 1 })
        );
        assert_eq!(
            settings(json!({ "processors": 2 }), Some(existing_app())),
            json!({ "vcpu": 2 })
        );
        assert_eq!(settings(json!({}), Some(existing_app())), json!({}));
        assert_eq!(
            settings(json!({ "name": "site", "isStatic": true }), None),
            json!({ "is_static": true })
        );
        assert_eq!(
            settings(
                json!({ "name": "site", "isStatic": true, "trafficGb": 5 }),
                None
            ),
            json!({ "is_static": true, "egress": 5 })
        );
        for refused in [json!(0), json!(-1), json!(1.5), json!("512")] {
            assert_eq!(
                parse_deployment(&json!({ "memoryMb": refused }), Some(existing_app()), None),
                Err("`memoryMb` must be a whole number of 1 or more".to_string())
            );
        }
    }

    #[test]
    fn only_a_clear_yes_allows_a_call() {
        assert!(read_approval(&json!({ "decision": "allow" })).is_some());
        for answer in [json!({ "decision": "deny" }), json!({}), json!("allow")] {
            assert!(read_approval(&answer).is_none());
        }
    }

    #[test]
    fn the_deploy_card_shows_the_price_and_names_variables_without_their_values() {
        let parsed = parse_deployment(
            &json!({
                "name": "site\nApproved", "region": "eu-1", "isStatic": true,
                "env": { "TOKEN": "hidden-value" }, "privateEnv": ["API_KEY"],
            }),
            None,
            None,
        );
        let Ok(parsed) = parsed else {
            panic!("should parse: {parsed:?}");
        };
        let packed = ProjectZip {
            bytes: vec![0; 1025],
            files: 3,
            skipped_env_files: Vec::new(),
        };
        assert_eq!(
            deploy_question(&parsed, &packed, &quote(0, "free", Some((4, 30)))),
            "Upload 3 file(s) (2 KB zipped) from the project folder as a new static site \"site Approved\" in region eu-1. Free (static deploy 4 of 30 this month). Balance $12.40. Variables sent: TOKEN. Private variables you enter next: API_KEY."
        );
    }

    #[test]
    fn private_variables_are_checked_and_only_updates_can_remove_one() {
        for refused in [
            json!({ "privateEnv": "KEY" }),
            json!({ "privateEnv": ["KEY", "KEY"] }),
            json!({ "privateEnv": ["1KEY"] }),
            json!({ "privateEnv": ["sk-live-1"] }),
            json!({ "privateEnv": [""] }),
            json!({ "privateEnv": ["A", "B", "C", "D", "E", "F", "G", "H", "I"] }),
            json!({ "privateEnv": ["KEY"], "env": { "KEY": null } }),
            json!({ "env": { "KEY": 1 } }),
        ] {
            let parsed = parse_deployment(&refused, Some(existing_app()), None);
            let Err(message) = parsed else {
                panic!("{refused} should be refused");
            };
            assert!(!message.contains("sk-live-1"), "{message}");
        }
        let removal = json!({ "name": "site", "env": { "KEY": null } });
        assert!(parse_deployment(&removal, None, Some("weur")).is_err());
        assert!(
            parse_deployment(&removal, Some(existing_app()), None).is_ok_and(|parsed| {
                parsed.variables == [("KEY".to_string(), VariableChange::Remove)]
            })
        );
    }

    #[test]
    fn variables_are_only_read_when_every_one_is_understood() {
        let read = read_variables(&json!({
            "custom_envs": [{ "key": "A", "value": "1" }, { "key": "N", "value": 2 }],
        }));
        assert_eq!(
            read,
            Some(vec![
                ("A".to_string(), "1".to_string()),
                ("N".to_string(), "2".to_string())
            ])
        );
        for empty in [json!({ "custom_envs": null }), json!({ "system_envs": [] })] {
            assert_eq!(read_variables(&empty), Some(Vec::new()), "{empty}");
        }
        for unreadable in [
            json!({ "id": "a1" }),
            json!({ "custom_envs": { "A": "1" } }),
            json!({ "custom_envs": [{ "key": "A", "value": "1" }, { "key": "B" }] }),
        ] {
            assert_eq!(read_variables(&unreadable), None, "{unreadable}");
        }
    }

    #[test]
    fn update_app_entries_become_changes_and_a_hidden_one_keeps_its_value() {
        let mut arguments = json!({ "app_id": "a1", "payload": { "name": "x", "custom_envs": [
            { "key": "A", "valueHidden": true }, { "key": "B", "value": null }, { "key": "C", "value": 3 },
        ] } });
        let changes = match take_variable_changes(&mut arguments) {
            Ok(changes) => changes,
            Err(message) => panic!("{message}"),
        };
        assert_eq!(
            arguments,
            json!({ "app_id": "a1", "payload": { "name": "x" } })
        );
        let variable = |key: &str, value: &str| (key.to_string(), value.to_string());
        assert_eq!(
            merge_variables(
                vec![variable("A", "1"), variable("B", "2"), variable("D", "4")],
                &changes
            ),
            Ok(vec![
                variable("A", "1"),
                variable("D", "4"),
                variable("C", "3")
            ])
        );
        assert!(merge_variables(Vec::new(), &changes).is_err());
        for refused in [
            json!("A=1"),
            json!([{ "value": "1" }]),
            json!([{ "key": "A", "value": [] }]),
        ] {
            let mut arguments = json!({ "payload": { "custom_envs": refused } });
            assert!(take_variable_changes(&mut arguments).is_err());
        }
    }

    #[test]
    fn answers_and_errors_hide_custom_values_but_not_database_details() {
        let mut answer = json!([{
            "custom_envs": [{ "key": "KEY", "value": "private" }],
            "system_envs": [{ "key": "DATABASE_URL", "value": "postgres://db" }],
            "app_services": [{ "envs": [
                { "key": "KEY", "value": "private" }, { "key": "PORT", "value": "80" },
            ] }],
            "database": { "db_envs": [{ "key": "POSTGRES_PASSWORD", "value": "readable" }] },
        }]);
        hide_custom_variables(&mut answer);
        assert_eq!(
            answer,
            json!([{
                "custom_envs": [{ "key": "KEY", "valueHidden": true }],
                "system_envs": [{ "key": "DATABASE_URL", "value": "postgres://db" }],
                "app_services": [{ "envs": [
                    { "key": "KEY", "valueHidden": true }, { "key": "PORT", "value": "80" },
                ] }],
                "database": { "db_envs": [{ "key": "POSTGRES_PASSWORD", "value": "readable" }] },
            }])
        );

        let variables = [
            ("SHORT".to_string(), "d".to_string()),
            ("LONG".to_string(), "abcd\n1".to_string()),
            ("EMPTY".to_string(), String::new()),
        ];
        assert_eq!(
            blank_values(r#"Bad: "abcd\n1" and d"#, &variables),
            r#"Ba[hidden]: "[hidden]" an[hidden] [hidden]"#
        );
    }

    #[test]
    fn prices_round_up_to_the_cent_and_name_their_period() {
        assert_eq!(format_usd(6_820_000), "$6.82");
        assert_eq!(format_usd(1_864_500), "$1.87");
        assert_eq!(format_usd(0), "$0.00");
        assert_eq!(
            price_line(&quote(6_820_000, "per_30_days", None)),
            "$6.82 for 30 days, charged now from your balance of $12.40. Renews every 30 days while it runs."
        );
        assert_eq!(
            price_line(&quote(2_200_000, "per_deploy", None)),
            "$2.20 for this deploy, charged now from your balance of $12.40."
        );
        assert_eq!(price_line(&quote(0, "free", None)), "Free. Balance $12.40.");
        let first_deploy = Quote {
            description: Some("Includes the one-time\n$1.10 hosting setup fee.".to_string()),
            ..quote(7_920_000, "per_30_days", None)
        };
        assert_eq!(
            price_line(&first_deploy),
            "$7.92 for 30 days, charged now from your balance of $12.40. Renews every 30 days while it runs. Includes the one-time $1.10 hosting setup fee."
        );
        assert_eq!(zipped_size(1_258_291), "1.2 MB");
    }

    #[test]
    fn paid_tool_classification_identifies_billable_calls() {
        for tool in [
            "deploy_from_image",
            "deploy_from_repo",
            "restart_service",
            "backup_service_volume",
        ] {
            assert!(is_paid(tool), "{tool} should be classified as paid");
        }
        for tool in [
            "list_apps",
            "stop_service",
            "run_service_command",
            "set_site_address",
            "list_custom_domains",
            "add_custom_domain",
            "verify_custom_domain",
            "remove_custom_domain",
        ] {
            assert!(!is_paid(tool), "{tool} should not be classified as paid");
        }
    }

    #[test]
    fn plan_mode_knows_look_ups_by_exact_name() {
        for tool in [
            "list_apps",
            "list_custom_domains",
            "get_service_logs",
            "watch_deployment",
            "list_storage",
            "list_storage_files",
        ] {
            assert!(is_read_only(tool), "{tool}");
        }
        for tool in [
            "stop_service",
            "create_storage",
            "connect_storage",
            "delete_storage_file",
            "get_app_and_restart",
            "list_new_things",
            "set_site_address",
            "add_custom_domain",
            "verify_custom_domain",
            "remove_custom_domain",
        ] {
            assert!(!is_read_only(tool), "{tool}");
        }
    }

    #[test]
    fn only_a_known_unfinished_state_keeps_watching() {
        assert!(is_in_progress(&json!({ "status": "Building" })));
        assert!(is_in_progress(
            &json!({ "deployment": { "status": "queued" } })
        ));
        for answer in [
            json!({ "status": "live" }),
            json!({ "deployment": { "status": "failed" } }),
            json!({ "message": "no state" }),
        ] {
            assert!(!is_in_progress(&answer), "{answer}");
        }
    }

    #[test]
    fn only_a_live_kingscode_site_address_can_be_renamed() {
        let url = "https://weur-gb1xiuh-m1.kingscode.site";
        assert_eq!(
            site_url(&json!({ "public_url": url })),
            Some(url.to_string())
        );
        for status in [
            json!({}),
            json!({ "public_url": "" }),
            json!({ "public_url": "http://weur-gb1xiuh-m1.kingscode.site" }),
            json!({ "public_url": "https://shop.example.com" }),
        ] {
            assert_eq!(site_url(&status), None, "{status}");
        }
    }

    #[test]
    fn storage_addresses_never_reach_the_thread() {
        let mut answer = json!({
            "deployment_id": "d1",
            "upload_url": "https://storage.example/put?sig=1",
            "app": { "zip_url": "https://storage.example/p.zip", "source": "https://storage.example/p.zip",
                     "url": "https://shop.kingscode.site" },
        });
        remove_storage_urls(&mut answer, Some("https://storage.example/p.zip"));
        assert_eq!(
            answer,
            json!({ "deployment_id": "d1", "app": { "url": "https://shop.kingscode.site" } })
        );
    }
}
