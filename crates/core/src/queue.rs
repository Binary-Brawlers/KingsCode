//! Per-thread follow-up message queue.
//!
//! Every change appends a durable `QueueUpdated` event carrying the whole queue, so clients
//! rebuild it from thread replay like any other thread state. Draining (starting the next
//! message when a turn ends) is the agent manager's job; this module only stores.

use kingscode_protocol::{AgentConfigValue, AttachmentRef, DurableEvent, QueuedMessage, Thread};
use sqlx::sqlite::SqliteRow;
use sqlx::{Sqlite, SqliteExecutor, Transaction};
use uuid::Uuid;

use crate::CoreError;
use crate::store::{CoreStore, db_err, now_epoch_ms, row_i64, row_opt_str, row_str};

const QUEUE_COLUMNS: &str = "id, thread_id, position, prompt_text, attachments_json, message_id, \
                             model, config_values_json, created_at_ms, provider_text, context_json, \
                             provider_agent_id";

/// The content of a message to queue.
#[derive(Debug, Clone, Default)]
pub struct NewQueuedMessage {
    pub text: String,
    pub attachments: Vec<AttachmentRef>,
    pub message_id: Option<String>,
    pub model: Option<String>,
    pub config_values: Vec<AgentConfigValue>,
    /// Agent-facing prompt when it differs from the displayed `text`.
    pub provider_text: Option<String>,
    /// Structured client context (for example inline diff comments).
    pub context_json: Option<serde_json::Value>,
    /// The agent to run this message on when it differs from the thread's.
    pub provider_agent_id: Option<String>,
    /// The scheduled delivery this message carries into its queue row and later its turn; `None`
    /// for an ordinary send.
    pub scheduled_delivery_id: Option<String>,
    /// Whether the message came from a caller allowed to operate the computer. Set by the daemon
    /// from the caller's permissions, never from client input, and not part of the protocol type.
    pub can_operate_computer: bool,
}

/// Moves the messages queued for a thread's current agent and model along with the thread when it
/// switches to another one.
#[derive(Debug, Clone, Copy)]
pub struct QueuedMessagesMove<'a> {
    /// Replaces the moved messages' options, which only suit the model they were queued for.
    pub config_values: &'a [AgentConfigValue],
    /// Whether the caller may operate the computer. One who may not takes that permission away
    /// from the messages they move, since they choose what those run on.
    pub can_operate_computer: bool,
}

fn decode_json<T: serde::de::DeserializeOwned>(raw: &str, what: &str) -> Result<T, CoreError> {
    match serde_json::from_str::<T>(raw) {
        Ok(value) => Ok(value),
        Err(err) => Err(CoreError::Serialization(format!("decode {what}: {err}"))),
    }
}

fn encode_json<T: serde::Serialize>(value: &T, what: &str) -> Result<String, CoreError> {
    match serde_json::to_string(value) {
        Ok(json) => Ok(json),
        Err(err) => Err(CoreError::Serialization(format!("encode {what}: {err}"))),
    }
}

fn row_to_queued_message(row: &SqliteRow) -> Result<QueuedMessage, CoreError> {
    let attachments = match row_str(row, "attachments_json") {
        Ok(raw) => match decode_json::<Vec<AttachmentRef>>(&raw, "queued attachments") {
            Ok(list) => list,
            Err(err) => return Err(err),
        },
        Err(err) => return Err(err),
    };
    let config_values = match row_str(row, "config_values_json") {
        Ok(raw) => match decode_json::<Vec<AgentConfigValue>>(&raw, "queued config values") {
            Ok(list) => list,
            Err(err) => return Err(err),
        },
        Err(err) => return Err(err),
    };
    let context_json = match row_opt_str(row, "context_json") {
        Ok(Some(raw)) => match decode_json::<serde_json::Value>(&raw, "queued context") {
            Ok(value) => Some(value),
            Err(err) => return Err(err),
        },
        Ok(None) => None,
        Err(err) => return Err(err),
    };
    Ok(QueuedMessage {
        id: match row_str(row, "id") {
            Ok(v) => v,
            Err(err) => return Err(err),
        },
        thread_id: match row_str(row, "thread_id") {
            Ok(v) => v,
            Err(err) => return Err(err),
        },
        position: match row_i64(row, "position") {
            Ok(v) => v,
            Err(err) => return Err(err),
        },
        text: match row_str(row, "prompt_text") {
            Ok(v) => v,
            Err(err) => return Err(err),
        },
        attachments,
        message_id: match row_opt_str(row, "message_id") {
            Ok(v) => v,
            Err(err) => return Err(err),
        },
        model: match row_opt_str(row, "model") {
            Ok(v) => v,
            Err(err) => return Err(err),
        },
        config_values,
        provider_text: match row_opt_str(row, "provider_text") {
            Ok(v) => v,
            Err(err) => return Err(err),
        },
        context_json,
        provider_agent_id: match row_opt_str(row, "provider_agent_id") {
            Ok(v) => v,
            Err(err) => return Err(err),
        },
        created_at_ms: match row_i64(row, "created_at_ms") {
            Ok(v) => v,
            Err(err) => return Err(err),
        },
    })
}

/// Encodes optional client context for its JSON text column.
fn encode_context(context_json: Option<&serde_json::Value>) -> Result<Option<String>, CoreError> {
    match context_json {
        Some(value) => match encode_json(value, "queued context") {
            Ok(json) => Ok(Some(json)),
            Err(err) => Err(err),
        },
        None => Ok(None),
    }
}

async fn read_queue(
    executor: impl SqliteExecutor<'_>,
    thread_id: &str,
) -> Result<Vec<QueuedMessage>, CoreError> {
    let rows = match sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT {QUEUE_COLUMNS} FROM queued_messages WHERE thread_id = ? \
         ORDER BY position ASC, created_at_ms ASC"
    )))
    .bind(thread_id)
    .fetch_all(executor)
    .await
    {
        Ok(rows) => rows,
        Err(err) => return Err(db_err("list_queued_messages", err)),
    };
    let mut list = Vec::with_capacity(rows.len());
    for row in &rows {
        match row_to_queued_message(row) {
            Ok(item) => list.push(item),
            Err(err) => return Err(err),
        }
    }
    Ok(list)
}

/// Applies a [`QueuedMessagesMove`] inside the transaction that switches the thread. Messages
/// queued for another agent or model keep it. Returns the new queue when any message changed.
pub(crate) async fn move_queued_messages_to_model(
    tx: &mut Transaction<'_, Sqlite>,
    previous: &Thread,
    next_agent_id: &str,
    next_model: Option<&str>,
    queue_move: QueuedMessagesMove<'_>,
) -> Result<Option<Vec<QueuedMessage>>, CoreError> {
    let config_values_json = match encode_json(&queue_move.config_values, "queued config values") {
        Ok(json) => json,
        Err(err) => return Err(err),
    };
    // A message that names only another model meant that model on the agent the thread is leaving.
    let pinned = match sqlx::query(
        "UPDATE queued_messages SET provider_agent_id = ? \
         WHERE thread_id = ? AND provider_agent_id IS NULL \
         AND model IS NOT NULL AND model IS NOT ?",
    )
    .bind(&previous.provider_agent_id)
    .bind(&previous.id)
    .bind(&previous.model)
    .execute(&mut **tx)
    .await
    {
        Ok(result) => result.rows_affected(),
        Err(err) => return Err(db_err("pin queued messages to their agent", err)),
    };
    let moved = match sqlx::query(
        "UPDATE queued_messages SET provider_agent_id = ?, model = ?, config_values_json = ?, \
         can_operate_computer = can_operate_computer AND ? \
         WHERE thread_id = ? AND (provider_agent_id IS NULL OR provider_agent_id = ?) \
         AND (model IS NULL OR model = ?)",
    )
    .bind(next_agent_id)
    .bind(next_model)
    .bind(&config_values_json)
    .bind(queue_move.can_operate_computer)
    .bind(&previous.id)
    .bind(&previous.provider_agent_id)
    .bind(&previous.model)
    .execute(&mut **tx)
    .await
    {
        Ok(result) => result.rows_affected(),
        Err(err) => return Err(db_err("move_queued_messages_to_model", err)),
    };
    if pinned + moved == 0 {
        return Ok(None);
    }
    match read_queue(&mut **tx, &previous.id).await {
        Ok(queue) => Ok(Some(queue)),
        Err(err) => Err(err),
    }
}

fn not_found(queued_message_id: &str) -> CoreError {
    CoreError::NotFound(format!("queued message '{queued_message_id}'"))
}

impl CoreStore {
    /// The thread's queue in run order.
    pub async fn list_queued_messages(
        &self,
        thread_id: &str,
    ) -> Result<Vec<QueuedMessage>, CoreError> {
        read_queue(self.db().reader(), thread_id).await
    }

    /// One queued message by ID, or the next to run when `queued_message_id` is `None`.
    pub async fn get_queued_message(
        &self,
        thread_id: &str,
        queued_message_id: Option<&str>,
    ) -> Result<Option<QueuedMessage>, CoreError> {
        let list = match self.list_queued_messages(thread_id).await {
            Ok(list) => list,
            Err(err) => return Err(err),
        };
        Ok(match queued_message_id {
            Some(id) => list.into_iter().find(|item| item.id == id),
            None => list.into_iter().next(),
        })
    }

    /// Adds a message at the end of the queue, or at the front when `at_front` is set (a steer).
    pub async fn enqueue_message(
        &self,
        thread_id: &str,
        message: NewQueuedMessage,
        at_front: bool,
    ) -> Result<QueuedMessage, CoreError> {
        let id = Uuid::new_v4().to_string();
        let attachments_json = match encode_json(&message.attachments, "queued attachments") {
            Ok(json) => json,
            Err(err) => return Err(err),
        };
        let config_values_json = match encode_json(&message.config_values, "queued config values") {
            Ok(json) => json,
            Err(err) => return Err(err),
        };
        let context_json = match encode_context(message.context_json.as_ref()) {
            Ok(json) => json,
            Err(err) => return Err(err),
        };
        let position_sql = if at_front {
            "(SELECT COALESCE(MIN(position), 1) - 1 FROM queued_messages WHERE thread_id = ?)"
        } else {
            "(SELECT COALESCE(MAX(position), 0) + 1 FROM queued_messages WHERE thread_id = ?)"
        };
        let now_ms = now_epoch_ms();
        let mut tx = match self.db().writer().begin().await {
            Ok(tx) => tx,
            Err(err) => return Err(db_err("begin enqueue_message tx", err)),
        };
        if let Some(delivery_id) = message.scheduled_delivery_id.as_deref()
            && let Err(err) =
                crate::scheduled_messages::refuse_sent_delivery(&mut tx, delivery_id).await
        {
            return Err(err);
        }
        let inserted = sqlx::query(sqlx::AssertSqlSafe(format!(
            "INSERT INTO queued_messages ({QUEUE_COLUMNS}, can_operate_computer, \
             scheduled_delivery_id) \
             VALUES (?, ?, {position_sql}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )))
        .bind(&id)
        .bind(thread_id)
        .bind(thread_id)
        .bind(&message.text)
        .bind(&attachments_json)
        .bind(&message.message_id)
        .bind(&message.model)
        .bind(&config_values_json)
        .bind(now_ms)
        .bind(&message.provider_text)
        .bind(&context_json)
        .bind(&message.provider_agent_id)
        .bind(message.can_operate_computer)
        .bind(&message.scheduled_delivery_id)
        .execute(&mut *tx)
        .await;
        if let Err(err) = inserted {
            // Only a repeat of the same delivery is a repeat; any other clash is a real error.
            if let Some(delivery_id) = message.scheduled_delivery_id.as_deref()
                && let Ok(true) = sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS (SELECT 1 FROM queued_messages WHERE scheduled_delivery_id = ?)",
                )
                .bind(delivery_id)
                .fetch_one(&mut *tx)
                .await
            {
                return Err(CoreError::ScheduledDeliveryAlreadyStarted(
                    delivery_id.to_string(),
                ));
            }
            return Err(db_err("enqueue_message", err));
        }
        if let Some(delivery_id) = message.scheduled_delivery_id.as_deref()
            && let Err(err) = crate::scheduled_messages::mark_admitted(
                &mut tx,
                delivery_id,
                thread_id,
                None,
                Some(&id),
                now_ms,
            )
            .await
        {
            return Err(err);
        }
        if let Err(err) = tx.commit().await {
            return Err(db_err("commit enqueue_message tx", err));
        }

        let queue = match self.publish_queue(thread_id).await {
            Ok(queue) => queue,
            Err(err) => return Err(err),
        };
        match queue.into_iter().find(|item| item.id == id) {
            Some(item) => Ok(item),
            None => Err(not_found(&id)),
        }
    }

    /// The scheduled delivery ID a queued message carries, if any. Fails when the message is gone:
    /// it was started or removed, and must not be sent as an ordinary one.
    pub async fn queued_message_scheduled_delivery_id(
        &self,
        thread_id: &str,
        queued_message_id: &str,
    ) -> Result<Option<String>, CoreError> {
        match sqlx::query_scalar::<_, Option<String>>(
            "SELECT scheduled_delivery_id FROM queued_messages \
             WHERE id = ? AND thread_id = ?",
        )
        .bind(queued_message_id)
        .bind(thread_id)
        .fetch_optional(self.db().reader())
        .await
        {
            Ok(Some(delivery_id)) => Ok(delivery_id),
            Ok(None) => Err(not_found(queued_message_id)),
            Err(err) => Err(db_err("queued_message_scheduled_delivery_id", err)),
        }
    }

    /// Whether the turn this message starts may use the computer. `false` when the message is gone.
    ///
    /// The permission is only ever taken away, so reading it after the message's content can never
    /// pair a permission with content it was not given for.
    pub async fn queued_message_can_operate_computer(
        &self,
        thread_id: &str,
        queued_message_id: &str,
    ) -> Result<bool, CoreError> {
        match sqlx::query_scalar::<_, bool>(
            "SELECT can_operate_computer FROM queued_messages WHERE id = ? AND thread_id = ?",
        )
        .bind(queued_message_id)
        .bind(thread_id)
        .fetch_optional(self.db().reader())
        .await
        {
            Ok(Some(can_operate_computer)) => Ok(can_operate_computer),
            Ok(None) => Ok(false),
            Err(err) => Err(db_err("queued_message_can_operate_computer", err)),
        }
    }

    /// Takes away a queued message's permission to use the computer.
    pub async fn revoke_queued_message_computer_use(
        &self,
        thread_id: &str,
        queued_message_id: &str,
    ) -> Result<(), CoreError> {
        match sqlx::query(
            "UPDATE queued_messages SET can_operate_computer = 0 WHERE id = ? AND thread_id = ?",
        )
        .bind(queued_message_id)
        .bind(thread_id)
        .execute(self.db().writer())
        .await
        {
            Ok(_) => Ok(()),
            Err(err) => Err(db_err("revoke_queued_message_computer_use", err)),
        }
    }

    /// Removes a queued message (cancelled, or started as a turn). Returns `false` if it was
    /// already gone.
    pub async fn remove_queued_message(
        &self,
        thread_id: &str,
        queued_message_id: &str,
    ) -> Result<bool, CoreError> {
        let result = match sqlx::query("DELETE FROM queued_messages WHERE id = ? AND thread_id = ?")
            .bind(queued_message_id)
            .bind(thread_id)
            .execute(self.db().writer())
            .await
        {
            Ok(result) => result,
            Err(err) => return Err(db_err("remove_queued_message", err)),
        };
        let removed = result.rows_affected() > 0;
        if removed && let Err(err) = self.publish_queue(thread_id).await {
            return Err(err);
        }
        Ok(removed)
    }

    /// Moves a queued message before `before_queued_message_id`, or to the end when `None`.
    pub async fn move_queued_message(
        &self,
        thread_id: &str,
        queued_message_id: &str,
        before_queued_message_id: Option<&str>,
    ) -> Result<Vec<QueuedMessage>, CoreError> {
        let mut order = match self.list_queued_messages(thread_id).await {
            Ok(list) => list,
            Err(err) => return Err(err),
        };
        let Some(from) = order.iter().position(|item| item.id == queued_message_id) else {
            return Err(not_found(queued_message_id));
        };
        if before_queued_message_id == Some(queued_message_id) {
            return Ok(order);
        }
        let moved = order.remove(from);
        let to = match before_queued_message_id {
            Some(before_id) => match order.iter().position(|item| item.id == before_id) {
                Some(index) => index,
                None => return Err(not_found(before_id)),
            },
            None => order.len(),
        };
        order.insert(to, moved);

        let mut tx = match self.db().writer().begin().await {
            Ok(tx) => tx,
            Err(err) => return Err(db_err("begin move_queued_message tx", err)),
        };
        for (position, item) in (1_i64..).zip(order.iter()) {
            if let Err(err) = sqlx::query(
                "UPDATE queued_messages SET position = ? WHERE id = ? AND thread_id = ?",
            )
            .bind(position)
            .bind(&item.id)
            .bind(thread_id)
            .execute(&mut *tx)
            .await
            {
                return Err(db_err("move_queued_message", err));
            }
        }
        if let Err(err) = tx.commit().await {
            return Err(db_err("commit move_queued_message tx", err));
        }
        self.publish_queue(thread_id).await
    }

    /// Replaces a queued message's text, and its attachments when `attachments` is given.
    ///
    /// `provider_text` and `context_json` are always replaced (cleared when `None`): they
    /// describe the old text and would be stale after an edit.
    ///
    /// An editor who may not operate the computer takes that permission away from the message. One
    /// who may does not add it, since attachments and settings from the first author can remain.
    #[allow(clippy::too_many_arguments)]
    pub async fn edit_queued_message(
        &self,
        thread_id: &str,
        queued_message_id: &str,
        text: &str,
        attachments: Option<&[AttachmentRef]>,
        provider_text: Option<&str>,
        context_json: Option<&serde_json::Value>,
        editor_can_operate_computer: bool,
    ) -> Result<Vec<QueuedMessage>, CoreError> {
        let context_json = match encode_context(context_json) {
            Ok(json) => json,
            Err(err) => return Err(err),
        };
        let attachments_json = match attachments {
            Some(list) => match encode_json(&list, "queued attachments") {
                Ok(json) => Some(json),
                Err(err) => return Err(err),
            },
            None => None,
        };
        let result = match sqlx::query(
            "UPDATE queued_messages SET prompt_text = ?, \
             attachments_json = COALESCE(?, attachments_json), provider_text = ?, context_json = ?, \
             can_operate_computer = can_operate_computer AND ? \
             WHERE id = ? AND thread_id = ?",
        )
        .bind(text)
        .bind(&attachments_json)
        .bind(provider_text)
        .bind(&context_json)
        .bind(editor_can_operate_computer)
        .bind(queued_message_id)
        .bind(thread_id)
        .execute(self.db().writer())
        .await
        {
            Ok(result) => result,
            Err(err) => return Err(db_err("edit_queued_message", err)),
        };
        if result.rows_affected() == 0 {
            return Err(not_found(queued_message_id));
        }
        self.publish_queue(thread_id).await
    }

    /// Records the current queue as a `QueueUpdated` event and returns it.
    pub(crate) async fn publish_queue(
        &self,
        thread_id: &str,
    ) -> Result<Vec<QueuedMessage>, CoreError> {
        let queued = match self.list_queued_messages(thread_id).await {
            Ok(list) => list,
            Err(err) => return Err(err),
        };
        match self
            .append_durable_event(
                thread_id,
                None,
                DurableEvent::QueueUpdated {
                    thread_id: thread_id.to_string(),
                    queued: queued.clone(),
                },
            )
            .await
        {
            Ok(_) => Ok(queued),
            Err(err) => Err(err),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fmt::Debug;

    use sqlx::sqlite::{
        SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous,
    };

    use super::NewQueuedMessage;
    use crate::{CoreDb, CoreStore};

    fn checked<T, E: Debug>(result: Result<T, E>) -> T {
        match result {
            Ok(value) => value,
            Err(error) => panic!("unexpected error: {error:?}"),
        }
    }

    #[tokio::test]
    async fn computer_use_permission_is_kept_only_from_a_known_author_and_never_gained() {
        let temp = checked(tempfile::tempdir());
        let pool = checked(
            SqlitePoolOptions::new()
                .connect_with(
                    SqliteConnectOptions::new()
                        .filename(temp.path().join(crate::db::DB_FILENAME))
                        .create_if_missing(true)
                        // As the app opens it. SQLite's defaults flush every migration to disk.
                        .journal_mode(SqliteJournalMode::Wal)
                        .synchronous(SqliteSynchronous::Normal),
                )
                .await,
        );
        // A message queued before the column existed.
        checked(sqlx::migrate!("./migrations").run_to(36, &pool).await);
        for statement in [
            "INSERT INTO projects (id, name, root_path, default_branch, created_at_ms, updated_at_ms)
             VALUES ('p', 'Project', '/repo', 'main', 1, 1)",
            "INSERT INTO threads (id, project_id, title, provider, provider_agent_id, workspace_mode,
                 status, created_at_ms, updated_at_ms)
             VALUES ('t', 'p', 'Thread', 'acp', 'codex', 'local', 'idle', 1, 1)",
            "INSERT INTO queued_messages (id, thread_id, position, prompt_text, created_at_ms)
             VALUES ('old', 't', 1, 'queued earlier', 1)",
        ] {
            checked(sqlx::query(statement).execute(&pool).await);
        }
        pool.close().await;

        let store = CoreStore::new(checked(CoreDb::open(temp.path()).await));
        assert!(!checked(
            store.queued_message_can_operate_computer("t", "old").await
        ));
        assert!(!checked(
            store
                .queued_message_can_operate_computer("t", "missing")
                .await
        ));
        let trusted = checked(
            store
                .enqueue_message(
                    "t",
                    NewQueuedMessage {
                        text: "mine".to_string(),
                        can_operate_computer: true,
                        ..NewQueuedMessage::default()
                    },
                    false,
                )
                .await,
        );

        // The stored permission survives a restart.
        store.db().close().await;
        let store = CoreStore::new(checked(CoreDb::open(temp.path()).await));
        let can_operate =
            async |id: &str| checked(store.queued_message_can_operate_computer("t", id).await);
        assert!(can_operate(&trusted.id).await);

        for (id, editor_can_operate, expected) in [
            ("old", true, false),
            (trusted.id.as_str(), true, true),
            (trusted.id.as_str(), false, false),
            (trusted.id.as_str(), true, false),
        ] {
            checked(
                store
                    .edit_queued_message("t", id, "edited", None, None, None, editor_can_operate)
                    .await,
            );
            assert_eq!(can_operate(id).await, expected);
        }
    }
}
