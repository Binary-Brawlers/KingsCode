import * as Schema from "effect/Schema";
import {
  type PointerEvent as ReactPointerEvent,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import type { StoreApi } from "zustand";

import { getLocalStorageItem, setLocalStorageItem } from "./useLocalStorage";
import { useResizeDrag } from "./useResizeDrag";
import { useStableCallback } from "./useStableCallback";

const WidthSchema = Schema.Finite;
const subscribeStaticWidth = () => () => {};

/** The host must size itself from this custom property. */
export const RESIZABLE_WIDTH_PROPERTY = "--resizable-width";

export interface UseResizableWidthOptions {
  readonly storageKey: string;
  readonly defaultWidth: number;
  readonly minWidth: number;
  readonly maxWidth: number | Pick<StoreApi<number>, "getState" | "subscribe">;
  readonly edge: "left" | "right";
}

export interface ResizableWidthHandlers {
  readonly ref: (node: HTMLElement | null) => (() => void) | undefined;
  readonly onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onLostPointerCapture: (event: ReactPointerEvent<HTMLElement>) => void;
}

/** Uses the current default until a width is chosen; persists on drag end, not every frame. */
export function useResizableWidth(options: UseResizableWidthOptions): {
  readonly width: number;
  readonly setWidth: (width: number) => void;
  /** Apply the live bounds when attaching a host before React has subscribed. */
  readonly restoreWidth: (host: HTMLElement) => void;
  readonly handlers: ResizableWidthHandlers;
} {
  const { storageKey, defaultWidth, minWidth, maxWidth, edge } = options;

  const readMaxWidth = () => (typeof maxWidth === "number" ? maxWidth : maxWidth.getState());
  const clamp = (value: number): number =>
    Math.max(minWidth, Math.min(readMaxWidth(), Number.isFinite(value) ? value : defaultWidth));

  const readWidth = (): number | null => {
    if (typeof window === "undefined") return null;
    try {
      return getLocalStorageItem(storageKey, WidthSchema);
    } catch (error) {
      console.error("Could not read persisted panel width.", error);
      return null;
    }
  };
  const [widthState, setWidthState] = useState(() => ({ storageKey, width: readWidth() }));
  if (widthState.storageKey !== storageKey) {
    setWidthState({ storageKey, width: readWidth() });
  }

  // Keep the preference even when the row is temporarily too narrow for it.
  const readWidthSnapshot = () => clamp(widthState.width ?? defaultWidth);
  const clampedWidth = useSyncExternalStore(
    typeof maxWidth === "number" ? subscribeStaticWidth : maxWidth.subscribe,
    readWidthSnapshot,
    readWidthSnapshot,
  );
  const restoreWidth = useStableCallback((host: HTMLElement | null) => {
    host?.style.setProperty(RESIZABLE_WIDTH_PROPERTY, `${readWidthSnapshot()}px`);
  });

  const commitWidth = useStableCallback((nextStorageKey: string, nextWidth: number) => {
    // Resizing remains usable for this session when browser storage is unavailable.
    if (storageKey === nextStorageKey) setWidthState({ storageKey, width: nextWidth });
    try {
      setLocalStorageItem(nextStorageKey, nextWidth, WidthSchema);
    } catch (error) {
      console.error("Could not persist panel width.", error);
    }
    return storageKey === nextStorageKey;
  });

  const drag = useResizeDrag<HTMLElement>((event) => {
    const host = event.currentTarget.parentElement;
    // Disable drag transitions through transition-property; the host renders transition-duration.
    host?.style.setProperty("transition-property", "none");
    // The drag commits to the key and width it started from, even if the panel
    // switches keys before the pointer is released.
    const startStorageKey = storageKey;
    const startWidth = readWidthSnapshot();
    return {
      width: startWidth,
      edge,
      bounds: { min: minWidth, max: readMaxWidth() },
      resize(nextWidth) {
        host?.style.setProperty(RESIZABLE_WIDTH_PROPERTY, `${nextWidth}px`);
        return nextWidth;
      },
      finish(finalWidth, moved) {
        if (!moved) {
          restoreWidth(host);
          return;
        }
        const stillActive = commitWidth(startStorageKey, finalWidth);
        if (!stillActive) restoreWidth(host);
      },
      cleanup(committed) {
        host?.style.removeProperty("transition-property");
        if (!committed) restoreWidth(host);
      },
    };
  });

  // The pointer can be beyond the preference, so even a cap change that
  // skips React must refresh an active drag. Reapply after React writes width too.
  const { refresh } = drag;
  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- keeps the captured pointer clamped to the current DOM bounds
  useLayoutEffect(() => {
    const applyBounds = (max: number) => refresh({ min: minWidth, max });
    if (typeof maxWidth === "number") {
      applyBounds(maxWidth);
      return;
    }
    applyBounds(maxWidth.getState());
    return maxWidth.subscribe(applyBounds);
  }, [refresh, minWidth, maxWidth, clampedWidth]);

  return {
    width: clampedWidth,
    setWidth: (value) => {
      commitWidth(storageKey, clamp(value));
    },
    restoreWidth,
    handlers: {
      ref: drag.ref,
      onPointerDown: drag.onPointerDown,
      onPointerMove: drag.onPointerMove,
      onPointerUp: drag.onPointerUp,
      onPointerCancel: drag.onPointerCancel,
      onLostPointerCapture: drag.onLostPointerCapture,
    },
  };
}
