/**
 * What the Knights page says about one knight: what it is doing, in a word or two, what about,
 * and which single thing you can do next. Pure, so the wording can be tested without the daemon.
 */
import { nextBotRunAt } from "@kingscode/client/botStatus";
import type { Bot, BotMessage, BotRun } from "@kingscode/protocol";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";
import type { KnightActivity } from "../knights/knightState.logic";
import { runSubjectLabel } from "./botActivity.logic";
import { activeBotRun, botMood, type BotSummary, needsYouItems } from "./botStatus.logic";
import { nextRunLabel } from "./botTriggers.logic";

export type KnightTone = "calm" | "busy" | "attention" | "trouble";
/** The one button a knight shows. Everything else is in its menu. */
export type KnightNextStep = "give-work" | "open-chat" | "answer" | "resume" | "see-problem";

export interface KnightDesk {
  readonly tone: KnightTone;
  /** What it is doing: "Writing". */
  readonly doing: string;
  /** What about: the task, the reason, or when it works next. */
  readonly about: string | null;
  /** The run `about` tells of. */
  readonly run: BotRun | null;
  readonly next: KnightNextStep;
}

/** The kind of work the running chat shows, never guessed from the task's words. */
function workLabel(activity: KnightActivity, resolve: MessageResolver): string {
  switch (activity) {
    case "GettingReady":
      return resolve(msg("Getting ready"));
    case "Thinking":
      return resolve(msg("Thinking"));
    case "Searching":
      return resolve(msg("Researching"));
    case "Writing":
      return resolve(msg("Writing"));
    case "Speaking":
      return resolve(msg("Writing its answer"));
    default:
      return resolve(msg("Working"));
  }
}

/**
 * The knights this one works with right now: who called it in, whom it called in, and whoever it
 * exchanged a message with during this work.
 */
export function workingWith(
  bot: Bot,
  bots: ReadonlyArray<Bot>,
  summaries: ReadonlyMap<string, BotSummary>,
  messages: ReadonlyArray<BotMessage> = [],
): ReadonlyArray<string> {
  const runOf = (id: string) => {
    const summary = summaries.get(id);
    return summary === undefined ? null : activeBotRun(summary);
  };
  const own = runOf(bot.id);
  if (own === null) return [];
  const talks = (from: BotRun, to: Bot) =>
    from.threadId !== null &&
    messages.some((message) => message.fromThreadId === from.threadId && message.toBotId === to.id);
  return bots
    .filter((other) => {
      const theirs = other.id === bot.id ? null : runOf(other.id);
      return (
        theirs !== null &&
        (own.summonedByBotId === other.id ||
          theirs.summonedByBotId === bot.id ||
          talks(own, other) ||
          talks(theirs, bot))
      );
    })
    .map((other) => other.name);
}

/** Why work stopped, in words that say what it means for you. Other reasons are sentences already. */
export function problemText(error: string, resolve: MessageResolver = m): string {
  switch (error) {
    case "the agent's turn was interrupted":
      return resolve(msg("It was stopped before it finished"));
    case "the agent's turn did not finish in time":
      return resolve(msg("It ran out of time"));
    case "the agent's turn failed":
      return resolve(msg("Its model could not finish"));
    case "the agent's turn was superseded":
      return resolve(msg("A newer message took over"));
    default:
      return error;
  }
}

export function knightDesk({
  bot,
  summary,
  activity,
  companions,
  nowMs,
  resolve = m,
}: {
  readonly bot: Bot;
  readonly summary: BotSummary;
  readonly activity: KnightActivity;
  /** From `workingWith`. */
  readonly companions: ReadonlyArray<string>;
  readonly nowMs: number;
  readonly resolve?: MessageResolver;
}): KnightDesk {
  const run = activeBotRun(summary);
  const task = (of: BotRun | null) => (of?.subject ? runSubjectLabel(of.subject, resolve) : null);
  const latest = summary.runs[0] ?? null;
  switch (botMood(bot, summary, nowMs)) {
    case "paused":
      return {
        tone: "calm",
        // KingsCode's own reason starts with the word already.
        doing: /^paused\b/i.test(bot.disabledReason ?? "")
          ? (bot.disabledReason ?? "")
          : resolve(msg("Paused")),
        about: /^paused\b/i.test(bot.disabledReason ?? "") ? null : bot.disabledReason,
        run: null,
        next: "resume",
      };
    case "needs-you":
      return {
        tone: "attention",
        doing: summary.awaitingApproval
          ? resolve(msg("Waiting for your approval"))
          : resolve(msg("Needs your answer")),
        about: task(run) ?? needsYouItems(summary)[0]?.title ?? null,
        run,
        next: "answer",
      };
    case "waking":
    case "working":
    case "backup":
      return {
        tone: "busy",
        doing:
          companions.length > 0
            ? resolve(msg("Working with {names}", { names: companions.join(", ") }))
            : workLabel(run?.status === "queued" ? "GettingReady" : activity, resolve),
        about: task(run),
        run,
        next: "open-chat",
      };
    case "failing":
      return {
        tone: "trouble",
        doing: resolve(msg("Something went wrong")),
        about: latest?.error ? problemText(latest.error, resolve) : task(latest),
        run: latest,
        next: "see-problem",
      };
    case "celebrating":
    case "quiet":
    case "idle":
      break;
  }
  const next = nextBotRunAt(summary);
  return {
    tone: "calm",
    doing: resolve(msg("Ready to help")),
    about:
      next === undefined
        ? null
        : resolve(msg("Works next {when}", { when: nextRunLabel(next, nowMs, resolve) })),
    run: null,
    next: "give-work",
  };
}

const EXAMPLES = [
  {
    job: /design|\bui\b|\bux\b|usab|accessib|confus/i,
    tasks: [
      msg("Review our sign-up page and list what confuses new people"),
      msg("Check this app for accessibility problems"),
    ],
  },
  {
    job: /writ|docs?\b|document|note|summar/i,
    tasks: [
      msg("Write a short guide for setting up this project"),
      msg("Find documentation that is out of date"),
    ],
  },
  {
    job: /test|bug|fix|code|build|qa\b/i,
    tasks: [
      msg("Run the tests and explain anything that fails"),
      msg("Find a small bug and suggest a fix"),
    ],
  },
  {
    job: /review|audit|security/i,
    tasks: [msg("Review my latest changes"), msg("Look for security problems in this project")],
  },
];
const ANY_JOB = [
  msg("Introduce yourself and tell me what you can help with"),
  msg("Look around this project and tell me what needs doing"),
];

/** Two first tasks that suit a knight's job, for someone who has never given it one. */
export function exampleTasks(
  bot: Pick<Bot, "purpose">,
  resolve: MessageResolver = m,
): ReadonlyArray<string> {
  const tasks = EXAMPLES.find(({ job }) => job.test(bot.purpose))?.tasks ?? ANY_JOB;
  return tasks.map((task) => resolve(task));
}

/** A report's first lines as plain words: no headings, stars, code marks or links. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/```[a-z]*\n?/gi, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/(\*\*|__|`)/g, "")
    .replace(/(^|\s)#{1,6}\s+/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}
