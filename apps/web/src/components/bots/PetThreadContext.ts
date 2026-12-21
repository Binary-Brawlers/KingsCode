import { createContext, type Dispatch } from "react";
import type { BotMood } from "./botAvatar.logic";
import type { KingsBotEvent } from "./kingsBotEvents";

export interface PetThread {
  key: string;
  title: string;
  status: string;
  mood: BotMood;
  detail?: string | null;
  live?: KingsBotEvent | null;
}

export interface PetThreadTarget {
  thread: PetThread;
  send: (key: string, text: string) => Promise<void>;
}

type PetThreadUpdate = PetThreadTarget | { send: PetThreadTarget["send"]; thread: null };

// The most recently mounted eligible chat owns the pet. Background status changes
// update a registration in place, so they cannot steal focus from a side pane.
export function updatePetThreads(
  targets: readonly PetThreadTarget[],
  update: PetThreadUpdate,
): readonly PetThreadTarget[] {
  const index = targets.findIndex((target) => target.send === update.send);
  if (update.thread === null) return targets.filter((target) => target.send !== update.send);
  return index < 0 ? [...targets, update] : targets.with(index, update);
}

export const PetThreadContext = createContext<Dispatch<PetThreadUpdate> | null>(null);
