import type { AnyRouter } from "@tanstack/react-router";
import { ScopedThreadRef } from "@kingscode/contracts";
import * as Schema from "effect/Schema";
import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";
import { resolveThreadRouteTarget, type ThreadRouteTarget } from "./threadRoutes";

const LAST_WORKSPACE = "kingscode:desktop-workspace:v1";
const SavedWorkspace = Schema.Union([ScopedThreadRef, Schema.Struct({ draftId: Schema.String })]);

let pending: ThreadRouteTarget | null = null;

// Save only IDs. Replaying an href could also replay a prompt, deep link or
// citation. The index decides whether this target still belongs to the user.
export function trackDesktopWorkspace(router: AnyRouter) {
  pending = null;
  if (router.state.location.href === "/") {
    try {
      const stored = getLocalStorageItem(LAST_WORKSPACE, SavedWorkspace);
      pending = stored && resolveThreadRouteTarget(stored);
    } catch {
      pending = null;
    }
  }

  return router.subscribe("onResolved", () => {
    if (router.state.location.href !== "/") pending = null;
    const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
    if (!target) return;
    try {
      setLocalStorageItem(
        LAST_WORKSPACE,
        target.kind === "server" ? target.threadRef : { draftId: target.draftId },
        SavedWorkspace,
      );
    } catch {
      // Storage may be disabled. Navigation must still succeed.
    }
  });
}

export function takeDesktopWorkspace() {
  const target = pending;
  pending = null;
  return target;
}

// Match both IDs against the same visible row. A cached ID alone cannot
// establish membership, particularly after changing environments.
export function canResumeThread(
  ref: ScopedThreadRef,
  threads: ReadonlyArray<{
    environmentId: string;
    id: string;
    archivedAt: string | null;
    deletedAt: string | null;
  }>,
) {
  return threads.some(
    (thread) =>
      thread.environmentId === ref.environmentId &&
      thread.id === ref.threadId &&
      thread.deletedAt === null &&
      thread.archivedAt === null,
  );
}
