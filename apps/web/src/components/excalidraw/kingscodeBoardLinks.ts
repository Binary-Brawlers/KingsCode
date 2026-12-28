import type { ProjectId, ScopedThreadRef } from "@kingscode/contracts";
import { ThreadId } from "@kingscode/contracts";
import type { KingsCodeBoardLink } from "@kingscode/shared/excalidraw";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useRightPanelStore } from "~/rightPanelStore";

export interface KingsCodeBoardLinkContext {
  readonly threadRef: ScopedThreadRef;
  readonly projectId?: ProjectId | undefined;
  /** Opens a linked thread whose first message has not been sent; the side panel cannot show it. */
  readonly onOpenDraft?: (draftId: DraftId) => void;
}

function findUnsentDraft(environmentId: string, threadId: string): DraftId | null {
  const drafts = Object.entries(useComposerDraftStore.getState().draftThreadsByThreadKey);
  const entry = drafts.find(
    ([, draft]) =>
      draft.environmentId === environmentId && draft.threadId === threadId && !draft.promotedTo,
  );
  return entry ? DraftId.make(entry[0]) : null;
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
      const draftId = findUnsentDraft(context.threadRef.environmentId, link.threadId);
      if (draftId !== null && context.onOpenDraft) {
        context.onOpenDraft(draftId);
        return true;
      }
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
