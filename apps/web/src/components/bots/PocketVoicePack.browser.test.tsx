import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "../../index.css";
import { BotCompanionControls } from "./BotCompanionControls";
import { PocketVoicePack } from "./PocketVoicePack";
import { useBotVoice } from "./botVoice";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn<(name: string) => Promise<unknown>>() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

vi.mock("@tauri-apps/api/window", () => ({
  availableMonitors: async () => [{ name: "Office", size: { width: 1920, height: 1080 } }],
}));
vi.mock("../../bridge/tauriNative", () => ({ isTauriRuntime: () => true }));
vi.mock("./BotDirectory", () => ({
  useBotDirectory: () => ({
    bots: [
      { id: "atlas", name: "Atlas" },
      { id: "nova", name: "Nova" },
    ],
    voice: useBotVoice(),
    showCompanion: vi.fn(),
  }),
}));

function Probe() {
  const voice = useBotVoice();
  return (
    <>
      <PocketVoicePack voice={voice} botId="atlas" />
      <output>{voice.settings.has("atlas") ? "Enabled" : "Silent"}</output>
    </>
  );
}

afterEach(() => {
  invoke.mockReset();
  vi.unstubAllGlobals();
});

it("requires a download click, separate opt-in, and confirmation before shared removal", async () => {
  const status = { installed: false, totalBytes: 225518368, downloaded: null as number | null };
  const download = Promise.withResolvers<boolean>();
  invoke.mockImplementation(async (name) => {
    if (name === "pocket_status") return { ...status };
    if (name === "pocket_install") {
      status.downloaded = status.totalBytes / 2;
      await download.promise;
      status.installed = true;
      status.downloaded = null;
      return true;
    }
    if (name === "pocket_remove") status.installed = false;
    return undefined;
  });
  vi.stubGlobal(
    "AudioContext",
    class {
      state = "running";
      async close() {}
    },
  );
  await using screen = await render(<Probe />, { router: false });
  await expect.element(screen.getByText("Pocket TTS · 226 MB")).toBeVisible();
  expect(invoke).not.toHaveBeenCalledWith("pocket_install");
  await userEvent.click(screen.getByRole("button", { name: "Download" }));
  await expect.element(screen.getByText("Downloading · 50%")).toBeVisible();
  download.resolve(true);
  const toggle = screen.getByRole("switch", { name: "Use Alba for spoken replies" });
  await expect.element(toggle).toBeVisible();
  await expect.element(screen.getByText("Silent")).toBeVisible();
  await userEvent.click(toggle);
  await expect.element(screen.getByText("Enabled")).toBeVisible();
  const remove = screen.getByRole("button", { name: "Remove voice pack" });
  await userEvent.click(remove);
  await userEvent.click(screen.getByText("Keep voice"));
  expect(invoke).not.toHaveBeenCalledWith("pocket_remove");
  await userEvent.click(remove);
  await userEvent.click(screen.getByRole("button", { name: "Remove", exact: true }));
  await expect.element(screen.getByText("Silent")).toBeVisible();
  await expect.element(screen.getByText("Download")).toBeVisible();
});

it("reconnects to an ongoing download and supports cancellation and retry after a failure", async () => {
  const status = { installed: false, totalBytes: 225518368, downloaded: 1000 as number | null };
  invoke.mockImplementation(async (name) => {
    if (name === "pocket_status") return { ...status };
    if (name === "pocket_cancel_install") status.downloaded = null;
    if (name === "pocket_install") throw new Error("SHA-256 mismatch");
    return undefined;
  });
  await using screen = await render(<Probe />, { router: false });
  await userEvent.click(screen.getByText("Cancel"));
  await userEvent.click(screen.getByText("Download"));
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("The voice files failed verification. Please retry.");
  await expect.element(screen.getByText("Retry")).toBeVisible();
  expect(invoke).not.toHaveBeenCalledWith("pocket_synthesize");
});

it("can preview Alba with no system voices and stop while preparing in a narrow popup", async () => {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(390, 640);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
  };
  vi.stubGlobal("speechSynthesis", undefined);
  const speech = Promise.withResolvers<ArrayBuffer>();
  invoke.mockImplementation(async (name) => {
    if (name === "pocket_status")
      return { installed: true, totalBytes: 225518368, downloaded: null };
    if (name === "pocket_synthesize") return speech.promise;
    return undefined;
  });
  await using screen = await render(<BotCompanionControls selected={null} />, { router: false });
  await userEvent.click(screen.getByRole("button", { name: "Desktop and voice" }));
  await userEvent.click(page.getByRole("switch", { name: "Use Alba for spoken replies" }));
  await expect.element(page.getByRole("slider", { name: "Volume" })).toBeVisible();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  await userEvent.click(page.getByRole("button", { name: "Preview voice" }));
  await expect.element(page.getByText("Preparing voice…")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Stop playback" }));
  await expect.element(page.getByRole("button", { name: "Preview voice" })).toBeEnabled();
  expect(invoke).toHaveBeenCalledWith(
    "pocket_stop",
    expect.objectContaining({ requestId: expect.any(String) }),
  );
  speech.resolve(new Float32Array([0.25]).buffer);
});
