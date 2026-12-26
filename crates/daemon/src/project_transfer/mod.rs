//! A connection owns both ends of its transfers. No file contents are cached in the
//! app or sent to a peer directly. Dropping the last connection guard drops staging.
use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use kingscode_git::workspace_fs::TransferDir;
use kingscode_protocol::RpcError;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::ws::RawRpcResponseJson;
use receiver::Receiver;
use source::Source;

type Result<T> = std::result::Result<T, String>;

macro_rules! checked {
    ($result:expr) => {
        match $result {
            Ok(value) => value,
            Err(error) => return Err(error.to_string()),
        }
    };
}

mod receiver;
mod source;
#[cfg(test)]
mod tests;

// Many small files share one round trip. Large files continue in the next batch.
const BYTES: usize = 512 * 1024;
const RECORDS: usize = 128;

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Directory,
    File,
    Link { target: String, directory: bool },
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
struct Entry {
    path: String,
    mode: u32,
    size: u64,
    kind: Kind,
}

#[derive(Serialize, Deserialize)]
struct Record {
    entry: Entry,
    offset: u64,
    data: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Batch {
    records: Vec<Record>,
    checksum: String,
    done: bool,
}

#[derive(Default, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
struct Totals {
    files: u64,
    bytes: u64,
}

fn checksum(hash: &Sha256) -> String {
    format!("{:x}", hash.clone().finalize())
}

// Bind the order, metadata and bytes together, including empty entries and links.
fn update(hash: &mut Sha256, entry: &Entry, offset: u64, bytes: &[u8]) -> Result<()> {
    if offset == 0 {
        hash.update(checked!(serde_json::to_vec(entry)));
    }
    hash.update(bytes);
    Ok(())
}

fn name_ok(name: &str) -> bool {
    #[cfg(windows)]
    if let Some(stem) = name.split('.').next() {
        let upper = stem.trim_end().to_ascii_uppercase();
        if matches!(
            upper.as_str(),
            "NUL" | "CON" | "PRN" | "AUX" | "CONIN$" | "CONOUT$"
        ) || (upper.starts_with("COM") || upper.starts_with("LPT"))
            && upper.get(3..).is_some_and(|suffix| {
                suffix.chars().count() == 1 && suffix.chars().all(char::is_numeric)
            })
        {
            return false;
        }
    }
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains(['/', '\\', ':', '\0'])
        && !(cfg!(windows) && name.ends_with(['.', ' ']))
}

fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Includes junctions and other reparse points.
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    meta.is_symlink()
}

fn plain_directory(path: &Path) -> Result<()> {
    let meta = checked!(fs::symlink_metadata(path));
    if !meta.is_dir() || is_link(&meta) {
        return Err(format!("Not a real directory: {}", path.display()));
    }
    Ok(())
}

// The user chooses an absolute host folder. Only the entries below it come
// from the wire as portable, relative paths.
fn host_path(input: &str) -> Result<PathBuf> {
    let path = checked!(crate::filesystem_rpc::expand_path(input, None));
    if path.file_name().is_none() || path.components().any(|c| c == Component::ParentDir) {
        return Err("Choose a folder below a filesystem root without '..'".into());
    }
    let mut current = PathBuf::new();
    for part in path.components() {
        current.push(part);
        if let Component::Normal(name) = part {
            if !name.to_str().is_some_and(name_ok) {
                return Err("Invalid folder name".into());
            }
            if current != path {
                checked!(plain_directory(&current));
            }
        }
    }
    // Discard trailing separators so symlink_metadata cannot follow the last component.
    Ok(current)
}

fn entry_path(root: &Path, relative: &str) -> Result<PathBuf> {
    let mut out = root.to_owned();
    for part in relative.split('/') {
        if !name_ok(part) {
            return Err("Invalid relative transfer path".into());
        }
        checked!(plain_directory(&out));
        out.push(part);
    }
    Ok(out)
}

fn error(message: impl Into<String>) -> RpcError {
    RpcError {
        code: "project_transfer".into(),
        message: message.into(),
    }
}

#[derive(Default, Clone)]
pub(crate) struct Transfers {
    sources: Arc<Mutex<HashMap<String, Source>>>,
    receivers: Arc<Mutex<HashMap<String, Receiver>>>,
}

fn field<'a>(params: &'a Value, key: &str) -> Result<&'a str> {
    params
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("Missing {key}"))
}

fn take(params: &mut Value, key: &str) -> Result<Value> {
    params
        .get_mut(key)
        .map(Value::take)
        .ok_or_else(|| format!("Missing {key}"))
}

impl Transfers {
    pub(crate) async fn dispatch(
        &self,
        state: &crate::DaemonState,
        method: &str,
        params: Value,
    ) -> std::result::Result<RawRpcResponseJson, RpcError> {
        let project = if method == "filesystem.transfer.scan" {
            let Ok(id) = field(&params, "projectId") else {
                return Err(error("Missing project ID"));
            };
            match state.store.get_project(id).await {
                Ok(project) => Some(project.root_path),
                Err(_) => return Err(error("Project not found")),
            }
        } else {
            None
        };
        let fetch_pause = match &project {
            Some(root) => Some(state.fetch_pauses.pause(Path::new(root)).await),
            None => None,
        };
        let transfers = self.clone();
        let method = method.to_owned();
        let run = move || {
            let result = transfers.run(&method, params, project);
            if let Ok(summary) = &result
                && fetch_pause.is_some()
                && let Ok(id) = field(summary, "id")
                && let Some(source) = transfers.sources.lock().get_mut(id)
            {
                source.fetch_pause = fetch_pause;
            }
            result
        };
        match tokio::task::spawn_blocking(run).await {
            Ok(Ok(result)) => crate::ws::serialize_result(result),
            Ok(Err(message)) => Err(error(message)),
            Err(_) => Err(error("Transfer interrupted")),
        }
    }

    fn run(&self, method: &str, mut params: Value, project: Option<String>) -> Result<Value> {
        match method {
            "filesystem.mkdir" => {
                let path = checked!(host_path(checked!(field(&params, "path"))));
                checked!(fs::create_dir(path));
            }
            "filesystem.transfer.scan" => {
                let Some(root) = project else {
                    return Err("Missing project".into());
                };
                let source = checked!(Source::scan(checked!(host_path(&root))));
                let id = Uuid::new_v4().to_string();
                let summary = json!({"id":id,"total":source.total,"folders":source.folders,"mode":source.mode});
                self.sources.lock().insert(id, source);
                return Ok(summary);
            }
            "filesystem.transfer.begin" => {
                let path = checked!(host_path(checked!(field(&params, "path"))));
                let total = checked!(serde_json::from_value(checked!(take(&mut params, "total"))));
                let mode = checked!(serde_json::from_value(checked!(take(&mut params, "mode"))));
                let receiver = checked!(Receiver::begin(path, total, mode));
                let id = Uuid::new_v4().to_string();
                self.receivers.lock().insert(id.clone(), receiver);
                return Ok(json!({"id":id}));
            }
            _ => {
                let id = checked!(field(&params, "id")).to_owned();
                match method {
                    "filesystem.transfer.release" => {
                        self.sources.lock().remove(&id);
                    }
                    "filesystem.transfer.cancel" => {
                        self.receivers.lock().remove(&id);
                    }
                    "filesystem.transfer.read"
                    | "filesystem.transfer.check"
                    | "filesystem.transfer.trash" => {
                        let Some(mut source) = self.sources.lock().remove(&id) else {
                            return Err("Source transfer expired".into());
                        };
                        if method == "filesystem.transfer.check" {
                            let checksum = checked!(source.check());
                            self.sources.lock().insert(id, source);
                            return Ok(json!({"checksum":checksum}));
                        }
                        if method == "filesystem.transfer.trash" {
                            if params.get("confirmed").and_then(Value::as_bool) != Some(true) {
                                return Err("Confirm removal of the original first".into());
                            }
                            checked!(source.trash(checked!(field(&params, "checksum"))));
                        } else {
                            if let Some(skip) = params.get_mut("skip") {
                                checked!(
                                    source.exclude(checked!(serde_json::from_value(skip.take())))
                                );
                            }
                            let batch = checked!(source.read());
                            self.sources.lock().insert(id, source);
                            return Ok(json!(batch));
                        }
                    }
                    "filesystem.transfer.write" | "filesystem.transfer.commit" => {
                        let Some(mut receiver) = self.receivers.lock().remove(&id) else {
                            return Err("Destination transfer expired".into());
                        };
                        if method == "filesystem.transfer.commit" {
                            let checksum = checked!(field(&params, "checksum"));
                            let root = checked!(receiver.commit(checksum));
                            return Ok(json!({"root":root,"checksum":checksum}));
                        }
                        let Ok(batch) =
                            serde_json::from_value(checked!(take(&mut params, "batch")))
                        else {
                            return Err("Invalid transfer batch".into());
                        };
                        checked!(receiver.write(batch));
                        let progress = json!(receiver.progress);
                        self.receivers.lock().insert(id, receiver);
                        return Ok(progress);
                    }
                    _ => return Err("Unknown transfer command".into()),
                }
            }
        }
        Ok(json!({}))
    }
}
