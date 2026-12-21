// The desktop pet's protocol with the main window, kept free of React and Tauri for tests.
import type { BotItem } from "@kingscode/protocol";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { KingsBotEvent } from "./kingsBotEvents";
import type { BotMood } from "./botAvatar.logic";
import type { CompanionBot } from "./companion";
import type { PetThread } from "./PetThreadContext";

const Target = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("bot"), botId: Schema.NonEmptyString }),
  Schema.Struct({
    kind: Schema.Literal("thread"),
    environmentId: EnvironmentId,
    threadId: ThreadId,
    botId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
]);
export type PetTarget = typeof Target.Type;
export const PetSetting = Schema.NullOr(Schema.Union([Schema.NonEmptyString, Target]));
export function decodePetTarget(value: unknown): PetTarget | null {
  if (!Schema.is(PetSetting)(value)) return null;
  return typeof value === "string" ? { kind: "bot", botId: value } : value;
}
export const encodePetTarget = Schema.encodeSync(Schema.NullOr(Target));

export interface PetWatchedThread {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectName?: string | null;
  readonly mood: BotMood;
  readonly status: string;
  readonly detail: string | null;
  readonly canSend: boolean;
}

const mood = Schema.Literals([
  "idle",
  "waking",
  "working",
  "backup",
  "needs-you",
  "celebrating",
  "quiet",
  "paused",
  "failing",
]);
const watched = Schema.Struct({
  key: Schema.NonEmptyString,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
  projectName: Schema.optional(Schema.NullOr(Schema.String)),
  mood,
  status: Schema.String,
  detail: Schema.NullOr(Schema.String),
  canSend: Schema.Boolean,
});
const liveEvent = Schema.Struct({
  activity: Schema.String,
  gesture: Schema.NullOr(Schema.String),
  cueId: Schema.String,
  expression: Schema.optional(Schema.String),
  messageId: Schema.optional(Schema.String),
  streamLength: Schema.optional(Schema.Number),
  contextUsage: Schema.optional(Schema.Number),
});
const petThread = Schema.Struct({
  key: Schema.NonEmptyString,
  title: Schema.String,
  status: Schema.String,
  mood,
  detail: Schema.optional(Schema.NullOr(Schema.String)),
  live: Schema.optional(Schema.NullOr(liveEvent)),
});

export const PET_CHANNEL = "kingscode-bot-pet";
export const PET_WINDOW_LABEL = "bot-pet";

/** Most answers the pet offers as buttons. A longer list is answered on the Bots page. */
export const PET_MAX_OPTIONS = 4;

/** A question the bot asked, with the answers it offered, as the pet shows it. */
export interface PetQuestion {
  readonly itemId: string;
  readonly ask: string;
  readonly options: ReadonlyArray<string>;
  readonly recommended: string | null;
}

/** What the main window sends the pet: its bot, and the question to answer if there is one. */
export interface PetSnapshot {
  readonly type: "snapshot";
  readonly mode?: "bot" | "thread";
  readonly watchedThread?: PetWatchedThread | null;
  readonly live?: KingsBotEvent | null;
  readonly publisherId?: string;
  readonly bot: CompanionBot | null;
  readonly question: PetQuestion | null;
  readonly thread?: PetThread;
  readonly canSend?: boolean;
  readonly detail?: string | null;
}

/** What the pet asks the main window to do. The pet itself calls no app commands. */
export type PetRequest =
  | { type: "send"; id: string; text: string; requestId: string; threadKey: string | null }
  | { readonly type: "ready" }
  | { readonly type: "open" }
  | { readonly type: "hide" }
  | { readonly type: "answer"; readonly itemId: string; readonly answer: string };

export function isPetRequest(data: unknown): data is PetRequest {
  if (typeof data !== "object" || data === null || !("type" in data)) return false;
  if (data.type === "send") {
    return (
      "id" in data &&
      typeof data.id === "string" &&
      "requestId" in data &&
      typeof data.requestId === "string" &&
      "text" in data &&
      typeof data.text === "string" &&
      data.text.trim().length > 0 &&
      "threadKey" in data &&
      (data.threadKey === null || typeof data.threadKey === "string")
    );
  }
  if (data.type === "answer") {
    return (
      "itemId" in data &&
      typeof data.itemId === "string" &&
      "answer" in data &&
      typeof data.answer === "string"
    );
  }
  return data.type === "ready" || data.type === "open" || data.type === "hide";
}

export function isPetSnapshot(data: unknown): data is PetSnapshot {
  return (
    typeof data === "object" &&
    data !== null &&
    "type" in data &&
    data.type === "snapshot" &&
    "bot" in data &&
    "question" in data &&
    (!("mode" in data) || data.mode === "bot" || data.mode === "thread") &&
    (!("mode" in data) ||
      data.mode !== "thread" ||
      ("watchedThread" in data && data.watchedThread != null)) &&
    (!("watchedThread" in data) ||
      data.watchedThread === null ||
      Schema.is(watched)(data.watchedThread)) &&
    (!("live" in data) || data.live === null || Schema.is(liveEvent)(data.live)) &&
    (!("thread" in data) || data.thread === undefined || Schema.is(petThread)(data.thread))
  );
}

/**
 * The question the pet offers to answer: the first item waiting on the user whose bot offered
 * between one and `PET_MAX_OPTIONS` answers. Open questions and long lists stay on the Bots page,
 * where there is room to type or read.
 */
export function petQuestion(items: ReadonlyArray<BotItem>): PetQuestion | null {
  for (const item of items) {
    const question = item.question;
    if (item.status !== "needs_you" || !question) continue;
    if (question.options.length === 0 || question.options.length > PET_MAX_OPTIONS) continue;
    const recommended = question.recommended;
    return {
      itemId: item.id,
      ask: question.ask,
      options: question.options,
      recommended: recommended && question.options.includes(recommended) ? recommended : null,
    };
  }
  return null;
}

/**
 * Whether an answer from the pet may be sent: it must be one of the answers offered for the
 * question the main window is showing right now, so a stale or forged message changes nothing.
 */
export function isOfferedAnswer(
  question: PetQuestion | null,
  request: { readonly itemId: string; readonly answer: string },
): boolean {
  return (
    question !== null &&
    question.itemId === request.itemId &&
    question.options.includes(request.answer)
  );
}

/**
 * Whether the pet raises a speech bubble with the bot's status. Only moments worth looking up for
 * do, so the corner of the screen stays calm while the bot simply works.
 */
export function petSpeaks(bot: Pick<CompanionBot, "mood" | "activity">): boolean {
  if (bot.activity === "Speaking") return true;
  return bot.mood === "needs-you" || bot.mood === "celebrating" || bot.mood === "failing";
}
