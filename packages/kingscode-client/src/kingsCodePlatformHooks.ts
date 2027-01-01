import type {
  PreviewCloseTunnelParams,
  PreviewCloseTunnelResult,
  PreviewOpenTunnelParams,
  PreviewOpenTunnelResult,
} from "@kingscode/protocol";
import type { PreparedConnection } from "@kingscode/client-runtime/connection";
import type {
  EditorId,
  LaunchEditorInput,
  PreviewAdjustInput,
  PreviewClearProfileError,
  PreviewClearProfileInput,
  PreviewCloseInput,
  PreviewEvent,
  PreviewInvalidUrlError,
  PreviewListInput,
  PreviewListResult,
  PreviewOpenInput,
  PreviewReportProfilesInput,
  PreviewReportStatusInput,
  PreviewResizeInput,
  PreviewSessionLookupError,
  PreviewSessionSnapshot,
} from "@kingscode/contracts";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type { DaemonBootstrapProvider, KingsCodeDaemonClient } from "./daemonClient.ts";

export interface KingsCodePreviewRegistry {
  readonly serverEpoch: string;
  readonly open: (
    input: PreviewOpenInput,
  ) => Effect.Effect<PreviewSessionSnapshot, PreviewInvalidUrlError>;
  readonly resize: (
    input: PreviewResizeInput,
  ) => Effect.Effect<PreviewSessionSnapshot, PreviewSessionLookupError>;
  readonly adjust: (
    input: PreviewAdjustInput,
  ) => Effect.Effect<PreviewSessionSnapshot, PreviewSessionLookupError>;
  readonly close: (input: PreviewCloseInput) => Effect.Effect<void>;
  readonly list: (input: PreviewListInput) => Effect.Effect<PreviewListResult>;
  readonly reportStatus: (
    input: PreviewReportStatusInput,
  ) => Effect.Effect<void, PreviewSessionLookupError>;
  readonly clearProfile: (
    input: PreviewClearProfileInput,
  ) => Effect.Effect<void, PreviewClearProfileError>;
  readonly reportProfiles: (input: PreviewReportProfilesInput) => Effect.Effect<void>;
  readonly subscribeEvents: () => Stream.Stream<PreviewEvent>;
  readonly hasTab: (threadId: string, tabId: string) => boolean;
  readonly dispose: Effect.Effect<void>;
}

export interface KingsCodeLocalPreviewInput {
  readonly connection: PreparedConnection;
  readonly isLocalConnection: boolean;
  readonly isBrowserDaemonActive: boolean;
  readonly runDaemonRpc: <T>(method: string, params: unknown) => Effect.Effect<T, Error>;
}

/** Tunnel RPCs bound to the adapter's authenticated daemon session. */
export interface KingsCodePreviewTunnel {
  open(input: PreviewOpenTunnelParams): Promise<PreviewOpenTunnelResult>;
  close(input: PreviewCloseTunnelParams): Promise<PreviewCloseTunnelResult>;
}

export interface KingsCodePlatformHooks {
  /** Skips periodic and network-restored agent re-probes, inactive-thread auto-settle, and linked pull-request sync. */
  readonly skipHostMaintenance?: boolean;

  /** Turns a paged thread opens with. Earlier turns load in the usual page size. */
  readonly openingThreadTurns?: number;

  /** Returns the shared default client, or a fresh session-owned client with a bootstrap provider. */
  getDaemonClient(getBootstrap?: DaemonBootstrapProvider): KingsCodeDaemonClient;

  /** Subscribes to foreground or network-restored events and returns the unsubscribe callback. */
  subscribeLifecycle(event: "foreground" | "online", listener: () => void): () => void;

  /** Invalidates the matching daemon-served browser session after socket auth fails. */
  onBrowserSessionLost?(): void;

  /** Lists editors installed on the local desktop. An absent hook yields an empty list. */
  listLocalEditors?(): Promise<readonly EditorId[]>;

  /** Opens the editor for an eligible local connection. An absent hook is a no-op. */
  openLocalEditor?(input: LaunchEditorInput): Promise<void>;

  /** Generates a UUID for a peer-thread subscription and its daemon topic. */
  createSubscriptionId(): string;

  /** Opts a native preview host into the daemon's existing tunnel RPCs. */
  onPreviewTunnelAvailable?(tunnel: KingsCodePreviewTunnel): void;

  /** Creates the host preview registry. An absent hook leaves daemon-side preview available. */
  createLocalPreview?(input: KingsCodeLocalPreviewInput): {
    readonly registry: KingsCodePreviewRegistry;
    readonly canFallbackToDesktop: () => boolean;
  };
}
