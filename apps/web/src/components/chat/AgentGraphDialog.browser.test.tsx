import "~/index.css";
import * as DateTime from "effect/DateTime";
import { EnvironmentId, NodeId, ThreadId } from "@kingscode/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  environmentThreads: [] as unknown[],
  projection: null as unknown,
}));

// The dialog's only atom read is the environment's thread shells.
vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => state.environmentThreads) as never,
}));
vi.mock(import("../../state/entities"), () => ({
  useQuietThreadProjection: ((ref: unknown) =>
    ref === null ? null : { projection: state.projection }) as never,
  useHiddenThreadKeys: (() => new Set()) as never,
}));
vi.mock(import("../../state/environments"), () => ({
  useEnvironments: (() => []) as never,
  usePrimaryEnvironment: (() => null) as never,
  useEnvironment: (() => null) as never,
  useEnvironmentProviders: (() => new Map()) as never,
}));
vi.mock(import("../../state/peerLinks"), () => ({
  peerLinkEnvironment: { readThread: {} } as never,
  useLinkedEnvironments: (() => new Map()) as never,
}));
vi.mock(import("../../lib/archivedThreadsState"), () => ({
  useArchivedThreadSnapshots: (() => ({ snapshots: [] })) as never,
}));

import { scopeThreadRef } from "@kingscode/client-runtime/environment";

import { render } from "../../../test/render";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { AgentGraphDialog } from "./AgentGraphDialog";

const environmentId = EnvironmentId.make("local");
const rootId = ThreadId.make("root");
const childId = ThreadId.make("child");
const grandchildId = ThreadId.make("grandchild");
const createdAt = DateTime.makeUnsafe(Date.parse("2026-12-01T00:00:00Z"));

const shell = (
  id: ThreadId,
  title: string,
  parentThreadId: ThreadId | null,
  extra: Record<string, unknown> = {},
) => ({
  id,
  title,
  status: "completed",
  activityRunStatus: null,
  latestRunId: null,
  lineage: {
    parentThreadId,
    relationshipToParent: parentThreadId === null ? null : "subagent",
    rootThreadId: rootId,
  },
  forkedFrom: null,
  pendingBackgroundTasks: [],
  latestVisibleMessage: null,
  createdAt,
  ...extra,
});

function setup() {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  state.environmentThreads = [
    shell(rootId, "Ship the release", null),
    shell(childId, "Run the test suite", rootId, {
      activityRunStatus: "running",
      activityRunStartedAt: createdAt,
      pendingBackgroundTasks: [{ taskId: "shell-1", kind: "command", command: "pnpm test" }],
    }),
    shell(grandchildId, "Read the flaky test", childId, {
      latestVisibleMessage: { role: "assistant", text: "The timeout is too short." },
    }),
  ];
  state.projection = {
    thread: state.environmentThreads[0],
    subagents: [
      {
        id: NodeId.make("task-child"),
        threadId: rootId,
        childThreadId: childId,
        driver: "codex",
        providerInstanceId: "codex",
        prompt: "Run every test and report failures",
        title: "Run the test suite",
        status: "running",
        result: null,
        startedAt: createdAt,
        completedAt: null,
      },
    ],
  };
}

it("shows subagents of subagents with their task, outcome and background work", async () => {
  setup();
  const onOpenChange = vi.fn();
  await using _screen = await render(
    <AgentGraphDialog
      environmentId={environmentId}
      threadId={rootId}
      open
      onOpenChange={onOpenChange}
    />,
  );

  await expect.element(page.getByText("2 agents · 1 working")).toBeVisible();
  await expect.element(page.getByText("Run every test and report failures")).toBeVisible();
  await expect.element(page.getByText("pnpm test")).toBeVisible();
  await expect.element(page.getByText("Read the flaky test")).toBeVisible();
  await expect.element(page.getByText("The timeout is too short.")).toBeVisible();
  await expect.element(page.getByText("This chat")).toBeVisible();

  await page.getByRole("button", { name: "Cards" }).click();
  await expect.element(page.getByText("Read the flaky test")).toBeVisible();

  // A subagent opens beside the chat the graph was opened from, and the graph closes.
  await page.getByRole("button", { name: /Run the test suite/ }).click();
  const panel = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    scopeThreadRef(environmentId, rootId),
  );
  expect(panel).toMatchObject({ isOpen: true, activeSurfaceId: "thread:child" });
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

it("roots the graph at the top agent when opened from a nested subagent", async () => {
  setup();
  state.projection = null;
  await using _screen = await render(
    <AgentGraphDialog
      environmentId={environmentId}
      threadId={grandchildId}
      open
      onOpenChange={() => {}}
    />,
  );

  await expect.element(page.getByText("Ship the release")).toBeVisible();
  await expect.element(page.getByText("2 agents · 1 working")).toBeVisible();
  // Without the top agent's delegation records the nested agent still comes from its shell.
  await expect.element(page.getByText("This chat")).toBeVisible();
});
