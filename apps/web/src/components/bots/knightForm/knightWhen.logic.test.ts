import type { BotEventTrigger, BotSchedule, ScheduledTaskSchedule } from "@kingscode/protocol";
import { describe, expect, it } from "vite-plus/test";

import { inferScheduleFromPrompt } from "../botQuickDraft.logic";
import {
  jobWithoutTiming,
  ONLY_WHEN_ASKED,
  promptAfter,
  sameWhen,
  schedulePayload,
  standingPrompt,
  whenFromDraft,
  whenFromTriggers,
} from "./knightWhen.logic";

const read = (sentence: string) => whenFromDraft(sentence, inferScheduleFromPrompt(sentence));
const schedule = (value: ScheduledTaskSchedule, enabled = true) =>
  ({ task: { title: "Mine", enabled, schedule: value } }) as BotSchedule;
const trigger = (state: string, conditions: unknown[] = []) =>
  ({
    automation: { enabled: true, trigger: { type: "pull_request_state", state }, conditions },
  }) as unknown as BotEventTrigger;

describe("when a knight works", () => {
  it("reads the plain choices out of a sentence", () => {
    expect(read("Check the build every weekday at 8:30")).toMatchObject({
      kind: "weekdays",
      time: "08:30",
    });
    expect(read("Write release notes every Friday at 4 pm")).toMatchObject({
      kind: "friday",
      time: "16:00",
    });
    expect(read("Tidy my notes daily")).toMatchObject({ kind: "day" });
    expect(read("Review every new pull request")).toMatchObject({ kind: "pull_request" });
    expect(read("Help me name things")).toEqual(ONLY_WHEN_ASKED);
  });

  it("keeps a schedule the choices cannot say", () => {
    const hourly = read("Look for errors every 3 hours");
    expect(hourly.kind).toBe("other");
    expect(schedulePayload(hourly)?.schedule).toEqual({ type: "interval", everyMs: 10_800_000 });
  });

  it("turns a choice into the schedule it stands for, and back", () => {
    const when = { kind: "friday", time: "16:00", other: null } as const;
    const saved = schedulePayload(when)!.schedule as ScheduledTaskSchedule;
    expect(whenFromTriggers([schedule(saved)], [])?.when).toEqual(when);
  });

  it("does not simplify what it cannot show", () => {
    const daily = schedule({ type: "fixed_time", timeOfDay: "09:00", weekdays: [] });
    expect(whenFromTriggers([daily, daily], [])).toBeNull();
    expect(whenFromTriggers([daily], [trigger("open")])).toBeNull();
    expect(whenFromTriggers([], [trigger("merged")])).toBeNull();
    expect(whenFromTriggers([], [trigger("open", [{ type: "project_is" }])])).toBeNull();
    expect(whenFromTriggers([], [trigger("open")])?.when.kind).toBe("pull_request");
    expect(whenFromTriggers([], [])?.when).toEqual(ONLY_WHEN_ASKED);
  });

  it("keeps a switched-off schedule to switch on again", () => {
    const off = schedule({ type: "interval", everyMs: 60_000 }, false);
    expect(whenFromTriggers([off], [])).toMatchObject({ when: { kind: "ask" }, schedule: off });
    expect(whenFromTriggers([off], [trigger("open")])).toMatchObject({
      when: { kind: "pull_request" },
      schedule: off,
    });
  });

  it("compares the time only where there is one", () => {
    expect(sameWhen(ONLY_WHEN_ASKED, { ...ONLY_WHEN_ASKED, time: "10:00" })).toBe(true);
    const day = { kind: "day", time: "09:00", other: null } as const;
    expect(sameWhen(day, { ...day, time: "10:00" })).toBe(false);
  });

  it("passes a new job on to the schedule, but not over wording of its own", () => {
    expect(promptAfter(standingPrompt("Write notes."), "Write notes.", "Write docs.")).toBe(
      standingPrompt("Write docs."),
    );
    expect(promptAfter("Only look at main.", "Write notes.", "Write docs.")).toBe(
      "Only look at main.",
    );
  });

  it("takes the timing out of the job", () => {
    expect(
      jobWithoutTiming("check new pull requests every weekday at 9 and tell me what matters"),
    ).toBe("Check new pull requests and tell me what matters");
    expect(jobWithoutTiming("Write release notes every Friday at 4 pm.")).toBe(
      "Write release notes.",
    );
    expect(jobWithoutTiming("Every day")).toBe("Every day");
  });
});
