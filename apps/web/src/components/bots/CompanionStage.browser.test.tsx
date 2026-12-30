import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "../../index.css";
import { CompanionStage } from "./CompanionStage";
import { COMPANION_CHANNEL, type CompanionRequest, type CompanionUpdate } from "./companion";
import { knightLookFor } from "../knights/knightLook.logic";
import type { StageKnight } from "../knights/KnightsHallStage";
import { useBotVoice } from "./botVoice";

it("shows the knights the app sends, and asks for them again when the app starts over", async () => {
  const app = new BroadcastChannel(COMPANION_CHANNEL);
  const requests: CompanionRequest[] = [];
  const knight = (id: string, name: string, status: string): StageKnight => ({
    id,
    name,
    status,
    look: knightLookFor(id, ""),
    state: {
      activity: "Idle",
      needsYou: 0,
      onBackup: false,
      contextUsage: 0,
      gesture: null,
      cueId: null,
      worksFor: null,
      messageId: null,
    },
    writtenLength: 0,
  });
  const show = (seats: ReadonlyArray<StageKnight | null>) =>
    app.postMessage({
      type: "table",
      table: { seats, night: false, still: true },
    } satisfies CompanionUpdate);
  app.onmessage = (event: MessageEvent<CompanionRequest>) => {
    requests.push(event.data);
    if (event.data.type === "ready") {
      show([knight("one", "Atlas", "Coding"), null, knight("two", "Nova", "Resting")]);
    }
  };
  try {
    await using screen = await render(<CompanionStage />, { router: false });
    await expect.element(screen.getByText(/Atlas/).first()).toBeInTheDocument();
    await expect.element(screen.getByText(/Nova/).first()).toBeInTheDocument();
    show([knight("one", "Atlas", "Coding"), null, null]);
    await expect.element(screen.getByText(/Nova/)).not.toBeInTheDocument();
    app.postMessage({ type: "hello" } satisfies CompanionUpdate);
    await expect.poll(() => requests.length).toBe(2);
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
