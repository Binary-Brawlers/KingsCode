//! `request_secret`: asks the user for a credential in a card in the thread.
//!
//! The value never reaches the agent, the event log or SQLite. The user's answer arrives over
//! the `secret_request.respond` RPC straight into memory, is written to an owner-only (`0600`)
//! file under the app data dir, and the tool returns that file's path. The files
//! stay readable for 24 hours so later turns can reuse them, and are deleted
//! sooner when the thread is deleted or the daemon stops. Only the card (label,
//! reason, field names) is stored, as a user-input request marked with `x-kingscode-secret`.
//!
//! `deploy_project` asks for private variables on the same card. Those values are never written to
//! a file: they stay in memory until they are sent to KingsCode Cloud.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use kingscode_protocol::{SECRET_SCHEMA_MARKER, Thread, UserInputStatus};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use tokio::sync::oneshot;
use tracing::warn;

use super::request_card::RequestCard;
use super::{ToolContext, ToolResult, ToolSpec, optional_text, required_text};

const MAX_LABEL_CHARS: usize = 100;
const MAX_REASON_CHARS: usize = 1_000;
const MAX_URL_CHARS: usize = 2_048;
const MAX_PLACEHOLDER_CHARS: usize = 200;
/// Most values one card asks for.
pub(super) const MAX_FIELDS: usize = 8;
pub(super) const MAX_FIELD_NAME_CHARS: usize = 64;
/// Longest value one card input accepts.
const MAX_SECRET_CHARS: usize = 16_384;

/// How long a card waits for an answer before it ends.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// How long a saved secret's file stays (the card tells the user 24 hours).
const FILE_TTL: Duration = Duration::from_secs(24 * 60 * 60);

const DECLINED_NOTE: &str = "The user declined. Don't ask for it in chat or another way; say what's blocked and go on without it.";
const ENDED_NOTE: &str =
    "The card closed with the run. Ask again only if the secret is still needed.";
const TIMED_OUT_NOTE: &str =
    "No answer in time. Don't ask in chat; ask again only if it is still needed.";
const SAVED_NOTE: &str = "The value is in the file(s) above and nowhere else. Read it only inside a command (for example `$(cat <path>)`); never print it or put it in chat. The file is deleted after 24 hours, when the thread is deleted, or when KingsCode quits.";
/// Follows the notes above when a deployment stops because its private variables were not entered.
const NOT_DEPLOYED_NOTE: &str = "Nothing was uploaded or deployed. Never ask for the values in chat: deploy_project asks for `privateEnv` on its own card.";

/// How a card's values are used, which clients word their privacy note by.
const FILE_DELIVERY: &str = "file";
const CLOUD_DELIVERY: &str = "cloud";

/// What the user did with a card.
pub enum SecretAnswer {
    /// One value per input key: the field name, or `""` for a card without fields.
    Save(HashMap<String, String>),
    Decline,
}

/// Why an answer was refused (the card stays open unless the request is gone).
#[derive(Debug, PartialEq, Eq)]
pub enum AnswerError {
    NotFound,
    /// The agent that asked has gone away.
    AgentStopped,
    Invalid(String),
}

struct PendingSecret {
    thread_id: String,
    /// The input keys the answer must supply exactly.
    input_keys: Vec<String>,
    reply: oneshot::Sender<SecretAnswer>,
}

/// Open secret cards and the private files of saved ones.
pub struct SecretRequests {
    root: PathBuf,
    pending: Mutex<HashMap<String, PendingSecret>>,
    files: Mutex<HashMap<String, Vec<PathBuf>>>,
}

impl SecretRequests {
    /// `root` holds the secret files; whatever a previous run left there is deleted now.
    pub fn new(root: PathBuf) -> Self {
        if let Err(err) = std::fs::remove_dir_all(&root)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            warn!(error = %err, "failed to clear leftover secret files");
        }
        Self {
            root,
            pending: Mutex::new(HashMap::new()),
            files: Mutex::new(HashMap::new()),
        }
    }

    fn register(&self, request_id: &str, pending: PendingSecret) {
        self.pending.lock().insert(request_id.to_string(), pending);
    }

    /// Whether `thread_id` has the card `request_id` open here (KingsCode's own tool asked).
    pub fn is_pending(&self, thread_id: &str, request_id: &str) -> bool {
        self.pending
            .lock()
            .get(request_id)
            .is_some_and(|entry| entry.thread_id == thread_id)
    }

    /// Forgets a card that closed without an answer.
    pub(super) fn forget(&self, request_id: &str) {
        self.pending.lock().remove(request_id);
    }

    /// Hands the user's answer to the waiting tool call.
    ///
    /// # Errors
    /// [`AnswerError`] when the request is unknown (or someone else's), the agent stopped, or
    /// the values do not match the card's inputs.
    pub fn answer(
        &self,
        thread_id: &str,
        request_id: &str,
        answer: SecretAnswer,
    ) -> Result<(), AnswerError> {
        let mut pending = self.pending.lock();
        match pending.get(request_id) {
            Some(entry) if entry.thread_id == thread_id => {
                if let SecretAnswer::Save(values) = &answer
                    && let Err(err) = validate_values(&entry.input_keys, values)
                {
                    return Err(err);
                }
            }
            _ => return Err(AnswerError::NotFound),
        }
        let Some(entry) = pending.remove(request_id) else {
            return Err(AnswerError::NotFound);
        };
        match entry.reply.send(answer) {
            Ok(()) => Ok(()),
            Err(_) => Err(AnswerError::AgentStopped),
        }
    }

    /// Ends every open card of `thread_id` (their tool calls report "cancelled"). Called when its
    /// turn ends or is interrupted; saved files stay for later turns.
    pub fn end_thread(&self, thread_id: &str) {
        self.pending
            .lock()
            .retain(|_, entry| entry.thread_id != thread_id);
    }

    /// Deletes the secret files saved for `thread_id`. Called when the thread is deleted.
    pub fn delete_thread_files(&self, thread_id: &str) {
        let dirs = self.files.lock().remove(thread_id);
        for dir in dirs.into_iter().flatten() {
            remove_dir(&dir);
        }
    }

    /// Deletes every secret file (daemon shutdown).
    pub fn purge_files(&self) {
        self.files.lock().clear();
        remove_dir(&self.root);
    }

    fn remember_dir(&self, thread_id: &str, dir: PathBuf) {
        self.files
            .lock()
            .entry(thread_id.to_string())
            .or_default()
            .push(dir);
    }
}

fn remove_dir(dir: &Path) {
    if let Err(err) = std::fs::remove_dir_all(dir)
        && err.kind() != std::io::ErrorKind::NotFound
    {
        warn!(error = %err, "failed to delete secret files");
    }
}

fn validate_values(
    input_keys: &[String],
    values: &HashMap<String, String>,
) -> Result<(), AnswerError> {
    if values.len() != input_keys.len() || input_keys.iter().any(|key| !values.contains_key(key)) {
        return Err(AnswerError::Invalid(
            "The answer does not match the requested inputs".to_string(),
        ));
    }
    for value in values.values() {
        if value.trim().is_empty() {
            return Err(AnswerError::Invalid("A value is empty".to_string()));
        }
        if value.chars().count() > MAX_SECRET_CHARS {
            return Err(AnswerError::Invalid("A value is too long".to_string()));
        }
    }
    Ok(())
}

pub(super) fn specs() -> Vec<ToolSpec> {
    vec![ToolSpec {
        name: "request_secret",
        description: "Ask the user for a secret (API key, token, password) in a private card in the thread, instead of asking in chat. The value is saved to an owner-only file and this tool returns the file path; read it inside a command and never print it. Waits for the user's answer.",
        input_schema: json!({
            "type": "object",
            "properties": {
                "label": {
                    "type": "string",
                    "description": "Name of the secret, shown on the card (for example \"GitHub token\").",
                    "maxLength": MAX_LABEL_CHARS,
                },
                "reason": {
                    "type": "string",
                    "description": "Why you need it, shown to the user.",
                    "maxLength": MAX_REASON_CHARS,
                },
                "url": {
                    "type": "string",
                    "description": "Optional http(s) page where the user can create or find the secret.",
                    "maxLength": MAX_URL_CHARS,
                },
                "placeholder": {
                    "type": "string",
                    "description": "Optional hint shown in the empty input.",
                    "maxLength": MAX_PLACEHOLDER_CHARS,
                },
                "delivery": {
                    "type": "string",
                    "enum": ["file"],
                    "description": "How the value reaches you. Only \"file\" exists: an owner-only file whose path is returned.",
                },
                "fields": {
                    "type": "array",
                    "maxItems": MAX_FIELDS,
                    "description": "Ask for several values at once (for example a username and a password). Each is saved to its own file. Omit for a single secret.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "name": {
                                "type": "string",
                                "description": "Letters, digits, `_` or `-`; names the value's file.",
                                "maxLength": MAX_FIELD_NAME_CHARS,
                            },
                            "label": { "type": "string", "maxLength": MAX_LABEL_CHARS },
                            "placeholder": { "type": "string", "maxLength": MAX_PLACEHOLDER_CHARS },
                            "secret": {
                                "type": "boolean",
                                "description": "false shows what the user types (for example an email). Defaults to true.",
                            },
                        },
                        "required": ["name", "label"],
                    },
                },
            },
            "required": ["label", "reason"],
        }),
    }]
}

struct Field {
    name: String,
    label: String,
    placeholder: Option<String>,
    secret: bool,
}

struct SecretRequestSpec {
    label: String,
    reason: String,
    url: Option<String>,
    placeholder: Option<String>,
    delivery: &'static str,
    fields: Option<Vec<Field>>,
}

impl SecretRequestSpec {
    /// The keys an answer must supply: field names, or `""` for a single secret.
    fn input_keys(&self) -> Vec<String> {
        match &self.fields {
            Some(fields) => fields.iter().map(|field| field.name.clone()).collect(),
            None => vec![String::new()],
        }
    }

    /// The card, as stored in the request schema and read by the adapter.
    fn card_json(&self) -> Value {
        let mut card = Map::new();
        card.insert("label".to_string(), json!(self.label));
        card.insert("reason".to_string(), json!(self.reason));
        card.insert("delivery".to_string(), json!(self.delivery));
        if let Some(url) = &self.url {
            card.insert("url".to_string(), json!(url));
        }
        if let Some(placeholder) = &self.placeholder {
            card.insert("placeholder".to_string(), json!(placeholder));
        }
        if let Some(fields) = &self.fields {
            let fields: Vec<Value> = fields
                .iter()
                .map(|field| {
                    let mut entry = Map::new();
                    entry.insert("name".to_string(), json!(field.name));
                    entry.insert("label".to_string(), json!(field.label));
                    if let Some(placeholder) = &field.placeholder {
                        entry.insert("placeholder".to_string(), json!(placeholder));
                    }
                    entry.insert("secret".to_string(), json!(field.secret));
                    Value::Object(entry)
                })
                .collect();
            card.insert("fields".to_string(), Value::Array(fields));
        }
        Value::Object(card)
    }
}

fn is_http_url(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    (lower.starts_with("https://") || lower.starts_with("http://"))
        && !text.chars().any(|ch| ch.is_whitespace() || ch.is_control())
}

fn is_valid_field_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

fn parse_fields(args: &Value) -> Result<Option<Vec<Field>>, String> {
    let raw = match args.get("fields") {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Array(items)) => items,
        Some(_) => return Err("`fields` must be an array".to_string()),
    };
    if raw.is_empty() {
        return Ok(None);
    }
    if raw.len() > MAX_FIELDS {
        return Err(format!("`fields` has more than {MAX_FIELDS} entries"));
    }
    let mut fields: Vec<Field> = Vec::with_capacity(raw.len());
    for item in raw {
        let name = match required_text(item, "name", MAX_FIELD_NAME_CHARS) {
            Ok(name) => name,
            Err(message) => return Err(format!("field {message}")),
        };
        if !is_valid_field_name(&name) {
            return Err(format!(
                "field name `{name}` may only use letters, digits, `_` and `-`"
            ));
        }
        if fields.iter().any(|field| field.name == name) {
            return Err(format!("field name `{name}` is used twice"));
        }
        let label = match required_text(item, "label", MAX_LABEL_CHARS) {
            Ok(label) => label,
            Err(message) => return Err(format!("field {message}")),
        };
        let placeholder = match optional_text(item, "placeholder", MAX_PLACEHOLDER_CHARS) {
            Ok(placeholder) => placeholder,
            Err(message) => return Err(format!("field {message}")),
        };
        let secret = match item.get("secret") {
            None | Some(Value::Null) => true,
            Some(Value::Bool(flag)) => *flag,
            Some(_) => return Err("field `secret` must be a boolean".to_string()),
        };
        fields.push(Field {
            name,
            label,
            placeholder,
            secret,
        });
    }
    Ok(Some(fields))
}

fn parse_request(args: &Value) -> Result<SecretRequestSpec, String> {
    let label = match required_text(args, "label", MAX_LABEL_CHARS) {
        Ok(label) => label,
        Err(message) => return Err(message),
    };
    let reason = match required_text(args, "reason", MAX_REASON_CHARS) {
        Ok(reason) => reason,
        Err(message) => return Err(message),
    };
    let url = match optional_text(args, "url", MAX_URL_CHARS) {
        Ok(Some(url)) if is_http_url(&url) => Some(url),
        Ok(Some(_)) => return Err("`url` must be an http(s) link".to_string()),
        Ok(None) => None,
        Err(message) => return Err(message),
    };
    let placeholder = match optional_text(args, "placeholder", MAX_PLACEHOLDER_CHARS) {
        Ok(placeholder) => placeholder,
        Err(message) => return Err(message),
    };
    match args.get("delivery") {
        None | Some(Value::Null) => {}
        Some(Value::String(delivery)) if delivery == FILE_DELIVERY => {}
        Some(_) => return Err("`delivery` must be \"file\"".to_string()),
    }
    let fields = match parse_fields(args) {
        Ok(fields) => fields,
        Err(message) => return Err(message),
    };
    Ok(SecretRequestSpec {
        label,
        reason,
        url,
        placeholder,
        delivery: FILE_DELIVERY,
        fields,
    })
}

enum Outcome {
    Answer(SecretAnswer),
    /// The turn ended, the user interrupted, or the session was revoked.
    Ended,
    TimedOut,
}

async fn wait_for_outcome(
    reply: oneshot::Receiver<SecretAnswer>,
    mut ended: tokio::sync::watch::Receiver<bool>,
) -> Outcome {
    tokio::select! {
        answer = reply => match answer {
            Ok(answer) => Outcome::Answer(answer),
            Err(_) => Outcome::Ended,
        },
        _ = ended.wait_for(|ended| *ended) => Outcome::Ended,
        _ = tokio::time::sleep(REQUEST_TIMEOUT) => Outcome::TimedOut,
    }
}

/// Shows the card `spec` describes in `thread` and waits until the user answers it, the turn ends
/// or it times out. The caller finishes the card.
///
/// # Errors
/// When the card could not be shown.
async fn ask_on_card(
    ctx: &ToolContext,
    thread: &Thread,
    spec: &SecretRequestSpec,
) -> Result<(RequestCard, Outcome), String> {
    let schema = json!({
        "type": "object",
        "properties": {},
        SECRET_SCHEMA_MARKER: spec.card_json(),
    });
    let (reply_tx, reply_rx) = oneshot::channel();
    let shown = RequestCard::show(&ctx.state, thread, &spec.label, schema, |request_id| {
        ctx.state.mcp.secrets.register(
            request_id,
            PendingSecret {
                thread_id: thread.id.clone(),
                input_keys: spec.input_keys(),
                reply: reply_tx,
            },
        );
    })
    .await;
    match shown {
        Ok(card) => Ok((card, wait_for_outcome(reply_rx, ctx.ended.clone()).await)),
        Err(message) => Err(message),
    }
}

/// The card that asks for the values of the variables `names` of a KingsCode Cloud app.
fn private_variables_request(app_name: &str, names: &[String]) -> SecretRequestSpec {
    SecretRequestSpec {
        label: format!("Private variables for {app_name}"),
        reason: format!(
            "KingsCode sends what you enter straight to KingsCode Cloud for the app \"{app_name}\". It is not saved to a file or shown to the agent."
        ),
        url: None,
        placeholder: None,
        delivery: CLOUD_DELIVERY,
        fields: Some(
            names
                .iter()
                .map(|name| Field {
                    name: name.clone(),
                    label: name.clone(),
                    placeholder: None,
                    secret: true,
                })
                .collect(),
        ),
    }
}

/// Asks the user for the values of the variables `names` of a KingsCode Cloud app, and returns
/// them by name. They are kept only in memory, and must not reach the agent, a log or a file.
///
/// # Errors
/// When the user declined, the turn ended, the card timed out or could not be shown, in words for
/// the agent.
pub(super) async fn ask_for_private_variables(
    ctx: &ToolContext,
    thread: &Thread,
    app_name: &str,
    names: &[String],
) -> Result<HashMap<String, String>, String> {
    let spec = private_variables_request(app_name, names);
    let (card, outcome) = match ask_on_card(ctx, thread, &spec).await {
        Ok(asked) => asked,
        Err(message) => return Err(message),
    };
    let (status, answer) = match outcome {
        Outcome::Answer(SecretAnswer::Save(values)) => (UserInputStatus::Answered, Ok(values)),
        Outcome::Answer(SecretAnswer::Decline) => (UserInputStatus::Declined, Err(DECLINED_NOTE)),
        Outcome::Ended => (UserInputStatus::Cancelled, Err(ENDED_NOTE)),
        Outcome::TimedOut => (UserInputStatus::Cancelled, Err(TIMED_OUT_NOTE)),
    };
    card.finish(status, None).await;
    answer.map_err(|note| format!("{note} {NOT_DEPLOYED_NOTE}"))
}

/// Writes one owner-only file per value under `<root>/<request id>/` and returns
/// `(input key, path)` pairs. A single secret's file is named `value`.
fn write_secret_files(
    root: &Path,
    request_id: &str,
    values: &HashMap<String, String>,
) -> std::io::Result<(PathBuf, Vec<(String, PathBuf)>)> {
    let dir = root.join(request_id);
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    if let Err(err) = builder.create(&dir) {
        return Err(err);
    }
    let mut written = Vec::with_capacity(values.len());
    for (key, value) in values {
        let file_name = if key.is_empty() { "value" } else { key };
        let path = dir.join(file_name);
        if let Err(err) = kingscode_agents::mcp_access::write_private_file(&path, value) {
            remove_dir(&dir);
            return Err(err);
        }
        written.push((key.clone(), path));
    }
    Ok((dir, written))
}

fn saved_result(files: &[(String, PathBuf)]) -> Value {
    let paths: Map<String, Value> = files
        .iter()
        .map(|(key, path)| (key.clone(), json!(path.to_string_lossy())))
        .collect();
    match files {
        [(key, path)] if key.is_empty() => json!({
            "status": "saved",
            "delivery": "file",
            "path": path.to_string_lossy(),
            "note": SAVED_NOTE,
        }),
        _ => json!({
            "status": "saved",
            "delivery": "file",
            "files": paths,
            "note": SAVED_NOTE,
        }),
    }
}

pub(super) async fn request_secret(ctx: &ToolContext, args: &Value) -> ToolResult {
    let spec = match parse_request(args) {
        Ok(spec) => spec,
        Err(message) => return ToolResult::Err(message),
    };
    let state = &ctx.state;
    let thread_id = ctx.session.thread_id.as_str();
    let thread = match state.store.get_thread(thread_id).await {
        Ok(thread) => thread,
        Err(_) => return ToolResult::Err("This thread no longer exists".to_string()),
    };
    let (card, outcome) = match ask_on_card(ctx, &thread, &spec).await {
        Ok(asked) => asked,
        Err(message) => return ToolResult::Err(message),
    };

    match outcome {
        Outcome::Answer(SecretAnswer::Save(values)) => {
            match write_secret_files(&state.mcp.secrets.root, card.request_id(), &values) {
                Ok((dir, files)) => {
                    state.mcp.secrets.remember_dir(thread_id, dir.clone());
                    tokio::spawn(async move {
                        tokio::time::sleep(FILE_TTL).await;
                        remove_dir(&dir);
                    });
                    card.finish(UserInputStatus::Answered, None).await;
                    ToolResult::Ok(saved_result(&files))
                }
                Err(err) => {
                    warn!(error = %err, "failed to store secret file");
                    card.finish(UserInputStatus::Cancelled, None).await;
                    ToolResult::Err("KingsCode could not store the secret".to_string())
                }
            }
        }
        Outcome::Answer(SecretAnswer::Decline) => {
            card.finish(UserInputStatus::Declined, None).await;
            ToolResult::Ok(json!({ "status": "declined", "note": DECLINED_NOTE }))
        }
        Outcome::Ended => {
            card.finish(UserInputStatus::Cancelled, None).await;
            ToolResult::Ok(json!({ "status": "cancelled", "note": ENDED_NOTE }))
        }
        Outcome::TimedOut => {
            card.finish(UserInputStatus::Cancelled, None).await;
            ToolResult::Ok(json!({ "status": "timed_out", "note": TIMED_OUT_NOTE }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pending(thread: &str, keys: &[&str]) -> (PendingSecret, oneshot::Receiver<SecretAnswer>) {
        let (tx, rx) = oneshot::channel();
        (
            PendingSecret {
                thread_id: thread.to_string(),
                input_keys: keys.iter().map(|key| (*key).to_string()).collect(),
                reply: tx,
            },
            rx,
        )
    }

    fn values(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect()
    }

    #[test]
    fn parse_request_validates_and_limits_inputs() {
        let ok = parse_request(
            &json!({ "label": "Token", "reason": "deploy", "url": "https://x.dev/t" }),
        );
        assert!(ok.is_ok());
        for bad in [
            json!({ "reason": "r" }),
            json!({ "label": "l" }),
            json!({ "label": "l", "reason": "r", "url": "javascript:alert(1)" }),
            json!({ "label": "l", "reason": "r", "url": "https://a b" }),
            json!({ "label": "l", "reason": "r", "delivery": "chat" }),
            json!({ "label": "l".repeat(101), "reason": "r" }),
            json!({ "label": 5, "reason": "r" }),
            json!({ "label": "l", "reason": "r", "fields": [{ "name": "../x", "label": "x" }] }),
            json!({ "label": "l", "reason": "r", "fields": [
                { "name": "a", "label": "A" }, { "name": "a", "label": "B" }] }),
            json!({ "label": "l", "reason": "r", "fields": "nope" }),
        ] {
            assert!(parse_request(&bad).is_err(), "should reject {bad}");
        }
        let many: Vec<Value> = (0..9)
            .map(|index| json!({ "name": format!("f{index}"), "label": "F" }))
            .collect();
        assert!(parse_request(&json!({ "label": "l", "reason": "r", "fields": many })).is_err());
    }

    #[test]
    fn card_json_marks_fields_and_omits_values() {
        let Ok(spec) = parse_request(&json!({
            "label": "Login", "reason": "to sign in",
            "fields": [{ "name": "user", "label": "User", "secret": false },
                       { "name": "pass", "label": "Password" }],
        })) else {
            panic!("parse failed");
        };
        let card = spec.card_json();
        assert_eq!(card.pointer("/fields/0/secret"), Some(&json!(false)));
        assert_eq!(card.pointer("/fields/1/secret"), Some(&json!(true)));
        assert_eq!(card.get("delivery"), Some(&json!("file")));
    }

    #[test]
    fn the_private_variables_card_names_the_app_and_promises_no_file() {
        let names = ["API_KEY".to_string()];
        let card = private_variables_request("shop", &names).card_json();
        assert_eq!(card.get("delivery"), Some(&json!("cloud")));
        assert_eq!(
            card.get("fields"),
            Some(&json!([{ "name": "API_KEY", "label": "API_KEY", "secret": true }]))
        );
        assert!(
            card.get("reason")
                .and_then(Value::as_str)
                .is_some_and(|reason| reason.contains("KingsCode Cloud for the app \"shop\""))
        );
    }

    #[test]
    fn answers_are_validated_scoped_and_single_use() {
        let temp = match tempfile::tempdir() {
            Ok(dir) => dir,
            Err(err) => panic!("tempdir: {err}"),
        };
        let requests = SecretRequests::new(temp.path().join("secrets"));
        let (entry, mut rx) = pending("t1", &["user", "pass"]);
        requests.register("r1", entry);

        // Someone else's thread, wrong keys and empty values leave the card open.
        assert_eq!(
            requests.answer("t2", "r1", SecretAnswer::Decline),
            Err(AnswerError::NotFound)
        );
        assert!(matches!(
            requests.answer("t1", "r1", SecretAnswer::Save(values(&[("user", "a")]))),
            Err(AnswerError::Invalid(_))
        ));
        assert!(matches!(
            requests.answer(
                "t1",
                "r1",
                SecretAnswer::Save(values(&[("user", "a"), ("pass", "  ")]))
            ),
            Err(AnswerError::Invalid(_))
        ));
        assert!(rx.try_recv().is_err());

        assert_eq!(
            requests.answer(
                "t1",
                "r1",
                SecretAnswer::Save(values(&[("user", "a"), ("pass", "b")]))
            ),
            Ok(())
        );
        assert!(matches!(rx.try_recv(), Ok(SecretAnswer::Save(_))));
        assert_eq!(
            requests.answer("t1", "r1", SecretAnswer::Decline),
            Err(AnswerError::NotFound),
            "an answer is single-use"
        );
    }

    #[test]
    fn ending_a_thread_cancels_cards_and_deletes_files() {
        let temp = match tempfile::tempdir() {
            Ok(dir) => dir,
            Err(err) => panic!("tempdir: {err}"),
        };
        let root = temp.path().join("secrets");
        let requests = SecretRequests::new(root.clone());
        let (entry, mut rx) = pending("t1", &[""]);
        requests.register("r1", entry);

        let (dir, files) = match write_secret_files(&root, "r1", &values(&[("", "hunter2")])) {
            Ok(result) => result,
            Err(err) => panic!("write: {err}"),
        };
        requests.remember_dir("t1", dir.clone());
        let Some((_, path)) = files.first() else {
            panic!("expected a file");
        };
        assert_eq!(
            path.file_name().and_then(|name| name.to_str()),
            Some("value")
        );
        assert_eq!(
            std::fs::read_to_string(path).ok().as_deref(),
            Some("hunter2")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let file_mode = match std::fs::metadata(path) {
                Ok(meta) => meta.permissions().mode() & 0o777,
                Err(err) => panic!("metadata: {err}"),
            };
            let dir_mode = match std::fs::metadata(&dir) {
                Ok(meta) => meta.permissions().mode() & 0o777,
                Err(err) => panic!("metadata: {err}"),
            };
            assert_eq!(file_mode, 0o600);
            assert_eq!(dir_mode, 0o700);
        }

        requests.end_thread("t1");
        assert!(matches!(
            rx.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        assert!(dir.exists(), "saved files outlive the turn");

        requests.delete_thread_files("t1");
        assert!(!dir.exists(), "secret files go with the thread");
    }

    #[test]
    fn leftover_files_are_cleared_at_start() {
        let temp = match tempfile::tempdir() {
            Ok(dir) => dir,
            Err(err) => panic!("tempdir: {err}"),
        };
        let root = temp.path().join("secrets");
        if let Err(err) = std::fs::create_dir_all(root.join("old")) {
            panic!("create: {err}");
        }
        let _requests = SecretRequests::new(root.clone());
        assert!(!root.exists());
    }
}
