/** Turns what agents send each other into what two knights act out at the table. */
import type { BotMessage } from "@kingscode/protocol";

import type { KnightState } from "./knightState.logic";

export type KnightInteraction =
  | "Message"
  | "Handoff"
  | "Reply"
  | "StatusFree"
  | "StatusBusy"
  | "StatusStuck"
  | "PartnerAsleep";

export interface KnightScene {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly interaction: KnightInteraction;
}

/** Older news than this is history: it is not acted out when the hall opens or reconnects. */
const FRESH_MS = 20_000;

function interactionFor(
  message: BotMessage,
  receiver: KnightState["activity"] | undefined,
): KnightInteraction {
  if (receiver === "Sleep" && message.kind !== "reply") return "PartnerAsleep";
  switch (message.kind) {
    case "handoff":
      return "Handoff";
    case "reply":
      return "Reply";
    case "status_check":
      if (receiver === "Error" || receiver === "NeedsYou" || receiver === "AskPermission")
        return "StatusStuck";
      return receiver === undefined ||
        receiver === "Idle" ||
        receiver === "Success" ||
        receiver === "AllClear"
        ? "StatusFree"
        : "StatusBusy";
    default:
      return "Message";
  }
}

/** The new messages, oldest first. `seen` is updated, so each is acted out at most once. */
export function newScenes({
  messages,
  seen,
  activityOf,
  nowMs,
}: {
  readonly messages: ReadonlyArray<BotMessage>;
  readonly seen: Set<string>;
  readonly activityOf: (botId: string) => KnightState["activity"] | undefined;
  readonly nowMs: number;
}): ReadonlyArray<KnightScene> {
  const scenes: KnightScene[] = [];
  for (const message of messages.toReversed()) {
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    if (message.fromBotId === message.toBotId) continue;
    if (!(nowMs - Date.parse(message.createdAt) < FRESH_MS)) continue;
    scenes.push({
      id: message.id,
      from: message.fromBotId,
      to: message.toBotId,
      interaction: interactionFor(message, activityOf(message.toBotId)),
    });
  }
  return scenes;
}
