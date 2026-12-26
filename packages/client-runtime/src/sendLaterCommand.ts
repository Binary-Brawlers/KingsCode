// Deterministic `/schedule` command parser.
//
// Only English phrases are supported. The parser never calls a model or the network: it either
// recognizes a complete phrase, returns a typed correction, or routes to a picker. Decisions:
// - The first line is the command line; the prompt is everything after the first `\n`, byte for
//   byte (CRLF, blank lines, indentation and code fences are left untouched).
// - `/schedule` must be at index 0 followed by a word boundary; `/scheduled` and ` /schedule`
//   are not commands.
// - Extra text after a complete command phrase is never guessed into the prompt: it returns
//   `trailing_text` with the extra text in both `offendingPhrase` and `suggestedPrompt`.
// - Ambiguous phrases (a bare hour, slash/dot numeric dates, ambiguous `next friday`, a date
//   without a time, `midnight` with a date, or a repeated DST wall time) return a correction
//   with candidate instants (epoch ms) where useful.
// - `tonight at <1-11>` is the one bare hour that is not ambiguous: "tonight" means PM.
// - Case is ignored; extra spaces, a trailing full stop and a.m./p.m. are normalized. A colon
//   time without am/pm is a 24-hour clock (09:30, 17:00); only a bare hour needs a day period.
// - `on` and `this` before a weekday/date are ignored. `this friday` and `friday` are the same.
// - A weekday name means the next occurrence (today allowed only if the time is still future).
//   `next <weekday>` is unambiguous only when the nearest occurrence and the occurrence in the
//   following Monday-based calendar week are the same day (Friday through Sunday for a Friday).
// - A month/day date without a year uses the current local year, rolling to the next year if that
//   instant has passed.
// - Delays accept `in 1 hour and 30 minutes`, `in an hour and a half`, `in 2h15m`,
//   `in 1.5 hours` (when it is a whole number of minutes), and weeks (7 x 24 elapsed hours).
// - Command lines are length-bounded before tokenizing to keep pathological input cheap.
import {
  addLocalCalendarDays,
  localDateWeekday,
  localDateTimeAt,
  resolveSendLaterCustomDelay,
  resolveSendLaterLocalTime,
  type SendLaterLocalDate,
  type SendLaterLocalDateTime,
  type SendLaterTimeResolution,
} from "./sendLaterTime.ts";

export const MAX_SEND_LATER_COMMAND_LINE_LENGTH = 512;

export type SendLaterCommandCorrectionReason =
  | "trailing_text"
  | "too_long"
  | "unrecognized"
  | "missing_time"
  | "ambiguous_time"
  | "ambiguous_date"
  | "ambiguous_weekday"
  | "ambiguous_midnight"
  | "ambiguous_local_time"
  | "nonexistent"
  | "past"
  | "too_far"
  | "invalid_date"
  | "invalid_time"
  | "invalid_time_zone"
  | "zero"
  | "negative"
  | "non_integer";

export interface SendLaterCommandNeedsCorrection {
  readonly type: "needs_correction";
  readonly reason: SendLaterCommandCorrectionReason;
  readonly offendingPhrase: string;
  readonly prompt: string;
  /** Candidate instants in epoch milliseconds, sorted ascending. */
  readonly candidates: ReadonlyArray<number>;
  /** Trailing text after a complete phrase, offered as a prompt; null otherwise. */
  readonly suggestedPrompt: string | null;
}

export type SendLaterCommandParseResult =
  | { readonly type: "not_a_command" }
  | { readonly type: "open_picker"; readonly prompt: string }
  | {
      readonly type: "time";
      readonly sendAtMs: number;
      readonly prompt: string;
    }
  | { readonly type: "usage_reset"; readonly prompt: string }
  | { readonly type: "after_thread"; readonly prompt: string }
  | SendLaterCommandNeedsCorrection;

export interface ParseSendLaterCommandInput {
  readonly text: string;
  readonly nowMs: number;
  readonly timeZone: string;
}

const COMMAND_TOKEN = "/schedule";
const COMMAND_BOUNDARY = /[\p{L}\p{N}_]/u;

interface PhraseToken {
  readonly normalized: string;
  readonly start: number;
  readonly end: number;
}

type CommandBody =
  | { readonly type: "usage_reset" }
  | { readonly type: "after_thread" }
  | { readonly type: "time"; readonly sendAtMs: number }
  | {
      readonly type: "needs_correction";
      readonly reason: SendLaterCommandCorrectionReason;
      readonly offendingPhrase: string;
      readonly candidates: ReadonlyArray<number>;
      readonly suggestedPrompt: string | null;
    };

interface ParseContext {
  readonly nowMs: number;
  readonly timeZone: string;
  readonly nowLocal: SendLaterLocalDateTime | null;
}

type ParsedTime =
  | {
      readonly kind: "clock";
      readonly hour: number;
      readonly minute: number;
      readonly consumed: number;
    }
  | { readonly kind: "bare_hour"; readonly hour: number; readonly consumed: number }
  | { readonly kind: "noon"; readonly consumed: number }
  | { readonly kind: "midnight"; readonly consumed: number }
  | { readonly kind: "invalid"; readonly consumed: number };

const USAGE_RESET_PHRASES: ReadonlyArray<ReadonlyArray<string>> = [
  ["when", "usage", "resets"],
  ["when", "my", "usage", "resets"],
  ["when", "usage", "limits", "reset"],
];

const AFTER_THREAD_PHRASES: ReadonlyArray<ReadonlyArray<string>> = [
  ["after", "thread"],
  ["after", "another", "thread", "finishes"],
];

const MONTH_NUMBERS = new Map<string, number>([
  ["jan", 1],
  ["january", 1],
  ["feb", 2],
  ["february", 2],
  ["mar", 3],
  ["march", 3],
  ["apr", 4],
  ["april", 4],
  ["may", 5],
  ["jun", 6],
  ["june", 6],
  ["jul", 7],
  ["july", 7],
  ["aug", 8],
  ["august", 8],
  ["sep", 9],
  ["sept", 9],
  ["september", 9],
  ["oct", 10],
  ["october", 10],
  ["nov", 11],
  ["november", 11],
  ["dec", 12],
  ["december", 12],
]);

const WEEKDAY_NUMBERS = new Map<string, number>([
  ["sunday", 0],
  ["sun", 0],
  ["monday", 1],
  ["mon", 1],
  ["tuesday", 2],
  ["tue", 2],
  ["tues", 2],
  ["wednesday", 3],
  ["wed", 3],
  ["thursday", 4],
  ["thu", 4],
  ["thur", 4],
  ["thurs", 4],
  ["friday", 5],
  ["fri", 5],
  ["saturday", 6],
  ["sat", 6],
]);

const DAY_TOKEN = /^(\d{1,2})(?:st|nd|rd|th)?$/;
const YEAR_TOKEN = /^(\d{4})$/;
const ISO_DATE_TOKEN = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
const ISO_DATE_TIME_TOKEN = /^(\d{4})-(\d{1,2})-(\d{1,2})t(\d{1,2}):(\d{2})$/;
const NUMERIC_DATE_TOKEN = /^(\d{1,2})([./-])(\d{1,2})\2(\d{2,4})$/;
const COMPACT_DURATION_TERM = /([+-]?\d+(?:\.\d+)?)([a-z]+)/y;

// Normalizes case, a trailing full stop/comma and a.m./p.m. for matching only; prompt text is
// never passed through this function.
function normalizeToken(raw: string): string {
  let token = raw.toLowerCase();
  while (token.endsWith(".") || token.endsWith(",")) {
    token = token.slice(0, -1);
  }
  return token.replace(/([ap])\.m$/, "$1m");
}

function tokenizePhrase(phrase: string): PhraseToken[] {
  const tokens: PhraseToken[] = [];
  for (const match of phrase.matchAll(/\S+/g)) {
    const raw = match[0];
    const start = match.index;
    const normalized = normalizeToken(raw);
    if (normalized.length > 0) {
      tokens.push({ normalized, start, end: start + raw.length });
    }
  }
  return tokens;
}

function wordsEqual(words: ReadonlyArray<string>, expected: ReadonlyArray<string>): boolean {
  return words.length === expected.length && words.every((word, index) => word === expected[index]);
}

function correction(
  reason: SendLaterCommandCorrectionReason,
  offendingPhrase: string,
  candidates: ReadonlyArray<number> = [],
  suggestedPrompt: string | null = null,
): CommandBody {
  return { type: "needs_correction", reason, offendingPhrase, candidates, suggestedPrompt };
}

function bodyFromResolution(result: SendLaterTimeResolution, offendingPhrase: string): CommandBody {
  switch (result.type) {
    case "ok":
      return { type: "time", sendAtMs: result.instant.sendAtMs };
    case "ambiguous":
      return correction("ambiguous_local_time", offendingPhrase, [
        result.earlier.sendAtMs,
        result.later.sendAtMs,
      ]);
    case "nonexistent":
      return correction("nonexistent", offendingPhrase, [result.suggestion.sendAtMs]);
    case "past":
      return correction("past", offendingPhrase);
    case "too_far":
      return correction("too_far", offendingPhrase);
    case "invalid":
      switch (result.reason) {
        case "date":
          return correction("invalid_date", offendingPhrase);
        case "time":
          return correction("invalid_time", offendingPhrase);
        case "time_zone":
          return correction("invalid_time_zone", offendingPhrase);
      }
  }
}

function uniqueSorted(values: ReadonlyArray<number>): number[] {
  return [...new Set(values)].toSorted((left, right) => left - right);
}

function resolutionInstants(result: SendLaterTimeResolution): number[] {
  switch (result.type) {
    case "ok":
      return [result.instant.sendAtMs];
    case "ambiguous":
      return [result.earlier.sendAtMs, result.later.sendAtMs];
    case "nonexistent":
      return [result.suggestion.sendAtMs];
    case "past":
    case "too_far":
    case "invalid":
      return [];
  }
}

function withPrompt(body: CommandBody, prompt: string): SendLaterCommandParseResult {
  switch (body.type) {
    case "usage_reset":
      return { type: "usage_reset", prompt };
    case "after_thread":
      return { type: "after_thread", prompt };
    case "time":
      return { type: "time", sendAtMs: body.sendAtMs, prompt };
    case "needs_correction":
      return {
        type: "needs_correction",
        reason: body.reason,
        offendingPhrase: body.offendingPhrase,
        prompt,
        candidates: body.candidates,
        suggestedPrompt: body.suggestedPrompt,
      };
  }
}

function currentLocalDate(context: ParseContext): SendLaterLocalDate | null {
  if (context.nowLocal === null) return null;
  return {
    year: context.nowLocal.year,
    month: context.nowLocal.month,
    day: context.nowLocal.day,
  };
}

function resolveClockOnDate(
  date: SendLaterLocalDate,
  hour: number,
  minute: number,
  offendingPhrase: string,
  context: ParseContext,
): CommandBody {
  const result = resolveSendLaterLocalTime({
    ...date,
    hour,
    minute,
    nowMs: context.nowMs,
    timeZone: context.timeZone,
  });
  return bodyFromResolution(result, offendingPhrase);
}

function collectClockInstants(
  date: SendLaterLocalDate,
  hour: number,
  minute: number,
  context: ParseContext,
): number[] {
  return resolutionInstants(
    resolveSendLaterLocalTime({
      ...date,
      hour,
      minute,
      nowMs: context.nowMs,
      timeZone: context.timeZone,
    }),
  );
}

function midnightCandidates(date: SendLaterLocalDate, context: ParseContext): number[] {
  return uniqueSorted([
    ...collectClockInstants(date, 0, 0, context),
    ...collectClockInstants(addLocalCalendarDays(date, 1), 0, 0, context),
  ]);
}

function bareHourCandidates(
  date: SendLaterLocalDate,
  hour: number,
  context: ParseContext,
): number[] {
  const amHour = hour === 12 ? 0 : hour;
  const pmHour = hour === 12 ? 12 : hour + 12;
  return uniqueSorted([
    ...collectClockInstants(date, amHour, 0, context),
    ...collectClockInstants(date, pmHour, 0, context),
  ]);
}

function applyTimeToDate(
  date: SendLaterLocalDate,
  time: ParsedTime,
  offendingPhrase: string,
  context: ParseContext,
  tonight = false,
): CommandBody {
  switch (time.kind) {
    case "invalid":
      return correction("invalid_time", offendingPhrase);
    case "midnight": {
      const candidates = midnightCandidates(date, context);
      if (candidates.length === 0) return correction("past", offendingPhrase);
      return correction("ambiguous_midnight", offendingPhrase, candidates);
    }
    case "noon":
      return resolveClockOnDate(date, 12, 0, offendingPhrase, context);
    case "clock":
      return resolveClockOnDate(date, time.hour, time.minute, offendingPhrase, context);
    case "bare_hour": {
      if (tonight) {
        // "Tonight" itself supplies the PM day period, so 1-11 are unambiguous; 12 still straddles
        // the two midnights.
        if (time.hour === 12) {
          const candidates = midnightCandidates(date, context);
          if (candidates.length === 0) return correction("past", offendingPhrase);
          return correction("ambiguous_midnight", offendingPhrase, candidates);
        }
        if (time.hour >= 1 && time.hour <= 11) {
          return resolveClockOnDate(date, time.hour + 12, 0, offendingPhrase, context);
        }
        return correction("invalid_time", offendingPhrase);
      }
      const candidates = bareHourCandidates(date, time.hour, context);
      if (candidates.length === 0) return correction("past", offendingPhrase);
      return correction("ambiguous_time", offendingPhrase, candidates);
    }
  }
}

function resolveOptionalYearDate(
  month: number,
  day: number,
  year: number | null,
  time: ParsedTime,
  offendingPhrase: string,
  context: ParseContext,
): CommandBody {
  const today = currentLocalDate(context);
  if (today === null) return correction("invalid_time_zone", offendingPhrase);
  if (year !== null) {
    return applyTimeToDate({ year, month, day }, time, offendingPhrase, context);
  }
  const current = applyTimeToDate({ year: today.year, month, day }, time, offendingPhrase, context);
  if (current.type === "needs_correction" && current.reason === "past") {
    return applyTimeToDate({ year: today.year + 1, month, day }, time, offendingPhrase, context);
  }
  return current;
}

function parseMeridiem(value: string | undefined): "am" | "pm" | null {
  return value === "am" || value === "pm" ? value : null;
}

function to24Hour(hour: number, meridiem: "am" | "pm"): number | null {
  if (!Number.isInteger(hour) || hour < 1 || hour > 12) return null;
  if (meridiem === "am") return hour === 12 ? 0 : hour;
  return hour === 12 ? 12 : hour + 12;
}

function parseTimeAt(tokens: ReadonlyArray<PhraseToken>, start: number): ParsedTime | null {
  const token = tokens[start]?.normalized;
  if (token === undefined) return null;
  if (token === "noon") return { kind: "noon", consumed: 1 };
  if (token === "midnight") return { kind: "midnight", consumed: 1 };

  const colon = /^(\d{1,2}):(\d{2})(am|pm)?$/.exec(token);
  if (colon) {
    const hour = Number(colon[1]);
    const minute = Number(colon[2]);
    const attached = colon[3];
    if (attached !== undefined) {
      const meridiem = parseMeridiem(attached);
      if (meridiem === null) return { kind: "invalid", consumed: 1 };
      const converted = to24Hour(hour, meridiem);
      if (converted === null || minute > 59) return { kind: "invalid", consumed: 1 };
      return { kind: "clock", hour: converted, minute, consumed: 1 };
    }
    const nextMeridiem = parseMeridiem(tokens[start + 1]?.normalized);
    if (nextMeridiem !== null) {
      const converted = to24Hour(hour, nextMeridiem);
      if (converted === null || minute > 59) return { kind: "invalid", consumed: 2 };
      return { kind: "clock", hour: converted, minute, consumed: 2 };
    }
    if (hour > 23 || minute > 59) return { kind: "invalid", consumed: 1 };
    return { kind: "clock", hour, minute, consumed: 1 };
  }

  const attached = /^(\d{1,2})(am|pm)$/.exec(token);
  if (attached) {
    const hour = Number(attached[1]);
    const meridiem = parseMeridiem(attached[2] ?? undefined);
    if (meridiem === null) return { kind: "invalid", consumed: 1 };
    const converted = to24Hour(hour, meridiem);
    if (converted === null) return { kind: "invalid", consumed: 1 };
    return { kind: "clock", hour: converted, minute: 0, consumed: 1 };
  }

  const bare = /^(\d{1,2})$/.exec(token);
  if (bare) {
    const hour = Number(bare[1]);
    const nextMeridiem = parseMeridiem(tokens[start + 1]?.normalized);
    if (nextMeridiem !== null) {
      const converted = to24Hour(hour, nextMeridiem);
      if (converted === null) return { kind: "invalid", consumed: 2 };
      return { kind: "clock", hour: converted, minute: 0, consumed: 2 };
    }
    if (hour === 0) return { kind: "clock", hour: 0, minute: 0, consumed: 1 };
    if (hour > 23) return { kind: "invalid", consumed: 1 };
    if (hour <= 12) return { kind: "bare_hour", hour, consumed: 1 };
    return { kind: "clock", hour, minute: 0, consumed: 1 };
  }

  return null;
}

// Today's occurrence wins when it is still future; otherwise try tomorrow. Nonexistent times
// before now already resolve to `past`, so the resolver's past/horizon rules need no special case.
function resolveNextClock(
  hour: number,
  minute: number,
  context: ParseContext,
): SendLaterTimeResolution {
  const today = currentLocalDate(context);
  if (today === null) return { type: "invalid", reason: "time_zone" };
  let last: SendLaterTimeResolution | null = null;
  for (const dayOffset of [0, 1]) {
    const date = addLocalCalendarDays(today, dayOffset);
    const result = resolveSendLaterLocalTime({
      ...date,
      hour,
      minute,
      nowMs: context.nowMs,
      timeZone: context.timeZone,
    });
    if (result.type === "past") {
      last = result;
      continue;
    }
    return result;
  }
  return last ?? { type: "invalid", reason: "date" };
}

function resolveNextClockOccurrence(
  hour: number,
  minute: number,
  offendingPhrase: string,
  context: ParseContext,
): CommandBody {
  return bodyFromResolution(resolveNextClock(hour, minute, context), offendingPhrase);
}

function collectNextClockCandidates(hour: number, minute: number, context: ParseContext): number[] {
  return resolutionInstants(resolveNextClock(hour, minute, context));
}

type DurationUnit = "weeks" | "days" | "hours" | "minutes";

function parseDuration(
  tokens: ReadonlyArray<string>,
): { readonly days: number; readonly hours: number; readonly minutes: number } | null {
  if (tokens.length === 0) return null;
  let days = 0;
  let hours = 0;
  let minutes = 0;
  let lastUnit: DurationUnit | null = null;
  let sawTerm = false;
  let index = 0;

  const addTerm = (unit: DurationUnit, value: number) => {
    if (unit === "weeks") days += value * 7;
    else if (unit === "days") days += value;
    else if (unit === "hours") hours += value;
    else minutes += value;
    lastUnit = unit;
    sawTerm = true;
  };

  const addHalfOfLastUnit = (): boolean => {
    if (lastUnit === null) return false;
    addTerm(lastUnit, 0.5);
    return true;
  };

  while (index < tokens.length) {
    const token = tokens[index];
    if (token === undefined) return null;

    if (token === "and") {
      const next = tokens[index + 1];
      const afterNext = tokens[index + 2];
      if (next === "a" && afterNext === "half") {
        if (!addHalfOfLastUnit()) return null;
        index += 3;
        continue;
      }
      if (next === "half") {
        if (!addHalfOfLastUnit()) return null;
        index += 2;
        continue;
      }
      if (next === undefined) return null;
      index += 1;
      continue;
    }

    if (token === "half") {
      let nextIndex = index + 1;
      if (tokens[nextIndex] === "a" || tokens[nextIndex] === "an") nextIndex += 1;
      const unitToken = tokens[nextIndex];
      if (unitToken === undefined) return null;
      const unit = unitKind(unitToken);
      if (unit === null) return null;
      addTerm(unit, 0.5);
      index = nextIndex + 1;
      continue;
    }

    if (token === "a" || token === "an") {
      const unitToken = tokens[index + 1];
      if (unitToken === undefined) return null;
      const unit = unitKind(unitToken);
      if (unit === null) return null;
      addTerm(unit, 1);
      index += 2;
      continue;
    }

    if (/^[+-]?\d+(?:\.\d+)?$/.test(token)) {
      const unitToken = tokens[index + 1];
      if (unitToken === undefined) return null;
      const unit = unitKind(unitToken);
      if (unit === null) return null;
      addTerm(unit, Number(token));
      index += 2;
      continue;
    }

    let position = 0;
    let parsedCompact = false;
    while (position < token.length) {
      COMPACT_DURATION_TERM.lastIndex = position;
      const match = COMPACT_DURATION_TERM.exec(token);
      if (!match) break;
      const unit = unitKind(match[2] ?? "");
      if (unit === null) return null;
      addTerm(unit, Number(match[1]));
      position = COMPACT_DURATION_TERM.lastIndex;
      parsedCompact = true;
    }
    if (!parsedCompact || position !== token.length) return null;
    index += 1;
  }

  if (!sawTerm) return null;
  const totalMinutes = days * 24 * 60 + hours * 60 + minutes;
  // A decimal delay is usable when it lands on a whole minute (1.5 hours = 90 minutes); otherwise
  // keep the fractional component so the shared resolver reports `non_integer`.
  if (
    days >= 0 &&
    hours >= 0 &&
    minutes >= 0 &&
    Number.isFinite(totalMinutes) &&
    Math.abs(totalMinutes - Math.round(totalMinutes)) < 1e-9
  ) {
    return { days: 0, hours: 0, minutes: Math.round(totalMinutes) };
  }
  return { days, hours, minutes };
}

function unitKind(text: string): DurationUnit | null {
  switch (text) {
    case "w":
    case "wk":
    case "wks":
    case "week":
    case "weeks":
      return "weeks";
    case "d":
    case "day":
    case "days":
      return "days";
    case "h":
    case "hr":
    case "hrs":
    case "hour":
    case "hours":
      return "hours";
    case "m":
    case "min":
    case "mins":
    case "minute":
    case "minutes":
      return "minutes";
    default:
      return null;
  }
}

function parseRelativePhrase(
  words: ReadonlyArray<string>,
  phraseText: string,
  context: ParseContext,
): CommandBody | null {
  const duration = parseDuration(words.slice(1));
  if (duration === null) return null;
  const result = resolveSendLaterCustomDelay({
    nowMs: context.nowMs,
    days: duration.days,
    hours: duration.hours,
    minutes: duration.minutes,
  });
  if (result.type === "rejected") {
    return correction(result.reason, phraseText);
  }
  return { type: "time", sendAtMs: result.sendAtMs };
}

function sameLocalDate(left: SendLaterLocalDate, right: SendLaterLocalDate): boolean {
  return left.year === right.year && left.month === right.month && left.day === right.day;
}

function mondayBasedWeekday(weekday: number): number {
  return (weekday + 6) % 7;
}

function resolveWeekdayPhrase(
  weekday: number,
  next: boolean,
  time: ParsedTime,
  offendingPhrase: string,
  context: ParseContext,
): CommandBody {
  const today = currentLocalDate(context);
  if (today === null) return correction("invalid_time_zone", offendingPhrase);
  const todayWeekday = localDateWeekday(today);

  if (!next) {
    const daysAhead = (weekday - todayWeekday + 7) % 7;
    const date = addLocalCalendarDays(today, daysAhead);
    const first = applyTimeToDate(date, time, offendingPhrase, context);
    if (first.type === "needs_correction" && first.reason === "past") {
      return applyTimeToDate(addLocalCalendarDays(date, 7), time, offendingPhrase, context);
    }
    return first;
  }

  const nearestDelta = (weekday - todayWeekday + 7) % 7 || 7;
  const nearestDate = addLocalCalendarDays(today, nearestDelta);
  const nextWeekMonday = addLocalCalendarDays(today, 7 - mondayBasedWeekday(todayWeekday));
  const nextWeekDate = addLocalCalendarDays(nextWeekMonday, mondayBasedWeekday(weekday));
  if (sameLocalDate(nearestDate, nextWeekDate)) {
    return applyTimeToDate(nearestDate, time, offendingPhrase, context);
  }

  if (time.kind === "invalid") return correction("invalid_time", offendingPhrase);
  if (time.kind === "midnight") {
    const candidates = uniqueSorted([
      ...midnightCandidates(nearestDate, context),
      ...midnightCandidates(nextWeekDate, context),
    ]);
    if (candidates.length === 0) return correction("past", offendingPhrase);
    return correction("ambiguous_weekday", offendingPhrase, candidates);
  }
  if (time.kind === "bare_hour") {
    const candidates = uniqueSorted([
      ...bareHourCandidates(nearestDate, time.hour, context),
      ...bareHourCandidates(nextWeekDate, time.hour, context),
    ]);
    if (candidates.length === 0) return correction("past", offendingPhrase);
    return correction("ambiguous_weekday", offendingPhrase, candidates);
  }
  const hour = time.kind === "noon" ? 12 : time.hour;
  const minute = time.kind === "noon" ? 0 : time.minute;
  const first = resolveSendLaterLocalTime({
    ...nearestDate,
    hour,
    minute,
    nowMs: context.nowMs,
    timeZone: context.timeZone,
  });
  if (first.type === "invalid" || first.type === "nonexistent" || first.type === "too_far") {
    return bodyFromResolution(first, offendingPhrase);
  }
  const second = resolveSendLaterLocalTime({
    ...nextWeekDate,
    hour,
    minute,
    nowMs: context.nowMs,
    timeZone: context.timeZone,
  });
  if (second.type === "invalid" || second.type === "nonexistent" || second.type === "too_far") {
    return bodyFromResolution(second, offendingPhrase);
  }
  const candidates = uniqueSorted([...resolutionInstants(first), ...resolutionInstants(second)]);
  if (candidates.length === 0) return correction("past", offendingPhrase);
  return correction("ambiguous_weekday", offendingPhrase, candidates);
}

function parseTimeAfterDate(
  tokens: ReadonlyArray<PhraseToken>,
  startIndex: number,
  phraseText: string,
): { readonly time: ParsedTime } | { readonly body: CommandBody } | null {
  let timeIndex = startIndex;
  if (tokens[timeIndex]?.normalized === "at") timeIndex += 1;
  if (timeIndex === tokens.length) {
    return { body: correction("missing_time", phraseText) };
  }
  const time = parseTimeAt(tokens, timeIndex);
  if (time === null) {
    return { body: correction("invalid_time", phraseText) };
  }
  if (timeIndex + time.consumed !== tokens.length) return null;
  if (time.kind === "invalid") {
    return { body: correction("invalid_time", phraseText) };
  }
  return { time };
}

// Slash and dot numeric dates are always rejected because month/day order varies by locale. When
// a definite time follows, both interpretations become candidate instants.
function parseNumericAmbiguousDate(
  match: RegExpExecArray,
  remainingTokens: ReadonlyArray<PhraseToken>,
  context: ParseContext,
): CommandBody {
  const first = Number(match[1] ?? "");
  const second = Number(match[3] ?? "");
  const yearText = match[4] ?? "";
  const year = yearText.length === 4 ? Number(yearText) : null;
  const offending = match[0] ?? "";

  let timeTokens = remainingTokens;
  if (timeTokens[0]?.normalized === "at") timeTokens = timeTokens.slice(1);
  const time = timeTokens.length === 0 ? null : parseTimeAt(timeTokens, 0);
  if (
    year !== null &&
    time !== null &&
    time.kind !== "invalid" &&
    time.kind !== "bare_hour" &&
    time.kind !== "midnight" &&
    time.consumed === timeTokens.length
  ) {
    const hour = time.kind === "noon" ? 12 : time.hour;
    const minute = time.kind === "noon" ? 0 : time.minute;
    const interpretations: SendLaterLocalDate[] = [];
    if (first >= 1 && first <= 12 && second >= 1 && second <= 31) {
      interpretations.push({ year, month: first, day: second });
    }
    if (second >= 1 && second <= 12 && first >= 1 && first <= 31 && second !== first) {
      interpretations.push({ year, month: second, day: first });
    }
    const candidates = uniqueSorted(
      interpretations.flatMap((date) => collectClockInstants(date, hour, minute, context)),
    );
    return correction("ambiguous_date", offending, candidates);
  }
  return correction("ambiguous_date", offending);
}

function parseStandaloneTime(
  tokens: ReadonlyArray<PhraseToken>,
  phraseText: string,
  context: ParseContext,
): CommandBody | null {
  const startsWithAt = tokens[0]?.normalized === "at";
  const timeIndex = startsWithAt ? 1 : 0;
  if (timeIndex === tokens.length) return correction("missing_time", phraseText);
  const time = parseTimeAt(tokens, timeIndex);
  if (time === null) return null;
  if (timeIndex + time.consumed !== tokens.length) return null;
  if (time.kind === "invalid") return correction("invalid_time", phraseText);
  if (time.kind === "midnight") {
    return resolveNextClockOccurrence(0, 0, phraseText, context);
  }
  if (time.kind === "noon") {
    return resolveNextClockOccurrence(12, 0, phraseText, context);
  }
  if (time.kind === "clock") {
    return resolveNextClockOccurrence(time.hour, time.minute, phraseText, context);
  }
  const amHour = time.hour === 12 ? 0 : time.hour;
  const pmHour = time.hour === 12 ? 12 : time.hour + 12;
  const candidates = uniqueSorted([
    ...collectNextClockCandidates(amHour, 0, context),
    ...collectNextClockCandidates(pmHour, 0, context),
  ]);
  if (candidates.length === 0) return correction("past", phraseText);
  return correction("ambiguous_time", phraseText, candidates);
}

function parseAbsolutePhrase(
  tokens: ReadonlyArray<PhraseToken>,
  phraseText: string,
  context: ParseContext,
): CommandBody | null {
  const first = tokens[0]?.normalized;
  if (first === undefined) return null;

  if ((first === "on" || first === "this") && tokens.length > 1) {
    return parseAbsolutePhrase(tokens.slice(1), phraseText, context);
  }

  if (first === "today" || first === "tomorrow" || first === "tonight") {
    const parsed = parseTimeAfterDate(tokens, 1, phraseText);
    if (parsed === null) return null;
    if ("body" in parsed) return parsed.body;
    const today = currentLocalDate(context);
    if (today === null) return correction("invalid_time_zone", phraseText);
    const date = first === "tomorrow" ? addLocalCalendarDays(today, 1) : today;
    return applyTimeToDate(date, parsed.time, phraseText, context, first === "tonight");
  }

  const isoDateTime = ISO_DATE_TIME_TOKEN.exec(first);
  if (isoDateTime) {
    if (tokens.length !== 1) return null;
    const date: SendLaterLocalDate = {
      year: Number(isoDateTime[1]),
      month: Number(isoDateTime[2]),
      day: Number(isoDateTime[3]),
    };
    const hour = Number(isoDateTime[4]);
    const minute = Number(isoDateTime[5]);
    if (hour > 23 || minute > 59) return correction("invalid_time", phraseText);
    return resolveClockOnDate(date, hour, minute, phraseText, context);
  }

  const iso = ISO_DATE_TOKEN.exec(first);
  if (iso) {
    const date: SendLaterLocalDate = {
      year: Number(iso[1]),
      month: Number(iso[2]),
      day: Number(iso[3]),
    };
    const parsed = parseTimeAfterDate(tokens, 1, phraseText);
    if (parsed === null) return null;
    if ("body" in parsed) return parsed.body;
    return applyTimeToDate(date, parsed.time, phraseText, context);
  }

  const numeric = NUMERIC_DATE_TOKEN.exec(first);
  if (numeric) {
    return parseNumericAmbiguousDate(numeric, tokens.slice(1), context);
  }

  const month = MONTH_NUMBERS.get(first);
  if (month !== undefined) {
    const dayMatch = DAY_TOKEN.exec(tokens[1]?.normalized ?? "");
    if (!dayMatch) return null;
    const day = Number(dayMatch[1]);
    let index = 2;
    let year: number | null = null;
    const yearMatch = YEAR_TOKEN.exec(tokens[index]?.normalized ?? "");
    if (yearMatch) {
      year = Number(yearMatch[1]);
      index += 1;
    }
    const parsed = parseTimeAfterDate(tokens, index, phraseText);
    if (parsed === null) return null;
    if ("body" in parsed) return parsed.body;
    return resolveOptionalYearDate(month, day, year, parsed.time, phraseText, context);
  }

  const dayMatch = DAY_TOKEN.exec(first);
  if (dayMatch) {
    const second = tokens[1]?.normalized;
    if (second === undefined) return null;
    const monthFromSecond = MONTH_NUMBERS.get(second);
    if (monthFromSecond === undefined) return null;
    const day = Number(dayMatch[1]);
    let index = 2;
    let year: number | null = null;
    const yearMatch = YEAR_TOKEN.exec(tokens[index]?.normalized ?? "");
    if (yearMatch) {
      year = Number(yearMatch[1]);
      index += 1;
    }
    const parsed = parseTimeAfterDate(tokens, index, phraseText);
    if (parsed === null) return null;
    if ("body" in parsed) return parsed.body;
    return resolveOptionalYearDate(monthFromSecond, day, year, parsed.time, phraseText, context);
  }

  let weekday: number | undefined;
  let next = false;
  let weekdayIndexConsumed = 0;
  if (first === "next") {
    weekday = WEEKDAY_NUMBERS.get(tokens[1]?.normalized ?? "");
    if (weekday === undefined) return null;
    next = true;
    weekdayIndexConsumed = 2;
  } else {
    weekday = WEEKDAY_NUMBERS.get(first);
    if (weekday === undefined) return parseStandaloneTime(tokens, phraseText, context);
    weekdayIndexConsumed = 1;
  }
  const parsed = parseTimeAfterDate(tokens, weekdayIndexConsumed, phraseText);
  if (parsed === null) return null;
  if ("body" in parsed) return parsed.body;
  return resolveWeekdayPhrase(weekday, next, parsed.time, phraseText, context);
}

function parsePhrase(
  tokens: ReadonlyArray<PhraseToken>,
  phraseText: string,
  context: ParseContext,
): CommandBody | null {
  if (tokens.length === 0) return null;
  const words = tokens.map((token) => token.normalized);
  if (USAGE_RESET_PHRASES.some((phrase) => wordsEqual(words, phrase))) {
    return { type: "usage_reset" };
  }
  if (AFTER_THREAD_PHRASES.some((phrase) => wordsEqual(words, phrase))) {
    return { type: "after_thread" };
  }
  if (words[0] === "in") return parseRelativePhrase(words, phraseText, context);
  return parseAbsolutePhrase(tokens, phraseText, context);
}

// Leftover text that could still be part of the time expression must never be offered as a
// prompt: `in 2 hours 15` is unrecognized, not "in 2 hours" plus prompt "15".
function looksLikeTimeContinuation(tokens: ReadonlyArray<PhraseToken>, index: number): boolean {
  const token = tokens[index]?.normalized;
  if (token === undefined) return false;
  if (token === "and" || token === "half" || token === "am" || token === "pm") return true;
  if (unitKind(token) !== null) return true;
  if (/^[+-]?\d/.test(token)) return true;
  if (token === "a" || token === "an") {
    const next = tokens[index + 1]?.normalized;
    return next === undefined || next === "half" || unitKind(next) !== null;
  }
  return false;
}

/**
 * Parses a composer text that starts with `/schedule`.
 *
 * `text` may contain a prompt after the first newline; that prompt is returned exactly as written.
 * A single-line command has an empty prompt and the UI keeps the user in the composer.
 */
export function parseSendLaterCommand(
  input: ParseSendLaterCommandInput,
): SendLaterCommandParseResult {
  const firstNewline = input.text.indexOf("\n");
  const rawFirstLine = firstNewline === -1 ? input.text : input.text.slice(0, firstNewline);
  const prompt = firstNewline === -1 ? "" : input.text.slice(firstNewline + 1);
  const commandLine = rawFirstLine.endsWith("\r") ? rawFirstLine.slice(0, -1) : rawFirstLine;

  if (
    commandLine.length < COMMAND_TOKEN.length ||
    commandLine.slice(0, COMMAND_TOKEN.length).toLowerCase() !== COMMAND_TOKEN
  ) {
    return { type: "not_a_command" };
  }
  const boundaryChar = commandLine.charAt(COMMAND_TOKEN.length);
  if (boundaryChar !== "" && COMMAND_BOUNDARY.test(boundaryChar)) {
    return { type: "not_a_command" };
  }

  if (commandLine.length > MAX_SEND_LATER_COMMAND_LINE_LENGTH) {
    return {
      type: "needs_correction",
      reason: "too_long",
      offendingPhrase: commandLine.slice(0, MAX_SEND_LATER_COMMAND_LINE_LENGTH),
      prompt,
      candidates: [],
      suggestedPrompt: null,
    };
  }

  const rawPhrase = commandLine.slice(COMMAND_TOKEN.length);
  const phraseText = rawPhrase.trim();
  const tokens = tokenizePhrase(phraseText);
  if (tokens.length === 0) return { type: "open_picker", prompt };

  let nowLocal: SendLaterLocalDateTime | null;
  try {
    nowLocal = localDateTimeAt(input.nowMs, input.timeZone);
  } catch {
    nowLocal = null;
  }
  const context: ParseContext = {
    nowMs: input.nowMs,
    timeZone: input.timeZone,
    nowLocal,
  };

  const exact = parsePhrase(tokens, phraseText, context);
  if (exact !== null) return withPrompt(exact, prompt);

  // Prefer the longest complete command prefix so "in 2 hours 15 minutes fix" reports "fix", not
  // "15 minutes fix", as the trailing text.
  let prefixError: CommandBody | null = null;
  for (let count = tokens.length - 1; count >= 1; count -= 1) {
    const lastPrefixToken = tokens[count - 1];
    if (lastPrefixToken === undefined) continue;
    const prefixText = phraseText.slice(0, lastPrefixToken.end);
    const body = parsePhrase(tokens.slice(0, count), prefixText, context);
    if (body === null) continue;
    if (body.type === "time" || body.type === "usage_reset" || body.type === "after_thread") {
      if (looksLikeTimeContinuation(tokens, count)) {
        return withPrompt(correction("unrecognized", phraseText), prompt);
      }
      const trailingToken = tokens[count];
      const trailingText =
        trailingToken === undefined ? "" : phraseText.slice(trailingToken.start).trimEnd();
      return withPrompt(correction("trailing_text", trailingText, [], trailingText), prompt);
    }
    if (prefixError === null) prefixError = body;
  }
  if (prefixError !== null) return withPrompt(prefixError, prompt);
  return withPrompt(correction("unrecognized", phraseText), prompt);
}
