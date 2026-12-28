/**
 * Persistent Excalidraw boards (`boards.*`): KingsCode client adapter bridge.
 *
 * Uses `daemonTopicStream` for `boards.subscribe` so reconnects emit a `{ kind: "resync" }`
 * signal and remote clients never silently miss updates.
 */
import {
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  authScopeRequiredResponse,
  BoardRpcError,
  EnvironmentAuthorizationError,
  WS_METHODS,
  type BoardTopicEvent,
} from "@kingscode/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { DaemonRpcError } from "./daemonClient.ts";
import { daemonTopicStream, type AutomationDaemonClient } from "./kingsCodeAutomation.ts";

export const BOARD_RPC_METHODS: ReadonlySet<string> = new Set([
  WS_METHODS.boardsList,
  WS_METHODS.boardsGet,
  WS_METHODS.boardsCreate,
  WS_METHODS.boardsUpdate,
  WS_METHODS.boardsSetPreview,
  WS_METHODS.boardsAckShared,
  WS_METHODS.boardsRevertToAgentBaseline,
  WS_METHODS.boardsDelete,
  WS_METHODS.boardsPreviewUrl,
  WS_METHODS.boardsExportFile,
  WS_METHODS.boardsSubscribe,
]);

const BOARD_READ_METHODS: ReadonlySet<string> = new Set([
  WS_METHODS.boardsList,
  WS_METHODS.boardsGet,
  WS_METHODS.boardsPreviewUrl,
  WS_METHODS.boardsSubscribe,
]);

export const handlesBoards = (method: string): boolean => BOARD_RPC_METHODS.has(method);

function toBoardRpcError(
  method: string,
  error: unknown,
): BoardRpcError | EnvironmentAuthorizationError {
  if (error instanceof DaemonRpcError && error.code === "forbidden") {
    const scope =
      method === WS_METHODS.boardsExportFile
        ? AuthFilesystemWriteScope
        : BOARD_READ_METHODS.has(method)
          ? AuthOrchestrationReadScope
          : AuthOrchestrationOperateScope;
    return new EnvironmentAuthorizationError({
      ...authScopeRequiredResponse(scope),
      message: "This session lacks permission for this board operation.",
    });
  }
  return new BoardRpcError({
    code: error instanceof DaemonRpcError ? error.code : "unavailable",
    message: error instanceof Error ? error.message : String(error),
  });
}

export function invokeBoardRpc(
  client: AutomationDaemonClient,
  method: string,
  payload: unknown,
): Stream.Stream<BoardTopicEvent, Error> | Effect.Effect<unknown, Error> {
  if (method === WS_METHODS.boardsSubscribe) {
    return daemonTopicStream<BoardTopicEvent>({
      client,
      topic: "boards",
      method,
      params: {},
      mapSnapshot: () => ({ kind: "resync" }),
      mapUpdate: (raw) => raw as BoardTopicEvent,
      fullSnapshotUpdates: false,
    }).pipe(Stream.mapError((cause) => toBoardRpcError(method, cause)));
  }
  return Effect.tryPromise({
    try: () => client.request(method, payload ?? {}),
    catch: (cause) => toBoardRpcError(method, cause),
  });
}
