/** A knight in the room of its job, as a still picture. */
import type { Bot } from "@kingscode/protocol";

import { cn } from "../../lib/utils";
import { knightLook, type KnightLook, type KnightRoom, knightRoom } from "./knightLook.logic";
import { KnightPicture } from "./KnightPicture";

const FILES = import.meta.glob<string>("../../assets/knights/rooms/*.webp", {
  eager: true,
  import: "default",
  query: "?url",
});

export function BotRoomPicture({
  bot,
  className,
}: {
  readonly bot: Pick<Bot, "avatar" | "name" | "purpose" | "paused">;
  readonly className?: string;
}) {
  return (
    <RoomPicture
      look={knightLook(bot)}
      room={knightRoom(bot)}
      resting={bot.paused}
      className={className}
    />
  );
}

export function RoomPicture({
  look,
  room,
  resting = false,
  className,
}: {
  /** Without one the room is empty. */
  readonly look?: KnightLook;
  readonly room: KnightRoom;
  /** The lamp is out. */
  readonly resting?: boolean;
  readonly className?: string | undefined;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative block aspect-[704/497] overflow-hidden",
        resting && "brightness-[.55] saturate-[.6]",
        className,
      )}
    >
      <img
        src={FILES[`../../assets/knights/rooms/${room.toLowerCase()}.webp`]}
        alt=""
        draggable={false}
        className="absolute inset-0 size-full object-cover select-none"
      />
      {look === undefined ? null : (
        <KnightPicture look={look} className="absolute bottom-[3%] left-[9%] h-[84%] w-auto" />
      )}
    </span>
  );
}
