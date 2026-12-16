// Share the daemon subscription and speech queue between the sidebar, Bots page and companion.
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import {
  createContext,
  type ReactNode,
  use,
  useEffect,
  useEffectEvent,
  useMemo,
  useState,
} from "react";
import { useGT, useMessages } from "gt-react";

import type { EnvironmentId } from "@t3tools/contracts";
import { isTauriRuntime } from "../../bridge/tauriNative";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useNowMinute } from "../../hooks/useNowMinute";
import {
  activeBotRun,
  botMood,
  botStatusLine,
  EMPTY_BOT_SUMMARY,
  type BotSummary,
} from "./botStatus.logic";
import {
  isOfferedAnswer,
  isPetRequest,
  PET_CHANNEL,
  type PetSnapshot,
  petQuestion,
} from "./botPet.logic";
import { useBotVoice } from "./botVoice";
import { COMPANION_CHANNEL, type CompanionBot } from "./companion";
import { useBotReplies } from "./useBotReplies";
import { useBotSummaries } from "./useBotSummary";
import { answerBotItem, type BotsState, useBots } from "./useBots";

interface BotDirectoryValue extends BotsState {
  readonly environmentId: EnvironmentId | null;
  readonly summaries: ReadonlyMap<string, BotSummary>;
  readonly nowMs: number;
  readonly voice?: ReturnType<typeof useBotVoice>;
  readonly showCompanion?: (botId: string | null) => void;
  /** The bot shown as the desktop pet, or null when none is. Desktop only. */
  readonly pet?: string | null;
  readonly showPet?: (botId: string | null) => void;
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
  // Remembered on this device, so the pet comes back when KingsCode starts again.
  const [savedPet, setSavedPet] = useLocalStorage("kingscode:bots:pet", null, PetSetting);
  const desktop = isTauriRuntime() && typeof BroadcastChannel !== "undefined";
  // A deleted bot takes its pet with it. Until bots load, keep the saved choice.
  const pet =
    desktop &&
    savedPet !== null &&
    (!snapshot.loaded || snapshot.bots.some((b) => b.id === savedPet))
      ? savedPet
      : null;
  function showPet(botId: string | null) {
    setSavedPet(botId);
    if (botId === null) void invoke("close_bot_pet").catch(() => undefined);
  }
  useNowMinute();
  const nowMs = Date.now();
  return (
    <BotDirectory
      value={{ ...snapshot, environmentId, summaries, nowMs, voice, showCompanion, pet, showPet }}
    >
      {voice.settings.size > 0 && <ReplyListener speak={voice.speak} />}
      {display !== undefined && <CompanionPublisher botId={display} />}
      {pet !== null && <PetPublisher botId={pet} onHide={() => showPet(null)} />}
      {children}
    </BotDirectory>
  );
}

const PetSetting = Schema.NullOr(Schema.String);

function ReplyListener({ speak }: { readonly speak: (id: string, text: string) => void }) {
  const { bots, summaries, voice } = useBotDirectory();
  const settings = voice?.settings;
  const enabled = useMemo(() => bots.filter((bot) => settings?.has(bot.id)), [bots, settings]);
  useBotReplies(enabled, summaries, speak);
  return null;
}

/** Presentation data for the companion display and the desktop pet. */
function useCompanionSnapshot(botId: string | null): readonly CompanionBot[] {
  const { bots, summaries, nowMs, voice, offline } = useBotDirectory();
  const speaking = voice?.speaking;
  const messages = useMessages();
  const gt = useGT();
  return useMemo(
    () =>
      bots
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
        }),
    [botId, bots, summaries, nowMs, offline, speaking, messages, gt],
  );
}

function CompanionPublisher({ botId }: { readonly botId: string | null }) {
  const snapshot = useCompanionSnapshot(botId);
  useEffect(() => {
    const channel = new BroadcastChannel(COMPANION_CHANNEL);
    // Either window may finish loading first. Re-send on companion refresh.
    channel.onmessage = (event) => {
      if (event.data === "ready") channel.postMessage(snapshot);
    };
    channel.postMessage(snapshot);
    return () => channel.close();
  }, [snapshot]);
  return null;
}

/** Opens the desktop pet, feeds it `botId`'s state and acts on its clicks. */
function PetPublisher({ botId, onHide }: { readonly botId: string; readonly onHide: () => void }) {
  const bots = useCompanionSnapshot(botId);
  const { summaries } = useBotDirectory();
  const items = (summaries.get(botId) ?? EMPTY_BOT_SUMMARY).items;
  const snapshot = useMemo(
    (): PetSnapshot => ({ type: "snapshot", bot: bots[0] ?? null, question: petQuestion(items) }),
    [bots, items],
  );
  const navigate = useNavigate();
  useEffect(() => {
    // Opening an open pet only shows it, so this also restores one after a reload.
    void invoke("open_bot_pet").catch(() => undefined);
  }, []);
  // Clicking the pet brings KingsCode forward on the bot's page.
  const openBot = useEffectEvent(() => {
    void navigate({ to: "/bots", search: { bot: botId } });
    const main = getCurrentWindow();
    void main
      .unminimize()
      .then(() => main.show())
      .then(() => main.setFocus())
      .catch(() => undefined);
  });
  const hide = useEffectEvent(onHide);
  // Answers the question shown in the pet's bubble, which wakes the bot. If that fails, the Bots
  // page shows the question with room to retry or write another answer.
  const answer = useEffectEvent((itemId: string, text: string) => {
    if (!isOfferedAnswer(snapshot.question, { itemId, answer: text })) return;
    void answerBotItem(itemId, text).catch(() => openBot());
  });
  useEffect(() => {
    const channel = new BroadcastChannel(PET_CHANNEL);
    channel.onmessage = (event: MessageEvent<unknown>) => {
      const request = event.data;
      if (!isPetRequest(request)) return;
      if (request.type === "ready") channel.postMessage(snapshot);
      else if (request.type === "hide") hide();
      else if (request.type === "answer") answer(request.itemId, request.answer);
      else openBot();
    };
    channel.postMessage(snapshot);
    return () => channel.close();
  }, [snapshot]);
  return null;
}

/** The shared bot snapshot, empty outside the workspace. */
export function useBotDirectory(): BotDirectoryValue {
  return use(BotDirectory);
}
