// The desktop pet's protocol with the main window, kept free of React and Tauri for tests.
import type { ThreadPendingApproval } from "@kingscode/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@kingscode/contracts";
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

const approval = Schema.Struct({
  requestId: RuntimeRequestId,
  /** Everything the request asks for, or null when it has to be answered in KingsCode. */
  details: Schema.NullOr(
    Schema.Struct({
      text: Schema.NonEmptyString,
      rawInput: Schema.NullOr(Schema.String),
      appName: Schema.NullOr(Schema.String),
      reason: Schema.NullOr(Schema.String),
    }),
  ),
});
export type PetApproval = typeof approval.Type;

/** The most text, in UTF-16 units, that can be read through in the pet's small card. */
const PET_APPROVAL_LENGTH = 600;

/**
 * The oldest pending approval as the pet offers it. The pet only shows a request it can show in
 * full and answer with a plain yes or no. Long ones, and ones that come with a warning, their
 * own explanation or a list of hooks, are left to KingsCode.
 */
export function petApproval(approvals: ReadonlyArray<ThreadPendingApproval>): PetApproval | null {
  const oldest = approvals.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  if (!oldest) return null;
  const { requestId, detail, appName = null, reason = null, options } = oldest;
  const rawInput = oldest.rawInput && oldest.rawInput !== detail ? oldest.rawInput : null;
  const answerable = (decision: "accept" | "decline") =>
    !options || options.some((option) => option.decision === decision && !option.warning);
  const length = [detail, rawInput, appName, reason].reduce(
    (total, text) => total + (text?.length ?? 0),
    0,
  );
  const fits =
    oldest.responseCapability === "live" &&
    !oldest.pushHooks &&
    !oldest.fullAccessOverride &&
    answerable("accept") &&
    answerable("decline") &&
    length <= PET_APPROVAL_LENGTH;
  return {
    requestId,
    details: fits && detail ? { text: detail, rawInput, appName, reason } : null,
  };
}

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
  readonly approval?: PetApproval | null;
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
  approval: Schema.optional(Schema.NullOr(approval)),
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

/** What the main window sends the pet. */
export interface PetSnapshot {
  readonly type: "snapshot";
  readonly mode?: "bot" | "thread";
  readonly watchedThread?: PetWatchedThread | null;
  readonly live?: KingsBotEvent | null;
  readonly publisherId?: string;
  readonly bot: CompanionBot | null;
  readonly thread?: PetThread;
  readonly canSend?: boolean;
  readonly detail?: string | null;
}

const approvalAnswer = Schema.Struct({
  type: Schema.Literal("approval"),
  id: Schema.String,
  requestId: Schema.String,
  /** The request the user read, so the answer never reaches the one that came after it. */
  approvalId: RuntimeRequestId,
  decision: Schema.Literals(["accept", "decline"]),
});
/** The user's answer to a thread's approval request. */
export type PetApprovalAnswer = typeof approvalAnswer.Type;
const isPetApprovalAnswer = Schema.is(approvalAnswer);

/** What the pet asks the main window to do. The pet itself calls no app commands. */
export type PetRequest =
  | { type: "send"; id: string; text: string; requestId: string; threadKey: string | null }
  | PetApprovalAnswer
  | { readonly type: "ready" }
  | { readonly type: "open" }
  | { readonly type: "hide" }
  | { readonly type: "voice"; readonly action: PetVoiceAction };

/** The main window records for the pet: starting, finishing or dropping a voice note. */
export type PetVoiceAction = "start" | "stop" | "cancel";

const voiceState = Schema.Struct({
  type: Schema.Literal("voice"),
  phase: Schema.Literals(["idle", "starting", "recording", "transcribing", "error"]),
  /** Microphone loudness from 0 to 1. */
  level: Schema.Number,
  error: Schema.NullOr(Schema.String),
});
/** How far the pet's voice note is, sent while the main window records it. */
export type PetVoiceState = typeof voiceState.Type;
export const isPetVoiceState = Schema.is(voiceState);
export const NO_VOICE: PetVoiceState = { type: "voice", phase: "idle", level: 0, error: null };

/** A finished voice note's words. The pet sends them the way it sends a typed message. */
const transcript = Schema.Struct({
  type: Schema.Literal("transcript"),
  text: Schema.NonEmptyString,
});
export type PetTranscript = typeof transcript.Type;
export const isPetTranscript = Schema.is(transcript);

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
  if (data.type === "approval") return isPetApprovalAnswer(data);
  if (data.type === "voice") {
    return (
      "action" in data &&
      (data.action === "start" || data.action === "stop" || data.action === "cancel")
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
 * What the bot acts out. The user comes first: it listens to a voice note and greets a hover, but
 * a hover never covers up work, a question or a failure. Cues keep the run's own prefix, so going
 * back to its activity does not replay a gesture it already made.
 */
export function petLiveEvent(
  live: KingsBotEvent | null,
  user: {
    readonly voice: PetVoiceState["phase"];
    /** Whether the bot has no task on hand. A run's own activity decides when there is one. */
    readonly idle: boolean;
    /** Counts greetings while the pointer is over the bot, or null when it is not. */
    readonly greeting: number | null;
    /** Counts how often the bot has asked again for the user's answer. */
    readonly reminder: number;
  },
): KingsBotEvent | undefined {
  const run = live?.cueId.split(":")[0] ?? "pet";
  if (user.voice === "starting" || user.voice === "recording")
    return {
      activity: "Listening",
      expression: "WaveformEyes",
      gesture: null,
      cueId: run + ":voice",
    };
  if (user.voice === "transcribing")
    return {
      activity: "Thinking",
      expression: "LoadingDots",
      gesture: null,
      cueId: run + ":voice",
    };
  if (user.greeting !== null && (live ? live.activity === "Idle" : user.idle))
    return {
      ...live,
      activity: "Idle",
      expression: "Delighted",
      gesture: "Wave",
      cueId: run + ":hello:" + user.greeting,
    };
  if (live && user.reminder > 0) return { ...live, cueId: live.cueId + ":again:" + user.reminder };
  return live ?? undefined;
}
