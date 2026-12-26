import type { PreparedConnection } from "@kingscode/client-runtime/connection";
import type { DesktopSshEnvironmentTarget, EnvironmentId } from "@kingscode/contracts";
import * as Option from "effect/Option";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { fetchFromConnection } from "./peerPairingCode";

/** Where a route starts or ends: an SSH environment, or null for this computer. */
type RouteEnd = DesktopSshEnvironmentTarget | null;

/** Undefined when this app does not hold the machine's connection itself. */
function routeEnd(connection: PreparedConnection): RouteEnd | undefined {
  const { target } = connection;
  if (target._tag === "PrimaryConnectionTarget") return null;
  if (target._tag !== "SshConnectionTarget") return undefined;
  const entry = appAtomRegistry
    .get(environmentCatalog.catalogValueAtom)
    .entries.get(connection.environmentId);
  const route =
    entry &&
    [entry, ...(entry.alternateRoutes ?? [])].find(
      ({ target: candidate }) =>
        candidate._tag === "SshConnectionTarget" && candidate.connectionId === target.connectionId,
    );
  const profile = route && Option.getOrUndefined(route.profile);
  return profile?._tag === "SshConnectionProfile" ? profile.target : undefined;
}

const routeBridge = () =>
  typeof window === "undefined" ? undefined : window.desktopBridge?.openSshPeerRoute;

/** Whether agents on `source` could reach `target` over SSH connections this desktop app holds. */
export function canOpenPeerRoute(
  source: PreparedConnection | null,
  target: PreparedConnection | null,
): boolean {
  if (!routeBridge() || source === null || target === null) return false;
  if (source.environmentId === target.environmentId) return false;
  const from = routeEnd(source);
  const to = routeEnd(target);
  return from !== undefined && to !== undefined && (from === null) !== (to === null);
}

/** The port in a daemon's answer, or null for anything but a plain loopback origin. */
export function peerRoutePort(httpBaseUrl: unknown): number | null {
  const match =
    typeof httpBaseUrl === "string" ? /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(httpBaseUrl) : null;
  const port = Number(match?.[1]);
  return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : null;
}

/**
 * Opens a route from `source` to `target` and returns the address `source` reaches it at. With
 * `linkedEnvironmentId`, the target answers only while that environment holds a link there.
 * Null when there is nothing to open, or the target runs a version without peer routes.
 */
export async function openPeerRoute(
  source: PreparedConnection,
  target: PreparedConnection,
  options: { linkedEnvironmentId?: EnvironmentId; signal?: AbortSignal } = {},
): Promise<string | null> {
  const open = routeBridge();
  const [from, to] = [routeEnd(source), routeEnd(target)];
  if (!open || from === undefined || to === undefined || (from === null) === (to === null))
    return null;
  const { linkedEnvironmentId, signal = new AbortController().signal } = options;
  const reply = await fetchFromConnection(
    target,
    "/api/peer-link/endpoint",
    signal,
    linkedEnvironmentId === undefined ? {} : { linkedEnvironmentId },
  );
  if (reply === null || reply.status === 404 || reply.status === 405) return null;
  if (reply.status === 401 || reply.status === 403) return null;
  if (!reply.ok) throw new Error("The machine could not open its peer listener.");
  const body = (await reply.json()) as { readonly httpBaseUrl?: unknown } | null;
  const targetPort = peerRoutePort(body?.httpBaseUrl);
  if (targetPort === null || signal.aborted) return null;
  await open({ source: from, target: to, targetPort });
  return `http://127.0.0.1:${targetPort}`;
}
