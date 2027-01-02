// The knights' window. Only what it shows crosses over: the app keeps the connection, and checks
// everything the window asks for before it is sent.
import type { Bot } from "@kingscode/protocol";
import type { Castle, Handover } from "../castle/castle.logic";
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

/** From the app to the window. Handovers travel apart from the castle, as each is acted out once. */
export type CompanionUpdate =
  /** Asks a window that is already open to say it is ready. */
  | { readonly type: "hello" }
  | { readonly type: "castle"; readonly castle: Castle; readonly calm: boolean }
  | { readonly type: "handovers"; readonly handovers: ReadonlyArray<Handover> }
  /** What became of an answer or a second try. Without an error it worked. */
  | { readonly type: "settled"; readonly request: string; readonly error: string | null };

/** From the window to the app. */
export type CompanionRequest =
  | { readonly type: "ready" }
  | { readonly type: "open"; readonly botId: string }
  | { readonly type: "chat"; readonly botId: string; readonly threadId: string | null }
  | {
      readonly type: "answer";
      readonly request: string;
      readonly itemId: string;
      readonly answer: string;
    }
  | {
      readonly type: "retry";
      readonly request: string;
      readonly assignmentId: string;
      readonly stepId: string;
    };
