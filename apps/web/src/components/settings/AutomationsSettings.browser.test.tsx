import type { AutomationListResult } from "@kingscode/protocol";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "../../index.css";
import { AutomationsSettings } from "./AutomationsSettings";

vi.mock("@kingscode/client/daemonBootstrap", async (original) => ({
  ...(await original<typeof import("@kingscode/client/daemonBootstrap")>()),
  isKingsCodeDaemonActive: () => true,
}));
vi.mock("../../client/webDaemonClient", async (original) => ({
  ...(await original<typeof import("../../client/webDaemonClient")>()),
  getKingsCodeDaemonClient: () => ({
    subscribeTopic: () => () => {},
    request: async (method: string) =>
      method === "automations.subscribe" ? snapshot : { projects: [], tasks: [] },
  }),
}));

const startedAt = new Date(Date.now() - 330_000).toISOString();
const snapshot: AutomationListResult = {
  automations: [
    {
      id: "one",
      projectId: null,
      name: "Review changes",
      enabled: true,
      trigger: { type: "manual" },
      conditions: [],
      actions: [],
      maxIterations: null,
      consecutiveFailures: 0,
      runCount: 1,
      createdAt: startedAt,
      updatedAt: startedAt,
    },
  ],
  runs: [
    {
      id: "run",
      automationId: "one",
      status: "succeeded",
      triggerEvent: "{}",
      startedAt,
      finishedAt: startedAt,
      detail: null,
    },
  ],
};

it("shows the relative run time in both the summary and expanded history", async () => {
  await using screen = await render(<AutomationsSettings />);
  const summary = screen.getByRole("button", { name: /last 5m ago/ });
  await expect.element(summary).toBeVisible();
  await userEvent.click(summary);
  await expect.element(screen.getByText("5m ago", { exact: true })).toBeVisible();
});
