import {
  measureRestingComposerControls,
  observeTypographyChanges,
} from "./restingComposerControlsMeasurement";
import { observeResize } from "~/lib/observeResize";
import { resolveRestingComposerControlsLayout } from "../composerFooterLayout";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

export function useRestingComposerControlsLayout(
  host: HTMLDivElement | null,
  useControlsAsHost = false,
) {
  const [controls, setControls] = useState<HTMLDivElement | null>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const attachControls = useCallback((element: HTMLDivElement | null) => {
    controlsRef.current = element;
    setControls(element);
  }, []);
  const [layout, setLayout] = useState<{
    hiddenCount: number;
    iconOnlyCount?: number;
    visible: boolean;
  }>({ hiddenCount: 0, visible: true });

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- observes control resize, DOM mutations and font loading to measure which controls fit
  useLayoutEffect(() => {
    const currentHost = useControlsAsHost ? controls : host;
    if (!currentHost || !controls) return;
    let measurement: ReturnType<typeof measureRestingComposerControls> = null;
    let padding = 0;
    const measure = () => {
      const width = currentHost.clientWidth;
      if (!measurement) {
        measurement = measureRestingComposerControls(controls);
        if (!measurement) return;
        const style = getComputedStyle(currentHost);
        padding =
          (Number.parseFloat(style.paddingInlineStart) || 0) +
          (Number.parseFloat(style.paddingInlineEnd) || 0);
      }
      // Snapshot before scheduling React work. Invalidation can replace the cache.
      const widths = measurement;
      // A hidden host can report zero for every child. Re-probe when it appears.
      if (width === 0) measurement = null;
      const hostWidth = width - padding;
      setLayout((current) => {
        const next = resolveRestingComposerControlsLayout({
          ...widths,
          hostWidth,
          previous: current,
        });
        return next.hiddenCount === current.hiddenCount &&
          next.iconOnlyCount === current.iconOnlyCount &&
          next.visible === current.visible
          ? current
          : next;
      });
    };

    const invalidate = () => {
      measurement = null;
      measure();
    };
    // Flexing the picker changes its rendered width on every drag frame. Its
    // natural width and the icon-only steps stay valid until the controls change.
    const mutations = new MutationObserver(invalidate);
    mutations.observe(controls, {
      childList: true,
      subtree: true,
      characterData: true,
      attributeFilter: ["class", "data-density"],
    });
    if (currentHost !== controls) {
      mutations.observe(currentHost, { attributeFilter: ["class", "data-density"] });
    }
    const stopTypography = observeTypographyChanges(invalidate);
    const stopObserving = observeResize(currentHost, measure);
    measure();
    return () => {
      stopObserving();
      mutations.disconnect();
      stopTypography();
    };
  }, [host, controls, useControlsAsHost]);

  return {
    controlsRef,
    attachControls,
    hiddenBlockCount: layout.hiddenCount,
    iconOnlyBlockCount: layout.iconOnlyCount ?? 0,
    controlsVisible: layout.visible,
  };
}
