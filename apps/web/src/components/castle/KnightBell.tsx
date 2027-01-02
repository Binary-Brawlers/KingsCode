/** Rings once for everything a knight needs from you, on whichever page you are. */
import { useEffect, useMemo, useRef } from "react";

import { getClientSettings } from "../../hooks/useSettings";
import {
  hasNotificationSound,
  knightThreads,
  playNotificationSound,
} from "../../threadNotifications";
import { useBotDirectory } from "../bots/BotDirectory";
import { castleOf } from "./castle.logic";

const soundIsOn = () => hasNotificationSound(getClientSettings().notificationMode);

export function KnightBell() {
  const { bots, summaries, botAssignments, loaded, nowMs } = useBotDirectory();
  const needs = useMemo(
    () =>
      castleOf({ bots, summaries, assignments: botAssignments, nowMs })
        .knights.flatMap(({ needKey }) => needKey ?? [])
        .join("\n"),
    [bots, summaries, botAssignments, nowMs],
  );
  // What was open already when KingsCode started is not news.
  const rung = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!loaded || summaries.size === 0) return;
    const now = needs === "" ? [] : needs.split("\n");
    const before = rung.current;
    rung.current = new Set([...(before ?? []), ...now]);
    if (before === null || now.every((need) => before.has(need))) return;
    if (soundIsOn()) void playNotificationSound("knight", soundIsOn);
  }, [loaded, summaries, needs]);

  // The ordinary alert stays silent for these, or the same question would be heard twice.
  useEffect(() => {
    knightThreads.clear();
    for (const { runs } of summaries.values()) {
      for (const { threadId } of runs) if (threadId !== null) knightThreads.add(threadId);
    }
  }, [summaries]);
  return null;
}
