import { threadGroupName } from "@kingscode/client-runtime/state/thread-groups";
import {
  type EnvironmentThreadShell,
  threadRuntimeCanArchive,
} from "@kingscode/client-runtime/state/models";
import type { OrchestrationV2Run, ThreadGroup } from "@kingscode/contracts";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { randomUUID } from "./utils";

/** Marks the groups made by sending one task to several models. */
const COMPARISON_GROUP_PREFIX = "compare-";

export function isComparisonGroup(group: Pick<ThreadGroup, "id">): boolean {
  return group.id.startsWith(COMPARISON_GROUP_PREFIX);
}

/**
 * The group the threads of a multiple-model send start in. `unfinished` is the group of an
 * earlier send of the same task, some of whose models failed.
 */
export function comparisonGroupForSend(input: {
  readonly title: string;
  readonly modelCount: number;
  readonly unfinished: ThreadGroup | null;
}): ThreadGroup | undefined {
  if (input.unfinished) return input.unfinished;
  if (input.modelCount < 2) return undefined;
  return {
    id: `${COMPARISON_GROUP_PREFIX}${randomUUID()}`,
    name: threadGroupName(input.title) ?? m(msg("Model comparison")),
  };
}

type ComparedThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "group" | "archivedAt" | "runtime"
>;

/** The threads the compare page of a group shows. Only groups made for a comparison have one. */
export function comparedThreads<T extends ComparedThread>(
  threads: ReadonlyArray<T>,
  groupId: string,
): T[] {
  if (!isComparisonGroup({ id: groupId })) return [];
  return threads.filter((thread) => thread.group?.id === groupId && thread.archivedAt === null);
}

/** Whether a thread has work under way or held, so keeping another one must wait for it. */
export function comparedThreadIsBusy(thread: Pick<ComparedThread, "runtime">): boolean {
  const status = thread.runtime?.status;
  return status === "waiting" || status === "queued" || !threadRuntimeCanArchive(thread.runtime);
}

/**
 * The threads to archive once Keep is confirmed. `confirmed` are the threads the dialog named and
 * `current` the ones in the comparison now, since threads can move or start working meanwhile.
 * Null when nothing may be archived.
 */
export function threadsToArchive<T extends ComparedThread>(input: {
  readonly kept: ComparedThread;
  readonly confirmed: ReadonlyArray<ComparedThread>;
  readonly current: ReadonlyArray<T>;
}): T[] | null {
  const find = (thread: ComparedThread) =>
    input.current.find(
      (entry) => entry.id === thread.id && entry.environmentId === thread.environmentId,
    );
  if (!find(input.kept)) return null;
  const others = input.confirmed.flatMap((thread) => find(thread) ?? []);
  return others.some(comparedThreadIsBusy) ? null : others;
}

type ComparedRun = Pick<
  OrchestrationV2Run,
  "ordinal" | "status" | "startedAt" | "completedAt" | "startCommitSha" | "reportedCostUsd"
>;

export interface ThreadRunTotals {
  /** Time the agent spent on its replies, or null when it is not known. */
  readonly workedMs: number | null;
  readonly costUsd: number | null;
  /** The commit to count the thread's changes from. */
  readonly startCommitSha: string | null;
}

const UNKNOWN_TOTALS: ThreadRunTotals = { workedMs: null, costUsd: null, startCommitSha: null };

/** Adds up a thread's replies. A thread whose first replies are not loaded has no totals. */
export function threadRunTotals(runs: ReadonlyArray<ComparedRun>, nowMs: number): ThreadRunTotals {
  const first = runs.find((run) => run.ordinal === 1);
  if (!first) return UNKNOWN_TOTALS;
  // A follow-up still held in the queue has cost nothing yet.
  const replies = runs.filter((run) => run.status !== "queued" || run.startedAt !== null);
  let workedMs: number | null = null;
  for (const run of runs) {
    if (run.startedAt === null) continue;
    const endMs =
      run.completedAt !== null
        ? DateTime.toEpochMillis(run.completedAt)
        : run.status === "running" || run.status === "waiting"
          ? nowMs
          : null;
    if (endMs === null) continue;
    workedMs = (workedMs ?? 0) + Math.max(0, endMs - DateTime.toEpochMillis(run.startedAt));
  }
  return {
    workedMs,
    // Agents differ on whether a later reply's cost includes the earlier ones.
    costUsd: replies.length === 1 ? (first.reportedCostUsd ?? null) : null,
    startCommitSha: first.startCommitSha ?? null,
  };
}
