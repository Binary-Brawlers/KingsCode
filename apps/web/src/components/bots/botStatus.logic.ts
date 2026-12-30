/**
 * What a bot is doing, in plain words: the mood its avatar shows, the one-line status under its
 * name, its active run, and when it works. Pure, so the wording can be tested without the daemon.
 */
import {
  activeBotRun,
  activeSchedules,
  botMood,
  EMPTY_BOT_SUMMARY,
  needsYouItems,
  nextBotRunAt,
  type BotSummary,
} from "@kingscode/client/botStatus";
import type { Bot, TaskModelSelection } from "@kingscode/protocol";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";
import { runSubjectLabel } from "./botActivity.logic";
import { eventTriggerDescription, nextRunLabel, scheduleDescription } from "./botTriggers.logic";

export {
  activeBotRun,
  activeSchedules,
  botMood,
  EMPTY_BOT_SUMMARY,
  hasActiveTriggers,
  needsYouItems,
  runAwaitsChoice,
  type BotSummary,
} from "@kingscode/client/botStatus";

/** Each switched-on trigger in plain words, such as "Weekdays at 09:00". */
export function wakeDescriptions(
  summary: BotSummary,
  resolve: MessageResolver = m,
): ReadonlyArray<string> {
  return [
    ...activeSchedules(summary).map((schedule) =>
      schedule.task.schedule.type === "webhook"
        ? resolve(msg("When its webhook is called"))
        : scheduleDescription(schedule.task.schedule, resolve),
    ),
    ...summary.triggers
      .filter((trigger) => trigger.automation.enabled)
      .map((trigger) => eventTriggerDescription(trigger.automation.trigger, resolve)),
  ];
}

/** The one line under a bot's name: what it is doing now, or when it works next. */
export function botStatusLine(
  bot: Bot,
  summary: BotSummary,
  nowMs: number,
  resolve: MessageResolver = m,
): string {
  switch (botMood(bot, summary, nowMs)) {
    case "paused":
      return bot.disabledReason === null
        ? resolve(msg("Paused"))
        : /^paused\b/i.test(bot.disabledReason)
          ? bot.disabledReason
          : resolve(msg("Paused: {reason}", { reason: bot.disabledReason }));
    case "waking":
      return resolve(msg("Getting ready"));
    case "working":
    case "backup": {
      const running = activeBotRun(summary);
      if (running?.status === "queued") return resolve(msg("Getting ready"));
      if (running?.subject) {
        return resolve(msg("Working: {task}", { task: runSubjectLabel(running.subject, resolve) }));
      }
      return resolve(msg("Working"));
    }
    case "needs-you": {
      if (summary.awaitingApproval) return resolve(msg("Waiting for your approval"));
      if (summary.awaitingAnswer) return resolve(msg("Needs your answer"));
      const count = needsYouItems(summary).length;
      return resolve(
        msg("{count, plural, one {Needs your answer} other {Needs # answers from you}}", {
          count,
        }),
      );
    }
    case "failing":
      return resolve(msg("Something went wrong"));
    case "celebrating":
      return resolve(msg("Just finished"));
    case "quiet":
      return resolve(msg("Checked, nothing to report"));
    case "idle":
      break;
  }
  const next = nextBotRunAt(summary);
  if (next !== undefined) {
    return resolve(msg("Next: {when}", { when: nextRunLabel(next, nowMs, resolve) }));
  }
  const [first] = wakeDescriptions(summary, resolve);
  if (first !== undefined) return first;
  return resolve(msg("Ready to help"));
}

/** How a model reads in a summary: the agent's name, then the model's. */
export interface ModelNamer {
  readonly agentName: (agentId: string) => string | null;
  readonly modelName: (agentId: string, model: string) => string | null;
}

export function modelSelectionLabel(selection: TaskModelSelection, namer: ModelNamer): string {
  const agentId = selection.instanceId ?? selection.agentId;
  const agent = namer.agentName(agentId) ?? agentId;
  if (selection.model === null || selection.model.length === 0) return agent;
  const model = namer.modelName(agentId, selection.model) ?? selection.model;
  return `${agent} · ${model}`;
}

/** The reasoning level saved in a selection's options, when it has one. */
export function selectionEffort(selection: TaskModelSelection): string | null {
  const options = selection.options;
  if (!Array.isArray(options)) return null;
  for (const option of options) {
    if (
      option !== null &&
      typeof option === "object" &&
      "id" in option &&
      "value" in option &&
      typeof option.id === "string" &&
      /effort|reasoning|thinking/i.test(option.id) &&
      typeof option.value === "string"
    ) {
      return option.value;
    }
  }
  return null;
}

/** Keep attention and active runs ahead of recent results, then show an available or sleeping bot. */
export function botDock(
  bots: readonly Bot[],
  summaries: ReadonlyMap<string, BotSummary>,
  nowMs: number,
) {
  const entries = bots.map((bot) => {
    const summary = summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY;
    return { bot, summary, mood: botMood(bot, summary, nowMs) };
  });
  const busy = [
    ...entries.filter(({ mood }) => mood === "needs-you" || mood === "failing"),
    ...entries.filter(({ mood }) => mood === "working" || mood === "backup"),
  ];
  const lead =
    busy[0] ??
    entries.find(({ mood }) => mood === "celebrating" || mood === "quiet") ??
    entries.find(({ mood }) => mood === "idle") ??
    entries[0];
  return { lead, busy };
}
