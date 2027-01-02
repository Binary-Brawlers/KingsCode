use super::*;
use BotArtifactKind as Kind;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncWriteExt},
};

const MAX_FILE: u64 = 25 * 1024 * 1024;
const MAX_IMAGE: u64 = 4 * 1024 * 1024;
const MAX_TEXT: u64 = 128 * 1024;

fn mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|x| x.to_str())
        .map_or("", |v| v)
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "json" => "application/json",
        "md" | "markdown" => "text/markdown",
        "csv" => "text/csv",
        "yaml" | "yml" => "application/yaml",
        "html" => "text/html",
        "css" => "text/css",
        "diff" | "patch" => "text/x-diff",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        _ => "text/plain",
    }
}

pub(crate) fn assignment_workspace_dir(
    data_dir: &Path,
    assignment_id: &str,
) -> Result<PathBuf, String> {
    if assignment_id.is_empty()
        || assignment_id.len() > 128
        || !assignment_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err("Invalid assignment ID".into());
    }
    Ok(data_dir.join("assignments").join(assignment_id))
}

pub(crate) fn display_path(path: &Path) -> String {
    let name = path.to_string_lossy();
    #[cfg(windows)]
    if let Some(short) = name.strip_prefix(r"\\?\") {
        return short.to_owned();
    }
    name.into_owned()
}

pub(crate) async fn ensure_assignment_workspace(
    state: &DaemonState,
    assignment_id: &str,
) -> Result<PathBuf, String> {
    let path = attempt!(assignment_workspace_dir(
        state.store.data_dir(),
        assignment_id
    ));
    attempt!(fs::create_dir_all(&path).await);
    Ok(attempt!(fs::canonicalize(path).await))
}

/// The approved folder a file is in, and the file's own resolved path.
async fn checked_path(
    state: &DaemonState,
    assignment_id: Option<&str>,
    project: Option<&str>,
    bot: Option<&Bot>,
    extra_root: Option<&str>,
    raw: &str,
) -> Result<(PathBuf, PathBuf), String> {
    let mut roots = Vec::new();
    if let Some(id) = project {
        if bot.is_some_and(|b| !bot_rpc::works_in(b, id)) {
            return Err("Knight cannot access this project".into());
        }
        let p = attempt!(state.store.get_project(id).await);
        roots.push(attempt!(fs::canonicalize(p.root_path).await));
    }
    if let Some(extra) = extra_root
        && !extra.trim().is_empty()
        && let Ok(root) = fs::canonicalize(extra).await
    {
        roots.push(root);
    }
    if let Some(id) = assignment_id
        && let Ok(dir) = assignment_workspace_dir(state.store.data_dir(), id)
        && let Ok(root) = fs::canonicalize(dir).await
    {
        roots.push(root);
    }
    if let Some(b) = bot
        && let Ok(home) = fs::canonicalize(&b.home_path).await
    {
        roots.push(home)
    }
    if roots.is_empty() {
        return Err("A file requires a project, assignment folder, or Knight home".into());
    }
    let raw = Path::new(raw);
    if raw.is_absolute() {
        let path = attempt!(fs::canonicalize(raw).await);
        if let Some(root) = roots.into_iter().find(|r| path.starts_with(r))
            && attempt!(fs::metadata(&path).await).is_file()
        {
            return Ok((root, path));
        }
    } else {
        for root in roots {
            if let Ok(path) = fs::canonicalize(root.join(raw)).await
                && path.starts_with(&root)
                && fs::metadata(&path).await.is_ok_and(|m| m.is_file())
            {
                return Ok((root, path));
            }
        }
    }
    Err(
        "Artifact must be a regular file inside the workspace, assignment folder, or Knight home"
            .into(),
    )
}

async fn read(root: &Path, path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    let file = attempt!(crate::confined_file::open(root, path).await);
    attempt!(file.take(limit + 1).read_to_end(&mut bytes).await);
    Ok(bytes)
}

fn sanitize_file_name(raw: Option<&str>, mime_type: Option<&str>) -> String {
    let base = match raw
        .map(|name| name.rsplit(['/', '\\']).next().map_or(name, |s| s))
        .map(str::trim)
    {
        Some(value) => value,
        None => "",
    };
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('.');
    if !trimmed.is_empty() && trimmed != ".." && trimmed.len() <= 120 {
        return trimmed.to_string();
    }
    let ext = match mime_type.map(|m| m.to_ascii_lowercase()).as_deref() {
        Some("image/png") => "png",
        Some("image/jpeg") => "jpg",
        Some("image/gif") => "gif",
        Some("image/webp") => "webp",
        Some("image/svg+xml") => "svg",
        Some("application/json") => "json",
        Some("text/markdown") => "md",
        _ => "bin",
    };
    format!("attachment-{}.{ext}", uuid::Uuid::new_v4())
}

pub(crate) struct ArtifactScope<'a> {
    pub assignment_id: &'a str,
    pub step_id: Option<&'a str>,
    pub project: Option<&'a str>,
    pub producer: Option<&'a Bot>,
    pub run: Option<String>,
    pub extra_root: Option<&'a str>,
}

pub(crate) async fn prepare_artifact(
    state: &Arc<DaemonState>,
    scope: ArtifactScope<'_>,
    input: BotAssignmentArtifactInput,
) -> Result<NewBotAssignmentArtifact, String> {
    let ArtifactScope {
        assignment_id,
        step_id,
        project,
        producer,
        run,
        extra_root,
    } = scope;
    let mut a = NewBotAssignmentArtifact {
        assignment_id: assignment_id.into(),
        step_id: step_id.map(str::to_owned),
        produced_by_bot_id: producer.map(|b| b.id.clone()),
        produced_by_run_id: run,
        intended_for_bot_id: None,
        kind: input.kind,
        title: input.title,
        path: None,
        url: None,
        note: input.note,
        mime_type: None,
        size_bytes: None,
        sha256: None,
    };
    if let Some(b64) = input.data_base64.as_deref()
        && matches!(input.kind, Kind::Image | Kind::File)
    {
        if assignment_id.trim().is_empty() {
            return Err("Assignment workspace required for uploaded artifact".into());
        }
        let bytes = attempt!(base64::engine::general_purpose::STANDARD.decode(b64.trim()));
        let limit = if input.kind == Kind::Image {
            MAX_IMAGE
        } else {
            MAX_FILE
        };
        if bytes.len() as u64 > limit {
            return Err(if input.kind == Kind::Image {
                "Image exceeds 4 MiB".into()
            } else {
                "Artifact exceeds 25 MiB".into()
            });
        }
        let root = attempt!(ensure_assignment_workspace(state, assignment_id).await);
        let name = sanitize_file_name(input.file_name.as_deref(), input.mime_type.as_deref());
        let unique = format!("{}-{name}", uuid::Uuid::new_v4().simple());
        let relative = Path::new("attachments").join(unique);
        let dest = root.join(&relative);
        // Knights can edit the assignment directory. Create through its handle,
        // just as confined_file anchors reads to the approved directory.
        let opened = attempt!(
            tokio::task::spawn_blocking(move || {
                let dir = attempt!(cap_std::fs::Dir::open_ambient_dir(
                    root,
                    cap_std::ambient_authority()
                ));
                attempt!(dir.create_dir_all("attachments"));
                let mut options = cap_std::fs::OpenOptions::new();
                options.create_new(true).write(true);
                Ok::<_, String>(attempt!(dir.open_with(relative, &options)).into_std())
            })
            .await
        );
        let mut file = fs::File::from_std(attempt!(opened));
        attempt!(file.write_all(&bytes).await);
        attempt!(file.flush().await);
        let canonical = attempt!(fs::canonicalize(&dest).await);
        a.size_bytes = Some(bytes.len() as i64);
        a.sha256 = Some(format!("{:x}", Sha256::digest(&bytes)));
        a.mime_type = Some(match input.mime_type.filter(|m| !m.trim().is_empty()) {
            Some(value) => value,
            None => mime(&canonical).into(),
        });
        if canonical.to_str().is_none() {
            return Err("Invalid file name".into());
        }
        a.path = Some(display_path(&canonical));
    } else {
        match input.kind {
            Kind::Pr | Kind::Link => {
                let Some(url) = input.url else {
                    return Err("URL required".into());
                };
                if url.chars().any(char::is_control)
                    || !(url.starts_with("https://") || url.starts_with("http://"))
                    || !url::Url::parse(&url).is_ok_and(|u| u.has_host())
                {
                    return Err("Expected an HTTP(S) URL".into());
                }
                a.url = Some(url);
            }
            Kind::Report if input.path.is_none() => {
                if a.note.as_deref().is_none_or(|n| n.trim().is_empty()) {
                    return Err("Report requires a note or file".into());
                }
            }
            _ => {
                let Some(raw) = input.path else {
                    return Err("File path required".into());
                };
                let (root, path) = attempt!(
                    checked_path(
                        state,
                        (!assignment_id.is_empty()).then_some(assignment_id),
                        project,
                        producer,
                        extra_root,
                        &raw
                    )
                    .await
                );
                let bytes = attempt!(read(&root, &path, MAX_FILE).await);
                if bytes.len() as u64 > MAX_FILE {
                    return Err("Artifact exceeds 25 MiB".into());
                }
                a.size_bytes = Some(bytes.len() as i64);
                a.sha256 = Some(format!("{:x}", Sha256::digest(&bytes)));
                a.mime_type = Some(mime(&path).into());
                if path.to_str().is_none() {
                    return Err("Invalid file name".into());
                }
                a.path = Some(display_path(&path));
            }
        }
    }
    if let Some(target) = input.intended_for_bot_id {
        let bots = attempt!(
            state
                .store
                .list_bots(&crate::bot_home::bots_root(state.store.data_dir()))
                .await
        );
        let Some(b) = bots.iter().find(|b| b.id == target).or_else(|| {
            bots.iter().find(|b| {
                b.slug.eq_ignore_ascii_case(target.trim_start_matches('@'))
                    || b.name.eq_ignore_ascii_case(&target)
            })
        }) else {
            return Err("Unknown recipient".into());
        };
        if a.path.is_some() && project.is_some_and(|id| !bot_rpc::works_in(b, id)) {
            return Err("Recipient cannot access project".into());
        }
        a.intended_for_bot_id = Some(b.id.clone());
    }
    Ok(a)
}

pub(crate) async fn read_artifact_preview(
    state: &Arc<DaemonState>,
    id: &str,
    artifact: &str,
) -> Result<BotAssignmentReadArtifactResult, RpcError> {
    match preview(state, id, artifact).await {
        Ok(v) => Ok(v),
        Err(message) => Err(bot_rpc::invalid_params(message)),
    }
}

async fn preview(
    state: &Arc<DaemonState>,
    id: &str,
    artifact: &str,
) -> Result<BotAssignmentReadArtifactResult, String> {
    let assignment = attempt!(state.store.get_bot_assignment(id).await);
    let a = attempt!(state.store.get_bot_assignment_artifact(id, artifact).await);
    let mut result = BotAssignmentReadArtifactResult {
        artifact_id: a.id,
        mime_type: a.mime_type.clone(),
        data_base64: None,
        text_preview: None,
        truncated: false,
    };
    let Some(raw) = a.path else {
        result.text_preview = a.note.or(a.url);
        return Ok(result);
    };
    let bot = match a.produced_by_bot_id {
        Some(id) => Some(attempt!(
            bot_rpc::get_bot(state, &id).await.map_err(|e| e.message)
        )),
        None => None,
    };
    let step_worktree = match a.step_id.as_deref().and_then(|sid| {
        assignment
            .steps
            .iter()
            .find(|s| s.id == sid)
            .and_then(|s| s.thread_id.as_deref())
    }) {
        Some(tid) => state
            .store
            .get_thread(tid)
            .await
            .ok()
            .and_then(|t| t.worktree_path),
        None => None,
    };
    let (root, path) = attempt!(
        checked_path(
            state,
            Some(id),
            assignment.project_id.as_deref(),
            bot.as_ref(),
            step_worktree.as_deref(),
            &raw
        )
        .await
    );
    if matches!(
        a.mime_type.as_deref(),
        Some("application/pdf" | "application/zip")
    ) {
        return Ok(result);
    }
    let mut bytes = attempt!(read(&root, &path, MAX_FILE).await);
    // Only the path is kept, so the file may be a later draft than the version that was attached.
    if a.sha256
        .as_ref()
        .is_some_and(|recorded| *recorded != format!("{:x}", Sha256::digest(&bytes)))
    {
        return Err(format!(
            "This file has changed since version {} was attached",
            a.version
        ));
    }
    let size = bytes.len() as u64;
    match a.mime_type.as_deref() {
        Some("image/png" | "image/jpeg" | "image/gif" | "image/webp") => {
            if size > MAX_IMAGE {
                result.truncated = true
            } else {
                result.data_base64 = Some(base64::engine::general_purpose::STANDARD.encode(bytes))
            }
        }
        _ => {
            result.truncated = size > MAX_TEXT;
            bytes.truncate(MAX_TEXT as usize);
            result.text_preview = Some(String::from_utf8_lossy(&bytes).into_owned());
        }
    }
    Ok(result)
}
