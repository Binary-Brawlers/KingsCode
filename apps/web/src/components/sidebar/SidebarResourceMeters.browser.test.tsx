import type { HostResourcesSnapshot } from "@kingscode/contracts";
import { RESOURCE_METER_POLL_MS } from "@kingscode/shared/hostResourceMeters";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import stylesheet from "~/index.css?inline";
import {
  defaultPreferences,
  savePerformancePreferences,
  watchPerformancePreferences,
} from "../../lib/performancePolicy";
import { act, fakeTimers, render } from "../../../test/render";
import { SidebarMenu, SidebarProvider, SidebarTrigger } from "../ui/sidebar";
import { SidebarResourceMeters, SidebarResourceMetersRestoreItem } from "./SidebarResourceMeters";
import { RESOURCE_METER_MACHINE_KEY, RESOURCE_METER_MODE_KEY } from "./sidebarResourceMeters.logic";

const GIB = 1024 ** 3;
const GB = 1000 ** 3;

const state = vi.hoisted(() => ({
  data: null as HostResourcesSnapshot | null,
  error: null as string | null,
  refresh: vi.fn(),
  showMenu: vi.fn(),
  machines: [] as { environmentId: string; environmentLabel: string; connectionState: string }[],
  threadEnvironmentId: null as string | null,
  sampled: [] as string[],
}));

vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePrimaryEnvironmentId: () => "env-local",
  useEnvironmentConnectionSummaries: () =>
    state.machines.map((machine) => ({ ...machine, isEnabled: true })),
  useEnvironmentMachines: () => new Map(),
}));
vi.mock("../../state/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/server")>()),
  serverEnvironment: {
    hostResources: ({ environmentId }: { environmentId: string }) => environmentId,
  },
}));
vi.mock("../../hooks/useThreadRouteTarget", () => ({
  useThreadRouteTarget: () =>
    state.threadEnvironmentId === null
      ? null
      : {
          kind: "server",
          threadRef: { environmentId: state.threadEnvironmentId, threadId: "thread" },
        },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (environmentId: string | null) => {
    if (environmentId === null) return { data: null, error: null, refresh: state.refresh };
    state.sampled.push(environmentId);
    return { data: state.data, error: state.error, refresh: state.refresh };
  },
}));
vi.mock("../../localApi", () => ({
  readLocalApi: () => ({ contextMenu: { show: state.showMenu } }),
}));

function snapshot(overrides: Partial<HostResourcesSnapshot> = {}): HostResourcesSnapshot {
  return {
    sampledAt: 1,
    cpuUtilization: 0.18,
    cpuCount: 10,
    availableMemoryBytes: 32 * GIB - 21.4 * GIB,
    totalMemoryBytes: 32 * GIB,
    disk: { availableBytes: 256 * GB, totalBytes: 512 * GB },
    ...overrides,
  };
}

function Footer() {
  return (
    <SidebarProvider defaultOpen>
      <SidebarTrigger />
      <SidebarResourceMeters />
      <SidebarMenu>
        <SidebarResourceMetersRestoreItem />
      </SidebarMenu>
    </SidebarProvider>
  );
}

const LAPTOP = {
  environmentId: "env-local",
  environmentLabel: "Laptop",
  connectionState: "connected",
};
const SERVER = {
  environmentId: "env-remote",
  environmentLabel: "Build server",
  connectionState: "connected",
};

beforeEach(() => {
  localStorage.removeItem(RESOURCE_METER_MODE_KEY);
  localStorage.removeItem(RESOURCE_METER_MACHINE_KEY);
  state.machines = [LAPTOP];
  state.threadEnvironmentId = null;
  state.sampled = [];
  state.data = snapshot();
  state.error = null;
  state.refresh.mockReset();
  state.showMenu.mockReset();
});

afterEach(() => {
  localStorage.removeItem(RESOURCE_METER_MODE_KEY);
  localStorage.removeItem(RESOURCE_METER_MACHINE_KEY);
});

describe("SidebarResourceMeters", () => {
  it("shows a bar and the used amount for CPU, memory and disk", async () => {
    await using screen = await render(<Footer />);
    const meters = screen.container.querySelectorAll('[role="meter"]');
    expect(meters).toHaveLength(3);
    expect(meters[0]?.getAttribute("aria-valuenow")).toBe("18");
    expect(meters[2]?.getAttribute("aria-valuenow")).toBe("50");
    const text = screen.container.textContent ?? "";
    expect(text).toContain("18%");
    expect(text).toContain("21.4/32 GB");
    expect(text).toContain("256/512 GB");
  });

  it("flags a resource that is running low with an icon, not only a color", async () => {
    state.data = snapshot({ disk: { availableBytes: 5 * GB, totalBytes: 512 * GB } });
    await using screen = await render(<Footer />);
    expect(screen.container.querySelectorAll('[role="meter"] + span svg')).toHaveLength(1);
  });

  it("toggles between detailed and compact with its button", async () => {
    await using screen = await render(<Footer />);
    await screen.getByRole("button", { name: "Show compact" }).click();
    const group = screen.container.querySelector("[data-resource-meters]");
    expect(group?.getAttribute("data-resource-meters")).toBe("compact");
    expect(group?.textContent).toContain("21/32G");
    expect(localStorage.getItem(RESOURCE_METER_MODE_KEY)).toBe('"compact"');

    await screen.getByRole("button", { name: "Show details" }).click();
    expect(group?.getAttribute("data-resource-meters")).toBe("detailed");
  });

  it("hides from the right-click menu and comes back from the footer button", async () => {
    state.showMenu.mockResolvedValue("hide");
    await using screen = await render(<Footer />);
    const group = screen.container.querySelector("[data-resource-meters]");
    expect(group).not.toBeNull();
    await act(() => {
      group?.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 4, clientY: 8 }),
      );
    });
    expect(state.showMenu).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ id: "detailed", checked: true }),
        expect.objectContaining({ id: "hide" }),
      ]),
      { x: 4, y: 8 },
      "mouse",
    );
    await vi.waitFor(() =>
      expect(screen.container.querySelector("[data-resource-meters]")).toBeNull(),
    );

    await screen.getByRole("button", { name: "Show system resources" }).click();
    expect(screen.container.querySelector("[data-resource-meters]")).not.toBeNull();
  });

  it("slides readings without animating layout, and not when graphics should stay still", async () => {
    const stopWatching = watchPerformancePreferences();
    using _preferences = {
      [Symbol.dispose]() {
        savePerformancePreferences(defaultPreferences);
        stopWatching();
      },
    };
    await using screen = await render(
      <>
        <style>{stylesheet}</style>
        <style>{"[data-resource-meters] { flex: none; width: 240px }"}</style>
        <Footer />
      </>,
    );
    const track = screen.container.querySelector('[role="meter"]')!;
    const bar = track.firstElementChild!;
    const style = getComputedStyle(bar);
    expect(style.height).toBe("4px");
    expect(style.transitionProperty).not.toContain("width");
    expect(style.transitionDuration).toBe("0.5s");
    const box = track.getBoundingClientRect();
    await vi.waitFor(() =>
      expect((bar.getBoundingClientRect().right - box.left) / box.width).toBeCloseTo(
        Number(track.getAttribute("aria-valuenow")) / 100,
        1,
      ),
    );
    await act(() => savePerformancePreferences({ ...defaultPreferences, profile: "lightweight" }));
    expect(getComputedStyle(bar).transitionDuration).toBe("0s");
  });

  it("asks for a new sample on an interval", async () => {
    await page.viewport(1280, 800);
    using _timers = fakeTimers();
    await using _screen = await render(<Footer />);
    await act(() => vi.advanceTimersByTime(RESOURCE_METER_POLL_MS * 2));
    expect(state.refresh).toHaveBeenCalledTimes(2);
  });

  it("pauses polling while collapsed and samples immediately on reopen", async () => {
    await page.viewport(1280, 800);
    using _timers = fakeTimers();
    await using screen = await render(<Footer />);
    const trigger = screen.container.querySelector<HTMLButtonElement>('[data-sidebar="trigger"]');
    expect(trigger?.getAttribute("aria-pressed")).toBe("true");
    await act(() => trigger?.click());
    expect(trigger?.getAttribute("aria-pressed")).toBe("false");
    await act(() => vi.advanceTimersByTime(30_000));
    expect(state.refresh).not.toHaveBeenCalled();
    await act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(state.refresh).not.toHaveBeenCalled();

    await act(() => trigger?.click());
    expect(state.refresh).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTime(RESOURCE_METER_POLL_MS));
    expect(state.refresh).toHaveBeenCalledTimes(2);
  });

  it("renders nothing when the machine cannot report resources", async () => {
    state.data = null;
    state.error = "Host resource monitoring isn't available.";
    await using screen = await render(<Footer />);
    expect(screen.container.querySelector("[data-resource-meters]")).toBeNull();
  });

  it("does not name the machine while there is only one", async () => {
    await using screen = await render(<Footer />);
    expect(screen.container.querySelector("[data-resource-meters-machine]")).toBeNull();
  });

  it("follows the open thread's machine and samples no other", async () => {
    state.machines = [LAPTOP, SERVER];
    state.threadEnvironmentId = "env-remote";
    await using screen = await render(<Footer />);
    const group = screen.container.querySelector("[data-resource-meters]");
    expect(group?.textContent).toContain("Build server");
    expect(new Set(state.sampled)).toEqual(new Set(["env-remote"]));
  });

  it("lists every machine, pins the picked one and goes back to following", async () => {
    state.machines = [LAPTOP, SERVER];
    await using screen = await render(<Footer />);
    await screen.getByRole("button", { name: "System resources of Laptop" }).click();
    await expect.element(page.getByRole("menuitemradio", { name: /Laptop/ })).toBeVisible();
    await page.getByRole("menuitemradio", { name: /Build server/ }).click();
    const trigger = screen.getByRole("button", { name: "System resources of Build server" });
    await expect.element(trigger).toBeVisible();
    expect(localStorage.getItem(RESOURCE_METER_MACHINE_KEY)).toBe('"env-remote"');

    await trigger.click();
    await page.getByRole("menuitemradio", { name: "Follow the open thread" }).click();
    await expect
      .element(screen.getByRole("button", { name: "System resources of Laptop" }))
      .toBeVisible();
  });

  it("says a disconnected machine is offline instead of showing old readings", async () => {
    state.machines = [LAPTOP, { ...SERVER, connectionState: "offline" }];
    state.threadEnvironmentId = "env-remote";
    await using screen = await render(<Footer />);
    const group = screen.container.querySelector("[data-resource-meters]");
    expect(group?.textContent).toContain("Offline");
    expect(group?.textContent).not.toContain("18%");
    expect(state.sampled).toEqual([]);
  });

  it("keeps the machine list reachable when the machine cannot report resources", async () => {
    state.machines = [LAPTOP, SERVER];
    state.data = null;
    state.error = "Host resource monitoring isn't available.";
    await using screen = await render(<Footer />);
    const group = screen.container.querySelector("[data-resource-meters]");
    expect(group?.textContent).toContain("Unavailable");
  });
});
