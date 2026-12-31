/** Puts the work knights were asked for into the thread it was asked in. */
import type { BotThreadWork } from "@kingscode/protocol";

import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

/** One request and what each knight did about it. */
export interface KnightWorkGroup {
  readonly id: string;
  readonly createdAt: string;
  /** The user's words; null when a knight asked. */
  readonly asked: string | null;
  readonly work: ReadonlyArray<BotThreadWork>;
}

/** A message counts as the one that asked for the work when it was sent this close to its start. */
const SAME_REQUEST_MS = 60_000;

/**
 * Knights asked with the same words answer one request together. The same knight asked again starts
 * another one, and work a knight passed on belongs to the request it came from.
 */
export function groupKnightWork(
  work: ReadonlyArray<BotThreadWork>,
): ReadonlyArray<KnightWorkGroup> {
  const groups: Array<{ asked: string | null; work: BotThreadWork[] }> = [];
  for (const entry of work) {
    const current = groups.at(-1);
    const passedOn = entry.asked === null && entry.run.summonedByBotId !== null;
    const joins =
      current !== undefined &&
      (passedOn ||
        (entry.asked === current.asked &&
          !current.work.some(({ run }) => run.botId === entry.run.botId)));
    if (joins) current.work.push(entry);
    else groups.push({ asked: entry.asked, work: [entry] });
  }
  return groups.flatMap(({ asked, work: members }) => {
    const first = members[0];
    return first
      ? [{ id: `knights:${first.run.id}`, createdAt: first.run.startedAt, asked, work: members }]
      : [];
  });
}

/** A row that has no time yet is happening now, so it stays last. */
const timeOf = ({ createdAt }: MessagesTimelineRow) =>
  createdAt === null ? Number.POSITIVE_INFINITY : Date.parse(createdAt);

/**
 * The timeline as a conversation with the knights in it: your message where you sent it, each
 * report where it arrived, and whoever still works at the end.
 */
export function placeKnightWork(
  rows: ReadonlyArray<MessagesTimelineRow>,
  groups: ReadonlyArray<KnightWorkGroup>,
): MessagesTimelineRow[] {
  const placed = [...rows];
  const put = (at: number, row: Extract<MessagesTimelineRow, { kind: "knight-work" }>) => {
    const before = placed.findLastIndex((other) => timeOf(other) <= at);
    placed.splice(before + 1, 0, row);
  };
  for (const { id, createdAt, asked, work } of groups) {
    const at = Date.parse(createdAt);
    const isShown = rows.some(
      (row) =>
        row.kind === "message" &&
        row.message.role === "user" &&
        row.message.text.trim() === asked?.trim() &&
        Math.abs(timeOf(row) - at) < SAME_REQUEST_MS,
    );
    if (asked !== null && !isShown) put(at, { kind: "knight-work", id, createdAt, asked });
    for (const entry of work) {
      const { finishedAt } = entry.run;
      if (finishedAt === null) continue;
      put(Date.parse(finishedAt), {
        kind: "knight-work",
        id: `knight:${entry.run.id}`,
        createdAt: finishedAt,
        entry,
      });
    }
  }
  for (const entry of groups.flatMap(({ work }) => work)) {
    if (entry.run.finishedAt !== null) continue;
    placed.push({
      kind: "knight-work",
      id: `knight:${entry.run.id}`,
      createdAt: entry.run.startedAt,
      entry,
    });
  }
  return placed;
}
