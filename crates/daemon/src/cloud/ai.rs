//! The daemon owns the AI token and the device ID. Clients can read balances and manage spending
//! through RPCs.

use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime};

use kingscode_agents::cloud_ai::{
    CloudAi, CloudAiCatalog, CloudAiFunds, CloudAiFuture, CloudAiKeyError, CloudAiModel,
};
use kingscode_protocol::{
    CloudAiCredits, CloudAiModelSpend, CloudBuyAiCreditsParams, CloudSetAiDailyLimitParams,
};
use reqwest::header::{HeaderMap, HeaderValue};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use tracing::warn;
use uuid::Uuid;

use super::{Cloud, SIGNED_OUT, read_account, text};

const CATALOG_LIFETIME: Duration = Duration::from_secs(600);
const SESSION_CHANGED: &str = "Your KingsCode Cloud account changed. Reload and try again.";
const UNKNOWN_PURCHASE: &str = "KingsCode could not confirm whether the purchase went through. It is safe to try again with the same purchase ID. The same purchase is only charged once.";
const CREDITS_PATH: &str = "/v1/ai/credits";
const DEVICE_FILE: &str = "kingscode-cloud-device";
/// A token this close to expiring is replaced before it is used.
const TOKEN_MARGIN: Duration = Duration::from_secs(120);
const NO_TOKEN: &str = "KingsCode could not get AI access from KingsCode Cloud. Try again.";

/// The AI token requests use now. Never saved, logged or sent to a client.
pub(super) struct AiToken {
    token: String,
    asked_at: Instant,
    /// `Instant` can stop while the computer sleeps, and the clock can be set back, so the longer
    /// of the two ages counts.
    asked_at_clock: SystemTime,
    lifetime: Duration,
}

impl AiToken {
    fn is_fresh(&self) -> bool {
        let age = match self.asked_at_clock.elapsed() {
            Ok(age) => age.max(self.asked_at.elapsed()),
            Err(_) => self.asked_at.elapsed(),
        };
        age.saturating_add(TOKEN_MARGIN) < self.lifetime
    }
}

impl CloudAi for Cloud {
    fn base_url(&self) -> String {
        format!("{}/v1/ai/v1", self.origin)
    }

    fn client_headers(&self) -> Result<HeaderMap, String> {
        self.ai_client_headers()
    }

    fn catalog(&self, refresh: bool) -> CloudAiFuture<'_, Result<CloudAiCatalog, String>> {
        Box::pin(self.ai_catalog(refresh))
    }

    fn key(&self, rejected: Option<String>) -> CloudAiFuture<'_, Result<String, CloudAiKeyError>> {
        let is_rejected = rejected.is_some();
        Box::pin(self.ai_token(rejected, is_rejected))
    }

    fn refresh_key(&self, held: String) -> CloudAiFuture<'_, Result<String, CloudAiKeyError>> {
        Box::pin(self.ai_token(Some(held), false))
    }

    fn funds(&self) -> CloudAiFuture<'_, Result<CloudAiFunds, String>> {
        Box::pin(async {
            match self.ai_credits().await {
                Ok(Some(credits)) => Ok(CloudAiFunds {
                    balance_micros: credits.balance_micros,
                    spent_today_micros: credits.spent_today_micros,
                    daily_limit_micros: credits.daily_limit_micros,
                }),
                Ok(None) => Err(SIGNED_OUT.to_string()),
                Err(message) => Err(message),
            }
        })
    }
}

impl Cloud {
    /// Where earlier versions saved a long-lived AI key. It is only ever deleted.
    pub(super) fn old_ai_key_path(&self) -> PathBuf {
        self.token_path.with_file_name("kingscode-cloud-ai-key")
    }

    /// This installation's random ID, created on first need and kept across sign-outs. Cloud ties
    /// a session to the first ID it sees, so an ID that can't be kept is an error: a temporary one
    /// would sign the user out after a restart.
    fn device_id(&self) -> Result<String, String> {
        let _creating = self.device_lock.lock();
        let path = self.token_path.with_file_name(DEVICE_FILE);
        match std::fs::read_to_string(&path) {
            Ok(saved) => match Uuid::parse_str(saved.trim()) {
                Ok(id) => Ok(id.to_string()),
                Err(_) => Err(format!(
                    "This computer's saved ID for KingsCode Cloud is damaged. Delete {DEVICE_FILE} from KingsCode's data folder, then sign in to KingsCode Cloud again."
                )),
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                let id = Uuid::new_v4().to_string();
                match Self::save_secret(&path, &id) {
                    Ok(()) => Ok(id),
                    Err(_) => Err("KingsCode could not save this computer's ID for KingsCode Cloud. Check that KingsCode can write to its data folder, then try again.".to_string()),
                }
            }
            Err(err) => {
                warn!(error = %err, "failed to read the KingsCode Cloud device ID");
                Err("KingsCode could not read this computer's ID for KingsCode Cloud. Check that KingsCode can read its data folder, then try again.".to_string())
            }
        }
    }

    fn ai_client_headers(&self) -> Result<HeaderMap, String> {
        let device = match self.device_id() {
            Ok(id) => id,
            Err(message) => return Err(message),
        };
        let Ok(mut device) = HeaderValue::from_str(&device) else {
            return Err("KingsCode could not use this computer's ID.".to_string());
        };
        // Keeps the ID out of the HTTP client's debug output.
        device.set_sensitive(true);
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-kingscode-client",
            HeaderValue::from_static("kingscode-app"),
        );
        headers.insert(
            "x-kingscode-version",
            HeaderValue::from_static(env!("CARGO_PKG_VERSION")),
        );
        headers.insert("x-kingscode-device", device);
        Ok(headers)
    }

    /// The current token, or a new one when it is close to expiring or is the one Cloud rejected.
    /// `held` is the token the caller already has. Requests for a token run one at a time, but
    /// sign-out proceeds even while Cloud is answering.
    async fn ai_token(
        &self,
        held: Option<String>,
        rejected: bool,
    ) -> Result<String, CloudAiKeyError> {
        use CloudAiKeyError::{Failed, SignedOut, Unavailable};
        let version = self.session_id();
        let _asking = self.ai_key_lock.lock().await;
        let session_token = {
            let mut session = self.session.lock();
            if session.version != version {
                return Err(Failed(SESSION_CHANGED.to_string()));
            }
            let session_token = match self.token() {
                Ok(token) => token,
                Err(message) if message == SIGNED_OUT => return Err(SignedOut),
                Err(message) => return Err(Failed(message)),
            };
            // A kept token bypasses request_with(), which normally checks the origin.
            if !super::is_allowed_origin(&self.origin) {
                return Err(Failed(
                    "KingsCode Cloud's address is not secure.".to_string(),
                ));
            }
            if let Some(held) = &held
                && !session.ai_keys.contains(held)
            {
                return Err(Failed(SESSION_CHANGED.to_string()));
            }
            if let Some(current) = &session.ai_token
                && current.is_fresh()
                && !(rejected && held.as_ref() == Some(&current.token))
            {
                return Ok(current.token.clone());
            }
            // Cloud may replace this token even if its answer never arrives.
            session.ai_token = None;
            session_token
        };
        let headers = match self.ai_client_headers() {
            Ok(headers) => headers,
            Err(message) => return Err(Failed(message)),
        };
        // Counted from before the request, so the token never seems to last longer than it does.
        let (asked_at, asked_at_clock) = (Instant::now(), SystemTime::now());
        let answer = match self
            .request_with(
                Method::POST,
                "/v1/ai/token",
                None,
                Some(&session_token),
                headers,
            )
            .await
        {
            Ok(answer) if answer.status == StatusCode::UNAUTHORIZED => {
                return match self.forget_rejected_token(&session_token) {
                    Ok(()) => Err(SignedOut),
                    Err(message) => Err(Failed(message)),
                };
            }
            Ok(answer) if answer.status.is_success() => answer,
            // Cloud says what to do, such as accepting its policies.
            Ok(answer) if answer.status == StatusCode::FORBIDDEN => {
                return Err(Failed(answer.error_message()));
            }
            // Never expose any other response from this endpoint in an error.
            Ok(answer)
                if !answer.status.is_server_error()
                    && answer.status != StatusCode::TOO_MANY_REQUESTS =>
            {
                return Err(Failed(NO_TOKEN.to_string()));
            }
            _ => return Err(Unavailable(NO_TOKEN.to_string())),
        };
        let (token, lifetime) = match (
            text(&answer.body, "token"),
            answer
                .body
                .get("expires_in_seconds")
                .and_then(Value::as_u64),
        ) {
            (Some(token), Some(seconds)) if Self::valid_secret(&token) => {
                (token, Duration::from_secs(seconds))
            }
            _ => {
                return Err(Failed(
                    "KingsCode Cloud sent an invalid AI token.".to_string(),
                ));
            }
        };
        let mut session = self.session.lock();
        if session.version != version {
            return Err(Failed(SESSION_CHANGED.to_string()));
        }
        // A file that can't be deleted is logged, and must not stop AI from working.
        let _ = Self::delete_secret(&self.old_ai_key_path());
        session.ai_keys.push(token.clone());
        session.ai_token = Some(AiToken {
            token: token.clone(),
            asked_at,
            asked_at_clock,
            lifetime,
        });
        Ok(token)
    }

    /// A rejected read means the session expired. A write can instead reject the account ID.
    async fn ai_read(
        &self,
        path: &str,
        token: &str,
        version: u64,
    ) -> Result<Option<Value>, String> {
        let answer = match self.request(Method::GET, path, None, Some(token)).await {
            Ok(answer) => answer,
            Err(message) => return Err(message),
        };
        if version != self.session_id() {
            return Err(SESSION_CHANGED.to_string());
        }
        if answer.status == StatusCode::UNAUTHORIZED {
            return self.forget_rejected_token(token).map(|()| None);
        }
        if answer.status.is_success() {
            Ok(Some(answer.body))
        } else {
            Err(answer.error_message())
        }
    }

    async fn ai_catalog(&self, refresh: bool) -> Result<CloudAiCatalog, String> {
        let (version, token) = {
            let session = self.session.lock();
            let token = match self.token() {
                Ok(token) => token,
                Err(message) if message == SIGNED_OUT => return Ok(CloudAiCatalog::SignedOut),
                Err(message) => return Err(message),
            };
            if !refresh
                && let Some((saved, catalog)) = &session.ai_catalog
                && saved.elapsed() < CATALOG_LIFETIME
            {
                return Ok(catalog.clone());
            }
            (session.version, token)
        };
        let account = match self.ai_read("/v1/me", &token, version).await {
            Ok(Some(body)) => read_account(&body),
            Ok(None) => return Ok(CloudAiCatalog::SignedOut),
            Err(message) => return Err(message),
        };
        let catalog = if account.features.iter().any(|feature| feature == "ai") {
            match self.ai_read("/v1/ai/models", &token, version).await {
                Ok(Some(Value::Array(rows))) => {
                    CloudAiCatalog::Models(rows.iter().filter_map(read_model).collect())
                }
                Ok(Some(_)) => {
                    return Err("KingsCode Cloud sent an invalid AI model list.".to_string());
                }
                Ok(None) => return Ok(CloudAiCatalog::SignedOut),
                Err(message) => return Err(message),
            }
        } else {
            CloudAiCatalog::NotOffered
        };
        let mut session = self.session.lock();
        if session.version != version {
            return Err(SESSION_CHANGED.to_string());
        }
        session.ai_catalog = Some((Instant::now(), catalog.clone()));
        Ok(catalog)
    }

    /// The current balance and model spend, or none when signed out.
    ///
    /// # Errors
    /// The session or the credits response could not be read.
    pub async fn ai_credits(&self) -> Result<Option<CloudAiCredits>, String> {
        let version = self.session_id();
        let token = match self.token() {
            Ok(token) => token,
            Err(message) if message == SIGNED_OUT => return Ok(None),
            Err(message) => return Err(message),
        };
        match self.ai_read(CREDITS_PATH, &token, version).await {
            Ok(Some(body)) => read_credits(&body).map(Some),
            Ok(None) => Ok(None),
            Err(message) => Err(message),
        }
    }

    /// Purchase AI credits once using the account and purchase ID the user confirmed.
    ///
    /// # Errors
    /// Invalid purchase details, a refusal or an unconfirmed outcome.
    pub async fn buy_ai_credits(&self, params: CloudBuyAiCreditsParams) -> Result<(), String> {
        if params.amount_micros < 1_000_000 || params.amount_micros % 10_000 != 0 {
            return Err("Buy at least $1 of AI credits in whole cents.".to_string());
        }
        if Uuid::parse_str(&params.purchase_id).is_err() {
            return Err("Invalid purchase ID. Reload and try again.".to_string());
        }
        let body = json!({
            "account_id": params.account_id,
            "amount_micros": params.amount_micros,
            "purchase_id": params.purchase_id,
        });
        self.ai_write(CREDITS_PATH, &params.account_id, body).await
    }

    /// Set the daily AI spending limit. Zero pauses AI.
    ///
    /// # Errors
    /// Invalid account or limit, or Cloud could not confirm the change.
    pub async fn set_ai_daily_limit(
        &self,
        params: CloudSetAiDailyLimitParams,
    ) -> Result<(), String> {
        if params.daily_limit_micros < 0 {
            return Err("The daily AI limit cannot be negative.".to_string());
        }
        let body = json!({
            "account_id": params.account_id,
            "daily_limit_micros": params.daily_limit_micros,
        });
        self.ai_write("/v1/ai/limit", &params.account_id, body)
            .await
    }

    async fn ai_write(&self, path: &str, account_id: &str, body: Value) -> Result<(), String> {
        if Uuid::parse_str(account_id).is_err() {
            return Err("Invalid account ID. Reload and try again.".to_string());
        }
        let token = match self.token() {
            Ok(token) => token,
            Err(message) => return Err(message),
        };
        let purchase = path == CREDITS_PATH;
        match self.request(Method::POST, path, Some(body), Some(&token)).await {
            Ok(answer) if answer.status.is_success() => Ok(()),
            Ok(answer) if answer.status == StatusCode::UNAUTHORIZED => Err(SESSION_CHANGED.to_string()),
            Ok(answer) if purchase && answer.status == StatusCode::FORBIDDEN =>
                Err("Your wallet balance cannot cover this purchase after hosting renewals. Top up your wallet and try again.".to_string()),
            Ok(answer) if purchase && (answer.status.is_server_error() || answer.status == StatusCode::REQUEST_TIMEOUT) => Err(UNKNOWN_PURCHASE.to_string()),
            Ok(answer) => Err(answer.error_message()),
            Err(_) if purchase => Err(UNKNOWN_PURCHASE.to_string()),
            Err(message) => Err(message),
        }
    }
}

fn read_model(row: &Value) -> Option<CloudAiModel> {
    let (
        Some(id),
        Some(context_length),
        Some(input_per_million_micros),
        Some(output_per_million_micros),
    ) = (
        text(row, "id"),
        row.get("context_length").and_then(Value::as_u64),
        row.get("input_per_million_micros").and_then(Value::as_i64),
        row.get("output_per_million_micros").and_then(Value::as_i64),
    )
    else {
        return None;
    };
    let name = match text(row, "name") {
        Some(name) => name,
        None => id.clone(),
    };
    Some(CloudAiModel {
        id,
        name,
        context_length,
        input_per_million_micros,
        output_per_million_micros,
        max_output_tokens: row.get("max_output_tokens").and_then(Value::as_u64),
        supports_tools: row.get("supports_tools").and_then(Value::as_bool) == Some(true),
        supports_images: row.get("supports_images").and_then(Value::as_bool) == Some(true),
        reasoning_efforts: row
            .get("reasoning_efforts")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
        default_reasoning_effort: text(row, "default_reasoning_effort"),
        cache_read_per_million_micros: row
            .get("cache_read_per_million_micros")
            .and_then(Value::as_i64),
        cache_write_per_million_micros: row
            .get("cache_write_per_million_micros")
            .and_then(Value::as_i64),
        recommended: row.get("recommended").and_then(Value::as_bool) == Some(true),
    })
}

/// Missing amounts must not appear as zero balances or a paused account.
fn read_credits(body: &Value) -> Result<CloudAiCredits, String> {
    let invalid = || "KingsCode Cloud sent an invalid AI credit report.".to_string();
    let (
        Some(account_id),
        Some(purchase_id),
        Some(wallet_micros),
        Some(balance_micros),
        Some(spent_today_micros),
        Some(daily_limit_micros),
        Some(pending_micros),
        Some(rows),
    ) = (
        text(body, "account_id"),
        text(body, "purchase_id"),
        body.get("wallet_micros").and_then(Value::as_i64),
        body.get("balance_micros").and_then(Value::as_i64),
        body.get("spent_today_micros").and_then(Value::as_i64),
        body.get("daily_limit_micros").and_then(Value::as_i64),
        body.get("pending_micros").and_then(Value::as_i64),
        body.get("month_to_date").and_then(Value::as_array),
    )
    else {
        return Err(invalid());
    };
    let mut month_to_date = Vec::new();
    for row in rows {
        let (Some(model), Some(input_tokens), Some(output_tokens), Some(cost_micros)) = (
            text(row, "model"),
            row.get("input_tokens").and_then(Value::as_i64),
            row.get("output_tokens").and_then(Value::as_i64),
            row.get("cost_micros").and_then(Value::as_i64),
        ) else {
            return Err(invalid());
        };
        month_to_date.push(CloudAiModelSpend {
            model,
            input_tokens,
            output_tokens,
            cost_micros,
        });
    }
    Ok(CloudAiCredits {
        account_id,
        purchase_id,
        wallet_micros,
        balance_micros,
        spent_today_micros,
        daily_limit_micros,
        pending_micros,
        month_to_date,
    })
}
