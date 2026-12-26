import { useAtomValue } from "@effect/atom-react";
import type { PreparedConnection } from "@kingscode/client-runtime/connection";
import * as Option from "effect/Option";
import { useEffect, useEffectEvent } from "react";

import { environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironments } from "../../state/environments";
import { canOpenPeerRoute, openPeerRoute } from "../../state/peerRoutes";
import { preparedConnectionsAtom } from "../../state/session";

/** After a dropped connection, sshd can hold the old forward's port for a while. */
const RETRY_MS = 30_000;

/**
 * Restores the SSH routes of links the user already approved, whenever a machine connects. Each
 * machine is asked whether the other still holds a link there, so a revoked link gets no route.
 */
export function PeerRouteCoordinator() {
  const { environments } = useEnvironments();
  const connectedIds = environments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => environment.environmentId);
  const connections = useAtomValue(preparedConnectionsAtom(environmentIdsKey(connectedIds)))
    .map((connection) => Option.getOrNull(connection))
    .filter((connection): connection is PreparedConnection => connection !== null);
  // A new SSH connection has a new local address, and has lost the routes of the old one.
  const generation = JSON.stringify(
    connections.map(({ environmentId, httpBaseUrl }) => [environmentId, httpBaseUrl]),
  );
  const pairs = useEffectEvent(() =>
    connections.flatMap((source) =>
      connections
        .filter((target) => canOpenPeerRoute(source, target))
        .map((target) => ({ source, target })),
    ),
  );
  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- SSH forwards live outside React and are lost with each connection
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const restore = async (wanted: ReturnType<typeof pairs>) => {
      const failed: typeof wanted = [];
      for (const pair of wanted) {
        if (signal.aborted) return;
        await openPeerRoute(pair.source, pair.target, {
          linkedEnvironmentId: pair.source.environmentId,
          signal,
        }).catch(() => failed.push(pair));
      }
      if (failed.length > 0 && !signal.aborted) {
        timer = setTimeout(() => void restore(failed), RETRY_MS);
      }
    };
    void restore(pairs());
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [generation]);
  return null;
}
