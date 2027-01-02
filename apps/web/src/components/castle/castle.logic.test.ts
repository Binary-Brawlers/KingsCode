import type {
  Bot,
  BotAssignment,
  BotAssignmentStep,
  BotItem,
  BotMessage,
  BotRun,
} from "@kingscode/protocol";
import { describe, expect, it } from "vite-plus/test";

import type { BotSummary } from "../bots/botStatus.logic";
import {
  attend,
  type Castle,
  castleOf,
  LEAVE_MS,
  MAX_CASTLE,
  newHandovers,
  NOBODY,
} from "./castle.logic";

const NOW = Date.parse("2027-01-02T10:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const bot = (id: string, changes: Partial<Bot> = {}) =>
  ({ id, name: id, purpose: "", avatar: null, paused: false, ...changes }) as Bot;
const run = (botId: string, changes: Partial<BotRun> = {}) =>
  ({
    id: `run-${botId}`,
    botId,
    automationId: null,
    threadId: `thread-${botId}`,
    subject: "Ship it",
    status: "running",
    error: null,
    startedAt: ago(60_000),
    finishedAt: null,
    ...changes,
  }) as BotRun;
const summary = (changes: Partial<BotSummary> = {}): BotSummary => ({
  runs: [],
  items: [],
  schedules: [],
  triggers: [],
  ...changes,
});
const step = (seq: number, botId: string, status: BotAssignmentStep["status"], more = {}) =>
  ({ id: `step-${seq}`, seq, botId, botName: botId, status, ...more }) as BotAssignmentStep;
const assignment = (steps: BotAssignmentStep[], changes: Partial<BotAssignment> = {}) =>
  ({
    id: "task",
    title: "New checkout",
    mode: "ordered",
    status: "running",
    steps,
    ...changes,
  }) as BotAssignment;
const question = (changes = {}) =>
  ({
    id: "item",
    status: "needs_you",
    question: { ask: "Which cards?", options: ["All", "One"], recommended: "All" },
    links: [{ type: "thread", threadId: "thread-a" }],
    ...changes,
  }) as unknown as BotItem;
const message = (from: string, to: string, changes: Partial<BotMessage> = {}) =>
  ({
    id: `${from}-${to}`,
    fromBotId: from,
    toBotId: to,
    kind: "handoff",
    createdAt: ago(1_000),
    artifactIds: [],
    ...changes,
  }) as BotMessage;

function castle(
  knights: ReadonlyArray<readonly [Bot, BotSummary]>,
  assignments: ReadonlyArray<BotAssignment> = [],
): Castle {
  return castleOf({
    bots: knights.map(([knight]) => knight),
    summaries: new Map(knights.map(([knight, work]) => [knight.id, work])),
    assignments,
    nowMs: NOW,
  });
}
const doing = (shown: Castle) => shown.knights.map((knight) => `${knight.id} ${knight.doing}`);

describe("castleOf", () => {
  it("holds only knights that work or wait, and names who is next", () => {
    const shown = castle(
      [
        [bot("a"), summary({ runs: [run("a", { status: "done", finishedAt: ago(60_000) })] })],
        [bot("b"), summary({ runs: [run("b")] })],
        [bot("c"), summary()],
        [bot("idle"), summary()],
        [bot("asleep", { paused: true }), summary({ runs: [run("asleep")] })],
      ],
      [
        assignment([
          step(1, "a", "done", { runId: "run-a" }),
          step(2, "b", "running", { runId: "run-b" }),
          step(3, "c", "pending"),
        ]),
      ],
    );
    expect(doing(shown)).toEqual(["b working"]);
    expect(shown.next).toBe("c");
    expect(shown.knights[0]?.task).toBe("New checkout");
  });

  it("keeps a finished knight for a moment, and says when it goes", () => {
    const shown = castle([
      [bot("a"), summary({ runs: [run("a", { status: "done", finishedAt: ago(1_000) })] })],
    ]);
    expect(doing(shown)).toEqual(["a finished"]);
    expect(shown.changesAt).toBe(NOW - 1_000 + LEAVE_MS);
  });

  it("lets a cancelled knight go at once", () => {
    const cancelled = run("a", { status: "cancelled", finishedAt: ago(1_000) });
    expect(doing(castle([[bot("a"), summary({ runs: [cancelled] })]]))).toEqual([]);
  });

  it("tells a question, a question in the chat and a permission apart", () => {
    const shown = castle([
      [bot("a"), summary({ items: [question()] })],
      [bot("b"), summary({ runs: [run("b")], awaitingAnswer: true })],
      [bot("c"), summary({ runs: [run("c")], awaitingApproval: true, items: [question()] })],
    ]);
    expect(doing(shown)).toEqual(["a question", "b chat", "c permission"]);
    expect(shown.knights[0]?.need).toMatchObject({ ask: "Which cards?", onlyOptions: false });
  });

  it("offers to try a failed step again, but not work outside a task", () => {
    const failed = { status: "failed", finishedAt: ago(5_000), error: "No disk" } as const;
    const shown = castle(
      [
        [bot("a"), summary({ runs: [run("a", failed)] })],
        [bot("b"), summary({ runs: [run("b", failed)] })],
      ],
      [assignment([step(1, "a", "failed", { runId: "run-a" })], { status: "failed" })],
    );
    expect(doing(shown)).toEqual(["a failed", "b failed"]);
    expect(shown.knights.map(({ need }) => need?.kind === "failed" && need.retry)).toEqual([
      { assignmentId: "task", stepId: "step-1" },
      null,
    ]);
  });

  it("sees a knight correct work that came back, but not a lead that reviews", () => {
    const steps = [
      step(1, "a", "done"),
      step(2, "b", "done"),
      step(3, "a", "running", { runId: "run-a" }),
    ];
    const knights = [[bot("a"), summary({ runs: [run("a")] })]] as const;
    expect(doing(castle(knights, [assignment(steps)]))).toEqual(["a correcting"]);
    const led = castle(knights, [assignment(steps, { mode: "lead", leadBotId: "a" })]);
    expect(doing(led)).toEqual(["a working"]);
    expect(led.leaderId).toBe("a");
  });

  it("keeps room for whoever needs you when there are too many", () => {
    const many = Array.from(
      { length: MAX_CASTLE + 2 },
      (_, index) => [bot(`k${index}`), summary({ runs: [run(`k${index}`)] })] as const,
    );
    const waits = [bot("waits"), summary({ items: [question()] })] as const;
    const shown = castle([...many, waits]);
    expect(shown.knights).toHaveLength(MAX_CASTLE);
    expect(shown.knights.at(-1)?.id).toBe("waits");
    expect(shown.more).toEqual(["k7", "k8", "k9"]);
  });

  it("takes the room from the task, then the job, unless the owner chose one", () => {
    const working = summary({ runs: [run("a")] });
    const at = [
      assignment([step(1, "a", "running", { runId: "run-a", roleLabel: "Review the copy" })]),
    ];
    const room = (knight: Bot, tasks: BotAssignment[] = []) =>
      castle([[knight, working]], tasks).knights[0]?.room;
    expect(room(bot("a", { name: "Ada", purpose: "Writes the docs" }))).toBe("Write");
    expect(room(bot("a", { purpose: "Writes the docs" }), at)).toBe("Review");
    const chosen = { aegis: { helmet: "Classic", colors: {}, room: "Design" } } as Bot["avatar"];
    expect(room(bot("a", { avatar: chosen }), at)).toBe("Design");
    expect(room(bot("a", { name: "Ada" }))).toBe("Other");
  });
});

describe("newHandovers", () => {
  const ordered = [
    assignment([step(1, "a", "done"), step(2, "b", "running"), step(3, "a", "running")]),
  ];
  const acted = (messages: BotMessage[], seen = new Set<string>()) =>
    newHandovers({ messages, assignments: ordered, seen, nowMs: NOW });

  it("acts out each real handover once, oldest first", () => {
    const seen = new Set<string>();
    const messages = [message("b", "c"), message("a", "b")];
    expect(acted(messages, seen).map(({ id }) => id)).toEqual(["a-b", "b-c"]);
    expect(acted(messages, seen)).toEqual([]);
  });

  it("leaves out old news, status checks and what never arrived", () => {
    expect(
      acted([
        message("a", "b", { id: "old", createdAt: ago(60_000) }),
        message("a", "b", { id: "check", kind: "status_check" }),
        message("a", "b", { id: "lost", deliveryState: "failed" }),
        message("a", "a", { id: "self" }),
      ]),
    ).toEqual([]);
  });

  it("knows when work is sent back", () => {
    const back = message("b", "a", { kind: "message", assignmentId: "task", stepId: "step-3" });
    expect(acted([back])[0]?.back).toBe(true);
    expect(acted([message("a", "b", { assignmentId: "task" })])[0]?.back).toBe(false);
    expect(acted([{ ...back, kind: "reply" }])[0]?.back).toBe(false);
  });
});

describe("attend", () => {
  const needs = (...ids: string[]): Castle =>
    castle(
      ["a", "b", "c"].map((id) => [
        bot(id),
        summary(ids.includes(id) ? { items: [question({ id })] } : { runs: [run(id)] }),
      ]),
    );

  it("goes to whoever needs you and rings once", () => {
    const first = attend(NOBODY, needs("c"), false);
    expect(first.attention.id).toBe("c");
    expect(first.rings).toBe(true);
    const again = attend(first.attention, needs("c"), false);
    expect(again.attention.id).toBe("c");
    expect(again.rings).toBe(false);
  });

  it("does not pull you away while you write, and goes on afterwards", () => {
    const first = attend(NOBODY, needs("a"), false).attention;
    const second = attend(first, needs("a", "c"), true);
    expect(second.attention.id).toBe("a");
    expect(second.rings).toBe(true);
    expect(attend(second.attention, needs("c"), false).attention.id).toBe("c");
    expect(attend(second.attention, needs(), false).attention.id).toBeNull();
  });

  it("rings again when the same knight asks something new", () => {
    const first = attend(NOBODY, needs("a"), false).attention;
    const other = castle([
      [bot("a"), summary({ items: [question({ question: { ask: "And PayPal?", options: [] } })] })],
    ]);
    expect(attend(first, other, false).rings).toBe(true);
  });
});
