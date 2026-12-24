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
//! except removing a custom domain, which takes a live site off its address.
//!
//! When the first deployment of an app `deploy_project` created succeeds, the watch that sees it
//! offers the user a nicer `*.kingscode.site` address on a card before it answers.

use std::path::{Path, PathBuf};
use std::time::Duration;

use kingscode_protocol::{InteractionMode, Thread, UserInputStatus};
use serde_json::{Map, Value, json};
use tokio::sync::oneshot;

use super::request_card::RequestCard;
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
const PAID_TOOLS: [&str; 13] = [
    "backup_service_volume",
    "create_app",
    "create_service_operation",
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
            description: "Deploy the project to KingsCode Cloud, which hosts it at a public `*.kingscode.site` URL. This is KingsCode's default way to deploy: use it whenever the user asks to deploy, host, publish or put a project online without naming another provider. It packs a folder (following .gitignore; .env files are never sent, so pass needed values in `env`), quotes the price, asks the user only if there is a wallet charge (free deployments proceed automatically), uploads it and starts the deployment. Static sites are free within the account's monthly limit. Apps with a server are charged for 30 days up front from the user's KingsCode Cloud wallet. For a new app, omit `region` to use the default region unless the user asked for a specific one from cloud_call `list_regions`. To update an app deployed before, pass `appId` instead of creating another. Afterwards, call cloud_call `watch_deployment` (it waits until the deployment ends, up to 10 minutes), then `get_service_status` for the public URL, and give it to the user. When a new site goes live, KingsCode itself offers the user a nicer address during that watch and the result says which URL to give them, so do not ask about it. If the deployment fails, read `get_service_logs`, fix the cause and deploy again. If KingsCode Cloud refuses (for example, a low balance), tell the user its message and do not retry.",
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
                    "region": {
                        "type": "string",
                        "maxLength": MAX_ID_CHARS,
                        "description": "Optional region code from cloud_call `list_regions`. Omit for a new app unless the user requested a specific region.",
                    },
                    "appId": {
                        "type": "string",
                        "maxLength": MAX_ID_CHARS,
                        "description": "Existing KingsCode Cloud app to deploy a new version of.",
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
                        "additionalProperties": { "type": "string" },
                        "description": "Environment variables for the app. With `appId`, these replace the app's own variables.",
                    },
                },
                "additionalProperties": false
            }),
        },
        ToolSpec {
            name: "cloud_tools",
            description: "List what cloud_call can do on the user's KingsCode Cloud account: regions, apps, deployments, logs, databases and other services, backups, free kingscode.site addresses and custom domains. Pass `tool` to get the arguments of one of them.",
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
            description: "Run one KingsCode Cloud tool on the user's account, such as `list_regions`, `list_apps`, `watch_deployment`, `get_service_status` or `get_service_logs`. Look up its arguments with cloud_tools first, and use exact IDs from KingsCode Cloud's answers. To deploy the project's files use deploy_project. `watch_deployment` waits until the deployment ends, up to 10 minutes, in one call. To change the address of a site when the user asks, call `set_site_address` with its `service_tag` and `name`, only the part before `.kingscode.site`; it is free, and choosing again replaces the earlier chosen name. For the user's own domain or subdomain (on every plan, for any deployed static site or server app), find the service and the plan's limit with `list_custom_domains`, then call `add_custom_domain`. At the user's DNS provider, add exactly the records it returns, with any DNS proxy turned off: a CNAME to `edge.kingscode.site` and a TXT at `_kingscode-cloud.<hostname>`. If the user asks you to add them on their computer, use the computer_* tools in the browser where they are signed in; otherwise give them the records. Ask before changing or deleting existing DNS records. Then call `verify_custom_domain` to connect the domain; if the records have not propagated yet, wait before trying again. Calls that incur a wallet charge show the user the price and ask first; so does removing a custom domain; other free calls proceed automatically. If KingsCode Cloud refuses (for example, a low balance), tell the user its message and do not retry.",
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

fn has_hint(tool: &Value, hint: &str) -> bool {
    tool.get("annotations")
        .and_then(|annotations| annotations.get(hint))
        .and_then(Value::as_bool)
        == Some(true)
}

/// Free, but it takes a live site off the user's own address, so the user approves it on a card.
const REMOVE_CUSTOM_DOMAIN: &str = "remove_custom_domain";

fn is_paid(name: &str) -> bool {
    PAID_TOOLS.contains(&name)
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
        return watch_deployment(ctx, arguments).await;
    }
    let arguments = Value::Object(arguments);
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
        }
    } else if name == REMOVE_CUSTOM_DOMAIN {
        let question = match call_question(&name, &arguments, &reason) {
            Ok(question) => question,
            Err(message) => return ToolResult::Err(message),
        };
        if let Err(message) = ask_user(ctx, &thread, &title, &question).await {
            return ToolResult::Err(message);
        }
    }
    match ctx
        .state
        .cloud
        .call_in(Some(session), &name, arguments, max_charge_micros)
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
            ToolResult::Ok(json!({ "result": result }))
        }
        Err(message) => ToolResult::Err(message),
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

fn approval_schema(question: &str) -> Value {
    json!({
        "type": "object",
        "properties": {
            DECISION_FIELD: {
                "type": "string",
                "title": "KingsCode Cloud",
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
fn on_one_line(text: &str) -> String {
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
    Ok(format!(
        "Run {tool} with {shown_arguments}. Reason: {}",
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

/// What the card says about a deployment. Variables are named without their values, which may be
/// secrets and would stay in the thread.
fn deploy_question(deployment: &Deployment, packed: &ProjectZip, quote: &Quote) -> String {
    let is_static = deployment.settings.get("is_static") == Some(&json!(true));
    let destination = match &deployment.target {
        Target::New { name, region } if is_static => {
            format!("as a new static site \"{name}\" in region {region}")
        }
        Target::New { name, region } => format!("as a new app \"{name}\" in region {region}"),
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
        format!(" Variables sent: {}.", variables.join(", "))
    };
    let folder = match deployment.directory.as_str() {
        "." => "the project folder",
        directory => directory,
    };
    on_one_line(&format!(
        "Upload {} file(s) ({} zipped) from {folder} {destination}. {}{variables}",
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
    let schema = approval_schema(question);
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
    Existing { app_id: String },
}

#[derive(Debug, PartialEq)]
struct Deployment {
    directory: String,
    target: Target,
    /// Build settings and variables, under Cloud's names.
    settings: Map<String, Value>,
}

/// Reads `deploy_project`'s arguments. A new app without `region` goes to `default_region`.
fn parse_deployment(args: &Value, default_region: Option<&str>) -> Result<Deployment, String> {
    let target = match optional_text(args, "appId", MAX_ID_CHARS) {
        Ok(Some(app_id)) => Target::Existing { app_id },
        Ok(None) => {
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

/// The Cloud tool and arguments that deploy the ZIP at `zip_url`.
fn deploy_call(deployment: &Deployment, zip_url: &str) -> (&'static str, Value) {
    let mut settings = deployment.settings.clone();
    match &deployment.target {
        Target::New { name, region } => {
            settings.insert("name".to_string(), json!(name));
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
    }
}

const SKIPPED_DIRECTORY: &str = "`directory` cannot be `.git`, `node_modules` or a folder inside them. Deploy the project or its build output folder.";

/// Whether `folder`, inside `root`, is or sits in a folder the packer never uploads, such as
/// `.git`: chosen as the root of the upload, it would otherwise be packed whole.
fn inside_skipped_folder(root: &Path, folder: &Path) -> bool {
    let Ok(relative) = folder.strip_prefix(root) else {
        return false;
    };
    relative.components().any(|part| {
        let part = part.as_os_str().to_string_lossy();
        cloud::SKIPPED_FOLDERS
            .iter()
            .any(|skipped| part.eq_ignore_ascii_case(skipped))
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
        (Ok(root), Ok(folder)) if folder.starts_with(&root) && folder.is_dir() => {
            if inside_skipped_folder(&root, &folder) {
                Err(SKIPPED_DIRECTORY.to_string())
            } else {
                Ok(folder)
            }
        }
        (Ok(_), Ok(_)) => Err("`directory` must be a folder inside this project.".to_string()),
        (Err(_), _) => Err("The project folder cannot be read.".to_string()),
        (_, Err(_)) => Err(format!("There is no folder `{directory}` in this project.")),
    }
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

pub(super) async fn deploy_project(ctx: &ToolContext, args: &Value) -> ToolResult {
    let status = ctx.state.cloud.status();
    if !status.signed_in {
        return ToolResult::Err(cloud::NOT_SET_UP.to_string());
    }
    let needs_fallback_region = matches!(optional_text(args, "appId", MAX_ID_CHARS), Ok(None))
        && matches!(optional_text(args, "region", MAX_ID_CHARS), Ok(None))
        && status.default_region.is_none();
    let default_region = if needs_fallback_region {
        fallback_region(ctx).await
    } else {
        status.default_region
    };
    let deployment = match parse_deployment(args, default_region.as_deref()) {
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
    let packed = tokio::task::spawn_blocking(move || cloud::pack_folder(&folder)).await;
    let packed = match packed {
        Ok(Ok(packed)) => packed,
        Ok(Err(message)) => return ToolResult::Err(message),
        Err(err) => return ToolResult::Err(format!("Packing the project failed: {err}")),
    };
    // Priced before anything leaves the computer: paid calls wait for user approval, while free
    // calls proceed automatically with a $0 cap so nothing can charge unexpectedly.
    let session = ctx.state.cloud.session_id();
    let (tool, priced_arguments) = deploy_call(&deployment, PENDING_UPLOAD);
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
    let (tool, arguments) = deploy_call(&deployment, &zip_url);
    match ctx
        .state
        .cloud
        .call_in(Some(session), tool, arguments, Some(quote.price_micros))
        .await
    {
        Ok(mut result) => {
            remove_storage_urls(&mut result, Some(&zip_url));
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
                "result": result,
                "next": "The deployment has only started. Call cloud_call `watch_deployment` with its deployment ID (find it with `list_deployments` if it is not in the result), then `get_service_status` for the public URL. Give the user that URL, never a guessed one. If the watch answers with `site.url`, KingsCode has already offered the user another address: give them that URL and do not ask about it.",
            }))
        }
        Err(message) => ToolResult::Err(message),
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
        let root = Path::new("/work/site");
        for refused in [
            ".git",
            ".git/info",
            "node_modules",
            "web/node_modules/pkg",
            ".GIT",
        ] {
            assert!(
                inside_skipped_folder(root, &root.join(refused)),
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
                !inside_skipped_folder(root, &root.join(allowed)),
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

    #[test]
    fn a_new_app_needs_a_name_and_a_region_or_a_default() {
        assert!(parse_deployment(&json!({ "name": "site" }), None).is_err());
        let defaulted = parse_deployment(&json!({ "name": "site" }), Some("weur"));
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
                "isStatic": true, "env": { "A": "1" },
            }),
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
        assert_eq!(
            Value::Object(parsed.settings),
            json!({ "is_static": true, "custom_envs": [{ "key": "A", "value": "1" }] })
        );
        // The old workspace argument is gone: every account deploys to its own.
        assert!(
            parse_deployment(
                &json!({ "name": "s", "region": "r", "workspaceId": "w" }),
                None
            )
            .is_ok_and(|parsed| !parsed.settings.contains_key("workspace_id"))
        );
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
                "env": { "TOKEN": "hidden-value" },
            }),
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
            "Upload 3 file(s) (2 KB zipped) from the project folder as a new static site \"site Approved\" in region eu-1. Free (static deploy 4 of 30 this month). Balance $12.40. Variables sent: TOKEN."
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
            "deploy_from_repo",
            "restart_service",
            "backup_service_volume",
        ] {
            assert!(is_paid(tool), "{tool} should be classified as paid");
        }
        for tool in ["list_apps", "stop_service", "run_service_command"] {
            assert!(!is_paid(tool), "{tool} should not be classified as paid");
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
