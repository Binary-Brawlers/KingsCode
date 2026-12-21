import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "../../index.css";
import { KINGSBOT } from "./botAvatar.logic";
import { PET_CHANNEL, type PetQuestion, type PetRequest, type PetSnapshot } from "./botPet.logic";
import type { CompanionBot } from "./companion";
import { PetStage } from "./PetStage";

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    show: () => Promise.resolve(),
    setAlwaysOnTop: () => Promise.resolve(),
    startDragging: () => Promise.resolve(),
  }),
}));

function snapshot(bot: CompanionBot, question: PetQuestion | null = null): PetSnapshot {
  return { type: "snapshot", bot, question };
}

const atlas: CompanionBot = {
  id: "one",
  avatar: KINGSBOT,
  name: "Atlas",
  mood: "working",
  activity: undefined,
  status: "Coding",
};

it("speaks up only when the bot needs you, and asks the main window to open or hide it", async () => {
  const channel = new BroadcastChannel(PET_CHANNEL);
  const requests: PetRequest[] = [];
  channel.onmessage = (event: MessageEvent<PetRequest>) => {
    requests.push(event.data);
    if (event.data.type === "ready") channel.postMessage(snapshot(atlas));
  };
  try {
    await using screen = await render(<PetStage />, { router: false });
    await expect.element(screen.getByTitle("Open Atlas in KingsCode")).toBeInTheDocument();
    // Working quietly: no bubble.
    await expect.element(screen.getByText("Atlas · Coding")).not.toBeInTheDocument();

    channel.postMessage(
      snapshot({ ...atlas, mood: "needs-you", status: "Waiting for your approval" }),
    );
    await expect.element(screen.getByText("Atlas · Waiting for your approval")).toBeVisible();

    await userEvent.click(screen.getByTitle("Open Atlas in KingsCode"));
    await vi.waitFor(() => expect(requests).toContainEqual({ type: "open" }));

    await userEvent.click(screen.getByRole("button", { name: "Hide desktop pet" }));
    await vi.waitFor(() => expect(requests).toContainEqual({ type: "hide" }));
    // Hiding is not also an open.
    expect(requests.filter((request) => request.type === "open")).toHaveLength(1);
  } finally {
    channel.close();
  }
});

it("keeps failed drafts and blocks sending to a changed chat", async () => {
  const channel = new BroadcastChannel(PET_CHANNEL);
  const thread = { key: "project/1", title: "Release", mood: "idle", status: "Ready" } as const;
  const state = { ...snapshot(atlas), canSend: true, thread };
  const requests: PetRequest[] = [];
  channel.onmessage = ({ data }: MessageEvent<PetRequest>) => {
    if (data.type === "ready") channel.postMessage(state);
    if (data.type === "send") {
      requests.push(data);
      channel.postMessage({
        type: "result",
        requestId: data.requestId,
        error: requests.length === 1 ? "Try later" : null,
      });
    }
  };
  try {
    await using screen = await render(<PetStage />, { router: false });
    await userEvent.click(screen.getByRole("button", { name: "Message bot" }));
    const field = screen.getByRole("textbox");
    const send = screen.getByRole("button", { name: "Send" });
    await userEvent.fill(field, "Publish notes");
    await userEvent.click(send);
    await expect.element(screen.getByText(/Try later/)).toBeVisible();
    await expect.element(field).toHaveValue("Publish notes");
    expect(requests[0]).toMatchObject({ id: atlas.id, threadKey: null, text: "Publish notes" });
    await userEvent.selectOptions(screen.getByRole("combobox"), thread.key);
    await userEvent.click(send);
    await expect.element(field).toHaveValue("");
    expect(requests[1]).toMatchObject({ threadKey: thread.key, text: "Publish notes" });
    await userEvent.fill(field, "Review");
    channel.postMessage({ ...state, thread: { ...thread, key: "project/2" } });
    await expect.element(send).toBeDisabled();
    await expect.element(field).toHaveValue("Review");
  } finally {
    channel.close();
  }
});

it("answers the bot's question from the bubble without opening KingsCode", async () => {
  const channel = new BroadcastChannel(PET_CHANNEL);
  const requests: PetRequest[] = [];
  const question: PetQuestion = {
    itemId: "item-7",
    ask: "Merge the dependency update?",
    options: ["Yes", "Not yet"],
    recommended: "Yes",
  };
  channel.onmessage = (event: MessageEvent<PetRequest>) => {
    requests.push(event.data);
    if (event.data.type === "ready") {
      channel.postMessage(snapshot({ ...atlas, mood: "needs-you" }, question));
    }
  };
  try {
    await using screen = await render(<PetStage />, { router: false });
    await expect.element(screen.getByText("Atlas · Merge the dependency update?")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Not yet" }));
    await vi.waitFor(() =>
      expect(requests).toContainEqual({ type: "answer", itemId: "item-7", answer: "Not yet" }),
    );
    // One answer per question, and answering is not a click on the pet.
    await expect.element(screen.getByRole("button", { name: "Yes" })).toBeDisabled();
    expect(requests.some((request) => request.type === "open")).toBe(false);

    // The bot took the answer: the bubble goes back to the status.
    channel.postMessage(snapshot({ ...atlas, mood: "working" }));
    await expect.element(screen.getByText("Merge the dependency update?")).not.toBeInTheDocument();
  } finally {
    channel.close();
  }
});

it("preserves drafts across publisher reloads and clears them on a real bot switch", async () => {
  const channel = new BroadcastChannel(PET_CHANNEL);
  const state = { ...snapshot(atlas), canSend: true, publisherId: "first" };
  channel.onmessage = ({ data }: MessageEvent<PetRequest>) => {
    if (data.type === "ready") channel.postMessage(state);
  };
  try {
    await using screen = await render(<PetStage />, { router: false });
    await userEvent.click(screen.getByRole("button", { name: "Message bot" }));
    const field = screen.getByRole("textbox");
    await userEvent.fill(field, "Review changes");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await expect.element(screen.getByText("Sending…")).toBeVisible();
    const reloaded = { ...state, publisherId: "second" };
    channel.postMessage({ ...reloaded, bot: null });
    await expect.element(field).not.toBeInTheDocument();
    channel.postMessage(reloaded);
    await expect.element(screen.getByText(/Delivery unknown/)).toBeVisible();
    await expect.element(field).toHaveValue("Review changes");
    await expect.element(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    channel.postMessage({ ...reloaded, bot: null });
    await expect.element(field).not.toBeInTheDocument();
    channel.postMessage({ ...reloaded, bot: { ...atlas, id: "two", name: "Nova" } });
    await expect.element(field).toHaveValue("");
  } finally {
    channel.close();
  }
});

it("shows live thread activity and locks replies to the watched thread", async () => {
  const channel = new BroadcastChannel(PET_CHANNEL);
  const requests: PetRequest[] = [];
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
  const state: PetSnapshot = {
    ...snapshot(atlas),
    mode: "thread",
    watchedThread,
    live: { activity: "Coding", gesture: "ToolCallDispatch", cueId: "run:item", contextUsage: 0.4 },
  };
  channel.onmessage = ({ data }: MessageEvent<PetRequest>) => {
    requests.push(data);
    if (data.type === "ready") channel.postMessage(state);
    if (data.type === "send")
      channel.postMessage({ type: "result", requestId: data.requestId, error: "Try later" });
  };
  try {
    await using screen = await render(<PetStage />, { router: false });
    await expect.element(screen.getByText("Release")).toBeVisible();
    await expect.element(screen.getByText("Running command")).toBeVisible();
    await expect.element(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "40");
    await screen.getByText("pnpm test").click();
    await vi.waitFor(() => expect(requests).toContainEqual({ type: "open" }));
    channel.postMessage({
      ...state,
      watchedThread: { ...watchedThread, status: "Editing files", detail: "app.ts" },
    });
    await expect.element(screen.getByText("Editing files")).toBeVisible();
    await expect.element(screen.getByText("app.ts")).toBeVisible();
    await screen.getByRole("button", { name: "Message bot" }).click();
    await expect.element(screen.getByText("Send to Release")).toBeVisible();
    await expect.element(screen.getByRole("combobox")).not.toBeInTheDocument();
    const field = screen.getByRole("textbox");
    await field.fill("Review");
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}now{Enter}");
    await expect.element(screen.getByText(/Try later/)).toBeVisible();
    await expect.element(field).toHaveValue("Review\nnow");
    expect(requests.find((r) => r.type === "send")).toMatchObject({
      threadKey: watchedThread.key,
      text: "Review\nnow",
    });
    channel.postMessage({ ...state, watchedThread: { ...watchedThread, canSend: false } });
    await expect.element(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    await expect.element(field).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Hide desktop pet" }).click();
    await vi.waitFor(() => expect(requests).toContainEqual({ type: "hide" }));
    expect(requests.filter((r) => r.type === "open")).toHaveLength(1);
  } finally {
    channel.close();
  }
});

it("keeps streaming reply text visible while collapsed and expanded", async () => {
  const channel = new BroadcastChannel(PET_CHANNEL);
  const reply = "…checking the build logs now and running the tests to verify everything passes.";
  const watchedThread = {
    key: "env/thread",
    environmentId: EnvironmentId.make("env"),
    threadId: ThreadId.make("thread"),
    title: "Release",
    mood: "working",
    status: "Writing reply…",
    detail: reply,
    canSend: true,
  } as const;
  const state: PetSnapshot = {
    ...snapshot(atlas),
    mode: "thread",
    watchedThread,
    live: {
      activity: "Speaking",
      expression: "TokenStream",
      gesture: null,
      cueId: "run:reply",
      messageId: "reply",
      streamLength: reply.length,
    },
  };
  channel.onmessage = ({ data }: MessageEvent<PetRequest>) => {
    if (data.type === "ready") channel.postMessage(state);
  };
  try {
    await using screen = await render(<PetStage />, { router: false });
    await expect.element(screen.getByText("Writing reply…")).toBeVisible();
    await expect.element(screen.getByText(reply)).toBeVisible();
    await screen.getByRole("button", { name: "Message bot" }).click();
    await expect.element(screen.getByTestId("pet-composer-detail")).toHaveTextContent(reply);
    const updated = "…all checks are green and ready to push.";
    channel.postMessage({
      ...state,
      watchedThread: { ...watchedThread, detail: updated },
      live: { ...state.live!, streamLength: updated.length + 10 },
    });
    await expect.element(screen.getByTestId("pet-composer-detail")).toHaveTextContent(updated);
  } finally {
    channel.close();
  }
});

it("shows live open-chat activity in bot mode when that chat is selected", async () => {
  const channel = new BroadcastChannel(PET_CHANNEL);
  const state: PetSnapshot = {
    ...snapshot(atlas),
    canSend: true,
    thread: {
      key: "env/open",
      title: "Trade desk",
      mood: "working",
      status: "Running command",
      detail: "cargo test --workspace",
      live: {
        activity: "Coding",
        expression: "TerminalPrompt",
        gesture: "ToolCallDispatch",
        cueId: "run:cmd",
        contextUsage: 0.55,
      },
    },
  };
  channel.onmessage = ({ data }: MessageEvent<PetRequest>) => {
    if (data.type === "ready") channel.postMessage(state);
  };
  try {
    await using screen = await render(<PetStage />, { router: false });
    await screen.getByRole("button", { name: "Message bot" }).click();
    await userEvent.selectOptions(screen.getByRole("combobox"), "env/open");
    await expect.element(screen.getByTestId("pet-composer-detail")).toHaveTextContent(
      "cargo test --workspace",
    );
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByText("Trade desk")).toBeVisible();
    await expect.element(screen.getByText("Running command")).toBeVisible();
    await expect.element(screen.getByText("cargo test --workspace")).toBeVisible();
    await expect.element(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "55");
  } finally {
    channel.close();
  }
});
