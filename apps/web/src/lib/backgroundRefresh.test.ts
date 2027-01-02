import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { subscribeBackgroundRefresh } from "./backgroundRefresh";

const policy = vi.hoisted(() => ({ refreshMultiplier: 1, changed: new Set<() => void>() }));
vi.mock("./performancePolicy", () => ({
  getPerformancePolicy: () => policy,
  subscribePerformancePolicy: (listener: () => void) => {
    policy.changed.add(listener);
    return () => policy.changed.delete(listener);
  },
}));

let page: EventTarget & { visibilityState: string };
const cleanup: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers();
  page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", new EventTarget());
  policy.refreshMultiplier = 1;
});

afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("suspends timers while hidden and spreads simultaneous return work, including cancellation", () => {
  const first = vi.fn();
  const second = vi.fn();
  const removed = vi.fn();
  const connect = vi.fn();
  const stop = subscribeBackgroundRefresh(removed, null);
  cleanup.push(
    stop,
    subscribeBackgroundRefresh(first, null),
    subscribeBackgroundRefresh(second, null),
    subscribeBackgroundRefresh(connect, 30_000, { onReturn: false }),
  );
  page.visibilityState = "hidden";
  page.dispatchEvent(new Event("visibilitychange"));
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(20_000);
  page.visibilityState = "visible";
  page.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));
  stop();
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(200);
  expect(first).toHaveBeenCalledExactlyOnceWith("return");
  expect(second).not.toHaveBeenCalled();
  vi.advanceTimersByTime(200);
  expect(second).toHaveBeenCalledExactlyOnceWith("return");
  expect(removed).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
  vi.advanceTimersByTime(9_600);
  expect(connect).toHaveBeenCalledExactlyOnceWith("interval");
});

it("recomputes the existing deadline on a policy change and bounds input deferral", () => {
  const sample = vi.fn();
  cleanup.push(subscribeBackgroundRefresh(sample, 3000));
  vi.advanceTimersByTime(1000);
  policy.refreshMultiplier = 2;
  for (const changed of policy.changed) changed();
  vi.advanceTimersByTime(4900);
  expect(sample).not.toHaveBeenCalled();
  for (let i = 0; i < 15; i++) {
    page.dispatchEvent(new Event("wheel"));
    vi.advanceTimersByTime(100);
  }
  expect(sample).not.toHaveBeenCalled();
  page.dispatchEvent(new Event("keydown"));
  vi.advanceTimersByTime(100);
  expect(sample).toHaveBeenCalledExactlyOnceWith("interval");
});
