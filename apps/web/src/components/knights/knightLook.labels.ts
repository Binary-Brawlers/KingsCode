/** What the parts of a knight's look are called. */
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import type { KnightHelmet, KnightLook, KnightRoom } from "./knightLook.logic";

const HELMETS: Readonly<Record<KnightHelmet, string>> = {
  Classic: msg("Classic"),
  Valkyrie: msg("Valkyrie"),
  Eclipse: msg("Eclipse"),
  Ronin: msg("Ronin"),
  Glacier: msg("Glacier"),
  Drake: msg("Drake"),
  Orbit: msg("Orbit"),
  Regent: msg("Regent"),
  Comet: msg("Comet"),
};

const ROOMS: Readonly<Record<KnightRoom, string>> = {
  Design: msg("Design"),
  Build: msg("Building"),
  Read: msg("Reading"),
  Review: msg("Reviewing"),
  Write: msg("Writing"),
  Test: msg("Testing"),
  Other: msg("Any work"),
};

const PARTS: Readonly<Record<string, string>> = {
  chest: msg("Chest"),
  back: msg("Back"),
  shoulders: msg("Shoulders"),
  gloves: msg("Gloves"),
  boots: msg("Boots"),
  suit: msg("Suit"),
  cape: msg("Cape"),
  classicShell: msg("Helmet color"),
  classicPlume: msg("Plume"),
  valkyrieShell: msg("Helmet color"),
  valkyrieGold: msg("Gold parts"),
  eclipseShell: msg("Helmet color"),
  eclipseRing: msg("Ring"),
  roninShell: msg("Helmet color"),
  roninGold: msg("Gold parts"),
  roninGuards: msg("Cheek guards"),
  glacierShell: msg("Helmet color"),
  glacierIce: msg("Crystals"),
  drakeShell: msg("Helmet color"),
  drakeHorns: msg("Horns"),
  drakeGuards: msg("Cheek guards"),
  orbitShell: msg("Helmet color"),
  orbitAccent: msg("Blue parts"),
  regentShell: msg("Helmet color"),
  regentCrown: msg("Crown"),
  regentDiamond: msg("Diamond"),
  regentGuards: msg("Cheek guards"),
  cometShell: msg("Helmet color"),
  cometBlades: msg("Blades"),
};

export function knightHelmetLabel(helmet: KnightHelmet, resolve: MessageResolver): string {
  return resolve(HELMETS[helmet]);
}

export function knightRoomLabel(room: KnightRoom, resolve: MessageResolver): string {
  return resolve(ROOMS[room]);
}

export function knightPartLabel(part: string, resolve: MessageResolver): string {
  return resolve(PARTS[part] ?? part);
}

/** The look in a few words, for a row that is closed. */
export function knightLookLine(look: KnightLook, resolve: MessageResolver): string {
  const helmet = knightHelmetLabel(look.helmet, resolve);
  const colors =
    Object.keys(look.colors).length === 0 ? msg("usual colors") : msg("your own colors");
  return `${helmet}, ${resolve(colors)}`;
}
