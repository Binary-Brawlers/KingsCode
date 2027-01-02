import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";
import {
  readLocalStorageValue,
  writeLocalStorageValue,
  subscribeLocalStorageKey,
} from "../hooks/useLocalStorage";

export const profileNames = [
  "balanced",
  "performance",
  "lightweight",
  "battery-saver",
  "custom",
] as const;
export type WorkspaceProfile = (typeof profileNames)[number];
const key = "kingscode:workspace-performance:v1";
const preferencesSchema = Schema.Struct({
  profile: Schema.Literals(profileNames),
  maxIdleAgents: Schema.Number,
  maxPreviews: Schema.Number,
  maxTimelines: Schema.Number,
  reducedMotion: Schema.Boolean,
  // Absent in preferences saved before this option existed, where it counts as on.
  saveOnBattery: Schema.optionalKey(Schema.Boolean),
});
export type PerformancePreferences = typeof preferencesSchema.Type;
export const defaultPreferences: PerformancePreferences = {
  profile: "balanced",
  maxIdleAgents: 4,
  maxPreviews: 3,
  maxTimelines: 4,
  reducedMotion: false,
};

function limit(value: number, max: number) {
  return Number.isFinite(value) ? Math.max(1, Math.min(max, Math.round(value))) : 1;
}

export function resolvePerformancePolicy(
  settings: PerformancePreferences,
  pressure: boolean,
  onBattery = false,
) {
  const { profile } = settings;
  const custom = profile === "custom";
  const saver = profile === "battery-saver";
  const lean = saver || profile === "lightweight" || pressure;
  const fast = profile === "performance";
  // Caches keep their size on battery: rebuilding them costs more power than holding them.
  const savingPower = onBattery && !fast && settings.saveOnBattery !== false;
  return {
    memoryConstrained: lean,
    pressure,
    savingPower,
    maxIdleAgents: lean ? 1 : custom ? limit(settings.maxIdleAgents, 8) : fast ? 6 : 4,
    idleMinutes: lean ? 3 : fast ? 20 : 15,
    maxPreviews: lean ? 1 : custom ? limit(settings.maxPreviews, 5) : 3,
    previewMinutes: lean ? 1 : 5,
    maxTimelines: lean
      ? Math.min(custom ? limit(settings.maxTimelines, 8) : 2, 2)
      : custom
        ? limit(settings.maxTimelines, 8)
        : fast
          ? 6
          : 4,
    maxHiddenTerminalThreads: lean ? 0 : 2,
    highlightCacheBytes: (lean ? 4 : 16) * 1024 * 1024,
    reduceMotion: lean || savingPower || (custom && settings.reducedMotion),
    refreshMultiplier: saver || savingPower ? 4 : lean ? 2 : 1,
  };
}

// Leave a recovery band so dropping caches does not immediately refill them.
export function memoryPressure(previous: boolean, availableBytes: number, totalBytes: number) {
  if (!(totalBytes > 0 && availableBytes >= 0 && availableBytes <= totalBytes)) return previous;
  return availableBytes / totalBytes < (previous ? 0.18 : 0.1);
}

const read = () => readLocalStorageValue(key, defaultPreferences, preferencesSchema);
let preferences = read();
let onBattery = false;
let policy = resolvePerformancePolicy(preferences, false);
const changes = new Set<() => void>();
const releases = new Set<() => void>();

export const getPerformancePolicy = () => policy;
export const getPerformancePreferences = () => preferences;
export function subscribePerformancePolicy(listener: () => void) {
  changes.add(listener);
  return () => {
    changes.delete(listener);
  };
}
export function subscribeMemoryRelease(listener: () => void) {
  releases.add(listener);
  return () => {
    releases.delete(listener);
  };
}
export function releaseWorkspaceMemory() {
  for (const listener of releases) listener();
}
function publish(next: PerformancePreferences, pressure: boolean) {
  const enteringPressure = pressure && !policy.pressure;
  preferences = next;
  policy = resolvePerformancePolicy(next, pressure, onBattery);
  for (const listener of changes) listener();
  if (enteringPressure) releaseWorkspaceMemory();
}
export function updateMemoryPressure(availableBytes: number, totalBytes: number) {
  const next = memoryPressure(policy.pressure, availableBytes, totalBytes);
  if (next !== policy.pressure) publish(preferences, next);
}
export function updatePowerSource(next: boolean) {
  if (next === onBattery) return;
  onBattery = next;
  publish(preferences, policy.pressure);
}
export function savePerformancePreferences(next: PerformancePreferences) {
  writeLocalStorageValue(key, next, defaultPreferences, preferencesSchema);
}
export function watchPerformancePreferences() {
  const refresh = () => publish(read(), policy.pressure);
  refresh();
  return subscribeLocalStorageKey(key, refresh);
}
export function usePreferStillGraphics() {
  return useSyncExternalStore(
    subscribePerformancePolicy,
    () => policy.reduceMotion,
    () => false,
  );
}
