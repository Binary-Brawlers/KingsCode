/**
 * Builds the agent graph: a thread's whole subagent tree, from its top agent down through
 * subagents of subagents, with each agent's live status, task, outcome and background work.
 * It reads only the thread shells and loaded projections the client already has, so drawing
 * the graph never subscribes to each child thread.
 */
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@kingscode/contracts";
import * as DateTime from "effect/DateTime";

import type { ThreadStructure } from "./models.ts";
import type { RuntimeSubagentStatus } from "./subagentRuntime.ts";

export interface AgentGraphTiming {
  readonly status: RuntimeSubagentStatus;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export interface AgentGraphNode {
  /** Unique within the graph: the thread id, or the task id for a task with no thread here. */
  readonly key: string;
  /** Null for a task delegated to a linked environment, which holds its thread. */
  readonly threadId: ThreadId | null;
  readonly thread: OrchestrationV2ThreadShell | null;
  /** The delegation record from the parent's projection, when the client has it loaded. */
  readonly subagent: OrchestrationV2Subagent | null;
  readonly remoteChild: OrchestrationV2RemoteTaskChild | null;
  readonly depth: number;
  readonly title: string | null;
  readonly status: string | null;
  /** Run timing for the elapsed label; null when the agent never started. */
  readonly timing: AgentGraphTiming | null;
  /** The task the agent was given, when known. */
  readonly prompt: string | null;
  /** What it reported: its result once it settles, else its latest progress or reply. */
  readonly outcome: string | null;
  readonly error: string | null;
  /** Commands, monitors and other work it left running, without its own subagents. */
  readonly backgroundTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly children: ReadonlyArray<AgentGraphNode>;
}

type GraphProjection = Pick<ThreadStructure, "thread" | "subagents">;

const isSubagentChild = (thread: OrchestrationV2ThreadShell) =>
  thread.lineage.relationshipToParent === "subagent" && thread.lineage.sideChat !== true;

const createdAtMillis = (thread: OrchestrationV2ThreadShell | null): number => {
  const createdAt: unknown = thread?.createdAt;
  return DateTime.isDateTime(createdAt)
    ? DateTime.toEpochMillis(createdAt)
    : Number.POSITIVE_INFINITY;
};

/** Working now, counting a run that is still starting up or queued. */
export const isAgentGraphStatusActive = (status: string | null): boolean =>
  status !== null &&
  ["preparing", "starting", "queued", "pending", "running", "waiting"].includes(status);

const isoOrNull = (value: DateTime.Utc | null | undefined) =>
  value ? DateTime.formatIso(value) : null;

/**
 * The top agent of the subagent tree `threadId` belongs to: the first thread up its subagent
 * lineage that was not itself delegated. A parent the client has no shell for ends the walk.
 */
export function resolveAgentGraphRootThreadId(
  threadId: ThreadId,
  threads: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id" | "lineage">>,
): ThreadId {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const visited = new Set<ThreadId>([threadId]);
  let current = threadId;
  for (;;) {
    const lineage = byId.get(current)?.lineage;
    const parentThreadId = lineage?.parentThreadId ?? null;
    if (
      lineage?.relationshipToParent !== "subagent" ||
      parentThreadId === null ||
      visited.has(parentThreadId)
    ) {
      return current;
    }
    visited.add(parentThreadId);
    current = parentThreadId;
  }
}

function nodeStatus(
  thread: OrchestrationV2ThreadShell | null,
  subagent: OrchestrationV2Subagent | null,
): string | null {
  // Same precedence as the lineage rows: a live run wins, then a newer run of the child
  // thread over the delegation record, which only tracks the delegated task.
  const status =
    thread?.activityRunStatus ??
    (subagent === null
      ? (thread?.status ?? null)
      : thread?.latestRunId != null && !isOrchestrationV2WorkActive(subagent.status)
        ? thread.status
        : subagent.status);
  return status === "rolled_back" ? "interrupted" : status;
}

function toRuntimeStatus(status: string): RuntimeSubagentStatus {
  switch (status) {
    case "preparing":
    case "starting":
    case "queued":
    case "pending":
      return "pending";
    case "running":
    case "waiting":
    case "idle":
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return status;
    case "error":
      return "failed";
    default:
      return "idle";
  }
}

function nodeTiming(
  thread: OrchestrationV2ThreadShell | null,
  subagent: OrchestrationV2Subagent | null,
  rawStatus: string | null,
): AgentGraphTiming | null {
  if (rawStatus === null) return null;
  const status = toRuntimeStatus(rawStatus);
  if (thread?.activityRunStatus) {
    return { status, startedAt: isoOrNull(thread.activityRunStartedAt), completedAt: null };
  }
  if (subagent !== null && (thread?.latestRunId == null || isAgentGraphStatusActive(rawStatus))) {
    return {
      status,
      startedAt: isoOrNull(subagent.startedAt),
      completedAt: isoOrNull(subagent.completedAt),
    };
  }
  if (!thread?.latestRunStartedAt) return null;
  return {
    status,
    startedAt: isoOrNull(thread.latestRunStartedAt),
    completedAt: isoOrNull(thread.latestRunCompletedAt),
  };
}

function nodeOutcome(
  thread: OrchestrationV2ThreadShell | null,
  subagent: OrchestrationV2Subagent | null,
  status: string | null,
): string | null {
  const reported = isAgentGraphStatusActive(status) ? subagent?.progress : subagent?.result;
  if (reported) return reported;
  // Threads the client has no delegation record for still carry their latest reply.
  const latest = thread?.latestVisibleMessage;
  return latest?.role === "assistant" && latest.text.trim() !== "" ? latest.text : null;
}

/**
 * Builds the subagent tree under `rootThreadId`. Children come from two sources, merged per
 * thread: child shells whose lineage names the parent, and the delegation records in any loaded
 * parent projection (`projections`), which also cover idle children left out of the shell list
 * and tasks delegated to linked environments. Children keep delegation order, then creation order.
 */
export function deriveAgentGraph(input: {
  readonly rootThreadId: ThreadId;
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly projections: ReadonlyArray<GraphProjection | null>;
}): AgentGraphNode {
  const threadsById = new Map<ThreadId, OrchestrationV2ThreadShell>();
  const childShellsByParent = new Map<ThreadId, OrchestrationV2ThreadShell[]>();
  for (const thread of input.threads) {
    // Callers list the most authoritative shell first.
    if (threadsById.has(thread.id)) continue;
    threadsById.set(thread.id, thread);
    const parentThreadId = thread.lineage.parentThreadId;
    if (parentThreadId === null || !isSubagentChild(thread)) continue;
    const siblings = childShellsByParent.get(parentThreadId) ?? [];
    siblings.push(thread);
    childShellsByParent.set(parentThreadId, siblings);
  }
  const subagentsByOwner = new Map<ThreadId, ReadonlyArray<OrchestrationV2Subagent>>();
  for (const projection of input.projections) {
    if (projection !== null && !subagentsByOwner.has(projection.thread.id)) {
      subagentsByOwner.set(projection.thread.id, projection.subagents);
    }
  }

  const visited = new Set<ThreadId>();
  const build = (
    threadId: ThreadId | null,
    subagent: OrchestrationV2Subagent | null,
    depth: number,
  ): AgentGraphNode => {
    const thread = threadId === null ? null : (threadsById.get(threadId) ?? null);
    const remoteChild = subagent?.remoteChild ?? null;
    const status = nodeStatus(thread, subagent);
    const children: AgentGraphNode[] = [];
    if (threadId !== null && !visited.has(threadId)) {
      visited.add(threadId);
      const seen = new Set<string>();
      for (const record of subagentsByOwner.get(threadId) ?? []) {
        const childKey = record.childThreadId ?? (record.remoteChild ? record.id : null);
        if (childKey === null || seen.has(childKey)) continue;
        seen.add(childKey);
        children.push(build(record.childThreadId, record, depth + 1));
      }
      const unrecorded = (childShellsByParent.get(threadId) ?? [])
        .filter((child) => !seen.has(child.id))
        .sort((left, right) => createdAtMillis(left) - createdAtMillis(right));
      for (const child of unrecorded) {
        children.push(build(child.id, null, depth + 1));
      }
    }
    return {
      key: threadId ?? subagent?.id ?? "",
      threadId,
      thread,
      subagent,
      remoteChild,
      depth,
      title: thread?.title ?? subagent?.title ?? null,
      status,
      timing: nodeTiming(thread, subagent, status),
      prompt: subagent?.prompt.trim() || null,
      outcome: nodeOutcome(thread, subagent, status),
      error: status === "failed" || status === "error" ? (thread?.lastError ?? null) : null,
      backgroundTasks: (thread?.pendingBackgroundTasks ?? []).filter(
        (task) => task.kind !== "subagent",
      ),
      children,
    };
  };
  return build(input.rootThreadId, null, 0);
}

/** Every agent below the root, and how many of them are working now. */
export function countAgentGraph(root: AgentGraphNode): {
  readonly agents: number;
  readonly active: number;
} {
  let agents = 0;
  let active = 0;
  const visit = (node: AgentGraphNode) => {
    for (const child of node.children) {
      agents += 1;
      if (isAgentGraphStatusActive(child.status)) active += 1;
      visit(child);
    }
  };
  visit(root);
  return { agents, active };
}
