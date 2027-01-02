/**
 * Pure protocol, geometry, snapping, and peer-collaboration helpers for the shared transparent
 * multi-agent desktop stage. Kept free of React and Tauri so it can be unit-tested directly.
 */
import type { BotItem, BotMessageKind } from "@kingscode/protocol";
import type { KnightLook, KnightRoom } from "../knights/knightLook.logic";
import type { KnightState } from "../knights/knightState.logic";
import type { KingsBotEvent } from "./kingsBotEvents";
import type { CompanionBot } from "./companion";
import type { PetApproval, PetRequest, PetVoiceAction, PetWatchedThread } from "./botPet.logic";
import type { PetThread } from "./PetThreadContext";

/** Maximum floating agents rendered simultaneously on-stage (keeps WebGL contexts <= 6 of 8). */
export const MAX_STAGE_VISIBLE_AGENTS = 6;

/** Logical footprint of one floating agent card on the stage. */
export const STAGE_AGENT_WIDTH = 160;
export const STAGE_AGENT_HEIGHT = 172;
export const STAGE_MARGIN = 16;
export const STAGE_GAP = 14;
export const STAGE_DOCK_RESERVE_Y = 58;
export const STAGE_SNAP_THRESHOLD_PX = 12;

/** How long a peer collaboration arc and gaze remain visually active after its timestamp. */
export const PEER_LINK_DURATION_MS = 12_000;

export interface StagePosition {
  readonly x: number;
  readonly y: number;
}

export interface StageViewport {
  readonly width: number;
  readonly height: number;
}

export interface StageHitRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface StageKnightView {
  readonly look: KnightLook;
  /** Its kind of work, which decides the tools it uses. */
  readonly room?: KnightRoom;
  readonly state: KnightState;
}

export interface StageAgent {
  readonly id: string;
  readonly kind: "bot" | "thread";
  readonly bot: CompanionBot;
  /** How a specialist appears. Without it this is KingsBot, watching over a chat of KingsCode's own. */
  readonly knight?: StageKnightView;
  readonly purpose?: string | null;
  readonly accentColor: string;
  readonly pinned: boolean;
  readonly working: boolean;
  readonly needsYou: boolean;
  readonly celebrating: boolean;
  readonly runId?: string | null;
  readonly liveEvent: KingsBotEvent | null;
  readonly detail: string | null;
  readonly canSend: boolean;
  readonly thread?: PetThread | null;
  readonly watchedThread?: PetWatchedThread | null;
  readonly approval?: PetApproval | null;
  readonly pendingQuestion?: BotItem | null;
}

export interface StagePeerActivity {
  readonly id: string;
  readonly fromBotId: string;
  readonly fromBotName: string;
  readonly toBotId: string;
  readonly toBotName: string;
  readonly kind: BotMessageKind;
  readonly summary: string;
  readonly createdAtMs: number;
}

export interface StageSnapshot {
  readonly type: "stage-snapshot";
  readonly publisherId: string;
  readonly agents: ReadonlyArray<StageAgent>;
  readonly hiddenAgents: ReadonlyArray<StageAgent>;
  readonly peerActivities: ReadonlyArray<StagePeerActivity>;
  readonly positions: Readonly<Record<string, StagePosition>>;
  readonly zenMode: boolean;
  readonly autoFloat: boolean;
}

export type StageRequest =
  | PetRequest
  | { readonly type: "hide-agent"; readonly id: string }
  | { readonly type: "show-agent"; readonly id: string }
  | { readonly type: "show-all" }
  | { readonly type: "set-zen"; readonly enabled: boolean }
  | { readonly type: "toggle-pin"; readonly id: string }
  | { readonly type: "move-agent"; readonly id: string; readonly x: number; readonly y: number }
  | { readonly type: "open-agent"; readonly id: string }
  | {
      readonly type: "answer-item";
      readonly botId: string;
      readonly itemId: string;
      readonly answer: string;
      readonly requestId: string;
    }
  | { readonly type: "voice-agent"; readonly botId: string; readonly action: PetVoiceAction };

/**
 * Splits agents into the ones on stage and the ones in the dock. At most
 * {@link MAX_STAGE_VISIBLE_AGENTS} fit; `shownFirst` are the ones the user asked to see, newest
 * first, so they take a place from the others.
 */
export function splitStageAgents<T extends { readonly id: string }>(
  agents: ReadonlyArray<T>,
  options: {
    readonly zenMode: boolean;
    readonly hiddenIds: ReadonlySet<string>;
    readonly shownFirst: ReadonlyArray<string>;
  },
): { readonly visible: ReadonlyArray<T>; readonly hidden: ReadonlyArray<T> } {
  const rank = (agent: T) => {
    const index = options.shownFirst.indexOf(agent.id);
    return index === -1 ? options.shownFirst.length : index;
  };
  const chosen = new Set(
    options.zenMode
      ? []
      : agents
          .filter((agent) => !options.hiddenIds.has(agent.id))
          .toSorted((a, b) => rank(a) - rank(b))
          .slice(0, MAX_STAGE_VISIBLE_AGENTS)
          .map((agent) => agent.id),
  );
  return {
    visible: agents.filter((agent) => chosen.has(agent.id)),
    hidden: agents.filter((agent) => !chosen.has(agent.id)),
  };
}

/** Space kept between an agent's open panel and the edge of the stage. */
const STAGE_PANEL_EDGE = 8;

/**
 * Where an agent's controls go: `left` relative to the agent, so they stay inside the stage's
 * sides, and whether they open above it because the space below is too short.
 */
export function placeStagePanel(
  pos: StagePosition,
  viewport: StageViewport,
  panel: { readonly width: number; readonly height: number; readonly top: number },
): { readonly left: number; readonly above: boolean } {
  const centered = pos.x + (STAGE_AGENT_WIDTH - panel.width) / 2;
  const maxLeft = Math.max(STAGE_PANEL_EDGE, viewport.width - panel.width - STAGE_PANEL_EDGE);
  const left = Math.min(maxLeft, Math.max(STAGE_PANEL_EDGE, centered));
  const below = viewport.height - (pos.y + panel.top);
  return { left: left - pos.x, above: below < panel.height && pos.y > below };
}

export function clampStagePosition(pos: StagePosition, viewport: StageViewport): StagePosition {
  const maxX = Math.max(STAGE_MARGIN, viewport.width - STAGE_AGENT_WIDTH - STAGE_MARGIN);
  const maxY = Math.max(
    STAGE_MARGIN,
    viewport.height - STAGE_AGENT_HEIGHT - STAGE_MARGIN - STAGE_DOCK_RESERVE_Y,
  );
  return {
    x: Math.round(Math.max(STAGE_MARGIN, Math.min(maxX, Number.isFinite(pos.x) ? pos.x : maxX))),
    y: Math.round(Math.max(STAGE_MARGIN, Math.min(maxY, Number.isFinite(pos.y) ? pos.y : maxY))),
  };
}

function overlaps(a: StagePosition, b: StagePosition): boolean {
  return (
    Math.abs(a.x - b.x) < STAGE_AGENT_WIDTH - 12 && Math.abs(a.y - b.y) < STAGE_AGENT_HEIGHT - 12
  );
}

/**
 * Places a newly surfaced agent cleanly along the bottom-right shelf, flowing right-to-left and
 * wrapping upward if the shelf fills, skipping any slot occupied by an already-placed agent.
 */
export function computeDefaultStagePosition(
  index: number,
  viewport: StageViewport,
  existingPositions: ReadonlyArray<StagePosition> = [],
): StagePosition {
  const strideX = STAGE_AGENT_WIDTH + STAGE_GAP;
  const strideY = STAGE_AGENT_HEIGHT + STAGE_GAP;
  const usableWidth = Math.max(STAGE_AGENT_WIDTH, viewport.width - STAGE_MARGIN * 2);
  const cols = Math.max(1, Math.floor((usableWidth + STAGE_GAP) / strideX));
  const baseRight = viewport.width - STAGE_MARGIN - STAGE_AGENT_WIDTH;
  const baseBottom =
    viewport.height - STAGE_MARGIN - STAGE_DOCK_RESERVE_Y - STAGE_AGENT_HEIGHT;

  for (let offset = 0; offset < 32; offset += 1) {
    const slot = index + offset;
    const col = slot % cols;
    const row = Math.floor(slot / cols);
    const candidate = clampStagePosition(
      { x: baseRight - col * strideX, y: baseBottom - row * strideY },
      viewport,
    );
    if (!existingPositions.some((other) => overlaps(candidate, other))) {
      return candidate;
    }
  }
  return clampStagePosition({ x: baseRight - (index % cols) * strideX, y: baseBottom }, viewport);
}

/** Gently snaps a dragged position to screen margins or sibling baselines within threshold. */
export function snapStagePosition(
  pos: StagePosition,
  others: ReadonlyArray<StagePosition>,
  viewport: StageViewport,
  threshold = STAGE_SNAP_THRESHOLD_PX,
): StagePosition {
  let { x, y } = pos;
  const rightEdge = viewport.width - STAGE_AGENT_WIDTH - STAGE_MARGIN;
  const bottomEdge =
    viewport.height - STAGE_AGENT_HEIGHT - STAGE_MARGIN - STAGE_DOCK_RESERVE_Y;

  if (Math.abs(x - STAGE_MARGIN) <= threshold) x = STAGE_MARGIN;
  else if (Math.abs(x - rightEdge) <= threshold) x = rightEdge;

  if (Math.abs(y - STAGE_MARGIN) <= threshold) y = STAGE_MARGIN;
  else if (Math.abs(y - bottomEdge) <= threshold) y = bottomEdge;

  for (const other of others) {
    if (Math.abs(x - other.x) <= threshold) x = other.x;
    if (Math.abs(y - other.y) <= threshold) y = other.y;
  }
  return clampStagePosition({ x, y }, viewport);
}

/** Normalized gaze vector in [-1, 1] pointing from one agent toward another on screen. */
export function computePeerGazeVector(
  fromPos: StagePosition,
  toPos: StagePosition,
): { readonly x: number; readonly y: number } {
  const dx = toPos.x - fromPos.x;
  const dy = toPos.y - fromPos.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 1) return { x: 0, y: 0 };
  return {
    x: Math.max(-1, Math.min(1, dx / dist)),
    y: Math.max(-1, Math.min(1, dy / dist)),
  };
}

/** From a character's top edge to its middle, where the line to its partner starts. */
const LINK_START_Y = 68;
/** How far the label stays above the higher of the two, clear of plumes and crowns. */
const LINK_LABEL_GAP = 14;

/** The line between two that work together, and the label on top of its bow. */
export function peerLinkShape(
  from: StagePosition,
  to: StagePosition,
): { readonly path: string; readonly label: StagePosition } {
  const [x1, y1] = [from.x + STAGE_AGENT_WIDTH / 2, from.y + LINK_START_Y];
  const [x2, y2] = [to.x + STAGE_AGENT_WIDTH / 2, to.y + LINK_START_Y];
  const x = (x1 + x2) / 2;
  const bow = Math.max(LINK_START_Y + LINK_LABEL_GAP, Math.hypot(x2 - x1, y2 - y1) * 0.11);
  const y = Math.max(STAGE_MARGIN, Math.min(y1, y2) - bow);
  // The middle of the curve lies halfway between its ends and its control point.
  const pull = 2 * y - (y1 + y2) / 2;
  return { path: `M ${x1} ${y1} Q ${x} ${pull} ${x2} ${y2}`, label: { x, y } };
}

/** Active collaboration links (< 12s old) where both sender and receiver are visible on stage. */
export function activePeerLinks(
  activities: ReadonlyArray<StagePeerActivity>,
  visibleIds: ReadonlySet<string>,
  nowMs: number,
  durationMs = PEER_LINK_DURATION_MS,
): ReadonlyArray<StagePeerActivity> {
  const seenPairs = new Set<string>();
  const result: StagePeerActivity[] = [];
  for (const activity of activities) {
    if (nowMs - activity.createdAtMs > durationMs || activity.createdAtMs > nowMs + 5_000) {
      continue;
    }
    if (!visibleIds.has(activity.fromBotId) || !visibleIds.has(activity.toBotId)) {
      continue;
    }
    if (activity.fromBotId === activity.toBotId) continue;
    const pairKey = [activity.fromBotId, activity.toBotId].sort().join(":");
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    result.push(activity);
  }
  return result;
}

export function isStageSnapshot(data: unknown): data is StageSnapshot {
  return (
    typeof data === "object" &&
    data !== null &&
    "type" in data &&
    data.type === "stage-snapshot" &&
    "publisherId" in data &&
    typeof data.publisherId === "string" &&
    "agents" in data &&
    Array.isArray(data.agents) &&
    "hiddenAgents" in data &&
    Array.isArray(data.hiddenAgents) &&
    "peerActivities" in data &&
    Array.isArray(data.peerActivities) &&
    "positions" in data &&
    typeof data.positions === "object" &&
    data.positions !== null
  );
}

export function isStageRequest(data: unknown): data is StageRequest {
  if (typeof data !== "object" || data === null || !("type" in data)) return false;
  switch (data.type) {
    case "hide-agent":
    case "show-agent":
    case "toggle-pin":
    case "open-agent":
      return "id" in data && typeof data.id === "string" && data.id.length > 0;
    case "show-all":
      return true;
    case "set-zen":
      return "enabled" in data && typeof data.enabled === "boolean";
    case "move-agent":
      return (
        "id" in data &&
        typeof data.id === "string" &&
        "x" in data &&
        typeof data.x === "number" &&
        Number.isFinite(data.x) &&
        "y" in data &&
        typeof data.y === "number" &&
        Number.isFinite(data.y)
      );
    case "answer-item":
      return (
        "botId" in data &&
        typeof data.botId === "string" &&
        "itemId" in data &&
        typeof data.itemId === "string" &&
        "answer" in data &&
        typeof data.answer === "string" &&
        data.answer.trim().length > 0 &&
        "requestId" in data &&
        typeof data.requestId === "string"
      );
    case "voice-agent":
      return (
        "botId" in data &&
        typeof data.botId === "string" &&
        "action" in data &&
        (data.action === "start" || data.action === "stop" || data.action === "cancel")
      );
    default:
      return false;
  }
}
