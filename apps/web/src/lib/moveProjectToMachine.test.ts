import { EnvironmentId } from "@kingscode/contracts";
import { expect, it, vi } from "vite-plus/test";
import { moveProjectToMachine } from "./moveProjectToMachine";

const request = vi.fn();
vi.mock("@kingscode/client/daemonClient", () => ({
  requestKingsCodeEnvironment: (...args: unknown[]) => request(...args),
}));

const source = EnvironmentId.make("mac");
const target = EnvironmentId.make("vps");
const scan = {
  id: "source",
  mode: 448,
  total: { files: 10, bytes: 4000 },
  folders: { target: { files: 3, bytes: 3000 } },
};

it.each(["cancel", "write failed", "changed source"])(
  "discards staging on %s without publishing or deleting",
  async (failure) => {
    const controller = new AbortController();
    request.mockReset().mockImplementation(async (_env, method) => {
      switch (method) {
        case "filesystem.transfer.begin":
          return { id: "stage" };
        case "filesystem.transfer.read":
          return { done: true, checksum: "abc", records: [] };
        case "filesystem.transfer.write":
          if (failure === "write failed") throw new Error(failure);
          if (failure === "cancel") controller.abort();
          return { files: 7, bytes: 1000 };
        case "filesystem.transfer.check":
          throw new Error(failure);
        case "filesystem.transfer.cancel":
          return {};
        default:
          throw new Error("unexpected method");
      }
    });
    const publishing = vi.fn();
    await expect(
      moveProjectToMachine({
        source,
        target,
        scan,
        skip: ["target"],
        path: "/repo",
        signal: controller.signal,
        progress: vi.fn(),
        publishing,
      }),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledWith(target, "filesystem.transfer.begin", {
      path: "/repo",
      mode: 448,
      total: { files: 7, bytes: 1000 },
    });
    expect(request).toHaveBeenLastCalledWith(target, "filesystem.transfer.cancel", { id: "stage" });
    expect(request.mock.calls.map((call) => call[1])).not.toContain("filesystem.transfer.trash");
    expect(publishing).not.toHaveBeenCalled();
  },
);
