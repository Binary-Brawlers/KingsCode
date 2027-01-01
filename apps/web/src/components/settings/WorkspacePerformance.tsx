import { T, useGT } from "gt-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { isTauriRuntime } from "../../bridge/tauriNative";
import { formatBytes } from "../../lib/formatBytes";
import {
  getPerformancePolicy,
  getPerformancePreferences,
  profileNames,
  savePerformancePreferences,
  subscribePerformancePolicy,
  type WorkspaceProfile,
} from "../../lib/performancePolicy";
import {
  readWorkspaceMetrics,
  recordWorkspaceFrames,
  releaseIdleResources,
  sampleWorkspace,
  type ResourceSample,
} from "../../lib/workspacePerformance";
import {
  subscribeSlowRpcAckRequests,
  getSlowRpcAckRequestsValue,
} from "../../rpc/requestLatencyState";
import { Button } from "../ui/button";
import { Select, SelectTrigger, SelectValue, SelectPopup, SelectItem } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function WorkspacePerformance() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const prefs = useSyncExternalStore(subscribePerformancePolicy, getPerformancePreferences);
  const policy = useSyncExternalStore(subscribePerformancePolicy, getPerformancePolicy);
  const [open, setOpen] = useState(false);
  const names: Record<WorkspaceProfile, string> = {
    performance: gt("Performance"),
    balanced: gt("Balanced"),
    lightweight: gt("Lightweight"),
    "battery-saver": gt("Battery saver"),
    custom: gt("Custom"),
  };
  const descriptions = {
    performance: gt("Keep more conversations and resumable agents ready for quick switches."),
    balanced: gt("Keep recent work ready and trim idle resources when memory runs low."),
    lightweight: gt("Use smaller caches, fewer background refreshes and still graphics."),
    "battery-saver": gt(
      "Use smaller caches and still graphics. Reduce periodic refreshes further.",
    ),
    custom: gt("Choose which resources to keep ready on this device."),
  };
  const limits = [
    ["maxTimelines", gt("Recent timelines"), 8],
    ...(isTauriRuntime()
      ? ([
          ["maxIdleAgents", gt("Idle agents"), 8],
          ["maxPreviews", gt("Preview slots"), 5],
        ] as const)
      : []),
  ] as const;
  return (
    <SettingsSection id="performance" title={gt("Performance")}>
      <SettingsRow
        devicePreference
        {...setting("workspace-profile")}
        description={descriptions[prefs.profile]}
        status={
          policy.pressure ? gt("Memory is low. Smaller limits temporarily apply.") : undefined
        }
        control={
          <Select
            value={prefs.profile}
            onValueChange={(profile) => {
              if (profile) savePerformancePreferences({ ...prefs, profile });
            }}
          >
            <SelectTrigger
              className="w-full sm:w-40"
              size="sm"
              aria-label={gt("Performance profile")}
            >
              <SelectValue>{names[prefs.profile]}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {profileNames.map((name) => (
                <SelectItem key={name} value={name}>
                  {names[name]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {isTauriRuntime() && prefs.profile !== "performance" && prefs.profile !== "battery-saver" && (
        <SettingsRow
          devicePreference
          {...setting("workspace-battery")}
          description={gt("Refresh less often in the background and keep graphics still.")}
          status={policy.savingPower ? gt("On battery. Saving power now.") : undefined}
          control={
            <Switch
              checked={prefs.saveOnBattery !== false}
              aria-label={gt("Save power on battery")}
              onCheckedChange={(saveOnBattery) =>
                savePerformancePreferences({ ...prefs, saveOnBattery })
              }
            />
          }
        />
      )}
      {prefs.profile === "custom" && (
        <>
          {limits.map(([key, label, max]) => (
            <SettingsRow
              devicePreference
              key={key}
              title={label}
              description={
                key === "maxPreviews"
                  ? gt("Loaded pages are protected from early cleanup.")
                  : undefined
              }
              control={
                <Select
                  value={prefs[key]}
                  onValueChange={(v) => {
                    if (v) savePerformancePreferences({ ...prefs, [key]: v });
                  }}
                >
                  <SelectTrigger size="sm" aria-label={label}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {Array.from({ length: max }, (_, i) => (
                      <SelectItem key={i} value={i + 1}>
                        {i + 1}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              }
            />
          ))}
          <SettingsRow
            devicePreference
            title={gt("Reduce motion")}
            control={
              <Switch
                checked={prefs.reducedMotion}
                aria-label={gt("Reduce motion")}
                onCheckedChange={(reducedMotion) =>
                  savePerformancePreferences({ ...prefs, reducedMotion })
                }
              />
            }
          />
        </>
      )}
      <SettingsRow
        {...setting("workspace-task-manager")}
        description={gt(
          "Inspect this device and record a 20-second sample while you work. Results stay on this device.",
        )}
        control={
          <Button variant="outline" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? gt("Hide task manager") : gt("Open task manager")}
          </Button>
        }
      >
        {open && <WorkspaceTaskManager />}
      </SettingsRow>
    </SettingsSection>
  );
}

function ms(value: number | null) {
  return value === null ? "—" : `${value} ms`;
}

export function WorkspaceTaskManager() {
  const gt = useGT();
  const native = isTauriRuntime();
  const [metrics, setMetrics] = useState(readWorkspaceMetrics);
  const [sample, setSample] = useState<ResourceSample | null>(null);
  const [history, setHistory] = useState<number[]>([]);
  const [error, setError] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [slow, setSlow] = useState(getSlowRpcAckRequestsValue);
  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- watch diagnostics only while this panel is mounted and visible
  useEffect(() => {
    let active = true;
    let inFlight = false;
    const read = async () => {
      if (document.hidden) return;
      setMetrics(readWorkspaceMetrics());
      if (!native || inFlight) return;
      inFlight = true;
      try {
        const result = await sampleWorkspace();
        if (!active) return;
        setError(false);
        setSample(result);
        const total = result.processes.reduce((n, p) => n + p.memoryBytes, 0);
        setHistory((previous) => [...previous.slice(-59), total]);
      } catch {
        if (active) {
          setError(true);
          setSample(null);
        }
      } finally {
        inFlight = false;
      }
    };
    void read();
    const timer = setInterval(() => void read(), 2000);
    const stop = subscribeSlowRpcAckRequests(setSlow);
    document.addEventListener("visibilitychange", read);
    return () => {
      active = false;
      clearInterval(timer);
      stop();
      document.removeEventListener("visibilitychange", read);
    };
  }, [native]);
  const reclaim = async () => {
    setPending(true);
    try {
      const count = await releaseIdleResources();
      setMessage(
        native
          ? gt("Cleared idle caches and released {count} idle resources.", { count })
          : gt("Cleared idle caches."),
      );
    } catch {
      setMessage(gt("Cleared idle caches. Desktop cleanup was unavailable."));
    } finally {
      setPending(false);
    }
  };
  const roles: Record<string, string> = {
    app: gt("App"),
    agent: gt("Agent"),
    terminal: gt("Terminal"),
    webview: gt("Web view"),
    other: gt("Other"),
  };
  const cards = [
    [gt("Startup"), ms(metrics.startup)],
    [gt("Last thread switch"), ms(metrics.switchMs)],
    [gt("Frame rate"), metrics.fps === null ? "—" : `${metrics.fps} FPS`],
    [gt("Frames over 22 ms"), metrics.fps === null ? "—" : metrics.lateFrames],
    [gt("Peak input delay"), ms(metrics.inputMs)],
    [gt("Long tasks"), metrics.longTasks ?? "—"],
    [gt("Longest task"), ms(metrics.worstTask)],
    [gt("Slow requests"), slow.length],
  ];
  const peak = Math.max(1, ...history);
  return (
    <section className="my-3 space-y-3 text-xs" aria-label={gt("Task manager")}>
      <dl className="grid grid-cols-2 gap-2 @min-[34rem]/settings-row:grid-cols-4">
        {cards.map(([label, value]) => (
          <div className="rounded-lg bg-muted/50 p-2.5" key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="mt-1 font-mono text-sm font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-muted-foreground">
        <T>
          Startup and navigation count time to the route’s first frame. Input delay measures key
          presses and clicks to the next frame. Dashes indicate unavailable measurements.
        </T>
      </p>
      {slow.map((item) => (
        <p key={item.requestId} className="truncate">
          {item.tag} · {ms(Math.max(0, Date.now() - item.startedAtMs))}
        </p>
      ))}
      {!native && (
        <p className="text-muted-foreground">
          <T>Open the desktop app to see process CPU and memory.</T>
        </p>
      )}
      {error && (
        <p role="status">
          <T>Desktop resources are unavailable. Retrying automatically.</T>
        </p>
      )}
      {sample && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong>
              {gt("Process memory · {size}", { size: formatBytes(history.at(-1) ?? 0) })}
            </strong>
            <span className="text-muted-foreground">
              {gt("{size} available on device", { size: formatBytes(sample.availableBytes) })}
            </span>
          </div>
          <div className="flex h-8 items-end gap-0.5" aria-label={gt("Recent process memory")}>
            {history.map((bytes, i) => (
              <div
                key={i}
                className="h-full flex-1 max-w-3 rounded-sm bg-primary/60"
                style={{ height: Math.max(1, (bytes / peak) * 100) + "%" }}
                title={formatBytes(bytes)}
              />
            ))}
          </div>
          <div className="max-h-60 overflow-auto rounded-lg border border-border">
            <table className="w-full text-left tabular-nums [&_td]:p-2 [&_th]:p-2">
              <thead className="sticky top-0 bg-muted">
                <tr>
                  <th>
                    <T>Process</T>
                  </th>
                  <th>PID</th>
                  <th className="text-right">CPU</th>
                  <th className="text-right">
                    <T>Memory</T>
                  </th>
                </tr>
              </thead>
              <tbody>
                {sample.processes
                  .toSorted((a, b) => b.memoryBytes - a.memoryBytes)
                  .map((row) => (
                    <tr key={row.pid} className="border-t border-border">
                      <td className="max-w-44 truncate">
                        {roles[row.role] ?? row.role} · {row.name}
                      </td>
                      <td>{row.pid}</td>
                      <td className="text-right">
                        {row.cpuPercent === null ? "—" : row.cpuPercent.toFixed(1) + "%"}
                      </td>
                      <td className="text-right">{formatBytes(row.memoryBytes)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
          <p className="text-muted-foreground">
            <T>
              CPU is per core. Shared memory can appear in several processes. Some system-managed
              web views may be missing.
            </T>
          </p>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={metrics.recording}
          onClick={() => {
            recordWorkspaceFrames();
            setMetrics(readWorkspaceMetrics());
          }}
        >
          {metrics.recording ? gt("Recording…") : gt("Record 20 seconds")}
        </Button>
        <Button variant="outline" size="sm" disabled={pending} onClick={reclaim}>
          {gt("Release idle resources")}
        </Button>
      </div>
      <p role="status" className="text-muted-foreground">
        {message ||
          gt(
            "Recording continues when you close settings. Cleanup keeps active work and unsaved drafts.",
          )}
      </p>
    </section>
  );
}
