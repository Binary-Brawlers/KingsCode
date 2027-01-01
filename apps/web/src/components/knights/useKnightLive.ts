/** One agent's run as its knight shows it. The thread subscription is shared with every other view of that run. */
import { scopeThreadRef } from "@kingscode/client-runtime/environment";
import { ThreadId } from "@kingscode/contracts";
import type { Bot } from "@kingscode/protocol";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";

import { useAssistantMessageText, useQuietThreadProjection } from "../../state/entities";
import * as Schema from "effect/Schema";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { hashString } from "../bots/botAvatar.logic";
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
  /** How much of the reply it is writing has arrived. */
  readonly writtenLength: number;
}

export function useTemperament(id: string) {
  return useLocalStorage("kingscode:knight:acting:" + id, 0, Schema.Number);
}
export function useKnightLive(bot: Bot, runId?: string): KnightLive {
  const { summaries, offline, environmentId, voice, nowMs } = useBotDirectory();
  const [temperament] = useTemperament(bot.id);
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
  const candidate: KnightState = {
    ...next,
    temperament,
    identity: 1 + (hashString(bot.id) % 5000000),
  };
  const previous = useRef<KnightState | null>(null);
  if (!previous.current || !sameKnightState(previous.current, candidate))
    previous.current = candidate;
  const state = previous.current;
  const rawWrittenLength = useAssistantMessageText(ref, state.messageId ?? undefined)?.length ?? 0;
  const [sample, setSample] = useState({ id: state.messageId, length: 0 });
  const reset = sample.id !== state.messageId || rawWrittenLength === 0;
  if (reset && (sample.length !== 0 || sample.id !== state.messageId)) {
    setSample({ id: state.messageId, length: 0 });
  }
  const writtenLength = reset ? 0 : sample.length;
  const pending = rawWrittenLength !== writtenLength;
  const publish = useEffectEvent(() =>
    setSample({ id: state.messageId, length: rawWrittenLength }),
  );
  // Keep the trailing deadline fixed as more tokens arrive.
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => publish(), 180);
    return () => window.clearTimeout(timer);
  }, [pending, state.messageId, writtenLength]);
  return useMemo(() => ({ state, writtenLength }), [state, writtenLength]);
}
