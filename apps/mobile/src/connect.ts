// Keeps the KingsCode Connect link in sync with the saved environments, independently of native modules.
import type { ConnectLink, ConnectMachine } from "@kingscode/client/connect";

import { readRouteOrigin } from "./routes.ts";
import type { SavedEnvironment } from "./savedEnvironments.ts";

/** What screens may show about a Connect machine. The bearer never leaves the controller. */
export type ConnectMachineStatus = Omit<ConnectMachine, "bearer" | "httpBaseUrl">;

export interface ConnectState {
  readonly status: "loading" | "unlinked" | "linked";
  readonly isSyncing: boolean;
  readonly machines: readonly ConnectMachineStatus[];
  readonly lastSyncedAtMs?: number | undefined;
  readonly error?: string | undefined;
}

export interface ConnectDependencies {
  readonly parse: (text: string) => ConnectLink;
  readonly loadLink: () => Promise<ConnectLink | null>;
  readonly storeLink: (link: ConnectLink | null) => Promise<void>;
  readonly sync: (link: ConnectLink) => Promise<readonly ConnectMachine[]>;
  /** Drops the registered endpoints. */
  readonly clear: () => void;
  /** Reconciles the saved environments with the latest machine list. */
  readonly apply: (machines: readonly ConnectMachine[]) => Promise<void>;
}

export interface ConnectSave {
  readonly environment: SavedEnvironment;
  readonly credential: string;
}

/** Synthetic Connect endpoints exist only in JavaScript, so native loaders cannot reach them. */
export function isConnectOrigin(url: URL): boolean {
  return url.hostname.endsWith(".kc.invalid");
}

/** A machine is usable only when both its endpoint and its bearer are known. */
export function readConnectEndpoint({ httpBaseUrl, bearer }: ConnectMachine) {
  const origin = httpBaseUrl === undefined ? null : readRouteOrigin(httpBaseUrl);
  return origin && bearer ? { origin, bearer } : null;
}

/**
 * Finds the changes that make the Connect-owned environments match the account. Computers paired
 * directly are never touched. An owned computer without an endpoint is offline, so it is kept.
 */
export function reconcileConnect(
  environments: readonly SavedEnvironment[],
  machines: readonly ConnectMachine[],
  credentials: ReadonlyMap<string, string | null>,
): { readonly saves: readonly ConnectSave[]; readonly removed: readonly SavedEnvironment[] } {
  const saved = new Map(environments.map((environment) => [environment.id, environment]));
  const listed = new Set<string>();
  const saves: ConnectSave[] = [];
  for (const machine of machines) {
    const id = machine.environmentId;
    if (!id.trim() || listed.has(id)) continue;
    listed.add(id);
    const existing = saved.get(id);
    if (existing && !existing.connect) continue;
    const endpoint = readConnectEndpoint(machine);
    if (!endpoint) continue;
    const label = machine.label.trim() || existing?.label || "Computer";
    if (
      existing?.label === label &&
      existing.routes.length === 1 &&
      existing.routes[0] === endpoint.origin &&
      credentials.get(id) === endpoint.bearer
    )
      continue;
    saves.push({
      environment: { id, label, routes: [endpoint.origin], connect: true },
      credential: endpoint.bearer,
    });
  }
  return {
    saves,
    removed: environments.filter(({ id, connect }) => connect && !listed.has(id)),
  };
}

/** Runs link changes and syncs one at a time, and publishes a state that holds no secrets. */
export function createConnectController(dependencies: ConnectDependencies) {
  const listeners = new Set<() => void>();
  let state: ConnectState = { status: "loading", isSyncing: false, machines: [] };
  let link: ConnectLink | null | undefined;
  let queue: Promise<void> = Promise.resolve();
  let queued = 0;

  function update(patch: Partial<ConnectState>) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }

  function enqueue(operation: () => Promise<void>): Promise<void> {
    queued += 1;
    const result = queue.then(operation).finally(() => {
      queued -= 1;
    });
    queue = result.catch(() => {});
    return result;
  }

  async function applyMachines(machines: readonly ConnectMachine[]) {
    let error: string | undefined;
    try {
      await dependencies.apply(machines);
    } catch {
      error = "Could not save the computers from KingsCode Connect.";
    }
    update({
      status: "linked",
      isSyncing: false,
      machines: machines.map(({ environmentId, label, kind, online, route }) => ({
        environmentId,
        label,
        kind,
        online,
        route,
      })),
      lastSyncedAtMs: Date.now(),
      error,
    });
  }

  async function syncOnce() {
    if (link === undefined) {
      try {
        link = await dependencies.loadLink();
      } catch {
        update({ error: "Could not read the saved Connect link." });
        return;
      }
    }
    if (link === null) {
      // Finishes a disconnect that stopped before every computer was removed.
      await dependencies.apply([]).catch(() => {});
      if (state.status !== "unlinked") update({ status: "unlinked", error: undefined });
      return;
    }
    update({ status: "linked", isSyncing: true });
    let machines: readonly ConnectMachine[];
    try {
      machines = await dependencies.sync(link);
    } catch {
      // A failed sync says nothing about which computers exist, so all of them stay. The cause can
      // contain the account token.
      update({ isSyncing: false, error: "Could not reach KingsCode Connect." });
      return;
    }
    await applyMachines(machines);
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Joins the running operation instead of queueing another sync behind it. */
    sync: () => (queued > 0 ? queue : enqueue(syncOnce)),
    /** Checks a pasted link or Cloud-paired link against the service before storing it. */
    connect: (input: string | ConnectLink) =>
      enqueue(async () => {
        if (link === undefined) {
          try {
            link = await dependencies.loadLink();
          } catch {
            throw new Error("Could not read the saved Connect link.");
          }
        }
        if (link) throw new Error("Disconnect the current Connect link first.");
        let next: ConnectLink;
        if (typeof input === "string") {
          try {
            next = dependencies.parse(input.trim());
          } catch {
            throw new Error(
              "That isn’t a KingsCode Connect link. Copy the whole link and try again.",
            );
          }
        } else {
          next = input;
        }
        let machines: readonly ConnectMachine[];
        try {
          machines = await dependencies.sync(next);
        } catch {
          dependencies.clear();
          throw new Error("Could not reach KingsCode Connect with this link.");
        }
        try {
          await dependencies.storeLink(next);
        } catch {
          dependencies.clear();
          throw new Error("Could not save the Connect link on this device.");
        }
        link = next;
        await applyMachines(machines);
      }),
    /** Deletes the link first, so a restart cannot bring its computers back. */
    disconnect: () =>
      enqueue(async () => {
        try {
          await dependencies.storeLink(null);
        } catch {
          throw new Error("Could not remove the Connect link. Try again.");
        }
        link = null;
        try {
          // Endpoints stay registered until each computer has released its push registration.
          await dependencies.apply([]);
        } catch {
          throw new Error("Disconnected, but some computers could not be removed yet.");
        } finally {
          dependencies.clear();
          update({
            status: "unlinked",
            isSyncing: false,
            machines: [],
            lastSyncedAtMs: undefined,
            error: undefined,
          });
        }
      }),
  };
}

export type ConnectController = ReturnType<typeof createConnectController>;
