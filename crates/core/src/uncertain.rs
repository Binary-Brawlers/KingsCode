//! Outside actions whose result was lost: they may have worked, so nothing repeats them by itself.
//!
//! When KingsCode closes while a knight's request is on its way, the knight comes back without
//! knowing whether it arrived. The model is told so, but is not trusted to remember: the action is
//! kept here, and [`CoreStore::guard_tool_call`] refuses to repeat it until the owner chooses.
//! After "retry" exactly one matching call passes. An outside service that cannot say what it did
//! can still act twice on one request; nothing here can promise more than one request from us.

use kingscode_protocol::BotItemQuestion;
use serde_json::Value;
use sqlx::Row;
use sqlx::sqlite::SqliteRow;
use uuid::Uuid;

use crate::CoreError;
use crate::external::{ExternalAction, external_action};
use crate::rules::RuleVerdict;
use crate::store::{CoreStore, db_err, now_epoch_ms};

/// What is known, and decided, about an interrupted action.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UncertainStatus {
    /// Its result was lost. Nobody was asked yet.
    Found,
    /// The owner is asked what to do.
    Asked,
    /// It did work, by proof or by the owner's word.
    Confirmed,
    /// It stays unknown and is not done again.
    Declined,
    /// The owner allowed one more attempt, which has not started.
    Retry,
    /// That attempt has started.
    Retried,
}

impl UncertainStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Found => "found",
            Self::Asked => "asked",
            Self::Confirmed => "confirmed",
            Self::Declined => "declined",
            Self::Retry => "retry",
            Self::Retried => "retried",
        }
    }

    fn parse(raw: &str) -> Result<Self, CoreError> {
        match raw {
            "found" => Ok(Self::Found),
            "asked" => Ok(Self::Asked),
            "confirmed" => Ok(Self::Confirmed),
            "declined" => Ok(Self::Declined),
            "retry" => Ok(Self::Retry),
            "retried" => Ok(Self::Retried),
            other => Err(CoreError::Serialization(format!(
                "unknown uncertain action status '{other}'"
            ))),
        }
    }

    /// Nobody has settled it yet.
    pub fn is_open(self) -> bool {
        matches!(self, Self::Found | Self::Asked)
    }
}

/// One interrupted outside action of a run.
#[derive(Debug, Clone)]
pub struct UncertainAction {
    pub id: String,
    pub run_id: String,
    pub thread_id: String,
    pub tool_kind: String,
    pub title: String,
    pub input: Value,
    pub status: UncertainStatus,
    pub item_id: Option<String>,
    pub resolved_at_ms: Option<i64>,
}

impl UncertainAction {
    /// What it was, in a few words: the agent's own description of the call, or the call.
    pub fn what(&self) -> String {
        let text = match self.input.get("description").and_then(Value::as_str) {
            Some(text) if !text.trim().is_empty() => text.trim(),
            _ => self.title.trim(),
        };
        if text.chars().count() <= 160 {
            return text.to_string();
        }
        let short: String = text.chars().take(159).collect();
        format!("{short}…")
    }

    fn external(&self) -> Option<ExternalAction> {
        external_action(&self.tool_kind, &self.title, &self.input)
    }
}

const COLUMNS: &str =
    "id, run_id, thread_id, tool_kind, title, input_json, status, item_id, resolved_at_ms";

fn json_or_null(raw: &str) -> Value {
    match serde_json::from_str(raw) {
        Ok(value) => value,
        Err(_) => Value::Null,
    }
}

fn read(row: &SqliteRow) -> Result<UncertainAction, CoreError> {
    let text = |name: &str| {
        row.try_get::<String, _>(name)
            .map_err(|err| db_err("uncertain action", err))
    };
    let raw_status = match text("status") {
        Ok(raw) => raw,
        Err(err) => return Err(err),
    };
    let status = match UncertainStatus::parse(&raw_status) {
        Ok(status) => status,
        Err(err) => return Err(err),
    };
    let input = match text("input_json") {
        Ok(raw) => json_or_null(&raw),
        Err(err) => return Err(err),
    };
    match (
        text("id"),
        text("run_id"),
        text("thread_id"),
        text("tool_kind"),
        text("title"),
    ) {
        (Ok(id), Ok(run_id), Ok(thread_id), Ok(tool_kind), Ok(title)) => Ok(UncertainAction {
            id,
            run_id,
            thread_id,
            tool_kind,
            title,
            input,
            status,
            item_id: match row.try_get("item_id") {
                Ok(item_id) => item_id,
                Err(err) => return Err(db_err("uncertain action", err)),
            },
            resolved_at_ms: match row.try_get("resolved_at_ms") {
                Ok(at) => at,
                Err(err) => return Err(db_err("uncertain action", err)),
            },
        }),
        (Err(err), ..)
        | (_, Err(err), ..)
        | (_, _, Err(err), ..)
        | (_, _, _, Err(err), _)
        | (.., Err(err)) => Err(err),
    }
}

/// Why KingsCode refused a call, in words the agent can act on.
const HELD: &str = "KingsCode is holding this. An earlier action was cut off and may already have \
worked, and the user has not decided what to do about it yet. Do not try another way. Tell the user \
what is uncertain; they choose on the knight's card.";
const SETTLED: &str = "KingsCode did not send this. The same action may already have worked, and the \
user chose not to repeat it. Do not try another way. Carry on with what does not depend on it.";
const ONE_REQUEST: &str = "KingsCode did not send this. The user allowed one more attempt, so send \
exactly one request: no loop and no automatic retries.";

impl CoreStore {
    /// Records the outside actions that were running when this run was last cut off. Calls that
    /// were never allowed to start are left out. Recording one twice changes nothing.
    ///
    /// # Errors
    /// `Database` when the history cannot be read or the rows cannot be written.
    pub async fn record_uncertain_actions(
        &self,
        run_id: &str,
        thread_id: &str,
        run_started_at_ms: i64,
    ) -> Result<(), CoreError> {
        let rows = match sqlx::query(
            "SELECT s.call_id, s.payload_json, ( \
                 SELECT a.status FROM pending_approvals a WHERE a.thread_id = s.thread_id \
                   AND COALESCE(json_extract(a.payload_json, '$.toolUseId'), \
                                json_extract(a.payload_json, '$.toolCall.toolCallId')) = s.call_id \
                 ORDER BY a.created_at_ms DESC, a.rowid DESC LIMIT 1) AS approval \
             FROM thread_events s JOIN turns t ON t.id = s.turn_id \
             WHERE s.thread_id = ? AND s.kind = 'tool_call_started' AND t.started_at_ms >= ? \
               AND EXISTS (SELECT 1 FROM thread_events f WHERE f.thread_id = s.thread_id \
                   AND f.call_id = s.call_id AND f.kind = 'tool_call_finished' \
                   AND json_extract(f.payload_json, '$.status') = 'interrupted') \
             ORDER BY s.seq",
        )
        .bind(thread_id)
        .bind(run_started_at_ms)
        .fetch_all(self.db().reader())
        .await
        {
            Ok(rows) => rows,
            Err(err) => return Err(db_err("find uncertain actions", err)),
        };
        for row in rows {
            // A call without a permission on record may have run, so it counts.
            if let Ok(Some(status)) = row.try_get::<Option<String>, _>("approval")
                && status != "approved"
            {
                continue;
            }
            let (Ok(call_id), Ok(payload)) = (
                row.try_get::<String, _>("call_id"),
                row.try_get::<String, _>("payload_json"),
            ) else {
                continue;
            };
            let payload = json_or_null(&payload);
            let field = |name: &str| match payload.get(name).and_then(Value::as_str) {
                Some(text) => text,
                None => "",
            };
            let input = match payload.get("raw_input") {
                Some(input) => input.clone(),
                None => Value::Null,
            };
            if external_action(field("tool_kind"), field("title"), &input).is_none() {
                continue;
            }
            if let Err(err) = sqlx::query(
                "INSERT INTO uncertain_actions \
                 (id, run_id, thread_id, call_id, tool_kind, title, input_json, created_at_ms) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (thread_id, call_id) DO NOTHING",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(run_id)
            .bind(thread_id)
            .bind(call_id)
            .bind(field("tool_kind"))
            .bind(field("title"))
            .bind(input.to_string())
            .bind(now_epoch_ms())
            .execute(self.db().writer())
            .await
            {
                return Err(db_err("record uncertain action", err));
            }
        }
        Ok(())
    }

    /// Every interrupted action of a run, oldest first.
    ///
    /// # Errors
    /// `Database` when the rows cannot be read.
    pub async fn uncertain_actions(&self, run_id: &str) -> Result<Vec<UncertainAction>, CoreError> {
        match sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT {COLUMNS} FROM uncertain_actions WHERE run_id = ? ORDER BY created_at_ms, rowid"
        )))
        .bind(run_id)
        .fetch_all(self.db().reader())
        .await
        {
            Ok(rows) => rows.iter().map(read).collect(),
            Err(err) => Err(db_err("uncertain actions", err)),
        }
    }

    /// The action an item asks about.
    ///
    /// # Errors
    /// `Database` when the row cannot be read.
    pub async fn uncertain_action_for_item(
        &self,
        item_id: &str,
    ) -> Result<Option<UncertainAction>, CoreError> {
        match sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT {COLUMNS} FROM uncertain_actions WHERE item_id = ?"
        )))
        .bind(item_id)
        .fetch_optional(self.db().reader())
        .await
        {
            Ok(Some(row)) => read(&row).map(Some),
            Ok(None) => Ok(None),
            Err(err) => Err(db_err("uncertain action for item", err)),
        }
    }

    /// Notes that `item_id` now asks the owner about an action.
    ///
    /// # Errors
    /// `Database` when the row cannot be written.
    pub async fn ask_about_uncertain_action(
        &self,
        id: &str,
        item_id: &str,
    ) -> Result<(), CoreError> {
        match sqlx::query(
            "UPDATE uncertain_actions SET status = 'asked', item_id = ? \
             WHERE id = ? AND status IN ('found', 'asked')",
        )
        .bind(item_id)
        .bind(id)
        .execute(self.db().writer())
        .await
        {
            Ok(_) => Ok(()),
            Err(err) => Err(db_err("ask about uncertain action", err)),
        }
    }

    /// Changes the question of an item that waits for a choice, and keeps it waiting.
    ///
    /// # Errors
    /// `Database` when the row cannot be written.
    pub async fn reword_choice(
        &self,
        item_id: &str,
        question: &BotItemQuestion,
    ) -> Result<(), CoreError> {
        let question = match serde_json::to_string(question) {
            Ok(json) => json,
            Err(err) => return Err(CoreError::Serialization(err.to_string())),
        };
        match sqlx::query(
            "UPDATE bot_items SET question_json = ?, version = version + 1, updated_at_ms = ? \
             WHERE id = ? AND status = 'needs_you'",
        )
        .bind(question)
        .bind(now_epoch_ms())
        .bind(item_id)
        .execute(self.db().writer())
        .await
        {
            Ok(_) => Ok(()),
            Err(err) => Err(db_err("reword choice", err)),
        }
    }

    /// Settles an open action once and closes its question, in one step. Returns how many of the
    /// run's actions are still open, or `None` when someone settled this one first.
    ///
    /// # Errors
    /// `Database` when the change cannot be written.
    pub async fn settle_uncertain_action(
        &self,
        action: &UncertainAction,
        to: UncertainStatus,
        answer: Option<&str>,
    ) -> Result<Option<i64>, CoreError> {
        let now_ms = now_epoch_ms();
        let failed = |err| db_err("settle uncertain action", err);
        let mut tx = match self.db().writer().begin().await {
            Ok(tx) => tx,
            Err(err) => return Err(failed(err)),
        };
        match sqlx::query(
            "UPDATE uncertain_actions SET status = ?, resolved_at_ms = ? \
             WHERE id = ? AND status IN ('found', 'asked')",
        )
        .bind(to.as_str())
        .bind(now_ms)
        .bind(&action.id)
        .execute(&mut *tx)
        .await
        {
            Ok(done) if done.rows_affected() == 0 => return Ok(None),
            Ok(_) => {}
            Err(err) => return Err(failed(err)),
        }
        if let Some(item_id) = action.item_id.as_deref() {
            if let Err(err) = sqlx::query(
                "UPDATE bot_items SET status = 'done', question_json = NULL, \
                 version = version + 1, updated_at_ms = ? WHERE id = ?",
            )
            .bind(now_ms)
            .bind(item_id)
            .execute(&mut *tx)
            .await
            {
                return Err(failed(err));
            }
            if let Some(answer) = answer
                && let Err(err) = sqlx::query(
                    "INSERT INTO bot_item_events (id, item_id, actor, kind, body, created_at_ms) \
                     VALUES (?, ?, 'user', 'answer', ?, ?)",
                )
                .bind(Uuid::new_v4().to_string())
                .bind(item_id)
                .bind(answer)
                .bind(now_ms)
                .execute(&mut *tx)
                .await
            {
                return Err(failed(err));
            }
        }
        let open = match sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM uncertain_actions \
             WHERE run_id = ? AND status IN ('found', 'asked')",
        )
        .bind(&action.run_id)
        .fetch_one(&mut *tx)
        .await
        {
            Ok(open) => open,
            Err(err) => return Err(failed(err)),
        };
        match tx.commit().await {
            Ok(()) => Ok(Some(open)),
            Err(err) => Err(failed(err)),
        }
    }

    /// The interrupted actions of the unfinished runs that write to a chat.
    async fn guarded_actions(&self, thread_id: &str) -> Result<Vec<UncertainAction>, CoreError> {
        match sqlx::query(
            "SELECT u.* FROM uncertain_actions u JOIN bot_runs r ON r.id = u.run_id \
             WHERE u.thread_id = ? AND r.status IN ('queued', 'running') \
             ORDER BY u.created_at_ms, u.rowid",
        )
        .bind(thread_id)
        .fetch_all(self.db().reader())
        .await
        {
            Ok(rows) => rows.iter().map(read).collect(),
            Err(err) => Err(db_err("guarded actions", err)),
        }
    }

    /// Whether every outside call in this chat must pass [`Self::guard_tool_call`], even one the
    /// agent's own settings would let through without asking. True when that cannot be read.
    pub async fn guards_tool_calls(&self, thread_id: &str) -> bool {
        self.guarded_actions(thread_id)
            .await
            .map_or(true, |actions| !actions.is_empty())
    }

    /// Narrows a permission verdict so an uncertain action is never repeated by accident. It never
    /// widens one: a retry the owner allowed still needs whatever permission its assignment needs.
    /// The text says why a call was refused.
    ///
    /// # Errors
    /// `Database` when the state cannot be read or the one retry cannot be claimed. Callers must
    /// then ask, not allow.
    pub async fn guard_tool_call(
        &self,
        thread_id: &str,
        tool_kind: &str,
        title: &str,
        input: &Value,
        verdict: RuleVerdict,
    ) -> Result<(RuleVerdict, Option<&'static str>), CoreError> {
        if verdict == RuleVerdict::Deny {
            return Ok((verdict, None));
        }
        let actions = match self.guarded_actions(thread_id).await {
            Ok(actions) => actions,
            Err(err) => return Err(err),
        };
        if actions.is_empty() {
            return Ok((verdict, None));
        }
        let Some(call) = external_action(tool_kind, title, input) else {
            return Ok((verdict, None));
        };
        if actions.iter().any(|action| action.status.is_open()) {
            return Ok((RuleVerdict::Deny, Some(HELD)));
        }
        let repeats: Vec<&UncertainAction> = actions
            .iter()
            .filter(|action| {
                action
                    .external()
                    .is_none_or(|earlier| call.may_repeat(&earlier))
            })
            .collect();
        if repeats.is_empty() {
            return Ok((verdict, None));
        }
        if let Some(allowed) = repeats
            .iter()
            .find(|action| action.status == UncertainStatus::Retry)
        {
            if may_send_many(input) {
                return Ok((RuleVerdict::Deny, Some(ONE_REQUEST)));
            }
            // Claimed before it runs, so a second call, or this one after a crash, finds it used.
            return match sqlx::query(
                "UPDATE uncertain_actions SET status = 'retried' WHERE id = ? AND status = 'retry'",
            )
            .bind(&allowed.id)
            .execute(self.db().writer())
            .await
            {
                Ok(done) if done.rows_affected() == 1 => Ok((verdict, None)),
                Ok(_) => Ok((RuleVerdict::Ask, None)),
                Err(err) => Err(db_err("claim retry", err)),
            };
        }
        // Settled, yet the agent wants to act there again. The very same call is a repeat; another
        // one may be the next step of the assignment, so the owner sees it first.
        if repeats
            .iter()
            .any(|action| same_input(&action.input, input))
        {
            return Ok((RuleVerdict::Deny, Some(SETTLED)));
        }
        Ok((RuleVerdict::Ask, None))
    }
}

/// A command that would send more than one request by itself.
fn may_send_many(input: &Value) -> bool {
    input
        .get("command")
        .map(Value::to_string)
        .is_some_and(|command| {
            command.contains("--retry")
                || command
                    .split(|c: char| c.is_whitespace() || c == ';')
                    .any(|word| matches!(word, "for" | "while" | "until"))
        })
}

fn same_input(earlier: &Value, now: &Value) -> bool {
    match (earlier.get("command"), now.get("command")) {
        (Some(earlier), Some(now)) => earlier == now,
        _ => earlier == now,
    }
}

/// The question an item asks, answered only by one of its options.
pub fn choice(ask: String, options: &[&str], recommended: Option<&str>) -> BotItemQuestion {
    BotItemQuestion {
        ask,
        options: options.iter().map(|option| (*option).to_string()).collect(),
        recommended: recommended.map(str::to_string),
        only_options: true,
    }
}
