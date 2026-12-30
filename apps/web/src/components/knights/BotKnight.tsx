/** An agent's knight as a still picture, with a small mark for what needs noticing in a list. */
import type { Bot } from "@kingscode/protocol";

import { cn } from "../../lib/utils";
import type { BotMood } from "../bots/botAvatar.logic";
import { knightLook } from "./knightLook.logic";
import { KnightPicture } from "./KnightPicture";

const MARKS: Partial<Record<BotMood, string>> = {
  "needs-you": "bg-warning",
  failing: "bg-destructive",
  working: "bg-primary motion-safe:visible-animate-pulse",
  backup: "bg-primary motion-safe:visible-animate-pulse",
};

export function BotKnight({
  bot,
  mood,
  className,
}: {
  readonly bot: Pick<Bot, "id" | "purpose" | "avatar">;
  /** Adds the mark. Leave it out where the state is written beside the picture. */
  readonly mood?: BotMood;
  /** Sets the size. Pictures under 48 pixels show the head and shoulders. */
  readonly className: string;
}) {
  const small = /\bsize-([1-9]|1[01])\b/.test(className);
  const mark = mood === undefined ? undefined : MARKS[mood];
  return (
    <span
      data-knight={bot.id}
      className={cn(
        "relative inline-flex shrink-0",
        className,
        mood === "paused" && "opacity-55 grayscale",
      )}
    >
      <KnightPicture
        look={knightLook(bot)}
        framing={small ? "Bust" : "Body"}
        className="size-full"
      />
      {mark === undefined ? null : (
        <span
          aria-hidden="true"
          className={cn(
            "absolute top-[8%] right-[8%] size-2 rounded-full ring-2 ring-background",
            mark,
          )}
        />
      )}
    </span>
  );
}
