import { scopedThreadKey, scopeThreadRef } from "@kingscode/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@kingscode/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { createMemoryStorage } from "./lib/storage";

const ref = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread"));
const key = scopedThreadKey(ref);
const storageKey = "kingscode:right-panel-state:v2";

async function setup(saved?: unknown) {
  const storage = createMemoryStorage();
  if (saved) storage.setItem(storageKey, JSON.stringify(saved));
  const write = vi.spyOn(storage, "setItem");
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: storage }));
  vi.stubGlobal("document", page);
  vi.useFakeTimers();
  vi.resetModules();
  const panel = await import("./rightPanelStore");
  const store = panel.useRightPanelStore;
  return {
    ...panel,
    page,
    write,
    store,
    actions: store.getState(),
    read: () => JSON.parse(storage.getItem(storageKey) as string),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("defers projection and writes only the latest durable state, ignoring revisions and PR reveals", async () => {
  const {
    actions,
    store,
    read,
    write,
    flushRightPanelStorePersistence,
    ISSUES_PANEL_REF,
    PULL_REQUESTS_PANEL_REF,
  } = await setup();
  actions.markUserAction(ref);
  flushRightPanelStorePersistence();
  expect(write).not.toHaveBeenCalled();

  actions.open(ref, "diff");
  actions.open(ISSUES_PANEL_REF, "files");
  actions.open(PULL_REQUESTS_PANEL_REF, "diff");
  actions.setThreadPanelOpen(ref, "inline", false);
  const revealUrl = "https://github.com/acme/api/pull/7#discussion";
  actions.openPullRequest(ref, {
    projectId: "project",
    repository: "acme/api",
    number: 7,
    revealUrl,
  });
  const current = store.getState().byThreadKey[key]!;
  const project = vi.spyOn(current.surfaces, "map");
  actions.setThreadPanelOpen(ref, "popover", true);
  expect(project).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  vi.advanceTimersByTime(300);
  expect(project).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledTimes(1);
  const { state } = read();
  expect(Object.keys(state.byThreadKey)).toEqual([key]);
  expect(state.byThreadKey[key].surfaces).toEqual([
    { id: "diff", kind: "diff" },
    expect.objectContaining({ kind: "pull-request", number: 7 }),
  ]);
  expect(state.byThreadKey[key].surfaces[1]).not.toHaveProperty("revealUrl");
  expect(state.threadPanelVisibilityByThreadKey[key]).toEqual({
    inlineOpen: false,
    popoverOpen: false,
  });
  expect(state).not.toHaveProperty("userActionRevisionByThreadKey");
  expect(current.surfaces[1]).toHaveProperty("revealUrl", revealUrl);

  actions.settlePullRequestReveal(ref, current.activeSurfaceId!, revealUrl);
  actions.markUserAction(ref);
  flushRightPanelStorePersistence();
  expect(write).toHaveBeenCalledTimes(1);
  actions.removeThread(ref);
  flushRightPanelStorePersistence();
  expect(read().state).toEqual({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
});

it.each(["update", "remove", "clear"])(
  "cancels stale writes and invalidates the cached text after an external %s",
  async (change) => {
    const { actions, store, read, write, flushRightPanelStorePersistence } = await setup();
    actions.open(ref, "diff");
    flushRightPanelStorePersistence();
    const original = read();
    actions.close(ref);
    const project = vi.spyOn(store.getState().byThreadKey[key]!.surfaces, "map");

    const external = change === "update" ? { ...original, state: { byThreadKey: {} } } : null;
    const newValue = external && JSON.stringify(external);
    if (newValue === null) window.localStorage.removeItem(storageKey);
    else window.localStorage.setItem(storageKey, newValue);
    write.mockClear();
    window.dispatchEvent(
      Object.assign(new Event("storage"), {
        key: change === "clear" ? null : storageKey,
        newValue,
        storageArea: window.localStorage,
      }),
    );
    actions.markUserAction(ref);
    vi.advanceTimersByTime(300);
    flushRightPanelStorePersistence();
    expect(project).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(read()).toEqual(external);

    // An intentional edit can restore the exact text this window last saved.
    actions.show(ref);
    vi.advanceTimersByTime(300);
    expect(write).toHaveBeenCalledTimes(1);
    expect(read()).toEqual(original);
  },
);

it("keeps an edit made after another window's write whose event arrives late", async () => {
  const { actions, read, flushRightPanelStorePersistence } = await setup();
  actions.open(ref, "files");
  flushRightPanelStorePersistence();
  const external = JSON.stringify({ state: { byThreadKey: {} }, version: 0 });
  window.localStorage.setItem(storageKey, external);
  actions.open(ref, "diff");
  window.dispatchEvent(
    Object.assign(new Event("storage"), {
      key: storageKey,
      newValue: external,
      storageArea: window.localStorage,
    }),
  );
  flushRightPanelStorePersistence();
  const saved = Object.values(read().state.byThreadKey) as Array<{ activeSurfaceId: string }>;
  expect(saved.map((thread) => thread.activeSurfaceId)).toEqual(["diff"]);
});

it("checks the storage baseline when flushing before an external event arrives", async () => {
  const { actions, write, read, flushRightPanelStorePersistence } = await setup();
  actions.open(ref, "diff");
  flushRightPanelStorePersistence();
  actions.close(ref);
  window.localStorage.removeItem(storageKey);
  window.dispatchEvent(new Event("pagehide"));
  expect(read()).toBeNull();
  expect(write).toHaveBeenCalledTimes(1);
});

it("hydrates and migrates synchronously, flushes on lifecycle events and cancels cleared writes", async () => {
  const { actions, store, page, write, read, flushRightPanelStorePersistence } = await setup({
    version: 1,
    state: {
      byThreadKey: {
        [key]: {
          isOpen: true,
          activeSurfaceId: "side-chat:child",
          surfaces: [{ kind: "side-chat", threadId: "child" }],
        },
      },
    },
  });
  expect(store.persist.hasHydrated()).toBe(true);
  expect(actions.byThreadKey[key]?.activeSurfaceId).toBe("thread:child");
  page.dispatchEvent(new Event("visibilitychange"));
  expect(write).not.toHaveBeenCalled();
  page.visibilityState = "hidden";
  page.dispatchEvent(new Event("visibilitychange"));
  expect(read().version).toBe(store.persist.getOptions().version);
  expect(read().state.byThreadKey[key].activeSurfaceId).toBe("thread:child");

  actions.open(ref, "files");
  window.dispatchEvent(new Event("pagehide"));
  expect(read().state.byThreadKey[key].activeSurfaceId).toBe("files");
  actions.open(ref, "diff");
  window.dispatchEvent(new Event("beforeunload"));
  expect(read().state.byThreadKey[key].activeSurfaceId).toBe("diff");
  await store.persist.rehydrate();
  expect(store.getState().byThreadKey[key]?.activeSurfaceId).toBe("diff");
  actions.open(ref, "files");
  store.persist.clearStorage();
  flushRightPanelStorePersistence();
  expect(read()).toBeNull();
  expect(write).toHaveBeenCalledTimes(3);
});
