/**
 * What one knight shows for what its agent is doing. KingsBot reads the same run events, but a
 * knight tells more apart: it writes, searches, waits for permission or raises a flag for an answer.
 */
import type { ThreadStructure } from "@kingscode/client-runtime/state/shell";
import type { Bot, BotRun } from "@kingscode/protocol";

import type { BotMood } from "../bots/botAvatar.logic";
import {
  activeBotRun,
  botMood,
  type BotSummary,
  needsYouItems,
  runAwaitsChoice,
} from "../bots/botStatus.logic";
import { deriveKingsBotEvent, type KingsBotEvent } from "../bots/kingsBotEvents";

export type KnightActivity =
  | "Idle"
  | "GettingReady"
  | "Thinking"
  | "Coding"
  | "Writing"
  | "Searching"
  | "Speaking"
  | "Listening"
  | "AskPermission"
  | "NeedsYou"
  | "Success"
  | "AllClear"
  | "Error"
  | "Sleep"
  | "Offline";

export interface KnightState {
  readonly temperament?: number;
  readonly identity?: number;
  readonly activity: KnightActivity;
  /** The number on the raised flag. */
  readonly needsYou: number;
  readonly onBackup: boolean;
  /** 0 to 1, how full its memory is. */
  readonly contextUsage: number;
  /** A one-off movement, played once for each `cueId`. */
  readonly gesture: string | null;
  readonly cueId: string | null;
  /** The agent that called this one in for its current run. */
  readonly worksFor: string | null;
  /** The reply it is writing right now. */
  readonly messageId: string | null;
}

export function sameKnightState(a: KnightState, b: KnightState): boolean {
  return (
    a.temperament === b.temperament &&
    a.identity === b.identity &&
    a.activity === b.activity &&
    a.needsYou === b.needsYou &&
    a.onBackup === b.onBackup &&
    a.contextUsage === b.contextUsage &&
    a.gesture === b.gesture &&
    a.cueId === b.cueId &&
    a.worksFor === b.worksFor &&
    a.messageId === b.messageId
  );
}

/** How long a finished run is celebrated. After that the knight rests. */
export const KNIGHT_RESULT_MS = 8_000;

const RESTING = {
  needsYou: 0,
  onBackup: false,
  contextUsage: 0,
  gesture: null,
  cueId: null,
  worksFor: null,
  messageId: null,
} as const;

/** The newest turn's open items say which kind of work "Coding" is. */
function workOf(projection: ThreadStructure): KnightActivity {
  const turn = projection.runs.at(-1);
  const open = projection.turnItems.filter(
    (item) => item.runId === turn?.id && (item.status === "running" || item.status === "pending"),
  );
  if (open.some((item) => item.type === "file_change")) return "Writing";
  if (open.some((item) => item.type === "web_search" || item.type === "file_search"))
    return "Searching";
  return "Coding";
}

/** Whether the thing the run is waiting for is a permission or an answer. */
function waitOf(projection: ThreadStructure): "AskPermission" | "NeedsYou" {
  const turn = projection.runs.at(-1);
  return projection.turnItems.some(
    (item) =>
      item.runId === turn?.id &&
      item.type === "approval_request" &&
      projection.runtimeRequests.some(
        (request) => request.id === item.requestId && request.status === "pending",
      ),
  )
    ? "AskPermission"
    : "NeedsYou";
}

function working(run: BotRun, projection: ThreadStructure | null): Partial<KnightState> {
  if (run.status === "queued") return { activity: "GettingReady" };
  const event = deriveKingsBotEvent(run, projection);
  if (!event || !projection) return { activity: "Thinking" };
  const shared = {
    gesture: event.gesture,
    cueId: event.cueId,
    contextUsage: event.contextUsage ?? 0,
  };
  if (event.activity === "Listening")
    return { ...shared, gesture: null, activity: waitOf(projection), needsYou: 1 };
  if (event.activity === "Coding") return { ...shared, activity: workOf(projection) };
  if (event.activity === "Speaking")
    return { ...shared, activity: "Speaking", messageId: event.messageId ?? null };
  return { ...shared, activity: "Thinking" };
}

export function deriveKnightState({
  bot,
  summary,
  projection,
  offline,
  speaking,
  nowMs,
}: {
  readonly bot: Bot;
  readonly summary: BotSummary;
  /** The thread of its running run, when it is loaded. */
  readonly projection: ThreadStructure | null;
  readonly offline: boolean;
  /** True while KingsCode reads one of its replies aloud. */
  readonly speaking: boolean;
  readonly nowMs: number;
}): KnightState {
  if (offline) return { ...RESTING, activity: "Offline" };
  if (bot.paused) return { ...RESTING, activity: "Sleep" };
  const questions = needsYouItems(summary).length;
  const run = activeBotRun(summary);
  // It stands still until you choose, so it must not look busy.
  if (run && runAwaitsChoice(run, summary))
    return { ...RESTING, activity: "NeedsYou", needsYou: questions };
  if (run) {
    return {
      ...RESTING,
      activity: "Thinking",
      onBackup: run.usedBackup,
      worksFor: run.summonedByBotId,
      ...working(run, projection),
      ...(speaking ? { activity: "Speaking" as const } : {}),
    };
  }
  if (questions > 0) return { ...RESTING, activity: "NeedsYou", needsYou: questions };
  if (speaking) return { ...RESTING, activity: "Speaking" };
  const latest = summary.runs[0];
  const settled = latest ? { cueId: `${latest.id}:${latest.status}` } : {};
  const mood = botMood(bot, summary, nowMs);
  const age = latest?.finishedAt ? nowMs - Date.parse(latest.finishedAt) : Infinity;
  if (mood !== "failing" && !(age <= KNIGHT_RESULT_MS)) return { ...RESTING, activity: "Idle" };
  switch (mood) {
    case "failing":
      return { ...RESTING, ...settled, activity: "Error" };
    case "celebrating":
      return { ...RESTING, ...settled, activity: "Success", gesture: "Celebrate" };
    case "quiet":
      return { ...RESTING, ...settled, activity: "AllClear", gesture: "Nod" };
    default:
      return { ...RESTING, activity: "Idle" };
  }
}

const CHAT_ACTIVITIES: Readonly<Record<string, KnightActivity>> = {
  Thinking: "Thinking",
  Coding: "Coding",
  Speaking: "Speaking",
  Listening: "NeedsYou",
};

/** The knight of a specialist whose chat is floated on its own, told by that chat alone. */
export function chatKnightState({
  mood,
  event,
  needsPermission,
}: {
  readonly mood: BotMood;
  readonly event: KingsBotEvent | null;
  readonly needsPermission: boolean;
}): KnightState {
  const shared = {
    ...RESTING,
    onBackup: mood === "backup",
    contextUsage: event?.contextUsage ?? 0,
    gesture: event?.gesture ?? null,
    cueId: event?.cueId ?? null,
  };
  switch (mood) {
    case "needs-you":
      return {
        ...shared,
        gesture: null,
        needsYou: 1,
        activity: needsPermission ? "AskPermission" : "NeedsYou",
      };
    case "waking":
      return { ...RESTING, activity: "GettingReady" };
    case "working":
    case "backup":
      return { ...shared, activity: CHAT_ACTIVITIES[event?.activity ?? ""] ?? "Thinking" };
    case "celebrating":
      return { ...shared, activity: "Success" };
    case "quiet":
      return { ...shared, activity: "AllClear" };
    case "failing":
      return { ...shared, activity: "Error" };
    case "paused":
      return { ...RESTING, activity: "Sleep" };
    case "idle":
      return { ...RESTING, activity: "Idle" };
  }
}

/** What you do with a floating knight comes before what its agent does. */
export function attendedKnightState(
  state: KnightState,
  user: {
    readonly voice: "idle" | "starting" | "recording" | "transcribing" | "error";
    /** Counts how often it has asked again for your answer. */
    readonly reminder: number;
  },
): KnightState {
  if (user.voice === "starting" || user.voice === "recording")
    return { ...state, activity: "Listening", gesture: null };
  if (user.voice === "transcribing") return { ...state, activity: "Thinking", gesture: null };
  if (user.reminder > 0) {
    return {
      ...state,
      gesture: "Wave",
      cueId: `${state.cueId ?? "waiting"}:again:${user.reminder}`,
    };
  }
  return state;
}
