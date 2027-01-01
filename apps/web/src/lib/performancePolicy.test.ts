import { expect, it, vi } from "vite-plus/test";
import {
  defaultPreferences,
  getPerformancePolicy,
  memoryPressure,
  resolvePerformancePolicy,
  subscribeMemoryRelease,
  updateMemoryPressure,
  updatePowerSource,
} from "./performancePolicy";

it("trims caches once per low-memory episode and waits for recovery", () => {
  const release = vi.fn();
  const stop = subscribeMemoryRelease(release);
  try {
    const normal = getPerformancePolicy();
    updateMemoryPressure(9, 100);
    expect(getPerformancePolicy()).toMatchObject({
      maxIdleAgents: 1,
      maxPreviews: 1,
      maxTimelines: 2,
      maxHiddenTerminalThreads: 0,
      highlightCacheBytes: 4 * 1024 * 1024,
    });
    updateMemoryPressure(11, 100);
    updateMemoryPressure(0, 0);
    expect(getPerformancePolicy().pressure).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    updateMemoryPressure(18, 100);
    expect(getPerformancePolicy()).toEqual(normal);
    expect(memoryPressure(false, 10, 100)).toBe(false);
  } finally {
    stop();
    updateMemoryPressure(90, 100);
  }
});

it("keeps custom caps bounded and respects a user's smaller limit under pressure", () => {
  const prefs = {
    ...defaultPreferences,
    profile: "custom" as const,
    maxTimelines: 1,
    maxIdleAgents: 900,
    maxPreviews: -1,
  };
  expect(resolvePerformancePolicy(prefs, false)).toMatchObject({
    maxIdleAgents: 8,
    maxPreviews: 1,
  });
  expect(resolvePerformancePolicy(prefs, true).maxTimelines).toBe(1);
  expect(resolvePerformancePolicy({ ...prefs, profile: "battery-saver" }, false)).toMatchObject({
    reduceMotion: true,
    refreshMultiplier: 4,
  });
});

it("saves power on battery without shrinking caches, unless the user opts out", () => {
  const plugged = getPerformancePolicy();
  updatePowerSource(true);
  try {
    expect(getPerformancePolicy()).toEqual({
      ...plugged,
      savingPower: true,
      reduceMotion: true,
      refreshMultiplier: 4,
    });
  } finally {
    updatePowerSource(false);
  }
  expect(getPerformancePolicy()).toEqual(plugged);
  const optedOut = { ...defaultPreferences, saveOnBattery: false };
  expect(resolvePerformancePolicy(optedOut, false, true)).toEqual(plugged);
  const fast = { ...defaultPreferences, profile: "performance" as const };
  expect(resolvePerformancePolicy(fast, false, true).savingPower).toBe(false);
});
