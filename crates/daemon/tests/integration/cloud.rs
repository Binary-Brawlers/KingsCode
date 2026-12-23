//! Signing in to KingsCode Cloud and the account calls, against a stand-in for Cloud that records
//! what reaches it.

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
    key_requested: tokio::sync::Notify,
    release_key: tokio::sync::Notify,
    write_status: parking_lot::Mutex<Option<StatusCode>>,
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
            .route("/v1/ai/key", post(ai_key))
            .route("/v1/ai/models", get(ai_models))
            .route("/v1/ai/credits", get(ai_credits).post(ai_write))
            .route("/v1/ai/limit", post(ai_write))
            .route("/v1/wallet/topups", post(top_up))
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

async fn ai_key(State(fake): State<Arc<FakeCloud>>, headers: HeaderMap) -> Response {
    fake.record("/v1/ai/key", &headers, "");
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
    let number = fake.requests_to("/v1/ai/key").len();
    axum::Json(json!({"key": format!("kcai_test_{number}")})).into_response()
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
        "purchase_id": PURCHASE, "key":"kcai_test_1"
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
async fn cloud_ai_key_is_private_and_rotates_once_for_concurrent_callers() {
    let harness = Harness::start().await;
    let cloud = &harness.cloud;
    assert!(matches!(
        cloud.key(None).await,
        Err(CloudAiKeyError::SignedOut)
    ));
    harness.save_session(GITHUB_TOKEN);
    let keys = futures_util::future::join_all((0..10).map(|_| cloud.key(None))).await;
    assert!(
        keys.iter()
            .all(|key| matches!(key, Ok(key) if key == "kcai_test_1"))
    );
    assert!(matches!(cloud.key(None).await, Ok(key) if key == "kcai_test_1"));
    assert_eq!(harness.fake.requests_to("/v1/ai/key").len(), 1);
    let path = harness.data_dir.path().join("kingscode-cloud-ai-key");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = ok(std::fs::metadata(&path), "key metadata")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    for _ in 0..2 {
        assert!(
            matches!(cloud.key(Some("kcai_test_1".to_string())).await, Ok(key) if key == "kcai_test_2")
        );
    }
    assert_eq!(harness.fake.requests_to("/v1/ai/key").len(), 2);

    *harness.fake.polls.lock() = 2;
    let started = ok(cloud.sign_in_github().await, "start");
    assert_eq!(
        cloud.poll(&started.attempt_id).await,
        CloudSignInResult::SignedIn
    );
    assert!(!path.exists());
    // A request from before the new sign-in must not get the new session's key.
    assert!(matches!(
        cloud.key(Some("kcai_test_2".to_string())).await,
        Err(CloudAiKeyError::Failed(_))
    ));
    assert_eq!(harness.fake.requests_to("/v1/ai/key").len(), 2);
    assert!(cloud.key(None).await.is_ok());
    ok(cloud.sign_out().await, "sign out");
    assert!(!path.exists());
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
    assert!(
        !harness
            .data_dir
            .path()
            .join("kingscode-cloud-ai-key")
            .exists()
    );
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
async fn cloud_ai_rpcs_never_return_the_device_key() {
    use super::phase3_rpcs::{call, connect};
    use kingscode_daemon::{DaemonConfig, DaemonHandle};

    let harness = Harness::start().await;
    harness.save_session(GITHUB_TOKEN);
    let mut config = DaemonConfig::new(harness.data_dir.path().to_path_buf(), "0.1.0-test");
    let base = harness.cloud.base_url();
    let Some(origin) = base.strip_suffix("/v1/ai/v1") else {
        panic!("invalid AI root")
    };
    config.cloud_origin = origin.to_string();
    let listener = ok(TcpListener::bind("127.0.0.1:0").await, "bind");
    let handle = ok(DaemonHandle::start(listener, config).await, "daemon");
    assert!(handle.state().cloud.key(None).await.is_ok());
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
        assert!(!response.to_string().contains("kcai_"));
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
