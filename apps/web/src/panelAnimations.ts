import { createContext, useContext, useEffect, useState } from "react";
import { type PanelAnimationDurationMs } from "@kingscode/contracts/settings";

import { usePreferStillGraphics } from "./lib/performancePolicy";
import { useMediaQuery } from "./hooks/useMediaQuery";
import { useClientSettings } from "./hooks/useSettings";

const PanelAnimationSuppressionContext = createContext(false);

export const PanelAnimationSuppressionProvider = PanelAnimationSuppressionContext.Provider;

export function usePanelNavigationSuppression(navigationKey: string): boolean {
  const { active } = usePanelAnimationSettings();
  const [paintedNavigationKey, setPaintedNavigationKey] = useState<string | null>(null);
  const suppressed = active && paintedNavigationKey !== navigationKey;

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- Wait two browser frames so the new route paints before panel animations are re-enabled; cancel the frames on change or unmount.
  useEffect(() => {
    if (!suppressed) return;
    let releaseFrame = 0;
    const paintFrame = window.requestAnimationFrame(() => {
      releaseFrame = window.requestAnimationFrame(() => setPaintedNavigationKey(navigationKey));
    });
    return () => {
      window.cancelAnimationFrame(paintFrame);
      window.cancelAnimationFrame(releaseFrame);
    };
  }, [navigationKey, suppressed]);

  return suppressed;
}

export function usePanelAnimationSettings(): {
  active: boolean;
  durationMs: PanelAnimationDurationMs;
} {
  const durationMs = useClientSettings((settings) => settings.panelAnimationDurationMs);
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const suppressed = useContext(PanelAnimationSuppressionContext);
  const still = usePreferStillGraphics();
  return { active: durationMs > 0 && !still && !prefersReducedMotion && !suppressed, durationMs };
}

export function usePanelPresence<T>(
  open: boolean,
  value: T | null,
  animated: boolean,
  scopeKey: string | null,
  durationMs: PanelAnimationDurationMs,
): { present: boolean; value: T | null } {
  const enabled = animated && durationMs > 0;
  const [retained, setRetained] = useState<{ scopeKey: string | null; value: T | null } | null>(
    () => (enabled && open ? { scopeKey, value } : null),
  );
  const exiting = enabled && !open && retained?.scopeKey === scopeKey;

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- Keep the closing panel mounted for its CSS exit transition, then unmount it; cancel on reopen, navigation or disabled motion.
  useEffect(() => {
    if (!exiting) return;
    const timeout = window.setTimeout(() => setRetained(null), durationMs);
    return () => window.clearTimeout(timeout);
  }, [exiting, durationMs]);

  // Discard a previous animated panel once. While motion is off, even changing
  // surfaces and scopes never populates retained state.
  if (!enabled) {
    if (retained !== null) setRetained(null);
    return { present: open, value: open ? value : null };
  }
  if (open) {
    if (retained?.scopeKey !== scopeKey || retained.value !== value) {
      setRetained({ scopeKey, value });
    }
    return { present: true, value };
  }
  if (retained !== null && !exiting) setRetained(null);
  return { present: exiting, value: exiting ? retained.value : null };
}
