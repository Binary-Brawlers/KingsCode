import { getConnectPreviewEndpoint } from "@kingscode/client/connect";
import type {
  KingsCodeLocalPreviewInput,
  KingsCodePreviewRegistry,
} from "@kingscode/client/kingsCodePlatformHooks";
import type {
  PreviewCloseTunnelParams,
  PreviewCloseTunnelResult,
  PreviewOpenTunnelParams,
  PreviewOpenTunnelResult,
} from "@kingscode/protocol";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { isTauriRuntime } from "../bridge/tauriNative";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { createKingsCodePreviewRegistry, type PreviewLoopbackTarget } from "./kingsCodePreview";

class PreviewRequestError extends Schema.TaggedError<PreviewRequestError>()("PreviewRequestError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

function previewRequest<A>(request: () => Promise<A>) {
  return Effect.tryPromise({
    try: request,
    catch: (cause) => new PreviewRequestError({ message: "Preview request failed", cause }),
  });
}

export function createWebPreviewRegistry({
  connection,
  isLocalConnection,
  isBrowserDaemonActive,
  runDaemonRpc,
}: KingsCodeLocalPreviewInput): KingsCodePreviewRegistry {
  const openPreviewForward = Effect.fn("kingsCodeAdapter.openPreviewForward")(function* ({
    port,
    host,
  }: PreviewLoopbackTarget) {
    const desktopBridge = isTauriRuntime() ? window.desktopBridge : undefined;
    const target = connection.target;
    if (desktopBridge && target._tag === "SshConnectionTarget") {
      // The catalog depends on this adapter's runtime, and is ready by the first preview.
      const { environmentCatalog } = yield* previewRequest(() => import("../connection/catalog"));
      const entry = appAtomRegistry
        .get(environmentCatalog.catalogValueAtom)
        .entries.get(connection.environmentId);
      const route =
        entry &&
        [entry, ...(entry.alternateRoutes ?? [])].find(
          ({ target: candidate }) =>
            candidate._tag === "SshConnectionTarget" &&
            candidate.connectionId === target.connectionId,
        );
      const profile = route && Option.getOrUndefined(route.profile);
      if (profile?._tag !== "SshConnectionProfile") {
        return yield* new PreviewRequestError({
          message: "The SSH preview target is unavailable.",
        });
      }
      const sshTarget = profile.target;
      const { localPort } = yield* previewRequest(() =>
        desktopBridge.openSshPreviewForward(sshTarget, port, host),
      );
      return {
        baseUrl: `http://127.0.0.1:${localPort}/`,
        close: Effect.ignore(
          previewRequest(() => desktopBridge.closeSshPreviewForward(sshTarget, localPort)),
        ),
      };
    }

    const auth = connection.httpAuthorization;
    if (!isBrowserDaemonActive && (!desktopBridge || auth?._tag !== "Bearer")) {
      return yield* new PreviewRequestError({
        message: "Preview forwarding is unavailable on this connection.",
      });
    }

    const request: PreviewOpenTunnelParams = {
      port,
      ...(host === undefined ? {} : { host }),
    };
    const { token, proxyPath, tunnelPath } = yield* runDaemonRpc<PreviewOpenTunnelResult>(
      "preview.open_tunnel",
      request,
    );
    const closeRequest: PreviewCloseTunnelParams = { token };
    const closeTunnel = Effect.ignore(
      runDaemonRpc<PreviewCloseTunnelResult>("preview.close_tunnel", closeRequest),
    );
    if (desktopBridge && auth?._tag === "Bearer") {
      // A relayed host has a placeholder URL that only the page can reach, so the native proxy
      // needs the Connect credentials to join the relay itself.
      const connect = getConnectPreviewEndpoint(connection.httpBaseUrl);
      const { localPort } = yield* previewRequest(() =>
        desktopBridge.openPreviewTunnelProxy({
          httpBaseUrl: connection.httpBaseUrl,
          bearerToken: auth.token,
          tunnelPath,
          ...(connect === undefined ? {} : { connect }),
        }),
      ).pipe(Effect.onError(() => closeTunnel));
      return {
        baseUrl: `http://127.0.0.1:${localPort}/`,
        close: Effect.ignore(
          previewRequest(() => desktopBridge.closePreviewTunnelProxy(localPort)),
        ).pipe(Effect.andThen(closeTunnel)),
      };
    }
    return {
      baseUrl: `${new URL(connection.httpBaseUrl).origin}${proxyPath}`,
      close: closeTunnel,
    };
  });
  const localPreview = isLocalConnection || isDesktopLocalConnectionTarget(connection.target);
  return createKingsCodePreviewRegistry(
    localPreview
      ? {}
      : {
          openForward: openPreviewForward,
          defaultForwardHost:
            isTauriRuntime() && connection.target._tag === "SshConnectionTarget"
              ? "127.0.0.1"
              : undefined,
        },
  );
}
