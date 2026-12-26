//! SubQ credentials, Savant models, pricing and request policy.
//!
//! Savant rejects several common OpenAI parameters with a 400 (any `temperature` other than 1,
//! `reasoning_effort: "none"`, `max_completion_tokens`, `logprobs`, forced `tool_choice`), so
//! session requests use `max_tokens`, `reasoning_effort` and `tool_choice: "auto"`.

use std::collections::BTreeMap;
use std::time::Duration;

use kingscode_protocol::{
    AcpAgentConfig, AgentAuthState, AgentConfigChoice, AgentConfigOption, AgentConfigValue,
    AgentProbe,
};
use reqwest::header::HeaderMap;
use serde_json::Value;
use tokio::sync::watch;

use crate::acp::now_epoch_ms;
use crate::native::{
    NativeModel, NativeProvider, PrepareTurnFuture, TokenRates,
    api::{self, ApiError, Endpoint},
};
use crate::probe::wait_for_cancel;

/// SubQ's API root, unless `SUBQ_BASE_URL` names another.
const DEFAULT_BASE_URL: &str = "https://api.subq.ai/v1";
/// Environment variable holding the SubQ API key (from console.subq.ai/api-keys).
const API_KEY_ENV: &str = "SUBQ_API_KEY";
/// Optional environment variable overriding [`DEFAULT_BASE_URL`].
const BASE_URL_ENV: &str = "SUBQ_BASE_URL";
/// Model used when a turn asks for none (or for `default`).
const DEFAULT_MODEL: &str = "subq-savant-latest";
/// Savant's context window.
const CONTEXT_WINDOW_TOKENS: u64 = 4_000_000;
/// Effort used when a turn asks for none; Savant's own default.
const DEFAULT_EFFORT: &str = "high";
/// Effort levels Savant accepts. It always reasons, so there is no `none`.
const EFFORT_LEVELS: [&str; 3] = ["low", "high", "max"];

/// Chat models offered in the model picker, as `(id, name, description)`. Snap models are
/// decision models on a separate endpoint and cannot chat, so they are never listed.
const CHAT_MODELS: [(&str, &str, &str); 2] = [
    (
        DEFAULT_MODEL,
        "Savant (latest)",
        "Always the newest Savant release. 4M-token context.",
    ),
    (
        "subq-savant-1.4",
        "Savant 1.4",
        "Pinned Savant release. 4M-token context.",
    ),
];

const SAVANT_RATES: TokenRates = TokenRates {
    input: 0.10,
    cached_input: 0.01,
    output: 0.50,
};

/// Runs Savant with the key configured in the agent environment.
pub(crate) struct SubqProvider;

impl NativeProvider for SubqProvider {
    fn name(&self) -> &'static str {
        "SubQ"
    }

    fn session_id_prefix(&self) -> &'static str {
        "subq"
    }

    fn default_context_window(&self) -> Option<u64> {
        Some(CONTEXT_WINDOW_TOKENS)
    }

    fn prepare_turn<'a>(
        &'a self,
        env: &'a BTreeMap<String, String>,
        requested: Option<&'a str>,
        config_values: &'a [AgentConfigValue],
    ) -> PrepareTurnFuture<'a> {
        Box::pin(async move {
            let endpoint = match endpoint_from_env(env) {
                Ok(endpoint) => endpoint,
                Err(message) => {
                    return Err(ApiError {
                        message,
                        auth: true,
                        retryable: false,
                        recovery: None,
                        retry_after_secs: None,
                    });
                }
            };
            let model = NativeModel {
                id: chat_model(requested),
                context_window: CONTEXT_WINDOW_TOKENS,
                max_output_tokens: 32_000,
                effort: Some(reasoning_effort(config_values).to_string()),
                supports_images: true,
                session: None,
                rates: SAVANT_RATES,
            };
            Ok((endpoint, model))
        })
    }

    fn retries_unknown_outcomes(&self) -> bool {
        true
    }

    fn status_error(&self, code: u16, body: &str, retry_after_secs: Option<u64>) -> ApiError {
        let detail = error_detail(body);
        let name = self.name();
        let auth = code == 401 || code == 403;
        let retryable = code == 408 || code == 409 || code == 429 || code >= 500;
        let message = if code == 401 {
            format!(
                "{name} rejected the API key ({API_KEY_ENV}). Check it in Settings → Providers → {name}."
            )
        } else {
            match detail {
                Some(detail) => format!("{name} returned {code}: {detail}"),
                None => format!("{name} returned {code}"),
            }
        };
        ApiError {
            message,
            auth,
            retryable,
            recovery: None,
            retry_after_secs,
        }
    }
}

/// Reads the key (and optional base URL) from the agent's environment.
///
/// # Errors
/// Returns a message for the user when no key is set.
fn endpoint_from_env(env: &BTreeMap<String, String>) -> Result<Endpoint, String> {
    let api_key = match env.get(API_KEY_ENV).map(|key| key.trim()) {
        Some(key) if !key.is_empty() => key.to_string(),
        _ => return Err(missing_key_message()),
    };
    let base_url = match env.get(BASE_URL_ENV).map(|url| url.trim()) {
        Some(url) if !url.is_empty() => url.trim_end_matches('/').to_string(),
        _ => DEFAULT_BASE_URL.to_string(),
    };
    Ok(Endpoint {
        base_url,
        api_key,
        headers: HeaderMap::new(),
    })
}

/// What to tell the user when `SUBQ_API_KEY` is missing.
fn missing_key_message() -> String {
    let name = SubqProvider.name();
    format!(
        "Add your {name} API key ({API_KEY_ENV}) in Settings → Providers → {name}. Keys are at console.subq.ai/api-keys."
    )
}

/// The model to request: `requested` unless it is empty or `default`.
fn chat_model(requested: Option<&str>) -> String {
    match requested.map(str::trim) {
        Some(model) if !model.is_empty() && model != "default" => model.to_string(),
        _ => DEFAULT_MODEL.to_string(),
    }
}

/// The `reasoning_effort` to send: the turn's `effort` value when Savant accepts it.
fn reasoning_effort(config_values: &[AgentConfigValue]) -> &'static str {
    let requested = config_values
        .iter()
        .find(|value| value.config_id == "effort")
        .map(|value| value.value.trim().to_ascii_lowercase());
    match requested {
        Some(level) => match EFFORT_LEVELS.iter().find(|known| **known == level) {
            Some(known) => known,
            None => DEFAULT_EFFORT,
        },
        None => DEFAULT_EFFORT,
    }
}

/// Lists the model ids the key can use (`GET /models`).
///
/// # Errors
/// Returns an [`ApiError`] for a transport failure or a non-success status.
async fn list_models(
    client: &reqwest::Client,
    endpoint: &Endpoint,
) -> Result<Vec<String>, ApiError> {
    let request = client
        .get(endpoint.url("models"))
        .bearer_auth(&endpoint.api_key)
        .timeout(Duration::from_secs(15));
    let response = match request.send().await {
        Ok(response) => response,
        Err(err) => return Err(ApiError::transport(&SubqProvider, &err)),
    };
    let response = match api::check_status(&SubqProvider, response).await {
        Ok(response) => response,
        Err(err) => return Err(err),
    };
    let body: Value = match response.bytes().await {
        Ok(bytes) => match serde_json::from_slice(&bytes) {
            Ok(value) => value,
            Err(_) => Value::Null,
        },
        Err(err) => return Err(ApiError::transport(&SubqProvider, &err)),
    };
    let ids = match body.get("data").and_then(Value::as_array) {
        Some(models) => models
            .iter()
            .filter_map(|model| model.get("id").and_then(Value::as_str))
            .map(str::to_string)
            .collect(),
        None => Vec::new(),
    };
    Ok(ids)
}

/// The `error.message` (or a short body) of a failed response.
fn error_detail(body: &str) -> Option<String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        let message = value
            .pointer("/error/message")
            .or_else(|| value.get("message"))
            .or_else(|| value.get("detail"))
            .and_then(Value::as_str);
        if let Some(message) = message {
            return Some(message.trim().to_string());
        }
    }
    let mut short: String = trimmed.chars().take(400).collect();
    if short.len() < trimmed.len() {
        short.push('…');
    }
    Some(short)
}

/// Checks the SubQ key and reports Savant's models and effort levels. Never spawns anything.
pub(crate) async fn probe_subq_until_cancelled(
    agent: &AcpAgentConfig,
    env: &BTreeMap<String, String>,
    cancel: watch::Receiver<bool>,
) -> AgentProbe {
    let mut probe = AgentProbe {
        agent_id: agent.id.clone(),
        probed_at_ms: now_epoch_ms(),
        agent_name: Some(SubqProvider.name().to_string()),
        agent_version: None,
        config_options: config_options(&[]),
        model_config_options: BTreeMap::new(),
        slash_commands: Vec::new(),
        auth_state: AgentAuthState::Unknown,
        account: None,
        auth_methods: Vec::new(),
        can_logout: false,
        error: None,
        usage_limits: None,
    };
    let endpoint = match endpoint_from_env(env) {
        Ok(endpoint) => endpoint,
        Err(message) => {
            probe.auth_state = AgentAuthState::Unauthenticated;
            probe.error = Some(message);
            return probe;
        }
    };
    let client = match api::http_client(&SubqProvider) {
        Ok(client) => client,
        Err(message) => {
            probe.error = Some(message);
            return probe;
        }
    };
    let listed = tokio::select! {
        listed = list_models(&client, &endpoint) => listed,
        () = wait_for_cancel(cancel) => {
            probe.error = Some("KingsCode is shutting down".to_string());
            return probe;
        }
    };
    match listed {
        Ok(ids) => {
            probe.auth_state = AgentAuthState::Authenticated;
            probe.config_options = config_options(&ids);
        }
        Err(err) if err.auth => {
            probe.auth_state = AgentAuthState::Unauthenticated;
            probe.error = Some(err.message);
        }
        // Without a model list the key may still work; the first turn will tell.
        Err(err) if !err.retryable => {}
        Err(err) => probe.error = Some(err.message),
    }
    probe
}

/// The model picker (Savant models, plus newer Savant ids the API lists) and effort levels.
fn config_options(listed_ids: &[String]) -> Vec<AgentConfigOption> {
    let mut models: Vec<AgentConfigChoice> = CHAT_MODELS
        .iter()
        .map(|(id, name, description)| AgentConfigChoice {
            value: (*id).to_string(),
            name: (*name).to_string(),
            description: Some((*description).to_string()),
        })
        .collect();
    for id in listed_ids {
        if id.starts_with("subq-savant") && !models.iter().any(|model| &model.value == id) {
            models.push(AgentConfigChoice {
                value: id.clone(),
                name: id.clone(),
                description: None,
            });
        }
    }
    let efforts = EFFORT_LEVELS
        .iter()
        .map(|level| AgentConfigChoice {
            value: (*level).to_string(),
            name: match *level {
                "low" => "Low",
                "max" => "Max",
                _ => "High",
            }
            .to_string(),
            description: None,
        })
        .collect();
    vec![
        AgentConfigOption {
            id: "model".to_string(),
            name: "Model".to_string(),
            description: None,
            category: Some("model".to_string()),
            current_value: Some(DEFAULT_MODEL.to_string()),
            choices: models,
        },
        AgentConfigOption {
            id: "effort".to_string(),
            name: "Effort".to_string(),
            description: Some("How hard Savant thinks before answering.".to_string()),
            category: Some("thought_level".to_string()),
            current_value: Some(DEFAULT_EFFORT.to_string()),
            choices: efforts,
        },
    ]
}

/// Asks SubQ for one short reply (thread titles, commit messages, branch names), with low
/// effort unless `config_values` picks another.
pub(crate) async fn prompt_subq_once_until_cancelled(
    env: &BTreeMap<String, String>,
    model: Option<&str>,
    config_values: &[AgentConfigValue],
    prompt: &str,
    cancel: watch::Receiver<bool>,
) -> Result<String, String> {
    let mut endpoint = match endpoint_from_env(env) {
        Ok(endpoint) => endpoint,
        Err(message) => return Err(message),
    };
    let client = match api::http_client(&SubqProvider) {
        Ok(client) => client,
        Err(message) => return Err(message),
    };
    let effort = if config_values
        .iter()
        .any(|value| value.config_id == "effort")
    {
        reasoning_effort(config_values)
    } else {
        "low"
    };
    let model = chat_model(model);
    tokio::select! {
        reply = api::complete_once(&SubqProvider, &client, &mut endpoint, &model, effort, prompt) => match reply {
            Ok(text) => Ok(text),
            Err(err) => Err(err.message),
        },
        () = wait_for_cancel(cancel) => Err("KingsCode is shutting down".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn savant_turn_uses_its_budget_rates_and_retry_policy() {
        let Ok((_, model)) = SubqProvider
            .prepare_turn(&env(&[(API_KEY_ENV, "test")]), None, &[])
            .await
        else {
            panic!("a key should be enough");
        };
        assert_eq!(model.context_window, 4_000_000);
        assert_eq!(model.max_output_tokens, 32_000);
        assert_eq!(model.effort.as_deref(), Some("high"));
        let usage = api::Usage {
            prompt_tokens: 1000,
            cached_tokens: 400,
            completion_tokens: 200,
        };
        assert!((usage.cost_usd(model.rates) - 0.000_164).abs() < 1e-12);
        assert!(SubqProvider.retries_unknown_outcomes());
        let error = SubqProvider.status_error(500, "Bad gateway", Some(3));
        assert_eq!(error.message, "SubQ returned 500: Bad gateway");
        assert!(error.retryable);
        assert_eq!(error.retry_after_secs, Some(3));
    }

    fn env(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect()
    }

    #[test]
    fn endpoint_needs_a_key_and_defaults_the_base_url() {
        assert!(endpoint_from_env(&env(&[])).is_err());
        assert!(endpoint_from_env(&env(&[(API_KEY_ENV, "  ")])).is_err());
        let Ok(endpoint) = endpoint_from_env(&env(&[(API_KEY_ENV, " sk-1 ")])) else {
            panic!("a key should be enough");
        };
        assert_eq!(endpoint.api_key, "sk-1");
        assert!(endpoint.headers.is_empty());
        assert_eq!(
            endpoint.url("chat/completions"),
            "https://api.subq.ai/v1/chat/completions"
        );
        let Ok(custom) = endpoint_from_env(&env(&[
            (API_KEY_ENV, "sk-1"),
            (BASE_URL_ENV, "http://localhost:9000/v1/"),
        ])) else {
            panic!("a key should be enough");
        };
        assert_eq!(custom.url("/models"), "http://localhost:9000/v1/models");
    }

    #[test]
    fn model_and_effort_fall_back_to_savant_defaults() {
        assert_eq!(chat_model(None), DEFAULT_MODEL);
        assert_eq!(chat_model(Some("default")), DEFAULT_MODEL);
        assert_eq!(chat_model(Some("subq-savant-1.4")), "subq-savant-1.4");
        let effort = |value: &str| {
            reasoning_effort(&[AgentConfigValue {
                config_id: "effort".to_string(),
                value: value.to_string(),
            }])
        };
        assert_eq!(reasoning_effort(&[]), "high");
        assert_eq!(effort("MAX"), "max");
        assert_eq!(effort("low"), "low");
        // Savant rejects `none` (and anything else unknown), so it is never sent.
        assert_eq!(effort("none"), "high");
        assert_eq!(effort("medium"), "high");
    }

    #[test]
    fn error_detail_prefers_the_json_message() {
        assert_eq!(
            error_detail(r#"{"error":{"message":"temperature must be 1"}}"#).as_deref(),
            Some("temperature must be 1")
        );
        assert_eq!(error_detail("  ").as_deref(), None);
        assert_eq!(error_detail("Bad gateway").as_deref(), Some("Bad gateway"));
    }

    #[test]
    fn config_options_list_savant_models_and_effort() {
        let options = config_options(&[
            "subq-savant-1.5".to_string(),
            "subq-snap-1.2".to_string(),
            DEFAULT_MODEL.to_string(),
        ]);
        let Some(models) = options.iter().find(|option| option.id == "model") else {
            panic!("missing model option");
        };
        let values: Vec<&str> = models.choices.iter().map(|c| c.value.as_str()).collect();
        assert_eq!(
            values,
            vec!["subq-savant-latest", "subq-savant-1.4", "subq-savant-1.5"]
        );
        let Some(effort) = options.iter().find(|option| option.id == "effort") else {
            panic!("missing effort option");
        };
        assert_eq!(effort.current_value.as_deref(), Some("high"));
        assert_eq!(effort.choices.len(), 3);
    }
}
