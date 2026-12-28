//! `send_to_user`: shows the user a markdown message (and optional images or short videos) in
//! the thread right away while the agent keeps working.
//!
//! Media files are validated by magic bytes and snapshotted into the thread's blob store before
//! the tool result is returned, so the timeline keeps displaying the exact frame/render even if
//! the file on disk is overwritten or deleted later.

use std::path::{Path, PathBuf};

use kingscode_core::CoreStore;
use serde_json::{Value, json};
use tracing::warn;

use super::{ToolContext, ToolResult, ToolSpec, required_text};

/// Longest message the timeline shows as the agent's words.
const MAX_MESSAGE_CHARS: usize = 4_000;
/// Most media files attached to a single `send_to_user` call.
const MAX_MEDIA_ITEMS: usize = 8;
/// Maximum file path length in Unicode scalar values.
const MAX_PATH_CHARS: usize = 2_048;
/// Maximum caption length per media item.
const MAX_CAPTION_CHARS: usize = 300;
/// Largest image file stored via `send_to_user` (20 MiB).
const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
/// Largest video file stored via `send_to_user` (50 MiB).
const MAX_VIDEO_BYTES: usize = 50 * 1024 * 1024;
/// Blob kind recorded for media sent by `send_to_user`.
const SENT_MEDIA_BLOB_KIND: &str = "sent_media";
/// Largest result with media, in bytes of JSON. Clients keep at most 8 KiB of a result
/// (`MAX_METADATA_BYTES` in `packages/shared/src/toolOutput.ts`) and drop the media beyond that.
const MAX_MEDIA_RESULT_BYTES: usize = 7_500;

pub(super) fn specs() -> Vec<ToolSpec> {
    vec![ToolSpec {
        name: "send_to_user",
        description: "Show the user a message in this thread right away, while you keep working. Use it for progress, findings, questions, or visual check-ins (screenshots, renders, contact sheets, short video clips). Markdown is supported, and optional `media` lets you attach local images (PNG, JPEG, GIF, WebP) or videos (MP4, WebM, MOV) that are snapshotted into the thread.",
        input_schema: json!({
            "type": "object",
            "properties": {
                "message": {
                    "type": "string",
                    "description": "Markdown to show the user (up to 4000 characters).",
                    "maxLength": MAX_MESSAGE_CHARS,
                },
                "media": {
                    "type": "array",
                    "description": "Optional list of up to 8 local images (PNG, JPEG, GIF, WebP up to 20 MiB) or short videos (MP4, WebM, MOV up to 50 MiB) to attach. Each entry is a file path string or `{ path, caption? }`.",
                    "maxItems": MAX_MEDIA_ITEMS,
                    "items": {
                        "oneOf": [
                            { "type": "string", "maxLength": MAX_PATH_CHARS },
                            {
                                "type": "object",
                                "properties": {
                                    "path": { "type": "string", "maxLength": MAX_PATH_CHARS },
                                    "caption": { "type": "string", "maxLength": MAX_CAPTION_CHARS },
                                },
                                "required": ["path"],
                                "additionalProperties": false,
                            },
                        ],
                    },
                },
            },
            "required": ["message"],
        }),
    }]
}

#[derive(Debug, PartialEq, Eq)]
struct MediaRequest {
    path: String,
    caption: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DetectedMedia {
    kind: &'static str,
    mime_type: &'static str,
    max_bytes: usize,
}

fn parse_media_requests(args: &Value) -> Result<Vec<MediaRequest>, String> {
    let raw = match args.get("media") {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(items)) => items,
        Some(_) => return Err("`media` must be an array".to_string()),
    };
    if raw.len() > MAX_MEDIA_ITEMS {
        return Err(format!("`media` supports at most {MAX_MEDIA_ITEMS} items"));
    }
    let mut requests = Vec::with_capacity(raw.len());
    for (index, entry) in raw.iter().enumerate() {
        let (raw_path, raw_caption) = match entry {
            Value::String(path) => (path.as_str(), None),
            Value::Object(map) => {
                let Some(path) = map.get("path").and_then(Value::as_str) else {
                    return Err(format!("`media[{index}].path` must be a non-empty string"));
                };
                let caption = match map.get("caption") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(text)) => {
                        let trimmed = text.trim();
                        if trimmed.is_empty() {
                            None
                        } else if trimmed.chars().count() > MAX_CAPTION_CHARS {
                            return Err(format!(
                                "`media[{index}].caption` is longer than {MAX_CAPTION_CHARS} characters"
                            ));
                        } else {
                            Some(trimmed.to_string())
                        }
                    }
                    Some(_) => {
                        return Err(format!("`media[{index}].caption` must be a string"));
                    }
                };
                (path, caption)
            }
            _ => {
                return Err(format!(
                    "`media[{index}]` must be a file path string or an object with `path`"
                ));
            }
        };
        let path = raw_path.trim();
        if path.is_empty() {
            return Err(format!("`media[{index}].path` must not be empty"));
        }
        if path.contains(['\r', '\n']) {
            return Err(format!(
                "`media[{index}].path` contains invalid newline characters"
            ));
        }
        if path.chars().count() > MAX_PATH_CHARS {
            return Err(format!(
                "`media[{index}].path` is longer than {MAX_PATH_CHARS} characters"
            ));
        }
        requests.push(MediaRequest {
            path: path.to_string(),
            caption: raw_caption,
        });
    }
    Ok(requests)
}

fn resolve_media_path(raw_path: &str, cwd: Option<&Path>) -> PathBuf {
    let trimmed = raw_path.trim();
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
        && let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))
    {
        return PathBuf::from(home).join(rest);
    }
    let path = Path::new(trimmed);
    if path.is_absolute() {
        path.to_path_buf()
    } else if let Some(base) = cwd {
        base.join(path)
    } else {
        path.to_path_buf()
    }
}

fn path_basename(raw: &str) -> String {
    let segment = match raw
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .map(str::trim)
        .filter(|segment| !segment.is_empty())
    {
        Some(segment) => segment,
        None => "media",
    };
    segment.chars().take(200).collect()
}

/// Whether an ISO media file is a still picture: HEIC, HEIF and AVIF share the `ftyp` box with
/// MP4 and MOV and differ only in the brand after it.
fn is_still_image_brand(brand: &[u8]) -> bool {
    matches!(
        brand,
        b"heic"
            | b"heix"
            | b"heim"
            | b"heis"
            | b"hevc"
            | b"hevx"
            | b"mif1"
            | b"msf1"
            | b"avif"
            | b"avis"
    )
}

fn detect_media_from_magic(bytes: &[u8], path: &Path) -> Option<DetectedMedia> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(DetectedMedia {
            kind: "image",
            mime_type: "image/png",
            max_bytes: MAX_IMAGE_BYTES,
        })
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some(DetectedMedia {
            kind: "image",
            mime_type: "image/jpeg",
            max_bytes: MAX_IMAGE_BYTES,
        })
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(DetectedMedia {
            kind: "image",
            mime_type: "image/gif",
            max_bytes: MAX_IMAGE_BYTES,
        })
    } else if bytes.get(0..4) == Some(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some(DetectedMedia {
            kind: "image",
            mime_type: "image/webp",
            max_bytes: MAX_IMAGE_BYTES,
        })
    } else if bytes.get(4..8) == Some(b"ftyp")
        && let Some(brand) = bytes.get(8..12)
    {
        if is_still_image_brand(brand) {
            return None;
        }
        let is_mov = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("mov"))
            || brand == b"qt  ";
        Some(DetectedMedia {
            kind: "video",
            mime_type: if is_mov {
                "video/quicktime"
            } else {
                "video/mp4"
            },
            max_bytes: MAX_VIDEO_BYTES,
        })
    } else if bytes.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        Some(DetectedMedia {
            kind: "video",
            mime_type: "video/webm",
            max_bytes: MAX_VIDEO_BYTES,
        })
    } else {
        None
    }
}

async fn resolve_thread_cwd(
    store: &CoreStore,
    thread_id: &str,
    project_id: &str,
) -> Option<PathBuf> {
    if let Ok(thread) = store.get_thread(thread_id).await
        && let Some(worktree) = thread.worktree_path
        && !worktree.trim().is_empty()
    {
        return Some(PathBuf::from(worktree));
    }
    if let Ok(project) = store.get_project(project_id).await
        && !project.root_path.trim().is_empty()
    {
        return Some(PathBuf::from(project.root_path));
    }
    None
}

async fn send_to_user_with_store(
    store: &CoreStore,
    thread_id: &str,
    project_id: &str,
    args: &Value,
) -> ToolResult {
    let message = match required_text(args, "message", MAX_MESSAGE_CHARS) {
        Ok(message) => message,
        Err(err) => return ToolResult::Err(err),
    };
    let requests = match parse_media_requests(args) {
        Ok(requests) => requests,
        Err(err) => return ToolResult::Err(err),
    };
    if requests.is_empty() {
        return ToolResult::Ok(json!({ "sentMessage": message, "delivered": true }));
    }

    let cwd = resolve_thread_cwd(store, thread_id, project_id).await;
    let mut sent_media = Vec::with_capacity(requests.len());
    let result =
        match store_media(store, thread_id, cwd.as_deref(), requests, &mut sent_media).await {
            Ok(()) => media_result(&message, &mut sent_media),
            Err(err) => Err(err),
        };
    match result {
        Ok(result) => ToolResult::Ok(result),
        Err(err) => {
            // The user sees none of a refused call, so none of its files may stay behind.
            for blob_id in sent_media
                .iter()
                .filter_map(|entry| entry.get("attachmentId").and_then(Value::as_str))
            {
                if let Err(err) = store.delete_thread_blob(thread_id, blob_id).await {
                    warn!(thread_id = %thread_id, error = %err, "failed to remove unsent send_to_user media");
                }
            }
            ToolResult::Err(err)
        }
    }
}

/// Snapshots each file into the thread, adding an entry to `sent_media` for every one stored,
/// including those stored before an error.
async fn store_media(
    store: &CoreStore,
    thread_id: &str,
    cwd: Option<&Path>,
    requests: Vec<MediaRequest>,
    sent_media: &mut Vec<Value>,
) -> Result<(), String> {
    let max_any_bytes = match u64::try_from(MAX_VIDEO_BYTES) {
        Ok(limit) => limit,
        Err(_) => u64::MAX,
    };
    for request in requests {
        let resolved = resolve_media_path(&request.path, cwd);
        let meta = match tokio::fs::metadata(&resolved).await {
            Ok(meta) => meta,
            Err(err) => {
                return Err(format!(
                    "Could not read media file '{}': {err}",
                    request.path
                ));
            }
        };
        if !meta.is_file() {
            return Err(format!(
                "Media path '{}' is not a regular file",
                request.path
            ));
        }
        if meta.len() == 0 {
            return Err(format!("Media file '{}' is empty", request.path));
        }
        if meta.len() > max_any_bytes {
            return Err(format!(
                "Media file '{}' exceeds the 50 MiB limit",
                request.path
            ));
        }
        let bytes = match tokio::fs::read(&resolved).await {
            Ok(bytes) => bytes,
            Err(err) => {
                return Err(format!(
                    "Could not read media file '{}': {err}",
                    request.path
                ));
            }
        };
        let Some(detected) = detect_media_from_magic(&bytes, &resolved) else {
            return Err(format!(
                "Media file '{}' is not a supported raster image (PNG, JPEG, GIF, WebP) or video (MP4, WebM, MOV)",
                request.path
            ));
        };
        if bytes.len() > detected.max_bytes {
            let limit_mb = detected.max_bytes / (1024 * 1024);
            return Err(format!(
                "Media file '{}' exceeds the {limit_mb} MiB {} limit",
                request.path, detected.kind
            ));
        }
        let record = match store
            .store_blob(
                Some(thread_id),
                SENT_MEDIA_BLOB_KIND,
                detected.mime_type,
                &bytes,
            )
            .await
        {
            Ok(record) => record,
            Err(err) => {
                warn!(thread_id = %thread_id, path = %resolved.display(), error = %err, "failed to store send_to_user media blob");
                return Err(format!(
                    "KingsCode could not store media file '{}'",
                    request.path
                ));
            }
        };
        let mut entry = json!({
            "attachmentId": record.id,
            "kind": detected.kind,
            "mimeType": detected.mime_type,
            "name": path_basename(&request.path),
            "sourcePath": resolved.to_string_lossy(),
        });
        if let Some(caption) = request.caption
            && let Some(obj) = entry.as_object_mut()
        {
            obj.insert("caption".to_string(), json!(caption));
        }
        sent_media.push(entry);
    }
    Ok(())
}

/// The tool result, without source paths and then captions when it would not fit the client.
fn media_result(message: &str, sent_media: &mut [Value]) -> Result<Value, String> {
    for dropped in [None, Some("sourcePath"), Some("caption")] {
        if let Some(field) = dropped {
            for entry in sent_media.iter_mut().filter_map(Value::as_object_mut) {
                entry.remove(field);
            }
        }
        let result = json!({
            "sentMessage": message,
            "sentMedia": &*sent_media,
            "delivered": true,
        });
        if result.to_string().len() <= MAX_MEDIA_RESULT_BYTES {
            return Ok(result);
        }
    }
    Err("The message is too long to send together with this media. Shorten it or send the media in a separate call.".to_string())
}

pub(super) async fn send_to_user(ctx: &ToolContext, args: &Value) -> ToolResult {
    send_to_user_with_store(
        &ctx.state.store,
        &ctx.session.thread_id,
        &ctx.session.project_id,
        args,
    )
    .await
}

#[cfg(test)]
mod tests {
    use kingscode_core::{CoreDb, CoreStore};
    use kingscode_protocol::{ProjectAddParams, ThreadCreateParams};
    use serde_json::{Value, json};
    use tempfile::tempdir;

    use super::{MAX_MEDIA_ITEMS, MAX_MEDIA_RESULT_BYTES, send_to_user_with_store};
    use crate::mcp::tools::ToolResult;

    fn ok_or_panic<T, E: std::fmt::Debug>(res: Result<T, E>, ctx: &str) -> T {
        match res {
            Ok(val) => val,
            Err(err) => panic!("{ctx}: {err:?}"),
        }
    }

    async fn setup() -> (
        tempfile::TempDir,
        tempfile::TempDir,
        CoreDb,
        CoreStore,
        String,
        String,
    ) {
        let data_dir = ok_or_panic(tempdir(), "data tempdir");
        let proj_dir = ok_or_panic(tempdir(), "proj tempdir");
        let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
        let store = CoreStore::new(db.clone());
        let project = ok_or_panic(
            store
                .add_project(ProjectAddParams {
                    id: None,
                    root_path: proj_dir.path().to_string_lossy().into_owned(),
                    name: None,
                    setup_script: None,
                })
                .await,
            "add_project",
        );
        let thread = ok_or_panic(
            store
                .create_thread(
                    ThreadCreateParams {
                        id: Some("send-media-test".to_string()),
                        project_id: project.id.clone(),
                        title: None,
                        provider: None,
                        provider_agent_id: None,
                        model: None,
                        workspace_mode: None,
                        runtime_mode: None,
                        interaction_mode: None,
                        branch: None,
                        base_ref: None,
                        worktree_path: None,
                        start_from_origin: None,
                        initial_message: None,
                        worktree_submodules: None,
                        group: None,
                    },
                    "opencode",
                )
                .await,
            "create_thread",
        );
        (data_dir, proj_dir, db, store, thread.id, project.id)
    }

    fn expect_ok(res: ToolResult) -> Value {
        match res {
            ToolResult::Ok(val) => val,
            ToolResult::Err(err) => panic!("expected Ok, got Err({err})"),
            ToolResult::OkWithImages { .. } => panic!("expected Ok without inline images"),
        }
    }

    fn expect_err(res: ToolResult) -> String {
        match res {
            ToolResult::Err(err) => err,
            ToolResult::Ok(val) => panic!("expected Err, got Ok({val})"),
            ToolResult::OkWithImages { value, .. } => {
                panic!("expected Err, got OkWithImages({value})")
            }
        }
    }

    #[tokio::test]
    async fn text_only_send_to_user_keeps_exact_legacy_shape() {
        let (_data_dir, _proj_dir, db, store, thread_id, project_id) = setup().await;
        let out = expect_ok(
            send_to_user_with_store(
                &store,
                &thread_id,
                &project_id,
                &json!({ "message": "Hello" }),
            )
            .await,
        );
        assert_eq!(out, json!({ "sentMessage": "Hello", "delivered": true }));
        db.close().await;
    }

    #[tokio::test]
    async fn snapshots_images_and_videos_from_paths_and_objects_with_captions() {
        let (_data_dir, proj_dir, db, store, thread_id, project_id) = setup().await;
        let ext_dir = ok_or_panic(tempdir(), "ext tempdir");
        let png = proj_dir.path().join("shot.png");
        ok_or_panic(
            std::fs::write(&png, b"\x89PNG\r\n\x1a\npng-data"),
            "write png",
        );
        let webm = ext_dir.path().join("preview.webm");
        ok_or_panic(
            std::fs::write(&webm, [0x1A, 0x45, 0xDF, 0xA3, 0x01, 0x02]),
            "write webm",
        );
        let mp4 = ext_dir.path().join("clip.mp4");
        ok_or_panic(
            std::fs::write(&mp4, b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00"),
            "write mp4",
        );

        let out = expect_ok(
            send_to_user_with_store(
                &store,
                &thread_id,
                &project_id,
                &json!({
                    "message": "Latest renders",
                    "media": [
                        "shot.png",
                        { "path": webm.to_string_lossy(), "caption": "Motion pass" },
                        { "path": mp4.to_string_lossy() },
                    ],
                }),
            )
            .await,
        );
        let Some(media) = out.get("sentMedia").and_then(Value::as_array) else {
            panic!("expected sentMedia array");
        };
        assert_eq!(media.len(), 3);
        let (Some(first), Some(second), Some(third)) = (media.first(), media.get(1), media.get(2))
        else {
            panic!("expected 3 media entries");
        };
        assert_eq!(first.get("kind").and_then(Value::as_str), Some("image"));
        assert_eq!(
            first.get("mimeType").and_then(Value::as_str),
            Some("image/png")
        );
        assert_eq!(first.get("name").and_then(Value::as_str), Some("shot.png"));
        assert!(first.get("caption").is_none());
        assert_eq!(second.get("kind").and_then(Value::as_str), Some("video"));
        assert_eq!(
            second.get("mimeType").and_then(Value::as_str),
            Some("video/webm")
        );
        assert_eq!(
            second.get("caption").and_then(Value::as_str),
            Some("Motion pass")
        );
        assert_eq!(third.get("kind").and_then(Value::as_str), Some("video"));
        assert_eq!(
            third.get("mimeType").and_then(Value::as_str),
            Some("video/mp4")
        );

        let Some(blob_id) = first.get("attachmentId").and_then(Value::as_str) else {
            panic!("expected attachmentId");
        };
        let (_, bytes) = ok_or_panic(store.read_blob_bytes(blob_id).await, "read blob");
        assert_eq!(bytes, b"\x89PNG\r\n\x1a\npng-data");
        db.close().await;
    }

    #[tokio::test]
    async fn refused_media_leaves_no_files_and_long_results_drop_optional_fields() {
        let (data_dir, proj_dir, db, store, thread_id, project_id) = setup().await;
        ok_or_panic(
            std::fs::write(proj_dir.path().join("a.png"), b"\x89PNG\r\n\x1a\na"),
            "write png",
        );
        let stored_files =
            || match std::fs::read_dir(data_dir.path().join("blobs").join(&thread_id)) {
                Ok(entries) => entries.count(),
                Err(_) => 0,
            };
        let send = async |message: String, media: Value| {
            send_to_user_with_store(
                &store,
                &thread_id,
                &project_id,
                &json!({ "message": message, "media": media }),
            )
            .await
        };

        expect_err(send("x".to_string(), json!(["a.png", "missing.png"])).await);
        assert_eq!(stored_files(), 0);
        // 4,000 three-byte characters leave no room for any media.
        expect_err(send("\u{3042}".repeat(4_000), json!(["a.png"])).await);
        assert_eq!(stored_files(), 0);

        let captioned = json!({ "path": "a.png", "caption": "c".repeat(300) });
        let sent =
            expect_ok(send("m".repeat(4_000), json!(vec![captioned; MAX_MEDIA_ITEMS])).await);
        assert!(sent.to_string().len() <= MAX_MEDIA_RESULT_BYTES);
        let Some(media) = sent.get("sentMedia").and_then(Value::as_array) else {
            panic!("expected sentMedia array");
        };
        assert_eq!(media.len(), MAX_MEDIA_ITEMS);
        assert!(
            media
                .iter()
                .all(|entry| entry.get("attachmentId").is_some())
        );
        assert_eq!(stored_files(), MAX_MEDIA_ITEMS);
        db.close().await;
    }

    #[tokio::test]
    async fn rejects_missing_svg_and_too_many_media_items() {
        let (_data_dir, proj_dir, db, store, thread_id, project_id) = setup().await;
        let svg = proj_dir.path().join("bad.svg");
        ok_or_panic(std::fs::write(&svg, b"<svg onload=alert(1)/>"), "write svg");

        let missing_err = expect_err(
            send_to_user_with_store(
                &store,
                &thread_id,
                &project_id,
                &json!({ "message": "x", "media": ["missing.png"] }),
            )
            .await,
        );
        assert!(missing_err.contains("missing.png"));

        let svg_err = expect_err(
            send_to_user_with_store(
                &store,
                &thread_id,
                &project_id,
                &json!({ "message": "x", "media": ["bad.svg"] }),
            )
            .await,
        );
        assert!(svg_err.contains("bad.svg"));

        // Pictures in the same container as MP4 would show up as a video that never plays.
        for (name, brand) in [("photo.heic", b"heic"), ("photo.avif", b"avif")] {
            let mut bytes = b"\x00\x00\x00\x18ftyp".to_vec();
            bytes.extend_from_slice(brand);
            bytes.extend_from_slice(b"\x00\x00\x00\x00");
            ok_or_panic(
                std::fs::write(proj_dir.path().join(name), bytes),
                "write picture",
            );
            let err = expect_err(
                send_to_user_with_store(
                    &store,
                    &thread_id,
                    &project_id,
                    &json!({ "message": "x", "media": [name] }),
                )
                .await,
            );
            assert!(err.contains("not a supported"), "{err}");
        }

        let too_many: Vec<String> = (0..=MAX_MEDIA_ITEMS).map(|i| format!("a{i}.png")).collect();
        let limit_err = expect_err(
            send_to_user_with_store(
                &store,
                &thread_id,
                &project_id,
                &json!({ "message": "x", "media": too_many }),
            )
            .await,
        );
        assert!(limit_err.contains(&MAX_MEDIA_ITEMS.to_string()));

        db.close().await;
    }
}
