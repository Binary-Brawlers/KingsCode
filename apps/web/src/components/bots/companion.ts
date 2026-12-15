// Only presentation data crosses into the display window. Replies stay in the main app.
import type { Bot } from "@kingscode/protocol";
import type { BotMood } from "./botAvatar.logic";
import type { KingsBotActivity } from "./kingsBot.logic";

export const COMPANION_CHANNEL = "kingscode-bot-companion";

export interface CompanionBot {
  readonly avatar: Bot["avatar"];
  readonly id: string;
  readonly name: string;
  readonly mood: BotMood;
  readonly activity: KingsBotActivity | undefined;
  readonly status: string;
}
