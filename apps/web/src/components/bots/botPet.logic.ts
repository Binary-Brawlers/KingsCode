// The desktop pet's protocol with the main window, kept free of React and Tauri for tests.
import type { CompanionBot } from "./companion";

export const PET_CHANNEL = "kingscode-bot-pet";
export const PET_WINDOW_LABEL = "bot-pet";

/** What the pet asks the main window to do. The pet itself calls no app commands. */
export type PetRequest =
  | { readonly type: "ready" }
  | { readonly type: "open" }
  | { readonly type: "hide" };

export function isPetRequest(data: unknown): data is PetRequest {
  if (typeof data !== "object" || data === null || !("type" in data)) return false;
  return data.type === "ready" || data.type === "open" || data.type === "hide";
}

/**
 * Whether the pet raises a speech bubble with the bot's status. Only moments worth looking up for
 * do, so the corner of the screen stays calm while the bot simply works.
 */
export function petSpeaks(bot: Pick<CompanionBot, "mood" | "activity">): boolean {
  if (bot.activity === "Speaking") return true;
  return bot.mood === "needs-you" || bot.mood === "celebrating" || bot.mood === "failing";
}
