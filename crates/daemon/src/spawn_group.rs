//! Race-safe automatic thread grouping when a parent thread launches child threads locally
//! or on a linked peer environment.
//!
//! Mirrors KingsCode's `spawnGroup.ts`:
//! - An ungrouped parent claims a freshly minted group (`expected_group = Some(None)`) before
//!   attaching the child, so concurrent launches from the same parent share one group.
//! - If every in-flight launch in a parent's batch fails to attach a child to a newly minted
//!   group (for example, a linked peer rejects grouping because its setting is off), the parent
//!   leaves that empty group automatically when the last launch exits.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::Arc;

use kingscode_core::{can_share_group, new_group_for, same_thread_group};
use kingscode_protocol::{ExpectedThreadGroup, ThreadGroup, ThreadOrganizeAction};
use tokio::sync::{Mutex, Notify};

use crate::DaemonState;
use crate::background::UiSettingsView;

const MAX_SEEN_ONCE_KEYS: usize = 2_048;

#[derive(Default)]
struct ParentBatch {
    launches: usize,
    made: Vec<ThreadGroup>,
    joined: HashSet<String>,
    undoing: Option<Arc<Notify>>,
}

/// Per-daemon coordinator for in-flight spawn grouping batches and linked-launch `once` keys.
#[derive(Default)]
pub struct SpawnGroupRegistry {
    batches: Mutex<HashMap<String, ParentBatch>>,
    seen_once: Mutex<HashSet<String>>,
}

impl SpawnGroupRegistry {
    pub fn new() -> Self {
        Self::default()
    }
}

/// Attaches a newly created local thread to `group` only if it is still ungrouped.
pub async fn join_local_spawn_group(
    state: &Arc<DaemonState>,
    child_thread_id: &str,
    group: ThreadGroup,
) -> bool {
    state
        .store
        .organize_thread(
            child_thread_id,
            ThreadOrganizeAction::SetGroup {
                group: Some(group),
                expected_group: ExpectedThreadGroup::Expect(None),
            },
        )
        .await
        .is_ok()
}

/// Groups a thread that `parent_id` just launched while Thread groups is enabled on this daemon.
///
/// If `once_key` is provided (used for linked peer launches that cannot distinguish retries), the
/// grouping step runs at most once per unique key in this daemon's lifetime.
///
/// The batch work runs in its own task: if the caller's request is cancelled mid-way, the task
/// still leaves the batch and finishes any undo, so later launches from the same parent never
/// wait on a cleanup that will not run.
pub async fn group_spawned_thread<F, Fut>(
    state: &Arc<DaemonState>,
    parent_id: &str,
    once_key: Option<&str>,
    join_child: F,
) where
    F: FnOnce(ThreadGroup) -> Fut + Send + 'static,
    Fut: Future<Output = bool> + Send + 'static,
{
    if !UiSettingsView::load_thread_groups_enabled(&state.store).await {
        return;
    }

    if let Some(key) = once_key {
        let mut seen = state.spawn_groups.seen_once.lock().await;
        if seen.contains(key) {
            return;
        }
        if seen.len() >= MAX_SEEN_ONCE_KEYS {
            seen.clear();
        }
        seen.insert(key.to_string());
    }

    let state = Arc::clone(state);
    let parent_id = parent_id.to_string();
    let task = tokio::spawn(async move {
        // Wait for any previous batch's undo on this parent to finish, then enter the batch.
        loop {
            let undo_finished = {
                let mut batches = state.spawn_groups.batches.lock().await;
                let batch = batches.entry(parent_id.clone()).or_default();
                match batch.undoing.clone() {
                    // Create the waiter while the lock is held: cleanup clears `undoing` under the
                    // same lock before calling `notify_waiters`, which only wakes waiters that
                    // already exist.
                    Some(notify) => Some(notify.notified_owned()),
                    None => {
                        batch.launches += 1;
                        None
                    }
                }
            };
            match undo_finished {
                Some(notified) => notified.await,
                None => break,
            }
        }

        let joined_group_id = run_in_batch(&state, &parent_id, join_child).await;
        leave_batch(&state, &parent_id, joined_group_id).await;
    });
    if let Err(err) = task.await {
        tracing::warn!(error = %err, "spawn grouping task failed");
    }
}

async fn run_in_batch<F, Fut>(
    state: &Arc<DaemonState>,
    parent_id: &str,
    join_child: F,
) -> Option<String>
where
    F: FnOnce(ThreadGroup) -> Fut,
    Fut: Future<Output = bool>,
{
    let parent = match state.store.get_thread(parent_id).await {
        Ok(thread) => thread,
        Err(_) => return None,
    };
    if !can_share_group(&parent) {
        return None;
    }

    let existing = parent
        .organization
        .as_deref()
        .and_then(|org| org.group.clone());
    let group = match existing {
        Some(group) => group,
        None => {
            let Some(made) = new_group_for(&parent) else {
                return None;
            };
            match state
                .store
                .organize_thread(
                    parent_id,
                    ThreadOrganizeAction::SetGroup {
                        group: Some(made.clone()),
                        expected_group: ExpectedThreadGroup::Expect(None),
                    },
                )
                .await
            {
                Ok(_) => {
                    let mut batches = state.spawn_groups.batches.lock().await;
                    if let Some(batch) = batches.get_mut(parent_id) {
                        batch.made.push(made.clone());
                    }
                    made
                }
                Err(_) => {
                    // Another concurrent launch or the user changed the parent's group first.
                    let current = match state.store.get_thread(parent_id).await {
                        Ok(latest) => latest
                            .organization
                            .as_deref()
                            .and_then(|org| org.group.clone()),
                        Err(_) => None,
                    };
                    if same_thread_group(current.as_ref(), None) {
                        return None;
                    }
                    match current {
                        Some(current_group) => current_group,
                        None => return None,
                    }
                }
            }
        }
    };

    let group_id = group.id.clone();
    if join_child(group).await {
        Some(group_id)
    } else {
        None
    }
}

async fn leave_batch(state: &Arc<DaemonState>, parent_id: &str, joined_group_id: Option<String>) {
    let to_undo: Option<(Vec<ThreadGroup>, Arc<Notify>)> = {
        let mut batches = state.spawn_groups.batches.lock().await;
        let Some(batch) = batches.get_mut(parent_id) else {
            return;
        };
        if let Some(id) = joined_group_id {
            batch.joined.insert(id);
        }
        batch.launches = batch.launches.saturating_sub(1);
        if batch.launches > 0 || batch.undoing.is_some() {
            return;
        }
        let empty: Vec<ThreadGroup> = batch
            .made
            .drain(..)
            .filter(|group| !batch.joined.contains(&group.id))
            .collect();
        batch.joined.clear();
        if empty.is_empty() {
            batches.remove(parent_id);
            None
        } else {
            let notify = Arc::new(Notify::new());
            batch.undoing = Some(Arc::clone(&notify));
            Some((empty, notify))
        }
    };

    let Some((empty_groups, notify)) = to_undo else {
        return;
    };

    for group in empty_groups {
        // Keep the group if another client already joined a thread to it.
        if let Err(err) = state
            .store
            .leave_group_if_sole_member(parent_id, &group)
            .await
        {
            tracing::warn!(error = %err, "could not undo an empty spawn group");
        }
    }

    {
        let mut batches = state.spawn_groups.batches.lock().await;
        if let Some(batch) = batches.get_mut(parent_id) {
            batch.undoing = None;
            if batch.launches == 0 {
                batches.remove(parent_id);
            }
        }
    }
    notify.notify_waiters();
}
