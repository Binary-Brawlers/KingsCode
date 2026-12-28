//! KingsCode MCP tools for collaborative Excalidraw boards (`board_*`).
//!
//! Security & scope invariants:
//! - Every tool strictly scopes access to the calling thread's project (`thread.project_id`).
//! - `board_read` returns `ToolResult::OkWithImages` with the cached PNG preview ONLY when
//!   `preview_revision == revision` so agents never reason over stale thumbnails.
//! - `board_export_file` is refused in `InteractionMode::Plan` and enforces workspace confinement.

use base64::Engine;
use kingscode_core::{
    BOARD_MAX_TITLE_CHARS, NewBoardRecord, UpdateBoardRecord, default_empty_scene_json,
};
use kingscode_protocol::{
    BoardSourceKind, BoardTopicEvent, BoardUpdatedBy, InteractionMode,
};
use serde_json::{Value, json};

use super::board_semantic::{
    apply_patch_to_scene, apply_patch_to_spec, diff_scenes_semantic, extract_scene_semantic,
    normalize_and_build_spec_scene, sanitize_raw_elements,
};
use super::{ToolContext, ToolImage, ToolResult, ToolSpec, optional_text, required_text};
use crate::board_rpc::publish_board_event;

const MAX_MERMAID_CHARS: usize = 64_000;
const MAX_PATH_CHARS: usize = 512;
const MAX_LISTED_IDS: usize = 120;

pub(super) fn specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: "board_list",
            description: "List persistent Excalidraw boards in the current project (with revision numbers and whether the user has edited them since the agent's last version).",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "threadOnly": {
                        "type": "boolean",
                        "description": "If true, list only boards scoped to this thread. Default false (lists all active boards in this project).",
                    },
                },
            }),
        },
        ToolSpec {
            name: "board_read",
            description: "Read an Excalidraw board: a summary (shapes, labels, arrows, notes, kingscode:// links), the element ids `board_update` patches take, any user edits since the agent's last baseline, and its rendered PNG preview when up to date.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "boardId": {
                        "type": "string",
                        "description": "ID of the board to read (from board_list, board_create, or user context).",
                        "maxLength": 128,
                    },
                    "includeRaw": {
                        "type": "boolean",
                        "description": "Include raw Excalidraw elements JSON (truncated if large). Default false.",
                    },
                },
                "required": ["boardId"],
            }),
        },
        ToolSpec {
            name: "board_create",
            description: "Create an editable Excalidraw board visible inline in chat and in the Board panel. Provide `spec` (nodes/edges/notes/groups + layout — recommended for clean diagrams), `mermaid` (flowchart/sequence syntax), or raw `elements`.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "title": {
                        "type": "string",
                        "description": "Short descriptive title for the board (up to 200 characters).",
                        "maxLength": BOARD_MAX_TITLE_CHARS,
                    },
                    "scope": {
                        "type": "string",
                        "enum": ["thread", "project"],
                        "description": "Whether the board belongs to this thread (default) or the whole project.",
                    },
                    "spec": {
                        "type": "object",
                        "description": "Structured diagram specification: { layout?: 'TB'|'LR'|'grid', nodes: [{ id, label, shape?: 'rectangle'|'ellipse'|'diamond', group?, color?, link? }], edges?: [{ id?, from, to, label?, style?: 'solid'|'dashed'|'dotted' }], notes?: [{ id?, text, near?, color? }], groups?: [{ id, label }] }.",
                    },
                    "mermaid": {
                        "type": "string",
                        "description": "Safe Mermaid flowchart/graph or sequenceDiagram source (no HTML/URL directives) to materialize as an editable Excalidraw board.",
                    },
                    "elements": {
                        "type": "array",
                        "description": "Optional raw Excalidraw elements array (sanitized; embeddables are stripped).",
                    },
                },
                "required": ["title"],
            }),
        },
        ToolSpec {
            name: "board_update",
            description: "Update an existing Excalidraw board in this project using semantic `patch` operations (addNodes, updateNodes, removeIds, addEdges, addNotes), which keep everything else the user drew, or a full replacement `spec`, `mermaid`, `elements`, or `title`.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "boardId": {
                        "type": "string",
                        "maxLength": 128,
                    },
                    "expectedRevision": {
                        "type": "integer",
                        "description": "Revision from board_read. Required to replace a diagram the user has edited since your version.",
                    },
                    "title": {
                        "type": "string",
                        "maxLength": BOARD_MAX_TITLE_CHARS,
                    },
                    "patch": {
                        "type": "object",
                        "description": "Semantic patch, preferred for boards the user has seen: { addNodes?: [{ id, label, shape?, color?, link? }], updateNodes?: [{ id, label?, shape?, color?, link? }], removeIds?: [id], addEdges?: [{ from, to, label?, style? }], addNotes?: [{ text, near?, color? }] }. Ids come from board_read.",
                    },
                    "spec": {
                        "type": "object",
                        "description": "Replace diagram with a new structured spec.",
                    },
                    "mermaid": {
                        "type": "string",
                        "description": "Replace diagram with Mermaid flowchart/sequence syntax.",
                    },
                    "elements": {
                        "type": "array",
                        "description": "Replace diagram with sanitized raw Excalidraw elements.",
                    },
                },
                "required": ["boardId"],
            }),
        },
        ToolSpec {
            name: "board_export_file",
            description: "Export a board's `.excalidraw` JSON to a relative path inside the current workspace (unavailable in Plan mode).",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "boardId": {
                        "type": "string",
                        "maxLength": 128,
                    },
                    "relativePath": {
                        "type": "string",
                        "description": "Workspace-relative path ending in `.excalidraw` (for example `docs/architecture.excalidraw`).",
                        "maxLength": MAX_PATH_CHARS,
                    },
                },
                "required": ["boardId", "relativePath"],
            }),
        },
    ]
}

/// KingsCode draws Mermaid when a client first opens the board; until then its scene is empty.
pub(crate) const UNDRAWN_MERMAID: &str = "This Mermaid board has not been opened in KingsCode yet, so it has no shapes. Ask the user to open it, or send the diagram as `spec`.";

pub(crate) fn is_undrawn_mermaid(pending_spec: Option<&Value>) -> bool {
    pending_spec
        .and_then(|spec| spec.get("kind"))
        .and_then(Value::as_str)
        == Some("mermaid")
}

async fn caller_thread(ctx: &ToolContext) -> Result<kingscode_protocol::Thread, String> {
    match ctx.state.store.get_thread(&ctx.session.thread_id).await {
        Ok(thread) => Ok(thread),
        Err(err) => Err(format!("Could not load calling thread: {err}")),
    }
}

fn validate_mermaid(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("`mermaid` must not be empty".to_string());
    }
    if trimmed.len() > MAX_MERMAID_CHARS {
        return Err(format!("`mermaid` exceeds {MAX_MERMAID_CHARS} bytes"));
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("%%{")
        || lower.contains("<script")
        || lower.contains("<img")
        || lower.contains("javascript:")
        || lower.contains("data:")
    {
        return Err("`mermaid` contains disallowed directives or markup".to_string());
    }
    Ok(trimmed.to_string())
}

pub(super) async fn board_list(ctx: &ToolContext, args: &Value) -> ToolResult {
    let thread = match caller_thread(ctx).await {
        Ok(t) => t,
        Err(msg) => return ToolResult::Err(msg),
    };
    let thread_only = args.get("threadOnly").and_then(Value::as_bool) == Some(true);
    let boards = match ctx
        .state
        .store
        .list_boards(
            &thread.project_id,
            if thread_only {
                Some(thread.id.as_str())
            } else {
                None
            },
            false,
        )
        .await
    {
        Ok(list) => list,
        Err(err) => return ToolResult::Err(format!("Failed to list boards: {err}")),
    };
    let entries: Vec<Value> = boards
        .into_iter()
        .map(|b| {
            let has_user_edits =
                b.agent_baseline_revision > 0 && b.revision > b.agent_baseline_revision;
            let has_unshared_edits = b.revision > b.last_shared_revision;
            json!({
                "boardId": b.id,
                "title": b.title,
                "sourceKind": b.source_kind,
                "threadId": b.thread_id,
                "revision": b.revision,
                "agentBaselineRevision": b.agent_baseline_revision,
                "lastSharedRevision": b.last_shared_revision,
                "hasUserEdits": has_user_edits,
                "hasUnsharedEdits": has_unshared_edits,
                "updatedAtMs": b.updated_at_ms,
            })
        })
        .collect();
    ToolResult::Ok(json!({ "boards": entries }))
}

pub(super) async fn board_read(ctx: &ToolContext, args: &Value) -> ToolResult {
    let thread = match caller_thread(ctx).await {
        Ok(t) => t,
        Err(msg) => return ToolResult::Err(msg),
    };
    let board_id = match required_text(args, "boardId", 128) {
        Ok(id) => id,
        Err(msg) => return ToolResult::Err(msg),
    };
    let include_raw = args.get("includeRaw").and_then(Value::as_bool) == Some(true);
    let detail = match ctx.state.store.get_board_detail(&board_id, true).await {
        Ok(d) => d,
        Err(err) => return ToolResult::Err(format!("Could not read board: {err}")),
    };
    if detail.board.project_id != thread.project_id {
        return ToolResult::Err("Access denied: board belongs to a different project.".to_string());
    }

    let semantic = extract_scene_semantic(&detail.scene_json, &detail.board.title);
    let diff_since_agent_baseline = match detail.agent_baseline_json.as_ref() {
        Some(baseline) if detail.board.revision > detail.board.agent_baseline_revision => {
            Some(diff_scenes_semantic(
                baseline,
                &detail.scene_json,
                &detail.board.title,
            ))
        }
        _ => None,
    };

    let mut payload = json!({
        "boardId": detail.board.id,
        "title": detail.board.title,
        "revision": detail.board.revision,
        "agentBaselineRevision": detail.board.agent_baseline_revision,
        "lastSharedRevision": detail.board.last_shared_revision,
        "elementCount": semantic.element_count,
        "summary": semantic.text_summary,
        "shapes": semantic.nodes.iter().take(MAX_LISTED_IDS).map(|(id, kind, label, _)| json!({ "id": id, "type": kind, "label": label })).collect::<Vec<_>>(),
        "connections": semantic.edges.iter().take(MAX_LISTED_IDS).map(|(id, from, to, _)| json!({ "id": id, "from": from, "to": to })).collect::<Vec<_>>(),
        "notes": semantic.notes.iter().take(MAX_LISTED_IDS).map(|(id, text)| json!({ "id": id, "text": text })).collect::<Vec<_>>(),
        "diffSinceAgentBaseline": diff_since_agent_baseline,
        "hasPendingSpec": detail.pending_spec_json.is_some(),
    });
    if include_raw
        && let Some(obj) = payload.as_object_mut()
        && let Some(elements) = detail.scene_json.get("elements").and_then(Value::as_array)
    {
        let capped: Vec<Value> = elements.iter().take(200).cloned().collect();
        obj.insert("elements".to_string(), Value::Array(capped));
    }

    // Only attach cached PNG when it matches the current revision (never stale thumbnails).
    if detail.board.has_preview && detail.board.preview_revision == detail.board.revision
        && let Ok(Some(preview_info)) = ctx.state.store.get_board_preview_blob_info(&board_id).await
        // The user may have saved again since the board was read.
        && preview_info.preview_revision == detail.board.revision
        && let Ok((_, png_bytes)) = ctx
            .state
            .store
            .read_blob_bytes(&preview_info.preview_blob_id)
            .await
    {
        let encoded = base64::engine::general_purpose::STANDARD.encode(png_bytes);
        return ToolResult::OkWithImages {
            value: payload,
            images: vec![ToolImage {
                mime_type: "image/png",
                data: encoded,
            }],
        };
    }

    ToolResult::Ok(payload)
}

pub(super) async fn board_create(ctx: &ToolContext, args: &Value) -> ToolResult {
    let thread = match caller_thread(ctx).await {
        Ok(t) => t,
        Err(msg) => return ToolResult::Err(msg),
    };
    let title = match required_text(args, "title", BOARD_MAX_TITLE_CHARS) {
        Ok(t) => t,
        Err(msg) => return ToolResult::Err(msg),
    };
    let scope = match optional_text(args, "scope", 16) {
        Ok(Some(s)) => s,
        Ok(None) => "thread".to_string(),
        Err(msg) => return ToolResult::Err(msg),
    };
    let thread_id = match scope.as_str() {
        "project" => None,
        "thread" => Some(thread.id.clone()),
        other => {
            return ToolResult::Err(format!(
                "Invalid `scope` '{other}': expected 'thread' or 'project'"
            ));
        }
    };

    let (scene_json, pending_spec_json, element_count) =
        if let Some(spec) = args.get("spec").filter(|v| !v.is_null()) {
            match normalize_and_build_spec_scene(spec) {
                Ok((norm_spec, fallback_scene, count)) => (fallback_scene, Some(norm_spec), count),
                Err(msg) => return ToolResult::Err(msg),
            }
        } else if let Some(mermaid_raw) = args.get("mermaid").and_then(Value::as_str) {
            let mermaid = match validate_mermaid(mermaid_raw) {
                Ok(m) => m,
                Err(msg) => return ToolResult::Err(msg),
            };
            (
                default_empty_scene_json(),
                Some(json!({ "kind": "mermaid", "source": mermaid })),
                0,
            )
        } else if let Some(elements_arr) = args.get("elements").and_then(Value::as_array) {
            let clean = match sanitize_raw_elements(elements_arr) {
                Ok(els) => els,
                Err(msg) => return ToolResult::Err(msg),
            };
            let count = clean.len();
            (
                json!({
                    "type": "excalidraw",
                    "version": 2,
                    "source": "kingscode",
                    "elements": clean,
                    "appState": { "viewBackgroundColor": "#ffffff" },
                    "files": {}
                }),
                None,
                count,
            )
        } else {
            (default_empty_scene_json(), None, 0)
        };

    let board = match ctx
        .state
        .store
        .create_board(NewBoardRecord {
            project_id: thread.project_id.clone(),
            thread_id: thread_id.clone(),
            title,
            source_kind: BoardSourceKind::Agent,
            scene_json,
            pending_spec_json,
            set_as_agent_baseline: true,
        })
        .await
    {
        Ok(board) => board,
        Err(err) => return ToolResult::Err(format!("Failed to create board: {err}")),
    };

    publish_board_event(
        &ctx.state,
        BoardTopicEvent::Created {
            board: board.clone(),
            updated_by: BoardUpdatedBy::Agent,
        },
    );

    ToolResult::Ok(json!({
        "board": {
            "boardId": board.id,
            "title": board.title,
            "revision": board.revision,
            "elementCount": element_count,
            "projectId": board.project_id,
            "threadId": board.thread_id,
            "sourceKind": board.source_kind,
        }
    }))
}

pub(super) async fn board_update(ctx: &ToolContext, args: &Value) -> ToolResult {
    let thread = match caller_thread(ctx).await {
        Ok(t) => t,
        Err(msg) => return ToolResult::Err(msg),
    };
    let board_id = match required_text(args, "boardId", 128) {
        Ok(id) => id,
        Err(msg) => return ToolResult::Err(msg),
    };
    let title = match optional_text(args, "title", BOARD_MAX_TITLE_CHARS) {
        Ok(t) => t,
        Err(msg) => return ToolResult::Err(msg),
    };

    let existing = match ctx.state.store.get_board_detail(&board_id, false).await {
        Ok(d) => d,
        Err(err) => return ToolResult::Err(format!("Could not load board: {err}")),
    };
    if existing.board.project_id != thread.project_id {
        return ToolResult::Err("Access denied: board belongs to a different project.".to_string());
    }

    let revision = existing.board.revision;
    let expected = args.get("expectedRevision").and_then(Value::as_i64);
    if let Some(expected) = expected
        && expected != revision
    {
        return ToolResult::Err(format!(
            "The board is now at revision {revision}, not {expected}. Read it again with board_read."
        ));
    }
    let replaces_diagram = args.get("patch").is_none_or(Value::is_null)
        && ["spec", "mermaid", "elements"]
            .iter()
            .any(|key| args.get(key).is_some_and(|v| !v.is_null()));
    if replaces_diagram && expected.is_none() && revision > existing.board.agent_baseline_revision {
        return ToolResult::Err(format!(
            "The user changed this board since your version. Read it with board_read, then use `patch` to keep their edits, or pass `expectedRevision`: {revision} to replace them."
        ));
    }

    let (next_scene, next_pending_spec, element_count) =
        if let Some(patch) = args.get("patch").filter(|v| !v.is_null()) {
            let pending_kind = existing
                .pending_spec_json
                .as_ref()
                .and_then(|spec| spec.get("kind"))
                .and_then(Value::as_str);
            match (existing.pending_spec_json.as_ref(), pending_kind) {
                // Nobody has opened the board yet, so the spec is still the whole diagram.
                (Some(spec), Some("diagram_spec")) => {
                    let merged = match apply_patch_to_spec(spec, patch) {
                        Ok(m) => m,
                        Err(msg) => return ToolResult::Err(msg),
                    };
                    match normalize_and_build_spec_scene(&merged) {
                        Ok((norm_spec, fallback_scene, count)) => {
                            (Some(fallback_scene), Some(Some(norm_spec)), count)
                        }
                        Err(msg) => return ToolResult::Err(msg),
                    }
                }
                (Some(_), _) => return ToolResult::Err(UNDRAWN_MERMAID.to_string()),
                (None, _) => match apply_patch_to_scene(&existing.scene_json, patch) {
                    Ok((scene, count)) => (Some(scene), None, count),
                    Err(msg) => return ToolResult::Err(msg),
                },
            }
        } else if let Some(spec) = args.get("spec").filter(|v| !v.is_null()) {
            match normalize_and_build_spec_scene(spec) {
                Ok((norm_spec, fallback_scene, count)) => {
                    (Some(fallback_scene), Some(Some(norm_spec)), count)
                }
                Err(msg) => return ToolResult::Err(msg),
            }
        } else if let Some(mermaid_raw) = args.get("mermaid").and_then(Value::as_str) {
            let mermaid = match validate_mermaid(mermaid_raw) {
                Ok(m) => m,
                Err(msg) => return ToolResult::Err(msg),
            };
            (
                Some(default_empty_scene_json()),
                Some(Some(json!({ "kind": "mermaid", "source": mermaid }))),
                0,
            )
        } else if let Some(elements_arr) = args.get("elements").and_then(Value::as_array) {
            let clean = match sanitize_raw_elements(elements_arr) {
                Ok(els) => els,
                Err(msg) => return ToolResult::Err(msg),
            };
            let count = clean.len();
            (
                Some(json!({
                    "type": "excalidraw",
                    "version": 2,
                    "source": "kingscode",
                    "elements": clean,
                    "appState": { "viewBackgroundColor": "#ffffff" },
                    "files": {}
                })),
                Some(None),
                count,
            )
        } else {
            let count = existing
                .scene_json
                .get("elements")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            (None, None, count)
        };

    let updated = match ctx
        .state
        .store
        .update_board(UpdateBoardRecord {
            board_id: existing.board.id.clone(),
            expected_revision: existing.board.revision,
            title,
            // A rename alone must not adopt the user's edits as the agent's version.
            update_agent_baseline: next_scene.is_some()
                || revision == existing.board.agent_baseline_revision,
            scene_json: next_scene,
            pending_spec_json: next_pending_spec,
            archived: None,
        })
        .await
    {
        Ok(b) => b,
        Err(err) => return ToolResult::Err(format!("Failed to update board: {err}")),
    };

    publish_board_event(
        &ctx.state,
        BoardTopicEvent::Updated {
            board: updated.clone(),
            updated_by: BoardUpdatedBy::Agent,
        },
    );

    ToolResult::Ok(json!({
        "board": {
            "boardId": updated.id,
            "title": updated.title,
            "revision": updated.revision,
            "elementCount": element_count,
            "projectId": updated.project_id,
            "threadId": updated.thread_id,
            "sourceKind": updated.source_kind,
        }
    }))
}

pub(super) async fn board_export_file(ctx: &ToolContext, args: &Value) -> ToolResult {
    let thread = match caller_thread(ctx).await {
        Ok(t) => t,
        Err(msg) => return ToolResult::Err(msg),
    };
    if thread.interaction_mode == InteractionMode::Plan {
        return ToolResult::Err(
            "`board_export_file` cannot write workspace files while the thread is in Plan mode."
                .to_string(),
        );
    }
    let board_id = match required_text(args, "boardId", 128) {
        Ok(id) => id,
        Err(msg) => return ToolResult::Err(msg),
    };
    let relative_path = match required_text(args, "relativePath", MAX_PATH_CHARS) {
        Ok(p) => p,
        Err(msg) => return ToolResult::Err(msg),
    };
    if !relative_path.to_ascii_lowercase().ends_with(".excalidraw")
        && !relative_path
            .to_ascii_lowercase()
            .ends_with(".excalidraw.json")
    {
        return ToolResult::Err(
            "`relativePath` must end with `.excalidraw` or `.excalidraw.json`".to_string(),
        );
    }

    let detail = match ctx.state.store.get_board_detail(&board_id, false).await {
        Ok(d) => d,
        Err(err) => return ToolResult::Err(format!("Could not read board: {err}")),
    };
    if detail.board.project_id != thread.project_id {
        return ToolResult::Err("Access denied: board belongs to a different project.".to_string());
    }

    if is_undrawn_mermaid(detail.pending_spec_json.as_ref()) {
        return ToolResult::Err(UNDRAWN_MERMAID.to_string());
    }

    let cwd = match thread.worktree_path {
        Some(path) => path,
        None => match ctx.state.store.get_project(&thread.project_id).await {
            Ok(project) => project.root_path,
            Err(err) => return ToolResult::Err(format!("Could not resolve workspace: {err}")),
        },
    };
    let serialized = match serde_json::to_string_pretty(&detail.scene_json) {
        Ok(s) => s,
        Err(err) => return ToolResult::Err(format!("Failed to serialize board: {err}")),
    };
    let byte_length = serialized.len();
    let written = match tokio::task::spawn_blocking(move || {
        kingscode_git::workspace_fs::write_file(&cwd, &relative_path, &serialized)
    })
    .await
    {
        Ok(Ok(path)) => path,
        Ok(Err(err)) => return ToolResult::Err(format!("Could not write board file: {err}")),
        Err(err) => return ToolResult::Err(format!("Export task failed: {err}")),
    };

    ToolResult::Ok(json!({
        "relativePath": written,
        "byteLength": byte_length,
    }))
}
