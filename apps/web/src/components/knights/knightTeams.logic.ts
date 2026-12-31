/** Which knights are at work, and which of them work together. */
import type { Bot, BotRun } from "@kingscode/protocol";

import { activeBotRun, type BotSummary } from "../bots/botStatus.logic";

/**
 * A knight that passed its part on stays with its team when the next one started this soon after,
 * so a task done in turns is still seen as one team's work.
 */
const HANDOVER_MS = 60_000;

interface Worker {
  readonly bot: Bot;
  readonly run: BotRun;
}

/** The same project, the same task without a project, or one called the other in. */
function together(a: Worker, b: Worker): boolean {
  if (a.run.summonedByBotId === b.bot.id || b.run.summonedByBotId === a.bot.id) return true;
  // Older servers leave the project out.
  const project = a.run.projectId ?? null;
  if (project !== null || (b.run.projectId ?? null) !== null) return project === b.run.projectId;
  return a.run.subject !== null && a.run.subject === b.run.subject;
}

/** The knights at work now, in groups that work together, the largest first. */
export function knightTeams(
  bots: ReadonlyArray<Bot>,
  summaries: ReadonlyMap<string, BotSummary>,
): ReadonlyArray<ReadonlyArray<string>> {
  const atWork: Worker[] = [];
  const handedOver: Worker[] = [];
  for (const bot of bots) {
    const summary = summaries.get(bot.id);
    if (summary === undefined) continue;
    const run = activeBotRun(summary);
    if (run !== null) atWork.push({ bot, run });
    else if (summary.runs[0]?.finishedAt) handedOver.push({ bot, run: summary.runs[0] });
  }
  const teams: Worker[][] = [];
  for (const worker of atWork) {
    const joined = teams.filter((team) => team.some((member) => together(member, worker)));
    const team = [...joined.flat(), worker];
    for (const old of joined) teams.splice(teams.indexOf(old), 1);
    teams.push(team);
  }
  for (const worker of handedOver) {
    const finished = Date.parse(worker.run.finishedAt!);
    const next = teams.find((team) =>
      team.some((member) => {
        const wait = Date.parse(member.run.startedAt) - finished;
        return (
          wait >= 0 &&
          wait < HANDOVER_MS &&
          member.run.subject === worker.run.subject &&
          together(member, worker)
        );
      }),
    );
    next?.push(worker);
  }
  const order = new Map(bots.map((bot, index) => [bot.id, index]));
  return teams
    .map((team) => team.map(({ bot }) => bot.id).toSorted((a, b) => order.get(a)! - order.get(b)!))
    .toSorted((a, b) => b.length - a.length);
}
