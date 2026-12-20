//! Deploying through LingoQL end to end: a real daemon against a stand-in for LingoQL's MCP
//! server that records what reaches it.

use std::fmt::Debug;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::{Body, Bytes, to_bytes};
use axum::extract::State;
use axum::http::{HeaderMap, Method, Request, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{post, put};
use kingscode_daemon::mcp::respond_lingoql;
use kingscode_daemon::{DaemonConfig, DaemonHandle, build_router};
use kingscode_protocol::{
    InteractionMode, ProjectAddParams, Thread, ThreadCreateParams, UserInputAction,
    UserInputRespondParams,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tower::ServiceExt;

const KEY: &str = "lql_test_key";

fn ok<T, E: Debug>(result: Result<T, E>, context: &str) -> T {
    match result {
        Ok(value) => value,
        Err(err) => panic!("{context}: {err:?}"),
    }
}

#[derive(Default)]
struct FakeLingoql {
    /// Tool calls it ran, as `(tool, arguments)`.
    calls: parking_lot::Mutex<Vec<(String, Value)>>,
    uploads: parking_lot::Mutex<Vec<(HeaderMap, Bytes)>>,
    address: parking_lot::Mutex<String>,
}

async fn fake_mcp(
    State(fake): State<Arc<FakeLingoql>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if headers.get("x-api-key").map(|key| key.as_bytes()) != Some(KEY.as_bytes()) {
        let error = json!({ "jsonrpc": "2.0", "error": { "code": 401, "message": "no" } });
        return (StatusCode::UNAUTHORIZED, error.to_string()).into_response();
    }
    let request: Value = ok(serde_json::from_str(&body), "request");
    let result = if request.get("method") == Some(&json!("tools/list")) {
        json!({ "tools": [
            { "name": "list_workspaces", "description": "Workspaces.", "inputSchema": { "type": "object" },
              "annotations": { "readOnlyHint": true } },
            { "name": "run_service_command", "description": "Shell.", "inputSchema": { "type": "object" } },
            { "name": "create_workspace", "description": "New.", "inputSchema": { "type": "object" } },
        ] })
    } else {
        let tool = match request.pointer("/params/name").and_then(Value::as_str) {
            Some(tool) => tool.to_string(),
            None => panic!("no tool in {request}"),
        };
        let arguments = match request.pointer("/params/arguments") {
            Some(arguments) => arguments.clone(),
            None => panic!("no arguments in {request}"),
        };
        fake.calls.lock().push((tool.clone(), arguments));
        let payload = match tool.as_str() {
            "create_zip_upload" => {
                let address = fake.address.lock().clone();
                json!({
                    "upload_url": format!("http://{address}/upload?permission=1"),
                    "zip_url": "https://storage.lingoql.com/s3-zip-uploads/project.zip",
                })
            }
            "deploy_from_zip" => json!({ "deployment_id": "d1" }),
            _ => json!({ "result": [] }),
        };
        json!({ "content": [], "structuredContent": payload, "isError": false })
    };
    json!({ "jsonrpc": "2.0", "id": 1, "result": result })
        .to_string()
        .into_response()
}

async fn fake_upload(
    State(fake): State<Arc<FakeLingoql>>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    fake.uploads.lock().push((headers, body));
    StatusCode::OK
}

struct Harness {
    data_dir: tempfile::TempDir,
    project_dir: tempfile::TempDir,
    handle: Arc<DaemonHandle>,
    app: Router,
    fake: Arc<FakeLingoql>,
    thread: Thread,
    token: String,
}

impl Harness {
    async fn start() -> Self {
        let fake = Arc::new(FakeLingoql::default());
        let fake_listener = ok(TcpListener::bind("127.0.0.1:0").await, "bind fake");
        let address = ok(fake_listener.local_addr(), "fake address").to_string();
        *fake.address.lock() = address.clone();
        let fake_app = Router::new()
            .route("/mcp", post(fake_mcp))
            .route("/upload", put(fake_upload))
            .with_state(Arc::clone(&fake));
        tokio::spawn(async move { axum::serve(fake_listener, fake_app).await });

        let data_dir = ok(tempfile::tempdir(), "data dir");
        let project_dir = ok(tempfile::tempdir(), "project dir");
        ok(
            std::fs::write(project_dir.path().join("index.html"), "<h1>hi</h1>"),
            "page",
        );
        let mut config = DaemonConfig::new(data_dir.path().to_path_buf(), "0.1.0-test");
        config.lingoql_endpoint = format!("http://{address}/mcp");
        let listener = ok(TcpListener::bind("127.0.0.1:0").await, "bind");
        let handle = ok(DaemonHandle::start(listener, config).await, "daemon");
        let project = ok(
            handle
                .state()
                .store
                .add_project(ProjectAddParams {
                    id: None,
                    root_path: project_dir.path().to_string_lossy().into_owned(),
                    name: Some("site".to_string()),
                    setup_script: None,
                })
                .await,
            "project",
        );
        let thread = ok(
            handle
                .state()
                .store
                .create_thread(
                    ThreadCreateParams {
                        id: None,
                        project_id: project.id,
                        title: None,
                        provider: None,
                        provider_agent_id: None,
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
                    "opencode",
                )
                .await,
            "thread",
        );
        let provider = handle.state().mcp.provider();
        let Some(grant) = provider
            .grant(thread.id.clone(), "opencode".to_string())
            .await
        else {
            panic!("no MCP grant");
        };
        let app = build_router(handle.state().clone());
        Self {
            data_dir,
            project_dir,
            handle,
            app,
            fake,
            thread,
            token: grant.token,
        }
    }

    /// Calls a KingsCode tool as the thread's agent; returns whether it failed and its text.
    fn call(
        &self,
        tool: &str,
        arguments: Value,
    ) -> impl Future<Output = (bool, String)> + Send + 'static {
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": tool, "arguments": arguments } });
        let request = ok(
            Request::builder()
                .method(Method::POST)
                .uri("/mcp")
                .header(header::HOST, self.handle.state().expected_host.clone())
                .header(header::AUTHORIZATION, format!("Bearer {}", self.token))
                .body(Body::from(body.to_string())),
            "request",
        );
        let app = self.app.clone();
        async move {
            let response = match app.oneshot(request).await {
                Ok(response) => response,
                Err(err) => match err {},
            };
            let bytes = ok(to_bytes(response.into_body(), 1 << 20).await, "body");
            let answer: Value = ok(serde_json::from_slice(&bytes), "json");
            let text = match answer
                .pointer("/result/content/0/text")
                .and_then(Value::as_str)
            {
                Some(text) => text.to_string(),
                None => panic!("no text in {answer}"),
            };
            (
                answer.pointer("/result/isError") == Some(&json!(true)),
                text,
            )
        }
    }

    async fn connect(&self) {
        ok(self.handle.state().lingoql.connect(KEY).await, "connect");
        self.fake.calls.lock().clear();
    }

    fn called(&self) -> Vec<String> {
        let calls = self.fake.calls.lock();
        calls.iter().map(|(tool, _)| tool.clone()).collect()
    }

    /// Answers the approval card the running call shows.
    async fn answer_card(&self, decision: &str) {
        for _ in 0..200 {
            let pending = self
                .handle
                .state()
                .store
                .list_pending_user_inputs(Some(&self.thread.id))
                .await;
            if let Some(card) = ok(pending, "cards").first() {
                let params = UserInputRespondParams {
                    thread_id: self.thread.id.clone(),
                    request_id: card.id.clone(),
                    action: UserInputAction::Accept,
                    content: Some(json!({ "decision": decision })),
                };
                // The card's row is stored a moment before its call starts waiting for the
                // answer, so `None` here just means "not yet": look again.
                match respond_lingoql(self.handle.state(), &params).await {
                    Some(Ok(_)) => return,
                    Some(Err(err)) => panic!("card not answered: {err:?}"),
                    None => {}
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("no approval card appeared");
    }
}

#[tokio::test]
async fn the_key_is_checked_saved_privately_and_deleted() {
    let h = Harness::start().await;
    let lingoql = &h.handle.state().lingoql;
    let key_path = h.data_dir.path().join("lingoql-api-key");

    let (failed, text) = h.call("deploy_to_lingoql", json!({})).await;
    assert!(failed && text.contains("Settings → Deployments"), "{text}");

    assert!(lingoql.connect("lql_wrong").await.is_err());
    assert!(!lingoql.status().connected && !key_path.exists());

    h.connect().await;
    assert!(lingoql.status().connected);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = ok(std::fs::metadata(&key_path), "key file")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    // A key LingoQL refuses never replaces one that works.
    assert!(lingoql.connect("lql_wrong").await.is_err());
    assert_eq!(ok(std::fs::read_to_string(&key_path), "key"), KEY);

    ok(lingoql.disconnect(), "disconnect");
    assert!(!lingoql.status().connected && !key_path.exists());
    h.handle.shutdown().await;
}

#[tokio::test]
async fn deploying_uploads_the_project_and_starts_the_deployment() {
    let h = Harness::start().await;
    h.connect().await;
    let new_app = |directory: &str| {
        json!({ "name": "site", "workspaceId": "w1", "region": "eu-1", "isStatic": true,
            "directory": directory })
    };

    // Nothing leaves the computer before the user agrees.
    let refused = tokio::spawn(h.call("deploy_to_lingoql", new_app(".")));
    h.answer_card("deny").await;
    let (failed, text) = ok(refused.await, "refused deployment");
    assert!(failed && text.contains("does not allow"), "{text}");
    assert!(h.called().is_empty() && h.fake.uploads.lock().is_empty());

    let project_root = h.project_dir.path().to_string_lossy();
    let allowed = tokio::spawn(h.call("deploy_to_lingoql", new_app(&project_root)));
    h.answer_card("allow").await;
    let (failed, text) = ok(allowed.await, "deployment");
    assert!(!failed, "{text}");
    assert!(text.contains("\"deployment_id\":\"d1\""), "{text}");
    assert!(!text.contains(KEY) && !text.contains("permission="));
    {
        let calls = h.fake.calls.lock();
        let Some((tool, arguments)) = calls.last() else {
            panic!("nothing was called");
        };
        assert_eq!(tool, "deploy_from_zip");
        assert_eq!(
            arguments,
            &json!({ "name": "site", "workspace_id": "w1", "az": ["eu-1"], "is_static": true,
                "zip_url": "https://storage.lingoql.com/s3-zip-uploads/project.zip" })
        );
        let uploads = h.fake.uploads.lock();
        let [(headers, zip)] = uploads.as_slice() else {
            panic!("expected one upload");
        };
        assert!(headers.get("x-api-key").is_none());
        assert_eq!(
            headers.get(header::CONTENT_TYPE),
            Some(&header::HeaderValue::from_static("application/zip"))
        );
        assert!(zip.starts_with(b"PK\x03\x04"));
    }

    let update = json!({ "appId": "a1", "buildCommand": "npm run build" });
    let updated = tokio::spawn(h.call("deploy_to_lingoql", update));
    h.answer_card("allow").await;
    let (failed, text) = ok(updated.await, "update");
    assert!(!failed, "{text}");
    assert_eq!(
        h.fake.calls.lock().last(),
        Some(&(
            "update_app".to_string(),
            json!({ "app_id": "a1", "payload": { "build_command": "npm run build",
                "repo_url": "https://storage.lingoql.com/s3-zip-uploads/project.zip" } })
        ))
    );

    // Nothing outside the project can be uploaded.
    h.fake.calls.lock().clear();
    let data_dir = h.data_dir.path().to_string_lossy().into_owned();
    for outside in ["..", data_dir.as_str()] {
        let (failed, text) = h.call("deploy_to_lingoql", new_app(outside)).await;
        assert!(failed && text.contains("inside this project"), "{text}");
    }
    #[cfg(unix)]
    {
        let link = h.project_dir.path().join("link");
        ok(std::os::unix::fs::symlink(&data_dir, link), "symlink");
        let (failed, _) = h.call("deploy_to_lingoql", new_app("link")).await;
        assert!(failed);
    }
    assert!(h.called().is_empty());
    h.handle.shutdown().await;
}

#[tokio::test]
async fn risky_calls_wait_for_the_user_and_plan_mode_only_reads() {
    let h = Harness::start().await;
    h.connect().await;
    let command = json!({ "tool": "run_service_command", "reason": "clean up",
        "arguments": { "service_tag": "web", "command": "rm -rf cache" } });

    let refused = tokio::spawn(h.call("lingoql_call", command.clone()));
    h.answer_card("deny").await;
    let (failed, text) = ok(refused.await, "refused call");
    assert!(failed && text.contains("does not allow"), "{text}");
    assert!(h.called().is_empty());

    let allowed = tokio::spawn(h.call("lingoql_call", command));
    h.answer_card("allow").await;
    let (failed, text) = ok(allowed.await, "allowed call");
    assert!(!failed, "{text}");
    assert_eq!(h.called(), ["run_service_command"]);

    let create =
        json!({ "tool": "create_workspace", "reason": "new", "arguments": { "name": "A" } });
    let (failed, text) = h.call("lingoql_call", create.clone()).await;
    assert!(!failed, "{text}");
    let (failed, text) = h
        .call("lingoql_call", json!({ "tool": "nope", "reason": "x" }))
        .await;
    assert!(failed && text.contains("no tool `nope`"), "{text}");

    ok(
        h.handle
            .state()
            .store
            .set_thread_interaction_mode(&h.thread.id, InteractionMode::Plan)
            .await,
        "plan mode",
    );
    h.fake.calls.lock().clear();
    let read = json!({ "tool": "list_workspaces", "reason": "look" });
    assert!(!h.call("lingoql_call", read).await.0);
    assert!(h.call("lingoql_call", create).await.0);
    let deploy = json!({ "name": "site", "workspaceId": "w1", "region": "eu-1" });
    assert!(h.call("deploy_to_lingoql", deploy).await.0);
    assert_eq!(h.called(), ["list_workspaces"]);
    h.handle.shutdown().await;
}
