// Shared transparent always-on-top desktop stage for active and pinned KingsCode agents.
// Renders either the multi-agent StageSnapshot (floating draggable agents, collaboration arcs,
// Rive peer gaze, inline questions/approvals, and corner Dock Pill) or the legacy single-bot
// PetSnapshot so existing standalone pet integrations stay compatible.
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useGT } from "gt-react";
import {
  AppWindowIcon,
  ArrowUpIcon,
  CheckIcon,
  EyeIcon,
  EyeSlashIcon,
  QuestionIcon,
  KeyboardIcon,
  type Icon as PhosphorIcon,
  ChatsIcon,
  MicrophoneIcon,
  ArrowsOutCardinalIcon,
  PushPinIcon,
  PushPinSlashIcon,
  ShieldWarningIcon,
  SparkleIcon,
  UsersIcon,
  XIcon,
} from "@phosphor-icons/react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";

import { isTauriRuntime } from "../../bridge/tauriNative";
import { observeResize } from "../../lib/observeResize";
import { cn, randomUUID } from "../../lib/utils";
import { ApprovalText } from "../chat/ApprovalText";
import { VoiceWaveform } from "../chat/VoiceInputPill";
import { KnightFigure } from "../knights/KnightFigure";
import { attendedKnightState } from "../knights/knightState.logic";
import { BotAvatar } from "./BotAvatar";
import {
  isPetSnapshot,
  isPetTranscript,
  isPetVoiceState,
  NO_VOICE,
  PET_CHANNEL,
  type PetApprovalAnswer,
  type PetRequest,
  type PetSnapshot,
  type PetVoiceState,
  petLiveEvent,
} from "./botPet.logic";
import {
  activePeerLinks,
  clampStagePosition,
  computeDefaultStagePosition,
  computePeerGazeVector,
  isStageSnapshot,
  peerLinkShape,
  placeStagePanel,
  snapStagePosition,
  STAGE_AGENT_WIDTH,
  type StageAgent,
  type StageHitRect,
  type StagePosition,
  type StageRequest,
  type StageSnapshot,
} from "./botStage.logic";

/** How far the pointer moves before starting a drag. */
const DRAG_THRESHOLD_PX = 4;
/** How often the bot asks again while KingsCode waits for the user. */
const REMINDER_MS = 20_000;
const CLICKS_FALL_THROUGH = navigator.userAgent.includes("Windows");

const CAPSULE =
  "pointer-events-auto flex items-center gap-0.5 rounded-[20px] bg-[#1b1c1f]/95 p-1 text-white shadow-[0_6px_20px_rgb(0_0_0/0.4)] ring-1 ring-white/10 backdrop-blur-md";

const FROSTED_CARD =
  "pointer-events-auto rounded-2xl bg-[#16171a]/92 text-white shadow-[0_10px_30px_rgb(0_0_0/0.48)] ring-1 ring-white/12 backdrop-blur-xl";

export function PetStage() {
  const [mode, setMode] = useState<"stage" | "legacy" | null>(null);
  const [stageSnapshot, setStageSnapshot] = useState<StageSnapshot | null>(null);
  const [legacySnapshot, setLegacySnapshot] = useState<PetSnapshot | null>(null);
  const [voice, setVoice] = useState<PetVoiceState>(NO_VOICE);
  const [transcript, setTranscript] = useState<{ id: number; text: string } | null>(null);
  const [lastResult, setLastResult] = useState<{
    id: number;
    requestId: string;
    error: string | null;
  } | null>(null);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const seqRef = useRef(0);

  const send = useCallback((request: StageRequest) => {
    channelRef.current?.postMessage(request);
  }, []);

  const receive = useEffectEvent((data: unknown) => {
    if (isStageSnapshot(data)) {
      setMode("stage");
      setStageSnapshot(data);
    } else if (isPetSnapshot(data)) {
      setMode("legacy");
      setLegacySnapshot(data);
    } else if (isPetVoiceState(data)) {
      setVoice(data);
    } else if (isPetTranscript(data)) {
      seqRef.current += 1;
      setTranscript({ id: seqRef.current, text: data.text });
    } else if (
      data &&
      typeof data === "object" &&
      "type" in data &&
      data.type === "result" &&
      "requestId" in data &&
      typeof data.requestId === "string" &&
      "error" in data
    ) {
      seqRef.current += 1;
      setLastResult({
        id: seqRef.current,
        requestId: data.requestId,
        error: data.error === null ? null : String(data.error),
      });
    }
  });

  useEffect(() => {
    const key = (window as Window & { __KINGS_PET__?: string }).__KINGS_PET__;
    const pets = new BroadcastChannel(key ?? PET_CHANNEL);
    channelRef.current = pets;
    pets.onmessage = (event: MessageEvent<unknown>) => receive(event.data);
    pets.postMessage({ type: "ready" } satisfies PetRequest);
    const currentWindow = getCurrentWindow();
    void currentWindow
      .show()
      .then(() => currentWindow.setAlwaysOnTop?.(true))
      .catch(() => undefined);
    return () => {
      channelRef.current = null;
      pets.close();
    };
  }, []);

  if (mode === "stage" && stageSnapshot) {
    return (
      <MultiAgentStage
        snapshot={stageSnapshot}
        voice={voice}
        transcript={transcript}
        lastResult={lastResult}
        onSend={send}
      />
    );
  }

  return (
    <LegacyPetStage
      snapshot={legacySnapshot}
      voice={voice}
      transcript={transcript}
      lastResult={lastResult}
      onSend={send}
    />
  );
}

// =================================================================================================
// Shared Transparent Multi-Agent Stage
// =================================================================================================

/** Tells the desktop shell which parts of the stage take clicks; the rest falls through. */
function useStageHitRects(rootRef: React.RefObject<HTMLElement | null>, dragging: boolean, revision: string) {
  const push = useEffectEvent(() => {
    if (!isTauriRuntime()) return;
    const root = rootRef.current;
    if (!root) return;
    const nodes = root.querySelectorAll<HTMLElement>("[data-stage-hit='true']");
    const rects: StageHitRect[] = [];
    for (const node of nodes) {
      const box = node.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) {
        rects.push({ x: box.left, y: box.top, width: box.width, height: box.height });
      }
    }
    void invoke("set_bot_stage_hit_rects", { rects, dragging }).catch(() => undefined);
  });

  useEffect(() => {
    let raf = 0;
    let unobserve = () => {};
    const schedule = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        push();
      });
    };
    const root = rootRef.current;
    // A panel can also grow without any element changing, as a message being typed does.
    const watchSizes = () => {
      unobserve();
      unobserve = root
        ? observeResize([...root.querySelectorAll("[data-stage-hit='true']")], schedule)
        : () => {};
    };
    watchSizes();
    schedule();
    const mo = root
      ? new MutationObserver((records) => {
          if (records.some((record) => record.type === "childList" || record.attributeName !== "style"))
            watchSizes();
          schedule();
        })
      : null;
    mo?.observe(root!, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "data-stage-hit"] });
    window.addEventListener("resize", schedule);
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      unobserve();
      mo?.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [rootRef, dragging, revision]);
}

function MultiAgentStage({
  snapshot,
  voice,
  transcript,
  lastResult,
  onSend,
}: {
  readonly snapshot: StageSnapshot;
  readonly voice: PetVoiceState;
  readonly transcript: { id: number; text: string } | null;
  readonly lastResult: { id: number; requestId: string; error: string | null } | null;
  readonly onSend: (request: StageRequest) => void;
}) {
  const gt = useGT();
  const rootRef = useRef<HTMLElement | null>(null);
  const [viewport, setViewport] = useState(() => ({
    width: window.innerWidth || 1440,
    height: window.innerHeight || 900,
  }));
  const [localPositions, setLocalPositions] = useState<Readonly<Record<string, StagePosition>>>({});
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [openPanel, setOpenPanel] = useState<{
    agentId: string;
    panel: "compose" | "approval" | "question";
  } | null>(null);
  const [dockOpen, setDockOpen] = useState(false);
  const [dockTab, setDockTab] = useState<"agents" | "huddles">("agents");
  /** Who the voice note is for, and the last transcript from before it started. */
  const [voiceTarget, setVoiceTarget] = useState<{
    readonly agentId: string;
    readonly afterTranscriptId: number;
  } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [reminder, setReminder] = useState(0);

  useEffect(() => {
    const onResize = () =>
      setViewport({ width: window.innerWidth || 1440, height: window.innerHeight || 900 });
    const onCursorLeft = () => setHoveredId(null);
    window.addEventListener("resize", onResize);
    window.addEventListener("kingscode:cursor-left", onCursorLeft);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("kingscode:cursor-left", onCursorLeft);
    };
  }, []);

  // Re-evaluate expiring peer collaboration arcs every 2s.
  useEffect(() => {
    if (snapshot.peerActivities.length === 0) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 2_000);
    return () => window.clearInterval(timer);
  }, [snapshot.peerActivities.length]);

  const anyWaiting = snapshot.agents.some((agent) => agent.needsYou);
  useEffect(() => {
    if (!anyWaiting) return;
    const timer = window.setInterval(() => setReminder((c) => c + 1), REMINDER_MS);
    return () => window.clearInterval(timer);
  }, [anyWaiting]);

  // Resolved positions for all visible agents.
  const resolvedPositions = useMemo(() => {
    const map = new Map<string, StagePosition>();
    const occupied: StagePosition[] = [];
    snapshot.agents.forEach((agent, index) => {
      const override = localPositions[agent.id] ?? snapshot.positions[agent.id];
      // A place saved on a larger screen may be off this one.
      const pos = override
        ? clampStagePosition(override, viewport)
        : computeDefaultStagePosition(index, viewport, occupied);
      map.set(agent.id, pos);
      occupied.push(pos);
    });
    return map;
  }, [snapshot.agents, snapshot.positions, localPositions, viewport]);

  const visibleIds = useMemo(
    () => new Set(snapshot.agents.map((agent) => agent.id)),
    [snapshot.agents],
  );
  // An agent that leaves while it is dragged never lets go, and the stage takes every click on the
  // screen for as long as something is dragged.
  if (draggingId !== null && !visibleIds.has(draggingId)) {
    setDraggingId(null);
    setLocalPositions({});
  }
  const links = useMemo(
    () => activePeerLinks(snapshot.peerActivities, visibleIds, nowMs),
    [snapshot.peerActivities, visibleIds, nowMs],
  );

  // Compute gaze target for each agent involved in an active peer link.
  const gazeByAgent = useMemo(() => {
    const map = new Map<string, { x: number; y: number }>();
    for (const link of links) {
      const fromPos = resolvedPositions.get(link.fromBotId);
      const toPos = resolvedPositions.get(link.toBotId);
      if (!fromPos || !toPos) continue;
      if (!map.has(link.fromBotId)) map.set(link.fromBotId, computePeerGazeVector(fromPos, toPos));
      if (!map.has(link.toBotId)) map.set(link.toBotId, computePeerGazeVector(toPos, fromPos));
    }
    return map;
  }, [links, resolvedPositions]);

  const hitRevision = `${snapshot.agents.map((a) => `${a.id}:${resolvedPositions.get(a.id)?.x},${resolvedPositions.get(a.id)?.y}`).join("|")}|${hoveredId ?? ""}|${openPanel?.agentId ?? ""}:${openPanel?.panel ?? ""}|${dockOpen}:${dockTab}|${links.length}`;
  useStageHitRects(rootRef, draggingId !== null, hitRevision);

  const totalCount = snapshot.agents.length + snapshot.hiddenAgents.length;
  const activeCount = [...snapshot.agents, ...snapshot.hiddenAgents].filter((a) => a.working).length;
  const showDock =
    snapshot.zenMode ||
    snapshot.hiddenAgents.length > 0 ||
    snapshot.agents.length >= 2 ||
    dockOpen;

  const commitMove = (id: string, pos: StagePosition) => {
    setLocalPositions((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setDraggingId(null);
    onSend({ type: "move-agent", id, x: pos.x, y: pos.y });
  };

  return (
    <main
      ref={rootRef}
      data-testid="agents-stage"
      className="pointer-events-none relative h-dvh w-dvw overflow-hidden select-none"
    >
      {/* Animated SVG collaboration arcs between communicating agents */}
      {links.length > 0 && (
        <svg
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 size-full overflow-visible"
        >
          <defs>
            <linearGradient id="kc-collab-grad" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#8b5cf6" stopOpacity="0.85" />
              <stop offset="100%" stopColor="#06b6d4" stopOpacity="0.85" />
            </linearGradient>
          </defs>
          {links.map((link) => {
            const fromPos = resolvedPositions.get(link.fromBotId);
            const toPos = resolvedPositions.get(link.toBotId);
            if (!fromPos || !toPos) return null;
            const d = peerLinkShape(fromPos, toPos).path;
            return (
              <g key={link.id}>
                <path
                  d={d}
                  fill="none"
                  stroke="url(#kc-collab-grad)"
                  strokeWidth="2"
                  strokeDasharray="6 6"
                  strokeLinecap="round"
                  opacity="0.7"
                >
                  <animate
                    attributeName="stroke-dashoffset"
                    from="24"
                    to="0"
                    dur="1.1s"
                    repeatCount="indefinite"
                  />
                </path>
                <circle r="3.5" fill="#fff">
                  <animateMotion dur="1.8s" repeatCount="indefinite" path={d} />
                </circle>
              </g>
            );
          })}
        </svg>
      )}

      {/* Clickable Huddle pills at the midpoint of active collaboration arcs */}
      {links.map((link) => {
        const fromPos = resolvedPositions.get(link.fromBotId);
        const toPos = resolvedPositions.get(link.toBotId);
        if (!fromPos || !toPos) return null;
        const { label } = peerLinkShape(fromPos, toPos);
        return (
          <button
            key={`pill-${link.id}`}
            type="button"
            data-stage-hit="true"
            data-testid="stage-huddle-pill"
            onClick={() => {
              setDockTab("huddles");
              setDockOpen(true);
            }}
            style={{ transform: `translate3d(${label.x}px, ${label.y}px, 0) translate(-50%, -50%)` }}
            className="pointer-events-auto absolute top-0 left-0 z-20 flex max-w-[230px] cursor-pointer items-center gap-1.5 rounded-full bg-[#16171a]/92 px-2.5 py-1 text-[11px] text-white shadow-[0_6px_18px_rgb(0_0_0/0.45)] ring-1 ring-white/15 backdrop-blur-md hover:bg-[#1e2025]"
          >
            <SparkleIcon aria-hidden className="size-3 shrink-0 text-violet-300" />
            <span className="truncate">
              <strong className="font-medium">{link.fromBotName}</strong> →{" "}
              <strong className="font-medium">{link.toBotName}</strong>: {link.summary}
            </span>
          </button>
        );
      })}

      {/* Floating Agent Nodes */}
      {snapshot.agents.map((agent) => {
        const pos = resolvedPositions.get(agent.id) ?? { x: 24, y: 24 };
        const siblings = [...resolvedPositions.entries()]
          .filter(([id]) => id !== agent.id)
          .map(([, p]) => p);
        const panel = openPanel?.agentId === agent.id ? openPanel.panel : null;
        return (
          <StageAgentNode
            key={agent.id}
            agent={agent}
            pos={pos}
            viewport={viewport}
            siblings={siblings}
            hovered={hoveredId === agent.id}
            dragging={draggingId === agent.id}
            panel={panel}
            gazeTarget={gazeByAgent.get(agent.id) ?? null}
            voice={voiceTarget?.agentId === agent.id ? voice : NO_VOICE}
            transcript={
              voiceTarget?.agentId === agent.id &&
              transcript !== null &&
              transcript.id > voiceTarget.afterTranscriptId
                ? transcript
                : null
            }
            lastResult={lastResult}
            reminder={agent.needsYou ? reminder : 0}
            onHoverChange={(next) => setHoveredId(next ? agent.id : null)}
            onDragStart={() => setDraggingId(agent.id)}
            onDragMove={(next) => {
              const snapped = snapStagePosition(next, siblings, viewport);
              setLocalPositions((prev) => ({ ...prev, [agent.id]: snapped }));
            }}
            onDragEnd={(finalPos) => {
              const snapped = snapStagePosition(finalPos, siblings, viewport);
              commitMove(agent.id, snapped);
            }}
            onOpenPanel={(nextPanel) =>
              setOpenPanel(nextPanel ? { agentId: agent.id, panel: nextPanel } : null)
            }
            onStartVoice={() => {
              setVoiceTarget({ agentId: agent.id, afterTranscriptId: transcript?.id ?? 0 });
              onSend({ type: "voice", action: "start" });
            }}
            onSend={onSend}
          />
        );
      })}

      {/* Corner Stage Dock Pill + Roster/Huddles Popover */}
      {showDock && (
        <div
          data-stage-hit="true"
          className="pointer-events-auto absolute right-4 bottom-3 flex flex-col items-end gap-2"
        >
          {dockOpen && (
            <div
              role="dialog"
              aria-label={gt("Knights on desktop")}
              className={cn(FROSTED_CARD, "flex w-72 flex-col overflow-hidden p-2")}
            >
              <div className="mb-1.5 flex items-center gap-1 border-b border-white/10 pb-1.5">
                <button
                  type="button"
                  onClick={() => setDockTab("agents")}
                  className={cn(
                    "cursor-pointer rounded-full px-2.5 py-1 text-xs font-medium",
                    dockTab === "agents"
                      ? "bg-white text-black"
                      : "text-white/70 hover:bg-white/10 hover:text-white",
                  )}
                >
                  {gt("Knights")} ({totalCount})
                </button>
                <button
                  type="button"
                  onClick={() => setDockTab("huddles")}
                  className={cn(
                    "cursor-pointer rounded-full px-2.5 py-1 text-xs font-medium",
                    dockTab === "huddles"
                      ? "bg-white text-black"
                      : "text-white/70 hover:bg-white/10 hover:text-white",
                  )}
                >
                  {gt("Round table")} ({snapshot.peerActivities.length})
                </button>
                <span className="flex-1" />
                <button
                  type="button"
                  aria-label={gt("Close")}
                  onClick={() => setDockOpen(false)}
                  className="grid size-6 cursor-pointer place-items-center rounded-full text-white/60 hover:bg-white/10 hover:text-white"
                >
                  <XIcon aria-hidden className="size-3.5" />
                </button>
              </div>
              {dockTab === "agents" ? (
                <div className="flex max-h-60 flex-col gap-1 overflow-y-auto">
                  {[...snapshot.agents, ...snapshot.hiddenAgents].map((agent) => {
                    const isHidden = snapshot.hiddenAgents.some((h) => h.id === agent.id);
                    return (
                      <div
                        key={agent.id}
                        className="flex items-center gap-2 rounded-xl px-2 py-1.5 hover:bg-white/8"
                      >
                        <span
                          className="size-2 shrink-0 rounded-full"
                          style={{ background: agent.accentColor }}
                        />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-medium">{agent.bot.name}</p>
                          <p className="truncate text-[10px] text-white/60">{agent.bot.status}</p>
                        </div>
                        <button
                          type="button"
                          title={
                            isHidden
                              ? gt("Show {name}", { name: agent.bot.name })
                              : gt("Hide {name}", { name: agent.bot.name })
                          }
                          aria-label={
                            isHidden
                              ? gt("Show {name}", { name: agent.bot.name })
                              : gt("Hide {name}", { name: agent.bot.name })
                          }
                          onClick={() =>
                            onSend(
                              isHidden
                                ? { type: "show-agent", id: agent.id }
                                : { type: "hide-agent", id: agent.id },
                            )
                          }
                          className="grid size-6 cursor-pointer place-items-center rounded-full text-white/70 hover:bg-white/12 hover:text-white"
                        >
                          {isHidden ? (
                            <EyeIcon aria-hidden className="size-3.5" />
                          ) : (
                            <EyeSlashIcon aria-hidden className="size-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          title={gt("Open in KingsCode")}
                          aria-label={gt("Open in KingsCode")}
                          onClick={() => onSend({ type: "open-agent", id: agent.id })}
                          className="grid size-6 cursor-pointer place-items-center rounded-full text-white/70 hover:bg-white/12 hover:text-white"
                        >
                          <AppWindowIcon aria-hidden className="size-3.5" />
                        </button>
                      </div>
                    );
                  })}
                  <div className="mt-1 flex items-center gap-1 border-t border-white/10 pt-1.5">
                    {snapshot.hiddenAgents.length > 0 || snapshot.zenMode ? (
                      <button
                        type="button"
                        onClick={() => onSend({ type: "show-all" })}
                        className="flex-1 cursor-pointer rounded-full bg-white/12 px-2.5 py-1 text-[11px] font-medium hover:bg-white/20"
                      >
                        {gt("Show all")}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => onSend({ type: "set-zen", enabled: !snapshot.zenMode })}
                      className="flex-1 cursor-pointer rounded-full bg-white/8 px-2.5 py-1 text-[11px] font-medium text-white/80 hover:bg-white/16 hover:text-white"
                    >
                      {snapshot.zenMode ? gt("Exit Zen") : gt("Hide all")}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex max-h-60 flex-col gap-1.5 overflow-y-auto">
                  {snapshot.peerActivities.length === 0 ? (
                    <p className="px-2 py-4 text-center text-xs text-white/55">
                      {gt("No knights have worked together yet.")}
                    </p>
                  ) : (
                    snapshot.peerActivities.slice(0, 16).map((item) => (
                      <div key={item.id} className="rounded-xl bg-white/6 px-2.5 py-1.5">
                        <p className="text-[11px] font-medium text-white">
                          {item.fromBotName} → {item.toBotName}
                          <span className="ml-1.5 text-[10px] font-normal text-white/50">
                            {item.kind.replace("_", " ")}
                          </span>
                        </p>
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-white/70">
                          {item.summary}
                        </p>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          )}
          <button
            type="button"
            data-testid="stage-dock-pill"
            onClick={() => setDockOpen((open) => !open)}
            className="flex cursor-pointer items-center gap-2 rounded-full bg-[#16171a]/92 px-3 py-1.5 text-xs font-medium text-white shadow-[0_6px_20px_rgb(0_0_0/0.45)] ring-1 ring-white/12 backdrop-blur-md hover:bg-[#1f2127]"
          >
            <UsersIcon aria-hidden className="size-3.5 text-white/80" />
            <span>
              {snapshot.zenMode
                ? gt("Zen · {count} tucked", { count: snapshot.hiddenAgents.length })
                : snapshot.hiddenAgents.length > 0
                  ? gt("{active} active · {hidden} hidden", {
                      active: activeCount,
                      hidden: snapshot.hiddenAgents.length,
                    })
                  : gt("{count} on stage", { count: snapshot.agents.length })}
            </span>
          </button>
        </div>
      )}
    </main>
  );
}

const STAGE_AVATAR_HEIGHT = 128;
const STAGE_PANEL_WIDTH = 240;
/** Room for every action button at once. */
const STAGE_ACTIONS_WIDTH = 224;
/** The tallest an agent's panel gets. */
const STAGE_PANEL_HEIGHT = 236;

function StageAgentNode({
  agent,
  pos,
  viewport,
  siblings,
  hovered,
  dragging,
  panel,
  gazeTarget,
  voice,
  transcript,
  lastResult,
  reminder,
  onHoverChange,
  onDragStart,
  onDragMove,
  onDragEnd,
  onOpenPanel,
  onStartVoice,
  onSend,
}: {
  readonly agent: StageAgent;
  readonly pos: StagePosition;
  readonly viewport: { width: number; height: number };
  readonly siblings: ReadonlyArray<StagePosition>;
  readonly hovered: boolean;
  readonly dragging: boolean;
  readonly panel: "compose" | "approval" | "question" | null;
  readonly gazeTarget: { readonly x: number; readonly y: number } | null;
  readonly voice: PetVoiceState;
  readonly transcript: { id: number; text: string } | null;
  readonly lastResult: { id: number; requestId: string; error: string | null } | null;
  readonly reminder: number;
  readonly onHoverChange: (hovered: boolean) => void;
  readonly onDragStart: () => void;
  readonly onDragMove: (pos: StagePosition) => void;
  readonly onDragEnd: (pos: StagePosition) => void;
  readonly onOpenPanel: (panel: "compose" | "approval" | "question" | null) => void;
  readonly onStartVoice: () => void;
  readonly onSend: (request: StageRequest) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [readApproval, setReadApproval] = useState<string | null>(null);
  const [answeredApproval, setAnsweredApproval] = useState<string | null>(null);
  const pendingRef = useRef<{
    requestId: string;
    kind: "send" | "approval" | "answer";
    approvalId?: string;
  } | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    started: boolean;
  } | null>(null);
  const lastTranscriptIdRef = useRef<number | null>(null);
  const lastResultIdRef = useRef<number | null>(null);

  const approval =
    agent.approval && agent.approval.requestId !== answeredApproval ? agent.approval : null;
  const question = agent.pendingQuestion?.question ?? null;
  const talking = voice.phase !== "idle";

  const submitMessage = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || pendingRef.current) return;
      const requestId = randomUUID();
      pendingRef.current = { requestId, kind: "send" };
      setBusy(true);
      setProblem(null);
      onSend({
        type: "send",
        id: agent.id,
        threadKey: agent.watchedThread?.key ?? null,
        text: trimmed,
        requestId,
      });
    },
    [agent.id, agent.watchedThread?.key, onSend],
  );

  const submitAnswer = (answer: string) => {
    const item = agent.pendingQuestion;
    if (!item || !answer.trim() || pendingRef.current) return;
    const requestId = randomUUID();
    pendingRef.current = { requestId, kind: "answer" };
    setBusy(true);
    setProblem(null);
    onSend({
      type: "answer-item",
      botId: agent.id,
      itemId: item.id,
      answer: answer.trim(),
      requestId,
    });
  };

  useEffect(() => {
    if (!transcript || transcript.id === lastTranscriptIdRef.current) return;
    lastTranscriptIdRef.current = transcript.id;
    const merged = [draft.trim(), transcript.text].filter(Boolean).join(" ");
    setDraft(merged);
    submitMessage(merged);
  }, [transcript, draft, submitMessage]);

  useEffect(() => {
    if (!lastResult || lastResult.id === lastResultIdRef.current) return;
    if (!pendingRef.current || pendingRef.current.requestId !== lastResult.requestId) return;
    lastResultIdRef.current = lastResult.id;
    const { kind, approvalId } = pendingRef.current;
    pendingRef.current = null;
    setBusy(false);
    if (lastResult.error === null) {
      // Another request may be waiting by now, so this names the one that was answered.
      if (kind === "approval" && approvalId) setAnsweredApproval(approvalId);
      setDraft("");
      setProblem(null);
      onOpenPanel(null);
    } else {
      setProblem(lastResult.error);
    }
  }, [lastResult, onOpenPanel]);

  useEffect(() => {
    const resetDrag = () => {
      if (!dragStateRef.current) return;
      const d = dragStateRef.current;
      dragStateRef.current = null;
      if (d.started) onDragEnd(pos);
    };
    window.addEventListener("blur", resetDrag);
    return () => window.removeEventListener("blur", resetDrag);
  }, [onDragEnd, pos]);

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if ((event.target as HTMLElement).closest("button, textarea, input, select")) return;
    dragStateRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: pos.x,
      originY: pos.y,
      started: false,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const d = dragStateRef.current;
    if (!d || d.pointerId !== event.pointerId) return;
    const dx = event.clientX - d.startX;
    const dy = event.clientY - d.startY;
    if (!d.started && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
    if (!d.started) {
      d.started = true;
      onDragStart();
    }
    onDragMove({ x: d.originX + dx, y: d.originY + dy });
  };

  const handlePointerEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    const d = dragStateRef.current;
    if (!d || d.pointerId !== event.pointerId) return;
    dragStateRef.current = null;
    if (d.started) {
      const snapped = snapStagePosition(
        { x: d.originX + (event.clientX - d.startX), y: d.originY + (event.clientY - d.startY) },
        siblings,
        viewport,
      );
      onDragEnd(snapped);
    }
  };

  const showStatusPill = agent.working || agent.needsYou || hovered || dragging;
  const panelOpen =
    !talking &&
    ((panel === "approval" && !!approval?.details) ||
      (panel === "question" && !!question) ||
      panel === "compose");
  const controlsWidth = panelOpen ? STAGE_PANEL_WIDTH : STAGE_ACTIONS_WIDTH;
  const placement = placeStagePanel(pos, viewport, {
    width: controlsWidth,
    height: STAGE_PANEL_HEIGHT,
    top: STAGE_AVATAR_HEIGHT,
  });
  const actionsShown = hovered || agent.needsYou;

  return (
    <div
      data-stage-hit="true"
      data-testid={`stage-agent-${agent.id}`}
      style={{
        width: STAGE_AGENT_WIDTH,
        transform: `translate3d(${pos.x}px, ${pos.y}px, 0)`,
      }}
      className={cn(
        "pointer-events-auto absolute top-0 left-0 flex flex-col items-center",
        dragging ? "z-40 cursor-grabbing" : hovered || panel ? "z-30 cursor-grab" : "z-10 cursor-grab",
      )}
      onPointerEnter={() => onHoverChange(true)}
      onPointerLeave={() => onHoverChange(false)}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onContextMenu={(event) => {
        event.preventDefault();
        onOpenPanel(panel === "compose" ? null : "compose");
      }}
    >
      {/* Floating Character */}
      <div className="relative size-32 shrink-0">
        <div className="absolute inset-x-[22%] bottom-0 h-[6%] rounded-[100%] bg-black/35 blur-sm" />
        {agent.knight ? (
          <KnightFigure
            look={agent.knight.look}
            {...(agent.knight.room === undefined ? {} : { room: agent.knight.room })}
            state={attendedKnightState(agent.knight.state, { voice: voice.phase, reminder })}
            gaze={gazeTarget}
            interactive={!dragging}
            className="absolute inset-0 size-full"
          />
        ) : (
          <BotAvatar
            avatar={agent.bot.avatar}
            avatarKey={agent.id}
            className="absolute inset-0 size-full"
            mood={agent.bot.mood}
            interactive={!dragging}
            welcome
            badges={false}
            gazeTarget={gazeTarget}
            liveEvent={petLiveEvent(agent.liveEvent, {
              voice: voice.phase,
              reminder,
            })}
            activity={agent.bot.activity}
          />
        )}
      </div>

      {/* Live status pill */}
      {showStatusPill && !panel && !talking && (
        <div className="pointer-events-none mt-0.5 flex max-w-[168px] items-center gap-1.5 rounded-full bg-[#16171a]/88 px-2.5 py-0.5 text-[11px] text-white shadow-[0_4px_12px_rgb(0_0_0/0.35)] ring-1 ring-white/10 backdrop-blur-md">
          <span
            className={cn("size-1.5 shrink-0 rounded-full", agent.working && "animate-pulse")}
            style={{ background: agent.needsYou ? "#f59e0b" : agent.accentColor }}
          />
          <span className="truncate font-medium">{agent.bot.name}</span>
          {(agent.working || agent.needsYou) && (
            <span className="truncate text-white/65">
              {agent.detail || agent.bot.status}
            </span>
          )}
        </div>
      )}

      {/* Action bar or open panel */}
      <div
        className={cn(
          "pointer-events-none flex shrink-0 flex-col items-center self-start",
          panelOpen ? cn("absolute left-0", placement.above ? "bottom-full mb-1" : "top-33") : "mt-1",
        )}
        style={{ width: controlsWidth, marginLeft: placement.left }}
      >
        {talking ? (
          <div data-stage-hit="true" className={cn(CAPSULE, "w-full gap-1")}>
            <PetButton
              label={gt("Cancel voice note")}
              icon={XIcon}
              onClick={() => onSend({ type: "voice", action: "cancel" })}
            />
            <div className="min-w-0 flex-1 text-xs">
              {voice.phase === "recording" ? (
                <VoiceWaveform level={voice.level} />
              ) : (
                <span className={voice.phase === "error" ? "line-clamp-3" : "text-white/70"}>
                  {voice.phase === "error"
                    ? (voice.error ?? gt("Voice input failed"))
                    : voice.phase === "starting"
                      ? gt("Starting…")
                      : gt("Transcribing…")}
                </span>
              )}
            </div>
            {voice.phase === "recording" && (
              <PetButton
                label={gt("Send voice note")}
                icon={CheckIcon}
                primary
                onClick={() => onSend({ type: "voice", action: "stop" })}
              />
            )}
          </div>
        ) : panel === "approval" && approval?.details ? (
          <section
            data-stage-hit="true"
            data-testid={`stage-panel-${agent.id}`}
            className={cn(FROSTED_CARD, "w-60 space-y-1.5 p-2.5")}
          >
            {problem && (
              <p role="alert" className="max-h-12 overflow-auto text-[11px] text-[#ff9b9b]">
                {problem}
              </p>
            )}
            <ReadThrough key={approval.requestId} onRead={() => setReadApproval(approval.requestId)}>
              <ApprovalText
                text={approval.details.text}
                label={gt("Permission request")}
                className="max-h-none shrink-0 text-[11px] leading-4"
              />
              {approval.details.appName && (
                <p className="text-white/70">{approval.details.appName}</p>
              )}
              {approval.details.reason && (
                <p className="text-white/70">{approval.details.reason}</p>
              )}
              {approval.details.rawInput && (
                <>
                  <p className="text-white/70">{gt("Raw input")}</p>
                  <ApprovalText
                    text={approval.details.rawInput}
                    label={gt("Raw tool input")}
                    className="max-h-none shrink-0 text-[11px] leading-4"
                  />
                </>
              )}
            </ReadThrough>
            {readApproval !== approval.requestId && (
              <p className="text-[11px] leading-4 text-[#ffd479]">
                {gt("Scroll to read all of it.")}
              </p>
            )}
            <div className="flex items-center justify-end gap-1">
              <PetButton
                label={gt("Decline")}
                disabled={busy}
                onClick={() => {
                  const requestId = randomUUID();
                  pendingRef.current = {
                    requestId,
                    kind: "approval",
                    approvalId: approval.requestId,
                  };
                  setBusy(true);
                  onSend({
                    type: "approval",
                    id: agent.id,
                    approvalId: approval.requestId,
                    decision: "decline",
                    requestId,
                  });
                }}
              >
                {gt("Decline")}
              </PetButton>
              <PetButton
                label={gt("Approve")}
                primary
                disabled={busy || readApproval !== approval.requestId}
                onClick={() => {
                  const requestId = randomUUID();
                  pendingRef.current = {
                    requestId,
                    kind: "approval",
                    approvalId: approval.requestId,
                  };
                  setBusy(true);
                  onSend({
                    type: "approval",
                    id: agent.id,
                    approvalId: approval.requestId,
                    decision: "accept",
                    requestId,
                  });
                }}
              >
                {gt("Approve")}
              </PetButton>
            </div>
          </section>
        ) : panel === "question" && question ? (
          <section
            data-stage-hit="true"
            data-testid={`stage-panel-${agent.id}`}
            className={cn(FROSTED_CARD, "w-60 space-y-2 p-2.5")}
          >
            <p className="max-h-20 overflow-y-auto text-xs font-medium text-white">
              {question.ask}
            </p>
            {problem && (
              <p role="alert" className="max-h-8 overflow-auto text-[11px] text-[#ff9b9b]">
                {problem}
              </p>
            )}
            {question.options.length > 0 && (
              <div className="flex max-h-20 flex-wrap gap-1 overflow-y-auto">
                {question.options.map((opt) => (
                  <button
                    key={opt}
                    type="button"
                    disabled={busy}
                    onClick={() => submitAnswer(opt)}
                    className="cursor-pointer rounded-full bg-white/12 px-2.5 py-1 text-[11px] text-white hover:bg-white/22 disabled:opacity-40"
                  >
                    {opt}
                  </button>
                ))}
              </div>
            )}
            <form
              className="flex items-center gap-1"
              onSubmit={(event) => {
                event.preventDefault();
                if (draft.trim()) submitAnswer(draft);
              }}
            >
              <input
                type="text"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                aria-label={gt("Reply")}
                placeholder={gt("Reply…")}
                className="min-w-0 flex-1 rounded-full bg-white/10 px-2.5 py-1 text-xs outline-none placeholder:text-white/45"
              />
              <PetButton type="submit" label={gt("Send")} icon={ArrowUpIcon} primary disabled={busy || !draft.trim()} />
            </form>
          </section>
        ) : panel === "compose" ? (
          <form
            data-stage-hit="true"
            data-testid={`stage-panel-${agent.id}`}
            className={cn(CAPSULE, "w-56 flex-col items-stretch")}
            onSubmit={(event) => {
              event.preventDefault();
              if (draft.trim()) submitMessage(draft);
            }}
          >
            {problem && <p className="px-2 pt-1 text-[11px] text-[#ff9b9b]">{problem}</p>}
            <div className="flex items-end gap-1">
              <textarea
                autoFocus
                rows={1}
                placeholder={gt("Message {name}", { name: agent.bot.name })}
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                  setProblem(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") onOpenPanel(null);
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }}
                className="field-sizing-content max-h-18 min-h-8 min-w-0 flex-1 cursor-text resize-none bg-transparent px-2 py-1.5 text-xs leading-5 outline-none placeholder:text-white/50"
              />
              <PetButton
                type="submit"
                label={gt("Send")}
                icon={ArrowUpIcon}
                primary
                disabled={busy || !draft.trim()}
              />
            </div>
          </form>
        ) : (
          <div
            data-stage-hit={actionsShown ? "true" : undefined}
            data-testid={`stage-actions-${agent.id}`}
            className={cn(
              CAPSULE,
              "transition-[opacity,translate] duration-150",
              !actionsShown && "pointer-events-none translate-y-1 opacity-0",
            )}
          >
            {approval && (
              <PetButton
                label={gt("Review request")}
                icon={ShieldWarningIcon}
                primary
                onClick={() => {
                  if (!approval.details) onSend({ type: "open-agent", id: agent.id });
                  else onOpenPanel("approval");
                }}
              />
            )}
            {!approval && question && (
              <PetButton
                label={gt("Answer question")}
                icon={QuestionIcon}
                primary
                onClick={() => onOpenPanel("question")}
              />
            )}
            <PetButton
              label={gt("Message")}
              icon={KeyboardIcon}
              onClick={() => onOpenPanel("compose")}
            />
            {agent.canSend && (
              <PetButton label={gt("Voice note")} icon={MicrophoneIcon} onClick={onStartVoice} />
            )}
            <PetButton
              label={gt("Open in KingsCode")}
              icon={AppWindowIcon}
              onClick={() => onSend({ type: "open-agent", id: agent.id })}
            />
            {agent.kind === "bot" && (
              <PetButton
                label={agent.pinned ? gt("Unpin") : gt("Pin")}
                icon={agent.pinned ? PushPinSlashIcon : PushPinIcon}
                onClick={() => onSend({ type: "toggle-pin", id: agent.id })}
              />
            )}
            <PetButton
              label={gt("Hide")}
              icon={EyeSlashIcon}
              onClick={() => onSend({ type: "hide-agent", id: agent.id })}
            />
          </div>
        )}
      </div>
    </div>
  );
}

// =================================================================================================
// Legacy Single-Pet Stage (preserves existing single-window pet contract & tests)
// =================================================================================================

function LegacyPetStage({
  snapshot,
  voice,
  transcript,
  lastResult,
  onSend,
}: {
  readonly snapshot: PetSnapshot | null;
  readonly voice: PetVoiceState;
  readonly transcript: { id: number; text: string } | null;
  readonly lastResult: { id: number; requestId: string; error: string | null } | null;
  readonly onSend: (request: PetRequest) => void;
}) {
  const gt = useGT();
  const rootRef = useRef<HTMLElement | null>(null);
  useStageHitRects(rootRef, false, "legacy");
  const [panel, setPanel] = useState<"compose" | "menu" | "approval" | null>(null);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [answered, setAnswered] = useState<string | null>(null);
  const [read, setRead] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [hovered, setHovered] = useState(false);
  const [reminder, setReminder] = useState(0);
  const [draft, setDraft] = useState("");
  const [destination, setDestination] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef<{
    id: string;
    publisherId: string | undefined;
    approval?: true;
  } | null>(null);
  const previousBot = useRef<string | null>(null);
  const voiceRecipient = useRef<string | null>(null);
  const press = useRef<{ x: number; y: number } | null>(null);
  const lastTranscriptId = useRef<number | null>(null);
  const lastResultId = useRef<number | null>(null);

  const bot = snapshot?.bot;
  const watched = snapshot?.mode === "thread" ? snapshot.watchedThread : null;
  const thread = destination === snapshot?.thread?.key ? snapshot?.thread : null;
  const activeThread = watched ?? thread;
  const activeLive = (!watched && thread ? thread.live : snapshot?.live) ?? null;
  const mood = activeThread?.mood ?? bot?.mood;
  const stale = destination !== null && !thread;
  const available = watched ? watched.canSend : destination === null ? snapshot?.canSend : !!thread;
  const approval =
    watched?.approval && watched.approval.requestId !== answered ? watched.approval : null;
  const review =
    panel === "approval" && approval?.requestId === reviewing ? approval?.details : null;
  const recipient = activeThread?.title ?? bot?.name ?? "";
  const recipientKey = `${bot?.id}:${watched?.key ?? destination ?? ""}`;
  const talking = voice.phase !== "idle";
  const interrupted = gt("Delivery unknown. Check the destination before sending again.");
  const unavailable = gt("This knight is unavailable");

  const submit = useCallback(
    (text: string) => {
      if (!bot || pending.current) return;
      if (!available) {
        setPanel("compose");
        setProblem(stale ? null : unavailable);
        return;
      }
      const requestId = randomUUID();
      pending.current = { id: requestId, publisherId: snapshot?.publisherId };
      setBusy(true);
      setProblem(null);
      onSend({ type: "send", id: bot.id, threadKey: watched?.key ?? destination, text, requestId });
    },
    [bot, available, stale, unavailable, snapshot?.publisherId, watched?.key, destination, onSend],
  );

  function answer(decision: PetApprovalAnswer["decision"]) {
    if (!bot || !review || !approval || pending.current) return;
    const requestId = randomUUID();
    pending.current = { id: requestId, publisherId: snapshot?.publisherId, approval: true };
    setBusy(true);
    setRefusal(null);
    onSend({ type: "approval", id: bot.id, approvalId: approval.requestId, decision, requestId });
  }

  useEffect(() => {
    if (!snapshot) return;
    const identity =
      snapshot.mode === "thread"
        ? "thread:" + snapshot.watchedThread?.key
        : snapshot.bot && "bot:" + snapshot.bot.id;
    if (identity && previousBot.current && previousBot.current !== identity) {
      setDraft("");
      setDestination(null);
      setProblem(null);
      pending.current = null;
      setBusy(false);
    } else if (pending.current && pending.current.publisherId !== snapshot.publisherId) {
      const { approval: wasApproval } = pending.current;
      pending.current = null;
      setBusy(false);
      if (wasApproval) setPanel(null);
      else {
        setProblem(interrupted);
        setPanel("compose");
      }
    }
    if (identity) previousBot.current = identity;
  }, [snapshot, interrupted]);

  useEffect(() => {
    if (!transcript || transcript.id === lastTranscriptId.current) return;
    lastTranscriptId.current = transcript.id;
    const text = [draft.trim(), transcript.text].filter(Boolean).join(" ");
    setDraft(text);
    if (voiceRecipient.current === recipientKey) submit(text);
    else setPanel("compose");
  }, [transcript, draft, recipientKey, submit]);

  useEffect(() => {
    if (!lastResult || lastResult.id === lastResultId.current) return;
    if (!pending.current || lastResult.requestId !== pending.current.id) return;
    lastResultId.current = lastResult.id;
    const { approval: wasApproval } = pending.current;
    pending.current = null;
    setBusy(false);
    if (wasApproval) {
      if (lastResult.error === null) {
        setAnswered(reviewing);
        setPanel(null);
      } else setRefusal(lastResult.error);
    } else if (lastResult.error === null) {
      setDraft("");
      setPanel(null);
    } else {
      setProblem(lastResult.error);
      setPanel("compose");
    }
  }, [lastResult, reviewing]);

  const open = panel === "approval" ? !!review : panel !== null;
  const resting = !hovered && !open && !talking;
  useEffect(() => {
    if (!CLICKS_FALL_THROUGH) return;
    const apply = () =>
      void getCurrentWindow()
        .setIgnoreCursorEvents(resting)
        .catch(() => undefined);
    const left = () => {
      setHovered(false);
      apply();
    };
    apply();
    window.addEventListener("kingscode:cursor-left", left);
    return () => window.removeEventListener("kingscode:cursor-left", left);
  }, [resting]);

  useEffect(() => {
    if (panel === null) return;
    const close = () => setPanel(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("blur", close);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [panel]);

  const waiting = mood === "needs-you";
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => setReminder((count) => count + 1), REMINDER_MS);
    return () => window.clearInterval(timer);
  }, [waiting]);

  function startDragging() {
    press.current = null;
    void getCurrentWindow()
      .startDragging()
      .catch(() => undefined);
  }

  return (
    <main
      ref={rootRef}
      className="relative flex h-dvh cursor-grab select-none flex-col items-center overflow-hidden active:cursor-grabbing"
      aria-label={bot?.name}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => {
        press.current = null;
        setHovered(false);
        if (panel === "menu") setPanel(null);
      }}
      onPointerDown={(event) => {
        if (event.button === 0) press.current = { x: event.clientX, y: event.clientY };
      }}
      onPointerMove={(event) => {
        if (!hovered) setHovered(true);
        const start = press.current;
        if (!start || event.buttons !== 1) return;
        if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < DRAG_THRESHOLD_PX)
          return;
        startDragging();
      }}
      onPointerUp={() => {
        press.current = null;
      }}
      onPointerCancel={() => {
        press.current = null;
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        if (!talking) setPanel("menu");
      }}
    >
      <p role="status" className="sr-only">
        {bot
          ? [recipient, activeThread?.status ?? bot.status].join(" · ")
          : gt("Connecting to KingsCode…")}
      </p>
      {bot && mood && (
        <>
          <div
            data-stage-hit="true"
            className="relative size-36 shrink-0 cursor-default"
            onPointerDown={(event) => {
              press.current = null;
              event.stopPropagation();
            }}
          >
            <div className="absolute inset-x-[22%] bottom-0 h-[6%] rounded-[100%] bg-black/30 blur-sm" />
            <BotAvatar
              avatar={bot.avatar}
              avatarKey="desktop-pet"
              className="absolute inset-0 size-full"
              mood={mood}
              interactive
              welcome
              badges={false}
              liveEvent={petLiveEvent(activeLive, {
                voice: voice.phase,
                reminder: waiting ? reminder : 0,
              })}
              activity={!watched && thread ? undefined : bot.activity}
            />
          </div>
          <div
            className="pointer-events-none absolute inset-x-1 bottom-1.5 flex cursor-default flex-col items-center"
            onPointerDown={(event) => event.stopPropagation()}
          >
            {talking ? (
              <div data-stage-hit="true" className={cn(CAPSULE, "w-full gap-1.5")}>
                <PetButton
                  label={voice.phase === "error" ? gt("Dismiss") : gt("Cancel voice note")}
                  icon={XIcon}
                  onClick={() => onSend({ type: "voice", action: "cancel" })}
                />
                <div role="status" className="flex min-w-0 flex-1 items-center text-xs">
                  {voice.phase === "recording" ? (
                    <span className="flex min-w-0 flex-1 [&_div_span]:bg-white">
                      <span className="sr-only">{gt("Recording")}</span>
                      <VoiceWaveform level={voice.level} />
                    </span>
                  ) : (
                    <span
                      className={
                        voice.phase === "error" ? "line-clamp-3 py-1 pr-2" : "text-white/70"
                      }
                    >
                      {voice.phase === "error"
                        ? (voice.error ?? gt("Voice input failed"))
                        : voice.phase === "starting"
                          ? gt("Starting…")
                          : gt("Transcribing…")}
                    </span>
                  )}
                </div>
                {voice.phase === "recording" && (
                  <PetButton
                    label={gt("Send voice note")}
                    icon={CheckIcon}
                    primary
                    onClick={() => onSend({ type: "voice", action: "stop" })}
                  />
                )}
              </div>
            ) : review ? (
              <section
                data-stage-hit="true"
                aria-label={gt("Approval needed")}
                className={cn(
                  CAPSULE,
                  "w-full flex-col items-stretch gap-1 [--foreground:#fff] [--ring:#fff] [--warning-foreground:#ffd479] [--warning-surface:#4d3b10]",
                )}
              >
                {refusal && (
                  <p
                    role="alert"
                    className="max-h-8 overflow-auto px-2 pt-1 text-[11px] leading-4 text-[#ff9b9b] [overflow-wrap:anywhere]"
                  >
                    {refusal}
                  </p>
                )}
                <ReadThrough key={approval?.requestId} onRead={() => setRead(reviewing)}>
                  <ApprovalText
                    text={review.text}
                    label={gt("Permission request")}
                    className="max-h-none shrink-0 text-[11px] leading-4"
                  />
                  {review.appName && <p className="text-white/70">{review.appName}</p>}
                  {review.reason && <p className="text-white/70">{review.reason}</p>}
                  {review.rawInput && (
                    <>
                      <p className="text-white/70">{gt("Raw input")}</p>
                      <ApprovalText
                        text={review.rawInput}
                        label={gt("Raw tool input")}
                        className="max-h-none shrink-0 text-[11px] leading-4"
                      />
                    </>
                  )}
                </ReadThrough>
                {read !== reviewing && (
                  <p className="px-2 text-[11px] leading-4 text-warning-foreground">
                    {gt("Scroll to read all of it.")}
                  </p>
                )}
                <div className="flex items-center gap-0.5">
                  <PetButton
                    label={gt("Open KingsCode")}
                    icon={AppWindowIcon}
                    onClick={() => onSend({ type: "open" })}
                  />
                  <span className="flex-1" />
                  <PetButton
                    label={gt("Decline", { $context: "verb, response to an approval request" })}
                    disabled={busy}
                    onClick={() => answer("decline")}
                  >
                    {gt("Decline", { $context: "verb, response to an approval request" })}
                  </PetButton>
                  <PetButton
                    label={gt("Approve", { $context: "verb, response to an approval request" })}
                    primary
                    disabled={busy || read !== reviewing}
                    onClick={() => answer("accept")}
                  >
                    {gt("Approve", { $context: "verb, response to an approval request" })}
                  </PetButton>
                </div>
              </section>
            ) : panel === "compose" ? (
              <form
                data-stage-hit="true"
                className={cn(CAPSULE, "w-full cursor-default flex-col items-stretch")}
                onSubmit={(event) => {
                  event.preventDefault();
                  if (draft.trim() && available) submit(draft.trim());
                }}
              >
                {(problem || stale) && (
                  <p
                    role="alert"
                    className="max-h-12 overflow-auto px-2 pt-1 text-[11px] leading-4 text-[#ff9b9b] [overflow-wrap:anywhere]"
                  >
                    {[problem, stale && gt("Chat changed. Choose a destination.")]
                      .filter(Boolean)
                      .join(" ")}
                  </p>
                )}
                <div className="flex items-end gap-1">
                  {!watched && (snapshot?.thread || stale) && (
                    <label className="relative grid size-8 shrink-0 place-items-center rounded-full text-white/70 focus-within:bg-white/15 hover:bg-white/10 hover:text-white">
                      <ChatsIcon aria-hidden className="size-4" />
                      <select
                        aria-label={gt("Send to")}
                        className="absolute inset-0 cursor-pointer bg-[#1b1c1f] opacity-0"
                        disabled={busy}
                        value={destination ?? ""}
                        onChange={(event) => {
                          setDestination(event.target.value || null);
                          setProblem(null);
                        }}
                      >
                        <option value="">{gt("New task for {name}", { name: bot.name })}</option>
                        {stale && (
                          <option disabled value={destination ?? ""}>
                            {gt("Choose a destination")}
                          </option>
                        )}
                        {snapshot?.thread && (
                          <option value={snapshot.thread.key}>
                            {gt("Chat · {title}", { title: snapshot.thread.title })}
                          </option>
                        )}
                      </select>
                    </label>
                  )}
                  <textarea
                    autoFocus
                    rows={1}
                    aria-label={gt("Message")}
                    placeholder={gt("Message {name}", { name: recipient })}
                    readOnly={busy}
                    className="field-sizing-content max-h-18 min-h-8 min-w-0 flex-1 cursor-text resize-none bg-transparent px-2 py-1.5 text-[13px] leading-5 outline-none placeholder:truncate placeholder:text-white/50"
                    value={draft}
                    onChange={(event) => {
                      setDraft(event.target.value);
                      setProblem(null);
                    }}
                    onKeyDown={(event) => {
                      if (
                        event.key === "Enter" &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        event.currentTarget.form?.requestSubmit();
                      }
                    }}
                  />
                  <PetButton
                    type="submit"
                    label={busy ? gt("Sending…") : gt("Send")}
                    icon={ArrowUpIcon}
                    primary
                    disabled={busy || !draft.trim() || !available}
                  />
                </div>
              </form>
            ) : panel === "menu" ? (
              <div data-stage-hit="true" className={CAPSULE}>
                <PetButton
                  label={gt("Hide")}
                  icon={EyeSlashIcon}
                  onClick={() => {
                    setPanel(null);
                    onSend({ type: "hide" });
                  }}
                >
                  {gt("Hide")}
                </PetButton>
              </div>
            ) : (
              <div
                data-stage-hit="true"
                data-testid="pet-actions"
                className={cn(
                  CAPSULE,
                  "transition-[opacity,translate] duration-150 ease-out focus-within:translate-y-0 focus-within:opacity-100 motion-reduce:transition-none",
                  !hovered && "translate-y-1 opacity-0",
                )}
              >
                <span
                  title={gt("Drag to move")}
                  className="grid size-8 shrink-0 cursor-grab touch-none place-items-center rounded-full text-white/80 hover:bg-white/12 hover:text-white active:cursor-grabbing"
                  onPointerDown={(event) => {
                    if (event.button !== 0) return;
                    event.preventDefault();
                    startDragging();
                  }}
                >
                  <ArrowsOutCardinalIcon aria-hidden className="size-4" />
                </span>
                {approval && (
                  <PetButton
                    label={gt("Review request")}
                    icon={ShieldWarningIcon}
                    primary
                    disabled={busy}
                    onClick={() => {
                      if (!approval.details) return onSend({ type: "open" });
                      setReviewing(approval.requestId);
                      setRead(null);
                      setRefusal(null);
                      setPanel("approval");
                    }}
                  >
                    {gt("Review")}
                  </PetButton>
                )}
                <PetButton
                  label={gt("Type a message")}
                  icon={KeyboardIcon}
                  onClick={() => setPanel("compose")}
                />
                <PetButton
                  label={gt("Send a voice note")}
                  icon={MicrophoneIcon}
                  disabled={busy || !available}
                  onClick={() => {
                    voiceRecipient.current = recipientKey;
                    onSend({ type: "voice", action: "start" });
                  }}
                />
                <PetButton
                  label={gt("Open KingsCode")}
                  icon={AppWindowIcon}
                  onClick={() => onSend({ type: "open" })}
                />
              </div>
            )}
          </div>
        </>
      )}
    </main>
  );
}

/** A scrolling box that tells when its last line has been in view. */
function ReadThrough({
  onRead,
  children,
}: {
  readonly onRead: () => void;
  readonly children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const check = useEffectEvent(() => {
    const element = box.current;
    if (element && element.scrollTop + element.clientHeight >= element.scrollHeight - 1) onRead();
  });
  useEffect(() => {
    if (box.current) return observeResize(box.current, () => check());
  }, []);
  return (
    <div
      ref={box}
      data-testid="pet-request"
      className="flex max-h-24 select-text flex-col gap-1 overflow-auto px-2 pt-1 text-[11px] leading-4 [overflow-wrap:anywhere] [scrollbar-width:thin]"
      onScroll={() => check()}
    >
      {children}
    </div>
  );
}

function PetButton({
  label,
  icon: Icon,
  primary = false,
  type = "button",
  disabled = false,
  onClick,
  children,
}: {
  readonly label: string;
  readonly icon?: PhosphorIcon;
  readonly primary?: boolean;
  readonly type?: "button" | "submit";
  readonly disabled?: boolean;
  readonly onClick?: () => void;
  readonly children?: ReactNode;
}) {
  return (
    <button
      type={type}
      aria-label={label}
      title={children ? undefined : label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex h-8 min-w-8 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-full text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-white/70 disabled:cursor-default disabled:opacity-40",
        primary
          ? "bg-white text-black enabled:hover:bg-white/85"
          : "text-white/80 enabled:hover:bg-white/12 enabled:hover:text-white",
        children && "px-3",
      )}
    >
      {Icon && <Icon aria-hidden className="size-4" />}
      {children}
    </button>
  );
}
