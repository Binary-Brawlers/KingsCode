/** The "When" row: a few plain choices that stand for a bot's schedules and event triggers. */
import type { BotEventTrigger, BotSchedule, ScheduledTaskUpsertSchedule } from "@kingscode/protocol";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import type { DraftedSchedule } from "../botQuickDraft.logic";
import {
  emptyEventTriggerDraft,
  type EventTriggerDraft,
  scheduleDescription,
  scheduledTaskScheduleToUpsertSchedule,
} from "../botTriggers.logic";

export type KnightWhenKind = "ask" | "day" | "weekdays" | "friday" | "pull_request" | "other";

export interface KnightWhen {
  readonly kind: KnightWhenKind;
  /** `HH:MM`, for the choices that have a time. */
  readonly time: string;
  /** What `other` stands for: a schedule the plain choices cannot say. */
  readonly other: { readonly title: string; readonly schedule: ScheduledTaskUpsertSchedule } | null;
}

export const ONLY_WHEN_ASKED: KnightWhen = { kind: "ask", time: "09:00", other: null };

const DAYS = {
  day: [],
  weekdays: [1, 2, 3, 4, 5],
  friday: [5],
} as const satisfies Partial<Record<KnightWhenKind, readonly number[]>>;

const TITLES = {
  day: "Daily check-in",
  weekdays: "Weekday check-in",
  friday: "Friday check-in",
} as const;

export function hasTime(kind: KnightWhenKind): kind is keyof typeof DAYS {
  return kind in DAYS;
}

function whenFromSchedule(title: string, schedule: ScheduledTaskUpsertSchedule): KnightWhen {
  if (schedule.type === "fixed_time") {
    const days = [...new Set(schedule.weekdays)].sort((a, b) => a - b);
    const every = days.length === 7 ? [] : days;
    for (const kind of ["day", "weekdays", "friday"] as const) {
      if (DAYS[kind].join() === every.join()) {
        return { kind, time: schedule.timeOfDay, other: null };
      }
    }
  }
  return { kind: "other", time: "09:00", other: { title, schedule } };
}

export function whenFromDraft(sentence: string, drafted: DraftedSchedule | null): KnightWhen {
  if (drafted !== null) return whenFromSchedule(drafted.title, drafted.schedule);
  return /\bpull requests? opens?\b|\b(every|each|any) (new )?pull request\b/i.test(sentence)
    ? { ...ONLY_WHEN_ASKED, kind: "pull_request" }
    : ONLY_WHEN_ASKED;
}

/** What starts a bot now. A switched-off record stays here, to be switched on again as it was. */
export interface StoredWhen {
  readonly when: KnightWhen;
  readonly schedule: BotSchedule | null;
  readonly trigger: BotEventTrigger | null;
}

function opensPullRequest({ automation }: BotEventTrigger): boolean {
  return (
    automation.conditions.length === 0 &&
    automation.trigger.type === "pull_request_state" &&
    automation.trigger.state === "open"
  );
}

/** `null` when it takes the full list to say what starts the bot. */
export function whenFromTriggers(
  schedules: ReadonlyArray<BotSchedule>,
  triggers: ReadonlyArray<BotEventTrigger>,
): StoredWhen | null {
  const timed = schedules.filter(({ task }) => task.enabled);
  const events = triggers.filter(({ automation }) => automation.enabled);
  if (timed.length + events.length > 1) return null;
  const schedule = timed[0] ?? schedules[0] ?? null;
  const trigger = events[0] ?? triggers.find(opensPullRequest) ?? null;
  if (events.length === 1) {
    if (trigger === null || !opensPullRequest(trigger)) return null;
    return { when: { ...ONLY_WHEN_ASKED, kind: "pull_request" }, schedule, trigger };
  }
  if (timed.length === 0 || schedule === null) {
    return { when: ONLY_WHEN_ASKED, schedule, trigger };
  }
  const when = whenFromSchedule(
    schedule.task.title,
    scheduledTaskScheduleToUpsertSchedule(schedule.task.schedule),
  );
  return { when, schedule, trigger };
}

export function sameWhen(a: KnightWhen, b: KnightWhen): boolean {
  return a.kind === b.kind && (!hasTime(a.kind) || a.time === b.time);
}

/** The schedule to save, or `null` when the choice is not one. */
export function schedulePayload(
  when: KnightWhen,
): { readonly title: string; readonly schedule: ScheduledTaskUpsertSchedule } | null {
  if (when.kind === "other") return when.other;
  if (!hasTime(when.kind)) return null;
  return {
    title: TITLES[when.kind],
    schedule: { type: "fixed_time", timeOfDay: when.time, weekdays: [...DAYS[when.kind]] },
  };
}

export function pullRequestTrigger(prompt: string): EventTriggerDraft {
  return {
    ...emptyEventTriggerDraft(),
    name: "New pull request",
    event: "pull_request",
    pullRequestState: "open",
    prompt,
    resultsTo: "notification",
  };
}

/** What a run is asked to do when nobody typed anything. */
export function standingPrompt(purpose: string): string {
  const job = purpose.trim() || "Do your regular check-in and share a short update.";
  return `${job}\n\nIf there is nothing worth telling the owner, reply with [[kingscode:quiet]].`;
}

/** What a run asks for after the job changed. Wording of its own is left alone. */
export function promptAfter(prompt: string, before: string, after: string): string {
  return prompt.trim() === standingPrompt(before) ? standingPrompt(after) : prompt;
}

export function whenLine(when: KnightWhen, resolve: MessageResolver): string {
  switch (when.kind) {
    case "ask":
      return resolve(msg("Only when you ask"));
    case "pull_request":
      return resolve(msg("When a pull request opens"));
    case "friday":
      return resolve(msg("Every Friday at {time}", { time: when.time }));
    default: {
      const payload = schedulePayload(when);
      if (payload === null) return resolve(msg("Only when you ask"));
      const { schedule } = payload;
      return schedule.type === "webhook"
        ? resolve(msg("When another app sends an update"))
        : scheduleDescription(schedule, resolve);
    }
  }
}

const TIMING =
  /,?\s*\b(every|each)\s+(weekday|day|morning|evening|night|friday|week)s?(\s+(morning|evening|night))?(\s+at\s+\d{1,2}(:\d\d)?(\s*(am|pm)\b)?)?/i;

/** The job without its timing, which has a row of its own and would contradict it once changed. */
export function jobWithoutTiming(sentence: string): string {
  const job = sentence.replace(TIMING, "").replace(/\s+/g, " ").replace(/\s+([.,!?])/g, "$1").trim();
  return /[a-z0-9]/i.test(job) ? job.charAt(0).toUpperCase() + job.slice(1) : sentence;
}
