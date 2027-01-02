/** One agent's run as its knight shows it. The thread subscription is shared with every other view of that run. */
import { scopeThreadRef } from "@kingscode/client-runtime/environment";
import { ThreadId } from "@kingscode/contracts";
import type { Bot } from "@kingscode/protocol";
import { useEffect, useMemo, useRef, useState } from "react";

import { useQuietThreadProjection } from "../../state/entities";
import { useBotDirectory } from "../bots/BotDirectory";
import { activeBotRun, EMPTY_BOT_SUMMARY } from "../bots/botStatus.logic";
import {
  deriveKnightState,
  sameKnightState,
  KNIGHT_RESULT_MS,
  type KnightState,
} from "./knightState.logic";

export interface KnightLive {
  readonly state: KnightState;
}

export function useKnightLive(bot: Bot, runId?: string): KnightLive {
  const { summaries, offline, environmentId, voice, nowMs } = useBotDirectory();
  const all = summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY;
  const summary = runId
    ? {
        ...all,
        runs: all.runs.filter((r) => r.id === runId),
        items: all.items.filter((item) =>
          item.links.some(
            (link) =>
              link.type === "thread" &&
              all.runs.some((run) => run.id === runId && run.threadId === link.threadId),
          ),
        ),
      }
    : all;
  const run = activeBotRun(summary);
  const ref =
    !offline && run?.threadId && run.status === "running" && environmentId
      ? scopeThreadRef(environmentId, ThreadId.make(run.threadId))
      : null;
  const projection = useQuietThreadProjection(ref)?.projection ?? null;

  // The result of a run is shown for a moment, so look again when that moment is over.
  const [, settle] = useState(0);
  const finishedAt = summary.runs[0]?.finishedAt;
  useEffect(() => {
    const left = finishedAt ? Date.parse(finishedAt) + KNIGHT_RESULT_MS - Date.now() : 0;
    if (!(left > 0)) return;
    const timer = window.setTimeout(() => settle((count) => count + 1), left + 50);
    return () => window.clearTimeout(timer);
  }, [finishedAt]);

  const next = deriveKnightState({
    bot,
    summary,
    projection,
    offline,
    speaking: voice?.speaking === bot.id,
    nowMs: Math.max(nowMs, Date.now()),
  });
  // Most updates of a thread change nothing the knight shows.
  const previous = useRef<KnightState | null>(null);
  if (!previous.current || !sameKnightState(previous.current, next)) previous.current = next;
  const state = previous.current;
  return useMemo(() => ({ state }), [state]);
}
