import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { enumerateDays } from "@kingscode/shared/usageFormat";

import { WINDOW_OPTIONS, usagePeriodWindow } from "./usageShortcuts";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-12T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("usage periods", () => {
  it("asks for hours only for the past 24 hours", () => {
    const hourly = WINDOW_OPTIONS.filter(
      ({ period }) => usagePeriodWindow(period).resolution === "hour",
    );
    expect(hourly.map(({ period }) => period)).toEqual([1]);
  });

  it("covers the named number of days, or the calendar period so far", () => {
    const length = (period: Parameters<typeof usagePeriodWindow>[0]) => {
      const { sinceDay, untilDay } = usagePeriodWindow(period);
      return enumerateDays(sinceDay, untilDay).length;
    };
    expect([7, 30, 90].map((days) => length(days as 7 | 30 | 90))).toEqual([7, 30, 90]);
    expect(usagePeriodWindow("month").sinceDay).toBe("2026-08-01");
    expect(length("week")).toBeLessThanOrEqual(7);
  });
});
