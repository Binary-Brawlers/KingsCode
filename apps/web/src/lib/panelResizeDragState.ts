/**
 * Shared state for active pointer-driven panel/sidebar resize drags.
 *
 * Driven from `useResizeDrag` (capture start -> release/cancel/blur/unmount) so
 * layout observers, tooltip overflow probes, and native Tauri browser previews
 * can suspend redundant per-frame work and resync once on drag settle.
 */
type PanelResizeDragListener = (dragging: boolean) => void;

let activeDragCount = 0;
const listeners = new Set<PanelResizeDragListener>();

function notify(dragging: boolean): void {
  for (const listener of listeners) {
    listener(dragging);
  }
}

export function isPanelResizeDragging(): boolean {
  return activeDragCount > 0;
}

/** Marks a panel resize drag active; call the returned disposer exactly once on finish/cleanup. */
export function beginPanelResizeDrag(): () => void {
  let released = false;
  activeDragCount += 1;
  if (activeDragCount === 1) {
    notify(true);
  }
  return () => {
    if (released) return;
    released = true;
    if (activeDragCount === 0) return;
    activeDragCount -= 1;
    if (activeDragCount === 0) {
      notify(false);
    }
  };
}

export function subscribePanelResizeDrag(listener: PanelResizeDragListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
