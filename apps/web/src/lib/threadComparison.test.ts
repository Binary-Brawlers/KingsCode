import type { EnvironmentThreadShell } from "@kingscode/client-runtime/state/models";
import { EnvironmentId, type OrchestrationV2Run, ThreadId } from "@kingscode/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  comparedThreadIsBusy,
  comparedThreads,
  comparisonGroupForSend,
  isComparisonGroup,
  threadRunTotals,
  threadsToArchive,
} from "./threadComparison";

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

  it("puts a retried model with the ones that started", () => {
    const unfinished = { id: "compare-1", name: "Fix login" };
    expect(comparisonGroupForSend({ title: "Fix login", modelCount: 1, unfinished })).toBe(
      unfinished,
    );
  });
});

describe("keeping one thread", () => {
  type Shell = Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "group" | "archivedAt" | "runtime"
  >;
  const thread = (id: string, overrides: Partial<Shell> = {}): Shell => ({
    environmentId: EnvironmentId.make("env"),
    id: ThreadId.make(id),
    group: { id: "compare-1", name: "Fix login" },
    archivedAt: null,
    runtime: null,
    ...overrides,
  });
  const working = (status: "running" | "waiting" | "queued") => ({
    runtime: { status, activeRunId: null } as Shell["runtime"],
  });
  const [a, b, c] = [thread("a"), thread("b"), thread("c")] as const;

  it("never compares an ordinary group", () => {
    const ordinary = thread("d", { group: { id: "group-1", name: "Work" } });
    expect(comparedThreads([ordinary], "group-1")).toEqual([]);
    expect(comparedThreads([a, ordinary], "compare-1")).toEqual([a]);
  });

  it("waits for threads that are working, waiting or queued", () => {
    expect(comparedThreadIsBusy(a)).toBe(false);
    for (const status of ["running", "waiting", "queued"] as const)
      expect(comparedThreadIsBusy(working(status))).toBe(true);
  });

  it("archives only confirmed threads that are still in the comparison", () => {
    const current = [a, c, thread("joined-later")];
    expect(threadsToArchive({ kept: a, confirmed: [b, c], current })).toEqual([c]);
  });

  it("archives nothing once another thread started working or the kept one left", () => {
    const busy = thread("b", working("running"));
    expect(threadsToArchive({ kept: a, confirmed: [b, c], current: [a, busy, c] })).toBeNull();
    expect(threadsToArchive({ kept: a, confirmed: [b, c], current: [b, c] })).toBeNull();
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
    const held = run({ ordinal: 2, status: "queued", startedAt: null, completedAt: null });
    expect(threadRunTotals([first, held], 0).costUsd).toBe(0.4);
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
