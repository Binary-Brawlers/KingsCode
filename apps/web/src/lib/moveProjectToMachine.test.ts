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

/** Two machines in memory. Batches reach the target in the order `delay` decides. */
function machines(options: {
  batches: number;
  window?: number;
  changes?: number;
  delay?: (seq: number) => number;
}) {
  const { batches, window, delay = () => 1 } = options;
  let changes = options.changes ?? 0;
  let left = batches;
  let seq = 0;
  let next = 0;
  let inFlight = 0;
  const arrived = new Set<number>();
  const stats = { mostInFlight: 0, furthestAhead: 0 };
  request.mockReset().mockImplementation(async (_env, method, params) => {
    switch (method) {
      case "filesystem.transfer.begin":
        return { id: "stage", ...(window ? { window } : {}) };
      case "filesystem.transfer.read": {
        if (left === 0) {
          if (!window) throw new Error("read past the end");
          return { end: true };
        }
        left -= 1;
        inFlight += 1;
        stats.mostInFlight = Math.max(stats.mostInFlight, inFlight);
        return { records: [], checksum: "", done: left === 0, seq: seq++ };
      }
      case "filesystem.transfer.write": {
        const sent = params.batch.seq;
        await new Promise((resolve) => setTimeout(resolve, delay(sent)));
        inFlight -= 1;
        stats.furthestAhead = Math.max(stats.furthestAhead, sent - next);
        arrived.add(sent);
        while (arrived.delete(next)) next += 1;
        return { files: next, bytes: 0, ...(window ? { next } : {}) };
      }
      case "filesystem.transfer.check":
        expect([left, next]).toEqual([0, seq]);
        if (changes === 0) return { checksum: "abc" };
        changes -= 1;
        left = 2;
        return { changed: { remove: ["old"], total: { files: seq + 2, bytes: 0 } } };
      case "filesystem.transfer.amend":
        return { files: next - 1, bytes: 0 };
      case "filesystem.transfer.commit":
        return { root: "/repo", checksum: params.checksum };
      default:
        throw new Error(`unexpected ${method}`);
    }
  });
  const progress = vi.fn();
  const run = moveProjectToMachine({
    source,
    target,
    scan: { ...scan, ...(window ? { window } : {}) },
    skip: ["target"],
    path: "/repo",
    signal: new AbortController().signal,
    progress,
    publishing: vi.fn(),
  });
  return { run, stats, progress };
}

it("keeps several batches going without running ahead of a late one", async () => {
  const { run, stats, progress } = machines({
    batches: 60,
    window: 8,
    delay: (seq) => (seq === 10 ? 60 : 1),
  });
  await expect(run).resolves.toEqual({ root: "/repo", checksum: "abc" });
  expect(stats.mostInFlight).toBeGreaterThan(2);
  expect(stats.mostInFlight).toBeLessThanOrEqual(8);
  expect(stats.furthestAhead).toBeLessThan(8);
  const shown = progress.mock.calls.map(([counts]) => counts.files);
  expect(shown).toEqual(shown.toSorted((a, b) => a - b));
  expect(shown.at(-1)).toBe(60);
});

it("moves one batch at a time with an older machine", async () => {
  const { run, stats } = machines({ batches: 5 });
  await run;
  expect(stats.mostInFlight).toBe(1);
  expect(request).toHaveBeenCalledWith(source, "filesystem.transfer.read", {
    id: "source",
    skip: ["target"],
  });
});

it("sends changed files again before publishing", async () => {
  const { run, progress } = machines({ batches: 5, window: 8, changes: 2 });
  await expect(run).resolves.toEqual({ root: "/repo", checksum: "abc" });
  expect(request).toHaveBeenCalledWith(source, "filesystem.transfer.read", {
    id: "source",
    skip: ["target"],
    resend: true,
  });
  expect(request.mock.calls.filter((call) => call[1] === "filesystem.transfer.amend")).toHaveLength(
    2,
  );
  expect(progress).toHaveBeenLastCalledWith({ files: 9, bytes: 0 }, { files: 9, bytes: 0 });
});

it("reports no progress after another batch failed", async () => {
  let reads = 0;
  let finishWrite = () => {};
  request.mockReset().mockImplementation(async (_env, method) => {
    switch (method) {
      case "filesystem.transfer.begin":
        return { id: "stage", window: 8 };
      case "filesystem.transfer.read":
        reads += 1;
        if (reads === 3) throw new Error("disconnected");
        return { records: [], checksum: "", done: false, seq: reads - 1 };
      case "filesystem.transfer.write":
        if (reads > 1) await new Promise<void>((resolve) => (finishWrite = resolve));
        return { files: reads, bytes: 0, next: reads };
      default:
        return {};
    }
  });
  const progress = vi.fn();
  await expect(
    moveProjectToMachine({
      source,
      target,
      scan: { ...scan, window: 8 },
      skip: [],
      path: "/repo",
      signal: new AbortController().signal,
      progress,
      publishing: vi.fn(),
    }),
  ).rejects.toThrow("disconnected");
  expect(progress).toHaveBeenCalledTimes(1);
  finishWrite();
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(progress).toHaveBeenCalledTimes(1);
});
