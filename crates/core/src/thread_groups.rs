//! Thread group validation, comparison, and automatic group-naming helpers.
//!
//! Groups have no separate database entity: each member thread stores `{ id, name, icon }`,
//! so threads across projects and linked peer environments form a single group whenever
//! they share `id`.

use kingscode_protocol::{Thread, ThreadGroup};
use serde_json::Value;
use uuid::Uuid;

use crate::CoreError;

/// Maximum length of a group identifier.
pub const THREAD_GROUP_ID_MAX_LEN: usize = 64;
/// Maximum length of a group display name (in Unicode scalar values).
pub const THREAD_GROUP_NAME_MAX_LEN: usize = 80;
/// Fallback name when a thread title has no printable characters left after sanitization.
pub const DEFAULT_THREAD_GROUP_NAME: &str = "Thread group";

/// Validates and normalizes a [`ThreadGroup`] coming from a client or MCP caller.
///
/// # Errors
/// Returns [`CoreError::InvalidInput`] if `id` is empty, longer than 64 characters, or contains
/// characters outside `[a-zA-Z0-9_-]`; if `name` is empty, longer than 80 characters, or contains
/// control characters; or if an icon monogram has more than 2 non-combining characters.
pub fn validate_thread_group(group: &ThreadGroup) -> Result<ThreadGroup, CoreError> {
    let id = group.id.trim();
    if id.is_empty() || id.len() > THREAD_GROUP_ID_MAX_LEN {
        return Err(CoreError::InvalidInput(
            "thread group id must be 1 to 64 characters".to_string(),
        ));
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(CoreError::InvalidInput(
            "thread group id may only contain letters, digits, hyphens, and underscores"
                .to_string(),
        ));
    }

    // Also strip U+FEFF: JavaScript's `trim()` removes it, so a stored name with it would never
    // match the name clients echo back in `expected_group`.
    let name = group
        .name
        .trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{FEFF}');
    if name.is_empty() {
        return Err(CoreError::InvalidInput(
            "thread group name must not be empty".to_string(),
        ));
    }
    if name.chars().count() > THREAD_GROUP_NAME_MAX_LEN {
        return Err(CoreError::InvalidInput(
            "thread group name must be at most 80 characters".to_string(),
        ));
    }
    if name.chars().any(char::is_control) {
        return Err(CoreError::InvalidInput(
            "thread group name must not contain control characters".to_string(),
        ));
    }

    if let Some(icon) = &group.icon
        && let Err(err) = validate_group_icon(icon)
    {
        return Err(err);
    }

    Ok(ThreadGroup {
        id: id.to_string(),
        name: name.to_string(),
        icon: group.icon.clone(),
    })
}

fn validate_group_icon(icon: &Value) -> Result<(), CoreError> {
    let Some(obj) = icon.as_object() else {
        return Err(CoreError::InvalidInput(
            "thread group icon must be a JSON object".to_string(),
        ));
    };
    let kind = obj.get("kind").and_then(Value::as_str);
    if kind == Some("monogram") {
        let text = match obj.get("text").and_then(Value::as_str).map(str::trim) {
            Some(text) => text,
            None => "",
        };
        // Count base characters (non-combining marks / non-variation-selectors) so accented letters
        // and simple 2-letter monograms stay within the 2-character UI budget without extra crates.
        let visible_count = count_monogram_clusters(text);
        if visible_count == 0 || visible_count > 2 {
            return Err(CoreError::InvalidInput(
                "Group monograms must contain at most two characters.".to_string(),
            ));
        }
    }
    Ok(())
}

/// Counts user-perceived character clusters for a short monogram (ignoring combining marks,
/// variation selectors, and zero-width joiner extensions).
fn count_monogram_clusters(text: &str) -> usize {
    let mut count = 0usize;
    let mut prev_was_zwj = false;
    for ch in text.chars() {
        if ch == '\u{200D}' {
            prev_was_zwj = true;
            continue;
        }
        if is_combining_or_modifier(ch) {
            continue;
        }
        if prev_was_zwj {
            prev_was_zwj = false;
            continue;
        }
        count += 1;
    }
    count
}

fn is_combining_or_modifier(ch: char) -> bool {
    let code = ch as u32;
    matches!(
        code,
        0x0300..=0x036F
            | 0x1AB0..=0x1AFF
            | 0x1DC0..=0x1DFF
            | 0x20D0..=0x20FF
            | 0xFE00..=0xFE0F
            | 0xFE20..=0xFE2F
            | 0x1F3FB..=0x1F3FF
            | 0xE0100..=0xE01EF
    )
}

/// Exact equality across id, name, and icon (used to skip no-op writes).
pub fn same_thread_group(a: Option<&ThreadGroup>, b: Option<&ThreadGroup>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(left), Some(right)) => {
            left.id == right.id && left.name == right.name && left.icon == right.icon
        }
        _ => false,
    }
}

/// Membership check used for `expected_group` optimistic concurrency: compares `id` and `name`
/// only so clients that omit `icon` still match.
pub fn same_thread_group_membership(a: Option<&ThreadGroup>, b: Option<&ThreadGroup>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(left), Some(right)) => left.id == right.id && left.name == right.name,
        _ => false,
    }
}

/// Returns true for normal listed threads that can participate in automatic group creation/sharing.
/// Delegated subagents, side chats, bot chats, and archived threads do not share groups.
pub fn can_share_group(thread: &Thread) -> bool {
    !thread.side_chat && thread.subagent.is_none() && thread.bot_id.is_none() && !thread.archived
}

/// Turns a thread title into a valid single-line group name within 80 characters, never empty.
pub fn sanitize_group_name(title: &str) -> String {
    let mut normalized = String::new();
    let mut last_was_space = false;
    for ch in title.chars() {
        if ch.is_control() || ch.is_whitespace() || ch == '\u{FEFF}' {
            if !normalized.is_empty() && !last_was_space {
                normalized.push(' ');
                last_was_space = true;
            }
        } else {
            normalized.push(ch);
            last_was_space = false;
        }
    }
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return DEFAULT_THREAD_GROUP_NAME.to_string();
    }

    // Truncate cleanly to at most THREAD_GROUP_NAME_MAX_LEN scalar values without splitting
    // trailing combining marks off their base letter.
    let mut kept: Vec<char> = Vec::new();
    let mut next_char: Option<char> = None;
    for ch in trimmed.chars() {
        if kept.len() >= THREAD_GROUP_NAME_MAX_LEN {
            next_char = Some(ch);
            break;
        }
        kept.push(ch);
    }
    if let Some(ch) = next_char
        && is_combining_or_modifier(ch)
    {
        while let Some(last) = kept.pop() {
            if !is_combining_or_modifier(last) {
                break;
            }
        }
    }
    let result: String = kept.into_iter().collect();
    let result = result.trim();
    if result.is_empty() {
        DEFAULT_THREAD_GROUP_NAME.to_string()
    } else {
        result.to_string()
    }
}

/// Mints a fresh [`ThreadGroup`] for an ungrouped thread and a child thread it just launched or
/// forked, named after the thread's title. Returns `None` if the thread cannot share a group.
pub fn new_group_for(thread: &Thread) -> Option<ThreadGroup> {
    if !can_share_group(thread) {
        return None;
    }
    Some(ThreadGroup {
        id: Uuid::new_v4().to_string(),
        name: sanitize_group_name(&thread.title),
        icon: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use kingscode_protocol::{
        InteractionMode, ProviderKind, RuntimeMode, ThreadStatus, ThreadSubagentMeta, WorkspaceMode,
    };
    use serde_json::json;

    fn sample_thread(title: &str) -> Thread {
        Thread {
            id: "thread-1".to_string(),
            project_id: "project-1".to_string(),
            title: title.to_string(),
            provider: ProviderKind::Acp,
            provider_agent_id: "opencode".to_string(),
            model: None,
            config_values: None,
            provider_session_id: None,
            workspace_mode: WorkspaceMode::Local,
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: InteractionMode::Default,
            branch: None,
            base_ref: None,
            worktree_path: None,
            status: ThreadStatus::Idle,
            archived: false,
            last_seq: 0,
            created_at_ms: 0,
            updated_at_ms: 0,
            latest_turn_id: None,
            latest_turn_status: None,
            latest_turn_started_at_ms: None,
            latest_turn_finished_at_ms: None,
            pending_request_kind: None,
            forked_from_thread_id: None,
            forked_from_turn_id: None,
            side_chat: false,
            bot_id: None,
            bot_chat: None,
            can_manage_bots: None,
            organization: None,
            links: None,
            usage_limit: None,
            subagent: None,
        }
    }

    #[test]
    fn validates_ids_names_and_monograms() {
        let valid = ThreadGroup {
            id: "grp_123-abc".to_string(),
            name: "  Release checks  ".to_string(),
            icon: Some(json!({"kind": "monogram", "text": "RC", "color": "blue"})),
        };
        let normalized = match validate_thread_group(&valid) {
            Ok(g) => g,
            Err(err) => panic!("expected valid group: {err}"),
        };
        assert_eq!(normalized.id, "grp_123-abc");
        assert_eq!(normalized.name, "Release checks");

        // A leading byte-order mark is trimmed like JavaScript's `trim()` does.
        let with_bom = ThreadGroup {
            id: "grp".to_string(),
            name: "\u{FEFF}Release".to_string(),
            icon: None,
        };
        match validate_thread_group(&with_bom) {
            Ok(g) => assert_eq!(g.name, "Release"),
            Err(err) => panic!("expected valid group: {err}"),
        }
        assert_eq!(sanitize_group_name("\u{FEFF}Fix login"), "Fix login");

        let bad_id = ThreadGroup {
            id: "has space".to_string(),
            name: "Ok".to_string(),
            icon: None,
        };
        assert!(validate_thread_group(&bad_id).is_err());

        let bad_name = ThreadGroup {
            id: "ok".to_string(),
            name: "line1\nline2".to_string(),
            icon: None,
        };
        assert!(validate_thread_group(&bad_name).is_err());

        let bad_monogram = ThreadGroup {
            id: "ok".to_string(),
            name: "Ok".to_string(),
            icon: Some(json!({"kind": "monogram", "text": "ABC", "color": "blue"})),
        };
        assert!(validate_thread_group(&bad_monogram).is_err());
    }

    #[test]
    fn sanitizes_group_names_and_excludes_ineligible_threads() {
        assert_eq!(
            sanitize_group_name("  Release\n\tchecks  "),
            "Release checks"
        );
        assert_eq!(sanitize_group_name("   \n\t "), DEFAULT_THREAD_GROUP_NAME);
        let long = "a".repeat(120);
        assert_eq!(sanitize_group_name(&long).len(), THREAD_GROUP_NAME_MAX_LEN);

        let listed = sample_thread("Feature work");
        assert!(can_share_group(&listed));
        assert!(new_group_for(&listed).is_some());

        let mut side = sample_thread("Side");
        side.side_chat = true;
        assert!(!can_share_group(&side));
        assert!(new_group_for(&side).is_none());

        let mut sub = sample_thread("Sub");
        sub.subagent = Some(Box::new(ThreadSubagentMeta {
            parent_thread_id: "p1".to_string(),
            task_id: "t1".to_string(),
            parent_turn_id: None,
            prompt: "work".to_string(),
            role: None,
            result_summary: None,
        }));
        assert!(!can_share_group(&sub));

        let mut bot = sample_thread("Bot");
        bot.bot_id = Some("bot-1".to_string());
        assert!(!can_share_group(&bot));
    }
}
