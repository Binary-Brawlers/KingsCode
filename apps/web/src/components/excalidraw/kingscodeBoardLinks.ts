import type { ProjectId, ScopedThreadRef } from "@kingscode/contracts";
import { ThreadId } from "@kingscode/contracts";
import type { KingsCodeBoardLink } from "@kingscode/shared/excalidraw";
import { useRightPanelStore } from "~/rightPanelStore";

export interface KingsCodeBoardLinkContext {
  readonly threadRef: ScopedThreadRef;
  readonly projectId?: ProjectId | undefined;
}

/**
 * Routes validated `kingscode://` shape links natively inside KingsCode's right panel
 * instead of spawning an external browser window.
 */
export function openKingsCodeBoardLink(
  link: KingsCodeBoardLink,
  context: KingsCodeBoardLinkContext,
): boolean {
  const store = useRightPanelStore.getState();
  switch (link.kind) {
    case "file": {
      store.openFile(context.threadRef, link.path, link.line);
      return true;
    }
    case "thread": {
      store.openThread(context.threadRef, ThreadId.make(link.threadId));
      return true;
    }
    case "issue": {
      if (!context.projectId) return false;
      store.openIssue(context.threadRef, {
        projectId: context.projectId,
        tracker: link.tracker,
        scope: link.scope,
        key: link.key,
      });
      return true;
    }
    case "pr": {
      if (!context.projectId) return false;
      store.openPullRequest(context.threadRef, {
        projectId: context.projectId,
        repository: link.repository,
        number: link.number,
      });
      return true;
    }
  }
}
