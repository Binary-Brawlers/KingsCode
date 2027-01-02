import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "../../index.css";
import { CompanionStage } from "./CompanionStage";
import { COMPANION_CHANNEL, type CompanionRequest, type CompanionUpdate } from "./companion";
import type { CastleKnight } from "../castle/castle.logic";
import { WELCOME_LOOK } from "../knights/knightLook.logic";
import { useBotVoice } from "./botVoice";

const atWork = (id: string, name: string, changes: Partial<CastleKnight> = {}): CastleKnight => ({
  id,
  name,
  look: WELCOME_LOOK,
  room: "Read",
  doing: "working",
  task: null,
  need: null,
  needKey: null,
  byItself: false,
  ...changes,
});
const castle = (...knights: ReadonlyArray<CastleKnight>): CompanionUpdate => ({
  type: "castle",
  castle: { knights, leaderId: null, next: null, more: [], changesAt: null },
  calm: true,
});

/** Plays the app's part: answers everything the window sends with `reply`. */
function fakeApp(reply: (request: CompanionRequest, app: BroadcastChannel) => void) {
  const app = new BroadcastChannel(COMPANION_CHANNEL);
  const requests: CompanionRequest[] = [];
  app.onmessage = (event: MessageEvent<CompanionRequest>) => {
    requests.push(event.data);
    reply(event.data, app);
  };
  return { app, requests };
}

it("asks for the castle again when the app starts over", async () => {
  const { app, requests } = fakeApp(({ type }, channel) => {
    if (type === "ready") channel.postMessage(castle());
  });
  try {
    await using screen = await render(<CompanionStage />, { router: false });
    await expect.element(screen.getByText("No knight is working right now")).toBeInTheDocument();
    app.postMessage({ type: "hello" } satisfies CompanionUpdate);
    await expect.poll(() => requests.length).toBe(2);
  } finally {
    app.close();
  }
});

it("sends an answer through the app, and says so when it was not taken", async () => {
  const question = atWork("one", "Atlas", {
    doing: "question",
    needKey: "question:item",
    need: {
      kind: "question",
      itemId: "item",
      ask: "Which cards?",
      options: ["All of them"],
      recommended: null,
      onlyOptions: false,
      threadId: null,
    },
  });
  const { app, requests } = fakeApp((request, channel) => {
    if (request.type === "ready") channel.postMessage(castle(question));
    if (request.type !== "answer") return;
    const error = request.answer === "Two" ? "Not now" : null;
    channel.postMessage({
      type: "settled",
      request: request.request,
      error,
    } satisfies CompanionUpdate);
    if (error === null) channel.postMessage(castle(atWork("one", "Atlas")));
  });
  try {
    await using screen = await render(
      <div style={{ width: 560, height: 360 }}>
        <CompanionStage />
      </div>,
      { router: false },
    );
    await expect.element(screen.getByText("Which cards?")).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Your answer"), "Two{Enter}");
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Not now");
    await userEvent.click(screen.getByRole("button", { name: "All of them" }));
    await expect.element(screen.getByText("Which cards?")).not.toBeInTheDocument();
    expect(requests.flatMap((sent) => (sent.type === "answer" ? [sent.answer] : []))).toEqual([
      "Two",
      "All of them",
    ]);
  } finally {
    app.close();
  }
});

function VoiceProbe() {
  const { configure, speak, speaking, stop } = useBotVoice();
  return (
    <>
      <button
        onClick={() =>
          configure("one", {
            brief: true,
            voice: { localService: true, lang: "en" } as SpeechSynthesisVoice,
          })
        }
      >
        Enable
      </button>
      <button onClick={() => speak("one", "Hello. More.")}>Speak</button>
      <button onClick={stop}>Stop</button>
      <span>{speaking ?? "silent"}</span>
    </>
  );
}

it("requires opt-in, follows audio playback and ignores stale callbacks after stop", async () => {
  class TestUtterance {
    constructor(readonly text: string) {}
  }
  vi.stubGlobal("SpeechSynthesisUtterance", TestUtterance);
  const play = vi.fn<(utterance: SpeechSynthesisUtterance) => void>();
  const cancel = vi.fn();
  vi.stubGlobal("speechSynthesis", { speak: play, cancel });
  try {
    await using screen = await render(<VoiceProbe />, { router: false });
    await userEvent.click(screen.getByText("Speak"));
    expect(play).not.toHaveBeenCalled();
    await userEvent.click(screen.getByText("Enable"));
    await userEvent.click(screen.getByText("Speak"));
    expect(play).toHaveBeenCalledTimes(1);
    const utterance = play.mock.calls[0]![0];
    expect(utterance.text).toBe("Hello.");
    await expect.element(screen.getByText("silent")).toBeVisible();
    const start = () => utterance.onstart?.({} as SpeechSynthesisEvent);
    start();
    await expect.element(screen.getByText("one")).toBeVisible();
    await userEvent.click(screen.getByText("Stop"));
    expect(cancel).toHaveBeenCalledOnce();
    start();
    await expect.element(screen.getByText("silent")).toBeVisible();
  } finally {
    vi.unstubAllGlobals();
  }
});
