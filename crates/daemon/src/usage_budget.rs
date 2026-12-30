//! Tells the user when this month's estimated AI cost nears or passes the budget they set on the
//! Usage page (`usageMonthlyBudgetUsd` in the UI's server settings). The cost is the one the
//! Usage page shows for this computer, with the user's own prices and model mappings.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use kingscode_core::NewNotification;
use kingscode_protocol::{
    NotificationLevel, NotificationSourceKind, UsageModelFilter, UsageSummaryParams,
};
use kingscode_usage::UsageDirectories;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tracing::warn;

use crate::DaemonState;
use crate::background::UiSettingsView;

const BUDGET_KEY: &str = "usageMonthlyBudgetUsd";
const SENT_ALERT_KEY: &str = "usage_budget_alert";
const FIRST_CHECK_DELAY: Duration = Duration::from_secs(60);
const CHECK_INTERVAL: Duration = Duration::from_secs(15 * 60);
/// The UI's default for `usageHistoryRetentionDays`.
const DEFAULT_RETENTION_DAYS: u32 = 92;

/// The last alert sent, so each share of a budget is announced once a month.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SentAlert {
    month: String,
    budget_usd: f64,
    percent: u8,
}

fn budget_of(setting: Option<&Value>) -> Option<f64> {
    setting
        .and_then(Value::as_f64)
        .filter(|budget| budget.is_finite() && *budget > 0.0)
}

/// Whether a settings save set, changed or removed the budget.
pub(crate) fn is_budget_changed(previous: Option<&Value>, saved: &Value) -> bool {
    let previous = previous.and_then(|settings| settings.get(BUDGET_KEY));
    budget_of(previous) != budget_of(saved.get(BUDGET_KEY))
}

/// The share of the budget to announce now, or `None` when there is nothing new to say. A new
/// month or a different budget starts over.
fn alert_due(spent_usd: f64, budget_usd: f64, month: &str, sent: Option<&SentAlert>) -> Option<u8> {
    let percent = if spent_usd >= budget_usd {
        100
    } else if spent_usd >= budget_usd * 0.8 {
        80
    } else {
        return None;
    };
    let is_sent = sent.is_some_and(|sent| {
        sent.month == month && sent.budget_usd == budget_usd && sent.percent >= percent
    });
    if is_sent { None } else { Some(percent) }
}

fn parsed_map<T: DeserializeOwned>(view: &UiSettingsView, key: &str) -> BTreeMap<String, T> {
    let Some(value) = view.value(key) else {
        return BTreeMap::new();
    };
    match serde_json::from_value(value.clone()) {
        Ok(map) => map,
        Err(err) => {
            warn!(key, error = %err, "could not read a usage setting; ignoring it");
            BTreeMap::new()
        }
    }
}

/// The models the Usage page leaves out. Like there, a filter with a blank entry is ignored.
fn model_filter(view: &UiSettingsView) -> Option<UsageModelFilter> {
    let filter = view
        .value("usageModelFilter")
        .and_then(|value| serde_json::from_value::<UsageModelFilter>(value.clone()).ok());
    filter.filter(|filter| {
        !filter
            .include
            .iter()
            .chain(&filter.exclude)
            .flatten()
            .any(|selector| {
                selector.model.trim().is_empty()
                    || selector
                        .provider
                        .as_ref()
                        .is_some_and(|provider| provider.trim().is_empty())
            })
    })
}

/// Must match what the Usage page asks for, because a summary also drops older history.
fn retention_days(view: &UiSettingsView) -> Option<u32> {
    let value = view.value("usageHistoryRetentionDays");
    if value.and_then(Value::as_str) == Some("unlimited") {
        return None;
    }
    match value
        .and_then(Value::as_u64)
        .and_then(|days| u32::try_from(days).ok())
    {
        Some(days) => Some(days),
        None => Some(DEFAULT_RETENTION_DAYS),
    }
}

/// This month's estimated cost so far, across every provider on this computer.
async fn spent_this_month(
    state: &Arc<DaemonState>,
    view: &UiSettingsView,
    now: &jiff::Zoned,
) -> Option<f64> {
    let params = UsageSummaryParams {
        since_day: now.strftime("%Y-%m-01").to_string(),
        until_day: now.strftime("%Y-%m-%d").to_string(),
        time_zone: match now.time_zone().iana_name() {
            Some(name) => name.to_string(),
            None => "UTC".to_string(),
        },
        resolution: None,
        since_time: None,
        until_time: None,
        model_filter: model_filter(view),
        price_overrides: parsed_map(view, "usagePriceOverrides"),
        model_aliases: parsed_map(view, "usageModelAliases"),
        retention_days: retention_days(view),
    };
    let directories = UsageDirectories::from_env(&state.env_resolver.current_env())
        .with_daemon_usage(&state.data_dir);
    match state.usage.summary(params, directories).await {
        Ok(summary) => Some(summary.buckets.iter().map(|bucket| bucket.cost_usd).sum()),
        Err(err) => {
            warn!(error = %err, "could not read this month's usage for the budget");
            None
        }
    }
}

async fn check(state: &Arc<DaemonState>) {
    let view = UiSettingsView::load(&state.store).await;
    let Some(budget_usd) = budget_of(view.value(BUDGET_KEY)) else {
        return;
    };
    let now = jiff::Zoned::now();
    let Some(spent_usd) = spent_this_month(state, &view, &now).await else {
        return;
    };
    let month = now.strftime("%Y-%m").to_string();
    let recorded = match state.store.get_setting_value(SENT_ALERT_KEY).await {
        Ok(recorded) => recorded,
        Err(err) => {
            warn!(error = %err, "could not read the last budget alert");
            return;
        }
    };
    let sent = recorded
        .as_ref()
        .and_then(|sent| serde_json::from_value::<SentAlert>(sent.clone()).ok());
    let Some(percent) = alert_due(spent_usd, budget_usd, &month, sent.as_ref()) else {
        return;
    };
    // Saved first: an alert that cannot be recorded would come back at every check.
    let alert = serde_json::json!(SentAlert {
        month,
        budget_usd,
        percent,
    });
    if let Err(err) = state
        .store
        .set_setting_value(SENT_ALERT_KEY, Some(&alert))
        .await
    {
        warn!(error = %err, "could not record a budget alert");
        return;
    }
    let title = if percent >= 100 {
        "Monthly budget reached".to_string()
    } else {
        format!("Past {percent}% of monthly budget")
    };
    let body = format!(
        "About ${spent_usd:.2} of ${budget_usd:.2} so far this month. This is an estimate at API prices, so a subscription can cost less."
    );
    if let Err(err) = crate::notifications::notify(
        state,
        NewNotification {
            source_kind: NotificationSourceKind::System,
            source_id: Some("usage-budget".to_string()),
            level: NotificationLevel::Attention,
            title,
            body: Some(body),
            actions: Vec::new(),
            sound: None,
        },
    )
    .await
    {
        warn!(error = %err, "could not notify about the monthly budget");
        // Put the old record back, so the next check tries again.
        if let Err(err) = state
            .store
            .set_setting_value(SENT_ALERT_KEY, recorded.as_ref())
            .await
        {
            warn!(error = %err, "could not undo the record of a budget alert");
        }
    }
}

/// Checks the budget now and then, and right after it changes. One task does both, so an alert is
/// never sent twice.
pub(crate) fn spawn_budget_loop(state: Arc<DaemonState>) {
    tokio::spawn(async move {
        let mut delay = FIRST_CHECK_DELAY;
        loop {
            tokio::select! {
                () = tokio::time::sleep(delay) => {}
                () = state.usage_budget_changed.notified() => {}
            }
            if state.shutting_down.load(Ordering::SeqCst) {
                return;
            }
            check(&state).await;
            delay = CHECK_INTERVAL;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_share_is_announced_once_per_month_and_budget() {
        let sent = |percent| SentAlert {
            month: "2026-12".to_string(),
            budget_usd: 100.0,
            percent,
        };
        assert_eq!(alert_due(79.9, 100.0, "2026-12", None), None);
        assert_eq!(alert_due(80.0, 100.0, "2026-12", None), Some(80));
        assert_eq!(alert_due(95.0, 100.0, "2026-12", Some(&sent(80))), None);
        assert_eq!(
            alert_due(100.0, 100.0, "2026-12", Some(&sent(80))),
            Some(100)
        );
        assert_eq!(alert_due(180.0, 100.0, "2026-12", Some(&sent(100))), None);
        assert_eq!(
            alert_due(85.0, 100.0, "2027-01", Some(&sent(100))),
            Some(80)
        );
        assert_eq!(
            alert_due(180.0, 200.0, "2026-12", Some(&sent(100))),
            Some(80)
        );
    }
}
