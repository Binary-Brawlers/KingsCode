// When the header shows. It never sits on top of something you are reading:
// the scenes keep their top free for it, and everywhere else it stays away
// until you clearly scroll back up to look for it, and leaves when you stop.

/** The start of a page keeps this much room above its headline. */
const START = 48;
/** How far back up counts as looking for the header. */
const IN_SCENE = 24;
const IN_TEXT = 320;

export type HeaderPlace = "start" | "scene" | "text";
export interface HeaderState {
  shown: boolean;
  place: HeaderPlace;
  /** How far the page has been scrolled back up without turning. */
  up: number;
  y: number;
}

export const headerStart = (y: number): HeaderState => ({
  shown: y <= START,
  place: y <= START ? "start" : "text",
  up: 0,
  y,
});

/** The header after the page moved to y. `inScene` is true while a scene fills the screen. */
export function headerAfter(last: HeaderState, y: number, inScene: boolean): HeaderState {
  const place = y <= START ? "start" : inScene ? "scene" : "text";
  const delta = y - last.y;
  // A touch that wavers by a pixel is not a change of direction.
  if (Math.abs(delta) < 2 && place === last.place) return last;
  const up = delta < 0 ? last.up - delta : 0;
  const shown =
    place === "start" ||
    (delta > 0 ? false : last.shown || up > (place === "scene" ? IN_SCENE : IN_TEXT));
  return { shown, place, up, y };
}
