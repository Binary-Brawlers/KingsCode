//! Deploying to KingsCode Cloud end to end: a real daemon against a stand-in for Cloud's MCP
//! endpoint, quote route and storage that records what reaches it.

use std::fmt::Debug;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::{Body, Bytes, to_bytes};
use axum::extract::State;
use axum::http::{HeaderMap, Method, Request, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{post, put};
use kingscode_daemon::mcp::respond_cloud;
use kingscode_daemon::{DaemonConfig, DaemonHandle, build_router};
use kingscode_protocol::{
    InteractionMode, ProjectAddParams, Thread, ThreadCreateParams, UserInputAction,
    UserInputRespondParams,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tower::ServiceExt;

const SESSION: &str = "kcs_test_session";
const REVOKED: &str = "kcs_revoked_session";
const STORED_ZIP: &str = "https://storage.example.com/zips/project.zip";
const PENDING_UPLOAD: &str = "kingscode-cloud:pending-upload";
const LOW_BALANCE: &str = "Your KingsCode Cloud balance is too low for this. It costs $6.82 for 30 days. Top up in Settings → Deployments. Nothing was charged.";
const REDEPLOY_FAILED: &str = "The build failed: npm ERR! missing script.\n\nKingsCode Cloud refunded the charge for this call.";
const NEW_SITE_URL: &str = "https://weur-gb1xiuh-m1.kingscode.site";
const NAME_TAKEN: &str = "That address is taken. Try another name.";
/// The hosting provider behind Cloud, which nothing a user or agent sees may name. Split so a
/// search of the repository for it finds nothing.
const HIDDEN_BRAND: [&str; 2] = ["lingo", "ql"];
/// Answers that end with no card waiting must come back at once; a card would wait 10 minutes.
const NO_CARD_WAIT: Duration = Duration::from_secs(10);

fn ok<T, E: Debug>(result: Result<T, E>, context: &str) -> T {
    match result {
        Ok(value) => value,
        Err(err) => panic!("{context}: {err:?}"),
    }
}

/// One tool call Cloud received.
#[derive(Clone, Debug)]
struct Call {
    tool: String,
    arguments: Value,
    meta: Option<Value>,
}

#[derive(Default)]
struct FakeCloud {
    calls: parking_lot::Mutex<Vec<Call>>,
    quotes: parking_lot::Mutex<Vec<(String, Value)>>,
    /// The `Authorization` header of every MCP and quote request.
    authorizations: parking_lot::Mutex<Vec<Option<String>>>,
    uploads: parking_lot::Mutex<Vec<(HeaderMap, Bytes)>>,
    /// States `watch_deployment` answers in turn; the last one repeats.
    watch_states: parking_lot::Mutex<Vec<&'static str>>,
    watch_delay_ms: parking_lot::Mutex<u64>,
    /// Whether the tool list has `set_site_address`, as a newer Cloud's does.
    can_rename_sites: parking_lot::Mutex<bool>,
    /// Lists no custom-domain tools, like a Cloud from before it had them.
    is_before_custom_domains: parking_lot::Mutex<bool>,
    address: parking_lot::Mutex<String>,
}

impl FakeCloud {
    /// Records the request's `Authorization` header and says whether it carries the session.
    fn is_authorized(&self, headers: &HeaderMap) -> bool {
        let authorization = headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        self.authorizations.lock().push(authorization.clone());
        authorization.as_deref() == Some(format!("Bearer {SESSION}").as_str())
    }

    fn calls_to(&self, tool: &str) -> Vec<Call> {
        self.calls
            .lock()
            .iter()
            .filter(|call| call.tool == tool)
            .cloned()
            .collect()
    }
}

fn tool(name: &str, read_only: bool) -> Value {
    json!({ "name": name, "description": format!("{name} on KingsCode Cloud."),
        "inputSchema": { "type": "object" }, "annotations": { "readOnlyHint": read_only } })
}

fn unauthorized() -> Response {
    let body = json!({ "error": { "code": "unauthorized", "message": "Sign in again." } });
    (StatusCode::UNAUTHORIZED, body.to_string()).into_response()
}

fn answer(payload: Value, is_error: bool, text: &str) -> Response {
    let result = json!({ "content": [{ "type": "text", "text": text }],
        "structuredContent": payload, "isError": is_error });
    json!({ "jsonrpc": "2.0", "id": 1, "result": result })
        .to_string()
        .into_response()
}

async fn fake_mcp(
    State(fake): State<Arc<FakeCloud>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if !fake.is_authorized(&headers) {
        return unauthorized();
    }
    let request: Value = ok(serde_json::from_str(&body), "request");
    if request.get("method") == Some(&json!("tools/list")) {
        let mut tools = vec![
            tool("list_regions", true),
            tool("buy_ai_credits", false),
            tool("set_ai_daily_limit", false),
            tool("rotate_ai_key", false),
            tool("get_app", true),
            tool("watch_deployment", true),
            tool("run_service_command", false),
            tool("restart_service", false),
            tool("resize_instance", false),
            tool("redeploy_service", false),
            tool("deploy_from_zip", false),
            tool("update_app", false),
            tool("create_zip_upload", false),
        ];
        if *fake.can_rename_sites.lock() {
            tools.push(tool("set_site_address", false));
        }
        if !*fake.is_before_custom_domains.lock() {
            tools.extend([
                tool("list_custom_domains", true),
                tool("add_custom_domain", false),
                tool("verify_custom_domain", false),
                tool("remove_custom_domain", false),
            ]);
        }
        return json!({ "jsonrpc": "2.0", "id": 1, "result": { "tools": tools } })
            .to_string()
            .into_response();
    }
    let tool = match request.pointer("/params/name").and_then(Value::as_str) {
        Some(tool) => tool.to_string(),
        None => panic!("no tool in {request}"),
    };
    let arguments = match request.pointer("/params/arguments") {
        Some(arguments) => arguments.clone(),
        None => panic!("no arguments in {request}"),
    };
    fake.calls.lock().push(Call {
        tool: tool.clone(),
        arguments: arguments.clone(),
        meta: request.pointer("/params/_meta").cloned(),
    });
    match tool.as_str() {
        "list_regions" => answer(
            json!({ "regions": [
                { "code": "us-east", "name": "US East" },
                { "code": "weur", "name": "Western Europe" },
            ] }),
            false,
            "Regions listed.",
        ),
        "create_zip_upload" => {
            let address = fake.address.lock().clone();
            answer(
                json!({ "upload_url": format!("http://{address}/upload?permission=1"),
                    "zip_url": STORED_ZIP }),
                false,
                "Upload ready.",
            )
        }
        "deploy_from_zip" => answer(
            json!({ "deployment_id": "d1", "zip_url": STORED_ZIP, "source": STORED_ZIP,
                "app": { "id": "a1", "app_services": [{ "service_tag": "weur-gb1xiuh-m1" }] } }),
            false,
            "Deployment started.",
        ),
        "update_app" => answer(
            json!({ "deployment_id": "d2", "zip_url": STORED_ZIP, "source": STORED_ZIP }),
            false,
            "Deployment started.",
        ),
        "get_service_status" => answer(
            json!({ "service_tag": "weur-gb1xiuh-m1", "running": true, "public_url": NEW_SITE_URL }),
            false,
            "Running.",
        ),
        "set_site_address" => match arguments.get("name").and_then(Value::as_str) {
            Some("taken") => answer(json!({}), true, NAME_TAKEN),
            Some(name) => answer(
                json!({ "service_tag": "weur-gb1xiuh-m1", "name": name,
                    "url": format!("https://{name}.kingscode.site") }),
                false,
                "Address set.",
            ),
            None => panic!("no name in {arguments}"),
        },
        "redeploy_service" => answer(json!({}), true, REDEPLOY_FAILED),
        "list_custom_domains" => answer(
            json!({
                "services": [{ "service_id": "s1", "service_tag": "web", "eligible": true }],
                "max_domains_per_service": 1,
                "domains": [],
            }),
            false,
            "Custom domains listed.",
        ),
        "add_custom_domain" => answer(
            json!({
                "domain_id": "d1",
                "hostname": "app.example.com",
                "status": "pending",
                "records": [
                    { "type": "CNAME", "name": "app.example.com", "value": "edge.kingscode.site" },
                    { "type": "TXT", "name": "_kingscode-cloud.app.example.com", "value": "kingscode-verify=token-1" },
                ],
            }),
            false,
            "Add the DNS records.",
        ),
        "verify_custom_domain" => answer(
            json!({ "verified": true, "status": "verified", "message": "Connected." }),
            false,
            "Domain connected.",
        ),
        "remove_custom_domain" => answer(
            json!({ "removed": true, "hostname": "app.example.com" }),
            false,
            "Domain removed.",
        ),
        "watch_deployment" => {
            let delay_ms = *fake.watch_delay_ms.lock();
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            let state = {
                let mut states = fake.watch_states.lock();
                if states.len() > 1 {
                    states.remove(0)
                } else {
                    match states.first() {
                        Some(state) => *state,
                        None => "live",
                    }
                }
            };
            answer(
                json!({ "deployment": { "id": "d1", "status": state } }),
                false,
                state,
            )
        }
        _ => answer(json!({ "app_id": "a1" }), false, "Done."),
    }
}

async fn fake_quote(
    State(fake): State<Arc<FakeCloud>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if !fake.is_authorized(&headers) {
        return unauthorized();
    }
    let request: Value = ok(serde_json::from_str(&body), "quote request");
    let name = match request.get("name").and_then(Value::as_str) {
        Some(name) => name.to_string(),
        None => panic!("no name in {request}"),
    };
    let arguments = match request.get("arguments") {
        Some(arguments) => arguments.clone(),
        None => panic!("no arguments in {request}"),
    };
    fake.quotes.lock().push((name.clone(), arguments));
    let quote = match name.as_str() {
        "deploy_from_zip" => {
            json!({ "price_micros": 0, "unit": "free", "balance_micros": 12_400_000,
            "refusal": null, "static_deploy": { "number": 4, "limit": 30 } })
        }
        "update_app" => json!({ "price_micros": 2_200_000, "unit": "per_deploy",
            "balance_micros": 12_400_000, "refusal": null, "static_deploy": null }),
        "restart_service" => {
            json!({ "price_micros": 0, "unit": "free", "balance_micros": 12_400_000 })
        }
        "resize_instance" => json!({ "price_micros": 6_820_000, "unit": "per_30_days",
            "balance_micros": 0, "refusal": LOW_BALANCE }),
        _ => {
            json!({ "price_micros": 6_820_000, "unit": "per_30_days", "balance_micros": 12_400_000 })
        }
    };
    quote.to_string().into_response()
}

async fn fake_upload(
    State(fake): State<Arc<FakeCloud>>,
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
    fake: Arc<FakeCloud>,
    thread: Thread,
    token: String,
    /// Every text an agent or a card showed, for the branding check.
    seen: parking_lot::Mutex<Vec<String>>,
}

impl Harness {
    async fn start() -> Self {
        let fake = Arc::new(FakeCloud::default());
        let fake_listener = ok(TcpListener::bind("127.0.0.1:0").await, "bind fake");
        let address = ok(fake_listener.local_addr(), "fake address").to_string();
        *fake.address.lock() = address.clone();
        let fake_app = Router::new()
            .route("/v1/mcp", post(fake_mcp))
            .route("/v1/mcp/quote", post(fake_quote))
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
        config.cloud_origin = format!("http://{address}");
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
            seen: parking_lot::Mutex::new(Vec::new()),
        }
    }

    fn session_path(&self) -> std::path::PathBuf {
        self.data_dir.path().join("kingscode-cloud-token")
    }

    fn sign_in_as(&self, session: &str) {
        ok(std::fs::write(self.session_path(), session), "save session");
    }

    /// Sends one MCP request as the thread's agent and returns the JSON-RPC answer.
    fn send(&self, body: Value) -> impl Future<Output = Value> + Send + 'static {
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
            ok(serde_json::from_slice(&bytes), "json")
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
        let sent = self.send(body);
        async move {
            let answer = sent.await;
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

    /// A call that must answer without waiting on a card.
    async fn call_now(&self, tool: &str, arguments: Value) -> (bool, String) {
        let answered = ok(
            tokio::time::timeout(NO_CARD_WAIT, self.call(tool, arguments)).await,
            "the call waited on something",
        );
        self.seen.lock().push(answered.1.clone());
        answered
    }

    /// Answers the approval card the running call shows, and returns what the card said.
    async fn answer_card(&self, decision: &str) -> String {
        self.respond_to_card(UserInputAction::Accept, json!({ "decision": decision }))
            .await
    }

    /// Responds to the card the running call shows, and returns what the card said.
    async fn respond_to_card(&self, action: UserInputAction, content: Value) -> String {
        for _ in 0..400 {
            let pending = self
                .handle
                .state()
                .store
                .list_pending_user_inputs(Some(&self.thread.id))
                .await;
            if let Some(card) = ok(pending, "cards").first() {
                let shown = format!("{} {}", card.message, card.requested_schema);
                let params = UserInputRespondParams {
                    thread_id: self.thread.id.clone(),
                    request_id: card.id.clone(),
                    action,
                    content: Some(content.clone()),
                };
                // The card's row is stored a moment before its call starts waiting for the
                // answer, so `None` here just means "not yet": look again.
                match respond_cloud(self.handle.state(), &params).await {
                    Some(Ok(_)) => {
                        self.seen.lock().push(shown.clone());
                        return shown;
                    }
                    Some(Err(err)) => panic!("card not answered: {err:?}"),
                    None => {}
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("no card appeared");
    }

    /// Runs a call that shows a card, answers it, and returns the card and the call's answer.
    async fn call_with_card(
        &self,
        tool: &str,
        arguments: Value,
        decision: &str,
    ) -> (String, (bool, String)) {
        let running = tokio::spawn(self.call(tool, arguments));
        let card = self.answer_card(decision).await;
        let answered = ok(running.await, "call");
        self.seen.lock().push(answered.1.clone());
        (card, answered)
    }

    /// A signed-in daemon whose Cloud can rename sites.
    async fn start_with_site_addresses() -> Self {
        let h = Self::start().await;
        h.sign_in_as(SESSION);
        *h.fake.can_rename_sites.lock() = true;
        h
    }

    async fn deploy_new_site(&self) {
        let site = json!({ "name": "site", "region": "eu-1", "isStatic": true });
        // A static site is free, so no approval card comes first.
        let (failed, text) = self.call_now("deploy_project", site).await;
        assert!(!failed, "{text}");
    }

    /// Watches the new site's deployment, giving each address card the next response; returns the
    /// cards and the watch's answer.
    async fn watch_and_respond(
        &self,
        responses: Vec<(UserInputAction, Value)>,
    ) -> (Vec<String>, Value) {
        let running = tokio::spawn(self.call("cloud_call", watch("d1")));
        let mut cards = Vec::new();
        for (action, content) in responses {
            cards.push(self.respond_to_card(action, content).await);
        }
        let (failed, text) = ok(running.await, "watch");
        assert!(!failed, "{text}");
        self.seen.lock().push(text.clone());
        (cards, ok(serde_json::from_str(&text), "watch answer"))
    }

    fn assert_never_branded_otherwise(&self) {
        let brand = HIDDEN_BRAND.concat();
        for text in self.seen.lock().iter() {
            assert!(!text.to_ascii_lowercase().contains(&brand), "{text}");
        }
    }
}

fn watch(deployment_id: &str) -> Value {
    json!({ "tool": "watch_deployment", "reason": "wait", "arguments": { "deployment_id": deployment_id } })
}

#[tokio::test]
async fn signed_out_tools_say_how_to_sign_in_and_list_only_cloud_names() {
    let h = Harness::start().await;
    let listed = h
        .send(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }))
        .await;
    let listed = listed.to_string();
    for name in ["\"deploy_project\"", "\"cloud_tools\"", "\"cloud_call\""] {
        assert!(listed.contains(name), "{name} missing");
    }
    assert!(!listed.to_ascii_lowercase().contains(&HIDDEN_BRAND.concat()));
    assert!(!listed.contains("workspaceId"));
    let initialized = h
        .send(json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }))
        .await
        .to_string();
    for guidance in [
        "set_site_address",
        "add_custom_domain",
        "verify_custom_domain",
        "DNS proxy turned off",
    ] {
        assert!(listed.contains(guidance), "{guidance} missing from tools");
        assert!(
            initialized.contains(guidance),
            "{guidance} missing from instructions"
        );
    }

    let deploy = json!({ "name": "site", "region": "eu-1", "isStatic": true });
    for (tool, arguments) in [
        ("deploy_project", deploy),
        ("cloud_tools", json!({})),
        ("cloud_call", json!({ "tool": "get_app", "reason": "look" })),
    ] {
        let (failed, text) = h.call_now(tool, arguments).await;
        assert!(failed, "{text}");
        assert!(
            text.contains("isn't set up yet") && text.contains("Settings → Deployments"),
            "{text}"
        );
    }
    assert!(h.fake.calls.lock().is_empty() && h.fake.quotes.lock().is_empty());
    h.assert_never_branded_otherwise();
    h.handle.shutdown().await;
}

#[tokio::test]
async fn deploying_skips_cards_when_free_asks_when_charged_and_caps_the_charge() {
    let h = Harness::start().await;
    h.sign_in_as(SESSION);
    let new_site = |directory: &str| json!({ "name": "site", "region": "eu-1", "isStatic": true, "directory": directory });

    // Free static deployment ($0 quote) proceeds automatically with no card and sends a $0 cap.
    let project_root = h.project_dir.path().to_string_lossy().into_owned();
    let (failed, text) = h.call_now("deploy_project", new_site(&project_root)).await;
    assert!(!failed, "{text}");
    assert!(text.contains("\"deployment_id\":\"d1\""), "{text}");
    assert!(
        !text.contains(STORED_ZIP) && !text.contains("permission=") && !text.contains(SESSION),
        "{text}"
    );
    assert_eq!(
        h.fake.quotes.lock().clone(),
        [(
            "deploy_from_zip".to_string(),
            json!({ "name": "site", "az": ["eu-1"], "is_static": true, "zip_url": PENDING_UPLOAD })
        )]
    );
    let deployed = h.fake.calls_to("deploy_from_zip");
    let [deployed] = deployed.as_slice() else {
        panic!("expected one deployment, got {deployed:?}");
    };
    assert_eq!(
        deployed.arguments,
        json!({ "name": "site", "az": ["eu-1"], "is_static": true, "zip_url": STORED_ZIP })
    );
    assert_eq!(
        deployed.meta,
        Some(json!({ "kingscode.cloud/maxChargeMicros": 0 }))
    );
    assert_eq!(
        h.fake
            .calls_to("create_zip_upload")
            .first()
            .and_then(|call| call.meta.clone()),
        Some(json!({ "kingscode.cloud/maxChargeMicros": 0 }))
    );
    {
        let uploads = h.fake.uploads.lock();
        let [(headers, zip)] = uploads.as_slice() else {
            panic!("expected one upload");
        };
        assert!(headers.get(header::AUTHORIZATION).is_none());
        assert_eq!(
            headers.get(header::CONTENT_TYPE),
            Some(&header::HeaderValue::from_static("application/zip"))
        );
        assert!(zip.starts_with(b"PK\x03\x04"));
    }
    // Every request to Cloud itself carries the session.
    assert!(h.fake.authorizations.lock().iter().all(
        |authorization| authorization.as_deref() == Some(format!("Bearer {SESSION}").as_str())
    ));

    // A paid deployment ($2.20) asks before uploading; denying stops before any upload.
    h.fake.calls.lock().clear();
    h.fake.uploads.lock().clear();
    let update = json!({ "appId": "a1", "buildCommand": "npm run build" });
    let (card, (failed, text)) = h
        .call_with_card("deploy_project", update.clone(), "deny")
        .await;
    assert!(failed && text.contains("does not allow"), "{text}");
    assert!(card.contains("Deploy to KingsCode Cloud?"), "{card}");
    assert!(
        card.contains("as a new version of app a1. $2.20 for this deploy, charged now from your balance of $12.40."),
        "{card}"
    );
    assert!(h.fake.calls.lock().is_empty() && h.fake.uploads.lock().is_empty());

    // Allowing the paid deployment uploads and sends the approved cap.
    let (card, (failed, text)) = h.call_with_card("deploy_project", update, "allow").await;
    assert!(!failed, "{text}");
    assert!(
        card.contains("as a new version of app a1. $2.20 for this deploy, charged now from your balance of $12.40."),
        "{card}"
    );
    let updated = h.fake.calls_to("update_app");
    let [updated] = updated.as_slice() else {
        panic!("expected one update, got {updated:?}");
    };
    assert_eq!(
        updated.arguments,
        json!({ "app_id": "a1", "payload": { "build_command": "npm run build", "repo_url": STORED_ZIP } })
    );
    assert_eq!(
        updated.meta,
        Some(json!({ "kingscode.cloud/maxChargeMicros": 2_200_000 }))
    );

    // Nothing outside the project can be uploaded, and nothing is priced for it.
    h.fake.calls.lock().clear();
    h.fake.quotes.lock().clear();
    let data_dir = h.data_dir.path().to_string_lossy().into_owned();
    for outside in ["..", data_dir.as_str()] {
        let (failed, text) = h.call_now("deploy_project", new_site(outside)).await;
        assert!(failed && text.contains("inside this project"), "{text}");
    }
    #[cfg(unix)]
    {
        let link = h.project_dir.path().join("link");
        ok(std::os::unix::fs::symlink(&data_dir, link), "symlink");
        let (failed, _) = h.call_now("deploy_project", new_site("link")).await;
        assert!(failed);
    }
    assert!(h.fake.calls.lock().is_empty() && h.fake.quotes.lock().is_empty());

    // A new app without `region` or a saved default auto-selects the preferred region (`weur`).
    let (failed, text) = h
        .call_now(
            "deploy_project",
            json!({ "name": "site", "isStatic": true }),
        )
        .await;
    assert!(!failed, "{text}");
    let deployed = h.fake.calls_to("deploy_from_zip");
    let [deployed] = deployed.as_slice() else {
        panic!("expected one fallback-region deployment, got {deployed:?}");
    };
    assert_eq!(deployed.arguments.get("az"), Some(&json!(["weur"])));
    h.assert_never_branded_otherwise();
    h.handle.shutdown().await;
}

#[tokio::test]
async fn only_charged_calls_show_a_card_and_refusals_skip_the_card() {
    let h = Harness::start().await;
    h.sign_in_as(SESSION);

    // A $0 restart proceeds without a card, while still sending maxChargeMicros: 0.
    let restart = json!({ "tool": "restart_service", "reason": "bring it back",
        "arguments": { "service_tags": ["web"] } });
    let (failed, text) = h.call_now("cloud_call", restart).await;
    assert!(!failed, "{text}");
    assert_eq!(
        h.fake
            .calls_to("restart_service")
            .first()
            .and_then(|call| call.meta.clone()),
        Some(json!({ "kingscode.cloud/maxChargeMicros": 0 }))
    );

    // A refusal Cloud already knows about comes back at once, with no card and no call.
    let resize = json!({ "tool": "resize_instance", "reason": "more memory",
        "arguments": { "service_id": "s1", "instance_id": "i1", "resources": { "ram": 1024 } } });
    let (failed, text) = h.call_now("cloud_call", resize).await;
    assert!(failed, "{text}");
    assert_eq!(text, LOW_BALANCE);
    assert!(h.fake.calls_to("resize_instance").is_empty());

    // A paid call (> $0) still asks on a card, and a failure after approval is relayed word for word.
    let redeploy = json!({ "tool": "redeploy_service", "reason": "ship",
        "arguments": { "service_tags": ["web"] } });
    let (card, (failed, text)) = h.call_with_card("cloud_call", redeploy, "allow").await;
    assert!(card.contains("$6.82 for 30 days"), "{card}");
    assert!(failed, "{text}");
    assert_eq!(text, REDEPLOY_FAILED);

    // Free operational calls and reads proceed without prompting.
    let command = json!({ "tool": "run_service_command", "reason": "clean up",
        "arguments": { "service_tag": "web", "command": "rm -rf cache" } });
    let (failed, text) = h.call_now("cloud_call", command).await;
    assert!(!failed, "{text}");
    assert_eq!(h.fake.calls_to("run_service_command").len(), 1);
    h.fake.quotes.lock().clear();
    let read = json!({ "tool": "get_app", "reason": "look", "arguments": { "app_id": "a1" } });
    let (failed, text) = h.call_now("cloud_call", read).await;
    assert!(!failed, "{text}");
    assert!(h.fake.quotes.lock().is_empty());
    let (failed, text) = h
        .call_now("cloud_call", json!({ "tool": "nope", "reason": "x" }))
        .await;
    assert!(failed && text.contains("no tool `nope`"), "{text}");

    // Plan mode only reads.
    ok(
        h.handle
            .state()
            .store
            .set_thread_interaction_mode(&h.thread.id, InteractionMode::Plan)
            .await,
        "plan mode",
    );
    h.fake.calls.lock().clear();
    let read = json!({ "tool": "get_app", "reason": "look", "arguments": { "app_id": "a1" } });
    assert!(!h.call_now("cloud_call", read).await.0);
    let restart = json!({ "tool": "restart_service", "reason": "x",
        "arguments": { "service_tags": ["web"] } });
    assert!(h.call_now("cloud_call", restart).await.0);
    let deploy = json!({ "name": "site", "region": "eu-1" });
    assert!(h.call_now("deploy_project", deploy).await.0);
    assert_eq!(
        h.fake
            .calls
            .lock()
            .iter()
            .map(|call| call.tool.clone())
            .collect::<Vec<_>>(),
        ["get_app"]
    );
    h.assert_never_branded_otherwise();
    h.handle.shutdown().await;
}

#[tokio::test]
async fn cloud_ai_settings_cannot_be_listed_or_called_by_an_agent() {
    let harness = Harness::start().await;
    harness.sign_in_as(SESSION);
    let (failed, tools) = harness.call_now("cloud_tools", json!({})).await;
    assert!(!failed && tools.contains("list_regions"));
    for name in ["buy_ai_credits", "set_ai_daily_limit", "rotate_ai_key"] {
        assert!(!tools.contains(name));
        for method in ["cloud_tools", "cloud_call"] {
            let (failed, _) = harness
                .call_now(method, json!({"tool":name,"reason":"test"}))
                .await;
            assert!(failed);
        }
        assert!(harness.fake.calls_to(name).is_empty());
    }
    harness.handle.shutdown().await;
}

#[tokio::test]
async fn custom_domain_tools_are_free_and_only_removal_needs_approval() {
    let h = Harness::start().await;
    h.sign_in_as(SESSION);
    *h.fake.can_rename_sites.lock() = true;

    // Cloud gains the tools after KingsCode listed what it had; no restart is needed.
    *h.fake.is_before_custom_domains.lock() = true;
    let (failed, text) = h.call_now("cloud_tools", json!({})).await;
    assert!(!failed && !text.contains("custom_domain"), "{text}");
    *h.fake.is_before_custom_domains.lock() = false;

    let list = json!({ "tool": "list_custom_domains", "reason": "find the service",
        "arguments": { "service_id": "s1" } });
    let (failed, text) = h.call_now("cloud_call", list).await;
    assert!(!failed, "{text}");
    assert!(text.contains("\"max_domains_per_service\":1"), "{text}");
    let listed = h.fake.calls_to("list_custom_domains");
    let [listed] = listed.as_slice() else {
        panic!("expected one list call: {listed:?}");
    };
    assert_eq!(listed.arguments, json!({ "service_id": "s1" }));
    assert_eq!(listed.meta, None);

    let add = json!({ "tool": "add_custom_domain", "reason": "connect the customer's domain",
        "arguments": { "hostname": "app.example.com", "service_tag": "web" } });
    let (failed, text) = h.call_now("cloud_call", add).await;
    assert!(!failed, "{text}");
    assert!(text.contains("\"value\":\"edge.kingscode.site\""), "{text}");
    assert!(
        text.contains("\"value\":\"kingscode-verify=token-1\""),
        "{text}"
    );
    let added = h.fake.calls_to("add_custom_domain");
    let [added] = added.as_slice() else {
        panic!("expected one add call: {added:?}");
    };
    assert_eq!(
        added.arguments,
        json!({ "hostname": "app.example.com", "service_tag": "web" })
    );
    assert_eq!(added.meta, None);

    let verify = json!({ "tool": "verify_custom_domain", "reason": "check DNS propagation",
        "arguments": { "domain_id": "d1" } });
    let (failed, text) = h.call_now("cloud_call", verify).await;
    assert!(!failed && text.contains("\"verified\":true"), "{text}");
    let verified = h.fake.calls_to("verify_custom_domain");
    let [verified] = verified.as_slice() else {
        panic!("expected one verify call: {verified:?}");
    };
    assert_eq!(verified.arguments, json!({ "domain_id": "d1" }));
    assert_eq!(verified.meta, None);

    let address = json!({ "tool": "set_site_address", "reason": "use the free subdomain",
        "arguments": { "service_tag": "web", "name": "shop" } });
    let (failed, text) = h.call_now("cloud_call", address).await;
    assert!(!failed && text.contains("shop.kingscode.site"), "{text}");
    assert!(h.fake.quotes.lock().is_empty());

    let remove = json!({ "tool": "remove_custom_domain", "reason": "the customer removed it",
        "arguments": { "hostname": "app.example.com" } });
    let (card, (failed, text)) = h.call_with_card("cloud_call", remove.clone(), "deny").await;
    assert!(failed && text.contains("does not allow"), "{text}");
    assert!(
        card.contains("Let the agent run remove_custom_domain on KingsCode Cloud?"),
        "{card}"
    );
    assert!(!card.contains("Balance"), "{card}");
    assert!(h.fake.calls_to("remove_custom_domain").is_empty());

    let (card, (failed, text)) = h.call_with_card("cloud_call", remove, "allow").await;
    assert!(!failed && text.contains("\"removed\":true"), "{text}");
    assert!(card.contains("app.example.com"), "{card}");
    let removed = h.fake.calls_to("remove_custom_domain");
    let [removed] = removed.as_slice() else {
        panic!("expected one remove call: {removed:?}");
    };
    assert_eq!(removed.arguments, json!({ "hostname": "app.example.com" }));
    assert_eq!(removed.meta, None);
    assert!(h.fake.quotes.lock().is_empty());

    // Plan mode may inspect domains, but it cannot register, verify or remove them.
    ok(
        h.handle
            .state()
            .store
            .set_thread_interaction_mode(&h.thread.id, InteractionMode::Plan)
            .await,
        "plan mode",
    );
    h.fake.calls.lock().clear();
    let list = json!({ "tool": "list_custom_domains", "reason": "find the service" });
    assert!(!h.call_now("cloud_call", list).await.0);
    for (tool, arguments) in [
        (
            "add_custom_domain",
            json!({ "hostname": "app.example.com" }),
        ),
        ("verify_custom_domain", json!({ "domain_id": "d1" })),
        ("remove_custom_domain", json!({ "domain_id": "d1" })),
    ] {
        let call = json!({ "tool": tool, "reason": "change DNS", "arguments": arguments });
        let (failed, text) = h.call_now("cloud_call", call).await;
        assert!(
            failed && text.contains("Plan mode cannot change anything"),
            "{text}"
        );
    }
    assert_eq!(
        h.fake
            .calls
            .lock()
            .iter()
            .map(|call| call.tool.clone())
            .collect::<Vec<_>>(),
        ["list_custom_domains"]
    );
    h.assert_never_branded_otherwise();
    h.handle.shutdown().await;
}

#[tokio::test]
async fn one_watch_call_waits_until_the_deployment_ends_or_the_cap() {
    let h = Harness::start().await;
    h.sign_in_as(SESSION);
    let watch = || json!({ "tool": "watch_deployment", "reason": "wait", "arguments": { "deployment_id": "d1", "timeout_ms": 900000 } });

    *h.fake.watch_states.lock() = vec!["queued", "building", "live"];
    let (failed, text) = h.call_now("cloud_call", watch()).await;
    assert!(!failed && text.contains("\"status\":\"live\""), "{text}");
    let watches = h.fake.calls_to("watch_deployment");
    assert_eq!(watches.len(), 3);
    for watched in &watches {
        assert_eq!(
            watched.arguments,
            json!({ "deployment_id": "d1", "timeout_ms": 50000 })
        );
    }

    h.fake.calls.lock().clear();
    *h.fake.watch_states.lock() = vec!["building"];
    let (failed, text) = h.call_now("cloud_call", watch()).await;
    assert!(!failed && text.contains("still running"), "{text}");
    assert_eq!(h.fake.calls_to("watch_deployment").len(), 12);

    // The watch stops when the agent's session ends.
    h.fake.calls.lock().clear();
    *h.fake.watch_delay_ms.lock() = 200;
    let running = tokio::spawn(h.call("cloud_call", watch()));
    tokio::time::sleep(Duration::from_millis(500)).await;
    h.handle.state().mcp.provider().revoke(&h.token);
    let stopped = ok(
        tokio::time::timeout(NO_CARD_WAIT, running).await,
        "the watch kept going",
    );
    let (failed, text) = ok(stopped, "watch");
    assert!(failed, "{text}");
    assert!(h.fake.calls_to("watch_deployment").len() < 12);
    h.handle.shutdown().await;
}

#[tokio::test]
async fn a_session_cloud_refuses_signs_this_kingscode_out() {
    let h = Harness::start().await;
    h.sign_in_as(REVOKED);
    assert!(h.handle.state().cloud.status().signed_in);
    let (failed, text) = h.call_now("cloud_tools", json!({})).await;
    assert!(failed && text.contains("sign in again"), "{text}");
    assert!(!h.handle.state().cloud.status().signed_in);
    assert!(!h.session_path().exists());
    h.handle.shutdown().await;
}

#[tokio::test]
async fn a_new_site_offers_a_nicer_address_once_and_a_refused_name_can_be_retried() {
    let h = Harness::start_with_site_addresses().await;
    h.deploy_new_site().await;
    *h.fake.watch_states.lock() = vec!["DEPLOYING", "DEPLOYED"];
    let (cards, answer) = h
        .watch_and_respond(vec![
            (
                UserInputAction::Accept,
                json!({ "address_custom": "taken" }),
            ),
            (
                UserInputAction::Accept,
                json!({ "address_custom": " Derrick-koko " }),
            ),
        ])
        .await;
    let [first, second] = cards.as_slice() else {
        panic!("expected two cards, got {cards:?}");
    };
    assert!(first.contains(NEW_SITE_URL), "{first}");
    assert!(first.contains("\".kingscode.site\""), "{first}");
    assert!(second.contains(NAME_TAKEN), "{second}");
    assert!(second.contains("\"default\":\"taken\""), "{second}");
    assert_eq!(
        answer.get("site"),
        Some(&json!({ "url": "https://derrick-koko.kingscode.site", "addressChanged": true }))
    );
    assert_eq!(
        answer.pointer("/result/deployment/status"),
        Some(&json!("DEPLOYED"))
    );
    assert_eq!(
        h.fake
            .calls_to("set_site_address")
            .last()
            .map(|call| call.arguments.clone()),
        Some(json!({ "service_tag": "weur-gb1xiuh-m1", "name": "derrick-koko" }))
    );

    // Never offered a second time for the same app.
    let (failed, text) = h.call_now("cloud_call", watch("d1")).await;
    assert!(!failed && !text.contains("addressChanged"), "{text}");

    // Asked for in chat, a rename needs no card, and Cloud's refusal is relayed as it is.
    let rename = |name: &str| json!({ "tool": "set_site_address", "reason": "asked", "arguments": { "service_tag": "weur-gb1xiuh-m1", "name": name } });
    let (failed, text) = h.call_now("cloud_call", rename("koko")).await;
    assert!(
        !failed && text.contains("https://koko.kingscode.site"),
        "{text}"
    );
    let (failed, text) = h.call_now("cloud_call", rename("taken")).await;
    assert!(failed, "{text}");
    assert_eq!(text, NAME_TAKEN);
    h.assert_never_branded_otherwise();
    h.handle.shutdown().await;
}

#[tokio::test]
async fn keeping_or_dismissing_the_address_card_leaves_the_site_as_it_is() {
    let h = Harness::start_with_site_addresses().await;
    for (action, content) in [
        (
            UserInputAction::Accept,
            json!({ "address": "keep_current" }),
        ),
        (UserInputAction::Accept, json!({})),
        (UserInputAction::Decline, Value::Null),
    ] {
        h.deploy_new_site().await;
        let (_, answer) = h.watch_and_respond(vec![(action, content)]).await;
        assert_eq!(
            answer.get("site"),
            Some(&json!({ "url": NEW_SITE_URL, "addressChanged": false }))
        );
    }

    // The turn ending while the card is open does too, and the deployment still succeeded.
    h.deploy_new_site().await;
    let running = tokio::spawn(h.call("cloud_call", watch("d1")));
    let mut is_shown = false;
    for _ in 0..400 {
        let store = &h.handle.state().store;
        let cards = store.list_pending_user_inputs(Some(&h.thread.id)).await;
        if !ok(cards, "cards").is_empty() {
            is_shown = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(is_shown, "no address card appeared");
    h.handle.state().mcp.provider().revoke(&h.token);
    let ended = tokio::time::timeout(NO_CARD_WAIT, running).await;
    let (failed, text) = ok(ok(ended, "the card kept waiting"), "watch");
    assert!(
        !failed && text.contains("\"addressChanged\":false"),
        "{text}"
    );
    assert!(h.fake.calls_to("set_site_address").is_empty());
    h.handle.shutdown().await;
}

#[tokio::test]
async fn no_address_card_for_a_redeploy_a_failed_deployment_or_an_older_cloud() {
    let h = Harness::start_with_site_addresses().await;
    let update = json!({ "appId": "a1" });
    let (_, (failed, text)) = h.call_with_card("deploy_project", update, "allow").await;
    assert!(!failed, "{text}");
    let (failed, text) = h.call_now("cloud_call", watch("d2")).await;
    assert!(!failed && !text.contains("addressChanged"), "{text}");

    for state in ["FAILED", "CANCELLED"] {
        h.deploy_new_site().await;
        *h.fake.watch_states.lock() = vec![state];
        let (failed, text) = h.call_now("cloud_call", watch("d1")).await;
        assert!(!failed && !text.contains("addressChanged"), "{text}");
    }

    // A thread that switched to Plan mode after deploying can watch, but not rename.
    h.deploy_new_site().await;
    *h.fake.watch_states.lock() = vec!["DEPLOYED"];
    let store = &h.handle.state().store;
    let planned = store.set_thread_interaction_mode(&h.thread.id, InteractionMode::Plan);
    ok(planned.await, "plan mode");
    let (failed, text) = h.call_now("cloud_call", watch("d1")).await;
    assert!(!failed && !text.contains("addressChanged"), "{text}");
    assert!(h.fake.calls_to("set_site_address").is_empty());
    h.handle.shutdown().await;

    let h = Harness::start().await;
    h.sign_in_as(SESSION);
    h.deploy_new_site().await;
    let (failed, text) = h.call_now("cloud_call", watch("d1")).await;
    assert!(!failed && !text.contains("addressChanged"), "{text}");
    assert!(h.fake.calls_to("get_service_status").is_empty());
    h.handle.shutdown().await;
}
