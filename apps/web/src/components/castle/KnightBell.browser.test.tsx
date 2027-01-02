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

const request = vi.hoisted(() => vi.fn());
vi.mock("../../client/webDaemonClient", () => ({
  getKingsCodeDaemonClient: () => ({ request }),
}));

import { CastleSheet } from "./CastleSheet";
import { useCastle } from "./useCastle";
import { KnightBell } from "./KnightBell";
import { KnightAttention } from "../bots/KnightAttention";
import { knightThreads } from "../../threadNotifications";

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

const atWork = (awaitingApproval: boolean, { paused = false, status = "running" } = {}) => {
  show();
  work.value.bots = [{ ...bot, paused }];
  const run = { id: "r", botId: "a", threadId: "knight-chat", status, automationId: null };
  const summary = { runs: [run], items: [], schedules: [], triggers: [], awaitingApproval };
  work.value.summaries = new Map([["a", summary]]);
};

it("rings again when the same run asks for permission again", async () => {
  sounds.length = 0;
  atWork(false);
  await using screen = await render(<KnightBell />, { router: false });
  for (const waits of [true, true, false, true]) {
    atWork(waits);
    await screen.rerender(<KnightBell />);
  }
  expect(sounds).toEqual(["knight", "knight"]);
});

it("leaves the ordinary alert on for chats it does not ring for", async () => {
  atWork(true);
  await using screen = await render(<KnightBell />, { router: false });
  expect([...knightThreads]).toEqual(["knight-chat"]);
  atWork(true, { paused: true });
  await screen.rerender(<KnightBell />);
  expect([...knightThreads]).toEqual([]);
  atWork(false, { status: "done" });
  await screen.rerender(<KnightBell />);
  expect([...knightThreads]).toEqual([]);
});

it("keeps a paused knight's question on the page beside the castle", async () => {
  show("Which color?");
  await using screen = await render(<KnightAttention bots={[bot as never]} castle />);
  expect(screen.container.textContent).not.toContain("Which color?");
  await screen.rerender(<KnightAttention bots={[{ ...bot, paused: true } as never]} castle />);
  await vi.waitFor(() => expect(screen.container.textContent).toContain("Which color?"));
});

it.each([
  ["Create specialist knight?", "May I create a new knight?"],
  ["Resume paused knight?", "May I resume a paused knight?"],
])("opens the right chat for %s", async (message, label) => {
  const openChat = vi.fn();
  const actions = { open: vi.fn(), openChat, answer: vi.fn(), retry: vi.fn() };
  function View() {
    const { castle } = useCastle();
    const knight = castle?.knights[0];
    return knight?.need ? (
      <CastleSheet
        knight={knight}
        need={knight.need}
        actions={actions}
        small={false}
        onWriting={() => {}}
      />
    ) : null;
  }
  request.mockResolvedValue({ pendingUserInputs: [{ message }] });
  show();
  work.value.botMessages = [];
  work.value.summaries = new Map([
    [
      "a",
      {
        runs: [
          { id: "r", botId: "a", threadId: "knight-chat", status: "running", automationId: null },
        ],
        items: [],
        schedules: [],
        triggers: [],
        awaitingAnswer: true,
      },
    ],
  ]);
  await using screen = await render(<View />, { router: false });
  await vi.waitFor(() => expect(screen.container.textContent).toContain(label));
  expect(request).toHaveBeenCalledWith("thread.get", { threadId: "knight-chat" });
  screen.container.querySelector("button")?.click();
  expect(openChat).toHaveBeenCalledWith("a", "knight-chat");
  expect(actions.answer).not.toHaveBeenCalled();
});

it("shows plain failure copy in CastleSheet for a failed agent turn", async () => {
  const actions = { open: vi.fn(), openChat: vi.fn(), answer: vi.fn(), retry: vi.fn() };
  const knight = {
    id: "a",
    name: "Ada",
    look: { helmet: "Classic" as const, colors: {} },
    room: "Build" as const,
    doing: "failed" as const,
    task: "Polish",
    need: { kind: "failed" as const, error: "the agent's turn failed", retry: null, threadId: "t" },
    needKey: "failed:r",
    byItself: false,
  };
  await using screen = await render(
    <CastleSheet
      knight={knight}
      need={knight.need}
      actions={actions}
      small={false}
      onWriting={() => {}}
    />,
    { router: false },
  );
  expect(screen.container.textContent).toContain("Its model could not finish");
  expect(screen.container.textContent).not.toContain("the agent's turn failed");
});
