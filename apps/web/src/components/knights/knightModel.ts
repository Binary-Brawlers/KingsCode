/** The knights' Rive file, and how one knight in it is dressed and driven. */
import type { ViewModelInstance } from "@rive-app/webgl2";

import knightsUrl from "../../assets/kingscode-knights.riv?url";
import { type KnightLook, riveColor } from "./knightLook.logic";
import type { KnightState } from "./knightState.logic";

let file: Promise<ArrayBuffer> | undefined;

/** Shared by the hall, a single knight and the still pictures. */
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
  setChoice(knight, "finish", look.finish);
  setChoice(knight, "helmet", look.helmet);
  setChoice(knight, "sides", look.sides);
  setChoice(knight, "top", look.top);
  setChoice(knight, "neck", look.neck);
  setChoice(knight, "emblem", look.emblem);
  setChoice(knight, "rightHand", look.rightHand);
  setChoice(knight, "leftHand", look.leftHand);
  setColor(knight, "armorColor", look.armorColor);
  setColor(knight, "clothColor", look.clothColor);
  setColor(knight, "plumeColor", look.plumeColor);
}

export function applyState(knight: ViewModelInstance, state: KnightState) {
  if (state.temperament !== undefined) setNumber(knight, "temperament", state.temperament);
  if (state.identity) setNumber(knight, "who", state.identity);
  setNumber(knight, "needsYou", state.needsYou);
  setFlag(knight, "onBackup", state.onBackup);
  setNumber(knight, "contextUsage", state.contextUsage);
  setChoice(knight, "activity", state.activity);
}

export function setNumber(model: ViewModelInstance, name: string, value: number) {
  const input = model.number(name)!;
  if (input.value !== value) input.value = value;
}

export function setFlag(model: ViewModelInstance, name: string, value: boolean) {
  const input = model.boolean(name)!;
  if (input.value !== value) input.value = value;
}

/** A name the file does not know leaves the knight as it is. */
export function setChoice(model: ViewModelInstance, name: string, value: string) {
  const input = model.enum(name)!;
  if (input.value !== value && input.values.includes(value)) input.value = value;
}

function setColor(model: ViewModelInstance, name: string, hex: string) {
  const input = model.color(name)!;
  const value = riveColor(hex);
  if (input.value !== value) input.value = value;
}
