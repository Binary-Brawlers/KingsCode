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
} from "@kingscode/protocol";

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
  | { readonly kind: "chat"; readonly threadId: string | null }
  /** Never answered from the castle: what it is for must be read first. */
  | { readonly kind: "permission"; readonly threadId: string | null }
  | {
      readonly kind: "failed";
      readonly error: string | null;
      /** The step that can be tried again. Work outside a task has none. */
      readonly retry: { readonly assignmentId: string; readonly stepId: string } | null;
      readonly threadId: string | null;
    };

export type CastleDoing = "working" | "ready" | "correcting" | "finished" | CastleNeed["kind"];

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
  let found: { assignment: BotAssignment; step: BotAssignmentStep } | null = null;
  for (const assignment of assignments) {
    for (const step of assignment.steps) {
      if (step.botId !== botId) continue;
      if (run !== null && step.runId === run.id) return { assignment, step };
      if (!ACTIVE.has(assignment.status) || !AT_WORK.has(step.status)) continue;
      if (found === null || step.seq > found.step.seq) found = { assignment, step };
    }
  }
  return found;
}

/** Its work came back: an earlier step of the same task was already done. */
function corrects(at: { assignment: BotAssignment; step: BotAssignmentStep } | null): boolean {
  if (at === null || at.step.botId === at.assignment.leadBotId) return false;
  return at.assignment.steps.some(
    (step) => step.botId === at.step.botId && step.status === "done" && step.seq < at.step.seq,
  );
}

function rank(doing: CastleDoing): number {
  if (doing === "failed") return 1;
  if (doing === "finished") return 3;
  return doing === "question" || doing === "chat" || doing === "permission" ? 0 : 2;
}

export function castleOf({ bots, summaries, assignments, nowMs, only = null }: Work): Castle {
  const shown: CastleKnight[] = [];
  let changesAt = Infinity;
  for (const bot of bots) {
    if (bot.paused || (only !== null && !only.has(bot.id))) continue;
    const summary = summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY;
    const active = activeBotRun(summary);
    const run = active ?? summary.runs[0] ?? null;
    const item = needsYouItems(summary).find(({ question }) => question !== null);
    const threadId = run?.threadId ?? null;
    const at = stepOf(bot.id, run, assignments);

    let doing: CastleDoing;
    let need: CastleNeed | null = null;
    if (active && summary.awaitingApproval) need = { kind: "permission", threadId };
    else if (active && summary.awaitingAnswer) need = { kind: "chat", threadId };
    else if (item) need = questionNeed(item);

    if (need) doing = need.kind;
    else if (active) {
      if (active.status === "queued") doing = "ready";
      else doing = corrects(at) ? "correcting" : "working";
    } else {
      if (!run?.finishedAt || run.status === "cancelled") continue;
      const until = Date.parse(run.finishedAt) + (run.status === "failed" ? FAILED_MS : LEAVE_MS);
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
      task: at?.assignment.title ?? run?.subject ?? null,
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
  const going = assignments.filter((assignment) => ACTIVE.has(assignment.status));
  const mine = going.filter(({ steps }) => steps.some(({ botId }) => inside.has(botId)));
  const leaderId =
    mine.find(
      ({ mode, leadBotId }) => mode === "lead" && leadBotId !== undefined && inside.has(leadBotId),
    )?.leadBotId ?? null;
  const next = mine
    .flatMap(({ steps }) =>
      steps
        .filter(({ status, botId }) => status === "pending" && !shown.some((k) => k.id === botId))
        .toSorted((a, b) => a.seq - b.seq)
        .slice(0, 1),
    )
    .at(0);
  return {
    knights: shown.filter(({ id }) => inside.has(id)),
    leaderId,
    next: next?.botName ?? null,
    more: shown.filter(({ id }) => !inside.has(id)).map(({ name }) => name),
    changesAt: Number.isFinite(changesAt) ? changesAt : null,
  };
}

/** Sent back means: to a knight whose part of this task came before the sender's and was done. */
function sentBack(message: BotMessage, assignments: ReadonlyArray<BotAssignment>): boolean {
  if (message.kind === "reply") return false;
  const assignment = assignments.find(({ id }) => id === message.assignmentId);
  if (!assignment || assignment.leadBotId === message.toBotId) return false;
  const sent = assignment.steps.findLast(
    ({ botId, status }) => botId === message.fromBotId && status !== "pending",
  );
  return assignment.steps.some(
    (step) =>
      step.botId === message.toBotId &&
      step.status === "done" &&
      step.id !== message.stepId &&
      sent !== undefined &&
      step.seq < sent.seq,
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
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    // Asking how it goes hands nothing over, and neither does something that never arrived.
    if (message.kind === "status_check" || message.deliveryState === "failed") continue;
    if (message.fromBotId === message.toBotId) continue;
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
