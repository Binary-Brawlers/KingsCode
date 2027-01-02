/** What a knight in the castle is doing, in a few words. */
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import type { KnightRoom } from "../knights/knightLook.logic";
import type { CastleKnight } from "./castle.logic";

const WORK: Readonly<Record<KnightRoom, string>> = {
  Design: msg("Designing"),
  Build: msg("Building"),
  Read: msg("Reading"),
  Review: msg("Reviewing"),
  Write: msg("Writing"),
  Test: msg("Testing"),
  Other: msg("Working"),
};

export function castleStatus(
  knight: CastleKnight,
  leads: boolean,
  resolve: MessageResolver,
): string {
  const status = action(knight, leads, resolve);
  return knight.useWorktree ? status + " · " + resolve(msg("Separate copy")) : status;
}

function action(knight: CastleKnight, leads: boolean, resolve: MessageResolver): string {
  switch (knight.doing) {
    case "arriving":
      return resolve(msg("Just joined"));
    case "waiting":
      return resolve(msg("Waiting for the team"));
    case "working":
      return resolve(leads ? msg("Leading") : WORK[knight.room]);
    case "correcting":
      return resolve(msg("Correcting"));
    case "ready":
      return resolve(msg("Getting ready"));
    case "finished":
      return resolve(msg("Finished"));
    case "chat":
      if (knight.need?.kind === "chat" && knight.need.request)
        return resolve(msg("Needs your permission"));
      return resolve(msg("Has a question"));
    case "question":
      return resolve(msg("Has a question"));
    case "permission":
      return resolve(msg("Needs your permission"));
    case "failed":
      return resolve(msg("Could not finish"));
  }
}
