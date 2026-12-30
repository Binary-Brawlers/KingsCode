/** A knight that does not move, in its own look. */
import { useEffect, useSyncExternalStore } from "react";

import poster from "../../assets/kingscode-knight.webp";
import { cn } from "../../lib/utils";
import type { KnightLook } from "./knightLook.logic";
import {
  knightPicture,
  type KnightFraming,
  knightPictureKey,
  orderKnightPicture,
  subscribeKnightPictures,
} from "./knightPictures";

export function KnightPicture({
  look,
  framing = "Body",
  className,
}: {
  readonly look: KnightLook;
  /** Small pictures show the head and shoulders. */
  readonly framing?: KnightFraming;
  readonly className?: string;
}) {
  const key = knightPictureKey(look, framing);
  const picture = useSyncExternalStore(subscribeKnightPictures, () => knightPicture(key));
  const order = JSON.stringify(look);
  useEffect(() => {
    orderKnightPicture(key, { look: JSON.parse(order) as KnightLook, framing });
  }, [key, order, framing]);
  return (
    <span aria-hidden="true" className={cn("relative block shrink-0 overflow-hidden", className)}>
      <img
        src={picture ?? poster}
        alt=""
        draggable={false}
        className={cn(
          "size-full select-none",
          // The stand-in is a whole knight: bring its head closer.
          picture === undefined && framing === "Bust" && "origin-[46%_34%] scale-[1.55]",
        )}
      />
    </span>
  );
}
