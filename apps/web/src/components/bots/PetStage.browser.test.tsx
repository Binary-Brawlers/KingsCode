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
    await expect.element(screen.getByText("Coding")).not.toBeInTheDocument();

    channel.postMessage(
      snapshot({ ...atlas, mood: "needs-you", status: "Waiting for your approval" }),
    );
    await expect.element(screen.getByText("Waiting for your approval")).toBeVisible();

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
    await expect.element(screen.getByText("Merge the dependency update?")).toBeVisible();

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
