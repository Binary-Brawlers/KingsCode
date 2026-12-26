import { threadGroupName } from "@kingscode/client-runtime/state/thread-groups";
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
 * earlier send some of whose models failed: sending the same task again joins it.
 */
export function comparisonGroupForSend(input: {
  readonly title: string;
  readonly modelCount: number;
  readonly unfinished: ThreadGroup | null;
}): ThreadGroup | undefined {
  const name = threadGroupName(input.title) ?? m(msg("Model comparison"));
  if (input.unfinished?.name === name) return input.unfinished;
  if (input.modelCount < 2) return undefined;
  return { id: `${COMPARISON_GROUP_PREFIX}${randomUUID()}`, name };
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
    costUsd: runs.length === 1 ? (first.reportedCostUsd ?? null) : null,
    startCommitSha: first.startCommitSha ?? null,
  };
}
