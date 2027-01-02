//! Assignment history and coordination for Knights. All multi-row transitions share
//! a writer transaction, including counters and the denormalized assignment status.

use std::collections::HashMap;

use kingscode_protocol::{
    BotArtifactKind, BotAssignment, BotAssignmentArtifact, BotAssignmentMode, BotAssignmentStatus,
    BotAssignmentStep, BotAssignmentStepStatus, BotDeliveryState, BotRunStatus, TaskModelSelection,
};
use sqlx::{SqliteConnection, sqlite::SqliteRow};
use uuid::Uuid;

use crate::automation::iso_from_ms;
use crate::store::{db_err, now_epoch_ms, row_i64, row_opt_i64, row_opt_str, row_str};
use crate::{CoreError, CoreStore};

#[derive(Debug, Clone)]
pub struct ActiveAssignmentRun {
    pub run_id: String,
    pub bot_id: String,
    pub thread_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct NewBotAssignment {
    pub id: Option<String>,
    pub title: String,
    pub brief: String,
    pub acceptance_criteria: Option<String>,
    pub mode: BotAssignmentMode,
    pub lead_bot_id: Option<String>,
    pub lead_thread_id: Option<String>,
    pub project_id: Option<String>,
    pub source_thread_id: Option<String>,
    pub source_scope_key: Option<String>,
    pub auto_resume_lead: bool,
    pub model_overrides: Option<std::collections::BTreeMap<String, TaskModelSelection>>,
    pub steps: Vec<NewBotAssignmentStep>,
    pub artifacts: Vec<NewBotAssignmentArtifact>,
}

#[derive(Debug, Clone, Default)]
pub struct NewBotAssignmentStep {
    pub bot_id: String,
    pub role_label: Option<String>,
    pub instructions: String,
    pub acceptance_criteria: Option<String>,
    pub assigned_by_bot_id: Option<String>,
    pub depends_on_step_id: Option<String>,
    pub depends_on_step_ids: Vec<String>,
    pub use_worktree: bool,
    pub model_override: Option<TaskModelSelection>,
    pub notify_parent_on_complete: bool,
}

#[derive(Debug, Clone)]
pub struct NewBotAssignmentArtifact {
    /// Ignored for initial artifacts, which belong to the assignment being created.
    pub assignment_id: String,
    pub step_id: Option<String>,
    pub produced_by_bot_id: Option<String>,
    pub produced_by_run_id: Option<String>,
    pub intended_for_bot_id: Option<String>,
    pub kind: BotArtifactKind,
    pub title: String,
    pub path: Option<String>,
    pub url: Option<String>,
    pub note: Option<String>,
    pub mime_type: Option<String>,
    pub size_bytes: Option<i64>,
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct BotAssignmentFilter {
    pub project_id: Option<String>,
    pub source_thread_id: Option<String>,
    pub source_scope_key: Option<String>,
    pub include_closed: bool,
}

// Keep column decoding and transaction errors explicit and consistent across the three tables.
macro_rules! value {
    ($result:expr) => {
        match $result {
            Ok(value) => value,
            Err(err) => return Err(err),
        }
    };
}

macro_rules! db {
    ($context:literal, $query:expr) => {
        match $query.await {
            Ok(value) => value,
            Err(err) => return Err(db_err($context, err)),
        }
    };
}

macro_rules! storage_enum {
    ($ty:ident, $encode:ident, $decode:ident, $($variant:ident => $text:literal),+) => {
        pub(crate) fn $encode(value: $ty) -> &'static str {
            match value { $($ty::$variant => $text),+ }
        }

        pub(crate) fn $decode(raw: &str) -> Result<$ty, CoreError> {
            match raw {
                $($text => Ok($ty::$variant),)+
                _ => Err(CoreError::Serialization(format!("unknown {}: {raw}", stringify!($ty)))),
            }
        }
    };
}

storage_enum!(BotDeliveryState, delivery_str, parse_delivery,
    Pending => "pending", QueuedBusy => "queued_busy", Delivered => "delivered",
    Completed => "completed", Failed => "failed", Cancelled => "cancelled");
storage_enum!(BotAssignmentMode, mode_str, parse_mode,
    Ordered => "ordered", Parallel => "parallel", Lead => "lead");
storage_enum!(BotAssignmentStatus, status_str, parse_status,
    Queued => "queued", Running => "running", NeedsYou => "needs_you", Done => "done",
    Failed => "failed", Cancelled => "cancelled");
storage_enum!(BotAssignmentStepStatus, step_str, parse_step,
    Pending => "pending", Queued => "queued", Running => "running", NeedsYou => "needs_you",
    Done => "done", Failed => "failed", Cancelled => "cancelled");
storage_enum!(BotArtifactKind, kind_str, parse_kind,
    File => "file", Image => "image", Diff => "diff", Pr => "pr", Report => "report", Link => "link");

const ASSIGNMENTS: &str = "SELECT a.*, b.name AS lead_bot_name FROM bot_assignments a \
    LEFT JOIN bots b ON b.id = a.lead_bot_id";
const STEPS: &str = "SELECT s.*, b.name AS bot_name, b.slug AS bot_slug, p.name AS assigned_by_bot_name \
    FROM bot_assignment_steps s JOIN bots b ON b.id = s.bot_id LEFT JOIN bots p ON p.id = s.assigned_by_bot_id";
const ARTIFACTS: &str = "SELECT f.*, p.name AS produced_by_bot_name, t.name AS intended_for_bot_name \
    FROM bot_assignment_artifacts f LEFT JOIN bots p ON p.id = f.produced_by_bot_id \
    LEFT JOIN bots t ON t.id = f.intended_for_bot_id";

fn assignment_row(row: &SqliteRow) -> Result<BotAssignment, CoreError> {
    let model_overrides_raw = value!(row_opt_str(row, "model_overrides_json"));
    let model_overrides = match model_overrides_raw {
        Some(raw) => match serde_json::from_str(&raw) {
            Ok(map) => Some(map),
            Err(err) => {
                return Err(CoreError::Serialization(format!(
                    "decode model_overrides_json: {err}"
                )));
            }
        },
        None => None,
    };
    Ok(BotAssignment {
        id: value!(row_str(row, "id")),
        title: value!(row_str(row, "title")),
        brief: value!(row_str(row, "brief")),
        acceptance_criteria: value!(row_opt_str(row, "acceptance_criteria")),
        mode: value!(parse_mode(&value!(row_str(row, "mode")))),
        status: value!(parse_status(&value!(row_str(row, "status")))),
        lead_bot_id: value!(row_opt_str(row, "lead_bot_id")),
        lead_bot_name: value!(row_opt_str(row, "lead_bot_name")),
        lead_run_id: value!(row_opt_str(row, "lead_run_id")),
        lead_thread_id: value!(row_opt_str(row, "lead_thread_id")),
        project_id: value!(row_opt_str(row, "project_id")),
        source_thread_id: value!(row_opt_str(row, "source_thread_id")),
        source_scope_key: value!(row_opt_str(row, "source_scope_key")),
        auto_resume_lead: value!(row_i64(row, "auto_resume_lead")) != 0,
        model_overrides,
        final_summary: value!(row_opt_str(row, "final_summary")),
        steps: Vec::new(),
        artifacts: Vec::new(),
        created_at: iso_from_ms(value!(row_i64(row, "created_at_ms"))),
        updated_at: iso_from_ms(value!(row_i64(row, "updated_at_ms"))),
        finished_at: value!(row_opt_i64(row, "finished_at_ms")).map(iso_from_ms),
    })
}

fn step_row(row: &SqliteRow) -> Result<BotAssignmentStep, CoreError> {
    let depends_on_step_id = value!(row_opt_str(row, "depends_on_step_id"));
    let depends_on_step_ids_raw = value!(row_opt_str(row, "depends_on_step_ids_json"));
    let depends_on_step_ids = match depends_on_step_ids_raw {
        Some(raw) => match serde_json::from_str::<Vec<String>>(&raw) {
            Ok(ids) => ids,
            Err(err) => {
                return Err(CoreError::Serialization(format!(
                    "decode depends_on_step_ids_json: {err}"
                )));
            }
        },
        None => depends_on_step_id.clone().into_iter().collect(),
    };
    let use_worktree = value!(row_i64(row, "use_worktree")) != 0;
    Ok(BotAssignmentStep {
        id: value!(row_str(row, "id")),
        assignment_id: value!(row_str(row, "assignment_id")),
        seq: value!(row_i64(row, "seq")),
        bot_id: value!(row_str(row, "bot_id")),
        bot_name: value!(row_str(row, "bot_name")),
        bot_slug: value!(row_str(row, "bot_slug")),
        role_label: value!(row_opt_str(row, "role_label")),
        instructions: value!(row_str(row, "instructions")),
        acceptance_criteria: value!(row_opt_str(row, "acceptance_criteria")),
        status: value!(parse_step(&value!(row_str(row, "status")))),
        delivery_state: value!(parse_delivery(&value!(row_str(row, "delivery_state")))),
        assigned_by_bot_id: value!(row_opt_str(row, "assigned_by_bot_id")),
        assigned_by_bot_name: value!(row_opt_str(row, "assigned_by_bot_name")),
        depends_on_step_id,
        depends_on_step_ids,
        use_worktree,
        run_id: value!(row_opt_str(row, "run_id")),
        thread_id: value!(row_opt_str(row, "thread_id")),
        report_summary: value!(row_opt_str(row, "report_summary")),
        error: value!(row_opt_str(row, "error")),
        notify_parent_on_complete: value!(row_i64(row, "notify_parent_on_complete")) != 0,
        created_at: iso_from_ms(value!(row_i64(row, "created_at_ms"))),
        updated_at: iso_from_ms(value!(row_i64(row, "updated_at_ms"))),
        started_at: value!(row_opt_i64(row, "started_at_ms")).map(iso_from_ms),
        finished_at: value!(row_opt_i64(row, "finished_at_ms")).map(iso_from_ms),
    })
}

fn artifact_row(row: &SqliteRow) -> Result<BotAssignmentArtifact, CoreError> {
    Ok(BotAssignmentArtifact {
        id: value!(row_str(row, "id")),
        assignment_id: value!(row_str(row, "assignment_id")),
        step_id: value!(row_opt_str(row, "step_id")),
        produced_by_bot_id: value!(row_opt_str(row, "produced_by_bot_id")),
        produced_by_bot_name: value!(row_opt_str(row, "produced_by_bot_name")),
        produced_by_run_id: value!(row_opt_str(row, "produced_by_run_id")),
        intended_for_bot_id: value!(row_opt_str(row, "intended_for_bot_id")),
        intended_for_bot_name: value!(row_opt_str(row, "intended_for_bot_name")),
        kind: value!(parse_kind(&value!(row_str(row, "kind")))),
        title: value!(row_str(row, "title")),
        path: value!(row_opt_str(row, "path")),
        url: value!(row_opt_str(row, "url")),
        note: value!(row_opt_str(row, "note")),
        mime_type: value!(row_opt_str(row, "mime_type")),
        size_bytes: value!(row_opt_i64(row, "size_bytes")),
        sha256: value!(row_opt_str(row, "sha256")),
        version: value!(row_i64(row, "version")),
        created_at: iso_from_ms(value!(row_i64(row, "created_at_ms"))),
    })
}

fn required(text: &str, max: usize, field: &str) -> Result<(), CoreError> {
    if text.trim().is_empty() || text.chars().count() > max {
        return Err(CoreError::InvalidInput(format!(
            "{field} must be 1 to {max} characters"
        )));
    }
    Ok(())
}

fn optional(text: Option<&str>, max: usize, field: &str) -> Result<(), CoreError> {
    if text.is_some_and(|s| s.chars().count() > max) {
        return Err(CoreError::InvalidInput(format!(
            "{field} exceeds {max} characters"
        )));
    }
    Ok(())
}

async fn insert_step(
    conn: &mut SqliteConnection,
    assignment: &str,
    step: NewBotAssignmentStep,
    now: i64,
) -> Result<String, CoreError> {
    value!(required(&step.instructions, 64_000, "instructions"));
    value!(optional(step.role_label.as_deref(), 200, "role label"));
    value!(optional(
        step.acceptance_criteria.as_deref(),
        16_000,
        "acceptance criteria"
    ));
    let model = match step
        .model_override
        .map(|m| serde_json::to_string(&m))
        .transpose()
    {
        Ok(json) => json,
        Err(err) => return Err(CoreError::Serialization(err.to_string())),
    };
    let mut normalized_deps: Vec<String> = Vec::new();
    for raw in step
        .depends_on_step_id
        .into_iter()
        .chain(step.depends_on_step_ids)
    {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && !normalized_deps.iter().any(|existing| existing == trimmed) {
            normalized_deps.push(trimmed.to_string());
        }
    }
    let first_dep = normalized_deps.first().cloned();
    let deps_json = if normalized_deps.is_empty() {
        None
    } else {
        match serde_json::to_string(&normalized_deps) {
            Ok(json) => Some(json),
            Err(err) => return Err(CoreError::Serialization(err.to_string())),
        }
    };
    let deps_count = match i64::try_from(normalized_deps.len()) {
        Ok(count) => count,
        Err(err) => return Err(CoreError::InvalidInput(err.to_string())),
    };
    if let Some(ref deps_json_str) = deps_json {
        let valid_count: i64 = db!(
            "validate step dependencies",
            sqlx::query_scalar(
                "SELECT COUNT(DISTINCT id) FROM bot_assignment_steps \
                 WHERE assignment_id = ? AND id IN (SELECT value FROM json_each(?))"
            )
            .bind(assignment)
            .bind(deps_json_str)
            .fetch_one(&mut *conn)
        );
        if valid_count != deps_count {
            return Err(CoreError::InvalidInput(
                "dependency outside assignment".into(),
            ));
        }
    }
    let id = Uuid::new_v4().to_string();
    let result = db!("insert assignment step", sqlx::query(
        "INSERT INTO bot_assignment_steps (id, assignment_id, seq, bot_id, role_label, instructions, \
         acceptance_criteria, status, delivery_state, assigned_by_bot_id, depends_on_step_id, \
         depends_on_step_ids_json, use_worktree, model_override_json, notify_parent_on_complete, \
         created_at_ms, updated_at_ms) \
         SELECT ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ?, 'pending', 'pending', ?, ?, ?, ?, ?, ?, ?, ? \
         FROM bot_assignment_steps WHERE assignment_id = ? \
         HAVING COUNT(*) < 256"
    ).bind(&id).bind(assignment).bind(step.bot_id).bind(step.role_label).bind(step.instructions)
        .bind(step.acceptance_criteria).bind(step.assigned_by_bot_id).bind(&first_dep)
        .bind(&deps_json).bind(step.use_worktree).bind(model).bind(step.notify_parent_on_complete)
        .bind(now).bind(now).bind(assignment).execute(conn));
    if result.rows_affected() == 0 {
        return Err(CoreError::InvalidInput(
            "step limit reached".into(),
        ));
    }
    Ok(id)
}

// Use a stable lexical key even for files that do not exist on this machine.
fn normalized_path(path: &str) -> Option<String> {
    // Elsewhere a backslash is an ordinary character of a file name.
    #[cfg(windows)]
    let path = path.trim().replace('\\', "/");
    #[cfg(not(windows))]
    let path = path.trim();
    if path.is_empty() {
        return None;
    }
    let prefix = if path.starts_with("//") {
        "//"
    } else if path.starts_with('/') {
        "/"
    } else {
        ""
    };
    let parts = path
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect::<Vec<_>>();
    Some(format!("{prefix}{}", parts.join("/")))
}

async fn insert_artifact(
    conn: &mut SqliteConnection,
    assignment: &str,
    artifact: &NewBotAssignmentArtifact,
    now: i64,
) -> Result<String, CoreError> {
    value!(required(&artifact.title, 300, "artifact title"));
    value!(optional(artifact.path.as_deref(), 4096, "path"));
    value!(optional(artifact.url.as_deref(), 8192, "URL"));
    value!(optional(artifact.note.as_deref(), 64_000, "artifact note"));
    if artifact.size_bytes.is_some_and(|size| size < 0) {
        return Err(CoreError::InvalidInput("negative artifact size".into()));
    }
    let path = artifact.path.as_deref().and_then(normalized_path);
    let title = artifact.title.trim();
    let id = Uuid::new_v4().to_string();
    let result = db!("insert assignment artifact", sqlx::query(
        "INSERT INTO bot_assignment_artifacts (id, assignment_id, step_id, produced_by_bot_id, \
         produced_by_run_id, intended_for_bot_id, kind, title, path, url, note, mime_type, size_bytes, \
         sha256, version, created_at_ms) \
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(MAX(version), 0) + 1, ? \
         FROM bot_assignment_artifacts WHERE assignment_id = ? AND path IS ? AND (? IS NOT NULL OR title = ?) \
         HAVING ? IS NULL OR EXISTS (SELECT 1 FROM bot_assignment_steps WHERE id = ? AND assignment_id = ?)"
    ).bind(&id).bind(assignment).bind(&artifact.step_id).bind(&artifact.produced_by_bot_id)
        .bind(&artifact.produced_by_run_id).bind(&artifact.intended_for_bot_id).bind(kind_str(artifact.kind))
        .bind(title).bind(&path).bind(&artifact.url).bind(&artifact.note).bind(&artifact.mime_type)
        .bind(artifact.size_bytes).bind(&artifact.sha256).bind(now).bind(assignment).bind(&path)
        .bind(&path).bind(title).bind(&artifact.step_id).bind(&artifact.step_id).bind(assignment).execute(conn));
    if result.rows_affected() == 0 {
        return Err(CoreError::InvalidInput(
            "artifact step outside assignment".into(),
        ));
    }
    Ok(id)
}

// An explicit cancellation wins over late reports from interrupted threads.
pub(crate) async fn recompute_assignment(
    conn: &mut SqliteConnection,
    id: &str,
    now: i64,
) -> Result<(), CoreError> {
    db!("recompute assignment", sqlx::query(
        "WITH rollup AS (SELECT CASE \
           WHEN MAX(status = 'needs_you') THEN 'needs_you' \
           WHEN MAX(status = 'running') THEN 'running' \
           WHEN MAX(status IN ('pending','queued')) THEN 'queued' \
           WHEN MAX(status = 'failed') THEN 'failed' \
           WHEN MAX(status = 'cancelled') THEN 'cancelled' ELSE 'done' END AS state \
         FROM bot_assignment_steps WHERE assignment_id = ?) \
         UPDATE bot_assignments SET status = state, updated_at_ms = ?, \
         finished_at_ms = CASE WHEN state IN ('done','failed','cancelled') THEN COALESCE(finished_at_ms, ?) END, \
         final_summary = CASE WHEN state IN ('done','failed','cancelled') THEN final_summary END \
         FROM rollup WHERE id = ? AND status <> 'cancelled'"
    ).bind(id).bind(now).bind(now).bind(id).execute(conn));
    Ok(())
}

impl CoreStore {
    pub async fn create_bot_assignment(
        &self,
        input: NewBotAssignment,
    ) -> Result<BotAssignment, CoreError> {
        value!(required(&input.title, 300, "title"));
        value!(required(&input.brief, 64_000, "brief"));
        value!(optional(
            input.acceptance_criteria.as_deref(),
            16_000,
            "acceptance criteria"
        ));
        if input.steps.is_empty() || input.steps.len() > 256 || input.artifacts.len() > 256 {
            return Err(CoreError::InvalidInput(
                "provide 1 to 256 steps and at most 256 initial artifacts".into(),
            ));
        }
        let id = match input.id {
            Some(id) if !id.trim().is_empty() => id,
            _ => Uuid::new_v4().to_string(),
        };
        let model_overrides_json = match input
            .model_overrides
            .filter(|m| !m.is_empty())
            .map(|m| serde_json::to_string(&m))
            .transpose()
        {
            Ok(json) => json,
            Err(err) => return Err(CoreError::Serialization(err.to_string())),
        };
        let mut tx = db!(
            "begin assignment",
            self.db().writer().begin_with("BEGIN IMMEDIATE")
        );
        let now = now_epoch_ms();
        db!("create assignment", sqlx::query(
            "INSERT INTO bot_assignments (id, title, brief, acceptance_criteria, mode, status, lead_bot_id, \
             lead_thread_id, project_id, source_thread_id, source_scope_key, auto_resume_lead, \
             model_overrides_json, created_at_ms, updated_at_ms) \
             VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).bind(&id).bind(input.title.trim()).bind(input.brief).bind(input.acceptance_criteria)
            .bind(mode_str(input.mode)).bind(input.lead_bot_id).bind(input.lead_thread_id)
            .bind(input.project_id).bind(input.source_thread_id).bind(input.source_scope_key)
            .bind(input.auto_resume_lead).bind(model_overrides_json).bind(now).bind(now)
            .execute(&mut *tx));
        let mut previous = None;
        for mut step in input.steps {
            if input.mode == BotAssignmentMode::Ordered
                && step.depends_on_step_id.is_none()
                && step.depends_on_step_ids.is_empty()
            {
                step.depends_on_step_id = previous;
            }
            previous = Some(value!(insert_step(&mut tx, &id, step, now).await));
        }
        for artifact in input.artifacts {
            value!(insert_artifact(&mut tx, &id, &artifact, now).await);
        }
        db!("commit assignment", tx.commit());
        self.get_bot_assignment(&id).await
    }

    pub async fn get_bot_assignment(&self, id: &str) -> Result<BotAssignment, CoreError> {
        let mut assignments = value!(
            self.read_assignments(
                Some(id),
                BotAssignmentFilter {
                    include_closed: true,
                    ..Default::default()
                },
                1
            )
            .await
        );
        assignments
            .pop()
            .ok_or_else(|| CoreError::NotFound(format!("assignment '{id}'")))
    }

    pub async fn list_bot_assignments(
        &self,
        filter: BotAssignmentFilter,
        limit: i64,
    ) -> Result<Vec<BotAssignment>, CoreError> {
        self.read_assignments(None, filter, limit.clamp(1, 200))
            .await
    }

    pub async fn latest_open_assignment_for_lead_thread(
        &self,
        bot_id: &str,
        thread_id: &str,
    ) -> Result<Option<BotAssignment>, CoreError> {
        let id = db!(
            "find open assignment for lead thread",
            sqlx::query_scalar::<_, String>(
                "SELECT id FROM bot_assignments \
                 WHERE status IN ('queued','running','needs_you') \
                   AND lead_bot_id = ? \
                   AND (lead_thread_id = ? OR source_thread_id = ?) \
                 ORDER BY updated_at_ms DESC, rowid DESC LIMIT 1"
            )
            .bind(bot_id)
            .bind(thread_id)
            .bind(thread_id)
            .fetch_optional(self.db().reader())
        );
        match id {
            Some(id) => self.get_bot_assignment(&id).await.map(Some),
            None => Ok(None),
        }
    }

    pub async fn list_open_assignment_ids_for_lead_thread(
        &self,
        thread_id: &str,
    ) -> Result<Vec<String>, CoreError> {
        let ids = db!(
            "list open assignments for lead thread",
            sqlx::query_scalar::<_, String>(
                "SELECT id FROM bot_assignments \
                 WHERE status IN ('queued','running','needs_you') \
                   AND (lead_thread_id = ? OR source_thread_id = ?) \
                 ORDER BY updated_at_ms DESC, rowid DESC"
            )
            .bind(thread_id)
            .bind(thread_id)
            .fetch_all(self.db().reader())
        );
        Ok(ids)
    }

    pub async fn pause_bot_assignment_step_needs_you(
        &self,
        run_id: &str,
        report_summary: Option<&str>,
    ) -> Result<Option<BotAssignmentStep>, CoreError> {
        let mut tx = db!("begin step pause", self.db().writer().begin());
        let now = now_epoch_ms();
        let id = db!(
            "pause step needs_you",
            sqlx::query_scalar::<_, String>(
                "UPDATE bot_assignment_steps \
                 SET status = 'needs_you', report_summary = COALESCE(?, report_summary), updated_at_ms = ? \
                 WHERE run_id = ? AND status NOT IN ('done','failed','cancelled') \
                 RETURNING assignment_id"
            )
            .bind(report_summary)
            .bind(now)
            .bind(run_id)
            .fetch_optional(&mut *tx)
        );
        if let Some(id) = &id {
            value!(recompute_assignment(&mut tx, id, now).await);
        }
        db!("commit step pause", tx.commit());
        self.get_bot_assignment_step_by_run(run_id).await
    }

    pub async fn list_open_bot_assignments(&self) -> Result<Vec<BotAssignment>, CoreError> {
        // Recovery must cover every open assignment, including those beyond the UI page limit.
        self.read_assignments(None, BotAssignmentFilter::default(), -1)
            .await
    }

    async fn read_assignments(
        &self,
        id: Option<&str>,
        filter: BotAssignmentFilter,
        limit: i64,
    ) -> Result<Vec<BotAssignment>, CoreError> {
        let mut tx = db!("begin assignment snapshot", self.db().reader().begin());
        // Only emit active predicates so SQLite can use the ID, scope and thread indexes.
        let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(ASSIGNMENTS);
        query.push(" WHERE 1");
        if let Some(id) = id {
            query.push(" AND a.id = ").push_bind(id);
        }
        if let Some(project) = filter.project_id {
            query.push(" AND a.project_id = ").push_bind(project);
        }
        if let Some(thread) = filter.source_thread_id {
            query.push(" AND a.source_thread_id = ").push_bind(thread);
        }
        if let Some(scope) = filter.source_scope_key {
            query.push(" AND a.source_scope_key = ").push_bind(scope);
        }
        if limit == -1 {
            query.push(" AND (a.status IN ('queued','running','needs_you') OR
(a.status <> 'cancelled' AND EXISTS (SELECT 1 FROM bot_assignment_steps s WHERE s.assignment_id = a.id AND s.status IN ('done','failed') AND s.notify_parent_on_complete = 1 AND s.parent_notified = 0)) OR
(a.status <> 'cancelled' AND a.auto_resume_lead = 1 AND a.lead_bot_id IS NOT NULL AND a.lead_resumed_for_seq < COALESCE((SELECT MAX(seq) FROM bot_assignment_steps s WHERE s.assignment_id = a.id), 0) AND EXISTS (SELECT 1 FROM bot_assignment_steps s WHERE s.assignment_id = a.id AND s.bot_id <> a.lead_bot_id AND s.status IN ('done','failed'))))");
        } else if !filter.include_closed {
            query.push(" AND a.status IN ('queued','running','needs_you')");
        }
        if id.is_none() && limit != -1 && filter.include_closed {
            // The limit bounds the history. Open work always stays in the list, however old.
            query
                .push(
                    " ORDER BY a.status IN ('queued','running','needs_you') DESC, \
                     a.updated_at_ms DESC, a.rowid DESC LIMIT (SELECT COUNT(*) FROM bot_assignments \
                     WHERE status IN ('queued','running','needs_you')) + ",
                )
                .push_bind(limit);
        } else {
            query
                .push(" ORDER BY a.updated_at_ms DESC, a.rowid DESC LIMIT ")
                .push_bind(limit);
        }
        let rows = db!("read assignments", query.build().fetch_all(&mut *tx));
        let mut assignments = value!(
            rows.iter()
                .map(assignment_row)
                .collect::<Result<Vec<_>, _>>()
        );
        if !assignments.is_empty() {
            // One JSON parameter avoids SQLite's variable limit even during full restart recovery.
            let mut by_id: HashMap<_, _> =
                assignments.iter_mut().map(|a| (a.id.clone(), a)).collect();
            let ids = match serde_json::to_string(&by_id.keys().collect::<Vec<_>>()) {
                Ok(ids) => ids,
                Err(err) => return Err(CoreError::Serialization(err.to_string())),
            };
            let steps = db!("read assignment steps", sqlx::query(sqlx::AssertSqlSafe(format!(
                "{STEPS} WHERE s.assignment_id IN (SELECT value FROM json_each(?)) ORDER BY s.assignment_id, s.seq"
            ))).bind(&ids).fetch_all(&mut *tx));
            for row in steps {
                let step = value!(step_row(&row));
                if let Some(a) = by_id.get_mut(&step.assignment_id) {
                    a.steps.push(step);
                }
            }
            let artifacts = db!(
                "read assignment artifacts",
                sqlx::query(sqlx::AssertSqlSafe(format!(
                    "{ARTIFACTS} WHERE f.assignment_id IN (SELECT value FROM json_each(?)) \
                 ORDER BY f.assignment_id, f.created_at_ms, f.rowid"
                )))
                .bind(ids)
                .fetch_all(&mut *tx)
            );
            for row in artifacts {
                let artifact = value!(artifact_row(&row));
                if let Some(a) = by_id.get_mut(&artifact.assignment_id) {
                    a.artifacts.push(artifact);
                }
            }
        }
        db!("end assignment snapshot", tx.commit());
        Ok(assignments)
    }

    pub async fn add_bot_assignment_step(
        &self,
        assignment_id: &str,
        step: NewBotAssignmentStep,
    ) -> Result<BotAssignmentStep, CoreError> {
        match self
            .add_claimed_assignment_step(assignment_id, step, &[], None)
            .await
        {
            Ok(Some(step)) => Ok(step),
            Ok(None) => Err(CoreError::InvalidState("step was already claimed".into())),
            Err(e) => Err(e),
        }
    }

    /// Persist the follow-up and consume its notifications together. A crash can
    /// leave a pending step for recovery, but cannot consume a wake without one.
    pub async fn add_claimed_assignment_step(
        &self,
        assignment_id: &str,
        step: NewBotAssignmentStep,
        children: &[&str],
        lead_seq: Option<i64>,
    ) -> Result<Option<BotAssignmentStep>, CoreError> {
        let mut tx = db!(
            "begin add step",
            self.db().writer().begin_with("BEGIN IMMEDIATE")
        );
        let now = now_epoch_ms();
        let status = db!(
            "check assignment",
            sqlx::query_scalar::<_, String>("SELECT status FROM bot_assignments WHERE id = ?")
                .bind(assignment_id)
                .fetch_optional(&mut *tx)
        );
        match status.as_deref() {
            None => return Err(CoreError::NotFound(assignment_id.into())),
            Some("cancelled") => {
                return Err(CoreError::InvalidState("assignment cancelled".into()));
            }
            _ => {}
        }

        if let Some(seq) = lead_seq {
            // The step inserted below owns the next sequence in this transaction.
            let claim = db!(
                "claim lead follow-up",
                sqlx::query(
                    "UPDATE bot_assignments SET lead_resumed_for_seq = ?
                     WHERE id = ? AND auto_resume_lead = 1 AND lead_bot_id = ?
                     AND lead_resumed_for_seq < ?
                     AND (SELECT MAX(seq) FROM bot_assignment_steps WHERE assignment_id = ?) = ?"
                )
                .bind(seq + 1)
                .bind(assignment_id)
                .bind(&step.bot_id)
                .bind(seq)
                .bind(assignment_id)
                .bind(seq)
                .execute(&mut *tx)
            );
            if claim.rows_affected() == 0 {
                return Ok(None);
            }
        }
        for child in children {
            let claim=db!("claim child follow-up",sqlx::query("UPDATE bot_assignment_steps SET parent_notified=1 WHERE id=? AND assignment_id=? AND status IN ('done','failed') AND notify_parent_on_complete=1 AND parent_notified=0")
.bind(child).bind(assignment_id).execute(&mut *tx));
            if claim.rows_affected() == 0 {
                return Ok(None);
            }
        }
        let id = value!(insert_step(&mut tx, assignment_id, step, now).await);
        value!(recompute_assignment(&mut tx, assignment_id, now).await);
        db!("commit add step", tx.commit());
        self.get_bot_assignment_step(&id).await.map(Some)
    }

    pub async fn get_bot_assignment_step(
        &self,
        step_id: &str,
    ) -> Result<BotAssignmentStep, CoreError> {
        let row = db!(
            "get step",
            sqlx::query(sqlx::AssertSqlSafe(format!("{STEPS} WHERE s.id = ?")))
                .bind(step_id)
                .fetch_optional(self.db().reader())
        );
        match row {
            Some(row) => step_row(&row),
            None => Err(CoreError::NotFound(format!("step '{step_id}'"))),
        }
    }

    pub async fn get_bot_assignment_step_by_run(
        &self,
        run_id: &str,
    ) -> Result<Option<BotAssignmentStep>, CoreError> {
        let row = db!(
            "get step by run",
            sqlx::query(sqlx::AssertSqlSafe(format!("{STEPS} WHERE s.run_id = ?")))
                .bind(run_id)
                .fetch_optional(self.db().reader())
        );
        row.as_ref().map(step_row).transpose()
    }

    pub async fn get_step_model_override(
        &self,
        step_id: &str,
    ) -> Result<Option<TaskModelSelection>, CoreError> {
        let json = db!(
            "get step model",
            sqlx::query_scalar::<_, Option<String>>(
                "SELECT model_override_json FROM bot_assignment_steps WHERE id = ?"
            )
            .bind(step_id)
            .fetch_optional(self.db().reader())
        );
        match json {
            None => Err(CoreError::NotFound(format!("step '{step_id}'"))),
            Some(json) => json
                .map(|raw| serde_json::from_str(&raw))
                .transpose()
                .map_err(|err| CoreError::Serialization(err.to_string())),
        }
    }
}

impl CoreStore {
    pub async fn link_bot_assignment_step_run(
        &self,
        step_id: &str,
        run_id: &str,
        status: BotAssignmentStepStatus,
        delivery_state: BotDeliveryState,
    ) -> Result<(), CoreError> {
        let mut tx = db!(
            "begin step link",
            self.db().writer().begin_with("BEGIN IMMEDIATE")
        );
        value!(
            Self::link_assignment_run_in(&mut tx, step_id, run_id, status, delivery_state).await
        );
        db!("commit step link", tx.commit());
        Ok(())
    }

    pub(crate) async fn link_assignment_run_in(
        tx: &mut SqliteConnection,
        step_id: &str,
        run_id: &str,
        status: BotAssignmentStepStatus,
        delivery_state: BotDeliveryState,
    ) -> Result<(), CoreError> {
        let now = now_epoch_ms();
        let link = db!("link step", sqlx::query_as::<_, (String, String)>(
            "UPDATE bot_assignment_steps SET run_id = ?, status = ?, delivery_state = ?, updated_at_ms = ?, \
             started_at_ms = CASE WHEN ? THEN COALESCE(started_at_ms, ?) ELSE started_at_ms END \
             WHERE id = ? AND (run_id IS NULL OR run_id = ? OR status = 'needs_you') AND status NOT IN ('cancelled','done','failed') \
             AND assignment_id IN (SELECT id FROM bot_assignments WHERE status <> 'cancelled') \
             RETURNING assignment_id, bot_id"
        ).bind(run_id).bind(step_str(status)).bind(delivery_str(delivery_state)).bind(now)
            .bind(status == BotAssignmentStepStatus::Running).bind(now).bind(step_id).bind(run_id).fetch_optional(&mut *tx));
        let Some((id, bot)) = link else {
            return Err(CoreError::InvalidState("missing or closed step".into()));
        };
        let result = db!("link assignment run", sqlx::query(
            "UPDATE bot_runs SET assignment_id = ?, assignment_step_id = ? WHERE id = ? AND bot_id = ? \
             AND (assignment_id IS NULL OR assignment_id = ?) AND (assignment_step_id IS NULL OR assignment_step_id = ?)"
        ).bind(&id).bind(step_id).bind(run_id).bind(&bot).bind(&id).bind(step_id).execute(&mut *tx));
        if result.rows_affected() == 0 {
            return Err(CoreError::InvalidInput(
                "run does not belong to this step".into(),
            ));
        }
        db!(
            "link lead run",
            sqlx::query(
                "UPDATE bot_assignments SET lead_run_id = ? WHERE id = ? AND lead_bot_id = ?"
            )
            .bind(run_id)
            .bind(&id)
            .bind(bot)
            .execute(&mut *tx)
        );
        value!(recompute_assignment(tx, &id, now).await);
        Ok(())
    }

    pub async fn set_bot_assignment_step_thread_by_run(
        &self,
        run_id: &str,
        thread_id: &str,
    ) -> Result<Option<String>, CoreError> {
        let mut tx = db!("begin step thread", self.db().writer().begin());
        let now = now_epoch_ms();
        let link = db!("set step thread", sqlx::query_as::<_, (String,String)>(
            "UPDATE bot_assignment_steps SET thread_id = ?, updated_at_ms = ? WHERE run_id = ? RETURNING assignment_id, bot_id"
        ).bind(thread_id).bind(now).bind(run_id).fetch_optional(&mut *tx));
        let Some((id, bot)) = link else {
            return Ok(None);
        };
        db!("set lead thread", sqlx::query(
            "UPDATE bot_assignments SET lead_thread_id = CASE WHEN lead_bot_id = ? THEN ? ELSE lead_thread_id END, \
             updated_at_ms = ? WHERE id = ?"
        ).bind(bot).bind(thread_id).bind(now).bind(&id).execute(&mut *tx));
        db!("commit step thread", tx.commit());
        Ok(Some(id))
    }

    pub async fn set_bot_assignment_step_needs_you_by_run(
        &self,
        run_id: &str,
        needs_you: bool,
    ) -> Result<Option<String>, CoreError> {
        let mut tx = db!("begin step attention", self.db().writer().begin());
        let now = now_epoch_ms();
        let id = db!(
            "set step attention",
            sqlx::query_scalar::<_, String>(
                "UPDATE bot_assignment_steps SET status = ?, updated_at_ms = ? WHERE run_id = ? \
             AND status IN ('running','needs_you') RETURNING assignment_id"
            )
            .bind(if needs_you { "needs_you" } else { "running" })
            .bind(now)
            .bind(run_id)
            .fetch_optional(&mut *tx)
        );
        if let Some(id) = &id {
            value!(recompute_assignment(&mut tx, id, now).await);
        }
        db!("commit step attention", tx.commit());
        Ok(id)
    }

    pub async fn finish_bot_assignment_step_by_run(
        &self,
        run_id: &str,
        run_status: BotRunStatus,
        report_summary: Option<&str>,
        error: Option<&str>,
    ) -> Result<Option<BotAssignmentStep>, CoreError> {
        let (status, delivery) = match run_status {
            BotRunStatus::Done | BotRunStatus::Quiet => ("done", "completed"),
            BotRunStatus::Failed => ("failed", "failed"),
            BotRunStatus::Cancelled => ("cancelled", "cancelled"),
            BotRunStatus::Running | BotRunStatus::Queued => {
                return Err(CoreError::InvalidInput("run is still active".into()));
            }
        };
        let mut tx = db!("begin step completion", self.db().writer().begin());
        let now = now_epoch_ms();
        let id = db!("finish step", sqlx::query_scalar::<_, String>(
            "UPDATE bot_assignment_steps SET status = ?, delivery_state = ?, report_summary = ?, error = ?, \
             updated_at_ms = ?, finished_at_ms = ? WHERE run_id = ? AND status NOT IN ('done','failed','cancelled') \
             RETURNING assignment_id"
        ).bind(status).bind(delivery).bind(report_summary).bind(error).bind(now).bind(now).bind(run_id)
            .fetch_optional(&mut *tx));
        if let Some(id) = id {
            db!(
                "finish step messages",
                sqlx::query("UPDATE bot_messages SET delivery_state = ? WHERE to_run_id = ?")
                    .bind(delivery)
                    .bind(run_id)
                    .execute(&mut *tx)
            );
            value!(recompute_assignment(&mut tx, &id, now).await);
        }
        db!("commit step completion", tx.commit());
        self.get_bot_assignment_step_by_run(run_id).await
    }

    pub async fn attach_bot_assignment_artifact(
        &self,
        input: NewBotAssignmentArtifact,
    ) -> Result<BotAssignmentArtifact, CoreError> {
        let mut tx = db!(
            "begin attach artifact",
            self.db().writer().begin_with("BEGIN IMMEDIATE")
        );
        let now = now_epoch_ms();
        let id = value!(insert_artifact(&mut tx, &input.assignment_id, &input, now).await);
        db!(
            "touch assignment",
            sqlx::query("UPDATE bot_assignments SET updated_at_ms = ? WHERE id = ?")
                .bind(now)
                .bind(&input.assignment_id)
                .execute(&mut *tx)
        );
        db!("commit attach artifact", tx.commit());
        self.get_bot_assignment_artifact(&input.assignment_id, &id)
            .await
    }

    pub async fn get_bot_assignment_artifact(
        &self,
        assignment_id: &str,
        artifact_id: &str,
    ) -> Result<BotAssignmentArtifact, CoreError> {
        let row = db!(
            "read artifact",
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "{ARTIFACTS} WHERE f.assignment_id = ? AND f.id = ?"
            )))
            .bind(assignment_id)
            .bind(artifact_id)
            .fetch_optional(self.db().reader())
        );
        match row {
            Some(row) => artifact_row(&row),
            None => Err(CoreError::NotFound(format!("artifact '{artifact_id}'"))),
        }
    }

    pub async fn claim_step_parent_notification(&self, step_id: &str) -> Result<bool, CoreError> {
        let result = db!("claim parent notification", sqlx::query(
            "UPDATE bot_assignment_steps SET parent_notified = 1 WHERE id = ? AND notify_parent_on_complete = 1 AND parent_notified = 0"
        ).bind(step_id).execute(self.db().writer()));
        Ok(result.rows_affected() == 1)
    }

    pub async fn claim_lead_resumption(
        &self,
        assignment_id: &str,
        target_seq: i64,
    ) -> Result<bool, CoreError> {
        let result = db!("claim lead resumption", sqlx::query(
            "UPDATE bot_assignments SET lead_resumed_for_seq = ? WHERE id = ? AND auto_resume_lead = 1 \
             AND lead_bot_id IS NOT NULL AND lead_resumed_for_seq < ?"
        ).bind(target_seq).bind(assignment_id).bind(target_seq).execute(self.db().writer()));
        Ok(result.rows_affected() == 1)
    }

    pub async fn set_bot_assignment_final_summary(
        &self,
        assignment_id: &str,
        summary: &str,
        status: BotAssignmentStatus,
    ) -> Result<(), CoreError> {
        let now = now_epoch_ms();
        let terminal = matches!(
            status,
            BotAssignmentStatus::Done
                | BotAssignmentStatus::Failed
                | BotAssignmentStatus::Cancelled
        );
        let result = db!("finalize assignment", sqlx::query(
            "UPDATE bot_assignments SET final_summary = ?, status = ?, updated_at_ms = ?, finished_at_ms = ? WHERE id = ? AND status <> 'cancelled'"
        ).bind(summary).bind(status_str(status)).bind(now).bind(terminal.then_some(now)).bind(assignment_id)
            .execute(self.db().writer()));
        if result.rows_affected() == 0 {
            return Err(CoreError::NotFound(assignment_id.into()));
        }
        Ok(())
    }

    pub async fn list_unnotified_finished_steps(
        &self,
        assignment_id: &str,
    ) -> Result<Vec<BotAssignmentStep>, CoreError> {
        let rows=db!("load notifications",sqlx::query(sqlx::AssertSqlSafe(format!("{STEPS} WHERE s.assignment_id = ? AND s.status IN ('done','failed') AND s.notify_parent_on_complete = 1 AND s.parent_notified = 0 ORDER BY s.seq ASC"))).bind(assignment_id).fetch_all(self.db().reader()));
        rows.iter().map(step_row).collect()
    }

    pub async fn get_bot_assignment_lead_resumed_seq(
        &self,
        assignment_id: &str,
    ) -> Result<i64, CoreError> {
        Ok(db!(
            "load lead sequence",
            sqlx::query_scalar("SELECT lead_resumed_for_seq FROM bot_assignments WHERE id = ?")
                .bind(assignment_id)
                .fetch_one(self.db().reader())
        ))
    }

    /// Admission can fail before a run exists (e.g. a newly paused Knight).
    /// Never overwrite a step another worker already delivered.
    pub async fn fail_unstarted_assignment_step(
        &self,
        assignment_id: &str,
        step_id: &str,
        reason: &str,
    ) -> Result<(), CoreError> {
        let mut tx = db!("begin admission failure", self.db().writer().begin());
        let now = now_epoch_ms();
        let result=db!("fail unstarted step",sqlx::query(
            "UPDATE bot_assignment_steps SET status='failed', delivery_state='failed', error=?,
             updated_at_ms=?, finished_at_ms=? WHERE assignment_id=? AND id=? AND status='pending' AND run_id IS NULL"
        ).bind(reason).bind(now).bind(now).bind(assignment_id).bind(step_id).execute(&mut *tx));
        if result.rows_affected() > 0 {
            db!("fail undelivered message",sqlx::query("UPDATE bot_messages SET delivery_state='failed' WHERE step_id=? AND to_run_id IS NULL").bind(step_id).execute(&mut *tx));
            value!(recompute_assignment(&mut tx, assignment_id, now).await);
        }
        db!("commit admission failure", tx.commit());
        Ok(())
    }

    pub async fn fail_pending_dependent_steps(
        &self,
        assignment_id: &str,
        reason: &str,
    ) -> Result<(), CoreError> {
        let mut tx = db!("begin dependency cancellation", self.db().writer().begin());
        let now = now_epoch_ms();
        db!("cancel blocked steps",sqlx::query("WITH RECURSIVE blocked(id) AS (
 SELECT id FROM bot_assignment_steps WHERE assignment_id = ?1 AND status IN ('failed','cancelled')
 UNION SELECT s.id FROM bot_assignment_steps s JOIN blocked b ON (
   s.depends_on_step_id = b.id
   OR (s.depends_on_step_ids_json IS NOT NULL AND EXISTS (
     SELECT 1 FROM json_each(s.depends_on_step_ids_json) je WHERE je.value = b.id
   ))
 ) WHERE s.assignment_id = ?1 AND s.status = 'pending')
 UPDATE bot_assignment_steps SET status='cancelled', delivery_state='cancelled', error=?2, updated_at_ms=?3, finished_at_ms=?3 WHERE status='pending' AND id IN (SELECT id FROM blocked)").bind(assignment_id).bind(reason).bind(now).execute(&mut *tx));
        value!(recompute_assignment(&mut tx, assignment_id, now).await);
        db!("commit dependency cancellation", tx.commit());
        Ok(())
    }

    pub async fn retry_bot_assignment_step(
        &self,
        assignment_id: &str,
        step_id: &str,
    ) -> Result<BotAssignment, CoreError> {
        let mut tx = db!(
            "begin step retry",
            self.db().writer().begin_with("BEGIN IMMEDIATE")
        );
        let assignment = db!(
            "check assignment",
            sqlx::query_as::<_, (String, Option<String>)>(
                "SELECT status, lead_bot_id FROM bot_assignments WHERE id = ?"
            )
            .bind(assignment_id)
            .fetch_optional(&mut *tx)
        );
        let Some((status, lead_bot_id)) = assignment else {
            return Err(CoreError::NotFound(assignment_id.into()));
        };
        if status == "cancelled" {
            return Err(CoreError::InvalidState("assignment cancelled".into()));
        }
        let step = db!(
            "check failed step",
            sqlx::query_as::<_, (String, i64, String, Option<String>)>(
                "SELECT status, seq, bot_id, role_label FROM bot_assignment_steps
                 WHERE assignment_id = ? AND id = ?"
            )
            .bind(assignment_id)
            .bind(step_id)
            .fetch_optional(&mut *tx)
        );
        let Some((status, seq, step_bot_id, role_label)) = step else {
            return Err(CoreError::NotFound(step_id.into()));
        };
        if status != "failed" {
            return Err(CoreError::InvalidState(
                "only failed steps can be retried".into(),
            ));
        }
        let retrying_synthesis = lead_bot_id.as_deref() == Some(step_bot_id.as_str())
            && role_label.as_deref() == Some("Lead synthesis");
        let now = now_epoch_ms();
        db!("reset step and cancelled dependents", sqlx::query(
            "WITH RECURSIVE downstream(id) AS (
                SELECT id FROM bot_assignment_steps WHERE assignment_id = ?1 AND (
                    depends_on_step_id = ?2
                    OR (depends_on_step_ids_json IS NOT NULL AND EXISTS (
                        SELECT 1 FROM json_each(depends_on_step_ids_json) je WHERE je.value = ?2
                    ))
                )
                UNION SELECT s.id FROM bot_assignment_steps s JOIN downstream d ON (
                    s.depends_on_step_id = d.id
                    OR (s.depends_on_step_ids_json IS NOT NULL AND EXISTS (
                        SELECT 1 FROM json_each(s.depends_on_step_ids_json) je WHERE je.value = d.id
                    ))
                )
                WHERE s.assignment_id = ?1
             )
             UPDATE bot_assignment_steps SET status = 'pending', delivery_state = 'pending',
                run_id = NULL, thread_id = NULL, report_summary = NULL, error = NULL,
                started_at_ms = NULL, finished_at_ms = NULL, parent_notified = 0, updated_at_ms = ?3
             WHERE assignment_id = ?1 AND (id = ?2 OR (status = 'cancelled' AND id IN (SELECT id FROM downstream)))"
        ).bind(assignment_id).bind(step_id).bind(now).execute(&mut *tx));
        db!(
            "reopen assignment",
            sqlx::query(
                "UPDATE bot_assignments SET final_summary = NULL, finished_at_ms = NULL,
                 lead_resumed_for_seq = CASE WHEN ? THEN lead_resumed_for_seq
                     ELSE MIN(lead_resumed_for_seq, ?) END WHERE id = ?"
            )
            .bind(retrying_synthesis)
            .bind((seq - 1).max(0))
            .bind(assignment_id)
            .execute(&mut *tx)
        );
        value!(recompute_assignment(&mut tx, assignment_id, now).await);
        db!("commit step retry", tx.commit());
        self.get_bot_assignment(assignment_id).await
    }

    pub async fn cancel_bot_assignment(
        &self,
        assignment_id: &str,
        reason: Option<&str>,
    ) -> Result<(BotAssignment, Vec<ActiveAssignmentRun>), CoreError> {
        let mut tx = db!(
            "begin cancellation",
            self.db().writer().begin_with("BEGIN IMMEDIATE")
        );
        let now = now_epoch_ms();
        let result = db!("cancel assignment", sqlx::query(
            "UPDATE bot_assignments SET status = 'cancelled', final_summary = COALESCE(?, final_summary), \
             updated_at_ms = ?, finished_at_ms = COALESCE(finished_at_ms, ?) WHERE id = ?"
        ).bind(reason).bind(now).bind(now).bind(assignment_id).execute(&mut *tx));
        if result.rows_affected() == 0 {
            return Err(CoreError::NotFound(assignment_id.into()));
        }
        let active = db!(
            "find active assignment threads",
            sqlx::query_as::<_, (String,String,Option<String>)>(
                "SELECT DISTINCT r.id, r.bot_id, COALESCE(r.thread_id, s.thread_id) FROM bot_runs r \
             LEFT JOIN bot_assignment_steps s ON s.run_id = r.id \
             WHERE r.assignment_id = ? AND r.status = 'running'"
            )
            .bind(assignment_id)
            .fetch_all(&mut *tx)
        );
        let active = active
            .into_iter()
            .map(|(run_id, bot_id, thread_id)| ActiveAssignmentRun {
                run_id,
                bot_id,
                thread_id,
            })
            .collect();
        db!("cancel deliveries",sqlx::query("UPDATE bot_messages SET delivery_state='cancelled' WHERE to_run_id IN (SELECT id FROM bot_runs WHERE assignment_id=? AND status='running')").bind(assignment_id).execute(&mut *tx));
        db!("cancel queued runs", sqlx::query(
            "UPDATE bot_runs SET status = 'cancelled', checkpoint = NULL, error = ?, finished_at_ms = ? \
             WHERE assignment_id = ? AND status = 'queued'"
        ).bind(reason).bind(now).bind(assignment_id).execute(&mut *tx));
        db!("cancel unfinished steps", sqlx::query(
            "UPDATE bot_assignment_steps SET status = 'cancelled', delivery_state = 'cancelled', error = COALESCE(?, error), \
             updated_at_ms = ?, finished_at_ms = COALESCE(finished_at_ms, ?) WHERE assignment_id = ? AND status IN ('pending','queued','running','needs_you')"
        ).bind(reason).bind(now).bind(now).bind(assignment_id).execute(&mut *tx));
        db!("commit cancellation", tx.commit());
        self.get_bot_assignment(assignment_id)
            .await
            .map(|assignment| (assignment, active))
    }
}
