//! WebSocket integration tests for `scheduledMessages.*`: capability advertisement, input
//! validation, revisions, send-now failure and history deletion.

use std::fmt::Debug;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::{Body, to_bytes};
use axum::http::{Method, Request, StatusCode, header};
use futures_util::{SinkExt, StreamExt};
use kingscode_daemon::scheduled_messages::{DispatchTiming, MessageDispatcher};
use kingscode_daemon::{DaemonConfig, DaemonHandle, build_router};
use kingscode_protocol::{
    ClientFrame, InteractionMode, RuntimeMode, ScheduledMessage, ScheduledMessageDestination,
    ScheduledMessageErrorCode, ScheduledMessageStatus, ScheduledMessageSubmission,
    ScheduledMessageTrigger, ServerFrame, ThreadCreateParams, ThreadStatus, WorkspaceMode,
};
use kingscode_test_fixtures::fake_claude_cli_bin_path;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tower::ServiceExt;

const AGENT_ID: &str = "claude-code";
const HOUR_MS: i64 = 3_600_000;

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

fn ok<T, E: Debug>(res: Result<T, E>, ctx: &str) -> T {
    match res {
        Ok(value) => value,
        Err(err) => panic!("{ctx}: {err:?}"),
    }
}

fn some<T>(opt: Option<T>, ctx: &str) -> T {
    match opt {
        Some(value) => value,
        None => panic!("{ctx}: unexpected None"),
    }
}

fn now_ms() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => match i64::try_from(duration.as_millis()) {
            Ok(value) => value,
            Err(_) => i64::MAX,
        },
        Err(_) => 0,
    }
}

/// A daemon whose Claude Code agent is `fake-claude-cli`.
async fn start_daemon() -> (tempfile::TempDir, Arc<DaemonHandle>) {
    start_daemon_with(DispatchTiming {
        startup_delay_ms: 0,
        ..DispatchTiming::default()
    })
    .await
}

async fn start_daemon_with(timing: DispatchTiming) -> (tempfile::TempDir, Arc<DaemonHandle>) {
    let data_dir = ok(tempfile::tempdir(), "data");
    let listener = ok(TcpListener::bind("127.0.0.1:0").await, "bind");
    let mut cfg = DaemonConfig::new(data_dir.path().to_path_buf(), "0.1.0-test");
    cfg.scheduled_message_timing = timing;
    let handle = ok(DaemonHandle::start(listener, cfg).await, "start daemon");
    let fake_bin = ok(fake_claude_cli_bin_path(), "fake-claude-cli");
    handle.state().agent_manager.set_agent_override(
        AGENT_ID,
        fake_bin.to_string_lossy().into_owned(),
        Vec::new(),
    );
    (data_dir, handle)
}

async fn connect(handle: &DaemonHandle) -> WsStream {
    let bootstrap = handle.bootstrap();
    let mut request = ok(
        bootstrap.ws_url.as_str().into_client_request(),
        "ws request",
    );
    request.headers_mut().insert(
        header::ORIGIN,
        ok(header::HeaderValue::from_str("tauri://localhost"), "origin"),
    );
    let (mut ws, _) = ok(
        tokio_tungstenite::connect_async(request).await,
        "connect ws",
    );
    let auth = ok(
        serde_json::to_string(&ClientFrame::Auth {
            token: bootstrap.token,
        }),
        "serialize auth",
    );
    ok(ws.send(WsMessage::Text(auth.into())).await, "send auth");
    let first = ok(some(ws.next().await, "auth frame some"), "auth frame");
    let WsMessage::Text(text) = first else {
        panic!("expected text auth frame");
    };
    let parsed: ServerFrame = ok(serde_json::from_str(&text), "parse auth ok");
    assert!(matches!(parsed, ServerFrame::AuthOk { .. }));
    ws
}

async fn call(ws: &mut WsStream, method: &str, params: Value) -> Result<Value, (String, String)> {
    let req_id = uuid::Uuid::new_v4().to_string();
    let frame = ClientFrame::Req {
        id: req_id.clone(),
        method: method.to_string(),
        params,
    };
    let raw = ok(serde_json::to_string(&frame), "serialize req");
    ok(ws.send(WsMessage::Text(raw.into())).await, "send req");
    loop {
        let message = ok(some(ws.next().await, "ws message"), "ws next");
        let WsMessage::Text(text) = message else {
            continue;
        };
        let parsed: ServerFrame = ok(serde_json::from_str(&text), "parse frame");
        if let ServerFrame::Res {
            id,
            ok,
            result,
            error,
        } = parsed
            && id == req_id
        {
            if ok {
                return Ok(match result {
                    Some(result) => result,
                    None => Value::Null,
                });
            }
            let error = some(error, "rpc error");
            return Err((error.code, error.message));
        }
    }
}

async fn call_ok(ws: &mut WsStream, method: &str, params: Value) -> Value {
    match call(ws, method, params).await {
        Ok(value) => value,
        Err(err) => panic!("RPC {method} failed: {err:?}"),
    }
}

fn assert_code(result: Result<Value, (String, String)>, expected: &str) {
    match result {
        Ok(value) => panic!("expected {expected}, got {value:?}"),
        Err((code, message)) => assert_eq!(code, expected, "unexpected error message: {message}"),
    }
}

fn reply_destination(thread_id: &str) -> Value {
    json!({
        "type": "thread",
        "threadId": thread_id,
        "runtimeMode": "full-access",
        "interactionMode": "default",
    })
}

fn new_thread_destination() -> Value {
    json!({
        "type": "new_thread",
        "title": "Later",
        "runtimeMode": "approval-required",
        "interactionMode": "default",
        "workspaceMode": "local",
        "branch": null,
        "baseRef": null,
        "worktreePath": null,
        "startFromOrigin": null,
    })
}

fn submission(text: &str) -> Value {
    json!({
        "version": 1,
        "text": text,
        "providerText": null,
        "contextJson": null,
        "attachments": [],
        "providerAgentId": AGENT_ID,
        "model": null,
        "configValues": [],
    })
}

fn trigger(send_at_ms: i64) -> Value {
    json!({
        "type": "at",
        "sendAtMs": send_at_ms,
        "timeZone": "UTC",
    })
}

fn create_params(
    project_id: &str,
    request_id: &str,
    destination: Value,
    text: &str,
    send_at_ms: i64,
) -> Value {
    json!({
        "clientRequestId": request_id,
        "projectId": project_id,
        "destination": destination,
        "trigger": trigger(send_at_ms),
        "submission": submission(text),
    })
}

fn with_field(mut value: Value, key: &str, replacement: Value) -> Value {
    if let Some(object) = value.as_object_mut() {
        object.insert(key.to_string(), replacement);
    }
    value
}

fn with_submission(mut value: Value, key: &str, replacement: Value) -> Value {
    if let Some(submission) = value.get_mut("submission").and_then(Value::as_object_mut) {
        submission.insert(key.to_string(), replacement);
    }
    value
}

fn with_destination(mut value: Value, key: &str, replacement: Value) -> Value {
    if let Some(destination) = value.get_mut("destination").and_then(Value::as_object_mut) {
        destination.insert(key.to_string(), replacement);
    }
    value
}

async fn create_thread(handle: &Arc<DaemonHandle>, project_id: &str, title: &str) -> String {
    ok(
        handle
            .state()
            .store
            .create_thread(
                ThreadCreateParams {
                    id: None,
                    project_id: project_id.to_string(),
                    title: Some(title.to_string()),
                    provider: None,
                    provider_agent_id: Some(AGENT_ID.to_string()),
                    model: None,
                    workspace_mode: None,
                    runtime_mode: Some(RuntimeMode::FullAccess),
                    interaction_mode: Some(InteractionMode::Default),
                    branch: None,
                    base_ref: None,
                    worktree_path: None,
                    start_from_origin: None,
                    initial_message: None,
                    worktree_submodules: None,
                    group: None,
                },
                AGENT_ID,
            )
            .await,
        "create thread",
    )
    .id
}

#[tokio::test]
async fn descriptor_advertises_the_scheduled_messages_capability() {
    let (_data, handle) = start_daemon().await;
    let state = handle.state().clone();
    let app = build_router(state.clone());
    let request = ok(
        Request::builder()
            .method(Method::GET)
            .uri("/.well-known/kingscode/environment")
            .header(header::HOST, &state.expected_host)
            .header(header::ORIGIN, "tauri://localhost")
            .header(
                header::AUTHORIZATION,
                format!("Bearer {}", state.token.as_str()),
            )
            .body(Body::empty()),
        "descriptor request",
    );
    let response = ok(app.oneshot(request).await, "descriptor response");
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = ok(
        to_bytes(response.into_body(), 64 * 1024).await,
        "descriptor body",
    );
    let body: Value = ok(serde_json::from_slice(&bytes), "descriptor json");
    assert_eq!(
        body.pointer("/capabilities/scheduledMessages"),
        Some(&json!({
            "triggers": ["at", "usage_reset", "after_turn"],
            "payloadVersions": [1, 2],
        }))
    );
    handle.shutdown().await;
}

#[tokio::test]
async fn create_validates_inputs_idempotency_and_new_thread_ids() {
    let (_data, handle) = start_daemon().await;
    let proj_dir = ok(tempfile::tempdir(), "project");
    let other_dir = ok(tempfile::tempdir(), "other");
    let project = ok(
        handle
            .state()
            .store
            .add_project(kingscode_protocol::ProjectAddParams {
                id: None,
                root_path: proj_dir.path().to_string_lossy().into_owned(),
                name: Some("One".to_string()),
                setup_script: None,
            })
            .await,
        "add project",
    );
    let other_project = ok(
        handle
            .state()
            .store
            .add_project(kingscode_protocol::ProjectAddParams {
                id: None,
                root_path: other_dir.path().to_string_lossy().into_owned(),
                name: Some("Two".to_string()),
                setup_script: None,
            })
            .await,
        "add other project",
    );
    let thread_id = create_thread(&handle, &project.id, "Reply").await;
    let other_thread_id = create_thread(&handle, &other_project.id, "Other").await;
    let archived_id = create_thread(&handle, &project.id, "Archived").await;
    ok(
        handle
            .state()
            .store
            .archive_thread(&archived_id, true)
            .await,
        "archive",
    );

    let mut ws = connect(&handle).await;
    let future = now_ms() + 3_600_000;
    let params = create_params(
        &project.id,
        "valid-reply",
        reply_destination(&thread_id),
        "Hello later",
        future,
    );
    let created = call_ok(&mut ws, "scheduledMessages.create", params.clone()).await;
    let message_id = some(
        created.pointer("/message/id").and_then(Value::as_str),
        "message id",
    )
    .to_string();
    assert_eq!(
        created.pointer("/message/revision").and_then(Value::as_i64),
        Some(1)
    );
    assert_eq!(
        created.pointer("/message/status").and_then(Value::as_str),
        Some("pending")
    );
    let retried = call_ok(&mut ws, "scheduledMessages.create", params).await;
    assert_eq!(
        retried.pointer("/message/id").and_then(Value::as_str),
        Some(message_id.as_str())
    );
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.create",
            with_submission(
                create_params(
                    &project.id,
                    "valid-reply",
                    reply_destination(&thread_id),
                    "Different",
                    future,
                ),
                "text",
                json!("Different"),
            ),
        )
        .await,
        "request_id_reused",
    );

    let new_thread_params = create_params(
        &project.id,
        "valid-new",
        new_thread_destination(),
        "New thread later",
        future,
    );
    let new_created = call_ok(
        &mut ws,
        "scheduledMessages.create",
        new_thread_params.clone(),
    )
    .await;
    let reserved_id = some(
        new_created
            .pointer("/message/destination/threadId")
            .and_then(Value::as_str),
        "reserved thread id",
    )
    .to_string();
    assert!(!reserved_id.is_empty());
    let new_retried = call_ok(&mut ws, "scheduledMessages.create", new_thread_params).await;
    assert_eq!(
        new_retried.pointer("/message/id").and_then(Value::as_str),
        new_created.pointer("/message/id").and_then(Value::as_str)
    );
    assert_eq!(
        new_retried
            .pointer("/message/destination/threadId")
            .and_then(Value::as_str),
        Some(reserved_id.as_str())
    );

    // Validation failures.
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.create",
            create_params(
                "missing-project",
                "bad-project",
                reply_destination(&thread_id),
                "text",
                future,
            ),
        )
        .await,
        "not_found",
    );
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.create",
            create_params(
                &project.id,
                "bad-thread",
                reply_destination("missing-thread"),
                "text",
                future,
            ),
        )
        .await,
        "not_found",
    );
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.create",
            create_params(
                &project.id,
                "other-thread",
                reply_destination(&other_thread_id),
                "text",
                future,
            ),
        )
        .await,
        "invalid_params",
    );
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.create",
            create_params(
                &project.id,
                "archived-thread",
                reply_destination(&archived_id),
                "text",
                future,
            ),
        )
        .await,
        "invalid_params",
    );
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.create",
            create_params(
                &project.id,
                "empty-text",
                reply_destination(&thread_id),
                "   ",
                future,
            ),
        )
        .await,
        "invalid_params",
    );
    let huge = "x".repeat(100_001);
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.create",
            create_params(
                &project.id,
                "huge-text",
                reply_destination(&thread_id),
                &huge,
                future,
            ),
        )
        .await,
        "invalid_params",
    );
    // Everything beyond plain text needs version 2, and an upload has to exist.
    let missing_upload = json!([{ "id": "blob", "name": "a.png", "mimeType": "image/png", "sizeBytes": 1, "path": null }]);
    for (request_id, version, key, value, expected) in [
        ("version-3", 3, "model", Value::Null, "unsupported_payload"),
        (
            "attachments",
            1,
            "attachments",
            missing_upload.clone(),
            "unsupported_payload",
        ),
        (
            "provider-text",
            1,
            "providerText",
            json!("alternate"),
            "unsupported_payload",
        ),
        (
            "context",
            1,
            "contextJson",
            json!({"kind": "comment"}),
            "unsupported_payload",
        ),
        (
            "missing-upload",
            2,
            "attachments",
            missing_upload,
            "invalid_params",
        ),
    ] {
        let params = create_params(
            &project.id,
            request_id,
            reply_destination(&thread_id),
            "text",
            future,
        );
        let params = with_submission(params, "version", json!(version));
        assert_code(
            call(
                &mut ws,
                "scheduledMessages.create",
                with_submission(params, key, value),
            )
            .await,
            expected,
        );
    }
    for (request_id, expected, trigger_value) in [
        (
            "usage-reset",
            "invalid_params",
            json!({
                "type": "usage_reset",
                "providerInstanceId": "p",
                "limitId": null,
                "sourceThreadId": thread_id,
                "sourceTurnId": "not-limited",
                "expectedAtMs": future,
            }),
        ),
        (
            "after-its-own-thread",
            "invalid_params",
            json!({
                "type": "after_turn",
                "sourceThreadId": thread_id,
                "sourceTurnId": "t",
            }),
        ),
        (
            "after-unknown-turn",
            "not_found",
            json!({
                "type": "after_turn",
                "sourceThreadId": other_thread_id,
                "sourceTurnId": "t",
            }),
        ),
    ] {
        assert_code(
            call(
                &mut ws,
                "scheduledMessages.create",
                with_field(
                    create_params(
                        &project.id,
                        request_id,
                        reply_destination(&thread_id),
                        "text",
                        future,
                    ),
                    "trigger",
                    trigger_value,
                ),
            )
            .await,
            expected,
        );
    }
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.create",
            create_params(
                &project.id,
                "past",
                reply_destination(&thread_id),
                "text",
                now_ms() - 60_000,
            ),
        )
        .await,
        "invalid_params",
    );
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.create",
            create_params(
                &project.id,
                "far",
                reply_destination(&thread_id),
                "text",
                now_ms() + 400 * 24 * 60 * 60 * 1_000,
            ),
        )
        .await,
        "invalid_params",
    );
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.create",
            with_field(
                create_params(
                    &project.id,
                    "bad-zone",
                    reply_destination(&thread_id),
                    "text",
                    future,
                ),
                "trigger",
                json!({ "type": "at", "sendAtMs": future, "timeZone": "Mars/Olympus" }),
            ),
        )
        .await,
        "invalid_params",
    );
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.create",
            with_submission(
                create_params(
                    &project.id,
                    "unknown-agent",
                    reply_destination(&thread_id),
                    "text",
                    future,
                ),
                "providerAgentId",
                json!("nobody"),
            ),
        )
        .await,
        "invalid_params",
    );
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.create",
            with_destination(
                create_params(
                    &project.id,
                    "client-thread-id",
                    new_thread_destination(),
                    "text",
                    future,
                ),
                "threadId",
                json!("client-sent"),
            ),
        )
        .await,
        "invalid_params",
    );

    handle.shutdown().await;
}

#[tokio::test]
async fn lifecycle_revisions_send_now_and_history_deletion() {
    let (_data, handle) = start_daemon().await;
    let proj_dir = ok(tempfile::tempdir(), "project");
    let project = ok(
        handle
            .state()
            .store
            .add_project(kingscode_protocol::ProjectAddParams {
                id: None,
                root_path: proj_dir.path().to_string_lossy().into_owned(),
                name: Some("Lifecycle".to_string()),
                setup_script: None,
            })
            .await,
        "add project",
    );
    let thread_id = create_thread(&handle, &project.id, "Thread").await;
    let mut ws = connect(&handle).await;
    let future = now_ms() + 3_600_000;

    let created = call_ok(
        &mut ws,
        "scheduledMessages.create",
        create_params(
            &project.id,
            "lifecycle",
            reply_destination(&thread_id),
            "original",
            future,
        ),
    )
    .await;
    let id = some(
        created.pointer("/message/id").and_then(Value::as_str),
        "lifecycle id",
    )
    .to_string();

    assert_code(
        call(
            &mut ws,
            "scheduledMessages.update",
            json!({
                "id": id,
                "expectedRevision": 9,
                "trigger": trigger(future + 10_000),
            }),
        )
        .await,
        "revision_conflict",
    );
    let updated = call_ok(
        &mut ws,
        "scheduledMessages.update",
        json!({
            "id": id,
            "expectedRevision": 1,
            "trigger": trigger(future + 10_000),
            "submission": submission("edited"),
        }),
    )
    .await;
    assert_eq!(
        updated.pointer("/message/revision").and_then(Value::as_i64),
        Some(2)
    );
    assert_eq!(
        updated
            .pointer("/message/submission/text")
            .and_then(Value::as_str),
        Some("edited")
    );
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.cancel",
            json!({ "id": id, "expectedRevision": 1 }),
        )
        .await,
        "revision_conflict",
    );
    let cancelled = call_ok(
        &mut ws,
        "scheduledMessages.cancel",
        json!({ "id": id, "expectedRevision": 2 }),
    )
    .await;
    assert_eq!(
        cancelled.pointer("/message/status").and_then(Value::as_str),
        Some("cancelled")
    );
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.update",
            json!({ "id": id, "expectedRevision": 3, "trigger": trigger(future) }),
        )
        .await,
        "already_claimed",
    );
    let deleted_cancelled = call_ok(&mut ws, "scheduledMessages.delete", json!({ "id": id })).await;
    assert_eq!(
        deleted_cancelled.get("id").and_then(Value::as_str),
        Some(id.as_str())
    );
    assert_code(
        call(&mut ws, "scheduledMessages.get", json!({ "id": id })).await,
        "not_found",
    );
    let sent_now = call_ok(
        &mut ws,
        "scheduledMessages.create",
        create_params(
            &project.id,
            "send-now",
            reply_destination(&thread_id),
            "now",
            future,
        ),
    )
    .await;
    let send_now_id = some(
        sent_now.pointer("/message/id").and_then(Value::as_str),
        "send now id",
    )
    .to_string();
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.sendNow",
            json!({ "id": send_now_id, "expectedRevision": 99 }),
        )
        .await,
        "revision_conflict",
    );
    let attempted = call_ok(
        &mut ws,
        "scheduledMessages.sendNow",
        json!({ "id": send_now_id, "expectedRevision": 1 }),
    )
    .await;
    // The reply does not wait for the agent; the message goes on by itself.
    assert_eq!(
        attempted.pointer("/message/status").and_then(Value::as_str),
        Some("dispatching")
    );
    assert_eq!(
        attempted
            .pointer("/message/delivery/attempt")
            .and_then(Value::as_i64),
        Some(1)
    );
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.sendNow",
            json!({ "id": send_now_id, "expectedRevision": 1 }),
        )
        .await,
        "revision_conflict",
    );
    let sent = wait_for_status(&handle, &send_now_id, ScheduledMessageStatus::Completed).await;
    let turns = ok(handle.state().store.list_turns(&thread_id).await, "turns");
    assert_eq!(turns.len(), 1);
    assert_eq!(
        some(sent.delivery, "delivery").turn_id,
        turns.first().map(|turn| turn.id.clone())
    );

    let deleted = call_ok(
        &mut ws,
        "scheduledMessages.delete",
        json!({ "id": send_now_id }),
    )
    .await;
    assert_eq!(
        deleted.get("id").and_then(Value::as_str),
        Some(send_now_id.as_str())
    );
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.get",
            json!({ "id": send_now_id }),
        )
        .await,
        "not_found",
    );

    // Pending messages cannot be deleted; only history can.
    let open = call_ok(
        &mut ws,
        "scheduledMessages.create",
        create_params(
            &project.id,
            "open",
            reply_destination(&thread_id),
            "open",
            future,
        ),
    )
    .await;
    let open_id = some(
        open.pointer("/message/id").and_then(Value::as_str),
        "open id",
    )
    .to_string();
    assert_code(
        call(
            &mut ws,
            "scheduledMessages.delete",
            json!({ "id": open_id }),
        )
        .await,
        "invalid_params",
    );

    let subscribed = call_ok(&mut ws, "scheduledMessages.subscribe", Value::Null).await;
    let open_messages = some(subscribed.get("messages"), "subscribed messages");
    assert!(open_messages.as_array().is_some_and(|list| list.len() == 1));
    let listed = call_ok(
        &mut ws,
        "scheduledMessages.list",
        json!({ "projectId": project.id, "view": "upcoming" }),
    )
    .await;
    assert!(
        listed
            .get("messages")
            .and_then(Value::as_array)
            .is_some_and(|list| list.len() == 1)
    );
    // Let any topic frames drain before the socket closes.
    let _ = tokio::time::timeout(Duration::from_millis(20), ws.next()).await;
    handle.shutdown().await;
}

async fn wait_for_status(
    handle: &Arc<DaemonHandle>,
    id: &str,
    status: ScheduledMessageStatus,
) -> ScheduledMessage {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let message = ok(
            handle.state().store.get_scheduled_message(id).await,
            "get scheduled message",
        );
        if message.status == status {
            return message;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "expected {status:?}, still {:?} ({:?})",
            message.status,
            message.error
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// A project with one thread, and a dispatcher whose clock the test sets. The daemon's own never
/// starts looking, so only the test decides what is late.
struct Fixture {
    data: tempfile::TempDir,
    _project_dir: tempfile::TempDir,
    handle: Arc<DaemonHandle>,
    dispatcher: MessageDispatcher,
    project_id: String,
    thread_id: String,
    due_at_ms: i64,
}

impl Fixture {
    async fn new() -> Self {
        let (data, handle) = start_daemon_with(DispatchTiming {
            startup_delay_ms: i64::MAX,
            ..DispatchTiming::default()
        })
        .await;
        let project_dir = ok(tempfile::tempdir(), "project");
        let project = ok(
            handle
                .state()
                .store
                .add_project(kingscode_protocol::ProjectAddParams {
                    id: None,
                    root_path: project_dir.path().to_string_lossy().into_owned(),
                    name: None,
                    setup_script: None,
                })
                .await,
            "add project",
        );
        let thread_id = create_thread(&handle, &project.id, "Thread").await;
        let timing = DispatchTiming {
            startup_delay_ms: 0,
            ..DispatchTiming::default()
        };
        Self {
            dispatcher: MessageDispatcher::new(Arc::downgrade(handle.state()), timing, 0),
            data,
            _project_dir: project_dir,
            project_id: project.id,
            thread_id,
            // Not due by the real clock, which `wait_for` looks with.
            due_at_ms: now_ms() + HOUR_MS,
            handle,
        }
    }

    fn reply(&self) -> ScheduledMessageDestination {
        ScheduledMessageDestination::Thread {
            thread_id: self.thread_id.clone(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
        }
    }

    async fn schedule(
        &self,
        text: &str,
        destination: ScheduledMessageDestination,
        due_at_ms: i64,
    ) -> ScheduledMessage {
        self.schedule_as("owner", text, destination, due_at_ms)
            .await
    }

    async fn schedule_as(
        &self,
        creator: &str,
        text: &str,
        destination: ScheduledMessageDestination,
        due_at_ms: i64,
    ) -> ScheduledMessage {
        ok(
            self.handle
                .state()
                .store
                .create_scheduled_message(
                    creator,
                    &uuid::Uuid::new_v4().to_string(),
                    &self.project_id,
                    &destination,
                    &ScheduledMessageTrigger::At {
                        send_at_ms: due_at_ms,
                        time_zone: "UTC".to_string(),
                    },
                    &ScheduledMessageSubmission {
                        version: 1,
                        text: text.to_string(),
                        provider_text: None,
                        context_json: None,
                        attachments: Vec::new(),
                        provider_agent_id: AGENT_ID.to_string(),
                        model: None,
                        config_values: Vec::new(),
                    },
                )
                .await,
            "schedule",
        )
    }

    /// Waits for a status, looking for finished turns meanwhile as the daemon's own loop would.
    async fn wait_for(&self, id: &str, status: ScheduledMessageStatus) -> ScheduledMessage {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        let store = &self.handle.state().store;
        while tokio::time::Instant::now() < deadline
            && ok(store.get_scheduled_message(id).await, "get").status != status
        {
            self.dispatcher.tick(now_ms()).await;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        wait_for_status(&self.handle, id, status).await
    }

    async fn turn_count(&self, thread_id: &str) -> usize {
        ok(
            self.handle.state().store.list_turns(thread_id).await,
            "turns",
        )
        .len()
    }
}

#[tokio::test]
async fn due_messages_arrive_once_and_in_order() {
    let fx = Fixture::new().await;
    let later = fx.schedule("second", fx.reply(), fx.due_at_ms + 2).await;
    let first = fx.schedule("first", fx.reply(), fx.due_at_ms).await;

    // A minute early nothing happens, and the next look is at the first deadline.
    let next = fx.dispatcher.tick(fx.due_at_ms - 60_000).await;
    assert_eq!(next, Some(fx.due_at_ms));
    assert_eq!(fx.turn_count(&fx.thread_id).await, 0);

    for _ in 0..3 {
        fx.dispatcher.tick(fx.due_at_ms + 2).await;
    }
    let second = fx
        .wait_for(&later.id, ScheduledMessageStatus::Completed)
        .await;
    let first = fx
        .wait_for(&first.id, ScheduledMessageStatus::Completed)
        .await;
    assert_eq!(fx.turn_count(&fx.thread_id).await, 2);
    let started = |message: ScheduledMessage| {
        some(some(message.delivery, "delivery").started_at_ms, "started")
    };
    assert!(started(first) < started(second));
    fx.handle.shutdown().await;
}

#[tokio::test]
async fn a_claim_a_crash_left_behind_is_sent_exactly_once_into_its_reserved_thread() {
    let fx = Fixture::new().await;
    let store = &fx.handle.state().store;
    let destination = |thread_id: &str| ScheduledMessageDestination::NewThread {
        thread_id: thread_id.to_string(),
        title: Some("Later".to_string()),
        runtime_mode: RuntimeMode::AutoAcceptEdits,
        interaction_mode: InteractionMode::Default,
        workspace_mode: WorkspaceMode::Local,
        branch: None,
        base_ref: None,
        worktree_path: None,
        start_from_origin: None,
        worktree_submodules: None,
    };
    let message = fx
        .schedule("hello", destination("reserved-thread"), fx.due_at_ms)
        .await;
    // The daemon stopped right after the claim.
    let claimed = some(
        ok(
            store
                .claim_scheduled_message_trigger(&message.id, fx.due_at_ms)
                .await,
            "claim",
        ),
        "claimed",
    );
    assert_eq!(claimed.status, ScheduledMessageStatus::Dispatching);
    for _ in 0..3 {
        fx.dispatcher.tick(now_ms()).await;
    }
    fx.wait_for(&message.id, ScheduledMessageStatus::Completed)
        .await;
    fx.dispatcher.tick(now_ms()).await;
    let thread = ok(store.get_thread("reserved-thread").await, "new thread");
    assert_eq!(thread.title, "Later");
    assert_eq!(thread.runtime_mode, RuntimeMode::AutoAcceptEdits);
    assert_eq!(fx.turn_count("reserved-thread").await, 1);

    // Paused before the daemon came back: a claim left behind waits like any other message.
    // Then it is an hour past its time, however recent the claim: ask instead of sending unasked.
    let stale = fx.schedule("stale", fx.reply(), fx.due_at_ms).await;
    ok(
        store
            .claim_scheduled_message_trigger(&stale.id, fx.due_at_ms)
            .await,
        "claim stale",
    );
    let late_ms = fx.due_at_ms + HOUR_MS + 1;
    let paused = |paused: bool| json!({ "scheduledMessagesPaused": paused });
    ok(store.set_ui_settings(&paused(true)).await, "pause");
    fx.dispatcher.tick(fx.due_at_ms).await;
    fx.dispatcher.tick(late_ms).await;
    fx.wait_for(&stale.id, ScheduledMessageStatus::Dispatching)
        .await;
    ok(store.set_ui_settings(&paused(false)).await, "resume");
    fx.dispatcher.tick(late_ms).await;
    fx.wait_for(&stale.id, ScheduledMessageStatus::Missed).await;
    assert_eq!(fx.turn_count(&fx.thread_id).await, 0);
    fx.handle.shutdown().await;
}

#[tokio::test]
async fn a_message_held_up_past_its_hour_is_missed_and_one_held_up_by_a_pause_waits() {
    let fx = Fixture::new().await;
    let store = &fx.handle.state().store;
    // Claimed in time, but its turn to be sent only comes now.
    let due_at_ms = now_ms() - HOUR_MS - 60_000;
    let late = fx.schedule("late", fx.reply(), due_at_ms).await;
    fx.dispatcher.tick(due_at_ms).await;
    fx.wait_for(&late.id, ScheduledMessageStatus::Missed).await;
    assert_eq!(fx.turn_count(&fx.thread_id).await, 0);

    // Send now goes out regardless of a pause; a message that was due waits for its end.
    let waiting = fx.schedule("waiting", fx.reply(), fx.due_at_ms).await;
    let claimed = some(
        ok(
            store
                .claim_scheduled_message_trigger(&waiting.id, fx.due_at_ms)
                .await,
            "claim",
        ),
        "claimed",
    );
    let paused = |paused: bool| json!({ "scheduledMessagesPaused": paused });
    ok(store.set_ui_settings(&paused(true)).await, "pause");
    let chosen = fx.schedule("chosen", fx.reply(), fx.due_at_ms).await;
    let mut ws = connect(&fx.handle).await;
    call_ok(
        &mut ws,
        "scheduledMessages.sendNow",
        json!({ "id": chosen.id, "expectedRevision": 1 }),
    )
    .await;
    fx.wait_for(&chosen.id, ScheduledMessageStatus::Completed)
        .await;
    fx.wait_for(&claimed.id, ScheduledMessageStatus::Dispatching)
        .await;
    assert_eq!(fx.turn_count(&fx.thread_id).await, 1);
    ok(store.set_ui_settings(&paused(false)).await, "resume");
    fx.wait_for(&claimed.id, ScheduledMessageStatus::Completed)
        .await;
    fx.handle.shutdown().await;
}

#[tokio::test]
async fn permissions_that_grow_while_a_message_is_queued_hold_it_back() {
    let fx = Fixture::new().await;
    let state = fx.handle.state();
    let store = &state.store;
    let modes = async |runtime_mode: RuntimeMode| {
        ok(
            store
                .set_thread_runtime_mode(&fx.thread_id, runtime_mode)
                .await,
            "set mode",
        );
    };
    let ask_first = ScheduledMessageDestination::Thread {
        thread_id: fx.thread_id.clone(),
        runtime_mode: RuntimeMode::ApprovalRequired,
        interaction_mode: InteractionMode::Default,
    };
    modes(RuntimeMode::ApprovalRequired).await;
    // Keeps the message in the queue until the test lets it move on.
    ok(
        store
            .update_thread_status(&fx.thread_id, ThreadStatus::SetupRunning, None)
            .await,
        "busy",
    );
    let message = fx.schedule("held", ask_first, fx.due_at_ms).await;
    fx.dispatcher.tick(fx.due_at_ms).await;
    fx.wait_for(&message.id, ScheduledMessageStatus::Queued)
        .await;
    ok(
        state
            .agent_manager
            .queue_message(
                &fx.thread_id,
                kingscode_core::queue::NewQueuedMessage {
                    text: "an ordinary message behind it".to_string(),
                    ..Default::default()
                },
            )
            .await,
        "queue behind",
    );

    modes(RuntimeMode::FullAccess).await;
    ok(
        store
            .update_thread_status(&fx.thread_id, ThreadStatus::Idle, None)
            .await,
        "idle",
    );
    ok(
        state.agent_manager.start_queued(&fx.thread_id, None).await,
        "move the queue on",
    );
    fx.dispatcher.tick(fx.due_at_ms).await;
    let held = fx
        .wait_for(&message.id, ScheduledMessageStatus::NeedsReview)
        .await;
    assert_eq!(
        held.error.map(|error| error.code),
        Some(ScheduledMessageErrorCode::PermissionChanged)
    );
    // Only the ordinary one started.
    assert_eq!(fx.turn_count(&fx.thread_id).await, 1);
    assert_eq!(ok(store.list_notifications(10).await, "told").len(), 1);
    fx.handle.shutdown().await;
}

#[tokio::test]
async fn a_message_that_cannot_be_sent_as_scheduled_waits_for_the_user() {
    let fx = Fixture::new().await;
    let store = &fx.handle.state().store;

    // Paused: nothing is sent and nothing is missed.
    ok(
        store
            .set_ui_settings(&json!({ "scheduledMessagesPaused": true }))
            .await,
        "pause",
    );
    let missed = fx.schedule("too late", fx.reply(), fx.due_at_ms).await;
    let late_ms = fx.due_at_ms + HOUR_MS + 1;
    assert_eq!(fx.dispatcher.tick(late_ms).await, None);
    fx.wait_for(&missed.id, ScheduledMessageStatus::Pending)
        .await;
    ok(store.set_ui_settings(&json!({})).await, "resume");
    fx.dispatcher.tick(late_ms).await;
    fx.wait_for(&missed.id, ScheduledMessageStatus::Missed)
        .await;
    fx.dispatcher.tick(late_ms + 1).await;

    // The thread asked for approval when this was written and no longer does.
    let loosened = fx
        .schedule(
            "report_permission_mode",
            ScheduledMessageDestination::Thread {
                thread_id: fx.thread_id.clone(),
                runtime_mode: RuntimeMode::ApprovalRequired,
                interaction_mode: InteractionMode::Default,
            },
            late_ms,
        )
        .await;
    fx.dispatcher.tick(late_ms).await;
    let held = fx
        .wait_for(&loosened.id, ScheduledMessageStatus::NeedsReview)
        .await;
    assert_eq!(
        held.error.map(|error| error.code),
        Some(ScheduledMessageErrorCode::PermissionChanged)
    );
    assert_eq!(fx.turn_count(&fx.thread_id).await, 0);

    // One notification each, without the prompt.
    let notifications = ok(store.list_notifications(10).await, "notifications");
    let titles: Vec<&str> = notifications
        .iter()
        .map(|notification| notification.title.as_str())
        .collect();
    assert_eq!(
        titles,
        [
            "Scheduled message needs your review",
            "Scheduled message missed"
        ]
    );

    // Rescheduling after seeing why accepts the thread's permissions as they are.
    let mut ws = connect(&fx.handle).await;
    call_ok(
        &mut ws,
        "scheduledMessages.update",
        json!({
            "id": held.id,
            "expectedRevision": held.revision,
            "trigger": trigger(fx.due_at_ms),
        }),
    )
    .await;
    fx.dispatcher.tick(fx.due_at_ms).await;
    fx.wait_for(&held.id, ScheduledMessageStatus::Completed)
        .await;

    // An archived thread is not written to, not even with Send now.
    let archived = fx.schedule("archived", fx.reply(), fx.due_at_ms).await;
    ok(store.archive_thread(&fx.thread_id, true).await, "archive");
    call_ok(
        &mut ws,
        "scheduledMessages.sendNow",
        json!({ "id": archived.id, "expectedRevision": 1 }),
    )
    .await;
    let held = fx
        .wait_for(&archived.id, ScheduledMessageStatus::NeedsReview)
        .await;
    assert_eq!(
        held.error.map(|error| error.code),
        Some(ScheduledMessageErrorCode::TargetArchived)
    );
    fx.handle.shutdown().await;
}

/// A thread whose queue holds one scheduled message from a phone whose access was then revoked.
async fn queued_from_a_revoked_phone(fx: &Fixture) -> ScheduledMessage {
    let store = &fx.handle.state().store;
    ok(
        store
            .insert_auth_client(kingscode_core::auth_store::NewAuthClient {
                id: "phone".to_string(),
                label: "Phone".to_string(),
                client_surface: "mobile".to_string(),
                token_hash: "hash".to_string(),
                scopes_json: "[]".to_string(),
                peer_environment_id: None,
                mcp_access_json: None,
                created_at_ms: 1,
                expires_at_ms: None,
            })
            .await,
        "phone",
    );
    // Keeps the message in the queue until the test lets it move on.
    ok(
        store
            .update_thread_status(&fx.thread_id, ThreadStatus::SetupRunning, None)
            .await,
        "busy",
    );
    let message = fx
        .schedule_as("client:phone", "from the phone", fx.reply(), fx.due_at_ms)
        .await;
    fx.dispatcher.tick(fx.due_at_ms).await;
    let queued = fx
        .wait_for(&message.id, ScheduledMessageStatus::Queued)
        .await;
    ok(store.revoke_auth_client("phone", 2).await, "revoke");
    ok(
        store
            .update_thread_status(&fx.thread_id, ThreadStatus::Idle, None)
            .await,
        "idle",
    );
    queued
}

#[tokio::test]
async fn a_queued_message_waits_for_the_user_once_its_device_lost_access() {
    let fx = Fixture::new().await;
    let state = fx.handle.state();
    let message = queued_from_a_revoked_phone(&fx).await;
    ok(
        state
            .agent_manager
            .queue_message(
                &fx.thread_id,
                kingscode_core::queue::NewQueuedMessage {
                    text: "an ordinary message behind it".to_string(),
                    ..Default::default()
                },
            )
            .await,
        "queue behind",
    );
    ok(
        state.agent_manager.start_queued(&fx.thread_id, None).await,
        "move the queue on",
    );
    let held = fx
        .wait_for(&message.id, ScheduledMessageStatus::NeedsReview)
        .await;
    assert_eq!(
        held.error.map(|error| error.code),
        Some(ScheduledMessageErrorCode::AccessRevoked)
    );
    // Only the ordinary one started.
    assert_eq!(fx.turn_count(&fx.thread_id).await, 1);
    fx.handle.shutdown().await;
}

#[tokio::test]
async fn a_queued_message_the_user_sends_now_no_longer_depends_on_its_device() {
    let fx = Fixture::new().await;
    let message = queued_from_a_revoked_phone(&fx).await;
    ok(
        fx.handle
            .state()
            .agent_manager
            .start_queued_signaled(&fx.thread_id, None, None, false)
            .await,
        "send now",
    );
    fx.wait_for(&message.id, ScheduledMessageStatus::Completed)
        .await;
    fx.handle.shutdown().await;
}

#[tokio::test]
async fn a_message_held_back_just_before_a_restart_is_still_reported() {
    let fx = Fixture::new().await;
    let store = &fx.handle.state().store;
    let message = queued_from_a_revoked_phone(&fx).await;
    let delivery = some(message.delivery, "delivery");
    ok(
        store
            .hold_queued_scheduled_message(
                &fx.thread_id,
                &some(delivery.queued_message_id, "queued"),
                &delivery.id,
                &kingscode_core::CoreError::ScheduledAccessRevoked,
            )
            .await,
        "hold",
    );
    fx.handle.shutdown().await;

    let mut cfg = DaemonConfig::new(fx.data.path().to_path_buf(), "0.1.0-test");
    cfg.scheduled_message_timing.startup_delay_ms = i64::MAX;
    let listener = ok(TcpListener::bind("127.0.0.1:0").await, "bind");
    let handle = ok(DaemonHandle::start(listener, cfg).await, "restart");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let told = loop {
        let told = ok(
            handle.state().store.list_notifications(10).await,
            "notifications",
        );
        if !told.is_empty() || tokio::time::Instant::now() > deadline {
            break told;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    let titles: Vec<&str> = told.iter().map(|one| one.title.as_str()).collect();
    assert_eq!(titles, ["Scheduled message needs your review"]);
    handle.shutdown().await;
}

#[tokio::test]
async fn a_fork_cannot_take_the_thread_id_of_a_scheduled_message() {
    let fx = Fixture::new().await;
    let mut ws = connect(&fx.handle).await;
    let created = call_ok(
        &mut ws,
        "scheduledMessages.create",
        create_params(
            &fx.project_id,
            "fork",
            new_thread_destination(),
            "later",
            fx.due_at_ms,
        ),
    )
    .await;
    let reserved = some(
        created
            .pointer("/message/destination/threadId")
            .and_then(Value::as_str),
        "reserved thread id",
    );
    let fork = call(
        &mut ws,
        "thread.fork",
        json!({ "sourceThreadId": fx.thread_id, "targetThreadId": reserved }),
    )
    .await;
    assert_code(fork, "invalid_params");
    fx.handle.shutdown().await;
}
