import { describe, expect, it } from "vite-plus/test";
import {
  activePeerLinks,
  clampStagePosition,
  computeDefaultStagePosition,
  computePeerGazeVector,
  isStageRequest,
  isStageSnapshot,
  MAX_STAGE_VISIBLE_AGENTS,
  PEER_LINK_DURATION_MS,
  peerLinkShape,
  placeStagePanel,
  snapStagePosition,
  splitStageAgents,
  STAGE_AGENT_HEIGHT,
  STAGE_AGENT_WIDTH,
  STAGE_DOCK_RESERVE_Y,
  STAGE_MARGIN,
  type StagePeerActivity,
} from "./botStage.logic";

const VIEWPORT = { width: 1440, height: 900 };

describe("stage positioning", () => {
  it("clamps agents cleanly inside the viewport above the dock pill", () => {
    const clamped = clampStagePosition({ x: 9999, y: -50 }, VIEWPORT);
    expect(clamped.x).toBe(VIEWPORT.width - STAGE_AGENT_WIDTH - STAGE_MARGIN);
    expect(clamped.y).toBe(STAGE_MARGIN);

    const bottom = clampStagePosition({ x: 5, y: 9999 }, VIEWPORT);
    expect(bottom.x).toBe(STAGE_MARGIN);
    expect(bottom.y).toBe(
      VIEWPORT.height - STAGE_AGENT_HEIGHT - STAGE_MARGIN - STAGE_DOCK_RESERVE_Y,
    );
  });

  it("places multiple agents along the bottom-right shelf without overlapping", () => {
    const first = computeDefaultStagePosition(0, VIEWPORT, []);
    const second = computeDefaultStagePosition(1, VIEWPORT, [first]);
    expect(second.x).toBeLessThan(first.x);
    expect(Math.abs(second.x - first.x)).toBeGreaterThanOrEqual(STAGE_AGENT_WIDTH);
    expect(second.y).toBe(first.y);
  });

  it("snaps dragged agents to screen margins and sibling baselines", () => {
    const sibling = { x: 800, y: 600 };
    const snapped = snapStagePosition({ x: 808, y: 593 }, [sibling], VIEWPORT);
    expect(snapped).toEqual({ x: 800, y: 600 });

    const edge = snapStagePosition({ x: STAGE_MARGIN + 6, y: STAGE_MARGIN + 5 }, [], VIEWPORT);
    expect(edge).toEqual({ x: STAGE_MARGIN, y: STAGE_MARGIN });
  });
});

describe("panel placement", () => {
  const panel = { width: 240, height: 236, top: 128 };

  it("opens above an agent on the bottom shelf and below one near the top", () => {
    const shelf = computeDefaultStagePosition(0, VIEWPORT, []);
    expect(placeStagePanel(shelf, VIEWPORT, panel).above).toBe(true);
    expect(placeStagePanel({ x: 400, y: STAGE_MARGIN }, VIEWPORT, panel).above).toBe(false);
  });

  it("stays inside the sides of the stage", () => {
    for (const x of [STAGE_MARGIN, 600, VIEWPORT.width - STAGE_AGENT_WIDTH - STAGE_MARGIN]) {
      const left = x + placeStagePanel({ x, y: 300 }, VIEWPORT, panel).left;
      expect(left).toBeGreaterThanOrEqual(0);
      expect(left + panel.width).toBeLessThanOrEqual(VIEWPORT.width);
    }
  });
});

describe("agents on stage", () => {
  const agents = Array.from({ length: MAX_STAGE_VISIBLE_AGENTS + 1 }, (_, i) => ({ id: `a${i}` }));
  const overflow = `a${MAX_STAGE_VISIBLE_AGENTS}`;
  const none = { zenMode: false, hiddenIds: new Set<string>(), shownFirst: [] };
  const ids = (list: ReadonlyArray<{ id: string }>) => list.map((agent) => agent.id);

  it("gives an agent the user shows a place on a full stage", () => {
    expect(ids(splitStageAgents(agents, none).hidden)).toEqual([overflow]);
    const shown = splitStageAgents(agents, { ...none, shownFirst: [overflow] });
    expect(ids(shown.visible)).toContain(overflow);
    expect(shown.visible).toHaveLength(MAX_STAGE_VISIBLE_AGENTS);
    expect(shown.hidden).toHaveLength(1);
  });

  it("keeps hidden agents and zen mode off the stage", () => {
    const hidden = splitStageAgents(agents, { ...none, hiddenIds: new Set(["a0"]) });
    expect(ids(hidden.hidden)).toEqual(["a0"]);
    expect(splitStageAgents(agents, { ...none, zenMode: true }).visible).toEqual([]);
  });
});

describe("peer gaze and active links", () => {
  it("computes normalized gaze vectors between floating agents", () => {
    expect(computePeerGazeVector({ x: 100, y: 100 }, { x: 300, y: 100 })).toEqual({ x: 1, y: 0 });
    expect(computePeerGazeVector({ x: 300, y: 100 }, { x: 100, y: 100 })).toEqual({ x: -1, y: 0 });
    expect(computePeerGazeVector({ x: 100, y: 100 }, { x: 100, y: 100 })).toEqual({ x: 0, y: 0 });
  });

  it("filters recent peer links to visible agents and deduplicates pairs", () => {
    const now = 100_000;
    const base: Omit<StagePeerActivity, "id" | "createdAtMs"> = {
      fromBotId: "a",
      fromBotName: "Researcher",
      toBotId: "b",
      toBotName: "Designer",
      kind: "handoff",
      summary: "Sent findings",
    };
    const activities: StagePeerActivity[] = [
      { ...base, id: "1", createdAtMs: now - 1_000 },
      { ...base, id: "2", createdAtMs: now - 2_000, fromBotId: "b", toBotId: "a" },
      { ...base, id: "3", createdAtMs: now - PEER_LINK_DURATION_MS - 1_000, toBotId: "c" },
      { ...base, id: "4", createdAtMs: now - 500, toBotId: "hidden" },
    ];
    const visible = new Set(["a", "b", "c"]);
    const active = activePeerLinks(activities, visible, now);
    expect(active.map((item) => item.id)).toEqual(["1"]);
  });
});

describe("stage protocol validators", () => {
  it("validates stage requests strictly", () => {
    expect(isStageRequest({ type: "hide-agent", id: "b1" })).toBe(true);
    expect(isStageRequest({ type: "show-agent", id: "b1" })).toBe(true);
    expect(isStageRequest({ type: "show-all" })).toBe(true);
    expect(isStageRequest({ type: "set-zen", enabled: true })).toBe(true);
    expect(isStageRequest({ type: "toggle-pin", id: "b1" })).toBe(true);
    expect(isStageRequest({ type: "move-agent", id: "b1", x: 10, y: 20 })).toBe(true);
    expect(isStageRequest({ type: "move-agent", id: "b1", x: Number.NaN, y: 20 })).toBe(false);
    expect(
      isStageRequest({
        type: "answer-item",
        botId: "b1",
        itemId: "i1",
        answer: "Option A",
        requestId: "r1",
      }),
    ).toBe(true);
    expect(isStageRequest({ type: "voice-agent", botId: "b1", action: "start" })).toBe(true);
    expect(isStageRequest({ type: "unknown" })).toBe(false);
  });

  it("validates stage snapshots", () => {
    expect(
      isStageSnapshot({
        type: "stage-snapshot",
        publisherId: "pub",
        agents: [],
        hiddenAgents: [],
        peerActivities: [],
        positions: {},
        zenMode: false,
        autoFloat: true,
      }),
    ).toBe(true);
    expect(isStageSnapshot({ type: "snapshot", bot: null })).toBe(false);
  });
});

describe("peerLinkShape", () => {
  it("keeps the label above both characters", () => {
    for (const to of [
      { x: 180, y: 400 },
      { x: 1500, y: 700 },
    ]) {
      expect(peerLinkShape({ x: 0, y: 400 }, to).label.y).toBeLessThan(400);
    }
  });

  it("keeps the label on the screen when they stand at its top", () => {
    expect(peerLinkShape({ x: 0, y: 0 }, { x: 180, y: 0 }).label.y).toBeGreaterThan(0);
  });
});
