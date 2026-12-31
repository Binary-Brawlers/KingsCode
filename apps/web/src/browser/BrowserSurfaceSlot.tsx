import { type ReactNode, useCallback, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { isTauriRuntime } from "~/bridge/tauriNative";
import { observeResize } from "~/lib/observeResize";
import { isPanelResizeDragging, subscribePanelResizeDrag } from "~/lib/panelResizeDragState";

import { acquireBrowserSurface, useBrowserSurfaceStore } from "./browserSurfaceStore";

// The fixed Tauri host lives outside the sheet that may contain the presenting slot.
const nativeSlots = new Map<string, Element>();
export function getNativeBrowserSurfaceSlot(tabId: string): Element | undefined {
  return nativeSlots.get(tabId);
}

const GEOMETRY_PROPERTY =
  /^(?:width|height|left|right|top|bottom|transform|translate|scale|rotate|margin(?:-.*)?|padding(?:-.*)?|grid-template(?:-.*)?)$/;

/** Sample moving ancestors until they settle, even if the slot itself never resizes. */
export function observeBrowserSurfaceTransitions(
  root: HTMLElement | Document,
  affectsSurface: (target: Element) => boolean,
  update: () => void,
): () => void {
  const transitions = new Map<Element, Map<string, number>>();
  let frame: number | null = null;
  const tick = (now: number) => {
    frame = null;
    // A removed node may never emit transitioncancel.
    for (const [target, properties] of transitions) {
      for (const [property, deadline] of properties) {
        if (now >= deadline) properties.delete(property);
      }
      if (properties.size === 0) transitions.delete(target);
    }
    if (transitions.size > 0) frame = window.requestAnimationFrame(tick);
    update();
  };
  const onTransition = (event: Event) => {
    const { target, propertyName } = event as TransitionEvent;
    if (
      !GEOMETRY_PROPERTY.test(propertyName) ||
      !(target instanceof Element) ||
      !affectsSurface(target)
    ) {
      return;
    }
    if (event.type === "transitionrun") {
      const properties = transitions.get(target) ?? new Map<string, number>();
      properties.set(propertyName, performance.now() + 450);
      transitions.set(target, properties);
      if (frame === null) frame = window.requestAnimationFrame(tick);
      return;
    }
    const properties = transitions.get(target);
    properties?.delete(propertyName);
    if (properties?.size === 0) transitions.delete(target);
    if (transitions.size === 0 && frame !== null) {
      window.cancelAnimationFrame(frame);
      frame = null;
    }
    // The slot may have mounted mid-transition or the animation may outlast the cap.
    update();
  };
  root.addEventListener("transitionrun", onTransition, true);
  root.addEventListener("transitionend", onTransition, true);
  root.addEventListener("transitioncancel", onTransition, true);
  return () => {
    root.removeEventListener("transitionrun", onTransition, true);
    root.removeEventListener("transitionend", onTransition, true);
    root.removeEventListener("transitioncancel", onTransition, true);
    if (frame !== null) window.cancelAnimationFrame(frame);
  };
}

export function BrowserSurfaceSlot(props: {
  readonly tabId: string;
  readonly visible: boolean;
  readonly cornerRadius?: number;
  readonly zIndex?: number;
  readonly layoutVersion?: string | number;
  readonly className?: string;
  readonly fitSourceContent?: boolean;
  /** Page overlays (find bar, agent cursor) that must paint above the webview. */
  readonly children?: ReactNode;
}) {
  const {
    tabId,
    visible,
    cornerRadius = 0,
    zIndex = 30,
    layoutVersion,
    className,
    fitSourceContent = false,
    children,
  } = props;
  const presentationRef = useRef({ visible, cornerRadius, zIndex });
  const updateRef = useRef<(() => void) | null>(null);
  const [lifted, setLifted] = useState<{ zIndex: number; container: Element } | null>(null);
  const liftedRect = useBrowserSurfaceStore((state) =>
    lifted === null ? null : (state.byTabId[tabId]?.rect ?? null),
  );

  // The lease lives as long as this element for one tab, so the ref callback owns it.
  const attachSurface = useCallback(
    (element: HTMLDivElement) => {
      let lease = acquireBrowserSurface(tabId, fitSourceContent);
      const nativePreview = isTauriRuntime();
      // The webview lives in a fixed layer outside the slot, so a sheet's stacking context would cover
      // it. Lift it above the sheet, and its overlays with it, since they cannot leave the sheet's context.
      const sheet = element.closest<HTMLElement>('[data-slot="sheet-viewport"]');
      const minZIndex = sheet ? Number(getComputedStyle(sheet).zIndex) + 1 || 0 : 0;
      if (sheet?.parentElement && minZIndex > 0) {
        setLifted({ zIndex: minZIndex, container: sheet.parentElement });
      }
      const update = () => {
        // Electron's visible guest still follows the live slot during panel drags.
        if (nativePreview && isPanelResizeDragging()) return;
        const rect = element.getBoundingClientRect();
        const presentation = presentationRef.current;
        if (nativePreview && presentation.visible) nativeSlots.set(tabId, element);
        const zIndex = Math.max(presentation.zIndex, minZIndex);
        const bounds = {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.max(1, Math.round(rect.width)),
          height: Math.max(1, Math.round(rect.height)),
        };
        const shown = presentation.visible && rect.width > 0 && rect.height > 0;
        const presented = lease.present(bounds, shown, presentation.cornerRadius, zIndex);
        if (presentation.visible && !presented) {
          lease.release();
          lease = acquireBrowserSurface(tabId, fitSourceContent);
          lease.present(bounds, shown, presentation.cornerRadius, zIndex);
        }
      };
      updateRef.current = update;
      const unsubscribeDrag = nativePreview
        ? subscribePanelResizeDrag((dragging) => {
            if (!dragging) update();
          })
        : null;
      update();
      const observed: Element[] = [element];
      // Inline shells animate without resizing the slot, so observe the shell too.
      const panel = element.closest<HTMLElement>('[data-preview-panel-mode="inline"]');
      if (panel) observed.push(panel);
      // The detached host cannot measure a sheet's translate. Capture transitions on
      // the viewport, including those on its popup, and publish the actual slot rect.
      const popup = element.closest<HTMLElement>('[data-slot="sheet-popup"]');
      const container = sheet ?? popup ?? panel;
      const stopTransitions =
        nativePreview && container
          ? observeBrowserSurfaceTransitions(
              container,
              (target) => target === popup || target === sheet || target === panel,
              update,
            )
          : null;
      // Sidebar width changes move the slot without changing its size or column offset.
      observed.push(...document.querySelectorAll('[data-slot="sidebar-gap"]'));
      const stopObserving = observeResize(observed, update);
      window.addEventListener("resize", update);
      window.addEventListener("scroll", update, true);
      return () => {
        if (nativeSlots.get(tabId) === element) nativeSlots.delete(tabId);
        unsubscribeDrag?.();
        stopTransitions?.();
        stopObserving();
        window.removeEventListener("resize", update);
        window.removeEventListener("scroll", update, true);
        if (updateRef.current === update) updateRef.current = null;
        lease.release();
      };
    },
    [fitSourceContent, tabId],
  );

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- pushes visibility, radius and stacking to the desktop browser surface after layout
  useLayoutEffect(() => {
    presentationRef.current = { visible, cornerRadius, zIndex };
    updateRef.current?.();
  }, [
    cornerRadius,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A layoutVersion bump means the slot moved without resizing, so it re-presents at the new position.
    layoutVersion,
    visible,
    zIndex,
  ]);

  return (
    <>
      <div ref={attachSurface} className={className} data-browser-surface-slot={tabId} />
      {lifted === null
        ? children
        : liftedRect && visible
          ? createPortal(
              // In the sheet's portal and marked as a nested portal, so the dialog keeps treating
              // it as its own content for focus, outside presses and aria-hidden.
              <div
                className="pointer-events-none fixed overflow-hidden"
                style={{
                  left: liftedRect.x,
                  top: liftedRect.y,
                  width: liftedRect.width,
                  height: liftedRect.height,
                  zIndex: Math.max(zIndex, lifted.zIndex) + 1,
                }}
                data-browser-surface-overlay={tabId}
                data-base-ui-portal=""
              >
                {children}
              </div>,
              lifted.container,
            )
          : null}
    </>
  );
}
