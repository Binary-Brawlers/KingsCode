//! Chat Completions requests, SSE parsing and streamed replies.

use std::time::Duration;

use reqwest::header::HeaderMap;
use serde_json::{Value, json};

use super::{MAX_ATTEMPTS, MAX_RETRY_DELAY_SECS, NativeModel, NativeProvider, TokenRates};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// Longest silence tolerated mid-stream.
const READ_TIMEOUT: Duration = Duration::from_secs(600);

/// Where to send requests, and the key and extra headers to send with them.
pub(crate) struct Endpoint {
    pub(crate) base_url: String,
    pub(crate) api_key: String,
    /// Only for `base_url`. Empty unless the provider asks for some.
    pub(crate) headers: HeaderMap,
}

impl Endpoint {
    /// Join an API path to the configured root.
    pub(crate) fn url(&self, path: &str) -> String {
        format!("{}/{}", self.base_url, path.trim_start_matches('/'))
    }
}

/// Recovery is only safe before any output has arrived.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Recovery {
    RenewKey,
    CheckFunds,
    Compact,
}

/// A failed request, worded for the user.
#[derive(Debug, Clone, Default)]
pub(crate) struct ApiError {
    pub(crate) message: String,
    pub(crate) recovery: Option<Recovery>,
    /// The key was missing, invalid or not allowed to use the model.
    pub(crate) auth: bool,
    /// Worth trying again (rate limits, server errors, dropped connections).
    pub(crate) retryable: bool,
    /// Seconds the server asked us to wait, from `Retry-After`.
    pub(crate) retry_after_secs: Option<u64>,
}

impl ApiError {
    pub(crate) fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            ..Self::default()
        }
    }

    /// Fail closed when replaying a request might charge the user twice.
    pub(crate) fn unknown(provider: &dyn NativeProvider) -> Self {
        Self::new(format!(
            "The {} request may have been charged and was not repeated. Check your credits before trying again.",
            provider.name()
        ))
    }

    pub(super) fn delay_secs(&self, attempt: u32) -> u64 {
        match self.retry_after_secs {
            Some(secs) => secs.min(MAX_RETRY_DELAY_SECS),
            None => (2_u64 << attempt.min(4)).min(MAX_RETRY_DELAY_SECS),
        }
    }

    /// Classify transport failures before deciding whether a replay is safe.
    pub(crate) fn transport(provider: &dyn NativeProvider, err: &reqwest::Error) -> Self {
        if !provider.retries_unknown_outcomes() && (!err.is_connect() || err.is_timeout()) {
            return Self::unknown(provider);
        }
        let retryable = err.is_connect()
            || (provider.retries_unknown_outcomes()
                && (err.is_timeout() || err.is_request() || err.is_body()));
        Self {
            message: format!("Couldn't reach {}: {err}", provider.name()),
            auth: false,
            retryable,
            ..Default::default()
        }
    }
}

/// Builds the HTTP client used for every chat request.
///
/// # Errors
/// Fails only if TLS cannot be set up.
pub(crate) fn http_client(provider: &dyn NativeProvider) -> Result<reqwest::Client, String> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let mut builder = reqwest::Client::builder()
        .user_agent(concat!("KingsCode/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT);
    if !provider.retries_unknown_outcomes() {
        // Keep retries under our control so an ambiguous failure cannot cause a second charge.
        builder = builder
            .retry(reqwest::retry::never())
            .redirect(reqwest::redirect::Policy::none());
    }
    match builder.build() {
        Ok(client) => Ok(client),
        Err(err) => Err(format!(
            "Couldn't set up a connection to {}: {err}",
            provider.name()
        )),
    }
}

/// Sends a Chat Completions request and returns the response once its status is a success. A key
/// close to expiring is replaced first, because a turn can outlast it.
///
/// # Errors
/// Returns an [`ApiError`] when the key can't be replaced, for a transport failure or for a
/// non-success status.
pub(crate) async fn post_chat<B>(
    provider: &dyn NativeProvider,
    client: &reqwest::Client,
    endpoint: &mut Endpoint,
    body: &B,
    streaming: bool,
) -> Result<reqwest::Response, ApiError>
where
    B: serde::Serialize,
{
    let payload = match serde_json::to_vec(body) {
        Ok(bytes) => bytes,
        Err(err) => {
            return Err(ApiError {
                message: format!("Couldn't encode the {} request: {err}", provider.name()),
                auth: false,
                retryable: false,
                ..Default::default()
            });
        }
    };
    if let Err(error) = provider.refresh_key(endpoint).await {
        return Err(error);
    }
    let request = client
        .post(endpoint.url("chat/completions"))
        .headers(endpoint.headers.clone())
        .bearer_auth(&endpoint.api_key)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(
            reqwest::header::ACCEPT,
            if streaming {
                "text/event-stream"
            } else {
                "application/json"
            },
        )
        .body(payload);
    let response = match request.send().await {
        Ok(response) => response,
        Err(err) => return Err(ApiError::transport(provider, &err)),
    };
    check_status(provider, response).await
}

/// One non-streaming completion of `prompt`, for short text such as titles and commit messages.
///
/// # Errors
/// Returns an [`ApiError`] when the request fails or the reply has no text.
pub(crate) async fn complete_once(
    provider: &dyn NativeProvider,
    client: &reqwest::Client,
    endpoint: &mut Endpoint,
    model: &str,
    effort: &str,
    prompt: &str,
) -> Result<String, ApiError> {
    let body = json!({
        "model": model,
        "messages": [{ "role": "user", "content": prompt }],
        "stream": false,
        "max_tokens": 16_384,
        "reasoning_effort": effort,
    });
    let response = match post_chat(provider, client, endpoint, &body, false).await {
        Ok(response) => response,
        Err(err) => return Err(err),
    };
    let reply: Value = match response.bytes().await {
        Ok(bytes) => match serde_json::from_slice(&bytes) {
            Ok(value) => value,
            Err(err) => {
                return Err(ApiError {
                    message: format!(
                        "{} sent a reply KingsCode couldn't read: {err}",
                        provider.name()
                    ),
                    auth: false,
                    retryable: false,
                    ..Default::default()
                });
            }
        },
        Err(err) => return Err(ApiError::transport(provider, &err)),
    };
    match reply
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .map(str::trim)
    {
        Some(text) if !text.is_empty() => Ok(text.to_string()),
        _ => Err(ApiError {
            message: format!("{} replied without any text", provider.name()),
            auth: false,
            retryable: false,
            ..Default::default()
        }),
    }
}

/// Return successful responses or map failures using the provider's retry policy.
pub(crate) async fn check_status(
    provider: &dyn NativeProvider,
    response: reqwest::Response,
) -> Result<reqwest::Response, ApiError> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let retry_after_secs = response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            let value = value.trim();
            if let Ok(seconds) = value.parse::<u64>() {
                return Some(seconds);
            }
            if provider.retries_unknown_outcomes() {
                return None;
            }
            // Retry-After can also be an HTTP date. Never guess an earlier delay.
            let date = value.replace("GMT", "+0000");
            match jiff::Timestamp::strptime("%a, %d %b %Y %H:%M:%S %z", date) {
                Ok(time) => Some(
                    time.as_second()
                        .saturating_sub(jiff::Timestamp::now().as_second())
                        .max(0) as u64,
                ),
                Err(_) => Some(u64::MAX),
            }
        });
    let body = match response.text().await {
        Ok(text) => text,
        Err(_) => String::new(),
    };

    Err(provider.status_error(status.as_u16(), &body, retry_after_secs))
}

/// One `data:` payload from a server-sent event stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SseItem {
    Data(String),
    Done,
}

/// A parser buffer that grew past this (for one huge event) is freed once it is drained.
const SSE_BUFFER_RETAIN_BYTES: usize = 1024 * 1024;

/// Splits a byte stream into SSE `data:` lines, holding a partial line until it completes.
/// Lines are read in place: consumed bytes are dropped once per `push`, not once per line.
#[derive(Debug, Default)]
pub(crate) struct SseParser {
    pending: Vec<u8>,
    /// Bytes of `pending` before this were consumed.
    start: usize,
    /// Bytes of `pending` before this hold no newline (so a long line is scanned once).
    scanned: usize,
}

impl SseParser {
    pub(crate) fn push(&mut self, bytes: &[u8]) -> Vec<SseItem> {
        self.pending.extend_from_slice(bytes);
        let mut items = Vec::new();
        loop {
            let from = self.scanned.max(self.start);
            let newline = match self.pending.get(from..) {
                Some(rest) => rest.iter().position(|byte| *byte == b'\n'),
                None => None,
            };
            let Some(offset) = newline else {
                self.scanned = self.pending.len();
                break;
            };
            let end = from + offset;
            if let Some(line) = self.pending.get(self.start..end) {
                parse_sse_line(line, &mut items);
            }
            self.start = end + 1;
            self.scanned = self.start;
        }
        self.compact();
        items
    }

    /// Drops the consumed bytes, keeping only a partial line.
    fn compact(&mut self) {
        if self.start == 0 {
            return;
        }
        if self.start >= self.pending.len() {
            if self.pending.capacity() > SSE_BUFFER_RETAIN_BYTES {
                self.pending = Vec::new();
            } else {
                self.pending.clear();
            }
        } else {
            self.pending.drain(..self.start);
        }
        self.scanned = self.scanned.saturating_sub(self.start);
        self.start = 0;
    }
}

/// Adds the item of one SSE line (without its `\n`) to `items`, if it is a `data:` line.
fn parse_sse_line(line: &[u8], items: &mut Vec<SseItem>) {
    let text = String::from_utf8_lossy(line);
    let text = text.trim_end_matches(['\n', '\r']);
    if let Some(data) = text.strip_prefix("data:") {
        let data = data.trim_start();
        if data == "[DONE]" {
            items.push(SseItem::Done);
        } else if !data.is_empty() {
            items.push(SseItem::Data(data.to_string()));
        }
    }
}

/// Token counts reported for one request.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Usage {
    pub(crate) prompt_tokens: u64,
    pub(crate) completion_tokens: u64,
    pub(crate) cached_tokens: u64,
}

impl Usage {
    pub(crate) fn from_value(value: &Value) -> Option<Self> {
        let prompt_tokens = value.get("prompt_tokens").and_then(Value::as_u64);
        let completion_tokens = value.get("completion_tokens").and_then(Value::as_u64);
        if prompt_tokens.is_none() && completion_tokens.is_none() {
            return None;
        }
        let cached_tokens = value
            .pointer("/prompt_tokens_details/cached_tokens")
            .and_then(Value::as_u64);
        Some(Self {
            prompt_tokens: match prompt_tokens {
                Some(n) => n,
                None => 0,
            },
            completion_tokens: match completion_tokens {
                Some(n) => n,
                None => 0,
            },
            cached_tokens: match cached_tokens {
                Some(n) => n,
                None => 0,
            },
        })
    }

    /// What the request cost in USD at the selected model’s prices.
    #[allow(clippy::cast_precision_loss)]
    pub(crate) fn cost_usd(&self, rates: TokenRates) -> f64 {
        let cached = self.cached_tokens.min(self.prompt_tokens);
        let uncached = self.prompt_tokens - cached;
        (uncached as f64 * rates.input
            + cached as f64 * rates.cached_input
            + self.completion_tokens as f64 * rates.output)
            / 1_000_000.0
    }
}

/// A tool call as the stream builds it up.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ToolCallDraft {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) arguments: String,
}

/// Text the latest chunk added.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct ChunkDelta {
    pub(crate) reasoning: Option<String>,
    pub(crate) text: Option<String>,
}

/// Everything one streamed completion produced so far.
#[derive(Debug, Default)]
pub(crate) struct StreamedReply {
    pub(crate) text: String,
    pub(crate) reasoning_details: Vec<Value>,
    pub(crate) tool_calls: Vec<(u64, ToolCallDraft)>,
    pub(crate) finish_reason: Option<String>,
    pub(crate) usage: Option<Usage>,
}

impl StreamedReply {
    /// A clean EOF without [DONE] can still be a truncated reply.
    pub(super) fn accepts_eof(&self, retries_unknown_outcomes: bool) -> bool {
        self.finish_reason.is_some() || retries_unknown_outcomes
    }

    /// Whether anything worth keeping has arrived.
    pub(crate) fn has_output(&self) -> bool {
        !self.text.is_empty() || !self.tool_calls.is_empty()
    }

    /// Folds one `chat.completion.chunk` in.
    ///
    /// # Errors
    /// Returns the error message of an in-stream `error` object.
    pub(crate) fn apply(&mut self, chunk: &Value) -> Result<ChunkDelta, String> {
        if let Some(error) = chunk.get("error") {
            let message = match error.get("message").and_then(Value::as_str) {
                Some(message) => message.to_string(),
                None => error.to_string(),
            };
            return Err(message);
        }
        if let Some(usage) = chunk.get("usage").and_then(Usage::from_value) {
            self.usage = Some(usage);
        }
        let mut delta = ChunkDelta::default();
        let Some(choice) = chunk.pointer("/choices/0") else {
            return Ok(delta);
        };
        if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
            self.finish_reason = Some(reason.to_string());
        }
        let Some(change) = choice.get("delta") else {
            return Ok(delta);
        };
        let reasoning = change
            .get("reasoning")
            .or_else(|| change.get("reasoning_content"))
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty());
        if let Some(reasoning) = reasoning {
            delta.reasoning = Some(reasoning.to_string());
        }
        if let Some(text) = change
            .get("content")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
        {
            self.text.push_str(text);
            delta.text = Some(text.to_string());
        }
        if let Some(calls) = change.get("tool_calls").and_then(Value::as_array) {
            for call in calls {
                self.apply_tool_call(call);
            }
        }
        Ok(delta)
    }

    fn apply_tool_call(&mut self, call: &Value) {
        let index = match call.get("index").and_then(Value::as_u64) {
            Some(index) => index,
            None => match u64::try_from(self.tool_calls.len()) {
                Ok(len) => len,
                Err(_) => 0,
            },
        };
        let position = match self.tool_calls.iter().position(|(i, _)| *i == index) {
            Some(position) => position,
            None => {
                self.tool_calls.push((index, ToolCallDraft::default()));
                self.tool_calls.len() - 1
            }
        };
        let Some((_, draft)) = self.tool_calls.get_mut(position) else {
            return;
        };
        if let Some(id) = call
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
        {
            draft.id = id.to_string();
        }
        if let Some(function) = call.get("function") {
            if let Some(name) = function.get("name").and_then(Value::as_str) {
                draft.name.push_str(name);
            }
            if let Some(arguments) = function.get("arguments").and_then(Value::as_str) {
                draft.arguments.push_str(arguments);
            }
        }
    }
}

/// Bound key replacement independently of transient retries for a single request.
#[derive(Default)]
pub(super) struct RequestPolicy {
    pub attempt: u32,
    renewed: bool,
}

impl RequestPolicy {
    /// Decide whether to resend immediately, wait, or surface the error.
    pub async fn recover(
        &mut self,
        provider: &dyn NativeProvider,
        endpoint: &mut Endpoint,
        mut error: ApiError,
        model: &NativeModel,
        prompt_tokens: u64,
    ) -> Result<Option<ApiError>, ApiError> {
        if matches!(
            error.recovery,
            Some(Recovery::RenewKey | Recovery::CheckFunds)
        ) {
            match provider
                .renew_key(endpoint, error, self.renewed, model, prompt_tokens)
                .await
            {
                Ok(()) => {
                    self.renewed = true;
                    return Ok(None);
                }
                Err(error) => return Err(error),
            }
        }
        if error.retryable && self.attempt < MAX_ATTEMPTS {
            return Ok(Some(error));
        }
        if !provider.retries_unknown_outcomes() {
            error.message = error.message.replace(&endpoint.api_key, "[redacted]");
        }
        Err(error)
    }
}

/// A tool-free response. Keep usage even when the text is empty or truncated.
pub(crate) struct TextReply {
    pub text: String,
    pub truncated: bool,
    pub usage: Option<Usage>,
}

/// Keep short tasks and compaction on the same tool-free request format.
pub(crate) fn text_body(model: &NativeModel, session_id: &str, messages: Value) -> Value {
    let mut body = json!({
        "model":model.id,"session_id":session_id,"max_tokens":model.max_output_tokens,
        "stream":false,"messages":messages,
    });
    if let (Some(level), Some(fields)) = (&model.effort, body.as_object_mut()) {
        fields.insert("reasoning".into(), json!({"effort":level}));
    }
    body
}

/// Send a tool-free request with the same safe retry and key policy as a streamed turn.
pub(crate) async fn complete_text(
    provider: &dyn NativeProvider,
    client: &reqwest::Client,
    endpoint: &mut Endpoint,
    model: &NativeModel,
    body: &Value,
    prompt_tokens: u64,
) -> Result<TextReply, ApiError> {
    let mut policy = RequestPolicy::default();
    loop {
        policy.attempt += 1;
        let error = match post_chat(provider, client, endpoint, body, false).await {
            Ok(response) => {
                let bytes = match response.bytes().await {
                    Ok(bytes) => bytes,
                    Err(_) => return Err(ApiError::unknown(provider)),
                };
                let Ok(reply) = serde_json::from_slice::<Value>(&bytes) else {
                    return Err(ApiError::unknown(provider));
                };
                if reply.get("error").is_none() {
                    let text = match reply
                        .pointer("/choices/0/message/content")
                        .and_then(Value::as_str)
                    {
                        Some(text) => text.trim().to_string(),
                        None => String::new(),
                    };
                    return Ok(TextReply {
                        text,
                        truncated: reply
                            .pointer("/choices/0/finish_reason")
                            .and_then(Value::as_str)
                            == Some("length"),
                        usage: reply.get("usage").and_then(Usage::from_value),
                    });
                }
                provider.status_error(200, &reply.to_string(), None)
            }
            Err(error) => error,
        };
        match policy
            .recover(provider, endpoint, error, model, prompt_tokens)
            .await
        {
            Err(error) => return Err(error),
            Ok(None) => continue,
            Ok(Some(error)) => {
                tokio::time::sleep(Duration::from_secs(error.delay_secs(policy.attempt))).await
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sse_parser_joins_split_lines_and_stops_at_done() {
        let mut parser = SseParser::default();
        assert!(parser.push(b"data: {\"a\"").is_empty());
        assert_eq!(
            parser.push(b":1}\r\n\r\n: keep-alive\n"),
            vec![SseItem::Data("{\"a\":1}".to_string())]
        );
        assert_eq!(
            parser.push(b"event: x\ndata: [DONE]\n"),
            vec![SseItem::Done]
        );
    }

    #[test]
    fn sse_parser_handles_lines_split_across_chunks() {
        let mut parser = SseParser::default();
        let mut items = Vec::new();
        for piece in [
            &b"da"[..],
            b"ta: {\"x\"",
            b":\"h\xc3",
            b"\xa9\"}",
            b"\r",
            b"\n",
        ] {
            items.extend(parser.push(piece));
        }
        assert_eq!(
            items,
            vec![SseItem::Data("{\"x\":\"h\u{e9}\"}".to_string())]
        );
        // Nothing is left over once the line completed.
        assert!(parser.pending.is_empty());
        assert_eq!((parser.start, parser.scanned), (0, 0));
    }

    #[test]
    fn sse_parser_handles_crlf_and_several_events_in_one_chunk() {
        let mut parser = SseParser::default();
        assert_eq!(
            parser.push(b"data: 1\r\n\r\ndata:2\n\n: comment\r\nevent: e\r\ndata: 3\r\n\r\ndata: [DONE]\r\ndata: par"),
            vec![
                SseItem::Data("1".to_string()),
                SseItem::Data("2".to_string()),
                SseItem::Data("3".to_string()),
                SseItem::Done,
            ]
        );
        // The partial line is kept, moved to the front, and completed by the next chunk.
        assert_eq!(parser.pending, b"data: par".to_vec());
        assert_eq!(
            parser.push(b"tial\n"),
            vec![SseItem::Data("partial".to_string())]
        );
        assert!(parser.push(b"").is_empty());
    }

    #[test]
    fn sse_parser_frees_a_buffer_grown_by_one_huge_event() {
        let mut parser = SseParser::default();
        let huge = vec![b'a'; super::SSE_BUFFER_RETAIN_BYTES + 10];
        assert!(parser.push(b"data: ").is_empty());
        assert!(parser.push(&huge).is_empty());
        let items = parser.push(b"\n");
        assert_eq!(items.len(), 1);
        assert_eq!(parser.pending.capacity(), 0);
    }

    #[test]
    fn streamed_reply_collects_text_reasoning_tool_calls_and_usage() {
        let mut reply = StreamedReply::default();
        let chunks = [
            json!({"choices":[{"delta":{"reasoning":"Let me look."}}]}),
            json!({"choices":[{"delta":{"content":"Reading "}}]}),
            json!({"choices":[{"delta":{"content":"it.","tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"{\"file_"}}]}}]}),
            json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"path\":\"a.rs\"}"}}]}}]}),
            json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}),
            json!({"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":200,"prompt_tokens_details":{"cached_tokens":400}}}),
        ];
        let mut reasoning = String::new();
        for chunk in &chunks {
            match reply.apply(chunk) {
                Ok(delta) => {
                    if let Some(text) = delta.reasoning {
                        reasoning.push_str(&text);
                    }
                }
                Err(err) => panic!("unexpected stream error: {err}"),
            }
        }
        assert_eq!(reasoning, "Let me look.");
        assert_eq!(reply.text, "Reading it.");
        assert_eq!(reply.finish_reason.as_deref(), Some("tool_calls"));
        assert_eq!(reply.tool_calls.len(), 1);
        let Some((_, call)) = reply.tool_calls.first() else {
            panic!("missing tool call");
        };
        assert_eq!(call.id, "call_1");
        assert_eq!(call.name, "read_file");
        assert_eq!(call.arguments, "{\"file_path\":\"a.rs\"}");
        let Some(usage) = reply.usage else {
            panic!("missing usage");
        };
        assert_eq!(usage.cached_tokens, 400);
        // 600 uncached * 0.10 + 400 cached * 0.01 + 200 output * 0.50, per million.
        assert!(
            (usage.cost_usd(TokenRates {
                input: 0.10,
                cached_input: 0.01,
                output: 0.50
            }) - 0.000_164)
                .abs()
                < 1e-12
        );
    }

    #[test]
    fn eof_without_done_requires_a_finish_reason_for_strict_providers() {
        let mut reply = StreamedReply {
            text: "partial".to_string(),
            ..Default::default()
        };
        assert!(!reply.accepts_eof(false));
        assert!(reply.accepts_eof(true));
        assert!(
            reply
                .apply(&json!({"choices":[{"finish_reason":"stop"}]}))
                .is_ok()
        );
        assert!(reply.accepts_eof(false));
    }

    #[test]
    fn in_stream_errors_surface_their_message() {
        let mut reply = StreamedReply::default();
        match reply.apply(&json!({"error":{"message":"context too long"}})) {
            Err(message) => assert_eq!(message, "context too long"),
            Ok(_) => panic!("expected an error"),
        }
    }
}
