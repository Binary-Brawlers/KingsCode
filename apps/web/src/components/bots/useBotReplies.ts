/** Announces new completed bot chat answers and bot run summaries. */
import type { Bot, BotRun, Thread } from "@kingscode/protocol";
import { useEffect, useEffectEvent, useRef } from "react";

import { getKingsCodeDaemonClient } from "../../client/webDaemonClient";
import type { BotSummary } from "./botStatus.logic";

/** Calls back once for each new nonempty bot reply seen while this hook is mounted. */
export function useBotReplies(
  bots: readonly Bot[],
  summaries: ReadonlyMap<string, BotSummary>,
  onReply: (botId: string, text: string) => void,
): void {
  const announce = useEffectEvent(onReply);
  const botIdsRef = useRef(new Set<string>());
  const runsRef = useRef(new Map<string, readonly BotRun[]>());
  const seenRunsRef = useRef(new Map<string, Set<string>>());
  const chatCompletionsRef = useRef(new Map<string, number>());

  useEffect(() => {
    botIdsRef.current = new Set(bots.map((bot) => bot.id));
    const currentRuns = new Map<string, readonly BotRun[]>();
    for (const bot of bots) {
      const summary = summaries.get(bot.id);
      if (!summary) continue;
      currentRuns.set(bot.id, summary.runs);
      const seen = seenRunsRef.current.get(bot.id);
      if (!seen) {
        seenRunsRef.current.set(
          bot.id,
          new Set(
            summary.runs
              .filter((run) => run.status !== "queued" && run.status !== "running")
              .map((run) => run.id),
          ),
        );
        continue;
      }
      for (const run of [...summary.runs].reverse()) {
        if (seen.has(run.id)) continue;
        const text = run.summary?.trim();
        if (run.status === "queued" || run.status === "running") continue;
        if (run.status !== "done") {
          seen.add(run.id);
          continue;
        }
        if (!text) continue;
        seen.add(run.id);
        const chatFinishedAtMs = run.threadId && chatCompletionsRef.current.get(run.threadId);
        if (chatFinishedAtMs && chatFinishedAtMs >= Date.parse(run.startedAt)) continue;
        announce(bot.id, text);
      }
    }
    runsRef.current = currentRuns;
    for (const botId of seenRunsRef.current.keys()) {
      if (!botIdsRef.current.has(botId)) seenRunsRef.current.delete(botId);
    }
  }, [bots, summaries]);

  // Metadata arrives on the global feed. Only individual chat feeds contain messages.
  const enabledIds = JSON.stringify(bots.map((bot) => bot.id).sort());
  useEffect(() => {
    const client = getKingsCodeDaemonClient();
    const chats = new Map<string, () => void>();
    function remove(id: string) {
      chats.get(id)?.();
      chats.delete(id);
    }
    function watch(thread: Thread) {
      const botId = thread.botId;
      const id = thread.id;
      if (!botId || !botIdsRef.current.has(botId) || thread.archived) {
        remove(id);
        return;
      }
      if (chats.has(id)) return;
      let answer: { turn: string; text: string } | undefined;
      const unsubscribe = client.subscribeThread(
        id,
        {
          onInitialSnapshot: () => {
            answer = undefined;
          },
          onDeltas: () => {},
          onEvent: (_seq, event) => {
            if (event.kind === "message_completed") {
              answer = { turn: event.turn_id, text: event.text.trim() };
              return;
            }
            if (event.kind === "turn_failed" || event.kind === "turn_interrupted") {
              answer = undefined;
              return;
            }
            if (event.kind !== "turn_completed" || answer?.turn !== event.turn_id) return;
            const { text } = answer;
            answer = undefined;
            if (!text || text.endsWith("[[kingscode:quiet]]")) return;
            const finished = event.finished_at_ms;
            chatCompletionsRef.current.set(id, finished);
            const alreadyReported = runsRef.current
              .get(botId)
              ?.some(
                (run) =>
                  run.threadId === id &&
                  run.status === "done" &&
                  run.summary &&
                  Date.parse(run.startedAt) <= finished &&
                  run.finishedAt !== null &&
                  finished <= Date.parse(run.finishedAt),
              );
            if (!alreadyReported) announce(botId, text);
          },
        },
        { tailTurns: 1, liveOnlyIfInitialized: true },
      );
      chats.set(id, unsubscribe);
    }
    const unsubscribe = client.subscribeGlobalThreads({
      onInitialSnapshot: ({ threads }) => {
        const ids = new Set(threads.map((thread) => thread.id));
        for (const id of chats.keys()) if (!ids.has(id)) remove(id);
        threads.forEach(watch);
      },
      onEvent: (_seq, event) => {
        if (event.kind === "thread_updated") watch(event.thread);
        if (event.kind === "thread_deleted") remove(event.thread_id);
      },
    });
    return () => {
      unsubscribe();
      for (const stop of chats.values()) stop();
    };
  }, [enabledIds]);
}
