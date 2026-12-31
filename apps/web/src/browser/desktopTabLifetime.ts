import { previewBridge } from "~/components/preview/previewBridge";

import { browserDefaultTabState, resolveBrowserDefaults } from "./browserDefaults";
import { stopBrowserRecording } from "./browserRecording";

interface DesktopTabLease {
  references: number;
  closeTimer: number | null;
  ready: Promise<void>;
  created: boolean;
  visibilityVersion: number;
}

type TabOperation = () => Promise<void> | void;

interface TabQueueTail {
  readonly done: Promise<void>;
  pendingBounds: TabOperation | null;
}

const leases = new Map<string, DesktopTabLease>();
const pendingTabOperations = new Map<string, TabQueueTail>();

const enqueueDesktopTabOperation = (
  tabId: string,
  operation: TabOperation,
  kind: "bounds" | "ordered" = "ordered",
): Promise<void> => {
  const previous = pendingTabOperations.get(tabId);
  // Only the unstarted tail can be replaced. Any ordered call seals that batch,
  // so a show always waits for its bounds, even if another resize follows it.
  if (kind === "bounds" && previous?.pendingBounds) {
    previous.pendingBounds = operation;
    return previous.done;
  }
  const tail: TabQueueTail = {
    pendingBounds: previous && kind === "bounds" ? operation : null,
    done: previous
      ? previous.done
          .catch(() => undefined)
          .then(() => {
            const run = tail.pendingBounds ?? operation;
            tail.pendingBounds = null;
            return run();
          })
      : Promise.resolve(operation()),
  };
  pendingTabOperations.set(tabId, tail);
  void tail.done
    .finally(() => {
      if (pendingTabOperations.get(tabId) === tail) {
        pendingTabOperations.delete(tabId);
      }
    })
    .catch(() => undefined);
  return tail.done;
};

/** Runs after tab creation and earlier calls. */
export function withDesktopTab(tabId: string, operation: () => Promise<void>): void {
  void enqueueDesktopTabOperation(tabId, operation).catch(() => undefined);
}

function enqueueUntilHidden(
  tabId: string,
  operation: () => Promise<void>,
  kind: "bounds" | "ordered",
): void {
  const lease = leases.get(tabId);
  if (!lease) return;
  const version = lease.visibilityVersion;
  void enqueueDesktopTabOperation(
    tabId,
    () => {
      if (lease.visibilityVersion === version) return operation();
    },
    kind,
  );
}

/** Coalesce adjacent geometry updates for a leased tab, without crossing a visibility change. */
export function withLatestDesktopTabBounds(tabId: string, operation: () => Promise<void>): void {
  enqueueUntilHidden(tabId, operation, "bounds");
}

export function withDesktopTabVisibility(
  tabId: string,
  visible: boolean,
  operation: () => Promise<void>,
): void {
  if (visible) {
    enqueueUntilHidden(tabId, operation, "ordered");
    return;
  }
  const lease = leases.get(tabId);
  if (!lease) return;
  // Invalidate even bounds and shows separated by other ordered calls. Dispatch the hide
  // immediately, then join it to the queue so a later show or close cannot overtake it.
  lease.visibilityVersion += 1;
  const hidden = (lease.created ? operation() : lease.ready.then(operation)).catch(() => undefined);
  withDesktopTab(tabId, () => hidden);
}

export interface AcquiredDesktopTab {
  readonly ready: Promise<void>;
  readonly release: () => void;
}

export function acquireDesktopTab(
  tabId: string,
  serverTab?: { readonly threadId: string; readonly tabId: string },
  beforeCreate?: () => void,
): AcquiredDesktopTab {
  const current: DesktopTabLease = leases.get(tabId) ?? {
    references: 0,
    closeTimer: null,
    created: false,
    visibilityVersion: 0,
    // Include defaults at creation to avoid painting a frame at 100%/system.
    ready: enqueueDesktopTabOperation(tabId, async () => {
      const defaults = {
        ...browserDefaultTabState(await resolveBrowserDefaults()),
        ...(serverTab === undefined ? {} : { serverTab }),
      };
      // Closing the previous tab clears the bridge's initialization hints for this ID.
      beforeCreate?.();
      await previewBridge?.createTab(tabId, defaults);
      current.created = true;
    }),
  };
  if (current.closeTimer !== null) window.clearTimeout(current.closeTimer);
  current.references += 1;
  current.closeTimer = null;
  leases.set(tabId, current);

  return {
    ready: current.ready,
    release: () => {
      const lease = leases.get(tabId);
      if (!lease) return;
      lease.references = Math.max(0, lease.references - 1);
      if (lease.references > 0) return;
      lease.closeTimer = window.setTimeout(() => {
        const latest = leases.get(tabId);
        if (!latest || latest.references > 0) return;
        leases.delete(tabId);
        void enqueueDesktopTabOperation(tabId, async () => {
          await stopBrowserRecording(tabId).catch(() => null);
          await previewBridge?.closeTab(tabId);
        }).catch(() => undefined);
      }, 0);
    },
  };
}
