import { useSyncExternalStore } from "react";
import type { BotState } from "@/components/KingsBot";

// What KingsBot performs at the building site. The site knows which step the
// visitor is on; the one live bot is drawn elsewhere (see BotShowcase).
let act: BotState = "Reading";
const listeners = new Set<() => void>();

export function setSiteAct(next: BotState) {
  if (next === act) return;
  act = next;
  for (const listener of listeners) listener();
}

export function useSiteAct() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => act,
    () => act,
  );
}
