import type { OrchestrationV2Run } from "@kingscode/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { comparisonGroupForSend, isComparisonGroup, threadRunTotals } from "./threadComparison";

const run = (overrides: Partial<OrchestrationV2Run>) => ({
  ordinal: 1,
  status: "completed" as const,
  startedAt: DateTime.makeUnsafe(1_000),
  completedAt: DateTime.makeUnsafe(61_000),
  ...overrides,
});

describe("comparisonGroupForSend", () => {
  it("groups only sends to several models", () => {
    const send = { title: "Fix the\nlogin page", unfinished: null };
    const group = comparisonGroupForSend({ ...send, modelCount: 2 });
    expect(group?.name).toBe("Fix the login page");
    expect(group && isComparisonGroup(group)).toBe(true);
    expect(comparisonGroupForSend({ ...send, modelCount: 1 })).toBeUndefined();
  });

  it("puts a retried model with the ones that started, unless the task changed", () => {
    const unfinished = { id: "compare-1", name: "Fix login" };
    expect(comparisonGroupForSend({ title: "Fix login", modelCount: 1, unfinished })).toBe(
      unfinished,
    );
    expect(
      comparisonGroupForSend({ title: "Add search", modelCount: 1, unfinished }),
    ).toBeUndefined();
  });
});

describe("threadRunTotals", () => {
  it("counts a running reply up to now", () => {
    const runs = [run({}), run({ ordinal: 2, status: "running", completedAt: null })];
    expect(threadRunTotals(runs, 31_000).workedMs).toBe(90_000);
  });

  it("gives a cost only for a single reply, since later costs may include earlier ones", () => {
    const first = run({ reportedCostUsd: 0.4, startCommitSha: "abc" });
    expect(threadRunTotals([first], 0)).toEqual({
      workedMs: 60_000,
      costUsd: 0.4,
      startCommitSha: "abc",
    });
    const followUp = run({ ordinal: 2, reportedCostUsd: 0.9 });
    expect(threadRunTotals([first, followUp], 0).costUsd).toBeNull();
  });

  it("has no totals while the first reply is not loaded", () => {
    expect(threadRunTotals([run({ ordinal: 4, reportedCostUsd: 1 })], 0)).toEqual({
      workedMs: null,
      costUsd: null,
      startCommitSha: null,
    });
  });
});
