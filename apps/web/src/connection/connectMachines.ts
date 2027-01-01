/** Turns the machines of a KingsCode Connect account into ordinary saved bearer environments. */
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  type ConnectionCatalogEntry,
  connectionRouteId,
  connectionRoutes,
  EnvironmentRegistry,
} from "@kingscode/client-runtime/connection";
import { deriveWsBaseUrl, normalizeHttpBaseUrl } from "@kingscode/client-runtime/environment";
import type { ConnectMachine } from "@kingscode/client/connect";
import { EnvironmentId } from "@kingscode/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SubscriptionRef from "effect/SubscriptionRef";

const CONNECT_ROUTE_PREFIX = "kingscode-connect:";

/** The route id is the ownership record: it is saved with the environment and survives restarts. */
export function connectRouteId(environmentId: string): string {
  return `${CONNECT_ROUTE_PREFIX}${environmentId}`;
}

export function isConnectRouteId(routeId: string): boolean {
  return routeId.startsWith(CONNECT_ROUTE_PREFIX);
}

export function hasConnectRoute(entry: ConnectionCatalogEntry): boolean {
  return connectionRoutes(entry).some((route) => isConnectRouteId(connectionRouteId(route.target)));
}

/** What this page has registered and hidden. Lives as long as the page. */
export interface ConnectOwnership {
  /** The endpoint last registered for each environment, so an unchanged one keeps its session. */
  readonly applied: Map<string, string>;
  /** Machines the user removed from this device; they stay on the account. */
  readonly dismissed: Set<string>;
  /** Environments this module is removing, to tell them from the user's own removals. */
  readonly removing: Set<string>;
  /** Connect environments the catalog has shown. */
  readonly seen: Set<string>;
}

export function makeConnectOwnership(dismissed: Iterable<string> = []): ConnectOwnership {
  return {
    applied: new Map(),
    dismissed: new Set(dismissed),
    removing: new Set(),
    seen: new Set(),
  };
}

/**
 * Follows the catalog and hides a machine once the user removes its environment, so the next sync
 * does not bring it back. Returns whether the hidden machines changed.
 */
export function noteConnectRemovals(
  ownership: ConnectOwnership,
  entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>,
): boolean {
  let changed = false;
  for (const id of ownership.seen) {
    const entry = entries.get(EnvironmentId.make(id));
    if (entry !== undefined && hasConnectRoute(entry)) continue;
    ownership.seen.delete(id);
    // A machine that kept another route, or became this computer, is skipped by the sync anyway.
    if (!ownership.removing.delete(id) && entry === undefined) {
      ownership.applied.delete(id);
      ownership.dismissed.add(id);
      changed = true;
    }
  }
  for (const [id, entry] of entries) {
    if (hasConnectRoute(entry)) ownership.seen.add(id);
  }
  return changed;
}

function connectRegistration(
  environmentId: EnvironmentId,
  machine: ConnectMachine,
  endpoint: { readonly httpBaseUrl: string; readonly bearer: string },
): BearerConnectionRegistration {
  const connectionId = connectRouteId(environmentId);
  const label = machine.label.trim() || environmentId;
  const httpBaseUrl = normalizeHttpBaseUrl(endpoint.httpBaseUrl);
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({ environmentId, label, connectionId }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId,
      label,
      httpBaseUrl,
      wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
    }),
    credential: new BearerConnectionCredential({ token: endpoint.bearer }),
  });
}

/**
 * Registers reachable machines and removes the Connect route of machines no longer on the account.
 * An environment saved any other way is never touched: it is skipped here, and one that gained its
 * own route after Connect added it only loses the Connect route. Returns the ids that failed, which
 * the next sync retries.
 */
export const reconcileConnectMachines = Effect.fn("web.connect.reconcileMachines")(
  function* (input: {
    readonly machines: ReadonlyArray<ConnectMachine>;
    readonly ownership: ConnectOwnership;
    readonly localEnvironmentId: string | null;
    /** False once the account was changed or disconnected while this sync was in flight. */
    readonly isCurrent: () => boolean;
  }) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const { applied, dismissed, removing } = input.ownership;
    const failed: string[] = [];
    const listed = new Set(
      input.machines
        .filter((machine) => machine.environmentId !== input.localEnvironmentId)
        .map((machine) => machine.environmentId),
    );

    for (const [environmentId, entry] of yield* SubscriptionRef.get(registry.entries)) {
      if (!input.isCurrent()) return failed;
      if (listed.has(environmentId) || !hasConnectRoute(entry)) continue;
      removing.add(environmentId);
      const removed = yield* registry
        .removeRoute(environmentId, connectRouteId(environmentId))
        .pipe(Effect.exit);
      if (Exit.isFailure(removed)) {
        removing.delete(environmentId);
        failed.push(environmentId);
      } else {
        applied.delete(environmentId);
      }
    }

    for (const machine of input.machines) {
      if (!input.isCurrent()) return failed;
      const { httpBaseUrl, bearer } = machine;
      // An offline or unapproved machine has no endpoint; a saved one keeps its last.
      if (httpBaseUrl === undefined || bearer === undefined) continue;
      if (machine.environmentId.trim() === "") continue;
      if (machine.environmentId === input.localEnvironmentId) continue;
      if (dismissed.has(machine.environmentId)) continue;
      const environmentId = EnvironmentId.make(machine.environmentId);
      const entry = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
      if (entry !== undefined && !hasConnectRoute(entry)) continue;
      // Registering restarts the connection, so only a changed endpoint is registered again.
      const signature = [machine.label, httpBaseUrl, bearer].join("\0");
      if (entry !== undefined && applied.get(environmentId) === signature) continue;
      // Suspended so a malformed endpoint fails this machine only.
      const registered = yield* Effect.suspend(() =>
        registry.register(connectRegistration(environmentId, machine, { httpBaseUrl, bearer })),
      ).pipe(Effect.exit);
      if (Exit.isFailure(registered)) {
        failed.push(environmentId);
      } else if (registered.value) {
        applied.set(environmentId, signature);
        removing.delete(environmentId);
      }
    }
    return failed;
  },
);
