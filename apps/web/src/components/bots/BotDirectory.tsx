// Share the daemon subscription and speech queue between the sidebar, Bots page and companion.
import { createContext, type ReactNode, use, useEffect, useMemo, useState } from "react";
import { useGT, useMessages } from "gt-react";

import type { EnvironmentId } from "@t3tools/contracts";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useNowMinute } from "../../hooks/useNowMinute";
import {
  activeBotRun,
  botMood,
  botStatusLine,
  EMPTY_BOT_SUMMARY,
  type BotSummary,
} from "./botStatus.logic";
import { useBotVoice } from "./botVoice";
import { COMPANION_CHANNEL, type CompanionBot } from "./companion";
import { useBotReplies } from "./useBotReplies";
import { useBotSummaries } from "./useBotSummary";
import { type BotsState, useBots } from "./useBots";

interface BotDirectoryValue extends BotsState {
  readonly environmentId: EnvironmentId | null;
  readonly summaries: ReadonlyMap<string, BotSummary>;
  readonly nowMs: number;
  readonly voice?: ReturnType<typeof useBotVoice>;
  readonly showCompanion?: (botId: string | null) => void;
}

const BotDirectory = createContext<BotDirectoryValue>({
  bots: [],
  offline: false,
  environmentId: null,
  summaries: new Map(),
  nowMs: 0,
  loaded: false,
  error: null,
});

/** Keep live updates and speech running when navigating away from Bots. */
export function BotDirectoryProvider({ children }: { readonly children: ReactNode }) {
  const snapshot = useBots();
  const environmentId = usePrimaryEnvironmentId();
  const summaries = useBotSummaries(snapshot.bots);
  const voice = useBotVoice();
  // Undefined until opened. Null selects the whole team.
  const [display, showCompanion] = useState<string | null>();
  useNowMinute();
  const nowMs = Date.now();
  return (
    <BotDirectory value={{ ...snapshot, environmentId, summaries, nowMs, voice, showCompanion }}>
      {voice.settings.size > 0 && <ReplyListener speak={voice.speak} />}
      {display !== undefined && <CompanionPublisher botId={display} />}
      {children}
    </BotDirectory>
  );
}

function ReplyListener({ speak }: { readonly speak: (id: string, text: string) => void }) {
  const { bots, summaries, voice } = useBotDirectory();
  const settings = voice?.settings;
  const enabled = useMemo(() => bots.filter((bot) => settings?.has(bot.id)), [bots, settings]);
  useBotReplies(enabled, summaries, speak);
  return null;
}

function CompanionPublisher({ botId }: { readonly botId: string | null }) {
  const { bots, summaries, nowMs, voice, offline } = useBotDirectory();
  const speaking = voice?.speaking;
  const messages = useMessages();
  const gt = useGT();
  useEffect(() => {
    const channel = new BroadcastChannel(COMPANION_CHANNEL);
    const snapshot = bots
      .filter((bot) => botId === null || bot.id === botId)
      .map((bot): CompanionBot => {
        const summary = summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY;
        const mood = botMood(bot, summary, nowMs);
        const queued = mood === "working" && activeBotRun(summary)?.status === "queued";
        return {
          id: bot.id,
          name: bot.name,
          avatar: bot.avatar,
          mood,
          activity: offline
            ? "Offline"
            : speaking === bot.id
              ? "Speaking"
              : queued
                ? "Thinking"
                : undefined,
          status: offline
            ? gt("Offline")
            : speaking === bot.id
              ? gt("Speaking")
              : botStatusLine(bot, summary, nowMs, messages),
        };
      });
    // Either window may finish loading first. Re-send on companion refresh.
    channel.onmessage = (event) => {
      if (event.data === "ready") channel.postMessage(snapshot);
    };
    channel.postMessage(snapshot);
    return () => channel.close();
  }, [botId, bots, summaries, nowMs, offline, speaking, messages, gt]);
  return null;
}

/** The shared bot snapshot, empty outside the workspace. */
export function useBotDirectory(): BotDirectoryValue {
  return use(BotDirectory);
}
