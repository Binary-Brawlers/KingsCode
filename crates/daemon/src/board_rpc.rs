//! WebSocket RPC handlers for persistent Excalidraw boards (`boards.*`).
//!
//! All board mutations persist to SQLite + immutable managed blobs first and only broadcast
//! `ServerFrame::TopicEvent { topic: "boards", .. }` after commit. Preview URLs are minted via
//! `boards.previewUrl` under `orchestration:read` so read-only clients can load thumbnails.

use std::pin::Pin;
use std::sync::Arc;

use base64::Engine;
use kingscode_core::{
    BOARD_MAX_PREVIEW_BYTES, CoreError, NewBoardRecord, UpdateBoardRecord, default_empty_scene_json,
};
use kingscode_protocol::{
    BoardAckSharedInput, BoardCreateInput, BoardDeleteInput, BoardDeleteResult,
    BoardExportFileInput, BoardExportFileResult, BoardGetInput, BoardGetResult, BoardListInput,
    BoardListResult, BoardMutationResult, BoardPreviewUrlInput, BoardPreviewUrlResult,
    BoardRevertAgentBaselineInput, BoardSetPreviewInput, BoardSourceKind, BoardSubscribeResult,
    BoardTopicEvent, BoardUpdateInput, BoardUpdatedBy, RpcError, ServerFrame,
};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::DaemonState;
use crate::ws::{ConnectionSubscriptions, WsOutbound};

pub const TOPIC_BOARDS: &str = "boards";

pub fn handles(method: &str) -> bool {
    method.starts_with("boards.")
}

pub(crate) fn publish_board_event(state: &DaemonState, event: BoardTopicEvent) {
    let _ = state.board_events.send(event);
}

fn parse<T: DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    match serde_json::from_value(params) {
        Ok(parsed) => Ok(parsed),
        Err(err) => Err(RpcError {
            code: "invalid_params".to_string(),
            message: format!("Invalid board RPC params: {err}"),
        }),
    }
}

fn serialize<T: Serialize>(value: T) -> Result<Value, RpcError> {
    match serde_json::to_value(value) {
        Ok(val) => Ok(val),
        Err(err) => Err(RpcError {
            code: "internal_error".to_string(),
            message: format!("Failed to serialize board RPC result: {err}"),
        }),
    }
}

fn invalid_params(message: impl Into<String>) -> RpcError {
    RpcError {
        code: "invalid_params".to_string(),
        message: message.into(),
    }
}

fn internal(message: impl Into<String>) -> RpcError {
    RpcError {
        code: "internal_error".to_string(),
        message: message.into(),
    }
}

fn map_store_error(err: CoreError) -> RpcError {
    let code = match err {
        CoreError::NotFound(_) => "not_found",
        CoreError::InvalidInput(_) | CoreError::InvalidState(_) => "invalid_params",
        CoreError::RevisionConflict(_) => "revision_conflict",
        CoreError::AlreadyClaimed(_)
        | CoreError::RequestIdReused(_)
        | CoreError::ScheduledDeliveryAlreadyStarted(_)
        | CoreError::ScheduledPermissionLoosened
        | CoreError::ScheduledAccessRevoked => "invalid_params",
        CoreError::Database(_) | CoreError::Io(_) | CoreError::Serialization(_) => "internal_error",
    };
    RpcError {
        code: code.to_string(),
        message: err.to_string(),
    }
}

/// Validates that `cwd` matches a registered project root or thread workspace before exporting.
async fn verify_export_cwd(
    state: &Arc<DaemonState>,
    project_id: &str,
    cwd: &str,
) -> Result<(), RpcError> {
    let project = match state.store.get_project(project_id).await {
        Ok(project) => project,
        Err(err) => return Err(map_store_error(err)),
    };
    if project.root_path == cwd {
        return Ok(());
    }
    let threads = match state.store.list_threads(Some(project_id), true).await {
        Ok(threads) => threads,
        Err(err) => return Err(map_store_error(err)),
    };
    for thread in threads {
        if thread.worktree_path.as_deref() == Some(cwd) {
            return Ok(());
        }
    }
    Err(invalid_params(
        "Export workspace path does not belong to the board's project.",
    ))
}

/// Runs a `boards.*` request.
///
/// Boxed here, outside an async function: these futures are large, and the app's dispatcher would
/// hold room for them on the stack of every request. Windows overflows it otherwise.
pub(crate) fn dispatch<'a>(
    state: &'a Arc<DaemonState>,
    method: &'a str,
    params: Value,
    reply_tx: &'a mpsc::WeakSender<WsOutbound>,
    req_seq: u64,
    subs: &'a ConnectionSubscriptions,
) -> Pin<Box<dyn Future<Output = Result<Value, RpcError>> + Send + 'a>> {
    Box::pin(run(state, method, params, reply_tx, req_seq, subs))
}

async fn run(
    state: &Arc<DaemonState>,
    method: &str,
    params: Value,
    reply_tx: &mpsc::WeakSender<WsOutbound>,
    req_seq: u64,
    subs: &ConnectionSubscriptions,
) -> Result<Value, RpcError> {
    match method {
        "boards.list" => {
            let input: BoardListInput = match parse(params) {
                Ok(i) => i,
                Err(err) => return Err(err),
            };
            let boards = match state
                .store
                .list_boards(
                    &input.project_id,
                    input.thread_id.as_deref(),
                    matches!(input.include_archived, Some(true)),
                )
                .await
            {
                Ok(boards) => boards,
                Err(err) => return Err(map_store_error(err)),
            };
            serialize(BoardListResult { boards })
        }
        "boards.get" => {
            let input: BoardGetInput = match parse(params) {
                Ok(i) => i,
                Err(err) => return Err(err),
            };
            let detail = match state
                .store
                .get_board_detail(&input.board_id, matches!(input.include_baseline, Some(true)))
                .await
            {
                Ok(detail) => detail,
                Err(err) => return Err(map_store_error(err)),
            };
            serialize(BoardGetResult { detail })
        }
        "boards.create" => {
            let input: BoardCreateInput = match parse(params) {
                Ok(i) => i,
                Err(err) => return Err(err),
            };
            if let Err(err) = state.store.get_project(&input.project_id).await {
                return Err(map_store_error(err));
            }
            let mut thread_id = input.thread_id;
            if let Some(ref tid) = thread_id {
                match state.store.get_thread(tid).await {
                    Ok(thread) if thread.project_id == input.project_id => {}
                    // A draft thread exists only in the client until its first message.
                    Err(CoreError::NotFound(_)) => thread_id = None,
                    Ok(_) => {
                        return Err(invalid_params(
                            "Thread does not belong to the specified project.",
                        ));
                    }
                    Err(err) => return Err(map_store_error(err)),
                }
            }
            let scene_json = match input.scene_json {
                Some(val) => val,
                None => default_empty_scene_json(),
            };
            let board = match state
                .store
                .create_board(NewBoardRecord {
                    project_id: input.project_id,
                    thread_id,
                    title: input.title,
                    source_kind: match input.source_kind {
                        Some(k) => k,
                        None => BoardSourceKind::Scratchpad,
                    },
                    scene_json,
                    pending_spec_json: None,
                    set_as_agent_baseline: false,
                })
                .await
            {
                Ok(board) => board,
                Err(err) => return Err(map_store_error(err)),
            };
            publish_board_event(
                state,
                BoardTopicEvent::Created {
                    board: board.clone(),
                    updated_by: BoardUpdatedBy::User,
                },
            );
            serialize(BoardMutationResult { board })
        }
        "boards.update" => {
            let input: BoardUpdateInput = match parse(params) {
                Ok(i) => i,
                Err(err) => return Err(err),
            };
            let pending_spec_update = if matches!(input.clear_pending_spec, Some(true)) {
                Some(None)
            } else {
                None
            };
            // A client drawing the agent's spec for the first time finishes the agent's version; it is
            // not a user edit.
            let draws_agent_spec = pending_spec_update.is_some()
                && input.scene_json.is_some()
                && match state.store.get_board_summary(&input.board_id).await {
                    Ok(board) => board.has_pending_spec,
                    Err(err) => return Err(map_store_error(err)),
                };
            let board = match state
                .store
                .update_board(UpdateBoardRecord {
                    board_id: input.board_id,
                    expected_revision: input.expected_revision,
                    title: input.title,
                    scene_json: input.scene_json,
                    pending_spec_json: pending_spec_update,
                    archived: input.archived,
                    update_agent_baseline: draws_agent_spec,
                })
                .await
            {
                Ok(board) => board,
                Err(err) => return Err(map_store_error(err)),
            };
            publish_board_event(
                state,
                BoardTopicEvent::Updated {
                    board: board.clone(),
                    updated_by: BoardUpdatedBy::User,
                },
            );
            serialize(BoardMutationResult { board })
        }
        "boards.setPreview" => {
            let input: BoardSetPreviewInput = match parse(params) {
                Ok(i) => i,
                Err(err) => return Err(err),
            };
            let max_b64 = (BOARD_MAX_PREVIEW_BYTES / 3 + 2) * 4;
            if input.png_base64.is_empty() || input.png_base64.len() > max_b64 {
                return Err(invalid_params("Preview PNG payload is empty or too large."));
            }
            let bytes = match base64::engine::general_purpose::STANDARD.decode(&input.png_base64) {
                Ok(bytes) => bytes,
                Err(err) => return Err(invalid_params(format!("Invalid PNG base64: {err}"))),
            };
            let board = match state
                .store
                .set_board_preview(&input.board_id, input.preview_revision, &bytes)
                .await
            {
                Ok(board) => board,
                Err(err) => return Err(map_store_error(err)),
            };
            publish_board_event(
                state,
                BoardTopicEvent::PreviewUpdated {
                    board_id: board.id.clone(),
                    project_id: board.project_id.clone(),
                    thread_id: board.thread_id.clone(),
                    preview_revision: board.preview_revision,
                },
            );
            serialize(BoardMutationResult { board })
        }
        "boards.ackShared" => {
            let input: BoardAckSharedInput = match parse(params) {
                Ok(i) => i,
                Err(err) => return Err(err),
            };
            let board = match state
                .store
                .ack_board_shared(&input.board_id, input.shared_revision)
                .await
            {
                Ok(board) => board,
                Err(err) => return Err(map_store_error(err)),
            };
            publish_board_event(
                state,
                BoardTopicEvent::Updated {
                    board: board.clone(),
                    updated_by: BoardUpdatedBy::User,
                },
            );
            serialize(BoardMutationResult { board })
        }
        "boards.revertToAgentBaseline" => {
            let input: BoardRevertAgentBaselineInput = match parse(params) {
                Ok(i) => i,
                Err(err) => return Err(err),
            };
            let board = match state
                .store
                .revert_board_to_agent_baseline(&input.board_id, input.expected_revision)
                .await
            {
                Ok(board) => board,
                Err(err) => return Err(map_store_error(err)),
            };
            publish_board_event(
                state,
                BoardTopicEvent::Updated {
                    board: board.clone(),
                    updated_by: BoardUpdatedBy::User,
                },
            );
            serialize(BoardMutationResult { board })
        }
        "boards.delete" => {
            let input: BoardDeleteInput = match parse(params) {
                Ok(i) => i,
                Err(err) => return Err(err),
            };
            let deleted_meta = match state.store.delete_board(&input.board_id).await {
                Ok(meta) => meta,
                Err(err) => return Err(map_store_error(err)),
            };
            let deleted = match deleted_meta {
                Some((project_id, thread_id)) => {
                    publish_board_event(
                        state,
                        BoardTopicEvent::Deleted {
                            board_id: input.board_id,
                            project_id,
                            thread_id,
                        },
                    );
                    true
                }
                None => false,
            };
            serialize(BoardDeleteResult { deleted })
        }
        "boards.previewUrl" => {
            let input: BoardPreviewUrlInput = match parse(params) {
                Ok(i) => i,
                Err(err) => return Err(err),
            };
            let info = match state.store.get_board_preview_blob_info(&input.board_id).await {
                Ok(Some(info)) => info,
                Ok(None) => {
                    return Err(RpcError {
                        code: "not_found".to_string(),
                        message: "Board does not have a cached preview image yet.".to_string(),
                    });
                }
                Err(err) => return Err(map_store_error(err)),
            };
            let token = match crate::http::mint_random_token() {
                Ok(t) => t,
                Err(msg) => return Err(internal(msg)),
            };
            let file_name = format!("board-{}-r{}.png", info.board_id, info.preview_revision);
            let safe_name = crate::http::sanitize_url_filename(&file_name);
            let now_ms = crate::http::now_epoch_ms();
            let expires_at_ms = now_ms.saturating_add(crate::http::CAPABILITY_TOKEN_TTL_MS);
            crate::http::insert_capability_token(
                &mut state.asset_tokens.lock(),
                token.clone(),
                crate::http::AssetAccessToken {
                    target: crate::http::AssetTarget::Blob {
                        blob_id: info.preview_blob_id,
                    },
                    file_name,
                    mime_type: Some("image/png".to_string()),
                    disposition: Some("inline".to_string()),
                    expires_at_ms,
                },
                now_ms,
            );
            serialize(BoardPreviewUrlResult {
                relative_url: format!("/api/assets/{token}/{safe_name}"),
                expires_at_ms,
                preview_revision: info.preview_revision,
            })
        }
        "boards.exportFile" => {
            let input: BoardExportFileInput = match parse(params) {
                Ok(i) => i,
                Err(err) => return Err(err),
            };
            if !input.relative_path.to_ascii_lowercase().ends_with(".excalidraw")
                && !input
                    .relative_path
                    .to_ascii_lowercase()
                    .ends_with(".excalidraw.json")
            {
                return Err(invalid_params(
                    "Export path must end with `.excalidraw` or `.excalidraw.json`.",
                ));
            }
            let detail = match state.store.get_board_detail(&input.board_id, false).await {
                Ok(detail) => detail,
                Err(err) => return Err(map_store_error(err)),
            };
            if crate::mcp::tools::board::is_undrawn_mermaid(detail.pending_spec_json.as_ref()) {
                return Err(invalid_params("Open the board once before saving it to a file."));
            }
            if let Err(err) = verify_export_cwd(state, &detail.board.project_id, &input.cwd).await {
                return Err(err);
            }
            let serialized = match serde_json::to_string_pretty(&detail.scene_json) {
                Ok(text) => text,
                Err(err) => return Err(internal(format!("serialize board JSON: {err}"))),
            };
            let byte_length = match i64::try_from(serialized.len()) {
                Ok(n) => n,
                Err(_) => i64::MAX,
            };
            let cwd = input.cwd;
            let rel_path = input.relative_path;
            let written = match tokio::task::spawn_blocking(move || {
                kingscode_git::workspace_fs::write_file(&cwd, &rel_path, &serialized)
            })
            .await
            {
                Ok(Ok(written)) => written,
                Ok(Err(err)) => return Err(invalid_params(format!("Failed to write file: {err}"))),
                Err(err) => return Err(internal(format!("export task failed: {err}"))),
            };
            serialize(BoardExportFileResult {
                relative_path: written,
                byte_length,
            })
        }
        "boards.subscribe" => {
            if let Some(tx) = reply_tx.upgrade() {
                let mut rx = state.board_events.subscribe();
                let handle = tokio::spawn(async move {
                    loop {
                        let payload = match rx.recv().await {
                            Ok(event) => match serde_json::to_value(event) {
                                Ok(val) => val,
                                Err(_) => continue,
                            },
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                json!({ "kind": "resync" })
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        };
                        let frame = ServerFrame::TopicEvent {
                            topic: TOPIC_BOARDS.to_string(),
                            payload,
                        };
                        if tx.send(WsOutbound::text(frame)).await.is_err() {
                            break;
                        }
                    }
                });
                subs.set_topic_task(TOPIC_BOARDS, handle, req_seq);
            }
            serialize(BoardSubscribeResult { subscribed: true })
        }
        "boards.unsubscribe" => {
            subs.remove_topic_task(TOPIC_BOARDS, req_seq);
            serialize(BoardSubscribeResult { subscribed: false })
        }
        other => Err(internal(format!("no board handler for {other}"))),
    }
}
