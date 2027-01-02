import type { Bot, BotRun } from "@kingscode/protocol";
import { act, createContext, use } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  BotDirectoryProvider,
  useBotCatalog,
  useBotDirectory,
  useBotPetControls,
} from "./BotDirectory";
import { botMood, EMPTY_BOT_SUMMARY, type BotSummary } from "./botStatus.logic";

const Summaries = createContext<ReadonlyMap<string, BotSummary>>(new Map());

vi.mock("./useBots", () => ({
  useBots: () => ({ bots: [], loaded: true, offline: false, error: null }),
  useBotMessages: () => [],
  useBotAssignments: () => [],
}));
vi.mock("./useBotSummary", () => ({ useBotSummaries: () => use(Summaries) }));
vi.mock("./botVoice", () => ({ useBotVoice: () => ({ settings: new Map() }) }));
vi.mock("./CompanionPublisher", () => ({ CompanionPublisher: () => null }));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => null }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-31T23:59:00Z"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      HTMLIFrameElement: class {},
      localStorage: { getItem: () => null },
    }),
  );
  // Only context subscribers mount, so React needs no host elements.
  return createRoot(
    Object.assign(new EventTarget(), {
      nodeType: 11,
      ownerDocument: new EventTarget(),
    }) as DocumentFragment,
  );
}

it("celebrates a mid-minute completion immediately and keeps advancing on minute ticks", () => {
  const root = setup();
  const clock = vi.fn((nowMs: number, summary: BotSummary) =>
    botMood({ paused: false, consecutiveFailures: 0 } as Bot, summary, nowMs),
  );
  function Clock() {
    const { nowMs, summaries } = useBotDirectory();
    clock(nowMs, summaries.get("bot") ?? EMPTY_BOT_SUMMARY);
    return null;
  }
  const directory = (
    <BotDirectoryProvider>
      <Clock />
    </BotDirectoryProvider>
  );
  const render = (summary: BotSummary) =>
    act(() => root.render(<Summaries value={new Map([["bot", summary]])}>{directory}</Summaries>));
  try {
    render(EMPTY_BOT_SUMMARY);
    vi.advanceTimersByTime(35_000);
    const finishedAt = new Date().toISOString();
    render({ ...EMPTY_BOT_SUMMARY, runs: [{ status: "done", finishedAt } as BotRun] });
    expect(clock.mock.lastCall?.[0]).toBeGreaterThanOrEqual(Date.parse(finishedAt));
    expect(clock).toHaveLastReturnedWith("celebrating");
    act(() => {
      vi.advanceTimersByTime(25_000);
    });
    expect(clock.mock.lastCall?.[0]).toBe(Date.parse("2027-01-01T00:00:00Z"));
  } finally {
    act(() => root.unmount());
  }
});

it("advances the directory clock on UTC minute ticks without notifying pet or catalog consumers", () => {
  const root = setup();
  vi.advanceTimersByTime(59_900);
  const times: number[] = [];
  const narrow = vi.fn();
  function Clock() {
    times.push(useBotDirectory().nowMs);
    return null;
  }
  function Controls() {
    narrow(useBotPetControls(), useBotCatalog());
    return null;
  }
  try {
    act(() =>
      root.render(
        <BotDirectoryProvider>
          <Clock />
          <Controls />
        </BotDirectoryProvider>,
      ),
    );
    expect(times.at(-1)).toBe(Date.parse("2026-12-31T23:59:59.900Z"));
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(times.at(-1)).toBe(Date.parse("2027-01-01T00:00:00Z"));
    expect(narrow).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
  }
});
