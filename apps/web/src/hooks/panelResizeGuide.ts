// Move a composited line while dragging. Changing the panel width would
// reflow its siblings, including a potentially very long conversation.
export function createPanelResizeGuide(side: "left" | "right", panel?: HTMLElement) {
  const guide = document.createElement("div");
  guide.dataset.slot = panel ? "panel-resize-guide" : "sidebar-resize-guide";
  guide.setAttribute("aria-hidden", "true");
  guide.className =
    "pointer-events-none fixed inset-y-0 z-50 w-0.5 bg-primary will-change-transform";
  guide.style[side] = "0";
  // Nested panes (including file explorers) may not touch the window edge.
  // Measure only at drag start and on window resize, never on pointermove.
  const place = () => {
    if (!panel) return;
    const rect = panel.getBoundingClientRect();
    guide.style[side] = `${side === "left" ? rect.left : window.innerWidth - rect.right}px`;
    guide.style.top = `${rect.top}px`;
    guide.style.height = `${rect.height}px`;
  };
  if (panel) {
    place();
    window.addEventListener("resize", place);
  }
  return {
    move(width: number) {
      const offset = Math.max(0, width - 1);
      guide.style.transform = `translateX(${side === "left" ? offset : -offset}px)`;
      if (!guide.isConnected) document.body.append(guide);
    },
    remove() {
      if (panel) window.removeEventListener("resize", place);
      guide.remove();
    },
  };
}
