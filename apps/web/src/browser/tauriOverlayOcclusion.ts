/**
 * Detects HTML overlays (menus, dialogs, popovers, sheets, tooltips, toasts, context menus)
 * that intersect a native Tauri child webview's screen bounds.
 *
 * Native WKWebView child views paint above the main window's DOM layer on macOS, so the preview
 * host hides the native child webview whenever an app overlay intersects its slot rect.
 */

export interface RectLike {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const OVERLAY_CANDIDATE_SELECTOR = [
  '[data-slot$="-popup"]',
  '[data-slot$="-backdrop"]',
  '[data-slot="menu-sub-content"]',
  '[data-slot="toast-root"]',
  '[data-slot="toast-viewport"] > *',
  '[data-context-menu="true"]',
  "[data-app-modal]",
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="tooltip"]',
  '[role="listbox"]',
].join(",");

/** Returns true when two non-empty screen-space rectangles intersect. */
export function rectsOverlap(left: RectLike, right: RectLike): boolean {
  if (left.width <= 0 || left.height <= 0 || right.width <= 0 || right.height <= 0) {
    return false;
  }
  return (
    left.x < right.x + right.width &&
    left.x + left.width > right.x &&
    left.y < right.y + right.height &&
    left.y + left.height > right.y
  );
}

/** Includes opening overlays before the first visible frame of their entrance transition. */
export function isElementVisibleForOcclusion(element: Element): boolean {
  if (element.hasAttribute("hidden") || element.getAttribute("aria-hidden") === "true") {
    return false;
  }
  if (element.hasAttribute("data-closed") && !element.hasAttribute("data-open")) {
    return false;
  }
  const view = element.ownerDocument.defaultView;
  if (view) {
    const style = view.getComputedStyle(element);
    // Base UI opens popups at opacity zero before starting the entrance transition.
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      (style.opacity === "0" && !element.hasAttribute("data-open"))
    ) {
      return false;
    }
    // Inline listboxes inside forms/sidebars are layout content, not floating overlays.
    if (
      element.getAttribute("role") === "listbox" &&
      !element.getAttribute("data-slot")?.endsWith("-popup") &&
      style.position !== "fixed" &&
      style.position !== "absolute"
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Returns true if `candidate` belongs to the same sheet portal that already encloses `previewSlot`
 * (for example when the right-hand Browser panel itself opens inside a narrow-viewport Sheet).
 */
function isOwnEnclosingSheetOverlay(candidate: Element, previewSlot: Element | null): boolean {
  if (!previewSlot) return false;
  if (candidate.contains(previewSlot) || previewSlot.contains(candidate)) {
    return true;
  }
  if (candidate.getAttribute("data-slot") !== "sheet-backdrop") {
    return false;
  }
  const enclosingSheet = previewSlot.closest('[data-slot="sheet-viewport"]');
  if (!enclosingSheet) return false;
  return (
    enclosingSheet.parentElement !== null &&
    enclosingSheet.parentElement === candidate.parentElement
  );
}

/**
 * Checks whether any visible app overlay in `root` overlaps `previewRect`.
 *
 * Elements that enclose or belong to `previewSlot` (or its own enclosing sheet backdrop) are
 * ignored so a preview rendered inside a sheet does not occlude itself.
 */
export function hasOverlappingOverlay(
  previewRect: RectLike | null,
  root: ParentNode | null = typeof document === "undefined" ? null : document,
  previewSlot: Element | null = null,
): boolean {
  if (!previewRect || previewRect.width <= 0 || previewRect.height <= 0 || !root) {
    return false;
  }
  const candidates = root.querySelectorAll(OVERLAY_CANDIDATE_SELECTOR);
  for (const candidate of candidates) {
    if (
      candidate.hasAttribute("data-preview-viewport") ||
      candidate.hasAttribute("data-preview-tab")
    ) {
      continue;
    }
    if (isOwnEnclosingSheetOverlay(candidate, previewSlot)) {
      continue;
    }
    if (!isElementVisibleForOcclusion(candidate)) {
      continue;
    }
    const rect = candidate.getBoundingClientRect();
    if (
      rectsOverlap(previewRect, {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      })
    ) {
      return true;
    }
  }
  return false;
}

const OVERLAY_TREE_SELECTOR = [
  OVERLAY_CANDIDATE_SELECTOR,
  "[data-base-ui-portal]",
  '[data-slot$="-portal"]',
  '[data-slot="toast-viewport"]',
].join(",");

function containsOverlay(nodes: NodeList): boolean {
  for (const node of nodes) {
    if (node.nodeType !== 1) continue;
    const element = node as Element;
    if (element.matches(OVERLAY_TREE_SELECTOR) || element.querySelector(OVERLAY_TREE_SELECTOR)) {
      return true;
    }
  }
  return false;
}

function affectsOverlay(record: MutationRecord): boolean {
  if (record.target.nodeType !== 1) return false;
  const target = record.target as Element;
  if (target.closest(OVERLAY_TREE_SELECTOR)) return true;
  if (record.type === "childList") {
    // Looking under the target (often body) would match unrelated, already mounted portals.
    return containsOverlay(record.addedNodes) || containsOverlay(record.removedNodes);
  }
  // The target may have just stopped matching the selector.
  const old = record.oldValue;
  if (old !== null) {
    switch (record.attributeName) {
      case "role":
        if (/^(dialog|alertdialog|menu|tooltip|listbox)$/.test(old)) return true;
        break;
      case "data-slot":
        if (/-(popup|backdrop)$|^(menu-sub-content|toast-root|toast-viewport)$/.test(old))
          return true;
        break;
      case "data-context-menu":
      case "data-app-modal":
        return true;
    }
  }
  return target.querySelector(OVERLAY_TREE_SELECTOR) !== null;
}

/** Properties whose transition moves, resizes or reveals an overlay. */
const OVERLAY_MOTION_PROPERTY =
  /^(transform|translate|scale|rotate|opacity|visibility|display|top|right|bottom|left|width|height|inset.*|margin.*)$/;

function isTransitioning(element: Element): boolean {
  return (
    element.isConnected &&
    element.getAnimations().some((animation) => animation instanceof CSSTransition)
  );
}

/** The host evaluates its latest clipped rect synchronously, including on first open. */
export function observePreviewOverlayOcclusion(evaluate: () => void): () => void {
  let frameId: number | null = null;
  const scheduleEvaluate = () => {
    evaluate();
    // Portal positioners can finish layout after the opening mutation.
    if (frameId === null) {
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        evaluate();
      });
    }
  };

  // A transition moves an overlay without mutating it, so follow it until it settles.
  const moving = new Set<Element>();
  let motionFrameId: number | null = null;
  const followMotion = () => {
    motionFrameId = null;
    evaluate();
    for (const element of moving) {
      if (!isTransitioning(element)) moving.delete(element);
    }
    if (moving.size > 0) motionFrameId = window.requestAnimationFrame(followMotion);
  };
  const onTransition = (event: TransitionEvent) => {
    const target = event.target as Element | null;
    if (target?.nodeType !== 1 || !OVERLAY_MOTION_PROPERTY.test(event.propertyName)) return;
    // Only an overlay or something that carries one moves it, not the items inside.
    if (!target.matches(OVERLAY_TREE_SELECTOR) && !target.querySelector(OVERLAY_TREE_SELECTOR)) {
      return;
    }
    if (event.type !== "transitionrun") {
      scheduleEvaluate();
      return;
    }
    moving.add(target);
    motionFrameId ??= window.requestAnimationFrame(followMotion);
  };
  const transitionEvents = ["transitionrun", "transitionend", "transitioncancel"] as const;

  const observer = new MutationObserver((records) => {
    if (records.some(affectsOverlay)) scheduleEvaluate();
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeOldValue: true,
    attributeFilter: [
      "style",
      "class",
      "hidden",
      "aria-hidden",
      "data-open",
      "data-closed",
      "data-starting-style",
      "data-ending-style",
      "data-slot",
      "role",
      "data-context-menu",
      "data-app-modal",
      "data-base-ui-portal",
    ],
  });
  window.addEventListener("resize", scheduleEvaluate);
  window.addEventListener("scroll", scheduleEvaluate, true);
  for (const type of transitionEvents) window.addEventListener(type, onTransition, true);

  return () => {
    observer.disconnect();
    window.removeEventListener("resize", scheduleEvaluate);
    window.removeEventListener("scroll", scheduleEvaluate, true);
    for (const type of transitionEvents) window.removeEventListener(type, onTransition, true);
    if (motionFrameId !== null) window.cancelAnimationFrame(motionFrameId);
    if (frameId !== null) window.cancelAnimationFrame(frameId);
  };
}
