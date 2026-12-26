import {
  addLocalCalendarDays,
  formatSendLaterTime,
  localDateAt,
} from "@kingscode/client-runtime/send-later-time";
import type { SendLaterCommandNeedsCorrection } from "@kingscode/client-runtime/send-later-command";
import {
  isUnknownUnionMember,
  ScheduledMessageRpcError,
  type EnvironmentId,
  type ProviderInstanceId,
  type ScheduledMessageListView,
  type ScheduledMessageSummary,
  type ScheduledMessageTrigger,
  type ServerProviderUsageLimits,
  type ThreadId,
  type TurnId,
} from "@kingscode/contracts";
import type { TimestampFormat } from "@kingscode/contracts/settings";
import { thrownErrorMessage } from "@kingscode/client-runtime/errors";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@kingscode/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@kingscode/shared/composerInlineTokens";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

/** A scheduled message and the machine that will send it; ids are unique only per machine. */
export interface ScheduledMessageEntry {
  readonly environmentId: EnvironmentId;
  readonly message: ScheduledMessageSummary;
}

export const scheduledMessageKey = (entry: ScheduledMessageEntry): string =>
  `${entry.environmentId}:${entry.message.id}`;

const ATTENTION_STATUSES: ReadonlySet<string> = new Set(["missed", "needs_review", "agent_failed"]);

/** Which half of the open messages one belongs to: waiting its turn, or waiting for the user. */
export const scheduledMessageOpenView = (
  message: Pick<ScheduledMessageSummary, "status">,
): Exclude<ScheduledMessageListView, "history"> =>
  ATTENTION_STATUSES.has(message.status) ? "attention" : "upcoming";

const isUnsent = (message: Pick<ScheduledMessageSummary, "status">) =>
  ["pending", "dispatching", "missed", "needs_review"].includes(message.status);

/** A thread's messages not sent yet, soonest first. Sent ones are in its queue or timeline. */
export function unsentMessagesForThread(
  messages: ReadonlyArray<ScheduledMessageSummary>,
  threadId: ThreadId,
): ReadonlyArray<ScheduledMessageSummary> {
  return messages.filter(
    (message) =>
      isUnsent(message) &&
      !isUnknownUnionMember(message.destination) &&
      message.destination.type === "thread" &&
      message.destination.threadId === threadId,
  );
}

export function compareScheduledMessages(
  left: ScheduledMessageSummary,
  right: ScheduledMessageSummary,
): number {
  // A message waiting for a thread has no time yet, so it follows the ones that do.
  return (
    (left.dueAtMs ?? Number.POSITIVE_INFINITY) - (right.dueAtMs ?? Number.POSITIVE_INFINITY) ||
    left.createdAtMs - right.createdAtMs ||
    left.id.localeCompare(right.id)
  );
}

export function scheduledMessageStatusLabel(
  message: Pick<ScheduledMessageSummary, "status">,
  resolve: MessageResolver,
): string {
  switch (message.status) {
    case "pending":
      return resolve(msg("Scheduled"));
    case "missed":
      return resolve(msg("Missed", { $context: "a scheduled message whose time passed" }));
    case "needs_review":
      return resolve(msg("Needs review"));
    case "dispatching":
      return resolve(msg("Sending"));
    case "queued":
      return resolve(msg("Sent · In queue"));
    case "running":
      return resolve(msg("Sent · Agent working"));
    case "completed":
      return resolve(msg("Sent"));
    case "agent_failed":
      return resolve(msg("Sent · Agent failed"));
    case "interrupted":
      return resolve(msg("Sent · Stopped"));
    case "cancelled":
      return resolve(msg("Cancelled"));
    case "removed_from_queue":
      return resolve(msg("Removed from queue"));
    default:
      return resolve(msg("Unknown status"));
  }
}

/** What went wrong, and what the user can do about it. */
export function scheduledMessageProblem(
  message: Pick<ScheduledMessageSummary, "status" | "error">,
  resolve: MessageResolver,
): string | null {
  if (message.status === "missed" && message.error === null) {
    return resolve(
      msg("It was more than an hour late, so it was not sent. Send it now or pick a new time."),
    );
  }
  if (message.error === null) return null;
  switch (message.error.code) {
    case "target_deleted":
      return resolve(msg("Its thread was deleted."));
    case "target_archived":
      return resolve(msg("Its thread is archived. Unarchive the thread, then send it."));
    case "permission_changed":
      return resolve(
        msg(
          "The thread now gives the agent more access than when you scheduled this. Sending or rescheduling it accepts that.",
        ),
      );
    case "access_revoked":
      return resolve(
        msg(
          "The device that scheduled this no longer has access. Send or reschedule it to approve it yourself.",
        ),
      );
    case "usage_still_limited":
      return resolve(msg("The usage limit was still in place each time it was due."));
    case "source_failed":
      return resolve(msg("The thread it was waiting for did not finish successfully."));
    case "source_unavailable":
      return resolve(msg("The thread it was waiting for is gone."));
    // The daemon's own text names the agent, folder or file.
    default:
      return message.error.message;
  }
}

/** When or on what condition a message goes out. */
export function scheduledTriggerLabel(
  message: Pick<ScheduledMessageSummary, "trigger" | "dueAtMs">,
  options: {
    readonly nowMs: number;
    readonly timeZone: string;
    readonly timestampFormat: TimestampFormat;
    readonly locale: string | undefined;
    readonly sourceTitle: string | null;
    readonly resolve: MessageResolver;
  },
): string {
  const { resolve, sourceTitle } = options;
  const { trigger } = message;
  const format = (sendAtMs: number) =>
    formatSendLaterTime({
      sendAtMs,
      nowMs: options.nowMs,
      timeZone: options.timeZone,
      timestampFormat: options.timestampFormat,
      ...(options.locale === undefined ? {} : { locale: options.locale }),
      resolve,
    });
  if (isUnknownUnionMember(trigger)) {
    return message.dueAtMs === null
      ? resolve(msg("Update KingsCode to see when this is sent"))
      : format(message.dueAtMs);
  }
  switch (trigger.type) {
    case "at":
      return format(trigger.sendAtMs);
    case "usage_reset":
      return resolve(
        msg("When usage resets, {time}", { time: format(message.dueAtMs ?? trigger.expectedAtMs) }),
      );
    case "after_turn":
      return sourceTitle === null
        ? resolve(msg("After another thread's current turn succeeds"))
        : resolve(msg("After the current turn in “{title}” succeeds", { title: sourceTitle }));
  }
}

/** The start of the message as plain text, with chips and file links by name. */
export function scheduledMessagePreview(
  message: Pick<ScheduledMessageSummary, "preview" | "attachmentCount">,
  resolve: MessageResolver,
): string {
  const text = isAttachmentOnlyBootstrapPrompt(message.preview)
    ? ""
    : composerFileLinksToPlainText(
        replaceComposerContextReferences(message.preview, ({ label, start, end }) =>
          // The composer sets chips apart; as plain text a name would run into the next word.
          [
            /\w/.test(message.preview.charAt(start - 1)) ? " " : "",
            label,
            /\w/.test(message.preview.charAt(end)) ? " " : "",
          ].join(""),
        ),
      )
        .replace(/\s+/g, " ")
        .trim();
  return (
    text ||
    resolve(
      msg("{count, plural, one {{count} attachment} other {{count} attachments}}", {
        count: message.attachmentCount,
      }),
    )
  );
}

/** Splits messages, already in order, by the local day they are for. */
export function groupByDay(
  entries: ReadonlyArray<ScheduledMessageEntry>,
  timeOf: (message: ScheduledMessageSummary) => number | null,
  timeZone: string,
): ReadonlyArray<{
  readonly key: string;
  readonly atMs: number | null;
  readonly entries: ReadonlyArray<ScheduledMessageEntry>;
}> {
  const groups: Array<{ key: string; atMs: number | null; entries: ScheduledMessageEntry[] }> = [];
  for (const entry of entries) {
    const atMs = timeOf(entry.message);
    const day = atMs === null ? null : localDateAt(atMs, timeZone);
    const key = day === null ? "waiting" : `${day.year}-${day.month}-${day.day}`;
    const last = groups.at(-1);
    if (last?.key === key) last.entries.push(entry);
    else groups.push({ key, atMs, entries: [entry] });
  }
  return groups;
}

/** The heading of a day's messages; null is for the ones that have no time yet. */
export function scheduledDayLabel(
  atMs: number | null,
  options: {
    readonly nowMs: number;
    readonly timeZone: string;
    readonly locale: string | undefined;
    readonly resolve: MessageResolver;
  },
): string {
  const { timeZone, resolve } = options;
  if (atMs === null) {
    return resolve(msg("When ready", { $context: "scheduled messages waiting for a thread" }));
  }
  const day = localDateAt(atMs, timeZone);
  const today = localDateAt(options.nowMs, timeZone);
  const isDay = (offset: number) => {
    const other = addLocalCalendarDays(today, offset);
    return day.year === other.year && day.month === other.month && day.day === other.day;
  };
  if (isDay(0)) return resolve(msg("Today"));
  if (isDay(1)) return resolve(msg("Tomorrow"));
  if (isDay(-1)) return resolve(msg("Yesterday"));
  return new Intl.DateTimeFormat(options.locale, {
    timeZone,
    weekday: "long",
    month: "long",
    day: "numeric",
    ...(day.year === today.year ? {} : { year: "numeric" }),
  }).format(atMs);
}

type HistoryMessage = Pick<ScheduledMessageSummary, "id">;

interface HistoryPages<Message extends HistoryMessage> {
  readonly messages: ReadonlyArray<Message>;
  readonly nextCursor: string | null;
}

/** Two stretches of history as one, keeping the newer copy of a message that is in both. */
function joinHistoryPages<Message extends HistoryMessage>(
  newer: ReadonlyArray<Message>,
  older: ReadonlyArray<Message>,
): ReadonlyArray<Message> {
  const seen = new Set(newer.map((message) => message.id));
  return [...newer, ...older.filter((message) => !seen.has(message.id))];
}

/**
 * Puts the newest page of history in front of what is loaded, keeping how far back that reaches.
 * When more than a page finished in between, the two don't meet: then only the newest page counts,
 * so its cursor leads through the ones in the middle.
 */
export function mergeHistoryPage<Message extends HistoryMessage>(
  loaded: HistoryPages<Message>,
  newest: HistoryPages<Message>,
): HistoryPages<Message> {
  const known = new Set(loaded.messages.map((message) => message.id));
  if (newest.nextCursor === null || !newest.messages.some((message) => known.has(message.id))) {
    return newest;
  }
  return {
    messages: joinHistoryPages(newest.messages, loaded.messages),
    nextCursor: loaded.nextCursor,
  };
}

/**
 * Puts the older page read at `cursor` behind what is loaded. When a newer page replaced that
 * meanwhile, the older one no longer follows on from it and is dropped.
 */
export function appendHistoryPage<Message extends HistoryMessage>(
  loaded: HistoryPages<Message>,
  cursor: string,
  older: HistoryPages<Message>,
): HistoryPages<Message> {
  if (loaded.nextCursor !== cursor) return loaded;
  return {
    messages: joinHistoryPages(loaded.messages, older.messages),
    nextCursor: older.nextCursor,
  };
}

/** One reset a message can wait for. */
export interface UsageResetOption {
  readonly key: string;
  /** Null for the limit that stopped a thread, which names no window. */
  readonly label: string | null;
  readonly exhausted: boolean;
  readonly resetsAtMs: number;
  readonly trigger: Extract<ScheduledMessageTrigger, { type: "usage_reset" }>;
}

/**
 * The resets known for an agent's account: the limit that stopped this thread, then the windows
 * already used up, then the rest, each soonest first.
 */
export function usageResetOptions(input: {
  readonly nowMs: number;
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly usageLimits: ServerProviderUsageLimits | undefined;
  readonly stopped: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly resetsAtMs: number;
  } | null;
}): ReadonlyArray<UsageResetOption> {
  const { nowMs, providerInstanceId, stopped } = input;
  const windows = (input.usageLimits?.unavailable ? [] : (input.usageLimits?.windows ?? []))
    .flatMap((window) => {
      if (isUnknownUnionMember(window) || window.resetsAt === undefined) return [];
      if (window.modelIds !== undefined && !window.modelIds.includes(input.model)) return [];
      const resetsAtMs = Date.parse(window.resetsAt);
      if (!(resetsAtMs > nowMs)) return [];
      return [
        {
          key: window.id,
          label: window.label,
          exhausted: window.usedPercent >= 100,
          resetsAtMs,
          trigger: {
            type: "usage_reset" as const,
            providerInstanceId,
            limitId: window.id,
            sourceThreadId: null,
            sourceTurnId: null,
            expectedAtMs: resetsAtMs,
          },
        },
      ];
    })
    .sort(
      (left, right) =>
        Number(right.exhausted) - Number(left.exhausted) || left.resetsAtMs - right.resetsAtMs,
    );
  if (stopped === null || stopped.resetsAtMs <= nowMs) return windows;
  return [
    {
      key: "stopped-thread",
      label: null,
      exhausted: true,
      resetsAtMs: stopped.resetsAtMs,
      trigger: {
        type: "usage_reset",
        providerInstanceId,
        limitId: null,
        sourceThreadId: stopped.threadId,
        sourceTurnId: stopped.turnId,
        expectedAtMs: stopped.resetsAtMs,
      },
    },
    ...windows,
  ];
}

/** Why `/schedule` could not be read as one exact time, in terms of what was typed. */
export function sendLaterCorrectionNotice(
  correction: Pick<SendLaterCommandNeedsCorrection, "reason" | "offendingPhrase" | "candidates">,
  resolve: MessageResolver,
): string {
  const phrase = correction.offendingPhrase;
  switch (correction.reason) {
    case "ambiguous_time":
    case "ambiguous_date":
    case "ambiguous_weekday":
    case "ambiguous_midnight":
      return resolve(msg("“{phrase}” could mean more than one time. Pick one.", { phrase }));
    case "ambiguous_local_time":
      return resolve(
        msg("The clocks go back that day, so “{phrase}” happens twice. Pick one.", { phrase }),
      );
    case "nonexistent":
      return resolve(
        msg("The clocks go forward that day and skip “{phrase}”. Pick another time.", { phrase }),
      );
    case "missing_time":
      return resolve(msg("“{phrase}” has no time of day. Pick one.", { phrase }));
    case "past":
      return resolve(msg("“{phrase}” is in the past. Pick a later time.", { phrase }));
    case "too_far":
      return resolve(msg("“{phrase}” is more than a year away. Pick a sooner time.", { phrase }));
    case "trailing_text":
      return resolve(msg("Check the time, and that the rest of the line is your message."));
    default:
      return resolve(msg("“{phrase}” is not a time KingsCode understands. Pick one.", { phrase }));
  }
}

const isScheduleRpcError = Schema.is(ScheduledMessageRpcError);

/** True when a save may have reached the daemon although its answer never came back. */
export const isUnconfirmedScheduleError = (error: unknown): boolean =>
  isScheduleRpcError(error) && error.code === "unavailable";

/** What to tell the user when the daemon refuses a change to a scheduled message. */
export function scheduleErrorMessage(error: unknown, resolve: MessageResolver): string {
  if (isScheduleRpcError(error)) {
    switch (error.code) {
      case "already_claimed":
        return resolve(msg("It was already sent or cancelled."));
      case "revision_conflict":
        return resolve(msg("It was changed somewhere else. Check it and try again."));
      case "not_found":
        return resolve(msg("It no longer exists."));
      case "unavailable":
        return resolve(msg("The environment did not answer. Check the connection and try again."));
      case "unsupported_trigger":
      case "unsupported_payload":
        return resolve(
          msg("That environment can't schedule this message. Update KingsCode there first."),
        );
    }
  }
  return thrownErrorMessage(error, resolve) ?? resolve(msg("An error occurred."));
}
