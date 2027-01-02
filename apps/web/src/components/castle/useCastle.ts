/** The castle as it is right now, and the new handovers in it. */
import type { ThreadGetResult } from "@kingscode/protocol";
import { useEffect, useMemo, useRef, useState } from "react";

import { getKingsCodeDaemonClient } from "../../client/webDaemonClient";
import { activeBotRun } from "../bots/botStatus.logic";
import { useBotDirectory } from "../bots/BotDirectory";
import {
  type Castle,
  castleOf,
  type Handover,
  knightRequest,
  type KnightRequest,
  newHandovers,
} from "./castle.logic";

const NONE: ReadonlyArray<Handover> = [];
/** Kept while no castle is open, so coming back does not act out the same handover again. */
const ACTED_OUT = new Set<string>();
const WINDOW_ACTED_OUT = new Set<string>();

export function useCastle(
  only: ReadonlySet<string> | null = null,
  surface: "hall" | "window" = "hall",
): {
  /** `null` until the knights are known. */
  readonly castle: Castle | null;
  readonly handovers: ReadonlyArray<Handover>;
} {
  const { bots, summaries, botAssignments, botMessages, loaded, nowMs, companion } =
    useBotDirectory();
  // Knight permission cards are user inputs. Resolve their titles in the main window
  // so the companion never has to read a thread. Keep the same needKey while loading.
  const waiting = JSON.stringify(
    [...summaries.values()].flatMap((summary) => {
      const run = summary.awaitingAnswer ? activeBotRun(summary) : null;
      return run?.threadId ? [run.threadId] : [];
    }),
  );
  const [requests, setRequests] = useState(new Map<string, KnightRequest>());
  useEffect(() => {
    let current = true;
    const ids: string[] = JSON.parse(waiting);
    void Promise.all(
      ids.map(async (threadId) => {
        try {
          const thread = await getKingsCodeDaemonClient().request<ThreadGetResult>("thread.get", {
            threadId,
          });
          const request = knightRequest(thread.pendingUserInputs ?? []);
          return request ? [[threadId, request] as const] : [];
        } catch {
          return [];
        }
      }),
    ).then((results) => {
      if (current) setRequests(new Map(results.flat()));
    });
    return () => {
      current = false;
    };
  }, [waiting]);
  // Somebody who just finished leaves after a moment, without any news from the server.
  const [lateMs, setLateMs] = useState(0);
  const now = Math.max(nowMs, lateMs);
  const fresh = useMemo(
    () =>
      castleOf({
        bots,
        summaries,
        assignments: botAssignments,
        messages: botMessages,
        requests,
        nowMs: now,
        only,
      }),
    [bots, summaries, botAssignments, botMessages, requests, now, only],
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
    if (!loaded || (surface === "hall" && companion === null)) return;
    const next = newHandovers({
      messages: botMessages,
      assignments: botAssignments,
      seen: surface === "hall" ? ACTED_OUT : WINDOW_ACTED_OUT,
      nowMs: Date.now(),
    });
    if (next.length > 0) setHandovers(next);
  }, [botMessages, botAssignments, loaded, surface, companion]);

  return { castle: loaded ? castle : null, handovers };
}
