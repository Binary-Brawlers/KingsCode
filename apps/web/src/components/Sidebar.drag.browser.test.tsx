import { createRoot } from "react-dom/client";
import { RunId } from "@kingscode/contracts";
import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@kingscode/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import { useComposerDraftStore } from "~/composerDraftStore";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  assistantItem,
  emitThreadEvent,
  installFakeEnvironment,
  threadWithHistory,
  threadWithQuestion,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";
import { makeThreadFixture } from "../test-fixtures";
import { createSidebarShiftGuard } from "./Sidebar.shiftGuard";
import { Sidebar, SidebarProvider, SidebarRail, SidebarTrigger } from "./ui/sidebar";
import { useSidebarRowSubscriptionLease } from "./Sidebar.logic";
import { PreviewPanelShell } from "./preview/PreviewPanelShell";
import { SidebarSearchResultRow } from "./sidebar/SidebarThreadRow";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("shows the titled preview inside and outside search results from a collapsed folder", async () => {
  await page.viewport(1400, 900);
  const [first, second] = [threadWithHistory("visible", 1), threadWithHistory("search-target", 1)];
  using _environment = installFakeEnvironment([first, second]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const folder = page.getByRole("button", { name: /^render/ });
  await expect.element(folder).toHaveAttribute("aria-expanded", "true");
  // A removed row fades out as a clone without its test id, so match the live row only.
  const secondRow = page.getByTestId("sidebar-row-folder").filter({ hasText: second.title });
  await expect.element(secondRow).toBeInTheDocument();
  // The shift guard drops pointer presses on a row that appeared under 500ms ago; keys pass.
  folder.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(secondRow).not.toBeInTheDocument();
  await userEvent.fill(page.getByRole("combobox", { name: "Search threads" }), "search-target");
  const result = page.getByRole("option", { name: /Thread search-target/ });
  await expect.element(result).toBeVisible();
  const bounds = result.element().getBoundingClientRect();
  const pointer = (type: string, x: number, y: number) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      isPrimary: true,
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX: x,
      clientY: y,
    });
  using _release = {
    [Symbol.dispose]: () => document.dispatchEvent(pointer("pointerup", -100, 100)),
  };
  await act(() => {
    result.element().dispatchEvent(pointer("pointerdown", bounds.x + 10, bounds.y + 10));
    document.dispatchEvent(pointer("pointermove", bounds.x + 30, bounds.y + 10));
  });
  await vi.waitFor(() => {
    expect(
      document.querySelector('body > div[aria-hidden="true"].pointer-events-none')?.textContent,
    ).toBe(second.title);
  });
  await act(() => document.dispatchEvent(pointer("pointermove", -100, 100)));
  await vi.waitFor(() => {
    expect(
      document.querySelector('body > div[aria-hidden="true"].pointer-events-none')?.textContent,
    ).toBe(second.title);
  });
  await act(() => document.dispatchEvent(pointer("pointermove", bounds.x + 30, bounds.y + 10)));
  await vi.waitFor(() => {
    expect(
      document.querySelector('body > div[aria-hidden="true"].pointer-events-none')?.textContent,
    ).toBe(second.title);
  });
  await act(() =>
    document.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", bubbles: true })),
  );
  await vi.waitFor(() => {
    expect(document.querySelector('body > div[aria-hidden="true"].pointer-events-none')).toBeNull();
  });
});

it("drags a live sidebar thread row into the open thread composer", async () => {
  await page.viewport(1400, 900);
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const [first, second] = [
    threadWithHistory("active-open", 1),
    threadWithHistory("drag-source", 2),
  ];
  using _environment = installFakeEnvironment([first, second]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    router: false,
  });

  const sourceLabel = page.getByText(second.title).first();
  await expect.element(sourceLabel).toBeVisible();
  const sourceRowEl = sourceLabel.element().closest<HTMLElement>("[data-sidebar-row]");
  expect(sourceRowEl).not.toBeNull();
  const composerForm = page.getByTestId("composer-editor");
  await expect.element(composerForm).toBeVisible();
  // Wait past the 500ms sidebar shift guard window on newly rendered rows.
  await new Promise((resolve) => setTimeout(resolve, 550));

  const rowBounds = sourceRowEl!.getBoundingClientRect();
  const composerBounds = composerForm.element().getBoundingClientRect();
  const pointer = (type: string, x: number, y: number) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      isPrimary: true,
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX: x,
      clientY: y,
    });
  using _release = {
    [Symbol.dispose]: () => document.dispatchEvent(pointer("pointerup", -100, 100)),
  };

  await act(() => {
    sourceRowEl!.dispatchEvent(pointer("pointerdown", rowBounds.x + 12, rowBounds.y + 12));
    document.dispatchEvent(pointer("pointermove", rowBounds.x + 30, rowBounds.y + 12));
  });
  // Dragging across into the composer must stay alive after Sidebar re-renders with dragState.
  await act(() => {
    document.dispatchEvent(pointer("pointermove", composerBounds.x + 24, composerBounds.y + 16));
  });
  await vi.waitFor(() => {
    expect(
      document.querySelector('body > div[aria-hidden="true"].pointer-events-none')?.textContent,
    ).toBe(second.title);
  });
  await act(() => {
    document.dispatchEvent(pointer("pointerup", composerBounds.x + 24, composerBounds.y + 16));
  });
  await vi.waitFor(() => {
    expect(composerForm.element().textContent).toContain(second.title);
  });
});

it("keeps focus in the search box when a click picks a search result", async () => {
  const onSelect = vi.fn();
  await using screen = await render(
    <>
      <input aria-label="Search threads" />
      <ul role="listbox">
        <SidebarSearchResultRow
          isSettled={false}
          thread={makeThreadFixture({ title: "Invoice export" })}
          project={null}
          projectDisplayName={null}
          environmentLabel={null}
          environmentMachine="server"
          providerEntryByInstanceId={new Map()}
          isHighlighted={false}
          isRouteActive={false}
          resultId="result-0"
          searchMatch={null}
          searchQuery="invoice"
          onHighlight={() => {}}
          onSelect={onSelect}
          onContextMenu={() => {}}
          onFileDropThreads={() => {}}
        />
      </ul>
    </>,
  );
  const search = screen.getByRole("textbox", { name: "Search threads" });
  await userEvent.click(search);
  await userEvent.click(screen.getByRole("option"));
  expect(onSelect).toHaveBeenCalledOnce();
  // Picking clears the results; a focused result would drop focus, and its recovery scrolls the list.
  await expect.element(search).toHaveFocus();
});

function dragPointer(handle: HTMLElement) {
  // Synthetic pointer events have no native capture session.
  vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
  return (type: string, clientX: number) =>
    handle.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        pointerType: "mouse",
        buttons: type === "pointerup" ? 0 : 1,
        clientX,
        clientY: 400,
      }),
    );
}

it("keeps the caret in place while typing an answer over an empty thread draft", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithQuestion("asking", "Which width?");
  using _environment = installFakeEnvironment([
    {
      ...thread,
      items: thread.items.map((item) =>
        item.type === "user_input_request"
          ? {
              ...item,
              questions: item.questions.map((question) => ({
                ...question,
                allowCustomAnswer: true,
              })),
            }
          : item,
      ),
    },
  ]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText("Which width?").first()).toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard("wide");
  await expect.element(editor).toHaveTextContent("wide");
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}XY");
  await expect.element(editor).toHaveTextContent("wiXYde");
});

it("moves the sidebar with the pointer and resizes the chat only on release", async () => {
  await page.viewport(1400, 900);
  const storageKey = "test_sidebar_resize";
  const onResize = vi.fn();
  using _storage = { [Symbol.dispose]: () => localStorage.removeItem(storageKey) };
  await using screen = await render(
    <>
      <style>{stylesheet}</style>
      <SidebarProvider
        data-panel-animations="true"
        style={{ "--panel-animation-duration": "300ms" } as React.CSSProperties}
      >
        <Sidebar
          resizable={{ minWidth: 200, maxWidth: 500, collapseOnResize: true, storageKey, onResize }}
        >
          <SidebarRail />
        </Sidebar>
        {/* Stacked like the terminal drawer, the topmost part of the chat. */}
        <div style={{ position: "fixed", inset: 0, zIndex: 45 }} />
      </SidebarProvider>
    </>,
  );
  const gap = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-gap"]')!;
  const rail = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-rail"]')!;
  const container = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-container"]')!;
  const edge = () => Math.round(container.getBoundingClientRect().right);
  const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
  const before = gap.offsetWidth;
  const fire = dragPointer(rail);
  fire("pointerdown", before);
  fire("pointermove", 350);
  await frame();
  expect(edge()).toBe(350);
  expect(container.contains(document.elementFromPoint(320, 400))).toBe(true);
  expect(gap.offsetWidth).toBe(before);
  expect(localStorage.getItem(storageKey)).toBeNull();
  fire("pointercancel", 350);
  await vi.waitFor(() => expect(container.getBoundingClientRect().width).toBe(before));
  expect(onResize).not.toHaveBeenCalled();
  fire("pointerdown", before);
  fire("pointermove", 600);
  await frame();
  expect(edge()).toBe(500);
  fire("pointerup", 410);
  expect(gap.offsetWidth).toBe(410);
  expect(edge()).toBe(410);
  expect(localStorage.getItem(storageKey)).toBe("410");
  fire("pointerdown", 410);
  fire("pointermove", 10);
  await frame();
  expect(edge()).toBe(0);
  expect(gap.offsetWidth).toBe(410);
  await act(() => fire("pointerup", 10));
  expect(gap.offsetWidth).toBe(0);
  expect(edge()).toBe(0);
  const restore = dragPointer(
    screen.container.querySelector<HTMLElement>('[data-slot="sidebar-restore-handle"]')!,
  );
  restore("pointerdown", 10);
  restore("pointermove", 310);
  await frame();
  expect(edge()).toBe(300);
  expect(gap.offsetWidth).toBe(0);
  await act(() => restore("pointerup", 310));
  expect(gap.offsetWidth).toBe(300);
  expect(edge()).toBe(300);
  expect(onResize.mock.calls).toEqual([[410], [200], [300]]);
});

it("previews an inset right panel without reflow and cancels interrupted drags", async () => {
  await page.viewport(1400, 900);
  const storageKey = "test_preview_resize";
  using _storage = { [Symbol.dispose]: () => localStorage.removeItem(storageKey) };
  await using screen = await render(
    <>
      <style>{stylesheet}</style>
      <div
        data-panel-animations="true"
        style={
          {
            display: "flex",
            position: "fixed",
            left: 60,
            top: 40,
            width: 1100,
            height: 540,
            "--panel-animation-duration": "100ms",
          } as React.CSSProperties
        }
      >
        <div style={{ flex: 1 }} />
        <PreviewPanelShell mode="inline" open widthStorageKey={storageKey} defaultWidth={540}>
          Preview
        </PreviewPanelShell>
      </div>
    </>,
  );
  const panel = screen.container.querySelector<HTMLElement>('[data-preview-panel-mode="inline"]')!;
  const fire = dragPointer(panel.querySelector<HTMLElement>('[role="separator"]')!);
  const guide = () => document.querySelector<HTMLElement>('[data-slot="panel-resize-guide"]');
  await vi.waitFor(() => expect(panel.offsetWidth).toBe(540));
  const before = panel.getBoundingClientRect();
  fire("pointerdown", before.left);
  fire("pointermove", before.left - 300);
  const line = guide()?.getBoundingClientRect();
  // The panel must leave 360px for the conversation.
  expect(line?.left).toBe(before.right - 740 - 1);
  expect(line?.top).toBe(before.top);
  expect(line?.height).toBe(before.height);
  expect(panel.offsetWidth).toBe(540);
  fire("pointercancel", before.left - 300);
  expect(guide()).toBeNull();
  expect(localStorage.getItem(storageKey)).toBeNull();
  fire("pointerdown", before.left);
  fire("pointermove", before.left - 70);
  expect(panel.offsetWidth).toBe(540);
  await act(() => fire("pointerup", before.left - 100));
  expect(panel.offsetWidth).toBe(640);
  expect(guide()).toBeNull();
  expect(localStorage.getItem(storageKey)).toBe("640");
});

it("pauses live row status after a stable collapse while preserving mounted shortcuts", async () => {
  await page.viewport(1400, 900);
  function Row() {
    const { leaseLiveStatus } = useSidebarRowSubscriptionLease(true);
    return <span data-status={leaseLiveStatus ? "live" : "paused"} />;
  }
  await using screen = await render(
    <SidebarProvider defaultOpen={false}>
      <Sidebar>
        <Row />
      </Sidebar>
      <SidebarTrigger />
    </SidebarProvider>,
  );
  const row = screen.container.querySelector<HTMLElement>("[data-status]")!;
  const trigger = screen.container.querySelector<HTMLElement>('[data-sidebar="trigger"]')!;
  expect(row.dataset.status).toBe("paused");
  await act(() => trigger.click());
  await vi.waitFor(() => expect(row.dataset.status).toBe("live"));
  await act(() => trigger.click());
  expect(row.dataset.status).toBe("live");
  await vi.waitFor(() => expect(row.dataset.status).toBe("paused"));
  expect(row.isConnected).toBe(true);
});

it("guards a displaced row under the pointer but accepts a retry or deliberate retarget", () => {
  const list = document.createElement("ul");
  list.append(document.createElement("li"));
  document.body.append(list);
  const guard = createSidebarShiftGuard(list);
  using _cleanup = {
    [Symbol.dispose]() {
      guard.dispose();
      list.remove();
    },
  };
  const fire = (target: Element, type: string, x: number) =>
    target.dispatchEvent(
      new PointerEvent(type, {
        detail: 1,
        pointerType: "mouse",
        pointerId: 1,
        clientX: x,
        bubbles: true,
        cancelable: true,
      }),
    );
  fire(list, "pointermove", 10);
  const first = document.createElement("li");
  const second = document.createElement("li");
  list.append(first, second);
  guard.update();
  expect(fire(first, "pointerdown", 11)).toBe(false);
  expect(fire(first, "pointerup", 11)).toBe(false);
  expect(fire(first, "click", 11)).toBe(false);
  expect(fire(first, "pointerdown", 11)).toBe(true);
  fire(first, "pointerup", 11);
  expect(fire(second, "pointerdown", 55)).toBe(true);
  fire(second, "pointerup", 55);

  // A virtualized list mounts rows while scrolling. Those did not move.
  const scrolledIn = document.createElement("li");
  list.append(scrolledIn);
  guard.rebase();
  guard.update();
  expect(fire(scrolledIn, "pointerdown", 55)).toBe(true);
});

// Run explicitly with production React. Only the chat's size during the drag and leaks can
// fail: timings are reported, since they depend on the host's refresh rate, GPU and concurrent load.
it.runIf(import.meta.env.PROD)(
  "profiles workspace interactions",
  async () => {
    await page.viewport(1400, 900);
    const first = threadWithHistory("active-open", 40);
    const second = threadWithHistory("second", 40);
    using _environment = installFakeEnvironment([
      first,
      second,
      ...Array.from({ length: 25 }, (_, i) => threadWithHistory(`sample-${i}`, 1)),
    ]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
    );
    await router.load();
    // React.act is unavailable in production.
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    using _app = {
      [Symbol.dispose]() {
        root.unmount();
        host.remove();
      },
    };
    root.render(
      <>
        <style>{stylesheet}</style>
        <AppRoot router={router} />
      </>,
    );
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
    await wait(600);

    const session = cdp();
    await session.send("Performance.enable");
    const counters = async () => {
      const { metrics } = await session.send("Performance.getMetrics");
      return (name: string) => metrics.find((metric) => metric.name === name)!.value;
    };
    const retainedMemory = async () => {
      await session.send("HeapProfiler.collectGarbage");
      const read = await counters();
      return {
        heapMB: read("JSHeapUsedSize") / 1024 ** 2,
        nodes: read("Nodes"),
        listeners: read("JSEventListeners"),
      };
    };
    // scripts/workspace-performance.mjs reads these from the WORKSPACE_PERFORMANCE line.
    const report: Record<string, number> = {};
    const sample = async (action: string, work: () => Promise<void>) => {
      await wait(120);
      const before = await counters();
      const times: number[] = [];
      let id = 0;
      const tick = (time: number) => {
        times.push(time);
        id = requestAnimationFrame(tick);
      };
      id = requestAnimationFrame(tick);
      try {
        await work();
        await frame();
        await frame();
      } finally {
        cancelAnimationFrame(id);
      }
      const after = await counters();
      const gaps = times.slice(1).map((t, i) => t - times[i]!);
      const change = (name: string) => after(name) - before(name);
      const percent = (name: string) =>
        Math.round((1000 * change(name)) / change("Timestamp")) / 10;
      const result = {
        frames: gaps.length,
        over22ms: gaps.filter((t) => t > 22).length,
        over50ms: gaps.filter((t) => t > 50).length,
        worstMs: Math.round(Math.max(...gaps)),
        fps: Math.round((1000 * gaps.length) / (times.at(-1)! - times[0]!)),
        layouts: change("LayoutCount"),
        styleRecalcs: change("RecalcStyleCount"),
        scriptPercent: percent("ScriptDuration"),
        taskPercent: percent("TaskDuration"),
      };
      console.info(action, result);
      for (const [name, value] of Object.entries(result)) report[`${action}.${name}`] = value;
      return result;
    };
    const memoryBefore = await retainedMemory();
    await sample("Idle", () => wait(1500));
    const rail = host.querySelector<HTMLElement>('[data-slot="sidebar-rail"]')!;
    const fire = dragPointer(rail);
    const start = rail.getBoundingClientRect().x + rail.offsetWidth / 2;
    const sidebar = host.querySelector<HTMLElement>('[data-slot="sidebar-container"]')!;
    const sidebarWidth = sidebar.offsetWidth;
    let chatResizes = -1; // The observer reports once when it starts.
    const chatSize = new ResizeObserver(() => chatResizes++);
    chatSize.observe(host.querySelector(".messages-timeline-scroll")!);
    fire("pointerdown", start);
    await sample("Resize", async () => {
      for (let i = 0; i < 50; i++) {
        fire("pointermove", start + 16 * Math.min(i, 50 - i));
        await frame();
      }
    });
    // Without a live drag, an unchanged chat would mean nothing.
    fire("pointermove", start + 100);
    await frame();
    await frame();
    expect(sidebar.offsetWidth).toBe(sidebarWidth + 100);
    chatSize.disconnect();
    fire("pointercancel", start);
    report["Resize.chatResizes"] = chatResizes;
    const trigger = host.querySelector<HTMLElement>('[data-sidebar="trigger"]')!;
    await sample("Toggle", async () => {
      for (let i = 0; i < 6; i++) {
        trigger.click();
        await wait(220);
      }
    });
    editor.element().focus();
    await sample("Type", async () => {
      for (const text of "abcdefghijklmnopqrst") {
        await session.send("Input.insertText", { text });
        await wait(50);
      }
    });
    expect(editor.element().textContent).toContain("abcdefghijklmnopqrst");
    const drafts = useComposerDraftStore.getState().draftsByThreadKey;
    await userEvent.keyboard("{ArrowLeft>10/}");
    expect(useComposerDraftStore.getState().draftsByThreadKey).toBe(drafts);
    await session.send("Input.insertText", { text: "!" });
    expect(editor.element().textContent).toContain("abcdefghij!klmnopqrst");
    const list = host.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    await sample("Scroll", async () => {
      for (let i = 0; i < 40; i++) {
        list.scrollTop -= 70;
        await frame();
      }
    });
    list.scrollTop = list.scrollHeight;
    await sample("Stream", async () => {
      for (let i = 0; i < 20; i++) {
        const payload = assistantItem(
          first.id,
          RunId.make("active-open-run-39"),
          "active-open-assistant-39",
          79,
          "Here is the next update. ".repeat(i + 1),
        );
        await emitThreadEvent(first.id, { type: "turn-item.updated", payload });
        await wait(50);
      }
    });
    expect(host.textContent).toContain("Here is the next update.");
    const switches: number[] = [];
    await sample("Switch", async () => {
      for (const threadId of [second.id, first.id, second.id, first.id, second.id, first.id]) {
        const now = performance.now();
        await router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: ENVIRONMENT_ID, threadId },
        });
        while (!host.textContent?.includes(`Answer 39 for ${threadId}.`)) {
          if (performance.now() - now > 5000) throw new Error(`Missing answer for ${threadId}`);
          await frame();
        }
        switches.push(Math.round(performance.now() - now));
        await wait(200);
      }
    });
    console.info("Thread navigation to answer DOM (ms)", switches);
    const [firstSwitch, ...laterSwitches] = switches;
    report["Switch.firstMs"] = firstSwitch!;
    report["Switch.laterMedianMs"] = laterSwitches.toSorted((a, b) => a - b)[2]!;
    const memoryAfter = await retainedMemory();
    report["Memory.heapStartMB"] = memoryBefore.heapMB;
    report["Memory.heapEndMB"] = memoryAfter.heapMB;
    report["Memory.heapGrowthMB"] = memoryAfter.heapMB - memoryBefore.heapMB;
    report["Memory.nodeGrowth"] = memoryAfter.nodes - memoryBefore.nodes;
    // Everything is warm by now, so repeating the same work must not leave anything behind.
    for (let i = 0; i < 6; i++) {
      for (const threadId of [second.id, first.id]) {
        await router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: ENVIRONMENT_ID, threadId },
        });
        await wait(150);
      }
      trigger.click();
      await wait(220);
      trigger.click();
      await wait(220);
    }
    const memoryRepeated = await retainedMemory();
    report["Leak.nodes"] = memoryRepeated.nodes - memoryAfter.nodes;
    report["Leak.listeners"] = memoryRepeated.listeners - memoryAfter.listeners;
    console.info(`WORKSPACE_PERFORMANCE ${JSON.stringify(report)}`);
    await session.send("Performance.disable");
    // Rewrapping the conversation on every move is what made this drag slow.
    expect(chatResizes).toBe(0);
    // A conversation left behind by each of the 12 switches would add thousands of nodes.
    expect(report["Leak.nodes"]).toBeLessThan(memoryAfter.nodes * 0.15);
    expect(report["Leak.listeners"]).toBeLessThan(memoryAfter.listeners * 0.15);
  },
  60_000,
);
