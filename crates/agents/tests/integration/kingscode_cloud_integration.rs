//! Native KingsCode Cloud sessions against a scripted loopback endpoint.
use kingscode_agents::cloud_ai::{
    CloudAi, CloudAiCatalog, CloudAiFunds, CloudAiFuture, CloudAiKeyError, CloudAiModel,
};
use kingscode_protocol::{AgentAuthState, AttachmentRef};
use std::collections::VecDeque;
use std::fmt::Debug;
use std::sync::Arc;
use std::time::Duration;

use kingscode_agents::AgentManager;
use kingscode_core::{CoreDb, CoreStore, ThreadBroadcastItem};
use kingscode_env::EnvResolver;
use kingscode_protocol::{
    AcpAgentConfig, AgentConfigValue, AppSettings, ApprovalDecision, DurableEvent,
    ProjectAddParams, ProviderKind, Thread, ThreadCreateParams,
};
use parking_lot::Mutex;
use reqwest::header::{HeaderMap, HeaderValue};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn ok_or_panic<T, E: Debug>(res: Result<T, E>, ctx: &str) -> T {
    match res {
        Ok(val) => val,
        Err(err) => panic!("{ctx}: {err:?}"),
    }
}

/// Loopback HTTP server with scripted status lines, headers, JSON and SSE bodies.
struct Server {
    base_url: String,
    requests: Arc<Mutex<Vec<(String, Value)>>>,
}

/// Suffix that makes the mock stall after sending the rest of a response.
const HANG: &str = "<hang>";

fn sse(chunks: &[Value]) -> String {
    let mut body = String::new();
    for chunk in chunks {
        body.push_str(&format!("data: {chunk}\n\n"));
    }
    body.push_str("data: [DONE]\n\n");
    body
}

async fn serve(responses: Vec<String>) -> Server {
    let listener = ok_or_panic(TcpListener::bind("127.0.0.1:0").await, "bind mock");
    let addr = ok_or_panic(listener.local_addr(), "mock addr");
    let requests = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&requests);
    tokio::spawn(async move {
        for response in responses {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let mut raw = Vec::new();
            let mut buf = [0_u8; 8192];
            // Headers, then a Content-Length body.
            let (header_end, content_length) = loop {
                let Ok(n) = socket.read(&mut buf).await else {
                    return;
                };
                if n == 0 {
                    return;
                }
                raw.extend_from_slice(buf.get(..n).map_or(&[][..], |b| b));
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(raw.get(..pos).map_or(&[][..], |b| b))
                        .to_ascii_lowercase();
                    let length = head
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length:"))
                        .and_then(|value| value.trim().parse::<usize>().ok());
                    let length = match length {
                        Some(length) => length,
                        None => 0,
                    };
                    break (pos + 4, length);
                }
            };
            while raw.len() < header_end + content_length {
                let Ok(n) = socket.read(&mut buf).await else {
                    return;
                };
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(buf.get(..n).map_or(&[][..], |b| b));
            }
            let body = raw.get(header_end..).map_or(&[][..], |b| b);
            if let Ok(value) = serde_json::from_slice::<Value>(body) {
                recorded.lock().push((
                    String::from_utf8_lossy(raw.get(..header_end).map_or(&[][..], |b| b))
                        .to_string(),
                    value,
                ));
            }
            // A body ending in HANG sends what comes before it, then stalls like a model
            // that is still thinking.
            let (body, hang) = match response.strip_suffix(HANG) {
                Some(prefix) => (prefix.to_string(), true),
                None => (response, false),
            };
            let reply = if body.starts_with("HTTP/") {
                body
            } else {
                format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{body}")
            };
            let _ = socket.write_all(reply.as_bytes()).await;
            let _ = socket.flush().await;
            if hang {
                let _ = socket.read(&mut buf).await;
            }
            let _ = socket.shutdown().await;
        }
    });
    Server {
        base_url: format!("http://{addr}/v1"),
        requests,
    }
}

async fn wait_for_event<F>(
    rx: &mut tokio::sync::broadcast::Receiver<ThreadBroadcastItem>,
    seen: &mut Vec<DurableEvent>,
    predicate: F,
) -> DurableEvent
where
    F: Fn(&DurableEvent) -> bool,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            panic!("timed out waiting for an event; saw {seen:#?}");
        }
        match tokio::time::timeout(deadline - now, rx.recv()).await {
            Ok(Ok(ThreadBroadcastItem::Durable(rec))) => {
                seen.push(rec.event.clone());
                if predicate(&rec.event) {
                    return rec.event;
                }
            }
            Ok(Ok(ThreadBroadcastItem::Delta(_))) => {}
            Ok(Err(err)) => panic!("broadcast error: {err}"),
            Err(_) => panic!("timed out waiting for an event; saw {seen:#?}"),
        }
    }
}

struct Harness {
    data_dir: tempfile::TempDir,
    proj_dir: tempfile::TempDir,
    store: CoreStore,
    manager: Arc<AgentManager>,
    thread: Thread,
    cloud: Arc<FakeCloud>,
}

async fn harness(responses: Vec<String>) -> Harness {
    let server = serve(responses).await;
    let cloud = Arc::new(FakeCloud {
        server,
        catalog: Mutex::new(Ok(CloudAiCatalog::Models(models()))),
        refresh: Mutex::default(),
        keys: Mutex::default(),
        refreshes: Mutex::default(),
        hold_refresh: Mutex::default(),
        refreshing: tokio::sync::Notify::new(),
        funds: Mutex::new(CloudAiFunds {
            daily_limit_micros: 5_000_000,
            spent_today_micros: 0,
            balance_micros: 5_000_000,
        }),
    });
    let data_dir = ok_or_panic(tempfile::tempdir(), "data tempdir");
    let proj_dir = ok_or_panic(tempfile::tempdir(), "proj tempdir");
    let db = ok_or_panic(CoreDb::open(data_dir.path()).await, "CoreDb::open");
    let store = CoreStore::new(db);
    let mut settings = AppSettings::default();
    settings.acp_agents.push(AcpAgentConfig {
        id: "test-cloud".to_string(),
        display_name: "KingsCode Cloud".to_string(),
        command: "test-cloud".to_string(),
        args: Vec::new(),
        default_model: None,
        enabled: true,
        provider: ProviderKind::KingscodeCloud,
        env: Vec::new(),
    });
    ok_or_panic(store.set_settings(&settings).await, "set_settings");
    let env_resolver = EnvResolver::new(data_dir.path().to_path_buf(), settings.acp_agents);
    let manager = AgentManager::new(store.clone(), env_resolver, None);
    manager.set_cloud_ai(cloud.clone());
    let project = ok_or_panic(
        store
            .add_project(ProjectAddParams {
                id: None,
                root_path: proj_dir.path().to_string_lossy().into_owned(),
                name: Some("CloudRepo".to_string()),
                setup_script: None,
            })
            .await,
        "add_project",
    );
    let thread = ok_or_panic(
        store
            .create_thread(
                ThreadCreateParams {
                    id: None,
                    project_id: project.id.clone(),
                    title: Some("KingsCode Cloud Test".to_string()),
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
                "test-cloud",
            )
            .await,
        "create_thread",
    );
    assert_eq!(thread.provider, ProviderKind::KingscodeCloud);
    Harness {
        data_dir,
        proj_dir,
        store,
        manager,
        thread,
        cloud,
    }
}

const KEY: &str = "fake-device-secret";
const ROTATED: &str = "fake-replacement-secret";
const DEVICE: &str = "fake-device-id";

struct FakeCloud {
    server: Server,
    catalog: Mutex<Result<CloudAiCatalog, String>>,
    refresh: Mutex<Vec<bool>>,
    keys: Mutex<Vec<Option<String>>>,
    /// What the next refreshes answer. The held token stays current once this is empty.
    refreshes: Mutex<VecDeque<Result<String, CloudAiKeyError>>>,
    /// Never answer a refresh, like a Cloud that is not responding.
    hold_refresh: Mutex<bool>,
    refreshing: tokio::sync::Notify,
    funds: Mutex<CloudAiFunds>,
}

impl CloudAi for FakeCloud {
    fn base_url(&self) -> String {
        self.server.base_url.clone()
    }
    fn client_headers(&self) -> Result<HeaderMap, String> {
        let mut headers = HeaderMap::new();
        headers.insert("x-kingscode-device", HeaderValue::from_static(DEVICE));
        Ok(headers)
    }
    fn catalog(&self, refresh: bool) -> CloudAiFuture<'_, Result<CloudAiCatalog, String>> {
        self.refresh.lock().push(refresh);
        Box::pin(async { self.catalog.lock().clone() })
    }
    fn key(&self, rejected: Option<String>) -> CloudAiFuture<'_, Result<String, CloudAiKeyError>> {
        let mut keys = self.keys.lock();
        keys.push(rejected);
        let key = if keys.iter().any(Option::is_some) {
            ROTATED
        } else {
            KEY
        };
        Box::pin(async move { Ok(key.into()) })
    }
    fn refresh_key(&self, held: String) -> CloudAiFuture<'_, Result<String, CloudAiKeyError>> {
        Box::pin(async move {
            self.refreshing.notify_one();
            if *self.hold_refresh.lock() {
                std::future::pending::<()>().await;
            }
            match self.refreshes.lock().pop_front() {
                Some(answer) => answer,
                None => Ok(held),
            }
        })
    }
    fn funds(&self) -> CloudAiFuture<'_, Result<CloudAiFunds, String>> {
        Box::pin(async { Ok(*self.funds.lock()) })
    }
}

fn models() -> Vec<CloudAiModel> {
    let model = CloudAiModel {
        id: "vision".into(),
        name: "Vision".into(),
        context_length: 200000,
        max_output_tokens: None,
        supports_tools: true,
        supports_images: true,
        reasoning_efforts: vec!["low".into(), "high".into()],
        default_reasoning_effort: Some("high".into()),
        input_per_million_micros: 3_300_000,
        output_per_million_micros: 16_500_000,
        cache_read_per_million_micros: Some(500000),
        cache_write_per_million_micros: None,
        recommended: true,
    };
    vec![
        CloudAiModel {
            id: "hidden".into(),
            supports_tools: false,
            ..model.clone()
        },
        CloudAiModel {
            id: "plain".into(),
            recommended: false,
            supports_images: false,
            reasoning_efforts: vec![],
            max_output_tokens: Some(5000),
            ..model.clone()
        },
        model,
    ]
}

fn failure(status: u16, code: &str) -> String {
    format!(
        "HTTP/1.1 {status} Error\r\nRetry-After: 0\r\nConnection: close\r\n\r\n{}",
        json!({"error":{"code":code,"message":"server detail"}})
    )
}
fn usage(tokens: u64) -> Value {
    json!({"prompt_tokens":tokens,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":10},"cost":500})
}
fn answer(text: &str, tokens: u64) -> String {
    sse(&[
        json!({"choices":[{"delta":{"content":text,"reasoning_details":[{"id":"plain-detail"}]},"finish_reason":"stop"}]}),
        json!({"usage":usage(tokens)}),
    ])
}
fn completion(text: &str) -> String {
    json!({"choices":[{"message":{"content":text},"finish_reason":"stop"}],"usage":usage(30)})
        .to_string()
}
fn tool(tokens: u64) -> String {
    sse(&[
        json!({"choices":[{"delta":{"reasoning":"Thinking","reasoning_details":[{"id":"fragment","data":"a"},42],"tool_calls":[{"index":0,"id":"call","function":{"name":"read_file","arguments":"{\"file_path\":"}}]}}]}),
        json!({"choices":[{"delta":{"reasoning_details":[{"data":"b"}],"tool_calls":[{"index":0,"function":{"arguments":"\"notes\"}"}}]},"finish_reason":"tool_calls"}]}),
        json!({"usage":usage(tokens)}),
    ])
}

impl Harness {
    fn requests(&self) -> Vec<Value> {
        self.cloud
            .server
            .requests
            .lock()
            .iter()
            .map(|(_, body)| body.clone())
            .collect()
    }
    async fn turn(&self, text: &str, model: Option<&str>) -> Vec<DurableEvent> {
        self.run(text, model, vec![], false).await
    }
    async fn run(
        &self,
        text: &str,
        model: Option<&str>,
        attachments: Vec<AttachmentRef>,
        stop: bool,
    ) -> Vec<DurableEvent> {
        let mut sub = ok_or_panic(
            self.store.subscribe_thread(&self.thread.id, 0).await,
            "subscribe",
        );
        ok_or_panic(
            self.manager
                .send_turn(
                    &self.thread.id,
                    text.into(),
                    attachments,
                    model.map(String::from),
                    Vec::new(),
                    None,
                    None,
                    None,
                )
                .await,
            "send",
        );
        let mut seen = Vec::new();
        loop {
            let event=wait_for_event(&mut sub.live_rx,&mut seen,|event|{
                matches!(event,
                    DurableEvent::TurnCompleted{..} |
                    DurableEvent::TurnInterrupted{..} |
                    DurableEvent::TurnFailed{..} |
                    DurableEvent::PermissionRequested{..}
                ) || (stop && matches!(event,DurableEvent::ToolCallStarted{tool_kind,..} if tool_kind=="compaction"))
            }).await;
            match event {
                DurableEvent::PermissionRequested { approval_id, .. } => {
                    ok_or_panic(
                        self.manager
                            .respond_approval(&approval_id, ApprovalDecision::AllowOnce)
                            .await,
                        "approve",
                    );
                }
                DurableEvent::ToolCallStarted { .. } => {
                    ok_or_panic(
                        tokio::time::timeout(Duration::from_secs(3), async {
                            while self.requests().len() < 2 {
                                tokio::task::yield_now().await;
                            }
                        })
                        .await,
                        "wait for summary",
                    );
                    assert!(ok_or_panic(
                        self.manager.interrupt_turn(&self.thread.id).await,
                        "stop"
                    ));
                }
                _ => break,
            }
        }
        for key in [KEY, ROTATED, DEVICE] {
            assert!(!format!("{seen:?}").contains(key));
            assert!(!format!("{:?}", self.requests()).contains(key));
        }
        seen
    }
    fn file(&self, folder: &str) -> String {
        let mut files = ok_or_panic(
            std::fs::read_dir(
                self.data_dir
                    .path()
                    .join(format!("kingscode-cloud-{folder}")),
            ),
            "folder",
        );
        let Some(Ok(file)) = files.next() else {
            panic!("missing file")
        };
        let text = ok_or_panic(std::fs::read_to_string(file.path()), "read");
        assert!(!text.contains(KEY) && !text.contains(ROTATED) && !text.contains(DEVICE));
        text
    }
}

fn completed(events: &[DurableEvent]) {
    assert!(
        matches!(events.last(), Some(DurableEvent::TurnCompleted { .. })),
        "{events:?}"
    );
}
fn failed(events: &[DurableEvent], expected: &str) -> bool {
    let Some(DurableEvent::TurnFailed {
        message,
        auth_required,
        ..
    }) = events.last()
    else {
        panic!("expected failure {events:?}")
    };
    assert!(message.contains(expected), "{message}");
    *auth_required
}

#[tokio::test]
async fn catalog_probe_and_preparation() {
    let h = harness(vec![]).await;
    let probe = ok_or_panic(h.manager.probe("test-cloud", true).await, "probe");
    assert_eq!(probe.auth_state, AgentAuthState::Authenticated);
    let [option] = probe.config_options.as_slice() else {
        panic!("expected model")
    };
    assert_eq!(option.current_value.as_deref(), Some("vision"));
    let [first, second] = option.choices.as_slice() else {
        panic!("expected two choices")
    };
    assert_eq!(
        first.description.as_deref(),
        Some("Recommended · 200K context · $3.30 in / $16.50 out per 1M tokens")
    );
    assert_eq!(second.value, "plain");
    assert_eq!(probe.model_config_options.len(), 1);
    assert_eq!(
        probe
            .model_config_options
            .get("vision")
            .and_then(|options| options.first())
            .and_then(|option| option.current_value.as_deref()),
        Some("high")
    );
    failed(&h.turn("go", Some("gone")).await, "gone isn't available");
    assert_eq!(*h.cloud.refresh.lock(), vec![true, false, true]);
    for (catalog, state, detail) in [
        (
            Ok(CloudAiCatalog::SignedOut),
            AgentAuthState::Unauthenticated,
            "Sign in",
        ),
        (
            Ok(CloudAiCatalog::NotOffered),
            AgentAuthState::Authenticated,
            "doesn't offer",
        ),
        (
            Ok(CloudAiCatalog::Models(Vec::new())),
            AgentAuthState::Authenticated,
            "tool-capable",
        ),
        (Err("offline".into()), AgentAuthState::Unknown, "offline"),
    ] {
        *h.cloud.catalog.lock() = catalog;
        let probe = ok_or_panic(h.manager.probe("test-cloud", true).await, "probe");
        assert_eq!(probe.auth_state, state);
        assert!(probe.config_options.is_empty());
        assert!(probe.error.is_some_and(|message| message.contains(detail)));
        assert_eq!(
            failed(&h.turn("go", Some("default")).await, detail),
            state == AgentAuthState::Unauthenticated
        );
    }
    assert!(h.cloud.keys.lock().is_empty());
}

#[tokio::test]
async fn rotation_tool_reasoning_images_pricing_and_resume() {
    let h = harness(vec![
        failure(401, "unauthorized"),
        tool(100),
        answer("read", 100),
        answer("", 100),
        answer("plain", 100),
        answer("resumed", 100),
    ])
    .await;
    let path = h.proj_dir.path().join("notes");
    ok_or_panic(std::fs::write(&path, "note"), "notes");
    let image = AttachmentRef {
        id: String::new(),
        name: "notes".into(),
        mime_type: "image/png".into(),
        size_bytes: 4,
        path: Some(path.to_string_lossy().into_owned()),
    };
    let events = h
        .run("look", Some("default"), vec![image.clone()], false)
        .await;
    completed(&events);
    assert!(
        events.iter().any(
            |event| matches!(event,DurableEvent::ThinkingCompleted{text,..} if text=="Thinking")
        )
    );
    assert!(events.iter().any(|event|matches!(event,DurableEvent::ContextUsage{cost_usd:Some(cost),auto_compact_threshold:Some(158000),..} if (cost-0.000934).abs()<1e-9)));
    // Before changing models, disk should already be free of live reasoning.
    let session_dir = h.data_dir.path().join("kingscode-cloud-sessions");
    ok_or_panic(
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let Ok(mut files) = tokio::fs::read_dir(&session_dir).await
                    && let Ok(Some(file)) = files.next_entry().await
                    && file
                        .path()
                        .extension()
                        .is_some_and(|extension| extension == "json")
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await,
        "session save",
    );
    assert!(!h.file("sessions").contains("reasoning_details"));
    completed(&h.turn("again", None).await);
    completed(&h.run("change", Some("plain"), vec![image], false).await);
    h.manager.evict_session(&h.thread.id).await;
    let session = h.file("sessions");
    assert!(!session.contains("reasoning_details") && !session.contains("base64"));
    completed(&h.turn("resume", None).await);
    h.manager.evict_session(&h.thread.id).await;
    assert_eq!(h.file("usage").lines().count(), 5);
    let requests = h.requests();
    let [first, retry, after_tool, again, plain, resumed] = requests.as_slice() else {
        panic!("wrong request count")
    };
    assert_eq!(first, retry);
    for (index, (headers, _)) in h.cloud.server.requests.lock().iter().enumerate() {
        let key = if index == 0 { KEY } else { ROTATED };
        assert!(headers.contains(&format!("Bearer {key}")));
        assert!(headers.contains(&format!("x-kingscode-device: {DEVICE}")));
        assert!(headers.starts_with("POST /v1/chat/completions "));
    }
    assert_eq!(
        *h.cloud.keys.lock(),
        vec![None, Some(KEY.to_string()), None, None, None]
    );
    for request in [first, plain] {
        let mut expected = json!({"model":"plain","stream":true,"max_tokens":5000,"stream_options":{"include_usage":true},"messages":request.get("messages"),"tool_choice":"auto","tools":request.get("tools"),"session_id":first.get("session_id")});
        if request == first
            && let Some(fields) = expected.as_object_mut()
        {
            fields.insert("model".into(), json!("vision"));
            fields.insert("max_tokens".into(), json!(32000));
            fields.insert("reasoning".into(), json!({"effort":"high"}));
        }
        assert_eq!(request, &expected);
    }
    assert!(
        first
            .get("session_id")
            .and_then(Value::as_str)
            .is_some_and(|id| id.starts_with("kingscode-cloud-"))
    );
    assert_eq!(
        first.pointer("/messages/1/content/1/image_url/url"),
        Some(&json!("data:image/png;base64,bm90ZQ=="))
    );
    for request in [after_tool, again] {
        assert_eq!(
            request.pointer("/messages/2/reasoning_details"),
            Some(&json!([{"id":"fragment","data":"a"},42,{"data":"b"}]))
        );
        assert_eq!(
            request.pointer("/messages/3/tool_call_id"),
            Some(&json!("call"))
        );
        assert!(!request.to_string().contains("plain-detail"));
    }
    assert!(!plain.to_string().contains("reasoning_details"));
    assert!(plain.to_string().contains("An image was attached here."));
    assert!(plain.to_string().contains("notes ("));
    assert!(!plain.to_string().contains("base64,"));
    assert_eq!(plain.pointer("/messages/6/role"), Some(&json!("user")));
    assert_eq!(
        resumed.pointer("/messages/7/content"),
        Some(&json!("plain"))
    );
    assert_eq!(resumed.get("session_id"), first.get("session_id"));
    // The last turn named no model, so it stays on the thread's.
    assert_eq!(resumed.get("model"), Some(&json!("plain")));
}

#[tokio::test]
async fn refused_requests_and_uncertain_outcomes_are_never_replayed() {
    for (response, detail) in [
        (failure(400, "invalid_request"), "server detail"),
        (failure(402, "ai_insufficient_credits"), "Buy credits"),
        (failure(403, "ai_daily_limit"), "midnight UTC"),
        (failure(404, "ai_model_unavailable"), "Choose another model"),
        (failure(413, "ai_request_too_large"), "Remove images"),
        (
            failure(429, "ai_rate_limited").replace("After: 0", "After: 31"),
            "Wait and retry",
        ),
        (failure(502, "ai_refused"), "weren't charged"),
        (
            "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\nproxy".into(),
            "may have been charged",
        ),
        (failure(503, "ai_unavailable"), "may have been charged"),
        (
            "HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\ndata: {}\n\n".into(),
            "may have been charged",
        ),
        (
            "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n".into(),
            "was not repeated",
        ),
        (
            sse(&[
                json!({"choices":[{"delta":{"reasoning":"started"}}]}),
                json!({"error":{"code":"ai_context_too_long"}}),
            ]),
            "larger context",
        ),
        (
            sse(&[json!({"error":{"code":"ai_insufficient_credits"}})]),
            "Buy credits",
        ),
    ] {
        let h = harness(vec![response, answer("unsafe", 20)]).await;
        assert!(!failed(&h.turn("go", None).await, detail));
        assert_eq!(h.requests().len(), 1);
    }
    for code in ["ai_key_retired", "ai_app_only"] {
        let h = harness(vec![failure(403, code), answer("unsafe", 20)]).await;
        let events = h.turn("go", None).await;
        assert!(
            matches!(events.last(), Some(DurableEvent::TurnFailed { message, .. }) if message == "server detail"),
            "{events:?}"
        );
        assert_eq!(h.requests().len(), 1);
    }
}

#[tokio::test]
async fn a_token_close_to_expiring_is_replaced_before_each_request() {
    let h = harness(vec![
        tool(160_000),
        completion("summary"),
        answer("done", 20),
        completion(r#"{"title":"Short title"}"#),
    ])
    .await;
    // One turn: a reply, a summary and the reply after it. Then a short prompt.
    h.cloud.refreshes.lock().extend([
        Ok(KEY.to_string()),
        Ok(ROTATED.to_string()),
        Err(CloudAiKeyError::Unavailable("Cloud is busy.".into())),
        Ok(KEY.to_string()),
        Ok(ROTATED.to_string()),
    ]);
    completed(&h.turn("long task", None).await);
    ok_or_panic(
        h.manager
            .generate_thread_title("test-cloud", None, &[], h.proj_dir.path(), "go")
            .await,
        "title",
    );
    let requests = h.cloud.server.requests.lock();
    assert_eq!(requests.len(), 4);
    for ((headers, _), key) in requests.iter().zip([KEY, ROTATED, KEY, ROTATED]) {
        assert!(headers.contains(&format!("Bearer {key}")));
        assert!(headers.contains(&format!("x-kingscode-device: {DEVICE}")));
    }
    // Nothing had to be rejected first.
    assert_eq!(*h.cloud.keys.lock(), vec![None, None]);
}

#[tokio::test]
async fn a_turn_stops_when_its_token_belongs_to_an_earlier_sign_in() {
    let h = harness(vec![tool(100), answer("unsafe", 20)]).await;
    h.cloud.refreshes.lock().extend([
        Ok(KEY.to_string()),
        Err(CloudAiKeyError::Failed("account changed".into())),
    ]);
    failed(&h.turn("go", None).await, "account changed");
    assert_eq!(h.requests().len(), 1);
}

#[tokio::test]
async fn stop_works_while_a_token_is_being_refreshed() {
    let h = harness(vec![answer("unsafe", 20)]).await;
    *h.cloud.hold_refresh.lock() = true;
    let stop = async {
        h.cloud.refreshing.notified().await;
        assert!(ok_or_panic(
            h.manager.interrupt_turn(&h.thread.id).await,
            "stop"
        ));
    };
    let (events, ()) = tokio::join!(h.turn("go", None), stop);
    assert!(matches!(
        events.last(),
        Some(DurableEvent::TurnInterrupted { .. })
    ));
    assert!(h.requests().is_empty());
}

#[tokio::test]
async fn rejected_keys_legacy_funds_and_rate_limit() {
    let denied = failure(403, "ai_denied");
    let unauthorized = failure(401, "unauthorized");
    let h = harness(vec![
        unauthorized.clone(),
        unauthorized,
        denied.clone(),
        denied.clone(),
        denied.clone(),
        denied.clone(),
        failure(429, "ai_rate_limited").replace("After: 0", "After: 1"),
        answer("ok", 20),
    ])
    .await;
    assert!(failed(&h.turn("go", None).await, "again"));
    h.cloud.funds.lock().spent_today_micros = 4_900_000;
    failed(&h.turn("go", None).await, "daily AI limit");
    h.cloud.funds.lock().spent_today_micros = 0;
    h.cloud.funds.lock().balance_micros = 100_000;
    failed(&h.turn("go", None).await, "Buy credits");
    h.cloud.funds.lock().balance_micros = 5_000_000;
    failed(&h.turn("go", None).await, "server detail");
    assert_eq!(
        h.cloud
            .keys
            .lock()
            .iter()
            .filter(|key| key.is_some())
            .count(),
        2
    );
    let start = tokio::time::Instant::now();
    completed(&h.turn("go", None).await);
    assert!(start.elapsed() >= Duration::from_secs(1));
    assert_eq!(h.requests().len(), 8);
}

#[tokio::test]
async fn compact_before_request_and_record_summary_cost() {
    let h = harness(vec![
        tool(100),
        answer("old", 100),
        answer("recent", 160000),
        completion("saved history"),
        answer("done", 100),
    ])
    .await;
    completed(&h.turn("old task", None).await);
    completed(&h.turn("recent task", None).await);
    let events = h.turn("continue", None).await;
    completed(&events);
    let requests = h.requests();
    let [_, _, _, summary, after] = requests.as_slice() else {
        panic!("wrong request count")
    };
    assert_eq!(summary.get("max_tokens"), Some(&json!(8000)));
    assert_eq!(summary.pointer("/reasoning/effort"), Some(&json!("low")));
    assert!(summary.get("tools").is_none());
    assert!(
        summary
            .get("session_id")
            .and_then(Value::as_str)
            .is_some_and(|id| id.ends_with(":compact"))
    );
    let Some(text) = summary
        .pointer("/messages/1/content")
        .and_then(Value::as_str)
    else {
        panic!("missing transcript")
    };
    assert!(
        text.contains("old task")
            && text.contains("read_file")
            && text.contains("tool:")
            && !text.contains("recent task")
    );
    assert_eq!(
        after.pointer("/messages/2/content"),
        Some(&json!("recent task"))
    );
    assert_eq!(after.pointer("/messages/3/content"), Some(&json!("recent")));
    assert_eq!(
        after.pointer("/messages/4/content"),
        Some(&json!("continue"))
    );
    assert!(events.iter().any(|event|matches!(event,DurableEvent::ToolCallStarted{tool_kind,title,..} if tool_kind=="compaction" && title=="Compacting context")));
    assert!(events.iter().any(|event|matches!(event,DurableEvent::ToolCallFinished{status,raw_output:Some(raw),..} if status=="completed" && raw.get("beforeTokenCount").and_then(Value::as_u64).is_some_and(|count|count>160010) && raw.get("afterTokenCount").is_some())));
    let counts: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            DurableEvent::ContextUsage {
                used,
                cost_usd: Some(cost),
                ..
            } => Some((*used, *cost)),
            _ => None,
        })
        .collect();
    let [(estimate, _), (110, total)] = counts.as_slice() else {
        panic!("wrong usage {counts:?}")
    };
    assert!(*estimate > 40 && (*total - 0.000703).abs() < 1e-9);
    h.manager.evict_session(&h.thread.id).await;
    assert_eq!(h.file("usage").lines().count(), 5);
    let saved = h.file("sessions");
    assert!(saved.contains("saved history") && !saved.contains("old task"));
}

#[tokio::test]
async fn context_recovery_is_bounded_and_works_within_a_turn() {
    let context = failure(413, "ai_context_too_long");
    let h = harness(vec![
        answer("previous", 20),
        sse(&[json!({"error":{"code":"ai_context_too_long"}})]),
        completion("summary"),
        context,
    ])
    .await;
    completed(&h.turn("old", None).await);
    failed(&h.turn("new", None).await, "larger context");
    assert_eq!(h.requests().len(), 4);

    let h = harness(vec![
        tool(160000),
        completion("tool summary"),
        answer("done", 20),
    ])
    .await;
    completed(&h.turn("long task", None).await);
    let requests = h.requests();
    let [_, summary, after] = requests.as_slice() else {
        panic!("wrong request count")
    };
    assert!(summary.to_string().contains("read_file"));
    assert_eq!(
        after.pointer("/messages/2/content"),
        Some(&json!("long task"))
    );
    assert!(after.pointer("/messages/3").is_none());
}

#[tokio::test]
async fn a_failed_resend_does_not_disable_compaction_for_later_turns() {
    let h = harness(vec![
        answer("old", 160000),
        completion("first summary"),
        failure(503, "ai_unavailable"),
        failure(413, "ai_context_too_long"),
        completion("second summary"),
        answer("done", 100),
    ])
    .await;
    completed(&h.turn("old task", None).await);
    failed(&h.turn("second", None).await, "may have been charged");
    completed(&h.turn("third", None).await);
    assert_eq!(h.requests().len(), 6);
}

#[tokio::test]
async fn usage_reported_before_a_dropped_stream_is_recorded() {
    let h = harness(vec![format!("data: {}\n\n", json!({"usage":usage(100)}))]).await;
    failed(&h.turn("go", None).await, "may have been charged");
    h.manager.evict_session(&h.thread.id).await;
    assert_eq!(h.file("usage").lines().count(), 1);
}

#[tokio::test]
async fn incomplete_failed_and_cancelled_summaries_do_not_change_history() {
    for response in [
        completion(""),
        completion("partial").replace("\"stop\"", "\"length\""),
        failure(503, "ai_unavailable"),
        HANG.into(),
    ] {
        let stop = response == HANG;
        let h = harness(vec![
            answer("original", 160000),
            response,
            answer("unsafe", 100),
        ])
        .await;
        completed(&h.turn("original task", None).await);
        let events = h.run("pending", None, vec![], stop).await;
        if stop {
            assert!(matches!(
                events.last(),
                Some(DurableEvent::TurnInterrupted { .. })
            ));
        } else {
            assert!(matches!(
                events.last(),
                Some(DurableEvent::TurnFailed { .. })
            ));
        }
        let expected = if stop { "cancelled" } else { "failed" };
        assert!(events.iter().any(
            |event| matches!(event,DurableEvent::ToolCallFinished{status,..} if status==expected)
        ));
        assert_eq!(h.requests().len(), 2);
        h.manager.evict_session(&h.thread.id).await;
        let saved = h.file("sessions");
        assert!(saved.contains("original task") && !saved.contains("pending"));
    }
}

#[tokio::test]
async fn short_prompt_rotates_and_records_usage() {
    let h = harness(vec![
        failure(403, "ai_denied"),
        completion(r#"{"title":"Short title"}"#),
        failure(503, "ai_unavailable"),
        completion("unsafe"),
    ])
    .await;
    let title = ok_or_panic(
        h.manager
            .generate_thread_title("test-cloud", None, &[], h.proj_dir.path(), "go")
            .await,
        "title",
    );
    assert_eq!(title, "Short title");
    assert_eq!(h.file("usage").lines().count(), 1);
    let config = [AgentConfigValue {
        config_id: "effort".into(),
        value: "high".into(),
    }];
    assert!(
        h.manager
            .generate_thread_title("test-cloud", None, &config, h.proj_dir.path(), "go")
            .await
            .is_err()
    );
    let requests = h.requests();
    let [first, second, last] = requests.as_slice() else {
        panic!("wrong request count")
    };
    assert_eq!(first, second);
    assert_eq!(
        first,
        &json!({"model":"vision","stream":false,"reasoning":{"effort":"low"},"session_id":first.get("session_id"),"messages":[{"role":"user","content":"go"}],"max_tokens":8000})
    );
    assert_eq!(last.pointer("/reasoning/effort"), Some(&json!("high")));
}

#[cfg(unix)]
#[tokio::test]
async fn credentials_never_reach_commands_events_or_files() {
    let h=harness(vec![sse(&[json!({"choices":[{"delta":{"tool_calls":[{"id":"run","function":{"name":"run_command","arguments":"{\"command\":\"env\"}"}}]},"finish_reason":"tool_calls"}]})]),answer("done",100)]).await;
    let events = h.turn("env", None).await;
    completed(&events);
    assert!(events.iter().any(|event|matches!(event,DurableEvent::ToolCallFinished{status,output:Some(output),..} if status=="completed" && output.contains("PATH=") && !output.contains(DEVICE))));
    h.manager.evict_session(&h.thread.id).await;
    h.file("sessions");
    h.file("usage");
}
