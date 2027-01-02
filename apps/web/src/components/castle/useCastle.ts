/** The castle as it is right now, and the new handovers in it. */
import { useEffect, useMemo, useRef, useState } from "react";

import { useBotDirectory } from "../bots/BotDirectory";
import { type Castle, castleOf, type Handover, newHandovers } from "./castle.logic";

const NONE: ReadonlyArray<Handover> = [];
/** Kept while no castle is open, so coming back does not act out the same handover again. */
const ACTED_OUT = new Set<string>();

export function useCastle(only: ReadonlySet<string> | null = null): {
  /** `null` until the knights are known. */
  readonly castle: Castle | null;
  readonly handovers: ReadonlyArray<Handover>;
} {
  const { bots, summaries, botAssignments, botMessages, loaded, nowMs } = useBotDirectory();
  // Somebody who just finished leaves after a moment, without any news from the server.
  const [lateMs, setLateMs] = useState(0);
  const now = Math.max(nowMs, lateMs);
  const fresh = useMemo(
    () => castleOf({ bots, summaries, assignments: botAssignments, nowMs: now, only }),
    [bots, summaries, botAssignments, now, only],
  );
  // Most news changes nothing the castle shows.
  const previous = useRef(fresh);
  if (JSON.stringify(previous.current) !== JSON.stringify(fresh)) previous.current = fresh;
  const castle = previous.current;

  const { changesAt } = castle;
  useEffect(() => {
    if (changesAt === null) return;
    const timer = window.setTimeout(
      () => setLateMs(Date.now()),
      Math.max(0, changesAt - Date.now()) + 50,
    );
    return () => window.clearTimeout(timer);
  }, [changesAt]);

  const [handovers, setHandovers] = useState(NONE);
  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- a message is an event: it is acted out once, when it arrives
  useEffect(() => {
    const next = newHandovers({
      messages: botMessages,
      assignments: botAssignments,
      seen: ACTED_OUT,
      nowMs: Date.now(),
    });
    if (next.length > 0) setHandovers(next);
  }, [botMessages, botAssignments]);

  return { castle: loaded ? castle : null, handovers };
}
