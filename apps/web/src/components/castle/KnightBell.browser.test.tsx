import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const work = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
const sounds = vi.hoisted(() => [] as string[]);
vi.mock("../bots/BotDirectory", () => ({ useBotDirectory: () => work.value }));
vi.mock("../../threadNotifications", () => ({
  hasNotificationSound: () => true,
  knightThreads: new Set<string>(),
  playNotificationSound: (kind: string) => sounds.push(kind),
}));

import { KnightBell } from "./KnightBell";

const bot = { id: "a", name: "Ada", purpose: "", avatar: null, paused: false };
const show = (...asks: string[]) => {
  const items = asks.map((ask) => ({
    id: "item",
    status: "needs_you",
    question: { ask, options: [], recommended: null },
    links: [],
  }));
  work.value = {
    bots: [bot],
    summaries: new Map([["a", { runs: [], items, schedules: [], triggers: [] }]]),
    botAssignments: [],
    loaded: true,
    nowMs: 1,
  };
};

it("rings once for each new question, and not for what was open at the start", async () => {
  show("Old?");
  await using screen = await render(<KnightBell />, { router: false });
  expect(sounds).toEqual([]);
  show("Another?");
  await screen.rerender(<KnightBell />);
  expect(sounds).toEqual(["knight"]);
  show("Another?");
  await screen.rerender(<KnightBell />);
  show();
  await screen.rerender(<KnightBell />);
  show("Another?");
  await screen.rerender(<KnightBell />);
  expect(sounds).toEqual(["knight"]);
});
