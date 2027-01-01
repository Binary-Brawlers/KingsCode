import { createContext, useContext } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import {
  type ChatCanvasStore,
  type createCanvasModelSelector,
  type DetailsCardMeasurement,
  createChatCanvasStore,
  resolveTimelineEndInset,
} from "./canvasStore";

export type { DetailsCardMeasurement };

export const ChatCanvasContext = createContext<{
  store: ChatCanvasStore;
  selectModel: ReturnType<typeof createCanvasModelSelector>;
  previewKey: string | null;
  registerTimeline: (element: HTMLElement | null) => void;
  measureDetailsCard: (measurement: DetailsCardMeasurement) => void;
} | null>(null);

// Timelines can also mount outside a canvas.
const fallbackStore = createChatCanvasStore();

export function useChatCanvas() {
  const canvas = useContext(ChatCanvasContext);
  const model = useStore(canvas?.store ?? fallbackStore, (state) => canvas?.selectModel(state));
  if (!canvas || !model) return null;
  return {
    ...model,
    previewKey: canvas.previewKey,
    measureDetailsCard: canvas.measureDetailsCard,
  };
}

// The card is right-aligned. A change to its absolute x coordinate or the
// chat lane alone must not render the card or its popover again.
export function useThreadDetailsLayout() {
  const canvas = useContext(ChatCanvasContext);
  return useStore(
    canvas?.store ?? fallbackStore,
    useShallow((state) => {
      const model = canvas?.selectModel(state);
      const placement = model?.detailsCardPlacement;
      return {
        preferredWidth: model?.preferredDetailsCard?.width,
        topInset: model?.detailsCardTopInset ?? 0,
        right: placement?.right,
        top: placement?.y,
        width: placement?.width,
        height: placement?.height ?? Math.max(0, (model?.container.height ?? 0) - 52),
        measureDetailsCard: canvas?.measureDetailsCard,
      };
    }),
  );
}

export function useChatCanvasRegisterTimeline() {
  return useContext(ChatCanvasContext)?.registerTimeline;
}

export function useChatCanvasTimelineEndInset(composerInset: number) {
  const canvas = useContext(ChatCanvasContext);
  const preview = canvas?.previewKey === null ? null : canvas;
  return useStore(preview?.store ?? fallbackStore, (state) =>
    preview ? resolveTimelineEndInset(composerInset, preview.selectModel(state)) : composerInset,
  );
}
