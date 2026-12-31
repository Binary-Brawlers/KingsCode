//! Pruning old tool history and giving the freed space back to the disk.

use std::collections::HashSet;
use std::fmt::Debug;

use kingscode_core::db::DB_FILENAME;
use kingscode_core::{CoreDb, CoreStore};
use kingscode_protocol::{
    ApprovalDecision, ApprovalStatus, AttachmentRef, DurableEvent, ProjectAddParams, Thread,
    ThreadCreateParams, ToolOutputImageRef, TurnStatus,
};
use serde_json::{Value, json};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};

const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const MIB: usize = 1024 * 1024;

fn ok<T, E: Debug>(result: Result<T, E>, context: &str) -> T {
    match result {
        Ok(value) => value,
        Err(err) => panic!("{context}: {err:?}"),
    }
}

fn now_ms() -> i64 {
    jiff::Timestamp::now().as_millisecond()
}

struct Fixture {
    data: tempfile::TempDir,
    _project_dir: tempfile::TempDir,
    store: CoreStore,
    project_id: String,
}

async fn fixture() -> Fixture {
    let data = ok(tempfile::tempdir(), "data dir");
    let project_dir = ok(tempfile::tempdir(), "project dir");
    let store = CoreStore::new(ok(CoreDb::open(data.path()).await, "open"));
    let project = ok(
        store
            .add_project(ProjectAddParams {
                id: None,
                root_path: project_dir.path().to_string_lossy().into_owned(),
                name: None,
                setup_script: None,
            })
            .await,
        "add project",
    );
    Fixture {
        data,
        _project_dir: project_dir,
        store,
        project_id: project.id,
    }
}

async fn thread(fx: &Fixture, id: &str) -> Thread {
    let params: ThreadCreateParams = ok(
        serde_json::from_value(json!({ "id": id, "projectId": fx.project_id })),
        "thread params",
    );
    ok(
        fx.store.create_thread(params, "opencode").await,
        "create thread",
    )
}

struct Call<'a> {
    id: &'a str,
    title: &'a str,
    kind: &'a str,
    input: Value,
    status: &'a str,
}

fn call<'a>(id: &'a str, title: &'a str, kind: &'a str, status: &'a str) -> Call<'a> {
    Call {
        id,
        title,
        kind,
        input: json!({ "command": title }),
        status,
    }
}

async fn append(store: &CoreStore, thread_id: &str, turn_id: &str, event: DurableEvent) {
    ok(
        store
            .append_durable_event(thread_id, Some(turn_id), event)
            .await,
        "append",
    );
}

async fn run_call(
    store: &CoreStore,
    thread_id: &str,
    turn_id: &str,
    call: Call<'_>,
    output: &str,
    images: Vec<ToolOutputImageRef>,
) {
    append(
        store,
        thread_id,
        turn_id,
        DurableEvent::ToolCallStarted {
            thread_id: thread_id.to_string(),
            turn_id: turn_id.to_string(),
            call_id: call.id.to_string(),
            title: call.title.to_string(),
            tool_kind: call.kind.to_string(),
            raw_input: call.input,
            parent_call_id: None,
        },
    )
    .await;
    append(
        store,
        thread_id,
        turn_id,
        DurableEvent::ToolCallFinished {
            thread_id: thread_id.to_string(),
            turn_id: turn_id.to_string(),
            call_id: call.id.to_string(),
            status: call.status.to_string(),
            output: Some(output.to_string()),
            raw_output: None,
            images,
        },
    )
    .await;
}

async fn message(store: &CoreStore, thread_id: &str, turn_id: &str, text: &str) {
    append(
        store,
        thread_id,
        turn_id,
        DurableEvent::MessageCompleted {
            thread_id: thread_id.to_string(),
            turn_id: turn_id.to_string(),
            message_id: format!("m-{text}"),
            content_index: 0,
            text: text.to_string(),
        },
    )
    .await;
}

async fn thinking(store: &CoreStore, thread_id: &str, turn_id: &str) {
    append(
        store,
        thread_id,
        turn_id,
        DurableEvent::ThinkingCompleted {
            thread_id: thread_id.to_string(),
            turn_id: turn_id.to_string(),
            message_id: "t".to_string(),
            content_index: 0,
            text: "hmm".to_string(),
        },
    )
    .await;
}

async fn ask(store: &CoreStore, thread_id: &str, turn_id: &str, decision: ApprovalDecision) {
    let payload = json!({ "toolUseId": "ran", "input": { "command": "x".repeat(2000) } });
    let approval = ok(
        store
            .insert_pending_approval(
                thread_id,
                Some(turn_id),
                "Bash",
                "Run it",
                payload.clone(),
                None,
            )
            .await,
        "insert approval",
    );
    append(
        store,
        thread_id,
        turn_id,
        DurableEvent::PermissionRequested {
            thread_id: thread_id.to_string(),
            turn_id: Some(turn_id.to_string()),
            approval_id: approval.id.clone(),
            tool_name: "Bash".to_string(),
            summary: "Run it".to_string(),
            payload,
            rule_candidate: None,
            auto_resolved: None,
        },
    )
    .await;
    let resolved = ok(
        store.resolve_pending_approval(&approval.id, decision).await,
        "resolve",
    );
    append(
        store,
        thread_id,
        turn_id,
        DurableEvent::PermissionResolved {
            thread_id: thread_id.to_string(),
            turn_id: Some(turn_id.to_string()),
            approval_id: approval.id,
            status: resolved.approval.status,
            decision: Some(decision),
        },
    )
    .await;
}

async fn finish(store: &CoreStore, turn_id: &str) {
    ok(
        store
            .finish_turn(turn_id, TurnStatus::Completed, None, None, None)
            .await,
        "finish turn",
    );
}

/// What a client that opens the thread gets, as `kind` or `kind:call id`.
async fn replay(store: &CoreStore, thread_id: &str) -> Vec<String> {
    let subscription = ok(store.subscribe_thread(thread_id, 0).await, "subscribe");
    subscription
        .initial
        .events
        .iter()
        .map(|record| match &record.event {
            DurableEvent::ToolCallStarted { call_id, .. } => format!("started:{call_id}"),
            DurableEvent::ToolCallFinished { call_id, .. } => format!("finished:{call_id}"),
            DurableEvent::PermissionRequested { .. } => "requested".to_string(),
            DurableEvent::PermissionResolved { status, .. } => format!("resolved:{status:?}"),
            DurableEvent::UserMessage { text, .. } => format!("user:{text}"),
            DurableEvent::MessageCompleted { text, .. } => format!("message:{text}"),
            DurableEvent::ThinkingCompleted { .. } => "thinking".to_string(),
            _ => "other".to_string(),
        })
        .filter(|kind| kind != "other")
        .collect()
}

fn kept_tools() -> HashSet<&'static str> {
    HashSet::from(["send_to_user"])
}

#[tokio::test]
async fn prunes_old_steps_and_keeps_everything_else() {
    let fx = fixture().await;
    let store = &fx.store;
    let thread = thread(&fx, "main").await;
    let turn = ok(store.create_turn(&thread.id, None).await, "create turn");

    let blob = ok(
        store
            .store_blob(
                Some(&thread.id),
                "tool_output_image",
                "image/png",
                b"\x89PNG",
            )
            .await,
        "store image",
    );
    let image = ToolOutputImageRef {
        blob_id: blob.id.clone(),
        mime_type: "image/png".to_string(),
        byte_size: 4,
        label: None,
        source_path: None,
    };
    let image_path = ok(store.blob_abs_path(&blob), "image path");
    let attachment = ok(
        store
            .store_blob(Some(&thread.id), "attachment", "image/png", b"mine")
            .await,
        "store attachment",
    );

    let t = &thread.id;
    message(store, t, &turn.id, "before").await;
    thinking(store, t, &turn.id).await;
    ask(store, t, &turn.id, ApprovalDecision::AllowOnce).await;
    ask(store, t, &turn.id, ApprovalDecision::Deny).await;
    // The output is large enough to spill into a blob of its own.
    run_call(
        store,
        t,
        &turn.id,
        call("ran", "ls", "execute", "completed"),
        &"o".repeat(100 * 1024),
        vec![],
    )
    .await;
    run_call(
        store,
        t,
        &turn.id,
        call("shot", "Read a.png", "read", "completed"),
        "",
        vec![image],
    )
    .await;
    for kept in [
        call("failed", "cargo test", "execute", "failed"),
        call("cut-off", "sleep 9", "execute", "interrupted"),
        call("sent", "MCP Tool send_to_user", "execute", "completed"),
        call("compacted", "Compact", "compaction", "completed"),
        Call {
            input: json!({ "subagent_type": "Explore", "prompt": "look" }),
            ..call("agent", "Agent", "execute", "completed")
        },
    ] {
        run_call(store, t, &turn.id, kept, "out", vec![]).await;
    }
    message(store, t, &turn.id, "after").await;
    let last_seq = ok(store.get_thread(t).await, "thread").last_seq;

    assert!(matches!(
        store.db().rebuild().await,
        Err(kingscode_core::CoreError::InvalidState(_))
    ));
    // A running turn stays whole, however old its events are.
    let far = now_ms() + 100 * DAY_MS;
    let report = ok(
        store
            .prune_tool_history(far, 7 * DAY_MS, &kept_tools())
            .await,
        "prune running",
    );
    assert_eq!(report.tool_calls + report.reasoning + report.approvals, 0);

    finish(store, &turn.id).await;
    let before = ok(store.get_thread(t).await, "thread");
    let report = ok(
        store
            .prune_tool_history(now_ms() + 6 * DAY_MS, 7 * DAY_MS, &kept_tools())
            .await,
        "prune too early",
    );
    assert_eq!(report.tool_calls + report.reasoning + report.approvals, 0);

    let report = ok(
        store
            .prune_tool_history(now_ms() + 8 * DAY_MS, 7 * DAY_MS, &kept_tools())
            .await,
        "prune",
    );
    assert_eq!(
        (report.tool_calls, report.reasoning, report.approvals),
        (2, 1, 1)
    );
    assert!(report.bytes_freed > 100 * 1024, "{report:?}");
    assert_eq!(
        replay(store, t).await,
        [
            "message:before",
            "requested",
            "resolved:Denied",
            "started:failed",
            "finished:failed",
            "started:cut-off",
            "finished:cut-off",
            "started:sent",
            "finished:sent",
            "started:compacted",
            "finished:compacted",
            "started:agent",
            "finished:agent",
            "message:after",
        ]
    );

    let blobs: Vec<String> = ok(
        sqlx::query_scalar("SELECT id FROM blobs")
            .fetch_all(store.db().reader())
            .await,
        "list blobs",
    );
    assert_eq!(blobs, [attachment.id], "only the user's own file is left");
    assert!(!image_path.exists());

    // Pruning is not activity: the thread keeps its place in the list, and new events continue
    // the sequence that connected clients resume from.
    let after = ok(store.get_thread(t).await, "thread");
    assert_eq!(after.updated_at_ms, before.updated_at_ms);
    assert_eq!(after.last_seq, last_seq);
    let output = ok(store.read_tool_output(t, "ran").await, "read output");
    assert!(!output.found);

    let again = ok(
        store
            .prune_tool_history(now_ms() + 8 * DAY_MS, 7 * DAY_MS, &kept_tools())
            .await,
        "prune again",
    );
    assert_eq!(again, Default::default());
}

#[tokio::test]
async fn partial_cleanup_keeps_a_tool_image_reused_in_a_message() {
    let fx = fixture().await;
    let store = &fx.store;
    let thread = thread(&fx, "main").await;
    let t = &thread.id;
    let turn = ok(store.create_turn(t, None).await, "create turn");
    let blob = ok(
        store
            .store_blob(Some(t), "tool_output_image", "image/png", b"test")
            .await,
        "store image",
    );
    run_call(
        store,
        t,
        &turn.id,
        call("shot", "Screenshot", "read", "completed"),
        "",
        vec![ToolOutputImageRef {
            blob_id: blob.id.clone(),
            mime_type: "image/png".into(),
            byte_size: 4,
            label: None,
            source_path: None,
        }],
    )
    .await;
    append(
        store,
        t,
        &turn.id,
        DurableEvent::UserMessage {
            thread_id: t.clone(),
            turn_id: turn.id.clone(),
            message_id: "followup".into(),
            text: "Use this image".into(),
            context_json: None,
            attachments: vec![AttachmentRef {
                id: blob.id.clone(),
                name: "shot.png".into(),
                mime_type: "image/png".into(),
                size_bytes: 4,
                path: None,
            }],
        },
    )
    .await;
    thinking(store, t, &turn.id).await;
    finish(store, &turn.id).await;

    // Force the second transaction to fail after the call deletion commits.
    ok(
        sqlx::query(
            "CREATE TRIGGER fail_reasoning BEFORE DELETE ON thread_events \
             WHEN OLD.kind = 'thinking_completed' BEGIN SELECT RAISE(ABORT, 'test failure'); END",
        )
        .execute(store.db().writer())
        .await,
        "inject failure",
    );
    let Err((report, error)) = store
        .prune_tool_history(now_ms() + 8 * DAY_MS, 7 * DAY_MS, &kept_tools())
        .await
    else {
        panic!("expected the reasoning delete to fail")
    };
    assert!(error.to_string().contains("test failure"));
    assert_eq!((report.tool_calls, report.reasoning), (1, 0));
    assert!(report.bytes_freed > 0);
    assert_eq!(replay(store, t).await, ["user:Use this image", "thinking"]);
    assert_eq!(
        ok(store.read_blob_bytes(&blob.id).await, "read attachment").1,
        b"test"
    );
}

#[tokio::test]
async fn a_call_id_used_again_keeps_the_newer_call() {
    let fx = fixture().await;
    let store = &fx.store;
    let thread = thread(&fx, "main").await;
    for (title, output) in [("ls", "old"), ("MCP Tool send_to_user", "new")] {
        let turn = ok(store.create_turn(&thread.id, None).await, "create turn");
        run_call(
            store,
            &thread.id,
            &turn.id,
            call("call_1", title, "execute", "completed"),
            output,
            vec![],
        )
        .await;
        finish(store, &turn.id).await;
        if output == "old" {
            for statement in [
                "UPDATE thread_events SET created_at_ms = created_at_ms - 864000000",
                "UPDATE turns SET finished_at_ms = finished_at_ms - 864000000",
            ] {
                ok(
                    sqlx::query(statement).execute(store.db().writer()).await,
                    "backdate",
                );
            }
        }
    }
    let report = ok(
        store
            .prune_tool_history(now_ms(), 7 * DAY_MS, &kept_tools())
            .await,
        "prune",
    );
    assert_eq!(report.tool_calls, 0);

    // Even when both turns are old, deleting the first by id would also delete the
    // protected KingsCode call in the second.
    let report = ok(
        store
            .prune_tool_history(now_ms() + 8 * DAY_MS, 7 * DAY_MS, &kept_tools())
            .await,
        "prune after both calls age out",
    );
    assert_eq!(report.tool_calls, 0);
    let output = ok(
        store.read_tool_output(&thread.id, "call_1").await,
        "read output",
    );
    assert_eq!(output.output.as_deref(), Some("new"));
}

#[tokio::test]
async fn idle_subagents_lose_their_steps_after_two_days() {
    let fx = fixture().await;
    let store = &fx.store;
    for id in ["main", "subagent"] {
        let thread = thread(&fx, id).await;
        let turn = ok(store.create_turn(&thread.id, None).await, "create turn");
        run_call(
            store,
            &thread.id,
            &turn.id,
            call("ran", "ls", "execute", "completed"),
            "out",
            vec![],
        )
        .await;
        message(store, &thread.id, &turn.id, "answer").await;
        finish(store, &turn.id).await;
    }
    ok(
        sqlx::query(
            "UPDATE threads SET relationship_to_parent = 'subagent', parent_thread_id = 'main' \
             WHERE id = 'subagent'",
        )
        .execute(store.db().writer())
        .await,
        "make subagent",
    );
    ok(
        store
            .prune_tool_history(now_ms() + 3 * DAY_MS, 30 * DAY_MS, &kept_tools())
            .await,
        "prune",
    );
    assert_eq!(replay(store, "subagent").await, ["message:answer"]);
    assert_eq!(
        replay(store, "main").await,
        ["started:ran", "finished:ran", "message:answer"]
    );
}

#[tokio::test]
async fn answered_approvals_drop_their_copy_of_the_payload() {
    let fx = fixture().await;
    let store = &fx.store;
    let thread = thread(&fx, "main").await;
    let turn = ok(store.create_turn(&thread.id, None).await, "create turn");
    ask(store, &thread.id, &turn.id, ApprovalDecision::AllowOnce).await;
    let open_payload = json!({ "toolUseId": "open", "input": "x".repeat(2000) });
    let open = ok(
        store
            .insert_pending_approval(
                &thread.id,
                Some(&turn.id),
                "Bash",
                "Run it",
                open_payload.clone(),
                None,
            )
            .await,
        "insert open approval",
    );
    let before = replay(store, &thread.id).await;

    assert_eq!(
        ok(store.trim_answered_approvals(0).await, "trim recent"),
        0,
        "a request answered after the cutoff stays whole"
    );
    let cutoff = now_ms() + DAY_MS;
    assert_eq!(ok(store.trim_answered_approvals(cutoff).await, "trim"), 1);
    assert_eq!(ok(store.trim_answered_approvals(cutoff).await, "again"), 0);

    let still_open = ok(store.get_approval(&open.id).await, "open approval");
    assert_eq!(still_open.status, ApprovalStatus::Pending);
    assert_eq!(still_open.payload, open_payload);
    let trimmed: String = ok(
        sqlx::query_scalar("SELECT payload_json FROM pending_approvals WHERE status = 'approved'")
            .fetch_one(store.db().reader())
            .await,
        "trimmed payload",
    );
    let trimmed: Value = ok(serde_json::from_str(&trimmed), "decode payload");
    assert_eq!(
        trimmed.get("toolUseId").and_then(Value::as_str),
        Some("ran")
    );
    assert_eq!(trimmed.get("input"), None);
    assert_eq!(replay(store, &thread.id).await, before);
}

/// Fills a table with `mib` MiB and deletes it again.
async fn leave_free_pages(db: &CoreDb, mib: usize) {
    for statement in [
        "CREATE TABLE filler (data BLOB)".to_string(),
        format!(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < {}) \
             INSERT INTO filler SELECT zeroblob(3500) FROM n",
            mib * MIB / 4096
        ),
        "DROP TABLE filler".to_string(),
    ] {
        ok(
            sqlx::query(sqlx::AssertSqlSafe(statement))
                .execute(db.writer())
                .await,
            "fill",
        );
    }
}

#[tokio::test]
async fn a_new_database_gives_freed_space_back() {
    let fx = fixture().await;
    let db = fx.store.db();
    leave_free_pages(db, 24).await;
    let before = ok(db.space().await, "space");
    assert!(before.incremental_vacuum);
    assert!(before.free_bytes > 20 * MIB as i64, "{before:?}");

    let returned = ok(db.return_free_space().await, "return space");
    let after = ok(db.space().await, "space");
    assert_eq!(before.total_bytes - after.total_bytes, returned);
    // Some is left for new writes to use.
    assert!(after.free_bytes <= 16 * MIB as i64, "{after:?}");
    assert!(after.free_bytes > 14 * MIB as i64, "{after:?}");

    // The file must shrink at checkpoint even with the reader pool still open.
    ok(db.passive_checkpoint_and_optimize().await, "checkpoint");
    let on_disk = ok(std::fs::metadata(db.db_path()), "metadata").len();
    assert_eq!(i64::try_from(on_disk).ok(), Some(after.total_bytes));
}

#[tokio::test]
async fn an_older_database_gives_space_back_after_one_rebuild() {
    let fx = fixture().await;
    thread(&fx, "main").await;
    fx.store.db().close().await;
    let path = fx.data.path().join(DB_FILENAME);

    // Databases made before incremental vacuum was the default have `auto_vacuum = NONE`.
    let pool = ok(
        SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(SqliteConnectOptions::new().filename(&path))
            .await,
        "open raw",
    );
    for statement in ["PRAGMA auto_vacuum = NONE", "VACUUM"] {
        ok(sqlx::query(statement).execute(&pool).await, statement);
    }
    pool.close().await;

    let db = ok(CoreDb::open(fx.data.path()).await, "reopen");
    leave_free_pages(&db, 24).await;
    let before = ok(db.space().await, "space");
    assert!(!before.incremental_vacuum, "opening must not rebuild");
    assert_eq!(ok(db.return_free_space().await, "return space"), 0);

    ok(db.rebuild().await, "rebuild");
    let after = ok(db.space().await, "space");
    assert!(after.incremental_vacuum);
    assert_eq!(after.free_bytes, 0);
    assert!(after.total_bytes < 4 * MIB as i64, "{after:?}");
    let on_disk = ok(std::fs::metadata(&path), "metadata").len();
    assert_eq!(i64::try_from(on_disk).ok(), Some(after.total_bytes));
    // The writer keeps its usual setting for ordinary queries.
    let temp_store: i64 = ok(
        sqlx::query_scalar("PRAGMA temp_store")
            .fetch_one(db.writer())
            .await,
        "temp_store",
    );
    assert_eq!(temp_store, 2);
    let store = CoreStore::new(db);
    assert_eq!(ok(store.get_thread("main").await, "thread").id, "main");
}
