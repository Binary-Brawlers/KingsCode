import type { OrchestrationV2Run, WorktreeSetupSnapshot } from "@kingscode/contracts";

export function resolveVisibleWorktreeSetup(input: {
  live: WorktreeSetupSnapshot | null;
  recorded: WorktreeSetupSnapshot | null;
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "startedAt">>;
  followUpSent: boolean;
}): WorktreeSetupSnapshot | null {
  const snapshot =
    input.live && (!input.recorded || input.live.sequence >= input.recorded.sequence)
      ? input.live
      : input.recorded;
  if (!snapshot) return null;
  if (snapshot.phase === "running") return snapshot;
  if (input.followUpSent) return null;
  if (snapshot.phase !== "done") return snapshot;
  if (!input.runs.some((run) => run.startedAt !== null)) return snapshot;
  return snapshot.stages.some((stage) => stage.status === "failed") ? snapshot : null;
}

export function worktreeSetupAgentStarted(snapshot: WorktreeSetupSnapshot): boolean {
  return snapshot.stages.some((stage) => stage.id === "agent" && stage.status === "done");
}

/** Which step setup is on and how full its progress is, or null while it has no steps. */
export function worktreeSetupProgress(
  snapshot: Pick<WorktreeSetupSnapshot, "stages">,
): { readonly step: number; readonly total: number; readonly fraction: number } | null {
  const total = snapshot.stages.length;
  if (total === 0) return null;
  let finished = 0;
  let partial = 0;
  for (const stage of snapshot.stages) {
    if (stage.status === "running") partial += (stage.percent ?? 0) / 100;
    else if (stage.status !== "pending") finished += 1;
  }
  return {
    step: Math.min(finished + 1, total),
    total,
    fraction: Math.min((finished + partial) / total, 1),
  };
}

/** Setup can be cancelled while a step runs, up to the point where the agent takes over. */
export function canCancelWorktreeSetup(
  snapshot: Pick<WorktreeSetupSnapshot, "phase" | "stages">,
): boolean {
  return (
    snapshot.phase === "running" &&
    snapshot.stages.some((stage) => stage.status === "running" && stage.id !== "agent")
  );
}

/** Whether creating a thread failed only because the user cancelled its worktree setup. */
export function wasWorktreeSetupCancelled(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "worktree_setup_cancelled";
}
