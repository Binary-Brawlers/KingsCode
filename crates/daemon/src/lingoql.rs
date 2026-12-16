//! LingoQL, KingsCode's default place to deploy projects: the saved API key, calls to LingoQL's
//! MCP server, and packing a project folder into the ZIP it deploys.
//!
//! Agents never see the key. It lives in an owner-only file in the data dir, outside the settings
//! that paired devices can read, and only this module sends it, to one fixed endpoint. Agents go
//! through the tools in `mcp/tools/lingoql.rs`.

use std::collections::HashMap;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use kingscode_protocol::LingoqlStatus;
use parking_lot::Mutex;
use reqwest::{StatusCode, Url, header::CONTENT_TYPE};
use serde_json::{Value, json};
use tokio::sync::oneshot;
use tracing::warn;

/// LingoQL's MCP server. See its "LingoQL MCP Server" documentation.
pub const DEFAULT_ENDPOINT: &str = "https://api.lingoql.com/mcp";
const KEY_FILE: &str = "lingoql-api-key";
const MAX_KEY_CHARS: usize = 512;
const MCP_PROTOCOL_VERSION: &str = "2025-06-18";

const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
/// `watch_deployment` holds its answer until the deployment ends, at most this long.
pub const MAX_WATCH: Duration = Duration::from_secs(10 * 60);
const CALL_TIMEOUT: Duration = Duration::from_secs(11 * 60);
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);

/// LingoQL's limit on a project ZIP, applied here to the files before they are compressed.
const MAX_PROJECT_BYTES: u64 = 300 * 1024 * 1024;
const ZIP_MIME_TYPE: &str = "application/zip";

/// What agents read when no key is saved.
pub const NOT_CONNECTED: &str = "LingoQL is not connected yet. Ask the user to open KingsCode Settings → Deployments and connect it with a LingoQL API key (LingoQL dashboard → Account settings → Security → API key), then try again. Never ask for the key in chat.";

/// Folders that are never part of a deployment, ignored by Git or not.
const SKIPPED_FOLDERS: [&str; 2] = [".git", "node_modules"];
/// Environment files that hold sample values rather than secrets.
const SAMPLE_ENV_SUFFIXES: [&str; 3] = [".example", ".sample", ".template"];

struct PendingApproval {
    thread_id: String,
    reply: oneshot::Sender<bool>,
}

/// The connection to the user's LingoQL account, and the approval cards open for it.
pub struct Lingoql {
    key_path: PathBuf,
    endpoint: String,
    client: Option<reqwest::Client>,
    /// `tools/list` answers with the same catalogue until LingoQL is updated, so it is kept.
    tools: Mutex<Option<Vec<Value>>>,
    pending: Mutex<HashMap<String, PendingApproval>>,
}

impl Lingoql {
    pub fn new(data_dir: &Path, endpoint: String) -> Self {
        Self {
            key_path: data_dir.join(KEY_FILE),
            endpoint,
            client: build_client(),
            tools: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
        }
    }

    /// Whether a key is saved. Does not ask LingoQL if it still works.
    pub fn status(&self) -> LingoqlStatus {
        LingoqlStatus {
            connected: self.key_path.is_file(),
        }
    }

    /// Saves `key` once LingoQL has accepted it.
    ///
    /// # Errors
    /// When the key is malformed, LingoQL refuses it or cannot be reached, or it cannot be
    /// saved. The key already saved, if any, stays.
    pub async fn connect(&self, key: &str) -> Result<(), String> {
        let key = key.trim();
        if key.is_empty() || key.len() > MAX_KEY_CHARS || !key.chars().all(|c| c.is_ascii_graphic())
        {
            return Err("That does not look like a LingoQL API key.".to_string());
        }
        if let Err(message) = self
            .send(key, "tools/call", list_workspaces(), CHECK_TIMEOUT)
            .await
        {
            return Err(message);
        }
        // Written beside the old key and moved over it, so a failed write keeps the old one.
        let draft = self
            .key_path
            .with_extension(uuid::Uuid::new_v4().to_string());
        let saved = kingscode_agents::mcp_access::write_private_file(&draft, key)
            .and_then(|()| std::fs::rename(&draft, &self.key_path));
        if let Err(err) = saved {
            warn!(error = %err, "failed to save the LingoQL API key");
            let _ = std::fs::remove_file(&draft);
            return Err("KingsCode could not save the API key.".to_string());
        }
        *self.tools.lock() = None;
        Ok(())
    }

    /// Deletes the saved key.
    ///
    /// # Errors
    /// When the file cannot be deleted, so nobody believes a key is gone that is not.
    pub fn disconnect(&self) -> Result<(), String> {
        *self.tools.lock() = None;
        match std::fs::remove_file(&self.key_path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => {
                warn!(error = %err, "failed to delete the LingoQL API key");
                Err("KingsCode could not delete the API key.".to_string())
            }
        }
    }

    fn saved_key(&self) -> Result<String, String> {
        match std::fs::read_to_string(&self.key_path) {
            Ok(key) => Ok(key),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                Err(NOT_CONNECTED.to_string())
            }
            Err(err) => {
                warn!(error = %err, "failed to read the LingoQL API key");
                Err("KingsCode could not read the saved LingoQL API key.".to_string())
            }
        }
    }

    /// LingoQL's tool catalogue: name, description, input schema and annotations of each tool.
    pub async fn tools(&self) -> Result<Vec<Value>, String> {
        let key = match self.saved_key() {
            Ok(key) => key,
            Err(message) => return Err(message),
        };
        if let Some(tools) = self.tools.lock().clone() {
            return Ok(tools);
        }
        let listed = match self
            .send(&key, "tools/list", json!({}), CHECK_TIMEOUT)
            .await
        {
            Ok(listed) => listed,
            Err(message) => return Err(message),
        };
        let Some(tools) = listed.get("tools").and_then(Value::as_array) else {
            return Err("LingoQL sent a tool list KingsCode cannot read.".to_string());
        };
        *self.tools.lock() = Some(tools.clone());
        Ok(tools.clone())
    }

    /// Runs one LingoQL tool and returns its payload. Nothing is retried: a call that timed out
    /// may still have deployed something.
    ///
    /// # Errors
    /// LingoQL's own message when the tool failed, or what went wrong reaching it.
    pub async fn call(&self, tool: &str, arguments: Value) -> Result<Value, String> {
        let key = match self.saved_key() {
            Ok(key) => key,
            Err(message) => return Err(message),
        };
        let params = json!({ "name": tool, "arguments": arguments });
        match self.send(&key, "tools/call", params, CALL_TIMEOUT).await {
            Ok(result) => Ok(tool_payload(&result)),
            Err(message) => Err(message),
        }
    }

    /// Sends one JSON-RPC request and returns its `result`. A tool that failed is an `Err`.
    async fn send(
        &self,
        key: &str,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let Some(client) = &self.client else {
            return Err("KingsCode could not set up a secure connection to LingoQL.".to_string());
        };
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let sent = client
            .post(&self.endpoint)
            .timeout(timeout)
            .header("x-api-key", key)
            .header("accept", "application/json")
            .header("mcp-protocol-version", MCP_PROTOCOL_VERSION)
            .header(CONTENT_TYPE, "application/json")
            .body(body.to_string())
            .send()
            .await;
        let response = match sent {
            Ok(response) => response,
            Err(err) if err.is_timeout() => {
                return Err(
                    "LingoQL did not answer in time. The operation may still be running there: check before repeating it."
                        .to_string(),
                );
            }
            Err(err) => return Err(format!("Could not reach LingoQL: {}", err.without_url())),
        };
        let status = response.status();
        if status == StatusCode::UNAUTHORIZED {
            return Err(
                "LingoQL rejected the API key. It may have been regenerated: connect again in KingsCode Settings → Deployments."
                    .to_string(),
            );
        }
        if status == StatusCode::TOO_MANY_REQUESTS {
            return Err("LingoQL is limiting requests. Wait a moment, then try again.".to_string());
        }
        let text = match response.text().await {
            Ok(text) => text,
            Err(err) => {
                return Err(format!(
                    "LingoQL's answer was cut off: {}",
                    err.without_url()
                ));
            }
        };
        match serde_json::from_str::<Value>(&text) {
            Ok(message) => read_result(&message),
            Err(_) => Err(format!(
                "LingoQL sent an answer KingsCode cannot read (HTTP {}).",
                status.as_u16()
            )),
        }
    }

    /// Uploads a project ZIP and returns the `zip_url` LingoQL deploys it from.
    pub async fn upload(&self, filename: &str, zip: Vec<u8>) -> Result<String, String> {
        let slot = match self
            .call("create_zip_upload", json!({ "filename": filename }))
            .await
        {
            Ok(slot) => slot,
            Err(message) => return Err(message),
        };
        let text = |key: &str| slot.get(key).and_then(Value::as_str);
        let (Some(upload_url), Some(zip_url)) = (text("upload_url"), text("zip_url")) else {
            return Err("LingoQL sent no place to upload the project to.".to_string());
        };
        let upload_url = match Url::parse(upload_url) {
            // Plain HTTP would expose the project; only a test server on this computer uses it.
            Ok(url)
                if url.scheme() == "https" || self.endpoint.starts_with("http://127.0.0.1:") =>
            {
                url
            }
            _ => return Err("LingoQL sent an upload address that is not secure.".to_string()),
        };
        let Some(client) = &self.client else {
            return Err("KingsCode could not set up a secure connection to LingoQL.".to_string());
        };
        // The address is its own permission: the API key stays out of this request.
        let sent = client
            .put(upload_url)
            .timeout(UPLOAD_TIMEOUT)
            .header(CONTENT_TYPE, ZIP_MIME_TYPE)
            .body(zip)
            .send()
            .await;
        match sent {
            Ok(response) if response.status().is_success() => Ok(zip_url.to_string()),
            Ok(response) => Err(format!(
                "Uploading the project to LingoQL failed (HTTP {}).",
                response.status().as_u16()
            )),
            // The address in the error would carry the upload permission.
            Err(err) => Err(format!(
                "Uploading the project to LingoQL failed: {}",
                err.without_url()
            )),
        }
    }

    /// Registers an approval card; the receiver gets the user's answer, or an error when the card
    /// closes without one.
    pub fn ask(&self, thread_id: &str, request_id: &str) -> oneshot::Receiver<bool> {
        let (reply, answer) = oneshot::channel();
        self.pending.lock().insert(
            request_id.to_string(),
            PendingApproval {
                thread_id: thread_id.to_string(),
                reply,
            },
        );
        answer
    }

    /// Whether `request_id` is an open approval card of `thread_id`.
    pub fn is_pending(&self, thread_id: &str, request_id: &str) -> bool {
        self.pending
            .lock()
            .get(request_id)
            .is_some_and(|pending| pending.thread_id == thread_id)
    }

    /// Hands the user's answer to the waiting tool call.
    pub fn answer(&self, request_id: &str, is_allowed: bool) {
        let pending = self.pending.lock().remove(request_id);
        if let Some(pending) = pending {
            // The agent may have stopped waiting meanwhile.
            let _ = pending.reply.send(is_allowed);
        }
    }

    /// Forgets a card that closed without an answer.
    pub fn forget_request(&self, request_id: &str) {
        self.pending.lock().remove(request_id);
    }

    /// Ends every open card of `thread_id`, whose turn ended.
    pub fn end_thread(&self, thread_id: &str) {
        self.pending
            .lock()
            .retain(|_, pending| pending.thread_id != thread_id);
    }
}

fn list_workspaces() -> Value {
    json!({ "name": "list_workspaces", "arguments": {} })
}

fn build_client() -> Option<reqwest::Client> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    match reqwest::Client::builder()
        .user_agent(concat!("KingsCode/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(CHECK_TIMEOUT)
        // A redirect would take the API key or the project to an address nobody checked.
        .redirect(reqwest::redirect::Policy::none())
        .build()
    {
        Ok(client) => Some(client),
        Err(err) => {
            warn!(error = %err, "failed to build the LingoQL HTTP client");
            None
        }
    }
}

/// The `result` of a JSON-RPC answer, or the message of its error or failed tool.
fn read_result(message: &Value) -> Result<Value, String> {
    if let Some(error) = message.get("error").filter(|error| !error.is_null()) {
        return Err(match error.get("message").and_then(Value::as_str) {
            Some(message) => format!("LingoQL: {message}"),
            None => "LingoQL refused the request.".to_string(),
        });
    }
    let Some(result) = message.get("result") else {
        return Err("LingoQL sent an answer without a result.".to_string());
    };
    if result.get("isError").and_then(Value::as_bool) == Some(true) {
        return Err(match result_text(result) {
            Some(text) => format!("LingoQL: {text}"),
            None => "LingoQL could not do that.".to_string(),
        });
    }
    Ok(result.clone())
}

fn result_text(result: &Value) -> Option<&str> {
    result.pointer("/content/0/text").and_then(Value::as_str)
}

/// What a tool answered. LingoQL wraps lists as `{"result": [...]}`, which is undone here.
fn tool_payload(result: &Value) -> Value {
    if let Some(Value::Object(fields)) = result.get("structuredContent") {
        return match fields.get("result") {
            Some(list) if fields.len() == 1 => list.clone(),
            _ => Value::Object(fields.clone()),
        };
    }
    match result_text(result) {
        Some(text) => match serde_json::from_str(text) {
            Ok(payload) => payload,
            Err(_) => json!(text),
        },
        None => result.clone(),
    }
}

/// A project folder packed for upload.
pub struct ProjectZip {
    pub bytes: Vec<u8>,
    pub files: usize,
    /// Environment files left out, so the agent can offer their values another way.
    pub skipped_env_files: Vec<String>,
}

/// `.env` and its variants, apart from samples.
fn is_env_file(name: &str) -> bool {
    (name == ".env" || name.starts_with(".env."))
        && !SAMPLE_ENV_SUFFIXES
            .iter()
            .any(|suffix| name.ends_with(suffix))
}

/// Packs `folder`, following its `.gitignore` files. Also leaves out `.git`, `node_modules`,
/// symlinks (which could lead outside the project) and `.env` files. Blocks on the disk.
///
/// # Errors
/// When the folder has nothing to deploy, cannot be read, or is larger than LingoQL accepts.
pub fn pack_folder(folder: &Path) -> Result<ProjectZip, String> {
    match pack(folder, true) {
        // Build output such as `dist/*` is usually ignored by a `.gitignore` above it.
        Ok(packed) if packed.files == 0 => match pack(folder, false) {
            Ok(packed) if packed.files == 0 => {
                Err("That folder has no files to deploy.".to_string())
            }
            other => other,
        },
        other => other,
    }
}

fn pack(folder: &Path, follows_parent_ignores: bool) -> Result<ProjectZip, String> {
    let walker = ignore::WalkBuilder::new(folder)
        .hidden(false)
        .parents(follows_parent_ignores)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|entry| {
            !SKIPPED_FOLDERS
                .iter()
                .any(|skipped| entry.depth() > 0 && entry.file_name() == *skipped)
        })
        .sort_by_file_path(Path::cmp)
        .build();
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let mut files = 0;
    let mut packed_bytes = 0;
    let mut skipped_env_files = Vec::new();
    for entry in walker {
        let entry = match entry {
            Ok(entry) => entry,
            Err(err) => return Err(format!("Could not read the project folder: {err}")),
        };
        if !entry.file_type().is_some_and(|kind| kind.is_file()) {
            continue;
        }
        let Ok(relative) = entry.path().strip_prefix(folder) else {
            continue;
        };
        // ZIP paths use forward slashes on every system.
        let name = relative
            .components()
            .map(|part| part.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/");
        if is_env_file(&entry.file_name().to_string_lossy()) {
            skipped_env_files.push(name);
            continue;
        }
        // Checked before reading, so an enormous folder cannot fill the memory.
        packed_bytes += match entry.metadata() {
            Ok(metadata) => metadata.len(),
            Err(err) => return Err(format!("Could not read {name}: {err}")),
        };
        if packed_bytes > MAX_PROJECT_BYTES {
            return Err(
                "The project is over LingoQL's 300 MiB limit. Deploy only the build output folder, or add large files to .gitignore."
                    .to_string(),
            );
        }
        let contents = match std::fs::read(entry.path()) {
            Ok(contents) => contents,
            Err(err) => return Err(format!("Could not read {name}: {err}")),
        };
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .unix_permissions(file_mode(entry.path()));
        let written = zip
            .start_file(name.as_str(), options)
            .map_err(|err| err.to_string())
            .and_then(|()| zip.write_all(&contents).map_err(|err| err.to_string()));
        if let Err(err) = written {
            return Err(format!("Could not pack {name}: {err}"));
        }
        files += 1;
    }
    match zip.finish() {
        Ok(packed) => Ok(ProjectZip {
            bytes: packed.into_inner(),
            files,
            skipped_env_files,
        }),
        Err(err) => Err(format!("Could not pack the project: {err}")),
    }
}

/// Keeps scripts such as `gradlew` executable on the build server.
fn file_mode(path: &Path) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(metadata) = std::fs::metadata(path)
            && metadata.permissions().mode() & 0o111 != 0
        {
            return 0o755;
        }
    }
    #[cfg(not(unix))]
    let _ = path;
    0o644
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, name: &str, contents: &str) {
        let path = root.join(name);
        if let Some(parent) = path.parent()
            && let Err(err) = std::fs::create_dir_all(parent)
        {
            panic!("create folder: {err}");
        }
        if let Err(err) = std::fs::write(path, contents) {
            panic!("write {name}: {err}");
        }
    }

    fn packed_names(folder: &Path) -> (Vec<String>, Vec<String>) {
        let packed = match pack_folder(folder) {
            Ok(packed) => packed,
            Err(message) => panic!("pack: {message}"),
        };
        let archive = match zip::ZipArchive::new(Cursor::new(packed.bytes)) {
            Ok(archive) => archive,
            Err(err) => panic!("read zip: {err}"),
        };
        let names: Vec<String> = archive
            .file_names()
            .filter_map(Result::ok)
            .map(|name| name.into_owned())
            .collect();
        assert_eq!(names.len(), packed.files);
        (names, packed.skipped_env_files)
    }

    #[test]
    fn packing_leaves_out_ignored_files_secrets_and_links() {
        let Ok(dir) = tempfile::tempdir() else {
            panic!("tempdir");
        };
        let root = dir.path();
        write(root, ".gitignore", "*.pem\ndist/*\n");
        write(root, "index.html", "<h1>hi</h1>");
        write(root, "assets/app.js", "1");
        write(root, "deploy.pem", "private");
        write(root, ".env", "KEY=1");
        write(root, "api/.env.local", "KEY=1");
        write(root, ".env.example", "KEY=");
        write(root, "node_modules/pkg/index.js", "1");
        write(root, ".git/config", "token");
        write(root, "dist/index.html", "built");
        #[cfg(unix)]
        if let Err(err) = std::os::unix::fs::symlink("/etc/hosts", root.join("hosts")) {
            panic!("symlink: {err}");
        }

        let (mut names, skipped) = packed_names(root);
        names.sort();
        assert_eq!(
            names,
            [".env.example", ".gitignore", "assets/app.js", "index.html"]
        );
        assert_eq!(skipped, [".env", "api/.env.local"]);

        // Ignored by the folder above, but asked for by name.
        assert_eq!(packed_names(&root.join("dist")).0, ["index.html"]);
    }

    #[test]
    fn an_empty_folder_is_refused() {
        let Ok(dir) = tempfile::tempdir() else {
            panic!("tempdir");
        };
        assert!(pack_folder(dir.path()).is_err());
    }

    #[test]
    fn answers_are_unwrapped_and_failures_become_errors() {
        let list =
            json!({ "result": { "structuredContent": { "result": [1] }, "isError": false } });
        assert_eq!(
            read_result(&list).map(|result| tool_payload(&result)),
            Ok(json!([1]))
        );
        let text_only =
            json!({ "result": { "content": [{ "type": "text", "text": "{\"a\":1}" }] } });
        assert_eq!(
            read_result(&text_only).map(|result| tool_payload(&result)),
            Ok(json!({ "a": 1 }))
        );
        let failed =
            json!({ "result": { "isError": true, "content": [{ "text": "No access." }] } });
        assert_eq!(read_result(&failed), Err("LingoQL: No access.".to_string()));
        let refused = json!({ "error": { "code": -32602, "message": "Unknown tool" } });
        assert_eq!(
            read_result(&refused),
            Err("LingoQL: Unknown tool".to_string())
        );
    }
}
