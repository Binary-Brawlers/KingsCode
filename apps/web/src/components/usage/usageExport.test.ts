import {
  EnvironmentId,
  USAGE_CONTRACT_VERSION,
  type UsageBucket,
  type UsageSource,
  type UsageSummary,
} from "@kingscode/contracts";
import { mergeUsage } from "@kingscode/shared/usageMerge";
import { expect, it } from "vite-plus/test";

import type { MessageResolver } from "../../i18n/messages";
import { buildUsageCsv, usageCsvFilename } from "./usageExport";

const english = ((message: string) => message) as unknown as MessageResolver;
const days = {
  sinceDay: "2026-01-01",
  untilDay: "2026-01-02",
  timeZone: "Africa/Lagos",
  resolution: "day",
} as const;

const bucket = (patch: Partial<Omit<UsageBucket, "day">> & { day?: string }) =>
  ({
    day: "2026-01-01",
    provider: "claude",
    model: "claude-opus",
    totals: {
      uncachedInputTokens: 10,
      cachedInputTokens: 200,
      cacheCreationTokens: 30,
      outputTokens: 4,
      reasoningTokens: 1,
    },
    costUsd: 0.25,
    cacheSavingsUsd: 0,
    costSource: "modelPriced",
    records: 1,
    unpricedRecords: 0,
    unpricedTokens: 0,
    sessions: 1,
    ...patch,
  }) as UsageBucket;

const source = (provider: UsageSource["fingerprint"]["provider"]) =>
  ({
    fingerprint: { hostId: "host", provider, resolvedHomePath: `/${provider}`, volumeId: "1" },
    status: "ok",
    distinctSessions: 1,
  }) as UsageSource;

const merge = (buckets: readonly UsageBucket[], environments = ["laptop"]) =>
  mergeUsage(
    environments.map((id) => ({
      environmentId: EnvironmentId.make(id),
      label: id,
      summary: {
        contractVersion: USAGE_CONTRACT_VERSION,
        readAt: "2026-01-02T12:00:00.000Z",
        sources: [source("claude"), source("codex")],
        buckets,
      } as unknown as UsageSummary,
    })),
    USAGE_CONTRACT_VERSION,
  );

const lines = (csv: string) => csv.replace("\uFEFF", "").trimEnd().split("\r\n");

it("exports one row per day and model, counting a shared transcript directory once", () => {
  const usage = merge(
    [
      bucket({ day: "2026-01-02", provider: "codex", model: "gpt", costUsd: 1.5 }),
      bucket({}),
      bucket({ costUsd: 0.5 }),
      bucket({ model: "new-model", costUsd: 0, unpricedRecords: 1, unpricedTokens: 244 }),
    ],
    ["laptop", "same-laptop"],
  );

  expect(lines(buildUsageCsv(usage.modelPeriods, days, english))).toEqual([
    "Day,Provider,Model,Input,Cache read,Cache write,Output,Total tokens,Unpriced tokens,Estimated cost (USD)",
    "2026-01-01,Claude Code,claude-opus,20,400,60,8,488,0,0.75",
    // Unknown cost stays empty instead of reading as free.
    "2026-01-01,Claude Code,new-model,10,200,30,4,244,244,",
    "2026-01-02,Codex,gpt,10,200,30,4,244,0,1.5",
  ]);
  expect(usage.modelPeriods.reduce((sum, row) => sum + row.costUsd, 0)).toBe(usage.costUsd);
  expect(usageCsvFilename(days)).toBe("kingscode-usage-2026-01-01-to-2026-01-02.csv");
});

it("keeps an hour that crosses midnight in one row, dated by its start in the page's time zone", () => {
  const hourStart = "2026-01-01T22:10:00.000Z";
  const usage = merge([bucket({ hourStart }), bucket({ hourStart, day: "2026-01-02" })]);
  const [header, ...rows] = lines(
    buildUsageCsv(usage.modelPeriods, { ...days, resolution: "hour" }, english),
  );
  expect(header).toMatch(/^Hour \(Africa\/Lagos\),UTC offset,/);
  expect(rows).toEqual([
    "2026-01-01 23:10,GMT+01:00,Claude Code,claude-opus,20,400,60,8,488,0,0.5",
  ]);
});

it("tells apart the hour that repeats when clocks go back", () => {
  const usage = merge([
    bucket({ hourStart: "2026-11-01T06:10:00.000Z" }),
    bucket({ hourStart: "2026-11-01T05:10:00.000Z" }),
  ]);
  const window = { ...days, resolution: "hour", timeZone: "America/New_York" } as const;
  const [, ...rows] = lines(buildUsageCsv(usage.modelPeriods, window, english));
  expect(rows.map((row) => row.split(",").slice(0, 2))).toEqual([
    ["2026-11-01 01:10", "GMT-04:00"],
    ["2026-11-01 01:10", "GMT-05:00"],
  ]);
});

it("keeps odd model names in one cell and never as a formula", () => {
  const usage = merge([bucket({ model: '=HYPERLINK("x","y")' })]);
  expect(buildUsageCsv(usage.modelPeriods, days, english)).toContain(
    `,"'=HYPERLINK(""x"",""y"")",10,`,
  );
});
