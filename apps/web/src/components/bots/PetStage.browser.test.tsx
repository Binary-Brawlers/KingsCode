import { EnvironmentId, RuntimeRequestId, ThreadId } from "@kingscode/contracts";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "../../index.css";
import { KINGSBOT } from "./botAvatar.logic";
import { PET_CHANNEL, type PetApproval, type PetRequest, type PetSnapshot } from "./botPet.logic";
import type { StageKnightView, StageRequest, StageSnapshot } from "./botStage.logic";
import { knightLookFor } from "../knights/knightLook.logic";
import { chatKnightState } from "../knights/knightState.logic";
import type { CompanionBot } from "./companion";
import { PetStage } from "./PetStage";

const { startDragging, setIgnoreCursorEvents } = vi.hoisted(() => ({
  startDragging: vi.fn(() => Promise.resolve()),
  setIgnoreCursorEvents: vi.fn((_ignore: boolean) => Promise.resolve()),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    show: () => Promise.resolve(),
    setAlwaysOnTop: () => Promise.resolve(),
    startDragging,
    setIgnoreCursorEvents,
  }),
}));
beforeEach(() => {
  startDragging.mockClear();
  setIgnoreCursorEvents.mockClear();
});

const atlas: CompanionBot = {
  id: "one",
  avatar: KINGSBOT,
  name: "Atlas",
  mood: "working",
  activity: undefined,
  status: "Coding",
};
const botMode: PetSnapshot = { type: "snapshot", bot: atlas, canSend: true };
const watchedThread = {
  key: "env/thread",
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  title: "Release",
  mood: "working",
  status: "Running command",
  detail: "pnpm test",
  canSend: true,
} as const;
const threadMode: PetSnapshot = {
  ...botMode,
  mode: "thread",
  watchedThread,
  live: { activity: "Coding", gesture: "ToolCallDispatch", cueId: "run:item", contextUsage: 0.4 },
};

/** Stands in for the main window. */
function mainWindow(state: PetSnapshot, reply?: (request: PetRequest) => unknown) {
  const channel = new BroadcastChannel(PET_CHANNEL);
  const requests: PetRequest[] = [];
  channel.onmessage = ({ data }: MessageEvent<PetRequest>) => {
    requests.push(data);
    if (data.type === "ready") channel.postMessage(state);
    const answer = reply?.(data);
    if (answer) channel.postMessage(answer);
  };
  return {
    requests,
    sent: () => requests.filter((request) => request.type === "send"),
    post: (message: unknown) => channel.postMessage(message),
    [Symbol.dispose]: () => channel.close(),
  };
}

const visibleText = () =>
  [...document.querySelectorAll("main *")]
    .filter((element) => element.children.length === 0 && !element.closest(".sr-only"))
    .map((element) => element.textContent)
    .join("");

it.each([
  ["working", "Running command"],
  ["needs-you", "Approval needed"],
  ["failing", "Run failed"],
  ["celebrating", "Done"],
] as const)("shows only the bot while it is %s", async (mood, status) => {
  using main = mainWindow({ ...threadMode, watchedThread: { ...watchedThread, mood, status } });
  await using screen = await render(<PetStage />, { router: false });
  await expect.element(screen.getByRole("status")).toHaveTextContent("Release · " + status);
  expect(main.requests).toContainEqual({ type: "ready" });
  // No card, progress bar or badge: the state is read out, but only the bot is drawn.
  expect(visibleText()).toBe("");
  expect(document.querySelector("[role=progressbar], .bot-avatar > svg")).toBeNull();
  await expect.element(screen.getByTestId("pet-actions")).toHaveStyle({ opacity: "0" });
});

it("offers its buttons on hover and lets clicks through at rest", async () => {
  using main = mainWindow(threadMode);
  await using screen = await render(<PetStage />, { router: false });
  const actions = screen.getByTestId("pet-actions");
  await expect.element(actions).toHaveStyle({ opacity: "0" });
  await userEvent.hover(screen.getByRole("main"), { position: { x: 100, y: 40 } });
  await expect.element(actions).toHaveStyle({ opacity: "1" });
  if (navigator.userAgent.includes("Windows"))
    expect(setIgnoreCursorEvents.mock.calls).toEqual([[true], [false]]);

  await userEvent.click(screen.getByRole("button", { name: "Open KingsCode" }));
  await vi.waitFor(() => expect(main.requests).toContainEqual({ type: "open" }));
  expect(main.requests.filter((request) => request.type === "open")).toHaveLength(1);
});

it("lets clicks through again after a cursor it never saw", async () => {
  if (!navigator.userAgent.includes("Windows")) return;
  using _main = mainWindow(threadMode);
  await using screen = await render(<PetStage />, { router: false });
  await expect.element(screen.getByTestId("pet-actions")).toBeInTheDocument();
  window.dispatchEvent(new Event("kingscode:cursor-left"));
  expect(setIgnoreCursorEvents.mock.calls).toEqual([[true], [true]]);

  // An open message field stays usable while the cursor is elsewhere.
  await userEvent.click(screen.getByRole("button", { name: "Type a message" }));
  window.dispatchEvent(new Event("kingscode:cursor-left"));
  expect(setIgnoreCursorEvents).toHaveBeenLastCalledWith(false);
});

it("moves by its handle or backdrop and leaves character presses to Rive", async () => {
  using main = mainWindow(threadMode);
  await using screen = await render(<PetStage />, { router: false });
  await expect.element(screen.getByTestId("pet-actions")).toBeInTheDocument();
  const stage = screen.getByRole("main").element();
  const avatar = screen.container.querySelector(".bot-avatar")!;
  const at = (target: Element, type: string, x: number) =>
    target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, button: 0, buttons: 1, clientX: x, clientY: 40 }),
    );
  at(avatar, "pointerdown", 100);
  at(avatar, "pointermove", 120);
  at(avatar, "pointerup", 120);
  avatar.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(startDragging).not.toHaveBeenCalled();

  at(stage, "pointerdown", 100);
  at(stage, "pointermove", 102);
  expect(startDragging).not.toHaveBeenCalled();
  at(stage, "pointermove", 120);
  at(stage, "pointermove", 140);
  expect(startDragging).toHaveBeenCalledOnce();

  at(screen.getByTitle("Drag to move").element(), "pointerdown", 100);
  expect(startDragging).toHaveBeenCalledTimes(2);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(main.requests).not.toContainEqual({ type: "open" });
});

it("hides from the right-click menu", async () => {
  using main = mainWindow(threadMode);
  await using screen = await render(<PetStage />, { router: false });
  await userEvent.click(screen.getByRole("main"), {
    button: "right",
    position: { x: 100, y: 40 },
  });
  await userEvent.click(screen.getByRole("button", { name: "Hide", exact: true }));
  await vi.waitFor(() => expect(main.requests).toContainEqual({ type: "hide" }));
  expect(main.requests).not.toContainEqual({ type: "open" });
});

it("keeps a failed message, then puts the field away once it is sent", async () => {
  let failures = 1;
  using main = mainWindow(threadMode, (request) =>
    request.type === "send"
      ? { type: "result", requestId: request.requestId, error: failures-- > 0 ? "Try later" : null }
      : null,
  );
  await using screen = await render(<PetStage />, { router: false });
  await userEvent.click(screen.getByRole("button", { name: "Type a message" }));
  const field = screen.getByRole("textbox");
  await expect.element(field).toHaveAttribute("placeholder", "Message Release");
  await expect.element(screen.getByRole("combobox")).not.toBeInTheDocument();
  await userEvent.fill(field, "Review");
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}now{Enter}");
  await expect.element(screen.getByText("Try later")).toBeVisible();
  await expect.element(field).toHaveValue("Review\nnow");
  expect(main.sent()[0]).toMatchObject({ threadKey: watchedThread.key, text: "Review\nnow" });

  await userEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
  await expect.element(field).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Type a message" }));
  await expect.element(screen.getByRole("textbox")).toHaveValue("");
});

it("keeps the draft when the field is put away, and blocks an unavailable chat", async () => {
  using main = mainWindow(threadMode);
  await using screen = await render(<PetStage />, { router: false });
  await userEvent.click(screen.getByRole("button", { name: "Type a message" }));
  await userEvent.fill(screen.getByRole("textbox"), "Review");
  main.post({ ...threadMode, watchedThread: { ...watchedThread, canSend: false } });
  await expect.element(screen.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Type a message" }));
  await expect.element(screen.getByRole("textbox")).toHaveValue("Review");
  window.dispatchEvent(new Event("blur"));
  await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();
});

it("sends to the bot or the open chat, and never to a chat that changed", async () => {
  const thread = { key: "project/1", title: "Notes", mood: "idle", status: "Ready" } as const;
  const state = { ...botMode, thread };
  using main = mainWindow(state, (request) =>
    request.type === "send" ? { type: "result", requestId: request.requestId, error: null } : null,
  );
  await using screen = await render(<PetStage />, { router: false });
  const compose = () => userEvent.click(screen.getByRole("button", { name: "Type a message" }));
  await compose();
  await userEvent.fill(screen.getByRole("textbox"), "Publish notes");
  await userEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
  await vi.waitFor(() => expect(main.sent()[0]).toMatchObject({ id: atlas.id, threadKey: null }));
  await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();

  await compose();
  await userEvent.selectOptions(screen.getByRole("combobox"), thread.key);
  await userEvent.fill(screen.getByRole("textbox"), "Publish notes");
  await userEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
  await vi.waitFor(() => expect(main.sent()[1]).toMatchObject({ threadKey: thread.key }));
  await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();

  await compose();
  await userEvent.fill(screen.getByRole("textbox"), "Review");
  main.post({ ...state, thread: { ...thread, key: "project/2" } });
  await expect
    .element(screen.getByText("Chat changed. Choose a destination."), { timeout: 5000 })
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await expect.element(screen.getByRole("textbox")).toHaveValue("Review");
});

it("preserves drafts across publisher reloads and clears them on a real bot switch", async () => {
  const state = { ...botMode, publisherId: "first" };
  using main = mainWindow(state);
  await using screen = await render(<PetStage />, { router: false });
  await userEvent.click(screen.getByRole("button", { name: "Type a message" }));
  const field = screen.getByRole("textbox");
  await userEvent.fill(field, "Review changes");
  await userEvent.click(screen.getByRole("button", { name: "Send", exact: true }));
  await expect.element(screen.getByRole("button", { name: "Sending…" })).toBeDisabled();
  const reloaded = { ...state, publisherId: "second" };
  main.post({ ...reloaded, bot: null });
  await expect.element(field).not.toBeInTheDocument();
  main.post(reloaded);
  await expect.element(screen.getByText(/Delivery unknown/)).toBeVisible();
  await expect.element(field).toHaveValue("Review changes");
  await expect.element(screen.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
  main.post({ ...reloaded, bot: { ...atlas, id: "two", name: "Nova" } });
  await expect.element(field).toHaveValue("");
});

const ask = {
  requestId: RuntimeRequestId.make("ask-1"),
  details: {
    text: "Run pnpm test",
    rawInput: '{\n  "command": "pnpm test"\n}',
    appName: null,
    reason: null,
  },
};
const asking = (approval: PetApproval | null): PetSnapshot => ({
  ...threadMode,
  watchedThread: { ...watchedThread, mood: "needs-you", status: "Approval needed", approval },
});

it.each(["Approve", "Decline"] as const)("answers a request with %s", async (label) => {
  let failures = 1;
  using main = mainWindow(asking(ask), (request) =>
    request.type === "approval"
      ? { type: "result", requestId: request.requestId, error: failures-- > 0 ? "Try later" : null }
      : null,
  );
  await using screen = await render(<PetStage />, { router: false });
  const card = screen.getByRole("region", { name: "Approval needed" });
  await expect.element(screen.getByTestId("pet-actions")).toBeInTheDocument();
  await expect.element(card).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Review request" }));
  await expect.element(card).toMatchTextContent("Run pnpm test");
  await expect.element(card).toMatchTextContent('"command": "pnpm test"');

  const button = screen.getByRole("button", { name: label });
  await userEvent.click(button);
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Try later");
  await userEvent.click(button);
  await expect.element(card).not.toBeInTheDocument();
  // The main window may still report the request it has just answered.
  main.post(asking(ask));
  await expect
    .element(screen.getByRole("button", { name: "Review request" }))
    .not.toBeInTheDocument();
  expect(main.requests.filter((request) => request.type === "approval")).toEqual(
    Array(2).fill(
      expect.objectContaining({
        approvalId: "ask-1",
        decision: label === "Approve" ? "accept" : "decline",
      }),
    ),
  );
});

it("approves only once the whole request has been in view", async () => {
  using _main = mainWindow(
    asking({ ...ask, details: { ...ask.details, text: "echo step\n".repeat(30) + "rm -rf ." } }),
  );
  await using screen = await render(<PetStage />, { router: false });
  await userEvent.click(screen.getByRole("button", { name: "Review request" }));
  const approve = screen.getByRole("button", { name: "Approve" });
  await expect.element(screen.getByText("Scroll to read all of it.")).toBeVisible();
  await expect.element(approve).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Decline" })).toBeEnabled();
  const box = screen.getByTestId("pet-request").element();
  box.scrollTop = box.scrollHeight;
  await expect.element(approve).toBeEnabled();
});

it("puts a request away when another takes its place", async () => {
  using main = mainWindow(asking(ask));
  await using screen = await render(<PetStage />, { router: false });
  await userEvent.click(screen.getByRole("button", { name: "Review request" }));
  await expect.element(screen.getByRole("button", { name: "Approve" })).toBeVisible();
  main.post(asking({ ...ask, requestId: RuntimeRequestId.make("ask-2") }));
  await expect.element(screen.getByRole("button", { name: "Approve" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Review request" })).toBeInTheDocument();
});

it("opens KingsCode for a request it cannot show in full", async () => {
  using main = mainWindow(asking({ ...ask, details: null }));
  await using screen = await render(<PetStage />, { router: false });
  await userEvent.click(screen.getByRole("button", { name: "Review request" }));
  await vi.waitFor(() => expect(main.requests).toContainEqual({ type: "open" }));
  await expect.element(screen.getByRole("button", { name: "Approve" })).not.toBeInTheDocument();
});

it("records a voice note and sends its words", async () => {
  const voice = { type: "voice", level: 0, error: null } as const;
  using main = mainWindow(threadMode, (request) => {
    if (request.type === "send")
      return { type: "result", requestId: request.requestId, error: "Try later" };
    if (request.type !== "voice") return null;
    return { ...voice, phase: request.action === "start" ? "recording" : "idle" };
  });
  await using screen = await render(<PetStage />, { router: false });
  const record = () => userEvent.click(screen.getByRole("button", { name: "Send a voice note" }));
  await record();
  await userEvent.click(screen.getByRole("button", { name: "Cancel voice note" }));
  await record();
  await userEvent.click(screen.getByRole("button", { name: "Send voice note", exact: true }));
  await vi.waitFor(() =>
    expect(main.requests.filter((r) => r.type === "voice").map((r) => r.action)).toEqual([
      "start",
      "cancel",
      "start",
      "stop",
    ]),
  );
  expect(main.sent()).toHaveLength(0);

  main.post({ type: "transcript", text: "Run the tests" });
  await vi.waitFor(() =>
    expect(main.sent()[0]).toMatchObject({ threadKey: watchedThread.key, text: "Run the tests" }),
  );
  // A failed send leaves the words in the field instead of losing the recording.
  await expect.element(screen.getByRole("textbox")).toHaveValue("Run the tests");

  main.post({ ...voice, phase: "error", error: "No microphone found" });
  await expect.element(screen.getByText("No microphone found")).toBeVisible();
});

it("keeps a voice note's words when the pet moved to another chat meanwhile", async () => {
  using main = mainWindow(threadMode);
  await using screen = await render(<PetStage />, { router: false });
  await userEvent.click(screen.getByRole("button", { name: "Send a voice note" }));
  await vi.waitFor(() => expect(main.requests).toContainEqual({ type: "voice", action: "start" }));
  main.post({ ...threadMode, watchedThread: { ...watchedThread, key: "other", title: "Other" } });
  await expect.element(screen.getByText(/^Other · /)).toBeInTheDocument();

  main.post({ type: "transcript", text: "Run the tests" });
  await expect.element(screen.getByRole("textbox")).toHaveValue("Run the tests");
  expect(main.sent()).toHaveLength(0);
});

function knightOf(id: string): StageKnightView {
  return {
    look: knightLookFor(id, ""),
    state: chatKnightState({ mood: "working", event: null, needsPermission: false }),
    writtenLength: 0,
  };
}

it("floats specialists as knights, with the round table and the controls for all of them", async () => {
  const stageState: StageSnapshot = {
    type: "stage-snapshot",
    publisherId: "pub-1",
    zenMode: false,
    autoFloat: true,
    positions: {
      researcher: { x: 100, y: 200 },
      designer: { x: 420, y: 200 },
    },
    agents: [
      {
        id: "researcher",
        kind: "bot",
        bot: {
          id: "researcher",
          name: "UI/UX Researcher",
          avatar: KINGSBOT,
          mood: "working",
          status: "Synthesizing interviews",
          activity: undefined,
        },
        knight: knightOf("researcher"),
        accentColor: "#8b5cf6",
        pinned: false,
        working: true,
        needsYou: false,
        celebrating: false,
        liveEvent: null,
        detail: "Mapping onboarding friction",
        canSend: true,
      },
      {
        id: "designer",
        kind: "bot",
        bot: {
          id: "designer",
          name: "UI Designer",
          avatar: KINGSBOT,
          mood: "working",
          status: "Drafting specs",
          activity: undefined,
        },
        knight: knightOf("designer"),
        accentColor: "#06b6d4",
        pinned: true,
        working: true,
        needsYou: false,
        celebrating: false,
        liveEvent: null,
        detail: "Updating CTA hierarchy",
        canSend: true,
      },
    ],
    hiddenAgents: [],
    peerActivities: [
      {
        id: "m1",
        fromBotId: "researcher",
        fromBotName: "UI/UX Researcher",
        toBotId: "designer",
        toBotName: "UI Designer",
        kind: "handoff",
        summary: "Onboarding insights ready",
        createdAtMs: Date.now(),
      },
    ],
  };

  const channel = new BroadcastChannel(PET_CHANNEL);
  const requests: Array<PetRequest | StageRequest> = [];
  channel.onmessage = ({ data }: MessageEvent<PetRequest | StageRequest>) => {
    requests.push(data);
    if (data.type === "ready") channel.postMessage(stageState);
  };
  try {
    await using screen = await render(<PetStage />, { router: false });
    await expect.element(screen.getByTestId("stage-agent-researcher")).toBeVisible();
    await expect.element(screen.getByTestId("stage-agent-designer")).toBeVisible();
    expect(screen.container.querySelector(".bot-avatar")).toBeNull();
    await expect.element(screen.getByTestId("stage-huddle-pill")).toBeVisible();
    await expect.element(screen.getByTestId("stage-dock-pill")).toBeVisible();

    // Open dock pill via huddle pill and toggle Zen mode
    await userEvent.click(screen.getByTestId("stage-huddle-pill"));
    await expect.element(screen.getByText("Onboarding insights ready")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: /Knights \(2\)/ }));
    await userEvent.click(screen.getByRole("button", { name: "Hide all" }));
    await vi.waitFor(() =>
      expect(requests).toContainEqual({ type: "set-zen", enabled: true }),
    );
  } finally {
    channel.close();
  }
});
