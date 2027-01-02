/**
 * What the castle shows for the work that is going on. Nothing is made up: a knight is there because
 * it works or waits, and a file flies because one knight really handed something to another.
 */
import type {
  Bot,
  BotAssignment,
  BotAssignmentStep,
  BotItem,
  BotMessage,
  BotRun,
  PendingUserInput,
} from "@kingscode/protocol";

import { leadWaitsForTeam, stepDependencies } from "../bots/knightAssignments.logic";
import {
  activeBotRun,
  type BotSummary,
  EMPTY_BOT_SUMMARY,
  needsYouItems,
} from "../bots/botStatus.logic";
import {
  type KnightLook,
  type KnightRoom,
  knightLook,
  knightRoom,
  roomOfJob,
} from "../knights/knightLook.logic";

/** The castle has room for this many. */
export const MAX_CASTLE = 8;
/** A finished knight stays this long, so what it hands on can still be thrown. */
export const LEAVE_MS = 8_000;
/** A failure is shown this long. After that it is history, and the chat still tells it. */
const FAILED_MS = 10 * 60_000;
/** Older handovers are not acted out when the castle opens or reconnects. */
const FRESH_MS = 20_000;

/** What a knight waits for, and everything needed to answer it. */
export type KnightRequest = "create" | "resume";

export function knightRequest(
  cards: readonly Pick<PendingUserInput, "message">[],
): KnightRequest | undefined {
  for (const card of cards) {
    if (card.message === "Create specialist knight?") return "create";
    if (card.message === "Resume paused knight?") return "resume";
  }
  return undefined;
}

export type CastleNeed =
  | {
      readonly kind: "question";
      readonly itemId: string;
      readonly ask: string;
      readonly options: ReadonlyArray<string>;
      readonly recommended: string | null;
      /** Only the options count, so there is no box for an answer of your own. */
      readonly onlyOptions: boolean;
      readonly threadId: string | null;
    }
  /** Asked in its chat, where the whole question stands. */
  | {
      readonly kind: "chat";
      readonly request?: KnightRequest | undefined;
      readonly threadId: string | null;
    }
  /** Never answered from the castle: what it is for must be read first. */
  | { readonly kind: "permission"; readonly threadId: string | null }
  | {
      readonly kind: "failed";
      readonly error: string | null;
      /** The step that can be tried again. Work outside a task has none. */
      readonly retry: { readonly assignmentId: string; readonly stepId: string } | null;
      readonly threadId: string | null;
    };

export type CastleDoing =
  | "working"
  | "arriving"
  | "waiting"
  | "ready"
  | "correcting"
  | "finished"
  | CastleNeed["kind"];

export interface CastleKnight {
  readonly id: string;
  readonly name: string;
  readonly look: KnightLook;
  readonly room: KnightRoom;
  readonly doing: CastleDoing;
  /** What it works on, in the user's words. */
  readonly task: string | null;
  readonly need: CastleNeed | null;
  /** Changes with everything new it needs, so the bell rings once for each. */
  readonly needKey: string | null;
  /** Its work was started by a schedule or an event, not by a person. */
  readonly byItself: boolean;
  readonly useWorktree?: boolean;
}

export interface Castle {
  readonly knights: ReadonlyArray<CastleKnight>;
  readonly leaderId: string | null;
  /** Whoever starts when the work before is done. */
  readonly next: string | null;
  /** Names of those the castle has no room for. */
  readonly more: ReadonlyArray<string>;
  /** When the next finished knight or old failure has to go, in milliseconds since 1970. */
  readonly changesAt: number | null;
}

export interface Handover {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  /** Sent back to be corrected. */
  readonly back: boolean;
}

interface Work {
  readonly bots: ReadonlyArray<Bot>;
  readonly summaries: ReadonlyMap<string, BotSummary>;
  readonly assignments: ReadonlyArray<BotAssignment>;
  readonly nowMs: number;
  readonly requests?: ReadonlyMap<string, KnightRequest>;
  readonly messages?: ReadonlyArray<BotMessage>;
  /** Shows just these knights, for one that has a window of its own. */
  readonly only?: ReadonlySet<string> | null;
}

const ACTIVE = new Set<BotAssignment["status"]>(["queued", "running", "needs_you"]);
const AT_WORK = new Set<BotAssignmentStep["status"]>(["queued", "running", "needs_you"]);

function questionNeed(item: BotItem): CastleNeed | null {
  const { question } = item;
  if (question === null) return null;
  const thread = item.links.find((link) => link.type === "thread");
  return {
    kind: "question",
    itemId: item.id,
    ask: question.ask,
    options: question.options,
    recommended: question.recommended,
    onlyOptions: question.onlyOptions === true,
    threadId: thread?.threadId ?? null,
  };
}

function needKey(need: CastleNeed | null, run: BotRun | null): string | null {
  if (need === null) return null;
  switch (need.kind) {
    case "question":
      return `question:${need.itemId}:${need.ask}`;
    default:
      return `${need.kind}:${run?.id ?? ""}`;
  }
}

/** The newest step of a knight that is not waiting for its turn, in a task that still goes on or just failed. */
function stepOf(
  botId: string,
  run: BotRun | null,
  assignments: ReadonlyArray<BotAssignment>,
): { readonly assignment: BotAssignment; readonly step: BotAssignmentStep } | null {
  let previous: { assignment: BotAssignment; step: BotAssignmentStep } | null = null;
  let found: { assignment: BotAssignment; step: BotAssignmentStep } | null = null;
  for (const assignment of assignments) {
    for (const step of assignment.steps) {
      if (step.botId !== botId) continue;
      if (run !== null && step.runId === run.id) {
        if (run.status === "running" || run.status === "queued") return { assignment, step };
        previous = { assignment, step };
      }
      if (!ACTIVE.has(assignment.status) || !AT_WORK.has(step.status)) continue;
      if (found === null || step.seq > found.step.seq) found = { assignment, step };
    }
  }
  return found ?? previous;
}

/** A repeat assignment can be a different job. Only an explicit return counts. */
function corrects(at: { assignment: BotAssignment; step: BotAssignmentStep } | null): boolean {
  if (
    !at ||
    at.step.roleLabel !== "Correction" ||
    !at.step.assignedByBotId ||
    at.step.assignedByBotId === at.step.botId
  )
    return false;
  return at.assignment.steps.some(
    (s) => s.botId === at.step.botId && s.status === "done" && s.seq < at.step.seq,
  );
}

function rank(doing: CastleDoing): number {
  if (doing === "failed") return 1;
  if (doing === "finished" || doing === "arriving") return 3;
  return doing === "question" || doing === "chat" || doing === "permission" ? 0 : 2;
}

export function castleOf({
  bots,
  summaries,
  assignments,
  nowMs,
  requests,
  messages = [],
  only = null,
}: Work): Castle {
  const shown: CastleKnight[] = [];
  // A contributor can have left long before the last report is ready.
  const throwing = new Map<string, number>();
  for (const m of messages) {
    if (!isHandover(m) || !m.assignmentId) continue;
    const until = Date.parse(m.createdAt) + FRESH_MS;
    if (until > nowMs) throwing.set(m.fromBotId, Math.max(throwing.get(m.fromBotId) ?? 0, until));
  }
  // Look up active work once, including leads whose turns have ended.
  const going = assignments.filter((assignment) => ACTIVE.has(assignment.status));
  let changesAt = Infinity;
  for (const bot of bots) {
    if (bot.paused || (only !== null && !only.has(bot.id))) continue;
    const summary = summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY;
    const active = activeBotRun(summary);
    const run = active ?? summary.runs[0] ?? null;
    const item = needsYouItems(summary).find(({ question }) => question !== null);
    const threadId = run?.threadId ?? null;
    const at = stepOf(bot.id, run, assignments);
    const leading = going.find((a) => a.leadBotId === bot.id && leadWaitsForTeam(a));

    let doing: CastleDoing;
    let need: CastleNeed | null = null;
    if (active && summary.awaitingApproval) need = { kind: "permission", threadId };
    else if (active && summary.awaitingAnswer)
      need = { kind: "chat", threadId, request: threadId ? requests?.get(threadId) : undefined };
    else if (item) need = questionNeed(item);

    if (need) doing = need.kind;
    else if (active) {
      if (active.status === "queued") doing = "ready";
      else doing = corrects(at) ? "correcting" : "working";
    } else if (at && ACTIVE.has(at.assignment.status) && AT_WORK.has(at.step.status)) {
      // The item can close before the resumed run appears in the summary.
      doing = at.step.status === "running" ? (corrects(at) ? "correcting" : "working") : "ready";
    } else if (leading && run?.status !== "failed") {
      doing = "waiting";
    } else if (!run && Date.parse(bot.createdAt) + LEAVE_MS > nowMs) {
      doing = "arriving";
      changesAt = Math.min(changesAt, Date.parse(bot.createdAt) + LEAVE_MS);
    } else {
      if (!run?.finishedAt || run.status === "cancelled") continue;

      const until = Math.max(
        throwing.get(bot.id) ?? 0,
        Date.parse(run.finishedAt) + (run.status === "failed" ? FAILED_MS : LEAVE_MS),
      );
      if (!(until > nowMs)) continue;
      changesAt = Math.min(changesAt, until);
      if (run.status === "failed") {
        doing = "failed";
        need = {
          kind: "failed",
          error: at?.step.error ?? run.error,
          retry:
            at?.step.status === "failed"
              ? { assignmentId: at.assignment.id, stepId: at.step.id }
              : null,
          threadId,
        };
      } else doing = "finished";
    }
    shown.push({
      id: bot.id,
      name: bot.name,
      look: knightLook(bot),
      room:
        bot.avatar?.aegis?.room ??
        (at?.step.roleLabel ? roomOfJob(at.step.roleLabel) : null) ??
        knightRoom(bot),
      doing,
      useWorktree: doing !== "waiting" && at?.step.useWorktree === true,
      task: (doing === "waiting" ? leading?.title : at?.assignment.title) ?? run?.subject ?? null,
      need,
      needKey: needKey(need, run),
      byItself: active !== null && active.automationId !== null,
    });
  }

  const inside = new Set(
    shown
      .toSorted((a, b) => rank(a.doing) - rank(b.doing))
      .slice(0, MAX_CASTLE)
      .map(({ id }) => id),
  );
  const mine = going.filter(
    ({ steps, leadBotId }) =>
      (leadBotId && inside.has(leadBotId)) || steps.some(({ botId }) => inside.has(botId)),
  );
  const leaderId =
    mine.find(
      ({ mode, leadBotId }) => mode === "lead" && leadBotId !== undefined && inside.has(leadBotId),
    )?.leadBotId ?? null;
  const next = new Set(
    mine.flatMap((a) =>
      a.steps
        .filter(
          (s) =>
            s.status === "pending" && !stepDependencies(a, s).some((d) => d.status === "pending"),
        )
        .toSorted((a, b) => a.seq - b.seq)
        .map((s) => s.botName),
    ),
  );
  return {
    knights: shown.filter(({ id }) => inside.has(id)),
    leaderId,
    next: next.size ? [...next].join(", ") : null,
    more: shown.filter(({ id }) => !inside.has(id)).map(({ name }) => name),
    changesAt: Number.isFinite(changesAt) ? changesAt : null,
  };
}

function sentBack(message: BotMessage, assignments: ReadonlyArray<BotAssignment>): boolean {
  if (message.kind === "reply") return false;
  const assignment = assignments.find(({ id }) => id === message.assignmentId);
  const step = assignment?.steps.find(
    (s) => s.id === message.stepId && s.botId === message.toBotId,
  );
  return !!assignment && !!step && corrects({ assignment, step });
}

function isHandover(m: BotMessage): boolean {
  return (
    m.kind !== "status_check" &&
    m.fromBotId !== m.toBotId &&
    m.deliveryState !== "pending" &&
    m.deliveryState !== "failed" &&
    m.deliveryState !== "cancelled"
  );
}

/** The new handovers, oldest first. `seen` is updated, so each is acted out at most once. */
export function newHandovers({
  messages,
  assignments,
  seen,
  nowMs,
}: {
  readonly messages: ReadonlyArray<BotMessage>;
  readonly assignments: ReadonlyArray<BotAssignment>;
  readonly seen: Set<string>;
  readonly nowMs: number;
}): ReadonlyArray<Handover> {
  const handovers: Handover[] = [];
  for (const message of messages.toReversed()) {
    if (message.deliveryState === "pending" || seen.has(message.id)) continue;
    seen.add(message.id);
    if (!isHandover(message)) continue;
    if (!(nowMs - Date.parse(message.createdAt) < FRESH_MS)) continue;
    handovers.push({
      id: message.id,
      from: message.fromBotId,
      to: message.toBotId,
      back: sentBack(message, assignments),
    });
  }
  return handovers;
}

/** Everyone who waits for you, whoever the view is already with first. */
export function waitingIds(castle: Castle): ReadonlyArray<string> {
  return castle.knights.filter(({ need }) => need !== null).map(({ id }) => id);
}

export interface Attention {
  /** The knight whose question is open. */
  readonly id: string | null;
  /** What everybody needed the last time, by knight. */
  readonly known: ReadonlyMap<string, string>;
}

export const NOBODY: Attention = { id: null, known: new Map() };

/**
 * Who the view goes to. Somebody new who needs you gets it at once, unless you are writing an answer
 * to another knight: then it stays, and goes on when that one is answered.
 */
export function attend(
  before: Attention,
  castle: Castle,
  writing: boolean,
): { readonly attention: Attention; readonly rings: boolean } {
  const known = new Map(
    castle.knights.flatMap(({ id, needKey }) => (needKey === null ? [] : [[id, needKey] as const])),
  );
  const fresh = [...known].filter(([id, key]) => before.known.get(id) !== key).map(([id]) => id);
  const still = before.id !== null && known.has(before.id);
  let id = still ? before.id : null;
  if (!still || !writing) id = fresh[0] ?? id ?? known.keys().next().value ?? null;
  return { attention: { id, known }, rings: fresh.length > 0 };
}
