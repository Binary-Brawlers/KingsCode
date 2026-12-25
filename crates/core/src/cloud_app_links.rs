//! Which KingsCode Cloud app each project folder deployed to. Deleting a project deletes its links.

use std::path::{Component, Path};

use sqlx::sqlite::SqliteRow;

use crate::CoreError;
use crate::store::{CoreStore, db_err, now_epoch_ms, row_i64, row_str};

/// The Cloud app one project folder deploys to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloudAppLink {
    pub project_id: String,
    /// Relative to the project root with forward slashes, `.` for the root itself.
    pub directory: String,
    pub app_id: String,
    /// The app's name when it was linked; Cloud may have renamed it since.
    pub app_name: String,
    pub updated_at_ms: i64,
}

/// The one spelling a folder is stored under, so `./web/` and `web` are the same link.
fn normalize_directory(directory: &str) -> Result<String, CoreError> {
    let mut folders = Vec::new();
    for part in Path::new(directory).components() {
        match part {
            Component::CurDir => {}
            Component::Normal(folder) => folders.push(folder.to_string_lossy()),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(CoreError::InvalidInput(
                    "`directory` must be a relative path inside the project, without `..`"
                        .to_string(),
                ));
            }
        }
    }
    Ok(if folders.is_empty() {
        ".".to_string()
    } else {
        folders.join("/")
    })
}

fn row_to_link(row: &SqliteRow) -> Result<CloudAppLink, CoreError> {
    match (
        row_str(row, "project_id"),
        row_str(row, "directory"),
        row_str(row, "app_id"),
        row_str(row, "app_name"),
        row_i64(row, "updated_at_ms"),
    ) {
        (Ok(project_id), Ok(directory), Ok(app_id), Ok(app_name), Ok(updated_at_ms)) => {
            Ok(CloudAppLink {
                project_id,
                directory,
                app_id,
                app_name,
                updated_at_ms,
            })
        }
        (Err(err), ..)
        | (_, Err(err), ..)
        | (_, _, Err(err), ..)
        | (_, _, _, Err(err), _)
        | (.., Err(err)) => Err(err),
    }
}

impl CoreStore {
    /// The app `directory` of the project deployed to, or `None` when it is not linked. Folders
    /// above and below it have links of their own and are not looked at.
    ///
    /// # Errors
    /// `InvalidInput` when `directory` is absolute or has a `..`, or a database error.
    pub async fn get_cloud_app_link(
        &self,
        project_id: &str,
        directory: &str,
    ) -> Result<Option<CloudAppLink>, CoreError> {
        let directory = match normalize_directory(directory) {
            Ok(directory) => directory,
            Err(err) => return Err(err),
        };
        match sqlx::query("SELECT * FROM cloud_app_links WHERE project_id = ? AND directory = ?")
            .bind(project_id)
            .bind(directory)
            .fetch_optional(self.db().reader())
            .await
        {
            Ok(Some(row)) => row_to_link(&row).map(Some),
            Ok(None) => Ok(None),
            Err(err) => Err(db_err("get_cloud_app_link", err)),
        }
    }

    /// Links `directory` of the project to a Cloud app and returns whether it did. One app may be
    /// linked from several folders.
    ///
    /// `replaced_app_id` is the app the caller knows the folder to be linked to, `None` for none.
    /// When someone changed or removed that link since, theirs stays and nothing is saved.
    ///
    /// # Errors
    /// `NotFound` when the project does not exist, `InvalidInput` when `directory` is absolute or
    /// has a `..` or the app's ID or name is blank, or a database error.
    pub async fn save_cloud_app_link(
        &self,
        project_id: &str,
        directory: &str,
        replaced_app_id: Option<&str>,
        app_id: &str,
        app_name: &str,
    ) -> Result<bool, CoreError> {
        let directory = match normalize_directory(directory) {
            Ok(directory) => directory,
            Err(err) => return Err(err),
        };
        if app_id.trim().is_empty() || app_name.trim().is_empty() {
            return Err(CoreError::InvalidInput(
                "a linked app needs an ID and a name".to_string(),
            ));
        }
        if let Err(err) = self.get_project(project_id).await {
            return Err(err);
        }
        match sqlx::query(
            "INSERT INTO cloud_app_links (project_id, directory, app_id, app_name, updated_at_ms)
             SELECT ?1, ?2, ?3, ?4, ?5
             WHERE (SELECT app_id FROM cloud_app_links WHERE project_id = ?1 AND directory = ?2) IS ?6
                OR (SELECT app_id FROM cloud_app_links WHERE project_id = ?1 AND directory = ?2) = ?3
             ON CONFLICT (project_id, directory) DO UPDATE SET
                 app_id = excluded.app_id,
                 app_name = excluded.app_name,
                 updated_at_ms = excluded.updated_at_ms",
        )
        .bind(project_id)
        .bind(directory)
        .bind(app_id)
        .bind(app_name)
        .bind(now_epoch_ms())
        .bind(replaced_app_id)
        .execute(self.db().writer())
        .await
        {
            Ok(result) => Ok(result.rows_affected() > 0),
            Err(err) => Err(db_err("save_cloud_app_link", err)),
        }
    }

    /// Forgets that `directory` deploys to `app_id` and returns whether it was linked to it. A link
    /// to another app stays. The app itself keeps running.
    ///
    /// # Errors
    /// `InvalidInput` when `directory` is absolute or has a `..`, or a database error.
    pub async fn delete_cloud_app_link(
        &self,
        project_id: &str,
        directory: &str,
        app_id: &str,
    ) -> Result<bool, CoreError> {
        let directory = match normalize_directory(directory) {
            Ok(directory) => directory,
            Err(err) => return Err(err),
        };
        match sqlx::query(
            "DELETE FROM cloud_app_links WHERE project_id = ? AND directory = ? AND app_id = ?",
        )
        .bind(project_id)
        .bind(directory)
        .bind(app_id)
        .execute(self.db().writer())
        .await
        {
            Ok(result) => Ok(result.rows_affected() > 0),
            Err(err) => Err(db_err("delete_cloud_app_link", err)),
        }
    }

    /// Every link of every project, whichever Cloud account its app belongs to.
    ///
    /// # Errors
    /// A database error.
    pub async fn list_cloud_app_links(&self) -> Result<Vec<CloudAppLink>, CoreError> {
        match sqlx::query("SELECT * FROM cloud_app_links ORDER BY project_id, directory")
            .fetch_all(self.db().reader())
            .await
        {
            Ok(rows) => rows.iter().map(row_to_link).collect(),
            Err(err) => Err(db_err("list_cloud_app_links", err)),
        }
    }
}
