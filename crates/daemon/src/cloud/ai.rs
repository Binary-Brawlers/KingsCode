//! The daemon owns the device key. Clients can read balances and manage spending through RPCs.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use kingscode_agents::cloud_ai::{
    CloudAi, CloudAiCatalog, CloudAiFunds, CloudAiFuture, CloudAiKeyError, CloudAiModel,
};
use kingscode_protocol::{
    CloudAiCredits, CloudAiModelSpend, CloudBuyAiCreditsParams, CloudSetAiDailyLimitParams,
};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{Cloud, SIGNED_OUT, read_account, text};

const CATALOG_LIFETIME: Duration = Duration::from_secs(600);
const SESSION_CHANGED: &str = "Your KingsCode Cloud account changed. Reload and try again.";
const UNKNOWN_PURCHASE: &str = "KingsCode could not confirm whether the purchase went through. It is safe to try again with the same purchase ID. The same purchase is only charged once.";
const CREDITS_PATH: &str = "/v1/ai/credits";

impl CloudAi for Cloud {
    fn base_url(&self) -> String {
        format!("{}/v1/ai/v1", self.origin)
    }

    fn catalog(&self, refresh: bool) -> CloudAiFuture<'_, Result<CloudAiCatalog, String>> {
        Box::pin(self.ai_catalog(refresh))
    }

    fn key(&self, rejected: Option<String>) -> CloudAiFuture<'_, Result<String, CloudAiKeyError>> {
        Box::pin(self.ai_key(rejected))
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
    pub(super) fn ai_key_path(&self) -> PathBuf {
        self.token_path.with_file_name("kingscode-cloud-ai-key")
    }

    /// Serialize rotations, but let sign-out proceed even while Cloud is answering.
    async fn ai_key(&self, rejected: Option<String>) -> Result<String, CloudAiKeyError> {
        use CloudAiKeyError::{Failed, SignedOut};
        let version = self.session_id();
        let _rotation = self.ai_key_lock.lock().await;
        let path = self.ai_key_path();
        let token = {
            let mut session = self.session.lock();
            if session.version != version {
                return Err(Failed(SESSION_CHANGED.to_string()));
            }
            let token = match self.token() {
                Ok(token) => token,
                Err(message) if message == SIGNED_OUT => return Err(SignedOut),
                Err(message) => return Err(Failed(message)),
            };
            // A saved key bypasses request(), which normally checks the origin.
            if !super::is_allowed_origin(&self.origin) {
                return Err(Failed(
                    "KingsCode Cloud's address is not secure.".to_string(),
                ));
            }
            if let Some(rejected) = &rejected
                && !session.ai_keys.contains(rejected)
            {
                return Err(Failed(SESSION_CHANGED.to_string()));
            }
            match std::fs::read_to_string(&path) {
                Ok(key) if Self::valid_secret(&key) && rejected.as_ref() != Some(&key) => {
                    if !session.ai_keys.contains(&key) {
                        session.ai_keys.push(key.clone());
                    }
                    return Ok(key);
                }
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => {
                    return Err(Failed(
                        "KingsCode could not read the saved AI key.".to_string(),
                    ));
                }
            }
            token
        };
        let answer = match self
            .request(Method::POST, "/v1/ai/key", None, Some(&token))
            .await
        {
            Ok(answer) if answer.status == StatusCode::UNAUTHORIZED => {
                return match self.forget_rejected_token(&token) {
                    Ok(()) => Err(SignedOut),
                    Err(message) => Err(Failed(message)),
                };
            }
            Ok(answer) if answer.status.is_success() => answer,
            // Never expose a response from the key endpoint in an error.
            _ => {
                return Err(Failed(
                    "KingsCode could not obtain an AI key from KingsCode Cloud.".to_string(),
                ));
            }
        };
        let key = match text(&answer.body, "key") {
            Some(key) if Self::valid_secret(&key) => key,
            _ => {
                return Err(Failed(
                    "KingsCode Cloud sent an invalid AI key.".to_string(),
                ));
            }
        };
        let mut session = self.session.lock();
        if session.version != version {
            return Err(Failed(SESSION_CHANGED.to_string()));
        }
        match Self::save_secret(&path, &key) {
            Ok(()) => {
                session.ai_keys.push(key.clone());
                Ok(key)
            }
            Err(message) => Err(Failed(message)),
        }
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
