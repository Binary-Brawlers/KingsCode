//! Deletes old tool calls, reasoning and answered approvals, which make up most of a database and
//! are rarely read again. Agents resume from their provider's own session, and a handoff sends
//! only messages, so these rows exist for the timeline alone.

use std::collections::HashSet;
use std::fs;
use std::time::{Duration, Instant};

use kingscode_protocol::DurableEvent;
use sqlx::{QueryBuilder, Row, Sqlite};

use crate::CoreError;
use crate::blobs::{NOT_HELD_BY_BOARD, NOT_HELD_BY_SCHEDULED_MESSAGE};
use crate::store::{
    CoreStore, db_err, extract_spilled_json_blob_id, extract_spilled_text_blob_id,
    is_potential_native_subagent_call, row_to_event_record,
};

/// A subagent's answer is stored in its parent, so its own steps go sooner.
pub const SUBAGENT_TOOL_HISTORY_RETENTION_MS: i64 = 2 * 24 * 60 * 60 * 1000;

/// Other kinds hold calls the timeline shows as more than a step: plans, questions, subagents and
/// compactions. They are also a tiny share of the data.
const PRUNED_TOOL_KINDS: [&str; 7] = [
    "execute", "read", "edit", "delete", "move", "search", "fetch",
];
/// Titles agents give the calls of an MCP server's tool, before the tool's own name.
const TOOL_NAME_PREFIXES: [&str; 6] = [
    "MCP Tool ",
    "Run ",
    "mcp__kingscode__",
    "kingscode_",
    "kingscode-",
    "kingscode.",
];
/// Bounds how long one transaction holds the only writer.
const CALLS_PER_TX: usize = 50;
const APPROVALS_PER_TX: i64 = 200;
/// Resting 3x as long as each write leaves the writer free 75% of the time.
const REST_FACTOR: u32 = 3;
/// A smaller payload saves less than the write costs.
const MIN_TRIMMED_APPROVAL_BYTES: i64 = 512;

/// What [`CoreStore::prune_tool_history`] deleted.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ToolHistoryPruneReport {
    pub tool_calls: u64,
    pub reasoning: u64,
    pub approvals: u64,
    /// Bytes of the deleted rows' payloads and of the files that belonged to them.
    pub bytes_freed: u64,
}

struct PrunedCall {
    call_id: String,
    blob_ids: Vec<String>,
    bytes: u64,
}

/// Whether the call is to one of KingsCode's own tools, some of which show their result inline.
fn names_kept_tool(title: &str, kept_tool_names: &HashSet<&str>) -> bool {
    let title = title.trim();
    let (before, after) = match title.split_once(':') {
        Some((before, after)) => (before, after),
        None => (title, ""),
    };
    [title, before, after].into_iter().any(|part| {
        let mut name = part.trim();
        loop {
            if kept_tool_names.contains(name) {
                return true;
            }
            match TOOL_NAME_PREFIXES
                .iter()
                .find_map(|prefix| name.strip_prefix(prefix))
            {
                Some(rest) => name = rest,
                None => return false,
            }
        }
    })
}

/// The blobs that only this event refers to.
fn event_blob_ids(event: &DurableEvent) -> Vec<String> {
    let mut ids = Vec::new();
    match event {
        DurableEvent::ToolCallStarted { raw_input, .. } => {
            ids.extend(extract_spilled_json_blob_id(raw_input).map(str::to_string));
        }
        DurableEvent::ToolCallUpdated {
            output,
            raw_output,
            images,
            ..
        }
        | DurableEvent::ToolCallFinished {
            output,
            raw_output,
            images,
            ..
        } => {
            if let Some(text) = output {
                ids.extend(extract_spilled_text_blob_id(text).map(str::to_string));
            }
            if let Some(value) = raw_output {
                ids.extend(extract_spilled_json_blob_id(value).map(str::to_string));
            }
            ids.extend(images.iter().map(|image| image.blob_id.clone()));
        }
        _ => {}
    }
    ids
}

fn to_u64(value: i64) -> u64 {
    match u64::try_from(value) {
        Ok(value) => value,
        Err(_) => 0,
    }
}

async fn rest_after(write_started: Instant) {
    let rest = write_started.elapsed().saturating_mul(REST_FACTOR);
    tokio::time::sleep(rest.max(Duration::from_millis(1))).await;
}

impl CoreStore {
    /// Deletes the successful tool calls, reasoning and approved requests of turns that finished
    /// at least `retention_ms` ago. A subagent's go after two days without activity in its thread.
    ///
    /// Messages, plans, questions, checkpoints, denied requests, and calls that failed or were cut
    /// off stay, and so do calls to `kept_tool_names`. Works in small transactions, so other
    /// writes keep going; stopping early leaves a valid history.
    ///
    /// # Errors
    /// Returns committed progress alongside the error if a later batch fails.
    pub async fn prune_tool_history(
        &self,
        now_ms: i64,
        retention_ms: i64,
        kept_tool_names: &HashSet<&str>,
    ) -> Result<ToolHistoryPruneReport, (ToolHistoryPruneReport, CoreError)> {
        let mut report = ToolHistoryPruneReport::default();
        let cutoff_ms = now_ms.saturating_sub(retention_ms);
        let subagent_cutoff_ms =
            now_ms.saturating_sub(retention_ms.min(SUBAGENT_TOOL_HISTORY_RETENTION_MS));
        let turns = match sqlx::query_as::<_, (String, String, i64, i64)>(
            "SELECT tu.id, tu.thread_id, t.last_seq, \
                 CASE WHEN t.relationship_to_parent = 'subagent' AND t.updated_at_ms <= ?2 \
                      THEN ?2 ELSE ?1 END AS cutoff_ms \
             FROM turns tu JOIN threads t ON t.id = tu.thread_id \
             WHERE tu.status != 'running' AND tu.finished_at_ms <= \
                 CASE WHEN t.relationship_to_parent = 'subagent' AND t.updated_at_ms <= ?2 \
                      THEN ?2 ELSE ?1 END",
        )
        .bind(cutoff_ms)
        .bind(subagent_cutoff_ms)
        .fetch_all(self.db().reader())
        .await
        {
            Ok(turns) => turns,
            Err(err) => return Err((report, db_err("list turns with old tool history", err))),
        };

        for (turn_id, thread_id, last_seq, turn_cutoff_ms) in turns {
            let call_ids = match self
                .prunable_call_ids(&thread_id, &turn_id, turn_cutoff_ms, kept_tool_names)
                .await
            {
                Ok(ids) => ids,
                Err(err) => return Err((report, err)),
            };
            for chunk in call_ids.chunks(CALLS_PER_TX) {
                let calls = match self.read_pruned_calls(&thread_id, chunk).await {
                    Ok(calls) => calls,
                    Err(err) => return Err((report, err)),
                };
                let started = Instant::now();
                match self.delete_tool_calls(&thread_id, last_seq, &calls).await {
                    Ok(Some(blob_bytes)) => report.bytes_freed += blob_bytes,
                    Ok(None) => break,
                    Err(err) => return Err((report, err)),
                }
                rest_after(started).await;
                for call in &calls {
                    report.tool_calls += 1;
                    report.bytes_freed += call.bytes;
                }
            }
            if let Err(err) = self
                .delete_reasoning_and_approvals(&thread_id, &turn_id, turn_cutoff_ms, &mut report)
                .await
            {
                return Err((report, err));
            }
        }
        Ok(report)
    }

    async fn prunable_call_ids(
        &self,
        thread_id: &str,
        turn_id: &str,
        cutoff_ms: i64,
        kept_tool_names: &HashSet<&str>,
    ) -> Result<Vec<String>, CoreError> {
        // Background commands can finish late. Keep the whole call if any event is recent,
        // failed, or belongs to a different call that reused the same id.
        let rows = match sqlx::query(
            "SELECT s.thread_id, s.seq, s.turn_id, s.payload_json, s.created_at_ms \
             FROM thread_events s \
             WHERE s.turn_id = ?1 AND +s.thread_id = ?2 AND s.kind = 'tool_call_started' \
               AND EXISTS (SELECT 1 FROM thread_events f \
                   WHERE f.thread_id = s.thread_id AND f.call_id = s.call_id \
                     AND f.call_id IS NOT NULL AND f.kind = 'tool_call_finished') \
               AND NOT EXISTS (SELECT 1 FROM thread_events f \
                   WHERE f.thread_id = s.thread_id AND f.call_id = s.call_id \
                     AND f.call_id IS NOT NULL AND (f.created_at_ms > ?3 \
                       OR (f.kind = 'tool_call_started' AND f.seq != s.seq) \
                       OR (f.kind = 'tool_call_finished' \
                         AND COALESCE(lower(json_extract(f.payload_json, '$.status')), '') \
                             NOT IN ('completed', 'done', 'success'))))",
        )
        .bind(turn_id)
        .bind(thread_id)
        .bind(cutoff_ms)
        .fetch_all(self.db().reader())
        .await
        {
            Ok(rows) => rows,
            Err(err) => return Err(db_err("list old tool calls", err)),
        };
        let mut call_ids = Vec::new();
        for row in &rows {
            // An event this version cannot read may be worth keeping.
            let Ok(record) = row_to_event_record(row) else {
                continue;
            };
            if let DurableEvent::ToolCallStarted {
                call_id,
                title,
                tool_kind,
                raw_input,
                ..
            } = record.event
                && PRUNED_TOOL_KINDS.contains(&tool_kind.as_str())
                && !is_potential_native_subagent_call(&title, &raw_input)
                && !names_kept_tool(&title, kept_tool_names)
            {
                call_ids.push(call_id);
            }
        }
        Ok(call_ids)
    }

    /// Read before the delete's transaction, so the writer is not held while payloads are parsed.
    async fn read_pruned_calls(
        &self,
        thread_id: &str,
        call_ids: &[String],
    ) -> Result<Vec<PrunedCall>, CoreError> {
        let mut calls = Vec::with_capacity(call_ids.len());
        for call_id in call_ids {
            let rows = match sqlx::query(
                "SELECT thread_id, seq, turn_id, payload_json, created_at_ms, \
                     octet_length(payload_json) AS payload_bytes \
                 FROM thread_events \
                 WHERE thread_id = ? AND call_id = ? AND call_id IS NOT NULL",
            )
            .bind(thread_id)
            .bind(call_id)
            .fetch_all(self.db().reader())
            .await
            {
                Ok(rows) => rows,
                Err(err) => return Err(db_err("read old tool call", err)),
            };
            let mut call = PrunedCall {
                call_id: call_id.clone(),
                blob_ids: Vec::new(),
                bytes: 0,
            };
            for row in &rows {
                if let Ok(bytes) = row.try_get::<i64, _>("payload_bytes") {
                    call.bytes += to_u64(bytes);
                }
                if let Ok(record) = row_to_event_record(row) {
                    call.blob_ids.extend(event_blob_ids(&record.event));
                }
            }
            calls.push(call);
        }
        Ok(calls)
    }

    /// Deletes every event of `calls` with their blobs, and returns the bytes of those blobs.
    /// Returns None if the batch is stale, so its blobs are left alone too.
    async fn delete_tool_calls(
        &self,
        thread_id: &str,
        last_seq: i64,
        calls: &[PrunedCall],
    ) -> Result<Option<u64>, CoreError> {
        let mut tx = match self.db().writer().begin().await {
            Ok(tx) => tx,
            Err(err) => return Err(db_err("begin prune tool calls tx", err)),
        };
        let mut delete =
            QueryBuilder::<Sqlite>::new("DELETE FROM thread_events WHERE thread_id = ");
        delete.push_bind(thread_id);
        delete.push(" AND call_id IS NOT NULL AND call_id IN (");
        let mut ids = delete.separated(", ");
        for call in calls {
            ids.push_bind(&call.call_id);
        }
        // An agent may have appended a new event with one of these ids since the scan.
        // Check the thread sequence in the write itself and retry on the next cleanup.
        delete.push(") AND (SELECT last_seq FROM threads WHERE id = ");
        delete.push_bind(thread_id);
        delete.push(") = ");
        delete.push_bind(last_seq);
        match delete.build().execute(&mut *tx).await {
            Ok(done) if done.rows_affected() == 0 => return Ok(None),
            Ok(_) => {}
            Err(err) => return Err(db_err("delete old tool calls", err)),
        }

        let mut paths = Vec::new();
        let mut blob_bytes = 0;
        let blob_ids: Vec<_> = calls.iter().flat_map(|call| &call.blob_ids).collect();
        if !blob_ids.is_empty() {
            // A tool image can later be attached to a prompt without changing its kind.
            // Collect references once per batch, not once per candidate blob.
            let deleted = sqlx::query_as::<_, (String, i64)>(sqlx::AssertSqlSafe(format!(
                "DELETE FROM blobs WHERE id IN (SELECT value FROM json_each(?1)) AND thread_id = ?2 \
                 AND kind IN ('tool_input', 'tool_output', 'tool_raw_output', 'tool_output_image') \
                 AND id NOT IN ( \
                     SELECT json_extract(a.value, '$.id') FROM thread_events e, \
                         json_each(e.payload_json, '$.attachments') a \
                     WHERE e.thread_id = ?2 AND e.kind = 'user_message' \
                     UNION ALL \
                     SELECT json_extract(a.value, '$.id') FROM queued_messages q, \
                         json_each(q.attachments_json) a WHERE q.thread_id = ?2 \
                 ) AND {NOT_HELD_BY_SCHEDULED_MESSAGE} AND {NOT_HELD_BY_BOARD} \
                 RETURNING storage_relpath, size_bytes"
            )))
            .bind(sqlx::types::Json(blob_ids))
            .bind(thread_id)
            .fetch_all(&mut *tx)
            .await;
            let deleted = match deleted {
                Ok(rows) => rows,
                Err(err) => return Err(db_err("delete old tool blobs", err)),
            };
            for (relpath, bytes) in deleted {
                blob_bytes += to_u64(bytes);
                if let Ok(path) = self.blob_relpath_to_abs(&relpath) {
                    paths.push(path);
                }
            }
        }
        if let Err(err) = tx.commit().await {
            return Err(db_err("commit prune tool calls tx", err));
        }
        // After the commit, so a failed one never leaves a row without its file. A file that
        // stays is swept by the orphaned blob cleanup.
        for path in paths {
            let _ = fs::remove_file(path);
        }
        Ok(Some(blob_bytes))
    }

    async fn delete_reasoning_and_approvals(
        &self,
        thread_id: &str,
        turn_id: &str,
        cutoff_ms: i64,
        report: &mut ToolHistoryPruneReport,
    ) -> Result<(), CoreError> {
        const REASONING: &str = "FROM thread_events WHERE turn_id = ?1 AND +thread_id = ?2 \
             AND kind = 'thinking_completed' AND created_at_ms <= ?3";
        const APPROVAL_EVENTS: &str = "FROM thread_events WHERE turn_id = ?1 AND +thread_id = ?2 \
             AND kind IN ('permission_requested', 'permission_resolved') \
             AND json_extract(payload_json, '$.approval_id') IN ( \
                 SELECT id FROM pending_approvals WHERE turn_id = ?1 AND +thread_id = ?2 \
                 AND status = 'approved' AND resolved_at_ms <= ?3)";
        const APPROVALS: &str = "FROM pending_approvals WHERE turn_id = ?1 AND +thread_id = ?2 \
             AND status = 'approved' AND resolved_at_ms <= ?3";

        let mut found = [(0_i64, 0_i64); 3];
        for (slot, rows) in found
            .iter_mut()
            .zip([REASONING, APPROVAL_EVENTS, APPROVALS])
        {
            *slot = match sqlx::query_as::<_, (i64, i64)>(sqlx::AssertSqlSafe(format!(
                "SELECT COUNT(*), COALESCE(SUM(octet_length(payload_json)), 0) {rows}"
            )))
            .bind(turn_id)
            .bind(thread_id)
            .bind(cutoff_ms)
            .fetch_one(self.db().reader())
            .await
            {
                Ok(counted) => counted,
                Err(err) => return Err(db_err("count old reasoning and approvals", err)),
            };
        }
        // Most old turns were emptied by an earlier pass; do not open a write for them.
        if found.iter().all(|(count, _)| *count == 0) {
            return Ok(());
        }

        let started = Instant::now();
        let mut tx = match self.db().writer().begin().await {
            Ok(tx) => tx,
            Err(err) => return Err(db_err("begin prune reasoning tx", err)),
        };
        // The approval events are found through the approvals, so those go last.
        for rows in [REASONING, APPROVAL_EVENTS, APPROVALS] {
            if let Err(err) = sqlx::query(sqlx::AssertSqlSafe(format!("DELETE {rows}")))
                .bind(turn_id)
                .bind(thread_id)
                .bind(cutoff_ms)
                .execute(&mut *tx)
                .await
            {
                return Err(db_err("delete old reasoning and approvals", err));
            }
        }
        if let Err(err) = tx.commit().await {
            return Err(db_err("commit prune reasoning tx", err));
        }
        rest_after(started).await;

        let [reasoning, _, approvals] = found;
        report.reasoning += to_u64(reasoning.0);
        report.approvals += to_u64(approvals.0);
        report.bytes_freed += found.iter().map(|(_, bytes)| to_u64(*bytes)).sum::<u64>();
        Ok(())
    }

    /// Drops the payload of requests answered at or before `cutoff_ms`, and returns how many. The
    /// request's event holds the same payload, and only the call's id is read from this copy.
    ///
    /// # Errors
    /// `Database` when an update fails.
    pub async fn trim_answered_approvals(&self, cutoff_ms: i64) -> Result<u64, CoreError> {
        let mut trimmed = 0;
        let mut after_rowid = 0_i64;
        loop {
            let rowids = match sqlx::query_scalar::<_, i64>(
                "SELECT rowid FROM pending_approvals WHERE rowid > ? AND status != 'pending' \
                 AND resolved_at_ms <= ? AND octet_length(payload_json) >= ? \
                 AND json_valid(payload_json) ORDER BY rowid LIMIT ?",
            )
            .bind(after_rowid)
            .bind(cutoff_ms)
            .bind(MIN_TRIMMED_APPROVAL_BYTES)
            .bind(APPROVALS_PER_TX)
            .fetch_all(self.db().reader())
            .await
            {
                Ok(rowids) => rowids,
                Err(err) => return Err(db_err("list answered approvals", err)),
            };
            let Some(last) = rowids.last() else {
                return Ok(trimmed);
            };
            let started = Instant::now();
            // `record_uncertain_actions` matches a call to its approval by these two ids.
            let mut update = QueryBuilder::<Sqlite>::new(
                "UPDATE pending_approvals SET payload_json = json_object( \
                     'toolUseId', json_extract(payload_json, '$.toolUseId'), \
                     'toolCall', json_object('toolCallId', \
                         json_extract(payload_json, '$.toolCall.toolCallId'))) \
                 WHERE status != 'pending' AND rowid IN (",
            );
            let mut ids = update.separated(", ");
            for rowid in &rowids {
                ids.push_bind(*rowid);
            }
            update.push(")");
            match update.build().execute(self.db().writer()).await {
                Ok(done) => trimmed += done.rows_affected(),
                Err(err) => return Err(db_err("trim answered approvals", err)),
            }
            after_rowid = *last;
            rest_after(started).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_kingscode_tools_by_the_titles_agents_give_them() {
        let kept = HashSet::from(["send_to_user", "preview_open"]);
        for title in [
            "send_to_user",
            "MCP Tool send_to_user",
            "Run send_to_user",
            "mcp__kingscode__send_to_user",
            "mcp__kingscode__preview_open: http://localhost:3000",
            "kingscode: send_to_user",
            "kingscode.send_to_user",
        ] {
            assert!(names_kept_tool(title, &kept), "{title}");
        }
        for title in [
            "Bash: cat send_to_user.json",
            "File mcp/kingscode/preview_open.json",
            "Run cargo test",
            "",
        ] {
            assert!(!names_kept_tool(title, &kept), "{title}");
        }
    }
}
