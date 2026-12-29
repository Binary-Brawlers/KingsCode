// The knights' window. Only what it shows crosses over: the app keeps the connection and replies.
import type { Bot } from "@kingscode/protocol";
import type { KnightScene } from "../knights/knightScenes.logic";
import type { KnightsTableState } from "../knights/KnightsHall";
import type { BotMood } from "./botAvatar.logic";
import type { KingsBotActivity } from "./kingsBot.logic";

export const COMPANION_CHANNEL = "kingscode-bot-companion";
/** The desktop app sends this to the main window when the knights' window is gone. */
export const COMPANION_CLOSED_EVENT = "bot-companion-closed";

export interface CompanionBot {
  readonly avatar: Bot["avatar"];
  readonly id: string;
  readonly name: string;
  readonly mood: BotMood;
  readonly activity: KingsBotActivity | undefined;
  readonly status: string;
}

/** From the app to the window. Scenes travel apart from the table, as each is acted out once. */
export type CompanionUpdate =
  /** Asks a window that is already open to say it is ready. */
  | { readonly type: "hello" }
  | { readonly type: "table"; readonly table: KnightsTableState }
  | { readonly type: "scenes"; readonly scenes: ReadonlyArray<KnightScene> };

/** From the window to the app. */
export type CompanionRequest =
  | { readonly type: "ready" }
  | { readonly type: "open"; readonly botId: string };
