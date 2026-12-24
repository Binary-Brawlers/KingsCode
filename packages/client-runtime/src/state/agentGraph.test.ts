import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, NodeId, ThreadId } from "@kingscode/contracts";
import * as DateTime from "effect/DateTime";

import { countAgentGraph, deriveAgentGraph, resolveAgentGraphRootThreadId } from "./agentGraph.ts";

const root = ThreadId.make("root");
const child = ThreadId.make("child");
const grandchild = ThreadId.make("grandchild");
const idleChild = ThreadId.make("idle-child");
const sideChat = ThreadId.make("side-chat");

const shell = (
  id: ThreadId,
  parentThreadId: ThreadId | null,
  extra: Record<string, unknown> = {},
  relationshipToParent: "subagent" | "fork" | null = parentThreadId === null ? null : "subagent",
) =>
  ({
    id,
    title: `${id} title`,
    status: "completed",
    activityRunStatus: null,
    latestRunId: null,
    lineage: { parentThreadId, relationshipToParent, rootThreadId: root },
    pendingBackgroundTasks: [],
    latestVisibleMessage: null,
    createdAt: DateTime.makeUnsafe(Date.parse("2026-12-01T00:00:00Z")),
    ...extra,
  }) as never;

const record = (childThreadId: ThreadId | null, extra: Record<string, unknown> = {}) =>
  ({
    id: NodeId.make(`task-${childThreadId ?? "remote"}`),
    childThreadId,
    prompt: `  do ${childThreadId}  `,
    title: `${childThreadId} task`,
    status: "completed",
    result: `${childThreadId} result`,
    progress: undefined,
    startedAt: null,
    completedAt: null,
    ...extra,
  }) as never;

describe("agent graph", () => {
  it("walks up subagent lineage to the top agent, not past a fork", () => {
    const fork = ThreadId.make("fork");
    const threads = [
      shell(fork, null),
      shell(root, fork, {}, "fork"),
      shell(child, root),
      shell(grandchild, child),
    ];
    expect(resolveAgentGraphRootThreadId(grandchild, threads)).toBe(root);
    expect(resolveAgentGraphRootThreadId(root, threads)).toBe(root);
  });

  it("stops at a lineage cycle", () => {
    const threads = [shell(root, child), shell(child, root)];
    expect(resolveAgentGraphRootThreadId(child, threads)).toBe(root);
  });

  it("nests subagents of subagents and merges delegation records with child shells", () => {
    const graph = deriveAgentGraph({
      rootThreadId: root,
      threads: [
        shell(root, null),
        shell(child, root, {
          activityRunStatus: "running",
          activityRunStartedAt: DateTime.makeUnsafe(Date.parse("2026-12-01T00:01:00Z")),
          pendingBackgroundTasks: [
            { taskId: "shell-1", kind: "command", command: "pnpm test" },
            { taskId: "agent-1", kind: "subagent", childThreadId: grandchild },
          ],
        }),
        shell(grandchild, child, {
          latestVisibleMessage: { role: "assistant", text: "Found it" },
        }),
        shell(sideChat, root, {
          lineage: {
            parentThreadId: root,
            relationshipToParent: "fork",
            sideChat: true,
            rootThreadId: root,
          },
        }),
      ],
      // The idle child is absent from the shells; only its record names it.
      projections: [
        { thread: { id: root }, subagents: [record(child), record(idleChild)] } as never,
      ],
    });

    expect(graph.children.map((node) => node.threadId)).toEqual([child, idleChild]);
    const [running, idle] = graph.children;
    expect(running?.status).toBe("running");
    expect(running?.prompt).toBe("do child");
    expect(running?.timing).toEqual({
      status: "running",
      startedAt: "2026-12-01T00:01:00.000Z",
      completedAt: null,
    });
    // Its own subagent is a child node, not background work.
    expect(running?.backgroundTasks.map((task) => task.taskId)).toEqual(["shell-1"]);
    expect(running?.children.map((node) => node.threadId)).toEqual([grandchild]);
    expect(running?.children[0]?.outcome).toBe("Found it");
    expect(running?.children[0]?.depth).toBe(2);
    expect(idle?.thread).toBeNull();
    expect(idle?.title).toBe("idle-child task");
    expect(idle?.outcome).toBe("idle-child result");
    expect(countAgentGraph(graph)).toEqual({ agents: 3, active: 1 });
  });

  it("keeps tasks delegated to a linked environment as leaf nodes", () => {
    const remoteChild = {
      environmentId: EnvironmentId.make("linked"),
      threadId: ThreadId.make("remote-thread"),
      label: "Laptop",
    };
    const graph = deriveAgentGraph({
      rootThreadId: root,
      threads: [shell(root, null)],
      projections: [
        {
          thread: { id: root },
          subagents: [record(null, { remoteChild, status: "running" })],
        } as never,
      ],
    });
    expect(graph.children).toHaveLength(1);
    expect(graph.children[0]).toMatchObject({
      key: "task-remote",
      threadId: null,
      remoteChild,
      status: "running",
      children: [],
    });
  });

  it("shows a newer run of the child thread over a settled delegation record", () => {
    const graph = deriveAgentGraph({
      rootThreadId: root,
      threads: [
        shell(root, null),
        shell(child, root, { latestRunId: "run-2", status: "failed", lastError: "boom" }),
      ],
      projections: [{ thread: { id: root }, subagents: [record(child)] } as never],
    });
    expect(graph.children[0]?.status).toBe("failed");
    expect(graph.children[0]?.error).toBe("boom");
  });
});
