import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { DownloadToastCoordinator } from "./DownloadToastCoordinator";

const mocks = vi.hoisted(() => ({ listen: vi.fn(), stop: vi.fn(), toast: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("../../bridge/tauriNative", () => ({ isTauriRuntime: () => true }));
vi.mock("../ui/toast", () => ({ toastManager: { add: mocks.toast } }));

it("says how each download ended, until it is unmounted", async () => {
  mocks.listen.mockResolvedValue(mocks.stop);
  {
    await using _screen = await render(<DownloadToastCoordinator />);
    await vi.waitFor(() => expect(mocks.listen).toHaveBeenCalledOnce());
    const [event, finished] = mocks.listen.mock.calls[0]!;
    expect(event).toBe("kingscode://download-finished");

    finished({ payload: { fileName: "board.png", saved: true } });
    finished({ payload: { fileName: "notes.txt", saved: false } });
    expect(mocks.toast.mock.calls).toEqual([
      [{ type: "success", title: "Saved board.png to Downloads" }],
      [{ type: "error", title: "Could not save notes.txt" }],
    ]);
  }
  await vi.waitFor(() => expect(mocks.stop).toHaveBeenCalledOnce());
});
