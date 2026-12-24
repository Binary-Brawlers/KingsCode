//! Chat messages and session persistence. Recent images can remain in memory, but
//! only a text note is written to the saved conversation.

use std::path::PathBuf;

use base64::Engine;
use kingscode_protocol::AttachmentRef;
use serde_json::{Value, json};
use tracing::warn;

use super::{NativeModel, Shared, api};

const MAX_INLINE_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
pub(super) const MAX_RETAINED_INLINE_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const INLINE_IMAGE_TYPES: [&str; 4] = ["image/png", "image/jpeg", "image/gif", "image/webp"];

impl Shared {
    fn session_file(&self, session_id: &str) -> PathBuf {
        let safe: String = session_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .collect();
        self.config.sessions_dir.join(format!("{safe}.json"))
    }

    /// Read the conversation only after preparation succeeds.
    pub(super) async fn load_history(&self) -> Vec<Value> {
        let Some(session_id) = self.session_id.get() else {
            return Vec::new();
        };
        let path = self.session_file(session_id);
        match tokio::fs::read(&path).await {
            Ok(bytes) => match serde_json::from_slice::<Vec<Value>>(&bytes) {
                Ok(messages) => return messages,
                Err(err) => {
                    warn!(path = %path.display(), error = %err, "ignoring unreadable {} session", self.provider.name());
                }
            },
            // A session started by another agent (before a hand-off) has no file.
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                warn!(path = %path.display(), error = %err, "failed to read {} session", self.provider.name())
            }
        }

        Vec::new()
    }

    /// Replace the session file only once its sanitized contents have been written.
    pub(super) async fn save_history(&self, history: &[Value]) {
        let Some(session_id) = self.session_id.get() else {
            return;
        };
        let path = self.session_file(session_id);
        let bytes = match encode_sanitized_history(history) {
            Ok(bytes) => bytes,
            Err(err) => {
                warn!(error = %err, "failed to encode {} session", self.provider.name());
                return;
            }
        };
        if let Err(err) = tokio::fs::create_dir_all(&self.config.sessions_dir).await {
            warn!(error = %err, "failed to create the {} sessions folder", self.provider.name());
            return;
        }
        let partial = path.with_extension("json.partial");
        let written = match tokio::fs::write(&partial, bytes).await {
            Ok(()) => tokio::fs::rename(&partial, &path).await,
            Err(err) => Err(err),
        };
        if let Err(err) = written {
            warn!(path = %path.display(), error = %err, "failed to save {} session", self.provider.name());
        }
    }
}

/// The assistant's message for the history: its text and the tool calls it made.
pub(super) fn assistant_message(text: &str, calls: &[api::ToolCallDraft]) -> Value {
    let content = if text.is_empty() {
        Value::Null
    } else {
        Value::String(text.to_string())
    };
    if calls.is_empty() {
        return json!({ "role": "assistant", "content": content });
    }
    let tool_calls: Vec<Value> = calls
        .iter()
        .map(|call| {
            json!({
                "id": call.id,
                "type": "function",
                "function": { "name": call.name, "arguments": call.arguments },
            })
        })
        .collect();
    json!({ "role": "assistant", "content": content, "tool_calls": tool_calls })
}

/// Keeps text that streamed before a stop; tool calls that never ran are dropped, since every
/// call in the history needs a result.
pub(super) fn push_partial_reply(history: &mut Vec<Value>, partial: &api::StreamedReply) {
    if !partial.text.trim().is_empty() {
        history.push(assistant_message(&partial.text, &[]));
    }
}

/// The user's prompt as a Chat Completions message: images inline, other
/// attachments listed by path so the model can read them with its tools.
pub(super) async fn user_message(
    text: &str,
    attachments: &[AttachmentRef],
    supports_images: bool,
) -> Value {
    let mut images: Vec<Value> = Vec::new();
    let mut others: Vec<AttachmentRef> = Vec::new();
    for attachment in attachments {
        if !supports_images {
            others.push(attachment.clone());
            continue;
        }
        match inline_image(attachment).await {
            Some(part) => images.push(part),
            None => others.push(attachment.clone()),
        }
    }
    let text = crate::acp::format_prompt_with_attachments(text, &others);
    if images.is_empty() {
        return json!({ "role": "user", "content": text });
    }
    let mut parts = vec![json!({ "type": "text", "text": text })];
    parts.extend(images);
    json!({ "role": "user", "content": parts })
}

async fn inline_image(attachment: &AttachmentRef) -> Option<Value> {
    let mime = attachment.mime_type.trim().to_ascii_lowercase();
    if !INLINE_IMAGE_TYPES.contains(&mime.as_str())
        || attachment.size_bytes > MAX_INLINE_IMAGE_BYTES
    {
        return None;
    }
    let Some(path) = attachment.path.as_deref() else {
        return None;
    };
    let Ok(bytes) = tokio::fs::read(path).await else {
        return None;
    };
    if u64::try_from(bytes.len()).map_or(true, |len| len > MAX_INLINE_IMAGE_BYTES) {
        return None;
    }
    let data = base64::engine::general_purpose::STANDARD.encode(bytes);
    Some(json!({
        "type": "image_url",
        "image_url": { "url": format!("data:{mime};base64,{data}") },
    }))
}

fn is_image_url_part(part: &Value) -> bool {
    part.get("type").and_then(Value::as_str) == Some("image_url")
}

fn has_inline_images(messages: &[Value]) -> bool {
    messages.iter().any(|message| {
        message
            .get("content")
            .and_then(Value::as_array)
            .is_some_and(|parts| parts.iter().any(is_image_url_part))
    })
}

/// Keeps inline images in up to `keep_recent_user_turns` most recent image-bearing user
/// messages whose cumulative `"image_url.url"` byte length fits within `max_kept_bytes`, and
/// replaces all older (and any non-user) inline image parts with a note in place.
pub(super) fn strip_older_inline_images(
    messages: &mut [Value],
    keep_recent_user_turns: usize,
    max_kept_bytes: usize,
) {
    let mut kept_turns: usize = 0;
    let mut kept_bytes: usize = 0;
    for message in messages.iter_mut().rev() {
        let is_user = message.get("role").and_then(Value::as_str) == Some("user");
        let Some(parts) = message.get_mut("content").and_then(Value::as_array_mut) else {
            continue;
        };
        let mut image_count: usize = 0;
        let mut message_image_bytes: usize = 0;
        for part in parts.iter() {
            if is_image_url_part(part) {
                image_count += 1;
                let url_len = match part
                    .get("image_url")
                    .and_then(|value| value.get("url"))
                    .and_then(Value::as_str)
                {
                    Some(url) => url.len(),
                    None => 0,
                };
                message_image_bytes = message_image_bytes.saturating_add(url_len);
            }
        }
        if image_count == 0 {
            continue;
        }
        let keep = is_user
            && kept_turns < keep_recent_user_turns
            && kept_bytes.saturating_add(message_image_bytes) <= max_kept_bytes;
        if keep {
            kept_turns += 1;
            kept_bytes = kept_bytes.saturating_add(message_image_bytes);
        } else {
            for part in parts {
                if is_image_url_part(part) {
                    *part = inline_image_note();
                }
            }
        }
    }
}

/// Replaces the inline image data in `messages` with a note, in place. Saved sessions hold the
/// note, not the base64.
pub(super) fn strip_inline_images(messages: &mut [Value]) {
    for message in messages {
        let Some(parts) = message.get_mut("content").and_then(Value::as_array_mut) else {
            continue;
        };
        for part in parts {
            if is_image_url_part(part) {
                *part = inline_image_note();
            }
        }
    }
}

/// Encodes `history` for disk persistence, stripping any inline image blobs without mutating
/// the caller's live in-memory history.
fn encode_sanitized_history(history: &[Value]) -> Result<Vec<u8>, serde_json::Error> {
    if has_inline_images(history)
        || history
            .iter()
            .any(|message| message.get("reasoning_details").is_some())
    {
        let mut sanitized = history.to_vec();
        strip_inline_images(&mut sanitized);
        strip_reasoning(&mut sanitized);
        serde_json::to_vec(&sanitized)
    } else {
        serde_json::to_vec(history)
    }
}

/// Opaque reasoning belongs only to the model that produced it, within a live session.
pub(super) fn strip_reasoning(history: &mut [Value]) {
    for message in history {
        if let Some(fields) = message.as_object_mut() {
            fields.remove("reasoning_details");
        }
    }
}

fn inline_image_note() -> Value {
    json!({ "type": "text", "text": "[An image was attached here.]" })
}

/// A Chat Completions request serialized from borrowed parts, so the conversation is not
/// copied to build it.
#[derive(serde::Serialize)]
pub(super) struct ChatRequest<'a> {
    model: &'a str,
    messages: ChatMessages<'a>,
    stream: bool,
    stream_options: &'a Value,
    max_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<&'a str>,
    tools: &'a Value,
    tool_choice: &'a str,
}

impl<'a> ChatRequest<'a> {
    /// Borrow the conversation so each round can serialize it without a copy.
    pub(super) fn new(
        model: &'a NativeModel,
        system: &'a Value,
        history: &'a [Value],
        stream_options: &'a Value,
        tools: &'a Value,
        session_id: &'a str,
    ) -> Self {
        Self {
            model: &model.id,
            messages: ChatMessages { system, history },
            stream: true,
            stream_options,
            max_tokens: model.max_output_tokens,
            reasoning_effort: model.effort.as_deref().filter(|_| model.session.is_none()),
            reasoning: model
                .effort
                .as_ref()
                .filter(|_| model.session.is_some())
                .map(|level| json!({"effort":level})),
            session_id: model.session.as_ref().map(|_| session_id),
            tools,
            tool_choice: "auto",
        }
    }
}

/// The system message followed by the conversation, as one JSON array.
struct ChatMessages<'a> {
    system: &'a Value,
    history: &'a [Value],
}

impl serde::Serialize for ChatMessages<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq;
        let mut seq = match serializer.serialize_seq(Some(self.history.len() + 1)) {
            Ok(seq) => seq,
            Err(err) => return Err(err),
        };
        if let Err(err) = seq.serialize_element(self.system) {
            return Err(err);
        }
        for message in self.history {
            if let Err(err) = seq.serialize_element(message) {
                return Err(err);
            }
        }
        seq.end()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn assistant_messages_carry_tool_calls_and_null_content() {
        let calls = vec![api::ToolCallDraft {
            id: "call_1".to_string(),
            name: "read_file".to_string(),
            arguments: "{\"file_path\":\"a\"}".to_string(),
        }];
        let message = assistant_message("", &calls);
        assert_eq!(message.get("content"), Some(&Value::Null));
        assert_eq!(
            message.pointer("/tool_calls/0/function/name"),
            Some(&json!("read_file"))
        );
        let plain = assistant_message("Done.", &[]);
        assert_eq!(plain, json!({"role": "assistant", "content": "Done."}));
    }

    #[test]
    fn partial_replies_keep_text_but_never_unanswered_tool_calls() {
        let mut history = Vec::new();
        let mut partial = api::StreamedReply {
            text: "Half an answer".to_string(),
            ..Default::default()
        };
        partial.tool_calls.push((0, api::ToolCallDraft::default()));
        push_partial_reply(&mut history, &partial);
        assert_eq!(
            history,
            vec![json!({"role": "assistant", "content": "Half an answer"})]
        );
        push_partial_reply(&mut history, &api::StreamedReply::default());
        assert_eq!(history.len(), 1);
    }

    #[test]
    fn saved_sessions_drop_inline_image_data() {
        let message = json!({"role": "user", "content": [
            {"type": "text", "text": "look"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
        ]});
        let mut saved = message;
        strip_inline_images(std::slice::from_mut(&mut saved));
        assert_eq!(
            saved.pointer("/content/1/text"),
            Some(&json!("[An image was attached here.]"))
        );
        assert_eq!(saved.pointer("/content/0/text"), Some(&json!("look")));
    }

    #[test]
    fn finished_turn_history_keeps_a_note_instead_of_image_data() {
        let image = json!({"type": "image_url", "image_url": {"url": format!("data:image/png;base64,{}", "A".repeat(4096))}});
        let mut history = vec![
            json!({"role": "user", "content": [{"type": "text", "text": "see"}, image.clone()]}),
            json!({"role": "assistant", "content": "ok"}),
            json!({"role": "tool", "tool_call_id": "c1", "content": "done"}),
            json!({"role": "user", "content": [image]}),
        ];
        strip_inline_images(&mut history);
        let encoded = match serde_json::to_string(&history) {
            Ok(text) => text,
            Err(err) => panic!("history should encode: {err}"),
        };
        assert!(!encoded.contains("base64"), "no image data may remain");
        assert_eq!(
            history.first().and_then(|m| m.pointer("/content/1")),
            Some(&json!({"type": "text", "text": "[An image was attached here.]"}))
        );
        assert_eq!(
            history.get(1),
            Some(&json!({"role": "assistant", "content": "ok"}))
        );
        // A later request built from the stripped history is still a valid conversation.
        let system = json!({"role": "system", "content": "sys"});
        let request = ChatRequest {
            model: "m",
            messages: ChatMessages {
                system: &system,
                history: &history,
            },
            stream: true,
            stream_options: &json!({"include_usage": true}),
            max_tokens: 32_000,
            reasoning_effort: None,
            reasoning: None,
            session_id: None,
            tools: &json!([]),
            tool_choice: "auto",
        };
        let body = match serde_json::to_value(&request) {
            Ok(body) => body,
            Err(err) => panic!("request should encode: {err}"),
        };
        assert!(body.get("reasoning_effort").is_none());
        assert_eq!(body.pointer("/messages/0"), Some(&system));
        assert_eq!(
            body.pointer("/messages/4/content/0/text"),
            Some(&json!("[An image was attached here.]"))
        );
    }

    #[test]
    fn recent_turn_inline_image_is_retained_in_memory_within_budget() {
        let url_one = format!("data:image/png;base64,{}", "A".repeat(128));
        let image_one = json!({"type": "image_url", "image_url": {"url": url_one.clone()}});
        let mut history = vec![
            json!({"role": "user", "content": [{"type": "text", "text": "see"}, image_one]}),
            json!({"role": "assistant", "content": "looks good"}),
        ];

        strip_older_inline_images(&mut history, 1, MAX_RETAINED_INLINE_IMAGE_BYTES);
        assert!(has_inline_images(&history));
        assert_eq!(
            history
                .first()
                .and_then(|m| m.pointer("/content/1/image_url/url")),
            Some(&json!(url_one))
        );

        // Over budget: even the latest turn's image is stripped when it exceeds max_kept_bytes.
        let mut over_budget = history.clone();
        strip_older_inline_images(&mut over_budget, 1, url_one.len().saturating_sub(1));
        assert!(!has_inline_images(&over_budget));
        assert_eq!(
            over_budget
                .first()
                .and_then(|m| m.pointer("/content/1/text")),
            Some(&json!("[An image was attached here.]"))
        );
    }

    #[test]
    fn older_turn_inline_image_is_stripped_once_a_newer_image_arrives() {
        let url_one = "data:image/png;base64,AAAA";
        let url_two = "data:image/png;base64,BBBB";
        let mut history = vec![
            json!({"role": "user", "content": [
                {"type": "text", "text": "first"},
                {"type": "image_url", "image_url": {"url": url_one}},
            ]}),
            json!({"role": "assistant", "content": "ok"}),
            json!({"role": "user", "content": [
                {"type": "text", "text": "second"},
                {"type": "image_url", "image_url": {"url": url_two}},
            ]}),
            json!({"role": "assistant", "content": "done"}),
        ];

        strip_older_inline_images(&mut history, 1, MAX_RETAINED_INLINE_IMAGE_BYTES);
        assert_eq!(
            history.first().and_then(|m| m.pointer("/content/1/text")),
            Some(&json!("[An image was attached here.]"))
        );
        assert_eq!(
            history
                .get(2)
                .and_then(|m| m.pointer("/content/1/image_url/url")),
            Some(&json!(url_two))
        );
    }

    #[test]
    fn sanitized_save_strips_retained_images_without_mutating_live_history() {
        let url = "data:image/png;base64,CCCC";
        let mut history = vec![
            json!({"role": "user", "content": [
                {"type": "text", "text": "inspect"},
                {"type": "image_url", "image_url": {"url": url}},
            ]}),
            json!({"role": "assistant", "content": "working on it"}),
        ];

        strip_older_inline_images(&mut history, 1, MAX_RETAINED_INLINE_IMAGE_BYTES);
        let saved_bytes = match encode_sanitized_history(&history) {
            Ok(bytes) => bytes,
            Err(err) => panic!("sanitized history should encode: {err}"),
        };
        let saved_json: Value = match serde_json::from_slice(&saved_bytes) {
            Ok(value) => value,
            Err(err) => panic!("saved history should decode: {err}"),
        };
        assert_eq!(
            saved_json.pointer("/0/content/1/text"),
            Some(&json!("[An image was attached here.]"))
        );
        // Live history still keeps the image for follow-up Turn 2.
        assert!(has_inline_images(&history));
        assert_eq!(
            history
                .first()
                .and_then(|m| m.pointer("/content/1/image_url/url")),
            Some(&json!(url))
        );
    }

    #[test]
    fn borrowed_chat_requests_encode_like_the_json_body() {
        let history = vec![
            json!({"role": "user", "content": "hi"}),
            json!({"role": "assistant", "content": null, "tool_calls": []}),
        ];
        let system = json!({"role": "system", "content": "sys"});
        let stream_options = json!({"include_usage": true});
        let tools = json!([{"type": "function"}]);
        let model = NativeModel {
            id: "savant".to_string(),
            context_window: 4_000_000,
            max_output_tokens: 32_000,
            effort: Some("medium".to_string()),
            supports_images: true,
            session: None,
            rates: crate::native::TokenRates {
                input: 0.0,
                cached_input: 0.0,
                output: 0.0,
            },
        };
        let request = ChatRequest::new(
            &model,
            &system,
            &history,
            &stream_options,
            &tools,
            "session",
        );
        let mut messages = vec![system.clone()];
        messages.extend(history.iter().cloned());
        let expected = json!({
            "model": "savant",
            "messages": messages,
            "stream": true,
            "stream_options": { "include_usage": true },
            "max_tokens": 32_000,
            "reasoning_effort": "medium",
            "tools": tools,
            "tool_choice": "auto",
        });
        match serde_json::to_value(&request) {
            Ok(body) => assert_eq!(body, expected),
            Err(err) => panic!("request should encode: {err}"),
        }
    }

    #[tokio::test]
    async fn user_messages_list_non_image_attachments() {
        let message = user_message(
            "Fix it",
            &[AttachmentRef {
                id: "1".to_string(),
                name: "log.txt".to_string(),
                mime_type: "text/plain".to_string(),
                size_bytes: 10,
                path: Some("/tmp/log.txt".to_string()),
            }],
            true,
        )
        .await;
        let Some(content) = message.get("content").and_then(Value::as_str) else {
            panic!("expected text content");
        };
        assert!(content.starts_with("Fix it"));
        assert!(content.contains("log.txt (/tmp/log.txt)"));
    }
}
