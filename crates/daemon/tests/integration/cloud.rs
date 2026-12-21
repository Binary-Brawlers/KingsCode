//! Signing in to KingsCode Cloud and the account calls, against a stand-in for Cloud that records
//! what reaches it.

use std::fmt::Debug;
use std::sync::Arc;

use axum::Router;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use kingscode_daemon::cloud::Cloud;
use kingscode_protocol::CloudSignInResult;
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
