import { describe, expect, it } from "@effect/vitest";
import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  type ConnectionCatalogEntry,
  type ConnectionRegistration,
  connectionRegistrationCatalogEntry,
  EnvironmentRegistry,
  type NetworkStatus,
  type PrimaryConnectionRegistration,
} from "@kingscode/client-runtime/connection";
import {
  connectLinkDeviceId,
  type ConnectLink,
  type ConnectMachine,
} from "@kingscode/client/connect";
import { setKingsCodeDaemonBootstrap } from "@kingscode/client/daemonBootstrap";
import { EnvironmentId } from "@kingscode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { afterEach, vi } from "vite-plus/test";

import { type ConnectState, createConnectController } from "./connectController";
import { parseConnectHostForm, requestConnectDaemon } from "./connectDaemon";
import {
  connectRouteId,
  makeConnectOwnership,
  noteConnectRemovals,
  reconcileConnectMachines,
} from "./connectMachines";

const LINK: ConnectLink = {
  origin: "https://connect.example.com",
  account: "account",
  token: "link-token",
  key: "link-key",
};

function machine(environmentId: string, overrides: Partial<ConnectMachine> = {}): ConnectMachine {
  return {
    environmentId,
    label: environmentId,
    kind: "desktop",
    online: true,
    route: "relay",
    httpBaseUrl: `https://${environmentId}.kc.invalid`,
    bearer: `${environmentId}-bearer`,
    ...overrides,
  };
}

function manualEntry(id: string): ConnectionCatalogEntry {
  const environmentId = EnvironmentId.make(id);
  const connectionId = `bearer:${id}`;
  return {
    target: new BearerConnectionTarget({ environmentId, label: id, connectionId }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId,
        environmentId,
        label: id,
        httpBaseUrl: "https://manual.example.com/",
        wsBaseUrl: "wss://manual.example.com/",
      }),
    ),
    enabled: true,
  };
}

const makeRegistry = Effect.fnUntraced(function* (saved: ReadonlyArray<ConnectionCatalogEntry>) {
  const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
    new Map(saved.map((entry) => [entry.target.environmentId, entry])),
  );
  const registered: Array<ConnectionRegistration | PrimaryConnectionRegistration> = [];
  const removed: string[] = [];
  const layer = Layer.mock(EnvironmentRegistry.EnvironmentRegistry, {
    entries,
    networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
    register: (registration) => {
      registered.push(registration);
      return SubscriptionRef.update(entries, (current) =>
        new Map(current).set(
          registration.target.environmentId,
          connectionRegistrationCatalogEntry(registration),
        ),
      ).pipe(Effect.as(true));
    },
    removeRoute: (environmentId, routeId) => {
      removed.push(routeId);
      return SubscriptionRef.update(entries, (current) => {
        const next = new Map(current);
        next.delete(environmentId);
        return next;
      });
    },
  });
  return { entries, registered, removed, layer };
});

afterEach(() => {
  setKingsCodeDaemonBootstrap(null);
  vi.unstubAllGlobals();
});

describe("reconcileConnectMachines", () => {
  it.effect("registers complete endpoints and leaves local and manual environments alone", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry([manualEntry("manual")]);
      const ownership = makeConnectOwnership(["hidden"]);
      const { bearer: _bearer, ...withoutBearer } = machine("half");
      const failed = yield* reconcileConnectMachines({
        machines: [
          machine("studio"),
          machine("manual"),
          machine("local"),
          machine("hidden"),
          withoutBearer,
          machine("broken", { httpBaseUrl: "not a url" }),
        ],
        ownership,
        localEnvironmentId: "local",
        isCurrent: () => true,
      }).pipe(Effect.provide(registry.layer));

      expect(failed).toEqual(["broken"]);
      expect(registry.registered).toHaveLength(1);
      expect(registry.registered[0]).toMatchObject({
        target: { environmentId: "studio", connectionId: connectRouteId("studio") },
        profile: { wsBaseUrl: "wss://studio.kc.invalid/" },
        credential: { token: "studio-bearer" },
      });
    }),
  );

  it.effect("re-registers only a changed endpoint and removes only its own machines", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry([manualEntry("manual")]);
      const ownership = makeConnectOwnership();
      const reconcile = (machines: ReadonlyArray<ConnectMachine>, isCurrent = () => true) =>
        reconcileConnectMachines({
          machines,
          ownership,
          localEnvironmentId: null,
          isCurrent,
        }).pipe(Effect.provide(registry.layer));

      yield* reconcile([machine("studio")]);
      yield* reconcile([machine("studio")]);
      expect(registry.registered).toHaveLength(1);
      yield* reconcile([machine("studio", { bearer: "rotated" })]);
      expect(registry.registered).toHaveLength(2);

      // Offline machines are still on the account.
      const { httpBaseUrl: _url, bearer: _bearer, ...offline } = machine("studio");
      yield* reconcile([{ ...offline, online: false, route: "offline" }]);
      yield* reconcile([], () => false);
      expect(registry.removed).toEqual([]);

      yield* reconcile([]);
      expect(registry.removed).toEqual([connectRouteId("studio")]);
      expect([...(yield* SubscriptionRef.get(registry.entries)).keys()]).toEqual(["manual"]);
    }),
  );

  it.effect("hides a machine the user removed, but not one the account removed", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry([]);
      const ownership = makeConnectOwnership();
      const reconcile = (machines: ReadonlyArray<ConnectMachine>) =>
        reconcileConnectMachines({
          machines,
          ownership,
          localEnvironmentId: null,
          isCurrent: () => true,
        }).pipe(Effect.provide(registry.layer));

      yield* reconcile([machine("studio"), machine("laptop")]);
      expect(noteConnectRemovals(ownership, yield* SubscriptionRef.get(registry.entries))).toBe(
        false,
      );
      yield* reconcile([machine("studio")]);
      expect(noteConnectRemovals(ownership, yield* SubscriptionRef.get(registry.entries))).toBe(
        false,
      );
      expect(noteConnectRemovals(ownership, new Map())).toBe(true);
      expect([...ownership.dismissed]).toEqual(["studio"]);
    }),
  );

  it.effect("removes a stale Connect route belonging to the local machine", () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry([]);
      const ownership = makeConnectOwnership();
      yield* reconcileConnectMachines({
        machines: [machine("local"), machine("studio")],
        ownership,
        localEnvironmentId: null,
        isCurrent: () => true,
      }).pipe(Effect.provide(registry.layer));

      // Once localEnvironmentId is known, the local Connect route is cleaned up automatically.
      yield* reconcileConnectMachines({
        machines: [machine("local"), machine("studio")],
        ownership,
        localEnvironmentId: "local",
        isCurrent: () => true,
      }).pipe(Effect.provide(registry.layer));

      expect(registry.removed).toEqual([connectRouteId("local")]);
      expect([...(yield* SubscriptionRef.get(registry.entries)).keys()]).toEqual(["studio"]);
    }),
  );
});

describe("createConnectController", () => {
  function setup(saved: ConnectLink | null = null) {
    const states: ConnectState[] = [];
    const deps = {
      loadLink: vi.fn(async () => saved),
      saveLink: vi.fn(async (_link: ConnectLink) => undefined),
      forgetLink: vi.fn(async () => undefined),
      sync: vi.fn(async (_link: ConnectLink): Promise<ReadonlyArray<ConnectMachine>> => [
        machine("studio"),
      ]),
      clear: vi.fn(),
      apply: vi.fn(
        async (
          _machines: ReadonlyArray<ConnectMachine>,
          _isCurrent: () => boolean,
        ): Promise<ReadonlyArray<string>> => [],
      ),
      publish: (state: ConnectState) => void states.push(state),
      partialFailureMessage: () => "partial",
    };
    return { deps, states, controller: createConnectController(deps) };
  }

  it("shares one sync between overlapping refreshes and keeps machines through an outage", async () => {
    const { deps, states, controller } = setup(LINK);
    await controller.start();
    expect(deps.apply).toHaveBeenCalledTimes(1);

    deps.sync.mockRejectedValueOnce(new Error("bad link-token and link-key"));
    await Promise.all([controller.refresh(), controller.refresh()]);
    expect(deps.sync).toHaveBeenCalledTimes(2);
    expect(deps.apply).toHaveBeenCalledTimes(1);
    expect(states.at(-1)).toMatchObject({
      status: "on",
      deviceId: connectLinkDeviceId(LINK),
      error: "bad … and …",
    });
    expect(states.at(-1)?.machines).toHaveLength(1);
  });

  it("does not save a link that fails, and returns to the previous one", async () => {
    const { deps, controller, states } = setup(LINK);
    await controller.start();
    deps.sync.mockRejectedValueOnce(new Error("refused"));
    await expect(controller.connect({ ...LINK, token: "other" })).rejects.toThrow("refused");
    expect(deps.saveLink).not.toHaveBeenCalled();
    await controller.refresh();
    expect(deps.sync).toHaveBeenLastCalledWith(LINK);
    expect(states.at(-1)?.status).toBe("on");
  });

  it("drops a sync that finishes after a disconnect", async () => {
    const { deps, states, controller } = setup(LINK);
    await controller.start();
    let finish!: (machines: ReadonlyArray<ConnectMachine>) => void;
    deps.sync.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const refresh = controller.refresh();
    await vi.waitFor(() => expect(deps.sync).toHaveBeenCalledTimes(2));
    await controller.disconnect();
    deps.clear.mockClear();
    finish([machine("studio")]);
    await refresh;

    expect(deps.forgetLink).toHaveBeenCalledOnce();
    expect(deps.clear).toHaveBeenCalledOnce();
    expect(deps.apply.mock.lastCall?.[0]).toEqual([]);
    expect(states.at(-1)?.status).toBe("off");
  });
});

describe("Connect daemon API", () => {
  it("sends the owner token and separates one-time secrets from the status", async () => {
    setKingsCodeDaemonBootstrap({
      httpUrl: "http://127.0.0.1:4100",
      wsUrl: "ws://127.0.0.1:4100/ws",
      token: "owner",
    } as Parameters<typeof setKingsCodeDaemonBootstrap>[0]);
    const fetchMock = vi.fn(async (_input: string, _init: RequestInit) =>
      Response.json({
        enabled: true,
        label: "Studio",
        devices: [],
        mcpCode: "private",
        secret: "a".repeat(64),
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await requestConnectDaemon({ action: "status" });

    expect(fetchMock.mock.lastCall?.[0]).toBe("http://127.0.0.1:4100/api/connect");
    expect(fetchMock.mock.lastCall?.[1]).toMatchObject({
      method: "POST",
      credentials: "omit",
      headers: { Authorization: "Bearer owner" },
    });
    expect(result.secret).toBe("a".repeat(64));
    expect(result.status).not.toHaveProperty("secret");
    expect(result.mcpCode).toBe("private");
    expect(result.status).not.toHaveProperty("mcpCode");
    // Older servers do not say, and their status fails while the service is down.
    expect(result.status.reachable).toBe(true);

    for (const reachable of [true, false]) {
      fetchMock.mockResolvedValueOnce(Response.json({ enabled: true, reachable }));
      const { status } = await requestConnectDaemon({ action: "status" });
      expect(status.reachable).toBe(reachable);
    }
  });

  it("decodes Cloud sign-in status, joining progress, incoming requests, and device join info", async () => {
    setKingsCodeDaemonBootstrap({
      httpUrl: "http://127.0.0.1:4100",
      wsUrl: "ws://127.0.0.1:4100/ws",
      token: "owner",
    } as Parameters<typeof setKingsCodeDaemonBootstrap>[0]);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            enabled: false,
            signedIn: true,
            joining: [
              {
                environmentId: "env-1",
                label: "MacBook",
                progress: "waiting",
                code: "1234 5678",
              },
            ],
            error: null,
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            enabled: true,
            cloud: true,
            origin: "https://connect.kingscode.dev",
            label: "Studio",
            routes: [],
            devices: [],
            requests: [
              {
                deviceId: "a".repeat(64),
                label: "iPhone",
                kind: "device",
                code: "4321 8765",
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            enabled: false,
            join: {
              origin: "https://connect.kingscode.dev",
              account: "b".repeat(64),
              token: "c".repeat(64),
              label: "Laptop",
              machines: [
                {
                  environmentId: "env-1",
                  label: "MacBook",
                  publicKey: "A".repeat(43),
                  online: true,
                },
              ],
            },
          }),
        ),
    );

    const joining = await requestConnectDaemon({ action: "status" });
    expect(joining.status.signedIn).toBe(true);
    expect(joining.status.joining).toEqual([
      { environmentId: "env-1", label: "MacBook", progress: "waiting", code: "1234 5678" },
    ]);

    const host = await requestConnectDaemon({ action: "status" });
    expect(host.status.cloud).toBe(true);
    expect(host.status.requests).toHaveLength(1);

    const deviceJoin = await requestConnectDaemon({ action: "cloud-join" });
    expect(deviceJoin.join?.account).toBe("b".repeat(64));
    expect(deviceJoin.join?.machines).toHaveLength(1);
  });

  it("validates the sharing form and keeps the order of direct addresses", () => {
    const form = {
      origin: "https://connect.example.com/",
      label: " Studio ",
      routes: "https://b.example.com/\n\nhttps://a.example.com\nhttps://b.example.com",
      secret: "",
    };
    expect(parseConnectHostForm(form)).toEqual({
      request: {
        action: "enable",
        origin: "https://connect.example.com",
        label: "Studio",
        routes: ["https://b.example.com", "https://a.example.com"],
      },
    });
    expect(parseConnectHostForm({ ...form, origin: "http://connect.example.com" })).toEqual({
      error: "origin",
    });
    expect(parseConnectHostForm({ ...form, label: " " })).toEqual({ error: "label" });
    expect(parseConnectHostForm({ ...form, routes: "http://a.example.com" })).toEqual({
      error: "routes",
    });
    expect(parseConnectHostForm({ ...form, routes: "https://a.example.com/path" })).toEqual({
      error: "routes",
    });
    expect(parseConnectHostForm({ ...form, secret: "abc" })).toEqual({ error: "secret" });
  });
});
