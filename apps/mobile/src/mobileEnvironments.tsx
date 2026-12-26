// Shares the saved environments and their live connections across router screens.
import {
  clearConnect,
  parseConnectLink,
  syncConnect,
  type ConnectMachine,
} from "@kingscode/client/connect";
import { getRandomBytes, randomUUID } from "expo-crypto";
import * as Linking from "expo-linking";
import * as Notifications from "expo-notifications";
import * as QuickActions from "expo-quick-actions";
import type { OrchestrationV2ThreadProjection } from "@kingscode/contracts";
import {
  type Href,
  useGlobalSearchParams,
  usePathname,
  useRootNavigationState,
  useRouter,
  useSegments,
} from "expo-router";
import { useShareIntentContext } from "expo-share-intent";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";
import { AppState } from "react-native";

import {
  createConnectController,
  readConnectEndpoint,
  reconcileConnect,
  type ConnectController,
} from "./connect.ts";
import { pairWithDaemon } from "./daemon.ts";
import {
  loadConnectLink,
  loadEnvironments,
  readCredential,
  storeConnectLink,
  updateEnvironmentStorage,
} from "./environmentStorage.ts";
import { isLiveThread } from "./inbox.ts";
import { subscribeAppActive, subscribeNetwork } from "./mobileKingsCodePlatform.ts";
import {
  cacheOfflineShell,
  cacheOfflineThread,
  clearOfflineCache,
  flushOfflineWrites,
  forgetOfflineEnvironment,
  readOfflineShells,
} from "./offlineCache.ts";
import {
  selectOfflineSnapshot,
  type OfflineShell,
  type OfflineSnapshot,
  type OfflineThreadAccess,
} from "./offlineSnapshots.ts";
import { resolveQuickActionHref } from "./quickActions.ts";
import { isPairingLink, resolvePushNotificationRoute, type PairingInput } from "./routes.ts";
import type { SavedEnvironment } from "./savedEnvironments.ts";
import { readShareDraft } from "./shareDraft.ts";
import { getThreadAlerts, type ThreadAlert } from "./threadAlerts.ts";
import { useAgentRunActivities } from "./useAgentRunActivities.ts";
import { usePushAlerts } from "./usePushAlerts.ts";
import { supportsWidgets, WidgetSnapshots } from "./useWidgetSnapshots.tsx";
import { watchEnvironment, type ConnectionSnapshot } from "./watchEnvironment.ts";

type ShareDraft = ReturnType<typeof readShareDraft>;

interface MobileEnvironments {
  readonly environments: readonly SavedEnvironment[];
  readonly connections: Readonly<Record<string, ConnectionSnapshot | undefined>>;
  readonly browserShells: ReadonlyMap<
    string,
    ReturnType<typeof selectOfflineSnapshot<OfflineShell>>
  >;
  readonly cacheRevision: number;
  readonly clearCache: () => Promise<void>;
  readonly recordThreadSnapshot: (
    access: OfflineThreadAccess,
    projection: OrchestrationV2ThreadProjection,
    updatedAtMs: number,
  ) => void;
  readonly threadAlert: ThreadAlert | undefined;
  readonly dismissThreadAlert: (alert: ThreadAlert) => void;
  readonly isLoading: boolean;
  readonly storageError: string | null;
  readonly incomingPairingUrl: string | null;
  readonly clearIncomingPairingUrl: () => void;
  readonly sharedDraft: (ShareDraft & { readonly id: string }) | undefined;
  readonly clearSharedDraft: (id: string) => void;
  readonly prepareAgentRun: ReturnType<typeof useAgentRunActivities>;
  readonly pushAlerts: Pick<
    ReturnType<typeof usePushAlerts>,
    "available" | "preference" | "blocked" | "busy" | "error" | "changePreference"
  >;
  readonly connect: ConnectController;
  readonly pair: (input: PairingInput) => Promise<void>;
  readonly forget: (id: string, expectedEnvironment?: SavedEnvironment) => Promise<void>;
  readonly refresh: (environmentId?: string) => Promise<void>;
}

const MobileEnvironmentsContext = createContext<MobileEnvironments | null>(null);
const MAX_ALERTS = 3;
const CONNECT_SYNC_MS = 30_000;

/** Exposes the environment list, connection snapshots and pairing actions to screens. */
export function useMobileEnvironments(): MobileEnvironments {
  const value = useContext(MobileEnvironmentsContext);
  if (value === null) throw new Error("MobileEnvironmentsProvider is missing.");
  return value;
}

/** Follows the Connect link without re-rendering every screen on each sync. */
export function useConnectState() {
  const { connect } = useMobileEnvironments();
  return useSyncExternalStore(connect.subscribe, connect.getState);
}

/** Loads metadata once and owns connections for the lifetime of the app layout. */
export function MobileEnvironmentsProvider({ children }: { readonly children: ReactNode }) {
  const [environments, setEnvironments] = useState<readonly SavedEnvironment[]>([]);
  const [{ connections, alerts }, setConnectionState] = useState<{
    readonly connections: MobileEnvironments["connections"];
    readonly alerts: readonly ThreadAlert[];
  }>({ connections: {}, alerts: [] });
  const [lastKnownShells, setLastKnownShells] = useState<
    ReadonlyMap<string, OfflineSnapshot<OfflineShell>>
  >(new Map());
  const [cacheRevision, setCacheRevision] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [incomingPairingUrl, setIncomingPairingUrl] = useState<string | null>(null);
  const [sharedDraft, setSharedDraft] = useState<MobileEnvironments["sharedDraft"]>();
  const [pendingRoute, setPendingRoute] = useState<
    | { kind: "push"; deepLink: string }
    | { kind: "quickAction"; href: Href }
    | { kind: "share"; draft: ShareDraft }
  >();
  const { hasShareIntent, shareIntent, resetShareIntent } = useShareIntentContext();
  const [firstPairingCompleted, setFirstPairingCompleted] = useState(false);
  const updateQueue = useRef<Promise<void>>(Promise.resolve());
  // Connect endpoints are registered per launch, so their machines wait for the first sync.
  const [connectReady, setConnectReady] = useState<ReadonlySet<string>>(new Set());
  const applyConnect = useRef<(machines: readonly ConnectMachine[]) => Promise<void>>(
    async () => {},
  );
  const [connect] = useState(() =>
    createConnectController({
      parse: parseConnectLink,
      loadLink: loadConnectLink,
      storeLink: storeConnectLink,
      sync: (link) => syncConnect(link, getRandomBytes),
      clear: clearConnect,
      apply: (machines) => applyConnect.current(machines),
    }),
  );
  const currentEnvironments = useRef<readonly SavedEnvironment[]>([]);
  const watchers = useRef(new Map<string, ReturnType<typeof watchEnvironment>>()).current;
  const router = useRouter();
  const pathname = usePathname();
  const navigationKey = useRootNavigationState()?.key;
  const pushAlerts = usePushAlerts(
    environments,
    firstPairingCompleted,
    pathname === "/pair" || pathname === "/connect",
  );
  const prepareAgentRun = useAgentRunActivities(
    { environments, connections, pushEnabled: pushAlerts.liveActivityPushEnabled },
    !isLoading && storageError === null,
  );
  const isViewingThread = useSegments()[0] === "thread";
  const { environmentId, threadId } = useGlobalSearchParams<{
    environmentId?: string;
    threadId?: string;
  }>();
  const viewedEnvironmentId = isViewingThread ? environmentId : undefined;
  const viewedThreadId = isViewingThread ? threadId : undefined;
  const viewedThread = useRef({ environmentId: viewedEnvironmentId, threadId: viewedThreadId });

  useLayoutEffect(() => {
    viewedThread.current = { environmentId: viewedEnvironmentId, threadId: viewedThreadId };
    if (viewedThreadId === undefined) return;
    setConnectionState((previous) => {
      const nextAlerts = previous.alerts.filter(
        (alert) => alert.environmentId !== viewedEnvironmentId || alert.threadId !== viewedThreadId,
      );
      return nextAlerts.length === previous.alerts.length
        ? previous
        : { ...previous, alerts: nextAlerts };
    });
  }, [viewedEnvironmentId, viewedThreadId]);

  useEffect(() => {
    let isMounted = true;
    void Promise.all([loadEnvironments(), readOfflineShells()]).then(
      ([saved, cachedShells]) => {
        if (!isMounted) return;
        currentEnvironments.current = saved;
        const savedIds = new Set(saved.map(({ id }) => id));
        setLastKnownShells(new Map([...cachedShells].filter(([id]) => savedIds.has(id))));
        setEnvironments(saved);
        setIsLoading(false);
      },
      () => {
        if (!isMounted) return;
        setStorageError("Could not load saved environments.");
        setIsLoading(false);
      },
    );
    return () => {
      isMounted = false;
    };
  }, []);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") flushOfflineWrites();
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    let shouldReadInitialUrl = true;
    const receiveLink = (url: string | null) => {
      if (url && isPairingLink(url)) setIncomingPairingUrl(url);
    };
    const subscription = Linking.addEventListener("url", ({ url }) => {
      shouldReadInitialUrl = false;
      receiveLink(url);
    });
    const cachedUrl = Linking.getLinkingURL();
    if (cachedUrl) receiveLink(cachedUrl);
    else {
      void Linking.getInitialURL()
        .then((url) => {
          if (shouldReadInitialUrl) receiveLink(url);
        })
        .catch(() => {});
    }
    return () => {
      shouldReadInitialUrl = false;
      subscription.remove();
    };
  }, []);

  const clearIncomingPairingUrl = useCallback(() => setIncomingPairingUrl(null), []);
  const clearSharedDraft = useCallback((id: string) => {
    setSharedDraft((draft) => (draft?.id === id ? undefined : draft));
  }, []);

  useEffect(() => {
    if (!pushAlerts.available) return;
    let lastResponseKey: string | undefined;
    function receiveResponse(response: Notifications.NotificationResponse) {
      const { date, request } = response.notification;
      const responseKey = `${request.identifier}:${date}`;
      Notifications.clearLastNotificationResponse();
      // The cached launch response can also be delivered by the listener.
      if (responseKey === lastResponseKey) return;
      lastResponseKey = responseKey;
      if (response.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return;
      const { trigger } = request;
      if (!trigger || !("type" in trigger) || trigger.type !== "push") return;
      // Expo exposes raw APNs fields under trigger.payload and direct FCM data on content.
      const deepLink: unknown = trigger.payload?.deepLink ?? request.content.data?.deepLink;
      if (typeof deepLink === "string") setPendingRoute({ kind: "push", deepLink });
    }
    const subscription = Notifications.addNotificationResponseReceivedListener(receiveResponse);
    const initial = Notifications.getLastNotificationResponse();
    if (initial) receiveResponse(initial);
    return () => subscription.remove();
  }, [pushAlerts.available]);

  useEffect(() => {
    function receiveAction({ id }: QuickActions.Action) {
      const href = resolveQuickActionHref(id);
      if (href) setPendingRoute({ kind: "quickAction", href });
    }
    const subscription = QuickActions.addListener(receiveAction);
    if (QuickActions.initial) receiveAction(QuickActions.initial);
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    if (!hasShareIntent) return;
    const draft = readShareDraft(shareIntent);
    if (draft.text || draft.images.length > 0) setPendingRoute({ kind: "share", draft });
    resetShareIntent();
  }, [hasShareIntent, shareIntent, resetShareIntent]);

  useEffect(() => {
    if (!navigationKey) return;
    if (incomingPairingUrl && pathname !== "/pair") {
      router.navigate("/pair");
      return;
    }
    if (!isLoading && !incomingPairingUrl && pendingRoute) {
      setPendingRoute(undefined);
      if (pendingRoute.kind === "share" && environments.length > 0) {
        const id = randomUUID();
        setSharedDraft({ ...pendingRoute.draft, id });
        // A new screen keeps an open composer and its edits intact when another share arrives.
        router.push({ pathname: "/new-thread", params: { shareId: id } });
        return;
      }
      const route =
        pendingRoute.kind === "push"
          ? resolvePushNotificationRoute(pendingRoute.deepLink, environments)
          : pendingRoute.kind === "quickAction" && environments.length > 0
            ? pendingRoute.href
            : "/pair";
      if (route) router.navigate(route);
    }
  }, [navigationKey, incomingPairingUrl, pathname, router, isLoading, pendingRoute, environments]);

  /** Runs environment updates one at a time, so a Connect sync cannot overwrite a pairing. */
  async function runUpdate<Result>(update: () => Promise<Result>): Promise<Result> {
    if (isLoading || storageError)
      throw new Error(storageError ?? "Saved environments are still loading.");
    const result = updateQueue.current.then(update);
    updateQueue.current = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async function save(id: string, credential: string | null, next: readonly SavedEnvironment[]) {
    await updateEnvironmentStorage(id, credential, next);
    currentEnvironments.current = next;
    setEnvironments(next);
  }

  /** Adds or replaces a machine. A reachable replacement also releases its old push token. */
  async function saveMachine(
    environment: SavedEnvironment,
    credential: string,
    reachableEnvironment?: SavedEnvironment,
  ) {
    const previous = currentEnvironments.current;
    const replaced = previous.find(({ id }) => id === environment.id);
    const next = replaced
      ? previous.map((entry) => (entry.id === environment.id ? environment : entry))
      : [...previous, environment];
    const saveEntry = () => save(environment.id, credential, next);
    if (replaced) {
      // Release the previous client's token while its bearer is still available.
      await pushAlerts.releaseRegistration(replaced, saveEntry, reachableEnvironment);
    } else {
      await saveEntry();
    }
    if (previous.length === 0) setFirstPairingCompleted(true);
  }

  /** Removes a machine with its credential, offline data, and alerts. */
  async function removeMachine(environment: SavedEnvironment, online: boolean) {
    const { id } = environment;
    await pushAlerts.releaseRegistration(
      environment,
      () =>
        forgetOfflineEnvironment(id, () =>
          save(
            id,
            null,
            currentEnvironments.current.filter((entry) => entry.id !== id),
          ),
        ),
      online ? environment : undefined,
    );
    setLastKnownShells((previous) => {
      const next = new Map(previous);
      next.delete(id);
      return next;
    });
    setConnectionState((previous) => {
      const nextConnections = { ...previous.connections };
      delete nextConnections[id];
      return {
        connections: nextConnections,
        alerts: previous.alerts.filter((alert) => alert.environmentId !== id),
      };
    });
  }

  function pair(input: PairingInput) {
    return runUpdate(async () => {
      const { environment, credential } = await pairWithDaemon(input);
      try {
        await saveMachine(environment, credential, environment);
      } catch {
        throw new Error("Could not save the machine. Get a new pairing code and try again.");
      }
    });
  }

  function forget(id: string, expectedEnvironment?: SavedEnvironment) {
    return runUpdate(async () => {
      // A pairing that finished during remote logout belongs to a new session.
      if (expectedEnvironment && !currentEnvironments.current.includes(expectedEnvironment)) return;
      const environment = currentEnvironments.current.find((entry) => entry.id === id);
      if (!environment) return;
      // Remote logout already removed the token when it supplied the expected environment.
      const online = !expectedEnvironment && connections[id]?.status === "connected";
      await removeMachine(environment, online);
    });
  }

  function applyConnectMachines(machines: readonly ConnectMachine[]) {
    return runUpdate(async () => {
      const owned = currentEnvironments.current.filter(({ connect }) => connect);
      const credentials = new Map(
        await Promise.all(owned.map(async ({ id }) => [id, await readCredential(id)] as const)),
      );
      const { saves, removed } = reconcileConnect(
        currentEnvironments.current,
        machines,
        credentials,
      );
      for (const environment of removed) {
        await removeMachine(environment, connections[environment.id]?.status === "connected");
      }
      for (const { environment, credential } of saves) await saveMachine(environment, credential);

      const usable = new Set(
        machines.filter(readConnectEndpoint).map(({ environmentId }) => environmentId),
      );
      setConnectReady((previous) => {
        // An endpoint stays registered while its machine is offline, so its watcher keeps retrying.
        const next = currentEnvironments.current
          .filter(({ id, connect }) => connect && (previous.has(id) || usable.has(id)))
          .map(({ id }) => id);
        return next.length === previous.size && next.every((id) => previous.has(id))
          ? previous
          : new Set(next);
      });
    });
  }

  useLayoutEffect(() => {
    applyConnect.current = applyConnectMachines;
  });

  useEffect(() => {
    if (isLoading || storageError !== null) return;
    const sync = () => {
      if (AppState.currentState === "active") void connect.sync();
    };
    sync();
    const interval = setInterval(sync, CONNECT_SYNC_MS);
    const unsubscribeActive = subscribeAppActive(sync);
    const unsubscribeNetwork = subscribeNetwork((isConnected) => {
      if (isConnected) sync();
    });
    return () => {
      clearInterval(interval);
      unsubscribeActive();
      unsubscribeNetwork();
    };
  }, [connect, isLoading, storageError]);

  async function clearCache() {
    await clearOfflineCache();
    setLastKnownShells(new Map());
    setCacheRevision((revision) => revision + 1);
  }

  const recordThreadSnapshot = useCallback(
    (
      access: OfflineThreadAccess,
      projection: OrchestrationV2ThreadProjection,
      updatedAtMs: number,
    ) => {
      // A thread subscription can publish while React is still unmounting a forgotten machine.
      if (currentEnvironments.current.some(({ id }) => id === access.environmentId)) {
        cacheOfflineThread(access, projection, updatedAtMs);
      }
    },
    [],
  );

  const reportConnection = useCallback(
    (id: string, snapshot: ConnectionSnapshot, shellChanged: boolean) => {
      const environment = currentEnvironments.current.find((entry) => entry.id === id);
      if (!environment) return;
      if (shellChanged && snapshot.shell) {
        const latest = { data: snapshot.shell, updatedAtMs: Date.now() };
        setLastKnownShells((previous) => new Map(previous).set(id, latest));
        cacheOfflineShell(id, latest);
      }
      const isActive = AppState.currentState === "active";
      const viewedThreadId =
        viewedThread.current.environmentId === id ? viewedThread.current.threadId : undefined;
      setConnectionState((previous) => {
        const connections = { ...previous.connections, [id]: snapshot };
        // Pausing the foreground watchers also clears any banners still waiting to show.
        if (!isActive) return { connections, alerts: [] };

        const remainingAlerts = previous.alerts.filter(
          (alert) =>
            alert.environmentId !== id ||
            snapshot.shell?.threads.some(
              (thread) => thread.id === alert.threadId && isLiveThread(thread),
            ),
        );
        const newAlerts = getThreadAlerts(
          environment,
          previous.connections[id],
          snapshot,
          viewedThreadId,
        );
        return { connections, alerts: [...remainingAlerts, ...newAlerts].slice(0, MAX_ALERTS) };
      });
    },
    [],
  );

  const dismissThreadAlert = useCallback((alert: ThreadAlert) => {
    setConnectionState((previous) => ({
      ...previous,
      alerts: previous.alerts.filter((entry) => entry !== alert),
    }));
  }, []);

  async function refresh(environmentId?: string) {
    if (environmentId !== undefined) {
      await watchers.get(environmentId)?.refresh();
      return;
    }
    await Promise.all(Array.from(watchers.values(), (watcher) => watcher.refresh()));
  }

  const browserShells = useMemo(
    () =>
      new Map(
        environments.map(({ id }) => {
          const connection = connections[id];
          return [
            id,
            selectOfflineSnapshot(
              connection?.status === "connected" ? connection.shell : undefined,
              lastKnownShells.get(id),
            ),
          ];
        }),
      ),
    [connections, environments, lastKnownShells],
  );

  return (
    <MobileEnvironmentsContext.Provider
      value={{
        environments,
        connections,
        browserShells,
        cacheRevision,
        clearCache,
        recordThreadSnapshot,
        threadAlert: alerts.find(
          (alert) =>
            alert.environmentId !== viewedEnvironmentId || alert.threadId !== viewedThreadId,
        ),
        dismissThreadAlert,
        isLoading,
        storageError,
        incomingPairingUrl,
        clearIncomingPairingUrl,
        sharedDraft,
        clearSharedDraft,
        prepareAgentRun,
        pushAlerts,
        connect,
        pair,
        forget,
        refresh,
      }}
    >
      {children}
      {supportsWidgets && !isLoading && storageError === null && (
        <WidgetSnapshots
          environments={environments}
          connections={connections}
          browserShells={browserShells}
        />
      )}
      {environments
        .filter(({ id, connect: isConnectOwned }) => !isConnectOwned || connectReady.has(id))
        .map((environment) => (
          <EnvironmentConnection
            key={environment.id}
            environment={environment}
            report={reportConnection}
            syncPush={pushAlerts.syncMachine}
            watchers={watchers}
          />
        ))}
    </MobileEnvironmentsContext.Provider>
  );
}

function EnvironmentConnection({
  environment,
  report,
  syncPush,
  watchers,
}: {
  readonly environment: SavedEnvironment;
  readonly report: (id: string, snapshot: ConnectionSnapshot, shellChanged: boolean) => void;
  readonly syncPush: (environment: SavedEnvironment) => void;
  readonly watchers: Map<string, ReturnType<typeof watchEnvironment>>;
}) {
  useEffect(() => {
    let previousSession: ConnectionSnapshot["threadSession"];
    const watcher = watchEnvironment(environment, (snapshot, shellChanged) => {
      report(environment.id, snapshot, shellChanged);
      if (snapshot.threadSession && snapshot.threadSession !== previousSession)
        syncPush(environment);
      previousSession = snapshot.threadSession;
    });
    watchers.set(environment.id, watcher);
    return () => {
      watchers.delete(environment.id);
      watcher.stop();
    };
  }, [environment, report, syncPush, watchers]);
  return null;
}
