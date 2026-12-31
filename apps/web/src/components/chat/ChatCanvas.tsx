import { useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { isPanelResizeDragging } from "../../lib/panelResizeDragState";
import { ChatCanvasContext } from "./ChatCanvasContext";
import type { ChatCanvasPreview } from "./chatCanvasLayout";
import {
  createCanvasModelSelector,
  type resolveChatCanvasModel,
  selectCanvasMeasurements,
  type ChatCanvasStore,
} from "./canvasStore";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { observeResize } from "../../lib/observeResize";
import type { ScopedThreadRef } from "@kingscode/contracts";

function setPixels(style: CSSStyleDeclaration, property: string, pixels: number | null) {
  const value = pixels === null ? "" : `${pixels}px`;
  if (style.getPropertyValue(property) === value) return;
  if (pixels === null) style.removeProperty(property);
  else style.setProperty(property, value);
}

function applyCanvasLayout(
  element: HTMLElement,
  { chat, htmlPreview, overlapsChat }: ReturnType<typeof resolveChatCanvasModel>["layout"],
  gutter: number,
) {
  const { style } = element;
  setPixels(style, "--chat-timeline-gutter", gutter);
  setPixels(style, "--chat-lane-inset-start", chat.insetStart);
  setPixels(style, "--chat-lane-inset-end", chat.insetEnd);
  const wider = htmlPreview.width > chat.width;
  setPixels(style, "--html-preview-lane-offset", wider ? htmlPreview.left - chat.left : null);
  setPixels(style, "--html-preview-lane-width", wider ? htmlPreview.width : null);
  if (overlapsChat) {
    if (element.dataset.previewOverlapsChat !== "true") element.dataset.previewOverlapsChat = "true";
  } else if (element.hasAttribute("data-preview-overlaps-chat")) {
    element.removeAttribute("data-preview-overlaps-chat");
  }
}

function panelWidthTransitions(root: Element) {
  const panels = root.querySelectorAll(
    '[data-slot="sidebar-gap"], [data-preview-panel-mode="inline"]',
  );
  return Array.from(panels).flatMap((panel) =>
    panel
      .getAnimations()
      .filter(
        (animation): animation is CSSTransition =>
          animation instanceof CSSTransition &&
          animation.transitionProperty === "width" &&
          animation.playState === "running",
      ),
  );
}

// Sample only the layout panels; seeking unrelated transitions can change their lifecycle.
function measureTransitionWidths(element: HTMLElement, transitions: CSSTransition[]) {
  if (transitions.length === 0) return null;
  const times = transitions.map((animation) => animation.currentTime);
  // Opposite panel transitions can reach their widest points at different times.
  for (const animation of transitions) {
    const end = Number(animation.effect?.getComputedTiming().endTime ?? 0);
    animation.currentTime = 0;
    const startWidth = element.clientWidth;
    animation.currentTime = end;
    if (startWidth < element.clientWidth) animation.currentTime = 0;
  }
  const narrowestWidth = element.clientWidth;
  transitions.forEach((animation, index) => {
    animation.currentTime = times[index] ?? null;
  });
  return { transitions, narrowestWidth };
}

export function ChatCanvas({
  store,
  threadRef,
  preview,
  composerOverlayElement,
  detailsCardTopInset = 0,
  rightPanelOpen,
  children,
  ...props
}: Omit<ComponentProps<"div">, "className" | "style" | "ref"> & {
  store: ChatCanvasStore;
  /** Beside the canvas, so it decides which remembered width the first layout uses. */
  rightPanelOpen: boolean;
  /** The thread whose details card sits on the canvas; other threads' measurements are stale. */
  threadRef: ScopedThreadRef | null;
  /** The thread's mini player while it renders on this canvas. */
  preview: ChatCanvasPreview | null;
  composerOverlayElement: HTMLElement | null;
  detailsCardTopInset?: number;
}) {
  const elementRef = useRef<HTMLDivElement | null>(null);
  const widthProbeRef = useRef<HTMLDivElement | null>(null);
  const htmlPreviewWidthProbeRef = useRef<HTMLDivElement | null>(null);
  const [timelineElement, registerTimeline] = useState<HTMLElement | null>(null);
  const detailsCardInlineOpen = useRightPanelStore((state) =>
    threadRef === null
      ? false
      : selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, threadRef, "inline"),
  );
  const context = useMemo(
    () => ({
      store,
      registerTimeline,
      measureDetailsCard: store.getState().measureDetailsCard,
      previewKey: preview?.key ?? null,
      selectModel: createCanvasModelSelector({
        rightPanelOpen,
        threadRef,
        preview,
        detailsCardInlineOpen,
      }),
    }),
    [store, registerTimeline, rightPanelOpen, threadRef, preview, detailsCardInlineOpen],
  );
  // Apply remembered geometry first, then update synchronously on canvas or card measurements.
  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- writes canvas CSS before paint without rendering its children
  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    const apply = () => {
      const state = store.getState();
      const { layout } = context.selectModel(state);
      const { timelineGutter } = selectCanvasMeasurements(state, rightPanelOpen);
      applyCanvasLayout(element, layout, timelineGutter);
    };
    apply();
    return store.subscribe(apply);
  }, [store, context, rightPanelOpen]);

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- observes canvas, find bar and timeline resizes and writes the measurements to the canvas store
  useLayoutEffect(() => {
    const element = elementRef.current;
    const probe = widthProbeRef.current;
    const htmlPreviewProbe = htmlPreviewWidthProbeRef.current;
    if (!element || !probe || !htmlPreviewProbe) return;
    const findBar =
      detailsCardTopInset > 0 ? element.querySelector<HTMLElement>("[data-thread-find-bar]") : null;
    let disposed = false;
    // Seeking forces layout, so it runs once when a transition starts, not every frame.
    let transitionWidths: ReturnType<typeof measureTransitionWidths> = null;
    const measure = () => {
      const width = element.clientWidth;
      const root = isPanelResizeDragging() ? null : element.closest("[data-panel-animations]");
      const transitions =
        root?.getAttribute("data-panel-animations") === "true" ? panelWidthTransitions(root) : [];
      if (
        transitions.length !== (transitionWidths?.transitions.length ?? 0) ||
        transitions.some((animation, index) => animation !== transitionWidths?.transitions[index])
      ) {
        const settling = measureTransitionWidths(element, transitions);
        if (settling && transitionWidths) {
          settling.narrowestWidth = Math.min(
            settling.narrowestWidth,
            transitionWidths.narrowestWidth,
          );
        }
        transitionWidths = settling;
        // The last resize can arrive while the transitions still count as running.
        if (settling) {
          void Promise.allSettled(settling.transitions.map((animation) => animation.finished)).then(
            () => {
              if (disposed || transitionWidths !== settling) return;
              measure();
            },
          );
        }
      }
      const canvasBounds = findBar ? element.getBoundingClientRect() : null;
      const findBarBounds = findBar?.getBoundingClientRect();
      const findBarEdges =
        findBarBounds && canvasBounds
          ? {
              left: findBarBounds.left - canvasBounds.left,
              right: findBarBounds.right - canvasBounds.left,
              bottom: findBarBounds.bottom - canvasBounds.top,
            }
          : null;
      const styles = getComputedStyle(probe);
      store.getState().setMeasurements(
        {
          findBar:
            detailsCardTopInset > 0 ? (findBarEdges ?? { left: 0, right: 0, bottom: 0 }) : null,
          width,
          narrowestWidth: transitionWidths?.narrowestWidth ?? width,
          height: element.clientHeight,
          padding: Number.parseFloat(styles.paddingLeft),
          maxChatWidth: Number.parseFloat(styles.width),
          maxHtmlPreviewWidth: Number.parseFloat(getComputedStyle(htmlPreviewProbe).width),
          minChatWidth: Number.parseFloat(styles.minWidth),
          composerHeight: composerOverlayElement?.getBoundingClientRect().height ?? 0,
          timelineGutter: timelineElement
            ? (timelineElement.offsetWidth - timelineElement.clientWidth) / 2
            : 0,
        },
        rightPanelOpen,
      );
    };
    measure();
    const observed: Element[] = [element, probe, htmlPreviewProbe];
    if (findBar) observed.push(findBar);
    if (composerOverlayElement) observed.push(composerOverlayElement);
    if (timelineElement) observed.push(timelineElement);
    const stopObserving = observeResize(observed, measure);
    return () => {
      disposed = true;
      stopObserving();
    };
  }, [store, composerOverlayElement, timelineElement, detailsCardTopInset, rightPanelOpen]);
  return (
    <ChatCanvasContext value={context}>
      <div
        {...props}
        ref={elementRef}
        data-chat-canvas
        className="relative flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <div
          ref={widthProbeRef}
          aria-hidden
          className="pointer-events-none invisible absolute h-0 w-(--chat-content-max-width) min-w-[40rem] box-content ps-3 sm:ps-12"
        />
        <div
          ref={htmlPreviewWidthProbeRef}
          aria-hidden
          className="pointer-events-none invisible absolute h-0 w-(--html-preview-max-width)"
        />
        {children}
      </div>
    </ChatCanvasContext>
  );
}
