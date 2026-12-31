/**
 * Tauri child-webview host counterpart to `HostedBrowserWebview`.
 *
 * Renders the fixed slot/device-toolbar container in the main webview and keeps a native
 * Tauri child `WKWebView` synchronized with the slot's on-screen bounds and visibility,
 * hiding the native view whenever the tab is inactive, covered by an app overlay, or
 * undergoing a pointer resize drag.
 */
import type {
  DesktopPreviewColorScheme,
  PreviewViewportSetting,
  ScopedThreadRef,
} from "@kingscode/contracts";
import { useShallow } from "zustand/react/shallow";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import {
  primeTauriPreviewTabInit,
  setTauriPreviewBounds,
  setTauriPreviewVisible,
  type TauriPreviewBounds,
} from "~/bridge/tauriPreviewBridge";
import { previewBridge } from "~/components/preview/previewBridge";
import {
  preventThumbButtonFocus,
  takeThumbButtonNavigation,
} from "~/components/preview/thumbButtons";
import { usePreviewBridge } from "~/components/preview/usePreviewBridge";
import { useClientSettingsHydrated } from "~/hooks/useSettings";
import { observeResize } from "~/lib/observeResize";
import { isPanelResizeDragging, subscribePanelResizeDrag } from "~/lib/panelResizeDragState";
import { cn } from "~/lib/utils";
import { useThreadPreviewState } from "~/previewStateStore";

import { resolveBrowserSurfacePanelRect, useBrowserSurfaceStore } from "./browserSurfaceStore";
import {
  getNativeBrowserSurfaceSlot,
  observeBrowserSurfaceTransitions,
} from "./BrowserSurfaceSlot";
import {
  browserViewportSettingKey,
  resolveBrowserLayoutZoomFactor,
  resolveBrowserViewportLayout,
  resolveFittedBrowserViewport,
  resolveHiddenBrowserViewportSize,
} from "./browserViewportLayout";
import { BrowserDeviceToolbar } from "./BrowserDeviceToolbar";
import { BrowserViewportResizeHandles } from "./BrowserViewportResizeHandles";
import {
  acquireDesktopTab,
  type AcquiredDesktopTab,
  withDesktopTab,
  withDesktopTabVisibility,
  withLatestDesktopTabBounds,
} from "./desktopTabLifetime";
import { resolveHostedBrowserWebviewWrapperStyle } from "./hostedBrowserWebviewStyle";
import {
  hasOverlappingOverlay,
  observePreviewOverlayOcclusion,
  type RectLike,
} from "./tauriOverlayOcclusion";
import { computeNativePreviewBounds, tauriPreviewBoundsEqual } from "./tauriPreviewBounds";
import { useBrowserViewportResize } from "./useBrowserViewportResize";

function readWindowZoomFactor(): number {
  const factor = window.desktopBridge?.getWindowZoomFactor?.();
  return typeof factor === "number" && Number.isFinite(factor) && factor > 0 ? factor : 1;
}

const skipSubscription = () => () => {};
const subscribeVisibility = (notify: () => void) => {
  document.addEventListener("visibilitychange", notify);
  return () => document.removeEventListener("visibilitychange", notify);
};
const subscribeWindowSize = (notify: () => void) => {
  window.addEventListener("resize", notify);
  return () => window.removeEventListener("resize", notify);
};

const LAYOUT_TARGETS =
  '[data-slot="sidebar-gap"], [data-slot="sidebar-container"], [data-preview-panel-mode="inline"]';

export function TauriBrowserWebview(props: {
  readonly threadRef: ScopedThreadRef;
  readonly tabId: string;
  readonly runtimeTabId: string;
  readonly initialUrl: string | null;
  readonly viewport: PreviewViewportSetting;
  readonly pictureInPicture: boolean;
  readonly profileId: string | undefined;
  readonly zoomFactor: number;
  readonly serverDriven?: boolean;
  readonly serverRendering?: {
    readonly colorScheme: DesktopPreviewColorScheme;
    readonly zoomFactor: number;
  };
}) {
  const {
    threadRef,
    tabId,
    runtimeTabId,
    initialUrl,
    viewport,
    zoomFactor,
    profileId,
    serverDriven = false,
    serverRendering,
  } = props;

  const clientSettingsHydrated = useClientSettingsHydrated();
  const tabLeaseRef = useRef<AcquiredDesktopTab | null>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const [aspectRatioLocked, setAspectRatioLocked] = useState(false);
  const [shouldShowNative, setShouldShowNative] = useState(false);
  const measuredRef = useRef<{
    cssRect: RectLike;
    nativeBounds: TauriPreviewBounds;
    zoom: number;
  } | null>(null);
  const lastSentBoundsRef = useRef<TauriPreviewBounds | null>(null);
  const acknowledgedVisibleRef = useRef<boolean | null>(null);
  const pendingVisibilityRef = useRef<{ visible: boolean } | null>(null);
  /** The last bounds update was refused, so an unchanged measurement must send it again. */
  const boundsFailedRef = useRef(false);
  const initialUrlRef = useRef(initialUrl);
  const initialProfileIdRef = useRef(profileId);

  const presentation = useBrowserSurfaceStore(
    useShallow((state) => {
      const current = state.byTabId[runtimeTabId];
      return {
        content: current?.content ?? null,
        cornerRadius: current?.cornerRadius ?? 0,
        fitSourceContent: current?.fitSourceContent ?? false,
        fittedSourceContent: current?.fittedSourceContent ?? null,
        rect: resolveBrowserSurfacePanelRect(state.byTabId, runtimeTabId),
        visible: current?.visible ?? false,
        zIndex: current?.zIndex ?? 30,
      };
    }),
  );

  const threadPreviewState = useThreadPreviewState(threadRef);
  const desktopOverlay = threadPreviewState.desktopByTabId[tabId] ?? null;
  const currentNavStatus = desktopOverlay?.navStatus ?? { _tag: "Idle" as const };

  usePreviewBridge({ threadRef, tabId, runtimeTabId, serverDriven });

  const active = presentation.visible && presentation.rect !== null;
  const documentHidden = useSyncExternalStore(
    active ? subscribeVisibility : skipSubscription,
    () => document.hidden,
  );
  const panelResizeDragging = useSyncExternalStore(
    active ? subscribePanelResizeDrag : skipSubscription,
    isPanelResizeDragging,
  );
  const lastRect = presentation.rect;
  const windowZoom = useSyncExternalStore(
    active || viewport._tag !== "fill" ? subscribeWindowSize : skipSubscription,
    readWindowZoomFactor,
  );
  const layoutZoomFactor = resolveBrowserLayoutZoomFactor(zoomFactor, windowZoom);
  const viewportWidth = viewport._tag === "fill" ? null : viewport.width;
  const viewportHeight = viewport._tag === "fill" ? null : viewport.height;
  const viewportAspectRatio =
    viewportWidth === null || viewportHeight === null ? null : viewportWidth / viewportHeight;
  const lockedAspectRatio =
    aspectRatioLocked && viewportAspectRatio !== null ? viewportAspectRatio : null;
  const handleAspectRatioChange = (aspectRatio: number | null) => {
    setAspectRatioLocked(aspectRatio !== null);
  };
  // Only hidden fixed-size viewports clamp their dimensions to the window.
  const subscribeSize =
    !active && viewport._tag !== "fill" ? subscribeWindowSize : skipSubscription;
  const windowSize = {
    width: useSyncExternalStore(subscribeSize, () => window.innerWidth),
    height: useSyncExternalStore(subscribeSize, () => window.innerHeight),
  };
  const { width: hiddenWidth, height: hiddenHeight } = resolveHiddenBrowserViewportSize({
    setting: viewport,
    zoomFactor: layoutZoomFactor,
    content: presentation.content,
    lastRect,
    windowSize,
  });
  const containerSize =
    active && lastRect ? lastRect : { width: hiddenWidth, height: hiddenHeight };
  const deviceToolbarVisible = active && viewport._tag !== "fill" && !presentation.fitSourceContent;
  const {
    activeDrag,
    commitViewportChange,
    effectiveViewport,
    handleResizeKeyDown,
    handleResizePointerDown,
    layout: viewportLayout,
  } = useBrowserViewportResize({
    target: { threadRef, tabId, runtimeTabId },
    viewport,
    zoomFactor: layoutZoomFactor,
    containerSize,
    deviceToolbarVisible,
    aspectRatio: lockedAspectRatio,
  });
  const fittedSourceViewport =
    presentation.fitSourceContent && lastRect
      ? resolveFittedBrowserViewport(viewport, presentation.fittedSourceContent, layoutZoomFactor)
      : null;
  const layout =
    fittedSourceViewport && lastRect
      ? resolveBrowserViewportLayout(lastRect, fittedSourceViewport, layoutZoomFactor)
      : viewportLayout;

  const renderingActive = active && !panelResizeDragging;
  const enabled =
    clientSettingsHydrated && renderingActive && !documentHidden && activeDrag === null;

  const requestVisibility = useCallback(
    (visible: boolean, canShow?: () => boolean) => {
      const request = { visible };
      const bounds = lastSentBoundsRef.current;
      pendingVisibilityRef.current = request;
      if (!visible) setShouldShowNative(false);
      withDesktopTabVisibility(runtimeTabId, visible, async () => {
        try {
          if (canShow && !canShow()) return;
          await setTauriPreviewVisible(runtimeTabId, visible);
          if (pendingVisibilityRef.current !== request) return;
          acknowledgedVisibleRef.current = visible;
          setShouldShowNative(visible);
        } catch {
          if (pendingVisibilityRef.current !== request) return;
          // Newer bounds still need to retry this visibility change. Keep their queue entry.
          acknowledgedVisibleRef.current = null;
          if (lastSentBoundsRef.current === bounds) lastSentBoundsRef.current = null;
          setShouldShowNative(false);
        } finally {
          if (pendingVisibilityRef.current === request) pendingVisibilityRef.current = null;
        }
      });
    },
    [runtimeTabId],
  );

  const hideNative = useCallback(() => {
    // Even an already hidden tab may have a new bounds/show batch waiting in the queue.
    if (
      lastSentBoundsRef.current === null &&
      (pendingVisibilityRef.current?.visible ?? acknowledgedVisibleRef.current) === false
    ) {
      return;
    }
    lastSentBoundsRef.current = null;
    requestVisibility(false);
  }, [requestVisibility]);

  // Measurements and overlay mutations share the latest clipped rect without waiting for React.
  const syncNative = useCallback(() => {
    if (!tabLeaseRef.current) return;
    const measured = measuredRef.current;
    const occluded = (rect: RectLike) =>
      hasOverlappingOverlay(
        rect,
        document,
        getNativeBrowserSurfaceSlot(runtimeTabId) ?? slotRef.current,
      );
    if (!measured || isPanelResizeDragging() || document.hidden || occluded(measured.cssRect)) {
      hideNative();
      return;
    }

    if (tauriPreviewBoundsEqual(lastSentBoundsRef.current, measured.nativeBounds)) return;
    // A new request needs its own identity even when reopening at the same cached rect.
    const bounds = { ...measured.nativeBounds };
    lastSentBoundsRef.current = bounds;
    boundsFailedRef.current = false;
    withLatestDesktopTabBounds(runtimeTabId, async () => {
      const isCurrent = () =>
        lastSentBoundsRef.current === bounds && !isPanelResizeDragging() && !document.hidden;
      if (!isCurrent()) return;
      try {
        await setTauriPreviewBounds(runtimeTabId, bounds);
        if (!isCurrent() || acknowledgedVisibleRef.current === true) return;
        requestVisibility(true, () => {
          if (!isCurrent()) return false;
          // A portal can finish positioning while the native child is being resized.
          const latest = measuredRef.current;
          if (latest && !occluded(latest.cssRect)) return true;
          hideNative();
          return false;
        });
      } catch {
        // Leave the next sync free to retry. Never show after a failed bounds update.
        if (lastSentBoundsRef.current !== bounds) return;
        boundsFailedRef.current = true;
        hideNative();
      }
    });
  }, [hideNative, requestVisibility, runtimeTabId]);

  const measureSlot = useCallback(() => {
    const slot = slotRef.current;
    const wrapper = wrapperRef.current;
    if (!enabled || !slot || !wrapper || isPanelResizeDragging() || document.hidden) return;
    const zoom = readWindowZoomFactor();
    const nativeBounds = computeNativePreviewBounds(
      slot.getBoundingClientRect(),
      wrapper.getBoundingClientRect(),
      { width: window.innerWidth, height: window.innerHeight },
      zoom,
    );
    const previous = measuredRef.current;
    if (previous?.zoom === zoom && tauriPreviewBoundsEqual(previous.nativeBounds, nativeBounds)) {
      if (
        lastSentBoundsRef.current === null &&
        (acknowledgedVisibleRef.current === null || boundsFailedRef.current)
      ) {
        syncNative();
      }
      return;
    }
    // Hit-test the actual clipped native footprint in DOM coordinates.
    measuredRef.current = nativeBounds && {
      zoom,
      nativeBounds,
      cssRect: {
        x: nativeBounds.x / zoom,
        y: nativeBounds.y / zoom,
        width: nativeBounds.width / zoom,
        height: nativeBounds.height / zoom,
      },
    };
    syncNative();
  }, [enabled, syncNative]);

  // Measure before priming a new tab and before showing a resumed one. Never reuse a
  // previous drag's geometry, even if the surface store reports an unchanged panel rect.
  useLayoutEffect(() => {
    if (enabled) {
      measureSlot();
    } else {
      measuredRef.current = null;
      syncNative();
    }
  }, [
    enabled,
    lastRect?.x,
    lastRect?.y,
    lastRect?.width,
    lastRect?.height,
    layout.viewportX,
    layout.viewportY,
    layout.viewportWidth,
    layout.viewportHeight,
    measureSlot,
    syncNative,
  ]);

  // Latch the initial URL and profile only until the native tab lease starts. Declared before the
  // lease effect so it runs first in the same commit.
  useLayoutEffect(() => {
    if (tabLeaseRef.current !== null) return;
    initialUrlRef.current = initialUrl;
    initialProfileIdRef.current = profileId;
  }, [initialUrl, profileId]);

  // Create and release the native Tauri child webview on tab lifetime.
  useLayoutEffect(() => {
    if (!clientSettingsHydrated) return;
    lastSentBoundsRef.current = null;
    acknowledgedVisibleRef.current = null;
    pendingVisibilityRef.current = null;
    boundsFailedRef.current = false;
    const init = {
      url: initialUrlRef.current,
      ...(initialProfileIdRef.current !== undefined
        ? { profileId: initialProfileIdRef.current }
        : {}),
      bounds: measuredRef.current?.nativeBounds ?? null,
      visible: false,
    };
    const lease = acquireDesktopTab(
      runtimeTabId,
      serverDriven ? { threadId: threadRef.threadId, tabId } : undefined,
      () => primeTauriPreviewTabInit(runtimeTabId, init),
    );
    tabLeaseRef.current = lease;
    syncNative();
    return () => {
      if (tabLeaseRef.current === lease) {
        hideNative();
        tabLeaseRef.current = null;
        pendingVisibilityRef.current = null;
      }
      lease.release();
    };
  }, [
    clientSettingsHydrated,
    hideNative,
    runtimeTabId,
    serverDriven,
    syncNative,
    tabId,
    threadRef.threadId,
  ]);

  const serverColorScheme = serverRendering?.colorScheme;
  const serverZoomFactor = serverRendering?.zoomFactor;
  useEffect(() => {
    const bridge = window.desktopBridge?.preview;
    if (!bridge || serverColorScheme === undefined) return;
    withDesktopTab(runtimeTabId, () => bridge.setColorScheme(runtimeTabId, serverColorScheme));
  }, [runtimeTabId, serverColorScheme]);
  useEffect(() => {
    const bridge = window.desktopBridge?.preview;
    if (!bridge || serverZoomFactor === undefined) return;
    withDesktopTab(runtimeTabId, () => bridge.setZoomFactor(runtimeTabId, serverZoomFactor));
  }, [runtimeTabId, serverZoomFactor]);

  useLayoutEffect(() => {
    if (!enabled) return;
    const observed: Element[] = [];
    if (slotRef.current) observed.push(slotRef.current);
    if (wrapperRef.current) observed.push(wrapperRef.current);
    observed.push(...document.querySelectorAll(LAYOUT_TARGETS));
    const stopResize = observed.length > 0 ? observeResize(observed, measureSlot) : () => {};

    const stopTransitions = observeBrowserSurfaceTransitions(
      document,
      (target) =>
        target.matches(LAYOUT_TARGETS) ||
        target.contains(slotRef.current) ||
        target.contains(wrapperRef.current),
      measureSlot,
    );

    window.addEventListener("resize", measureSlot);
    window.addEventListener("scroll", measureSlot, true);
    const stopOcclusion = observePreviewOverlayOcclusion(syncNative);
    window.visualViewport?.addEventListener("resize", measureSlot);
    window.visualViewport?.addEventListener("scroll", measureSlot);

    // Re-measure if display scale factor changes (moving window between Retina and external monitor).
    let dprQuery: MediaQueryList | null = null;
    const bindDprListener = () => {
      dprQuery?.removeEventListener("change", onDprChange);
      dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      dprQuery.addEventListener("change", onDprChange);
    };
    const onDprChange = () => {
      measureSlot();
      bindDprListener();
    };
    bindDprListener();

    return () => {
      stopOcclusion();
      stopResize();
      window.removeEventListener("resize", measureSlot);
      window.removeEventListener("scroll", measureSlot, true);
      window.visualViewport?.removeEventListener("resize", measureSlot);
      window.visualViewport?.removeEventListener("scroll", measureSlot);
      dprQuery?.removeEventListener("change", onDprChange);
      stopTransitions();
    };
  }, [enabled, measureSlot, syncNative]);

  const syncContentPresentation = () => {
    if (!enabled || isPanelResizeDragging()) return;
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    useBrowserSurfaceStore.getState().presentContent(runtimeTabId, {
      x: layout.viewportX,
      y: layout.viewportY,
      width: layout.viewportWidth,
      height: layout.viewportHeight,
      scale: layout.viewportScale,
      scrollLeft: wrapper.scrollLeft,
      scrollTop: wrapper.scrollTop,
    });
    measureSlot();
  };

  useEffect(() => {
    if (!enabled) return;
    const frameId = window.requestAnimationFrame(syncContentPresentation);
    return () => window.cancelAnimationFrame(frameId);
  }, [
    enabled,
    layout.viewportHeight,
    layout.viewportScale,
    layout.viewportWidth,
    layout.viewportX,
    layout.viewportY,
    runtimeTabId,
  ]);

  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    wrapper.scrollTo({ left: 0, top: 0 });
  }, [runtimeTabId, viewport._tag, viewportHeight, viewportWidth]);

  if (!clientSettingsHydrated) return null;

  const navigateThumb = (direction: "back" | "forward") => {
    if (direction === "back") void previewBridge?.goBack(runtimeTabId);
    else void previewBridge?.goForward(runtimeTabId);
  };

  const wrapperStyle = resolveHostedBrowserWebviewWrapperStyle({
    active: renderingActive,
    renderingActive,
    keepPaintableWhenInactive: false,
    cornerRadius: presentation.cornerRadius,
    zIndex: presentation.zIndex,
    rect: lastRect,
    hiddenSize: { width: hiddenWidth, height: hiddenHeight },
  });

  const placeholderLabel =
    currentNavStatus._tag !== "Idle"
      ? currentNavStatus.title || currentNavStatus.url
      : (initialUrl ?? "");

  return (
    <div
      ref={wrapperRef}
      className="fixed overflow-hidden bg-muted/35"
      style={{ ...wrapperStyle, overscrollBehavior: "contain" }}
      onScroll={syncContentPresentation}
      onMouseDown={preventThumbButtonFocus}
      onMouseUp={(event) => takeThumbButtonNavigation(event, navigateThumb)}
      data-preview-rendering={renderingActive ? "active" : "suspended"}
      data-preview-viewport={runtimeTabId}
      data-tauri-preview-host="true"
    >
      <div className="relative" style={{ width: layout.canvasWidth, height: layout.canvasHeight }}>
        {deviceToolbarVisible && effectiveViewport._tag !== "fill" ? (
          <BrowserDeviceToolbar
            setting={effectiveViewport}
            width={Math.max(1, Math.round(active && lastRect ? lastRect.width : hiddenWidth))}
            aspectRatio={lockedAspectRatio}
            onAspectRatioChange={handleAspectRatioChange}
            onChange={commitViewportChange}
          />
        ) : null}
        <div
          ref={slotRef}
          data-preview-tab={runtimeTabId}
          data-preview-server-tab={tabId}
          data-preview-viewport-mode={effectiveViewport._tag}
          data-preview-viewport-key={browserViewportSettingKey(effectiveViewport)}
          data-preview-native-visible={shouldShowNative ? "true" : "false"}
          aria-hidden={renderingActive ? undefined : true}
          className={cn(
            "absolute flex items-center justify-center overflow-hidden bg-background/95",
            active && !layout.fillsPanel && "ring-1 ring-border/70 shadow-sm",
          )}
          style={{
            left: layout.viewportX,
            top: layout.viewportY,
            width: layout.viewportWidth,
            height: layout.viewportHeight,
          }}
        >
          {active && !shouldShowNative && placeholderLabel ? (
            <div className="pointer-events-none max-w-xs truncate rounded-md border border-border/60 bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
              {placeholderLabel}
            </div>
          ) : null}
        </div>
        {active && effectiveViewport._tag !== "fill" && !fittedSourceViewport ? (
          <>
            <BrowserViewportResizeHandles
              layout={layout}
              activeDirection={activeDrag?.direction ?? null}
              onPointerDown={handleResizePointerDown}
              onKeyDown={handleResizeKeyDown}
            />
            {activeDrag ? (
              <div
                className="pointer-events-none absolute z-40 -translate-x-1/2 rounded-md border border-border/80 bg-background/95 px-2 py-1 text-2xs font-medium tabular-nums text-foreground shadow-md backdrop-blur-sm"
                style={{
                  left: layout.viewportX + layout.viewportWidth / 2,
                  top: layout.viewportY + 10,
                }}
                aria-hidden="true"
              >
                {activeDrag.width} × {activeDrag.height}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
