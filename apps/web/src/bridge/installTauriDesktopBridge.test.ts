import { createDaemonExposureBridge, remoteExposure } from "./daemonExposure";
import {
  registerKingsCodeDaemonClient,
  type KingsCodeDaemonClient,
} from "@kingscode/client/daemonClient";
import { setSshCompression } from "../connection/sshPreferences";
import type { EventCallback } from "@tauri-apps/api/event";
import {
  AuthStandardClientScopes,
  type AdvertisedEndpoint,
  type DesktopServerExposureState,
  type DesktopSshEnvironmentBootstrap,
  EnvironmentId,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
} from "@kingscode/contracts";
import * as DateTime from "effect/DateTime";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  COMPUTER_USE_OPEN_THREAD_EVENT,
  createTauriPreviewForwardBridge,
  createTauriSshBridge,
  createWindowFullscreenTracker,
  installComputerUseThreadNavigation,
  installNotificationApiAdapter,
  installWindowCloseShortcutGuard,
  isLocalPickFolderTarget,
  isWindowCloseShortcut,
} from "./installTauriDesktopBridge";

const { invokeMock, listenMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  listenMock: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke: invokeMock,
}));
vi.mock("@tauri-apps/api/event", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/event")>()),
  listen: listenMock,
}));

describe("createTauriPreviewForwardBridge", () => {
  it("passes camelCase preview forward arguments to Tauri", async () => {
    invokeMock.mockReset().mockResolvedValue({ localPort: 41001 });
    const bridge = createTauriPreviewForwardBridge();
    const target = { alias: "devbox", hostname: "devbox.test", username: null, port: 22 };
    const proxy = {
      httpBaseUrl: "https://daemon.test/",
      bearerToken: "test-bearer",
      tunnelPath: "/api/preview-tunnel/test-tunnel",
    };
    await expect(bridge.openSshPreviewForward(target, 3000)).resolves.toEqual({ localPort: 41001 });
    await expect(bridge.openSshPreviewForward(target, 3000, "[::1]")).resolves.toEqual({
      localPort: 41001,
    });
    await bridge.closeSshPreviewForward(target, 41001);
    await expect(bridge.openPreviewTunnelProxy(proxy)).resolves.toEqual({ localPort: 41001 });
    await bridge.closePreviewTunnelProxy(41001);
    expect(invokeMock.mock.calls).toEqual([
      ["open_ssh_preview_forward", { target, remotePort: 3000 }],
      ["open_ssh_preview_forward", { target, remotePort: 3000, remoteHost: "[::1]" }],
      ["close_ssh_preview_forward", { target, localPort: 41001 }],
      ["open_preview_tunnel_proxy", proxy],
      ["close_preview_tunnel_proxy", { localPort: 41001 }],
    ]);
    invokeMock.mockReset();
  });
});

describe("createTauriSshBridge", () => {
  const target = { alias: "devbox", hostname: "devbox.example.test", username: null, port: 22 };
  const httpBaseUrl = "http://127.0.0.1:3201/";
  const bootstrap: DesktopSshEnvironmentBootstrap = {
    target,
    httpBaseUrl,
    wsBaseUrl: "ws://127.0.0.1:3201/ws",
    pairingToken: "pairing-code",
    remotePort: 3200,
    remoteServerKind: "managed",
  };
  const httpOptions = {
    signal: expect.any(AbortSignal),
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
  };

  afterEach(() => {
    vi.restoreAllMocks();
    invokeMock.mockReset();
    listenMock.mockReset();
    vi.unstubAllGlobals();
  });

  it("invokes the SSH commands with camelCase arguments and passes through a ready bootstrap", async () => {
    const bridge = createTauriSshBridge();
    const hosts = [{ ...target, source: "ssh-config" }];
    const reattached = { ...bootstrap, pairingToken: null };
    invokeMock
      .mockResolvedValueOnce(hosts)
      .mockResolvedValueOnce(target)
      .mockResolvedValueOnce(reattached)
      .mockResolvedValueOnce(bootstrap)
      .mockResolvedValueOnce(reattached)
      .mockResolvedValue(undefined);

    await expect(bridge.discoverSshHosts()).resolves.toEqual(hosts);
    await expect(bridge.resolveSshHost(target.alias)).resolves.toEqual(target);
    await expect(bridge.ensureSshEnvironment(target)).resolves.toEqual(reattached);
    await expect(bridge.ensureSshEnvironment(target, { issuePairingToken: true })).resolves.toEqual(
      bootstrap,
    );
    await expect(
      bridge.ensureSshEnvironment(target, { issuePairingToken: false, compression: false }),
    ).resolves.toEqual(reattached);
    await bridge.disconnectSshEnvironment(target);
    await bridge.openSshPeerRoute?.({ source: target, target: null, targetPort: 20_001 });
    await bridge.resolveSshPasswordPrompt("prompt-1", "answer");
    await bridge.resolveSshPasswordPrompt("prompt-2", null);

    expect(invokeMock.mock.calls).toEqual([
      ["discover_ssh_hosts", undefined],
      ["resolve_ssh_host", { alias: "devbox" }],
      ["ensure_ssh_environment", { target, options: undefined }],
      ["ensure_ssh_environment", { target, options: { issuePairingToken: true } }],
      [
        "ensure_ssh_environment",
        { target, options: { issuePairingToken: false, compression: false } },
      ],
      ["disconnect_ssh_environment", { target }],
      ["open_ssh_peer_route", { source: target, target: null, targetPort: 20_001 }],
      ["resolve_ssh_password_prompt", { requestId: "prompt-1", password: "answer" }],
      ["resolve_ssh_password_prompt", { requestId: "prompt-2", password: null }],
    ]);
  });

  it("binds remote mutations to the saved identity and opts in to compression on this device", async () => {
    const bridge = createTauriSshBridge();
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
        getItem: (key: string) => store.get(key),
      },
    });
    invokeMock.mockResolvedValue(bootstrap);
    setSshCompression(true);
    await bridge.ensureSshEnvironment(target, { issuePairingToken: true });
    await bridge.ensureSshEnvironment(target, { compression: false });
    setSshCompression(false);
    await bridge.ensureSshEnvironment(target);
    await bridge.getSshServiceStatus!(target);
    await bridge.installSshService!(target, "saved");
    await bridge.updateSshEnvironment!(target, "saved");
    expect(invokeMock.mock.calls).toEqual([
      [
        "ensure_ssh_environment",
        { target, options: { issuePairingToken: true, compression: true } },
      ],
      ["ensure_ssh_environment", { target, options: { compression: false } }],
      ["ensure_ssh_environment", { target, options: undefined }],
      ["get_ssh_service_status", { target }],
      ["install_ssh_service", { target, expectedEnvironmentId: "saved" }],
      ["update_ssh_environment", { target, expectedEnvironmentId: "saved" }],
    ]);
  });

  it("preserves new failure codes on the rejected bootstrap", async () => {
    invokeMock.mockResolvedValue({
      type: "ssh-environment-failed",
      code: "future-code",
      message: "Forward failed",
    });
    await expect(createTauriSshBridge().ensureSshEnvironment(target)).rejects.toMatchObject({
      sshFailureCode: "future-code",
      message: "Forward failed",
    });
  });

  it("aborts stalled SSH requests on timeout or caller cancellation", async () => {
    const timeout = new AbortController();
    const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    vi.stubGlobal(
      "fetch",
      (_url: string, { signal }: { signal: AbortSignal }) =>
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    );
    const bridge = createTauriSshBridge();
    const controller = new AbortController();
    const session = bridge.fetchSshSessionState(httpBaseUrl, "token", controller.signal);
    controller.abort();
    await expect(session).rejects.toMatchObject({ name: "AbortError" });
    const descriptor = bridge.fetchSshEnvironmentDescriptor(httpBaseUrl);
    expect(deadline).toHaveBeenCalledWith(10_000);
    timeout.abort(new DOMException("Deadline", "TimeoutError"));
    await expect(descriptor).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("rejects the bootstrap promise with the prompt cancellation message", async () => {
    invokeMock.mockResolvedValue({
      type: "ssh-password-prompt-cancelled",
      message: "SSH verification was cancelled.",
    });
    await expect(
      createTauriSshBridge().ensureSshEnvironment(target, { issuePairingToken: true }),
    ).rejects.toThrow("SSH verification was cancelled.");
  });

  it("preserves Rust error text for the SSH dialogs", async () => {
    invokeMock.mockRejectedValue("Could not resolve SSH host devbox.");
    await expect(createTauriSshBridge().resolveSshHost("devbox")).rejects.toThrow(
      "Could not resolve SSH host devbox.",
    );
  });

  it("fetches the forwarded description without cookies", async () => {
    const descriptor = {
      environmentId: "remote-environment",
      label: "Devbox",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.1.0",
      capabilities: { repositoryIdentity: false },
    };
    const fetchMock = vi.fn().mockResolvedValue(Response.json(descriptor));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createTauriSshBridge().fetchSshEnvironmentDescriptor(httpBaseUrl),
    ).resolves.toEqual(descriptor);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "http://127.0.0.1:3201/.well-known/kingscode/environment",
      { ...httpOptions, method: "GET" },
    );
  });

  it("exchanges the bootstrap code for a bearer token with the standard scopes", async () => {
    const scope = AuthStandardClientScopes.join(" ");
    const access = {
      access_token: "bearer-token",
      issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
      token_type: "Bearer",
      expires_in: 3600,
      scope,
    };
    const fetchMock = vi.fn().mockResolvedValue(Response.json(access));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createTauriSshBridge().bootstrapSshBearerSession(httpBaseUrl, "pairing+code"),
    ).resolves.toEqual(access);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:3201/oauth/token", {
      ...httpOptions,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: "pairing+code",
        subject_token_type: "urn:kingscode:params:oauth:token-type:environment-bootstrap",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        scope,
        client_device_type: "desktop",
      }),
    });
  });

  it("checks the remote session using its bearer token", async () => {
    const session = {
      authenticated: true,
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "kingscode_session",
      },
      permissions: AuthStandardClientScopes,
      expiresAt: "2026-12-25T14:41:58.955Z",
    };
    const fetchMock = vi.fn().mockResolvedValue(Response.json(session));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createTauriSshBridge().fetchSshSessionState(httpBaseUrl, "bearer-token"),
    ).resolves.toEqual({ ...session, expiresAt: DateTime.makeUnsafe(session.expiresAt) });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:3201/api/auth/session", {
      ...httpOptions,
      method: "GET",
      headers: { Authorization: "Bearer bearer-token" },
    });
  });

  it("preserves the HTTP status marker and response body on failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("bootstrap validation failed", { status: 500 })),
    );
    await expect(
      createTauriSshBridge().bootstrapSshBearerSession(httpBaseUrl, "pairing-code"),
    ).rejects.toThrow("[ssh_http:500] bootstrap validation failed");
  });

  it("sends credentials only to a loopback forward", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      createTauriSshBridge().bootstrapSshBearerSession("https://example.test", "pairing-code"),
    ).rejects.toThrow("forwarded loopback URL");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards both prompt events and unlistens once, including when dismissed before registration", async () => {
    const bridge = createTauriSshBridge();
    const unlistenPrompt = vi.fn();
    const unlistenSettled = vi.fn();
    const registration = Promise.withResolvers<() => void>();
    const callbacks = new Map<string, EventCallback<unknown>>();
    listenMock.mockImplementation((eventName: string, handler: EventCallback<unknown>) => {
      callbacks.set(eventName, handler);
      return eventName.endsWith("-settled")
        ? registration.promise
        : Promise.resolve(unlistenPrompt);
    });
    const onPrompt = vi.fn();
    const onSettled = vi.fn();
    const stopPrompt = bridge.onSshPasswordPrompt(onPrompt);
    const stopSettled = bridge.onSshPasswordPromptSettled(onSettled);
    const prompt = {
      requestId: "prompt-1",
      destination: "devbox",
      username: null,
      prompt: "Password:",
      expiresAt: "2026-12-07T12:00:00Z",
    };
    const promptName = "kingscode://ssh-password-prompt";
    const settledName = "kingscode://ssh-password-prompt-settled";
    callbacks.get(promptName)?.({ event: promptName, id: 1, payload: prompt });
    callbacks.get(settledName)?.({ event: settledName, id: 2, payload: prompt.requestId });
    expect(onPrompt).toHaveBeenCalledExactlyOnceWith(prompt);
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(prompt.requestId);

    stopPrompt();
    stopPrompt();
    stopSettled();
    callbacks.get(promptName)?.({ event: promptName, id: 1, payload: prompt });
    callbacks.get(settledName)?.({ event: settledName, id: 2, payload: prompt.requestId });
    registration.resolve(unlistenSettled);
    await registration.promise;
    expect(unlistenPrompt).toHaveBeenCalledTimes(1);
    expect(unlistenSettled).toHaveBeenCalledTimes(1);
    expect(onPrompt).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("waits for the prompt listeners before starting SSH", async () => {
    const registration = Promise.withResolvers<() => void>();
    listenMock.mockReturnValue(registration.promise);
    invokeMock.mockResolvedValue(bootstrap);
    const bridge = createTauriSshBridge();
    const stop = bridge.onSshPasswordPrompt(vi.fn());

    const pending = bridge.ensureSshEnvironment(target);
    await Promise.resolve();
    expect(invokeMock).not.toHaveBeenCalled();
    registration.resolve(vi.fn<() => void>());
    await expect(pending).resolves.toEqual(bootstrap);
    stop();
  });
});

describe("isLocalPickFolderTarget", () => {
  const localEnvId = EnvironmentId.make("11111111-1111-4111-8111-111111111111");
  const remoteEnvId = EnvironmentId.make("22222222-2222-4222-8222-222222222222");

  it("allows local targets and rejects remote environment ids", () => {
    expect(isLocalPickFolderTarget(undefined, localEnvId)).toBe(true);
    expect(isLocalPickFolderTarget(PRIMARY_LOCAL_ENVIRONMENT_ID, localEnvId)).toBe(true);
    expect(isLocalPickFolderTarget(localEnvId, localEnvId)).toBe(true);
    expect(isLocalPickFolderTarget(remoteEnvId, localEnvId)).toBe(false);
    expect(isLocalPickFolderTarget(remoteEnvId, null)).toBe(false);
  });
});

describe("createWindowFullscreenTracker", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("debounces resize bursts and preserves a trailing refresh behind slow IPC", async () => {
    vi.useFakeTimers();
    const initial = Promise.withResolvers<boolean>();
    const isFullscreen = vi.fn(async () => false).mockReturnValueOnce(initial.promise);
    const onResized = vi.fn().mockResolvedValue(() => {});
    const tracker = createWindowFullscreenTracker({ isFullscreen, onResized });
    const resize = onResized.mock.calls[0]![0] as () => void;
    const listener = vi.fn();
    tracker.subscribe(listener);

    resize();
    await vi.advanceTimersByTimeAsync(100);
    resize();
    await vi.advanceTimersByTimeAsync(100);
    expect(isFullscreen).toHaveBeenCalledTimes(1);
    initial.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(isFullscreen).toHaveBeenCalledTimes(2);
    expect(listener.mock.calls).toEqual([[true], [false]]);
    expect(tracker.get()).toBe(false);

    isFullscreen.mockResolvedValue(true);
    resize();
    await vi.advanceTimersByTimeAsync(90);
    resize();
    await vi.advanceTimersByTimeAsync(99);
    expect(isFullscreen).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(isFullscreen).toHaveBeenCalledTimes(3);
    expect(tracker.get()).toBe(true);
    resize();
    await vi.advanceTimersByTimeAsync(100);
    expect(listener.mock.calls).toEqual([[true], [false], [true]]);
  });
});

describe("installWindowCloseShortcutGuard", () => {
  it("prevents default on Cmd+W and Ctrl+W without blocking other shortcuts", () => {
    const listeners = new Map<string, Set<(event: KeyboardEvent) => void>>();
    const mockWindow = {
      addEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn as (event: KeyboardEvent) => void);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
        listeners.get(type)?.delete(fn as (event: KeyboardEvent) => void);
      },
    };

    const dispose = installWindowCloseShortcutGuard(mockWindow);
    const dispatchKey = (init: Partial<KeyboardEvent>) => {
      const preventDefault = vi.fn();
      const event = {
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        key: "",
        preventDefault,
        ...init,
      } as unknown as KeyboardEvent;
      for (const fn of listeners.get("keydown") ?? []) {
        fn(event);
      }
      return preventDefault;
    };

    expect(
      isWindowCloseShortcut({
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        key: "w",
      }),
    ).toBe(true);
    expect(dispatchKey({ metaKey: true, key: "w" })).toHaveBeenCalledTimes(1);
    expect(dispatchKey({ ctrlKey: true, key: "W" })).toHaveBeenCalledTimes(1);
    expect(dispatchKey({ metaKey: true, shiftKey: true, key: "w" })).not.toHaveBeenCalled();
    expect(dispatchKey({ metaKey: true, altKey: true, key: "w" })).not.toHaveBeenCalled();
    expect(dispatchKey({ metaKey: true, key: "k" })).not.toHaveBeenCalled();
    expect(dispatchKey({ key: "w" })).not.toHaveBeenCalled();

    dispose();
    expect(dispatchKey({ metaKey: true, key: "w" })).not.toHaveBeenCalled();
  });
});

describe("createDaemonExposureBridge", () => {
  const sampleState: DesktopServerExposureState = {
    mode: "network-accessible",
    endpointUrl: "https://studio.tail1234.ts.net",
    advertisedHost: "studio.tail1234.ts.net",
    tailscaleServeEnabled: true,
    tailscaleServePort: 443,
  };

  const sampleEndpoints: readonly AdvertisedEndpoint[] = [
    {
      id: "desktop-loopback:51234",
      label: "This machine",
      provider: {
        id: "desktop-core",
        label: "Local daemon",
        kind: "core",
        isAddon: false,
      },
      httpBaseUrl: "http://127.0.0.1:51234",
      wsBaseUrl: "ws://127.0.0.1:51234",
      reachability: "loopback",
      compatibility: {
        hostedHttpsApp: "mixed-content-blocked",
        desktopApp: "compatible",
      },
      source: "desktop-core",
      status: "available",
    },
    {
      id: "tailscale-magicdns:https://studio.tail1234.ts.net",
      label: "Tailscale HTTPS",
      provider: {
        id: "tailscale",
        label: "Tailscale",
        kind: "private-network",
        isAddon: true,
      },
      httpBaseUrl: "https://studio.tail1234.ts.net",
      wsBaseUrl: "wss://studio.tail1234.ts.net",
      reachability: "private-network",
      compatibility: {
        hostedHttpsApp: "compatible",
        desktopApp: "compatible",
      },
      source: "desktop-addon",
      status: "available",
      isDefault: true,
    },
  ];

  it("forwards exposure.get_state, exposure.set_mode, exposure.set_tailscale_serve, and exposure.advertised_endpoints", async () => {
    const request = vi.fn();
    const respond = async <TResult>(method: string, params?: unknown): Promise<TResult> => {
      request(method, params);
      if (method === "exposure.advertised_endpoints") {
        return { endpoints: sampleEndpoints } as TResult;
      }
      return sampleState as TResult;
    };
    const bridge = createDaemonExposureBridge(respond);

    expect(await bridge.getServerExposureState()).toEqual(sampleState);
    expect(request).toHaveBeenCalledWith("exposure.get_state", {});

    expect(await bridge.setServerExposureMode("network-accessible")).toEqual(sampleState);
    expect(request).toHaveBeenCalledWith("exposure.set_mode", { mode: "network-accessible" });

    expect(await bridge.setTailscaleServeEnabled({ enabled: true, port: 8443 })).toEqual(
      sampleState,
    );
    expect(request).toHaveBeenCalledWith("exposure.set_tailscale_serve", {
      enabled: true,
      port: 8443,
    });

    expect(await bridge.setTailscaleServeEnabled({ enabled: false })).toEqual(sampleState);
    expect(request).toHaveBeenCalledWith("exposure.set_tailscale_serve", { enabled: false });

    expect(await bridge.getAdvertisedEndpoints()).toEqual(sampleEndpoints);
    expect(request).toHaveBeenCalledWith("exposure.advertised_endpoints", {});
  });

  it("never routes a remote Tailscale change to a different connected environment", async () => {
    const id = EnvironmentId.make("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    const other = EnvironmentId.make("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    const request = vi.fn().mockResolvedValue(sampleState);
    const unregister = registerKingsCodeDaemonClient(id, {
      request,
    } as unknown as KingsCodeDaemonClient);
    try {
      await expect(
        remoteExposure(other).setTailscaleServeEnabled({ enabled: true }),
      ).rejects.toThrow("disconnected");
      expect(request).not.toHaveBeenCalled();
      await remoteExposure(id).setTailscaleServeEnabled({ enabled: true });
      expect(request).toHaveBeenCalledExactlyOnceWith("exposure.set_tailscale_serve", {
        enabled: true,
      });
    } finally {
      unregister();
    }
  });

  it("propagates daemon RPC errors from exposure mutations", async () => {
    const request = vi.fn(async () => {
      throw new Error("Tailscale CLI was not found.");
    });
    const bridge = createDaemonExposureBridge(request);

    await expect(bridge.setTailscaleServeEnabled({ enabled: true })).rejects.toThrow(
      "Tailscale CLI was not found.",
    );
  });
});

describe("installNotificationApiAdapter", () => {
  afterEach(() => {
    invokeMock.mockReset();
    listenMock.mockReset();
    vi.unstubAllGlobals();
  });

  it.each(["granted", "denied"] as const)(
    "lets the plugin publish a %s permission through the adapted window.Notification",
    async (result) => {
      let permission: NotificationPermission = "default";
      let updating = false;
      class Shim {
        static get permission() {
          return permission;
        }
        static set permission(value: NotificationPermission) {
          if (!updating) throw new Error("Readonly property");
          permission = value;
        }
        static async requestPermission() {
          // Tauri writes to the current global constructor, even after it has been replaced.
          updating = true;
          Object.assign(window.Notification, { permission: result });
          updating = false;
          return result;
        }
      }
      vi.stubGlobal("window", { Notification: Shim });
      installNotificationApiAdapter("linux");

      expect(window.Notification.permission).toBe("default");
      await expect(window.Notification.requestPermission()).resolves.toBe(result);
      expect(window.Notification.permission).toBe(result);
      expect(() => Object.assign(window.Notification, { permission: "default" })).toThrow(
        "Readonly property",
      );
    },
  );

  it.each(["declined", "rejected"])(
    "preserves the body when native delivery is %s",
    async (outcome) => {
      const shim = vi.fn();
      vi.stubGlobal("window", { Notification: shim });
      listenMock.mockResolvedValue(() => {});
      if (outcome === "declined") invokeMock.mockResolvedValue(false);
      else invokeMock.mockRejectedValue(new Error("Unavailable"));
      installNotificationApiAdapter("darwin");
      new window.Notification("Done", { tag: "one", body: "Ready" });
      new window.Notification("Empty", { tag: "two" });
      await vi.waitFor(() => expect(shim).toHaveBeenCalledTimes(2));
      expect(shim).toHaveBeenCalledWith("Done", { body: "Ready" });
      expect(shim).toHaveBeenCalledWith("Empty", { body: "" });
      expect(invokeMock).toHaveBeenCalledTimes(2);
    },
  );
});

describe("computer-use thread navigation", () => {
  afterEach(() => {
    listenMock.mockReset();
    invokeMock.mockReset();
    vi.unstubAllGlobals();
  });

  it("opens the thread the shell kept, on load and on each handoff", async () => {
    let handler: EventCallback<unknown> | undefined;
    listenMock.mockImplementation((_event: string, cb: EventCallback<unknown>) => {
      handler = cb;
      return Promise.resolve(() => {});
    });
    let waiting: unknown = { environmentId: "env-1", threadId: "thr-0" };
    invokeMock.mockImplementation(async () => {
      const taken = waiting;
      waiting = null;
      return taken;
    });
    const handOff = async (thread: unknown) => {
      waiting = thread;
      handler?.({ event: COMPUTER_USE_OPEN_THREAD_EVENT, id: 1, payload: null });
      await vi.waitFor(() => expect(waiting).toBeNull());
      await Promise.resolve();
    };
    const location = { hash: "#/env-1/other-thread" };
    vi.stubGlobal("window", { location });

    // Sent while the page was still loading: no event reached it.
    installComputerUseThreadNavigation();
    expect(listenMock).toHaveBeenCalledWith(COMPUTER_USE_OPEN_THREAD_EVENT, expect.any(Function));
    await vi.waitFor(() => expect(location.hash).toBe("#/env-1/thr-0"));
    expect(invokeMock).toHaveBeenCalledWith("take_computer_use_open_thread");

    await handOff({ environmentId: "env-1", threadId: "thr-1" });
    expect(location.hash).toBe("#/env-1/thr-1");

    // Already on that thread with a query string: do not reset the route.
    location.hash = "#/env-1/thr-1?panel=diff";
    await handOff({ environmentId: "env-1", threadId: "thr-1" });
    expect(location.hash).toBe("#/env-1/thr-1?panel=diff");

    // Malformed payloads without an environmentId are ignored.
    await handOff({ threadId: "thr-2" });
    expect(location.hash).toBe("#/env-1/thr-1?panel=diff");
  });
});
