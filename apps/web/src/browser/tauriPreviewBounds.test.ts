import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { observeBrowserSurfaceTransitions } from "./BrowserSurfaceSlot";
import {
  acquireDesktopTab,
  withDesktopTab,
  withDesktopTabVisibility,
  withLatestDesktopTabBounds,
} from "./desktopTabLifetime";
import { computeNativePreviewBounds, tauriPreviewBoundsEqual } from "./tauriPreviewBounds";

const { createTab, closeTab } = vi.hoisted(() => ({ createTab: vi.fn(), closeTab: vi.fn() }));
vi.mock("~/components/preview/previewBridge", () => ({ previewBridge: { createTab, closeTab } }));
vi.mock("./browserDefaults", () => ({
  resolveBrowserDefaults: async () => ({}),
  browserDefaultTabState: () => ({}),
}));
vi.mock("./browserRecording", () => ({ stopBrowserRecording: async () => null }));

describe("native preview bounds IPC", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { setTimeout, clearTimeout });
    createTab.mockReset();
    closeTab.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("replaces only pending bounds between ordered operations and never crosses close", async () => {
    const calls: string[] = [];
    const first = Promise.withResolvers<void>();
    createTab.mockImplementation((id: string) => calls.push("create " + id));
    closeTab.mockImplementation((id: string) => calls.push("close " + id));
    const record = (name: string) => async () => {
      calls.push(name);
    };
    const tab = acquireDesktopTab("a");
    withLatestDesktopTabBounds("a", record("superseded"));
    withLatestDesktopTabBounds("a", async () => {
      calls.push("first");
      await first.promise;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["create a", "first"]);

    withLatestDesktopTabBounds("a", record("intermediate"));
    withLatestDesktopTabBounds("a", record("final"));
    withDesktopTab("a", record("show"));
    withLatestDesktopTabBounds("a", record("moved"));
    withDesktopTab("a", record("hide"));
    tab.release();
    const other = acquireDesktopTab("b");
    withLatestDesktopTabBounds("b", record("independent"));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["create a", "first", "create b", "independent"]);

    withLatestDesktopTabBounds("a", record("stale"));
    const reopened = acquireDesktopTab("a");
    withLatestDesktopTabBounds("a", record("reopened"));
    first.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.slice(4)).toEqual([
      "final",
      "show",
      "moved",
      "hide",
      "close a",
      "create a",
      "reopened",
    ]);
    reopened.release();
    other.release();
    await vi.advanceTimersByTimeAsync(0);
  });

  it("hides immediately, skips stale bounds and shows, and holds the next show and close", async () => {
    const tab = acquireDesktopTab("overlay");
    await tab.ready;
    const bounds = Promise.withResolvers<void>();
    const hide = Promise.withResolvers<void>();
    const stale = vi.fn(async () => {});
    const ordered = vi.fn(async () => {});
    const show = vi.fn(async () => {});
    const hideNow = vi.fn(() => hide.promise);
    withLatestDesktopTabBounds("overlay", () => bounds.promise);
    withLatestDesktopTabBounds("overlay", stale);
    withDesktopTab("overlay", ordered);
    withDesktopTabVisibility("overlay", true, stale);
    withLatestDesktopTabBounds("overlay", stale);
    withDesktopTabVisibility("overlay", false, hideNow);
    expect(hideNow).toHaveBeenCalledOnce();
    withDesktopTabVisibility("overlay", true, show);
    tab.release();

    bounds.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(ordered).toHaveBeenCalledOnce();
    expect(stale).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
    expect(closeTab).not.toHaveBeenCalled();

    hide.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(show).toHaveBeenCalledOnce();
    expect(closeTab).toHaveBeenCalledAfter(show);
  });

  it("dispatches a hide after creation even with other IPC blocked and recovers on rejection", async () => {
    const created = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<void>();
    createTab.mockReturnValueOnce(created.promise);
    const tab = acquireDesktopTab("creating");
    const hide = vi.fn().mockRejectedValue(new Error("hide failed"));
    const show = vi.fn(async () => {});
    withDesktopTab("creating", () => blocked.promise);
    withDesktopTabVisibility("creating", false, hide);
    withDesktopTabVisibility("creating", true, show);
    await vi.advanceTimersByTimeAsync(0);
    expect(hide).not.toHaveBeenCalled();
    created.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(hide).toHaveBeenCalledOnce();
    expect(show).not.toHaveBeenCalled();
    blocked.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(show).toHaveBeenCalledOnce();
    tab.release();
    await vi.advanceTimersByTimeAsync(0);
  });

  it("allows newer bounds to retry a show that rejected during a resize", async () => {
    const tab = acquireDesktopTab("resize");
    await tab.ready;
    const first = Promise.withResolvers<void>();
    const show = vi.fn(async () => {}).mockReturnValueOnce(first.promise);
    withDesktopTabVisibility("resize", true, show);
    await vi.advanceTimersByTimeAsync(0);
    expect(show).toHaveBeenCalledOnce();
    withLatestDesktopTabBounds("resize", async () => {
      withDesktopTabVisibility("resize", true, show);
    });
    first.reject(new Error("show failed"));
    await vi.advanceTimersByTimeAsync(0);
    expect(show).toHaveBeenCalledTimes(2);
    tab.release();
    await vi.advanceTimersByTimeAsync(0);
  });

  it("primes the reopened tab after the previous close finishes and just before create", async () => {
    const tab = acquireDesktopTab("reopen");
    await tab.ready;
    const closing = Promise.withResolvers<void>();
    const calls: string[] = [];
    closeTab.mockImplementationOnce(async () => {
      await closing.promise;
      calls.push("closed");
    });
    createTab.mockImplementationOnce(() => calls.push("create"));
    tab.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(closeTab).toHaveBeenCalledOnce();
    const reopened = acquireDesktopTab("reopen", undefined, () => calls.push("prime"));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([]);
    closing.resolve();
    await reopened.ready;
    expect(calls).toEqual(["closed", "prime", "create"]);
    reopened.release();
    await vi.advanceTimersByTimeAsync(0);
  });
});

describe("browser surface transitions", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("samples translate until the cap and still measures late end and cancel events", () => {
    const frames: FrameRequestCallback[] = [];
    const cancel = vi.fn();
    vi.stubGlobal("window", {
      requestAnimationFrame: (callback: FrameRequestCallback) => frames.push(callback),
      cancelAnimationFrame: cancel,
    });
    vi.stubGlobal("Element", EventTarget);
    const popup = new EventTarget() as HTMLElement;
    const update = vi.fn();
    const stop = observeBrowserSurfaceTransitions(popup, (target) => target === popup, update);
    const transition = (type: string, propertyName = "translate") =>
      popup.dispatchEvent(Object.assign(new Event(type), { propertyName }));
    transition("transitionrun", "opacity");
    expect(frames).toHaveLength(0);
    transition("transitionrun");
    frames.shift()?.(performance.now());
    expect(update).toHaveBeenCalledOnce();
    frames.shift()?.(performance.now() + 500);
    expect(frames).toHaveLength(0);
    transition("transitionend");
    transition("transitioncancel", "transform");
    expect(update).toHaveBeenCalledTimes(4);
    transition("transitionrun");
    stop();
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("computeNativePreviewBounds", () => {
  it("clips the slot rect to both the panel clip rect and viewport, and applies window zoom", () => {
    const result = computeNativePreviewBounds(
      { x: 520.4, y: 79.6, width: 600, height: 800 },
      { x: 500, y: 60, width: 500, height: 700 },
      { width: 1280, height: 800 },
      1,
    );
    expect(result).toEqual({ x: 520, y: 80, width: 480, height: 680 });

    const zoomed = computeNativePreviewBounds(
      { x: 100, y: 50, width: 400, height: 300 },
      null,
      { width: 1280, height: 800 },
      1.25,
    );
    expect(zoomed).toEqual({ x: 125, y: 63, width: 500, height: 375 });
  });

  it("returns null when clipped outside the viewport or collapsed to <= 1px", () => {
    expect(
      computeNativePreviewBounds({ x: 1300, y: 50, width: 300, height: 400 }, null, {
        width: 1280,
        height: 800,
      }),
    ).toBeNull();

    expect(
      computeNativePreviewBounds({ x: 500, y: 50, width: 1, height: 400 }, null, {
        width: 1280,
        height: 800,
      }),
    ).toBeNull();
  });

  it("compares bounds by value", () => {
    expect(
      tauriPreviewBoundsEqual(
        { x: 10, y: 20, width: 300, height: 400 },
        { x: 10, y: 20, width: 300, height: 400 },
      ),
    ).toBe(true);
    expect(
      tauriPreviewBoundsEqual(
        { x: 10, y: 20, width: 300, height: 400 },
        { x: 11, y: 20, width: 300, height: 400 },
      ),
    ).toBe(false);
  });
});
