import type { ThreadStructure } from "@kingscode/client-runtime/state/shell";
import type { Bot, BotItem, BotMessage, BotRun } from "@kingscode/protocol";
import type { ViewModelInstance } from "@rive-app/webgl2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { EMPTY_BOT_SUMMARY } from "../bots/botStatus.logic";
import { KnightHallLink, type SeatedKnight } from "./knightHallLink";
import { knightLook, sameKnightLook } from "./knightLook.logic";
import { newScenes } from "./knightScenes.logic";
import { assignSeats, EMPTY_SEATS } from "./knightSeats.logic";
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
  const base: KnightState = { ...state(), activity: "Idle", temperament: 0, identity: 1 };
  expect(sameKnightState(base, { ...base })).toBe(true);
  for (const change of [
    { temperament: 2 },
    { identity: 2 },
    { activity: "Writing" },
    { needsYou: 3 },
    { onBackup: !base.onBackup },
    { contextUsage: 0.7 },
    { gesture: "wave" },
    { cueId: "cue" },
    { worksFor: "lead" },
    { messageId: "next" },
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
    ).toMatchObject({ activity: "Speaking", messageId: "item-0" });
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
  it("keeps a saved look, and otherwise dresses the same agent the same way for its job", () => {
    const plain = knightLook(bot);
    expect(plain.rightHand).toBe("MagnifyingGlass");
    expect(sameKnightLook(knightLook({ ...bot }), plain)).toBe(true);
    const saved = { ...plain, top: "Feather", armorColor: "#123456" } as const;
    const avatar = { style: "kingsbot", color: "#ffffff", seed: 1, knight: saved } as const;
    expect(knightLook({ ...bot, avatar })).toEqual(saved);
    expect(sameKnightLook(saved, plain)).toBe(false);
  });
});

describe("assignSeats", () => {
  const idle = (id: string) => ({ id, activity: "Idle" as const });
  const six = ["1", "2", "3", "4", "5", "6"].map(idle);

  it("keeps everybody in place when one leaves", () => {
    const seats = assignSeats(EMPTY_SEATS, six);
    expect(assignSeats(seats, six)).toBe(seats);
    expect(assignSeats(seats, six.toSpliced(1, 1))).toEqual(["1", null, "3", "4", "5", "6"]);
  });

  it("gives a resting knight's place to one that needs you, and never swaps equals", () => {
    const seats = assignSeats(EMPTY_SEATS, [...six.slice(0, 5), { id: "6", activity: "Sleep" }]);
    expect(assignSeats(seats, [...six, idle("7")])).toBe(seats);
    const urgent = [
      ...six.slice(0, 5),
      { id: "6", activity: "Sleep" as const },
      { id: "7", activity: "NeedsYou" as const },
    ];
    expect(assignSeats(seats, urgent)).toEqual(["1", "2", "3", "4", "5", "7"]);
  });
});

describe("newScenes", () => {
  const message = (id: string, kind: BotMessage["kind"], age = 1_000) =>
    ({
      id,
      kind,
      fromBotId: "a",
      toBotId: "b",
      createdAt: new Date(NOW - age).toISOString(),
    }) as BotMessage;

  it("acts out new messages once, oldest first, and never replays old ones", () => {
    const seen = new Set<string>();
    const input = {
      messages: [message("3", "reply"), message("2", "handoff"), message("1", "message", 90_000)],
      seen,
      activityOf: () => "Idle" as const,
      nowMs: NOW,
    };
    expect(newScenes(input).map(({ id, interaction }) => [id, interaction])).toEqual([
      ["2", "Handoff"],
      ["3", "Reply"],
    ]);
    expect(newScenes(input)).toEqual([]);
  });

  it("answers a status check with what the other knight is doing", () => {
    const check = (activity: KnightState["activity"]) =>
      newScenes({
        messages: [message("1", "status_check")],
        seen: new Set(),
        activityOf: () => activity,
        nowMs: NOW,
      })[0]?.interaction;
    expect([check("Idle"), check("Coding"), check("Error"), check("Sleep")]).toEqual([
      "StatusFree",
      "StatusBusy",
      "StatusStuck",
      "PartnerAsleep",
    ]);
  });
});

/** Records writes the way the Rive file would receive them. */
function fakeModel(log: string[], path = ""): ViewModelInstance {
  const inputs = new Map<string, { value: unknown }>();
  const seats = new Map<string, ViewModelInstance>();
  const input = (name: string, start: unknown) => {
    const known = inputs.get(name);
    if (known) return known;
    let current = start;
    const made = {
      get value() {
        return current;
      },
      set value(next: unknown) {
        current = next;
        log.push(`${path}${name}=${String(next)}`);
      },
      values: { includes: () => true },
    };
    inputs.set(name, made);
    return made;
  };
  return {
    number: (name: string) => input(name, 0),
    boolean: (name: string) => input(name, false),
    enum: (name: string) => input(name, "None"),
    color: (name: string) => input(name, 0),
    trigger: (name: string) => ({ trigger: () => log.push(`${path}${name}!`) }),
    viewModel: (name: string) => {
      const seat = seats.get(name) ?? fakeModel(log, `${name}.`);
      seats.set(name, seat);
      return seat;
    },
  } as unknown as ViewModelInstance;
}

describe("KnightHallLink", () => {
  const knight = (id: string, changes: Partial<KnightState> = {}): SeatedKnight => ({
    id,
    look: knightLook({ ...bot, id }),
    state: { ...state({ run: null }), ...changes },
  });
  const rest = [null, null, null, null];

  it("names the new knight before anything else and writes only what changed", () => {
    const log: string[] = [];
    const link = new KnightHallLink(fakeModel(log));
    link.update([knight("a"), knight("b", { worksFor: "a" }), ...rest]);
    expect(log.indexOf("seat1.who=1")).toBeLessThan(
      log.findIndex((l) => l.startsWith("seat1.armor")),
    );
    expect(log).toContain("seat2.worksFor=1");
    log.length = 0;
    link.update([knight("a"), knight("b", { worksFor: "a" }), ...rest]);
    expect(log).toEqual([]);
    link.update([knight("a"), null, ...rest]);
    expect(log).toEqual(["seat2.present=false"]);
  });

  it("plays a gesture once, and never one from before the knight sat down", () => {
    const log: string[] = [];
    const link = new KnightHallLink(fakeModel(log));
    const played = () => log.filter((l) => l === "seat1.gestureRequest!").length;
    link.update([knight("a", { gesture: "Nod", cueId: "1" }), null, ...rest]);
    expect(played()).toBe(0);
    link.update([knight("a", { gesture: "Celebrate", cueId: "2" }), null, ...rest]);
    link.update([
      knight("a", { gesture: "Celebrate", cueId: "2", contextUsage: 0.5 }),
      null,
      ...rest,
    ]);
    expect(played()).toBe(1);
  });

  it("ignores what still arrives after the hall was taken down", () => {
    const log: string[] = [];
    const link = new KnightHallLink(fakeModel(log));
    link.update([knight("a"), null, ...rest]);
    log.length = 0;
    link.close();
    link.setWriting("a", false);
    link.update([knight("a", { activity: "Coding" }), null, ...rest]);
    link.flush(0);
    expect(log).toEqual([]);
  });

  it("waits until the hall has taken one scene before it sends the next", () => {
    const log: string[] = [];
    const hall = fakeModel(log);
    const link = new KnightHallLink(hall);
    link.update([knight("a"), knight("b"), ...rest]);
    log.length = 0;
    const scene = { from: "a", to: "b", interaction: "Handoff" } as const;
    link.act([
      { id: "1", ...scene },
      { id: "2", ...scene, from: "gone" },
      { id: "3", ...scene, from: "b", to: "a" },
    ]);
    const sent = () => log.filter((l) => l === "interact!").length;
    link.flush(0);
    link.flush(16);
    expect(sent()).toBe(1);
    hall.number("received")!.value = 1;
    link.flush(32);
    expect(sent()).toBe(2);
    expect(log.slice(-3)).toEqual(["from=2", "to=1", "interact!"]);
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
