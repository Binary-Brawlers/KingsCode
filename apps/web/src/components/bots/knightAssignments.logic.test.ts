import type { BotAssignment, BotAssignmentStep } from "@kingscode/protocol";
import { expect, it } from "vite-plus/test";
import {
  formatStepDuration,
  isSafeHttpUrl,
  leadWaitsForTeam,
  matchAssignmentsForScope,
  shortHash,
  splitAssignments,
  stepHandoffSource,
} from "./knightAssignments.logic";

function assignment(status: BotAssignment["status"]): BotAssignment {
  return {
    id: status,
    status,
    mode: "ordered",
    title: "Review",
    brief: "Review",
    steps: [],
    artifacts: [],
    autoResumeLead: false,
    createdAt: "",
    updatedAt: "",
  };
}

it("stops waiting for the team once the last contributor finishes", () => {
  const a = { ...assignment("running"), leadBotId: "lead" };
  a.steps.push({ botId: "worker", status: "needs_you" } as BotAssignmentStep);
  expect(leadWaitsForTeam(a)).toBe(true);
  expect(leadWaitsForTeam({ ...a, status: "cancelled" })).toBe(false);
  expect(leadWaitsForTeam({ ...a, steps: a.steps.map((s) => ({ ...s, status: "done" })) })).toBe(
    false,
  );
});

it("preserves daemon order within active and recent assignments", () => {
  const active = [assignment("running"), assignment("needs_you"), assignment("queued")];
  const recent = [assignment("failed"), assignment("done"), assignment("cancelled")];
  expect(splitAssignments([active[0]!, ...recent, ...active.slice(1)])).toEqual({ active, recent });
});

it("matches a draft scope or its saved thread without matching missing thread ids", () => {
  const scoped = { ...assignment("done"), sourceScopeKey: "draft" };
  const saved = { ...assignment("running"), sourceThreadId: "chat" };
  const hosted = { ...scoped, steps: [{ threadId: "host" } as BotAssignmentStep] };
  expect(matchAssignmentsForScope([hosted], "new-scope", "host")).toEqual([hosted]);
  const all = [scoped, saved, assignment("queued")];
  expect(matchAssignmentsForScope(all, "draft", "chat")).toEqual([scoped, saved]);
  expect(matchAssignmentsForScope(all, "draft")).toEqual([scoped]);
  expect(matchAssignmentsForScope(all, "elsewhere", null)).toEqual([]);
});

it("only opens absolute HTTP(S) links", () => {
  for (const url of ["https://example.org", "HTTP://localhost:123"])
    expect(isSafeHttpUrl(url)).toBe(true);
  for (const url of [
    undefined,
    "//example.org",
    "javascript:alert(1)",
    "file:///tmp/a",
    "https://",
  ])
    expect(isSafeHttpUrl(url)).toBe(false);
});

it("uses the leading eight hex digits for evidence", () => {
  expect(shortHash("aBcD1234fedc")).toBe("aBcD1234");
  expect(shortHash("invalid!")).toBeNull();
  expect(shortHash(undefined)).toBeNull();
});

it("shows all report producers before falling back to the assigning knight", () => {
  const a = assignment("running");
  const producer: BotAssignmentStep = {
    id: "one",
    assignmentId: a.id,
    seq: 1,
    botId: "bot",
    botName: "Ada",
    botSlug: "ada",
    instructions: "",
    status: "done",
    deliveryState: "completed",
    notifyParentOnComplete: false,
    useWorktree: false,
    createdAt: "",
    updatedAt: "",
  };
  a.steps.push(producer);
  const next = { ...producer, id: "two", dependsOnStepId: "one" };
  expect(stepHandoffSource(a, producer)).toBeNull();
  expect(stepHandoffSource(a, next)).toBe("Ada");
  expect(stepHandoffSource(a, { ...next, assignedByBotName: "Grace" })).toBe("Ada");
  a.steps.push({ ...producer, id: "other", botName: "Lee" });
  expect(
    stepHandoffSource(a, {
      ...next,
      assignedByBotName: "Grace",
      dependsOnStepIds: ["one", "other"],
    }),
  ).toBe("Ada, Lee");
  expect(stepHandoffSource(a, { ...next, dependsOnStepId: "missing" })).toBeNull();
});

it("formats live and finished durations, clamping only a live clock skew", () => {
  const start = new Date(0).toISOString();
  expect(formatStepDuration(undefined, undefined, 0)).toBeNull();
  expect(formatStepDuration("bad", null, 0)).toBeNull();
  expect(formatStepDuration(start, "bad", 0)).toBeNull();
  expect(formatStepDuration(start, new Date(-1).toISOString(), 0)).toBeNull();
  expect(formatStepDuration(start, null, -1)).toBe("<1s");
  expect(formatStepDuration(start, undefined, 999)).toBe("<1s");
  expect(formatStepDuration(start, null, 12999)).toBe("12s");
  expect(formatStepDuration(start, new Date(125000).toISOString(), 0)).toBe("2m 05s");
  expect(formatStepDuration(start, null, 3840000)).toBe("1h 04m");
});
