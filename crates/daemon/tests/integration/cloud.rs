//! Signing in to KingsCode Cloud and the account calls, against a stand-in for Cloud that records
//! what reaches it.

use std::collections::HashMap;
use std::fmt::Debug;
use std::sync::Arc;

use axum::Router;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use kingscode_agents::cloud_ai::{CloudAi, CloudAiCatalog, CloudAiKeyError};
use kingscode_daemon::cloud::Cloud;
use kingscode_protocol::CloudSignInResult;
use kingscode_protocol::{CloudBuyAiCreditsParams, CloudSetAiDailyLimitParams};
use serde_json::{Value, json};
use tokio::net::TcpListener;

const GITHUB_TOKEN: &str = "kcs_github_session";
const TWO_FACTOR_TOKEN: &str = "kcs_two_factor_session";
const REVOKED_TOKEN: &str = "kcs_revoked_session";
const DEVICE_LABEL: &str = "KingsCode on test-box";

fn ok<T, E: Debug>(result: Result<T, E>, context: &str) -> T {
    match result {
        Ok(value) => value,
        Err(err) => panic!("{context}: {err:?}"),
    }
}

#[derive(Default)]
struct FakeCloud {
    polls: parking_lot::Mutex<usize>,
    offers_ai: parking_lot::Mutex<bool>,
    hold_key: parking_lot::Mutex<bool>,
    /// How long new AI tokens last, in seconds, instead of the usual 1800.
    token_seconds: parking_lot::Mutex<Option<u64>>,
    /// The client, version and device headers of each request for an AI token.
    token_headers: parking_lot::Mutex<Vec<[Option<String>; 3]>>,
    key_requested: tokio::sync::Notify,
    release_key: tokio::sync::Notify,
    write_status: parking_lot::Mutex<Option<StatusCode>>,
    /// What each `tools/call` answers, by tool name.
    tool_answers: parking_lot::Mutex<HashMap<String, Value>>,
    refusal: parking_lot::Mutex<Option<String>>,
    /// Every request, as `(path, Authorization header, body)`.
    requests: parking_lot::Mutex<Vec<(String, Option<String>, Value)>>,
}

impl FakeCloud {
    fn record(&self, path: &str, headers: &HeaderMap, body: &str) {
        let authorization = headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        let body = match serde_json::from_str(body) {
            Ok(body) => body,
            Err(_) => Value::Null,
        };
        self.requests
            .lock()
            .push((path.to_string(), authorization, body));
    }

    fn requests_to(&self, path: &str) -> Vec<(Option<String>, Value)> {
        self.requests
            .lock()
            .iter()
            .filter(|(seen, _, _)| seen == path)
            .map(|(_, authorization, body)| (authorization.clone(), body.clone()))
            .collect()
    }
}

fn error(status: StatusCode, code: &str, message: &str) -> Response {
    let body = json!({ "error": { "code": code, "message": message } });
    (status, body.to_string()).into_response()
}

fn signed_in(token: &str) -> Response {
    json!({ "token": token, "user": { "email": "ada@example.com" } })
        .to_string()
        .into_response()
}

async fn device(State(fake): State<Arc<FakeCloud>>, headers: HeaderMap, body: String) -> Response {
    fake.record("/v1/auth/github/device", &headers, &body);
    json!({
        "request_id": "device-1",
        "user_code": "ABCD-1234",
        "verification_uri": "https://github.com/login/device",
        "interval": 1,
        "expires_in": 900,
    })
    .to_string()
    .into_response()
}

async fn poll(State(fake): State<Arc<FakeCloud>>, headers: HeaderMap, body: String) -> Response {
    fake.record("/v1/auth/github/poll", &headers, &body);
    let polls = {
        let mut polls = fake.polls.lock();
        *polls += 1;
        *polls
    };
    match polls {
        1 => json!({ "status": "pending" }).to_string().into_response(),
        2 => json!({ "status": "slow_down", "interval": 7 })
            .to_string()
            .into_response(),
        _ => signed_in(GITHUB_TOKEN),
    }
}

async fn email_start(
    State(fake): State<Arc<FakeCloud>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    fake.record("/v1/auth/email/start", &headers, &body);
    json!({ "request_id": "email-1", "expires_in_seconds": 600 })
        .to_string()
        .into_response()
}

async fn email_verify(
    State(fake): State<Arc<FakeCloud>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    fake.record("/v1/auth/email/verify", &headers, &body);
    let request: Value = ok(serde_json::from_str(&body), "verify body");
    if request.get("code") != Some(&json!("123456")) {
        return error(
            StatusCode::BAD_REQUEST,
            "invalid_code",
            "That code is wrong.",
        );
    }
    let challenge = json!({ "status": "two_factor_required", "challenge_id": "challenge-1" });
    (StatusCode::ACCEPTED, challenge.to_string()).into_response()
}

async fn two_factor(
    State(fake): State<Arc<FakeCloud>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    fake.record("/v1/auth/2fa/verify", &headers, &body);
    let request: Value = ok(serde_json::from_str(&body), "2fa body");
    if request.get("challenge_id") == Some(&json!("challenge-1"))
        && request.get("code") == Some(&json!("654321"))
    {
        return signed_in(TWO_FACTOR_TOKEN);
    }
    error(
        StatusCode::BAD_REQUEST,
        "invalid_code",
        "That code is wrong.",
    )
}

async fn me(State(fake): State<Arc<FakeCloud>>, headers: HeaderMap) -> Response {
    fake.record("/v1/me", &headers, "");
    if headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        == Some(format!("Bearer {REVOKED_TOKEN}").as_str())
    {
        return error(StatusCode::UNAUTHORIZED, "unauthorized", "Sign in again.");
    }
    json!({
        "user": { "email": "ada@example.com", "github_login": "ada" },
        "features": if *fake.offers_ai.lock() { vec!["ai"] } else { Vec::new() },
        "accounts": [{ "plan": "payg", "balance_micros": 12_400_000, "is_suspended": false }],
    })
    .to_string()
    .into_response()
}

async fn top_up(State(fake): State<Arc<FakeCloud>>, headers: HeaderMap, body: String) -> Response {
    fake.record("/v1/wallet/topups", &headers, &body);
    json!({
        "reference": "topup-1",
        "checkout_url": "https://checkout.example.com/pay/topup-1",
        "amount_kobo": 1_000_000,
        "total_kobo": 1_015_000,
        "usd_micros": 6_250_000,
        "ngn_per_usd": 1600,
    })
    .to_string()
    .into_response()
}

async fn logout(State(fake): State<Arc<FakeCloud>>, headers: HeaderMap, body: String) -> Response {
    fake.record("/v1/auth/logout", &headers, &body);
    json!({}).to_string().into_response()
}

struct Harness {
    data_dir: tempfile::TempDir,
    cloud: Cloud,
    fake: Arc<FakeCloud>,
}

impl Harness {
    async fn start() -> Self {
        let fake = Arc::new(FakeCloud::default());
        let listener = ok(TcpListener::bind("127.0.0.1:0").await, "bind fake");
        let address = ok(listener.local_addr(), "fake address");
        let app = Router::new()
            .route("/v1/auth/github/device", post(device))
            .route("/v1/auth/github/poll", post(poll))
            .route("/v1/auth/email/start", post(email_start))
            .route("/v1/auth/email/verify", post(email_verify))
            .route("/v1/auth/2fa/verify", post(two_factor))
            .route("/v1/auth/logout", post(logout))
            .route("/v1/me", get(me))
            .route("/v1/ai/token", post(ai_token))
            .route("/v1/ai/models", get(ai_models))
            .route("/v1/ai/credits", get(ai_credits).post(ai_write))
            .route("/v1/ai/limit", post(ai_write))
            .route("/v1/wallet/topups", post(top_up))
            .route("/v1/mcp", post(mcp))
            .route("/v1/mcp/quote", post(quote))
            .with_state(Arc::clone(&fake));
        tokio::spawn(async move { axum::serve(listener, app).await });
        let data_dir = ok(tempfile::tempdir(), "data dir");
        let cloud = Cloud::new(
            data_dir.path(),
            format!("http://{address}"),
            DEVICE_LABEL.to_string(),
        );
        Self {
            data_dir,
            cloud,
            fake,
        }
    }

    /// The session file's contents, if one is saved.
    fn saved_session(&self) -> Option<String> {
        std::fs::read_to_string(self.data_dir.path().join("kingscode-cloud-token")).ok()
    }

    fn save_session(&self, token: &str) {
        ok(
            std::fs::write(self.data_dir.path().join("kingscode-cloud-token"), token),
            "write session",
        );
    }
}

#[tokio::test]
async fn github_sign_in_waits_slows_down_then_saves_the_session_privately() {
    let harness = Harness::start().await;
    let started = ok(harness.cloud.sign_in_github().await, "start");
    assert_eq!(started.user_code, "ABCD-1234");
    assert_eq!(started.interval_seconds, 1);
    // Cloud's request ID never reaches clients.
    assert_ne!(started.attempt_id, "device-1");

    assert_eq!(
        harness.cloud.poll(&started.attempt_id).await,
        CloudSignInResult::Pending {
            interval_seconds: 1
        }
    );
    assert_eq!(
        harness.cloud.poll(&started.attempt_id).await,
        CloudSignInResult::Pending {
            interval_seconds: 7
        }
    );
    assert_eq!(
        harness.cloud.poll(&started.attempt_id).await,
        CloudSignInResult::SignedIn
    );
    assert_eq!(harness.saved_session().as_deref(), Some(GITHUB_TOKEN));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let path = harness.data_dir.path().join("kingscode-cloud-token");
        let mode = ok(std::fs::metadata(path), "session metadata")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    // The session is in no answer a client sees.
    let status = harness.cloud.status();
    assert!(status.signed_in);
    let status_json = ok(serde_json::to_string(&status), "status json");
    assert!(!status_json.contains(GITHUB_TOKEN));

    // Each poll names this computer and Cloud's request.
    for (authorization, body) in harness.fake.requests_to("/v1/auth/github/poll") {
        assert_eq!(authorization, None);
        assert_eq!(body.get("request_id"), Some(&json!("device-1")));
        assert_eq!(body.get("device_label"), Some(&json!(DEVICE_LABEL)));
    }

    // A finished sign-in cannot be used again.
    assert!(matches!(
        harness.cloud.poll(&started.attempt_id).await,
        CloudSignInResult::Failed { .. }
    ));
}

#[tokio::test]
async fn email_sign_in_takes_a_retyped_code_then_an_authenticator_code() {
    let harness = Harness::start().await;
    let started = ok(
        harness.cloud.sign_in_email(" ada@example.com ").await,
        "start",
    );
    assert!(harness.cloud.sign_in_email("not an address").await.is_err());

    assert_eq!(
        harness
            .cloud
            .verify_email(&started.attempt_id, "000000")
            .await,
        CloudSignInResult::Failed {
            message: "That code is wrong.".to_string()
        }
    );
    let challenge = harness
        .cloud
        .verify_email(&started.attempt_id, "123456")
        .await;
    let CloudSignInResult::TwoFactorRequired { attempt_id } = challenge else {
        panic!("expected a two-factor step, got {challenge:?}");
    };
    assert_ne!(attempt_id, "challenge-1");
    assert_eq!(harness.saved_session(), None);

    assert_eq!(
        harness.cloud.verify_two_factor(&attempt_id, "654321").await,
        CloudSignInResult::SignedIn
    );
    assert_eq!(harness.saved_session().as_deref(), Some(TWO_FACTOR_TOKEN));
    let starts = harness.fake.requests_to("/v1/auth/email/start");
    assert_eq!(starts.len(), 1);
    assert_eq!(
        starts.first().map(|(_, body)| body.clone()),
        Some(json!({ "email": "ada@example.com" }))
    );
}

#[tokio::test]
async fn the_account_top_ups_and_sign_out_carry_the_session_to_cloud_only() {
    let harness = Harness::start().await;
    assert_eq!(ok(harness.cloud.account().await, "signed out"), None);
    assert!(harness.cloud.top_up(1_000_000).await.is_err());

    harness.save_session(GITHUB_TOKEN);
    let bearer = Some(format!("Bearer {GITHUB_TOKEN}"));
    let Some(account) = ok(harness.cloud.account().await, "account") else {
        panic!("expected an account");
    };
    assert_eq!(account.email.as_deref(), Some("ada@example.com"));
    assert_eq!(account.login.as_deref(), Some("ada"));
    assert_eq!(account.balance_micros, 12_400_000);

    assert!(harness.cloud.top_up(100_000).await.is_err());
    assert!(harness.cloud.top_up(60_000_000).await.is_err());
    let top_up = ok(harness.cloud.top_up(1_000_000).await, "top up");
    assert_eq!(
        top_up.checkout_url,
        "https://checkout.example.com/pay/topup-1"
    );
    assert_eq!(top_up.total_kobo, 1_015_000);
    assert_eq!(
        harness.fake.requests_to("/v1/wallet/topups"),
        [(bearer.clone(), json!({ "amount_kobo": 1_000_000 }))]
    );

    ok(harness.cloud.sign_out().await, "sign out");
    assert!(!harness.cloud.status().signed_in);
    assert_eq!(harness.saved_session(), None);
    assert_eq!(
        harness
            .fake
            .requests_to("/v1/auth/logout")
            .into_iter()
            .map(|(authorization, _)| authorization)
            .collect::<Vec<_>>(),
        [bearer]
    );
}

#[tokio::test]
async fn a_session_revoked_on_the_dashboard_signs_this_kingscode_out() {
    let harness = Harness::start().await;
    harness.save_session(REVOKED_TOKEN);
    assert!(harness.cloud.status().signed_in);
    assert_eq!(ok(harness.cloud.account().await, "account"), None);
    assert!(!harness.cloud.status().signed_in);
    assert_eq!(harness.saved_session(), None);
}

const ACCOUNT: &str = "be2aa436-c567-47ab-b21b-a4bc446ad15a";
const PURCHASE: &str = "a5cb4567-61d4-459d-a144-40e0bd6e87fa";

/// The `number`th AI token the stand-in issues.
fn token(number: usize) -> String {
    format!("kcat_{number:064x}")
}

async fn ai_token(State(fake): State<Arc<FakeCloud>>, headers: HeaderMap) -> Response {
    fake.record("/v1/ai/token", &headers, "");
    fake.token_headers.lock().push(
        [
            "x-kingscode-client",
            "x-kingscode-version",
            "x-kingscode-device",
        ]
        .map(|name| {
            headers
                .get(name)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string)
        }),
    );
    if headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        == Some(format!("Bearer {REVOKED_TOKEN}").as_str())
    {
        return error(StatusCode::UNAUTHORIZED, "unauthorized", "Sign in again.");
    }
    if *fake.hold_key.lock() {
        fake.key_requested.notify_one();
        fake.release_key.notified().await;
    }
    let number = fake.requests_to("/v1/ai/token").len();
    let seconds = match *fake.token_seconds.lock() {
        Some(seconds) => seconds,
        None => 1800,
    };
    axum::Json(json!({"token": token(number), "expires_in_seconds": seconds})).into_response()
}

async fn ai_models(State(fake): State<Arc<FakeCloud>>, headers: HeaderMap) -> axum::Json<Value> {
    fake.record("/v1/ai/models", &headers, "");
    axum::Json(json!([
        {"id":"small","name":"Small","created":1,"context_length":1000,
         "input_per_million_micros":10,"output_per_million_micros":20},
        {"id":"missing-price","context_length":1000,"input_per_million_micros":1},
        {"id":"large","name":"Large","created":2,"context_length":5000,
         "input_per_million_micros":100,"output_per_million_micros":200,
         "max_output_tokens":400,"supports_tools":true,"supports_images":true,
         "reasoning_efforts":["low","high"],"default_reasoning_effort":"low",
         "cache_read_per_million_micros":5,"cache_write_per_million_micros":null,
         "recommended":true}
    ]))
}

async fn ai_credits(State(fake): State<Arc<FakeCloud>>, headers: HeaderMap) -> axum::Json<Value> {
    fake.record("/v1/ai/credits", &headers, "");
    axum::Json(json!({
        "account_id": ACCOUNT, "wallet_micros": 5000000, "balance_micros": 2000000,
        "spent_today_micros": 123, "daily_limit_micros": 100000, "pending_micros":23,
        "month_to_date":[{"model":"small","input_tokens":10,"output_tokens":20,"cost_micros":100}],
        "purchase_id": PURCHASE, "token": token(1)
    }))
}

async fn ai_write(
    State(fake): State<Arc<FakeCloud>>,
    uri: axum::http::Uri,
    headers: HeaderMap,
    body: String,
) -> Response {
    fake.record(uri.path(), &headers, &body);
    match *fake.write_status.lock() {
        Some(status) => error(status, "ai_denied", "Denied"),
        None => StatusCode::NO_CONTENT.into_response(),
    }
}

#[tokio::test]
async fn cloud_ai_token_stays_in_memory_and_is_replaced_once_for_concurrent_callers() {
    let harness = Harness::start().await;
    let cloud = &harness.cloud;
    assert!(matches!(
        cloud.key(None).await,
        Err(CloudAiKeyError::SignedOut)
    ));
    harness.save_session(GITHUB_TOKEN);
    // The key an earlier version saved is deleted, never sent.
    let old_key = harness.data_dir.path().join("kingscode-cloud-ai-key");
    let save_old_key = || ok(std::fs::write(&old_key, "kcai_old"), "old key");
    save_old_key();
    let keys = futures_util::future::join_all((0..10).map(|_| cloud.key(None))).await;
    assert!(
        keys.iter()
            .all(|key| matches!(key, Ok(key) if *key == token(1)))
    );
    assert_eq!(cloud.key(None).await, Ok(token(1)));
    assert_eq!(cloud.refresh_key(token(1)).await, Ok(token(1)));
    assert!(!old_key.exists());
    assert_eq!(harness.fake.requests_to("/v1/ai/token").len(), 1);
    for _ in 0..2 {
        assert_eq!(cloud.key(Some(token(1))).await, Ok(token(2)));
    }
    // A turn still holding the replaced token moves to the current one.
    assert_eq!(cloud.refresh_key(token(1)).await, Ok(token(2)));
    for entry in ok(std::fs::read_dir(harness.data_dir.path()), "data folder") {
        let path = ok(entry, "entry").path();
        if path.is_file() {
            assert!(!ok(std::fs::read_to_string(&path), "saved file").contains("kcat_"));
        }
    }
    assert_eq!(harness.fake.requests_to("/v1/ai/token").len(), 2);

    *harness.fake.polls.lock() = 2;
    save_old_key();
    let started = ok(cloud.sign_in_github().await, "start");
    assert_eq!(
        cloud.poll(&started.attempt_id).await,
        CloudSignInResult::SignedIn
    );
    assert!(!old_key.exists());
    // A request from before the new sign-in must not get the new session's token.
    for result in [
        cloud.key(Some(token(2))).await,
        cloud.refresh_key(token(2)).await,
    ] {
        assert!(matches!(result, Err(CloudAiKeyError::Failed(_))));
    }
    assert_eq!(harness.fake.requests_to("/v1/ai/token").len(), 2);
    assert_eq!(cloud.key(None).await, Ok(token(3)));
    save_old_key();
    ok(cloud.sign_out().await, "sign out");
    assert!(!old_key.exists());
    assert_eq!(
        cloud.refresh_key(token(3)).await,
        Err(CloudAiKeyError::SignedOut)
    );
    harness.save_session(REVOKED_TOKEN);
    assert!(matches!(
        cloud.key(None).await,
        Err(CloudAiKeyError::SignedOut)
    ));
    assert!(harness.saved_session().is_none());
}

#[tokio::test]
async fn sign_out_deletes_the_session_when_the_ai_key_is_stuck() {
    let harness = Harness::start().await;
    harness.save_session(GITHUB_TOKEN);
    ok(
        std::fs::create_dir(harness.data_dir.path().join("kingscode-cloud-ai-key")),
        "stuck key",
    );
    assert!(harness.cloud.sign_out().await.is_err());
    assert!(harness.saved_session().is_none());
}

#[tokio::test]
async fn cloud_ai_late_key_is_discarded_after_sign_out() {
    let harness = Harness::start().await;
    harness.save_session(GITHUB_TOKEN);
    *harness.fake.hold_key.lock() = true;
    let sign_out = async {
        harness.fake.key_requested.notified().await;
        ok(harness.cloud.sign_out().await, "sign out");
        harness.fake.release_key.notify_one();
    };
    let (result, ()) = tokio::join!(harness.cloud.key(None), sign_out);
    assert!(result.is_err());
    // Not kept for the next sign-in either.
    *harness.fake.hold_key.lock() = false;
    harness.save_session(TWO_FACTOR_TOKEN);
    assert_eq!(harness.cloud.key(None).await, Ok(token(2)));
}

#[tokio::test]
async fn cloud_ai_token_is_replaced_shortly_before_it_expires() {
    let harness = Harness::start().await;
    let cloud = &harness.cloud;
    harness.save_session(GITHUB_TOKEN);
    *harness.fake.token_seconds.lock() = Some(60);
    assert_eq!(cloud.key(None).await, Ok(token(1)));
    *harness.fake.token_seconds.lock() = None;
    assert_eq!(cloud.refresh_key(token(1)).await, Ok(token(2)));
    assert_eq!(cloud.key(None).await, Ok(token(2)));
    assert_eq!(harness.fake.requests_to("/v1/ai/token").len(), 2);
}

#[tokio::test]
async fn cloud_ai_device_id_survives_a_restart_and_a_sign_out() {
    let harness = Harness::start().await;
    harness.save_session(GITHUB_TOKEN);
    assert!(harness.cloud.key(None).await.is_ok());
    ok(harness.cloud.sign_out().await, "sign out");
    harness.save_session(GITHUB_TOKEN);
    assert!(harness.cloud.key(None).await.is_ok());
    let base = harness.cloud.base_url();
    let Some(origin) = base.strip_suffix("/v1/ai/v1") else {
        panic!("invalid AI root")
    };
    let restarted = Cloud::new(
        harness.data_dir.path(),
        origin.to_string(),
        DEVICE_LABEL.to_string(),
    );
    assert!(restarted.key(None).await.is_ok());

    let path = harness.data_dir.path().join("kingscode-cloud-device");
    let device = ok(std::fs::read_to_string(&path), "device ID");
    assert!(uuid::Uuid::parse_str(&device).is_ok());
    let expected = [
        Some("kingscode-app".to_string()),
        Some(env!("CARGO_PKG_VERSION").to_string()),
        Some(device.clone()),
    ];
    assert_eq!(
        *harness.fake.token_headers.lock(),
        vec![expected.clone(), expected.clone(), expected]
    );
    // Model requests carry the same ID, which debug output hides.
    let headers = ok(restarted.client_headers(), "client headers");
    assert_eq!(
        headers
            .get("x-kingscode-device")
            .and_then(|value| value.to_str().ok()),
        Some(device.as_str())
    );
    assert!(!format!("{headers:?}").contains(&device));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = ok(std::fs::metadata(&path), "device metadata")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    // An ID that can't be read is never swapped for a temporary one.
    ok(std::fs::write(&path, "damaged"), "damage the ID");
    ok(harness.cloud.sign_out().await, "sign out");
    harness.save_session(GITHUB_TOKEN);
    assert!(matches!(
        harness.cloud.key(None).await,
        Err(CloudAiKeyError::Failed(message)) if message.contains("damaged")
    ));
    assert_eq!(harness.fake.requests_to("/v1/ai/token").len(), 3);
}

#[tokio::test]
async fn cloud_ai_catalog_checks_features_and_caches_models_per_session() {
    let harness = Harness::start().await;
    let cloud = &harness.cloud;
    assert_eq!(cloud.catalog(false).await, Ok(CloudAiCatalog::SignedOut));
    harness.save_session(GITHUB_TOKEN);
    assert_eq!(cloud.catalog(false).await, Ok(CloudAiCatalog::NotOffered));
    *harness.fake.offers_ai.lock() = true;
    assert_eq!(cloud.catalog(false).await, Ok(CloudAiCatalog::NotOffered));
    assert!(harness.fake.requests_to("/v1/ai/models").is_empty());
    let catalog = ok(cloud.catalog(true).await, "refresh");
    let CloudAiCatalog::Models(models) = &catalog else {
        panic!("missing models")
    };
    let [small, large] = models.as_slice() else {
        panic!("expected two complete models")
    };
    assert_eq!(small.id, "small");
    assert!(!small.supports_tools && !small.supports_images && !small.recommended);
    assert_eq!(small.max_output_tokens, None);
    assert!(small.reasoning_efforts.is_empty());
    assert_eq!(large.context_length, 5000);
    assert_eq!(large.input_per_million_micros, 100);
    assert_eq!(large.output_per_million_micros, 200);
    assert!(large.supports_tools && large.supports_images && large.recommended);
    assert_eq!(large.max_output_tokens, Some(400));
    assert_eq!(large.reasoning_efforts, ["low", "high"]);
    assert_eq!(large.default_reasoning_effort.as_deref(), Some("low"));
    assert_eq!(large.cache_read_per_million_micros, Some(5));
    assert_eq!(large.cache_write_per_million_micros, None);
    assert_eq!(cloud.catalog(false).await, Ok(catalog));
    assert_eq!(harness.fake.requests_to("/v1/me").len(), 2);
    assert_eq!(harness.fake.requests_to("/v1/ai/models").len(), 1);
    ok(cloud.sign_out().await, "sign out");
    harness.save_session(TWO_FACTOR_TOKEN);
    *harness.fake.offers_ai.lock() = false;
    assert_eq!(cloud.catalog(false).await, Ok(CloudAiCatalog::NotOffered));
}

#[tokio::test]
async fn cloud_ai_purchases_validate_and_keep_the_confirmed_ids_on_retry() {
    let harness = Harness::start().await;
    harness.save_session(GITHUB_TOKEN);
    let buy = |account: &str, purchase: &str, amount_micros| {
        harness.cloud.buy_ai_credits(CloudBuyAiCreditsParams {
            account_id: account.to_string(),
            purchase_id: purchase.to_string(),
            amount_micros,
        })
    };
    for (account, purchase, amount) in [
        ("invalid", PURCHASE, 1000000),
        (ACCOUNT, "invalid", 1000000),
        (ACCOUNT, PURCHASE, 990000),
        (ACCOUNT, PURCHASE, 1000001),
    ] {
        assert!(buy(account, purchase, amount).await.is_err());
    }
    assert!(harness.fake.requests_to("/v1/ai/credits").is_empty());
    for status in [
        StatusCode::FORBIDDEN,
        StatusCode::UNAUTHORIZED,
        StatusCode::BAD_GATEWAY,
    ] {
        *harness.fake.write_status.lock() = Some(status);
        let Err(message) = buy(ACCOUNT, PURCHASE, 1000000).await else {
            panic!("expected refusal")
        };
        match status {
            StatusCode::FORBIDDEN => {
                assert!(message.contains("wallet") && message.contains("Top up"))
            }
            StatusCode::UNAUTHORIZED => assert!(message.contains("Reload")),
            _ => assert!(
                message.contains("could not confirm")
                    && message.contains("safe")
                    && message.contains("only charged once")
            ),
        }
        assert_eq!(harness.saved_session().as_deref(), Some(GITHUB_TOKEN));
    }
    *harness.fake.write_status.lock() = None;
    ok(buy(ACCOUNT, PURCHASE, 1000000).await, "retry");
    let requests = harness.fake.requests_to("/v1/ai/credits");
    assert_eq!(requests.len(), 4);
    for (auth, body) in requests {
        assert_eq!(auth, Some(format!("Bearer {GITHUB_TOKEN}")));
        assert_eq!(
            body,
            json!({"account_id":ACCOUNT,"purchase_id":PURCHASE,"amount_micros":1000000})
        );
    }
}

#[tokio::test]
async fn cloud_ai_limit_accepts_zero_and_funds_match_credits() {
    let harness = Harness::start().await;
    assert_eq!(harness.cloud.ai_credits().await, Ok(None));
    harness.save_session(GITHUB_TOKEN);
    let funds = ok(harness.cloud.funds().await, "funds");
    assert_eq!(funds.balance_micros, 2000000);
    assert_eq!(funds.spent_today_micros, 123);
    assert_eq!(funds.daily_limit_micros, 100000);
    let limit = |account: &str, daily_limit_micros| {
        harness
            .cloud
            .set_ai_daily_limit(CloudSetAiDailyLimitParams {
                account_id: account.to_string(),
                daily_limit_micros,
            })
    };
    assert!(limit(ACCOUNT, -1).await.is_err());
    assert!(limit("invalid", 0).await.is_err());
    ok(limit(ACCOUNT, 0).await, "pause");
    assert_eq!(
        harness.fake.requests_to("/v1/ai/limit"),
        vec![(
            Some(format!("Bearer {GITHUB_TOKEN}")),
            json!({"account_id":ACCOUNT,"daily_limit_micros":0})
        )]
    );
}

#[tokio::test]
async fn cloud_ai_rpcs_never_return_the_token_or_device_id() {
    use super::phase3_rpcs::{call, connect};

    let harness = Harness::start().await;
    harness.save_session(GITHUB_TOKEN);
    let handle = start_daemon(&harness).await;
    assert!(handle.state().cloud.key(None).await.is_ok());
    let device = ok(
        std::fs::read_to_string(harness.data_dir.path().join("kingscode-cloud-device")),
        "device ID",
    );
    let mut socket = connect(&handle).await;
    for (method, params) in [
        ("cloud.status", json!({})),
        ("cloud.account", json!({})),
        ("cloud.ai_credits", json!({})),
        (
            "cloud.buy_ai_credits",
            json!({"accountId":ACCOUNT,"purchaseId":PURCHASE,"amountMicros":1000000}),
        ),
        (
            "cloud.set_ai_daily_limit",
            json!({"accountId":ACCOUNT,"dailyLimitMicros":0}),
        ),
    ] {
        let response = ok(call(&mut socket, method, params).await, method);
        let answer = response.to_string();
        assert!(!answer.contains("kcat_") && !answer.contains(&device));
        match method {
            "cloud.ai_credits" => {
                assert_eq!(response.get("purchaseId"), Some(&json!(PURCHASE)));
                assert_eq!(
                    response.pointer("/monthToDate/0/costMicros"),
                    Some(&json!(100))
                );
            }
            "cloud.buy_ai_credits" | "cloud.set_ai_daily_limit" => assert_eq!(response, json!({})),
            _ => {}
        }
    }
    drop(socket);
    handle.shutdown().await;
}

async fn mcp(State(fake): State<Arc<FakeCloud>>, headers: HeaderMap, body: String) -> Response {
    fake.record("/v1/mcp", &headers, &body);
    let request: Value = ok(serde_json::from_str(&body), "mcp body");
    let answer = request
        .pointer("/params/name")
        .and_then(Value::as_str)
        .and_then(|tool| fake.tool_answers.lock().get(tool).cloned());
    // Cloud wraps anything that is not an object as `{"result": ...}`.
    let content = match answer {
        Some(answer) if answer.is_object() => answer,
        answer => json!({ "result": answer }),
    };
    json!({ "jsonrpc": "2.0", "id": 1, "result": { "structuredContent": content } })
        .to_string()
        .into_response()
}

async fn quote(State(fake): State<Arc<FakeCloud>>, headers: HeaderMap, body: String) -> Response {
    fake.record("/v1/mcp/quote", &headers, &body);
    json!({
        "price_micros": 150_000, "unit": "once", "balance_micros": 12_400_000,
        "refusal": *fake.refusal.lock(),
    })
    .to_string()
    .into_response()
}

/// A daemon whose Cloud is the harness's stand-in, sharing its data folder and session.
async fn start_daemon(harness: &Harness) -> Arc<kingscode_daemon::DaemonHandle> {
    use kingscode_daemon::{DaemonConfig, DaemonHandle};
    let mut config = DaemonConfig::new(harness.data_dir.path().to_path_buf(), "0.1.0-test");
    let base = harness.cloud.base_url();
    let Some(origin) = base.strip_suffix("/v1/ai/v1") else {
        panic!("invalid AI root")
    };
    config.cloud_origin = origin.to_string();
    let listener = ok(TcpListener::bind("127.0.0.1:0").await, "bind");
    ok(DaemonHandle::start(listener, config).await, "daemon")
}

#[tokio::test]
async fn cloud_apps_show_addresses_and_linked_folders_but_never_environment_values() {
    use super::phase3_rpcs::{call, connect};
    let harness = Harness::start().await;
    let handle = start_daemon(&harness).await;
    let mut socket = connect(&handle).await;
    let signed_out = call(&mut socket, "cloud.apps", json!({})).await;
    assert_eq!(signed_out, Ok(json!([])));
    harness.save_session(GITHUB_TOKEN);
    // A new account's empty list comes in an object.
    let no_apps = ("list_apps".to_string(), json!({ "apps": [] }));
    harness.fake.tool_answers.lock().extend([no_apps]);
    assert_eq!(
        call(&mut socket, "cloud.apps", json!({})).await,
        Ok(json!([]))
    );

    let service = |tag: &str, domains: Value, public: &str| {
        json!({
            "service_tag": tag, "service_name": "usage-stats", "service_type": "app",
            "running": true, "region": "weur", "expiration_date": "2027-01-23T08:05:45.327+00:00",
            "custom_domains": domains, "service_url": { "private": "", "public": public },
            "envs": [{ "key": "KEY", "value": "hunter2" }],
        })
    };
    let generated = "weur-1.kingscode.site";
    harness.fake.tool_answers.lock().insert(
        "list_apps".to_string(),
        json!([{
            "id": "app-1", "name": "usage-stats", "is_static": true,
            "custom_envs": [{ "key": "API_KEY", "value": "hunter2" }],
            "system_envs": [{ "key": "DB_URL", "value": "hunter2" }],
            "app_services": [
                service("weur-1", json!([generated, "ada.kingscode.site"]), "https://weur-1.kingscode.site"),
                service("weur-2", json!([]), "https://weur-2.kingscode.site"),
                service("weur-3", json!(["x@evil.example/"]), "http://weur-3.kingscode.site"),
                { "service_tag": "weur-db", "service_name": "db", "service_type": "database",
                  "running": false, "region": "weur", "expiration_date": null,
                  "custom_domains": null, "service_url": null },
            ],
        }]),
    );

    let folder = ok(tempfile::tempdir(), "project folder");
    let project = kingscode_protocol::ProjectAddParams {
        id: None,
        root_path: folder.path().to_string_lossy().into_owned(),
        name: None,
        setup_script: None,
    };
    let project = ok(handle.state().store.add_project(project).await, "project");
    let link = |project_id: &str, directory: &str| {
        json!({ "projectId": project_id, "directory": directory,
                "appId": "app-1", "appName": "usage-stats" })
    };
    ok(std::fs::create_dir(folder.path().join("web")), "web");
    for (params, code) in [
        (link("missing", "."), "not_found"),
        (link(&project.id, "../other"), "invalid_params"),
        (link(&project.id, "/etc"), "invalid_params"),
        (link(&project.id, "not-there"), "invalid_params"),
    ] {
        let refused = call(&mut socket, "cloud.link_app", params).await;
        assert!(matches!(refused, Err((ref got, _)) if got == code));
    }
    // Another way to name the folder is saved the way deployments look it up.
    #[cfg(unix)]
    let typed = {
        let alias = folder.path().join("site");
        ok(std::os::unix::fs::symlink("web", alias), "symlink");
        "./site/"
    };
    #[cfg(not(unix))]
    let typed = "web/";
    let linked = call(&mut socket, "cloud.link_app", link(&project.id, typed)).await;
    assert_eq!(linked, Ok(json!({})));

    let apps = ok(call(&mut socket, "cloud.apps", json!({})).await, "apps");
    assert!(!apps.to_string().contains("hunter2"));
    assert_eq!(
        apps.pointer("/0/linkedFolders"),
        Some(&json!([{ "projectId": project.id, "directory": "web" }]))
    );
    assert_eq!(
        apps.pointer("/0/services/0"),
        Some(&json!({
            "serviceTag": "weur-1", "name": "usage-stats", "serviceType": "app",
            "isRunning": true, "region": "weur", "url": "https://ada.kingscode.site",
            "periodEnd": "2027-01-23T08:05:45.327+00:00",
        }))
    );
    let url = |index: usize| apps.pointer(&format!("/0/services/{index}/url")).cloned();
    assert_eq!(url(1), Some(json!("https://weur-2.kingscode.site")));
    assert_eq!(url(2), Some(Value::Null));
    assert_eq!(url(3), Some(Value::Null));

    // A link the user did not see is neither replaced nor removed.
    let mut other = link(&project.id, "./web/../web");
    if let Some(other) = other.as_object_mut() {
        other.insert("appId".to_string(), json!("app-2"));
    }
    let refused = call(&mut socket, "cloud.link_app", other.clone()).await;
    assert!(
        matches!(refused, Err((_, ref message)) if message.contains("Enter the folder as `web`")),
        "{refused:?}"
    );
    let unlink =
        |app_id: &str| json!({ "projectId": project.id, "directory": "web", "appId": app_id });
    let refused = call(&mut socket, "cloud.unlink_app", unlink("app-1x")).await;
    assert!(refused.is_err());
    if let Some(other) = other.as_object_mut() {
        other.insert("replacedAppId".to_string(), json!("app-1"));
    }
    let replaced = call(&mut socket, "cloud.link_app", other).await;
    assert_eq!(replaced, Ok(json!({})));
    let unlinked = call(&mut socket, "cloud.unlink_app", unlink("app-2")).await;
    assert_eq!(unlinked, Ok(json!({})));
    let apps = ok(call(&mut socket, "cloud.apps", json!({})).await, "apps");
    assert_eq!(apps.pointer("/0/linkedFolders"), Some(&json!([])));
    drop(socket);
    handle.shutdown().await;
}

#[tokio::test]
async fn app_logs_read_every_known_shape_and_keep_the_newest_lines() {
    let harness = Harness::start().await;
    harness.save_session(GITHUB_TOKEN);
    let read = async |answer: Value| {
        let tool = "get_service_logs".to_string();
        harness.fake.tool_answers.lock().insert(tool, answer);
        harness.cloud.app_logs("weur-1").await.map(|logs| logs.text)
    };
    for answer in [
        json!("one\ntwo"),
        json!({ "logs": "one\ntwo" }),
        json!({ "lines": ["one", "two"] }),
        json!({ "logs": [{ "message": "one" }, { "line": "two" }] }),
        json!({ "logs": ["one", { "text": "two" }] }),
    ] {
        assert_eq!(read(answer).await, Ok("one\ntwo".to_string()));
    }
    for answer in [json!({ "status": "ok" }), json!({ "logs": [{ "at": 1 }] })] {
        assert!(read(answer).await.is_err());
    }
    let long = format!("{}\nnewest", "é".repeat(200_000));
    assert_eq!(read(json!(long)).await, Ok("newest".to_string()));
}

#[tokio::test]
async fn app_deployments_are_newest_first_without_download_addresses() {
    let harness = Harness::start().await;
    harness.save_session(GITHUB_TOKEN);
    harness.fake.tool_answers.lock().insert(
        "list_deployments".to_string(),
        json!({ "page_number": 1, "per_page": 20, "total_pages": 1, "result": [
            { "id": "d1", "app_id": "app-1", "status": "DEPLOYED",
              "started": "2026-12-01T08:00:00Z", "ended": "2026-12-01T08:01:00Z",
              "revert_of": null, "log_url": "https://storage.example/secret" },
            { "id": "d2", "app_id": "app-1", "status": "DEPLOYING",
              "started": "2026-12-02T08:00:00Z", "ended": null, "revert_of": "d1" },
        ] }),
    );
    let listed = ok(harness.cloud.app_deployments("app-1").await, "deployments");
    assert_eq!(
        ok(serde_json::to_value(&listed), "json"),
        json!([
            { "id": "d2", "status": "DEPLOYING", "startedAt": "2026-12-02T08:00:00Z",
              "endedAt": null, "isRollback": true },
            { "id": "d1", "status": "DEPLOYED", "startedAt": "2026-12-01T08:00:00Z",
              "endedAt": "2026-12-01T08:01:00Z", "isRollback": false },
        ])
    );
}

#[tokio::test]
async fn an_app_action_runs_with_the_quoted_cap_and_only_in_the_quoted_session() {
    use super::phase3_rpcs::{call, connect};
    let harness = Harness::start().await;
    harness.save_session(GITHUB_TOKEN);
    let handle = start_daemon(&harness).await;
    let mut socket = connect(&handle).await;
    let restart = json!({ "type": "restart", "serviceTag": "weur-1" });
    let rollback = json!({ "type": "rollback", "deploymentId": "d1" });
    let mut runs = Vec::new();
    for action in [&restart, &rollback] {
        let params = json!({ "action": action });
        let quote = ok(
            call(&mut socket, "cloud.quote_app_action", params).await,
            "quote",
        );
        assert_eq!(quote.get("priceMicros"), Some(&json!(150_000)));
        runs.push(json!({
            "action": action,
            "sessionId": quote.get("sessionId"),
            "maxChargeMicros": quote.get("priceMicros"),
        }));
    }
    // Pricing runs nothing.
    assert!(harness.fake.requests_to("/v1/mcp").is_empty());
    for run in &runs {
        let ran = call(&mut socket, "cloud.run_app_action", run.clone()).await;
        assert_eq!(ran, Ok(json!({})));
    }
    let sent: Vec<Value> = harness
        .fake
        .requests_to("/v1/mcp")
        .into_iter()
        .filter_map(|(_, body)| body.get("params").cloned())
        .collect();
    let cap = json!({ "kingscode.cloud/maxChargeMicros": 150_000 });
    assert_eq!(
        sent,
        [
            json!({ "name": "restart_service", "_meta": cap,
                    "arguments": { "service_tags": ["weur-1"] } }),
            json!({ "name": "revert_deployment", "_meta": cap,
                    "arguments": { "deployment_id": "d1" } }),
        ]
    );

    *harness.fake.refusal.lock() = Some("Your balance is too low.".to_string());
    let params = json!({ "action": restart });
    let refused = call(&mut socket, "cloud.quote_app_action", params).await;
    assert!(matches!(refused, Err((_, ref message)) if message == "Your balance is too low."));

    // Another account signs in: the price the user accepted no longer runs anything.
    *harness.fake.polls.lock() = 2;
    let cloud = &handle.state().cloud;
    let started = ok(cloud.sign_in_github().await, "start");
    assert_eq!(
        cloud.poll(&started.attempt_id).await,
        CloudSignInResult::SignedIn
    );
    for run in runs {
        let refused = call(&mut socket, "cloud.run_app_action", run).await;
        assert!(refused.is_err());
    }
    assert_eq!(harness.fake.requests_to("/v1/mcp").len(), 2);
    drop(socket);
    handle.shutdown().await;
}
