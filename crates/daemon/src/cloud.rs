//! KingsCode Cloud, where KingsCode deploys projects: signing in to the user's Cloud account,
//! the account calls Settings makes (balance, top-ups, the default region), the MCP calls agents
//! deploy and manage apps through, and packing a project folder into the ZIP it deploys.
//!
//! The session token Cloud hands back lives in an owner-only file in the data dir, outside the
//! settings that paired devices can read. Only this module reads it, and only to call the one
//! Cloud origin. No RPC result or tool answer carries it, and neither do Cloud's own sign-in IDs:
//! clients name a sign-in by an `attemptId` the daemon makes up. Agents go through the tools in
//! `mcp/tools/cloud.rs`.

mod ai;
mod apps;

pub use apps::{folder_in_project, listed_apps};

use std::collections::HashMap;
use std::io::{Cursor, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use kingscode_protocol::{
    CloudAccount, CloudEmailSignIn, CloudGithubSignIn, CloudRegion, CloudRenewal,
    CloudSignInResult, CloudStatus, CloudTopUp,
};
use parking_lot::Mutex;
use reqwest::{
    Method, StatusCode, Url,
    header::{CONTENT_TYPE, HeaderMap},
};
use serde_json::{Value, json};
use tokio::sync::oneshot;
use tracing::warn;

/// Where KingsCode Cloud answers. Tests and staging point `DaemonConfig::cloud_origin` elsewhere.
pub const DEFAULT_ORIGIN: &str = "https://cloud.kingscode.dev";
const TOKEN_FILE: &str = "kingscode-cloud-token";
const REGION_FILE: &str = "kingscode-cloud-region";
/// Where a new session is written before it replaces the saved one. The folder is locked to its
/// owner first, so on Windows each draft is born owner-only instead of inheriting the data
/// folder's access for the moment before it is locked.
const DRAFTS_FOLDER: &str = "kingscode-cloud-drafts";
const MAX_TOKEN_CHARS: usize = 512;
const MAX_REGION_CHARS: usize = 64;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// The smallest and largest single top-up, in kobo (₦2,000 and ₦500,000).
pub const MIN_TOP_UP_KOBO: i64 = 200_000;
pub const MAX_TOP_UP_KOBO: i64 = 50_000_000;
/// Cloud's usual wait between device-flow polls, when it names none.
const DEFAULT_POLL_SECONDS: u32 = 5;

const MCP_PROTOCOL_VERSION: &str = "2025-06-18";
/// Cloud answers each tool call within its own 60-second deadline for the upstream call.
const CALL_TIMEOUT: Duration = Duration::from_secs(90);
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// Where `tools/call` carries the most the user approved paying for the call. Cloud refuses,
/// uncharged, a call that would cost more.
const MAX_CHARGE_META: &str = "kingscode.cloud/maxChargeMicros";
/// Stands in for the ZIP address when a deployment is priced before anything is uploaded: the
/// user approves the price first. Cloud prices it and never accepts it in a real call.
pub const PENDING_UPLOAD: &str = "kingscode-cloud:pending-upload";

/// The limit on a project ZIP, applied here to the files before they are compressed.
const MAX_PROJECT_BYTES: u64 = 300 * 1024 * 1024;
const ZIP_MIME_TYPE: &str = "application/zip";

/// What agents read when this KingsCode is not signed in.
pub const NOT_SET_UP: &str = "KingsCode Cloud isn't set up yet. Ask the user to sign in under Settings → Deployments, then try again. Never ask for credentials in chat.";
/// Follows an error after which nobody knows whether Cloud ran the call, or charged for it.
const MAY_HAVE_RUN: &str = "The operation may still be running there: check before repeating it.";
const ACCOUNT_CHANGED: &str = "The KingsCode Cloud account changed after the user approved this, so nothing was sent. Ask again so the user can approve it for the current account.";
const TOOLS_SESSION_CHANGED: &str =
    "The KingsCode Cloud sign-in changed while KingsCode was listing its tools. Try again.";
const SESSION_ENDED: &str = "The KingsCode Cloud sign-in has ended. Ask the user to sign in again under Settings → Deployments, then try again. Never ask for credentials in chat.";

/// Folders that are never part of a deployment, ignored by Git or not.
pub(crate) const SKIPPED_FOLDERS: [&str; 2] = [".git", "node_modules"];
/// Environment files that hold sample values rather than secrets.
const SAMPLE_ENV_SUFFIXES: [&str; 3] = [".example", ".sample", ".template"];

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
    /// The sign-out count when the sign-in started; a sign-out since then voids it.
    epoch: u64,
}

/// Reads what a client sent for a card: the answer to hand the waiting tool call, or `None` when
/// it is not a clear yes.
pub type ReadCardAnswer = fn(&Value) -> Option<Value>;

struct PendingCard {
    thread_id: String,
    read_answer: ReadCardAnswer,
    reply: oneshot::Sender<Option<Value>>,
}

/// An app `deploy_project` created, whose first deployment has not been seen to succeed yet.
pub struct NewSite {
    /// The [`Cloud::session_id`] it was deployed under.
    pub session: u64,
    pub service_tag: String,
}

/// What Cloud says a paid call would cost, before the user is asked to approve it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Quote {
    pub price_micros: i64,
    /// `per_30_days`, `per_deploy`, `once` or `free`.
    pub unit: String,
    pub balance_micros: i64,
    /// Why Cloud would refuse the call, written for the agent to relay. No card is shown then.
    pub refusal: Option<String>,
    /// For a static deploy: which free deploy of the month this would be, and the monthly limit.
    pub static_deploy: Option<(u64, u64)>,
    /// What else the price includes, such as the one-time fee for setting up hosting on a first
    /// deploy, written to be shown to the user.
    pub description: Option<String>,
}

#[derive(Default)]
struct SessionState {
    /// How many times the user signed out; a sign-in started before the latest one is void.
    sign_outs: u64,
    /// Bumped whenever a session is saved or deleted.
    version: u64,
    ai_catalog: Option<(Instant, kingscode_agents::cloud_ai::CloudAiCatalog)>,
    /// AI tokens handed out in this session. A request that started with any other token belongs
    /// to an earlier account, and must not continue on this one's credits.
    ai_keys: Vec<String>,
    /// The latest of `ai_keys`. Kept in memory only.
    ai_token: Option<ai::AiToken>,
}

/// The KingsCode Cloud session of this daemon, the sign-ins in progress, the cards open for Cloud
/// calls, and the new sites whose first deployment is running.
pub struct Cloud {
    token_path: PathBuf,
    ai_key_lock: tokio::sync::Mutex<()>,
    /// Held while the device ID is read or created, so two callers never create two.
    device_lock: Mutex<()>,
    app_change_lock: tokio::sync::Mutex<()>,
    region_path: PathBuf,
    origin: String,
    device_label: String,
    client: Option<reqwest::Client>,
    attempts: Mutex<HashMap<String, Attempt>>,
    /// `tools/list` answers with the same catalogue until Cloud is updated, so it is kept until
    /// the session changes or [`Self::forget_tools`] is called, with the [`Self::session_id`] it
    /// was fetched under.
    tools: Mutex<Option<(u64, Vec<Value>)>>,
    pending: Mutex<HashMap<String, PendingCard>>,
    /// By deployment ID.
    new_sites: Mutex<HashMap<String, NewSite>>,
    /// Held while the session file is read, compared, saved or deleted, so a late sign-in or a
    /// stale 401 cannot replace or delete a newer session.
    session: Mutex<SessionState>,
}

impl Cloud {
    /// `device_label` names this session in the dashboard's list of signed-in devices.
    pub fn new(data_dir: &Path, origin: String, device_label: String) -> Self {
        Self {
            token_path: data_dir.join(TOKEN_FILE),
            ai_key_lock: tokio::sync::Mutex::new(()),
            device_lock: Mutex::new(()),
            app_change_lock: tokio::sync::Mutex::new(()),
            region_path: data_dir.join(REGION_FILE),
            origin: origin.trim_end_matches('/').to_string(),
            device_label,
            client: build_client(),
            attempts: Mutex::new(HashMap::new()),
            tools: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            new_sites: Mutex::new(HashMap::new()),
            session: Mutex::new(SessionState {
                // A client keeps a session number between seeing a price and running the action.
                // Starting at a random one stops a number from before a restart from naming a
                // later sign-in. It stays under 2^53, which JavaScript carries exactly.
                version: u64::from(uuid::Uuid::new_v4().as_fields().0) << 20,
                ..SessionState::default()
            }),
        }
    }

    /// Held from the last look at an app or a folder's link until Cloud answered the change that
    /// relies on it. Without it, two chats can each create an app for one folder, or undo each
    /// other's variables, which Cloud only takes as a whole list. Never held while a card is open.
    pub async fn lock_app_changes(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.app_change_lock.lock().await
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
        // Taken before asking Cloud, so a sign-out while this waits rejects the attempt.
        let epoch = self.epoch();
        let body = match self
            .request(
                Method::POST,
                "/v1/auth/github/device",
                Some(json!({})),
                None,
            )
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
            epoch,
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
        let (request_id, interval_seconds, epoch) = match self.attempt(attempt_id) {
            Ok((Step::GithubDevice { request_id }, interval, epoch)) => {
                (request_id, interval, epoch)
            }
            Ok(_) => return failed("That sign-in is not waiting for GitHub."),
            Err(result) => return result,
        };
        let body = json!({ "request_id": request_id, "device_label": self.device_label });
        let answer = self
            .request(Method::POST, "/v1/auth/github/poll", Some(body), None)
            .await;
        match answer {
            Ok(answer) => self.finish_sign_in(attempt_id, interval_seconds, epoch, &answer, true),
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
        // Taken before asking Cloud, so a sign-out while this waits rejects the attempt.
        let epoch = self.epoch();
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
        let attempt_id =
            self.remember(Step::EmailCode { request_id }, 0, expires_in_seconds, epoch);
        Ok(CloudEmailSignIn {
            attempt_id,
            expires_in_seconds,
        })
    }

    /// Checks the emailed code. A wrong code can be typed again until the sign-in expires.
    pub async fn verify_email(&self, attempt_id: &str, code: &str) -> CloudSignInResult {
        let (request_id, epoch) = match self.attempt(attempt_id) {
            Ok((Step::EmailCode { request_id }, _, epoch)) => (request_id, epoch),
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
            Ok(answer) => self.finish_sign_in(attempt_id, 0, epoch, &answer, false),
            Err(message) => failed(&message),
        }
    }

    /// Finishes a sign-in that asked for the code from the user's authenticator app.
    pub async fn verify_two_factor(&self, attempt_id: &str, code: &str) -> CloudSignInResult {
        let (challenge_id, epoch) = match self.attempt(attempt_id) {
            Ok((Step::TwoFactor { challenge_id }, _, epoch)) => (challenge_id, epoch),
            Ok(_) => return failed("That sign-in is not waiting for an authenticator code."),
            Err(result) => return result,
        };
        let body = json!({ "challenge_id": challenge_id, "code": code.trim() });
        match self
            .request(Method::POST, "/v1/auth/2fa/verify", Some(body), None)
            .await
        {
            Ok(answer) => self.finish_sign_in(attempt_id, 0, epoch, &answer, false),
            Err(message) => failed(&message),
        }
    }

    /// Ends the session here and, when Cloud can be reached, there too. Sign-ins still in
    /// progress are voided, so one that Cloud accepts later cannot sign this KingsCode back in.
    ///
    /// # Errors
    /// When the saved session cannot be deleted, so nobody believes they signed out when not; or,
    /// after signing out here, when Cloud answered but did not confirm it ended the session.
    pub async fn sign_out(&self) -> Result<(), String> {
        let token = {
            let mut session = self.session.lock();
            session.sign_outs += 1;
            self.token()
        };
        self.attempts.lock().clear();
        let mut unconfirmed = None;
        if let Ok(token) = token {
            // Signing out here must not depend on Cloud answering.
            match self
                .request(
                    Method::POST,
                    "/v1/auth/logout",
                    Some(json!({})),
                    Some(&token),
                )
                .await
            {
                Ok(answer)
                    if answer.status.is_success() || answer.status == StatusCode::UNAUTHORIZED => {}
                Ok(answer) => unconfirmed = Some(answer.error_message()),
                Err(message) => {
                    warn!(%message, "could not end the KingsCode Cloud session on the server");
                }
            }
        }
        let forgotten = {
            let mut session = self.session.lock();
            self.forget_token(&mut session)
        };
        if let Err(message) = forgotten {
            return Err(message);
        }
        match unconfirmed {
            None => Ok(()),
            Some(message) => Err(format!(
                "Signed out on this computer, but KingsCode Cloud did not confirm it ended the \
                 session ({message}). Remove this device in the KingsCode Cloud dashboard."
            )),
        }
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
        match self
            .request(Method::GET, "/v1/me", None, Some(&token))
            .await
        {
            Ok(Answer { status, .. }) if status == StatusCode::UNAUTHORIZED => {
                match self.forget_rejected_token(&token) {
                    Ok(()) => Ok(None),
                    Err(message) => Err(message),
                }
            }
            Ok(Answer { status, body }) if status.is_success() => {
                let mut account = read_account(&body);
                self.add_wallet_summary(&token, &mut account).await;
                Ok(Some(account))
            }
            Ok(answer) => Err(answer.error_message()),
            Err(message) => Err(message),
        }
    }

    /// Adds renewals and static deploys from `/v1/wallet/summary`. The balance already came from
    /// `/v1/me`, so the account is still shown, without them, when the summary fails.
    async fn add_wallet_summary(&self, token: &str, account: &mut CloudAccount) {
        match self
            .request(Method::GET, "/v1/wallet/summary", None, Some(token))
            .await
        {
            Ok(Answer { status, body }) if status.is_success() => {
                read_wallet_summary(&body, account);
            }
            Ok(answer) => {
                warn!(message = %answer.error_message(), "KingsCode Cloud wallet summary failed");
            }
            Err(message) => warn!(%message, "KingsCode Cloud wallet summary failed"),
        }
    }

    /// A single-use ticket that proves to KingsCode Connect who is signed in here. The session
    /// itself is never sent to Connect. Comes with a fingerprint of that session, so that keys
    /// kept for a retry are never used for another user.
    ///
    /// # Errors
    /// When signed out, or Cloud refuses or cannot be reached.
    pub(crate) async fn connect_ticket(&self) -> Result<(String, String), String> {
        let session = match self.token() {
            Ok(token) => token,
            Err(message) => return Err(message),
        };
        match self
            .request(Method::POST, "/v1/connect/token", None, Some(&session))
            .await
        {
            Ok(answer) if answer.status == StatusCode::UNAUTHORIZED => {
                match self.forget_rejected_token(&session) {
                    Ok(()) => Err(SIGNED_OUT.to_string()),
                    Err(message) => Err(message),
                }
            }
            Ok(answer) if answer.status.is_success() => match text(&answer.body, "token") {
                Some(ticket) if Self::valid_secret(&ticket) => {
                    Ok((ticket, crate::auth::sha256_hex(&session)))
                }
                _ => Err("KingsCode Cloud sent a ticket KingsCode cannot read.".to_string()),
            },
            Ok(answer) => Err(answer.error_message()),
            Err(message) => Err(message),
        }
    }

    /// The regions apps can run in, for the default-region choice in Settings.
    ///
    /// # Errors
    /// When signed out, or Cloud refuses or cannot be reached.
    pub async fn regions(&self) -> Result<Vec<CloudRegion>, String> {
        let answer = match self.call("list_regions", json!({}), None).await {
            Ok(answer) => answer,
            Err(message) => return Err(message),
        };
        let Some(regions) = answer.get("regions").and_then(Value::as_array) else {
            return Err("KingsCode Cloud sent regions KingsCode cannot read.".to_string());
        };
        Ok(regions
            .iter()
            .filter_map(|region| {
                let code = text(region, "code");
                let name = text(region, "name");
                match (code, name) {
                    (Some(code), Some(name)) => Some(CloudRegion { code, name }),
                    (Some(code), None) => Some(CloudRegion {
                        name: code.clone(),
                        code,
                    }),
                    _ => None,
                }
            })
            .collect())
    }

    /// Cloud's tool catalogue: name, description, input schema and annotations of each tool.
    ///
    /// # Errors
    /// When signed out, or Cloud refuses or cannot be reached.
    pub async fn tools(&self) -> Result<Vec<Value>, String> {
        let fetched_under = self.session_id();
        if let Some((session, tools)) = self.tools.lock().clone()
            && session == fetched_under
        {
            return Ok(tools);
        }
        let listed = match self
            .send_mcp(
                Some(fetched_under),
                "tools/list",
                json!({}),
                REQUEST_TIMEOUT,
            )
            .await
        {
            Ok(listed) => listed,
            Err(message) => return Err(message),
        };
        let Some(tools) = listed.get("tools").and_then(Value::as_array) else {
            return Err("KingsCode Cloud sent a tool list KingsCode cannot read.".to_string());
        };
        // A list that arrives after a sign-out or another sign-in belongs to the old session, so
        // it is neither kept nor returned.
        let session = self.session.lock();
        if session.version != fetched_under {
            return Err(TOOLS_SESSION_CHANGED.to_string());
        }
        *self.tools.lock() = Some((fetched_under, tools.clone()));
        drop(session);
        Ok(tools.clone())
    }

    /// Makes the next [`Self::tools`] ask Cloud again, for when Cloud was updated since.
    pub fn forget_tools(&self) {
        *self.tools.lock() = None;
    }

    /// Runs one Cloud tool and returns its payload. `max_charge_micros` is the most the user
    /// approved paying; Cloud refuses, uncharged, a call that would cost more. Nothing is retried:
    /// a call that timed out may still have deployed something.
    ///
    /// # Errors
    /// Cloud's own message when the tool failed, or what went wrong reaching it.
    pub async fn call(
        &self,
        tool: &str,
        arguments: Value,
        max_charge_micros: Option<i64>,
    ) -> Result<Value, String> {
        self.call_in(None, tool, arguments, max_charge_micros).await
    }

    /// [`Self::call`] under the session the user approved it in (see [`Self::session_id`]): when
    /// the daemon has since signed in to another account, or out, nothing is sent.
    ///
    /// # Errors
    /// As [`Self::call`], or when the session changed.
    pub async fn call_in(
        &self,
        session: Option<u64>,
        tool: &str,
        arguments: Value,
        max_charge_micros: Option<i64>,
    ) -> Result<Value, String> {
        self.call_with_approval(session, tool, arguments, max_charge_micros, false)
            .await
    }

    pub(crate) async fn call_with_approval(
        &self,
        session: Option<u64>,
        tool: &str,
        arguments: Value,
        max_charge_micros: Option<i64>,
        user_approved: bool,
    ) -> Result<Value, String> {
        let mut params = json!({ "name": tool, "arguments": arguments });
        let mut meta = serde_json::Map::new();
        if let Some(cap) = max_charge_micros {
            meta.insert(MAX_CHARGE_META.into(), json!(cap));
        }
        if user_approved {
            meta.insert("kingscode.cloud/userApproved".into(), json!(true));
        }
        if !meta.is_empty()
            && let Value::Object(fields) = &mut params
        {
            fields.insert("_meta".into(), Value::Object(meta));
        }
        match self
            .send_mcp(session, "tools/call", params, CALL_TIMEOUT)
            .await
        {
            Ok(result) => Ok(tool_payload(&result)),
            Err(message) => Err(message),
        }
    }

    /// What Cloud would charge for a paid call, without charging or running it.
    ///
    /// # Errors
    /// When signed out, or Cloud cannot price the call or be reached.
    pub async fn quote(
        &self,
        session: Option<u64>,
        tool: &str,
        arguments: &Value,
    ) -> Result<Quote, String> {
        let token = match self.mcp_token(session) {
            Ok(token) => token,
            Err(message) => return Err(message),
        };
        let body = json!({ "name": tool, "arguments": arguments });
        match self
            .request(Method::POST, "/v1/mcp/quote", Some(body), Some(&token))
            .await
        {
            Ok(Answer { status, .. }) if status == StatusCode::UNAUTHORIZED => {
                match self.forget_rejected_token(&token) {
                    Ok(()) => Err(SESSION_ENDED.to_string()),
                    Err(message) => Err(message),
                }
            }
            Ok(Answer { status, body }) if status.is_success() => match read_quote(&body) {
                Some(quote) => Ok(quote),
                None => Err("KingsCode Cloud sent a price KingsCode cannot read.".to_string()),
            },
            Ok(answer) => Err(answer.error_message()),
            Err(message) => Err(message),
        }
    }

    /// The session for an agent's call, or what the agent should tell the user. With
    /// `expected_session`, refuses when the session changed since then (see [`Self::session_id`]).
    fn mcp_token(&self, expected_session: Option<u64>) -> Result<String, String> {
        let session = self.session.lock();
        if expected_session.is_some_and(|expected| expected != session.version) {
            return Err(ACCOUNT_CHANGED.to_string());
        }
        match self.token() {
            Ok(token) => Ok(token),
            Err(message) if message == SIGNED_OUT => Err(NOT_SET_UP.to_string()),
            Err(message) => Err(message),
        }
    }

    /// Sends one JSON-RPC request to Cloud's MCP endpoint and returns its `result`. A tool that
    /// failed is an `Err` with Cloud's text, which is already written for agents.
    async fn send_mcp(
        &self,
        session: Option<u64>,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let token = match self.mcp_token(session) {
            Ok(token) => token,
            Err(message) => return Err(message),
        };
        let Some(client) = &self.client else {
            return Err(
                "KingsCode could not set up a secure connection to KingsCode Cloud.".to_string(),
            );
        };
        if !is_allowed_origin(&self.origin) {
            return Err("KingsCode Cloud's address is not secure.".to_string());
        }
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let sent = client
            .post(format!("{}/v1/mcp", self.origin))
            .timeout(timeout)
            .bearer_auth(&token)
            .header("accept", "application/json")
            .header("mcp-protocol-version", MCP_PROTOCOL_VERSION)
            .header(CONTENT_TYPE, "application/json")
            .body(body.to_string())
            .send()
            .await;
        let response = match sent {
            Ok(response) => response,
            Err(err) if err.is_timeout() => {
                return Err(format!(
                    "KingsCode Cloud did not answer in time. {MAY_HAVE_RUN}"
                ));
            }
            // Without a connection nothing was sent. Any later failure hides what Cloud did.
            Err(err) if err.is_connect() => {
                return Err(format!(
                    "Could not reach KingsCode Cloud: {}",
                    err.without_url()
                ));
            }
            Err(err) => {
                return Err(format!(
                    "KingsCode lost its connection to KingsCode Cloud: {}. {MAY_HAVE_RUN}",
                    err.without_url()
                ));
            }
        };
        let status = response.status();
        if status == StatusCode::UNAUTHORIZED {
            // Revoked from the dashboard, or expired: this KingsCode is signed out at once,
            // unless a newer session replaced this one while the request was in flight.
            return match self.forget_rejected_token(&token) {
                Ok(()) => Err(SESSION_ENDED.to_string()),
                Err(message) => Err(message),
            };
        }
        if status == StatusCode::TOO_MANY_REQUESTS {
            return Err(
                "KingsCode Cloud is limiting requests. Wait a minute, then try again.".to_string(),
            );
        }
        let text = match response.text().await {
            Ok(text) => text,
            Err(err) => {
                return Err(format!(
                    "KingsCode Cloud's answer was cut off: {}. {MAY_HAVE_RUN}",
                    err.without_url()
                ));
            }
        };
        match serde_json::from_str::<Value>(&text) {
            Ok(message) => read_result(&message),
            Err(_) => Err(format!(
                "KingsCode Cloud sent an answer KingsCode cannot read (HTTP {}). {MAY_HAVE_RUN}",
                status.as_u16()
            )),
        }
    }

    /// Uploads a project ZIP and returns the `zip_url` Cloud deploys it from.
    ///
    /// # Errors
    /// Cloud's refusal, an upload address that is not secure, or a failed upload.
    pub async fn upload(
        &self,
        session: Option<u64>,
        filename: &str,
        zip: Vec<u8>,
        max_charge_micros: Option<i64>,
    ) -> Result<String, String> {
        let slot = match self
            .call_in(
                session,
                "create_zip_upload",
                json!({ "filename": filename }),
                max_charge_micros,
            )
            .await
        {
            Ok(slot) => slot,
            Err(message) => return Err(message),
        };
        let text = |key: &str| slot.get(key).and_then(Value::as_str);
        let (Some(upload_url), Some(zip_url)) = (text("upload_url"), text("zip_url")) else {
            return Err("KingsCode Cloud sent no place to upload the project to.".to_string());
        };
        let upload_url = match Url::parse(upload_url) {
            // Plain HTTP would expose the project; only a test server on this computer uses it.
            Ok(url) if url.scheme() == "https" || self.origin.starts_with("http://127.0.0.1:") => {
                url
            }
            _ => {
                return Err(
                    "KingsCode Cloud sent an upload address that is not secure.".to_string()
                );
            }
        };
        let Some(client) = &self.client else {
            return Err(
                "KingsCode could not set up a secure connection to KingsCode Cloud.".to_string(),
            );
        };
        // The address is its own permission: the session stays out of this request.
        let sent = client
            .put(upload_url)
            .timeout(UPLOAD_TIMEOUT)
            .header(CONTENT_TYPE, ZIP_MIME_TYPE)
            .body(zip)
            .send()
            .await;
        match sent {
            Ok(response) if response.status().is_success() => Ok(zip_url.to_string()),
            Ok(response) => Err(format!(
                "Uploading the project to KingsCode Cloud failed (HTTP {}).",
                response.status().as_u16()
            )),
            // The address in the error would carry the upload permission.
            Err(err) => Err(format!(
                "Uploading the project to KingsCode Cloud failed: {}",
                err.without_url()
            )),
        }
    }

    /// Registers a card; the receiver gets the user's answer as `read_answer` reads it (`None`
    /// when they declined), or an error when the card closes without one.
    pub fn ask(
        &self,
        thread_id: &str,
        request_id: &str,
        read_answer: ReadCardAnswer,
    ) -> oneshot::Receiver<Option<Value>> {
        let (reply, answer) = oneshot::channel();
        self.pending.lock().insert(
            request_id.to_string(),
            PendingCard {
                thread_id: thread_id.to_string(),
                read_answer,
                reply,
            },
        );
        answer
    }

    /// How to read answers to `request_id`, when it is an open card of `thread_id`.
    pub fn pending_card(&self, thread_id: &str, request_id: &str) -> Option<ReadCardAnswer> {
        self.pending
            .lock()
            .get(request_id)
            .filter(|pending| pending.thread_id == thread_id)
            .map(|pending| pending.read_answer)
    }

    /// Hands the user's answer to the waiting tool call.
    pub fn answer(&self, request_id: &str, answer: Option<Value>) {
        let pending = self.pending.lock().remove(request_id);
        if let Some(pending) = pending {
            // The agent may have stopped waiting meanwhile.
            let _ = pending.reply.send(answer);
        }
    }

    /// Remembers that `deployment_id` is the first deployment of a new app.
    pub fn remember_new_site(&self, deployment_id: &str, site: NewSite) {
        self.new_sites
            .lock()
            .insert(deployment_id.to_string(), site);
    }

    /// The new app `deployment_id` created, handed out only once.
    pub fn take_new_site(&self, deployment_id: &str) -> Option<NewSite> {
        self.new_sites.lock().remove(deployment_id)
    }

    /// Forgets a card that closed without an answer.
    pub fn forget_request(&self, request_id: &str) {
        self.pending.lock().remove(request_id);
    }

    /// Ends every open card of `thread_id`, whose turn ended.
    pub fn end_thread(&self, thread_id: &str) {
        self.pending
            .lock()
            .retain(|_, pending| pending.thread_id != thread_id);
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
                return match self.forget_rejected_token(&token) {
                    Ok(()) => Err(SIGNED_OUT.to_string()),
                    Err(message) => Err(message),
                };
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

    /// The current sign-out count, for a sign-in that is starting now.
    fn epoch(&self) -> u64 {
        self.session.lock().sign_outs
    }

    /// Names the session saved now. It changes whenever a session is saved or deleted, so a call
    /// the user approved can be refused if it would run under a different account.
    pub fn session_id(&self) -> u64 {
        self.session.lock().version
    }

    /// Saves the session a sign-in returned, unless the user signed out after it started.
    fn save_token(&self, token: &str, epoch: u64) -> Result<(), String> {
        let mut session = self.session.lock();
        if session.sign_outs != epoch {
            return Err(
                "You signed out while this sign-in was waiting. Sign in again.".to_string(),
            );
        }
        if !Self::valid_secret(token) {
            return Err("KingsCode Cloud sent a session KingsCode cannot use.".to_string());
        }
        if let Err(message) = Self::delete_secret(&self.old_ai_key_path()) {
            return Err(message);
        }
        if let Err(message) = Self::save_secret(&self.token_path, token) {
            return Err(message);
        }
        *self.tools.lock() = None;
        session.ai_catalog = None;
        session.ai_keys.clear();
        session.ai_token = None;
        session.version += 1;
        Ok(())
    }

    fn valid_secret(secret: &str) -> bool {
        !secret.is_empty()
            && secret.len() <= MAX_TOKEN_CHARS
            && secret.chars().all(|c| c.is_ascii_graphic())
    }

    /// Lock the empty draft to its owner before writing a session or device ID to it.
    fn save_secret(path: &Path, secret: &str) -> Result<(), String> {
        let drafts = path.with_file_name(DRAFTS_FOLDER);
        let draft = drafts.join(uuid::Uuid::new_v4().to_string());
        let saved = std::fs::create_dir_all(&drafts)
            .and_then(|()| restrict_folder_to_owner(&drafts))
            .and_then(|()| kingscode_agents::mcp_access::write_private_file(&draft, ""))
            .and_then(|()| restrict_to_owner(&draft))
            .and_then(|()| std::fs::write(&draft, secret))
            .and_then(|()| std::fs::rename(&draft, path));
        match saved {
            Ok(()) => Ok(()),
            Err(err) => {
                warn!(error = %err, "failed to save KingsCode Cloud credentials");
                let _ = std::fs::remove_file(&draft);
                Err("KingsCode could not save the KingsCode Cloud credentials.".to_string())
            }
        }
    }

    /// Deletes the saved session only if it is still the one Cloud just rejected, so a 401 for an
    /// old session never signs out a newer one saved while that request was in flight.
    ///
    /// # Errors
    /// The session file can't be read (it is kept, unverified) or deleted.
    fn forget_rejected_token(&self, rejected: &str) -> Result<(), String> {
        let mut session = self.session.lock();
        match std::fs::read_to_string(&self.token_path) {
            Ok(current) if current.trim() == rejected => self.forget_token(&mut session),
            Ok(_) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => {
                warn!(error = %err, "failed to read the KingsCode Cloud session");
                Err("KingsCode could not read the KingsCode Cloud session.".to_string())
            }
        }
    }

    /// Deletes the saved session. The caller holds `session`, passed in to record the change.
    fn forget_token(&self, session: &mut SessionState) -> Result<(), String> {
        *self.tools.lock() = None;
        session.ai_catalog = None;
        session.ai_keys.clear();
        session.ai_token = None;
        session.version += 1;
        // Try both, so a stuck old AI key never keeps the user signed in.
        let key_deleted = Self::delete_secret(&self.old_ai_key_path());
        let token_deleted = Self::delete_secret(&self.token_path);
        token_deleted.and(key_deleted)
    }

    fn delete_secret(path: &Path) -> Result<(), String> {
        match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => {
                warn!(error = %err, "failed to delete the KingsCode Cloud session");
                Err("KingsCode could not sign out of KingsCode Cloud.".to_string())
            }
        }
    }

    fn remember(
        &self,
        step: Step,
        interval_seconds: u32,
        expires_in_seconds: u32,
        epoch: u64,
    ) -> String {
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
                epoch,
            },
        );
        attempt_id
    }

    /// A copy of a live attempt's step, or the result that ends a missing or expired one.
    fn attempt(&self, attempt_id: &str) -> Result<(Step, u32, u64), CloudSignInResult> {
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
        Ok((step, attempt.interval_seconds, attempt.epoch))
    }

    /// Turns Cloud's answer to a poll or a code into where the sign-in stands. `ends_on_error`
    /// is for the device flow, where a refusal (expired, denied) cannot be retried.
    fn finish_sign_in(
        &self,
        attempt_id: &str,
        interval_seconds: u32,
        epoch: u64,
        answer: &Answer,
        ends_on_error: bool,
    ) -> CloudSignInResult {
        let body = &answer.body;
        if answer.status.is_success()
            && let Some(token) = text(body, "token")
        {
            self.attempts.lock().remove(attempt_id);
            return match self.save_token(&token, epoch) {
                Ok(()) => CloudSignInResult::SignedIn,
                Err(message) => failed(&message),
            };
        }
        if let Some(challenge_id) = text(body, "challenge_id") {
            self.attempts.lock().remove(attempt_id);
            let attempt_id = self.remember(Step::TwoFactor { challenge_id }, 0, 600, epoch);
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
        self.request_with(method, path, body, token, HeaderMap::new())
            .await
    }

    /// [`Self::request`] with extra headers.
    async fn request_with(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        token: Option<&str>,
        headers: HeaderMap,
    ) -> Result<Answer, String> {
        let Some(client) = &self.client else {
            return Err(
                "KingsCode could not set up a secure connection to KingsCode Cloud.".to_string(),
            );
        };
        if !is_allowed_origin(&self.origin) {
            return Err("KingsCode Cloud's address is not secure.".to_string());
        }
        let mut request = client
            .request(method, format!("{}{path}", self.origin))
            .timeout(REQUEST_TIMEOUT)
            .headers(headers)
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
        // A 401 must reach the caller even when its body is missing or not JSON (an HTML error
        // page), or a revoked session would stay saved.
        let unauthorized = Answer {
            status,
            body: Value::Null,
        };
        let text = match response.text().await {
            Ok(text) => text,
            Err(_) if status == StatusCode::UNAUTHORIZED => return Ok(unauthorized),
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
            Err(_) if status == StatusCode::UNAUTHORIZED => Ok(unauthorized),
            Err(_) => Err(format!(
                "KingsCode Cloud sent an answer KingsCode cannot read (HTTP {}).",
                status.as_u16()
            )),
        }
    }
}

const SIGNED_OUT: &str =
    "KingsCode isn't signed in to KingsCode Cloud. Sign in under Settings → Deployments.";
pub(crate) const EXPIRED: &str = "This sign-in expired. Start again.";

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

/// Only HTTPS carries a session, apart from a test server on this computer. The origin is parsed,
/// not prefix-matched, so `http://127.0.0.1:80@remote.example` (userinfo, host `remote.example`)
/// is refused.
fn is_allowed_origin(origin: &str) -> bool {
    let Ok(url) = url::Url::parse(origin) else {
        return false;
    };
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    match url.scheme() {
        "https" => url.host_str().is_some(),
        "http" => url.host_str() == Some("127.0.0.1"),
        _ => false,
    }
}

/// Keeps the session file readable by its owner only. Unix files are created `0600`; on Windows
/// the file would inherit the data dir's ACL, so inheritance is removed and only the owner is
/// granted access. Failing here refuses to save the session rather than leave it exposed.
#[cfg(windows)]
fn restrict_to_owner(path: &Path) -> std::io::Result<()> {
    let mut command = std::process::Command::new("icacls");
    // `*S-1-3-4` is OWNER RIGHTS: the file's owner, who just created it.
    command
        .arg(path)
        .args(["/inheritance:r", "/grant:r", "*S-1-3-4:F"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    kingscode_env::shell::hide_std_console_window(&mut command);
    match command.status() {
        Ok(status) if status.success() => Ok(()),
        Ok(status) => Err(std::io::Error::other(format!(
            "icacls exited with {status}"
        ))),
        Err(err) => Err(err),
    }
}

#[cfg(not(windows))]
fn restrict_to_owner(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

/// Locks `folder` to its owner and makes files created in it inherit that, so a file is
/// owner-only from the moment it exists.
#[cfg(windows)]
fn restrict_folder_to_owner(folder: &Path) -> std::io::Result<()> {
    let mut command = std::process::Command::new("icacls");
    // `*S-1-3-4` is OWNER RIGHTS; `(OI)(CI)` passes it on to the files and folders created inside.
    command
        .arg(folder)
        .args(["/inheritance:r", "/grant:r", "*S-1-3-4:(OI)(CI)F"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    kingscode_env::shell::hide_std_console_window(&mut command);
    match command.status() {
        Ok(status) if status.success() => Ok(()),
        Ok(status) => Err(std::io::Error::other(format!(
            "icacls exited with {status}"
        ))),
        Err(err) => Err(err),
    }
}

/// Elsewhere each draft is created with mode 0600, owner-only from the start.
#[cfg(not(windows))]
fn restrict_folder_to_owner(_folder: &Path) -> std::io::Result<()> {
    Ok(())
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
        renewals_due: Vec::new(),
        static_deploys: 0,
        deploy_limit: 0,
        features: match body.get("features").and_then(Value::as_array) {
            Some(features) => features
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect(),
            None => Vec::new(),
        },
    }
}

/// Renewals and static deploys from `/v1/wallet/summary`. A renewal is covered when the balance
/// pays for it and every renewal due before it.
fn read_wallet_summary(body: &Value, account: &mut CloudAccount) {
    account.static_deploys = count(body, "static_deploys");
    account.deploy_limit = count(body, "deploy_limit");
    let mut renewals: Vec<(String, String, i64)> =
        match body.get("services").and_then(Value::as_array) {
            Some(services) => services
                .iter()
                .filter(|service| service.get("stopped").and_then(Value::as_bool) != Some(true))
                .filter_map(|service| {
                    let renewal = service.get("renewal").filter(|renewal| !renewal.is_null());
                    let Some((renewal, due_at)) = renewal
                        .and_then(|renewal| text(renewal, "due_at").map(|due| (renewal, due)))
                    else {
                        return None;
                    };
                    let label = match text(service, "label") {
                        Some(label) => label,
                        None => "An app".to_string(),
                    };
                    Some((due_at, label, whole(renewal, "amount_micros")))
                })
                .collect(),
            None => Vec::new(),
        };
    // RFC 3339 times in one zone sort in time order.
    renewals.sort();
    let mut due_micros: i64 = 0;
    account.renewals_due = renewals
        .into_iter()
        .map(|(period_end, label, price_micros)| {
            due_micros = due_micros.saturating_add(price_micros);
            CloudRenewal {
                label,
                period_end,
                price_micros,
                is_covered: due_micros <= account.balance_micros,
            }
        })
        .collect();
}

fn count(body: &Value, key: &str) -> u32 {
    match body
        .get(key)
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
    {
        Some(value) => value,
        None => 0,
    }
}

/// The answer of `POST /v1/mcp/quote`; `None` when it lacks the price or the balance.
fn read_quote(body: &Value) -> Option<Quote> {
    let (Some(price_micros), Some(balance_micros)) = (
        body.get("price_micros").and_then(Value::as_i64),
        body.get("balance_micros").and_then(Value::as_i64),
    ) else {
        return None;
    };
    let static_deploy = body.get("static_deploy").and_then(|deploy| {
        match (
            deploy.get("number").and_then(Value::as_u64),
            deploy.get("limit").and_then(Value::as_u64),
        ) {
            (Some(number), Some(limit)) => Some((number, limit)),
            _ => None,
        }
    });
    Some(Quote {
        price_micros,
        unit: match text(body, "unit") {
            Some(unit) => unit,
            None if price_micros == 0 => "free".to_string(),
            None => "once".to_string(),
        },
        balance_micros,
        refusal: text(body, "refusal"),
        static_deploy,
        description: text(body, "description"),
    })
}

/// The `result` of a JSON-RPC answer, or the message of its error or failed tool. Cloud writes
/// both for agents, so they pass through as written.
fn read_result(message: &Value) -> Result<Value, String> {
    if let Some(error) = message.get("error").filter(|error| !error.is_null()) {
        return Err(match error.get("message").and_then(Value::as_str) {
            Some(message) => message.to_string(),
            None => "KingsCode Cloud refused the request.".to_string(),
        });
    }
    let Some(result) = message.get("result") else {
        return Err("KingsCode Cloud sent an answer without a result.".to_string());
    };
    if result.get("isError").and_then(Value::as_bool) == Some(true) {
        return Err(match result_text(result) {
            Some(text) => text.to_string(),
            None => "KingsCode Cloud could not do that.".to_string(),
        });
    }
    Ok(result.clone())
}

fn result_text(result: &Value) -> Option<&str> {
    result.pointer("/content/0/text").and_then(Value::as_str)
}

/// What a tool answered. Lists come wrapped as `{"result": [...]}`, which is undone here.
fn tool_payload(result: &Value) -> Value {
    if let Some(Value::Object(fields)) = result.get("structuredContent") {
        return match fields.get("result") {
            Some(list) if fields.len() == 1 => list.clone(),
            _ => Value::Object(fields.clone()),
        };
    }
    match result_text(result) {
        Some(text) => match serde_json::from_str(text) {
            Ok(payload) => payload,
            Err(_) => json!(text),
        },
        None => result.clone(),
    }
}

/// A project folder packed for upload.
pub struct ProjectZip {
    pub bytes: Vec<u8>,
    pub files: usize,
    /// Environment files left out, so the agent can offer their values another way.
    pub skipped_env_files: Vec<String>,
}

/// `.env` and its variants, apart from samples.
fn is_env_file(name: &str) -> bool {
    (name == ".env" || name.starts_with(".env."))
        && !SAMPLE_ENV_SUFFIXES
            .iter()
            .any(|suffix| name.ends_with(suffix))
}

/// Packs `folder`, following its `.gitignore` files. Also leaves out `.git`, `node_modules`,
/// symlinks (which could lead outside the project) and `.env` files. Blocks on the disk.
///
/// # Errors
/// When the folder has nothing to deploy, cannot be read, or is over the upload limit.
pub fn pack_folder(folder: &Path) -> Result<ProjectZip, String> {
    match pack(folder, true) {
        // Build output such as `dist/*` is usually ignored by a `.gitignore` above it.
        Ok(packed) if packed.files == 0 => match pack(folder, false) {
            Ok(packed) if packed.files == 0 => {
                Err("That folder has no files to deploy.".to_string())
            }
            other => other,
        },
        other => other,
    }
}

const OVER_UPLOAD_LIMIT: &str = "The project is over the 300 MiB upload limit. Deploy only the build output folder, or add large files to .gitignore.";

/// Reads up to `limit` bytes of the file at `path`.
fn read_at_most(path: &Path, limit: u64) -> std::io::Result<Vec<u8>> {
    use std::io::Read;
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(err) => return Err(err),
    };
    let mut contents = Vec::new();
    match file.take(limit).read_to_end(&mut contents) {
        Ok(_) => Ok(contents),
        Err(err) => Err(err),
    }
}

fn pack(folder: &Path, follows_parent_ignores: bool) -> Result<ProjectZip, String> {
    let walker = ignore::WalkBuilder::new(folder)
        .hidden(false)
        .parents(follows_parent_ignores)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|entry| {
            !SKIPPED_FOLDERS
                .iter()
                .any(|skipped| entry.depth() > 0 && entry.file_name() == *skipped)
        })
        .sort_by_file_path(Path::cmp)
        .build();
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let mut files = 0;
    let mut packed_bytes = 0;
    let mut skipped_env_files = Vec::new();
    for entry in walker {
        let entry = match entry {
            Ok(entry) => entry,
            Err(err) => return Err(format!("Could not read the project folder: {err}")),
        };
        if !entry.file_type().is_some_and(|kind| kind.is_file()) {
            continue;
        }
        let Ok(relative) = entry.path().strip_prefix(folder) else {
            continue;
        };
        // ZIP paths use forward slashes on every system.
        let name = relative
            .components()
            .map(|part| part.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/");
        if is_env_file(&entry.file_name().to_string_lossy()) {
            skipped_env_files.push(name);
            continue;
        }
        // Checked before reading, so an enormous folder cannot fill the memory.
        let listed_bytes = match entry.metadata() {
            Ok(metadata) => metadata.len(),
            Err(err) => return Err(format!("Could not read {name}: {err}")),
        };
        let remaining = MAX_PROJECT_BYTES.saturating_sub(packed_bytes);
        if listed_bytes > remaining {
            return Err(OVER_UPLOAD_LIMIT.to_string());
        }
        // A file a build is still writing can grow after that check: read one byte past the
        // budget at most, and count what was read.
        let contents = match read_at_most(entry.path(), remaining.saturating_add(1)) {
            Ok(contents) => contents,
            Err(err) => return Err(format!("Could not read {name}: {err}")),
        };
        let read_bytes = match u64::try_from(contents.len()) {
            Ok(read_bytes) => read_bytes,
            Err(_) => u64::MAX,
        };
        if read_bytes > remaining {
            return Err(OVER_UPLOAD_LIMIT.to_string());
        }
        packed_bytes = packed_bytes.saturating_add(read_bytes);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .unix_permissions(file_mode(entry.path()));
        let written = zip
            .start_file(name.as_str(), options)
            .map_err(|err| err.to_string())
            .and_then(|()| zip.write_all(&contents).map_err(|err| err.to_string()));
        if let Err(err) = written {
            return Err(format!("Could not pack {name}: {err}"));
        }
        files += 1;
    }
    match zip.finish() {
        Ok(packed) => Ok(ProjectZip {
            bytes: packed.into_inner(),
            files,
            skipped_env_files,
        }),
        Err(err) => Err(format!("Could not pack the project: {err}")),
    }
}

/// Keeps scripts such as `gradlew` executable on the build server.
fn file_mode(path: &Path) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(metadata) = std::fs::metadata(path)
            && metadata.permissions().mode() & 0o111 != 0
        {
            return 0o755;
        }
    }
    #[cfg(not(unix))]
    let _ = path;
    0o644
}

fn build_client() -> Option<reqwest::Client> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    match reqwest::Client::builder()
        .user_agent(concat!("KingsCode/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(REQUEST_TIMEOUT)
        // Replaying a POST could replace an AI token or repeat a purchase.
        .retry(reqwest::retry::never())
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
    fn reads_stop_one_byte_past_the_limit() {
        let dir = match tempfile::tempdir() {
            Ok(dir) => dir,
            Err(err) => panic!("tempdir: {err}"),
        };
        let path = dir.path().join("growing.bin");
        if let Err(err) = std::fs::write(&path, [7_u8; 10]) {
            panic!("write: {err}");
        }
        assert_eq!(read_at_most(&path, 4).ok(), Some(vec![7_u8; 4]));
        assert_eq!(read_at_most(&path, 64).ok(), Some(vec![7_u8; 10]));
    }

    #[test]
    fn only_https_or_a_local_test_server_carries_the_session() {
        assert!(is_allowed_origin("https://cloud.kingscode.dev"));
        assert!(is_allowed_origin("http://127.0.0.1:4000"));
        assert!(!is_allowed_origin("http://cloud.kingscode.dev"));
        assert!(!is_allowed_origin("http://localhost:4000"));
        assert!(!is_allowed_origin("http://127.0.0.1:80@remote.example"));
        assert!(!is_allowed_origin("https://user:pass@cloud.kingscode.dev"));
    }

    #[test]
    fn the_account_reads_the_user_and_their_first_account() {
        let body = json!({
            "user": { "email": "ada@example.com", "github_login": "ada" },
            "features": ["ai"],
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
                renewals_due: Vec::new(),
                static_deploys: 0,
                deploy_limit: 0,
                features: vec!["ai".to_string()],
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
            0,
        );
        assert!(matches!(
            cloud.attempt(&id),
            Err(CloudSignInResult::Failed { .. })
        ));
    }
    #[test]
    fn renewals_are_covered_in_due_order_until_the_balance_runs_out() {
        let mut account = read_account(&json!({
            "accounts": [{ "balance_micros": 10_000_000 }],
        }));
        let summary = json!({
            "static_deploys": 4,
            "deploy_limit": 30,
            "services": [
                { "label": "api", "stopped": false,
                  "renewal": { "due_at": "2027-01-20T00:00:00Z", "amount_micros": 6_000_000 } },
                { "label": "shop", "stopped": false,
                  "renewal": { "due_at": "2027-01-05T00:00:00Z", "amount_micros": 5_000_000 } },
                { "label": "old", "stopped": true,
                  "renewal": { "due_at": "2027-01-01T00:00:00Z", "amount_micros": 1 } },
                { "label": "site", "stopped": false, "renewal": null },
            ],
        });
        read_wallet_summary(&summary, &mut account);
        assert_eq!((account.static_deploys, account.deploy_limit), (4, 30));
        let shown: Vec<(&str, bool)> = account
            .renewals_due
            .iter()
            .map(|renewal| (renewal.label.as_str(), renewal.is_covered))
            .collect();
        assert_eq!(shown, [("shop", true), ("api", false)]);
    }

    #[test]
    fn a_quote_needs_a_price_and_a_balance() {
        let quote = read_quote(&json!({
            "price_micros": 0, "unit": "free", "balance_micros": 12_400_000,
            "refusal": null, "static_deploy": { "number": 4, "limit": 30 },
        }));
        assert_eq!(
            quote,
            Some(Quote {
                price_micros: 0,
                unit: "free".to_string(),
                balance_micros: 12_400_000,
                refusal: None,
                static_deploy: Some((4, 30)),
                description: None,
            })
        );
        let refused = read_quote(&json!({
            "price_micros": 6_820_000, "unit": "per_30_days", "balance_micros": 0,
            "refusal": "Your balance is too low. Nothing was charged.",
        }));
        assert_eq!(
            refused.and_then(|quote| quote.refusal).as_deref(),
            Some("Your balance is too low. Nothing was charged.")
        );
        assert_eq!(read_quote(&json!({ "unit": "free" })), None);
    }

    fn write(root: &Path, name: &str, contents: &str) {
        let path = root.join(name);
        if let Some(parent) = path.parent()
            && let Err(err) = std::fs::create_dir_all(parent)
        {
            panic!("create folder: {err}");
        }
        if let Err(err) = std::fs::write(path, contents) {
            panic!("write {name}: {err}");
        }
    }

    fn packed_names(folder: &Path) -> (Vec<String>, Vec<String>) {
        let packed = match pack_folder(folder) {
            Ok(packed) => packed,
            Err(message) => panic!("pack: {message}"),
        };
        let archive = match zip::ZipArchive::new(Cursor::new(packed.bytes)) {
            Ok(archive) => archive,
            Err(err) => panic!("read zip: {err}"),
        };
        let names: Vec<String> = archive
            .file_names()
            .filter_map(Result::ok)
            .map(|name| name.into_owned())
            .collect();
        assert_eq!(names.len(), packed.files);
        (names, packed.skipped_env_files)
    }

    #[test]
    fn packing_leaves_out_ignored_files_secrets_and_links() {
        let Ok(dir) = tempfile::tempdir() else {
            panic!("tempdir");
        };
        let root = dir.path();
        write(root, ".gitignore", "*.pem\ndist/*\n");
        write(root, "index.html", "<h1>hi</h1>");
        write(root, "assets/app.js", "1");
        write(root, "deploy.pem", "private");
        write(root, ".env", "KEY=1");
        write(root, "api/.env.local", "KEY=1");
        write(root, ".env.example", "KEY=");
        write(root, "node_modules/pkg/index.js", "1");
        write(root, ".git/config", "token");
        write(root, "dist/index.html", "built");
        #[cfg(unix)]
        if let Err(err) = std::os::unix::fs::symlink("/etc/hosts", root.join("hosts")) {
            panic!("symlink: {err}");
        }

        let (mut names, skipped) = packed_names(root);
        names.sort();
        assert_eq!(
            names,
            [".env.example", ".gitignore", "assets/app.js", "index.html"]
        );
        assert_eq!(skipped, [".env", "api/.env.local"]);

        // Ignored by the folder above, but asked for by name.
        assert_eq!(packed_names(&root.join("dist")).0, ["index.html"]);
    }

    #[test]
    fn an_empty_folder_is_refused() {
        let Ok(dir) = tempfile::tempdir() else {
            panic!("tempdir");
        };
        assert!(pack_folder(dir.path()).is_err());
    }

    #[test]
    fn answers_are_unwrapped_and_failures_pass_through_as_written() {
        let list =
            json!({ "result": { "structuredContent": { "result": [1] }, "isError": false } });
        assert_eq!(
            read_result(&list).map(|result| tool_payload(&result)),
            Ok(json!([1]))
        );
        let text_only =
            json!({ "result": { "content": [{ "type": "text", "text": "{\"a\":1}" }] } });
        assert_eq!(
            read_result(&text_only).map(|result| tool_payload(&result)),
            Ok(json!({ "a": 1 }))
        );
        let failed = json!({ "result": { "isError": true,
            "content": [{ "text": "Your balance is too low. Nothing was charged." }] } });
        assert_eq!(
            read_result(&failed),
            Err("Your balance is too low. Nothing was charged.".to_string())
        );
        let refused = json!({ "error": { "code": -32602, "message": "Unknown tool" } });
        assert_eq!(read_result(&refused), Err("Unknown tool".to_string()));
    }

    #[test]
    fn a_sign_in_started_before_sign_out_cannot_save_its_session() {
        let Ok(dir) = tempfile::tempdir() else {
            panic!("tempdir");
        };
        let cloud = Cloud::new(dir.path(), DEFAULT_ORIGIN.to_string(), "test".to_string());
        let started = cloud.epoch();
        cloud.session.lock().sign_outs += 1;
        assert!(cloud.save_token("late-token", started).is_err());
        assert!(!cloud.status().signed_in);
        assert_eq!(cloud.save_token("fresh-token", cloud.epoch()), Ok(()));
        assert!(cloud.status().signed_in);
    }

    #[test]
    fn a_saved_session_leaves_no_draft_behind() {
        let Ok(dir) = tempfile::tempdir() else {
            panic!("tempdir");
        };
        let cloud = Cloud::new(dir.path(), DEFAULT_ORIGIN.to_string(), "test".to_string());
        assert_eq!(cloud.save_token("token-a", cloud.epoch()), Ok(()));
        assert_eq!(cloud.save_token("token-b", cloud.epoch()), Ok(()));
        assert_eq!(cloud.token(), Ok("token-b".to_string()));
        let drafts = dir.path().join(DRAFTS_FOLDER);
        let Ok(mut left) = std::fs::read_dir(&drafts) else {
            panic!("the drafts folder should exist");
        };
        assert!(left.next().is_none(), "a draft was left behind");
        // Locked to its owner: nothing is inherited from the data folder.
        #[cfg(windows)]
        {
            let Ok(listed) = std::process::Command::new("icacls").arg(&drafts).output() else {
                panic!("icacls");
            };
            let listed = String::from_utf8_lossy(&listed.stdout);
            assert!(!listed.contains("(I)"), "inherited access: {listed}");
            assert!(
                listed.contains("(OI)(CI)"),
                "not passed on to drafts: {listed}"
            );
        }
    }

    #[tokio::test]
    async fn a_tool_list_is_reused_only_by_the_session_that_fetched_it() {
        let Ok(dir) = tempfile::tempdir() else {
            panic!("tempdir");
        };
        // Nothing listens on port 1, so any request fails fast instead of reaching Cloud.
        let cloud = Cloud::new(
            dir.path(),
            "http://127.0.0.1:1".to_string(),
            "test".to_string(),
        );
        assert_eq!(cloud.save_token("account-a", cloud.epoch()), Ok(()));
        let listed = vec![json!({ "name": "deploy" })];
        *cloud.tools.lock() = Some((cloud.session_id(), listed.clone()));
        assert_eq!(cloud.tools().await, Ok(listed.clone()));
        // A list kept from an earlier session is never handed to the current one.
        let earlier = cloud.session_id();
        assert_eq!(cloud.save_token("account-b", cloud.epoch()), Ok(()));
        *cloud.tools.lock() = Some((earlier, listed));
        assert!(cloud.tools().await.is_err());
    }

    #[test]
    fn a_401_for_an_old_session_keeps_the_newer_one() {
        let Ok(dir) = tempfile::tempdir() else {
            panic!("tempdir");
        };
        let cloud = Cloud::new(dir.path(), DEFAULT_ORIGIN.to_string(), "test".to_string());
        assert_eq!(cloud.save_token("token-b", cloud.epoch()), Ok(()));
        assert_eq!(cloud.forget_rejected_token("token-a"), Ok(()));
        assert!(cloud.status().signed_in);
        assert_eq!(cloud.forget_rejected_token("token-b"), Ok(()));
        assert!(!cloud.status().signed_in);
    }

    #[test]
    fn an_approved_call_is_refused_once_the_session_changes() {
        let Ok(dir) = tempfile::tempdir() else {
            panic!("tempdir");
        };
        let cloud = Cloud::new(dir.path(), DEFAULT_ORIGIN.to_string(), "test".to_string());
        assert_eq!(cloud.save_token("account-a", cloud.epoch()), Ok(()));
        let approved = cloud.session_id();
        assert_eq!(cloud.mcp_token(Some(approved)), Ok("account-a".to_string()));
        assert_eq!(cloud.save_token("account-b", cloud.epoch()), Ok(()));
        assert_eq!(
            cloud.mcp_token(Some(approved)),
            Err(ACCOUNT_CHANGED.to_string())
        );
        assert_eq!(cloud.mcp_token(None), Ok("account-b".to_string()));
    }

    #[test]
    fn a_401_with_an_unreadable_session_reports_it_and_keeps_it() {
        let Ok(dir) = tempfile::tempdir() else {
            panic!("tempdir");
        };
        let cloud = Cloud::new(dir.path(), DEFAULT_ORIGIN.to_string(), "test".to_string());
        // A directory where the session file goes can't be read as one.
        if let Err(err) = std::fs::create_dir_all(&cloud.token_path) {
            panic!("create_dir_all: {err}");
        }
        assert!(cloud.forget_rejected_token("token-a").is_err());
        assert!(cloud.token_path.exists());
    }
}
