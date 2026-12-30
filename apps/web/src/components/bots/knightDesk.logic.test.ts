import type { Bot, BotMessage, BotRun } from "@kingscode/protocol";
import { describe, expect, it } from "vite-plus/test";

import type { KnightActivity } from "../knights/knightState.logic";
import { type BotSummary, EMPTY_BOT_SUMMARY } from "./botStatus.logic";
import { exampleTasks, knightDesk, plainText, workingWith } from "./knightDesk.logic";

const NOW = Date.parse("2026-12-30T10:00:00.000Z");

// The page reads only these fields, so the fixtures leave the rest out.
function knight(id: string, overrides: Partial<Bot> = {}): Bot {
  return {
    id,
    name: id,
    paused: false,
    disabledReason: null,
    consecutiveFailures: 0,
    purpose: "",
    ...overrides,
  } as Bot;
}
function working(botId: string, overrides: Partial<BotRun> = {}): BotSummary {
  const run = {
    id: `${botId}-run`,
    botId,
    status: "running",
    subject: "Fix the header",
    summonedByBotId: null,
    finishedAt: null,
    ...overrides,
  } as BotRun;
  return { ...EMPTY_BOT_SUMMARY, runs: [run] };
}
const desk = (summary: BotSummary, activity: KnightActivity, bot = knight("Rowan")) =>
  knightDesk({ bot, summary, activity, companions: [], nowMs: NOW });

describe("knightDesk", () => {
  it("names the work the chat shows, and the task", () => {
    expect(desk(working("Rowan"), "Searching")).toMatchObject({
      doing: "Researching",
      about: "Fix the header",
      next: "open-chat",
    });
    expect(desk(working("Rowan"), "Writing").doing).toBe("Writing");
    expect(desk(working("Rowan", { status: "queued" }), "Writing").doing).toBe("Getting ready");
  });

  it("never looks busy while it waits for you", () => {
    const approval = desk({ ...working("Rowan"), awaitingApproval: true }, "Thinking");
    expect(approval).toMatchObject({ doing: "Waiting for your approval", tone: "attention" });
    const question = desk({ ...working("Rowan"), awaitingAnswer: true }, "Thinking");
    expect(question).toMatchObject({ doing: "Needs your answer", next: "answer" });
  });

  it("explains why work stopped without the agent's own terms", () => {
    const stopped = working("Rowan", { status: "failed", error: "the agent's turn failed" });
    expect(desk(stopped, "Error").about).toBe("Its model could not finish");
  });

  it("says what went wrong and offers a way on", () => {
    const failed = desk(working("Rowan", { status: "failed", error: "No model" }), "Error");
    expect(failed).toMatchObject({ tone: "trouble", about: "No model", next: "see-problem" });
    expect(desk(EMPTY_BOT_SUMMARY, "Sleep", knight("Rowan", { paused: true })).next).toBe("resume");
    expect(desk(EMPTY_BOT_SUMMARY, "Idle")).toMatchObject({
      doing: "Ready to help",
      next: "give-work",
    });
  });
});

describe("workingWith", () => {
  it("finds both sides of a hand-over while both work", () => {
    const team = [knight("Rowan"), knight("Wren"), knight("Alder")];
    const summaries = new Map([
      ["Rowan", working("Rowan")],
      ["Wren", working("Wren", { summonedByBotId: "Rowan" })],
      ["Alder", working("Alder", { summonedByBotId: "Rowan", status: "done" })],
    ]);
    const names = team.map((bot) => workingWith(bot, team, summaries));
    expect(names).toEqual([["Wren"], ["Rowan"], []]);
  });
});

describe("workingWith messages", () => {
  it("counts a message sent during this work, on both sides", () => {
    const team = [knight("Rowan"), knight("Wren")];
    const summaries = new Map([
      ["Rowan", working("Rowan", { threadId: "a" })],
      ["Wren", working("Wren", { threadId: "b" })],
    ]);
    const message = { fromThreadId: "a", fromBotId: "Rowan", toBotId: "Wren" } as BotMessage;
    expect(team.map((bot) => workingWith(bot, team, summaries))).toEqual([[], []]);
    expect(team.map((bot) => workingWith(bot, team, summaries, [message]))).toEqual([
      ["Wren"],
      ["Rowan"],
    ]);
  });
});

describe("exampleTasks", () => {
  it("fits the knight's job, or suits anyone", () => {
    expect(exampleTasks({ purpose: "Writes the docs" })[0]).toContain("guide");
    expect(exampleTasks({ purpose: "Helps out" })[0]).toContain("Introduce yourself");
  });
});

describe("plainText", () => {
  it("turns a report into plain words", () => {
    expect(
      plainText("# Report\n\n- **Done:** see `a.md`\n1. [Guide](https://x.test)\n\n```sh\nls\n```"),
    ).toBe("Report Done: see a.md Guide ls");
  });
});
