import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ThreadId,
  WS_METHODS,
  type AttachmentCreateUploadUrlInput,
  type AttachmentCreateUploadUrlResult,
  type AttachmentDeleteInput,
} from "@kingscode/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { RpcPermissionGuard } from "../rpc/client.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createAssetEnvironmentAtoms } from "./assets.ts";
import { executeAtomQuery, type AtomCommand } from "./runtime.ts";
import {
  formatAttachmentSize,
  runAttachmentUploadCycle,
  verifyPersistedAttachmentUpload,
} from "./attachments.ts";

const environmentId = EnvironmentId.make("environment-1");
const registry = {} as AtomRegistry.AtomRegistry;

type CreateUploadUrlCommand = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: AttachmentCreateUploadUrlInput },
  AttachmentCreateUploadUrlResult,
  never
>;

type RemoveCommand = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: AttachmentDeleteInput },
  unknown,
  never
>;

function makeCreateUploadUrl(attachmentId: string): CreateUploadUrlCommand {
  return {
    label: "test:create-upload-url",
    run: () =>
      Effect.succeed({
        attachmentId,
        relativeUrl: `/api/attachments/upload/${attachmentId}`,
        expiresAt: 1,
      }),
  };
}

const removeCalls: string[] = [];
const remove: RemoveCommand = {
  label: "test:remove",
  run: (_registry, input) =>
    Effect.sync(() => {
      removeCalls.push(input.input.attachmentId);
    }),
};

const uploadInput: AttachmentCreateUploadUrlInput = {
  type: "file",
  name: "report.pdf",
  mimeType: "application/pdf",
  sizeBytes: 3,
};

describe("runAttachmentUploadCycle", () => {
  it.effect("aborts the transfer and deletes the fresh mint when interrupted", () =>
    Effect.gen(function* () {
      removeCalls.length = 0;
      const transferStarted = Promise.withResolvers<void>();
      let aborted = false;
      const cycle = yield* Effect.forkChild(
        runAttachmentUploadCycle({
          registry,
          createUploadUrl: makeCreateUploadUrl("pending-cancelled"),
          remove,
          environmentId,
          upload: uploadInput,
          resolveUploadUrl: () => "https://environment.test/upload",
          transport: () =>
            Effect.callback<void>(() => {
              transferStarted.resolve();
              return Effect.sync(() => {
                aborted = true;
              });
            }),
        }),
      );
      yield* Effect.promise(() => transferStarted.promise);
      yield* Fiber.interrupt(cycle);

      expect(aborted).toBe(true);
      expect(removeCalls).toEqual(["pending-cancelled"]);
    }),
  );

  it.effect("keeps the minted id on transfer failure so the caller can retry or release", () =>
    Effect.gen(function* () {
      removeCalls.length = 0;
      const result = yield* runAttachmentUploadCycle({
        registry,
        createUploadUrl: makeCreateUploadUrl("pending-failed"),
        remove,
        environmentId,
        upload: uploadInput,
        resolveUploadUrl: () => "https://environment.test/upload",
        transport: () => Effect.fail({ _tag: "UploadRejected", status: 413 } as const),
      });

      expect(result).toMatchObject({
        status: "failed",
        step: "transfer",
        attachmentId: "pending-failed",
      });
      expect(removeCalls).toEqual([]);
    }),
  );
});

describe("verifyPersistedAttachmentUpload", () => {
  it.effect("hits the server on every verification instead of reusing a cached failure", () =>
    Effect.gen(function* () {
      let lookups = 0;
      const assetUrlAtom = Atom.make(
        Effect.promise(() => Promise.resolve()).pipe(
          Effect.flatMap(() => {
            lookups += 1;
            return lookups === 1
              ? Effect.fail({ _tag: "TransportError" } as const)
              : Effect.succeed({ url: "/api/assets/pending-1" });
          }),
        ),
      ).pipe(Atom.swr({ staleTime: 60_000 }), Atom.keepAlive);
      const liveRegistry = AtomRegistry.make();

      const verify = verifyPersistedAttachmentUpload({
        registry: liveRegistry,
        createAssetUrl: () => assetUrlAtom,
        environmentId,
        attachmentId: "pending-1",
      });

      expect(yield* verify).toMatchObject({ status: "failed" });
      expect(yield* verify).toEqual({ status: "verified" });
      expect(lookups).toBe(2);
    }),
  );
});

describe("formatAttachmentSize", () => {
  it.each([
    [0, "0 bytes"],
    [1, "1 KB"],
    [1_047_552, "1023 KB"],
    [1_047_553, "1.0 MB"],
    [1_048_575, "1.0 MB"],
    [1_048_576, "1.0 MB"],
  ])("formats %d bytes as %s", (sizeBytes, label) => {
    expect(formatAttachmentSize(sizeBytes)).toBe(label);
  });
});

describe("createAssetEnvironmentAtoms", () => {
  it.effect(
    "fails cleanly instead of throwing a yield* TypeError on non-yieldable RPC errors",
    () =>
      Effect.gen(function* () {
        const target = new PrimaryConnectionTarget({
          environmentId,
          label: "Local",
          httpBaseUrl: "http://127.0.0.1:8787",
          wsBaseUrl: "ws://127.0.0.1:8787",
        });
        const rpcError = new Error(
          "path '/outside/01-services-list.png' is outside workspace root",
        );
        const mockClient = {
          [WS_METHODS.assetsCreateUrl]: () => Effect.fail(rpcError),
        } as unknown as WsRpcProtocolClient;
        const mockSession = {
          client: mockClient,
          initialConfig: Effect.die("unused"),
          subscribeServerConfig: () => {
            throw new Error("unused");
          },
          ready: Effect.void,
          probe: Effect.void,
          inboundFrames: Effect.succeed(0),
          closed: Effect.never,
        } as RpcSession;
        const stateRef = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
        });
        const sessionRef = yield* SubscriptionRef.make(Option.some(mockSession));
        const supervisor = {
          target,
          state: stateRef,
          session: sessionRef,
        } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const runStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["runStream"] = (
          _id,
          stream,
        ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const envRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          runStream,
          followStream: runStream,
          stateChanges: () => Stream.never,
          retryNow: () => Effect.void,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, envRegistry),
            Layer.succeed(RpcPermissionGuard, { authorize: () => Effect.void }),
          ),
        );
        const liveRegistry = AtomRegistry.make();
        const assets = createAssetEnvironmentAtoms(runtime);
        const result = yield* Effect.promise(() =>
          executeAtomQuery(
            liveRegistry,
            assets.createUrl({
              environmentId,
              input: {
                resource: {
                  _tag: "media-file",
                  threadId: ThreadId.make("thread-1"),
                  path: "/outside/01-services-list.png",
                },
              },
            }),
            { reportFailure: false, reportDefect: false },
          ),
        );

        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(Cause.hasDies(result.cause)).toBe(false);
          expect(Cause.squash(result.cause)).toBe(rpcError);
        }
      }),
  );
});
