import { useAtomValue } from "@effect/atom-react";
import { PREVIEW_STREAM_BASE_PATH } from "@kingscode/client-runtime/preview/server-browser-stream";
import {
  type DeviceHubAccess,
  resolveDeviceHubAccess,
} from "@kingscode/client-runtime/state/deviceHubAccess";
import type { EnvironmentId } from "@kingscode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import {
  getKingsCodeDaemonBootstrap,
  getKingsCodeLocalEnvironmentId,
  isKingsCodeDaemonActive,
} from "@kingscode/client/daemonBootstrap";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";

const ACCESS_RETRY_INTERVAL_MS = 10_000;

const ticketSchema = Schema.Struct({ ticket: Schema.NonEmptyString });
const resolveKingsCodePreviewStreamAccess = Effect.fn("preview.streamAccess")(function* (
  httpBaseUrl: string,
  token: string,
) {
  const origin = httpBaseUrl.replace(/\/+$/, "");
  const response = yield* HttpClientRequest.post(origin + "/api/auth/websocket-ticket/media").pipe(
    HttpClientRequest.bearerToken(token),
    HttpClient.execute,
    Effect.flatMap(HttpClientResponse.filterStatusOk),
  );
  const payload = yield* Schema.decodeUnknownEffect(ticketSchema)(yield* response.json);
  const httpBase = origin + PREVIEW_STREAM_BASE_PATH;
  return {
    httpBase,
    wsBase: httpBase.replace(/^http/, "ws"),
    query: { wsTicket: payload.ticket },
    credentials: false,
  } satisfies DeviceHubAccess;
});

const previewStreamAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) =>
      Effect.gen(function* () {
        if (isKingsCodeDaemonActive() && environmentId === getKingsCodeLocalEnvironmentId()) {
          const bootstrap = getKingsCodeDaemonBootstrap();
          if (bootstrap === null) return yield* Effect.never;
          return yield* resolveKingsCodePreviewStreamAccess(bootstrap.httpUrl, bootstrap.token);
        }
        const prepared = Option.getOrNull(
          get(environmentSession.preparedConnectionValueAtom(environmentId)),
        );
        if (prepared === null) return yield* Effect.never;
        return yield* resolveDeviceHubAccess({ prepared, hubBasePath: PREVIEW_STREAM_BASE_PATH });
      }),
    )
    .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`preview-stream-access:${environmentId}`)),
);

// Only a surface the user is looking at retries a failed lookup; one-shot readers such as
// picture-in-picture see the failure at once.
const retryingPreviewStreamAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const access = previewStreamAccessAtom(environmentId);
    const result = get(access);
    if (AsyncResult.isFailure(result)) {
      const timer = setTimeout(() => get.refresh(access), ACCESS_RETRY_INTERVAL_MS);
      get.addFinalizer(() => clearTimeout(timer));
    }
    return result;
  }),
);

export function usePreviewStreamAccess(
  environmentId: EnvironmentId,
  options?: { readonly retry: boolean },
): DeviceHubAccess | null {
  const result = useAtomValue(
    options?.retry
      ? retryingPreviewStreamAccessAtom(environmentId)
      : previewStreamAccessAtom(environmentId),
  );
  return AsyncResult.isSuccess(result) ? result.value : null;
}

export function refreshPreviewStreamAccess(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(previewStreamAccessAtom(environmentId));
}

export function readPreviewStreamAccess(
  environmentId: EnvironmentId,
  refresh: boolean,
): Promise<DeviceHubAccess | null> {
  const atom = previewStreamAccessAtom(environmentId);
  if (refresh) appAtomRegistry.refresh(atom);
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, atom, { suspendOnWaiting: true }).pipe(
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => null),
    ),
  );
}
