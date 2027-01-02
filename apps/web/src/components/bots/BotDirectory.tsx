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
import { deriveThreadKingsBotState, threadPetTextItemId } from "./threadPet.logic";
import {
  createContext,
  type ReactNode,
  use,
  useEffect,
  useEffectEvent,
  useCallback,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { useGT, useMessages } from "gt-react";
import { useShallow } from "zustand/react/shallow";

import type { EnvironmentId, ProjectId } from "@kingscode/contracts";
import { isTauriRuntime } from "../../bridge/tauriNative";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useStableCallback } from "../../hooks/useStableCallback";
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
} from "./botPet.logic";
import { useBotVoice } from "./botVoice";
import { PetVoice, showMainWindow } from "./PetVoice";
import type { CompanionBot } from "./companion";
import { CompanionPublisher } from "./CompanionPublisher";
import { useBotReplies } from "./useBotReplies";
import { useBotSummaries } from "./useBotSummary";
import type { BotAssignment, BotMessage } from "@kingscode/protocol";
import * as Schema from "effect/Schema";
import {
  answerBotItem,
  runBotNow,
  type BotsState,
  useBotAssignments,
  useBotMessages,
  useBots,
} from "./useBots";
import {
  activePeerLinks,
  clampStagePosition,
  splitStageAgents,
  type StageAgent,
  type StageKnightView,
  type StagePeerActivity,
  type StagePosition,
  type StageSnapshot,
  isStageRequest,
} from "./botStage.logic";
import { resolveBotAvatar } from "./botAvatar.logic";
import type { Bot } from "@kingscode/protocol";
import { knightLook, knightRoom, partColor } from "../knights/knightLook.logic";
import { KnightBell } from "../castle/KnightBell";
import { chatKnightState } from "../knights/knightState.logic";
import { type KnightLive, useKnightLive } from "../knights/useKnightLive";
import { randomUUID, newMessageId } from "../../lib/utils";
import { PetThreadContext, updatePetThreads, type PetThreadTarget } from "./PetThreadContext";

const EMPTY_PINS: readonly string[] = [];
const PinnedIdsSchema = Schema.Array(Schema.String);
const PositionsSchema = Schema.Record(
  Schema.String,
  Schema.Struct({ x: Schema.Number, y: Schema.Number }),
);

interface BotDirectoryValue extends BotsState {
  readonly environmentId: EnvironmentId | null;
  readonly summaries: ReadonlyMap<string, BotSummary>;
  readonly botAssignments: ReadonlyArray<BotAssignment>;
  readonly botMessages: ReadonlyArray<BotMessage>;
  readonly nowMs: number;
  readonly voice?: ReturnType<typeof useBotVoice>;
  /** What the knights' window shows: one agent, everybody (`null`), or nothing when it is closed. */
  readonly companion?: string | null | undefined;
  readonly showCompanion?: (botId: string | null | undefined) => void;
  /** The bot shown as the desktop pet, or null when none is. Desktop only. */
  readonly petTarget: PetTarget | null;
  readonly showThreadPet?: (ref: ScopedThreadRef | null, botId?: string | null) => void;
  readonly pet?: string | null;
  readonly showPet?: (botId: string | null) => void;
  readonly autoFloat: boolean;
  readonly setAutoFloat?: (enabled: boolean) => void;
  readonly pinnedBotIds: ReadonlyArray<string>;
  readonly togglePinAgent?: (botId: string) => void;
  readonly zenMode: boolean;
  readonly setZenMode?: (enabled: boolean) => void;
}

type BotCatalogValue = Pick<BotDirectoryValue, keyof BotsState | "environmentId" | "showCompanion">;
type BotPetControlsValue = Pick<
  BotDirectoryValue,
  "petTarget" | "showThreadPet" | "pet" | "showPet" | "pinnedBotIds" | "togglePinAgent"
>;

const emptyDirectory: BotDirectoryValue = {
  petTarget: null,
  bots: [],
  offline: false,
  environmentId: null,
  summaries: new Map(),
  botAssignments: [],
  botMessages: [],
  nowMs: 0,
  loaded: false,
  error: null,
  autoFloat: false,
  pinnedBotIds: [],
  zenMode: false,
};
const BotDirectory = createContext(emptyDirectory);
const BotCatalog = createContext<BotCatalogValue>(emptyDirectory);
const BotPetControls = createContext<BotPetControlsValue>(emptyDirectory);

export function useBotCatalog() {
  return use(BotCatalog);
}

export function useBotPetControls() {
  return use(BotPetControls);
}

// Either input invalidates the clock sample. A run can finish between minute ticks.
function resolveBotDirectoryNowMs(
  _minuteTick: string,
  _summaries: ReadonlyMap<string, BotSummary>,
) {
  return Date.now();
}

// Keep the live subscriptions below the catalog and pet controls. In particular, a
// minute tick must not re-decode local storage and recreate the pet actions.
function LiveBotDirectory({
  directory,
  children,
}: {
  directory: Omit<
    BotDirectoryValue,
    "botAssignments" | "summaries" | "botMessages" | "nowMs" | "voice"
  >;
  children: ReactNode;
}) {
  const botAssignments = useBotAssignments(30);
  const botMessages = useBotMessages(40);
  const summaries = useBotSummaries(directory.bots);
  const voice = useBotVoice();
  const nowMs = resolveBotDirectoryNowMs(useNowMinute(), summaries);
  return (
    <BotDirectory value={{ ...directory, botAssignments, summaries, botMessages, voice, nowMs }}>
      {voice.settings.size > 0 && <ReplyListener speak={voice.speak} />}
      <KnightBell />
      {children}
    </BotDirectory>
  );
}

/** Keep live updates and speech running when navigating away from Agents. */
export function BotDirectoryProvider({ children }: { readonly children: ReactNode }) {
  const snapshot = useBots();
  const environmentId = usePrimaryEnvironmentId();
  const [companion, setCompanion] = useState<string | null>();
  const restored = useRef(false);
  const showCompanion = useCallback((id: string | null | undefined) => {
    restored.current = true;
    setCompanion(id);
    if (!isTauriRuntime()) return;
    try {
      if (id === undefined) localStorage.removeItem("knights.window");
      else localStorage.setItem("knights.window", JSON.stringify(id));
    } catch {
      // Keep the live window usable when storage is unavailable.
    }
  }, []);
  useEffect(() => {
    if (!isTauriRuntime() || restored.current || !snapshot.loaded) return;
    restored.current = true;
    try {
      const raw = localStorage.getItem("knights.window");
      if (!raw || !snapshot.bots.length) return;
      const saved: unknown = JSON.parse(raw);
      const known = (id: unknown) => snapshot.bots.some((b) => b.id === id);
      if (saved !== null) {
        if (typeof saved !== "string") return;
        if (saved.startsWith("team:")) {
          const team: unknown = JSON.parse(saved.slice(5));
          if (
            !Array.isArray(team) ||
            !team.length ||
            !team.every(
              (p) => Array.isArray(p) && p.length === 2 && known(p[0]) && typeof p[1] === "string",
            )
          )
            return;
        } else if (!known(saved)) return;
      }
      setCompanion(saved);
      void invoke("open_bot_companion", { monitorIndex: null }).catch(() =>
        setCompanion((current) => (current === saved ? undefined : current)),
      );
    } catch {
      // Ignore corrupt or inaccessible saved window state.
    }
  }, [snapshot.loaded, snapshot.bots]);
  const [targets, setTarget] = useReducer(updatePetThreads, []);
  const target = targets.at(-1) ?? null;
  // Remembered on this device, so the pet/stage preferences come back when KingsCode starts again.
  const [savedPet, setSavedPet] = useLocalStorage("kingscode:bots:pet", null, PetSetting);
  const [autoFloat, setAutoFloat] = useLocalStorage(
    "kingscode:bots:autoFloat",
    false,
    Schema.Boolean,
  );
  const [storedPins, setPinnedBotIds] = useLocalStorage(
    "kingscode:bots:pinnedStage",
    EMPTY_PINS,
    PinnedIdsSchema,
  );
  const [stagePositions, setStagePositions] = useLocalStorage(
    "kingscode:bots:stagePositions",
    {},
    PositionsSchema,
  );
  const [zenMode, setZenMode] = useState(false);
  const [hiddenAgentIds, setHiddenAgentIds] = useState<ReadonlySet<string>>(() => new Set());
  const desktop = isTauriRuntime() && typeof BroadcastChannel !== "undefined";
  // Local storage decodes fresh arrays and objects even on unrelated catalog updates.
  const pinnedBotIds = useShallow((ids: readonly string[]) => ids)(storedPins);
  const saved = useShallow(decodePetTarget)(desktop ? savedPet : null);
  const missing =
    saved?.kind === "bot" &&
    snapshot.loaded &&
    snapshot.error === null &&
    !snapshot.bots.some((b) => b.id === saved.botId);
  const petTarget = missing ? null : saved;
  const pet = petTarget?.kind === "bot" ? petTarget.botId : (pinnedBotIds.at(0) ?? null);

  // One-time migration: fold a legacy single bot pet into pinnedBotIds.
  const migrateLegacyPet = useEffectEvent(() => {
    if (saved?.kind === "bot" && !pinnedBotIds.includes(saved.botId)) {
      setPinnedBotIds([...pinnedBotIds, saved.botId]);
      setSavedPet(null);
    }
  });
  useEffect(() => {
    if (desktop && saved?.kind === "bot") migrateLegacyPet();
  }, [desktop, saved?.kind]);

  // Prune deleted bots from pinnedBotIds once the directory has loaded. A failed load has no
  // bots either, and must not forget every pin.
  const pruneDeletedPins = useEffectEvent(() => {
    const validIds = new Set(snapshot.bots.map((b) => b.id));
    const filtered = pinnedBotIds.filter((id) => validIds.has(id));
    if (filtered.length !== pinnedBotIds.length) setPinnedBotIds(filtered);
  });
  useEffect(() => {
    if (snapshot.loaded && snapshot.error === null && pinnedBotIds.length > 0) pruneDeletedPins();
  }, [snapshot.loaded, snapshot.error, snapshot.bots, pinnedBotIds.length]);

  function selectPet(next: PetTarget | null) {
    setSavedPet(next);
    if (!next && pinnedBotIds.length === 0) void invoke("close_bot_pet").catch(() => undefined);
  }
  const showPet = useStableCallback((botId: string | null) => {
    if (botId === null) {
      setPinnedBotIds([]);
      setSavedPet(null);
      return;
    }
    setPinnedBotIds(pinnedBotIds.includes(botId) ? pinnedBotIds : [...pinnedBotIds, botId]);
    setHiddenAgentIds((prev) => {
      if (!prev.has(botId)) return prev;
      const next = new Set(prev);
      next.delete(botId);
      return next;
    });
    setZenMode(false);
  });
  const togglePinAgent = useStableCallback((botId: string) => {
    if (pinnedBotIds.includes(botId)) {
      setPinnedBotIds(pinnedBotIds.filter((id) => id !== botId));
    } else {
      setPinnedBotIds([...pinnedBotIds, botId]);
      setHiddenAgentIds((prev) => {
        if (!prev.has(botId)) return prev;
        const next = new Set(prev);
        next.delete(botId);
        return next;
      });
    }
  });
  const showThreadPet = useStableCallback(
    (ref: ScopedThreadRef | null, botId: string | null = null) => {
      selectPet(
        ref
          ? { kind: "thread", environmentId: ref.environmentId, threadId: ref.threadId, botId }
          : null,
      );
    },
  );
  const clearMissing = useEffectEvent(() => selectPet(null));
  useEffect(() => {
    if (missing) clearMissing();
  }, [missing]);
  const { bots, loaded, offline, error } = snapshot;
  const catalog = useMemo(
    () => ({ bots, loaded, offline, error, environmentId, showCompanion }),
    [bots, loaded, offline, error, environmentId, showCompanion],
  );
  const petControls = useMemo(
    () => ({
      pet,
      petTarget,
      pinnedBotIds,
      ...(desktop ? { showPet, showThreadPet, togglePinAgent } : {}),
    }),
    [pet, petTarget, pinnedBotIds, desktop, showPet, showThreadPet, togglePinAgent],
  );
  return (
    <BotCatalog value={catalog}>
      <BotPetControls value={petControls}>
        <LiveBotDirectory
          directory={{
            ...catalog,
            ...petControls,
            companion,
            autoFloat,
            zenMode,
            ...(desktop ? { setAutoFloat, setZenMode } : {}),
          }}
        >
          {companion !== undefined && (
            <CompanionPublisher
              key={companion}
              botId={companion}
              onClosed={() => showCompanion(undefined)}
            />
          )}
          {desktop && (
            <StagePublisher
              target={target}
              watchedTarget={petTarget?.kind === "thread" ? petTarget : null}
              autoFloat={autoFloat}
              pinnedBotIds={pinnedBotIds}
              hiddenAgentIds={hiddenAgentIds}
              setHiddenAgentIds={setHiddenAgentIds}
              stagePositions={stagePositions}
              setStagePositions={setStagePositions}
              zenMode={zenMode}
              setZenMode={setZenMode}
              onTogglePin={togglePinAgent}
              onClearWatched={() => selectPet(null)}
            />
          )}
          <PetThreadContext
            value={pinnedBotIds.length > 0 || petTarget?.kind === "bot" ? setTarget : null}
          >
            {children}
          </PetThreadContext>
        </LiveBotDirectory>
      </BotPetControls>
    </BotCatalog>
  );
}

function ReplyListener({ speak }: { readonly speak: (id: string, text: string) => void }) {
  const { bots, summaries, voice } = useBotDirectory();
  const settings = voice?.settings;
  const enabled = useMemo(() => bots.filter((bot) => settings?.has(bot.id)), [bots, settings]);
  useBotReplies(enabled, summaries, speak);
  return null;
}

/** Presentation data for the desktop pet. */
function useCompanionSnapshot(): readonly CompanionBot[] {
  const { bots, summaries, nowMs, voice, offline } = useBotDirectory();
  const speaking = voice?.speaking;
  const messages = useMessages();
  const gt = useGT();
  return useMemo(
    () =>
      bots.map((bot): CompanionBot => {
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
    [bots, summaries, nowMs, offline, speaking, messages, gt],
  );
}

/** Follows one specialist for its knight, so no hook is called inside a loop. */
function StageKnightTracker({
  bot,
  onLive,
}: {
  readonly bot: Bot;
  readonly onLive: (botId: string, live: KnightLive | null) => void;
}) {
  const live = useKnightLive(bot);
  const report = useEffectEvent((next: KnightLive | null) => onLive(bot.id, next));
  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- hands the specialist's live state to the one view that floats them all
  useEffect(() => {
    report(live);
  }, [live]);
  useEffect(() => () => report(null), []);
  return null;
}

/** Collects a watched thread's live state for the shared transparent stage. */
function WatchedThreadTracker({
  target,
  onState,
}: {
  readonly target: Extract<PetTarget, { kind: "thread" }>;
  readonly onState: (agent: StageAgent | null, handlers: WatchedHandlers | null) => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { bots } = useBotDirectory();
  const watchedRef = useMemo(
    () => scopeThreadRef(target.environmentId, target.threadId),
    [target.environmentId, target.threadId],
  );
  const key = scopedThreadKey(watchedRef);
  const shell = useQuietThreadShell(watchedRef);
  // A specialist's chat shows its knight. Any other chat is KingsCode's own, and shows KingsBot.
  const ownerId = target.botId ?? shell?.lineage.botId;
  const matched = bots.find((b) => b.id === ownerId);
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
  const botName = matched?.name ?? "KingsBot";
  const botAvatar = matched?.avatar ?? KINGSBOT;
  const threadTitle = shell?.title || projection?.thread.title || gt("Untitled chat");
  const projectName = project?.title ?? null;
  const mood = unavailable ? "idle" : derived.mood;
  const status = deleted
    ? gt("Thread deleted")
    : unavailable
      ? gt("Thread unavailable")
      : derived.status;

  const needsPermission = approval !== null;
  const knight = useMemo(
    (): StageKnightView | null =>
      matched === undefined
        ? null
        : {
            look: knightLook(matched),
            room: knightRoom(matched),
            state: chatKnightState({
              mood,
              event: unavailable ? null : (event ?? null),
              needsPermission,
            }),
          },
    [matched, mood, unavailable, event, needsPermission],
  );

  const agent = useMemo(
    (): StageAgent => ({
      id: key,
      kind: "thread",
      ...(knight === null ? {} : { knight }),
      bot: {
        id: key,
        name: botName,
        avatar: botAvatar,
        mood,
        status,
        activity: undefined,
      },
      purpose: projectName,
      accentColor: knight ? partColor(knight.look, "cape") : resolveBotAvatar(botAvatar, key).color,
      pinned: true,
      working: mood === "working" || mood === "backup",
      needsYou: mood === "needs-you",
      celebrating: mood === "celebrating",
      liveEvent: unavailable ? null : (event ?? null),
      detail: unavailable ? null : derived.detail,
      canSend,
      approval,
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
      knight,
      botName,
      botAvatar,
      mood,
      status,
      projectName,
      unavailable,
      event,
      derived.detail,
      canSend,
      approval,
      target.environmentId,
      target.threadId,
      threadTitle,
    ],
  );

  const report = useEffectEvent(() => {
    onState(agent, {
      key,
      environmentId: target.environmentId,
      projectId: shell?.projectId,
      projectName,
      open: () => {
        if (!deleted) {
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(watchedRef),
          });
        }
      },
      send: async (text) => {
        const current = readThreadShell(watchedRef);
        if (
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
              text: text.trim(),
              attachments: [],
            },
            runtimeMode: current.runtimeMode,
            interactionMode: DEFAULT_INTERACTION_MODE,
            dispatchMode: "queue",
          },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      },
      approve: async (approvalId, decision) => {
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
    });
  });

  useEffect(() => {
    report();
    return () => onState(null, null);
  }, [agent, deleted, shell?.projectId, projectName]);

  return null;
}

interface WatchedHandlers {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  readonly projectName: string | null;
  readonly open: () => void;
  readonly send: (text: string) => Promise<void>;
  readonly approve: (
    approvalId: PetApprovalAnswer["approvalId"],
    decision: PetApprovalAnswer["decision"],
  ) => Promise<void>;
}

/** How long an agent celebrates a finished run on the stage. */
const CELEBRATION_MS = 6_000;

/** Coordinates the shared transparent desktop stage window and all active/pinned agents. */
function StagePublisher({
  target,
  watchedTarget,
  autoFloat,
  pinnedBotIds,
  hiddenAgentIds,
  setHiddenAgentIds,
  stagePositions,
  setStagePositions,
  zenMode,
  setZenMode,
  onTogglePin,
  onClearWatched,
}: {
  readonly target: PetThreadTarget | null;
  readonly watchedTarget: Extract<PetTarget, { kind: "thread" }> | null;
  readonly autoFloat: boolean;
  readonly pinnedBotIds: ReadonlyArray<string>;
  readonly hiddenAgentIds: ReadonlySet<string>;
  readonly setHiddenAgentIds: (
    next: ReadonlySet<string> | ((prev: ReadonlySet<string>) => ReadonlySet<string>),
  ) => void;
  readonly stagePositions: Readonly<Record<string, StagePosition>>;
  readonly setStagePositions: (next: Readonly<Record<string, StagePosition>>) => void;
  readonly zenMode: boolean;
  readonly setZenMode: (enabled: boolean) => void;
  readonly onTogglePin: (botId: string) => void;
  readonly onClearWatched: () => void;
}) {
  const { bots, summaries, botMessages, offline, environmentId, companion } = useBotDirectory();
  const companionBots = useCompanionSnapshot();
  const navigate = useNavigate();
  const gt = useGT();
  const [liveByBot, setLiveByBot] = useState<ReadonlyMap<string, KnightLive>>(() => new Map());
  const [watchedAgent, setWatchedAgent] = useState<StageAgent | null>(null);
  const watchedHandlersRef = useRef<WatchedHandlers | null>(null);
  const seenRunIdsRef = useRef<Map<string, string>>(new Map());
  /** Agents the user asked to show, newest first; they are placed before the others. */
  const [shownFirst, setShownFirst] = useState<ReadonlyArray<string>>([]);
  const [, refreshStage] = useReducer((count: number) => count + 1, 0);
  const [publisherId] = useState(() => randomUUID());
  const [channelKey] = useState(() => {
    const name = "kingscode.petChannel";
    const value = sessionStorage.getItem(name) ?? randomUUID();
    sessionStorage.setItem(name, value);
    return value;
  });

  const handleLive = (botId: string, live: KnightLive | null) => {
    setLiveByBot((previous) => {
      const next = new Map(previous);
      if (live) next.set(botId, live);
      else next.delete(botId);
      return next;
    });
  };

  const nowMs = Date.now();
  const candidateAgents = useMemo(() => {
    const seated = companion?.startsWith("team:")
      ? new Map<string, string>(JSON.parse(companion.slice(5)))
      : undefined;
    const result: StageAgent[] = [];
    const compMap = new Map(companionBots.map((c) => [c.id, c]));
    for (const bot of bots) {
      if (seated?.has(bot.id)) continue;
      const comp = compMap.get(bot.id);
      if (!comp) continue;
      const summary = summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY;
      const activeRun = activeBotRun(summary);
      const latestRun = summary.runs[0] ?? null;
      const pinned = pinnedBotIds.includes(bot.id);
      const working = !!activeRun || comp.mood === "working" || comp.mood === "backup";
      const needsYou = comp.mood === "needs-you";
      const finishedMs = latestRun?.finishedAt ? Date.parse(latestRun.finishedAt) : 0;
      const celebrating =
        latestRun?.status === "done" && finishedMs > 0 && nowMs - finishedMs < CELEBRATION_MS;
      const shouldSurface = pinned || (autoFloat && (working || needsYou || celebrating));
      if (!shouldSurface) continue;
      const questionItem = summary.items.find((item) => item.status === "needs_you") ?? null;
      result.push({
        id: bot.id,
        kind: "bot",
        bot: comp,
        knight: {
          look: knightLook(bot),
          room: knightRoom(bot),
          // Its first report comes a moment after it is floated.
          ...(liveByBot.get(bot.id) ?? {
            state: chatKnightState({ mood: "idle", event: null, needsPermission: false }),
          }),
        },
        purpose: bot.purpose || null,
        accentColor: partColor(knightLook(bot), "cape"),
        pinned,
        working,
        needsYou,
        celebrating,
        runId: activeRun?.id ?? null,
        liveEvent: null,
        detail:
          (activeRun ? activeRun.subject : latestRun?.error || latestRun?.summary)?.slice(0, 320) ??
          null,
        canSend: !offline && !activeRun && !bot.paused,
        ...(target ? { thread: target.thread } : {}),
        pendingQuestion: questionItem,
      });
    }
    if (watchedAgent) result.push(watchedAgent);
    return result;
  }, [
    bots,
    companion,
    companionBots,
    summaries,
    pinnedBotIds,
    autoFloat,
    nowMs,
    liveByBot,
    offline,
    target,
    watchedAgent,
  ]);

  // Nothing else renders this at the moment a celebration ends, so an agent that is only here to
  // celebrate would stay.
  const celebrationEndsMs = candidateAgents.reduce<number | null>((earliest, agent) => {
    if (!agent.celebrating) return earliest;
    const finishedAt = summaries.get(agent.id)?.runs[0]?.finishedAt;
    if (!finishedAt) return earliest;
    const ends = Date.parse(finishedAt) + CELEBRATION_MS;
    return earliest === null ? ends : Math.min(earliest, ends);
  }, null);
  useEffect(() => {
    if (celebrationEndsMs === null) return;
    const timer = window.setTimeout(refreshStage, Math.max(0, celebrationEndsMs - Date.now()) + 50);
    return () => window.clearTimeout(timer);
  }, [celebrationEndsMs]);

  // Auto-unhide an agent when a brand-new run starts on it.
  const unhideOnNewRun = useEffectEvent(() => {
    let toUnhide: string[] = [];
    for (const agent of candidateAgents) {
      if (agent.kind !== "bot" || !agent.runId) continue;
      const previous = seenRunIdsRef.current.get(agent.id);
      if (previous !== agent.runId) {
        seenRunIdsRef.current.set(agent.id, agent.runId);
        if (hiddenAgentIds.has(agent.id)) toUnhide.push(agent.id);
      }
    }
    if (toUnhide.length > 0) {
      setHiddenAgentIds((prev) => {
        const next = new Set(prev);
        for (const id of toUnhide) next.delete(id);
        return next;
      });
    }
  });
  useEffect(() => {
    unhideOnNewRun();
  }, [candidateAgents]);

  const { visible: visibleAgents, hidden: hiddenAgents } = useMemo(
    () => splitStageAgents(candidateAgents, { zenMode, hiddenIds: hiddenAgentIds, shownFirst }),
    [candidateAgents, zenMode, hiddenAgentIds, shownFirst],
  );

  const peerActivities = useMemo((): ReadonlyArray<StagePeerActivity> => {
    return botMessages.map((msg) => ({
      id: msg.id,
      fromBotId: msg.fromBotId,
      fromBotName: msg.fromBotName,
      toBotId: msg.toBotId,
      toBotName: msg.toBotName,
      kind: msg.kind,
      summary: (msg.subject || msg.body).slice(0, 140),
      createdAtMs: Date.parse(msg.createdAt) || 0,
    }));
  }, [botMessages]);

  const shouldOpenWindow = candidateAgents.length > 0;
  useEffect(() => {
    if (shouldOpenWindow) {
      void invoke("open_bot_pet", { channel: channelKey }).catch(() => undefined);
    } else {
      void invoke("close_bot_pet").catch(() => undefined);
    }
  }, [shouldOpenWindow, channelKey]);

  const snapshot = useMemo(
    (): StageSnapshot => ({
      type: "stage-snapshot",
      publisherId,
      agents: visibleAgents,
      hiddenAgents,
      peerActivities,
      positions: stagePositions,
      zenMode,
      autoFloat,
    }),
    [publisherId, visibleAgents, hiddenAgents, peerActivities, stagePositions, zenMode, autoFloat],
  );

  const portRef = useRef<BroadcastChannel | null>(null);
  const currentSnapshot = useEffectEvent(() => snapshot);
  const handleRequest = useEffectEvent(async (raw: unknown) => {
    if (isStageRequest(raw)) {
      if (raw.type === "hide-agent") {
        if (watchedHandlersRef.current?.key === raw.id) {
          onClearWatched();
          return;
        }
        setHiddenAgentIds((prev) => new Set([...prev, raw.id]));
        setShownFirst((prev) => prev.filter((id) => id !== raw.id));
        return;
      }
      if (raw.type === "show-agent") {
        setHiddenAgentIds((prev) => {
          const next = new Set(prev);
          next.delete(raw.id);
          return next;
        });
        setShownFirst((prev) => [raw.id, ...prev.filter((id) => id !== raw.id)]);
        setZenMode(false);
        return;
      }
      if (raw.type === "show-all") {
        setHiddenAgentIds(new Set());
        setShownFirst([]);
        setZenMode(false);
        return;
      }
      if (raw.type === "set-zen") {
        setZenMode(raw.enabled);
        return;
      }
      if (raw.type === "toggle-pin") {
        onTogglePin(raw.id);
        return;
      }
      if (raw.type === "move-agent") {
        const clamped = clampStagePosition(
          { x: raw.x, y: raw.y },
          { width: window.screen.availWidth || 1440, height: window.screen.availHeight || 900 },
        );
        setStagePositions({ ...stagePositions, [raw.id]: clamped });
        return;
      }
      if (raw.type === "open-agent") {
        const watched = watchedHandlersRef.current;
        if (watched && watched.key === raw.id) watched.open();
        else void navigate({ to: "/bots", search: { bot: raw.id } });
        showMainWindow();
        return;
      }
      if (raw.type === "answer-item") {
        let error: string | null = null;
        try {
          await answerBotItem(raw.itemId, raw.answer.trim());
        } catch (cause) {
          error = cause instanceof Error ? cause.message : String(cause);
        }
        portRef.current?.postMessage({ type: "result", requestId: raw.requestId, error });
        return;
      }
      return;
    }

    if (!isPetRequest(raw)) return;
    if (raw.type === "ready") {
      portRef.current?.postMessage(currentSnapshot());
    } else if (raw.type === "hide") {
      setZenMode(true);
    } else if (raw.type === "open") {
      const watched = watchedHandlersRef.current;
      if (watched) watched.open();
      else if (visibleAgents[0])
        void navigate({ to: "/bots", search: { bot: visibleAgents[0].id } });
      showMainWindow();
    } else if (raw.type === "send") {
      let error: string | null = null;
      try {
        const watched = watchedHandlersRef.current;
        if (watched && raw.id === watched.key) {
          await watched.send(raw.text);
        } else if (raw.threadKey !== null && target && raw.threadKey === target.thread.key) {
          await target.send(raw.threadKey, raw.text.trim());
        } else {
          await runBotNow(raw.id, raw.text.trim());
        }
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
      }
      portRef.current?.postMessage({ type: "result", requestId: raw.requestId, error });
    } else if (raw.type === "approval") {
      let error: string | null = null;
      try {
        const watched = watchedHandlersRef.current;
        if (!watched || raw.id !== watched.key) throw new Error(gt("Destination unavailable"));
        await watched.approve(raw.approvalId, raw.decision);
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
      }
      portRef.current?.postMessage({ type: "result", requestId: raw.requestId, error });
    }
  });

  useEffect(() => {
    const channel = new BroadcastChannel(channelKey);
    portRef.current = channel;
    channel.onmessage = (event: MessageEvent<unknown>) => {
      void handleRequest(event.data);
    };
    return () => {
      portRef.current = null;
      channel.close();
    };
  }, [channelKey]);

  useEffect(() => {
    if (shouldOpenWindow) portRef.current?.postMessage(snapshot);
  }, [snapshot, shouldOpenWindow]);

  // Periodically re-broadcast when peer links are expiring so arcs/gaze fade cleanly.
  const hasActiveLinks =
    activePeerLinks(peerActivities, new Set(visibleAgents.map((a) => a.id)), nowMs).length > 0;
  useEffect(() => {
    if (!hasActiveLinks) return;
    const timer = window.setTimeout(() => portRef.current?.postMessage(currentSnapshot()), 4_000);
    return () => window.clearTimeout(timer);
  }, [hasActiveLinks, peerActivities.length]);

  const floating = new Set(candidateAgents.map((agent) => agent.id));

  return (
    <>
      {bots.map((bot) =>
        floating.has(bot.id) ? (
          <StageKnightTracker key={bot.id} bot={bot} onLive={handleLive} />
        ) : null,
      )}
      {watchedTarget && (
        <WatchedThreadTracker
          target={watchedTarget}
          onState={(agent, handlers) => {
            watchedHandlersRef.current = handlers;
            setWatchedAgent(agent);
          }}
        />
      )}
      {environmentId && shouldOpenWindow && (
        <PetVoice
          channel={channelKey}
          environmentId={watchedTarget?.environmentId ?? environmentId}
          projectId={watchedHandlersRef.current?.projectId}
          projectName={watchedHandlersRef.current?.projectName ?? null}
        />
      )}
    </>
  );
}

/** The shared bot snapshot, empty outside the workspace. */
export function useBotDirectory(): BotDirectoryValue {
  return use(BotDirectory);
}
