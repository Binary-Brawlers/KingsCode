import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { DaemonBootstrap } from "@kingscode/protocol";
import {
  AuthAccessTokenResult,
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthSessionState,
  AuthStandardClientScopes,
  AuthTokenExchangeGrantType,
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type DesktopBridge,
  type DesktopSshEnvironmentEnsureResultSchema,
  type DesktopSshPasswordPromptRequest,
  type DesktopUpdateActionResult,
  type DesktopUpdateCheckResult,
  type DesktopUpdateState,
  type QuitShortcutHintEvent,
} from "@kingscode/contracts";
import * as Schema from "effect/Schema";

import {
  getKingsCodeLocalEnvironmentId,
  getKingsCodeLocalEnvironmentLabel,
  loadTestBootstrapIfConfigured,
  setKingsCodeDaemonBootstrap,
} from "@kingscode/client/daemonBootstrap";
import { createDaemonExposureBridge } from "./daemonExposure";
import { getSshCompression } from "../connection/sshPreferences";
import { getKingsCodeDaemonClient } from "../client/webDaemonClient";
import {
  detectKingsCodeBrowserDaemonMode,
  discoverKingsCodeLocalEnvironment,
} from "../client/localEnvironmentIdentity";
import { rewriteLegacyNotificationClickPayload } from "../client/migrateLegacyLocalEnvironmentId";
import { readBrowserClientSettings, writeBrowserClientSettings } from "../clientPersistenceStorage";
import { showContextMenuFallback } from "../contextMenuFallback";
import {
  createDroppedFilePathResolver,
  isTauriRuntime,
  listAvailableEditorsNative,
  pickThemeFilesNative,
} from "./tauriNative";
import { createQuitShortcutController, isNonMacQuitShortcut } from "./quitShortcut";
import {
  NOTIFICATION_CLICKED_EVENT,
  createNotificationRegistry,
  isNotificationClickPayload,
  resolveNotificationRequest,
  routeNotificationClick,
  threadHash,
} from "./nativeNotifications";
import { createDocumentPasteTarget, pastePlainText, readClipboardText } from "./pasteAsText";
import { createTauriPreviewBridge } from "./tauriPreviewBridge";

const CONNECTION_CATALOG_STORAGE_KEY = "kingscode:connection-catalog:v1";

/**
 * Returns true only when a native OS folder picker request targets the local machine
 * (omitted target, primary sentinel, or the discovered local daemon UUID).
 */
export function isLocalPickFolderTarget(
  targetEnvironmentId: string | undefined,
  localEnvironmentId: EnvironmentId | null = getKingsCodeLocalEnvironmentId(),
): boolean {
  if (targetEnvironmentId === undefined || targetEnvironmentId === PRIMARY_LOCAL_ENVIRONMENT_ID) {
    return true;
  }
  return localEnvironmentId !== null && targetEnvironmentId === localEnvironmentId;
}

function detectElectronStylePlatform(): "darwin" | "win32" | "linux" {
  const hint =
    typeof navigator !== "undefined"
      ? `${navigator.platform} ${navigator.userAgent}`.toLowerCase()
      : "";
  if (hint.includes("mac")) return "darwin";
  if (hint.includes("win")) return "win32";
  return "linux";
}

type Listener<T> = (value: T) => void;

/** A listener set, also fed by a Tauri event (subscribed on first use) when `eventName` is set. */
function createTauriEventChannel<T>(eventName: string | null) {
  const listeners = new Set<Listener<T>>();
  let started = false;
  return {
    emit(value: T) {
      for (const listener of listeners) listener(value);
    },
    subscribe(listener: Listener<T>): () => void {
      listeners.add(listener);
      if (eventName !== null && !started && isTauriRuntime()) {
        started = true;
        void listen<T>(eventName, (event) => {
          for (const current of listeners) current(event.payload);
        }).catch(() => {
          started = false;
        });
      }
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const menuActions = createTauriEventChannel<string>("kingscode://menu-action");
const quitHints = createTauriEventChannel<QuitShortcutHintEvent>(null);
const webLinkEvents = createTauriEventChannel<string>("kingscode://web-link");

function invokeSsh<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return invoke<T>(command, args).catch((error: unknown) => {
    // Tauri rejects with the Rust error string, while the SSH dialogs expect an Error.
    throw typeof error === "string" ? new Error(error) : error;
  });
}

/** Opens and closes desktop loopback listeners for previews hosted on other machines. */
export function createTauriPreviewForwardBridge(): Pick<
  DesktopBridge,
  | "openSshPreviewForward"
  | "closeSshPreviewForward"
  | "openPreviewTunnelProxy"
  | "closePreviewTunnelProxy"
> {
  return {
    openSshPreviewForward: (target, remotePort, remoteHost) =>
      invoke("open_ssh_preview_forward", {
        target,
        remotePort,
        ...(remoteHost === undefined ? {} : { remoteHost }),
      }),
    closeSshPreviewForward: (target, localPort) =>
      invoke("close_ssh_preview_forward", { target, localPort }),
    openPreviewTunnelProxy: (input) => invoke("open_preview_tunnel_proxy", { ...input }),
    closePreviewTunnelProxy: (localPort) => invoke("close_preview_tunnel_proxy", { localPort }),
  };
}

async function fetchSshJson<T>(
  httpBaseUrl: string,
  path: string,
  decode: (body: unknown) => T,
  init: RequestInit,
): Promise<T> {
  const url = new URL(path, httpBaseUrl);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") {
    throw new Error("SSH requests require a forwarded loopback URL.");
  }
  const timeout = AbortSignal.timeout(10_000);
  const response = await fetch(url.href, {
    ...init,
    signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw Object.assign(new Error(`[ssh_http:${response.status}] ${body || response.statusText}`), {
      httpStatus: response.status,
    });
  }
  return decode(await response.json());
}

export function createTauriSshBridge(): Pick<
  DesktopBridge,
  | "discoverSshHosts"
  | "resolveSshHost"
  | "ensureSshEnvironment"
  | "getSshServiceStatus"
  | "installSshService"
  | "updateSshEnvironment"
  | "disconnectSshEnvironment"
  | "openSshPeerRoute"
  | "fetchSshEnvironmentDescriptor"
  | "bootstrapSshBearerSession"
  | "fetchSshSessionState"
  | "onSshPasswordPrompt"
  | "onSshPasswordPromptSettled"
  | "resolveSshPasswordPrompt"
> {
  const promptSubscriptions = new Set<Promise<UnlistenFn>>();
  const subscribe = <T>(eventName: string, listener: Listener<T>): (() => void) => {
    let active = true;
    const registration = listen<T>(eventName, ({ payload }) => {
      if (active) listener(payload);
    });
    promptSubscriptions.add(registration);
    void registration.catch(() => undefined);
    return () => {
      if (!active) return;
      active = false;
      promptSubscriptions.delete(registration);
      void registration.then((unlisten) => unlisten()).catch(() => undefined);
    };
  };

  return {
    discoverSshHosts: () => invokeSsh("discover_ssh_hosts"),
    resolveSshHost: (alias) => invokeSsh("resolve_ssh_host", { alias }),
    ensureSshEnvironment: async (target, options) => {
      // A saved SSH connection can be prepared as soon as the app starts.
      await Promise.all(promptSubscriptions);
      const result = await invokeSsh<typeof DesktopSshEnvironmentEnsureResultSchema.Type>(
        "ensure_ssh_environment",
        {
          target,
          options:
            options?.compression === undefined && getSshCompression()
              ? { ...options, compression: true }
              : options,
        },
      );
      if ("type" in result) {
        if (result.type === "ssh-environment-failed") {
          throw Object.assign(new Error(result.message), { sshFailureCode: result.code });
        }
        throw new Error(result.message);
      }
      return result;
    },
    getSshServiceStatus: (target) => invokeSsh("get_ssh_service_status", { target }),
    installSshService: (target, expectedEnvironmentId) =>
      invokeSsh("install_ssh_service", { target, expectedEnvironmentId }),
    updateSshEnvironment: (target, expectedEnvironmentId) =>
      invokeSsh("update_ssh_environment", { target, expectedEnvironmentId }),
    disconnectSshEnvironment: (target) => invokeSsh("disconnect_ssh_environment", { target }),
    openSshPeerRoute: (route) => invokeSsh("open_ssh_peer_route", { ...route }),
    fetchSshEnvironmentDescriptor: (httpBaseUrl, signal) =>
      fetchSshJson(
        httpBaseUrl,
        "/.well-known/kingscode/environment",
        Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor),
        { method: "GET", signal: signal ?? null },
      ),
    bootstrapSshBearerSession: (httpBaseUrl, credential, signal) =>
      fetchSshJson(httpBaseUrl, "/oauth/token", Schema.decodeUnknownSync(AuthAccessTokenResult), {
        method: "POST",
        signal: signal ?? null,
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: AuthTokenExchangeGrantType,
          subject_token: credential,
          subject_token_type: AuthEnvironmentBootstrapTokenType,
          requested_token_type: AuthAccessTokenType,
          scope: AuthStandardClientScopes.join(" "),
          client_device_type: "desktop",
        }),
      }),
    fetchSshSessionState: (httpBaseUrl, bearerToken, signal) =>
      fetchSshJson(
        httpBaseUrl,
        "/api/auth/session",
        Schema.decodeUnknownSync(Schema.toCodecJson(AuthSessionState)),
        {
          method: "GET",
          signal: signal ?? null,
          headers: { Authorization: `Bearer ${bearerToken}` },
        },
      ),
    onSshPasswordPrompt: (listener) =>
      subscribe<DesktopSshPasswordPromptRequest>("kingscode://ssh-password-prompt", listener),
    onSshPasswordPromptSettled: (listener) =>
      subscribe<string>("kingscode://ssh-password-prompt-settled", listener),
    resolveSshPasswordPrompt: (requestId, password) =>
      invokeSsh("resolve_ssh_password_prompt", { requestId, password }),
  };
}

/**
 * Quit presses: the macOS menu's Quit item (Cmd+Q) sends `kingscode://quit-requested`; Windows and
 * Linux have no app menu, so Ctrl+Q is caught here. The quit-shortcut setting decides whether a
 * press quits, and `quit_app` exits through the daemon shutdown path.
 */
function installQuitShortcut(): void {
  if (!isTauriRuntime()) return;
  const controller = createQuitShortcutController({
    readMode: () => readBrowserClientSettings()?.confirmQuit ?? "hold",
    quit: () => {
      void invoke<void>("quit_app").catch(() => undefined);
    },
    emitHint: (hint) => quitHints.emit(hint),
  });
  void listen("kingscode://quit-requested", () => controller.press()).catch(() => undefined);
  if (detectElectronStylePlatform() !== "darwin") {
    window.addEventListener(
      "keydown",
      (event) => {
        if (!isNonMacQuitShortcut(event)) return;
        event.preventDefault();
        controller.press();
      },
      true,
    );
  }
}

function noopUnsubscribe(): () => void {
  return () => undefined;
}

async function noopAsync(): Promise<void> {}

function createDisabledUpdateState(): DesktopUpdateState {
  return {
    enabled: false,
    status: "disabled",
    channel: "stable",
    currentVersion: "0.1.0",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

function isInteractiveOrNoDragElement(target: EventTarget | null, dragRegion: Element): boolean {
  if (!(target instanceof Element)) {
    return true;
  }

  if (
    target.closest(
      'button, a, input, textarea, select, option, label, summary, [contenteditable], [role="button"], [role="menuitem"], [role="tab"], [role="switch"], [role="checkbox"], [role="slider"], .no-drag',
    )
  ) {
    return true;
  }

  let current: Element | null = target;
  while (current && current !== dragRegion) {
    const appRegion = window
      .getComputedStyle(current)
      .getPropertyValue("-webkit-app-region")
      .trim();
    if (appRegion === "no-drag") {
      return true;
    }
    current = current.parentElement;
  }

  return false;
}

export function isWindowCloseShortcut(
  event: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "key">,
): boolean {
  return (
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === "w"
  );
}

/**
 * Keeps Cmd/Ctrl+W from closing the Tauri desktop window when no inner panel shortcut consumes it.
 */
export function installWindowCloseShortcutGuard(
  target: Pick<Window, "addEventListener" | "removeEventListener"> = window,
): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (isWindowCloseShortcut(event)) {
      event.preventDefault();
    }
  };
  target.addEventListener("keydown", onKeyDown);
  return () => {
    target.removeEventListener("keydown", onKeyDown);
  };
}

/**
 * Mirrors the window's fullscreen state for the bridge's synchronous getter. macOS hides the
 * traffic lights in fullscreen, so the sidebar drops their reserved inset only when this flips.
 */
export function createWindowFullscreenTracker(
  appWindow: Pick<
    ReturnType<typeof getCurrentWindow>,
    "isFullscreen" | "onResized"
  > = getCurrentWindow(),
) {
  let isFullscreen = false;
  let refreshing = false;
  let refreshPending = false;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<(fullscreen: boolean) => void>();
  const refresh = async () => {
    if (refreshing) {
      refreshPending = true;
      return;
    }
    refreshing = true;
    try {
      const next = await appWindow.isFullscreen();
      if (next === isFullscreen) return;
      isFullscreen = next;
      for (const listener of listeners) listener(next);
    } catch {
      // Keep the last known state; the inset is cosmetic.
    } finally {
      refreshing = false;
      if (refreshPending) {
        refreshPending = false;
        void refresh();
      }
    }
  };
  // Entering or leaving fullscreen always resizes the window; Tauri has no dedicated event.
  void appWindow
    .onResized(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => void refresh(), 100);
    })
    .catch(() => undefined);
  void refresh();
  return {
    get: () => isFullscreen,
    subscribe: (listener: (fullscreen: boolean) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function installTitlebarDragSupport(platform: "darwin" | "win32" | "linux"): void {
  if (platform === "darwin") {
    // Match upstream Electron preload reservation for macOS traffic lights.
    document.documentElement.style.setProperty("--desktop-window-controls-inset", "90px");
  }

  window.addEventListener("mousedown", (event) => {
    if (event.button !== 0 || !(event.target instanceof Element)) {
      return;
    }

    const dragRegion = event.target.closest(".drag-region, [data-tauri-drag-region]");
    if (!dragRegion || isInteractiveOrNoDragElement(event.target, dragRegion)) {
      return;
    }

    const appWindow = getCurrentWindow();
    if (event.detail === 2) {
      void appWindow.toggleMaximize();
      return;
    }
    void appWindow.startDragging();
  });
}

/**
 * `tauri-plugin-notification` replaces `window.Notification` with a fire-and-forget shim: the
 * instance has no `tag`, `close()` or event listeners, so `ThreadNotificationCoordinator`
 * (which owns thread notifications and honours the Settings mode) would throw when it tracks
 * or clears them. This wraps the shim into the subset of the Notification API the coordinator
 * uses.
 *
 * On macOS the notification is first posted natively (`show_thread_notification`, through
 * `UNUserNotificationCenter`) because that path reports clicks: the shell emits
 * `kingscode://notification-clicked` and the matching instance receives a real `click` event.
 * The native path only exists inside a packaged `.app`; when it declines (dev builds, permission
 * denied) or on Windows and Linux, the plugin shim shows the notification instead. Desktop
 * notification plugins cannot report clicks there, so `click` listeners are accepted but never
 * fire and clicking a banner only activates the app.
 */
export function installNotificationApiAdapter(platform: "darwin" | "win32" | "linux"): void {
  const notificationApi = window.Notification as unknown as
    | (typeof Notification & { new (title: string, options?: NotificationOptions): object })
    | undefined;
  if (notificationApi === undefined) return;
  const Shim = notificationApi;

  const nativeClicks = platform === "darwin";
  const registry = createNotificationRegistry<EventTarget>();

  class TauriNotification extends EventTarget {
    readonly title: string;
    readonly body: string;
    readonly tag: string;
    private readonly request: ReturnType<typeof resolveNotificationRequest>;
    private native = false;
    constructor(title: string, options: NotificationOptions = {}) {
      super();
      this.title = title;
      this.body = options.body ?? "";
      this.tag = options.tag ?? "";
      this.request = nativeClicks ? resolveNotificationRequest(title, options) : null;
      const showWithPlugin = () => {
        // The plugin takes `title`/`body` and ignores web-only options; keep the call minimal.
        void new Shim(title, { body: this.body });
      };
      const request = this.request;
      if (request === null) {
        showWithPlugin();
        return;
      }
      registry.register(this.tag, {
        notification: this,
        threadId: request.threadId,
        environmentId: request.environmentId ?? null,
      });
      void invoke<boolean>("show_thread_notification", { input: request })
        .then((posted) => {
          this.native = posted;
          if (!posted) showWithPlugin();
        })
        .catch(showWithPlugin);
    }
    close(): void {
      const request = this.request;
      if (request === null) return;
      registry.release(this.tag, this);
      if (!this.native) return;
      void invoke<void>("close_thread_notification", {
        threadId: request.threadId,
        environmentId: request.environmentId ?? null,
      }).catch(() => undefined);
    }
    static get permission(): NotificationPermission {
      return Shim.permission;
    }
    static set permission(value: NotificationPermission) {
      // Tauri publishes permission updates through window.Notification. Its setter guards
      // against writes from outside the plugin, so delegate to it even after wrapping the shim.
      Reflect.set(Shim, "permission", value);
    }
    static requestPermission(): Promise<NotificationPermission> {
      return Shim.requestPermission();
    }
  }
  Object.defineProperty(window, "Notification", {
    value: TauriNotification,
    writable: true,
    configurable: true,
  });

  if (nativeClicks) {
    void listen<unknown>(NOTIFICATION_CLICKED_EVENT, (event) => {
      if (!isNotificationClickPayload(event.payload)) return;
      const payload = rewriteLegacyNotificationClickPayload(
        event.payload,
        getKingsCodeLocalEnvironmentId(),
      );
      routeNotificationClick(payload, registry, {
        dispatchClick: (notification) => notification.dispatchEvent(new Event("click")),
        navigate: (hash) => {
          window.location.hash = hash;
        },
      });
    }).catch(() => undefined);
  }
}

export const COMPUTER_USE_OPEN_THREAD_EVENT = "kingscode://computer-use-open-thread";

/**
 * Listens for return-to-KingsCode handoffs from the desktop shell when a computer-use turn asks
 * a question, requests approval, or finishes, and navigates straight to that thread. The shell
 * keeps the thread until it is taken, so one sent while this page was loading still opens.
 */
export function installComputerUseThreadNavigation(): void {
  const openWaitingThread = async () => {
    const waiting = await invoke<unknown>("take_computer_use_open_thread");
    if (!isNotificationClickPayload(waiting)) return;
    const payload = rewriteLegacyNotificationClickPayload(
      waiting,
      getKingsCodeLocalEnvironmentId(),
    );
    const environmentId = payload.environmentId;
    if (typeof environmentId !== "string" || environmentId.length === 0) return;
    const targetHash = threadHash(environmentId, payload.threadId);
    const currentBase = window.location.hash.split("?")[0];
    if (currentBase !== targetHash) {
      window.location.hash = targetHash;
    }
  };
  const open = () => void openWaitingThread().catch(() => undefined);
  void listen(COMPUTER_USE_OPEN_THREAD_EVENT, open).then(open, () => undefined);
}

/**
 * Plain `<a target="_blank">` links do nothing in the webview (new windows are denied by the
 * shell), so route external http(s)/mailto clicks to the OS.
 */
function installExternalLinkInterceptor(): void {
  document.addEventListener(
    "click",
    (event) => {
      if (event.defaultPrevented || event.button !== 0) return;
      const anchor =
        event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (anchor === null || anchor.hasAttribute("download")) return;
      let url: URL;
      try {
        url = new URL(anchor.href, window.location.href);
      } catch {
        return;
      }
      const isWeb = url.protocol === "https:" || url.protocol === "http:";
      const isMail = url.protocol === "mailto:";
      if (!isWeb && !isMail) return;
      // In-app http(s) links to the app's own origin are navigations handled by the router.
      if (isWeb && url.origin === window.location.origin) return;
      event.preventDefault();
      const open = isMail
        ? invoke<void>("plugin:opener|open_url", { url: url.href })
        : invoke<void>("open_external_url", { url: url.href });
      void open.catch(() => undefined);
    },
    // Bubble phase: links whose own click handler already handled them stay in the app.
    false,
  );
}

/** Mirrors `document.title` onto the native window title (taskbars, screen readers, Mission Control). */
function installWindowTitleSync(): void {
  const titleElement = document.querySelector("title");
  if (titleElement === null) return;
  const sync = () => {
    void getCurrentWindow()
      .setTitle(document.title)
      .catch(() => undefined);
  };
  new MutationObserver(sync).observe(titleElement, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  sync();
}

/** Resolves the configured Playwright bootstrap URL, allowing page overrides on loopback only. */
function resolveTestBootstrapUrl(): string | undefined {
  let testBootstrapUrl = import.meta.env.VITE_KINGSCODE_TEST_BOOTSTRAP_URL?.trim();
  if (
    !testBootstrapUrl &&
    typeof window !== "undefined" &&
    (window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost")
  ) {
    const winOverride = (window as { readonly __KINGSCODE_TEST_BOOTSTRAP_URL__?: unknown })
      .__KINGSCODE_TEST_BOOTSTRAP_URL__;
    if (typeof winOverride === "string" && winOverride.trim().length > 0) {
      testBootstrapUrl = winOverride.trim();
    }
  }
  return testBootstrapUrl;
}

/**
 * True in the knights' own window, which boots `companionMain` instead of the full app. In the
 * browser that window is a popup, told by the address `openKnightWindow` gives it.
 */
export function isBotCompanionWindow(): boolean {
  if (isTauriRuntime()) return getCurrentWindow().label === "bot-companion";
  return new URLSearchParams(window.location.search).get("knightWindow") === "1";
}

/** True in the desktop pet window, which boots `petMain` instead of the full app. */
export function isBotPetWindow(): boolean {
  return isTauriRuntime() && getCurrentWindow().label === "bot-pet";
}

/**
 * Installs a Tauri v2 `window.desktopBridge` shim before `main.tsx` loads so the
 * web UI activates desktop layout, dialogs, external links, and theming,
 * and retrieves the in-memory `DaemonBootstrap` over Tauri IPC.
 */
export async function installTauriDesktopBridge(): Promise<void> {
  if (!isTauriRuntime()) {
    const testBootstrap = await loadTestBootstrapIfConfigured(resolveTestBootstrapUrl());
    if (testBootstrap) {
      // Pre-warm the daemon WebSocket while resolving the local environment identity and migration.
      void getKingsCodeDaemonClient()
        .ensureConnected()
        .catch(() => undefined);
      await discoverKingsCodeLocalEnvironment(testBootstrap);
      return;
    }
    await detectKingsCodeBrowserDaemonMode();
    return;
  }
  if (window.desktopBridge !== undefined) {
    return;
  }

  let bootstrap: DaemonBootstrap | null = null;
  try {
    bootstrap = await invoke<DaemonBootstrap>("get_daemon_bootstrap");
    setKingsCodeDaemonBootstrap(bootstrap);
    // Pre-warm the daemon WebSocket while resolving the local environment identity and migration.
    void getKingsCodeDaemonClient()
      .ensureConnected()
      .catch(() => undefined);
    await discoverKingsCodeLocalEnvironment(bootstrap);
  } catch (error) {
    console.warn("[KingsCode] Failed to fetch embedded daemon bootstrap:", error);
    setKingsCodeDaemonBootstrap(null);
  }

  const platform = detectElectronStylePlatform();
  installTitlebarDragSupport(platform);
  installWindowCloseShortcutGuard();
  installNotificationApiAdapter(platform);
  installComputerUseThreadNavigation();
  installExternalLinkInterceptor();
  installWindowTitleSync();
  const getDroppedFilePath = createDroppedFilePathResolver();
  const fullscreenTracker = createWindowFullscreenTracker();

  const stageLabel = import.meta.env.DEV ? "Dev" : "Beta";

  const bridge: DesktopBridge = {
    getAppBranding: () => ({
      baseName: "KingsCode",
      stageLabel,
      displayName: "KingsCode",
    }),
    getDatabaseMigrationProgress: async () => null,
    getRelayTelemetryEnabled: () => false,
    getPathForFile: getDroppedFilePath,
    getClientPlatform: () => platform,
    restartAudioService: async () => false,
    setNotificationBadge: noopAsync,
    onNotificationBadgeClear: noopUnsubscribe,
    onTrackpadScrollBegin: noopUnsubscribe,
    onTrackpadScrollEnd: noopUnsubscribe,
    revealWindow: async () => {
      const appWindow = getCurrentWindow();
      await appWindow.show();
      await appWindow.setFocus();
    },
    getSystemLocale: () => (typeof navigator !== "undefined" ? navigator.language || null : null),
    getPreferredSystemLanguages: () =>
      typeof navigator !== "undefined" ? [...navigator.languages] : [],
    getPrimaryPasteEnabled: () => true,
    getLocalEnvironmentBootstraps: () =>
      bootstrap
        ? [
            {
              id: PRIMARY_LOCAL_ENVIRONMENT_ID,
              label: getKingsCodeLocalEnvironmentLabel() ?? "KingsCode Local",
              httpBaseUrl: bootstrap.httpUrl,
              wsBaseUrl: bootstrap.wsUrl,
            },
          ]
        : [],
    getLocalEnvironmentEnabled: () => bootstrap !== null,
    setLocalEnvironmentEnabled: noopAsync,
    getHostEnvironmentId: async () => {
      if (!bootstrap) return null;
      const known = getKingsCodeLocalEnvironmentId();
      if (known !== null) return known;
      const discovered = await discoverKingsCodeLocalEnvironment(bootstrap);
      return discovered?.environmentId ?? null;
    },
    // Keep empty so KingsCode's `makePrimaryBroker` skips HTTP `/api/auth/ws-token` exchange;
    // the Rust daemon authenticates via first-frame WebSocket `auth` in `KingsCodeDaemonClient`.
    getLocalEnvironmentBearerToken: async () => "",
    getClientSettings: async () => readBrowserClientSettings(),
    setClientSettings: async (settings) => {
      writeBrowserClientSettings(settings);
    },
    getConnectionCatalog: async () => {
      try {
        return window.localStorage.getItem(CONNECTION_CATALOG_STORAGE_KEY);
      } catch {
        return null;
      }
    },
    setConnectionCatalog: async (catalog) => {
      try {
        window.localStorage.setItem(CONNECTION_CATALOG_STORAGE_KEY, catalog);
        return true;
      } catch {
        return false;
      }
    },
    ...createTauriSshBridge(),
    ...createTauriPreviewForwardBridge(),
    requestSnapShotPermissions: noopAsync,
    getSnapShotState: async () => ({
      mode: "unavailable",
      shortcut: { kind: "both-shift-keys" },
      shortcutRegistered: false,
      shortcutMessage: null,
      message: null,
    }),
    setupSnapShot: noopAsync,
    previewSnapShotConfig: async () => null,
    applySnapShotConfig: async () => ({ backupPath: null, warning: null }),
    checkSnapShotShortcut: async () => ({ available: false, message: null }),
    setSnapShotShortcutSuppressed: noopAsync,
    listPendingSnapShots: async () => [],
    readSnapShot: async () => {
      throw new Error("SnapShot capture is out of scope in v1.");
    },
    setSnapShotAnimationDestination: noopAsync,
    dismissSnapShotAnimation: noopAsync,
    acknowledgeSnapShot: noopAsync,
    ...createDaemonExposureBridge((method, params) =>
      getKingsCodeDaemonClient().request(method, params),
    ),
    getWslState: async () => ({
      enabled: false,
      distro: null,
      available: false,
      wslOnly: false,
      distros: [],
      preflightError: null,
    }),
    setWslBackendEnabled: async () => ({
      enabled: false,
      distro: null,
      available: false,
      wslOnly: false,
      distros: [],
      preflightError: null,
    }),
    setWslDistro: async () => ({
      enabled: false,
      distro: null,
      available: false,
      wslOnly: false,
      distros: [],
      preflightError: null,
    }),
    setWslOnly: async () => ({
      enabled: false,
      distro: null,
      available: false,
      wslOnly: false,
      distros: [],
      preflightError: null,
    }),
    pickFolder: async (options) => {
      if (!isLocalPickFolderTarget(options?.targetEnvironmentId)) {
        return null;
      }
      const selected = await openDialog({
        directory: true,
        multiple: false,
        title: options?.title ?? "Open Project Folder",
        ...(options?.initialPath ? { defaultPath: options.initialPath } : {}),
      });
      return typeof selected === "string" ? selected : null;
    },
    toLocalBackendPath: async (_backendId, windowsPath) => windowsPath,
    pickProjectFavicon: async () => null,
    pickThemeFiles: async () => {
      try {
        return await pickThemeFilesNative();
      } catch {
        return null;
      }
    },
    setTheme: async (theme) => {
      await getCurrentWindow().setTheme(theme === "system" ? null : theme);
    },
    showContextMenu: (items, position, source) => showContextMenuFallback(items, position, source),
    receiveProviderAuthCallback: async () => {
      throw new Error("Provider OAuth loopback callback is not configured.");
    },
    cancelProviderAuthCallback: noopAsync,
    // Native outgoing file drags exist on macOS only (NSView drag session); `startFileDrag` is
    // removed below elsewhere so the UI keeps its normal HTML5 drag.
    startFileDrag: async ({ path }) => {
      try {
        return await invoke<boolean>("start_file_drag", { path });
      } catch (error) {
        throw new Error(typeof error === "string" ? error : "Native file drag failed.");
      }
    },
    openExternal: async (url) => {
      try {
        await invoke<void>("open_external_url", { url });
        return true;
      } catch {
        return false;
      }
    },
    openRemoteEditor: async (url) => {
      try {
        await invoke<void>("open_remote_editor", { url });
        return true;
      } catch {
        return false;
      }
    },
    readMedia: async () => null,
    openSystemSettings: async () => false,
    checkSystemPermission: async () => false,
    probeRemoteEditors: listAvailableEditorsNative,
    pasteAsText: async () => {
      const text = await readClipboardText({
        readNative: () => invoke<string | null>("read_clipboard_text"),
        readWeb: () => navigator.clipboard.readText(),
      });
      pastePlainText(text, createDocumentPasteTarget());
    },
    onMenuAction: (listener) => menuActions.subscribe(listener),
    onSnapShotEvent: noopUnsubscribe,
    onQuitShortcut: (listener) => quitHints.subscribe(listener),
    getWindowFullscreenState: fullscreenTracker.get,
    onWindowFullscreenStateChange: fullscreenTracker.subscribe,
    getWindowZoomFactor: () => 1,
    getUpdateState: async () => {
      if (!isTauriRuntime()) {
        return createDisabledUpdateState();
      }
      try {
        return await invoke<DesktopUpdateState>("get_desktop_update_state");
      } catch {
        return createDisabledUpdateState();
      }
    },
    setUpdateChannel: async (channel, minimumVersion) => {
      if (!isTauriRuntime()) {
        return createDisabledUpdateState();
      }
      // Errors propagate: the track switch dialog shows them instead of pretending it saved.
      return await invoke<DesktopUpdateState>("set_desktop_update_channel", {
        channel,
        minimumVersion: minimumVersion ?? null,
      });
    },
    checkForUpdate: async (): Promise<DesktopUpdateCheckResult> => {
      if (!isTauriRuntime()) {
        return { checked: false, state: createDisabledUpdateState() };
      }
      try {
        return await invoke<DesktopUpdateCheckResult>("check_desktop_update");
      } catch {
        return { checked: false, state: createDisabledUpdateState() };
      }
    },
    downloadUpdate: async (): Promise<DesktopUpdateActionResult> => {
      if (!isTauriRuntime()) {
        return {
          accepted: false,
          completed: false,
          state: createDisabledUpdateState(),
        };
      }
      try {
        return await invoke<DesktopUpdateActionResult>("download_and_install_desktop_update");
      } catch {
        return {
          accepted: false,
          completed: false,
          state: createDisabledUpdateState(),
        };
      }
    },
    installUpdate: async (expectedVersion?: string): Promise<DesktopUpdateActionResult> => {
      if (!isTauriRuntime()) {
        return {
          accepted: false,
          completed: false,
          state: createDisabledUpdateState(),
        };
      }
      try {
        return await invoke<DesktopUpdateActionResult>("download_and_install_desktop_update", {
          expectedVersion: expectedVersion ?? null,
          restart: true,
        });
      } catch {
        return {
          accepted: false,
          completed: false,
          state: createDisabledUpdateState(),
        };
      }
    },
    onUpdateState: (listener) => {
      if (!isTauriRuntime()) {
        return () => undefined;
      }
      let disposed = false;
      let unlisten: (() => void) | null = null;
      void listen<DesktopUpdateState>("kingscode://update-state", (event) => {
        if (!disposed) {
          listener(event.payload);
        }
      })
        .then((fn) => {
          if (disposed) {
            fn();
          } else {
            unlisten = fn;
          }
        })
        .catch(() => undefined);
      return () => {
        disposed = true;
        if (unlisten !== null) {
          unlisten();
          unlisten = null;
        }
      };
    },
    cliCommand: {
      getState: async () => ({
        supported: false,
        installedPath: null,
        onPath: false,
        launcherPath: null,
      }),
      install: async () => ({
        supported: false,
        installedPath: null,
        onPath: false,
        launcherPath: null,
      }),
      uninstall: async () => ({
        supported: false,
        installedPath: null,
        onPath: false,
        launcherPath: null,
      }),
      addToPath: async () => ({
        supported: false,
        installedPath: null,
        onPath: false,
        launcherPath: null,
      }),
    },
    webLinks: {
      setReady: async (ready) => {
        await invoke<void>("set_web_links_ready", { ready });
      },
      onOpen: (listener) => webLinkEvents.subscribe(listener),
    },
    appActivation: {
      setReady: noopAsync,
      complete: noopAsync,
      onRequest: noopUnsubscribe,
    },
    preview: createTauriPreviewBridge(),
  };

  if (platform !== "darwin") {
    delete (bridge as Partial<DesktopBridge>).startFileDrag;
  }

  window.desktopBridge = bridge;
  installQuitShortcut();
}
