// Share the daemon subscription and speech queue between the sidebar, Bots page and companion.
import { invoke } from "@tauri-apps/api/core";
import { useNavigate } from "@tanstack/react-router";
import {
  scopeThreadRef,
  scopedThreadKey,
  scopeProjectRef,
} from "@kingscode/client-runtime/environment";
import { squashAtomCommandFailure } from "@kingscode/client-runtime/state/runtime";
import { derivePendingThreadRequests } from "@kingscode/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@kingscode/contracts";
import {
  useQuietThreadShell,
  useQuietThreadProjection,
  useThreadStatus,
  useProject,
  useAssistantMessageText,
  readThreadShell,
} from "../../state/entities";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { threadEnvironment } from "../../state/threads";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import { buildThreadRouteParams } from "../../threadRoutes";
import { KINGSBOT } from "./botAvatar.logic";
import { useKingsBotEvents } from "./kingsBotEvents";
import { deriveThreadKingsBotState, threadPetTextItemId } from "./threadPet.logic";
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

import type { EnvironmentId } from "@kingscode/contracts";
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
  decodePetTarget,
  PetSetting,
  type PetTarget,
  isPetRequest,
  petApproval,
  type PetApprovalAnswer,
  type PetRequest,
  type PetSnapshot,
} from "./botPet.logic";
import { useBotVoice } from "./botVoice";
import { PetVoice, showMainWindow } from "./PetVoice";
import { COMPANION_CHANNEL, type CompanionBot } from "./companion";
import { useBotReplies } from "./useBotReplies";
import { useBotSummaries } from "./useBotSummary";
import { runBotNow, type BotsState, useBots } from "./useBots";
import { randomUUID, newMessageId } from "../../lib/utils";
import { PetThreadContext, updatePetThreads, type PetThreadTarget } from "./PetThreadContext";

interface BotDirectoryValue extends BotsState {
  readonly environmentId: EnvironmentId | null;
  readonly summaries: ReadonlyMap<string, BotSummary>;
  readonly nowMs: number;
  readonly voice?: ReturnType<typeof useBotVoice>;
  readonly showCompanion?: (botId: string | null) => void;
  /** The bot shown as the desktop pet, or null when none is. Desktop only. */
  readonly petTarget: PetTarget | null;
  readonly showThreadPet?: (ref: ScopedThreadRef | null, botId?: string | null) => void;
  readonly pet?: string | null;
  readonly showPet?: (botId: string | null) => void;
}

const BotDirectory = createContext<BotDirectoryValue>({
  petTarget: null,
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
  const saved = desktop ? decodePetTarget(savedPet) : null;
  const missing =
    saved?.kind === "bot" && snapshot.loaded && !snapshot.bots.some((b) => b.id === saved.botId);
  const petTarget = missing ? null : saved;
  const pet = petTarget?.kind === "bot" ? petTarget.botId : null;
  function selectPet(next: PetTarget | null) {
    setSavedPet(next);
    if (!next) void invoke("close_bot_pet").catch(() => undefined);
  }
  function showPet(botId: string | null) {
    selectPet(botId === null ? null : { kind: "bot", botId });
  }
  function showThreadPet(ref: ScopedThreadRef | null, botId: string | null = null) {
    selectPet(
      ref
        ? { kind: "thread", environmentId: ref.environmentId, threadId: ref.threadId, botId }
        : null,
    );
  }
  const clearMissing = useEffectEvent(() => selectPet(null));
  useEffect(() => {
    if (missing) clearMissing();
  }, [missing]);
  useNowMinute();
  const nowMs = Date.now();
  return (
    <BotDirectory
      value={{
        ...snapshot,
        environmentId,
        summaries,
        nowMs,
        voice,
        showCompanion,
        pet,
        petTarget,
        ...(desktop ? { showPet, showThreadPet } : {}),
      }}
    >
      {voice.settings.size > 0 && <ReplyListener speak={voice.speak} />}
      {display !== undefined && <CompanionPublisher botId={display} />}
      {petTarget?.kind === "thread" && (
        <ThreadPetPublisher target={petTarget} onHide={() => selectPet(null)} />
      )}
      {pet !== null && <BotPetPublisher botId={pet} target={target} onHide={() => showPet(null)} />}
      <PetThreadContext value={petTarget?.kind === "bot" ? setTarget : null}>
        {children}
      </PetThreadContext>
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
function BotPetPublisher({
  botId,
  target,
  onHide,
}: {
  readonly botId: string;
  readonly target: PetThreadTarget | null;
  readonly onHide: () => void;
}) {
  const bots = useCompanionSnapshot(botId);
  const { summaries, offline, bots: directory, environmentId } = useBotDirectory();
  const gt = useGT();
  const live = useKingsBotEvents(botId);
  const summary = summaries.get(botId);
  const run = summary && activeBotRun(summary);
  const canSend =
    !!summary && !offline && !run && directory.some((bot) => bot.id === botId && !bot.paused);
  const snapshot = useMemo(
    (): PetSnapshot => ({
      type: "snapshot",
      mode: "bot",
      live: live ?? null,
      bot: bots[0] ?? null,
      ...(target ? { thread: target.thread } : {}),
      canSend,
      detail:
        (run ? run.subject : summary?.runs[0]?.error || summary?.runs[0]?.summary)?.slice(0, 320) ??
        null,
    }),
    [bots, summary, target, canSend, run, live],
  );
  const navigate = useNavigate();
  const channel = usePetChannel(
    snapshot,
    onHide,
    () => {
      void navigate({ to: "/bots", search: { bot: botId } });
    },
    async (request) => {
      if (request.threadKey !== null) {
        if (!target || request.threadKey !== target.thread.key)
          throw new Error(gt("Choose a chat again"));
        await target.send(request.threadKey, request.text.trim());
      } else {
        if (!canSend) throw new Error(gt("This bot is unavailable"));
        await runBotNow(botId, request.text.trim());
      }
    },
  );
  return environmentId && <PetVoice channel={channel} environmentId={environmentId} />;
}

function ThreadPetPublisher({
  target,
  onHide,
}: {
  target: Extract<PetTarget, { kind: "thread" }>;
  onHide: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { bots } = useBotDirectory();
  const matched = bots.find((b) => b.id === target.botId);
  const watchedRef = useMemo(
    () => scopeThreadRef(target.environmentId, target.threadId),
    [target.environmentId, target.threadId],
  );
  const key = scopedThreadKey(watchedRef);
  const shell = useQuietThreadShell(watchedRef);
  const projection = useQuietThreadProjection(watchedRef)?.projection ?? null;
  const threadStatus = useThreadStatus(watchedRef);
  const project = useProject(shell ? scopeProjectRef(shell.environmentId, shell.projectId) : null);
  const permitted = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const deleted = threadStatus === "deleted" || !!shell?.deletedAt;
  const canSend = !!shell && !deleted && permitted;
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const respondToApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const approval = useMemo(
    () =>
      canSend && projection ? petApproval(derivePendingThreadRequests(projection).approvals) : null,
    [canSend, projection],
  );
  const [tick, refresh] = useReducer((v: number) => v + 1, 0);
  const textItemId = useMemo(() => threadPetTextItemId({ shell, projection }), [shell, projection]);
  const assistantText = useAssistantMessageText(watchedRef, textItemId ?? undefined);
  const derived = useMemo(
    () =>
      deriveThreadKingsBotState({
        shell,
        projection,
        assistantText,
        nowMs: Date.now(),
      }),
    [shell, projection, assistantText, tick],
  );
  const { settleAtMs, event } = derived;
  useEffect(() => {
    if (settleAtMs === undefined) return;
    const timer = window.setTimeout(refresh, Math.max(0, settleAtMs - Date.now()));
    return () => window.clearTimeout(timer);
  }, [settleAtMs]);
  const unavailable = deleted || (!shell && !projection);
  const live = unavailable ? null : (event ?? null);
  const status = deleted
    ? gt("Thread deleted")
    : unavailable
      ? gt("Thread unavailable")
      : derived.status;
  const mood = unavailable ? "idle" : derived.mood;
  const botName = matched?.name ?? "KingsBot";
  const botAvatar = matched?.avatar ?? bots[0]?.avatar ?? KINGSBOT;
  const threadTitle = shell?.title || projection?.thread.title || gt("Untitled chat");
  const projectName = project?.title ?? null;
  const snapshot = useMemo(
    (): PetSnapshot => ({
      type: "snapshot",
      mode: "thread",
      live,
      canSend,
      bot: {
        id: key,
        name: botName,
        avatar: botAvatar,
        mood,
        status,
        activity: undefined,
      },
      watchedThread: {
        key,
        environmentId: target.environmentId,
        threadId: target.threadId,
        title: threadTitle,
        projectName,
        mood,
        status,
        detail: unavailable ? null : derived.detail,
        canSend,
        approval,
      },
    }),
    [
      key,
      botName,
      botAvatar,
      mood,
      status,
      live,
      canSend,
      target.environmentId,
      target.threadId,
      threadTitle,
      projectName,
      unavailable,
      derived.detail,
      approval,
    ],
  );
  const channel = usePetChannel(
    snapshot,
    onHide,
    () => {
      if (!deleted)
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(watchedRef),
        });
    },
    async (request) => {
      const current = readThreadShell(watchedRef);
      if (
        request.threadKey !== key ||
        deleted ||
        !current ||
        current.deletedAt ||
        !readEnvironmentScope(watchedRef.environmentId, AuthOrchestrationOperateScope)
      )
        throw new Error(gt("Destination unavailable"));
      const result = await startTurn({
        environmentId: watchedRef.environmentId,
        input: {
          threadId: watchedRef.threadId,
          message: {
            messageId: newMessageId(),
            role: "user",
            text: request.text.trim(),
            attachments: [],
          },
          runtimeMode: current.runtimeMode,
          interactionMode: DEFAULT_INTERACTION_MODE,
          dispatchMode: "queue",
        },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    },
    async ({ approvalId, decision }) => {
      // Answer only the request the pet is showing, and only while it is still waiting.
      if (
        !approval?.details ||
        approval.requestId !== approvalId ||
        !readEnvironmentScope(watchedRef.environmentId, AuthOrchestrationOperateScope)
      )
        throw new Error(gt("This request is no longer waiting"));
      const result = await respondToApproval({
        environmentId: watchedRef.environmentId,
        input: { threadId: watchedRef.threadId, requestId: approvalId, decision },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    },
  );
  return (
    <PetVoice
      channel={channel}
      environmentId={target.environmentId}
      projectId={shell?.projectId}
      projectName={projectName}
    />
  );
}

// Keep one listener through streaming updates. Only the main window executes commands.
function usePetChannel(
  data: PetSnapshot,
  onHide: () => void,
  onOpen: () => void,
  onSend: (request: Extract<PetRequest, { type: "send" }>) => Promise<void>,
  onApproval?: (answer: PetApprovalAnswer) => Promise<void>,
) {
  const gt = useGT();
  const busy = useRef(false);
  const [publisherId] = useState(() => randomUUID());
  const snapshot = useMemo(() => ({ ...data, publisherId }), [data, publisherId]);
  const [key] = useState(() => {
    const name = "kingscode.petChannel";
    const value = sessionStorage.getItem(name) ?? randomUUID();
    sessionStorage.setItem(name, value);
    return value;
  });
  useEffect(() => {
    void invoke("open_bot_pet", { channel: key }).catch(() => undefined);
  }, [key]);
  const open = useEffectEvent(() => {
    onOpen();
    showMainWindow();
  });
  const hide = useEffectEvent(onHide);
  type Submission = Extract<PetRequest, { type: "send" | "approval" }>;
  const submit = useEffectEvent(async (request: Submission) => {
    if (busy.current || request.id !== snapshot.bot?.id) return gt("Destination unavailable");
    busy.current = true;
    let error: string | null = null;
    try {
      if (request.type === "send") await onSend(request);
      else if (onApproval) await onApproval(request);
      else error = gt("Destination unavailable");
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
      if (request.type === "send" || request.type === "approval") {
        void submit(request).then((error) =>
          port.current?.postMessage({ type: "result", requestId: request.requestId, error }),
        );
      } else if (request.type === "ready") channel.postMessage(current());
      else if (request.type === "hide") hide();
      else if (request.type === "open") open();
    };
    return () => {
      port.current = null;
      channel.close();
    };
  }, [key]);
  useEffect(() => {
    port.current?.postMessage(snapshot);
  }, [snapshot]);
  return key;
}

/** The shared bot snapshot, empty outside the workspace. */
export function useBotDirectory(): BotDirectoryValue {
  return use(BotDirectory);
}
