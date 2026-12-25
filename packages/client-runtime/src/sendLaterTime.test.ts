import { mFallback } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { describe, expect, it } from "vite-plus/test";

import {
  addLocalCalendarDays,
  formatSendLaterRemaining,
  formatSendLaterTime,
  localDateAt,
  localDateWeekday,
  resolveSendLaterCustomDelay,
  resolveSendLaterLocalTime,
  SEND_LATER_MAX_DELAY_MS,
  sendLaterPresets,
  type SendLaterTimeResolution,
} from "./sendLaterTime.ts";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const at = (iso: string) => Date.parse(iso);

const now = at("2027-01-13T10:00:00.000Z");

describe("sendLaterPresets", () => {
  it("returns stable ids and resolved instants in display order", () => {
    expect(sendLaterPresets({ nowMs: now, timeZone: "UTC" })).toEqual([
      { id: "in_5_minutes", sendAtMs: at("2027-01-13T10:05:00.000Z") },
      { id: "in_15_minutes", sendAtMs: at("2027-01-13T10:15:00.000Z") },
      { id: "in_30_minutes", sendAtMs: at("2027-01-13T10:30:00.000Z") },
      { id: "in_1_hour", sendAtMs: at("2027-01-13T11:00:00.000Z") },
      { id: "in_3_hours", sendAtMs: at("2027-01-13T13:00:00.000Z") },
      { id: "tomorrow_at_9am", sendAtMs: at("2027-01-14T09:00:00.000Z") },
    ]);
  });

  it("crosses a month and a year", () => {
    const yearEnd = at("2026-12-31T22:30:00.000Z");
    expect(sendLaterPresets({ nowMs: yearEnd, timeZone: "UTC" })).toEqual([
      { id: "in_5_minutes", sendAtMs: at("2026-12-31T22:35:00.000Z") },
      { id: "in_15_minutes", sendAtMs: at("2026-12-31T22:45:00.000Z") },
      { id: "in_30_minutes", sendAtMs: at("2026-12-31T23:00:00.000Z") },
      { id: "in_1_hour", sendAtMs: at("2026-12-31T23:30:00.000Z") },
      { id: "in_3_hours", sendAtMs: at("2027-01-01T01:30:00.000Z") },
      { id: "tomorrow_at_9am", sendAtMs: at("2027-01-01T09:00:00.000Z") },
    ]);
  });

  it("keeps elapsed presets across spring forward", () => {
    // 00:30 EST (-05:00) + 3h = 04:30 EDT (-04:00), because 02:00-03:00 is skipped.
    const beforeGap = at("2027-03-14T05:30:00.000Z");
    const presets = sendLaterPresets({ nowMs: beforeGap, timeZone: "America/New_York" });
    expect(presets.find((preset) => preset.id === "in_1_hour")?.sendAtMs).toBe(
      at("2027-03-14T06:30:00.000Z"),
    );
    expect(presets.find((preset) => preset.id === "in_3_hours")?.sendAtMs).toBe(
      at("2027-03-14T08:30:00.000Z"),
    );
  });

  it("uses the next calendar day for tomorrow at 9 AM across DST", () => {
    // Sat Mar 13 09:00 EST (-05:00) -> Sun Mar 14 09:00 EDT (-04:00): 23h, not 24h.
    const spring = sendLaterPresets({
      nowMs: at("2027-03-13T14:00:00.000Z"),
      timeZone: "America/New_York",
    }).find((preset) => preset.id === "tomorrow_at_9am");
    expect(spring?.sendAtMs).toBe(at("2027-03-14T13:00:00.000Z"));

    // Sat Nov 6 09:00 EDT (-04:00) -> Sun Nov 7 09:00 EST (-05:00): 25h, not 24h.
    const fall = sendLaterPresets({
      nowMs: at("2027-11-06T13:00:00.000Z"),
      timeZone: "America/New_York",
    }).find((preset) => preset.id === "tomorrow_at_9am");
    expect(fall?.sendAtMs).toBe(at("2027-11-07T14:00:00.000Z"));
  });
});

describe("resolveSendLaterCustomDelay", () => {
  const customNow = at("2027-03-14T05:30:00.000Z");

  it("treats a day as 24 elapsed hours, not a calendar day", () => {
    const result = resolveSendLaterCustomDelay({
      nowMs: customNow,
      days: 1,
      hours: 0,
      minutes: 0,
    });
    expect(result).toEqual({
      type: "ok",
      sendAtMs: at("2027-03-15T05:30:00.000Z"),
      delayMs: DAY,
    });
  });

  it("sums days, hours and minutes beyond their normal ranges", () => {
    expect(
      resolveSendLaterCustomDelay({
        nowMs: customNow,
        days: 0,
        hours: 1,
        minutes: 90,
      }),
    ).toEqual({
      type: "ok",
      sendAtMs: customNow + 2 * HOUR + 30 * MINUTE,
      delayMs: 2 * HOUR + 30 * MINUTE,
    });
  });

  it.each([
    ["zero", { days: 0, hours: 0, minutes: 0 }, "zero"],
    ["negative day", { days: -1, hours: 0, minutes: 0 }, "negative"],
    ["negative hour", { days: 0, hours: -1, minutes: 0 }, "negative"],
    ["negative minute", { days: 0, hours: 0, minutes: -5 }, "negative"],
    ["fractional hour", { days: 0, hours: 0.5, minutes: 0 }, "non_integer"],
    ["fractional minute", { days: 0, hours: 0, minutes: 1.5 }, "non_integer"],
    ["NaN", { days: Number.NaN, hours: 0, minutes: 0 }, "non_integer"],
    ["infinite", { days: 0, hours: 0, minutes: Number.POSITIVE_INFINITY }, "non_integer"],
    ["365 days is the boundary", { days: 365, hours: 0, minutes: 0 }, null],
    ["partial day with 365 days", { days: 365, hours: 24, minutes: 0 }, "too_far"],
    ["366 days", { days: 366, hours: 0, minutes: 0 }, "too_far"],
  ] as const)("validates %s", (_label, delay, reason) => {
    const result = resolveSendLaterCustomDelay({
      nowMs: customNow,
      ...delay,
    });
    if (reason === null) {
      expect(result).toEqual({
        type: "ok",
        sendAtMs: customNow + SEND_LATER_MAX_DELAY_MS,
        delayMs: SEND_LATER_MAX_DELAY_MS,
      });
    } else {
      expect(result).toEqual({ type: "rejected", reason });
    }
  });
});

describe("local date helpers", () => {
  it("reads the local calendar date across a UTC date boundary", () => {
    expect(localDateAt(at("2027-01-01T05:00:00.000Z"), "Pacific/Honolulu")).toEqual({
      year: 2026,
      month: 12,
      day: 31,
    });
  });

  it("adds calendar days without touching the clock", () => {
    expect(addLocalCalendarDays({ year: 2027, month: 12, day: 31 }, 1)).toEqual({
      year: 2028,
      month: 1,
      day: 1,
    });
    expect(addLocalCalendarDays({ year: 2028, month: 2, day: 28 }, 1)).toEqual({
      year: 2028,
      month: 2,
      day: 29,
    });
    expect(addLocalCalendarDays({ year: 2027, month: 3, day: 1 }, -1)).toEqual({
      year: 2027,
      month: 2,
      day: 28,
    });
  });

  it("reports weekday indexes with Sunday as 0", () => {
    expect(localDateWeekday({ year: 2027, month: 1, day: 15 })).toBe(5);
    expect(localDateWeekday({ year: 2027, month: 1, day: 17 })).toBe(0);
  });
});

interface ResolutionCase {
  readonly name: string;
  readonly nowMs: number;
  readonly timeZone: string;
  readonly local: {
    readonly year: number;
    readonly month: number;
    readonly day: number;
    readonly hour: number;
    readonly minute: number;
  };
  readonly expected: SendLaterTimeResolution;
}

const resolutionCases: ReadonlyArray<ResolutionCase> = [
  {
    // EST is UTC-05:00; the transition is Sun 2027-03-14 at 02:00 EST = 07:00Z.
    name: "New York spring forward keeps 01:30 at -05:00",
    nowMs: at("2027-03-14T00:00:00.000Z"),
    timeZone: "America/New_York",
    local: { year: 2027, month: 3, day: 14, hour: 1, minute: 30 },
    expected: {
      type: "ok",
      instant: { sendAtMs: at("2027-03-14T06:30:00.000Z"), utcOffsetMinutes: -300 },
    },
  },
  {
    // 02:30 falls in the skipped hour; first valid local time after it is 03:00 EDT (-04:00).
    name: "New York spring forward reports the skipped hour",
    nowMs: at("2027-03-14T00:00:00.000Z"),
    timeZone: "America/New_York",
    local: { year: 2027, month: 3, day: 14, hour: 2, minute: 30 },
    expected: {
      type: "nonexistent",
      suggestion: { sendAtMs: at("2027-03-14T07:00:00.000Z"), utcOffsetMinutes: -240 },
    },
  },
  {
    name: "a nonexistent time whose suggestion is past reports past",
    // 2026-03-08 02:30 is skipped; 03:00 EDT is 07:00Z, before now in January 2027.
    nowMs: at("2027-01-13T15:00:00.000Z"),
    timeZone: "America/New_York",
    local: { year: 2026, month: 3, day: 8, hour: 2, minute: 30 },
    expected: {
      type: "past",
      instant: { sendAtMs: at("2026-03-08T07:00:00.000Z"), utcOffsetMinutes: -240 },
    },
  },
  {
    name: "a nonexistent time whose suggestion is over a year away reports too_far",
    // 2028-03-12 02:30 is skipped; 03:00 EDT is 2028-03-12T07:00Z, past the 365-day horizon.
    nowMs: at("2027-01-13T15:00:00.000Z"),
    timeZone: "America/New_York",
    local: { year: 2028, month: 3, day: 12, hour: 2, minute: 30 },
    expected: {
      type: "too_far",
      instant: { sendAtMs: at("2028-03-12T07:00:00.000Z"), utcOffsetMinutes: -240 },
    },
  },
  {
    // 03:30 EDT (-04:00) is 07:30Z.
    name: "New York spring forward after the gap",
    nowMs: at("2027-03-14T00:00:00.000Z"),
    timeZone: "America/New_York",
    local: { year: 2027, month: 3, day: 14, hour: 3, minute: 30 },
    expected: {
      type: "ok",
      instant: { sendAtMs: at("2027-03-14T07:30:00.000Z"), utcOffsetMinutes: -240 },
    },
  },
  {
    // 01:30 repeats on Sun 2027-11-07: EDT (-04:00) then EST (-05:00).
    name: "New York fall back is ambiguous",
    nowMs: at("2027-11-07T00:00:00.000Z"),
    timeZone: "America/New_York",
    local: { year: 2027, month: 11, day: 7, hour: 1, minute: 30 },
    expected: {
      type: "ambiguous",
      earlier: { sendAtMs: at("2027-11-07T05:30:00.000Z"), utcOffsetMinutes: -240 },
      later: { sendAtMs: at("2027-11-07T06:30:00.000Z"), utcOffsetMinutes: -300 },
    },
  },
  {
    // At 06:00Z (01:00 EST) the EDT occurrence is past; the EST one is still future.
    name: "New York fall back resolves to the later instant when only it is future",
    nowMs: at("2027-11-07T06:00:00.000Z"),
    timeZone: "America/New_York",
    local: { year: 2027, month: 11, day: 7, hour: 1, minute: 30 },
    expected: {
      type: "ok",
      instant: { sendAtMs: at("2027-11-07T06:30:00.000Z"), utcOffsetMinutes: -300 },
    },
  },
  {
    name: "New York fall back in the past",
    nowMs: at("2027-11-07T07:00:00.000Z"),
    timeZone: "America/New_York",
    local: { year: 2027, month: 11, day: 7, hour: 1, minute: 30 },
    expected: {
      type: "past",
      instant: { sendAtMs: at("2027-11-07T06:30:00.000Z"), utcOffsetMinutes: -300 },
    },
  },
  {
    // CET (+01:00) -> CEST (+02:00) at Sun 2027-03-28 02:00 = 01:00Z.
    name: "Europe/Berlin spring forward reports the skipped hour",
    nowMs: at("2027-03-27T00:00:00.000Z"),
    timeZone: "Europe/Berlin",
    local: { year: 2027, month: 3, day: 28, hour: 2, minute: 30 },
    expected: {
      type: "nonexistent",
      suggestion: { sendAtMs: at("2027-03-28T01:00:00.000Z"), utcOffsetMinutes: 120 },
    },
  },
  {
    // CEST (+02:00) -> CET (+01:00) at Sun 2027-10-31 03:00 = 01:00Z.
    name: "Europe/Berlin fall back is ambiguous",
    nowMs: at("2027-10-30T00:00:00.000Z"),
    timeZone: "Europe/Berlin",
    local: { year: 2027, month: 10, day: 31, hour: 2, minute: 30 },
    expected: {
      type: "ambiguous",
      earlier: { sendAtMs: at("2027-10-31T00:30:00.000Z"), utcOffsetMinutes: 120 },
      later: { sendAtMs: at("2027-10-31T01:30:00.000Z"), utcOffsetMinutes: 60 },
    },
  },
  {
    // Lord Howe DST ends at 02:00 +11:00 = 2027-04-03 15:00Z, moving 30m back to +10:30.
    name: "Australia/Lord_Howe repeats a 30-minute hour",
    nowMs: at("2027-04-03T00:00:00.000Z"),
    timeZone: "Australia/Lord_Howe",
    local: { year: 2027, month: 4, day: 4, hour: 1, minute: 45 },
    expected: {
      type: "ambiguous",
      earlier: { sendAtMs: at("2027-04-03T14:45:00.000Z"), utcOffsetMinutes: 660 },
      later: { sendAtMs: at("2027-04-03T15:15:00.000Z"), utcOffsetMinutes: 630 },
    },
  },
  {
    // Lord Howe DST starts at 02:00 +10:30 = 2027-10-02 15:30Z, jumping 30m to +11:00.
    name: "Australia/Lord_Howe skips a 30-minute gap",
    nowMs: at("2027-10-02T00:00:00.000Z"),
    timeZone: "Australia/Lord_Howe",
    local: { year: 2027, month: 10, day: 3, hour: 2, minute: 15 },
    expected: {
      type: "nonexistent",
      suggestion: { sendAtMs: at("2027-10-02T15:30:00.000Z"), utcOffsetMinutes: 660 },
    },
  },
  {
    // Havana jumps from 00:00 CST (-05:00) to 01:00 CDT (-04:00) on 2027-03-14 at 05:00Z.
    name: "America/Havana midnight spring forward",
    nowMs: at("2027-03-14T00:00:00.000Z"),
    timeZone: "America/Havana",
    local: { year: 2027, month: 3, day: 14, hour: 0, minute: 30 },
    expected: {
      type: "nonexistent",
      suggestion: { sendAtMs: at("2027-03-14T05:00:00.000Z"), utcOffsetMinutes: -240 },
    },
  },
  {
    // Havana repeats 00:00-01:00 on 2027-11-07: CDT (-04:00) then CST (-05:00).
    name: "America/Havana midnight fall back",
    nowMs: at("2027-11-07T00:00:00.000Z"),
    timeZone: "America/Havana",
    local: { year: 2027, month: 11, day: 7, hour: 0, minute: 30 },
    expected: {
      type: "ambiguous",
      earlier: { sendAtMs: at("2027-11-07T04:30:00.000Z"), utcOffsetMinutes: -240 },
      later: { sendAtMs: at("2027-11-07T05:30:00.000Z"), utcOffsetMinutes: -300 },
    },
  },
  {
    // India is UTC+05:30 all year.
    name: "Asia/Kolkata is +05:30",
    nowMs: at("2027-01-14T00:00:00.000Z"),
    timeZone: "Asia/Kolkata",
    local: { year: 2027, month: 1, day: 15, hour: 9, minute: 0 },
    expected: {
      type: "ok",
      instant: { sendAtMs: at("2027-01-15T03:30:00.000Z"), utcOffsetMinutes: 330 },
    },
  },
  {
    name: "Asia/Kolkata near midnight",
    nowMs: at("2027-06-14T00:00:00.000Z"),
    timeZone: "Asia/Kolkata",
    local: { year: 2027, month: 6, day: 15, hour: 23, minute: 45 },
    expected: {
      type: "ok",
      instant: { sendAtMs: at("2027-06-15T18:15:00.000Z"), utcOffsetMinutes: 330 },
    },
  },
  {
    name: "Asia/Kolkata in the past",
    nowMs: at("2027-01-15T12:00:00.000Z"),
    timeZone: "Asia/Kolkata",
    local: { year: 2027, month: 1, day: 15, hour: 17, minute: 0 },
    expected: {
      type: "past",
      instant: { sendAtMs: at("2027-01-15T11:30:00.000Z"), utcOffsetMinutes: 330 },
    },
  },
  {
    name: "exact one-year boundary is allowed",
    // 2026-12-25 12:00 IST -> 2027-12-25 12:00 IST is 365 elapsed days.
    nowMs: at("2026-12-25T06:30:00.000Z"),
    timeZone: "Asia/Kolkata",
    local: { year: 2027, month: 12, day: 25, hour: 12, minute: 0 },
    expected: {
      type: "ok",
      instant: { sendAtMs: at("2027-12-25T06:30:00.000Z"), utcOffsetMinutes: 330 },
    },
  },
  {
    name: "one minute past one year is too far",
    nowMs: at("2026-12-25T06:30:00.000Z"),
    timeZone: "Asia/Kolkata",
    local: { year: 2027, month: 12, day: 25, hour: 12, minute: 1 },
    expected: {
      type: "too_far",
      instant: { sendAtMs: at("2027-12-25T06:31:00.000Z"), utcOffsetMinutes: 330 },
    },
  },
];

describe("resolveSendLaterLocalTime", () => {
  it.each(resolutionCases)("$name", (testCase) => {
    expect(
      resolveSendLaterLocalTime({
        ...testCase.local,
        nowMs: testCase.nowMs,
        timeZone: testCase.timeZone,
      }),
    ).toEqual(testCase.expected);
  });

  it.each([
    ["31 February", { year: 2027, month: 2, day: 31, hour: 10, minute: 0 }, "date"],
    ["31 April", { year: 2027, month: 4, day: 31, hour: 10, minute: 0 }, "date"],
    ["non-integer day", { year: 2027, month: 1, day: 1.5, hour: 10, minute: 0 }, "date"],
    ["year before 1970", { year: 1969, month: 12, day: 31, hour: 10, minute: 0 }, "date"],
    ["hour 24", { year: 2027, month: 1, day: 15, hour: 24, minute: 0 }, "time"],
    ["minute 60", { year: 2027, month: 1, day: 15, hour: 10, minute: 60 }, "time"],
  ] as const)("rejects %s", (_label, local, reason) => {
    expect(
      resolveSendLaterLocalTime({
        ...local,
        nowMs: at("2027-01-01T00:00:00.000Z"),
        timeZone: "UTC",
      }),
    ).toEqual({ type: "invalid", reason });
  });

  it("rejects an unknown time zone", () => {
    expect(
      resolveSendLaterLocalTime({
        year: 2027,
        month: 1,
        day: 15,
        hour: 10,
        minute: 0,
        nowMs: at("2027-01-01T00:00:00.000Z"),
        timeZone: "Not/A_Zone",
      }),
    ).toEqual({ type: "invalid", reason: "time_zone" });
  });
});

describe("formatSendLaterTime", () => {
  const formatNow = at("2027-01-15T10:00:00.000Z");
  const base = {
    nowMs: formatNow,
    timeZone: "UTC",
    locale: "en-US",
  } as const;

  it.each([
    [
      "today in 12-hour format",
      { sendAtMs: at("2027-01-15T17:00:00.000Z"), timestampFormat: "12-hour" as const },
      "Today at 5:00 PM",
    ],
    [
      "today in 24-hour format",
      { sendAtMs: at("2027-01-15T17:00:00.000Z"), timestampFormat: "24-hour" as const },
      "Today at 17:00",
    ],
    [
      "today in the locale format",
      { sendAtMs: at("2027-01-15T17:00:00.000Z"), timestampFormat: "locale" as const },
      "Today at 5:00 PM",
    ],
    [
      "tomorrow",
      { sendAtMs: at("2027-01-16T09:00:00.000Z"), timestampFormat: "12-hour" as const },
      "Tomorrow at 9:00 AM",
    ],
    [
      "another day in the same year",
      { sendAtMs: at("2027-01-18T14:30:00.000Z"), timestampFormat: "12-hour" as const },
      "Monday, Jan 18 at 2:30 PM",
    ],
    [
      "another year",
      { sendAtMs: at("2028-01-15T14:30:00.000Z"), timestampFormat: "12-hour" as const },
      "Saturday, Jan 15, 2028 at 2:30 PM",
    ],
  ] as const)("formats %s", (_label, input, expected) => {
    expect(formatSendLaterTime({ ...base, ...input })).toBe(expected);
  });

  it("uses the target zone's calendar day", () => {
    // 23:30Z is 18:30 EST Jan 15; 04:00Z Jan 16 is 23:00 EST Jan 15.
    expect(
      formatSendLaterTime({
        sendAtMs: at("2027-01-16T04:00:00.000Z"),
        nowMs: at("2027-01-15T23:30:00.000Z"),
        timeZone: "America/New_York",
        timestampFormat: "12-hour",
        locale: "en-US",
      }),
    ).toBe("Today at 11:00 PM");
  });

  it("formats tomorrow across a DST change", () => {
    expect(
      formatSendLaterTime({
        sendAtMs: at("2027-03-14T13:00:00.000Z"),
        nowMs: at("2027-03-13T14:00:00.000Z"),
        timeZone: "America/New_York",
        timestampFormat: "12-hour",
        locale: "en-US",
      }),
    ).toBe("Tomorrow at 9:00 AM");
  });

  it("respects the locale for the date and time", () => {
    expect(
      formatSendLaterTime({
        sendAtMs: at("2027-01-18T14:30:00.000Z"),
        nowMs: formatNow,
        timeZone: "UTC",
        timestampFormat: "24-hour",
        locale: "de-DE",
      }),
    ).toBe("Montag, 18. Jan. at 14:30");
  });

  it("passes its labels through the i18n resolver", () => {
    const seen: string[] = [];
    const resolve: MFunctionType = (message, options) => {
      seen.push(String(message));
      return mFallback(message, options);
    };
    expect(
      formatSendLaterTime({
        sendAtMs: at("2027-01-15T17:00:00.000Z"),
        nowMs: formatNow,
        timeZone: "UTC",
        timestampFormat: "12-hour",
        locale: "en-US",
        resolve,
      }),
    ).toBe("Today at 5:00 PM");
    expect(seen).toHaveLength(1);
  });

  it("returns an empty label for an invalid instant or zone", () => {
    expect(
      formatSendLaterTime({
        sendAtMs: Number.NaN,
        nowMs: formatNow,
        timeZone: "UTC",
      }),
    ).toBe("");
    expect(
      formatSendLaterTime({
        sendAtMs: at("2027-01-15T17:00:00.000Z"),
        nowMs: formatNow,
        timeZone: "Not/A_Zone",
      }),
    ).toBe("");
  });
});

describe("formatSendLaterRemaining", () => {
  const remainingNow = at("2027-01-13T10:00:00.000Z");

  it.each([
    ["2h 30m", 2 * HOUR + 30 * MINUTE, "in 2h 30m"],
    ["45m", 45 * MINUTE, "in 45m"],
    ["1d 1h", DAY + HOUR, "in 1d 1h"],
    ["1d 1h 2m", DAY + HOUR + 2 * MINUTE, "in 1d 1h 2m"],
    ["rounds partial minutes up", 2 * HOUR + 30 * MINUTE + 1, "in 2h 31m"],
    ["under a minute", 30_000, "in 1m"],
    ["exact zero", 0, "now"],
    ["past", -MINUTE, "now"],
  ] as const)("formats %s", (_label, deltaMs, expected) => {
    expect(
      formatSendLaterRemaining({
        sendAtMs: remainingNow + deltaMs,
        nowMs: remainingNow,
      }),
    ).toBe(expected);
  });
});
