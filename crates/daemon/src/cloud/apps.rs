//! The "Your apps" list: the account's apps, their logs and deployments, and the restarts and
//! rollbacks the user runs from it. Cloud's answers can hold environment values and storage
//! addresses, so only the fields named here are copied out of them.

use std::path::{Path, PathBuf};

use kingscode_core::CloudAppLink;
use kingscode_protocol::{
    CloudApp, CloudAppAction, CloudAppActionQuote, CloudAppDeployment, CloudAppFolder,
    CloudAppLogs, CloudAppService, CloudRunAppActionParams,
};
use reqwest::Url;
use serde_json::{Value, json};

use super::{ACCOUNT_CHANGED, Cloud, NOT_SET_UP, Quote, SESSION_ENDED, SIGNED_OUT, text};

/// How long Cloud may gather log lines before it answers.
const LOGS_WAIT_MS: u64 = 5_000;
/// The most log text sent to a client; older lines are dropped first.
const MAX_LOG_BYTES: usize = 256 * 1024;

impl Cloud {
    /// The account's apps, each with the project folders in `links` that deploy to it. Empty when
    /// signed out, also when Cloud ended the session just now.
    ///
    /// # Errors
    /// When Cloud refuses, cannot be reached or sends something else than a list.
    pub async fn apps(&self, links: &[CloudAppLink]) -> Result<Vec<CloudApp>, String> {
        let answer = match self.call("list_apps", json!({}), None).await {
            Ok(answer) => answer,
            Err(_) if !self.status().signed_in => return Ok(Vec::new()),
            Err(message) => return Err(for_the_user(message)),
        };
        match listed_apps(&answer) {
            Some(apps) => Ok(apps.iter().filter_map(|app| read_app(app, links)).collect()),
            None => Err("KingsCode Cloud sent apps KingsCode cannot read.".to_string()),
        }
    }

    /// The newest log lines of one service.
    ///
    /// # Errors
    /// When signed out, Cloud refuses or cannot be reached, or the logs cannot be read.
    pub async fn app_logs(&self, service_tag: &str) -> Result<CloudAppLogs, String> {
        let arguments = json!({ "service_tag": service_tag, "wait_ms": LOGS_WAIT_MS });
        match self.call("get_service_logs", arguments, None).await {
            Ok(answer) => match read_logs(&answer) {
                Some(logs) => Ok(CloudAppLogs {
                    text: newest_lines(&logs, MAX_LOG_BYTES).to_string(),
                }),
                None => Err("KingsCode Cloud sent logs KingsCode cannot read.".to_string()),
            },
            Err(message) => Err(for_the_user(message)),
        }
    }

    /// The first page of an app's deployments, newest first.
    ///
    /// # Errors
    /// When signed out, or Cloud refuses, cannot be reached or sends something unreadable.
    pub async fn app_deployments(&self, app_id: &str) -> Result<Vec<CloudAppDeployment>, String> {
        let arguments = json!({ "app_id": app_id });
        let answer = match self.call("list_deployments", arguments, None).await {
            Ok(answer) => answer,
            Err(message) => return Err(for_the_user(message)),
        };
        let Some(listed) = answer.get("result").and_then(Value::as_array) else {
            return Err("KingsCode Cloud sent deployments KingsCode cannot read.".to_string());
        };
        let mut deployments: Vec<CloudAppDeployment> =
            listed.iter().filter_map(read_deployment).collect();
        // RFC 3339 times in one zone sort in time order.
        deployments.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        Ok(deployments)
    }

    /// What `action` would cost under the session saved now, which the quote names.
    ///
    /// # Errors
    /// Cloud's message when it would refuse the action, or what went wrong reaching it.
    pub async fn quote_app_action(
        &self,
        action: &CloudAppAction,
    ) -> Result<CloudAppActionQuote, String> {
        let session_id = self.session_id();
        let (tool, arguments) = app_action_call(action);
        match self.quote(Some(session_id), tool, &arguments).await {
            Ok(Quote {
                refusal: Some(refusal),
                ..
            }) => Err(refusal),
            Ok(quote) => Ok(CloudAppActionQuote {
                session_id,
                price_micros: quote.price_micros,
                unit: quote.unit,
                balance_micros: quote.balance_micros,
                description: quote.description,
            }),
            Err(message) => Err(for_the_user(message)),
        }
    }

    /// Runs an action the user accepted the price of. Nothing is sent when the sign-in changed
    /// since the quote, and Cloud refuses, uncharged, to charge more than the user saw.
    ///
    /// # Errors
    /// When the sign-in changed, or Cloud refuses or cannot be reached.
    pub async fn run_app_action(&self, params: &CloudRunAppActionParams) -> Result<(), String> {
        let (tool, arguments) = app_action_call(&params.action);
        let session = Some(params.session_id);
        match self
            .call_in(session, tool, arguments, Some(params.max_charge_micros))
            .await
        {
            Ok(_) => Ok(()),
            Err(message) => Err(for_the_user(message)),
        }
    }
}

/// The apps in a `list_apps` answer; an account without apps gets its empty list in an object.
/// `None` when the answer is something else.
pub fn listed_apps(answer: &Value) -> Option<&Vec<Value>> {
    match answer.get("apps") {
        Some(apps) => apps.as_array(),
        None => answer.as_array(),
    }
}

/// `directory` inside the project folder `root`, as a full path and relative to `root`. Links are
/// saved and looked up by this path, so a symlink or another spelling finds the same one.
///
/// # Errors
/// When the folder does not exist or is outside the project.
pub async fn folder_in_project(root: &Path, directory: &str) -> Result<(PathBuf, String), String> {
    const OUTSIDE: &str = "`directory` must be a folder inside this project.";
    match (
        tokio::fs::canonicalize(root).await,
        tokio::fs::canonicalize(root.join(directory)).await,
    ) {
        (Ok(root), Ok(folder)) if folder.is_dir() => match folder.strip_prefix(&root) {
            Ok(relative) => {
                let relative = relative.to_string_lossy().into_owned();
                Ok((folder, relative))
            }
            Err(_) => Err(OUTSIDE.to_string()),
        },
        (Ok(_), Ok(_)) => Err(OUTSIDE.to_string()),
        (Err(_), _) => Err("The project folder cannot be read.".to_string()),
        (_, Err(_)) => Err(format!(
            "There is no folder `{directory}` in this project's folder, {}.",
            root.display()
        )),
    }
}

/// The Cloud tool and arguments of an action, the same when it is priced and when it runs.
fn app_action_call(action: &CloudAppAction) -> (&'static str, Value) {
    match action {
        CloudAppAction::Restart { service_tag } => {
            ("restart_service", json!({ "service_tags": [service_tag] }))
        }
        CloudAppAction::Rollback { deployment_id } => (
            "revert_deployment",
            json!({ "deployment_id": deployment_id }),
        ),
    }
}

/// Rewords the messages written for agents, who are told to ask the user.
fn for_the_user(message: String) -> String {
    match message.as_str() {
        NOT_SET_UP | SESSION_ENDED => SIGNED_OUT.to_string(),
        ACCOUNT_CHANGED => {
            "The KingsCode Cloud sign-in changed since you saw this price, so nothing was sent. Check the price again."
                .to_string()
        }
        _ => message,
    }
}

fn read_app(app: &Value, links: &[CloudAppLink]) -> Option<CloudApp> {
    let Some(app_id) = text(app, "id") else {
        return None;
    };
    let linked_folders = links
        .iter()
        .filter(|link| link.app_id == app_id)
        .map(|link| CloudAppFolder {
            project_id: link.project_id.clone(),
            directory: link.directory.clone(),
        })
        .collect();
    Some(CloudApp {
        name: match text(app, "name") {
            Some(name) => name,
            None => app_id.clone(),
        },
        app_id,
        is_static: app.get("is_static").and_then(Value::as_bool) == Some(true),
        linked_folders,
        services: match app.get("app_services").and_then(Value::as_array) {
            Some(services) => services.iter().filter_map(read_service).collect(),
            None => Vec::new(),
        },
    })
}

fn read_service(service: &Value) -> Option<CloudAppService> {
    let Some(service_tag) = text(service, "service_tag") else {
        return None;
    };
    let text_or_empty = |key: &str| match text(service, key) {
        Some(value) => value,
        None => String::new(),
    };
    Some(CloudAppService {
        name: match text(service, "service_name") {
            Some(name) => name,
            None => service_tag.clone(),
        },
        service_tag,
        service_type: text_or_empty("service_type"),
        is_running: service.get("running").and_then(Value::as_bool) == Some(true),
        region: text_or_empty("region"),
        url: service_url(service),
        period_end: text(service, "expiration_date"),
    })
}

/// The address to show: the last custom domain, since a chosen one follows the generated one, or
/// Cloud's public URL. `None` for a service without a plain HTTPS address.
fn service_url(service: &Value) -> Option<String> {
    let chosen = service
        .get("custom_domains")
        .and_then(Value::as_array)
        .and_then(|domains| domains.last())
        .and_then(Value::as_str)
        .and_then(|domain| {
            let url = format!("https://{domain}");
            // Only a bare host name, never one carrying a scheme, a path or a sign-in.
            match Url::parse(&url) {
                Ok(parsed) if parsed.host_str() == Some(domain) => Some(url),
                _ => None,
            }
        });
    if chosen.is_some() {
        return chosen;
    }
    service
        .pointer("/service_url/public")
        .and_then(Value::as_str)
        .filter(|url| match Url::parse(url) {
            Ok(parsed) => {
                parsed.scheme() == "https"
                    && parsed.username().is_empty()
                    && parsed.password().is_none()
            }
            Err(_) => false,
        })
        .map(str::to_string)
}

fn read_deployment(deployment: &Value) -> Option<CloudAppDeployment> {
    match (
        text(deployment, "id"),
        text(deployment, "status"),
        text(deployment, "started"),
    ) {
        (Some(id), Some(status), Some(started_at)) => Some(CloudAppDeployment {
            id,
            status,
            started_at,
            ended_at: text(deployment, "ended"),
            is_rollback: text(deployment, "revert_of").is_some(),
        }),
        _ => None,
    }
}

/// The text of a log answer: a string, or a list of lines or of objects holding one, on its own
/// or under `logs` or `lines`. `None` for any other shape.
fn read_logs(answer: &Value) -> Option<String> {
    let logs = match answer.get("logs").or_else(|| answer.get("lines")) {
        Some(logs) => logs,
        None => answer,
    };
    match logs {
        Value::String(logs) => Some(logs.clone()),
        Value::Array(lines) => lines
            .iter()
            .map(|line| match line {
                Value::String(line) => Some(line.as_str()),
                _ => ["message", "line", "text"]
                    .iter()
                    .find_map(|key| line.get(key).and_then(Value::as_str)),
            })
            .collect::<Option<Vec<_>>>()
            .map(|lines| lines.join("\n")),
        _ => None,
    }
}

/// The end of `logs`, at most `max_bytes` long and starting at a whole line when it was cut.
fn newest_lines(logs: &str, max_bytes: usize) -> &str {
    let mut start = logs.len().saturating_sub(max_bytes);
    if start == 0 {
        return logs;
    }
    while !logs.is_char_boundary(start) {
        start += 1;
    }
    let Some(kept) = logs.get(start..) else {
        return "";
    };
    match kept.split_once('\n') {
        Some((_, whole_lines)) if !whole_lines.is_empty() => whole_lines,
        _ => kept,
    }
}
