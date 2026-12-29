import {
  connectLinkDeviceId,
  type ConnectLink,
  type ConnectMachine,
} from "@kingscode/client/connect";

/** What the UI may see. The link's token and key stay inside the controller. */
export interface ConnectState {
  readonly status: "loading" | "off" | "connecting" | "on";
  readonly origin: string | null;
  /** Non-secret SHA-256 device ID of this app's current Connect link, if connected. */
  readonly deviceId: string | null;
  readonly machines: ReadonlyArray<ConnectMachine>;
  /** False until the first successful sync of this link. */
  readonly synced: boolean;
  readonly error: string | null;
}

export const INITIAL_CONNECT_STATE: ConnectState = {
  status: "loading",
  origin: null,
  deviceId: null,
  machines: [],
  synced: false,
  error: null,
};

const OFF_STATE: ConnectState = { ...INITIAL_CONNECT_STATE, status: "off" };

export interface ConnectControllerDeps {
  readonly loadLink: () => Promise<ConnectLink | null>;
  readonly saveLink: (link: ConnectLink) => Promise<void>;
  readonly forgetLink: () => Promise<void>;
  readonly sync: (link: ConnectLink) => Promise<ReadonlyArray<ConnectMachine>>;
  /** Drops the endpoints registered by `sync`. */
  readonly clear: () => void;
  /** Applies a machine list to the saved environments and returns the ids that failed. */
  readonly apply: (
    machines: ReadonlyArray<ConnectMachine>,
    isCurrent: () => boolean,
  ) => Promise<ReadonlyArray<string>>;
  readonly publish: (state: ConnectState) => void;
  readonly partialFailureMessage: () => string;
}

/** The message of a sync failure, without the link's secrets in case the cause quotes them. */
export function redactedConnectError(error: unknown, link: ConnectLink): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of [link.token, link.key]) {
    if (secret !== "") message = message.replaceAll(secret, "…");
  }
  return message;
}

export function createConnectController(deps: ConnectControllerDeps) {
  let link: ConnectLink | null = null;
  let state = INITIAL_CONNECT_STATE;
  // Bumped whenever the link changes, so work started for the previous one is dropped.
  let generation = 0;
  let lastSync: Promise<unknown> = Promise.resolve();
  let refreshing: { readonly generation: number; readonly done: Promise<void> } | null = null;

  const publish = (next: ConnectState) => {
    state = next;
    deps.publish(next);
  };

  /** Syncs share global endpoints, so one for a new link waits for the previous one to finish. */
  const sync = (target: ConnectLink, forGeneration: number) => {
    const previous = lastSync;
    const run = (async () => {
      await previous;
      if (forGeneration !== generation) throw new Error("Connect link changed");
      const machines = await deps.sync(target);
      if (forGeneration !== generation) {
        // It may have registered endpoints after the disconnect cleared them.
        deps.clear();
        throw new Error("Connect link changed");
      }
      return machines;
    })();
    lastSync = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const applyMachines = async (machines: ReadonlyArray<ConnectMachine>, forGeneration: number) => {
    const isCurrent = () => forGeneration === generation;
    const failed = await deps.apply(machines, isCurrent);
    if (!isCurrent()) return;
    publish({
      ...state,
      status: "on",
      machines: machines.map(({ bearer: _bearer, ...machine }) => machine),
      synced: true,
      error: failed.length > 0 ? deps.partialFailureMessage() : null,
    });
  };

  const refresh = (): Promise<void> => {
    const target = link;
    if (target === null) return Promise.resolve();
    const forGeneration = generation;
    if (refreshing?.generation === forGeneration) return refreshing.done;
    const done = (async () => {
      try {
        await applyMachines(await sync(target, forGeneration), forGeneration);
      } catch (error) {
        // Machines stay registered through an outage; only a successful list removes them.
        if (forGeneration === generation) {
          publish({ ...state, error: redactedConnectError(error, target) });
        }
      } finally {
        if (refreshing?.generation === forGeneration) refreshing = null;
      }
    })();
    refreshing = { generation: forGeneration, done };
    return done;
  };

  const start = async (): Promise<void> => {
    const forGeneration = generation;
    let saved: ConnectLink | null;
    try {
      saved = await deps.loadLink();
    } catch (error) {
      if (forGeneration !== generation) return;
      publish({ ...OFF_STATE, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    if (forGeneration !== generation) return;
    if (saved === null) {
      publish(OFF_STATE);
      // Finishes a disconnect that was interrupted before it removed every machine.
      await deps.apply([], () => forGeneration === generation).catch(() => undefined);
      return;
    }
    link = saved;
    publish({
      ...INITIAL_CONNECT_STATE,
      status: "on",
      origin: saved.origin,
      deviceId: connectLinkDeviceId(saved),
    });
    await refresh();
  };

  /** Switches to `next` once its service answers; until then the saved link is kept. */
  const connect = async (next: ConnectLink): Promise<void> => {
    const previous = { link, state };
    const forGeneration = ++generation;
    link = null;
    deps.clear();
    publish({
      ...INITIAL_CONNECT_STATE,
      status: "connecting",
      origin: next.origin,
      deviceId: connectLinkDeviceId(next),
    });
    let machines: ReadonlyArray<ConnectMachine>;
    try {
      machines = await sync(next, forGeneration);
      await deps.saveLink(next);
    } catch (error) {
      if (forGeneration !== generation) return;
      deps.clear();
      link = previous.link;
      publish(previous.link === null ? OFF_STATE : previous.state);
      void refresh();
      throw new Error(redactedConnectError(error, next));
    }
    if (forGeneration !== generation) return;
    link = next;
    await applyMachines(machines, forGeneration);
  };

  const disconnect = async (): Promise<void> => {
    const previous = { link, state };
    const forGeneration = ++generation;
    link = null;
    try {
      await deps.forgetLink();
    } catch (error) {
      if (forGeneration === generation) {
        link = previous.link;
        publish(previous.state);
      }
      throw error;
    }
    if (forGeneration !== generation) return;
    deps.clear();
    publish(OFF_STATE);
    const failed = await deps.apply([], () => forGeneration === generation);
    if (failed.length > 0 && forGeneration === generation) {
      publish({ ...OFF_STATE, error: deps.partialFailureMessage() });
    }
  };

  return { start, refresh, connect, disconnect };
}
