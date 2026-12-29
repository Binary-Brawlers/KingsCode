//! Questions Codex asks without waiting for the answer (`request_user_input_async`).
//!
//! They arrive as an `agentMessage` item with `questions`, not as a server request, so nothing
//! on the Codex side waits for a reply: the answer is the user's next input. The card can
//! therefore outlive the turn, and even the session, that asked. Its schema carries
//! [`ASYNC_QUESTION_SCHEMA_MARKER`], and everything needed to answer is in the stored request.

use kingscode_core::queue::NewQueuedMessage;
use kingscode_protocol::{ASYNC_QUESTION_SCHEMA_MARKER, PendingUserInput, UserInputStatus};
use serde_json::{Value, json};

/// Suffix of the free-text field that goes with a question's suggested answers.
const CUSTOM_ANSWER_SUFFIX: &str = "_custom";

/// The questions of an `agentMessage` item, shaped like `request_user_input` questions; empty
/// for an ordinary message.
pub(crate) fn questions_of(item: &Value) -> Vec<Value> {
    let Some(questions) = item.get("questions").and_then(Value::as_array) else {
        return Vec::new();
    };
    questions
        .iter()
        .filter_map(|question| {
            question
                .get("title")
                .and_then(Value::as_str)
                .filter(|title| !title.trim().is_empty())
                .map(|title| (title, question.get("options").and_then(Value::as_array)))
        })
        .enumerate()
        .map(|(index, (title, options))| {
            let options: Vec<Value> = match options {
                Some(options) => options
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|label| !label.trim().is_empty())
                    .map(|label| json!({ "label": label }))
                    .collect(),
                None => Vec::new(),
            };
            json!({ "id": format!("question_{index}"), "question": title, "options": options })
        })
        .collect()
}

/// Marks a questions form as asynchronous and lets every suggested answer be replaced with free
/// text, which Codex tells the model the app offers.
pub(crate) fn mark_async(mut schema: Value) -> Value {
    let mut required = Vec::new();
    if let Some(properties) = schema.get_mut("properties").and_then(Value::as_object_mut) {
        let fields: Vec<(String, bool)> = properties
            .iter()
            .map(|(id, field)| (id.clone(), field.get("oneOf").is_some()))
            .collect();
        for (id, has_options) in fields {
            if has_options {
                // Clients fold an optional `<id>_custom` text field into its optional choice.
                properties.insert(
                    format!("{id}{CUSTOM_ANSWER_SUFFIX}"),
                    json!({ "type": "string" }),
                );
            } else {
                required.push(id);
            }
        }
    }
    if let Some(schema) = schema.as_object_mut() {
        schema.insert("required".to_string(), json!(required));
        schema.insert(ASYNC_QUESTION_SCHEMA_MARKER.to_string(), json!(true));
    }
    schema
}

/// Whether a stored request is a question its agent does not wait on.
pub(crate) fn is_async(request: &PendingUserInput) -> bool {
    request.requested_schema.get(ASYNC_QUESTION_SCHEMA_MARKER) == Some(&Value::Bool(true))
}

/// The message that carries the answer to an asynchronous question to its agent. `None` when
/// `request` is another kind of request, or was dismissed or left blank.
pub fn answer_message(
    request: &PendingUserInput,
    can_operate_computer: bool,
) -> Option<NewQueuedMessage> {
    if !is_async(request) || request.status != UserInputStatus::Answered {
        return None;
    }
    let (Some(content), Some(properties)) = (
        request.content.as_ref(),
        request
            .requested_schema
            .get("properties")
            .and_then(Value::as_object),
    ) else {
        return None;
    };
    let answer_in = |id: &str| {
        content
            .get(id)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|answer| !answer.is_empty())
    };
    let mut answers = Vec::new();
    let mut exchanges = Vec::new();
    for (id, field) in properties {
        if id.ends_with(CUSTOM_ANSWER_SUFFIX) {
            continue;
        }
        let custom = answer_in(&format!("{id}{CUSTOM_ANSWER_SUFFIX}"));
        let Some(answer) = custom.or_else(|| answer_in(id)) else {
            continue;
        };
        // A form with one question keeps its text in the request's message.
        let question = match field.get("description").and_then(Value::as_str) {
            Some(question) => question,
            None => request.message.as_str(),
        };
        answers.push(answer);
        exchanges.push(format!("Question: {question}\nAnswer: {answer}"));
    }
    if answers.is_empty() {
        return None;
    }
    Some(NewQueuedMessage {
        text: answers.join("\n"),
        attachments: Vec::new(),
        message_id: None,
        model: None,
        config_values: Vec::new(),
        provider_text: Some(exchanges.join("\n\n")),
        context_json: None,
        provider_agent_id: None,
        scheduled_delivery_id: None,
        can_operate_computer,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answered(message: &str, schema: Value, content: Value) -> PendingUserInput {
        PendingUserInput {
            id: "request".to_string(),
            thread_id: "thread".to_string(),
            turn_id: None,
            message: message.to_string(),
            requested_schema: schema,
            status: UserInputStatus::Answered,
            content: Some(content),
            created_at_ms: 0,
            resolved_at_ms: Some(1),
        }
    }

    #[test]
    fn answers_name_their_questions_and_prefer_free_text() {
        let schema = mark_async(json!({
            "type": "object",
            "properties": {
                "question_0": { "type": "string", "description": "Start?", "oneOf": [] },
                "question_1": { "type": "string", "description": "How far?", "oneOf": [] },
                "question_2": { "type": "string", "description": "Notes?" },
            },
            "required": ["question_0", "question_1", "question_2"],
        }));
        assert_eq!(schema.get("required"), Some(&json!(["question_2"])));

        let request = answered(
            "Codex has some questions.",
            schema.clone(),
            json!({ "question_0": "Now", "question_1_custom": "Part 2", "question_2": " " }),
        );
        let Some(message) = answer_message(&request, false) else {
            panic!("the answers make a message");
        };
        assert_eq!(message.text, "Now\nPart 2");
        assert_eq!(
            message.provider_text.as_deref(),
            Some("Question: Start?\nAnswer: Now\n\nQuestion: How far?\nAnswer: Part 2")
        );

        assert!(answer_message(&answered("", schema.clone(), json!({})), false).is_none());
        let mut dismissed = answered("", schema, json!({ "question_0": "Now" }));
        dismissed.status = UserInputStatus::Declined;
        assert!(answer_message(&dismissed, false).is_none());
        // A question the agent waits on is answered through its session instead.
        let blocking = json!({ "properties": { "color": { "type": "string" } } });
        assert!(
            answer_message(&answered("", blocking, json!({ "color": "Red" })), false).is_none()
        );
    }
}
