import type { BotRun, BotThreadWork } from "@kingscode/protocol";
import { describe, expect, it } from "vite-plus/test";

import { groupKnightWork, placeKnightWork } from "./knightWork.logic";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

const at = (seconds: number) => new Date(1_800_000_000_000 + seconds * 1_000).toISOString();

function work(botId: string, seconds: number, asked: string | null, summonedBy?: string) {
  return {
    run: {
      id: `${botId}-${seconds}`,
      botId,
      startedAt: at(seconds),
      finishedAt: null,
      summonedByBotId: summonedBy ?? null,
    } as BotRun,
    asked,
    report: null,
  } satisfies BotThreadWork;
}

const message = (id: string, role: "user" | "assistant", text: string, seconds: number) =>
  ({ kind: "message", id, createdAt: at(seconds), message: { role, text } }) as MessagesTimelineRow;

describe("knight work in a thread", () => {
  it("shows a request once, with everybody who worked on it", () => {
    const groups = groupKnightWork([
      work("a", 0, "Plan it"),
      work("b", 0, "Plan it"),
      work("c", 5, null, "a"),
      work("a", 50, "Plan it"),
    ]);
    expect(groups.map(({ asked, work: members }) => [asked, members.length])).toEqual([
      ["Plan it", 3],
      ["Plan it", 1],
    ]);
  });

  it("reads as a conversation: asked where you sent it, reported where it arrived", () => {
    const done = (entry: BotThreadWork, seconds: number): BotThreadWork => ({
      ...entry,
      run: { ...entry.run, finishedAt: at(seconds) },
    });
    const groups = groupKnightWork([
      done(work("a", 10, "Check it"), 150),
      work("b", 11, "Check it"),
      done(work("c", 100, "Later"), 120),
    ]);
    const rows = placeKnightWork(
      [
        message("1", "user", "Check it", 9),
        message("2", "assistant", "Done", 20),
        message("3", "user", "Next", 200),
      ],
      groups,
    );
    expect(
      rows.map((row) =>
        row.kind === "knight-work" ? (row.asked ?? `knight ${row.entry?.run.botId}`) : row.id,
      ),
    ).toEqual(["1", "2", "Later", "knight c", "knight a", "3", "knight b"]);
  });
});
