// "Let agents use your apps": a harbour where every sail is an app window. The
// agent looks at one, clicks and types in it, and you stop it. The ships drift
// with the scroll. Distances are in art squares.

export const MOMENTS = 3;
const LAST = MOMENTS - 1;

const clamp = (value: number, from = 0, to = 1) => Math.max(from, Math.min(to, value));
const ease = (t: number) => t * t * (3 - 2 * t);
const mix = (from: number, to: number, t: number) => from + (to - from) * t;

/** Whole numbers are the middles of the moments. */
export const placeAt = (progress: number) => clamp(progress) * MOMENTS - 0.5;
export const progressOf = (moment: number) => (moment + 0.5) / MOMENTS;
export const momentAt = (progress: number) => clamp(Math.round(placeAt(progress)), 0, LAST);
/** Without motion, each moment is shown at the point where it says the most. */
export const STILLS = [0, 1.28, 2].map((place) => (place + 0.5) / MOMENTS);

export const restingAt = (progress: number) => Math.abs(placeAt(progress) - momentAt(progress)) < 0.3;

/** How clearly a moment's words show, and how far they have drifted (-1 to 1). */
export function wordsAt(progress: number, moment: number) {
  let away = placeAt(progress) - moment;
  if ((moment === 0 && away < 0) || (moment === LAST && away > 0)) away = 0;
  return { shown: ease(clamp((0.5 - Math.abs(away)) / 0.15)), drift: clamp(away * 2, -1, 1) };
}
export const goldAt = (progress: number, moment: number) => clamp((clamp(progress) * MOMENTS - moment - 0.12) / 0.24);

/** Everything on the water keeps one steady speed; what is near moves further. */
export const driftAt = (progress: number) => ({
  sky: mix(0, -26, progress),
  boat: mix(20, -20, progress),
  ship: mix(12, -12, progress),
  sea: mix(0, -64, progress),
});
/** A slow swell under the ships. */
export const swellAt = (progress: number, phase = 0) => Math.sin(progress * 15 + phase) * 1.2;

export const NAME = "river-walk.pdf";
/** What the agent is doing in the app at a point in the story. */
export function screenAt(progress: number) {
  const place = placeAt(progress);
  return {
    dialog: ease(clamp((place - 0.6) / 0.14)),
    typed: Math.round(clamp((place - 0.82) / 0.42) * NAME.length),
    step: place < 0.34 ? "" : place < 0.78 ? "Clicking Export" : place < 1.3 ? "Typing text" : "Clicking Export",
    /** You press Stop, unless you already did. */
    stopped: place >= 2.08,
  };
}

/** The pointer goes from one thing to the next: the open page, Export, the file name, Export again, Stop. */
const TRIP = [[-0.5, 0], [0.34, 0], [0.58, 1], [0.66, 1], [0.82, 2], [1.26, 2], [1.5, 3], [1.66, 3], [2, 4], [2.5, 4]] as const;
export function pointerAt(progress: number) {
  const place = placeAt(progress);
  let i = 0;
  while (i < TRIP.length - 2 && place > TRIP[i + 1][0]) i++;
  const [from, a] = TRIP[i];
  const [to, b] = TRIP[i + 1];
  return { from: a, to: b, along: ease(clamp((place - from) / (to - from))) };
}

export interface HarbourView {
  cell: number;
  width: number;
  /** The right edge and the middle of the sail, on screen, with the ship at rest. */
  sail: { right: number; middle: number };
}

/** The middle of the bot: it hovers level beside the sail and drifts along with the ship. */
export function deckhandAt(progress: number, view: HarbourView, bot: number) {
  return {
    x: Math.min(view.sail.right + bot * 0.68, view.width - bot * 0.62) + driftAt(progress).ship * view.cell,
    y: view.sail.middle,
  };
}

/** Reads the stage's measurements from its layout, whatever the ship is doing. */
export function readHarbour(stage: HTMLElement): HarbourView {
  const ship = stage.querySelector<HTMLElement>(".harbour-ship")!;
  const sail = ship.querySelector<HTMLElement>(".sail")!;
  return {
    cell: parseFloat(getComputedStyle(stage).getPropertyValue("--c")) || 2,
    width: stage.clientWidth,
    sail: { right: ship.offsetLeft + sail.offsetLeft + sail.offsetWidth, middle: ship.offsetTop + sail.offsetTop + sail.offsetHeight * 0.48 },
  };
}
