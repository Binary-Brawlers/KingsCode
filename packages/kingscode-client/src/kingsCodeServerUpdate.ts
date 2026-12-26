/**
 * Updating a connected server: the KingsCode adapter's half. The daemon does the work and keeps
 * going without this client (`crates/daemon/src/server_update.rs`), so this only starts it and
 * reports what the daemon says. The restart ends the connection; the next one's `ready` event
 * carries the outcome.
 */
import {
  type ExecutionEnvironmentDescriptor,
  ServerSelfUpdateError,
  type ServerLifecycleReadyPayload,
  type ServerSelfUpdateInput,
  type ServerSelfUpdateOutcome,
  type ServerSelfUpdateProgressEvent,
  type ServerSelfUpdateResult,
} from "@kingscode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { DaemonRpcError } from "./daemonClient.ts";

/** What the daemon's `server.update_start` and `server.update_status` report. */
export interface DaemonServerUpdate {
  readonly id: string;
  readonly fromVersion: string;
  readonly targetVersion: string;
  readonly status: "downloading" | "installing" | ServerSelfUpdateOutcome["status"];
  readonly reason?: string;
}

interface DaemonServerUpdateReport {
  readonly startedAtMs: number;
  readonly update: DaemonServerUpdate | null;
}

interface ServerUpdateClient {
  readonly request: <T>(method: string, params?: unknown) => Promise<T>;
}

const POLL_INTERVAL_MS = 1_000;
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));

const readStatus = (client: ServerUpdateClient) =>
  client.request<DaemonServerUpdateReport>("server.update_status", {});

type Capabilities = ExecutionEnvironmentDescriptor["capabilities"];

/** The daemon's own word on whether it can update itself, for the config the UI reads. */
export const serverUpdateCapabilities = (
  capabilities: Capabilities | undefined,
): Partial<Capabilities> => ({
  ...(capabilities?.serverSelfUpdate === undefined
    ? {}
    : { serverSelfUpdate: capabilities.serverSelfUpdate }),
  ...(capabilities?.serverSelfUpdateProgress === undefined
    ? {}
    : { serverSelfUpdateProgress: capabilities.serverSelfUpdateProgress }),
  ...(capabilities?.serverSelfUpdateBlocked === undefined
    ? {}
    : { serverSelfUpdateBlocked: capabilities.serverSelfUpdateBlocked }),
});

/** Daemons from before server updates answer neither method. */
export const reportsServerUpdates = (capabilities: Capabilities | undefined): boolean =>
  capabilities?.serverSelfUpdate !== undefined ||
  capabilities?.serverSelfUpdateBlocked !== undefined;

const isUpdateError = Schema.is(ServerSelfUpdateError);
const toUpdateError = (cause: unknown): ServerSelfUpdateError =>
  isUpdateError(cause)
    ? cause
    : new ServerSelfUpdateError({
        reason:
          (cause instanceof Error ? cause.message.trim() : "") || "The server did not answer.",
        cause,
      });

async function* followUpdate(
  client: ServerUpdateClient,
  input: ServerSelfUpdateInput,
): AsyncGenerator<ServerSelfUpdateProgressEvent> {
  if (input.stageOnly || input.channel !== undefined) {
    throw new ServerSelfUpdateError({
      reason: "This server can only install a release and restart.",
    });
  }
  // Only the version leaves this client. The daemon decides where the release comes from.
  let update = await client.request<DaemonServerUpdate>("server.update_start", {
    targetVersion: input.targetVersion,
  });
  const { id, targetVersion } = update;
  yield { type: "progress", stage: "downloading" };
  while (update.status === "downloading") {
    await pause();
    let current: DaemonServerUpdate | null;
    try {
      current = (await readStatus(client)).update;
    } catch (cause) {
      if (cause instanceof DaemonRpcError) throw cause;
      // Only the connection is gone. The next one reports how this update ended.
      break;
    }
    if (current?.id !== id) {
      throw new ServerSelfUpdateError({ reason: "The server no longer knows this update." });
    }
    update = current;
  }
  if (update.status === "failed" || update.status === "rolled-back") {
    throw new ServerSelfUpdateError({ reason: update.reason ?? "The server gave no reason." });
  }
  yield { type: "complete", result: { targetVersion, method: "boot-service", updateId: id } };
}

export const updateServerWithProgress = (
  client: ServerUpdateClient,
  input: ServerSelfUpdateInput,
): Stream.Stream<ServerSelfUpdateProgressEvent, ServerSelfUpdateError> =>
  Stream.suspend(() => Stream.fromAsyncIterable(followUpdate(client, input), toUpdateError));

export const updateServer = (
  client: ServerUpdateClient,
  input: ServerSelfUpdateInput,
): Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError> =>
  Effect.tryPromise({
    try: async () => {
      for await (const event of followUpdate(client, input)) {
        if (event.type === "complete") return event.result;
      }
      throw new ServerSelfUpdateError({ reason: "The server did not finish the update." });
    },
    catch: toUpdateError,
  });

/**
 * When this daemon started and how its last update ended. Waits for one that is still running:
 * the new release answers before the updater has accepted it, and may yet be rolled back.
 */
export async function readServerReady(
  client: ServerUpdateClient,
): Promise<Pick<ServerLifecycleReadyPayload, "updateOutcome"> & { readonly startedAtMs: number }> {
  let connectedTo: number | null = null;
  for (;;) {
    const { startedAtMs, update } = await readStatus(client);
    // The client can reconnect by itself, and this session still describes the old release.
    if (connectedTo !== null && startedAtMs !== connectedTo) {
      throw new Error("The server restarted.");
    }
    connectedTo = startedAtMs;
    if (update === null) return { startedAtMs };
    const { status, ...rest } = update;
    if (status !== "downloading" && status !== "installing") {
      return { startedAtMs, updateOutcome: { ...rest, status } };
    }
    await pause();
  }
}
