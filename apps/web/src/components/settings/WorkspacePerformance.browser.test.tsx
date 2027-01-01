import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import stylesheet from "~/index.css?inline";
import { WorkspacePerformance } from "./WorkspacePerformance";
import {
  watchPerformancePreferences,
  savePerformancePreferences,
  defaultPreferences,
  getPerformancePolicy,
  updatePowerSource,
} from "../../lib/performancePolicy";

const bridge = vi.hoisted(() => ({ sample: vi.fn(), release: vi.fn() }));
vi.mock(import("../../bridge/tauriNative"), async (original) => ({
  ...(await original()),
  isTauriRuntime: () => true,
}));
vi.mock(import("../../lib/workspacePerformance"), async (original) => ({
  ...(await original()),
  sampleWorkspace: bridge.sample,
  releaseIdleResources: bridge.release,
}));

it("samples only while open and applies device limits without changing active work", async () => {
  await page.viewport(920, 850);
  bridge.release.mockResolvedValue(2);
  bridge.sample.mockResolvedValue({
    availableBytes: 6 * 1024 ** 3,
    totalBytes: 16 * 1024 ** 3,
    processes: [
      { name: "KingsCode", role: "app", pid: 2401, cpuPercent: 1.7, memoryBytes: 190 * 1024 ** 2 },
      { name: "WebKit", role: "webview", pid: 2402, cpuPercent: 2.3, memoryBytes: 168 * 1024 ** 2 },
      { name: "Agent", role: "agent", pid: 2410, cpuPercent: null, memoryBytes: 112 * 1024 ** 2 },
    ],
  });
  const stop = watchPerformancePreferences();
  using _watch = {
    [Symbol.dispose]() {
      savePerformancePreferences(defaultPreferences);
      stop();
    },
  };
  await using screen = await render(
    <>
      <style>{stylesheet}</style>
      <main className="mx-auto max-w-3xl p-6">
        <WorkspacePerformance />
      </main>
    </>,
  );
  expect(bridge.sample).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Open task manager" }));
  await expect.element(screen.getByText("1.7%")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Release idle resources" }));
  await expect.element(screen.getByText(/released 2 idle resources/)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Hide task manager" }));
  await expect.element(screen.getByText("1.7%")).not.toBeInTheDocument();
  updatePowerSource(true);
  await expect.element(screen.getByText("On battery. Saving power now.")).toBeVisible();
  await userEvent.click(screen.getByRole("switch", { name: "Save power on battery" }));
  expect(getPerformancePolicy().savingPower).toBe(false);
  await expect.element(screen.getByText("On battery. Saving power now.")).not.toBeInTheDocument();
  updatePowerSource(false);
  await userEvent.click(screen.getByRole("combobox", { name: "Performance profile" }));
  await userEvent.click(page.getByRole("option", { name: "Lightweight" }));
  expect(getPerformancePolicy().memoryConstrained).toBe(true);
});
