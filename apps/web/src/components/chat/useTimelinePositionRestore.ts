import type { LegendListRef } from "@legendapp/list/react";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import type { RememberedTimelinePosition } from "./timelineScrollAnchoring";
import type { TimelineViewport } from "./timelineViewport";

// A streaming reply moves the end every frame, so the target may never hold
// still. Past this many frames the list's own end maintenance takes over.
const SETTLE_MAX_FRAMES = 60;

/**
 * Index and end scrolling start from estimated row sizes, so they can stop
 * short of a tall row. Corrects against the DOM until the viewport holds the
 * target for two layout frames, the frame budget runs out, the caller cancels,
 * or the target disappears.
 */
export function settleListScroll(
  list: Pick<LegendListRef, "getScrollableNode" | "scrollToOffset">,
  target: (element: HTMLElement) => number | undefined,
  cancellation: AbortSignal | (() => boolean),
): Promise<void> {
  const signal = typeof cancellation === "function" ? undefined : cancellation;
  const isCancelled =
    typeof cancellation === "function" ? cancellation : () => cancellation.aborted;
  return new Promise((resolve) => {
    let stableFrames = 0;
    let frames = 0;
    let frame: number | null = null;
    const finish = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const schedule = () => {
      // A correction can resolve after another thread or navigation took over.
      if (isCancelled() || frames >= SETTLE_MAX_FRAMES) return finish();
      frame = requestAnimationFrame(reconcile);
    };
    const reconcile = () => {
      frame = null;
      if (isCancelled()) return finish();
      const element = list.getScrollableNode();
      const offset = element ? target(element) : undefined;
      if (!element || offset === undefined) return finish();
      frames += 1;
      if (Math.abs(element.scrollTop - offset) > 1) {
        stableFrames = 0;
        void list.scrollToOffset({ offset, animated: false }).then(schedule);
        return;
      }
      stableFrames += 1;
      if (stableFrames >= 2) finish();
      else schedule();
    };
    signal?.addEventListener("abort", finish, { once: true });
    schedule();
  });
}

export const measuredEndOffset = (element: HTMLElement) =>
  element.scrollHeight - element.clientHeight;

/**
 * Scrolls a newly shown thread back to where the user left it, or to its end,
 * and reports the thread positioned once the saved row settles. Any navigation
 * on the viewport cancels it where it is. Returns the cancel for the
 * operation's owner.
 */
export function startTimelinePositionRestore({
  list,
  viewport,
  listIdentityKey,
  listOpenedOn,
  rememberedPosition: position,
  citationPending,
  releaseForFind,
  onPositioned,
}: {
  readonly list: LegendListRef;
  readonly viewport: TimelineViewport;
  readonly listIdentityKey: string;
  /** The identity the mounted list opened on, until it shows another; see nextListOpening. */
  readonly listOpenedOn: string | null;
  readonly rememberedPosition: RememberedTimelinePosition | undefined;
  readonly citationPending: boolean;
  /**
   * Find was open when the list started showing the thread. Opening find is
   * navigation, so follow lets go; the thread still opens where it was left,
   * and MessagesTimeline holds find's reveal until this reports it positioned.
   */
  readonly releaseForFind: boolean;
  readonly onPositioned: (identity: string) => void;
}): () => void {
  if (citationPending) {
    // The citation scroll owns positioning once the list has mounted.
    onPositioned(listIdentityKey);
    return () => {};
  }
  const controller = new AbortController();
  const { signal } = controller;
  const rows = list.getState().data as ReadonlyArray<MessagesTimelineRow>;
  const index = position ? rows.findIndex((row) => row.id === position.rowId) : -1;
  // Reading history or finding: follow lets go before the restore claims the viewport.
  if (position?.atEnd === false || releaseForFind) viewport.navigate({ releasesFollow: true });
  const releaseScrollHold = viewport.holdProgrammaticScroll();
  const ownsScroll = position?.atEnd === false || listOpenedOn !== listIdentityKey;
  const stop = (interrupted: boolean) => {
    if (signal.aborted) return;
    controller.abort();
    unsubscribe();
    // Only an interrupted restore should stop LegendList. Cancelling a completed
    // one during effect cleanup would also interrupt the new owner's live follow.
    if (interrupted && ownsScroll) list.cancelScroll();
    releaseScrollHold();
  };
  const unsubscribe = viewport.subscribe(() => {
    if (signal.aborted) return;
    stop(true);
    onPositioned(listIdentityKey);
  });
  const scrolling =
    position?.atEnd === false
      ? index >= 0
        ? list.scrollToIndex({
            index,
            animated: false,
            viewPosition: 0,
            viewOffset: -position.offsetWithinRow,
          })
        : list.scrollToOffset({ offset: position.scrollOffset, animated: false })
      : // initialScrollAtEnd measured this target; scrollToEnd would replace it with an estimate.
        ownsScroll
        ? list.scrollToEnd({ animated: false })
        : undefined;
  const settlesAtEnd = position?.atEnd !== false && scrolling !== undefined;
  void Promise.resolve(scrolling).then(async () => {
    if (signal.aborted) return;
    if (settlesAtEnd) {
      await settleListScroll(list, measuredEndOffset, signal);
    } else if (position?.atEnd === false && index >= 0) {
      // Keep the saved row mounted until its measured position and the DOM agree.
      await settleListScroll(
        list,
        (element) => {
          const state = list.getState();
          const rowIndex = state.indexByKey(position.rowId);
          const row = rowIndex === undefined ? undefined : state.elementAtIndex(rowIndex);
          if (!row) return undefined;
          return Math.max(
            0,
            Math.min(
              element.scrollTop +
                row.getBoundingClientRect().top -
                element.getBoundingClientRect().top +
                position.offsetWithinRow,
              measuredEndOffset(element),
            ),
          );
        },
        signal,
      );
    }
    if (signal.aborted) return;
    stop(false);
    onPositioned(listIdentityKey);
  });
  return () => stop(true);
}
