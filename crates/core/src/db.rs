//! SQLite pool configuration with separate single-writer and multi-reader pools,
//! secure directory/file permissions, and WAL maintenance.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use sqlx::sqlite::{
    SqliteAutoVacuum, SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous,
};
use sqlx::{ConnectOptions, Connection, SqlitePool};

use crate::CoreError;

pub const DB_FILENAME: &str = "kingscode.db";

/// Longest a write waits for the single writer connection. Healthy writes take milliseconds, so
/// a wait this long means something holds the writer; failing with a clear "database busy"
/// error (logged by `store::db_err`) beats waiting out the client's 30s RPC timeout, which is
/// also sqlx's default here.
const WRITER_ACQUIRE_TIMEOUT: Duration = Duration::from_secs(15);
/// Statements slower than this are logged at `warn`, naming the SQL that held the database.
const SLOW_STATEMENT_THRESHOLD: Duration = Duration::from_secs(1);
/// Writer SQLite page cache budget (~16 MiB; negative value means KiB).
const SQLITE_WRITER_CACHE_SIZE_PRAGMA: &str = "-16000";
/// Reader SQLite page cache budget (~4 MiB per connection x 4 readers = ~16 MiB; negative value means KiB).
const SQLITE_READER_CACHE_SIZE_PRAGMA: &str = "-4000";
/// Store SQLite temporary tables and sort buffers in memory.
const SQLITE_TEMP_STORE_PRAGMA: &str = "MEMORY";
/// On Windows, a mapping held by another connection prevents the WAL checkpoint from
/// shrinking the file. SQLite ignores ERROR_USER_MAPPED_FILE and reports the smaller
/// page count even though the space is still allocated on disk.
const SQLITE_MMAP_SIZE_PRAGMA: &str = if cfg!(windows) { "0" } else { "67108864" };
/// `PRAGMA auto_vacuum` value of a database that can give freed pages back without a rebuild.
const AUTO_VACUUM_INCREMENTAL: i64 = 2;
/// Freed space left in the file, since new writes soon use it again.
const KEPT_FREE_BYTES: i64 = 16 * 1024 * 1024;
/// Freeing a page can take 0.02 ms or over 1 ms, so batches grow only while they hold the writer
/// for less than half this long.
const RETURN_BATCH_TARGET: Duration = Duration::from_millis(5);
const RETURN_BATCH_PAGES: std::ops::RangeInclusive<i64> = 4..=256;
/// Resting 3x as long as each batch leaves the writer free 75% of the time.
const RETURN_REST_FACTOR: u32 = 3;
/// While a reader holds an old snapshot the WAL only grows, so stop before it fills the disk.
const MAX_WAL_BYTES: u64 = 128 * 1024 * 1024;

/// How much of the database file holds data.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DatabaseSpace {
    pub total_bytes: i64,
    /// Pages freed by deletes, still part of the file.
    pub free_bytes: i64,
    /// Whether [`CoreDb::return_free_space`] can shrink the file. False for a database created
    /// before this was the default, until [`CoreDb::rebuild`] runs once.
    pub incremental_vacuum: bool,
}

impl DatabaseSpace {
    pub fn live_bytes(&self) -> i64 {
        self.total_bytes.saturating_sub(self.free_bytes)
    }
}

/// Holds separated SQLite writer (`max_connections = 1`) and reader pools.
#[derive(Clone)]
pub struct CoreDb {
    writer: SqlitePool,
    reader: SqlitePool,
    data_dir: PathBuf,
    db_path: PathBuf,
    blobs_dir: PathBuf,
}

pub(crate) fn ensure_dir_0700(path: &Path) -> Result<(), CoreError> {
    if !path.exists()
        && let Err(err) = fs::create_dir_all(path)
    {
        return Err(CoreError::Io(format!(
            "failed to create directory {}: {err}",
            path.display()
        )));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = fs::set_permissions(path, fs::Permissions::from_mode(0o700)) {
            return Err(CoreError::Io(format!(
                "failed to set 0700 permissions on {}: {err}",
                path.display()
            )));
        }
    }
    Ok(())
}

pub(crate) fn ensure_file_0600(path: &Path) -> Result<(), CoreError> {
    #[cfg(unix)]
    if path.exists() {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = fs::set_permissions(path, fs::Permissions::from_mode(0o600)) {
            return Err(CoreError::Io(format!(
                "failed to set 0600 permissions on {}: {err}",
                path.display()
            )));
        }
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

impl CoreDb {
    /// Opens SQLite under `data_dir/kingscode.db`, runs migrations, and configures
    /// WAL mode with dedicated writer and reader pools.
    pub async fn open(data_dir: &Path) -> Result<Self, CoreError> {
        if let Err(err) = ensure_dir_0700(data_dir) {
            return Err(err);
        }
        let blobs_dir = data_dir.join("blobs");
        if let Err(err) = ensure_dir_0700(&blobs_dir) {
            return Err(err);
        }

        let db_path = data_dir.join(DB_FILENAME);
        let writer_opts = SqliteConnectOptions::new()
            .filename(&db_path)
            .create_if_missing(true)
            .foreign_keys(true)
            .busy_timeout(Duration::from_secs(5))
            // Only a new database takes this on; an existing one needs `rebuild`.
            .auto_vacuum(SqliteAutoVacuum::Incremental)
            .journal_mode(SqliteJournalMode::Wal)
            // SQLite normally keeps the WAL at its peak size for reuse. Trim it on reset so
            // one large write cannot leave incremental vacuum paused until shutdown.
            .pragma("journal_size_limit", MAX_WAL_BYTES.to_string())
            .synchronous(SqliteSynchronous::Normal)
            .pragma("cache_size", SQLITE_WRITER_CACHE_SIZE_PRAGMA)
            .pragma("temp_store", SQLITE_TEMP_STORE_PRAGMA)
            .pragma("mmap_size", SQLITE_MMAP_SIZE_PRAGMA)
            .log_slow_statements(log::LevelFilter::Warn, SLOW_STATEMENT_THRESHOLD);

        let writer = match SqlitePoolOptions::new()
            .max_connections(1)
            .acquire_timeout(WRITER_ACQUIRE_TIMEOUT)
            .connect_with(writer_opts)
            .await
        {
            Ok(pool) => pool,
            Err(err) => return Err(CoreError::Database(format!("open writer pool: {err}"))),
        };

        if let Err(err) = sqlx::migrate!("./migrations").run(&writer).await {
            // A rollback can restore the backup immediately after a rejected migration.
            // Wait for SQLite to release the WAL file before Windows tries to remove it.
            writer.close().await;
            return Err(CoreError::Database(format!("run migrations: {err}")));
        }

        if let Err(err) = ensure_file_0600(&db_path) {
            writer.close().await;
            return Err(err);
        }

        let reader_opts = SqliteConnectOptions::new()
            .filename(&db_path)
            .read_only(true)
            .foreign_keys(true)
            .busy_timeout(Duration::from_secs(5))
            .pragma("cache_size", SQLITE_READER_CACHE_SIZE_PRAGMA)
            .pragma("temp_store", SQLITE_TEMP_STORE_PRAGMA)
            .pragma("mmap_size", SQLITE_MMAP_SIZE_PRAGMA)
            .log_slow_statements(log::LevelFilter::Warn, SLOW_STATEMENT_THRESHOLD);

        let reader = match SqlitePoolOptions::new()
            .max_connections(4)
            .connect_with(reader_opts)
            .await
        {
            Ok(pool) => pool,
            Err(err) => {
                writer.close().await;
                return Err(CoreError::Database(format!("open reader pool: {err}")));
            }
        };

        Ok(Self {
            writer,
            reader,
            data_dir: data_dir.to_path_buf(),
            db_path,
            blobs_dir,
        })
    }

    pub fn writer(&self) -> &SqlitePool {
        &self.writer
    }

    pub fn reader(&self) -> &SqlitePool {
        &self.reader
    }

    /// The daemon data directory this database lives in.
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub fn blobs_dir(&self) -> &Path {
        &self.blobs_dir
    }

    /// Flushes the SQLite WAL cleanly and runs `PRAGMA optimize`.
    pub async fn checkpoint_and_optimize(&self) -> Result<(), CoreError> {
        if let Err(err) = sqlx::query("PRAGMA wal_checkpoint(TRUNCATE);")
            .execute(&self.writer)
            .await
        {
            return Err(CoreError::Database(format!("wal_checkpoint: {err}")));
        }
        if let Err(err) = sqlx::query("PRAGMA optimize;").execute(&self.writer).await {
            return Err(CoreError::Database(format!("pragma optimize: {err}")));
        }
        Ok(())
    }

    /// Runs a non-blocking `PRAGMA wal_checkpoint(PASSIVE)` and `PRAGMA optimize` on the writer
    /// pool. Safe to call periodically while readers and writers are active.
    pub async fn passive_checkpoint_and_optimize(&self) -> Result<(), CoreError> {
        if let Err(err) = sqlx::query("PRAGMA wal_checkpoint(PASSIVE);")
            .execute(&self.writer)
            .await
        {
            return Err(CoreError::Database(format!(
                "passive wal_checkpoint: {err}"
            )));
        }
        if let Err(err) = sqlx::query("PRAGMA optimize;").execute(&self.writer).await {
            return Err(CoreError::Database(format!("pragma optimize: {err}")));
        }
        Ok(())
    }

    /// Reads the size of the database and how much of it is free.
    pub async fn space(&self) -> Result<DatabaseSpace, CoreError> {
        // `auto_vacuum` is cached per connection and refreshed by its next read, so the connection
        // that reads `page_count` has to be the one that answers it after a rebuild.
        let mut reader = match self.reader.acquire().await {
            Ok(reader) => reader,
            Err(err) => return Err(CoreError::Database(format!("acquire reader: {err}"))),
        };
        let mut values = [0_i64; 4];
        for (value, pragma) in values.iter_mut().zip([
            "PRAGMA page_size",
            "PRAGMA page_count",
            "PRAGMA freelist_count",
            "PRAGMA auto_vacuum",
        ]) {
            *value = match sqlx::query_scalar(pragma).fetch_one(&mut *reader).await {
                Ok(read) => read,
                Err(err) => return Err(CoreError::Database(format!("{pragma}: {err}"))),
            };
        }
        let [page_size, page_count, free_pages, auto_vacuum] = values;
        Ok(DatabaseSpace {
            total_bytes: page_count.saturating_mul(page_size),
            free_bytes: free_pages.saturating_mul(page_size),
            incremental_vacuum: auto_vacuum == AUTO_VACUUM_INCREMENTAL,
        })
    }

    /// Gives freed pages back to the disk in small batches, so other writes keep going, and
    /// returns the bytes given back. Does nothing when `incremental_vacuum` is off.
    pub async fn return_free_space(&self) -> Result<i64, CoreError> {
        let before = match self.space().await {
            Ok(space) => space,
            Err(err) => return Err(err),
        };
        if !before.incremental_vacuum {
            return Ok(0);
        }
        let mut free_bytes = before.free_bytes;
        let mut batch = *RETURN_BATCH_PAGES.start();
        while free_bytes > KEPT_FREE_BYTES && !self.wal_is_over_limit() {
            let started = Instant::now();
            if let Err(err) = sqlx::query(sqlx::AssertSqlSafe(format!(
                "PRAGMA incremental_vacuum({batch})"
            )))
            .execute(&self.writer)
            .await
            {
                return Err(CoreError::Database(format!("incremental_vacuum: {err}")));
            }
            let held = started.elapsed();
            let after = match self.space().await {
                Ok(space) => space.free_bytes,
                Err(err) => return Err(err),
            };
            // New writes can use the free pages up faster than they are given back.
            if after >= free_bytes {
                break;
            }
            free_bytes = after;
            if held < RETURN_BATCH_TARGET / 2 {
                batch = (batch * 2).min(*RETURN_BATCH_PAGES.end());
            } else if held > RETURN_BATCH_TARGET {
                batch = (batch / 2).max(*RETURN_BATCH_PAGES.start());
            }
            let rest = held.saturating_mul(RETURN_REST_FACTOR);
            tokio::time::sleep(rest.max(Duration::from_millis(2))).await;
        }
        match self.space().await {
            Ok(after) => Ok(before.total_bytes.saturating_sub(after.total_bytes).max(0)),
            Err(err) => Err(err),
        }
    }

    fn wal_is_over_limit(&self) -> bool {
        let mut wal = self.db_path.clone().into_os_string();
        wal.push("-wal");
        fs::metadata(wal).is_ok_and(|wal| wal.len() > MAX_WAL_BYTES)
    }

    /// Rewrites the whole database without its free pages, and turns `incremental_vacuum` on.
    ///
    /// Every other write waits until this is done, and one that waits longer than
    /// `WRITER_ACQUIRE_TIMEOUT` fails, so call it only while no agent works. Needs about twice
    /// the live size in free disk space. A failure leaves the database as it was.
    pub async fn rebuild(&self) -> Result<(), CoreError> {
        let mut writer = match self.writer.acquire().await {
            Ok(writer) => writer,
            Err(err) => return Err(CoreError::Database(format!("acquire writer: {err}"))),
        };
        // A turn could have started since the daemon checked. Creation needs this same
        // single writer, so no turn can start between this check and the checkpoint.
        match sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (SELECT 1 FROM turns WHERE status = 'running')",
        )
        .fetch_one(&mut *writer)
        .await
        {
            Ok(true) => {
                return Err(CoreError::InvalidState(
                    "An agent is still working. Try again when it finishes.".to_string(),
                ));
            }
            Ok(false) => {}
            Err(err) => return Err(CoreError::Database(format!("check running turns: {err}"))),
        }
        // `VACUUM` copies the database into a temporary one, which must not end up in memory.
        let mut result = Ok(());
        for statement in [
            "PRAGMA temp_store = FILE",
            "PRAGMA auto_vacuum = INCREMENTAL",
            "VACUUM",
        ] {
            if let Err(err) = sqlx::query(statement).execute(&mut *writer).await {
                result = Err(CoreError::Database(format!("{statement}: {err}")));
                break;
            }
        }
        if let Err(err) = sqlx::query(sqlx::AssertSqlSafe(format!(
            "PRAGMA temp_store = {SQLITE_TEMP_STORE_PRAGMA}"
        )))
        .execute(&mut *writer)
        .await
        {
            tracing::warn!("could not restore temp_store after a rebuild: {err}");
        }
        if result.is_ok() {
            // A busy checkpoint returns a flag, even though the rebuild committed.
            match sqlx::query_scalar::<_, bool>("PRAGMA wal_checkpoint(TRUNCATE)")
                .fetch_one(&mut *writer)
                .await
            {
                Ok(false) => {}
                Ok(true) => {
                    tracing::warn!("database rebuilt, WAL truncation deferred by a busy reader")
                }
                Err(err) => tracing::warn!("could not empty the WAL after a rebuild: {err}"),
            }
        }
        result
    }

    /// Closes both pools cleanly.
    pub async fn close(&self) {
        // Start closing both pools even if a checked-out connection outlives shutdown.
        tokio::join!(self.reader.close(), self.writer.close());
    }

    /// Seeds a new desktop development instance with project data. Its identity, remote
    /// credentials and exposure settings must be independent of the installed instance.
    pub async fn seed_development_database(
        src_db: &Path,
        dest_dir: &Path,
    ) -> Result<(), CoreError> {
        if let Err(error) = ensure_dir_0700(dest_dir) {
            return Err(error);
        }
        // Keep the unfiltered copy private and outside the daemon's startup path.
        let staging = match tempfile::tempdir_in(dest_dir) {
            Ok(directory) => directory,
            Err(error) => return Err(CoreError::Io(format!("create seed directory: {error}"))),
        };
        let staged_path = staging.path().join(DB_FILENAME);
        if let Err(error) = Self::snapshot_into(src_db, &staged_path).await {
            return Err(error);
        }
        // Migrate older release databases before referencing the remote-control tables.
        let staged = match Self::open(staging.path()).await {
            Ok(database) => database,
            Err(error) => return Err(error),
        };
        let reset = sqlx::raw_sql(
            "DELETE FROM peer_link_requests; DELETE FROM peer_links; DELETE FROM auth_clients;
             DELETE FROM auth_pairing_tokens; DELETE FROM environment_meta;",
        )
        .execute(staged.writer())
        .await;
        staged.close().await;
        if let Err(error) = reset {
            return Err(CoreError::Database(format!(
                "clear remote access in development seed: {error}"
            )));
        }
        // VACUUM INTO also discards free pages that held deleted credentials.
        Self::snapshot_into(&staged_path, &dest_dir.join(DB_FILENAME)).await
    }

    /// Writes a consistent copy of the database at `src_db` to `dest_db` with `VACUUM INTO`.
    ///
    /// The source is opened read-only, so this is safe while another KingsCode instance is
    /// using it (WAL contents are included). The copy is written to a temp file and renamed into
    /// place, so `dest_db` never exists in a half-written state.
    pub async fn snapshot_into(src_db: &Path, dest_db: &Path) -> Result<(), CoreError> {
        let tmp_path = dest_db.with_extension("db.snapshot-tmp");
        let _ = fs::remove_file(&tmp_path);

        let src_opts = SqliteConnectOptions::new()
            .filename(src_db)
            .read_only(true)
            .busy_timeout(Duration::from_secs(5));
        let mut conn = match sqlx::SqliteConnection::connect_with(&src_opts).await {
            Ok(conn) => conn,
            Err(err) => return Err(CoreError::Database(format!("open snapshot source: {err}"))),
        };
        let tmp_str = tmp_path.to_string_lossy().into_owned();
        let vacuum = sqlx::query("VACUUM INTO ?1")
            .bind(tmp_str)
            .execute(&mut conn)
            .await;
        let _ = sqlx::Connection::close(conn).await;
        if let Err(err) = vacuum {
            let _ = fs::remove_file(&tmp_path);
            return Err(CoreError::Database(format!("vacuum into snapshot: {err}")));
        }

        if let Err(err) = fs::rename(&tmp_path, dest_db) {
            let _ = fs::remove_file(&tmp_path);
            return Err(CoreError::Io(format!(
                "failed to move snapshot to {}: {err}",
                dest_db.display()
            )));
        }
        ensure_file_0600(dest_db)
    }
}
