// @effect-diagnostics nodeBuiltinImport:off - drives a real daemon from outside any Effect runtime.
/**
 * The whole update, from the app's request to its `ready` event, against a real daemon in a
 * temporary HOME under a fake service manager. Linux only, and needs a debug daemon:
 *
 *   cargo build -p kingscode-daemon --bin kingscode
 *   KINGSCODE_TEST_DAEMON_BIN=$PWD/target/debug/kingscode \
 *     pnpm --filter @kingscode/client exec vp test run src/kingsCodeServerUpdate.e2e.test.ts
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  BearerConnectionTarget,
  type PreparedConnection,
} from "@kingscode/client-runtime/connection";
import { RpcSessionFactory, type WsRpcProtocolClient } from "@kingscode/client-runtime/rpc";
import { validateServerUpdateReadyEvent } from "@kingscode/client-runtime/state/server";
import {
  ExecutionEnvironmentDescriptor,
  type ServerLifecycleStreamReadyEvent,
  WS_METHODS,
} from "@kingscode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { KingsCodeDaemonClient } from "./daemonClient.ts";
import { createKingsCodeRpcSessionLayer } from "./kingsCodeAdapter.ts";
import { testKingsCodePlatform } from "./kingsCodeAdapter.testkit.ts";

const binary = process.env.KINGSCODE_TEST_DAEMON_BIN;
const fixture = fileURLToPath(
  new URL("../../../crates/daemon/tests/fixtures/server-update.sh", import.meta.url),
);
const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);

describe.skipIf(!binary || process.platform !== "linux")("updating a real server", () => {
  let home = "";

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "kingscode-update-e2e-"));
    execFileSync("sh", [fixture, binary!, home]);
  }, 60_000);

  afterEach(() => {
    execFileSync(join(home, "bin/systemctl"), ["--user", "stop", "kingscode.service"], {
      env: { ...process.env, HOME: home },
    });
    rmSync(home, { recursive: true, force: true });
  });

  /** Connects like the app does: read the public descriptor, then open a session. */
  async function connect(): Promise<PreparedConnection> {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      try {
        const runtime = JSON.parse(readFileSync(join(home, "data/runtime.json"), "utf8")) as {
          httpUrl: string;
          token: string;
        };
        const response = await fetch(
          new URL("/.well-known/kingscode/environment", runtime.httpUrl),
        );
        const descriptor = decodeDescriptor(await response.json());
        return {
          environmentId: descriptor.environmentId,
          label: "VPS",
          httpBaseUrl: runtime.httpUrl,
          socketUrl: `${runtime.httpUrl.replace("http", "ws").replace(/\/$/, "")}/ws`,
          httpAuthorization: { _tag: "Bearer", token: runtime.token },
          target: BearerConnectionTarget.make({
            environmentId: descriptor.environmentId,
            label: "VPS",
            connectionId: "vps",
          }),
          descriptor,
        };
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    throw new Error("The server never came back.");
  }

  const withSession = <A, E>(
    connection: PreparedConnection,
    use: (client: WsRpcProtocolClient) => Effect.Effect<A, E>,
  ) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const factory = yield* RpcSessionFactory;
          const session = yield* factory.connect(connection);
          yield* session.ready;
          return yield* use(session.client);
        }),
      ).pipe(
        Effect.provide(
          createKingsCodeRpcSessionLayer({
            ...testKingsCodePlatform,
            getDaemonClient: (bootstrap) => new KingsCodeDaemonClient(bootstrap),
          }),
        ),
      ),
    );

  const readReady = (connection: PreparedConnection) =>
    withSession(connection, (client) =>
      client[WS_METHODS.subscribeServerLifecycle]({}).pipe(
        Stream.filter((event): event is ServerLifecycleStreamReadyEvent => event.type === "ready"),
        Stream.take(1),
        Stream.runCollect,
        Effect.map((events) => Array.from(events)[0]!),
      ),
    );

  async function update(targetVersion: string) {
    const before = await connect();
    const events = await withSession(before, (client) =>
      client[WS_METHODS.serverUpdateServerWithProgress]({ targetVersion }).pipe(
        Stream.runCollect,
        Effect.map((collected) => Array.from(collected)),
      ),
    );
    const last = events.at(-1);
    if (last?.type !== "complete") throw new Error("The update never reached the updater.");
    // The old server may still answer until the updater stops it, and the new one before the
    // updater accepts it. Reconnect until one says how this update ended, as the app does.
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const connection = await connect();
      const ready = await Promise.race([
        readReady(connection).catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000)),
      ]);
      if (ready !== null && ready.payload.updateOutcome?.id === last.result.updateId) {
        return { before, events, result: last.result, ready };
      }
    }
    throw new Error("The server never said how the update ended.");
  }

  it("reports the new version once the server runs it", async () => {
    const { before, events, result, ready } = await update("1.1.0");
    expect(before.descriptor?.capabilities.serverSelfUpdate).toBe("boot-service");
    expect(events.map((event) => event.type)).toEqual(["progress", "complete"]);
    await Effect.runPromise(validateServerUpdateReadyEvent(result, ready));
    expect(ready.payload.environment).toMatchObject({
      environmentId: before.environmentId,
      serverVersion: "1.1.0",
    });
  }, 90_000);

  it("reports a rollback with its reason instead of waiting for the new version", async () => {
    const { result, ready } = await update("1.0.2");
    const error = await Effect.runPromise(
      Effect.flip(validateServerUpdateReadyEvent(result, ready)),
    );
    expect(error).toMatchObject({ status: "rolled-back" });
    expect(error.reason).toContain("Restored KingsCode 1.0.0");
    expect(ready.payload.environment.serverVersion).toBe("1.0.0");
  }, 90_000);
});
