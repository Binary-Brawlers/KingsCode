/** KingsCode Connect in this app: keeps the account's machines saved as environments. */
import { CredentialStore, BearerConnectionCredential } from "@kingscode/client-runtime/connection";
import {
  type AtomCommand,
  createAtomCommandScheduler,
  createRuntimeCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@kingscode/client-runtime/state/runtime";
import {
  clearConnect,
  type ConnectLink,
  type ConnectMachine,
  parseConnectLink,
  syncConnect,
} from "@kingscode/client/connect";
import {
  getKingsCodeBrowserDaemonMode,
  getKingsCodeLocalEnvironmentId,
} from "@kingscode/client/daemonBootstrap";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { subscribeBackgroundRefresh } from "../lib/backgroundRefresh";
import { isGuestPage } from "../guestPage";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentCatalog } from "./catalog";
import {
  type ConnectState,
  createConnectController,
  INITIAL_CONNECT_STATE,
} from "./connectController";
import {
  makeConnectOwnership,
  noteConnectRemovals,
  reconcileConnectMachines,
} from "./connectMachines";
import { connectionAtomRuntime } from "./runtime";

const SYNC_INTERVAL_MS = 30_000;
/** The link is a credential, so it is kept in the store that holds every environment's token. */
const LINK_CREDENTIAL_ID = "kingscode-connect-link";
const DISMISSED_STORAGE_KEY = "kingscode:connect-dismissed:v1";

export const connectStateAtom = Atom.make<ConnectState>(INITIAL_CONNECT_STATE).pipe(
  Atom.keepAlive,
  Atom.withLabel("kingscode-connect-state"),
);

/** Machines of the account the user removed from this device. */
export const connectDismissedAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("kingscode-connect-dismissed"),
);

const scheduler = createAtomCommandScheduler();
const serial = { mode: "serial" as const, key: () => "kingscode-connect" };

const loadLinkCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connect:load-link",
  scheduler,
  concurrency: serial,
  execute: (_input: void) =>
    CredentialStore.ConnectionCredentialStore.pipe(
      Effect.flatMap((store) => store.get(LINK_CREDENTIAL_ID)),
      Effect.map((saved) =>
        Option.isSome(saved) && saved.value._tag === "BearerConnectionCredential"
          ? saved.value.token
          : null,
      ),
    ),
});

const saveLinkCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connect:save-link",
  scheduler,
  concurrency: serial,
  execute: (link: ConnectLink) =>
    CredentialStore.ConnectionCredentialStore.pipe(
      Effect.flatMap((store) =>
        store.put(
          LINK_CREDENTIAL_ID,
          new BearerConnectionCredential({ token: JSON.stringify(link) }),
        ),
      ),
    ),
});

const forgetLinkCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connect:forget-link",
  scheduler,
  concurrency: serial,
  execute: (_input: void) =>
    CredentialStore.ConnectionCredentialStore.pipe(
      Effect.flatMap((store) => store.remove(LINK_CREDENTIAL_ID)),
    ),
});

const applyMachinesCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "web:connect:apply-machines",
  scheduler,
  concurrency: serial,
  execute: (input: Parameters<typeof reconcileConnectMachines>[0]) =>
    reconcileConnectMachines(input),
});

async function run<W, A, E>(command: AtomCommand<W, A, E>, input: W): Promise<A> {
  // Failures reach the settings page. The console would get the cause, which can hold the link.
  const result = await runAtomCommand(appAtomRegistry, command, input, {
    reportFailure: false,
    reportDefect: false,
  });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

function readDismissed(): ReadonlyArray<string> {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(DISMISSED_STORAGE_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

const ownership = makeConnectOwnership();

function publishDismissed(): void {
  appAtomRegistry.set(connectDismissedAtom, new Set(ownership.dismissed));
  try {
    window.localStorage.setItem(DISMISSED_STORAGE_KEY, JSON.stringify([...ownership.dismissed]));
  } catch {
    // Without storage, a removed machine returns on the next launch.
  }
}

function currentLocalEnvironmentId(): string | null {
  return getKingsCodeLocalEnvironmentId() ?? getKingsCodeBrowserDaemonMode()?.environmentId ?? null;
}

const PENDING_RETRY_MS = 3_500;
let pendingRetryTimer: number | null = null;
let pendingRetryAttempts = 0;

let polling: "off" | "recovery" | "background" = "off";
let stopPolling: (() => void) | undefined;

function syncPolling(state: ConnectState, pending: boolean) {
  const mode =
    state.status !== "on"
      ? "off"
      : pending || !state.synced || state.error !== null
        ? "recovery"
        : "background";
  if (mode === polling) return;
  stopPolling?.();
  polling = mode;
  const refresh = () => void controller.refresh();
  if (mode === "recovery") {
    // Pending approvals still need the normal fallback after the fast retries.
    const timer = window.setInterval(refresh, SYNC_INTERVAL_MS);
    stopPolling = () => window.clearInterval(timer);
  } else {
    stopPolling =
      mode === "background"
        ? subscribeBackgroundRefresh(refresh, SYNC_INTERVAL_MS, { onReturn: false })
        : undefined;
  }
}

function schedulePendingRetry(state: ConnectState): void {
  if (pendingRetryTimer !== null) {
    window.clearTimeout(pendingRetryTimer);
    pendingRetryTimer = null;
  }
  const localId = currentLocalEnvironmentId();
  const hasPendingRemote =
    state.status === "on" &&
    state.synced &&
    state.machines.some(
      (machine) => machine.environmentId !== localId && machine.route === "pending",
    );
  syncPolling(state, hasPendingRemote);
  if (!hasPendingRemote) {
    pendingRetryAttempts = 0;
    return;
  }
  // Newly auto-accepted computers reconnect after ~1-2s; retry a few times quickly instead of
  // making the user stare at "Waiting for approval" for the full 30s poll interval.
  if (pendingRetryAttempts >= 4) return;
  pendingRetryAttempts += 1;
  pendingRetryTimer = window.setTimeout(() => {
    pendingRetryTimer = null;
    void controller.refresh();
  }, PENDING_RETRY_MS);
}

const controller = createConnectController({
  loadLink: async () => {
    const saved = await run(loadLinkCommand, undefined);
    if (saved === null) return null;
    try {
      return parseConnectLink(saved);
    } catch {
      throw new Error(m(msg("The saved KingsCode Connect link can't be read. Connect again.")));
    }
  },
  saveLink: (link) => run(saveLinkCommand, link),
  forgetLink: () => run(forgetLinkCommand, undefined),
  sync: (link) =>
    syncConnect(link, (size) => crypto.getRandomValues(new Uint8Array(size)), {
      localEnvironmentId: currentLocalEnvironmentId(),
    }),
  clear: clearConnect,
  apply: (machines, isCurrent) =>
    run(applyMachinesCommand, {
      machines,
      ownership,
      isCurrent,
      localEnvironmentId: currentLocalEnvironmentId(),
    }),
  publish: (state) => {
    appAtomRegistry.set(connectStateAtom, state);
    schedulePendingRetry(state);
  },
  partialFailureMessage: () => m(msg("Some machines couldn't be updated. Trying again shortly.")),
});

let started = false;

/** Runs for the life of the page. A guest page has no connections to keep. */
export function startConnectSync(): void {
  if (started || isGuestPage()) return;
  started = true;
  for (const id of readDismissed()) ownership.dismissed.add(id);
  appAtomRegistry.set(connectDismissedAtom, new Set(ownership.dismissed));
  appAtomRegistry.subscribe(
    environmentCatalog.catalogValueAtom,
    (catalog) => {
      if (catalog.isReady && noteConnectRemovals(ownership, catalog.entries)) publishDismissed();
    },
    { immediate: true },
  );
  void controller.start();
}

export const refreshConnect = (): Promise<void> => controller.refresh();

/** Connects this app with a pasted link. Machines removed earlier come back with it. */
export async function connectWithLinkText(text: string): Promise<void> {
  let link: ConnectLink;
  try {
    link = parseConnectLink(text.trim());
  } catch {
    // The parser's own message could quote the pasted secret.
    throw new Error(m(msg("That isn't a valid KingsCode Connect link.")));
  }
  await connectWithLink(link);
}

export async function connectWithLink(link: ConnectLink): Promise<void> {
  const hidden = [...ownership.dismissed];
  ownership.dismissed.clear();
  try {
    await controller.connect(link);
  } catch (error) {
    for (const id of hidden) ownership.dismissed.add(id);
    throw error;
  } finally {
    publishDismissed();
  }
}

export async function disconnectConnect(): Promise<void> {
  await controller.disconnect();
  ownership.dismissed.clear();
  publishDismissed();
}

/** Brings back a machine the user removed from this device. */
export async function restoreConnectMachine(machine: ConnectMachine): Promise<void> {
  ownership.dismissed.delete(machine.environmentId);
  publishDismissed();
  await controller.refresh();
}
