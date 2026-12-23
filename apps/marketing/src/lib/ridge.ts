// "Hand the thread": five towers on a mountain ridge, one for each agent, and
// the thread that carries one conversation between them. Places are counted in
// art squares from the ridge's top left corner.

export const TOWERS = 5;
const LAST = TOWERS - 1;
const X = [430, 720, 1010, 1300, 1590];
/** The foot of each tower. */
const GROUND = [166, 184, 200, 170, 154];
/** Where the thread is tied to each tower. */
const TIES = [29, 81, 51, 85, 21];
/** The middle of each tower's banner. */
const BANNERS = [33, 41, 74, 49, 48];
const SAG = 96;

const clamp = (value: number, from = 0, to = 1) => Math.max(from, Math.min(to, value));
const ease = (t: number) => t * t * (3 - 2 * t);
const mix = (from: number, to: number, t: number) => from + (to - from) * t;

/**
 * Where the journey is for a scroll position from 0 to 1. Whole numbers are
 * the towers. It slows down at each tower, but never stops: before the first
 * and after the last, the view is still moving in or on (-0.3 to 4.3).
 */
export function journeyAt(progress: number) {
  const place = clamp(progress) * TOWERS - 0.5;
  if (place < 0) return place * 0.6;
  if (place > LAST) return LAST + (place - LAST) * 0.6;
  const from = Math.min(LAST - 1, Math.floor(place));
  const t = place - from;
  return from + t * 0.24 + ease(t) * 0.76;
}

/** How clearly an agent's words show, and how far they have drifted (-1 to 1). */
export function wordsAt(progress: number, agent: number) {
  let away = clamp(progress) * TOWERS - 0.5 - agent;
  if ((agent === 0 && away < 0) || (agent === LAST && away > 0)) away = 0;
  return { shown: ease(clamp((0.38 - Math.abs(away)) / 0.15)), drift: clamp(away * 2, -1, 1) };
}

/** Which name the headline shows, rolling from one to the next around each handover. */
export function nameAt(progress: number) {
  const place = clamp(progress * TOWERS - 0.5, 0, LAST);
  const from = Math.min(LAST - 1, Math.floor(place));
  return from + ease(clamp((place - from - 0.28) / 0.44));
}

/** Reads a value that belongs to each tower, part way between two of them. */
export function between(at: number, values: readonly number[]) {
  const here = clamp(at, 0, LAST);
  const from = Math.min(LAST - 1, Math.floor(here));
  return mix(values[from], values[from + 1], ease(here - from));
}

/** The lantern's place on the thread, which hangs a little between towers. */
export function lanternAt(at: number) {
  const here = clamp(at, 0, LAST);
  const from = Math.min(LAST - 1, Math.floor(here));
  const t = here - from;
  return {
    x: mix(X[from], X[from + 1], t),
    y: mix(TIES[from], TIES[from + 1], t) + SAG * t * (1 - t),
  };
}

export interface View {
  width: number;
  height: number;
  /** Screen pixels per art square. */
  cell: number;
  /** Where the tower you are at stands: a share of the width, and squares up from the bottom. */
  focus: number;
  floor: number;
}

/** Where the ridge's top left corner sits on the stage: the view follows the lantern. */
export function ridgeAt(at: number, view: View) {
  const x = X[0] + (X[1] - X[0]) * at;
  return {
    x: view.width * view.focus - x * view.cell,
    y: view.height - (view.floor + between(at, GROUND)) * view.cell,
  };
}

/** Where the bot hovers: just behind the lantern, a little lower. */
export function companionAt(at: number, view: View, size: number) {
  const ridge = ridgeAt(at, view);
  const lantern = lanternAt(at);
  return {
    x: ridge.x + lantern.x * view.cell - size * 0.52,
    y: ridge.y + lantern.y * view.cell + size * 0.46,
  };
}

/** How brightly a tower is lit: it wakes as the lantern comes close. */
export const litAt = (at: number, tower: number) => ease(clamp((at - tower + 0.14) / 0.16));

/** How far an agent's turn has appeared in the conversation, as the lantern nears it. */
export const turnAt = (at: number, tower: number) =>
  tower ? ease(clamp((at - tower + 0.45) / 0.35)) : 1;

/** How much of the thread the conversation has travelled, and of the dawn. */
export const travelledAt = (at: number) => clamp(at / LAST);
export const dawnAt = (at: number) => ease(clamp((at - 3.25) / 0.95));

export const towers = X.map((x, i) => ({ x, banner: GROUND[i] - BANNERS[i] }));

/** Reads a stage's measurements from its styles. */
export function readView(stage: HTMLElement): View {
  const style = getComputedStyle(stage);
  const read = (name: string, fallback: number) =>
    parseFloat(style.getPropertyValue(name)) || fallback;
  return {
    width: stage.clientWidth,
    height: stage.clientHeight,
    cell: read("--c", 2),
    focus: read("--focus", 0.434),
    floor: read("--floor", 36),
  };
}
