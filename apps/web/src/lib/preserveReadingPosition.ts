import { observeResize } from "./observeResize";

/** Native anchoring keeps a paragraph's start fixed, losing the visible line in a long paragraph. */
export function preserveReadingPosition(
  scroller: HTMLElement,
  enabled: () => boolean = () => true,
): () => void {
  // Seeded by the observer's first report or an earlier scroll, never read here: that would force
  // a layout mid-commit. A resize before either is not corrected.
  let width: number | null = null;
  let anchor: { range: Range; top: number } | null = null;
  let frame: number | null = null;

  const capture = (fromMiddle = false) => {
    width ??= scroller.clientWidth;
    if (frame !== null || scroller.clientWidth !== width) return;
    anchor = null;
    if (!enabled() || scroller.scrollTop === 0) return;
    const box = scroller.getBoundingClientRect();
    const selection =
      scroller.isContentEditable && document.activeElement === scroller
        ? document.getSelection()
        : null;
    if (selection?.isCollapsed && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0).cloneRange();
      const rect = range.getBoundingClientRect();
      if (
        scroller.contains(range.startContainer) &&
        rect.top >= box.top &&
        rect.bottom <= box.bottom
      ) {
        anchor = { range, top: rect.top - box.top };
        return;
      }
    }
    // A point near the top captures text rather than the paragraph's bounding box.
    const x = box.left + box.width / 2;
    // The first point can land in paragraph spacing. Look only within the first few lines.
    const first = fromMiddle ? box.height / 2 : Math.min(24, box.height / 2);
    for (let inset = first; inset < Math.min(first + 40, box.height); inset += 8) {
      const y = box.top + inset;
      const position = document.caretPositionFromPoint?.(x, y);
      const range = document.createRange();
      if (position) {
        range.setStart(position.offsetNode, position.offset);
      } else {
        const fallback = document.caretRangeFromPoint?.(x, y);
        if (!fallback) continue;
        range.setStart(fallback.startContainer, fallback.startOffset);
      }
      range.collapse(true);
      if (
        !scroller.contains(range.startContainer) ||
        range.startContainer.nodeType !== Node.TEXT_NODE
      )
        continue;
      const top = range.getBoundingClientRect().top - box.top;
      if (top >= 0 && top < scroller.clientHeight) {
        anchor = { range, top };
        break;
      }
    }
  };
  const restore = () => {
    if (
      !enabled() ||
      !anchor ||
      anchor.range.startContainer.nodeType !== Node.TEXT_NODE ||
      !scroller.contains(anchor.range.startContainer)
    )
      return;
    const delta =
      anchor.range.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.top;
    if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
  };
  const stop = observeResize(
    scroller,
    () => {
      const nextWidth = scroller.clientWidth;
      if (width === null) width = nextWidth;
      if (nextWidth === width) {
        capture();
        return;
      }
      width = nextWidth;
      restore();
      if (frame !== null) cancelAnimationFrame(frame);
      // Virtualized rows can finish measuring in the next frame. Keep the same text anchor then.
      frame = requestAnimationFrame(() => {
        restore();
        frame = null;
        capture();
      });
    },
    { syncReact: false },
  );
  // Re-reads where the anchored text is now. False once it left the view or was unmounted.
  const followAnchor = () => {
    if (!anchor || !enabled() || !scroller.contains(anchor.range.startContainer)) return false;
    const top = anchor.range.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    if (top < 0 || top >= scroller.clientHeight) return false;
    anchor.top = top;
    return true;
  };
  // Capture a single jump immediately, since a resize may follow in the same
  // task. During a continuous scroll follow that text instead of hit-testing
  // on every tick, and pick new text only when it leaves the view.
  const useScrollEnd = !scroller.isContentEditable && "onscrollend" in scroller;
  let scrolling = false;
  let scrolled = false;
  const onScroll = () => {
    if (!useScrollEnd) return capture();
    if (frame !== null || (width !== null && scroller.clientWidth !== width)) return;
    // Text at the top edge leaves on the next tick down, so follow a line in the middle.
    if (!scrolling) capture();
    else if (!followAnchor()) capture(true);
    scrolled = scrolling;
    scrolling = true;
  };
  const onScrollEnd = () => {
    scrolling = false;
    if (scrolled || !anchor) capture();
    scrolled = false;
  };
  scroller.addEventListener("scroll", onScroll, { passive: true });
  if (useScrollEnd) scroller.addEventListener("scrollend", onScrollEnd);
  const onInput = () => capture();
  scroller.addEventListener("input", onInput);
  const captureSelection = () => {
    if (document.activeElement === scroller) capture();
  };
  if (scroller.isContentEditable) document.addEventListener("selectionchange", captureSelection);
  const interrupt = () => {
    if (useScrollEnd && frame === null) return;
    if (frame !== null) cancelAnimationFrame(frame);
    anchor = null;
    // Scrolling wins over a pending resize correction; the next frame captures the reader's new place.
    frame = requestAnimationFrame(() => {
      frame = null;
      width = scroller.clientWidth;
      capture();
    });
  };
  scroller.addEventListener("wheel", interrupt, { passive: true });
  scroller.addEventListener("touchmove", interrupt, { passive: true });
  return () => {
    stop();
    if (frame !== null) cancelAnimationFrame(frame);
    scroller.removeEventListener("scroll", onScroll);
    if (useScrollEnd) scroller.removeEventListener("scrollend", onScrollEnd);
    scroller.removeEventListener("input", onInput);
    document.removeEventListener("selectionchange", captureSelection);
    scroller.removeEventListener("wheel", interrupt);
    scroller.removeEventListener("touchmove", interrupt);
  };
}
