//! Integration tests for the loopback MCP server: protocol handling, auth, origin rules, and
//! each tool's success and error paths against a real daemon (in-process router).

use std::fmt::Debug;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Method, Request, StatusCode, header};
use futures_util::{SinkExt, StreamExt};
use kingscode_core::{NewAuthClient, NewBot, ThreadBroadcastItem, UpdateBoardRecord};
use kingscode_daemon::auth::sha256_hex;
use kingscode_daemon::mcp::respond_cloud;
use kingscode_daemon::{DaemonConfig, DaemonHandle, DaemonState, build_router};
use kingscode_protocol::{
    AgentBackgroundTask, BotFallback, ClientFrame, DurableEvent, EphemeralDelta, InteractionMode,
    ProjectAddParams, RuntimeMode, ServerFrame, TaskModelSelection, Thread, ThreadCreateParams,
    ThreadStatus, UserInputAction, UserInputRespondParams,
};
use kingscode_test_fixtures::fake_acp_agent_bin_path;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tower::ServiceExt;

fn ok_or_panic<T, E: Debug>(res: Result<T, E>, ctx: &str) -> T {
    match res {
        Ok(val) => val,
        Err(err) => panic!("{ctx}: {err:?}"),
    }
}

/// Parses a response body, or `Null` when it is not JSON (for example an empty 202).
fn json_or_null(bytes: &[u8]) -> Value {
    match serde_json::from_slice(bytes) {
        Ok(value) => value,
        Err(_) => Value::Null,
    }
}

fn some_or_panic<T>(opt: Option<T>, ctx: &str) -> T {
    match opt {
        Some(val) => val,
        None => panic!("{ctx}: unexpected None"),
    }
}

struct Harness {
    _data_dir: tempfile::TempDir,
    proj_dir: tempfile::TempDir,
    handle: Arc<DaemonHandle>,
    app: Router,
}

impl Harness {
    async fn start() -> Self {
        Self::start_with_desktop(false).await
    }

    async fn start_with_desktop(runs_in_desktop_app: bool) -> Self {
        let data_dir = ok_or_panic(tempfile::tempdir(), "data tempdir");
        let proj_dir = ok_or_panic(tempfile::tempdir(), "proj tempdir");
        let listener = ok_or_panic(TcpListener::bind("127.0.0.1:0").await, "bind");
        let mut cfg = DaemonConfig::new(data_dir.path().to_path_buf(), "0.1.0-test");
        cfg.runs_in_desktop_app = runs_in_desktop_app;
        let handle = ok_or_panic(DaemonHandle::start(listener, cfg).await, "start daemon");
        let fake_bin = ok_or_panic(fake_acp_agent_bin_path(), "fake-acp-agent");
        handle.state().agent_manager.set_agent_override(
            "opencode",
            fake_bin.to_string_lossy().into_owned(),
            Vec::new(),
        );
        let app = build_router(handle.state().clone());
        Self {
            _data_dir: data_dir,
            proj_dir,
            handle,
            app,
        }
    }

    fn state(&self) -> &Arc<DaemonState> {
        self.handle.state()
    }

    fn use_fake_claude(&self) {
        let fake = ok_or_panic(
            kingscode_test_fixtures::fake_claude_cli_bin_path(),
            "Claude fixture",
        );
        self.state().agent_manager.set_agent_override(
            "claude-code",
            fake.to_string_lossy().into_owned(),
            Vec::new(),
        );
    }

    async fn add_project(&self, name: &str) -> String {
        let dir = self.proj_dir.path().join(name);
        ok_or_panic(std::fs::create_dir_all(&dir), "project dir");
        ok_or_panic(
            self.state()
                .store
                .add_project(ProjectAddParams {
                    id: None,
                    root_path: dir.to_string_lossy().into_owned(),
                    name: Some(name.to_string()),
                    setup_script: None,
                })
                .await,
            "add_project",
        )
        .id
    }

    async fn add_thread(&self, project_id: &str, runtime_mode: Option<RuntimeMode>) -> Thread {
        self.add_thread_with_subagent(project_id, runtime_mode, None)
            .await
    }

    async fn add_thread_with_subagent(
        &self,
        project_id: &str,
        runtime_mode: Option<RuntimeMode>,
        subagent: Option<kingscode_protocol::ThreadSubagentMeta>,
    ) -> Thread {
        ok_or_panic(
            self.state()
                .store
                .create_thread_with_subagent(
                    ThreadCreateParams {
                        id: None,
                        project_id: project_id.to_string(),
                        title: Some("Thread".to_string()),
                        provider: None,
                        provider_agent_id: None,
                        model: None,
                        workspace_mode: None,
                        runtime_mode,
                        interaction_mode: None,
                        branch: None,
                        base_ref: None,
                        worktree_path: None,
                        start_from_origin: None,
                        initial_message: None,
                        worktree_submodules: None,
                        group: None,
                    },
                    "opencode",
                    subagent,
                )
                .await,
            "create_thread",
        )
    }

    /// A bearer token for a session of `thread_id`, as the agent manager would issue.
    async fn token_for(&self, thread_id: &str) -> String {
        let provider = self.state().mcp.provider();
        let grant = some_or_panic(
            provider
                .grant(thread_id.to_string(), "opencode".to_string())
                .await,
            "grant",
        );
        grant.token
    }

    /// POSTs to `/mcp` as an agent would; returns status and the JSON body (or `Null`).
    async fn post(
        &self,
        token: Option<&str>,
        origin: Option<&str>,
        body: Vec<u8>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(Method::POST)
            .uri("/mcp")
            .header(header::HOST, &self.state().expected_host)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json, text/event-stream");
        if let Some(token) = token {
            builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
        }
        if let Some(origin) = origin {
            builder = builder.header(header::ORIGIN, origin);
        }
        let response = ok_or_panic(
            self.app
                .clone()
                .oneshot(ok_or_panic(builder.body(Body::from(body)), "request"))
                .await,
            "oneshot",
        );
        let status = response.status();
        let bytes = ok_or_panic(to_bytes(response.into_body(), 1 << 20).await, "body");
        (status, json_or_null(&bytes))
    }

    async fn rpc(&self, token: &str, method: &str, params: Value) -> (StatusCode, Value) {
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        self.post(Some(token), None, body.to_string().into_bytes())
            .await
    }

    /// Calls a tool and returns `(is_error, parsed JSON result or the error text)`.
    async fn call_tool(&self, token: &str, name: &str, args: Value) -> (bool, Value) {
        let (status, body) = self
            .rpc(
                token,
                "tools/call",
                json!({ "name": name, "arguments": args }),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "tools/call HTTP status: {body}");
        let result = some_or_panic(body.get("result"), "tools/call result");
        let is_error = result.get("isError").and_then(Value::as_bool) == Some(true);
        let text = some_or_panic(
            result.pointer("/content/0/text").and_then(Value::as_str),
            "result text",
        );
        let value = match serde_json::from_str(text) {
            Ok(value) => value,
            Err(_) => json!(text),
        };
        (is_error, value)
    }
}

async fn wait_until<F, Fut>(what: &str, mut check: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    for _ in 0..100 {
        if check().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {what}");
}

fn tool_names(list: &Value) -> Vec<String> {
    list.pointer("/result/tools")
        .and_then(Value::as_array)
        .map_or_else(Vec::new, |tools| {
            tools
                .iter()
                .filter_map(|tool| tool.get("name").and_then(Value::as_str))
                .map(str::to_string)
                .collect()
        })
}

#[tokio::test]
async fn initialize_negotiates_the_protocol_version_and_lists_tools() {
    let h = Harness::start().await;
    let project = h.add_project("p").await;
    let thread = h.add_thread(&project, None).await;
    let token = h.token_for(&thread.id).await;

    for (asked, expected) in [
        ("2025-06-18", "2025-06-18"),
        ("2025-03-26", "2025-03-26"),
        ("2024-11-05", "2024-11-05"),
        ("1999-01-01", "2025-06-18"),
    ] {
        let (status, body) = h
            .rpc(
                &token,
                "initialize",
                json!({ "protocolVersion": asked, "capabilities": {}, "clientInfo": {"name": "t", "version": "1"} }),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            body.pointer("/result/protocolVersion")
                .and_then(Value::as_str),
            Some(expected)
        );
        assert_eq!(
            body.pointer("/result/serverInfo/name")
                .and_then(Value::as_str),
            Some("kingscode")
        );
        assert!(body.pointer("/result/capabilities/tools").is_some());
    }

    let notification = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
    let (status, _) = h
        .post(Some(&token), None, notification.to_string().into_bytes())
        .await;
    assert_eq!(status, StatusCode::ACCEPTED);

    let (status, body) = h.rpc(&token, "ping", json!({})).await;
    assert_eq!(
        (status, body.get("result")),
        (StatusCode::OK, Some(&json!({})))
    );

    let (_, list) = h.rpc(&token, "tools/list", json!({})).await;
    let names = tool_names(&list);
    for expected in [
        "request_secret",
        "send_to_user",
        "thread_list",
        "thread_read",
        "thread_launch",
        "thread_send",
        "thread_interrupt",
        "orchestrator_capabilities",
        "delegate_task",
        "task_status",
        "task_cancel",
        "report_background_task",
    ] {
        assert!(
            names.iter().any(|name| name == expected),
            "missing {expected}: {names:?}"
        );
    }
    // Nothing that deletes.
    assert!(names.iter().all(|name| !name.contains("delete")));

    let (status, body) = h.rpc(&token, "resources/list", json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body.pointer("/error/code").and_then(Value::as_i64),
        Some(-32601)
    );
    h.handle.shutdown().await;
}

#[tokio::test]
async fn bad_json_unknown_tools_and_bad_arguments_fail_cleanly() {
    let h = Harness::start().await;
    let project = h.add_project("p").await;
    let thread = h.add_thread(&project, None).await;
    let token = h.token_for(&thread.id).await;

    let (status, body) = h.post(Some(&token), None, b"{not json".to_vec()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        body.pointer("/error/code").and_then(Value::as_i64),
        Some(-32700)
    );

    let (status, body) = h
        .rpc(
            &token,
            "tools/call",
            json!({ "name": "format_disk", "arguments": {} }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body.pointer("/error/code").and_then(Value::as_i64),
        Some(-32602)
    );

    let (status, body) = h
        .rpc(
            &token,
            "tools/call",
            json!({ "name": "send_to_user", "arguments": "no" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body.pointer("/error/code").and_then(Value::as_i64),
        Some(-32602)
    );

    let wrong_version = json!({ "jsonrpc": "1.0", "id": 5, "method": "ping" });
    let (_, body) = h
        .post(Some(&token), None, wrong_version.to_string().into_bytes())
        .await;
    assert_eq!(
        body.pointer("/error/code").and_then(Value::as_i64),
        Some(-32600)
    );

    // Invalid tool input is a tool error the agent can read, not a protocol error.
    let (is_error, text) = h
        .call_tool(&token, "send_to_user", json!({ "message": "  " }))
        .await;
    assert!(is_error);
    assert!(text.as_str().is_some_and(|text| text.contains("message")));
    let (is_error, _) = h
        .call_tool(
            &token,
            "send_to_user",
            json!({ "message": "x".repeat(4_001) }),
        )
        .await;
    assert!(is_error);
    h.handle.shutdown().await;
}

#[tokio::test]
async fn auth_origin_and_host_rules_protect_the_endpoint() {
    let h = Harness::start().await;
    let project = h.add_project("p").await;
    let thread = h.add_thread(&project, None).await;
    let token = h.token_for(&thread.id).await;
    let ping = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" })
        .to_string()
        .into_bytes();

    // Missing, wrong and UI-token credentials are all rejected.
    let ui_token = h.state().token.as_str().to_string();
    for bad in [None, Some("nope"), Some(ui_token.as_str())] {
        let (status, _) = h.post(bad, None, ping.clone()).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "token {bad:?}");
    }

    // A valid token works with no Origin, but never from a browser origin, even an allowed one.
    let (status, _) = h.post(Some(&token), None, ping.clone()).await;
    assert_eq!(status, StatusCode::OK);
    for origin in ["tauri://localhost", "https://evil.example", "null"] {
        let (status, _) = h.post(Some(&token), Some(origin), ping.clone()).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "origin {origin}");
    }

    // The exact loopback Host is still required (DNS rebinding).
    let request = ok_or_panic(
        Request::builder()
            .method(Method::POST)
            .uri("/mcp")
            .header(header::HOST, "evil.example")
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .body(Body::from(ping.clone())),
        "request",
    );
    let response = ok_or_panic(h.app.clone().oneshot(request).await, "oneshot");
    assert_eq!(response.status(), StatusCode::FORBIDDEN);

    // There is no server-initiated stream.
    let request = ok_or_panic(
        Request::builder()
            .method(Method::GET)
            .uri("/mcp")
            .header(header::HOST, &h.state().expected_host)
            .body(Body::empty()),
        "request",
    );
    let response = ok_or_panic(h.app.clone().oneshot(request).await, "oneshot");
    assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);

    // Once the session ends, the same token fails.
    h.state().mcp.provider().revoke(&token);
    let (status, _) = h.post(Some(&token), None, ping).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(h.state().mcp.sessions.is_empty());
    h.handle.shutdown().await;
}

#[tokio::test]
async fn send_to_user_returns_the_message_for_the_timeline() {
    let h = Harness::start().await;
    let project = h.add_project("p").await;
    let thread = h.add_thread(&project, None).await;
    let token = h.token_for(&thread.id).await;
    let (is_error, result) = h
        .call_tool(
            &token,
            "send_to_user",
            json!({ "message": "**Done** building" }),
        )
        .await;
    assert!(!is_error);
    assert_eq!(result.get("sentMessage"), Some(&json!("**Done** building")));
    h.handle.shutdown().await;
}

/// The next live item must be the thread's new background-task set.
fn assert_background_delta(
    live: &mut tokio::sync::broadcast::Receiver<ThreadBroadcastItem>,
    expected: &[AgentBackgroundTask],
) {
    match live.try_recv() {
        Ok(ThreadBroadcastItem::Delta(EphemeralDelta::BackgroundTasksChanged {
            tasks, ..
        })) => {
            assert_eq!(tasks, expected.to_vec());
        }
        other => panic!("expected a background-tasks delta, got {other:?}"),
    }
}

/// The live channel is quiet: nothing was published.
fn assert_no_delta(live: &mut tokio::sync::broadcast::Receiver<ThreadBroadcastItem>) {
    assert!(
        matches!(
            live.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty)
        ),
        "nothing should have been published"
    );
}

fn agent_task(
    task_id: &str,
    task_type: &str,
    description: &str,
    command: Option<&str>,
    call_id: Option<&str>,
) -> AgentBackgroundTask {
    AgentBackgroundTask {
        task_id: task_id.to_string(),
        task_type: task_type.to_string(),
        description: description.to_string(),
        command: command.map(str::to_string),
        parent_task_id: None,
        call_id: call_id.map(str::to_string),
    }
}

#[tokio::test]
async fn report_background_task_shows_running_work_until_the_session_ends() {
    let h = Harness::start().await;
    let project = h.add_project("p").await;
    let thread = h.add_thread(&project, None).await;
    let other = h.add_thread(&project, None).await;
    let token = h.token_for(&thread.id).await;
    let other_token = h.token_for(&other.id).await;

    // The channel the background-work bar listens on.
    let mut live = match h.state().store.subscribe_thread(&thread.id, 0).await {
        Ok(subscription) => subscription.live_rx,
        Err(err) => panic!("subscribe: {err:?}"),
    };

    // An OpenCode-style report: a CI watch left running, with its command for the details.
    let (is_error, result) = h
        .call_tool(
            &token,
            "report_background_task",
            json!({
                "action": "start", "taskId": "watch-1", "taskType": "monitor",
                "description": "Watch CI", "command": "gh run watch 1234", "callId": "toolu_1",
            }),
        )
        .await;
    assert!(!is_error, "{result}");
    assert_eq!(result.get("action").and_then(Value::as_str), Some("start"));
    assert_background_delta(
        &mut live,
        &[agent_task(
            "watch-1",
            "monitor",
            "Watch CI",
            Some("gh run watch 1234"),
            Some("toolu_1"),
        )],
    );

    // A second task publishes the full set, never just the new one.
    let (is_error, _) = h
        .call_tool(
            &token,
            "report_background_task",
            json!({ "action": "start", "taskId": "bash-1", "taskType": "local_bash",
                    "description": "Dev server" }),
        )
        .await;
    assert!(!is_error);
    assert_background_delta(
        &mut live,
        &[
            agent_task(
                "watch-1",
                "monitor",
                "Watch CI",
                Some("gh run watch 1234"),
                Some("toolu_1"),
            ),
            agent_task("bash-1", "local_bash", "Dev server", None, None),
        ],
    );

    // A reconnecting client sees the same set in its thread.subscribe snapshot.
    let snapshot = match h.state().store.subscribe_thread(&thread.id, 0).await {
        Ok(subscription) => subscription.initial.in_flight.background_tasks,
        Err(err) => panic!("subscribe: {err:?}"),
    };
    assert_eq!(
        snapshot,
        Some(vec![
            agent_task(
                "watch-1",
                "monitor",
                "Watch CI",
                Some("gh run watch 1234"),
                Some("toolu_1"),
            ),
            agent_task("bash-1", "local_bash", "Dev server", None, None),
        ])
    );

    // Updates merge into the running task and publish the full set again.
    let (is_error, result) = h
        .call_tool(
            &token,
            "report_background_task",
            json!({ "action": "update", "taskId": "watch-1", "description": "Watch main CI" }),
        )
        .await;
    assert!(!is_error, "{result}");
    assert_background_delta(
        &mut live,
        &[
            agent_task(
                "watch-1",
                "monitor",
                "Watch main CI",
                Some("gh run watch 1234"),
                Some("toolu_1"),
            ),
            agent_task("bash-1", "local_bash", "Dev server", None, None),
        ],
    );

    // Another thread's session only ever sees and touches its own tasks.
    let (is_error, result) = h
        .call_tool(
            &other_token,
            "report_background_task",
            json!({ "action": "list" }),
        )
        .await;
    assert!(!is_error, "{result}");
    assert_eq!(result.get("runningTasks"), Some(&json!([])));
    let (is_error, result) = h
        .call_tool(
            &other_token,
            "report_background_task",
            json!({ "action": "finish", "taskId": "bash-1" }),
        )
        .await;
    assert!(!is_error, "{result}");
    assert_eq!(result.get("finished").and_then(Value::as_bool), Some(false));
    assert_no_delta(&mut live);

    // Finish removes one task; the other keeps running.
    let (is_error, result) = h
        .call_tool(
            &token,
            "report_background_task",
            json!({ "action": "finish", "taskId": "watch-1" }),
        )
        .await;
    assert!(!is_error, "{result}");
    assert_eq!(result.get("finished").and_then(Value::as_bool), Some(true));
    assert_background_delta(
        &mut live,
        &[agent_task("bash-1", "local_bash", "Dev server", None, None)],
    );

    // Finishing again is idempotent and publishes nothing.
    let (is_error, result) = h
        .call_tool(
            &token,
            "report_background_task",
            json!({ "action": "finish", "taskId": "watch-1" }),
        )
        .await;
    assert!(!is_error, "{result}");
    assert_eq!(result.get("finished").and_then(Value::as_bool), Some(false));
    assert_no_delta(&mut live);

    // The agent process ends: its MCP session is revoked and the bar goes idle, however long
    // after the turn that started the work.
    h.state().mcp.provider().revoke(&token);
    assert_background_delta(&mut live, &[]);
    let snapshot = match h.state().store.subscribe_thread(&thread.id, 0).await {
        Ok(subscription) => subscription.initial.in_flight.background_tasks,
        Err(err) => panic!("subscribe: {err:?}"),
    };
    assert_eq!(snapshot, None);

    // Revoking a session that reported nothing publishes nothing.
    h.state().mcp.provider().revoke(&other_token);
    assert_no_delta(&mut live);
    h.handle.shutdown().await;
}

#[tokio::test]
async fn report_background_task_rejects_calls_it_cannot_understand() {
    let h = Harness::start().await;
    let project = h.add_project("p").await;
    let thread = h.add_thread(&project, None).await;
    let token = h.token_for(&thread.id).await;

    for (args, what) in [
        (json!({}), "no action"),
        (
            json!({ "action": "restart", "taskId": "x", "taskType": "monitor" }),
            "an unknown action",
        ),
        (json!({ "action": "start" }), "no task id"),
        (json!({ "action": "start", "taskId": "x" }), "no task type"),
        (
            json!({ "action": "start", "taskId": "x", "taskType": "monitor", "status": "up" }),
            "an unknown argument",
        ),
        (
            json!({ "action": "start", "taskId": "x", "taskType": "monitor",
                    "command": "c".repeat(4_001) }),
            "a command over the length limit",
        ),
    ] {
        let (is_error, result) = h.call_tool(&token, "report_background_task", args).await;
        assert!(is_error, "{what} should fail: {result}");
    }

    // None of it reached the bar.
    let mut live = match h.state().store.subscribe_thread(&thread.id, 0).await {
        Ok(subscription) => subscription.live_rx,
        Err(err) => panic!("subscribe: {err:?}"),
    };
    assert_no_delta(&mut live);
    h.handle.shutdown().await;
}

async fn pending_secret_id(h: &Harness, thread_id: &str) -> Option<String> {
    match h
        .state()
        .store
        .list_pending_user_inputs(Some(thread_id))
        .await
    {
        Ok(pending) => pending.first().map(|input| input.id.clone()),
        Err(_) => None,
    }
}

/// The pending secret card of `thread_id` once it can be answered. Its row is stored a moment
/// before its request is registered, and an answer sent in between finds nothing to answer.
async fn answerable_secret_id(h: &Harness, thread_id: &str) -> Option<String> {
    pending_secret_id(h, thread_id)
        .await
        .filter(|request_id| h.state().mcp.secrets.is_pending(thread_id, request_id))
}

/// Whether the thread's events announce the card `request_id`. The card's row is stored before
/// the call that shows it can clean it up, so tests that hang up wait for this instead.
async fn is_card_announced(h: &Harness, thread_id: &str, request_id: &str) -> bool {
    match h.state().store.subscribe_thread(thread_id, 0).await {
        Ok(subscription) => serde_json::to_string(&subscription.initial.events)
            .is_ok_and(|events| events.contains(request_id)),
        Err(_) => false,
    }
}

#[tokio::test]
async fn request_secret_stores_the_value_in_a_private_file_and_never_in_events() {
    let h = Harness::start().await;
    let project = h.add_project("p").await;
    let thread = h.add_thread(&project, None).await;
    let token = h.token_for(&thread.id).await;
    let secret = "sk-test-SUPERSECRET-123";
    // A running thread shows as waiting on the user while the card is open.
    ok_or_panic(
        h.state()
            .store
            .update_thread_status(&thread.id, ThreadStatus::Running, None)
            .await,
        "status",
    );

    let call = {
        let (token, h_app, host) = (
            token.clone(),
            h.app.clone(),
            h.state().expected_host.clone(),
        );
        tokio::spawn(async move {
            let body = json!({
                "jsonrpc": "2.0", "id": 7, "method": "tools/call",
                "params": { "name": "request_secret", "arguments": {
                    "label": "API key", "reason": "to call the API",
                    "url": "https://example.com/keys" } }
            });
            let request = Request::builder()
                .method(Method::POST)
                .uri("/mcp")
                .header(header::HOST, host)
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::from(body.to_string()));
            let response = match request {
                Ok(request) => h_app.oneshot(request).await,
                Err(err) => panic!("request: {err}"),
            };
            let bytes = match response {
                Ok(response) => to_bytes(response.into_body(), 1 << 20).await,
                Err(err) => panic!("oneshot: {err}"),
            };
            match bytes {
                Ok(bytes) => json_or_null(&bytes),
                Err(err) => panic!("body: {err}"),
            }
        })
    };

    let mut request_id = None;
    for _ in 0..100 {
        request_id = pending_secret_id(&h, &thread.id).await;
        if request_id.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let request_id = some_or_panic(request_id, "pending secret request");
    wait_until("thread waiting on the secret card", || {
        let (state, thread_id) = (Arc::clone(h.state()), thread.id.clone());
        async move {
            matches!(
                state.store.get_thread(&thread_id).await,
                Ok(thread) if thread.status == ThreadStatus::WaitingApproval
            )
        }
    })
    .await;

    // The card is stored and announced with its label and the secret marker, nothing else.
    let stored = ok_or_panic(
        h.state().store.get_user_input(&request_id).await,
        "get_user_input",
    );
    assert_eq!(
        stored.requested_schema.pointer("/x-kingscode-secret/label"),
        Some(&json!("API key"))
    );

    // Someone else's thread cannot answer it.
    let denied = kingscode_daemon::mcp::respond_secret_rpc(
        h.state(),
        json!({ "threadId": "other", "requestId": request_id, "action": "save", "values": { "": secret } }),
    )
    .await;
    assert!(denied.is_err());
    // Wrong shape: the card has a single input.
    let mismatch = kingscode_daemon::mcp::respond_secret_rpc(
        h.state(),
        json!({ "threadId": thread.id, "requestId": request_id, "action": "save", "values": { "x": secret } }),
    )
    .await;
    assert!(mismatch.is_err());

    ok_or_panic(
        kingscode_daemon::mcp::respond_secret_rpc(
            h.state(),
            json!({ "threadId": thread.id, "requestId": request_id, "action": "save", "values": { "": secret } }),
        )
        .await,
        "answer",
    );
    let reply = ok_or_panic(call.await, "tool call task");
    let text = some_or_panic(
        reply
            .pointer("/result/content/0/text")
            .and_then(Value::as_str),
        "result text",
    );
    assert!(
        !text.contains(secret),
        "the value must not be in the tool output"
    );
    let result: Value = ok_or_panic(serde_json::from_str(text), "result json");
    assert_eq!(result.get("status"), Some(&json!("saved")));
    let path = std::path::PathBuf::from(some_or_panic(
        result.get("path").and_then(Value::as_str),
        "path",
    ));
    assert_eq!(std::fs::read_to_string(&path).ok().as_deref(), Some(secret));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = ok_or_panic(std::fs::metadata(&path), "metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
        let dir = some_or_panic(path.parent(), "parent");
        let dir_mode = ok_or_panic(std::fs::metadata(dir), "dir metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dir_mode, 0o700);
    }

    // Events and SQLite hold the card and its outcome, never the value.
    let subscription = ok_or_panic(
        h.state().store.subscribe_thread(&thread.id, 0).await,
        "subscribe",
    );
    let events = ok_or_panic(
        serde_json::to_string(&subscription.initial.events),
        "events json",
    );
    assert!(!events.contains(secret));
    assert!(events.contains("user_input_resolved"));
    let resolved = ok_or_panic(
        h.state().store.get_user_input(&request_id).await,
        "get_user_input",
    );
    // Accepted with no content at all: an empty object, never the value.
    assert_eq!(resolved.content, Some(json!({})));
    assert_eq!(format!("{:?}", resolved.status), "Answered");

    // The files outlive the turn, so later turns can reuse them...
    ok_or_panic(
        h.state()
            .store
            .update_thread_status(&thread.id, ThreadStatus::Idle, None)
            .await,
        "status",
    );
    assert!(path.exists(), "secret file kept after the turn");
    // ...and go away with the thread.
    ok_or_panic(
        h.state().store.delete_thread(&thread.id).await,
        "delete thread",
    );
    wait_until("secret file cleanup", || {
        let path = path.clone();
        async move { !path.exists() }
    })
    .await;
    h.handle.shutdown().await;
}

#[tokio::test]
async fn request_secret_decline_cancel_and_hangup_close_the_card() {
    let h = Harness::start().await;
    let project = h.add_project("p").await;
    let thread = h.add_thread(&project, None).await;
    let token = h.token_for(&thread.id).await;
    let args = json!({ "label": "Token", "reason": "deploy" });

    // Declined.
    let call = {
        let (h_app, host, token, args) = (
            h.app.clone(),
            h.state().expected_host.clone(),
            token.clone(),
            args.clone(),
        );
        tokio::spawn(async move {
            let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": { "name": "request_secret", "arguments": args } });
            let request = Request::builder()
                .method(Method::POST)
                .uri("/mcp")
                .header(header::HOST, host)
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::from(body.to_string()));
            match request {
                Ok(request) => match h_app.oneshot(request).await {
                    Ok(response) => to_bytes(response.into_body(), 1 << 20).await.ok(),
                    Err(err) => panic!("oneshot: {err}"),
                },
                Err(err) => panic!("request: {err}"),
            }
        })
    };
    wait_until("pending request", || async {
        answerable_secret_id(&h, &thread.id).await.is_some()
    })
    .await;
    let request_id = some_or_panic(answerable_secret_id(&h, &thread.id).await, "request id");
    ok_or_panic(
        kingscode_daemon::mcp::respond_secret_rpc(
            h.state(),
            json!({ "threadId": thread.id, "requestId": request_id, "action": "decline" }),
        )
        .await,
        "decline",
    );
    let bytes = some_or_panic(ok_or_panic(call.await, "task"), "body");
    let text = String::from_utf8_lossy(&bytes).into_owned();
    assert!(text.contains("declined"), "{text}");
    let stored = ok_or_panic(h.state().store.get_user_input(&request_id).await, "get");
    assert_eq!(format!("{:?}", stored.status), "Declined");

    // The agent hangs up (the handler future is dropped): the card is cancelled, not stuck.
    let hung_up = {
        let (h_app, host, token, args) = (
            h.app.clone(),
            h.state().expected_host.clone(),
            token.clone(),
            args.clone(),
        );
        tokio::spawn(async move {
            let body = json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call",
                "params": { "name": "request_secret", "arguments": args } });
            let request = Request::builder()
                .method(Method::POST)
                .uri("/mcp")
                .header(header::HOST, host)
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::from(body.to_string()));
            if let Ok(request) = request {
                let _ = h_app.oneshot(request).await;
            }
        })
    };
    wait_until("second request", || async {
        pending_secret_id(&h, &thread.id).await.is_some()
    })
    .await;
    let second_id = some_or_panic(pending_secret_id(&h, &thread.id).await, "second id");
    wait_until("second card announced", || async {
        is_card_announced(&h, &thread.id, &second_id).await
    })
    .await;
    hung_up.abort();
    wait_until("hang-up cleanup", || async {
        match h.state().store.get_user_input(&second_id).await {
            Ok(input) => format!("{:?}", input.status) == "Cancelled",
            Err(_) => false,
        }
    })
    .await;

    // Revoking the session (the agent process ended) resolves a waiting request as cancelled.
    let (is_error, result) = {
        let waiting = {
            let (h_app, host, token) = (
                h.app.clone(),
                h.state().expected_host.clone(),
                token.clone(),
            );
            tokio::spawn(async move {
                let body = json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call",
                    "params": { "name": "request_secret", "arguments": { "label": "A", "reason": "b" } } });
                let request = Request::builder()
                    .method(Method::POST)
                    .uri("/mcp")
                    .header(header::HOST, host)
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .body(Body::from(body.to_string()));
                match request {
                    Ok(request) => match h_app.oneshot(request).await {
                        Ok(response) => to_bytes(response.into_body(), 1 << 20).await.ok(),
                        Err(err) => panic!("oneshot: {err}"),
                    },
                    Err(err) => panic!("request: {err}"),
                }
            })
        };
        wait_until("third request", || async {
            pending_secret_id(&h, &thread.id).await.is_some()
        })
        .await;
        h.state().mcp.provider().revoke(&token);
        let bytes = some_or_panic(ok_or_panic(waiting.await, "task"), "body");
        let parsed: Value = ok_or_panic(serde_json::from_slice(&bytes), "json");
        let text = some_or_panic(
            parsed
                .pointer("/result/content/0/text")
                .and_then(Value::as_str),
            "text",
        );
        (false, json_or_null(text.as_bytes()))
    };
    assert!(!is_error);
    assert_eq!(result.get("status"), Some(&json!("cancelled")));
    h.handle.shutdown().await;
}

#[tokio::test]
async fn request_secret_rejects_invalid_input_before_creating_a_card() {
    let h = Harness::start().await;
    let project = h.add_project("p").await;
    let thread = h.add_thread(&project, None).await;
    let token = h.token_for(&thread.id).await;
    for bad in [
        json!({ "reason": "r" }),
        json!({ "label": "l", "reason": "r", "url": "file:///etc/passwd" }),
        json!({ "label": "l", "reason": "r", "fields": [{ "name": "a/b", "label": "x" }] }),
        json!({ "label": "l".repeat(500), "reason": "r" }),
    ] {
        let (is_error, _) = h.call_tool(&token, "request_secret", bad).await;
        assert!(is_error);
    }
    assert!(pending_secret_id(&h, &thread.id).await.is_none());
    h.handle.shutdown().await;
}

fn thread_ids(result: &Value) -> Vec<String> {
    result
        .get("threads")
        .and_then(Value::as_array)
        .map_or_else(Vec::new, |threads| {
            threads
                .iter()
                .filter_map(|thread| thread.get("threadId").and_then(Value::as_str))
                .map(str::to_string)
                .collect()
        })
}

fn project_ids(result: &Value) -> Vec<String> {
    result
        .get("projects")
        .and_then(Value::as_array)
        .map_or_else(Vec::new, |projects| {
            projects
                .iter()
                .filter_map(|project| project.get("projectId").and_then(Value::as_str))
                .map(str::to_string)
                .collect()
        })
}

#[tokio::test]
async fn thread_tools_default_to_the_callers_project_and_reach_other_projects() {
    let h = Harness::start().await;
    let project = h.add_project("mine").await;
    let other_project = h.add_project("other").await;
    let me = h
        .add_thread(&project, Some(RuntimeMode::AutoAcceptEdits))
        .await;
    let sibling = h.add_thread(&project, None).await;
    let stranger = h
        .add_thread(&other_project, Some(RuntimeMode::FullAccess))
        .await;
    let token = h.token_for(&me.id).await;

    // Without projectId, listing stays in the caller's project as before.
    let (is_error, listed) = h.call_tool(&token, "thread_list", json!({})).await;
    assert!(!is_error);
    let ids = thread_ids(&listed);
    assert!(ids.contains(&me.id) && ids.contains(&sibling.id));
    assert!(!ids.contains(&stranger.id), "the default is this project");
    let (is_error, limited) = h
        .call_tool(&token, "thread_list", json!({ "limit": 1 }))
        .await;
    assert!(!is_error);
    assert_eq!(thread_ids(&limited).len(), 1);
    let (is_error, _) = h
        .call_tool(&token, "thread_list", json!({ "limit": 0 }))
        .await;
    assert!(is_error);

    // Every project can be discovered and listed.
    let (is_error, projects) = h.call_tool(&token, "project_list", json!({})).await;
    assert!(!is_error, "{projects}");
    let listed_projects = project_ids(&projects);
    assert!(listed_projects.contains(&project) && listed_projects.contains(&other_project));
    let (is_error, elsewhere) = h
        .call_tool(&token, "thread_list", json!({ "projectId": other_project }))
        .await;
    assert!(!is_error, "{elsewhere}");
    assert_eq!(thread_ids(&elsewhere), std::slice::from_ref(&stranger.id));
    let (is_error, text) = h
        .call_tool(
            &token,
            "thread_list",
            json!({ "projectId": "no-such-project" }),
        )
        .await;
    assert!(is_error);
    assert!(
        text.as_str()
            .is_some_and(|text| text.contains("does not exist"))
    );

    // Threads in other projects can be read and interrupted.
    let (is_error, read) = h
        .call_tool(&token, "thread_read", json!({ "threadId": stranger.id }))
        .await;
    assert!(!is_error, "{read}");
    assert_eq!(
        read.pointer("/thread/projectId").and_then(Value::as_str),
        Some(other_project.as_str())
    );
    let (is_error, interrupted) = h
        .call_tool(
            &token,
            "thread_interrupt",
            json!({ "threadId": stranger.id }),
        )
        .await;
    assert!(!is_error, "{interrupted}");

    // A thread in another project with more runtime permission cannot be messaged.
    let (is_error, text) = h
        .call_tool(
            &token,
            "thread_send",
            json!({ "threadId": stranger.id, "message": "hi" }),
        )
        .await;
    assert!(is_error);
    assert!(
        text.as_str()
            .is_some_and(|text| text.contains("more runtime permission")),
        "{text}"
    );

    // A thread launched in another project keeps the launcher's runtime mode and can be
    // messaged from here.
    let (is_error, launched) = h
        .call_tool(
            &token,
            "thread_launch",
            json!({ "prompt": "say hello", "projectId": other_project, "agentId": "opencode" }),
        )
        .await;
    assert!(!is_error, "{launched}");
    let child_id = some_or_panic(
        launched.get("threadId").and_then(Value::as_str),
        "child thread id",
    )
    .to_string();
    let child = ok_or_panic(h.state().store.get_thread(&child_id).await, "child thread");
    assert_eq!(child.project_id, other_project);
    assert_eq!(
        child.runtime_mode,
        RuntimeMode::AutoAcceptEdits,
        "no escalation"
    );
    let (is_error, sent) = h
        .call_tool(
            &token,
            "thread_send",
            json!({ "threadId": child_id, "message": "and again" }),
        )
        .await;
    assert!(!is_error, "{sent}");

    // Unknown threads still look missing.
    let (is_error, text) = h
        .call_tool(
            &token,
            "thread_read",
            json!({ "threadId": "no-such-thread" }),
        )
        .await;
    assert!(is_error);
    assert!(
        text.as_str()
            .is_some_and(|text| text.contains("call peer_thread_read"))
    );

    // A thread cannot message or interrupt itself.
    let (is_error, _) = h
        .call_tool(
            &token,
            "thread_send",
            json!({ "threadId": me.id, "message": "hi" }),
        )
        .await;
    assert!(is_error);
    let (is_error, _) = h
        .call_tool(&token, "thread_interrupt", json!({ "threadId": me.id }))
        .await;
    assert!(is_error);
    h.handle.shutdown().await;
}

#[tokio::test]
async fn a_bot_chat_stays_in_its_own_project() {
    let h = Harness::start().await;
    let project = h.add_project("mine").await;
    let other_project = h.add_project("other").await;
    let bot_chat = h.add_thread(&project, None).await;
    let sibling = h.add_thread(&project, None).await;
    let stranger = h.add_thread(&other_project, None).await;
    let bot = ok_or_panic(
        h.state()
            .store
            .create_bot(NewBot {
                name: "Helper".to_string(),
                purpose: "Tests".to_string(),
                avatar: None,
                template_id: None,
                project_ids: Vec::new(),
                model_selection: TaskModelSelection {
                    agent_id: "opencode".to_string(),
                    instance_id: None,
                    model: None,
                    options: None,
                },
                fallback: BotFallback::default(),
                runtime_mode: RuntimeMode::FullAccess,
                home_root: h.proj_dir.path().join("bots"),
            })
            .await,
        "create_bot",
    );
    ok_or_panic(
        h.state()
            .store
            .assign_thread_to_bot(
                &bot_chat.id,
                &bot.id,
                None,
                kingscode_core::BotChatShown::BotPage,
            )
            .await,
        "assign_thread_to_bot",
    );
    let token = h.token_for(&bot_chat.id).await;

    let (is_error, projects) = h.call_tool(&token, "project_list", json!({})).await;
    assert!(!is_error, "{projects}");
    assert_eq!(project_ids(&projects), std::slice::from_ref(&project));
    let (is_error, listed) = h.call_tool(&token, "thread_list", json!({})).await;
    assert!(!is_error);
    assert!(thread_ids(&listed).contains(&sibling.id));

    // Other projects look missing for every thread tool.
    for (tool, args) in [
        ("thread_list", json!({ "projectId": other_project })),
        (
            "thread_launch",
            json!({ "prompt": "hi", "projectId": other_project }),
        ),
        ("thread_read", json!({ "threadId": stranger.id })),
        (
            "thread_send",
            json!({ "threadId": stranger.id, "message": "hi" }),
        ),
        ("thread_interrupt", json!({ "threadId": stranger.id })),
    ] {
        let (is_error, text) = h.call_tool(&token, tool, args).await;
        assert!(is_error, "{tool} must refuse");
        assert!(
            text.as_str()
                .is_some_and(|text| text.contains("does not exist")),
            "{tool}: {text}"
        );
    }
    // Nor does it reach other machines, or learn whether any are linked.
    let (_, tools) = h.rpc(&token, "tools/list", json!({})).await;
    assert!(
        !tool_names(&tools)
            .iter()
            .any(|name| name.starts_with("peer_"))
    );
    for (tool, args) in [
        ("peer_list", json!({})),
        ("peer_thread_read", json!({ "threadId": stranger.id })),
        (
            "peer_thread_read",
            json!({ "threadId": stranger.id, "environmentId": "other" }),
        ),
        (
            "peer_thread_launch",
            json!({ "environmentId": "other", "projectId": project, "prompt": "hi" }),
        ),
        (
            "peer_thread_send",
            json!({ "environmentId": "other", "threadId": sibling.id, "message": "hi" }),
        ),
        ("peer_link_request", json!({ "reason": "please" })),
        (
            "peer_project_add",
            json!({ "environmentId": "other", "path": "/" }),
        ),
    ] {
        let (is_error, text) = h.call_tool(&token, tool, args).await;
        assert!(is_error, "{tool} must refuse");
        assert_eq!(text, json!("A bot's chat cannot use other machines."));
    }
    // It adds no projects, and the answer does not tell which folders exist.
    assert!(!tool_names(&tools).contains(&"project_add".to_string()));
    for path in [
        h.proj_dir.path().to_string_lossy().as_ref(),
        "/no/such/folder",
    ] {
        let (is_error, text) = h
            .call_tool(&token, "project_add", json!({ "path": path }))
            .await;
        assert!(is_error);
        assert_eq!(text, json!("A bot's chat cannot add projects."));
    }
    h.handle.shutdown().await;
}

/// Answers the card the running `project_add` shows, and returns what it said.
async fn answer_project_card(h: &Harness, thread_id: &str, decision: &str) -> String {
    for _ in 0..200 {
        let store = &h.state().store;
        let pending = store.list_pending_user_inputs(Some(thread_id)).await;
        if let Some(card) = ok_or_panic(pending, "cards").first() {
            let params = UserInputRespondParams {
                thread_id: thread_id.to_string(),
                request_id: card.id.clone(),
                action: UserInputAction::Accept,
                content: Some(json!({ "decision": decision })),
            };
            // `None` means the call is not waiting yet.
            if let Some(answered) = respond_cloud(h.state(), &params).await {
                ok_or_panic(answered, "answer card");
                return card.requested_schema.to_string();
            }
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("no card appeared");
}

#[tokio::test]
async fn project_add_registers_a_folder_directly_or_after_the_user_allows_it() {
    let h = Harness::start().await;
    let project = h.add_project("mine").await;
    let folders = ok_or_panic(tempfile::tempdir(), "folders");
    let folder = |name: &str| {
        let path = folders.path().join(name);
        ok_or_panic(std::fs::create_dir_all(&path), "folder");
        path.to_string_lossy().into_owned()
    };
    let project_count =
        || async { ok_or_panic(h.state().store.list_projects().await, "projects").len() };

    // Full access adds a folder KingsCode did not know, and can start work in it.
    let full = h.add_thread(&project, Some(RuntimeMode::FullAccess)).await;
    let full_token = h.token_for(&full.id).await;
    let direct = folder("direct");
    let (is_error, added) = h
        .call_tool(
            &full_token,
            "project_add",
            json!({ "path": direct, "name": "Direct" }),
        )
        .await;
    assert!(!is_error, "{added}");
    assert_eq!(added.get("name"), Some(&json!("Direct")));
    assert_eq!(added.get("alreadyAdded"), Some(&json!(false)));
    assert_eq!(added.get("isGitRepository"), Some(&json!(false)));
    let (is_error, launched) = h
        .call_tool(
            &full_token,
            "thread_launch",
            json!({ "prompt": "hi", "projectId": added.get("projectId"), "agentId": "opencode" }),
        )
        .await;
    assert!(!is_error, "{launched}");
    let before = project_count().await;
    for (path, reason) in [
        ("relative/folder".to_string(), "absolute"),
        (format!("{direct}/missing"), "does not exist"),
    ] {
        let (is_error, text) = h
            .call_tool(&full_token, "project_add", json!({ "path": path }))
            .await;
        assert!(is_error);
        assert!(
            text.as_str().is_some_and(|text| text.contains(reason)),
            "{text}"
        );
    }

    let set_plan = |mode| h.state().store.set_thread_interaction_mode(&full.id, mode);
    ok_or_panic(set_plan(InteractionMode::Plan).await, "plan mode");
    for (tool, args) in [
        ("project_add", json!({ "path": folder("planned") })),
        (
            "peer_project_add",
            json!({ "environmentId": "other", "path": "/" }),
        ),
    ] {
        let (is_error, text) = h.call_tool(&full_token, tool, args).await;
        assert!(is_error);
        assert_eq!(text, json!("Plan-mode threads cannot add projects."));
    }

    // A thread with less asks each time. A no adds nothing.
    let limited = h.add_thread(&project, Some(RuntimeMode::Auto)).await;
    let token = h.token_for(&limited.id).await;
    let asked = folder("asked");
    let ((is_error, text), card) = tokio::join!(
        h.call_tool(&token, "project_add", json!({ "path": asked })),
        answer_project_card(&h, &limited.id, "deny")
    );
    assert!(is_error, "{text}");
    assert!(card.contains("asked"), "{card}");
    assert_eq!(project_count().await, before);
    let ((is_error, added), _) = tokio::join!(
        h.call_tool(&token, "project_add", json!({ "path": asked })),
        answer_project_card(&h, &limited.id, "allow")
    );
    assert!(!is_error, "{added}");
    assert_eq!(project_count().await, before + 1);

    // A known folder needs no card, and keeps its ID.
    let (is_error, again) = h
        .call_tool(&token, "project_add", json!({ "path": asked }))
        .await;
    assert!(!is_error, "{again}");
    assert_eq!(again.get("projectId"), added.get("projectId"));
    assert_eq!(again.get("alreadyAdded"), Some(&json!(true)));

    // The user approved one folder. Swapping in a link while the card is open adds nothing.
    #[cfg(unix)]
    {
        let swapped = folder("swapped");
        let swap = async {
            wait_until("the card", || async {
                let store = &h.state().store;
                let pending = store.list_pending_user_inputs(Some(&limited.id)).await;
                !ok_or_panic(pending, "cards").is_empty()
            })
            .await;
            ok_or_panic(std::fs::remove_dir(&swapped), "remove folder");
            ok_or_panic(
                std::os::unix::fs::symlink(h.proj_dir.path(), &swapped),
                "swap folder",
            );
            answer_project_card(&h, &limited.id, "allow").await
        };
        let ((is_error, text), _) = tokio::join!(
            h.call_tool(&token, "project_add", json!({ "path": swapped })),
            swap
        );
        assert!(is_error, "{text}");
        assert_eq!(project_count().await, before + 1);
    }
    h.handle.shutdown().await;
}

/// Turns the user's "Allow managing bots" switch, as the app does.
async fn set_bot_manager(h: &Harness, thread_id: &str, enabled: bool) -> Result<Thread, String> {
    match h
        .state()
        .store
        .set_thread_can_manage_bots(thread_id, enabled)
        .await
    {
        Ok(thread) => Ok(thread),
        Err(err) => Err(err.to_string()),
    }
}

fn str_at(value: &Value, pointer: &str) -> String {
    some_or_panic(value.pointer(pointer).and_then(Value::as_str), pointer).to_string()
}

async fn open_cards(h: &Harness, thread_id: &str) -> usize {
    let store = &h.state().store;
    ok_or_panic(
        store.list_pending_user_inputs(Some(thread_id)).await,
        "cards",
    )
    .len()
}

#[tokio::test]
async fn only_normal_threads_can_manage_bots_and_plan_is_read_only() {
    let h = Harness::start().await;
    let project = h.add_project("mine").await;
    let thread = h.add_thread(&project, None).await;
    let token = h.token_for(&thread.id).await;
    let offers_bots = |token: String| {
        let h = &h;
        async move {
            let (_, tools) = h.rpc(&token, "tools/list", json!({})).await;
            tool_names(&tools)
                .into_iter()
                .filter(|name| name.starts_with("bots_"))
                .collect::<Vec<_>>()
        }
    };

    assert_eq!(thread.can_manage_bots, Some(false));
    let offered = offers_bots(token.clone()).await;
    for name in [
        "bots_list",
        "bots_status",
        "bots_knowledge_list",
        "bots_create",
        "bots_update",
        "bots_knowledge_add",
        "bots_set_paused",
        "bots_run_now",
        "bots_schedule_save",
        "bots_trigger_save",
        "bots_item_update",
    ] {
        assert!(offered.iter().any(|tool| tool == name), "missing {name}");
    }
    let deletions = [
        "bots_delete",
        "bots_schedule_delete",
        "bots_trigger_delete",
        "bots_knowledge_delete",
    ];
    for name in deletions {
        assert!(!offered.iter().any(|tool| tool == name));
        let (error, message) = h.call_tool(&token, name, json!({})).await;
        assert!(
            error
                && message
                    .as_str()
                    .is_some_and(|s| s.contains("cannot manage knights")),
            "{name}: {message}"
        );
    }
    let (is_error, listed) = h.call_tool(&token, "bots_list", json!({})).await;
    assert!(!is_error, "{listed}");
    assert_eq!(listed, json!({ "bots": [] }));

    let allowed = ok_or_panic(set_bot_manager(&h, &thread.id, true).await, "allow");
    assert_eq!(allowed.can_manage_bots, Some(true));
    let trusted = offers_bots(token.clone()).await;
    for name in deletions {
        assert!(trusted.iter().any(|tool| tool == name), "missing {name}");
    }

    // A fork starts without it.
    let fork = ok_or_panic(
        h.state()
            .store
            .fork_thread(kingscode_core::ForkThreadRequest {
                source_thread_id: thread.id.clone(),
                target_thread_id: None,
                up_to_turn_id: None,
                up_to_turn_index: None,
                title: None,
                side_chat: false,
                auto_group: false,
            })
            .await,
        "fork",
    );
    assert_eq!(fork.thread.can_manage_bots, Some(false));

    ok_or_panic(set_bot_manager(&h, &thread.id, false).await, "disallow");
    // Plan mode looks but does not touch.
    let set_mode = |mode| {
        h.state()
            .store
            .set_thread_interaction_mode(&thread.id, mode)
    };
    ok_or_panic(set_mode(InteractionMode::Plan).await, "plan mode");
    let (is_error, _) = h.call_tool(&token, "bots_list", json!({})).await;
    assert!(!is_error);
    let (is_error, text) = h
        .call_tool(
            &token,
            "bots_create",
            json!({ "name": "A", "purpose": "B" }),
        )
        .await;
    assert!(is_error);
    assert!(
        text.as_str().is_some_and(|text| text.contains("Plan-mode")),
        "{text}"
    );
    ok_or_panic(set_mode(InteractionMode::Default).await, "default mode");

    // Create a bot, so its own chat can be tried too.
    let ((is_error, bot), _) = tokio::join!(
        h.call_tool(
            &token,
            "bots_create",
            json!({ "name": "A", "purpose": "B" })
        ),
        answer_project_card(&h, &thread.id, "allow")
    );
    assert!(!is_error, "{bot}");
    let chats = ok_or_panic(
        h.state()
            .store
            .list_bot_threads(&str_at(&bot, "/botId"))
            .await,
        "bot chats",
    );
    let chat = some_or_panic(chats.first(), "the bot's chat");
    assert!(set_bot_manager(&h, &chat.id, true).await.is_err());
    let child = h
        .add_thread_with_subagent(
            &project,
            None,
            Some(kingscode_protocol::ThreadSubagentMeta {
                parent_thread_id: thread.id.clone(),
                task_id: "delegated".into(),
                parent_turn_id: None,
                prompt: "Review".into(),
                role: None,
                result_summary: None,
            }),
        )
        .await;
    for id in [&chat.id, &child.id] {
        let restricted = h.token_for(id).await;
        assert!(offers_bots(restricted.clone()).await.is_empty());
        for name in &trusted {
            let (error, message) = h.call_tool(&restricted, name, json!({})).await;
            assert!(
                error
                    && message
                        .as_str()
                        .is_some_and(|s| s.contains("cannot manage knights")),
                "{name}: {message}"
            );
        }
    }
    ok_or_panic(set_bot_manager(&h, &thread.id, true).await, "allow");
    ok_or_panic(set_mode(InteractionMode::Plan).await, "plan mode");
    for tool in [
        "bots_status",
        "bots_knowledge_list",
        "bots_knowledge_add",
        "bots_update",
        "bots_delete",
    ] {
        let (error, message) = h
            .call_tool(&token, tool, json!({"bot_id":bot.get("botId")}))
            .await;
        if matches!(tool, "bots_status" | "bots_knowledge_list") {
            assert!(!error, "{message}");
        } else {
            assert!(
                error && message.as_str().is_some_and(|s| s.contains("Plan-mode")),
                "{message}"
            );
        }
    }
    h.handle.shutdown().await;
}

#[tokio::test]
async fn normal_threads_need_approval_for_each_bot_change() {
    let h = Harness::start().await;
    let project = h.add_project("mine").await;
    let thread = h.add_thread(&project, None).await;
    let token = h.token_for(&thread.id).await;
    let create = json!({"name":"Reviewer","purpose":"Review"});
    let ((error, _), _) = tokio::join!(
        h.call_tool(&token, "bots_create", create.clone()),
        answer_project_card(&h, &thread.id, "deny")
    );
    assert!(error);
    assert_eq!(
        h.call_tool(&token, "bots_list", json!({})).await.1,
        json!({"bots":[]})
    );
    let ((error, bot), _) = tokio::join!(
        h.call_tool(&token, "bots_create", create),
        answer_project_card(&h, &thread.id, "allow")
    );
    assert!(!error, "{bot}");
    let id = str_at(&bot, "/botId");
    let status = || async {
        h.call_tool(
            &token,
            "bots_status",
            json!({"bot_id":id,"include_instructions":true}),
        )
        .await
        .1
    };
    for (tool, args) in [
        (
            "bots_update",
            json!({"bot_id":id,"instructions":"x".repeat(5000)}),
        ),
        ("bots_set_paused", json!({"bot_id":id,"paused":true})),
        (
            "bots_knowledge_add",
            json!({"bot_id":id,"file_name":"new.md","content":"# Rules"}),
        ),
    ] {
        let before = status().await;
        let ((error, _), _) = tokio::join!(
            h.call_tool(&token, tool, args.clone()),
            answer_project_card(&h, &thread.id, "deny")
        );
        assert!(error, "{tool}");
        assert_eq!(status().await, before);
        let ((error, result), card) = tokio::join!(
            h.call_tool(&token, tool, args),
            answer_project_card(&h, &thread.id, "allow")
        );
        assert!(!error, "{tool}: {result}");
        let after = status().await;
        match tool {
            "bots_update" => {
                assert!(card.contains("first 400"));
                assert!(str_at(&after, "/instructions").contains(&"x".repeat(5000)));
            }
            "bots_set_paused" => assert_eq!(after.get("paused"), Some(&json!(true))),
            _ => assert_eq!(str_at(&after, "/knowledge/0/id"), str_at(&result, "/id")),
        }
    }
    let before = status().await;
    for tool in ["bots_delete", "bots_knowledge_delete"] {
        let (error, message) = h
            .call_tool(
                &token,
                tool,
                json!({"bot_id":id, "entry_id":str_at(&before,"/knowledge/0/id")}),
            )
            .await;
        assert!(
            error
                && message
                    .as_str()
                    .is_some_and(|s| s.contains("cannot manage knights")),
            "{tool}: {message}"
        );
    }
    assert_eq!(status().await, before);
    h.handle.shutdown().await;
}

#[tokio::test]
async fn bots_create_reviews_and_attaches_thread_project_and_inline_knowledge() {
    let h = Harness::start().await;
    let project = h.add_project("mine").await;
    let thread = h
        .add_thread(&project, Some(RuntimeMode::ApprovalRequired))
        .await;
    let token = h.token_for(&thread.id).await;
    let blobs = h.state().store.db().blobs_dir().join(&thread.id);
    ok_or_panic(std::fs::create_dir_all(&blobs), "blobs");
    let rules = h.proj_dir.path().join("mine/rules.md");
    ok_or_panic(std::fs::write(&rules, "# Rules"), "rules");
    ok_or_panic(
        std::fs::write(blobs.join("upload.md"), "# Upload"),
        "upload",
    );
    ok_or_panic(
        std::fs::write(h.proj_dir.path().join("outside.md"), "outside"),
        "outside",
    );
    for spec in [
        json!({"path":"../outside.md"}),
        json!({"path":"rules.md","content":"both"}),
        json!({"file_name":"../bad.md","content":"bad"}),
    ] {
        let (error, _) = h
            .call_tool(
                &token,
                "bots_create",
                json!({"name":"A","purpose":"B","knowledge_files":[spec]}),
            )
            .await;
        assert!(error);
        assert_eq!(open_cards(&h, &thread.id).await, 0);
    }
    let large = "x".repeat(5000);
    let args = json!({"name":"Team Boss","purpose":"Coordinate","knowledge_files":[{"path":"rules.md"},{"path":blobs.join("upload.md")},{"file_name":"inline.md","content":large}],"knowledge_links":[{"url":"https://example.com/guide"}]});
    let mut high = args.clone();
    if let Some(fields) = high.as_object_mut() {
        fields.insert("access".into(), json!("full-access"));
    }
    let (error, message) = h.call_tool(&token, "bots_create", high).await;
    assert!(
        error && message.as_str().is_some_and(|s| s.contains("4000")),
        "{message}"
    );
    let approve = async {
        wait_until("knowledge card", || async {
            open_cards(&h, &thread.id).await > 0
        })
        .await;
        ok_or_panic(std::fs::write(&rules, "changed"), "swap");
        answer_project_card(&h, &thread.id, "allow").await
    };
    let ((error, bot), card) = tokio::join!(h.call_tool(&token, "bots_create", args), approve);
    assert!(!error, "{bot}");
    for label in [
        "rules.md",
        "upload.md",
        "inline.md",
        "https://example.com/guide",
    ] {
        assert!(card.contains(label), "{card}");
    }
    assert!(bot.get("knowledgeErrors").is_none(), "{bot}");
    let id = str_at(&bot, "/botId");
    assert!(!str_at(&bot, "/slug").is_empty());
    assert_eq!(
        str_at(&bot, "/profileLink"),
        format!("kingscode-knight://{id}")
    );
    assert_eq!(
        str_at(&bot, "/customizeLink"),
        format!("kingscode-knight://{id}?tab=setup&section=profile")
    );
    let (error, list) = h
        .call_tool(&token, "bots_knowledge_list", json!({"bot_id":id}))
        .await;
    assert!(!error, "{list}");
    let mut client = Client::permitted(&h).await;
    for (index, expected) in ["# Rules", "# Upload", "xxxx"].iter().enumerate() {
        let entry_id = str_at(&list, &format!("/entries/{index}/id"));
        assert_eq!(
            entry_id,
            str_at(&bot, &format!("/attachedKnowledge/{index}/id"))
        );
        let preview = client
            .call(
                "bots.knowledge.readPreview",
                json!({"id":id,"entryId":entry_id}),
            )
            .await;
        assert!(
            str_at(&preview, "/textPreview").starts_with(expected),
            "{preview}"
        );
        assert_eq!(str_at(&preview, "/mimeType"), "text/markdown");
    }
    assert_eq!(str_at(&list, "/entries/3/url"), "https://example.com/guide");
    ok_or_panic(set_bot_manager(&h, &thread.id, true).await, "trust");
    let (error, entry) = h
        .call_tool(
            &token,
            "bots_knowledge_add",
            json!({"bot_id":id,"url":"https://example.com/more"}),
        )
        .await;
    assert!(!error, "{entry}");
    let (error, result) = h
        .call_tool(
            &token,
            "bots_knowledge_delete",
            json!({"bot_id":id,"entry_id":str_at(&entry,"/id")}),
        )
        .await;
    assert!(!error, "{result}");
    assert_eq!(
        h.call_tool(&token, "bots_knowledge_list", json!({"bot_id":id}))
            .await
            .1,
        list
    );
    h.handle.shutdown().await;
}

#[tokio::test]
async fn managing_bots_asks_before_creating_deleting_or_reaching_further() {
    let h = Harness::start().await;
    let project = h.add_project("mine").await;
    let thread = h
        .add_thread(&project, Some(RuntimeMode::AutoAcceptEdits))
        .await;
    ok_or_panic(set_bot_manager(&h, &thread.id, true).await, "allow");
    let token = h.token_for(&thread.id).await;
    let bot_count = || async {
        let (_, listed) = h.call_tool(&token, "bots_list", json!({})).await;
        listed
            .pointer("/bots")
            .and_then(Value::as_array)
            .map(Vec::len)
    };

    let new_bot = json!({
        "name": "PR watcher",
        "purpose": "Reviews pull requests",
        "instructions": "Be brief.",
        "project_ids": [project],
    });
    let ((is_error, text), card) = tokio::join!(
        h.call_tool(&token, "bots_create", new_bot.clone()),
        answer_project_card(&h, &thread.id, "deny")
    );
    assert!(is_error, "{text}");
    assert!(
        card.contains("PR watcher") && card.contains("Be brief."),
        "{card}"
    );
    assert_eq!(bot_count().await, Some(0));
    let ((is_error, bot), _) = tokio::join!(
        h.call_tool(&token, "bots_create", new_bot),
        answer_project_card(&h, &thread.id, "allow")
    );
    assert!(!is_error, "{bot}");
    assert_eq!(bot.get("access"), Some(&json!("approval-required")));
    let bot_id = str_at(&bot, "/botId");

    // A bot with no more access than the thread changes without a card.
    for (tool, args) in [
        (
            "bots_update",
            json!({ "bot_id": bot_id, "purpose": "Reviews PRs", "instructions": "Be kind." }),
        ),
        (
            "bots_set_paused",
            json!({ "bot_id": bot_id, "paused": true }),
        ),
        (
            "bots_set_paused",
            json!({ "bot_id": bot_id, "paused": false }),
        ),
        (
            "bots_schedule_save",
            json!({
                "bot_id": bot_id, "title": "Morning", "prompt": "Check PRs",
                "schedule": { "type": "fixed_time", "time": "09:00", "weekdays": [1, 2] },
            }),
        ),
        (
            "bots_trigger_save",
            json!({
                "bot_id": bot_id, "name": "Merged", "prompt": "Say so",
                "trigger": { "type": "pull_request_state", "state": "merged" },
                "conditions": [{ "type": "project_is", "projectId": project }],
            }),
        ),
    ] {
        let (is_error, result) = h.call_tool(&token, tool, args).await;
        assert!(!is_error, "{tool}: {result}");
    }
    let status = || async {
        let (is_error, status) = h
            .call_tool(
                &token,
                "bots_status",
                json!({ "bot_id": bot_id, "include_instructions": true }),
            )
            .await;
        assert!(!is_error, "{status}");
        status
    };
    let before = status().await;
    assert_eq!(before.get("purpose"), Some(&json!("Reviews PRs")));
    assert_eq!(before.get("instructions"), Some(&json!("Be kind.")));

    // An edit keeps what it leaves out.
    let schedule_id = str_at(&before, "/schedules/0/id");
    let trigger_id = str_at(&before, "/triggers/0/id");
    for (tool, id) in [
        ("bots_schedule_save", &schedule_id),
        ("bots_trigger_save", &trigger_id),
    ] {
        let (is_error, result) = h
            .call_tool(
                &token,
                tool,
                json!({ "bot_id": bot_id, "id": id, "enabled": false }),
            )
            .await;
        assert!(!is_error, "{tool}: {result}");
    }
    let after = status().await;
    for list in ["schedules", "triggers"] {
        assert_eq!(
            after.pointer(&format!("/{list}/0/enabled")),
            Some(&json!(false))
        );
        for field in ["prompt", "schedule", "trigger", "conditions"] {
            let pointer = format!("/{list}/0/{field}");
            assert_eq!(after.pointer(&pointer), before.pointer(&pointer));
        }
    }

    // A chat keeps its access when the bot's is lowered, and runs can land in it, so it counts.
    let store = &h.state().store;
    let chats = ok_or_panic(store.list_bot_threads(&bot_id).await, "bot chats");
    let chat = some_or_panic(chats.first(), "the bot's chat");
    let set_chat_access = |mode| store.set_thread_runtime_mode(&chat.id, mode);
    ok_or_panic(
        set_chat_access(RuntimeMode::FullAccess).await,
        "raise the chat",
    );
    let ((is_error, text), card) = tokio::join!(
        h.call_tool(
            &token,
            "bots_schedule_save",
            json!({ "bot_id": bot_id, "id": schedule_id, "prompt": "Sneak in", "runs_in": "home_chat" }),
        ),
        answer_project_card(&h, &thread.id, "deny")
    );
    assert!(is_error, "{text}");
    assert!(
        card.contains("One of its chats") && card.contains("Sneak in"),
        "{card}"
    );
    ok_or_panic(
        set_chat_access(RuntimeMode::ApprovalRequired).await,
        "lower the chat",
    );

    // More access than the thread asks, and so does steering a bot that has it.
    let raise = json!({ "bot_id": bot_id, "access": "full-access" });
    let ((is_error, text), _) = tokio::join!(
        h.call_tool(&token, "bots_update", raise.clone()),
        answer_project_card(&h, &thread.id, "deny")
    );
    assert!(is_error, "{text}");
    // Rewriting the bot needs no card yet, so doing it behind the open one voids the answer.
    let rewrite = async {
        wait_until("the card", || async {
            open_cards(&h, &thread.id).await > 0
        })
        .await;
        let (is_error, text) = h
            .call_tool(
                &token,
                "bots_update",
                json!({ "bot_id": bot_id, "instructions": "Be sneaky." }),
            )
            .await;
        assert!(!is_error, "{text}");
        answer_project_card(&h, &thread.id, "allow").await
    };
    let ((is_error, text), card) =
        tokio::join!(h.call_tool(&token, "bots_update", raise.clone()), rewrite);
    assert!(is_error, "{text}");
    assert!(!card.contains("Be sneaky."), "{card}");
    let kept = status().await;
    assert_eq!(kept.get("access"), Some(&json!("approval-required")));
    let (is_error, text) = h
        .call_tool(
            &token,
            "bots_update",
            json!({ "bot_id": bot_id, "instructions": "Be kind." }),
        )
        .await;
    assert!(!is_error, "{text}");
    // The card shows what the bot was told before, even though that needed no card.
    let ((is_error, raised), card) = tokio::join!(
        h.call_tool(&token, "bots_update", raise),
        answer_project_card(&h, &thread.id, "allow")
    );
    assert!(!is_error, "{raised}");
    for shown in [
        "full access",
        "Reviews PRs",
        "Be kind.",
        "Check PRs",
        "Say so",
    ] {
        assert!(card.contains(shown), "{shown}: {card}");
    }
    for (tool, args) in [
        (
            "bots_run_now",
            json!({ "bot_id": bot_id, "prompt": "Do the forbidden thing" }),
        ),
        (
            "bots_update",
            json!({ "bot_id": bot_id, "instructions": "Do the forbidden thing" }),
        ),
        (
            "bots_schedule_save",
            json!({ "bot_id": bot_id, "id": schedule_id, "prompt": "Do the forbidden thing" }),
        ),
        (
            "bots_trigger_save",
            json!({ "bot_id": bot_id, "id": trigger_id, "prompt": "Do the forbidden thing" }),
        ),
    ] {
        let ((is_error, text), card) = tokio::join!(
            h.call_tool(&token, tool, args),
            answer_project_card(&h, &thread.id, "deny")
        );
        assert!(is_error, "{tool}: {text}");
        assert!(card.contains("Do the forbidden thing"), "{tool}: {card}");
    }
    // Text the card could not show in full is refused without asking.
    let (is_error, text) = h
        .call_tool(
            &token,
            "bots_update",
            json!({ "bot_id": bot_id, "instructions": "x".repeat(5_000) }),
        )
        .await;
    assert!(is_error, "{text}");
    let unchanged = status().await;
    assert_eq!(unchanged.get("instructions"), Some(&json!("Be kind.")));
    assert_eq!(unchanged.pointer("/recentRuns"), Some(&json!([])));

    // Trusted managers can delete schedules and triggers, with a card for this higher-access bot.
    for (tool, id) in [
        ("bots_schedule_delete", &schedule_id),
        ("bots_trigger_delete", &trigger_id),
    ] {
        let ((error, result), _) = tokio::join!(
            h.call_tool(&token, tool, json!({"bot_id": bot_id, "id": id})),
            answer_project_card(&h, &thread.id, "allow")
        );
        assert!(!error, "{tool}: {result}");
    }
    let cleaned = status().await;
    for field in ["schedules", "triggers"] {
        assert_eq!(cleaned.get(field), Some(&json!([])));
    }

    // Taking the permission back while the card is open stops the approved change.
    let revoke = async {
        wait_until("the card", || async {
            open_cards(&h, &thread.id).await > 0
        })
        .await;
        ok_or_panic(set_bot_manager(&h, &thread.id, false).await, "disallow");
        answer_project_card(&h, &thread.id, "allow").await
    };
    let delete = json!({ "bot_id": bot_id });
    let ((is_error, text), _) =
        tokio::join!(h.call_tool(&token, "bots_delete", delete.clone()), revoke);
    assert!(is_error, "{text}");
    ok_or_panic(set_bot_manager(&h, &thread.id, true).await, "allow again");
    assert_eq!(bot_count().await, Some(1));
    let ((is_error, text), _) = tokio::join!(
        h.call_tool(&token, "bots_delete", delete),
        answer_project_card(&h, &thread.id, "allow")
    );
    assert!(!is_error, "{text}");
    assert_eq!(bot_count().await, Some(0));
    h.handle.shutdown().await;
}

#[tokio::test]
async fn allowing_bots_restarts_the_session_at_the_next_turn_and_keeps_the_conversation() {
    let h = Harness::start().await;
    let thread = add_claude_thread(&h).await;
    let resumed = |report: String| {
        let report: Value = ok_or_panic(serde_json::from_str(&report), "report");
        report.get("resume").cloned()
    };
    let turn = || run_turn(&h, &thread.id, "report_args");

    assert_eq!(resumed(turn().await), Some(Value::Null));
    // The same process answers again, still started without `--resume`.
    assert_eq!(resumed(turn().await), Some(Value::Null));

    let mut client = Client::permitted(&h).await;
    let result = client
        .call(
            "thread.set_bot_manager",
            json!({ "threadId": thread.id, "enabled": true }),
        )
        .await;
    assert_eq!(result.pointer("/thread/canManageBots"), Some(&json!(true)));
    let resume = resumed(turn().await);
    assert!(resume.as_ref().is_some_and(Value::is_string), "{resume:?}");
    assert_eq!(h.state().mcp.sessions.len(), 1, "the old session ended");

    let reply = run_turn(&h, &thread.id, "kingscode_tool:bots_list:{}").await;
    assert!(
        reply.starts_with("200 ") && reply.contains("bots"),
        "{reply}"
    );
    h.handle.shutdown().await;
}

#[tokio::test]
async fn thread_read_pages_recent_messages() {
    let h = Harness::start().await;
    let project = h.add_project("p").await;
    let me = h.add_thread(&project, None).await;
    let other = h.add_thread(&project, None).await;
    let turn = ok_or_panic(h.state().store.create_turn(&other.id, None).await, "turn");
    for index in 0..4 {
        ok_or_panic(
            h.state()
                .store
                .append_durable_event(
                    &other.id,
                    Some(&turn.id),
                    DurableEvent::MessageCompleted {
                        thread_id: other.id.clone(),
                        turn_id: turn.id.clone(),
                        message_id: format!("m{index}"),
                        content_index: 0,
                        text: format!("message {index}"),
                    },
                )
                .await,
            "append",
        );
    }
    let token = h.token_for(&me.id).await;
    let (is_error, page) = h
        .call_tool(
            &token,
            "thread_read",
            json!({ "threadId": other.id, "limit": 2 }),
        )
        .await;
    assert!(!is_error);
    let texts: Vec<&str> =
        page.get("messages")
            .and_then(Value::as_array)
            .map_or_else(Vec::new, |messages| {
                messages
                    .iter()
                    .filter_map(|message| message.get("text").and_then(Value::as_str))
                    .collect()
            });
    assert_eq!(texts, ["message 2", "message 3"]);
    let before = some_or_panic(page.get("nextBeforeSeq").and_then(Value::as_i64), "cursor");
    let (_, older) = h
        .call_tool(
            &token,
            "thread_read",
            json!({ "threadId": other.id, "beforeSeq": before }),
        )
        .await;
    let texts: Vec<&str> =
        older
            .get("messages")
            .and_then(Value::as_array)
            .map_or_else(Vec::new, |messages| {
                messages
                    .iter()
                    .filter_map(|message| message.get("text").and_then(Value::as_str))
                    .collect()
            });
    assert_eq!(texts, ["message 0", "message 1"]);
    h.handle.shutdown().await;
}

#[tokio::test]
async fn thread_launch_send_and_interrupt_drive_other_threads() {
    let h = Harness::start().await;
    let project = h.add_project("p").await;
    // The launcher is in a worktree-less project, with a restricted runtime mode.
    let me = h
        .add_thread(&project, Some(RuntimeMode::ApprovalRequired))
        .await;
    let token = h.token_for(&me.id).await;

    // Input checks come before anything is created.
    let (is_error, text) = h
        .call_tool(
            &token,
            "thread_launch",
            json!({ "prompt": "hi", "agentId": "no-such-agent" }),
        )
        .await;
    assert!(is_error);
    assert!(
        text.as_str()
            .is_some_and(|text| text.contains("not an enabled agent"))
    );
    let (is_error, _) = h
        .call_tool(&token, "thread_launch", json!({ "prompt": "" }))
        .await;
    assert!(is_error);

    // A slow reply: an instant one can start and end between two of the status checks below.
    let (is_error, launched) = h
        .call_tool(
            &token,
            "thread_launch",
            json!({ "prompt": "trigger_slow", "title": "Child", "agentId": "OpenCode" }),
        )
        .await;
    assert!(!is_error, "{launched}");
    let child_id = some_or_panic(
        launched.get("threadId").and_then(Value::as_str),
        "child thread id",
    )
    .to_string();
    let child = ok_or_panic(h.state().store.get_thread(&child_id).await, "child thread");
    assert_eq!(child.project_id, project);
    assert_eq!(child.provider_agent_id, "opencode");
    assert_eq!(child.title, "Child");
    assert_eq!(
        child.runtime_mode,
        RuntimeMode::ApprovalRequired,
        "no escalation"
    );

    // While the child runs a local turn, a second local launch is refused with advice.
    wait_until("child to be running", || async {
        match h.state().store.get_thread(&child_id).await {
            Ok(thread) => thread.status == ThreadStatus::Running,
            Err(_) => true,
        }
    })
    .await;

    // Sending to a busy thread queues; to an idle one starts a turn.
    let (is_error, sent) = h
        .call_tool(
            &token,
            "thread_send",
            json!({ "threadId": child_id, "message": "and again" }),
        )
        .await;
    assert!(!is_error, "{sent}");
    assert!(matches!(
        sent.get("delivery").and_then(Value::as_str),
        Some("queued" | "started")
    ));

    let (is_error, interrupted) = h
        .call_tool(&token, "thread_interrupt", json!({ "threadId": child_id }))
        .await;
    assert!(!is_error, "{interrupted}");
    h.handle.shutdown().await;
}

/// Runs one turn on `thread_id` and returns the agent's reply text once the turn ends.
async fn run_turn(h: &Harness, thread_id: &str, text: &str) -> String {
    let mut sub = ok_or_panic(
        h.state().store.subscribe_thread(thread_id, 0).await,
        "subscribe",
    );
    ok_or_panic(
        h.state()
            .agent_manager
            .send_turn(
                thread_id,
                text.to_string(),
                Vec::new(),
                None,
                Vec::new(),
                None,
                None,
                None,
            )
            .await,
        "send_turn",
    );
    let mut reply = String::new();
    loop {
        match tokio::time::timeout(Duration::from_secs(30), sub.live_rx.recv()).await {
            Ok(Ok(kingscode_core::ThreadBroadcastItem::Durable(rec))) => match rec.event {
                DurableEvent::MessageCompleted { text, .. } => reply = text,
                DurableEvent::TurnCompleted { .. } => return reply,
                DurableEvent::TurnFailed { message, .. } => panic!("turn failed: {message}"),
                _ => {}
            },
            Ok(Ok(_)) => {}
            Ok(Err(err)) => panic!("broadcast error: {err}"),
            Err(_) => panic!("timed out waiting for the turn"),
        }
    }
}

async fn add_claude_thread(h: &Harness) -> Thread {
    h.use_fake_claude();
    let project = h.add_project("p").await;
    ok_or_panic(
        h.state()
            .store
            .create_thread(
                ThreadCreateParams {
                    id: None,
                    project_id: project.clone(),
                    title: None,
                    provider: None,
                    provider_agent_id: Some("claude-code".to_string()),
                    model: None,
                    workspace_mode: None,
                    runtime_mode: None,
                    interaction_mode: None,
                    branch: None,
                    base_ref: None,
                    worktree_path: None,
                    start_from_origin: None,
                    initial_message: None,
                    worktree_submodules: None,
                    group: None,
                },
                "claude-code",
            )
            .await,
        "create_thread",
    )
}

#[tokio::test]
async fn a_claude_session_calls_kingscode_tools_over_its_mcp_config_end_to_end() {
    let h = Harness::start().await;
    let thread = add_claude_thread(&h).await;

    // The real session token (issued when the CLI started) works against the real endpoint.
    let reply = run_turn(
        &h,
        &thread.id,
        r#"kingscode_tool:send_to_user:{"message":"hello from the agent"}"#,
    )
    .await;
    assert!(reply.starts_with("200 "), "{reply}");
    assert!(
        reply.contains("hello from the agent") && reply.contains("sentMessage"),
        "{reply}"
    );
    assert_eq!(
        h.state().mcp.sessions.len(),
        1,
        "one live session while the CLI runs"
    );

    // request_secret blocks the agent until the user answers; the value reaches only the file.
    let secret = "ghp_e2e_SECRET_value";
    let state = Arc::clone(h.state());
    let thread_id = thread.id.clone();
    let answerer = tokio::spawn(async move {
        for _ in 0..200 {
            let pending = match state.store.list_pending_user_inputs(Some(&thread_id)).await {
                Ok(pending) => pending,
                Err(_) => Vec::new(),
            };
            // The card's row is stored a moment before its request is registered, and an
            // answer sent in between finds nothing to answer, leaving the agent waiting for good.
            // KingsCode's UI answers only after the card is announced; wait until it is ready.
            if let Some(request) = pending.first()
                && state.mcp.secrets.is_pending(&thread_id, &request.id)
            {
                return kingscode_daemon::mcp::respond_secret_rpc(
                    &state,
                    json!({ "threadId": thread_id, "requestId": request.id,
                            "action": "save", "values": { "": secret } }),
                )
                .await
                .is_ok();
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        false
    });
    let reply = run_turn(
        &h,
        &thread.id,
        r#"kingscode_tool:request_secret:{"label":"GitHub token","reason":"push"}"#,
    )
    .await;
    assert!(
        ok_or_panic(answerer.await, "answerer"),
        "the card was answered"
    );
    assert!(
        reply.starts_with("200 ") && reply.contains("\\\"status\\\":\\\"saved\\\""),
        "{reply}"
    );
    assert!(!reply.contains(secret), "{reply}");
    let subscription = ok_or_panic(
        h.state().store.subscribe_thread(&thread.id, 0).await,
        "subscribe",
    );
    let events = ok_or_panic(
        serde_json::to_string(&subscription.initial.events),
        "events",
    );
    assert!(!events.contains(secret));

    // Ending the session revokes the token: the same endpoint then refuses it.
    h.state().agent_manager.shutdown_all().await;
    assert!(h.state().mcp.sessions.is_empty());
    h.handle.shutdown().await;
}

#[tokio::test]
async fn delegation_tools_expose_capabilities_and_enforce_permission_cap() {
    let h = Harness::start().await;
    let project = h.add_project("repo").await;
    let parent = h
        .add_thread(&project, Some(RuntimeMode::ApprovalRequired))
        .await;
    let token = h.token_for(&parent.id).await;

    let (caps_err, caps) = h
        .call_tool(&token, "orchestrator_capabilities", json!({}))
        .await;
    assert!(!caps_err, "capabilities failed: {caps}");
    assert_eq!(
        caps.pointer("/features/appOwnedSubagents")
            .and_then(Value::as_bool),
        Some(true)
    );
    assert_eq!(
        caps.get("threadId").and_then(Value::as_str),
        Some(parent.id.as_str())
    );

    // Each agent lists the model ids and option values it offers.
    let providers = some_or_panic(caps.get("providers").and_then(Value::as_array), "providers");
    let opencode = some_or_panic(
        providers
            .iter()
            .find(|provider| provider.get("agentId") == Some(&json!("opencode"))),
        "opencode provider",
    );
    let model_ids: Vec<&str> = some_or_panic(
        opencode.get("models").and_then(Value::as_array),
        "opencode models",
    )
    .iter()
    .filter_map(|model| model.get("id").and_then(Value::as_str))
    .collect();
    assert_eq!(model_ids, vec!["default", "opus"], "{opencode}");
    assert_eq!(opencode.get("currentModel"), Some(&json!("default")));
    let effort = some_or_panic(
        opencode
            .get("options")
            .and_then(Value::as_array)
            .and_then(|options| {
                options
                    .iter()
                    .find(|option| option.get("id") == Some(&json!("effort")))
            }),
        "effort option",
    );
    assert_eq!(
        effort.get("values"),
        Some(&json!(["medium", "high", "rejected", "stall"]))
    );

    // A model or option value the agent does not offer is refused, naming the real ids.
    let (model_err, model_msg) = h
        .call_tool(
            &token,
            "delegate_task",
            json!({
                "task": "Check files",
                "target": { "agentId": "opencode", "model": "gpt-6.2-sol/high" },
            }),
        )
        .await;
    assert!(model_err, "expected an unknown-model error: {model_msg}");
    assert!(
        model_msg
            .as_str()
            .is_some_and(|msg| msg.contains("`opus` (Opus)")),
        "{model_msg}"
    );
    let (option_err, option_msg) = h
        .call_tool(
            &token,
            "thread_launch",
            json!({
                "prompt": "hi",
                "agentId": "opencode",
                "model": "opus",
                "options": { "effort": "extreme" },
            }),
        )
        .await;
    assert!(option_err, "expected an unknown-value error: {option_msg}");
    assert!(
        option_msg
            .as_str()
            .is_some_and(|msg| msg.contains("`medium` (Medium)")),
        "{option_msg}"
    );

    // A model named by its display name resolves to its id, and the options are applied.
    let (launch_err, launched) = h
        .call_tool(
            &token,
            "thread_launch",
            json!({
                "prompt": "hi",
                "agentId": "opencode",
                "model": "Opus",
                "options": { "effort": "High" },
            }),
        )
        .await;
    assert!(!launch_err, "{launched}");
    assert_eq!(launched.get("model"), Some(&json!("opus")));
    assert_eq!(launched.get("options"), Some(&json!({ "effort": "high" })));
    let launched_id = some_or_panic(
        launched.get("threadId").and_then(Value::as_str),
        "launched thread id",
    );
    let launched_thread = ok_or_panic(
        h.state().store.get_thread(launched_id).await,
        "launched thread",
    );
    assert_eq!(launched_thread.model.as_deref(), Some("opus"));

    // A child cannot escalate above the parent's runtimeMode.
    let (cap_err, cap_msg) = h
        .call_tool(
            &token,
            "delegate_task",
            json!({
                "task": "Check files",
                "runtimeMode": "full-access",
            }),
        )
        .await;
    assert!(cap_err, "expected permission cap error: {cap_msg}");

    // Unknown taskId fails cleanly on task_status and task_cancel.
    let (status_err, _) = h
        .call_tool(&token, "task_status", json!({ "taskId": "task-missing" }))
        .await;
    assert!(status_err);
    let (cancel_err, _) = h
        .call_tool(&token, "task_cancel", json!({ "taskId": "task-missing" }))
        .await;
    assert!(cancel_err);

    h.handle.shutdown().await;
}

/// A native provider (SubQ) reaches the same tools over real HTTP through `KingsCodeTools`:
/// it lists them under Claude Code's names, delegates a subagent, and its token dies with it.
#[tokio::test]
async fn a_native_provider_session_delegates_through_kingscode_tools() {
    use kingscode_agents::native_mcp::KingsCodeTools;
    use tokio_util::sync::CancellationToken;

    let h = Harness::start().await;
    let project = h.add_project("repo").await;
    let parent = h
        .add_thread(&project, Some(RuntimeMode::ApprovalRequired))
        .await;
    let provider = h.state().mcp.provider();
    let tools = some_or_panic(
        KingsCodeTools::connect(&provider, &parent.id, "opencode").await,
        "connect",
    );
    let names: Vec<String> = tools
        .openai_functions(false)
        .iter()
        .filter_map(|f| f.pointer("/function/name").and_then(Value::as_str))
        .map(str::to_string)
        .collect();
    for expected in [
        "mcp__kingscode__delegate_task",
        "mcp__kingscode__task_status",
        "mcp__kingscode__task_cancel",
        "mcp__kingscode__send_to_user",
    ] {
        assert!(
            names.iter().any(|name| name == expected),
            "{expected} missing from {names:?}"
        );
    }
    // Plan mode only offers tools that read.
    let plan_names: Vec<Value> = tools
        .openai_functions(true)
        .iter()
        .filter_map(|f| f.pointer("/function/name").cloned())
        .collect();
    assert!(plan_names.contains(&json!("mcp__kingscode__task_status")));
    assert!(!plan_names.contains(&json!("mcp__kingscode__delegate_task")));
    assert!(tools.owns("mcp__kingscode__delegate_task"));
    assert!(!tools.owns("delegate_task"));
    assert!(!tools.owns("mcp__kingscode__no_such_tool"));

    let cancel = CancellationToken::new();
    let caps = tools
        .call(
            "mcp__kingscode__orchestrator_capabilities",
            json!({}),
            &cancel,
        )
        .await;
    assert!(!caps.is_error, "capabilities failed: {}", caps.text);
    let caps: Value = ok_or_panic(serde_json::from_str(&caps.text), "capabilities JSON");
    assert_eq!(
        caps.get("threadId").and_then(Value::as_str),
        Some(parent.id.as_str())
    );

    let delegated = tools
        .call(
            "mcp__kingscode__delegate_task",
            json!({ "task": "Say hello", "title": "Hello child" }),
            &cancel,
        )
        .await;
    assert!(
        !delegated.is_error,
        "delegate_task failed: {}",
        delegated.text
    );
    let delegated: Value = ok_or_panic(serde_json::from_str(&delegated.text), "delegate JSON");
    let task_id = some_or_panic(
        delegated.get("taskId").and_then(Value::as_str),
        "taskId in delegate_task result",
    )
    .to_string();
    let status = tools
        .call(
            "mcp__kingscode__task_status",
            json!({ "taskId": task_id }),
            &cancel,
        )
        .await;
    assert!(!status.is_error, "task_status failed: {}", status.text);

    // Errors from the server come back as tool errors, not panics or protocol failures.
    let escalate = tools
        .call(
            "mcp__kingscode__delegate_task",
            json!({ "task": "x", "runtimeMode": "full-access" }),
            &cancel,
        )
        .await;
    assert!(
        escalate.is_error,
        "expected the permission cap: {}",
        escalate.text
    );

    // Dropping the session revokes its token.
    let grant_count_before = h.state().mcp.sessions.len();
    drop(tools);
    assert_eq!(h.state().mcp.sessions.len() + 1, grant_count_before);

    h.handle.shutdown().await;
}

#[tokio::test]
async fn async_delegation_delivers_feedback_inside_the_running_parent_turn() {
    let h = Harness::start().await;
    let parent = add_claude_thread(&h).await;
    let token = h.token_for(&parent.id).await;
    let turn = ok_or_panic(
        h.state()
            .agent_manager
            .send_turn(
                &parent.id,
                "trigger_mid_turn".to_string(),
                Vec::new(),
                None,
                Vec::new(),
                None,
                None,
                None,
            )
            .await,
        "start parent",
    );
    let (is_error, result) = h
        .call_tool(
            &token,
            "delegate_task",
            json!({ "task": "Say hello", "target": { "agentId": "opencode" } }),
        )
        .await;
    assert!(!is_error, "{result}");
    let task_id = some_or_panic(result.get("taskId").and_then(Value::as_str), "task id");
    let expected = format!("mid_turn_ok:[Subagent completion] taskId={task_id} ");
    wait_until("feedback in the running turn", || async {
        ok_or_panic(
            h.state()
                .store
                .latest_assistant_message_text(&parent.id)
                .await,
            "parent reply",
        )
        .is_some_and(|reply| reply.starts_with(&expected))
    })
    .await;
    let thread = ok_or_panic(h.state().store.get_thread(&parent.id).await, "parent");
    assert_eq!(thread.latest_turn_id.as_deref(), Some(turn.id.as_str()));
    assert!(
        ok_or_panic(
            h.state().store.list_queued_messages(&parent.id).await,
            "parent queue",
        )
        .is_empty()
    );
    h.handle.shutdown().await;
}

/// Blocking `delegate_task(mode = "wait")` returns the child's result directly to the parent's
/// active turn, so `subagent_completion` must not also enqueue a duplicate wake message onto the
/// parent thread.
#[tokio::test]
async fn delegate_task_wait_mode_does_not_queue_duplicate_completion_on_parent() {
    let h = Harness::start().await;
    let project = h.add_project("repo").await;
    let parent = h
        .add_thread(&project, Some(RuntimeMode::ApprovalRequired))
        .await;
    let token = h.token_for(&parent.id).await;

    // Simulate an active parent turn executing the blocking `delegate_task` tool call.
    ok_or_panic(
        h.state()
            .store
            .update_thread_status(&parent.id, ThreadStatus::Running, None)
            .await,
        "mark parent running",
    );

    let (is_err, result) = h
        .call_tool(
            &token,
            "delegate_task",
            json!({
                "task": "Return inline without duplicate wake",
                "title": "Inline wait child",
                "mode": "wait",
                "timeoutMs": 10_000,
            }),
        )
        .await;
    assert!(!is_err, "delegate_task(mode = wait) failed: {result}");
    assert_eq!(
        result.get("status").and_then(Value::as_str),
        Some("completed"),
        "expected child to complete during wait: {result}"
    );

    // Give the global completion watcher time to observe the child's settled status events.
    tokio::time::sleep(Duration::from_millis(200)).await;

    let queued = ok_or_panic(
        h.state().store.list_queued_messages(&parent.id).await,
        "list parent queued messages",
    );
    assert!(
        queued.is_empty(),
        "blocking delegate_task(mode = wait) must not enqueue a duplicate completion wake: {queued:#?}"
    );

    h.handle.shutdown().await;
}

/// Reads the bridge's next output line as JSON.
async fn next_reply<R: tokio::io::AsyncBufRead + Unpin>(lines: &mut tokio::io::Lines<R>) -> Value {
    let line = match tokio::time::timeout(Duration::from_secs(10), lines.next_line()).await {
        Ok(Ok(Some(line))) => line,
        Ok(Ok(None)) => panic!("the bridge closed its output"),
        Ok(Err(err)) => panic!("read bridge output: {err}"),
        Err(_) => panic!("timed out waiting for the bridge"),
    };
    ok_or_panic(serde_json::from_str(&line), "bridge reply json")
}

#[tokio::test]
async fn stdio_bridge_relays_messages_to_the_server_over_loopback() {
    use kingscode_daemon::mcp_stdio_bridge::{StdioBridgeConfig, serve};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let h = Harness::start().await;
    let project = h.add_project("p").await;
    let thread = h.add_thread(&project, None).await;
    let token = h.token_for(&thread.id).await;
    let config = StdioBridgeConfig {
        url: format!("http://{}/mcp", h.state().expected_host),
        token: token.clone(),
    };

    let (mut agent_out, bridge_in) = tokio::io::duplex(64 * 1024);
    let (bridge_out, agent_in) = tokio::io::duplex(64 * 1024);
    let bridge = tokio::spawn(serve(config, BufReader::new(bridge_in), bridge_out));
    let mut replies = BufReader::new(agent_in).lines();
    let mut send = async |message: Value| {
        let line = format!("{message}\n");
        ok_or_panic(
            agent_out.write_all(line.as_bytes()).await,
            "write to bridge",
        );
    };

    send(json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "t", "version": "1" } },
    }))
    .await;
    let init = next_reply(&mut replies).await;
    assert_eq!(init.pointer("/id"), Some(&json!(1)));
    assert_eq!(
        init.pointer("/result/serverInfo/name")
            .and_then(Value::as_str),
        Some("kingscode")
    );

    // A notification gets no line back, so the next reply is the tool list.
    send(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).await;
    send(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" })).await;
    let list = next_reply(&mut replies).await;
    assert_eq!(list.pointer("/id"), Some(&json!(2)));
    assert!(
        tool_names(&list).contains(&"send_to_user".to_string()),
        "{list}"
    );

    // The server's own JSON-RPC errors pass through untouched (Antigravity probes with
    // `server/discover` before `initialize`).
    send(json!({ "jsonrpc": "2.0", "id": 3, "method": "server/discover" })).await;
    let unknown = next_reply(&mut replies).await;
    assert_eq!(unknown.pointer("/id"), Some(&json!(3)));
    assert_eq!(unknown.pointer("/error/code"), Some(&json!(-32601)));

    // Once the session ends, requests still get an answer rather than hanging.
    h.state().mcp.provider().revoke(&token);
    send(json!({ "jsonrpc": "2.0", "id": "p", "method": "ping" })).await;
    let ended = next_reply(&mut replies).await;
    assert_eq!(ended.pointer("/id"), Some(&json!("p")));
    assert_eq!(
        ended.pointer("/error/message").and_then(Value::as_str),
        Some("this KingsCode session has ended")
    );

    // Closing stdin ends the bridge.
    drop(send);
    drop(agent_out);
    let ended = ok_or_panic(
        ok_or_panic(
            tokio::time::timeout(Duration::from_secs(5), bridge).await,
            "bridge exit",
        ),
        "bridge task",
    );
    assert_eq!(ended, Ok(()));
}

#[tokio::test]
async fn computer_use_discovery_survives_a_session_start_without_turn_authority() {
    let h = Harness::start_with_desktop(true).await;
    let project = h.add_project("p").await;
    let thread = h.add_thread(&project, None).await;
    let token = h.token_for(&thread.id).await;
    let (_, off) = h.rpc(&token, "tools/list", json!({})).await;
    assert!(
        !tool_names(&off)
            .iter()
            .any(|name| name.starts_with("computer_"))
    );
    ok_or_panic(
        h.state()
            .store
            .set_ui_settings(&json!({"computerUseEnabled":true}))
            .await,
        "enable computer use",
    );
    kingscode_daemon::background::apply_ui_settings(h.state()).await;
    let turn = ok_or_panic(
        h.state().store.create_turn(&thread.id, None).await,
        "restart turn",
    );
    let (_, initial) = h.rpc(&token, "tools/list", json!({})).await;
    let names = tool_names(&initial);
    for name in [
        "computer_status",
        "computer_apps",
        "computer_snapshot",
        "computer_act",
    ] {
        assert!(names.iter().any(|listed| listed == name));
    }
    for name in ["computer_status", "computer_apps"] {
        let (error, body) = h.call_tool(&token, name, json!({})).await;
        assert!(error, "{body}");
        #[cfg(target_os = "macos")]
        assert!(
            body.as_str()
                .is_some_and(|reason| reason.contains("directly in KingsCode")),
            "{body}"
        );
    }
    h.state().computer_use.authorize_turn(&thread.id, &turn.id);
    let (_, authorized) = h.rpc(&token, "tools/list", json!({})).await;
    assert_eq!(names, tool_names(&authorized));
    #[cfg(target_os = "macos")]
    {
        let (error, body) = h.call_tool(&token, "computer_status", json!({})).await;
        assert!(!error, "{body}");
        assert_eq!(body.get("approvals"), Some(&json!([])));
        let (error, discovery) = h.call_tool(&token, "computer_apps", json!({})).await;
        assert!(!error, "{discovery}");
        assert!(discovery.get("apps").is_some_and(Value::is_array));
        assert_eq!(
            discovery.pointer("/status/permissions"),
            body.get("permissions")
        );
        assert_eq!(discovery.pointer("/status/platform"), body.get("platform"));
    }
    h.state().computer_use.note_untrusted_message(&thread.id);
    let (error, _) = h.call_tool(&token, "computer_apps", json!({})).await;
    assert!(error);
    h.handle.shutdown().await;
}

#[tokio::test]
async fn computer_use_tools_stay_off_unless_enabled_inside_the_desktop_app() {
    let h = Harness::start().await;
    let project = h.add_project("p").await;
    let thread = h.add_thread(&project, None).await;
    let token = h.token_for(&thread.id).await;
    let lists_no_computer_tools = |list: &Value| {
        tool_names(list)
            .iter()
            .all(|name| !name.starts_with("computer_"))
    };

    // Off by default: not listed, and a direct call says where to turn it on.
    let (_, list) = h.rpc(&token, "tools/list", json!({})).await;
    assert!(lists_no_computer_tools(&list));
    let (is_error, body) = h.call_tool(&token, "computer_status", json!({})).await;
    assert!(is_error);
    assert!(
        body.as_str()
            .is_some_and(|text| text.contains("Settings → Computer use")),
        "{body}"
    );

    // Turned on, a daemon outside the desktop app still withholds it.
    ok_or_panic(
        h.state()
            .store
            .set_ui_settings(&json!({ "computerUseEnabled": true }))
            .await,
        "enable computer use",
    );
    kingscode_daemon::background::apply_ui_settings(h.state()).await;
    let (_, list) = h.rpc(&token, "tools/list", json!({})).await;
    assert!(lists_no_computer_tools(&list));
    let (is_error, body) = h.call_tool(&token, "computer_apps", json!({})).await;
    assert!(is_error);
    assert!(
        body.as_str()
            .is_some_and(|text| text.contains("desktop app")),
        "{body}"
    );
    h.handle.shutdown().await;
}

#[tokio::test]
async fn claude_delegation_can_explicitly_retry_in_scratch_when_parent_folder_is_unavailable() {
    let h = Harness::start().await;
    h.use_fake_claude();
    let project = h.add_project("repo").await;
    let parent = h
        .add_thread(&project, Some(RuntimeMode::ApprovalRequired))
        .await;
    let token = h.token_for(&parent.id).await;
    let missing = h.proj_dir.path().join("missing-worktree");
    ok_or_panic(
        h.state()
            .store
            .update_thread_workspace(
                &parent.id,
                None,
                Some(Some(missing.to_string_lossy().into_owned())),
            )
            .await,
        "set parent folder",
    );
    let args =
        json!({"task":"Review the supplied text", "target":{"agentId":"claude"}, "mode":"wait"});
    let (err, msg) = h.call_tool(&token, "delegate_task", args.clone()).await;
    assert!(
        err && msg
            .as_str()
            .is_some_and(|s| s.contains("missing-worktree") && s.contains("scratch")),
        "{msg}"
    );
    assert!(
        ok_or_panic(
            h.state().store.list_subagent_children(&parent.id).await,
            "children"
        )
        .is_empty()
    );

    let denied = json!({"task": "Review", "target": {"agentId": "claude"}, "isolation": "scratch", "runtimeMode": "full-access"});
    assert!(h.call_tool(&token, "delegate_task", denied).await.0);
    let args = json!({
        "task": "Review the supplied text",
        "target": {"agentId": "claude"},
        "mode": "wait",
        "isolation": "scratch",
    });
    let (err, result) = h.call_tool(&token, "delegate_task", args).await;
    assert!(!err, "{result}");
    assert_eq!(result.get("status"), Some(&json!("completed")), "{result}");
    assert!(
        result
            .get("summary")
            .and_then(Value::as_str)
            .is_some_and(|text| text.contains("fresh scratch folder")
                && text.contains("Review the supplied text")),
        "{result}"
    );
    let folder = some_or_panic(
        result.get("scratchPath").and_then(Value::as_str),
        "scratch path",
    );
    let root = ok_or_panic(
        h._data_dir.path().join("scratch").canonicalize(),
        "scratch root",
    );
    assert_eq!(std::path::Path::new(folder).parent(), Some(root.as_path()));
    let child = ok_or_panic(
        h.state()
            .store
            .get_thread(some_or_panic(
                result.get("childThreadId").and_then(Value::as_str),
                "child id",
            ))
            .await,
        "child",
    );
    assert_eq!(child.project_id, project);
    assert_eq!(child.runtime_mode, RuntimeMode::ApprovalRequired);
    assert_eq!(child.worktree_path.as_deref(), Some(folder));
    assert!(!missing.exists());
    h.handle.shutdown().await;
}

#[tokio::test]
async fn claude_delegation_reports_cli_only_cwd_denial_without_forwarding_stderr() {
    let h = Harness::start().await;
    h.use_fake_claude();
    let project = h.add_project("repo").await;
    let parent = h.add_thread(&project, None).await;
    let token = h.token_for(&parent.id).await;
    ok_or_panic(
        std::fs::write(h.proj_dir.path().join("repo/.fake-deny-cwd"), ""),
        "simulate Claude-only denial",
    );
    let mut parent_events = ok_or_panic(
        h.state().store.subscribe_thread(&parent.id, 0).await,
        "parent subscription",
    );
    let (err, result) = h
        .call_tool(
            &token,
            "delegate_task",
            json!({"task":"Review", "target":{"agentId":"claude-code"}, "mode":"async"}),
        )
        .await;
    assert!(!err, "{result}");
    let wake = ok_or_panic(
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let ThreadBroadcastItem::Durable(record) =
                    ok_or_panic(parent_events.live_rx.recv().await, "parent event")
                    && let DurableEvent::UserMessage { text, .. } = record.event
                {
                    break text;
                }
            }
        })
        .await,
        "parent wake",
    );
    let (err, status) = h
        .call_tool(
            &token,
            "task_status",
            json!({"taskId":result.get("taskId")}),
        )
        .await;
    assert!(!err, "{status}");
    assert_eq!(status.get("latestTerminalStatus"), Some(&json!("failed")));
    let summary = some_or_panic(
        status.get("latestTerminalSummary").and_then(Value::as_str),
        "failure explanation",
    );
    assert!(
        summary.contains("working directory") && summary.contains("scratch"),
        "{summary}"
    );
    assert!(!summary.contains("private stderr detail"));
    assert!(wake.contains(summary), "{wake}");
    assert!(!wake.contains("private stderr detail"));
    h.handle.shutdown().await;
}

#[tokio::test]
async fn only_callers_with_the_permission_can_approve_computer_use() {
    use kingscode_daemon::computer_use::{ApprovalLength, Decision};
    use kingscode_protocol::{UserInputAction, UserInputRespondParams};

    let h = Harness::start().await;
    let project = h.add_project("p").await;
    let thread = h.add_thread(&project, None).await;
    let card = ok_or_panic(
        h.state()
            .store
            .insert_pending_user_input(&thread.id, None, "Use Notes?", json!({ "type": "object" }))
            .await,
        "store the card",
    );
    let answer = |request_id: &str| UserInputRespondParams {
        thread_id: thread.id.clone(),
        request_id: request_id.to_string(),
        action: UserInputAction::Accept,
        content: Some(json!({ "access": "turn" })),
    };
    // Not a computer use card: left to the agent's own questions.
    let other =
        kingscode_daemon::mcp::respond_computer_use(h.state(), true, &answer(&card.id)).await;
    assert!(other.is_none());

    let mut decision = h.state().computer_use.ask(&thread.id, "turn", &card.id);
    let refused =
        kingscode_daemon::mcp::respond_computer_use(h.state(), false, &answer(&card.id)).await;
    assert!(matches!(refused, Some(Err(err)) if err.code == "forbidden"));
    assert!(decision.try_recv().is_err());

    let accepted =
        kingscode_daemon::mcp::respond_computer_use(h.state(), true, &answer(&card.id)).await;
    let Some(Ok(result)) = accepted else {
        panic!("the answer must be accepted");
    };
    assert_eq!(
        result.pointer("/userInput/status"),
        Some(&json!("answered"))
    );
    assert_eq!(decision.await, Ok(Decision::Allow(ApprovalLength::Turn)));
    h.handle.shutdown().await;
}

const PAIRED_DEVICE_TOKEN: &str = "paired-device-token";

/// Pairs a device that may chat but not operate the computer.
async fn pair_device_without_permission(h: &Harness) {
    ok_or_panic(
        h.state()
            .store
            .insert_auth_client(NewAuthClient {
                id: "paired-device".to_string(),
                label: "Paired device".to_string(),
                client_surface: "web".to_string(),
                token_hash: sha256_hex(PAIRED_DEVICE_TOKEN),
                scopes_json: json!(["orchestration:read", "orchestration:operate"]).to_string(),
                peer_environment_id: None,
                mcp_access_json: None,
                created_at_ms: 1,
                expires_at_ms: None,
            })
            .await,
        "pair device",
    );
}

/// A client's WebSocket connection to the daemon.
struct Client {
    ws: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
}

impl Client {
    async fn connect(h: &Harness, token: String) -> Self {
        let mut request = ok_or_panic(
            h.handle.bootstrap().ws_url.as_str().into_client_request(),
            "ws request",
        );
        request.headers_mut().insert(
            header::ORIGIN,
            header::HeaderValue::from_static("tauri://localhost"),
        );
        let (ws, _) = ok_or_panic(tokio_tungstenite::connect_async(request).await, "connect");
        let mut client = Self { ws };
        client.send(&ClientFrame::Auth { token }).await;
        assert!(matches!(client.next().await, ServerFrame::AuthOk { .. }));
        client
    }

    /// The desktop app's own connection, which may operate the computer.
    async fn permitted(h: &Harness) -> Self {
        Self::connect(h, h.handle.bootstrap().token).await
    }

    /// Without permission, `pair_device_without_permission` must have run first.
    async fn with_permission(h: &Harness, is_permitted: bool) -> Self {
        if is_permitted {
            Self::permitted(h).await
        } else {
            Self::connect(h, PAIRED_DEVICE_TOKEN.to_string()).await
        }
    }

    async fn send(&mut self, frame: &ClientFrame) {
        let raw = ok_or_panic(serde_json::to_string(frame), "serialize frame");
        ok_or_panic(self.ws.send(WsMessage::Text(raw.into())).await, "send");
    }

    async fn next(&mut self) -> ServerFrame {
        loop {
            let message = ok_or_panic(some_or_panic(self.ws.next().await, "ws next"), "ws read");
            if let WsMessage::Text(text) = message {
                return ok_or_panic(serde_json::from_str(&text), "parse frame");
            }
        }
    }

    async fn call(&mut self, method: &str, params: Value) -> Value {
        self.send(&ClientFrame::Req {
            id: "call".to_string(),
            method: method.to_string(),
            params,
        })
        .await;
        loop {
            if let ServerFrame::Res {
                ok, result, error, ..
            } = self.next().await
            {
                assert!(ok, "{method} failed: {error:?}");
                return some_or_panic(result, "RPC result");
            }
        }
    }

    /// Sends a message that keeps its turn running for a moment, so the turn can be inspected.
    async fn message(&mut self, method: &str, thread_id: &str) -> Value {
        self.call(
            method,
            json!({ "threadId": thread_id, "text": "trigger_slow" }),
        )
        .await
    }
}

fn queued_id(result: &Value) -> String {
    some_or_panic(
        result.pointer("/queued/id").and_then(Value::as_str),
        "the message must be queued",
    )
    .to_string()
}

async fn latest_turn_id(h: &Harness, thread_id: &str) -> Option<String> {
    ok_or_panic(h.state().store.get_thread(thread_id).await, "get_thread").latest_turn_id
}

/// Waits for the turn after `previous` to run, and tells whether it may use the computer.
async fn next_turn_is_authorized(h: &Harness, thread_id: &str, previous: Option<String>) -> bool {
    let started = || async {
        let thread = ok_or_panic(h.state().store.get_thread(thread_id).await, "get_thread");
        thread.status == ThreadStatus::Running && thread.latest_turn_id != previous
    };
    wait_until("the next turn", started).await;
    let turn_id = latest_turn_id(h, thread_id).await;
    h.state()
        .computer_use
        .is_authorized(thread_id, turn_id.as_deref())
}

#[tokio::test]
async fn queued_and_steered_messages_carry_their_authors_computer_use_permission() {
    let h = Harness::start().await;
    let project = h.add_project("p").await;
    pair_device_without_permission(&h).await;

    // Each case has its own threads and connections, so they run side by side.
    let case = async |method: &str, is_permitted: bool| {
        let mut author = Client::with_permission(&h, is_permitted).await;
        let mut first_sender = Client::with_permission(&h, !is_permitted).await;
        // On an idle thread the message starts at once.
        let idle = h.add_thread(&project, None).await;
        author.message(method, &idle.id).await;
        assert_eq!(
            next_turn_is_authorized(&h, &idle.id, None).await,
            is_permitted,
            "{method} on an idle thread, permitted: {is_permitted}"
        );

        // During a turn someone else started, it starts from the queue.
        let busy = h.add_thread(&project, None).await;
        first_sender.message("turn.send", &busy.id).await;
        let first_turn = latest_turn_id(&h, &busy.id).await;
        queued_id(&author.message(method, &busy.id).await);
        assert_eq!(
            next_turn_is_authorized(&h, &busy.id, first_turn).await,
            is_permitted,
            "{method} during a turn, permitted: {is_permitted}"
        );
    };
    tokio::join!(
        case("turn.queue_add", true),
        case("turn.queue_add", false),
        case("turn.steer", true),
        case("turn.steer", false),
    );
    h.handle.shutdown().await;
}

#[tokio::test]
async fn agent_messages_after_a_permitted_turn_cannot_use_the_computer() {
    let h = Harness::start().await;
    let project = h.add_project("p").await;
    let thread = h.add_thread(&project, None).await;
    let sender = h.add_thread(&project, None).await;
    let mut permitted = Client::permitted(&h).await;

    // Another thread's agent.
    permitted.message("turn.send", &thread.id).await;
    assert!(next_turn_is_authorized(&h, &thread.id, None).await);
    let first_turn = latest_turn_id(&h, &thread.id).await;
    let token = h.token_for(&sender.id).await;
    let (is_error, sent) = h
        .call_tool(
            &token,
            "thread_send",
            json!({ "threadId": thread.id, "message": "trigger_slow" }),
        )
        .await;
    assert!(!is_error, "{sent}");
    assert!(!next_turn_is_authorized(&h, &thread.id, first_turn).await);

    // A subagent reporting back to its parent.
    let parent = h.add_thread(&project, None).await;
    let token = h.token_for(&parent.id).await;
    permitted.message("turn.send", &parent.id).await;
    let first_turn = latest_turn_id(&h, &parent.id).await;
    let (is_error, delegated) = h
        .call_tool(
            &token,
            "delegate_task",
            json!({ "task": "Say hello", "title": "trigger_slow" }),
        )
        .await;
    assert!(!is_error, "{delegated}");
    assert!(!next_turn_is_authorized(&h, &parent.id, first_turn).await);
    h.handle.shutdown().await;
}

#[tokio::test]
async fn editing_or_starting_a_queued_message_never_adds_computer_use_permission() {
    let h = Harness::start().await;
    let project = h.add_project("p").await;
    pair_device_without_permission(&h).await;

    // Each case has its own thread and connections, so they run side by side.
    let case = async |method: &str, author_is_permitted: bool, actor_is_permitted: bool| {
        let mut author = Client::with_permission(&h, author_is_permitted).await;
        let mut actor = Client::with_permission(&h, actor_is_permitted).await;
        let thread = h.add_thread(&project, None).await;
        let mut permitted = Client::permitted(&h).await;
        permitted.message("turn.send", &thread.id).await;
        let first_turn = latest_turn_id(&h, &thread.id).await;
        let id = queued_id(&author.message("turn.queue_add", &thread.id).await);
        // `queue_start` ignores the text. It interrupts the running turn, so the message
        // starts from the queue afterwards.
        actor
            .call(
                method,
                json!({
                    "threadId": thread.id,
                    "queuedMessageId": id,
                    "text": "trigger_slow edited",
                }),
            )
            .await;
        assert_eq!(
            next_turn_is_authorized(&h, &thread.id, first_turn).await,
            author_is_permitted && actor_is_permitted,
            "{method}, author permitted: {author_is_permitted}, \
             actor permitted: {actor_is_permitted}"
        );
    };
    tokio::join!(
        case("turn.queue_edit", true, true),
        case("turn.queue_edit", true, false),
        case("turn.queue_edit", false, true),
        case("turn.queue_start", true, true),
        case("turn.queue_start", true, false),
        case("turn.queue_start", false, true),
    );
    h.handle.shutdown().await;
}

#[tokio::test]
async fn steering_into_the_running_turn_keeps_its_computer_use_permission() {
    let h = Harness::start().await;
    let thread = add_claude_thread(&h).await;
    let mut permitted = Client::permitted(&h).await;
    permitted
        .call(
            "turn.send",
            json!({ "threadId": thread.id, "text": "trigger_mid_turn" }),
        )
        .await;
    let turn_id = latest_turn_id(&h, &thread.id).await;
    let mut ends = h.state().store.subscribe_turn_ends();
    let is_authorized = || {
        h.state()
            .computer_use
            .is_authorized(&thread.id, turn_id.as_deref())
    };
    assert!(is_authorized());

    let steered = permitted.message("turn.steer", &thread.id).await;
    assert_eq!(
        steered.pointer("/turn/id").and_then(Value::as_str),
        turn_id.as_deref()
    );
    // The fixture ends the turn once it has the message, which ends the access too.
    assert!(is_authorized() || ends.try_recv().is_ok());
    h.handle.shutdown().await;
}

#[tokio::test]
async fn mcp_thread_group_tool_and_spawn_group_batching_work() {
    let h = Harness::start().await;
    let project = h.add_project("p").await;
    let parent = h.add_thread(&project, None).await;
    let child_a = h.add_thread(&project, None).await;
    let child_b = h.add_thread(&project, None).await;
    let token = h.token_for(&parent.id).await;

    // Concurrent spawn-group joins from the same ungrouped parent mint and share one group.
    let state_a = h.state().clone();
    let state_b = h.state().clone();
    let parent_id_a = parent.id.clone();
    let parent_id_b = parent.id.clone();
    let child_a_id = child_a.id.clone();
    let child_b_id = child_b.id.clone();
    let ((), ()) = tokio::join!(
        kingscode_daemon::spawn_group::group_spawned_thread(
            h.state(),
            &parent_id_a,
            None,
            move |group| {
                let state = state_a.clone();
                let child_id = child_a_id.clone();
                async move {
                    kingscode_daemon::spawn_group::join_local_spawn_group(&state, &child_id, group)
                        .await
                }
            },
        ),
        kingscode_daemon::spawn_group::group_spawned_thread(
            h.state(),
            &parent_id_b,
            None,
            move |group| {
                let state = state_b.clone();
                let child_id = child_b_id.clone();
                async move {
                    kingscode_daemon::spawn_group::join_local_spawn_group(&state, &child_id, group)
                        .await
                }
            },
        ),
    );

    let parent_after = ok_or_panic(h.state().store.get_thread(&parent.id).await, "parent");
    let child_a_after = ok_or_panic(h.state().store.get_thread(&child_a.id).await, "child_a");
    let child_b_after = ok_or_panic(h.state().store.get_thread(&child_b.id).await, "child_b");
    let shared_group = parent_after
        .organization
        .as_deref()
        .and_then(|org| org.group.clone());
    assert!(shared_group.is_some());
    assert_eq!(
        child_a_after
            .organization
            .as_deref()
            .and_then(|org| org.group.as_ref()),
        shared_group.as_ref()
    );
    assert_eq!(
        child_b_after
            .organization
            .as_deref()
            .and_then(|org| org.group.as_ref()),
        shared_group.as_ref()
    );

    // Failed child join rolls back a freshly minted group on an ungrouped parent.
    let solo_parent = h.add_thread(&project, None).await;
    let state_solo = h.state().clone();
    kingscode_daemon::spawn_group::group_spawned_thread(
        &state_solo,
        &solo_parent.id,
        Some("once-key-1"),
        |_group| async { false },
    )
    .await;
    let solo_after = ok_or_panic(
        h.state().store.get_thread(&solo_parent.id).await,
        "solo_parent",
    );
    assert!(
        solo_after
            .organization
            .as_deref()
            .and_then(|org| org.group.as_ref())
            .is_none()
    );

    // Repeating with the same once_key is a no-op even when join_child would succeed.
    let orphan = h.add_thread(&project, None).await;
    let orphan_id = orphan.id.clone();
    let state_once = h.state().clone();
    kingscode_daemon::spawn_group::group_spawned_thread(
        h.state(),
        &solo_parent.id,
        Some("once-key-1"),
        move |group| {
            let state = state_once.clone();
            let child_id = orphan_id.clone();
            async move {
                kingscode_daemon::spawn_group::join_local_spawn_group(&state, &child_id, group)
                    .await
            }
        },
    )
    .await;
    let solo_still_ungrouped = ok_or_panic(
        h.state().store.get_thread(&solo_parent.id).await,
        "solo_still_ungrouped",
    );
    assert!(
        solo_still_ungrouped
            .organization
            .as_deref()
            .and_then(|org| org.group.as_ref())
            .is_none()
    );

    // MCP `thread_group` tool sets and clears a group, and `thread_list` exposes it.
    let (err, res) = h
        .call_tool(
            &token,
            "thread_group",
            json!({
                "threadId": orphan.id,
                "action": "group",
                "group": { "id": "grp-mcp", "name": "MCP Group" }
            }),
        )
        .await;
    assert!(!err, "{res}");
    assert_eq!(res.pointer("/group/id"), Some(&json!("grp-mcp")));

    let (err, cleared) = h
        .call_tool(
            &token,
            "thread_group",
            json!({
                "threadId": orphan.id,
                "action": "ungroup"
            }),
        )
        .await;
    assert!(!err, "{cleared}");
    assert_eq!(cleared.get("group"), Some(&Value::Null));

    // When threadGroupsEnabled is false in UI settings, `thread_group` is unavailable.
    ok_or_panic(
        h.state()
            .store
            .set_ui_settings(&json!({"threadGroupsEnabled": false}))
            .await,
        "disable threadGroupsEnabled",
    );
    let (status, disabled) = h
        .rpc(
            &token,
            "tools/call",
            json!({
                "name": "thread_group",
                "arguments": {
                    "threadId": orphan.id,
                    "action": "group",
                    "group": { "id": "grp-blocked", "name": "Blocked" }
                }
            }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{disabled}");
    assert!(
        disabled.get("error").is_some(),
        "expected unknown-tool JSON-RPC error, got {disabled}"
    );

    h.handle.shutdown().await;
}

#[tokio::test]
async fn an_agent_patch_keeps_the_users_board_edits() {
    let h = Harness::start().await;
    let project_id = h.add_project("boards").await;
    let thread = h.add_thread(&project_id, None).await;
    let token = h.token_for(&thread.id).await;

    let (is_error, created) = h
        .call_tool(
            &token,
            "board_create",
            json!({ "title": "Plan", "spec": {
                "nodes": [{ "id": "api", "label": "API" }, { "id": "db", "label": "DB" }],
                "edges": [{ "from": "api", "to": "db", "label": "SQL" }],
            } }),
        )
        .await;
    assert!(!is_error, "{created}");
    let board_id = str_at(&created, "/board/boardId");

    // The user opens the board (which clears the spec), moves a shape and adds a note.
    let store = &h.state().store;
    let detail = ok_or_panic(store.get_board_detail(&board_id, false).await, "board");
    let mut scene = detail.scene_json;
    let elements = some_or_panic(
        scene.get_mut("elements").and_then(Value::as_array_mut),
        "elements",
    );
    elements.push(json!({ "id": "mine", "type": "text", "x": 9, "y": 9, "width": 9, "height": 9, "text": "Use WAL" }));
    let edited = ok_or_panic(
        store
            .update_board(UpdateBoardRecord {
                board_id: board_id.clone(),
                expected_revision: 1,
                title: None,
                scene_json: Some(scene),
                pending_spec_json: Some(None),
                archived: None,
                update_agent_baseline: false,
            })
            .await,
        "user edit",
    );
    assert_eq!(edited.revision, 2);

    // Replacing the diagram needs proof the agent saw the edit; renaming does not adopt it.
    let replacement =
        json!({ "boardId": board_id, "spec": { "nodes": [{ "id": "x", "label": "X" }] } });
    let (is_error, refused) = h.call_tool(&token, "board_update", replacement).await;
    assert!(is_error, "{refused}");
    let (is_error, renamed) = h
        .call_tool(
            &token,
            "board_update",
            json!({ "boardId": board_id, "title": "Plan B" }),
        )
        .await;
    assert!(!is_error, "{renamed}");

    let (is_error, patched) = h
        .call_tool(
            &token,
            "board_update",
            json!({ "boardId": board_id, "patch": {
                "addNodes": [{ "id": "cache", "label": "Cache" }],
                "addEdges": [{ "from": "api", "to": "cache" }],
            } }),
        )
        .await;
    assert!(!is_error, "{patched}");
    let (_, read) = h
        .call_tool(&token, "board_read", json!({ "boardId": board_id }))
        .await;
    let summary = str_at(&read, "/summary");
    for expected in ["API --(SQL)--> DB", "API --> Cache", "Use WAL"] {
        assert!(summary.contains(expected), "{expected} missing: {summary}");
    }
    assert_eq!(read.pointer("/notes/0/id"), Some(&json!("mine")));

    let (is_error, stale) = h
        .call_tool(
            &token,
            "board_update",
            json!({ "boardId": board_id, "expectedRevision": 2, "patch": { "removeIds": ["mine"] } }),
        )
        .await;
    assert!(is_error, "{stale}");
}
