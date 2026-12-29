//! Excalidraw board persistence, live sync, and preview RPC wire types.
//!
//! Separated revision tracking:
//! - `revision`: monotonically increases on every scene save (user or agent).
//! - `agent_baseline_revision`: revision of the last agent-authored version (moves ONLY when an agent writes).
//! - `last_shared_revision`: revision last acknowledged/sent to the agent by the user (moves ONLY after send succeeds).
//! - `preview_revision`: revision matched by the cached PNG preview blob (`board_read` only returns the PNG when `preview_revision == revision`).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum BoardSourceKind {
    Scratchpad,
    Agent,
    Sketch,
}

impl BoardSourceKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Scratchpad => "scratchpad",
            Self::Agent => "agent",
            Self::Sketch => "sketch",
        }
    }

    pub fn parse_str(value: &str) -> Self {
        match value {
            "agent" => Self::Agent,
            "sketch" => Self::Sketch,
            _ => Self::Scratchpad,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum BoardUpdatedBy {
    User,
    Agent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardSummary {
    pub id: String,
    pub project_id: String,
    pub thread_id: Option<String>,
    pub title: String,
    pub source_kind: BoardSourceKind,
    #[ts(type = "number")]
    pub revision: i64,
    #[ts(type = "number")]
    pub agent_baseline_revision: i64,
    #[ts(type = "number")]
    pub last_shared_revision: i64,
    #[ts(type = "number")]
    pub preview_revision: i64,
    pub has_preview: bool,
    pub has_pending_spec: bool,
    pub archived: bool,
    #[ts(type = "number")]
    pub created_at_ms: i64,
    #[ts(type = "number")]
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardDetail {
    pub board: BoardSummary,
    #[ts(type = "unknown")]
    pub scene_json: serde_json::Value,
    #[ts(type = "unknown | null")]
    pub agent_baseline_json: Option<serde_json::Value>,
    #[ts(type = "unknown | null")]
    pub pending_spec_json: Option<serde_json::Value>,
    #[ts(type = "number")]
    pub pending_spec_revision: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, Default)]
#[serde(rename_all = "camelCase")]
pub struct BoardListInput {
    pub project_id: String,
    #[serde(default)]
    #[ts(optional)]
    pub thread_id: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub include_archived: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardListResult {
    pub boards: Vec<BoardSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardGetInput {
    pub board_id: String,
    #[serde(default)]
    #[ts(optional)]
    pub include_baseline: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardGetResult {
    pub detail: BoardDetail,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardCreateInput {
    pub project_id: String,
    #[serde(default)]
    #[ts(optional)]
    pub thread_id: Option<String>,
    pub title: String,
    #[serde(default)]
    #[ts(optional)]
    pub source_kind: Option<BoardSourceKind>,
    #[serde(default)]
    #[ts(optional, type = "unknown")]
    pub scene_json: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardMutationResult {
    pub board: BoardSummary,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardUpdateInput {
    pub board_id: String,
    #[ts(type = "number")]
    pub expected_revision: i64,
    #[serde(default)]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(default)]
    #[ts(optional, type = "unknown")]
    pub scene_json: Option<serde_json::Value>,
    #[serde(default)]
    #[ts(optional)]
    pub clear_pending_spec: Option<bool>,
    #[serde(default)]
    #[ts(optional)]
    pub archived: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardSetPreviewInput {
    pub board_id: String,
    #[ts(type = "number")]
    pub preview_revision: i64,
    /// Base64-encoded PNG bytes (bounded to 2 MiB decoded).
    pub png_base64: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardAckSharedInput {
    pub board_id: String,
    #[ts(type = "number")]
    pub shared_revision: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardRevertAgentBaselineInput {
    pub board_id: String,
    #[ts(type = "number")]
    pub expected_revision: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardDeleteInput {
    pub board_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardDeleteResult {
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardPreviewUrlInput {
    pub board_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardPreviewUrlResult {
    pub relative_url: String,
    #[ts(type = "number")]
    pub expires_at_ms: i64,
    #[ts(type = "number")]
    pub preview_revision: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardExportFileInput {
    pub board_id: String,
    pub cwd: String,
    pub relative_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardExportFileResult {
    pub relative_path: String,
    #[ts(type = "number")]
    pub byte_length: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BoardSubscribeResult {
    pub subscribed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum BoardTopicEvent {
    Created {
        board: BoardSummary,
        updated_by: BoardUpdatedBy,
    },
    Updated {
        board: BoardSummary,
        updated_by: BoardUpdatedBy,
    },
    PreviewUpdated {
        board_id: String,
        project_id: String,
        thread_id: Option<String>,
        #[ts(type = "number")]
        preview_revision: i64,
    },
    Deleted {
        board_id: String,
        project_id: String,
        thread_id: Option<String>,
    },
}
