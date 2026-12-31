//! Gives the space that history cleanup frees back to the disk.
//!
//! Deleting rows only frees pages inside the database file. A database created by this version
//! returns them in small steps. An older one has to be rebuilt once first, which blocks writes:
//! a small one is rebuilt automatically while no agent works, a large one when the user asks in
//! Settings → Maintenance.

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use kingscode_core::DatabaseSpace;
use parking_lot::Mutex;
use serde_json::{Value, json};
use tracing::{info, warn};

use crate::DaemonState;

/// A rebuild of this much stays well under the time a write waits for the database.
const MAX_AUTOMATIC_REBUILD_BYTES: i64 = 256 * 1024 * 1024;
const FIRST_REBUILD_CHECK: Duration = Duration::from_secs(5 * 60);
const REBUILD_CHECK_INTERVAL: Duration = Duration::from_secs(60 * 60);
/// Disk space a rebuild must leave free.
const SPARE_DISK_BYTES: u64 = 512 * 1024 * 1024;

/// One pass at a time: giving pages back during a rebuild would only wait for it.
static WORKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// Distinguish consecutive failures with the same message between status polls.
struct RebuildFailures {
    count: u32,
    reason: Option<String>,
}
static REBUILD_FAILURES: Mutex<RebuildFailures> = Mutex::new(RebuildFailures {
    count: 0,
    reason: None,
});

/// The `DatabaseStorageStatus` shape of the UI's contracts.
pub async fn status(state: &Arc<DaemonState>) -> Result<Value, String> {
    let space = match state.store.db().space().await {
        Ok(space) => space,
        Err(err) => return Err(err.to_string()),
    };
    let failures = REBUILD_FAILURES.lock();
    let mut status = json!({
        "reclaimFailureCount": failures.count,
        "databaseBytes": space.total_bytes,
        "reclaimableBytes": space.free_bytes,
        "incrementalVacuumEnabled": space.incremental_vacuum,
        "compactCommand": "",
        "canReclaim": true,
    });
    if let (Some(fields), Some(reason)) = (status.as_object_mut(), failures.reason.as_deref()) {
        fields.insert("reclaimFailure".to_string(), json!(reason));
    }
    Ok(status)
}

/// Gives freed pages back in the background. Does nothing while another pass runs.
pub fn spawn_return_free_space(state: &Arc<DaemonState>) {
    let state = Arc::clone(state);
    tokio::spawn(async move {
        let Ok(_working) = WORKING.try_lock() else {
            return;
        };
        match state.store.db().return_free_space().await {
            Ok(0) => {}
            Ok(bytes) => info!(bytes, "returned freed database space to the disk"),
            Err(err) => warn!(error = %err, "could not return freed database space"),
        }
    });
}

/// Starts the rebuild the user asked for. It goes on after this returns; [`status`] shows the
/// outcome.
pub async fn start_rebuild(state: &Arc<DaemonState>) -> Result<(), String> {
    let Ok(working) = WORKING.try_lock() else {
        return Err("The database is already being cleaned up. Try again in a minute.".to_string());
    };
    let space = match check_rebuild(state).await {
        Ok(space) => space,
        Err(reason) => return Err(reason),
    };
    REBUILD_FAILURES.lock().reason = None;
    let state = Arc::clone(state);
    tokio::spawn(async move {
        let _working = working;
        if let Err(reason) = rebuild(&state, space).await {
            let mut failures = REBUILD_FAILURES.lock();
            failures.count = failures.count.saturating_add(1);
            failures.reason = Some(reason);
        }
    });
    Ok(())
}

/// Rebuilds a small older database once, at a moment when no agent works.
pub fn spawn_automatic_rebuild(state: Arc<DaemonState>) {
    tokio::spawn(async move {
        tokio::time::sleep(FIRST_REBUILD_CHECK).await;
        while !state.shutting_down.load(Ordering::SeqCst) {
            match state.store.db().space().await {
                Ok(space) if space.incremental_vacuum => return,
                Ok(space) if space.live_bytes() <= MAX_AUTOMATIC_REBUILD_BYTES => {
                    if let Ok(_working) = WORKING.try_lock()
                        && let Ok(space) = check_rebuild(&state).await
                        && rebuild(&state, space).await.is_err()
                    {
                        // It would write the whole database again each hour. The next start retries.
                        return;
                    }
                }
                Ok(_) => {}
                Err(err) => warn!(error = %err, "could not read the database size"),
            }
            tokio::time::sleep(REBUILD_CHECK_INTERVAL).await;
        }
    });
}

async fn rebuild(state: &Arc<DaemonState>, before: DatabaseSpace) -> Result<(), String> {
    let started = std::time::Instant::now();
    match state.store.db().rebuild().await {
        Ok(()) => {
            info!(
                seconds = started.elapsed().as_secs_f64(),
                live_bytes = before.live_bytes(),
                freed_bytes = before.free_bytes,
                "rebuilt the database"
            );
            Ok(())
        }
        Err(err) => {
            warn!(error = %err, "could not rebuild the database");
            Err(err.to_string())
        }
    }
}

/// Why a rebuild cannot run now, or the space it starts from.
async fn check_rebuild(state: &Arc<DaemonState>) -> Result<DatabaseSpace, String> {
    match state.store.has_running_turn().await {
        Ok(false) => {}
        Ok(true) => {
            return Err("An agent is still working. Try again when it finishes.".to_string());
        }
        Err(err) => return Err(err.to_string()),
    }
    let space = match state.store.db().space().await {
        Ok(space) => space,
        Err(err) => return Err(err.to_string()),
    };
    let live_bytes = match u64::try_from(space.live_bytes()) {
        Ok(bytes) => bytes,
        Err(_) => 0,
    };
    // The new copy is written to the temporary directory, then through the WAL beside the
    // database. Both can be on one disk.
    let needed = live_bytes
        .saturating_mul(2)
        .saturating_add(SPARE_DISK_BYTES);
    if let Err(reason) = check_free_disk(state.store.db().data_dir(), needed) {
        return Err(reason);
    }
    Ok(space)
}

fn check_free_disk(path: &Path, needed: u64) -> Result<(), String> {
    match fs4::available_space(path) {
        Ok(free) if free >= needed => Ok(()),
        Ok(free) => Err(format!(
            "This needs {} MiB of free disk space, and {} MiB is free.",
            needed / (1024 * 1024),
            free / (1024 * 1024)
        )),
        Err(err) => Err(format!("Could not read the free disk space: {err}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_rebuild_needs_room_for_its_copy() {
        let dir = match tempfile::tempdir() {
            Ok(dir) => dir,
            Err(err) => panic!("tempdir: {err}"),
        };
        assert_eq!(check_free_disk(dir.path(), 1), Ok(()));
        let refused = check_free_disk(dir.path(), u64::MAX);
        assert!(refused.is_err_and(|reason| reason.contains("free disk space")));
    }
}
