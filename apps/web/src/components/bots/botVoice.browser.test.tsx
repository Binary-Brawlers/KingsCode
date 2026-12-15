import { useLayoutEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import { useBotVoice } from "./botVoice";

const { invoke, toast } = vi.hoisted(() => ({
  invoke:
    vi.fn<(command: string, args: { requestId: string; text?: string }) => Promise<unknown>>(),
  toast: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../ui/toast", () => ({ toastManager: { add: toast } }));

class TestSource {
  start = vi.fn();
  stop = vi.fn();
  connect = vi.fn();
  onended?: () => void;
}

const sources: TestSource[] = [];
const channel = new Float32Array(2);
const gain = { gain: { value: 1 }, connect: vi.fn() };
const createBuffer = vi.fn(() => ({ getChannelData: () => channel }));
const close = vi.fn(async () => {});
const resume = vi.fn(async () => {});
const play = vi.fn<(utterance: SpeechSynthesisUtterance) => void>();
const cancel = vi.fn();
const audio = new Float32Array([0.5, -1]).buffer;
let voice: ReturnType<typeof useBotVoice>;

function Probe() {
  const current = useBotVoice();
  useLayoutEffect(() => {
    voice = current;
  });
  return null;
}

beforeEach(() => {
  sources.length = 0;
  invoke.mockReset().mockResolvedValue(audio);
  vi.stubGlobal(
    "AudioContext",
    class {
      state = "suspended";
      close = close;
      createBuffer = createBuffer;
      createGain = () => gain;
      async resume() {
        await resume();
        this.state = "running";
      }
      createBufferSource() {
        const source = new TestSource();
        sources.push(source);
        return source;
      }
    },
  );
  vi.stubGlobal("speechSynthesis", { speak: play, cancel });
  vi.stubGlobal(
    "SpeechSynthesisUtterance",
    class {
      constructor(readonly text: string) {}
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function enableVoices() {
  await act(() => {
    voice.configure("alba", { voice: "pocket", brief: false, volume: 0.5 });
    voice.configure("local", {
      voice: { localService: true, lang: "en" } as SpeechSynthesisVoice,
      brief: true,
      volume: 0.25,
    });
  });
}

it("serializes Pocket parts and local speech, tracking only actual playback as speaking", async () => {
  await using _screen = await render(<Probe />, { router: false });
  await enableVoices();
  expect(resume).toHaveBeenCalledOnce();
  const first = Promise.withResolvers<ArrayBuffer>();
  invoke.mockReturnValueOnce(first.promise);
  await act(() => {
    voice.speak("alba", "One. Two.");
    voice.speak("local", "Three. Skip.");
  });
  expect(voice.busy).toBe(true);
  expect(voice.preparing).toBe("alba");
  expect(voice.speaking).toBeNull();
  expect(invoke).toHaveBeenCalledExactlyOnceWith("pocket_synthesize", {
    text: "One.",
    requestId: expect.any(String),
  });
  await act(() => first.resolve(audio));
  expect(createBuffer).toHaveBeenCalledWith(1, 2, 24000);
  expect([...channel]).toEqual([0.5, -1]);
  expect(gain.gain.value).toBe(0.5);
  await act(() => voice.configure("alba", { voice: "pocket", brief: false, volume: 0.7 }));
  expect(gain.gain.value).toBe(0.7);
  expect(sources[0]!.stop).not.toHaveBeenCalled();
  expect(sources[0]!.start).toHaveBeenCalledOnce();
  expect(voice.preparing).toBeNull();
  expect(voice.speaking).toBe("alba");
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(sources).toHaveLength(1);
  await act(() => sources[0]!.onended?.());
  expect(invoke.mock.calls[1]![1].text).toBe("Two.");
  expect(invoke.mock.calls[1]![1].requestId).not.toBe(invoke.mock.calls[0]![1].requestId);
  expect(play).not.toHaveBeenCalled();
  await act(() => sources[1]!.onended?.());
  const utterance = play.mock.calls[0]![0];
  expect(utterance).toMatchObject({ text: "Three.", volume: 0.25 });
  expect(voice.speaking).toBeNull();
  expect(voice.busy).toBe(true);
  await act(() => utterance.onstart?.({} as SpeechSynthesisEvent));
  expect(voice.speaking).toBe("local");
  await act(() => utterance.onend?.({} as SpeechSynthesisEvent));
  expect(voice.busy).toBe(false);
  expect(play).toHaveBeenCalledOnce();
});

it("previews interrupt generation and playback and ignore late completions", async () => {
  await using screen = await render(<Probe />, { router: false });
  await enableVoices();
  const stale = Promise.withResolvers<ArrayBuffer>();
  invoke.mockReturnValueOnce(stale.promise);
  await act(() => voice.speak("alba", "Old. Discard."));
  await act(() => voice.preview("alba", "Preview"));
  expect(invoke).toHaveBeenNthCalledWith(2, "pocket_stop", {
    requestId: invoke.mock.calls[0]![1].requestId,
  });
  await act(() => stale.resolve(audio));
  expect(sources).toHaveLength(1);
  await act(() => voice.preview("local", "New"));
  expect(sources[0]!.stop).toHaveBeenCalledOnce();
  await act(() => sources[0]!.onended?.());
  expect(voice.busy).toBe(true);
  await screen.unmount();
  expect(cancel).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(toast).not.toHaveBeenCalled();
});

it("continues after native and browser errors and disables only Pocket settings", async () => {
  await using _screen = await render(<Probe />, { router: false });
  await enableVoices();
  invoke.mockRejectedValueOnce(new Error("Model missing"));
  await act(() => {
    voice.configure("other", { voice: "pocket", brief: true, volume: 1 });
    voice.speak("alba", "Failed.");
    voice.speak("local", "Also failed.");
    voice.speak("other", "Next.");
  });
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({ type: "error", title: expect.stringContaining("Pocket") }),
  );
  await act(() => play.mock.calls[0]![0].onerror?.({} as SpeechSynthesisErrorEvent));
  expect(toast).toHaveBeenCalledTimes(2);
  expect(voice.speaking).toBe("other");
  await act(() => voice.disablePocket());
  expect(sources[0]!.stop).toHaveBeenCalledOnce();
  expect([...voice.settings.keys()]).toEqual(["local"]);
  expect(voice.busy).toBe(false);
  expect(voice.speaking).toBeNull();
});

it("cancels both the playing sentence and the next pending synthesis", async () => {
  await using _screen = await render(<Probe />, { router: false });
  await enableVoices();
  const next = Promise.withResolvers<ArrayBuffer>();
  invoke.mockResolvedValueOnce(audio).mockReturnValueOnce(next.promise);
  await act(() => voice.speak("alba", "One. Two."));
  await act(() => voice.stop());
  expect(sources[0]!.stop).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenLastCalledWith("pocket_stop", {
    requestId: invoke.mock.calls[1]![1].requestId,
  });
  await act(() => next.resolve(audio));
  await act(() => sources[0]!.onended?.());
  expect(sources).toHaveLength(1);
  expect(voice.busy).toBe(false);
});
