use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use kingscode_daemon::background::read_on_battery;
use serde::Serialize;
use sysinfo::{MemoryRefreshKind, Pid, ProcessRefreshKind, ProcessesToUpdate, System};
use tauri::State;
use tokio::sync::Mutex;

use super::{DesktopDaemonState, preview};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WorkspaceResources {
    available_bytes: u64,
    total_bytes: u64,
    processes: Vec<ProcessSample>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProcessSample {
    pid: u32,
    name: String,
    role: &'static str,
    cpu_percent: Option<f32>,
    memory_bytes: u64,
}

type Leaders = HashMap<(u32, u64), &'static str>;

fn child_role(name: &str, parent: &'static str) -> &'static str {
    if parent != "app" && parent != "other" {
        return parent;
    }
    // Browser engines may share processes between previews and the main view.
    let lower = name.to_ascii_lowercase();
    if lower.starts_with("webkit")
        || lower.starts_with("com.apple.webkit")
        || lower == "msedgewebview2.exe"
    {
        "webview"
    } else {
        "other"
    }
}

#[derive(Default)]
struct Sample {
    system: System,
    last: Option<(Instant, WorkspaceResources)>,
    previous: HashSet<(u32, u64)>,
}

impl Sample {
    fn refresh(mut self, leaders: Leaders) -> Self {
        let system = &mut self.system;
        system.refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
        system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_cpu().with_memory(),
        );
        let mut children: HashMap<Pid, Vec<Pid>> = HashMap::new();
        for (&pid, process) in system.processes() {
            // Linux also reports individual threads, which share the same RSS.
            if process.thread_kind().is_none()
                && let Some(parent) = process.parent()
            {
                children.entry(parent).or_default().push(pid);
            }
        }
        let mut processes = Vec::new();
        let mut seen = HashSet::new();
        let mut stack = vec![(Pid::from_u32(std::process::id()), "app")];
        while let Some((pid, role)) = stack.pop() {
            let Some(process) = system.process(pid) else {
                continue;
            };
            let key = (pid.as_u32(), process.start_time());
            if !seen.insert(key) {
                continue;
            }
            let cpu = process.cpu_usage();
            processes.push(ProcessSample {
                pid: key.0,
                name: process.name().to_string_lossy().into_owned(),
                role,
                cpu_percent: (self.previous.contains(&key) && cpu.is_finite()).then_some(cpu),
                memory_bytes: process.memory(),
            });
            for &child in children.get(&pid).into_iter().flatten() {
                let Some(info) = system.process(child) else {
                    continue;
                };
                // Windows retains the creator PID even after it has been reused.
                if info.start_time() < key.1 {
                    continue;
                }
                let next = match leaders.get(&(child.as_u32(), info.start_time())) {
                    Some(&tracked) => tracked,
                    None => child_role(&info.name().to_string_lossy(), role),
                };
                stack.push((child, next));
            }
        }
        processes.sort_unstable_by_key(|p| (p.role, p.pid));
        self.previous = seen;
        self.last = Some((
            Instant::now(),
            WorkspaceResources {
                available_bytes: system.available_memory(),
                total_bytes: system.total_memory(),
                processes,
            },
        ));
        self
    }
}

#[derive(Default)]
pub(super) struct ResourceSampler(Arc<Mutex<Sample>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WorkspaceConditions {
    available_bytes: u64,
    total_bytes: u64,
    /// None on Windows, where WebView2 reports the power source itself.
    on_battery: Option<bool>,
}

/// Keep automatic pressure checks independent of the process table and database.
#[tauri::command]
pub(super) async fn workspace_memory() -> Result<WorkspaceConditions, String> {
    let on_battery = if cfg!(windows) {
        None
    } else {
        Some(read_on_battery().await)
    };
    match tauri::async_runtime::spawn_blocking(move || {
        let mut system = System::new();
        system.refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
        WorkspaceConditions {
            available_bytes: system.available_memory(),
            total_bytes: system.total_memory(),
            on_battery,
        }
    })
    .await
    {
        Ok(conditions) => Ok(conditions),
        Err(_) => Err("Memory sample unavailable".into()),
    }
}

#[tauri::command]
pub(super) async fn workspace_resources(
    state: State<'_, DesktopDaemonState>,
    sampler: State<'_, ResourceSampler>,
) -> Result<WorkspaceResources, String> {
    let mut sample = sampler.0.lock().await;
    if let Some((at, result)) = &sample.last
        && at.elapsed() < Duration::from_millis(500)
    {
        return Ok(result.clone());
    }
    let mut leaders = Leaders::new();
    let daemon = state.daemon.borrow().clone();
    if let Some(daemon) = daemon
        && let Ok(rows) = daemon.state().store.list_processes().await
    {
        for row in rows {
            let role = match row.kind.as_str() {
                "agent" => "agent",
                "pty" => "terminal",
                _ => continue,
            };
            if let (Ok(pid), Ok(start)) = (
                u32::try_from(row.leader_pid),
                u64::try_from(row.leader_start_time),
            ) {
                leaders.insert((pid, start), role);
            }
        }
    }
    let old = std::mem::take(&mut *sample);
    *sample = match tauri::async_runtime::spawn_blocking(move || old.refresh(leaders)).await {
        Ok(updated) => updated,
        Err(_) => return Err("Resource sampling failed".into()),
    };
    let Some((at, result)) = &sample.last else {
        return Err("Resource sample unavailable".into());
    };
    // Drop sysinfo's process handles and CPU baseline when polling stops.
    let sampled_at = *at;
    let cache = Arc::clone(&sampler.0);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(15)).await;
        let mut current = cache.lock().await;
        if current
            .last
            .as_ref()
            .is_some_and(|(time, _)| *time == sampled_at)
        {
            *current = Sample::default();
        }
    });
    Ok(result.clone())
}

#[tauri::command]
pub(super) async fn release_idle_resources(
    app: tauri::AppHandle,
    state: State<'_, DesktopDaemonState>,
    previews: State<'_, preview::PreviewManager>,
) -> Result<usize, String> {
    let daemon = match state.daemon().await {
        Ok(handle) => handle,
        Err(err) => return Err(err),
    };
    let count = preview::release_idle_resources(&app, &previews);
    Ok(count + daemon.state().agent_manager.release_idle_resources().await)
}

#[tauri::command]
pub(super) async fn set_resource_limits(
    state: State<'_, DesktopDaemonState>,
    previews: State<'_, preview::PreviewManager>,
    max_idle_agents: usize,
    idle_minutes: u32,
    max_previews: usize,
    preview_minutes: u32,
) -> Result<(), String> {
    let daemon = match state.daemon().await {
        Ok(handle) => handle,
        Err(err) => return Err(err),
    };
    daemon.state().agent_manager.set_idle_limits(
        max_idle_agents.clamp(1, 8),
        Duration::from_secs(u64::from(idle_minutes.clamp(1, 30)) * 60),
    );
    preview::set_idle_limits(
        &previews,
        max_previews.clamp(1, 5),
        Duration::from_secs(u64::from(preview_minutes.clamp(1, 15)) * 60),
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_helpers_inherit_tracked_ownership() {
        assert_eq!(child_role("msedgewebview2.exe", "app"), "webview");
        assert_eq!(child_role("WebKitWebProces", "other"), "webview");
        assert_eq!(child_role("node", "agent"), "agent");
        assert_eq!(child_role("WebKitWebProces", "terminal"), "terminal");
        assert_eq!(child_role("node", "app"), "other");
    }
}
