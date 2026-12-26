import { ServerSelfUpdateError, type ServerSelfUpdateProgressEvent } from "@kingscode/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { DaemonRpcError, DaemonTransportError } from "./daemonClient.ts";
import {
  type DaemonServerUpdate,
  readServerReady,
  updateServerWithProgress,
} from "./kingsCodeServerUpdate.ts";

const update = (status: DaemonServerUpdate["status"], reason?: string): DaemonServerUpdate => ({
  id: "update-1",
  fromVersion: "0.4.1",
  targetVersion: "0.5.0",
  status,
  ...(reason === undefined ? {} : { reason }),
});

/** Answers the start request with `downloading`, then each status request with the next reply. */
function daemon(...replies: Array<DaemonServerUpdate | Error | null>) {
  const request = vi.fn(async (method: string, _params?: unknown): Promise<unknown> => {
    if (method === "server.update_start") return update("downloading");
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return { startedAtMs: 1_000, update: reply ?? null };
  });
  return { request: request as typeof request & (<T>(m: string, p?: unknown) => Promise<T>) };
}

async function run(client: ReturnType<typeof daemon>) {
  const events: ServerSelfUpdateProgressEvent[] = [];
  const exit = Effect.runPromise(
    updateServerWithProgress(client, { targetVersion: "0.5.0" }).pipe(
      Stream.runForEach((event) => Effect.sync(() => void events.push(event))),
      Effect.flip,
      Effect.option,
    ),
  );
  await vi.advanceTimersByTimeAsync(10_000);
  const failure = await exit;
  return { events, error: failure._tag === "Some" ? failure.value : null };
}

const DOWNLOADING = { type: "progress", stage: "downloading" };
const HANDED_OVER = {
  type: "complete",
  result: { targetVersion: "0.5.0", method: "boot-service", updateId: "update-1" },
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("updateServerWithProgress", () => {
  it("sends only the version and completes once the updater takes over", async () => {
    const client = daemon(update("downloading"), update("installing"));
    expect(await run(client)).toEqual({ events: [DOWNLOADING, HANDED_OVER], error: null });
    expect(client.request.mock.calls[0]).toEqual([
      "server.update_start",
      { targetVersion: "0.5.0" },
    ]);
  });

  it("leaves a lost connection to the next one, which knows how the update ended", async () => {
    const client = daemon(new DaemonTransportError("socket disconnected"));
    expect(await run(client)).toEqual({ events: [DOWNLOADING, HANDED_OVER], error: null });
  });

  it("fails with the server's own reason", async () => {
    const { events, error } = await run(daemon(update("failed", "checksum mismatch")));
    expect(events).toEqual([DOWNLOADING]);
    expect(error).toBeInstanceOf(ServerSelfUpdateError);
    expect(error).toMatchObject({ reason: "checksum mismatch" });

    const refused = daemon();
    refused.request.mockRejectedValueOnce(
      new DaemonRpcError({
        code: "invalid_state",
        message: "Another update is running on this server.",
      }),
    );
    expect(await run(refused)).toMatchObject({
      events: [],
      error: { reason: "Another update is running on this server." },
    });
  });
});

describe("readServerReady", () => {
  it("waits for the updater's verdict, since a new release can still be rolled back", async () => {
    const client = daemon(update("installing"), update("rolled-back", "Restored KingsCode 0.4.1."));
    const ready = readServerReady(client);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await ready).toEqual({
      startedAtMs: 1_000,
      updateOutcome: update("rolled-back", "Restored KingsCode 0.4.1."),
    });
    expect(await readServerReady(daemon(null))).toEqual({ startedAtMs: 1_000 });
  });
});
