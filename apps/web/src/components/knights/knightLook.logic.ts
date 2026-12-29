/** How a knight is dressed. A saved look wins; without one it follows from the agent, so it never changes by chance. */
import type {
  Bot,
  BotAvatar,
  KnightEmblem,
  KnightFinish,
  KnightHelmet,
  KnightItem,
  KnightLook,
  KnightNeck,
  KnightSides,
  KnightTop,
} from "@kingscode/protocol";

import { hashString } from "../bots/botAvatar.logic";

export type { KnightLook } from "@kingscode/protocol";

export const KNIGHT_FINISHES = [
  "Clay",
  "Polished",
  "DarkSteel",
  "Gold",
] as const satisfies readonly KnightFinish[];
export const KNIGHT_HELMETS = [
  "Classic",
  "Round",
  "Stern",
] as const satisfies readonly KnightHelmet[];
export const KNIGHT_TOPS = [
  "Plume",
  "Brush",
  "Feather",
  "None",
] as const satisfies readonly KnightTop[];
export const KNIGHT_SIDES = [
  "Studs",
  "Wings",
  "Horns",
  "None",
] as const satisfies readonly KnightSides[];
export const KNIGHT_NECKS = [
  "Scarf",
  "Cape",
  "Collar",
  "None",
] as const satisfies readonly KnightNeck[];
export const KNIGHT_EMBLEMS = [
  "Star",
  "Shield",
  "Bolt",
  "Heart",
  "Leaf",
  "Code",
  "None",
] as const satisfies readonly KnightEmblem[];
export const KNIGHT_ITEMS = [
  "None",
  "MagnifyingGlass",
  "Quill",
  "Hammer",
  "Lantern",
  "Paintbrush",
  "Scroll",
  "Sword",
  "Shield",
  "Flag",
] as const satisfies readonly KnightItem[];

export const KNIGHT_ARMOUR_COLORS = [
  "#b9b5d6",
  "#7fc8a9",
  "#8fb4e8",
  "#e58ba8",
  "#f0b27a",
  "#f4f1ea",
] as const;
export const KNIGHT_CLOTH_COLORS = [
  "#f2452f",
  "#f6a53a",
  "#f6c445",
  "#2f9e6e",
  "#2f5daa",
  "#7c6bf0",
  "#ffffff",
] as const;

const TOOLS: ReadonlyArray<readonly [RegExp, KnightItem]> = [
  [/review|pull request|audit|research|search|find/i, "MagnifyingGlass"],
  [/writ|docs?\b|notes?\b|summar|recap/i, "Quill"],
  [/build|fix|code|ship|deploy|refactor/i, "Hammer"],
  [/design|\bui\b|brand|illustrat/i, "Paintbrush"],
  [/watch|monitor|night|alert/i, "Lantern"],
];

/** A different, fixed choice from each list for the same agent. */
function pick<T>(list: ReadonlyArray<T>, seed: string, name: string): T {
  return list[hashString(`${name}:${seed}`) % list.length] as T;
}

/** The knight that stands for all of them, before anybody has one. */
export const WELCOME_LOOK: KnightLook = {
  finish: "Clay",
  helmet: "Classic",
  sides: "Studs",
  top: "Plume",
  neck: "Scarf",
  emblem: "Star",
  rightHand: "None",
  leftHand: "None",
  armorColor: "#b9b5d6",
  clothColor: "#f2452f",
  plumeColor: "#f2452f",
};

/** Dresses a knight for its job. The same agent always gets the same look. */
export function knightLookFor(id: string, purpose: string, color?: string): KnightLook {
  const cloth = color ?? pick(KNIGHT_CLOTH_COLORS, id, "cloth");
  return {
    finish: "Clay",
    helmet: pick(KNIGHT_HELMETS, id, "helmet"),
    sides: "Studs",
    top: pick(KNIGHT_TOPS.slice(0, 3), id, "top"),
    neck: "Scarf",
    emblem: "Star",
    rightHand: TOOLS.find(([job]) => job.test(purpose))?.[1] ?? "None",
    leftHand: "None",
    armorColor: pick(KNIGHT_ARMOUR_COLORS, id, "armour"),
    clothColor: cloth,
    plumeColor: cloth,
  };
}

export function knightLook(bot: Pick<Bot, "id" | "purpose" | "avatar">): KnightLook {
  return bot.avatar?.knight ?? knightLookFor(bot.id, bot.purpose, bot.avatar?.color);
}

/** The look of an agent that is still being made. Its avatar's seed stands in for the id it does not have yet. */
export function draftKnightLook(avatar: BotAvatar, purpose: string): KnightLook {
  return avatar.knight ?? knightLookFor(String(avatar.seed), purpose, avatar.color);
}

export function sameKnightLook(a: KnightLook, b: KnightLook): boolean {
  return (Object.keys(a) as Array<keyof KnightLook>).every((part) => a[part] === b[part]);
}

/** `#rrggbb` as the whole number Rive's colours use. */
export function riveColor(hex: string): number {
  const value = /^#[0-9a-f]{6}$/i.test(hex) ? Number.parseInt(hex.slice(1), 16) : 0xb9b5d6;
  return 0xff000000 | value | 0;
}
