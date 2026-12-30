import type { Bot, BotItem, BotRun, BotSchedule } from "@kingscode/protocol";
import { describe, expect, it } from "vite-plus/test";

import { botMood, botStatusLine, EMPTY_BOT_SUMMARY, type BotSummary } from "./botStatus.logic";

// The status logic reads only these fields, so the fixtures leave the rest out.
function bot(overrides: Partial<Pick<Bot, "paused" | "disabledReason" | "consecutiveFailures">>) {
  return { paused: false, disabledReason: null, consecutiveFailures: 0, ...overrides } as Bot;
}

function run(
  status: BotRun["status"],
  extra: Partial<Pick<BotRun, "usedBackup" | "finishedAt" | "threadId" | "subject">> = {},
): BotRun {
  return { status, usedBackup: false, finishedAt: null, ...extra } as BotRun;
}

function question(): BotItem {
  return { status: "needs_you" } as BotItem;
}

function schedule(enabled: boolean, nextRunAt?: string): BotSchedule {
  return {
    task: {
      enabled,
      schedule: { type: "interval", everyMs: 3_600_000 },
      ...(nextRunAt === undefined ? {} : { nextRunAt }),
    },
  } as BotSchedule;
}

function summary(overrides: Partial<BotSummary>): BotSummary {
  return { ...EMPTY_BOT_SUMMARY, ...overrides };
}

describe("botMood", () => {
  it("prioritizes a pending tool approval over running status", () => {
    const active = summary({ runs: [run("running")], awaitingApproval: true });
    expect(botMood(bot({}), active)).toBe("needs-you");
    expect(botStatusLine(bot({}), active, 0)).toBe("Waiting for your approval");
    expect(botMood(bot({}), { ...active, awaitingApproval: false })).toBe("working");
  });
  it("shows a question asked in the middle of the work as waiting, not working", () => {
    const asking = summary({ runs: [run("running")], awaitingAnswer: true });
    expect(botMood(bot({}), asking)).toBe("needs-you");
    expect(botStatusLine(bot({}), asking, 0)).toBe("Needs your answer");
  });

  it("waits for you while its run stands still for a choice", () => {
    const choice = {
      ...question(),
      question: {
        ask: "Should I retry?",
        options: ["Retry"],
        recommended: null,
        onlyOptions: true,
      },
      links: [{ type: "thread" as const, threadId: "thread-1" }],
    };
    const held = summary({ runs: [run("running", { threadId: "thread-1" })], items: [choice] });
    expect(botMood(bot({}), held)).toBe("needs-you");
    const elsewhere = summary({ runs: [run("running", { threadId: "other" })], items: [choice] });
    expect(botMood(bot({}), elsewhere)).toBe("working");
  });

  const nowMs = Date.parse("2026-12-05T09:05:00.000Z");

  it("shows paused over everything else", () => {
    expect(botMood(bot({ paused: true }), summary({ runs: [run("running")] }))).toBe("paused");
  });

  it("shows working over a waiting question", () => {
    expect(botMood(bot({}), summary({ runs: [run("queued")], items: [question()] }))).toBe(
      "working",
    );
  });

  it("shows backup when an active run switched to a backup model", () => {
    expect(botMood(bot({}), summary({ runs: [run("running", { usedBackup: true })] }))).toBe(
      "backup",
    );
  });

  it("shows a waiting question over a failed run", () => {
    expect(botMood(bot({}), summary({ runs: [run("failed")], items: [question()] }))).toBe(
      "needs-you",
    );
  });

  it("shows failing when the latest run failed", () => {
    expect(botMood(bot({}), summary({ runs: [run("failed"), run("done")] }))).toBe("failing");
  });

  it("shows celebrating or quiet right after a run finishes", () => {
    expect(
      botMood(
        bot({}),
        summary({ runs: [run("done", { finishedAt: "2026-12-05T09:03:00.000Z" })] }),
        nowMs,
      ),
    ).toBe("celebrating");
    expect(
      botMood(
        bot({}),
        summary({ runs: [run("quiet", { finishedAt: "2026-12-05T09:04:00.000Z" })] }),
        nowMs,
      ),
    ).toBe("quiet");
    expect(
      botMood(
        bot({}),
        summary({ runs: [run("done", { finishedAt: "2026-12-05T08:00:00.000Z" })] }),
        nowMs,
      ),
    ).toBe("idle");
  });

  it("is idle otherwise", () => {
    expect(botMood(bot({}), EMPTY_BOT_SUMMARY)).toBe("idle");
  });
});

describe("botStatusLine", () => {
  const nowMs = Date.parse("2026-12-05T09:00:00.000Z");

  it("says why a bot is paused", () => {
    expect(
      botStatusLine(bot({ paused: true, disabledReason: "3 failures" }), EMPTY_BOT_SUMMARY, nowMs),
    ).toBe("Paused: 3 failures");
  });

  it("counts the questions waiting for the owner", () => {
    expect(botStatusLine(bot({}), summary({ items: [question(), question()] }), nowMs)).toBe(
      "Needs 2 answers from you",
    );
  });

  it("names the next run when a schedule is on", () => {
    const line = botStatusLine(
      bot({}),
      summary({ schedules: [schedule(false), schedule(true, "2026-12-05T10:00:00.000Z")] }),
      nowMs,
    );
    expect(line.startsWith("Next: ")).toBe(true);
  });

  it("says what it works on, or how the last work ended", () => {
    expect(
      botStatusLine(bot({}), summary({ runs: [run("running", { usedBackup: true })] }), nowMs),
    ).toBe("Working");
    expect(
      botStatusLine(bot({}), summary({ runs: [run("running", { subject: "Fix the header" })] }), 0),
    ).toBe("Working: Fix the header");
    expect(
      botStatusLine(
        bot({}),
        summary({ runs: [run("quiet", { finishedAt: "2026-12-05T08:59:00.000Z" })] }),
        nowMs,
      ),
    ).toBe("Checked, nothing to report");
  });

  it("is ready to help when nothing wakes it", () => {
    expect(botStatusLine(bot({}), summary({ schedules: [schedule(false)] }), nowMs)).toBe(
      "Ready to help",
    );
  });
});
