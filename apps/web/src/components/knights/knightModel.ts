/** The knights' Rive file, and how the one knight in it is dressed and driven. */
import type { ViewModelInstance } from "@rive-app/webgl2";

import knightsUrl from "../../assets/kingscode-knights.riv?url";
import {
  KNIGHT_PARTS,
  KNIGHT_ROOMS,
  type KnightLook,
  type KnightRoom,
  partColor,
  riveColor,
} from "./knightLook.logic";
import type { KnightState } from "./knightState.logic";

let file: Promise<ArrayBuffer> | undefined;

/** Shared by the castle, a single knight and the still pictures. */
export function loadKnightsFile(): Promise<ArrayBuffer> {
  file ??= fetch(knightsUrl)
    .then(async (response) => {
      if (!response.ok) throw new Error("Could not load the knights");
      return response.arrayBuffer();
    })
    .catch((error: unknown) => {
      file = undefined;
      throw error;
    });
  return file;
}

/** Changes with every new file, so pictures made from an older one are not used again. */
export const KNIGHTS_FILE = knightsUrl;

export function applyLook(knight: ViewModelInstance, look: KnightLook) {
  setChoice(knight, "helmet", look.helmet);
  for (const part of Object.keys(KNIGHT_PARTS)) {
    setColor(knight, `${part}Color`, riveColor(partColor(look, part)));
  }
}

/** What it is doing, and the tools of its own job for while it works. */
export function applyState(knight: ViewModelInstance, state: KnightState, room: KnightRoom) {
  setNumber(knight, "trade", KNIGHT_ROOMS.indexOf(room));
  setChoice(knight, "activity", state.activity);
}

export function setNumber(model: ViewModelInstance, name: string, value: number) {
  const input = model.number(name);
  if (input && input.value !== value) input.value = value;
}

export function setFlag(model: ViewModelInstance, name: string, value: boolean) {
  const input = model.boolean(name);
  if (input && input.value !== value) input.value = value;
}

/** A name the file does not know leaves the knight as it is. */
export function setChoice(model: ViewModelInstance, name: string, value: string) {
  const input = model.enum(name);
  if (input && input.value !== value && input.values.includes(value)) input.value = value;
}

export function setColor(model: ViewModelInstance, name: string, value: number) {
  const input = model.color(name);
  if (input && input.value !== value) input.value = value;
}
