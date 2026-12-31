//! Sidebar filing of threads: pinning and pin order, settling (by the user or automatically),
//! the Active list order, snoozing, and turning auto-settle off. Each action is applied in one
//! SQL statement, so actions from several windows never overwrite each other's fields.

use kingscode_protocol::{
    DurableEvent, Thread, ThreadGroup, ThreadOrganization, ThreadOrganizeAction, ThreadStatus,
};
use sqlx::Row;
use sqlx::sqlite::SqliteRow;

use crate::CoreError;
use crate::store::{CoreStore, db_err, now_epoch_ms, row_opt_i64, row_opt_str};
use crate::thread_groups::{
    same_thread_group, same_thread_group_membership, validate_thread_group,
};

/// Reads a thread row's filing columns; `None` when the user never filed the thread.
pub(crate) fn row_to_thread_organization(
    row: &SqliteRow,
) -> Result<Option<Box<ThreadOrganization>>, CoreError> {
    let read_ms = |column: &str| row_opt_i64(row, column);
    let read_text = |column: &str| row_opt_str(row, column);
    let group_id = match read_text("group_id") {
        Ok(v) => v,
        Err(e) => return Err(e),
    };
    let group_name = match read_text("group_name") {
        Ok(v) => v,
        Err(e) => return Err(e),
    };
    let group_icon_json = match read_text("group_icon_json") {
        Ok(v) => v,
        Err(e) => return Err(e),
    };
    let group = match (group_id, group_name) {
        (Some(id), Some(name)) if !id.trim().is_empty() && !name.trim().is_empty() => {
            let icon = match group_icon_json {
                Some(raw) => serde_json::from_str::<serde_json::Value>(&raw).ok(),
                None => None,
            };
            Some(ThreadGroup { id, name, icon })
        }
        _ => None,
    };
    let organization = ThreadOrganization {
        pinned_at_ms: match read_ms("pinned_at_ms") {
            Ok(v) => v,
            Err(e) => return Err(e),
        },
        pin_order_key: match read_text("pin_order_key") {
            Ok(v) => v,
            Err(e) => return Err(e),
        },
        active_order_key: match read_text("active_order_key") {
            Ok(v) => v,
            Err(e) => return Err(e),
        },
        settled_override: match read_text("settled_override") {
            Ok(v) => v,
            Err(e) => return Err(e),
        },
        settled_at_ms: match read_ms("settled_at_ms") {
            Ok(v) => v,
            Err(e) => return Err(e),
        },
        unsettled_at_ms: match read_ms("unsettled_at_ms") {
            Ok(v) => v,
            Err(e) => return Err(e),
        },
        snoozed_until_ms: match read_ms("snoozed_until_ms") {
            Ok(v) => v,
            Err(e) => return Err(e),
        },
        snoozed_at_ms: match read_ms("snoozed_at_ms") {
            Ok(v) => v,
            Err(e) => return Err(e),
        },
        auto_settle_disabled_at_ms: match read_ms("auto_settle_disabled_at_ms") {
            Ok(v) => v,
            Err(e) => return Err(e),
        },
        group,
    };
    Ok(if organization == ThreadOrganization::default() {
        None
    } else {
        Some(Box::new(organization))
    })
}

impl CoreStore {
    /// Applies one sidebar filing action to `thread_id` and broadcasts the updated thread.
    /// Guarded actions that no longer apply (a settle for an older turn, an auto-settle after
    /// the user chose or after new activity) leave the thread unchanged and still return it.
    ///
    /// # Errors
    /// `NotFound` for an unknown thread; `InvalidInput` for a blank order key or invalid group;
    /// `InvalidState` when `SetGroup`'s `expected_group` does not match the current group.
    pub async fn organize_thread(
        &self,
        thread_id: &str,
        action: ThreadOrganizeAction,
    ) -> Result<Thread, CoreError> {
        let thread = match self.get_thread(thread_id).await {
            Ok(thread) => thread,
            Err(err) => return Err(err),
        };
        let now_ms = now_epoch_ms();
        let current = match thread.organization.as_deref() {
            Some(organization) => organization.clone(),
            None => ThreadOrganization::default(),
        };
        let is_group_only = matches!(action, ThreadOrganizeAction::SetGroup { .. });
        let expected_group_cas = match &action {
            ThreadOrganizeAction::SetGroup { expected_group, .. } => {
                expected_group.as_expected().cloned()
            }
            _ => None,
        };
        let Some(mut next) = (match apply_organize_action(&thread, current.clone(), action, now_ms)
        {
            Ok(next) => next,
            Err(err) => return Err(err),
        }) else {
            return Ok(thread);
        };
        if next == current {
            return Ok(thread);
        }

        // Snoozed-group inheritance: when an active, unpinned, non-attention-needing thread joins
        // a different group whose listed unsettled members are all snoozed, snooze it alongside them.
        let mut inherited_snooze = false;
        if is_group_only
            && let Some(target_group) = next.group.as_ref()
            && current.group.as_ref().map(|g| g.id.as_str()) != Some(target_group.id.as_str())
            && !thread.archived
            && current.pinned_at_ms.is_none()
            && current.settled_override.as_deref() != Some("settled")
            && current.settled_at_ms.is_none()
            && current.snoozed_until_ms.is_none_or(|until| until <= now_ms)
            && thread.pending_request_kind.is_none()
            && !matches!(
                thread.status,
                ThreadStatus::Running
                    | ThreadStatus::SetupRunning
                    | ThreadStatus::WaitingApproval
                    | ThreadStatus::Error
                    | ThreadStatus::SetupFailed
            )
        {
            match self
                .shared_snoozed_until_for_group(&target_group.id, &thread.id, now_ms)
                .await
            {
                Ok(Some(group_snooze_until)) => {
                    next.snoozed_until_ms = Some(group_snooze_until);
                    next.snoozed_at_ms = Some(now_ms);
                    inherited_snooze = true;
                }
                Ok(None) => {}
                Err(err) => return Err(err),
            }
        }

        let (group_id, group_name, group_icon_json) = match &next.group {
            Some(group) => {
                let icon_json = match &group.icon {
                    Some(icon) => match serde_json::to_string(icon) {
                        Ok(s) => Some(s),
                        Err(err) => {
                            return Err(CoreError::Serialization(format!(
                                "serialize thread group icon: {err}"
                            )));
                        }
                    },
                    None => None,
                };
                (
                    Some(group.id.as_str()),
                    Some(group.name.as_str()),
                    icon_json,
                )
            }
            None => (None, None, None),
        };
        // Each action writes only the columns it owns, so a concurrent Pin or Snooze never
        // replays a stale group and a group edit never replays stale filing fields.
        let update_res = if is_group_only {
            // Like tags, changing a thread's group is organization and not activity: leave
            // `updated_at_ms` alone unless snoozed-group inheritance also snoozed the thread.
            // Ungrouped CAS is enforced atomically in SQLite so concurrent spawn batches cannot
            // both mint different groups for the same parent thread. A group CAS compares id
            // and name like `same_thread_group_membership`, not the icon.
            let sql = match (inherited_snooze, &expected_group_cas) {
                (false, None) => {
                    "UPDATE threads SET group_id = ?, group_name = ?, group_icon_json = ? WHERE id = ?"
                }
                (false, Some(None)) => {
                    "UPDATE threads SET group_id = ?, group_name = ?, group_icon_json = ? \
                     WHERE id = ? AND (group_id IS NULL OR TRIM(group_id) = '')"
                }
                (false, Some(Some(_))) => {
                    "UPDATE threads SET group_id = ?, group_name = ?, group_icon_json = ? \
                     WHERE id = ? AND group_id = ? AND group_name = ?"
                }
                (true, None) => {
                    "UPDATE threads SET group_id = ?, group_name = ?, group_icon_json = ?, \
                     snoozed_until_ms = ?, snoozed_at_ms = ?, updated_at_ms = ? WHERE id = ?"
                }
                (true, Some(None)) => {
                    "UPDATE threads SET group_id = ?, group_name = ?, group_icon_json = ?, \
                     snoozed_until_ms = ?, snoozed_at_ms = ?, updated_at_ms = ? \
                     WHERE id = ? AND (group_id IS NULL OR TRIM(group_id) = '')"
                }
                (true, Some(Some(_))) => {
                    "UPDATE threads SET group_id = ?, group_name = ?, group_icon_json = ?, \
                     snoozed_until_ms = ?, snoozed_at_ms = ?, updated_at_ms = ? \
                     WHERE id = ? AND group_id = ? AND group_name = ?"
                }
            };
            let mut query = sqlx::query(sql)
                .bind(group_id)
                .bind(group_name)
                .bind(&group_icon_json);
            if inherited_snooze {
                query = query
                    .bind(next.snoozed_until_ms)
                    .bind(next.snoozed_at_ms)
                    .bind(now_ms);
            }
            query = query.bind(thread_id);
            if let Some(Some(expected)) = &expected_group_cas {
                query = query.bind(&expected.id).bind(&expected.name);
            }
            query.execute(self.db().writer()).await
        } else {
            sqlx::query(
                "UPDATE threads SET pinned_at_ms = ?, pin_order_key = ?, active_order_key = ?, \
                 settled_override = ?, settled_at_ms = ?, unsettled_at_ms = ?, snoozed_until_ms = ?, \
                 snoozed_at_ms = ?, auto_settle_disabled_at_ms = ?, updated_at_ms = ? WHERE id = ?",
            )
            .bind(next.pinned_at_ms)
            .bind(&next.pin_order_key)
            .bind(&next.active_order_key)
            .bind(&next.settled_override)
            .bind(next.settled_at_ms)
            .bind(next.unsettled_at_ms)
            .bind(next.snoozed_until_ms)
            .bind(next.snoozed_at_ms)
            .bind(next.auto_settle_disabled_at_ms)
            .bind(now_ms)
            .bind(thread_id)
            .execute(self.db().writer())
            .await
        };
        let done = match update_res {
            Ok(done) => done,
            Err(err) => return Err(db_err("organize_thread", err)),
        };
        if expected_group_cas.is_some() && done.rows_affected() == 0 {
            return Err(CoreError::InvalidState(
                "thread group changed concurrently".to_string(),
            ));
        }
        let updated = match self.get_thread(thread_id).await {
            Ok(thread) => thread,
            Err(err) => return Err(err),
        };
        self.bus().publish_global(DurableEvent::ThreadUpdated {
            thread: updated.clone(),
        });
        Ok(updated)
    }

    /// Removes `thread_id` from `group` only if it is still in that group (same id and name) and
    /// no other thread has joined it, in one statement. Used to roll back a group that an
    /// automatic fork or launch minted when the child never joined. Returns whether it ungrouped.
    ///
    /// # Errors
    /// Database errors.
    pub async fn leave_group_if_sole_member(
        &self,
        thread_id: &str,
        group: &ThreadGroup,
    ) -> Result<bool, CoreError> {
        let done = match sqlx::query(
            "UPDATE threads SET group_id = NULL, group_name = NULL, group_icon_json = NULL \
             WHERE id = ? AND group_id = ? AND group_name = ? \
               AND NOT EXISTS (SELECT 1 FROM threads AS other WHERE other.group_id = ? AND other.id != ?)",
        )
        .bind(thread_id)
        .bind(&group.id)
        .bind(&group.name)
        .bind(&group.id)
        .bind(thread_id)
        .execute(self.db().writer())
        .await
        {
            Ok(done) => done,
            Err(err) => return Err(db_err("leave_group_if_sole_member", err)),
        };
        if done.rows_affected() == 0 {
            return Ok(false);
        }
        let updated = match self.get_thread(thread_id).await {
            Ok(thread) => thread,
            Err(err) => return Err(err),
        };
        self.bus()
            .publish_global(DurableEvent::ThreadUpdated { thread: updated });
        Ok(true)
    }

    /// Returns `Some(latest_snoozed_until_ms)` when `group_id` has at least one listed unsettled
    /// member (other than `exclude_thread_id`) and every such member is currently snoozed past `now_ms`.
    ///
    /// A member the sidebar wakes early counts as awake even if its stored deadline is still in
    /// the future, and the joining thread then does not inherit the snooze. As in the sidebar
    /// (`threadRaisedHandWhileSnoozed`), a pending approval always wakes, but a question or a
    /// failure wakes only when it is newer than the snooze: snoozing an existing question means
    /// "ask me later".
    async fn shared_snoozed_until_for_group(
        &self,
        group_id: &str,
        exclude_thread_id: &str,
        now_ms: i64,
    ) -> Result<Option<i64>, CoreError> {
        let rows = match sqlx::query(
            "SELECT snoozed_until_ms, \
               (pending_approval_count > 0 OR status = 'waiting_approval' \
                OR (pending_user_input_count > 0 AND (snoozed_at_ms IS NULL \
                    OR COALESCE((SELECT MAX(question.created_at_ms) FROM pending_user_inputs AS question \
                                 WHERE question.thread_id = threads.id AND question.status = 'pending'), \
                                snoozed_at_ms + 1) > snoozed_at_ms)) \
                OR (status IN ('error', 'setup_failed') AND (snoozed_at_ms IS NULL \
                    OR COALESCE((SELECT CASE WHEN turn.status = 'failed' THEN turn.finished_at_ms \
                                        ELSE threads.updated_at_ms END \
                                 FROM turns AS turn WHERE turn.thread_id = threads.id \
                                 ORDER BY turn.turn_index DESC LIMIT 1), \
                                threads.updated_at_ms, 0) > snoozed_at_ms))) AS woke_early \
             FROM threads \
             WHERE group_id = ? \
               AND id != ? \
               AND archived = 0 \
               AND side_chat = 0 \
               AND relationship_to_parent IS NULL \
               AND bot_id IS NULL \
               AND (settled_override IS NULL OR settled_override != 'settled') \
               AND settled_at_ms IS NULL",
        )
        .bind(group_id)
        .bind(exclude_thread_id)
        .fetch_all(self.db().reader())
        .await
        {
            Ok(rows) => rows,
            Err(err) => return Err(db_err("shared_snoozed_until_for_group", err)),
        };
        if rows.is_empty() {
            return Ok(None);
        }
        let mut latest: Option<i64> = None;
        for row in rows {
            let until: Option<i64> = match row.try_get("snoozed_until_ms") {
                Ok(v) => v,
                Err(err) => return Err(db_err("shared_snoozed_until_for_group row", err)),
            };
            let woke_early: bool = match row.try_get("woke_early") {
                Ok(v) => v,
                Err(err) => return Err(db_err("shared_snoozed_until_for_group row", err)),
            };
            if woke_early {
                return Ok(None);
            }
            match until {
                Some(ts) if ts > now_ms => {
                    latest = Some(match latest {
                        Some(current_max) if current_max >= ts => current_max,
                        _ => ts,
                    });
                }
                _ => return Ok(None),
            }
        }
        Ok(latest)
    }
}

/// The filing after `action`, or `None` when a guarded action no longer applies.
fn apply_organize_action(
    thread: &Thread,
    mut organization: ThreadOrganization,
    action: ThreadOrganizeAction,
    now_ms: i64,
) -> Result<Option<ThreadOrganization>, CoreError> {
    let require_key = |key: String| {
        let trimmed = key.trim().to_string();
        if trimmed.is_empty() {
            Err(CoreError::InvalidInput(
                "order key must not be blank".to_string(),
            ))
        } else {
            Ok(trimmed)
        }
    };
    match action {
        ThreadOrganizeAction::Pin { order_key } => {
            organization.pinned_at_ms = Some(now_ms);
            if let Some(key) = order_key {
                organization.pin_order_key = match require_key(key) {
                    Ok(key) => Some(key),
                    Err(err) => return Err(err),
                };
            }
        }
        ThreadOrganizeAction::Unpin => {
            organization.pinned_at_ms = None;
            organization.pin_order_key = None;
        }
        ThreadOrganizeAction::PinReorder { order_key } => {
            organization.pin_order_key = match require_key(order_key) {
                Ok(key) => Some(key),
                Err(err) => return Err(err),
            };
        }
        ThreadOrganizeAction::ActiveReorder { order_key } => {
            organization.active_order_key = match require_key(order_key) {
                Ok(key) => Some(key),
                Err(err) => return Err(err),
            };
        }
        ThreadOrganizeAction::Settle {
            expected_latest_turn_id,
            settled_at_ms,
        } => {
            if expected_latest_turn_id.is_some() && expected_latest_turn_id != thread.latest_turn_id
            {
                return Ok(None);
            }
            organization.settled_override = Some("settled".to_string());
            organization.settled_at_ms = Some(match settled_at_ms {
                Some(at) => at,
                None => now_ms,
            });
            organization.unsettled_at_ms = None;
        }
        ThreadOrganizeAction::AutoSettle {
            snapshot_at_ms,
            settled_at_ms,
        } => {
            let has_newer_activity = thread
                .latest_turn_started_at_ms
                .is_some_and(|started| started > snapshot_at_ms);
            if organization.settled_override.is_some()
                || organization.auto_settle_disabled_at_ms.is_some()
                || has_newer_activity
            {
                return Ok(None);
            }
            organization.settled_at_ms = Some(match settled_at_ms {
                Some(at) => at,
                None => now_ms,
            });
        }
        ThreadOrganizeAction::Unsettle {
            restore_unsettled_at_ms,
        } => {
            organization.settled_override = Some("active".to_string());
            organization.settled_at_ms = None;
            organization.unsettled_at_ms = Some(match restore_unsettled_at_ms {
                Some(at) => at,
                None => now_ms,
            });
        }
        ThreadOrganizeAction::SetAutoSettle { enabled } => {
            organization.auto_settle_disabled_at_ms = if enabled { None } else { Some(now_ms) };
        }
        ThreadOrganizeAction::Snooze { snoozed_until_ms } => {
            organization.snoozed_until_ms = Some(snoozed_until_ms);
            organization.snoozed_at_ms = Some(now_ms);
        }
        ThreadOrganizeAction::Unsnooze => {
            organization.snoozed_until_ms = None;
            organization.snoozed_at_ms = None;
        }
        ThreadOrganizeAction::SetGroup {
            group,
            expected_group,
        } => {
            if let Some(expected) = expected_group.as_expected()
                && !same_thread_group_membership(expected.as_ref(), organization.group.as_ref())
            {
                return Err(CoreError::InvalidState(
                    "The thread group changed. Review its membership and try again.".to_string(),
                ));
            }
            let validated = match group {
                Some(ref candidate) => match validate_thread_group(candidate) {
                    Ok(valid) => Some(valid),
                    Err(err) => return Err(err),
                },
                None => None,
            };
            if same_thread_group(validated.as_ref(), organization.group.as_ref()) {
                return Ok(None);
            }
            organization.group = validated;
        }
    }
    Ok(Some(organization))
}

#[cfg(test)]
mod tests {
    use super::*;
    use kingscode_protocol::{
        InteractionMode, ProviderKind, RuntimeMode, ThreadStatus, WorkspaceMode,
    };

    fn sample_thread(latest_turn_id: Option<&str>, latest_started_ms: Option<i64>) -> Thread {
        Thread {
            id: "thread-1".to_string(),
            project_id: "project-1".to_string(),
            title: "Thread".to_string(),
            provider: ProviderKind::Acp,
            provider_agent_id: "opencode".to_string(),
            model: None,
            config_values: None,
            provider_session_id: None,
            workspace_mode: WorkspaceMode::Local,
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: InteractionMode::Default,
            branch: None,
            base_ref: None,
            worktree_path: None,
            status: ThreadStatus::Idle,
            archived: false,
            last_seq: 0,
            created_at_ms: 0,
            updated_at_ms: 0,
            latest_turn_id: latest_turn_id.map(str::to_string),
            latest_turn_status: None,
            latest_turn_started_at_ms: latest_started_ms,
            latest_turn_finished_at_ms: None,
            pending_request_kind: None,
            forked_from_thread_id: None,
            forked_from_turn_id: None,
            side_chat: false,
            bot_id: None,
            bot_chat: None,
            can_manage_bots: None,
            organization: None,
            links: None,
            usage_limit: None,
            subagent: None,
        }
    }

    fn apply(
        thread: &Thread,
        organization: ThreadOrganization,
        action: ThreadOrganizeAction,
    ) -> Option<ThreadOrganization> {
        match apply_organize_action(thread, organization, action, 1_000) {
            Ok(next) => next,
            Err(err) => panic!("action failed: {err}"),
        }
    }

    #[test]
    fn settle_respects_the_expected_turn_and_unsettle_restores_the_anchor() {
        let thread = sample_thread(Some("turn-2"), Some(500));
        let stale = ThreadOrganizeAction::Settle {
            expected_latest_turn_id: Some("turn-1".to_string()),
            settled_at_ms: None,
        };
        assert_eq!(apply(&thread, ThreadOrganization::default(), stale), None);

        let settled = apply(
            &thread,
            ThreadOrganization::default(),
            ThreadOrganizeAction::Settle {
                expected_latest_turn_id: Some("turn-2".to_string()),
                settled_at_ms: None,
            },
        );
        let Some(settled) = settled else {
            panic!("settle should apply");
        };
        assert_eq!(settled.settled_override.as_deref(), Some("settled"));
        assert_eq!(settled.settled_at_ms, Some(1_000));

        let unsettled = apply(
            &thread,
            settled,
            ThreadOrganizeAction::Unsettle {
                restore_unsettled_at_ms: Some(42),
            },
        );
        let Some(unsettled) = unsettled else {
            panic!("unsettle should apply");
        };
        assert_eq!(unsettled.settled_override.as_deref(), Some("active"));
        assert_eq!(unsettled.settled_at_ms, None);
        assert_eq!(unsettled.unsettled_at_ms, Some(42));
    }

    #[test]
    fn auto_settle_yields_to_the_user_and_to_new_activity() {
        let idle = sample_thread(Some("turn-1"), Some(100));
        let auto = || ThreadOrganizeAction::AutoSettle {
            snapshot_at_ms: 200,
            settled_at_ms: None,
        };
        let Some(auto_settled) = apply(&idle, ThreadOrganization::default(), auto()) else {
            panic!("auto-settle should apply to an idle thread");
        };
        assert_eq!(auto_settled.settled_override, None);
        assert_eq!(auto_settled.settled_at_ms, Some(1_000));

        let busy = sample_thread(Some("turn-2"), Some(300));
        assert_eq!(apply(&busy, ThreadOrganization::default(), auto()), None);

        let kept_active = ThreadOrganization {
            settled_override: Some("active".to_string()),
            ..ThreadOrganization::default()
        };
        assert_eq!(apply(&idle, kept_active, auto()), None);

        let disabled = ThreadOrganization {
            auto_settle_disabled_at_ms: Some(5),
            ..ThreadOrganization::default()
        };
        assert_eq!(apply(&idle, disabled, auto()), None);
    }

    #[test]
    fn pin_snooze_and_reorder_round_trip() {
        let thread = sample_thread(None, None);
        let Some(pinned) = apply(
            &thread,
            ThreadOrganization::default(),
            ThreadOrganizeAction::Pin {
                order_key: Some("a0".to_string()),
            },
        ) else {
            panic!("pin should apply");
        };
        assert_eq!(pinned.pinned_at_ms, Some(1_000));
        assert_eq!(pinned.pin_order_key.as_deref(), Some("a0"));
        assert!(
            apply_organize_action(
                &thread,
                pinned.clone(),
                ThreadOrganizeAction::PinReorder {
                    order_key: "  ".to_string()
                },
                1_000
            )
            .is_err()
        );
        let Some(snoozed) = apply(
            &thread,
            pinned,
            ThreadOrganizeAction::Snooze {
                snoozed_until_ms: 9_000,
            },
        ) else {
            panic!("snooze should apply");
        };
        assert_eq!(snoozed.snoozed_until_ms, Some(9_000));
        let Some(cleared) = apply(&thread, snoozed, ThreadOrganizeAction::Unpin) else {
            panic!("unpin should apply");
        };
        let Some(cleared) = apply(&thread, cleared, ThreadOrganizeAction::Unsnooze) else {
            panic!("unsnooze should apply");
        };
        assert_eq!(cleared, ThreadOrganization::default());
    }

    #[test]
    fn set_group_validates_checks_expected_group_and_clears() {
        let thread = sample_thread(None, None);
        let group_a = ThreadGroup {
            id: "grp-a".to_string(),
            name: "  Release  ".to_string(),
            icon: None,
        };
        let group_b = ThreadGroup {
            id: "grp-b".to_string(),
            name: "Other".to_string(),
            icon: None,
        };

        // Blank group name is rejected.
        let invalid = apply_organize_action(
            &thread,
            ThreadOrganization::default(),
            ThreadOrganizeAction::SetGroup {
                group: Some(ThreadGroup {
                    id: "grp-blank".to_string(),
                    name: "   ".to_string(),
                    icon: None,
                }),
                expected_group: kingscode_protocol::ExpectedThreadGroup::Unchecked,
            },
            1_000,
        );
        assert!(matches!(invalid, Err(CoreError::InvalidInput(_))));

        // CAS mismatch fails with InvalidState.
        let mismatch = apply_organize_action(
            &thread,
            ThreadOrganization::default(),
            ThreadOrganizeAction::SetGroup {
                group: Some(group_a.clone()),
                expected_group: kingscode_protocol::ExpectedThreadGroup::Expect(Some(
                    group_b.clone(),
                )),
            },
            1_000,
        );
        assert!(matches!(mismatch, Err(CoreError::InvalidState(_))));

        // Matching expected_group = Expect(None) sets and normalizes the group.
        let Some(grouped) = apply(
            &thread,
            ThreadOrganization::default(),
            ThreadOrganizeAction::SetGroup {
                group: Some(group_a),
                expected_group: kingscode_protocol::ExpectedThreadGroup::Expect(None),
            },
        ) else {
            panic!("set_group should apply");
        };
        assert_eq!(
            grouped
                .group
                .as_ref()
                .map(|g| (g.id.as_str(), g.name.as_str())),
            Some(("grp-a", "Release"))
        );

        // Clearing with matching expected_group clears the group.
        let Some(ungrouped) = apply(
            &thread,
            grouped.clone(),
            ThreadOrganizeAction::SetGroup {
                group: None,
                expected_group: kingscode_protocol::ExpectedThreadGroup::Expect(
                    grouped.group.clone(),
                ),
            },
        ) else {
            panic!("clearing group should apply");
        };
        assert_eq!(ungrouped, ThreadOrganization::default());
    }
}
