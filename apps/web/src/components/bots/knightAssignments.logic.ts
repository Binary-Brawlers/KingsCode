import type { BotAssignment, BotAssignmentStep } from "@kingscode/protocol";

export function isAssignmentActive({ status }: BotAssignment): boolean {
  return status === "queued" || status === "running" || status === "needs_you";
}

export function splitAssignments(assignments: ReadonlyArray<BotAssignment>): {
  active: ReadonlyArray<BotAssignment>;
  recent: ReadonlyArray<BotAssignment>;
} {
  const active: BotAssignment[] = [];
  const recent: BotAssignment[] = [];
  for (const assignment of assignments) {
    (isAssignmentActive(assignment) ? active : recent).push(assignment);
  }
  return { active, recent };
}

export function matchAssignmentsForScope(
  assignments: ReadonlyArray<BotAssignment>,
  scopeKey: string,
  threadId?: string | null,
): ReadonlyArray<BotAssignment> {
  return assignments.filter(
    (a) =>
      a.sourceScopeKey === scopeKey ||
      (!!threadId &&
        (a.sourceThreadId === threadId ||
          (!a.sourceThreadId && a.steps.some((step) => step.threadId === threadId)))),
  );
}

export function isSafeHttpUrl(url: string | undefined): boolean {
  return !!url && /^https?:\/\//i.test(url) && URL.canParse(url);
}

export function shortHash(sha256: string | undefined): string | null {
  return sha256?.match(/^[a-f0-9]{8}/i)?.[0] ?? null;
}

export function stepHandoffSource(
  assignment: BotAssignment,
  step: BotAssignmentStep,
): string | null {
  if (step.assignedByBotName) return step.assignedByBotName;
  const depIds =
    step.dependsOnStepIds && step.dependsOnStepIds.length > 0
      ? step.dependsOnStepIds
      : step.dependsOnStepId
        ? [step.dependsOnStepId]
        : [];
  if (depIds.length === 0) return null;
  const names: string[] = [];
  for (const id of depIds) {
    const name = assignment.steps.find((s) => s.id === id)?.botName;
    if (name && !names.includes(name)) names.push(name);
  }
  return names.length > 0 ? names.join(", ") : null;
}

export function formatStepDuration(
  startedAt: string | null | undefined,
  finishedAt: string | null | undefined,
  nowMs: number,
): string | null {
  if (!startedAt) return null;
  const start = Date.parse(startedAt);
  const elapsed = finishedAt == null ? Math.max(0, nowMs - start) : Date.parse(finishedAt) - start;
  if (!Number.isFinite(elapsed) || elapsed < 0) return null;
  const seconds = Math.floor(elapsed / 1000);
  if (seconds < 1) return "<1s";
  if (seconds < 60) return seconds + "s";
  const minutes = Math.floor(seconds / 60);
  const pad = (value: number) => String(value % 60).padStart(2, "0");
  if (minutes < 60) return minutes + "m " + pad(seconds) + "s";
  return Math.floor(minutes / 60) + "h " + pad(minutes) + "m";
}
