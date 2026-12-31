import { isModelCostUnknown, type ModelPeriodTotals } from "@kingscode/shared/usageMerge";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { PROVIDER_PRESENTATION } from "./usageProviders";

interface ExportWindow {
  readonly sinceDay: string;
  readonly untilDay: string;
  readonly timeZone: string;
  readonly resolution?: "day" | "hour" | undefined;
}

function csvCell(value: string): string {
  // Model names come from transcripts. Spreadsheets would run one that starts like a formula.
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function usageCsvFilename({ sinceDay, untilDay }: ExportWindow): string {
  return `kingscode-usage-${sinceDay}-to-${untilDay}.csv`;
}

/** One row per day (or hour), provider and model, with plain numbers a spreadsheet can add up. */
export function buildUsageCsv(
  rows: readonly ModelPeriodTotals[],
  { timeZone, resolution }: ExportWindow,
  m: MessageResolver,
): string {
  // Swedish writes 2026-01-31 14:05, which spreadsheets read as a date in any language.
  const dateAndTime = new Intl.DateTimeFormat("sv-SE", {
    dateStyle: "short",
    timeStyle: "short",
    timeZone,
  });
  const header = [
    resolution === "hour" ? `${m(msg("Hour"))} (${timeZone})` : m(msg("Day")),
    m(msg("Provider")),
    m(msg("Model")),
    m(msg("Input")),
    m(msg("Cache read")),
    m(msg("Cache write")),
    m(msg("Output")),
    m(msg("Total tokens")),
    m(msg("Unpriced tokens")),
    m(msg("Estimated cost (USD)")),
  ];
  const lines = rows.map((row) => [
    resolution === "hour" ? dateAndTime.format(new Date(row.start)) : row.start,
    PROVIDER_PRESENTATION[row.provider].label,
    row.model,
    String(row.tokens.uncachedInputTokens),
    String(row.tokens.cachedInputTokens),
    String(row.tokens.cacheCreationTokens),
    String(row.tokens.outputTokens),
    String(row.totalTokens),
    String(Math.round(row.unpricedTokens)),
    // An unknown cost is not zero, so its cell stays empty.
    isModelCostUnknown(row) ? "" : String(Number(row.costUsd.toFixed(6))),
  ]);
  // Excel reads the file as UTF-8 only with a byte order mark.
  return `\uFEFF${[header, ...lines].map((cells) => `${cells.map(csvCell).join(",")}\r\n`).join("")}`;
}
