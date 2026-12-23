// "KingsCode lives on your computer": a castle that opens like a doll's house.
// A lift carries one message down through its five rooms, then out to the
// front gate. Places are counted in art squares from the scene's top left.

export const ROOMS = 5;
/** The last place on the way: the front gate. */
export const GATE = 5;
const STOPS = ROOMS + 2;
const TOP = 122;
const STOREY = 84;
const HEIGHT = 586;
const LIFT = 356;
const ARCH = 247;
/** The castle's outer walls. */
const LEFT = 318;
const RIGHT = 588;

const clamp = (value: number, from = 0, to = 1) => Math.max(from, Math.min(to, value));
const ease = (t: number) => t * t * (3 - 2 * t);
const mix = (from: number, to: number, t: number) => from + (to - from) * t;

/** The place on the way, unhurried: -1.5 (outside), 0 to 4 (the rooms), 5.5 (past the gate). */
const placeAt = (progress: number) => clamp(progress) * STOPS - 1.5;

/** The scroll position (0 to 1) that shows a room, or the gate. */
export const progressOf = (stop: number) => (stop + 1.5) / STOPS;

/** The room shown for a scroll position; the gate counts as the last. */
export const stopAt = (progress: number) => clamp(Math.round(placeAt(progress)), 0, GATE);

/**
 * How far the lift has come. It slows down at every room but never stands
 * still, so there is always something moving under your hand.
 */
export function rideAt(progress: number) {
  const place = placeAt(progress);
  if (place <= -1) return -1;
  if (place >= GATE) return GATE;
  const from = Math.floor(place);
  const t = place - from;
  return from + t * 0.26 + ease(t) * 0.74;
}

/** How far the front has swung open (0 to 1), before the lift sets off. */
export const openAt = (progress: number) => ease(clamp((placeAt(progress) + 1.62) / 1.35));

/** How far everything that leaves has gone through the gate. */
export const leavingAt = (progress: number) => clamp((placeAt(progress) - 4.35) / 1.15);

/** How brightly a room is lit: it wakes as the lift comes level with it. */
export const litAt = (ride: number, room: number) => ease(clamp((ride - room + 0.3) / 0.26));

/** How clearly a stop's words show, and how far they have drifted (-1 to 1). */
export function wordsAt(progress: number, stop: number) {
  let away = placeAt(progress) - stop;
  if ((stop === 0 && away < 0) || (stop === GATE && away > 0)) away = 0;
  return { shown: ease(clamp((0.5 - Math.abs(away)) / 0.14)), drift: clamp(away * 2, -1, 1) };
}

export interface KeepView {
  width: number;
  height: number;
  /** Screen pixels per art square. */
  cell: number;
  /** Where the castle's right wall stands on screen when it is not centered. */
  right: number;
  /** Phones: the castle is centered, then moves aside to show the gate. */
  narrow: boolean;
}

/** The floor the lift stands on. */
const floorAt = (ride: number) => TOP + STOREY * clamp(ride, 0, ROOMS - 1) + STOREY - 8;

/** Where the scene's top left corner sits: the view goes down with the lift. */
export function sceneAt(ride: number, view: KeepView) {
  const lowest = HEIGHT * view.cell - view.height;
  const focus = view.narrow ? 0.5 : 0.54;
  const stop = (room: number) =>
    Math.min(lowest, Math.max(0, (TOP + STOREY * room + 38) * view.cell - view.height * focus));
  const here = clamp(ride, 0, ROOMS - 1);
  const from = Math.min(ROOMS - 2, Math.floor(here));
  const down =
    ride > ROOMS - 1
      ? mix(stop(ROOMS - 1), lowest, clamp(ride - ROOMS + 1))
      : mix(stop(from), stop(from + 1), here - from);
  let x = view.right - RIGHT * view.cell;
  if (view.narrow) {
    const centered = (view.width - (RIGHT + LEFT) * view.cell) / 2;
    x = mix(centered, view.width * 0.44 - ARCH * view.cell, ease(clamp(ride - ROOMS + 1)));
  }
  return { x, y: -down };
}

/** The lift's top left corner. It waits at the top, and stays in the last room. */
export const liftAt = (ride: number) => ({ x: LIFT - 28, y: floorAt(ride) - 60 });

/** The middle of the bot: it arrives from outside, rides down, and glides to the gate. */
export function riderAt(ride: number, view: KeepView) {
  const scene = sceneAt(ride, view);
  const arriving = ease(clamp(-ride));
  const out = ease(clamp(ride - ROOMS + 1));
  const outside = view.narrow ? LIFT + 70 : LEFT - 34;
  const x = mix(mix(LIFT, outside, arriving), ARCH, out);
  const y = mix(floorAt(ride) - 28, 542 - 27, out);
  return { x: scene.x + x * view.cell, y: scene.y + y * view.cell };
}

/** Reads a scene's measurements from its styles. */
export function readKeep(stage: HTMLElement): KeepView {
  const scene = stage.querySelector<HTMLElement>(".keep-scene")!;
  const copy = stage.querySelector<HTMLElement>(".keep-copy")!;
  const width = scene.clientWidth;
  return {
    width,
    height: scene.clientHeight,
    cell: parseFloat(getComputedStyle(stage).getPropertyValue("--c")) || 2,
    right: width - copy.offsetLeft,
    narrow: window.innerWidth < 1024,
  };
}
