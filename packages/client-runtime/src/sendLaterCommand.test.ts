import { describe, expect, it } from "vite-plus/test";

import { MAX_SEND_LATER_COMMAND_LINE_LENGTH, parseSendLaterCommand } from "./sendLaterCommand.ts";

const at = (iso: string) => Date.parse(iso);
const NOW = at("2027-01-13T10:00:00.000Z"); // Wednesday
const parse = (text: string, nowMs = NOW, timeZone = "UTC") =>
  parseSendLaterCommand({ text, nowMs, timeZone });

describe("parseSendLaterCommand command detection", () => {
  it.each([
    "",
    "in 5 minutes",
    "schedule in 5 minutes",
    " /schedule in 5 minutes",
    "/scheduled in 5 minutes",
    "/schedule_now in 5 minutes",
    "/scheduleExtra in 5 minutes",
    "\n/schedule in 5 minutes",
  ])("does not treat %j as a command", (text) => {
    expect(parse(text)).toEqual({ type: "not_a_command" });
  });

  it("accepts only a whole-word /schedule at the very start, case-insensitively", () => {
    expect(parse("/schedule").type).not.toBe("not_a_command");
    expect(parse("/SCHEDULE in 5 minutes")).toEqual({
      type: "time",
      sendAtMs: at("2027-01-13T10:05:00.000Z"),
      prompt: "",
    });
  });
});

describe("parseSendLaterCommand picker and special commands", () => {
  const specialCases = [
    {
      text: "/schedule",
      expected: { type: "open_picker", prompt: "" },
    },
    {
      text: "/schedule.",
      expected: { type: "open_picker", prompt: "" },
    },
    {
      text: "/schedule\nfix the tests",
      expected: { type: "open_picker", prompt: "fix the tests" },
    },
    {
      text: "/schedule\r\n\r\n  ```ts\r\n  const x = 1;\r\n  ```\r\n",
      expected: {
        type: "open_picker",
        prompt: "\r\n  ```ts\r\n  const x = 1;\r\n  ```\r\n",
      },
    },
    {
      text: "/schedule when usage resets",
      expected: { type: "usage_reset", prompt: "" },
    },
    {
      text: "/schedule when my usage resets\nhello",
      expected: { type: "usage_reset", prompt: "hello" },
    },
    {
      text: "/schedule when usage limits reset",
      expected: { type: "usage_reset", prompt: "" },
    },
    {
      text: "/schedule   WHEN   MY   USAGE   RESETS.",
      expected: { type: "usage_reset", prompt: "" },
    },
    {
      text: "/schedule after thread",
      expected: { type: "after_thread", prompt: "" },
    },
    {
      text: "/schedule after another thread finishes\n\nbody",
      expected: { type: "after_thread", prompt: "\nbody" },
    },
    {
      text: "/schedule after thread.",
      expected: { type: "after_thread", prompt: "" },
    },
    {
      text: "/schedule when usage resets\r\n\r\n```sh\r\nmake test\r\n```",
      expected: {
        type: "usage_reset",
        prompt: "\r\n```sh\r\nmake test\r\n```",
      },
    },
  ] as const;

  it.each(specialCases)("parses $text", ({ text, expected }) => {
    expect(parse(text)).toEqual(expected);
  });
});

describe("parseSendLaterCommand supported times", () => {
  const timeCases = [
    ["in 45 minutes", "2027-01-13T10:45:00.000Z"],
    ["in 2 hours 15 minutes", "2027-01-13T12:15:00.000Z"],
    ["in 2h 15m", "2027-01-13T12:15:00.000Z"],
    ["in an hour", "2027-01-13T11:00:00.000Z"],
    ["in half an hour", "2027-01-13T10:30:00.000Z"],
    ["in 1 day", "2027-01-14T10:00:00.000Z"],
    ["in 1 hour and 30 minutes", "2027-01-13T11:30:00.000Z"],
    ["in an hour and a half", "2027-01-13T11:30:00.000Z"],
    ["in 2h15m", "2027-01-13T12:15:00.000Z"],
    ["in 1.5 hours", "2027-01-13T11:30:00.000Z"],
    ["in 1 week", "2027-01-20T10:00:00.000Z"],
    ["in 2 weeks", "2027-01-27T10:00:00.000Z"],
    ["today at 5pm", "2027-01-13T17:00:00.000Z"],
    ["tomorrow at 9am", "2027-01-14T09:00:00.000Z"],
    ["tomorrow at 09:30", "2027-01-14T09:30:00.000Z"],
    ["tonight at 8", "2027-01-13T20:00:00.000Z"],
    ["at 17:00", "2027-01-13T17:00:00.000Z"],
    ["at 5pm", "2027-01-13T17:00:00.000Z"],
    ["at 9am", "2027-01-14T09:00:00.000Z"],
    ["friday at 9am", "2027-01-15T09:00:00.000Z"],
    ["on friday at 9am", "2027-01-15T09:00:00.000Z"],
    ["this friday at 9am", "2027-01-15T09:00:00.000Z"],
    ["2027-01-15 14:30", "2027-01-15T14:30:00.000Z"],
    ["2027-01-15T14:30", "2027-01-15T14:30:00.000Z"],
    ["Jan 15 at 2pm", "2027-01-15T14:00:00.000Z"],
    ["on Jan 15 at 2pm", "2027-01-15T14:00:00.000Z"],
    ["15 January 2027 at 14:00", "2027-01-15T14:00:00.000Z"],
    ["noon", "2027-01-13T12:00:00.000Z"],
    ["midnight", "2027-01-14T00:00:00.000Z"],
    ["IN   2H   15M.", "2027-01-13T12:15:00.000Z"],
    ["tomorrow   at   9 a.m.", "2027-01-14T09:00:00.000Z"],
    ["at 5 p.m.", "2027-01-13T17:00:00.000Z"],
    ["tomorrow at 9am.", "2027-01-14T09:00:00.000Z"],
    ["tonight at 8.", "2027-01-13T20:00:00.000Z"],
    ["2027-01-15 14:30.", "2027-01-15T14:30:00.000Z"],
    ["in 365 days", "2028-01-13T10:00:00.000Z"],
  ] as const;

  it.each(timeCases)("parses %j", (text, expectedIso) => {
    expect(parse(`/schedule ${text}`)).toEqual({
      type: "time",
      sendAtMs: at(expectedIso),
      prompt: "",
    });
  });

  it("returns the prompt after the first newline", () => {
    expect(parse("/schedule in 45 minutes\nfix the tests")).toEqual({
      type: "time",
      sendAtMs: at("2027-01-13T10:45:00.000Z"),
      prompt: "fix the tests",
    });
  });

  it("rolls a month/day date without a year into the next year when past", () => {
    expect(parse("/schedule Jan 15 at 2pm", at("2027-12-30T10:00:00.000Z"))).toEqual({
      type: "time",
      sendAtMs: at("2028-01-15T14:00:00.000Z"),
      prompt: "",
    });
  });

  it("finds the next occurrence of a standalone clock time", () => {
    expect(parse("/schedule at 17:00", at("2027-01-13T18:00:00.000Z"))).toEqual({
      type: "time",
      sendAtMs: at("2027-01-14T17:00:00.000Z"),
      prompt: "",
    });
  });

  it("handles weekdays relative to today and rolls past times to next week", () => {
    expect(parse("/schedule friday at 9am", at("2027-01-15T08:00:00.000Z"))).toEqual({
      type: "time",
      sendAtMs: at("2027-01-15T09:00:00.000Z"),
      prompt: "",
    });
    expect(parse("/schedule friday at 9am", at("2027-01-15T10:00:00.000Z"))).toEqual({
      type: "time",
      sendAtMs: at("2027-01-22T09:00:00.000Z"),
      prompt: "",
    });
  });

  it("resolves next friday when its two readings agree", () => {
    // On Sunday and Friday, the nearest Friday and next week's Friday are the same day.
    expect(parse("/schedule next friday at 9am", at("2027-01-17T10:00:00.000Z"))).toEqual({
      type: "time",
      sendAtMs: at("2027-01-22T09:00:00.000Z"),
      prompt: "",
    });
    expect(parse("/schedule next friday at 9am", at("2027-01-15T08:00:00.000Z"))).toEqual({
      type: "time",
      sendAtMs: at("2027-01-22T09:00:00.000Z"),
      prompt: "",
    });
  });

  it("keeps relative days and weeks as 24-hour units across DST", () => {
    // 00:30 EST (-05:00) + 24h = 01:30 EDT (-04:00) on the next local date.
    expect(parse("/schedule in 1 day", at("2027-03-14T05:30:00.000Z"), "America/New_York")).toEqual(
      {
        type: "time",
        sendAtMs: at("2027-03-15T05:30:00.000Z"),
        prompt: "",
      },
    );
    // 2027-03-10 00:30 EST + 7 x 24h = 2027-03-17 01:30 EDT.
    expect(
      parse("/schedule in 1 week", at("2027-03-10T05:30:00.000Z"), "America/New_York"),
    ).toEqual({
      type: "time",
      sendAtMs: at("2027-03-17T05:30:00.000Z"),
      prompt: "",
    });
  });

  it("applies past and horizon checks to skipped local times", () => {
    expect(
      parse("/schedule 2026-03-08 02:30", at("2027-01-13T15:00:00.000Z"), "America/New_York"),
    ).toMatchObject({
      type: "needs_correction",
      reason: "past",
    });
    expect(
      parse("/schedule 2028-03-12 02:30", at("2027-01-13T15:00:00.000Z"), "America/New_York"),
    ).toMatchObject({
      type: "needs_correction",
      reason: "too_far",
    });
  });
});

describe("parseSendLaterCommand prompt preservation", () => {
  it("keeps CRLF, blank lines, indentation and code fences byte for byte", () => {
    const prompt = "\r\n  ```ts\r\n  const x = 1;\r\n  ```\r\n";
    expect(parse(`/schedule in 5 minutes\r\n${prompt}`)).toEqual({
      type: "time",
      sendAtMs: at("2027-01-13T10:05:00.000Z"),
      prompt,
    });
  });

  it("keeps leading and trailing blank lines in the prompt", () => {
    const prompt = "\n\n  indented\n```\ncode\n```\n";
    expect(parse(`/schedule in 5 minutes\n${prompt}`)).toEqual({
      type: "time",
      sendAtMs: at("2027-01-13T10:05:00.000Z"),
      prompt,
    });
  });

  it("keeps mixed line endings inside the prompt", () => {
    expect(parse("/schedule in 5 minutes\nline1\r\nline2\n")).toEqual({
      type: "time",
      sendAtMs: at("2027-01-13T10:05:00.000Z"),
      prompt: "line1\r\nline2\n",
    });
  });

  it("leaves the prompt empty for a single-line command", () => {
    expect(parse("/schedule in 5 minutes\n")).toEqual({
      type: "time",
      sendAtMs: at("2027-01-13T10:05:00.000Z"),
      prompt: "",
    });
  });
});

describe("parseSendLaterCommand local DST through the shared resolver", () => {
  it("reports a skipped local time with the first valid instant after the gap", () => {
    // 2027-03-14 02:30 in New York is skipped; 03:00 EDT (-04:00) is 07:00Z.
    expect(
      parse("/schedule at 2:30am", at("2027-03-14T06:00:00.000Z"), "America/New_York"),
    ).toMatchObject({
      type: "needs_correction",
      reason: "nonexistent",
      candidates: [at("2027-03-14T07:00:00.000Z")],
    });
  });

  it("reports a repeated local time with both instants", () => {
    // 2027-11-07 01:30 in New York: 05:30Z (EDT -04:00) and 06:30Z (EST -05:00).
    expect(
      parse("/schedule at 1:30am", at("2027-11-07T04:00:00.000Z"), "America/New_York"),
    ).toMatchObject({
      type: "needs_correction",
      reason: "ambiguous_local_time",
      candidates: [at("2027-11-07T05:30:00.000Z"), at("2027-11-07T06:30:00.000Z")],
    });
  });

  it("resolves to the later repeated time when the earlier one is past", () => {
    // 06:00Z is 01:00 EST, after 01:30 EDT and before 01:30 EST.
    expect(
      parse("/schedule at 1:30am", at("2027-11-07T06:00:00.000Z"), "America/New_York"),
    ).toEqual({
      type: "time",
      sendAtMs: at("2027-11-07T06:30:00.000Z"),
      prompt: "",
    });
  });
});

describe("parseSendLaterCommand corrections and ambiguity", () => {
  const correctionCases = [
    {
      name: "bare hour without am/pm",
      text: "/schedule at 5",
      expected: {
        reason: "ambiguous_time",
        offendingPhrase: "at 5",
        candidates: [at("2027-01-13T17:00:00.000Z"), at("2027-01-14T05:00:00.000Z")],
      },
    },
    {
      name: "bare hour with tomorrow",
      text: "/schedule tomorrow at 9",
      expected: {
        reason: "ambiguous_time",
        offendingPhrase: "tomorrow at 9",
        candidates: [at("2027-01-14T09:00:00.000Z"), at("2027-01-14T21:00:00.000Z")],
      },
    },
    {
      name: "numeric date without time",
      text: "/schedule 01/02/2027",
      expected: {
        reason: "ambiguous_date",
        offendingPhrase: "01/02/2027",
        candidates: [],
      },
    },
    {
      name: "numeric date with time",
      text: "/schedule 02/03/2027 at 2pm",
      expected: {
        reason: "ambiguous_date",
        offendingPhrase: "02/03/2027",
        candidates: [at("2027-02-03T14:00:00.000Z"), at("2027-03-02T14:00:00.000Z")],
      },
    },
    {
      name: "next friday on a disagreeing day",
      text: "/schedule next friday at 9am",
      expected: {
        reason: "ambiguous_weekday",
        offendingPhrase: "next friday at 9am",
        candidates: [at("2027-01-15T09:00:00.000Z"), at("2027-01-22T09:00:00.000Z")],
      },
    },
    {
      name: "ISO date without time",
      text: "/schedule 2027-01-15",
      expected: {
        reason: "missing_time",
        offendingPhrase: "2027-01-15",
        candidates: [],
      },
    },
    {
      name: "month name date without time",
      text: "/schedule Jan 15",
      expected: {
        reason: "missing_time",
        offendingPhrase: "Jan 15",
        candidates: [],
      },
    },
    {
      name: "weekday without time",
      text: "/schedule friday",
      expected: {
        reason: "missing_time",
        offendingPhrase: "friday",
        candidates: [],
      },
    },
    {
      name: "day keyword without time",
      text: "/schedule tomorrow",
      expected: {
        reason: "missing_time",
        offendingPhrase: "tomorrow",
        candidates: [],
      },
    },
    {
      name: "midnight with tomorrow",
      text: "/schedule tomorrow at midnight",
      expected: {
        reason: "ambiguous_midnight",
        offendingPhrase: "tomorrow at midnight",
        candidates: [at("2027-01-14T00:00:00.000Z"), at("2027-01-15T00:00:00.000Z")],
      },
    },
    {
      name: "midnight with explicit date",
      text: "/schedule 2027-01-15 midnight",
      expected: {
        reason: "ambiguous_midnight",
        offendingPhrase: "2027-01-15 midnight",
        candidates: [at("2027-01-15T00:00:00.000Z"), at("2027-01-16T00:00:00.000Z")],
      },
    },
    {
      name: "midnight with weekday",
      text: "/schedule friday at midnight",
      expected: {
        reason: "ambiguous_midnight",
        offendingPhrase: "friday at midnight",
        candidates: [at("2027-01-15T00:00:00.000Z"), at("2027-01-16T00:00:00.000Z")],
      },
    },
    {
      name: "zero duration",
      text: "/schedule in 0 minutes",
      expected: {
        reason: "zero",
        offendingPhrase: "in 0 minutes",
        candidates: [],
      },
    },
    {
      name: "negative duration",
      text: "/schedule in -5 minutes",
      expected: {
        reason: "negative",
        offendingPhrase: "in -5 minutes",
        candidates: [],
      },
    },
    {
      name: "fractional minute",
      text: "/schedule in 1.5 minutes",
      expected: {
        reason: "non_integer",
        offendingPhrase: "in 1.5 minutes",
        candidates: [],
      },
    },
    {
      name: "impossible ISO datetime time",
      text: "/schedule 2027-01-15T25:00",
      expected: {
        reason: "invalid_time",
        offendingPhrase: "2027-01-15T25:00",
        candidates: [],
      },
    },
    {
      name: "over one year",
      text: "/schedule in 366 days",
      expected: {
        reason: "too_far",
        offendingPhrase: "in 366 days",
        candidates: [],
      },
    },
    {
      name: "impossible date",
      text: "/schedule 2027-02-31 10:00",
      expected: {
        reason: "invalid_date",
        offendingPhrase: "2027-02-31 10:00",
        candidates: [],
      },
    },
    {
      name: "impossible time",
      text: "/schedule tomorrow at 25:00",
      expected: {
        reason: "invalid_time",
        offendingPhrase: "tomorrow at 25:00",
        candidates: [],
      },
    },
    {
      name: "past time",
      text: "/schedule today at 9am",
      expected: {
        reason: "past",
        offendingPhrase: "today at 9am",
        candidates: [],
      },
    },
    {
      name: "unrecognized phrase",
      text: "/schedule someday",
      expected: {
        reason: "unrecognized",
        offendingPhrase: "someday",
        candidates: [],
      },
    },
  ] as const;

  it.each(correctionCases)("$name", ({ text, expected }) => {
    expect(parse(text)).toMatchObject({
      type: "needs_correction",
      reason: expected.reason,
      offendingPhrase: expected.offendingPhrase,
      prompt: "",
      candidates: expected.candidates,
    });
  });

  it.each([
    {
      text: "/schedule in 5 minutes fix the tests",
      prompt: "",
      trailing: "fix the tests",
    },
    {
      text: "/schedule in 2 hours 15 minutes fix the tests\n\nbody",
      prompt: "\nbody",
      trailing: "fix the tests",
    },
    {
      text: "/schedule tomorrow at 9am fix the tests",
      prompt: "",
      trailing: "fix the tests",
    },
    {
      text: "/schedule when usage resets fix the tests",
      prompt: "",
      trailing: "fix the tests",
    },
    {
      text: "/schedule after thread fix the tests",
      prompt: "",
      trailing: "fix the tests",
    },
    {
      text: "/schedule 2027-01-15 14:30 explain the diff",
      prompt: "",
      trailing: "explain the diff",
    },
    {
      text: "/schedule in 1 hour and 30 minutes fix the tests",
      prompt: "",
      trailing: "fix the tests",
    },
  ])("offers trailing text as a prompt for $text", ({ text, prompt, trailing }) => {
    expect(parse(text)).toEqual({
      type: "needs_correction",
      reason: "trailing_text",
      offendingPhrase: trailing,
      prompt,
      candidates: [],
      suggestedPrompt: trailing,
    });
  });

  it.each([
    "/schedule in 2 hours 15",
    "/schedule in 2 hours 15 fix the tests",
    "/schedule in 5 minutes and",
    "/schedule in 5 minutes 30",
    "/schedule in 5 minutes pm",
    "/schedule in 5 minutes minutes",
    "/schedule in 1 hour and 30",
  ])("never offers a time continuation as a prompt: %s", (text) => {
    expect(parse(text)).toMatchObject({
      type: "needs_correction",
      reason: "unrecognized",
      suggestedPrompt: null,
      candidates: [],
    });
  });

  it("bounds the command line without bounding the prompt", () => {
    const tooLong = "/schedule " + "x".repeat(MAX_SEND_LATER_COMMAND_LINE_LENGTH + 1);
    expect(parse(tooLong)).toMatchObject({
      type: "needs_correction",
      reason: "too_long",
    });

    const prompt = "x".repeat(10_000);
    const result = parse("/schedule in 5 minutes\n" + prompt);
    expect(result).toEqual({
      type: "time",
      sendAtMs: at("2027-01-13T10:05:00.000Z"),
      prompt,
    });
  });
});
