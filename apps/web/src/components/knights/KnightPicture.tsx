/** A knight that does not move, in its own look. */
import { useEffect, useSyncExternalStore } from "react";

import { cn } from "../../lib/utils";
import { type KnightLook, wornColors } from "./knightLook.logic";
import {
  knightPicture,
  type KnightFraming,
  knightPictureKey,
  orderKnightPicture,
  subscribeKnightPictures,
} from "./knightPictures";
import { usualPicture } from "./usualPictures";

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
  const own = useSyncExternalStore(subscribeKnightPictures, () => knightPicture(key));
  const order = Object.keys(wornColors(look)).length > 0 ? JSON.stringify(look) : null;
  useEffect(() => {
    if (order !== null) orderKnightPicture(key, { look: JSON.parse(order) as KnightLook, framing });
  }, [key, order, framing]);
  return (
    <span aria-hidden="true" className={cn("relative block shrink-0 overflow-hidden", className)}>
      <img
        // Until its own colors are drawn it is the same knight in the usual ones.
        src={own ?? usualPicture(look.helmet, framing)}
        alt=""
        draggable={false}
        className="size-full select-none"
      />
    </span>
  );
}
