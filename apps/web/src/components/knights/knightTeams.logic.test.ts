import type { Bot, BotRun } from "@kingscode/protocol";
import { describe, expect, it } from "vite-plus/test";

import { EMPTY_BOT_SUMMARY } from "../bots/botStatus.logic";
import { knightTeams } from "./knightTeams.logic";

const bots = ["a", "b", "c"].map((id) => ({ id }) as Bot);
const at = (seconds: number) => new Date(1_800_000_000_000 + seconds * 1_000).toISOString();

function teams(runs: Record<string, Partial<BotRun>>) {
  return knightTeams(
    bots,
    new Map(
      Object.entries(runs).map(([botId, run]) => [
        botId,
        {
          ...EMPTY_BOT_SUMMARY,
          runs: [
            {
              id: `run-${botId}`,
              botId,
              threadId: `thread-${botId}`,
              projectId: null,
              subject: null,
              summonedByBotId: null,
              status: "running",
              startedAt: at(0),
              finishedAt: null,
              ...run,
            } as BotRun,
          ],
        },
      ]),
    ),
  );
}

describe("knightTeams", () => {
  it("leaves knights without work away from the table", () => {
    expect(teams({})).toEqual([]);
    expect(teams({ a: { status: "done", finishedAt: at(5) } })).toEqual([]);
  });

  it("gives one working knight a scene of its own", () => {
    expect(teams({ b: {} })).toEqual([["b"]]);
  });

  it("seats knights together for the same project or task, and apart otherwise", () => {
    expect(teams({ a: { projectId: "p" }, b: { projectId: "q" }, c: { projectId: "p" } })).toEqual([
      ["a", "c"],
      ["b"],
    ]);
    expect(teams({ a: { subject: "Plan" }, b: { subject: "Plan" }, c: {} })).toEqual([
      ["a", "b"],
      ["c"],
    ]);
    expect(teams({ a: {}, b: { summonedByBotId: "a" } })).toEqual([["a", "b"]]);
  });

  it("keeps the knight that just passed its part on, and nobody from earlier work", () => {
    const passed = { projectId: "p", subject: "Plan", status: "done" as const, finishedAt: at(10) };
    expect(teams({ a: passed, b: { projectId: "p", subject: "Plan", startedAt: at(11) } })).toEqual(
      [["a", "b"]],
    );
    expect(
      teams({ a: passed, b: { projectId: "p", subject: "Plan", startedAt: at(500) } }),
    ).toEqual([["b"]]);
  });
});
