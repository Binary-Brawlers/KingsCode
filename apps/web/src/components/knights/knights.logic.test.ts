import type { ThreadStructure } from "@kingscode/client-runtime/state/shell";
import type { Bot, BotAvatar, BotItem, BotRun } from "@kingscode/protocol";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { EMPTY_BOT_SUMMARY } from "../bots/botStatus.logic";
import {
  KNIGHT_PARTS,
  type KnightLook,
  knightLook,
  knightRoom,
  partColor,
  sameKnightLook,
  WELCOME_LOOK,
  withPartColor,
} from "./knightLook.logic";
import {
  attendedKnightState,
  chatKnightState,
  deriveKnightState,
  sameKnightState,
  type KnightState,
} from "./knightState.logic";

const START = "2026-12-29T10:00:00.000Z";
const NOW = Date.parse(START) + 60_000;
const bot = { id: "a", purpose: "Review pull requests", avatar: null, paused: false } as Bot;
const run = {
  id: "run",
  botId: "a",
  threadId: "thread",
  status: "running",
  startedAt: START,
  finishedAt: null,
  usedBackup: false,
  summonedByBotId: null,
} as BotRun;

function thread(items: ReadonlyArray<Record<string, unknown>>, requests: unknown[] = []) {
  return {
    thread: { id: "thread" },
    runs: [
      {
        id: "turn",
        status: "running",
        activeAttemptId: "x",
        requestedAt: DateTime.makeUnsafe(START),
      },
    ],
    turnItems: items.map((item, index) => ({
      id: `item-${index}`,
      runId: "turn",
      status: "running",
      providerTurnId: null,
      ...item,
    })),
    runtimeRequests: requests,
    providerTurns: [],
  } as unknown as ThreadStructure;
}

function state(
  changes: {
    bot?: Partial<Bot>;
    run?: Partial<BotRun> | null;
    items?: BotItem[];
    thread?: ThreadStructure;
  } = {},
  nowMs = NOW,
) {
  return deriveKnightState({
    bot: { ...bot, ...changes.bot },
    summary: {
      ...EMPTY_BOT_SUMMARY,
      runs: changes.run === null ? [] : [{ ...run, ...changes.run }],
      items: changes.items ?? [],
    },
    projection: changes.thread ?? null,
    offline: false,
    speaking: false,
    nowMs,
  });
}

it("compares every field shown by a live knight", () => {
  const base: KnightState = { ...state(), activity: "Idle" };
  expect(sameKnightState(base, { ...base })).toBe(true);
  for (const change of [
    { activity: "Writing" },
    { needsYou: 3 },
    { gesture: "wave" },
    { cueId: "cue" },
  ] as const) {
    expect(sameKnightState(base, { ...base, ...change })).toBe(false);
  }
});

describe("deriveKnightState", () => {
  it("tells the kinds of work apart", () => {
    expect(state({ run: { status: "queued" } }).activity).toBe("GettingReady");
    expect(state().activity).toBe("Thinking");
    expect(state({ thread: thread([{ type: "command_execution" }]) }).activity).toBe("Coding");
    expect(state({ thread: thread([{ type: "file_change" }]) }).activity).toBe("Writing");
    expect(state({ thread: thread([{ type: "web_search" }]) }).activity).toBe("Searching");
    expect(
      state({ thread: thread([{ type: "assistant_message", streaming: true }]) }),
    ).toMatchObject({ activity: "Speaking" });
  });

  it("raises a flag for a question and kneels for a permission", () => {
    const pending = [{ id: "ask", status: "pending" }];
    expect(
      state({
        thread: thread(
          [{ type: "approval_request", status: "waiting", requestId: "ask" }],
          pending,
        ),
      }),
    ).toMatchObject({ activity: "AskPermission", needsYou: 1 });
    expect(
      state({
        thread: thread(
          [{ type: "user_input_request", status: "waiting", requestId: "ask" }],
          pending,
        ),
      }),
    ).toMatchObject({ activity: "NeedsYou", needsYou: 1 });
    const open = { status: "needs_you" } as BotItem;
    expect(state({ run: null, items: [open, open] })).toMatchObject({
      activity: "NeedsYou",
      needsYou: 2,
    });
  });

  it("celebrates a finished run for a moment, then rests", () => {
    const done = { status: "done", finishedAt: START } as const;
    expect(state({ run: done }, Date.parse(START) + 2_000).activity).toBe("Success");
    expect(state({ run: done }).activity).toBe("Idle");
    expect(state({ run: { status: "failed", finishedAt: START } }).activity).toBe("Error");
    expect(state({ bot: { paused: true } }).activity).toBe("Sleep");
  });
});

describe("knightLook", () => {
  it("dresses a knight nobody has dressed in the usual armour, whatever it wore before", () => {
    const before = { knight: { helmet: "Stern", armorColor: "#123456" } } as unknown as BotAvatar;
    expect(knightLook({ avatar: null })).toEqual(WELCOME_LOOK);
    expect(knightLook({ avatar: before })).toEqual(WELCOME_LOOK);
  });

  it("keeps only the colors that were changed", () => {
    const painted = withPartColor(WELCOME_LOOK, "cape", "#AA0000");
    expect(painted.colors).toEqual({ cape: "#aa0000" });
    expect(partColor(painted, "cape")).toBe("#aa0000");
    expect(withPartColor(painted, "cape", KNIGHT_PARTS.cape!)).toEqual(WELCOME_LOOK);
  });

  it("compares looks by what is seen, not by the order of choices", () => {
    const look = (colors: KnightLook["colors"]): KnightLook => ({ helmet: "Ronin", colors });
    const one = look({ cape: "#aa0000", suit: "#00aa00" });
    expect(sameKnightLook(one, look({ suit: "#00AA00", cape: "#AA0000" }))).toBe(true);
    expect(sameKnightLook(one, look({ cape: "#aa0000" }))).toBe(false);
    expect(sameKnightLook(look({ cape: "red" }), look({}))).toBe(true);
    expect(sameKnightLook(one, { ...one, room: "Read" })).toBe(false);
  });

  it("finds the room in the job", () => {
    const room = (name: string, purpose = "") => knightRoom({ avatar: null, name, purpose });
    expect(room("Ada", "Reviews pull requests")).toBe("Review");
    expect(room("Test writer", "Writes")).toBe("Test");
    expect(room("Ada", "Writes the docs and reviews them")).toBe("Write");
    expect(room("Ada", "Helps with everything")).toBe("Other");
  });
});

describe("a floating knight", () => {
  const event = { activity: "Coding", gesture: "DiffReview", cueId: "run:item" };
  const coding = chatKnightState({ mood: "working", event, needsPermission: false });

  it("shows what its chat is doing", () => {
    expect(coding).toMatchObject({ activity: "Coding", gesture: "DiffReview", needsYou: 0 });
    expect(chatKnightState({ mood: "idle", event, needsPermission: false }).activity).toBe("Idle");
    expect(chatKnightState({ mood: "working", event: null, needsPermission: false })).toMatchObject(
      { activity: "Thinking", cueId: null },
    );
  });

  it("tells a permission from a question", () => {
    const ask = (needsPermission: boolean) =>
      chatKnightState({ mood: "needs-you", event: null, needsPermission });
    expect(ask(true)).toMatchObject({ activity: "AskPermission", needsYou: 1 });
    expect(ask(false)).toMatchObject({ activity: "NeedsYou", needsYou: 1 });
  });

  it("listens while you talk to it, whatever it was doing", () => {
    const heard = attendedKnightState(coding, { voice: "recording", reminder: 3 });
    expect(heard).toMatchObject({ activity: "Listening", gesture: null });
    expect(attendedKnightState(coding, { voice: "transcribing", reminder: 0 }).activity).toBe(
      "Thinking",
    );
  });

  it("waves once for each reminder", () => {
    const waiting = chatKnightState({ mood: "needs-you", event: null, needsPermission: false });
    const cue = (reminder: number) =>
      attendedKnightState(waiting, { voice: "idle", reminder }).cueId;
    expect(attendedKnightState(waiting, { voice: "idle", reminder: 0 })).toBe(waiting);
    expect(attendedKnightState(waiting, { voice: "idle", reminder: 1 }).gesture).toBe("Wave");
    expect(cue(1)).not.toBe(cue(2));
  });
});
