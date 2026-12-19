import { createContext, type Dispatch, type SetStateAction } from "react";
import type { BotMood } from "./botAvatar.logic";

export interface PetThread {
  key: string;
  title: string;
  status: string;
  mood: BotMood;
}

export interface PetThreadTarget {
  thread: PetThread;
  send: (key: string, text: string) => Promise<void>;
}

export const PetThreadContext = createContext<Dispatch<
  SetStateAction<PetThreadTarget | null>
> | null>(null);
