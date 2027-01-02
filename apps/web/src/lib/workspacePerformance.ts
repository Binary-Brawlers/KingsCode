import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../bridge/tauriNative";
import type { AppRouter } from "../router";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { subscribeDocumentActivity } from "./documentActivity";
import {
  getPerformancePolicy,
  releaseWorkspaceMemory,
  subscribePerformancePolicy,
  updateMemoryPressure,
  updatePowerSource,
  watchPerformancePreferences,
} from "./performancePolicy";

export interface WorkspaceProcess {
  pid: number;
  name: string;
  role: string;
  memoryBytes: number;
  cpuPercent: number | null;
}
interface Memory {
  totalBytes: number;
  availableBytes: number;
  /** Null where the desktop bridge cannot tell, as on Windows. */
  onBattery?: boolean | null;
}
export interface ResourceSample extends Memory {
  processes: WorkspaceProcess[];
}

export async function sampleWorkspace() {
  const sample = await invoke<ResourceSample>("workspace_resources");
  updateMemoryPressure(sample.availableBytes, sample.totalBytes);
  return sample;
}

export async function releaseIdleResources() {
  releaseWorkspaceMemory();
  return isTauriRuntime() ? invoke<number>("release_idle_resources") : 0;
}

interface BatteryManager extends EventTarget {
  readonly charging: boolean;
}

/** WebView2 reports power changes as they happen. WebKit has no battery API. */
function watchBattery() {
  const { getBattery } = navigator as Navigator & { getBattery?: () => Promise<BatteryManager> };
  if (!getBattery) return;
  void getBattery.call(navigator).then(
    (battery) => {
      const update = () => updatePowerSource(!battery.charging);
      battery.addEventListener("chargingchange", update);
      update();
    },
    () => {},
  );
}

function startPressureMonitor() {
  // The process table is only queried while the task manager is open.
  let busy = false;
  let lastSample = -Infinity;
  const sample = async () => {
    if (busy || document.hidden || performance.now() - lastSample < 15_000) return;
    busy = true;
    lastSample = performance.now();
    try {
      const memory = await invoke<Memory>("workspace_memory");
      updateMemoryPressure(memory.availableBytes, memory.totalBytes);
      if (typeof memory.onBattery === "boolean") updatePowerSource(memory.onBattery);
    } catch {
      // Older desktop bridges have no memory sampler.
    } finally {
      busy = false;
    }
  };
  const apply = () => {
    const { maxIdleAgents, idleMinutes, maxPreviews, previewMinutes } = getPerformancePolicy();
    void invoke("set_resource_limits", {
      maxIdleAgents,
      idleMinutes,
      maxPreviews,
      previewMinutes,
    }).catch(() => {});
  };
  watchBattery();
  apply();
  subscribePerformancePolicy(apply);
  subscribeDocumentActivity(() => void sample());
  window.setTimeout(() => void sample(), 5000);
  window.setInterval(() => void sample(), 60_000);
}

type Measurement = {
  startup: number | null;
  switchMs: number | null;
  inputMs: number | null;
  longTasks: number | null;
  worstTask: number | null;
  fps: number | null;
  lateFrames: number;
  recording: boolean;
};
const metrics: Measurement = {
  startup: null,
  switchMs: null,
  inputMs: null,
  longTasks: null,
  worstTask: null,
  fps: null,
  lateFrames: 0,
  recording: false,
};
export const readWorkspaceMetrics = () => ({ ...metrics });

/** A short opt-in recording continues after closing settings. Never keep an idle frame loop. */
export function recordWorkspaceFrames() {
  if (metrics.recording) return;
  metrics.recording = true;
  metrics.fps = null;
  metrics.lateFrames = 0;
  metrics.inputMs = null;
  metrics.worstTask = null;
  const started = performance.now();
  let frames = 0;
  let first: number | undefined;
  let last: number | undefined;
  let id = 0;
  let observer: PerformanceObserver | undefined;
  if (
    typeof PerformanceObserver !== "undefined" &&
    PerformanceObserver.supportedEntryTypes?.includes("longtask")
  ) {
    metrics.longTasks = 0;
    observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        metrics.longTasks = (metrics.longTasks ?? 0) + 1;
        metrics.worstTask = Math.max(metrics.worstTask ?? 0, Math.round(entry.duration));
      }
    });
    observer.observe({ entryTypes: ["longtask"] });
  }
  let pendingEvent: number | null = null;
  const onInput = (event: Event) => {
    pendingEvent ??=
      event.timeStamp > 0 && event.timeStamp <= performance.now()
        ? event.timeStamp
        : performance.now();
  };
  const stop = () => {
    cancelAnimationFrame(id);
    clearTimeout(timer);
    metrics.recording = false;
    observer?.disconnect();
    window.removeEventListener("pointerdown", onInput, true);
    window.removeEventListener("keydown", onInput, true);
    document.removeEventListener("visibilitychange", stop);
  };
  function frame(time: number) {
    if (pendingEvent !== null) {
      metrics.inputMs = Math.max(
        metrics.inputMs ?? 0,
        Math.round(performance.now() - pendingEvent),
      );
      pendingEvent = null;
    }
    first ??= time;
    if (last !== undefined && time > first) {
      frames++;
      if (time - last > 22) metrics.lateFrames++;
      metrics.fps = Math.round((frames * 1000) / (time - first));
    }
    last = time;
    if (time - started >= 20_000) stop();
    else id = requestAnimationFrame(frame);
  }
  window.addEventListener("pointerdown", onInput, { capture: true, passive: true });
  window.addEventListener("keydown", onInput, true);
  document.addEventListener("visibilitychange", stop);
  const timer = window.setTimeout(stop, 20_500);
  id = requestAnimationFrame(frame);
}

export function startWorkspacePerformance(router: AppRouter) {
  watchPerformancePreferences();
  if (isTauriRuntime()) startPressureMonitor();
  let started: number | undefined;
  router.subscribe("onBeforeLoad", ({ pathChanged }) => {
    started = pathChanged ? performance.now() : undefined;
  });
  router.subscribe("onRendered", () => {
    const start = started;
    started = undefined;
    const thread = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
    // The first frame after this route commits. No content, URLs, or identifiers are retained.
    requestAnimationFrame(() => {
      const now = performance.now();
      if (metrics.startup === null) metrics.startup = Math.round(now);
      else if (thread?.kind === "server" && start !== undefined)
        metrics.switchMs = Math.round(now - start);
    });
  });
}
