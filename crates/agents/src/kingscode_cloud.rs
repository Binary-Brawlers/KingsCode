//! KingsCode Cloud catalog, credentials, pricing and safe request recovery.

use kingscode_protocol::{
    AgentAuthState, AgentConfigChoice, AgentConfigOption, AgentConfigValue, AgentProbe,
};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::PathBuf, sync::Arc};
use tokio::sync::watch;
use uuid::Uuid;

use crate::cloud_ai::{CloudAi, CloudAiCatalog, CloudAiKeyError, CloudAiModel};
use crate::native::{
    MAX_RETRY_DELAY_SECS, NativeModel, NativeProvider, PrepareTurnFuture, SessionOptions,
    TokenRates,
    api::{self, ApiError, Endpoint, Recovery},
    usage_log,
};
use crate::probe::wait_for_cancel;

const SIGN_IN: &str = "Sign in to KingsCode Cloud in Settings → Deployments.";
const NOT_OFFERED: &str = "KingsCode Cloud doesn't offer AI on this account yet.";
const NO_MODELS: &str =
    "KingsCode Cloud has no tool-capable models available. Choose another provider.";
const CREDITS: &str = "You're out of KingsCode Cloud AI credits for this request. Buy credits in Settings → Providers → KingsCode Cloud.";
const LIMIT: &str = "This would pass your KingsCode Cloud daily AI limit. Raise it in Settings → Providers → KingsCode Cloud, or wait until midnight UTC.";
const SHUTDOWN: &str = "KingsCode is shutting down";

/// Uses the daemon's signed-in account without exposing its key to the tool environment.
pub(crate) struct CloudProvider(pub Arc<dyn CloudAi>);

fn auth_error(message: &str) -> ApiError {
    ApiError {
        auth: true,
        ..ApiError::new(message)
    }
}

fn key_error(error: CloudAiKeyError) -> ApiError {
    match error {
        CloudAiKeyError::SignedOut => auth_error(SIGN_IN),
        CloudAiKeyError::Failed(message) => ApiError::new(message),
        CloudAiKeyError::Unavailable(message) => ApiError {
            retryable: true,
            ..ApiError::new(message)
        },
    }
}

fn default_model(models: &[CloudAiModel]) -> Option<&CloudAiModel> {
    models
        .iter()
        .filter(|model| model.supports_tools)
        .min_by_key(|model| !model.recommended)
}

#[allow(clippy::cast_precision_loss)]
fn dollars(micros: i64) -> f64 {
    micros as f64 / 1_000_000.0
}

fn model_settings(model: &CloudAiModel, config: &[AgentConfigValue], short: bool) -> NativeModel {
    let listed = |level: &&String| model.reasoning_efforts.contains(level);
    let lowest_effort = model.reasoning_efforts.first().cloned();
    let effort = config
        .iter()
        .find(|value| value.config_id == "effort")
        .map(|value| &value.value)
        .filter(listed)
        .cloned()
        .or_else(|| {
            if short {
                lowest_effort.clone()
            } else {
                model
                    .default_reasoning_effort
                    .as_ref()
                    .filter(listed)
                    .cloned()
            }
        });
    let budget = if short {
        8000
    } else if matches!(effort.as_deref(), Some("high" | "xhigh" | "max")) {
        32000
    } else {
        16000
    };
    let cap = match model.max_output_tokens {
        Some(limit) => limit.min(budget),
        None => budget,
    };
    let window = model.context_length;
    let max_output_tokens = cap.min(window / 4);
    let input = dollars(model.input_per_million_micros);
    // Usage chunks don't separate cache writes. Charge all non-cached input at the input rate.
    let cached_input = match model.cache_read_per_million_micros {
        Some(price) => dollars(price),
        None => input,
    };
    NativeModel {
        id: model.id.clone(),
        context_window: window,
        max_output_tokens,
        effort,
        supports_images: model.supports_images,
        session: Some(SessionOptions {
            compact_at: window - max_output_tokens - window / 20,
            lowest_effort,
        }),
        rates: TokenRates {
            input,
            cached_input,
            output: dollars(model.output_per_million_micros),
        },
    }
}

impl CloudProvider {
    async fn prepare(
        &self,
        requested: Option<&str>,
        config: &[AgentConfigValue],
        short: bool,
    ) -> Result<(Endpoint, NativeModel), ApiError> {
        let requested = requested
            .map(str::trim)
            .filter(|id| !id.is_empty() && *id != "default");
        for refresh in [false, true] {
            let models = match self.0.catalog(refresh).await {
                Ok(CloudAiCatalog::Models(models)) => models,
                Ok(CloudAiCatalog::SignedOut) => return Err(auth_error(SIGN_IN)),
                Ok(CloudAiCatalog::NotOffered) => return Err(ApiError::new(NOT_OFFERED)),
                Err(message) => return Err(ApiError::new(message)),
            };
            let selected = match requested {
                Some(id) => match models.iter().find(|model| model.id == id) {
                    Some(model) if short || model.supports_tools => model,
                    None if !refresh => continue,
                    _ => {
                        return Err(ApiError::new(format!(
                            "{id} isn't available on KingsCode Cloud any more. Choose another model."
                        )));
                    }
                },
                None => match default_model(&models) {
                    Some(model) => model,
                    None => return Err(ApiError::new(NO_MODELS)),
                },
            };
            let api_key = match self.0.key(None).await {
                Ok(key) => key,
                Err(error) => return Err(key_error(error)),
            };
            let headers = match self.0.client_headers() {
                Ok(headers) => headers,
                Err(message) => return Err(ApiError::new(message)),
            };
            return Ok((
                Endpoint {
                    base_url: self.0.base_url(),
                    api_key,
                    headers,
                },
                model_settings(selected, config, short),
            ));
        }
        Err(ApiError::new(NO_MODELS))
    }

    /// Resolve a short task independently of the conversation and record its charge.
    pub(crate) async fn prompt(
        &self,
        requested: Option<&str>,
        config: &[AgentConfigValue],
        prompt: &str,
        usage_dir: PathBuf,
        cancel: watch::Receiver<bool>,
    ) -> Result<String, String> {
        let request = async {
            let (mut endpoint, model) = match self.prepare(requested, config, true).await {
                Ok(pair) => pair,
                Err(error) => return Err(error.message),
            };
            let client = match api::http_client(self) {
                Ok(client) => client,
                Err(error) => return Err(error),
            };
            let session_id = format!("{}-{}", self.session_id_prefix(), Uuid::new_v4());
            let body = api::text_body(
                &model,
                &session_id,
                json!([{"role":"user","content":prompt}]),
            );
            let prompt_tokens = (prompt.len() as u64).div_ceil(3);
            let reply = match api::complete_text(
                self,
                &client,
                &mut endpoint,
                &model,
                &body,
                prompt_tokens,
            )
            .await
            {
                Ok(reply) => reply,
                Err(error) => return Err(error.message),
            };
            if let Some(usage) = reply.usage {
                let request_id = Uuid::new_v4().simple().to_string();
                usage_log::append(
                    self.name(),
                    &usage_dir,
                    &session_id,
                    &model.id,
                    &request_id,
                    usage,
                    usage.cost_usd(model.rates),
                )
                .await;
            }
            if reply.text.is_empty() {
                return Err(
                    "KingsCode Cloud replied without any text. Try a shorter prompt.".to_string(),
                );
            }
            Ok(reply.text)
        };
        tokio::select! {
            () = wait_for_cancel(cancel) => Err(SHUTDOWN.to_string()),
            result = request => result,
        }
    }

    /// Probing needs only the catalog and never asks for a token.
    pub(crate) async fn probe(
        &self,
        id: &str,
        refresh: bool,
        cancel: watch::Receiver<bool>,
    ) -> AgentProbe {
        let mut probe = AgentProbe {
            agent_id: id.to_string(),
            probed_at_ms: crate::acp::now_epoch_ms(),
            agent_name: Some(self.name().to_string()),
            agent_version: None,
            config_options: Vec::new(),
            model_config_options: BTreeMap::new(),
            slash_commands: Vec::new(),
            auth_state: AgentAuthState::Unknown,
            account: None,
            auth_methods: Vec::new(),
            can_logout: false,
            error: None,
            usage_limits: None,
        };
        let catalog = tokio::select! {
            ()=wait_for_cancel(cancel)=>Err(SHUTDOWN.to_string()),
            catalog=self.0.catalog(refresh)=>catalog,
        };
        match catalog {
            Err(message) => probe.error = Some(message),
            Ok(CloudAiCatalog::SignedOut) => {
                probe.auth_state = AgentAuthState::Unauthenticated;
                probe.error = Some(SIGN_IN.to_string());
            }
            Ok(CloudAiCatalog::NotOffered) => {
                probe.auth_state = AgentAuthState::Authenticated;
                probe.error = Some(NOT_OFFERED.to_string());
            }
            Ok(CloudAiCatalog::Models(mut models)) => {
                probe.auth_state = AgentAuthState::Authenticated;
                models.retain(|model| model.supports_tools);
                models.sort_by_key(|model| !model.recommended);
                let Some(first) = models.first() else {
                    probe.error = Some(NO_MODELS.to_string());
                    return probe;
                };
                let mut choices = Vec::new();
                for model in &models {
                    choices.push(AgentConfigChoice {
                        value: model.id.clone(),
                        name: model.name.clone(),
                        description: Some(description(model)),
                    });
                    if let Some(level) = model
                        .default_reasoning_effort
                        .as_ref()
                        .filter(|level| model.reasoning_efforts.contains(level))
                        .or_else(|| model.reasoning_efforts.first())
                    {
                        probe.model_config_options.insert(
                            model.id.clone(),
                            vec![AgentConfigOption {
                                id: "effort".into(),
                                name: "Effort".into(),
                                description: None,
                                category: Some("thought_level".into()),
                                current_value: Some(level.clone()),
                                choices: model
                                    .reasoning_efforts
                                    .iter()
                                    .map(|value| AgentConfigChoice {
                                        value: value.clone(),
                                        name: value.clone(),
                                        description: None,
                                    })
                                    .collect(),
                            }],
                        );
                    }
                }
                probe.config_options.push(AgentConfigOption {
                    id: "model".into(),
                    name: "Model".into(),
                    category: Some("model".into()),
                    description: None,
                    current_value: Some(first.id.clone()),
                    choices,
                });
            }
        }
        probe
    }
}

fn description(model: &CloudAiModel) -> String {
    let recommended = if model.recommended {
        "Recommended · "
    } else {
        ""
    };
    let price = |micros| {
        if (1..10000).contains(&micros) {
            format!("{:.6}", dollars(micros))
                .trim_end_matches('0')
                .to_string()
        } else {
            format!("{:.2}", dollars(micros))
        }
    };
    let window = match model.context_length {
        n if n.is_multiple_of(1000000) => format!("{}M", n / 1000000),
        n if n >= 1000 => format!("{}K", n / 1000),
        n => n.to_string(),
    };
    format!(
        "{recommended}{window} context · ${} in / ${} out per 1M tokens",
        price(model.input_per_million_micros),
        price(model.output_per_million_micros)
    )
}

impl NativeProvider for CloudProvider {
    fn name(&self) -> &'static str {
        "KingsCode Cloud"
    }
    fn session_id_prefix(&self) -> &'static str {
        "kingscode-cloud"
    }
    fn retries_unknown_outcomes(&self) -> bool {
        false
    }
    fn prepare_turn<'a>(
        &'a self,
        _env: &'a BTreeMap<String, String>,
        requested: Option<&'a str>,
        config: &'a [AgentConfigValue],
    ) -> PrepareTurnFuture<'a> {
        Box::pin(self.prepare(requested, config, false))
    }

    fn status_error(&self, status: u16, body: &str, retry_after_secs: Option<u64>) -> ApiError {
        let value = match serde_json::from_str::<Value>(body) {
            Ok(value) => value,
            Err(_) => Value::Null,
        };
        let code = value.pointer("/error/code").and_then(Value::as_str);
        let detail = match value.pointer("/error/message").and_then(Value::as_str) {
            Some(message) => message,
            None => "Request rejected.",
        };
        match (status, code) {
            // Only this code promises no charge. A bare 502 can come from a proxy.
            (_, Some("ai_refused")) => ApiError::new(
                "KingsCode Cloud refused this request. You weren't charged. Change the prompt or choose another model.",
            ),
            (500..=599, _) | (_, Some("ai_unavailable")) => ApiError::unknown(self),
            (401, _) | (_, Some("unauthorized")) => ApiError {
                recovery: Some(Recovery::RenewKey),
                ..auth_error("Sign in to KingsCode Cloud again in Settings → Deployments.")
            },
            // Cloud words these for the user, and no prompt or model setting would help.
            (_, Some("ai_key_retired" | "ai_app_only")) => ApiError::new(detail),
            (_, Some("ai_denied")) => ApiError {
                recovery: Some(Recovery::CheckFunds),
                ..ApiError::new(format!(
                    "KingsCode Cloud denied this request: {detail} Check your credits and sign-in."
                ))
            },
            (402, _) | (_, Some("ai_insufficient_credits")) => ApiError::new(CREDITS),
            (_, Some("ai_daily_limit")) => ApiError::new(LIMIT),
            (404, _) | (_, Some("ai_model_unavailable")) => {
                ApiError::new("This KingsCode Cloud model is unavailable. Choose another model.")
            }
            (_, Some("ai_context_too_long")) => ApiError {
                recovery: Some(Recovery::Compact),
                ..ApiError::new(
                    "The conversation is too long. Start a new thread or pick a model with a larger context window.",
                )
            },
            (413, _) | (_, Some("ai_request_too_large")) => ApiError::new(
                "The KingsCode Cloud request is too large. Remove images and try again.",
            ),
            (429, _) | (_, Some("ai_rate_limited")) => ApiError {
                retryable: retry_after_secs.is_none_or(|secs| secs <= MAX_RETRY_DELAY_SECS),
                retry_after_secs,
                ..ApiError::new("KingsCode Cloud is rate limiting requests. Wait and retry.")
            },
            _ => ApiError::new(format!(
                "KingsCode Cloud rejected the request: {detail} Check the prompt and model settings."
            )),
        }
    }

    fn refresh_key<'a>(
        &'a self,
        endpoint: &'a mut Endpoint,
    ) -> futures_util::future::BoxFuture<'a, Result<(), ApiError>> {
        Box::pin(async move {
            match self.0.refresh_key(endpoint.api_key.clone()).await {
                Ok(key) => {
                    endpoint.api_key = key;
                    Ok(())
                }
                Err(error) => Err(key_error(error)),
            }
        })
    }

    fn renew_key<'a>(
        &'a self,
        endpoint: &'a mut Endpoint,
        mut error: ApiError,
        renewed: bool,
        model: &'a NativeModel,
        prompt_tokens: u64,
    ) -> futures_util::future::BoxFuture<'a, Result<(), ApiError>> {
        Box::pin(async move {
            if error.recovery == Some(Recovery::CheckFunds) {
                let funds = match self.0.funds().await {
                    Ok(funds) => funds,
                    Err(message) => return Err(ApiError::new(message)),
                };
                // USD per million tokens is also micros per token. Holds assume no cache hits.
                #[allow(clippy::cast_precision_loss)]
                let hold = prompt_tokens as f64 * model.rates.input
                    + model.max_output_tokens as f64 * model.rates.output;
                if funds.daily_limit_micros == 0
                    || (funds
                        .daily_limit_micros
                        .saturating_sub(funds.spent_today_micros) as f64)
                        < hold
                {
                    return Err(ApiError::new(LIMIT));
                }
                if (funds.balance_micros as f64) < hold {
                    return Err(ApiError::new(CREDITS));
                }
            }
            if renewed {
                error.message = error.message.replace(&endpoint.api_key, "[redacted]");
                return Err(error);
            }
            match self.0.key(Some(endpoint.api_key.clone())).await {
                Ok(key) => {
                    endpoint.api_key = key;
                    Ok(())
                }
                Err(error) => Err(key_error(error)),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn effort_selection_and_output_caps() {
        let mut model = CloudAiModel {
            id: "test".into(),
            name: "Test".into(),
            context_length: 200_000,
            max_output_tokens: None,
            supports_tools: true,
            supports_images: false,
            reasoning_efforts: vec!["low".into(), "max".into()],
            default_reasoning_effort: Some("low".into()),
            input_per_million_micros: 1_000,
            output_per_million_micros: 100_000,
            cache_read_per_million_micros: None,
            cache_write_per_million_micros: None,
            recommended: false,
        };
        let requested = [AgentConfigValue {
            config_id: "effort".into(),
            value: "max".into(),
        }];
        assert_eq!(
            model_settings(&model, &requested, false).max_output_tokens,
            32_000
        );
        assert_eq!(model_settings(&model, &[], false).max_output_tokens, 16_000);
        assert!(description(&model).contains("$0.001 in"));
        model.context_length = 12_000;
        model.reasoning_efforts.clear();
        let settings = model_settings(&model, &requested, false);
        assert_eq!(settings.max_output_tokens, 3_000);
        assert_eq!(settings.effort, None);
        assert_eq!(settings.rates.input, settings.rates.cached_input);
    }
}
