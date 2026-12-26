import {
  ThreadId,
  type WorktreeSetupSnapshot,
  type WorktreeSetupStage,
} from "@kingscode/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { WorktreeSetupCard, WorktreeSetupHeader } from "./WorktreeSetupCard";

const stage = (
  id: WorktreeSetupStage["id"],
  status: WorktreeSetupStage["status"],
  percent: number | null = null,
): WorktreeSetupStage => ({
  id,
  status,
  startedAt: status === "pending" ? null : "2026-01-01T00:00:00.000Z",
  endedAt: status === "done" ? "2026-01-01T00:00:01.200Z" : null,
  percent,
  detail: null,
  tail: [],
});

const snapshot = (stages: WorktreeSetupStage[]): WorktreeSetupSnapshot => ({
  threadId: ThreadId.make("thread-setup"),
  phase: "running",
  startedAt: new Date().toISOString(),
  endedAt: null,
  branch: "feature",
  baseRef: "main",
  worktreePath: null,
  setupScript: null,
  stages,
  error: null,
  sequence: 1,
});

function Setup({ value }: { value: WorktreeSetupSnapshot }) {
  return (
    <div className="w-[640px] bg-background p-4">
      <WorktreeSetupHeader snapshot={value} />
      <WorktreeSetupCard
        snapshot={value}
        onCancel={vi.fn()}
        onWorkLocally={null}
        onOpenTerminal={null}
      />
    </div>
  );
}

it("shows live checkout progress and offers Cancel until the agent takes over", async () => {
  await using screen = await render(
    <Setup
      value={snapshot([
        stage("fetch", "done"),
        stage("checkout", "running", 42),
        stage("setup-script", "pending"),
        stage("agent", "pending"),
      ])}
    />,
  );
  await expect.element(screen.getByText("Step 2 of 4")).toBeVisible();
  await expect.element(screen.getByText("42%")).toBeVisible();
  await expect.element(screen.getByText("Start agent")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();

  await screen.rerender(
    <Setup
      value={snapshot([
        stage("fetch", "done"),
        stage("checkout", "done"),
        stage("setup-script", "done"),
        stage("agent", "running"),
      ])}
    />,
  );
  await expect.element(screen.getByText("Step 4 of 4")).toBeVisible();
  expect(screen.getByRole("button", { name: "Cancel" }).query()).toBeNull();
});
