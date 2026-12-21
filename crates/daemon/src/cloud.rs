//! KingsCode Cloud: signing in to the user's Cloud account, and the account calls Settings makes
//! (balance, top-ups, the default region).
//!
//! The session token Cloud hands back lives in an owner-only file in the data dir, outside the
//! settings that paired devices can read. Only this module reads it, and only to call the one
//! Cloud origin. No RPC result carries it, and neither do Cloud's own sign-in IDs: clients name
//! a sign-in by an `attemptId` the daemon makes up.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use kingscode_protocol::{
    CloudAccount, CloudEmailSignIn, CloudGithubSignIn, CloudSignInResult, CloudStatus, CloudTopUp,
};
use parking_lot::Mutex;
use reqwest::{Method, StatusCode, header::CONTENT_TYPE};
use serde_json::{Value, json};
use tracing::warn;

/// Where KingsCode Cloud answers. Tests and staging point `DaemonConfig::cloud_origin` elsewhere.
pub const DEFAULT_ORIGIN: &str = "https://cloud.kingscode.dev";
const TOKEN_FILE: &str = "kingscode-cloud-token";
const REGION_FILE: &str = "kingscode-cloud-region";
const MAX_TOKEN_CHARS: usize = 512;
const MAX_REGION_CHARS: usize = 64;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// The smallest and largest single top-up, in kobo (₦2,000 and ₦500,000).
pub const MIN_TOP_UP_KOBO: i64 = 200_000;
pub const MAX_TOP_UP_KOBO: i64 = 50_000_000;
/// Cloud's usual wait between device-flow polls, when it names none.
const DEFAULT_POLL_SECONDS: u32 = 5;

/// What one sign-in is waiting for, with the Cloud ID that continues it.
enum Step {
    /// The user is entering `user_code` on GitHub; poll with this request.
    GithubDevice { request_id: String },
    /// Cloud emailed a code for this request.
    EmailCode { request_id: String },
    /// The account has two-factor sign-in; finish with this challenge and an authenticator code.
    TwoFactor { challenge_id: String },
}

struct Attempt {
    step: Step,
    interval_seconds: u32,
    expires_at: Instant,
}

/// The KingsCode Cloud session of this daemon, and the sign-ins in progress.
pub struct Cloud {
    token_path: PathBuf,
    region_path: PathBuf,
    origin: String,
    device_label: String,
    client: Option<reqwest::Client>,
    attempts: Mutex<HashMap<String, Attempt>>,
}

impl Cloud {
    /// `device_label` names this session in the dashboard's list of signed-in devices.
    pub fn new(data_dir: &Path, origin: String, device_label: String) -> Self {
        Self {
            token_path: data_dir.join(TOKEN_FILE),
            region_path: data_dir.join(REGION_FILE),
            origin: origin.trim_end_matches('/').to_string(),
            device_label,
            client: build_client(),
            attempts: Mutex::new(HashMap::new()),
        }
    }

    /// Whether a session is saved, and the default region. Does not ask Cloud.
    pub fn status(&self) -> CloudStatus {
        CloudStatus {
            signed_in: self.token_path.is_file(),
            default_region: match std::fs::read_to_string(&self.region_path) {
                Ok(region) if !region.trim().is_empty() => Some(region.trim().to_string()),
                _ => None,
            },
        }
    }

    /// Starts a GitHub sign-in: the user enters the returned code on GitHub's device page, and
    /// `poll` waits for them to finish.
    ///
    /// # Errors
    /// Cloud's message, or what went wrong reaching it.
    pub async fn sign_in_github(&self) -> Result<CloudGithubSignIn, String> {
        let body = match self
            .request(Method::POST, "/v1/auth/github/device", Some(json!({})), None)
            .await
        {
            Ok(Answer { status, body }) if status.is_success() => body,
            Ok(answer) => return Err(answer.error_message()),
            Err(message) => return Err(message),
        };
        let (Some(request_id), Some(user_code), Some(verification_uri)) = (
            text(&body, "request_id"),
            text(&body, "user_code"),
            text(&body, "verification_uri"),
        ) else {
            return Err("KingsCode Cloud sent a sign-in KingsCode cannot read.".to_string());
        };
        let interval_seconds = seconds(&body, "interval", DEFAULT_POLL_SECONDS);
        let expires_in_seconds = seconds(&body, "expires_in", 900);
        let attempt_id = self.remember(
            Step::GithubDevice { request_id },
            interval_seconds,
            expires_in_seconds,
        );
        Ok(CloudGithubSignIn {
            attempt_id,
            user_code,
            verification_uri,
            interval_seconds,
            expires_in_seconds,
        })
    }

    /// Asks Cloud whether the user finished a GitHub sign-in.
    pub async fn poll(&self, attempt_id: &str) -> CloudSignInResult {
        let (request_id, interval_seconds) = match self.attempt(attempt_id) {
            Ok((Step::GithubDevice { request_id }, interval)) => (request_id, interval),
            Ok(_) => return failed("That sign-in is not waiting for GitHub."),
            Err(result) => return result,
        };
        let body = json!({ "request_id": request_id, "device_label": self.device_label });
        let answer = self
            .request(Method::POST, "/v1/auth/github/poll", Some(body), None)
            .await;
        match answer {
            Ok(answer) => self.finish_sign_in(attempt_id, interval_seconds, &answer, true),
            Err(message) => failed(&message),
        }
    }

    /// Starts an email sign-in: Cloud emails a code that `verify_email` checks.
    ///
    /// # Errors
    /// Cloud's message, or what went wrong reaching it.
    pub async fn sign_in_email(&self, email: &str) -> Result<CloudEmailSignIn, String> {
        let email = email.trim();
        if email.is_empty() || email.len() > 254 || !email.contains('@') {
            return Err("Enter a valid email address.".to_string());
        }
        let body = match self
            .request(
                Method::POST,
                "/v1/auth/email/start",
                Some(json!({ "email": email })),
                None,
            )
            .await
        {
            Ok(Answer { status, body }) if status.is_success() => body,
            Ok(answer) => return Err(answer.error_message()),
            Err(message) => return Err(message),
        };
        let Some(request_id) = text(&body, "request_id") else {
            return Err("KingsCode Cloud sent a sign-in KingsCode cannot read.".to_string());
        };
        let expires_in_seconds = seconds(&body, "expires_in_seconds", 600);
        let attempt_id = self.remember(Step::EmailCode { request_id }, 0, expires_in_seconds);
        Ok(CloudEmailSignIn {
            attempt_id,
            expires_in_seconds,
        })
    }

    /// Checks the emailed code. A wrong code can be typed again until the sign-in expires.
    pub async fn verify_email(&self, attempt_id: &str, code: &str) -> CloudSignInResult {
        let request_id = match self.attempt(attempt_id) {
            Ok((Step::EmailCode { request_id }, _)) => request_id,
            Ok(_) => return failed("That sign-in is not waiting for an email code."),
            Err(result) => return result,
        };
        let body = json!({
            "request_id": request_id,
            "code": code.trim(),
            "device_label": self.device_label,
        });
        match self
            .request(Method::POST, "/v1/auth/email/verify", Some(body), None)
            .await
        {
            Ok(answer) => self.finish_sign_in(attempt_id, 0, &answer, false),
            Err(message) => failed(&message),
        }
    }

    /// Finishes a sign-in that asked for the code from the user's authenticator app.
    pub async fn verify_two_factor(&self, attempt_id: &str, code: &str) -> CloudSignInResult {
        let challenge_id = match self.attempt(attempt_id) {
            Ok((Step::TwoFactor { challenge_id }, _)) => challenge_id,
            Ok(_) => return failed("That sign-in is not waiting for an authenticator code."),
            Err(result) => return result,
        };
        let body = json!({ "challenge_id": challenge_id, "code": code.trim() });
        match self
            .request(Method::POST, "/v1/auth/2fa/verify", Some(body), None)
            .await
        {
            Ok(answer) => self.finish_sign_in(attempt_id, 0, &answer, false),
            Err(message) => failed(&message),
        }
    }

    /// Ends the session here and, when Cloud can be reached, there too.
    ///
    /// # Errors
    /// When the saved session cannot be deleted, so nobody believes they signed out when not.
    pub async fn sign_out(&self) -> Result<(), String> {
        if let Ok(token) = self.token() {
            // Signing out here must not depend on Cloud answering.
            if let Err(message) = self
                .request(Method::POST, "/v1/auth/logout", Some(json!({})), Some(&token))
                .await
            {
                warn!(%message, "could not end the KingsCode Cloud session on the server");
            }
        }
        self.forget_token()
    }

    /// The signed-in account, or `None` when signed out. A session Cloud no longer accepts is
    /// deleted, so one revoked from the dashboard signs this KingsCode out at once.
    ///
    /// # Errors
    /// Cloud's message, or what went wrong reaching it.
    pub async fn account(&self) -> Result<Option<CloudAccount>, String> {
        let Ok(token) = self.token() else {
            return Ok(None);
        };
        match self.request(Method::GET, "/v1/me", None, Some(&token)).await {
            Ok(Answer { status, .. }) if status == StatusCode::UNAUTHORIZED => {
                match self.forget_token() {
                    Ok(()) => Ok(None),
                    Err(message) => Err(message),
                }
            }
            Ok(Answer { status, body }) if status.is_success() => Ok(Some(read_account(&body))),
            Ok(answer) => Err(answer.error_message()),
            Err(message) => Err(message),
        }
    }

    /// Starts a top-up and returns the checkout page to pay at. Payment happens in the browser.
    ///
    /// # Errors
    /// When the amount is out of range, the user is signed out, or Cloud refuses.
    pub async fn top_up(&self, amount_kobo: i64) -> Result<CloudTopUp, String> {
        if !(MIN_TOP_UP_KOBO..=MAX_TOP_UP_KOBO).contains(&amount_kobo) {
            return Err("Top up between ₦2,000 and ₦500,000.".to_string());
        }
        let token = match self.token() {
            Ok(token) => token,
            Err(message) => return Err(message),
        };
        let body = json!({ "amount_kobo": amount_kobo });
        let body = match self
            .request(Method::POST, "/v1/wallet/topups", Some(body), Some(&token))
            .await
        {
            Ok(Answer { status, .. }) if status == StatusCode::UNAUTHORIZED => {
                let _ = self.forget_token();
                return Err(SIGNED_OUT.to_string());
            }
            Ok(Answer { status, body }) if status.is_success() => body,
            Ok(answer) => return Err(answer.error_message()),
            Err(message) => return Err(message),
        };
        let (Some(reference), Some(checkout_url)) =
            (text(&body, "reference"), text(&body, "checkout_url"))
        else {
            return Err("KingsCode Cloud sent a top-up KingsCode cannot read.".to_string());
        };
        // Only Cloud's payment page opens from here, never a plain-HTTP or local address.
        if !checkout_url.starts_with("https://") {
            return Err("KingsCode Cloud sent a checkout page that is not secure.".to_string());
        }
        Ok(CloudTopUp {
            reference,
            checkout_url,
            total_kobo: whole(&body, "total_kobo"),
            usd_micros: whole(&body, "usd_micros"),
        })
    }

    /// Saves the region new apps use, or clears it so agents ask.
    ///
    /// # Errors
    /// When the region is malformed or cannot be saved.
    pub fn set_default_region(&self, region: Option<&str>) -> Result<(), String> {
        let region = region.map(str::trim).filter(|region| !region.is_empty());
        let Some(region) = region else {
            return match std::fs::remove_file(&self.region_path) {
                Ok(()) => Ok(()),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(err) => {
                    warn!(error = %err, "failed to clear the default region");
                    Err("KingsCode could not clear the default region.".to_string())
                }
            };
        };
        if region.len() > MAX_REGION_CHARS
            || !region
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err("That is not a KingsCode Cloud region.".to_string());
        }
        match std::fs::write(&self.region_path, region) {
            Ok(()) => Ok(()),
            Err(err) => {
                warn!(error = %err, "failed to save the default region");
                Err("KingsCode could not save the default region.".to_string())
            }
        }
    }

    /// The saved session token.
    fn token(&self) -> Result<String, String> {
        match std::fs::read_to_string(&self.token_path) {
            Ok(token) if !token.trim().is_empty() => Ok(token.trim().to_string()),
            Ok(_) => Err(SIGNED_OUT.to_string()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Err(SIGNED_OUT.to_string()),
            Err(err) => {
                warn!(error = %err, "failed to read the KingsCode Cloud session");
                Err("KingsCode could not read the KingsCode Cloud session.".to_string())
            }
        }
    }

    fn save_token(&self, token: &str) -> Result<(), String> {
        if token.is_empty()
            || token.len() > MAX_TOKEN_CHARS
            || !token.chars().all(|c| c.is_ascii_graphic())
        {
            return Err("KingsCode Cloud sent a session KingsCode cannot use.".to_string());
        }
        // Written beside the old session and moved over it, so a failed write keeps the old one.
        let draft = self
            .token_path
            .with_extension(uuid::Uuid::new_v4().to_string());
        let saved = kingscode_agents::mcp_access::write_private_file(&draft, token)
            .and_then(|()| std::fs::rename(&draft, &self.token_path));
        match saved {
            Ok(()) => Ok(()),
            Err(err) => {
                warn!(error = %err, "failed to save the KingsCode Cloud session");
                let _ = std::fs::remove_file(&draft);
                Err("KingsCode could not save the KingsCode Cloud session.".to_string())
            }
        }
    }

    fn forget_token(&self) -> Result<(), String> {
        match std::fs::remove_file(&self.token_path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => {
                warn!(error = %err, "failed to delete the KingsCode Cloud session");
                Err("KingsCode could not sign out of KingsCode Cloud.".to_string())
            }
        }
    }

    fn remember(&self, step: Step, interval_seconds: u32, expires_in_seconds: u32) -> String {
        let attempt_id = uuid::Uuid::new_v4().to_string();
        let mut attempts = self.attempts.lock();
        let now = Instant::now();
        attempts.retain(|_, attempt| attempt.expires_at > now);
        attempts.insert(
            attempt_id.clone(),
            Attempt {
                step,
                interval_seconds,
                expires_at: now + Duration::from_secs(u64::from(expires_in_seconds)),
            },
        );
        attempt_id
    }

    /// A copy of a live attempt's step, or the result that ends a missing or expired one.
    fn attempt(&self, attempt_id: &str) -> Result<(Step, u32), CloudSignInResult> {
        let mut attempts = self.attempts.lock();
        let Some(attempt) = attempts.get(attempt_id) else {
            return Err(failed(EXPIRED));
        };
        if attempt.expires_at <= Instant::now() {
            attempts.remove(attempt_id);
            return Err(failed(EXPIRED));
        }
        let step = match &attempt.step {
            Step::GithubDevice { request_id } => Step::GithubDevice {
                request_id: request_id.clone(),
            },
            Step::EmailCode { request_id } => Step::EmailCode {
                request_id: request_id.clone(),
            },
            Step::TwoFactor { challenge_id } => Step::TwoFactor {
                challenge_id: challenge_id.clone(),
            },
        };
        Ok((step, attempt.interval_seconds))
    }

    /// Turns Cloud's answer to a poll or a code into where the sign-in stands. `ends_on_error`
    /// is for the device flow, where a refusal (expired, denied) cannot be retried.
    fn finish_sign_in(
        &self,
        attempt_id: &str,
        interval_seconds: u32,
        answer: &Answer,
        ends_on_error: bool,
    ) -> CloudSignInResult {
        let body = &answer.body;
        if answer.status.is_success()
            && let Some(token) = text(body, "token")
        {
            self.attempts.lock().remove(attempt_id);
            return match self.save_token(&token) {
                Ok(()) => CloudSignInResult::SignedIn,
                Err(message) => failed(&message),
            };
        }
        if let Some(challenge_id) = text(body, "challenge_id") {
            self.attempts.lock().remove(attempt_id);
            let attempt_id = self.remember(Step::TwoFactor { challenge_id }, 0, 600);
            return CloudSignInResult::TwoFactorRequired { attempt_id };
        }
        if answer.status.is_success() {
            return match text(body, "status").as_deref() {
                Some("pending") => CloudSignInResult::Pending { interval_seconds },
                Some("slow_down") => {
                    let interval_seconds =
                        seconds(body, "interval", interval_seconds.saturating_add(5));
                    if let Some(attempt) = self.attempts.lock().get_mut(attempt_id) {
                        attempt.interval_seconds = interval_seconds;
                    }
                    CloudSignInResult::Pending { interval_seconds }
                }
                _ => failed("KingsCode Cloud sent a sign-in answer KingsCode cannot read."),
            };
        }
        if ends_on_error {
            self.attempts.lock().remove(attempt_id);
        }
        failed(&answer.error_message())
    }

    /// Sends one request to Cloud. Any HTTP status is an `Ok`; only failing to reach Cloud, or an
    /// answer that is not JSON, is an `Err`.
    async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        token: Option<&str>,
    ) -> Result<Answer, String> {
        let Some(client) = &self.client else {
            return Err("KingsCode could not set up a secure connection to KingsCode Cloud.".to_string());
        };
        if !is_allowed_origin(&self.origin) {
            return Err("KingsCode Cloud's address is not secure.".to_string());
        }
        let mut request = client
            .request(method, format!("{}{path}", self.origin))
            .timeout(REQUEST_TIMEOUT)
            .header("accept", "application/json");
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        if let Some(body) = body {
            request = request
                .header(CONTENT_TYPE, "application/json")
                .body(body.to_string());
        }
        let response = match request.send().await {
            Ok(response) => response,
            Err(err) if err.is_timeout() => {
                return Err("KingsCode Cloud did not answer in time. Try again.".to_string());
            }
            Err(err) => {
                return Err(format!(
                    "Could not reach KingsCode Cloud: {}",
                    err.without_url()
                ));
            }
        };
        let status = response.status();
        let text = match response.text().await {
            Ok(text) => text,
            Err(err) => {
                return Err(format!(
                    "KingsCode Cloud's answer was cut off: {}",
                    err.without_url()
                ));
            }
        };
        if text.trim().is_empty() {
            return Ok(Answer {
                status,
                body: Value::Null,
            });
        }
        match serde_json::from_str::<Value>(&text) {
            Ok(body) => Ok(Answer { status, body }),
            Err(_) => Err(format!(
                "KingsCode Cloud sent an answer KingsCode cannot read (HTTP {}).",
                status.as_u16()
            )),
        }
    }
}

const SIGNED_OUT: &str =
    "KingsCode isn't signed in to KingsCode Cloud. Sign in under Settings → Deployments.";
const EXPIRED: &str = "This sign-in expired. Start again.";

struct Answer {
    status: StatusCode,
    body: Value,
}

impl Answer {
    /// Cloud's `{"error":{"message"}}`, which is written to be shown as is.
    fn error_message(&self) -> String {
        if self.status == StatusCode::TOO_MANY_REQUESTS {
            return "KingsCode Cloud is limiting requests. Wait a moment, then try again."
                .to_string();
        }
        match self.body.pointer("/error/message").and_then(Value::as_str) {
            Some(message) if !message.trim().is_empty() => message.to_string(),
            _ => format!(
                "KingsCode Cloud refused the request (HTTP {}).",
                self.status.as_u16()
            ),
        }
    }
}

fn failed(message: &str) -> CloudSignInResult {
    CloudSignInResult::Failed {
        message: message.to_string(),
    }
}

/// Only HTTPS carries a session, apart from a test server on this computer.
fn is_allowed_origin(origin: &str) -> bool {
    origin.starts_with("https://") || origin.starts_with("http://127.0.0.1:")
}

fn text(body: &Value, key: &str) -> Option<String> {
    body.get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|value| !value.is_empty())
}

fn seconds(body: &Value, key: &str, default: u32) -> u32 {
    match body
        .get(key)
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
    {
        Some(value) if value > 0 => value,
        _ => default,
    }
}

fn whole(body: &Value, key: &str) -> i64 {
    match body.get(key).and_then(Value::as_i64) {
        Some(value) => value,
        None => 0,
    }
}

/// The account from `/v1/me`: the user and the first account they belong to, which is their own
/// until team accounts arrive.
fn read_account(body: &Value) -> CloudAccount {
    let user = body.get("user");
    let user_text = |key: &str| user.and_then(|user| text(user, key));
    let account = body
        .get("accounts")
        .and_then(Value::as_array)
        .and_then(|accounts| accounts.first());
    CloudAccount {
        email: user_text("email"),
        login: match user_text("github_login") {
            Some(login) => Some(login),
            None => user_text("login"),
        },
        plan: account.and_then(|account| text(account, "plan")),
        balance_micros: match account {
            Some(account) => whole(account, "balance_micros"),
            None => 0,
        },
        is_suspended: account
            .and_then(|account| account.get("is_suspended"))
            .and_then(Value::as_bool)
            == Some(true),
    }
}

fn build_client() -> Option<reqwest::Client> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    match reqwest::Client::builder()
        .user_agent(concat!("KingsCode/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(REQUEST_TIMEOUT)
        // A redirect would take the session to an address nobody checked.
        .redirect(reqwest::redirect::Policy::none())
        .build()
    {
        Ok(client) => Some(client),
        Err(err) => {
            warn!(error = %err, "failed to build the KingsCode Cloud HTTP client");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_https_or_a_local_test_server_carries_the_session() {
        assert!(is_allowed_origin("https://cloud.kingscode.dev"));
        assert!(is_allowed_origin("http://127.0.0.1:4000"));
        assert!(!is_allowed_origin("http://cloud.kingscode.dev"));
        assert!(!is_allowed_origin("http://localhost:4000"));
    }

    #[test]
    fn the_account_reads_the_user_and_their_first_account() {
        let body = json!({
            "user": { "email": "ada@example.com", "github_login": "ada" },
            "accounts": [{ "plan": "payg", "balance_micros": 12_400_000, "is_suspended": false }],
        });
        assert_eq!(
            read_account(&body),
            CloudAccount {
                email: Some("ada@example.com".to_string()),
                login: Some("ada".to_string()),
                plan: Some("payg".to_string()),
                balance_micros: 12_400_000,
                is_suspended: false,
            }
        );
        let bare = read_account(&json!({ "user": {} }));
        assert_eq!(bare.balance_micros, 0);
        assert!(!bare.is_suspended);
    }

    #[test]
    fn cloud_errors_are_shown_as_cloud_wrote_them() {
        let refused = Answer {
            status: StatusCode::BAD_REQUEST,
            body: json!({ "error": { "code": "expired", "message": "The code expired." } }),
        };
        assert_eq!(refused.error_message(), "The code expired.");
        let bare = Answer {
            status: StatusCode::BAD_GATEWAY,
            body: Value::Null,
        };
        assert_eq!(
            bare.error_message(),
            "KingsCode Cloud refused the request (HTTP 502)."
        );
    }

    #[test]
    fn the_default_region_is_saved_checked_and_cleared() {
        let Ok(dir) = tempfile::tempdir() else {
            panic!("tempdir");
        };
        let cloud = Cloud::new(dir.path(), DEFAULT_ORIGIN.to_string(), "test".to_string());
        assert_eq!(cloud.status().default_region, None);
        assert_eq!(cloud.set_default_region(Some(" eu-west ")), Ok(()));
        assert_eq!(cloud.status().default_region.as_deref(), Some("eu-west"));
        assert!(cloud.set_default_region(Some("../etc")).is_err());
        assert_eq!(cloud.set_default_region(None), Ok(()));
        assert_eq!(cloud.status().default_region, None);
    }

    #[test]
    fn a_missing_or_expired_attempt_ends_the_sign_in() {
        let Ok(dir) = tempfile::tempdir() else {
            panic!("tempdir");
        };
        let cloud = Cloud::new(dir.path(), DEFAULT_ORIGIN.to_string(), "test".to_string());
        assert!(matches!(
            cloud.attempt("nope"),
            Err(CloudSignInResult::Failed { .. })
        ));
        let id = cloud.remember(
            Step::EmailCode {
                request_id: "r1".to_string(),
            },
            0,
            0,
        );
        assert!(matches!(
            cloud.attempt(&id),
            Err(CloudSignInResult::Failed { .. })
        ));
    }
}
