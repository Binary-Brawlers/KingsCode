/** Finished pictures of each helmet in its usual colors, so most knights need no drawing at all. */
import type { KnightHelmet } from "./knightLook.logic";
import type { KnightFraming } from "./knightPictures";

const FILES = import.meta.glob<string>("../../assets/knights/*.webp", {
  eager: true,
  import: "default",
  query: "?url",
});

export function usualPicture(helmet: KnightHelmet, framing: KnightFraming): string {
  return FILES[`../../assets/knights/${helmet.toLowerCase()}-${framing.toLowerCase()}.webp`]!;
}
