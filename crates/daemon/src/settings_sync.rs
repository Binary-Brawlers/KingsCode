//! Keeps settings correct when several apps are connected: a save changes only what its app
//! edited, saves run one at a time, and the other apps are told to read the settings again.

use kingscode_protocol::AppSettings;
use serde_json::{Map, Value};
use tokio::sync::{MutexGuard, broadcast};

/// Topic that tells connected apps to read the settings again. It never carries values, since
/// settings can hold secrets.
pub(crate) const SETTINGS_TOPIC: &str = "system.settings";

const AGENTS_KEY: &str = "acpAgents";

pub(crate) struct SettingsSync {
    saving: tokio::sync::Mutex<()>,
    changes: broadcast::Sender<()>,
}

impl Default for SettingsSync {
    fn default() -> Self {
        Self {
            saving: tokio::sync::Mutex::new(()),
            changes: broadcast::channel(16).0,
        }
    }
}

impl SettingsSync {
    /// Held from reading the stored settings until the new ones are written and applied.
    pub(crate) async fn lock(&self) -> MutexGuard<'_, ()> {
        self.saving.lock().await
    }

    pub(crate) fn announce_change(&self) {
        // Fails only when no app is listening.
        let _ = self.changes.send(());
    }

    pub(crate) fn subscribe(&self) -> broadcast::Receiver<()> {
        self.changes.subscribe()
    }
}

/// Applies the difference between `base` (what the app believed was saved) and `desired` to the
/// settings saved now.
pub(crate) fn merge_ui_settings(base: &Value, desired: &Value, current: Option<&Value>) -> Value {
    match current {
        None | Some(Value::Null) => desired.clone(),
        Some(current) => match merge(Some(base), Some(desired), Some(current)) {
            Some(merged) => merged,
            None => desired.clone(),
        },
    }
}

/// [`merge_ui_settings`] for the daemon's own settings, whose agents are matched by id.
pub(crate) fn merge_app_settings(
    base: &AppSettings,
    desired: &AppSettings,
    current: &AppSettings,
) -> Result<AppSettings, serde_json::Error> {
    let base = match serde_json::to_value(base) {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let desired = match serde_json::to_value(desired) {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let current = match serde_json::to_value(current) {
        Ok(value) => value,
        Err(err) => return Err(err),
    };
    let mut merged = merge_ui_settings(&base, &desired, Some(&current));
    if let Value::Object(fields) = &mut merged {
        fields.insert(
            AGENTS_KEY.to_string(),
            Value::Array(merge_agents(
                agents(&base),
                agents(&desired),
                agents(&current),
            )),
        );
    }
    serde_json::from_value(merged)
}

/// Three-way merge where `None` means the value is absent.
fn merge(base: Option<&Value>, desired: Option<&Value>, current: Option<&Value>) -> Option<Value> {
    if base == desired {
        return current.cloned();
    }
    let (Some(Value::Object(desired_fields)), Some(Value::Object(current_fields))) =
        (desired, current)
    else {
        return desired.cloned();
    };
    if is_model_choice(desired_fields) {
        return desired.cloned();
    }
    let base_fields = base.and_then(Value::as_object);
    let added = desired_fields
        .keys()
        .filter(|key| !current_fields.contains_key(*key));
    let mut merged = Map::new();
    for key in current_fields.keys().chain(added) {
        let value = merge(
            base_fields.and_then(|fields| fields.get(key)),
            desired_fields.get(key),
            current_fields.get(key),
        );
        if let Some(value) = value {
            merged.insert(key.clone(), value);
        }
    }
    Some(Value::Object(merged))
}

/// A provider and its model only make sense together, so mixing two apps' choices could name a
/// model the provider doesn't have.
fn is_model_choice(fields: &Map<String, Value>) -> bool {
    fields.contains_key("instanceId") && fields.contains_key("model")
}

fn merge_agents(base: &[Value], desired: &[Value], current: &[Value]) -> Vec<Value> {
    // An empty list means the built-in agents, which `desired` spells out.
    if current.is_empty() {
        return desired.to_vec();
    }
    let mut merged: Vec<Value> = current
        .iter()
        .filter_map(|agent| {
            merge(
                find_agent(base, agent),
                find_agent(desired, agent),
                Some(agent),
            )
        })
        .collect();
    for agent in desired {
        let is_unchanged = find_agent(base, agent) == Some(agent);
        if find_agent(current, agent).is_none() && !is_unchanged {
            merged.push(agent.clone());
        }
    }
    merged
}

fn agents(settings: &Value) -> &[Value] {
    match settings.get(AGENTS_KEY) {
        Some(Value::Array(agents)) => agents,
        _ => &[],
    }
}

fn find_agent<'a>(agents: &'a [Value], wanted: &Value) -> Option<&'a Value> {
    agents
        .iter()
        .find(|agent| agent.get("id") == wanted.get("id"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn merged(base: Value, desired: Value, current: Value) -> Value {
        merge_ui_settings(&base, &desired, Some(&current))
    }

    fn agent(id: &str, command: &str) -> Value {
        json!({ "id": id, "command": command, "enabled": true })
    }

    #[test]
    fn changes_to_different_settings_both_survive() {
        assert_eq!(
            merged(
                json!({ "a": 1, "b": 1, "nested": { "x": 1, "y": 1 } }),
                json!({ "a": 2, "b": 1, "nested": { "x": 2, "y": 1 } }),
                json!({ "a": 1, "b": 3, "nested": { "x": 1, "y": 3 } }),
            ),
            json!({ "a": 2, "b": 3, "nested": { "x": 2, "y": 3 } })
        );
    }

    #[test]
    fn the_last_save_of_the_same_setting_wins() {
        assert_eq!(
            merged(
                json!({ "a": 1, "list": [1] }),
                json!({ "a": 2, "list": [1, 2] }),
                json!({ "a": 3, "list": [1, 3] }),
            ),
            json!({ "a": 2, "list": [1, 2] })
        );
    }

    #[test]
    fn removals_apply_and_unknown_settings_stay() {
        assert_eq!(
            merged(
                json!({ "projects": { "p1": 1, "p2": 1 } }),
                json!({ "projects": { "p2": 1 } }),
                json!({ "projects": { "p1": 1, "p2": 1, "p3": 1 }, "fromNewerApp": true }),
            ),
            json!({ "projects": { "p2": 1, "p3": 1 }, "fromNewerApp": true })
        );
    }

    #[test]
    fn a_setting_removed_elsewhere_returns_only_if_this_app_changed_it() {
        let base = json!({ "kept": { "x": 1, "y": 1 }, "edited": { "x": 1, "y": 1 } });
        let desired = json!({ "kept": { "x": 1, "y": 1 }, "edited": { "x": 2, "y": 1 } });
        assert_eq!(
            merged(base, desired, json!({})),
            json!({ "edited": { "x": 2, "y": 1 } })
        );
    }

    #[test]
    fn entries_both_apps_added_are_combined() {
        assert_eq!(
            merged(
                json!({}),
                json!({ "p1": { "x": 1 } }),
                json!({ "p1": { "y": 2 } }),
            ),
            json!({ "p1": { "x": 1, "y": 2 } })
        );
    }

    #[test]
    fn a_model_is_never_paired_with_another_apps_provider() {
        let chosen = json!({ "m": { "instanceId": "claude", "model": "sonnet" } });
        assert_eq!(
            merged(
                json!({ "m": { "instanceId": "claude", "model": "opus" } }),
                chosen.clone(),
                json!({ "m": { "instanceId": "codex", "model": "gpt" } }),
            ),
            chosen
        );
    }

    #[test]
    fn nothing_saved_yet_takes_the_whole_save() {
        let desired = json!({ "a": 1, "b": 2 });
        let base = json!({ "a": 1, "b": 1 });
        assert_eq!(merge_ui_settings(&base, &desired, None), desired);
        assert_eq!(
            merge_ui_settings(&base, &desired, Some(&Value::Null)),
            desired
        );
    }

    #[test]
    fn agents_merge_by_id() {
        let base = [agent("a", "a"), agent("b", "b"), agent("c", "c")];
        // This app edits a, removes c and adds mine.
        let desired = [agent("a", "a2"), agent("b", "b"), agent("mine", "m")];
        // Another app edited b and added theirs.
        let current = [
            agent("a", "a"),
            agent("b", "b2"),
            agent("c", "c"),
            agent("theirs", "t"),
        ];
        assert_eq!(
            merge_agents(&base, &desired, &current),
            [
                agent("a", "a2"),
                agent("b", "b2"),
                agent("theirs", "t"),
                agent("mine", "m"),
            ]
        );
    }

    #[test]
    fn an_agent_removed_elsewhere_returns_complete_only_if_edited_here() {
        let base = [agent("a", "a"), agent("b", "b"), agent("c", "c")];
        let desired = [agent("a", "a"), agent("b", "b2"), agent("c", "c")];
        assert_eq!(
            merge_agents(&base, &desired, &[agent("c", "c")]),
            [agent("c", "c"), agent("b", "b2")]
        );
    }

    #[test]
    fn the_built_in_agents_are_stored_with_the_first_change() {
        let base = [agent("a", "a"), agent("b", "b")];
        let desired = [agent("a", "a2"), agent("b", "b")];
        assert_eq!(merge_agents(&base, &desired, &[]), desired);
    }

    #[test]
    fn app_settings_keep_another_apps_agent() {
        let base = AppSettings::default();
        let mut desired = base.clone();
        desired.worktrees_dir = Some("/tmp/mine".to_string());
        let mut current = base.clone();
        current.outbound_notifications.turn_failed = false;
        current.acp_agents.truncate(1);
        let merged = merge_app_settings(&base, &desired, &current);
        assert!(
            matches!(&merged, Ok(saved)
                if saved.worktrees_dir == desired.worktrees_dir
                    && saved.outbound_notifications == current.outbound_notifications
                    && saved.acp_agents == current.acp_agents),
            "{merged:?}"
        );
    }
}
