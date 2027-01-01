//! SQLite persistence, two-tier event bus, and startup crash reconciliation.

pub mod auth_store;
pub mod automation;
pub mod blobs;
pub mod boards;
pub mod bot_assignments;
pub mod bots;
pub mod bus;
pub mod cloud_app_links;
pub mod db;
pub mod environment_meta;
pub mod external;
pub mod fork;
pub mod organize;
pub mod peer_link_store;
pub mod queue;
pub mod reconcile;
pub mod retention;
pub mod rules;
pub mod scheduled_messages;
pub mod session_import;
pub mod store;
pub mod thread_groups;
pub mod thread_links;
pub mod thread_messages;
pub mod tool_history;
pub mod uncertain;
pub mod usage_limit;

use thiserror::Error;

pub use auth_store::{
    AuthClientRecord, AuthPairingTokenRecord, LiveActivityRegistration, NewAuthClient,
    NewAuthPairingToken, NewPushTokenRegistration, PushTokenRegistration,
};
pub use automation::{AutomationRecord, ScheduledTaskClaim, ScheduledTaskRecord};
pub use blobs::{BLOB_SPILL_THRESHOLD_BYTES, BlobRecord, DEFAULT_UNBOUND_BLOB_MAX_AGE_MS};
pub use boards::{
    BOARD_MAX_PREVIEW_BYTES, BOARD_MAX_SCENE_BYTES, BOARD_MAX_SPEC_BYTES, BOARD_MAX_TITLE_CHARS,
    BOARD_PREVIEW_BLOB_KIND, BOARD_PREVIEW_MIME_TYPE, BOARD_SCENE_BLOB_KIND, BOARD_SCENE_MIME_TYPE,
    BoardPreviewBlobInfo, NewBoardRecord, UpdateBoardRecord, default_empty_scene_json,
};
pub use bot_assignments::{
    ActiveAssignmentRun, BotAssignmentFilter, NewBotAssignment, NewBotAssignmentArtifact,
    NewBotAssignmentStep,
};
pub use bots::{
    BotFailureState, BotItemPatch, BotPatch, NewBot, NewBotItem, NewBotMessage, NewNotification,
    OPEN_ASSIGNMENT,
};
pub use bus::{EventBus, GlobalBroadcastItem, ThreadBroadcastItem};
pub use cloud_app_links::CloudAppLink;
pub use db::{CoreDb, DatabaseSpace};
pub use environment_meta::{EnvironmentMeta, MachineKind};
pub use fork::{ForkThreadRequest, ForkedThread};
pub use peer_link_store::{
    PeerLinkRecord, PeerLinkRequestRecord, PeerLinkRequestStatus, PeerThreadOrigin,
};
pub use reconcile::{ReconcileReport, reconcile_on_startup};
pub use retention::{
    DEFAULT_HISTORY_KEEP_LATEST_PER_PARENT, DEFAULT_HISTORY_RETENTION_MS, HistoryPruneReport,
};
pub use store::{
    ApprovalResolution, BotChatShown, CoreStore, ThreadSubscription, TrackedProcess,
    UserInputResolution,
};
pub use thread_groups::{
    can_share_group, new_group_for, same_thread_group, same_thread_group_membership,
    sanitize_group_name, validate_thread_group,
};
pub use thread_messages::ThreadMessage;
pub use tool_history::{SUBAGENT_TOOL_HISTORY_RETENTION_MS, ToolHistoryPruneReport};
pub use uncertain::{UncertainAction, UncertainStatus};

/// Errors returned by `kingscode-core` persistence and event-bus operations.
#[derive(Debug, Error)]
pub enum CoreError {
    #[error("database error: {0}")]
    Database(String),
    #[error("I/O error: {0}")]
    Io(String),
    #[error("serialization error: {0}")]
    Serialization(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("invalid state: {0}")]
    InvalidState(String),
    #[error("client request ID reused with different content: {0}")]
    RequestIdReused(String),
    #[error("revision conflict: {0}")]
    RevisionConflict(String),
    #[error("already claimed: {0}")]
    AlreadyClaimed(String),
    #[error("scheduled delivery already started: {0}")]
    ScheduledDeliveryAlreadyStarted(String),
    #[error("the thread now lets the agent do more than when this was scheduled")]
    ScheduledPermissionLoosened,
    #[error("The device that scheduled this no longer has access.")]
    ScheduledAccessRevoked,
}
