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
  useReducer,
  useRef,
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
  type PetRequest,
  type PetSnapshot,
  petQuestion,
} from "./botPet.logic";
import { useBotVoice } from "./botVoice";
import { COMPANION_CHANNEL, type CompanionBot } from "./companion";
import { useBotReplies } from "./useBotReplies";
import { useBotSummaries } from "./useBotSummary";
import { answerBotItem, runBotNow, type BotsState, useBots } from "./useBots";
import { randomUUID } from "../../lib/utils";
import { PetThreadContext, updatePetThreads, type PetThreadTarget } from "./PetThreadContext";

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
  const [targets, setTarget] = useReducer(updatePetThreads, []);
  const target = targets.at(-1) ?? null;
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
      {pet !== null && <PetPublisher botId={pet} target={target} onHide={() => showPet(null)} />}
      <PetThreadContext value={pet ? setTarget : null}>{children}</PetThreadContext>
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
function PetPublisher({
  botId,
  target,
  onHide,
}: {
  readonly botId: string;
  readonly target: PetThreadTarget | null;
  readonly onHide: () => void;
}) {
  const bots = useCompanionSnapshot(botId);
  const { summaries, offline, bots: directory } = useBotDirectory();
  const gt = useGT();
  const busy = useRef(false);
  const [publisherId] = useState(() => randomUUID());
  const [key] = useState(() => {
    const name = "kingscode.petChannel";
    const value = sessionStorage.getItem(name) ?? randomUUID();
    sessionStorage.setItem(name, value);
    return value;
  });
  const summary = summaries.get(botId);
  const run = summary && activeBotRun(summary);
  const canSend =
    !!summary && !offline && !run && directory.some((bot) => bot.id === botId && !bot.paused);
  const snapshot = useMemo(
    (): PetSnapshot => ({
      type: "snapshot",
      publisherId,
      bot: bots[0] ?? null,
      question: petQuestion(summary?.items ?? []),
      ...(target ? { thread: target.thread } : {}),
      canSend,
      detail:
        (run ? run.subject : summary?.runs[0]?.error || summary?.runs[0]?.summary)?.slice(0, 320) ??
        null,
    }),
    [bots, summary, target, canSend, run, publisherId],
  );
  const navigate = useNavigate();
  useEffect(() => {
    // Opening an open pet only shows it, so this also restores one after a reload.
    void invoke("open_bot_pet", { channel: key }).catch(() => undefined);
  }, [key]);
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
  const submit = useEffectEvent(async (request: Extract<PetRequest, { type: "send" }>) => {
    if (busy.current || request.id !== botId) return gt("Destination unavailable");
    if (request.threadKey !== null && request.threadKey !== target?.thread.key) {
      return gt("Choose a chat again");
    }
    if (request.threadKey === null && !canSend) return gt("This bot is unavailable");

    busy.current = true;
    let error: string | null = null;
    try {
      if (request.threadKey !== null && target) {
        await target.send(request.threadKey, request.text.trim());
      } else {
        await runBotNow(botId, request.text.trim());
      }
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    busy.current = false;
    return error;
  });
  const current = useEffectEvent(() => snapshot);
  const port = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    const channel = new BroadcastChannel(key);
    port.current = channel;
    channel.onmessage = (event: MessageEvent<unknown>) => {
      const request = event.data;
      if (!isPetRequest(request)) return;
      if (request.type === "send") {
        void submit(request).then((error) =>
          port.current?.postMessage({ type: "result", requestId: request.requestId, error }),
        );
      } else if (request.type === "ready") channel.postMessage(current());
      else if (request.type === "hide") hide();
      else if (request.type === "answer") answer(request.itemId, request.answer);
      else openBot();
    };
    return () => {
      port.current = null;
      channel.close();
    };
  }, [key]);
  useEffect(() => {
    port.current?.postMessage(snapshot);
  }, [snapshot]);
  return null;
}

/** The shared bot snapshot, empty outside the workspace. */
export function useBotDirectory(): BotDirectoryValue {
  return use(BotDirectory);
}
