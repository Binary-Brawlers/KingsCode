//! The database steps of a server update, run by `crates/ssh/src/update.sh` through the hidden
//! `kingscode update-database` command while no daemon owns the data directory.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::Duration;

use kingscode_core::db::DB_FILENAME;
use kingscode_core::{CoreDb, CoreError};
use sqlx::sqlite::SqliteConnectOptions;
use sqlx::{Connection as _, SqliteConnection};

use super::UPDATE_DIR;
use crate::DaemonError;
use crate::lock::DaemonLock;

/// Written before the new release starts, so only that start records its health.
const PENDING: &str = "pending";
const HEALTHY: &str = "healthy";
/// Left free after the backup, for the restart's own writes.
const SPACE_HEADROOM_BYTES: u64 = 64 * 1024 * 1024;
/// systemd and launchd give the daemon 30 seconds to stop.
const LOCK_TIMEOUT: Duration = Duration::from_secs(45);

/// Every applied migration: its version, checksum and whether it finished.
type Migrations = Vec<(i64, Vec<u8>, bool)>;

fn update_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(UPDATE_DIR)
}

/// The latest pre-update backup. Each update replaces it.
pub fn backup_path(data_dir: &Path) -> PathBuf {
    update_dir(data_dir).join(DB_FILENAME)
}

fn sidecar(db: &Path, suffix: &str) -> PathBuf {
    let mut name = db.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

fn io_error(action: &str, path: &Path, err: &std::io::Error) -> String {
    format!("Cannot {action} {}: {err}", path.display())
}

fn remove_if_present(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Err(err) if err.kind() != ErrorKind::NotFound => Err(io_error("remove", path, &err)),
        _ => Ok(()),
    }
}

fn file_len(path: &Path) -> u64 {
    match fs::metadata(path) {
        Ok(meta) => meta.len(),
        Err(_) => 0,
    }
}

/// Creates the owner-only directory the backup and the update's own files live in.
pub(super) fn ensure_update_dir(data_dir: &Path) -> Result<PathBuf, String> {
    let dir = update_dir(data_dir);
    if let Err(err) = fs::create_dir_all(&dir) {
        return Err(io_error("create", &dir, &err));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)) {
            return Err(io_error("protect", &dir, &err));
        }
    }
    Ok(dir)
}

fn has_space(available: u64, database: u64) -> bool {
    available >= database.saturating_add(SPACE_HEADROOM_BYTES)
}

/// Refuses an update whose backup would not fit.
pub fn check(data_dir: &Path) -> Result<(), String> {
    let db = data_dir.join(DB_FILENAME);
    if !db.is_file() {
        return Err(format!("No database at {}.", db.display()));
    }
    let needed = file_len(&db).saturating_add(file_len(&sidecar(&db, "-wal")));
    match crate::host_resources::disk_usage(data_dir) {
        Some(disk) if has_space(disk.available_bytes, needed) => Ok(()),
        Some(disk) => Err(format!(
            "Not enough free disk space to back up the database: {} MB needed, {} MB free.",
            needed.saturating_add(SPACE_HEADROOM_BYTES) / (1024 * 1024),
            disk.available_bytes / (1024 * 1024),
        )),
        None => Err("Cannot check the free disk space for the database backup.".to_string()),
    }
}

/// Waits for the stopped daemon to let go of the data directory, and keeps another from starting.
async fn lock(data_dir: &Path) -> Result<DaemonLock, String> {
    let deadline = tokio::time::Instant::now() + LOCK_TIMEOUT;
    loop {
        match DaemonLock::acquire(data_dir) {
            Ok(lock) => return Ok(lock),
            Err(DaemonError::AlreadyRunning(_)) if tokio::time::Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            Err(err) => return Err(err.to_string()),
        }
    }
}

/// Copies the stopped daemon's database, replacing the previous update's backup.
pub async fn backup(data_dir: &Path) -> Result<(), String> {
    let _lock = match lock(data_dir).await {
        Ok(lock) => lock,
        Err(err) => return Err(err),
    };
    let dir = match ensure_update_dir(data_dir) {
        Ok(dir) => dir,
        Err(err) => return Err(err),
    };
    if let Err(err) = remove_if_present(&dir.join(HEALTHY)) {
        return Err(err);
    }
    if let Err(err) =
        CoreDb::snapshot_into(&data_dir.join(DB_FILENAME), &backup_path(data_dir)).await
    {
        return Err(err.to_string());
    }
    let pending = dir.join(PENDING);
    match fs::write(&pending, "") {
        Ok(()) => Ok(()),
        Err(err) => Err(io_error("write", &pending, &err)),
    }
}

async fn migrations(db: &Path) -> Result<Migrations, String> {
    let options = SqliteConnectOptions::new()
        .filename(db)
        .read_only(true)
        .busy_timeout(Duration::from_secs(5));
    let read = |err: sqlx::Error| format!("Cannot read {}: {err}", db.display());
    let mut conn = match SqliteConnection::connect_with(&options).await {
        Ok(conn) => conn,
        Err(err) => return Err(read(err)),
    };
    let rows = sqlx::query_as::<_, (i64, Vec<u8>, bool)>(
        "SELECT version, checksum, success FROM _sqlx_migrations ORDER BY version",
    )
    .fetch_all(&mut conn)
    .await;
    let _ = conn.close().await;
    rows.map_err(read)
}

/// How the new release left the database. The old release refuses any migration it does not know,
/// so it can open the database exactly when the applied migrations still match the backup's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DatabaseState {
    Unchanged,
    /// Changed by a release that never became healthy.
    Migrated,
    /// Changed by a release that served clients, so the backup may miss their work.
    InUse,
}

impl DatabaseState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unchanged => "unchanged",
            Self::Migrated => "migrated",
            Self::InUse => "in-use",
        }
    }
}

pub async fn state(data_dir: &Path) -> Result<DatabaseState, String> {
    let _lock = match lock(data_dir).await {
        Ok(lock) => lock,
        Err(err) => return Err(err),
    };
    let before = match migrations(&backup_path(data_dir)).await {
        Ok(migrations) => migrations,
        Err(err) => return Err(err),
    };
    // A database the new release left unreadable is one the old release cannot open either.
    if migrations(&data_dir.join(DB_FILENAME))
        .await
        .is_ok_and(|now| now == before)
    {
        return Ok(DatabaseState::Unchanged);
    }
    Ok(if update_dir(data_dir).join(HEALTHY).exists() {
        DatabaseState::InUse
    } else {
        DatabaseState::Migrated
    })
}

/// Puts the backup back. Refuses once the new release was healthy, whatever the caller thinks.
pub async fn restore(data_dir: &Path) -> Result<(), String> {
    if update_dir(data_dir).join(HEALTHY).exists() {
        return Err("The new release already saved work in this database.".to_string());
    }
    let _lock = match lock(data_dir).await {
        Ok(lock) => lock,
        Err(err) => return Err(err),
    };
    let backup = backup_path(data_dir);
    if let Err(err) = migrations(&backup).await {
        return Err(err);
    }
    let db = data_dir.join(DB_FILENAME);
    // The new release's log would otherwise be replayed into the restored file.
    for suffix in ["-wal", "-shm"] {
        for file in [sidecar(&db, suffix), sidecar(&backup, suffix)] {
            if let Err(err) = remove_if_present(&file) {
                return Err(err);
            }
        }
    }
    // Same directory tree, so this is atomic and needs no more disk space.
    match fs::rename(&backup, &db) {
        Ok(()) => Ok(()),
        Err(err) => Err(io_error("restore", &db, &err)),
    }
}

/// Called once a daemon accepts clients. From here the database may hold work no backup has.
pub fn record_healthy(data_dir: &Path) -> Result<(), CoreError> {
    let dir = update_dir(data_dir);
    if !dir.join(PENDING).exists() {
        return Ok(());
    }
    match fs::write(dir.join(HEALTHY), "") {
        Ok(()) => {
            let _ = fs::remove_file(dir.join(PENDING));
            Ok(())
        }
        Err(err) => Err(CoreError::Io(format!("record a healthy update: {err}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn execute(db: &Path, sql: &str) {
        let options = SqliteConnectOptions::new().filename(db);
        let Ok(mut conn) = SqliteConnection::connect_with(&options).await else {
            panic!("open {}", db.display())
        };
        assert!(
            sqlx::raw_sql(sqlx::AssertSqlSafe(sql.to_string()))
                .execute(&mut conn)
                .await
                .is_ok()
        );
        let _ = conn.close().await;
    }

    const MIGRATE: &str = "CREATE TABLE future (id INTEGER);
        INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time)
        VALUES (9999, 'future', TRUE, x'00', 0);";

    #[tokio::test]
    async fn restores_only_a_database_the_new_release_changed_without_serving() {
        let Ok(dir) = tempfile::tempdir() else {
            panic!("tempdir")
        };
        let data = dir.path();
        let Ok(db) = CoreDb::open(data).await else {
            panic!("open database")
        };
        assert!(check(data).is_ok());
        db.close().await;
        let live = data.join(DB_FILENAME);

        assert_eq!(backup(data).await, Ok(()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for (path, mode) in [(update_dir(data), 0o700), (backup_path(data), 0o600)] {
                let permissions = fs::metadata(path).map(|meta| meta.permissions().mode() & 0o777);
                assert_eq!(permissions.ok(), Some(mode));
            }
        }
        assert_eq!(state(data).await, Ok(DatabaseState::Unchanged));

        execute(&live, MIGRATE).await;
        assert_eq!(state(data).await, Ok(DatabaseState::Migrated));
        assert!(CoreDb::open(data).await.is_err(), "sqlx must refuse it");
        assert_eq!(restore(data).await, Ok(()));
        match CoreDb::open(data).await {
            Ok(db) => db.close().await,
            Err(err) => panic!("restored database: {err}"),
        }

        assert_eq!(backup(data).await, Ok(()));
        assert!(record_healthy(data).is_ok());
        assert_eq!(state(data).await, Ok(DatabaseState::Unchanged));
        execute(&live, MIGRATE).await;
        assert_eq!(state(data).await, Ok(DatabaseState::InUse));
        assert!(restore(data).await.is_err());

        // The next update starts over: an earlier release's health says nothing about it.
        assert_eq!(backup(data).await, Ok(()));
        assert!(!update_dir(data).join(HEALTHY).exists());
    }

    #[test]
    fn backup_needs_room_for_the_database_and_headroom() {
        assert!(has_space(SPACE_HEADROOM_BYTES + 10, 10));
        assert!(!has_space(SPACE_HEADROOM_BYTES + 9, 10));
        assert!(!has_space(u64::MAX - 1, u64::MAX));
    }
}
