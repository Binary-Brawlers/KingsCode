/** What the parts of a knight's look are called. */
import type { KnightLook } from "@kingscode/protocol";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

const LABELS: Readonly<Record<string, string>> = {
  Clay: msg("Matte"),
  Polished: msg("Polished"),
  DarkSteel: msg("Dark steel"),
  Gold: msg("Gold"),
  Classic: msg("Classic"),
  Round: msg("Round"),
  Stern: msg("Stern"),
  Plume: msg("Plume"),
  Brush: msg("Brush"),
  Feather: msg("Feather"),
  Studs: msg("Studs"),
  Wings: msg("Wings"),
  Horns: msg("Horns"),
  Scarf: msg("Scarf"),
  Cape: msg("Cape"),
  Collar: msg("Collar"),
  Star: msg("Star"),
  Shield: msg("Shield"),
  Bolt: msg("Bolt"),
  Heart: msg("Heart"),
  Leaf: msg("Leaf"),
  Code: msg("Code"),
  Sword: msg("Sword"),
  Quill: msg("Quill"),
  Scroll: msg("Scroll"),
  MagnifyingGlass: msg("Magnifying glass"),
  Lantern: msg("Lantern"),
  Hammer: msg("Hammer"),
  Paintbrush: msg("Paintbrush"),
  Flag: msg("Flag"),
  None: msg("Nothing"),
};

const ARMOUR_COLORS: Readonly<Record<string, string>> = {
  "#b9b5d6": msg("Silver armour"),
  "#7fc8a9": msg("Green armour"),
  "#8fb4e8": msg("Blue armour"),
  "#e58ba8": msg("Rose armour"),
  "#f0b27a": msg("Amber armour"),
  "#f4f1ea": msg("White armour"),
};

export function knightPartLabel(part: string, resolve: MessageResolver): string {
  return resolve(LABELS[part] ?? part);
}

/** The look in a few words: the armour, the crest and what is in hand. */
export function knightLookLine(look: KnightLook, resolve: MessageResolver): string {
  const armour =
    look.finish === "Gold"
      ? msg("Gold armour")
      : look.finish === "DarkSteel"
        ? msg("Dark steel armour")
        : (ARMOUR_COLORS[look.armorColor.toLowerCase()] ?? msg("Armour in your own color"));
  return [
    resolve(armour),
    ...[look.top, look.rightHand, look.leftHand]
      .filter((part) => part !== "None")
      .map((part) => knightPartLabel(part, resolve).toLowerCase()),
  ].join(", ");
}
