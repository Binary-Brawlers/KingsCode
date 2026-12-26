// @effect-diagnostics globalDate:off -- Send Later uses plain UTC Date arithmetic for wall-clock dates.
// Pure time resolution, presets and display helpers for Send Later.
// Every entry point receives nowMs and timeZone explicitly; nothing here reads the clock or the
// host's current time zone.
import type { TimestampFormat } from "@kingscode/contracts/settings";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Scheduling horizon: one year is 365 elapsed days, and the boundary itself is allowed. */
export const SEND_LATER_MAX_DELAY_MS = 365 * DAY_MS;

/**
 * How far around a wall-clock time we look for possible UTC offsets. Valid offsets range from
 * UTC-12 to UTC+14, so every instant matching a local time lies within this window. Sampling
 * every 3 hours catches both sides of any real-world transition, including 30-minute shifts
 * (Lord Howe Island) and transitions at midnight.
 */
const OFFSET_SAMPLE_START_MS = -15 * HOUR_MS;
const OFFSET_SAMPLE_END_MS = 15 * HOUR_MS;
const OFFSET_SAMPLE_STEP_MS = 3 * HOUR_MS;

export interface SendLaterLocalDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

export interface SendLaterLocalDateTime extends SendLaterLocalDate {
  readonly hour: number;
  readonly minute: number;
}

/** A resolved instant and the UTC offset that applied there (minutes east of UTC). */
export interface SendLaterInstant {
  readonly sendAtMs: number;
  readonly utcOffsetMinutes: number;
}

export type SendLaterInvalidReason = "date" | "time" | "time_zone";

export type SendLaterTimeResolution =
  | { readonly type: "ok"; readonly instant: SendLaterInstant }
  | {
      readonly type: "ambiguous";
      readonly earlier: SendLaterInstant;
      readonly later: SendLaterInstant;
    }
  | { readonly type: "nonexistent"; readonly suggestion: SendLaterInstant }
  | { readonly type: "past"; readonly instant: SendLaterInstant }
  | { readonly type: "too_far"; readonly instant: SendLaterInstant }
  | { readonly type: "invalid"; readonly reason: SendLaterInvalidReason };

export interface ResolveSendLaterLocalTimeInput extends SendLaterLocalDateTime {
  readonly nowMs: number;
  readonly timeZone: string;
}

export type SendLaterCustomDelayRejectionReason = "zero" | "negative" | "non_integer" | "too_far";

export interface SendLaterCustomDelayInput {
  readonly nowMs: number;
  readonly days: number;
  readonly hours: number;
  readonly minutes: number;
}

export type SendLaterCustomDelayResult =
  | { readonly type: "ok"; readonly sendAtMs: number; readonly delayMs: number }
  | { readonly type: "rejected"; readonly reason: SendLaterCustomDelayRejectionReason };

export type SendLaterPresetId =
  | "in_5_minutes"
  | "in_15_minutes"
  | "in_30_minutes"
  | "in_1_hour"
  | "in_3_hours"
  | "tomorrow_at_9am";

export interface SendLaterPreset {
  readonly id: SendLaterPresetId;
  readonly sendAtMs: number;
}

export interface SendLaterPresetsInput {
  readonly nowMs: number;
  readonly timeZone: string;
}

export interface FormatSendLaterTimeInput {
  readonly sendAtMs: number;
  readonly nowMs: number;
  readonly timeZone: string;
  readonly timestampFormat?: TimestampFormat;
  readonly locale?: string;
  readonly resolve?: MFunctionType;
}

export interface FormatSendLaterRemainingInput {
  readonly sendAtMs: number;
  readonly nowMs: number;
  readonly resolve?: MFunctionType;
}

const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function getDateTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = dateTimeFormatters.get(timeZone);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  dateTimeFormatters.set(timeZone, formatter);
  return formatter;
}

function utcMsFromParts(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number {
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

function localPartsAt(
  epochMs: number,
  timeZone: string,
): SendLaterLocalDateTime & {
  readonly second: number;
} {
  const parts = getDateTimeFormatter(timeZone).formatToParts(epochMs);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value);
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
      default:
        break;
    }
  }
  return { year, month, day, hour, minute, second };
}

/** Local calendar date at an instant. Throws RangeError for an unknown IANA zone. */
export function localDateAt(epochMs: number, timeZone: string): SendLaterLocalDate {
  const parts = localPartsAt(epochMs, timeZone);
  return { year: parts.year, month: parts.month, day: parts.day };
}

/** Local calendar date and minute at an instant. Throws RangeError for an unknown IANA zone. */
export function localDateTimeAt(epochMs: number, timeZone: string): SendLaterLocalDateTime {
  const parts = localPartsAt(epochMs, timeZone);
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
  };
}

/** Moves a civil date by whole days without involving a time zone or daylight saving time. */
export function addLocalCalendarDays(date: SendLaterLocalDate, days: number): SendLaterLocalDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

/** Weekday of a civil date, 0 = Sunday. */
export function localDateWeekday(date: SendLaterLocalDate): number {
  return new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
}

function localDayNumber(date: SendLaterLocalDate): number {
  return Date.UTC(date.year, date.month - 1, date.day) / DAY_MS;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function utcOffsetMsAt(epochMs: number, timeZone: string): number {
  // Intl formats whole seconds only, so measuring the offset on the containing second avoids
  // leaking a millisecond remainder into the offset.
  const wholeSecondMs = Math.floor(epochMs / 1000) * 1000;
  const parts = localPartsAt(wholeSecondMs, timeZone);
  const localAsUtcMs = utcMsFromParts(
    parts.year,
    parts.month,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return localAsUtcMs - wholeSecondMs;
}

interface OffsetSample {
  readonly atMs: number;
  readonly offsetMs: number;
}

function sampleOffsets(wallMs: number, timeZone: string): OffsetSample[] {
  const samples: OffsetSample[] = [];
  for (
    let deltaMs = OFFSET_SAMPLE_START_MS;
    deltaMs <= OFFSET_SAMPLE_END_MS;
    deltaMs += OFFSET_SAMPLE_STEP_MS
  ) {
    const atMs = wallMs + deltaMs;
    samples.push({ atMs, offsetMs: utcOffsetMsAt(atMs, timeZone) });
  }
  return samples;
}

function findTransitionMs(before: OffsetSample, after: OffsetSample, timeZone: string): number {
  let low = before.atMs;
  let high = after.atMs;
  while (high - low > 1) {
    const middle = low + Math.floor((high - low) / 2);
    if (utcOffsetMsAt(middle, timeZone) === before.offsetMs) {
      low = middle;
    } else {
      high = middle;
    }
  }
  return high;
}

function findNonexistentSuggestion(
  wallMs: number,
  timeZone: string,
  samples: ReadonlyArray<OffsetSample>,
): SendLaterInstant {
  for (let index = 0; index < samples.length - 1; index += 1) {
    const before = samples[index];
    const after = samples[index + 1];
    if (!before || !after || before.offsetMs === after.offsetMs) continue;
    const transitionMs = findTransitionMs(before, after, timeZone);
    const offsetBefore = utcOffsetMsAt(transitionMs - 1000, timeZone);
    const offsetAfter = utcOffsetMsAt(transitionMs, timeZone);
    if (offsetAfter <= offsetBefore) continue;
    const gapStartLocalMs = transitionMs + offsetBefore;
    const gapEndLocalMs = transitionMs + offsetAfter;
    if (wallMs >= gapStartLocalMs && wallMs < gapEndLocalMs) {
      return { sendAtMs: transitionMs, utcOffsetMinutes: offsetAfter / MINUTE_MS };
    }
  }
  // Real tzdb transitions are found above; keep a deterministic fallback for a synthetic zone
  // whose whole offset regime changed twice inside the sampling window.
  const offsetMs = utcOffsetMsAt(wallMs, timeZone);
  return { sendAtMs: wallMs - offsetMs, utcOffsetMinutes: offsetMs / MINUTE_MS };
}

function collectLocalCandidates(
  date: SendLaterLocalDate,
  hour: number,
  minute: number,
  timeZone: string,
): {
  readonly wallMs: number;
  readonly samples: ReadonlyArray<OffsetSample>;
  readonly instants: ReadonlyArray<SendLaterInstant>;
} {
  const wallMs = utcMsFromParts(date.year, date.month, date.day, hour, minute, 0);
  const samples = sampleOffsets(wallMs, timeZone);
  const offsets = new Set<number>(samples.map((sample) => sample.offsetMs));
  const seen = new Set<number>();
  const instants: SendLaterInstant[] = [];
  for (const offsetMs of offsets) {
    const sendAtMs = wallMs - offsetMs;
    if (seen.has(sendAtMs)) continue;
    if (utcOffsetMsAt(sendAtMs, timeZone) !== offsetMs) continue;
    seen.add(sendAtMs);
    instants.push({ sendAtMs, utcOffsetMinutes: offsetMs / MINUTE_MS });
  }
  instants.sort((left, right) => left.sendAtMs - right.sendAtMs);
  return { wallMs, samples, instants };
}

function validateLocalDateTime(
  input: ResolveSendLaterLocalTimeInput,
): SendLaterInvalidReason | null {
  if (
    !Number.isInteger(input.year) ||
    input.year < 1970 ||
    input.year > 9999 ||
    !Number.isInteger(input.month) ||
    input.month < 1 ||
    input.month > 12 ||
    !Number.isInteger(input.day) ||
    input.day < 1 ||
    input.day > daysInMonth(input.year, input.month)
  ) {
    return "date";
  }
  if (
    !Number.isInteger(input.hour) ||
    input.hour < 0 ||
    input.hour > 23 ||
    !Number.isInteger(input.minute) ||
    input.minute < 0 ||
    input.minute > 59
  ) {
    return "time";
  }
  return null;
}

/**
 * Resolves a local wall-clock date and time in an IANA zone.
 *
 * - `ok`: exactly one future instant within one year.
 * - `ambiguous`: a repeated local time (clocks went back) with both future instants and offsets.
 *   If only the later instant is still in the future, the result is `ok` with that instant.
 * - `nonexistent`: a skipped local time (clocks went forward), with the first valid instant after
 *   the gap as `suggestion`.
 * - `past`: no matching instant is strictly after `nowMs`.
 * - `too_far`: the next matching instant is more than 365 days after `nowMs`.
 * - `invalid`: an impossible date, time or zone name.
 */
export function resolveSendLaterLocalTime(
  input: ResolveSendLaterLocalTimeInput,
): SendLaterTimeResolution {
  const invalid = validateLocalDateTime(input);
  if (invalid) return { type: "invalid", reason: invalid };

  let collected: ReturnType<typeof collectLocalCandidates>;
  try {
    collected = collectLocalCandidates(input, input.hour, input.minute, input.timeZone);
  } catch {
    return { type: "invalid", reason: "time_zone" };
  }

  if (collected.instants.length === 0) {
    const suggestion = findNonexistentSuggestion(
      collected.wallMs,
      input.timeZone,
      collected.samples,
    );
    if (suggestion.sendAtMs <= input.nowMs) return { type: "past", instant: suggestion };
    if (suggestion.sendAtMs - input.nowMs > SEND_LATER_MAX_DELAY_MS) {
      return { type: "too_far", instant: suggestion };
    }
    return { type: "nonexistent", suggestion };
  }

  const future = collected.instants.filter((instant) => instant.sendAtMs > input.nowMs);
  if (future.length === 0) {
    const latest = collected.instants[collected.instants.length - 1];
    if (!latest) return { type: "invalid", reason: "date" };
    return { type: "past", instant: latest };
  }

  const allowed = future.filter(
    (instant) => instant.sendAtMs - input.nowMs <= SEND_LATER_MAX_DELAY_MS,
  );
  if (allowed.length === 0) {
    const earliest = future[0];
    if (!earliest) return { type: "invalid", reason: "date" };
    return { type: "too_far", instant: earliest };
  }

  if (allowed.length === 1) {
    const instant = allowed[0];
    if (!instant) return { type: "invalid", reason: "date" };
    return { type: "ok", instant };
  }

  const earlier = allowed[0];
  const later = allowed[1];
  if (!earlier || !later) return { type: "invalid", reason: "date" };
  return { type: "ambiguous", earlier, later };
}

/**
 * Resolves a custom delay.
 *
 * A day means 24 elapsed hours, not a calendar day, because the user is entering a delay.
 * Hours and minutes are not bounded to 0-23/0-59: they are summed as a total duration.
 * Rejections are checked in this order: non-integer (including NaN/Infinity), negative, zero,
 * too_far (more than 365 elapsed days).
 */
export function resolveSendLaterCustomDelay(
  input: SendLaterCustomDelayInput,
): SendLaterCustomDelayResult {
  const components = [input.days, input.hours, input.minutes];
  if (components.some((component) => !Number.isInteger(component))) {
    return { type: "rejected", reason: "non_integer" };
  }
  if (components.some((component) => component < 0)) {
    return { type: "rejected", reason: "negative" };
  }
  const totalMinutes = input.days * 24 * 60 + input.hours * 60 + input.minutes;
  if (totalMinutes === 0) {
    return { type: "rejected", reason: "zero" };
  }
  const delayMs = totalMinutes * MINUTE_MS;
  if (!Number.isFinite(delayMs) || delayMs > SEND_LATER_MAX_DELAY_MS) {
    return { type: "rejected", reason: "too_far" };
  }
  return { type: "ok", sendAtMs: input.nowMs + delayMs, delayMs };
}

const ELAPSED_PRESETS: ReadonlyArray<{
  readonly id: Exclude<SendLaterPresetId, "tomorrow_at_9am">;
  readonly delayMs: number;
}> = [
  { id: "in_5_minutes", delayMs: 5 * MINUTE_MS },
  { id: "in_15_minutes", delayMs: 15 * MINUTE_MS },
  { id: "in_30_minutes", delayMs: 30 * MINUTE_MS },
  { id: "in_1_hour", delayMs: HOUR_MS },
  { id: "in_3_hours", delayMs: 3 * HOUR_MS },
];

function tomorrowAtNineInstant(nowMs: number, timeZone: string): number {
  const tomorrow = addLocalCalendarDays(localDateAt(nowMs, timeZone), 1);
  const resolution = resolveSendLaterLocalTime({
    ...tomorrow,
    hour: 9,
    minute: 0,
    nowMs,
    timeZone,
  });
  switch (resolution.type) {
    case "ok":
      return resolution.instant.sendAtMs;
    case "ambiguous":
      return resolution.earlier.sendAtMs;
    case "nonexistent":
      return resolution.suggestion.sendAtMs;
    case "invalid":
      if (resolution.reason === "time_zone") {
        throw new RangeError(`Invalid time zone: ${timeZone}`);
      }
      throw new RangeError(`Cannot resolve tomorrow at 9:00 AM (${resolution.reason})`);
    case "past":
    case "too_far":
      throw new RangeError(`Cannot resolve tomorrow at 9:00 AM (${resolution.type})`);
  }
}

/** The preset menu's resolved times, in display order. "Tomorrow" is the next local calendar day. */
export function sendLaterPresets(input: SendLaterPresetsInput): ReadonlyArray<SendLaterPreset> {
  const elapsed = ELAPSED_PRESETS.map((preset) => ({
    id: preset.id,
    sendAtMs: input.nowMs + preset.delayMs,
  }));
  return [
    ...elapsed,
    { id: "tomorrow_at_9am", sendAtMs: tomorrowAtNineInstant(input.nowMs, input.timeZone) },
  ];
}

const timeFormatters = new Map<string, Intl.DateTimeFormat>();

function getTimeFormatter(
  timestampFormat: TimestampFormat,
  locale: string | undefined,
  timeZone: string,
): Intl.DateTimeFormat {
  const key = JSON.stringify([timestampFormat, locale, timeZone]);
  const cached = timeFormatters.get(key);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat(locale, {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    ...(timestampFormat === "locale" ? {} : { hour12: timestampFormat === "12-hour" }),
  });
  timeFormatters.set(key, formatter);
  return formatter;
}

const dateFormatters = new Map<string, Intl.DateTimeFormat>();

function getDateFormatter(
  includeYear: boolean,
  locale: string | undefined,
  timeZone: string,
): Intl.DateTimeFormat {
  const key = JSON.stringify([includeYear, locale, timeZone]);
  const cached = dateFormatters.get(key);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat(locale, {
    timeZone,
    weekday: "long",
    month: "short",
    day: "numeric",
    ...(includeYear ? { year: "numeric" } : {}),
  });
  dateFormatters.set(key, formatter);
  return formatter;
}

/**
 * Formats a scheduled instant relative to today in the target zone: "Today at 5:00 PM",
 * "Tomorrow at 9:00 AM", or the weekday and date ("Friday, Jan 15 at 2:00 PM"), adding the year
 * when it differs from the current local year. Time formatting follows TimestampFormat; the
 * surrounding words go through gt-i18n's resolve function.
 */
export function formatSendLaterTime(input: FormatSendLaterTimeInput): string {
  const {
    sendAtMs,
    nowMs,
    timeZone,
    timestampFormat = "locale",
    locale,
    resolve = mFallback,
  } = input;
  if (!Number.isFinite(sendAtMs) || !Number.isFinite(nowMs)) return "";
  try {
    const nowDate = localDateAt(nowMs, timeZone);
    const targetDate = localDateAt(sendAtMs, timeZone);
    const time = getTimeFormatter(timestampFormat, locale, timeZone).format(sendAtMs);
    const dayDiff = localDayNumber(targetDate) - localDayNumber(nowDate);
    if (dayDiff === 0) return resolve(msg("Today at {time}", { time }));
    if (dayDiff === 1) return resolve(msg("Tomorrow at {time}", { time }));
    const date = getDateFormatter(targetDate.year !== nowDate.year, locale, timeZone).format(
      sendAtMs,
    );
    return resolve(msg("{date} at {time}", { date, time }));
  } catch {
    return "";
  }
}

/**
 * Compact remaining time such as "in 2h 30m". Minutes are rounded up like the existing scheduled
 * run label, so a positive remainder never reads "in 0m". Non-positive remaining times read "now".
 */
export function formatSendLaterRemaining(input: FormatSendLaterRemainingInput): string {
  const { sendAtMs, nowMs, resolve = mFallback } = input;
  if (!Number.isFinite(sendAtMs) || !Number.isFinite(nowMs)) return "";
  const remainingMs = sendAtMs - nowMs;
  if (remainingMs <= 0) return resolve(msg("now"));
  const totalMinutes = Math.ceil(remainingMs / MINUTE_MS);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(resolve(msg("{count}d", { count: days })));
  if (hours > 0) parts.push(resolve(msg("{count}h", { count: hours })));
  if (minutes > 0) parts.push(resolve(msg("{count}m", { count: minutes })));
  return resolve(msg("in {duration}", { duration: parts.join(" ") }));
}
