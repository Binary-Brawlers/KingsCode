import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "../../index.css";
import { KINGSBOT } from "./botAvatar.logic";
import { CompanionStage } from "./CompanionStage";
import { COMPANION_CHANNEL, type CompanionBot } from "./companion";
import { useBotVoice } from "./botVoice";

it("shows only the requested team and updates a speaking bot without a second app", async () => {
  const channel = new BroadcastChannel(COMPANION_CHANNEL);
  const bot: CompanionBot = {
    id: "one",
    avatar: KINGSBOT,
    name: "Atlas",
    mood: "working",
    activity: undefined,
    status: "Coding",
  };
  channel.onmessage = () => channel.postMessage([bot, { ...bot, id: "two", name: "Nova" }]);
  try {
    await using screen = await render(<CompanionStage />, { router: false });
    await expect.element(screen.getByText("Atlas")).toBeVisible();
    await expect.element(screen.getByText("Nova")).toBeVisible();
    channel.postMessage([{ ...bot, activity: "Speaking", status: "Speaking" }]);
    await expect.element(screen.getByText("Speaking")).toBeVisible();
    await expect.element(screen.getByText("Nova")).not.toBeInTheDocument();
  } finally {
    channel.close();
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
