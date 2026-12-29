//! Persistent Excalidraw boards backed by SQLite metadata and immutable managed blobs.
//!
//! Blobs owned by boards use `thread_id = None` and kinds prefixed with `board_` (`board_scene`,
//! `board_preview`). `blobs.rs` guards these blobs against unbound-blob GC, explicit upload
//! deletion, and thread-attachment binding so thread deletion can never destroy a board's assets.

use std::time::{SystemTime, UNIX_EPOCH};

use kingscode_protocol::{BoardDetail, BoardSourceKind, BoardSummary};
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::CoreError;
use crate::store::CoreStore;

pub const BOARD_SCENE_BLOB_KIND: &str = "board_scene";
pub const BOARD_PREVIEW_BLOB_KIND: &str = "board_preview";
pub const BOARD_SCENE_MIME_TYPE: &str = "application/vnd.excalidraw+json";
pub const BOARD_PREVIEW_MIME_TYPE: &str = "image/png";
pub const BOARD_MAX_TITLE_CHARS: usize = 200;
pub const BOARD_MAX_SCENE_BYTES: usize = 2 * 1024 * 1024;
pub const BOARD_MAX_PREVIEW_BYTES: usize = 2 * 1024 * 1024;
pub const BOARD_MAX_SPEC_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone)]
pub struct NewBoardRecord {
    pub project_id: String,
    pub thread_id: Option<String>,
    pub title: String,
    pub source_kind: BoardSourceKind,
    pub scene_json: Value,
    pub pending_spec_json: Option<Value>,
    pub set_as_agent_baseline: bool,
}

#[derive(Debug, Clone)]
pub struct UpdateBoardRecord {
    pub board_id: String,
    pub expected_revision: i64,
    pub title: Option<String>,
    pub scene_json: Option<Value>,
    pub pending_spec_json: Option<Option<Value>>,
    pub archived: Option<bool>,
    pub update_agent_baseline: bool,
}

#[derive(Debug, Clone)]
pub struct BoardPreviewBlobInfo {
    pub board_id: String,
    pub project_id: String,
    pub thread_id: Option<String>,
    pub preview_blob_id: String,
    pub preview_revision: i64,
    pub revision: i64,
}

fn now_epoch_ms() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(dur) => match i64::try_from(dur.as_millis()) {
            Ok(ms) => ms,
            Err(_) => i64::MAX,
        },
        Err(_) => 0,
    }
}

pub fn default_empty_scene_json() -> Value {
    json!({
        "type": "excalidraw",
        "version": 2,
        "source": "kingscode",
        "elements": [],
        "appState": {
            "viewBackgroundColor": "#ffffff"
        },
        "files": {}
    })
}

fn validate_title(raw: &str) -> Result<String, CoreError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidInput("board title must not be empty".to_string()));
    }
    if trimmed.chars().count() > BOARD_MAX_TITLE_CHARS {
        return Err(CoreError::InvalidInput(format!(
            "board title exceeds {BOARD_MAX_TITLE_CHARS} characters"
        )));
    }
    Ok(trimmed.to_string())
}

fn serialize_scene_bytes(scene_json: &Value) -> Result<Vec<u8>, CoreError> {
    if !scene_json.is_object() {
        return Err(CoreError::InvalidInput(
            "board scene must be a JSON object".to_string(),
        ));
    }
    let bytes = match serde_json::to_vec(scene_json) {
        Ok(bytes) => bytes,
        Err(err) => {
            return Err(CoreError::Serialization(format!(
                "serialize board scene: {err}"
            )));
        }
    };
    if bytes.len() > BOARD_MAX_SCENE_BYTES {
        return Err(CoreError::InvalidInput(format!(
            "board scene exceeds maximum size of {BOARD_MAX_SCENE_BYTES} bytes"
        )));
    }
    Ok(bytes)
}

fn serialize_spec_text(spec_json: &Value) -> Result<String, CoreError> {
    let text = match serde_json::to_string(spec_json) {
        Ok(text) => text,
        Err(err) => {
            return Err(CoreError::Serialization(format!(
                "serialize board spec: {err}"
            )));
        }
    };
    if text.len() > BOARD_MAX_SPEC_BYTES {
        return Err(CoreError::InvalidInput(format!(
            "board spec exceeds maximum size of {BOARD_MAX_SPEC_BYTES} bytes"
        )));
    }
    Ok(text)
}

struct BoardRowMeta {
    summary: BoardSummary,
    scene_blob_id: String,
    agent_baseline_blob_id: Option<String>,
    preview_blob_id: Option<String>,
    pending_spec_json: Option<String>,
    pending_spec_revision: i64,
}

fn decode_board_row(row: &sqlx::sqlite::SqliteRow) -> Result<BoardRowMeta, CoreError> {
    let id = match row.try_get::<String, _>("id") {
        Ok(v) => v,
        Err(err) => return Err(CoreError::Database(format!("board.id: {err}"))),
    };
    let project_id = match row.try_get::<String, _>("project_id") {
        Ok(v) => v,
        Err(err) => return Err(CoreError::Database(format!("board.project_id: {err}"))),
    };
    let thread_id = match row.try_get::<Option<String>, _>("thread_id") {
        Ok(v) => v,
        Err(err) => return Err(CoreError::Database(format!("board.thread_id: {err}"))),
    };
    let title = match row.try_get::<String, _>("title") {
        Ok(v) => v,
        Err(err) => return Err(CoreError::Database(format!("board.title: {err}"))),
    };
    let source_kind_raw = match row.try_get::<String, _>("source_kind") {
        Ok(v) => v,
        Err(err) => return Err(CoreError::Database(format!("board.source_kind: {err}"))),
    };
    let scene_blob_id = match row.try_get::<String, _>("scene_blob_id") {
        Ok(v) => v,
        Err(err) => return Err(CoreError::Database(format!("board.scene_blob_id: {err}"))),
    };
    let agent_baseline_blob_id = match row.try_get::<Option<String>, _>("agent_baseline_blob_id") {
        Ok(v) => v,
        Err(err) => {
            return Err(CoreError::Database(format!(
                "board.agent_baseline_blob_id: {err}"
            )));
        }
    };
    let preview_blob_id = match row.try_get::<Option<String>, _>("preview_blob_id") {
        Ok(v) => v,
        Err(err) => return Err(CoreError::Database(format!("board.preview_blob_id: {err}"))),
    };
    let pending_spec_json = match row.try_get::<Option<String>, _>("pending_spec_json") {
        Ok(v) => v,
        Err(err) => return Err(CoreError::Database(format!("board.pending_spec_json: {err}"))),
    };
    let pending_spec_revision = match row.try_get::<i64, _>("pending_spec_revision") {
        Ok(v) => v,
        Err(err) => {
            return Err(CoreError::Database(format!(
                "board.pending_spec_revision: {err}"
            )));
        }
    };
    let revision = match row.try_get::<i64, _>("revision") {
        Ok(v) => v,
        Err(err) => return Err(CoreError::Database(format!("board.revision: {err}"))),
    };
    let agent_baseline_revision = match row.try_get::<i64, _>("agent_baseline_revision") {
        Ok(v) => v,
        Err(err) => {
            return Err(CoreError::Database(format!(
                "board.agent_baseline_revision: {err}"
            )));
        }
    };
    let last_shared_revision = match row.try_get::<i64, _>("last_shared_revision") {
        Ok(v) => v,
        Err(err) => {
            return Err(CoreError::Database(format!(
                "board.last_shared_revision: {err}"
            )));
        }
    };
    let preview_revision = match row.try_get::<i64, _>("preview_revision") {
        Ok(v) => v,
        Err(err) => return Err(CoreError::Database(format!("board.preview_revision: {err}"))),
    };
    let archived_int = match row.try_get::<i64, _>("archived") {
        Ok(v) => v,
        Err(err) => return Err(CoreError::Database(format!("board.archived: {err}"))),
    };
    let created_at_ms = match row.try_get::<i64, _>("created_at_ms") {
        Ok(v) => v,
        Err(err) => return Err(CoreError::Database(format!("board.created_at_ms: {err}"))),
    };
    let updated_at_ms = match row.try_get::<i64, _>("updated_at_ms") {
        Ok(v) => v,
        Err(err) => return Err(CoreError::Database(format!("board.updated_at_ms: {err}"))),
    };

    let has_preview = preview_blob_id.is_some();
    let has_pending_spec = pending_spec_json.is_some();

    Ok(BoardRowMeta {
        summary: BoardSummary {
            id,
            project_id,
            thread_id,
            title,
            source_kind: BoardSourceKind::parse_str(&source_kind_raw),
            revision,
            agent_baseline_revision,
            last_shared_revision,
            preview_revision,
            has_preview,
            has_pending_spec,
            archived: archived_int != 0,
            created_at_ms,
            updated_at_ms,
        },
        scene_blob_id,
        agent_baseline_blob_id,
        preview_blob_id,
        pending_spec_json,
        pending_spec_revision,
    })
}

const BOARD_SELECT_COLUMNS: &str = "id, project_id, thread_id, title, source_kind, \
    scene_blob_id, agent_baseline_blob_id, preview_blob_id, pending_spec_json, \
    pending_spec_revision, revision, agent_baseline_revision, last_shared_revision, \
    preview_revision, archived, created_at_ms, updated_at_ms";

impl CoreStore {
    async fn fetch_board_meta(&self, board_id: &str) -> Result<BoardRowMeta, CoreError> {
        let sql = format!("SELECT {BOARD_SELECT_COLUMNS} FROM boards WHERE id = ?");
        let row = match sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(board_id)
            .fetch_optional(self.db().reader())
            .await
        {
            Ok(Some(row)) => row,
            Ok(None) => return Err(CoreError::NotFound(format!("board '{board_id}' not found"))),
            Err(err) => return Err(CoreError::Database(format!("fetch board: {err}"))),
        };
        decode_board_row(&row)
    }

    async fn read_json_blob(&self, blob_id: &str) -> Result<Value, CoreError> {
        let (_, bytes) = match self.read_blob_bytes(blob_id).await {
            Ok(pair) => pair,
            Err(err) => return Err(err),
        };
        match serde_json::from_slice(&bytes) {
            Ok(val) => Ok(val),
            Err(err) => Err(CoreError::Serialization(format!(
                "parse board blob '{blob_id}': {err}"
            ))),
        }
    }

    /// Reclaims a superseded board blob once no `boards` row references it.
    async fn reclaim_unreferenced_board_blob(&self, blob_id: &str) {
        let _ = self.delete_unbound_blob(blob_id).await;
    }

    pub async fn list_boards(
        &self,
        project_id: &str,
        thread_id: Option<&str>,
        include_archived: bool,
    ) -> Result<Vec<BoardSummary>, CoreError> {
        let rows = match (thread_id, include_archived) {
            (Some(tid), true) => {
                let sql = format!(
                    "SELECT {BOARD_SELECT_COLUMNS} FROM boards \
                     WHERE project_id = ? AND thread_id = ? \
                     ORDER BY updated_at_ms DESC"
                );
                sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(project_id)
                    .bind(tid)
                    .fetch_all(self.db().reader())
                    .await
            }
            (Some(tid), false) => {
                let sql = format!(
                    "SELECT {BOARD_SELECT_COLUMNS} FROM boards \
                     WHERE project_id = ? AND thread_id = ? AND archived = 0 \
                     ORDER BY updated_at_ms DESC"
                );
                sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(project_id)
                    .bind(tid)
                    .fetch_all(self.db().reader())
                    .await
            }
            (None, true) => {
                let sql = format!(
                    "SELECT {BOARD_SELECT_COLUMNS} FROM boards \
                     WHERE project_id = ? \
                     ORDER BY updated_at_ms DESC"
                );
                sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(project_id)
                    .fetch_all(self.db().reader())
                    .await
            }
            (None, false) => {
                let sql = format!(
                    "SELECT {BOARD_SELECT_COLUMNS} FROM boards \
                     WHERE project_id = ? AND archived = 0 \
                     ORDER BY updated_at_ms DESC"
                );
                sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(project_id)
                    .fetch_all(self.db().reader())
                    .await
            }
        };
        let rows = match rows {
            Ok(rows) => rows,
            Err(err) => return Err(CoreError::Database(format!("list boards: {err}"))),
        };
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            match decode_board_row(row) {
                Ok(meta) => out.push(meta.summary),
                Err(err) => return Err(err),
            }
        }
        Ok(out)
    }

    pub async fn get_board_summary(&self, board_id: &str) -> Result<BoardSummary, CoreError> {
        match self.fetch_board_meta(board_id).await {
            Ok(meta) => Ok(meta.summary),
            Err(err) => Err(err),
        }
    }

    pub async fn get_board_detail(
        &self,
        board_id: &str,
        include_baseline: bool,
    ) -> Result<BoardDetail, CoreError> {
        // A save can replace and reclaim a scene between reading its row and its blob.
        for _ in 0..4 {
            match self.read_board_detail(board_id, include_baseline).await {
                Err(CoreError::NotFound(_)) => {}
                result => return result,
            }
        }
        self.read_board_detail(board_id, include_baseline).await
    }

    async fn read_board_detail(
        &self,
        board_id: &str,
        include_baseline: bool,
    ) -> Result<BoardDetail, CoreError> {
        let meta = match self.fetch_board_meta(board_id).await {
            Ok(meta) => meta,
            Err(err) => return Err(err),
        };
        let scene_json = match self.read_json_blob(&meta.scene_blob_id).await {
            Ok(val) => val,
            Err(err) => return Err(err),
        };
        let agent_baseline_json = if include_baseline {
            match meta.agent_baseline_blob_id.as_deref() {
                Some(blob_id) => match self.read_json_blob(blob_id).await {
                    Ok(val) => Some(val),
                    Err(err) => return Err(err),
                },
                None => None,
            }
        } else {
            None
        };
        let pending_spec_json = match meta.pending_spec_json.as_deref() {
            Some(raw) => serde_json::from_str::<Value>(raw).ok(),
            None => None,
        };
        Ok(BoardDetail {
            board: meta.summary,
            scene_json,
            agent_baseline_json,
            pending_spec_json,
            pending_spec_revision: meta.pending_spec_revision,
        })
    }

    pub async fn get_board_preview_blob_info(
        &self,
        board_id: &str,
    ) -> Result<Option<BoardPreviewBlobInfo>, CoreError> {
        let meta = match self.fetch_board_meta(board_id).await {
            Ok(meta) => meta,
            Err(err) => return Err(err),
        };
        let Some(preview_blob_id) = meta.preview_blob_id else {
            return Ok(None);
        };
        Ok(Some(BoardPreviewBlobInfo {
            board_id: meta.summary.id,
            project_id: meta.summary.project_id,
            thread_id: meta.summary.thread_id,
            preview_blob_id,
            preview_revision: meta.summary.preview_revision,
            revision: meta.summary.revision,
        }))
    }

    pub async fn create_board(&self, input: NewBoardRecord) -> Result<BoardSummary, CoreError> {
        let title = match validate_title(&input.title) {
            Ok(title) => title,
            Err(err) => return Err(err),
        };
        let scene_bytes = match serialize_scene_bytes(&input.scene_json) {
            Ok(bytes) => bytes,
            Err(err) => return Err(err),
        };
        let pending_spec_text = match input.pending_spec_json.as_ref() {
            Some(spec) => match serialize_spec_text(spec) {
                Ok(text) => Some(text),
                Err(err) => return Err(err),
            },
            None => None,
        };

        // Stage immutable blob BEFORE touching SQLite.
        let scene_blob = match self
            .store_blob(
                None,
                BOARD_SCENE_BLOB_KIND,
                BOARD_SCENE_MIME_TYPE,
                &scene_bytes,
            )
            .await
        {
            Ok(rec) => rec,
            Err(err) => return Err(err),
        };

        let board_id = format!("brd_{}", Uuid::new_v4().simple());
        let now_ms = now_epoch_ms();
        let revision: i64 = 1;
        let agent_baseline_blob_id = if input.set_as_agent_baseline {
            Some(scene_blob.id.clone())
        } else {
            None
        };
        let agent_baseline_revision: i64 = if input.set_as_agent_baseline { 1 } else { 0 };
        let last_shared_revision: i64 = if input.set_as_agent_baseline { 1 } else { 0 };
        let pending_spec_revision: i64 = if pending_spec_text.is_some() { 1 } else { 0 };

        let insert_res = sqlx::query(
            "INSERT INTO boards ( \
                id, project_id, thread_id, title, source_kind, \
                scene_blob_id, agent_baseline_blob_id, preview_blob_id, \
                pending_spec_json, pending_spec_revision, \
                revision, agent_baseline_revision, last_shared_revision, preview_revision, \
                archived, created_at_ms, updated_at_ms \
             ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 0, 0, ?, ?)",
        )
        .bind(&board_id)
        .bind(&input.project_id)
        .bind(&input.thread_id)
        .bind(&title)
        .bind(input.source_kind.as_str())
        .bind(&scene_blob.id)
        .bind(&agent_baseline_blob_id)
        .bind(&pending_spec_text)
        .bind(pending_spec_revision)
        .bind(revision)
        .bind(agent_baseline_revision)
        .bind(last_shared_revision)
        .bind(now_ms)
        .bind(now_ms)
        .execute(self.db().writer())
        .await;

        if let Err(err) = insert_res {
            self.reclaim_unreferenced_board_blob(&scene_blob.id).await;
            return Err(CoreError::Database(format!("insert board: {err}")));
        }

        Ok(BoardSummary {
            id: board_id,
            project_id: input.project_id,
            thread_id: input.thread_id,
            title,
            source_kind: input.source_kind,
            revision,
            agent_baseline_revision,
            last_shared_revision,
            preview_revision: 0,
            has_preview: false,
            has_pending_spec: pending_spec_text.is_some(),
            archived: false,
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
        })
    }

    pub async fn update_board(&self, input: UpdateBoardRecord) -> Result<BoardSummary, CoreError> {
        let existing = match self.fetch_board_meta(&input.board_id).await {
            Ok(meta) => meta,
            Err(err) => return Err(err),
        };
        if existing.summary.revision != input.expected_revision {
            return Err(CoreError::RevisionConflict(format!(
                "board '{}' is at revision {}, expected {}",
                input.board_id, existing.summary.revision, input.expected_revision
            )));
        }

        let next_title = match input.title.as_deref() {
            Some(raw) => match validate_title(raw) {
                Ok(t) => t,
                Err(err) => return Err(err),
            },
            None => existing.summary.title.clone(),
        };

        let staged_scene_blob_id = match input.scene_json.as_ref() {
            Some(scene_json) => {
                let bytes = match serialize_scene_bytes(scene_json) {
                    Ok(bytes) => bytes,
                    Err(err) => return Err(err),
                };
                match self
                    .store_blob(None, BOARD_SCENE_BLOB_KIND, BOARD_SCENE_MIME_TYPE, &bytes)
                    .await
                {
                    Ok(rec) => Some(rec.id),
                    Err(err) => return Err(err),
                }
            }
            None => None,
        };

        let next_revision = existing.summary.revision + 1;
        let next_scene_blob_id = match staged_scene_blob_id.as_ref() {
            Some(id) => id.clone(),
            None => existing.scene_blob_id.clone(),
        };

        let (next_baseline_blob_id, next_baseline_rev, next_shared_rev) =
            if input.update_agent_baseline {
                (
                    Some(next_scene_blob_id.clone()),
                    next_revision,
                    next_revision,
                )
            } else {
                (
                    existing.agent_baseline_blob_id.clone(),
                    existing.summary.agent_baseline_revision,
                    existing.summary.last_shared_revision,
                )
            };

        let (next_pending_spec, next_pending_spec_rev) = match input.pending_spec_json {
            Some(Some(spec_val)) => {
                let text = match serialize_spec_text(&spec_val) {
                    Ok(text) => text,
                    Err(err) => {
                        if let Some(ref staged) = staged_scene_blob_id {
                            self.reclaim_unreferenced_board_blob(staged).await;
                        }
                        return Err(err);
                    }
                };
                (Some(text), next_revision)
            }
            Some(None) => (None, 0),
            None => (existing.pending_spec_json.clone(), existing.pending_spec_revision),
        };

        let next_archived = match input.archived {
            Some(v) => v,
            None => existing.summary.archived,
        };
        let now_ms = now_epoch_ms();

        let update_res = sqlx::query(
            "UPDATE boards \
             SET title = ?, scene_blob_id = ?, agent_baseline_blob_id = ?, \
                 pending_spec_json = ?, pending_spec_revision = ?, \
                 revision = ?, agent_baseline_revision = ?, \
                 last_shared_revision = MAX(last_shared_revision, ?), \
                 archived = ?, updated_at_ms = ? \
             WHERE id = ? AND revision = ?",
        )
        .bind(&next_title)
        .bind(&next_scene_blob_id)
        .bind(&next_baseline_blob_id)
        .bind(&next_pending_spec)
        .bind(next_pending_spec_rev)
        .bind(next_revision)
        .bind(next_baseline_rev)
        .bind(next_shared_rev)
        .bind(if next_archived { 1_i64 } else { 0_i64 })
        .bind(now_ms)
        .bind(&input.board_id)
        .bind(input.expected_revision)
        .execute(self.db().writer())
        .await;

        let res = match update_res {
            Ok(res) => res,
            Err(err) => {
                if let Some(ref staged) = staged_scene_blob_id {
                    self.reclaim_unreferenced_board_blob(staged).await;
                }
                return Err(CoreError::Database(format!("update board: {err}")));
            }
        };

        if res.rows_affected() == 0 {
            if let Some(ref staged) = staged_scene_blob_id {
                self.reclaim_unreferenced_board_blob(staged).await;
            }
            return Err(CoreError::RevisionConflict(format!(
                "board '{}' changed concurrently before revision {} could commit",
                input.board_id, input.expected_revision
            )));
        }

        // Reclaim superseded blobs now that the transaction committed.
        if existing.scene_blob_id != next_scene_blob_id {
            self.reclaim_unreferenced_board_blob(&existing.scene_blob_id)
                .await;
        }
        if let Some(ref old_baseline) = existing.agent_baseline_blob_id
            && next_baseline_blob_id.as_deref() != Some(old_baseline.as_str())
        {
            self.reclaim_unreferenced_board_blob(old_baseline).await;
        }

        Ok(BoardSummary {
            id: existing.summary.id,
            project_id: existing.summary.project_id,
            thread_id: existing.summary.thread_id,
            title: next_title,
            source_kind: existing.summary.source_kind,
            revision: next_revision,
            agent_baseline_revision: next_baseline_rev,
            last_shared_revision: next_shared_rev,
            preview_revision: existing.summary.preview_revision,
            has_preview: existing.summary.has_preview,
            has_pending_spec: next_pending_spec.is_some(),
            archived: next_archived,
            created_at_ms: existing.summary.created_at_ms,
            updated_at_ms: now_ms,
        })
    }

    pub async fn set_board_preview(
        &self,
        board_id: &str,
        preview_revision: i64,
        png_bytes: &[u8],
    ) -> Result<BoardSummary, CoreError> {
        if png_bytes.is_empty() || png_bytes.len() > BOARD_MAX_PREVIEW_BYTES {
            return Err(CoreError::InvalidInput(format!(
                "board preview PNG must be 1..={BOARD_MAX_PREVIEW_BYTES} bytes"
            )));
        }
        // Verify PNG magic signature.
        let png_sig: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        let header_ok = png_bytes.get(..8) == Some(&png_sig);
        if !header_ok {
            return Err(CoreError::InvalidInput(
                "board preview must be a valid PNG image".to_string(),
            ));
        }

        let existing = match self.fetch_board_meta(board_id).await {
            Ok(meta) => meta,
            Err(err) => return Err(err),
        };
        if preview_revision < 1 || preview_revision > existing.summary.revision {
            return Err(CoreError::InvalidInput(format!(
                "preview revision {preview_revision} is out of range for board revision {}",
                existing.summary.revision
            )));
        }
        if preview_revision < existing.summary.preview_revision {
            // Stale render arrived late; keep newer preview.
            return Ok(existing.summary);
        }

        let staged = match self
            .store_blob(
                None,
                BOARD_PREVIEW_BLOB_KIND,
                BOARD_PREVIEW_MIME_TYPE,
                png_bytes,
            )
            .await
        {
            Ok(rec) => rec,
            Err(err) => return Err(err),
        };

        let update_res = sqlx::query(
            "UPDATE boards SET preview_blob_id = ?, preview_revision = ? \
             WHERE id = ? AND preview_revision <= ? AND revision >= ?",
        )
        .bind(&staged.id)
        .bind(preview_revision)
        .bind(board_id)
        .bind(preview_revision)
        .bind(preview_revision)
        .execute(self.db().writer())
        .await;

        let res = match update_res {
            Ok(res) => res,
            Err(err) => {
                self.reclaim_unreferenced_board_blob(&staged.id).await;
                return Err(CoreError::Database(format!("set board preview: {err}")));
            }
        };

        if res.rows_affected() == 0 {
            self.reclaim_unreferenced_board_blob(&staged.id).await;
            return self.get_board_summary(board_id).await;
        }

        if let Some(ref old_preview) = existing.preview_blob_id
            && old_preview != &staged.id
        {
            self.reclaim_unreferenced_board_blob(old_preview).await;
        }

        self.get_board_summary(board_id).await
    }

    pub async fn ack_board_shared(
        &self,
        board_id: &str,
        shared_revision: i64,
    ) -> Result<BoardSummary, CoreError> {
        let existing = match self.fetch_board_meta(board_id).await {
            Ok(meta) => meta,
            Err(err) => return Err(err),
        };
        if shared_revision < 0 || shared_revision > existing.summary.revision {
            return Err(CoreError::InvalidInput(format!(
                "shared revision {shared_revision} exceeds board revision {}",
                existing.summary.revision
            )));
        }
        let acked = sqlx::query(
            "UPDATE boards SET last_shared_revision = MAX(last_shared_revision, ?) WHERE id = ?",
        )
        .bind(shared_revision)
        .bind(board_id)
        .execute(self.db().writer())
        .await;
        if let Err(err) = acked {
            return Err(CoreError::Database(format!("ack board shared: {err}")));
        }
        self.get_board_summary(board_id).await
    }

    pub async fn revert_board_to_agent_baseline(
        &self,
        board_id: &str,
        expected_revision: i64,
    ) -> Result<BoardSummary, CoreError> {
        let existing = match self.fetch_board_meta(board_id).await {
            Ok(meta) => meta,
            Err(err) => return Err(err),
        };
        if existing.summary.revision != expected_revision {
            return Err(CoreError::RevisionConflict(format!(
                "board '{board_id}' is at revision {}, expected {expected_revision}",
                existing.summary.revision
            )));
        }
        let Some(ref baseline_blob_id) = existing.agent_baseline_blob_id else {
            return Err(CoreError::InvalidState(
                "board has no agent baseline to revert to".to_string(),
            ));
        };
        let baseline_json = match self.read_json_blob(baseline_blob_id).await {
            Ok(val) => val,
            Err(err) => return Err(err),
        };
        let updated = match self
            .update_board(UpdateBoardRecord {
                board_id: board_id.to_string(),
                expected_revision,
                title: None,
                scene_json: Some(baseline_json),
                pending_spec_json: Some(None),
                archived: None,
                update_agent_baseline: false,
            })
            .await
        {
            Ok(board) => board,
            Err(err) => return Err(err),
        };
        self.ack_board_shared(board_id, updated.revision).await
    }

    pub async fn delete_board(&self, board_id: &str) -> Result<Option<(String, Option<String>)>, CoreError> {
        let existing = match self.fetch_board_meta(board_id).await {
            Ok(meta) => meta,
            Err(CoreError::NotFound(_)) => return Ok(None),
            Err(err) => return Err(err),
        };
        let res = match sqlx::query("DELETE FROM boards WHERE id = ?")
            .bind(board_id)
            .execute(self.db().writer())
            .await
        {
            Ok(r) => r,
            Err(err) => return Err(CoreError::Database(format!("delete board: {err}"))),
        };
        if res.rows_affected() == 0 {
            return Ok(None);
        }
        self.reclaim_unreferenced_board_blob(&existing.scene_blob_id)
            .await;
        if let Some(ref baseline) = existing.agent_baseline_blob_id {
            self.reclaim_unreferenced_board_blob(baseline).await;
        }
        if let Some(ref preview) = existing.preview_blob_id {
            self.reclaim_unreferenced_board_blob(preview).await;
        }
        Ok(Some((
            existing.summary.project_id,
            existing.summary.thread_id,
        )))
    }
}

#[cfg(test)]
mod tests {
    use kingscode_protocol::{BoardSourceKind, ProjectAddParams, ThreadCreateParams};
    use serde_json::json;
    use tempfile::tempdir;

    use crate::{CoreDb, CoreError, CoreStore};

    use super::{NewBoardRecord, UpdateBoardRecord, default_empty_scene_json};

    async fn setup_store() -> (tempfile::TempDir, CoreStore, String, String) {
        let dir = match tempdir() {
            Ok(d) => d,
            Err(err) => panic!("tempdir: {err}"),
        };
        let db = match CoreDb::open(dir.path()).await {
            Ok(db) => db,
            Err(err) => panic!("open db: {err}"),
        };
        let store = CoreStore::new(db);
        let project = match store
            .add_project(ProjectAddParams {
                id: None,
                root_path: dir.path().to_string_lossy().to_string(),
                name: Some("Test".to_string()),
                setup_script: None,
            })
            .await
        {
            Ok(p) => p,
            Err(err) => panic!("add project: {err}"),
        };
        let thread = match store
            .create_thread(
                ThreadCreateParams {
                    id: None,
                    project_id: project.id.clone(),
                    title: Some("Thread".to_string()),
                    provider: None,
                    provider_agent_id: Some("claude-code".to_string()),
                    model: None,
                    workspace_mode: None,
                    branch: None,
                    base_ref: None,
                    worktree_path: None,
                    runtime_mode: None,
                    interaction_mode: None,
                    start_from_origin: None,
                    worktree_submodules: None,
                    initial_message: None,
                    group: None,
                },
                "claude-code",
            )
            .await
        {
            Ok(t) => t,
            Err(err) => panic!("create thread: {err}"),
        };
        (dir, store, project.id, thread.id)
    }

    #[tokio::test]
    async fn board_blobs_survive_gc_thread_deletion_and_reject_attachment_binding() {
        let (_dir, store, project_id, thread_id) = setup_store().await;

        let created = match store
            .create_board(NewBoardRecord {
                project_id: project_id.clone(),
                thread_id: Some(thread_id.clone()),
                title: "Architecture".to_string(),
                source_kind: BoardSourceKind::Agent,
                scene_json: json!({
                    "type": "excalidraw",
                    "version": 2,
                    "elements": [{"id": "n1", "type": "rectangle", "x": 0, "y": 0}]
                }),
                pending_spec_json: None,
                set_as_agent_baseline: true,
            })
            .await
        {
            Ok(b) => b,
            Err(err) => panic!("create board: {err}"),
        };

        // 1. Unbound blob GC far in the future must NOT delete board blobs.
        let gc_res = store
            .gc_orphaned_blobs(i64::MAX / 2, 1, false)
            .await;
        assert!(gc_res.is_ok());

        // 2. Deleting the thread sets thread_id = NULL on the board and preserves its scene blob.
        let del_thread = store.delete_thread(&thread_id).await;
        assert!(del_thread.is_ok());
        let detail = match store.get_board_detail(&created.id, true).await {
            Ok(d) => d,
            Err(err) => panic!("board should survive thread deletion: {err}"),
        };
        assert_eq!(detail.board.thread_id, None);
        assert!(detail.agent_baseline_json.is_some());

        // 3. Board blobs cannot be bound to a thread as chat attachments.
        let scene_blob_id = match sqlx::query_scalar::<_, String>(
            "SELECT scene_blob_id FROM boards WHERE id = ?",
        )
        .bind(&created.id)
        .fetch_one(store.db().reader())
        .await
        {
            Ok(id) => id,
            Err(err) => panic!("query scene_blob_id: {err}"),
        };
        let bind_err = store.bind_blob_to_thread(&scene_blob_id, "thr_other").await;
        assert!(matches!(bind_err, Err(CoreError::InvalidState(_))));
    }

    #[tokio::test]
    async fn board_revisions_conflicts_preview_and_baseline_revert() {
        let (_dir, store, project_id, thread_id) = setup_store().await;

        let created = match store
            .create_board(NewBoardRecord {
                project_id: project_id.clone(),
                thread_id: Some(thread_id),
                title: "Plan".to_string(),
                source_kind: BoardSourceKind::Agent,
                scene_json: default_empty_scene_json(),
                pending_spec_json: None,
                set_as_agent_baseline: true,
            })
            .await
        {
            Ok(b) => b,
            Err(err) => panic!("create board: {err}"),
        };
        assert_eq!(created.revision, 1);
        assert_eq!(created.agent_baseline_revision, 1);
        assert_eq!(created.last_shared_revision, 1);

        // User edits board -> revision = 2, agent_baseline_revision stays 1, last_shared_revision stays 1.
        let edited = match store
            .update_board(UpdateBoardRecord {
                board_id: created.id.clone(),
                expected_revision: 1,
                title: Some("Plan v2".to_string()),
                scene_json: Some(json!({"type": "excalidraw", "elements": [{"id": "u1", "type": "text", "x": 1, "y": 1}]})),
                pending_spec_json: None,
                archived: None,
                update_agent_baseline: false,
            })
            .await
        {
            Ok(b) => b,
            Err(err) => panic!("update board: {err}"),
        };
        assert_eq!(edited.revision, 2);
        assert_eq!(edited.agent_baseline_revision, 1);
        assert_eq!(edited.last_shared_revision, 1);

        // Stale expected_revision triggers RevisionConflict.
        let conflict = store
            .update_board(UpdateBoardRecord {
                board_id: created.id.clone(),
                expected_revision: 1,
                title: Some("Stale".to_string()),
                scene_json: None,
                pending_spec_json: None,
                archived: None,
                update_agent_baseline: false,
            })
            .await;
        assert!(matches!(conflict, Err(CoreError::RevisionConflict(_))));

        // Ack shared advances last_shared_revision without moving agent_baseline_revision.
        let shared = match store.ack_board_shared(&created.id, 2).await {
            Ok(b) => b,
            Err(err) => panic!("ack shared: {err}"),
        };
        assert_eq!(shared.last_shared_revision, 2);
        // A late, older ack never takes the newer one back.
        match store.ack_board_shared(&created.id, 1).await {
            Ok(board) => assert_eq!(board.last_shared_revision, 2),
            Err(err) => panic!("late ack: {err}"),
        }
        assert_eq!(shared.agent_baseline_revision, 1);

        // Minimal valid 8-byte PNG header accepted for preview_revision = 2.
        let fake_png: [u8; 16] = [
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0, 0, 0, 0, 0,
        ];
        let with_preview = match store.set_board_preview(&created.id, 2, &fake_png).await {
            Ok(b) => b,
            Err(err) => panic!("set preview: {err}"),
        };
        assert_eq!(with_preview.preview_revision, 2);
        assert!(with_preview.has_preview);

        // Revert to agent baseline produces revision 3 matching baseline scene.
        let reverted = match store.revert_board_to_agent_baseline(&created.id, 2).await {
            Ok(b) => b,
            Err(err) => panic!("revert: {err}"),
        };
        assert_eq!(reverted.revision, 3);
        let detail = match store.get_board_detail(&created.id, false).await {
            Ok(d) => d,
            Err(err) => panic!("get detail: {err}"),
        };
        assert_eq!(detail.scene_json, default_empty_scene_json());
    }
}
