// The last evening: a balloon brings KingsCode, then night falls over the
// kingdom and the footer rises with the ground. Sizes are in art squares
// (cells) unless a name says otherwise.

const clamp = (value: number, from = 0, to = 1) => Math.max(from, Math.min(to, value));
const ease = (t: number) => t * t * (3 - 2 * t);
const mix = (from: number, to: number, t: number) => from + (to - from) * t;

export interface EveningView {
  width: number;
  height: number;
  /** Screen pixels per art square, for what is near and for the kingdom far off. */
  cell: number;
  small: number;
  /** The page's side margins on screen. */
  left: number;
  right: number;
  /** How tall the footer is, and the name behind the hills. */
  foot: number;
  name: number;
  narrow: boolean;
}

export interface Moment {
  /** How far the balloon still is from its place (1 to 0). */
  arriving: number;
  /** How far the crate has come down. */
  lowered: number;
  /** How far the balloon has flown off again. */
  leaving: number;
  /** How far the day has turned into night. */
  turn: number;
  dusk: number;
  night: number;
  /** How clearly the download words show, and the way back into the kingdom. */
  words: number;
  places: number;
  sinking: number;
}

/** What is going on for a scroll position from 0 to 1. Without a delivery there is only nightfall. */
export function momentAt(progress: number, distance: number, delivery: boolean): Moment {
  const p = clamp(progress);
  const turn = delivery ? clamp((p - 0.42) / 0.53) : p;
  return {
    arriving: ease(clamp(distance)),
    lowered: delivery ? mix(0.3, 1, ease(clamp(p / 0.32))) : 1,
    leaving: delivery ? ease(clamp((p - 0.38) / 0.42)) : 1,
    turn,
    dusk: ease(clamp(turn / 0.45)),
    night: ease(clamp((turn - 0.38) / 0.5)),
    words: delivery ? 1 - ease(clamp((turn - 0.02) / 0.24)) : 0,
    places: ease(clamp((turn - 0.72) / 0.24)),
    sinking: p,
  };
}

/** Where everything stands on screen, in pixels. `left` is the scroll that remains before the page ends. */
export function layoutAt(moment: Moment, remaining: number, view: EveningView) {
  const { cell, small, height } = view;
  const rest = height - 41 * cell;
  // The ground waits, then rides up on top of the footer.
  const ground = Math.min(rest, height - view.foot - 15 * cell + Math.max(0, remaining));
  const pad = view.right - 72 * cell;
  const base = ground - mix(6.7, 21, moment.turn) * cell;
  const kingdom = view.narrow ? pad - 70 * cell - 704 * small + 10 : view.left - 108 * small;
  // Clear of the header, which sits on this sky.
  const top = view.narrow
    ? rest - 264 * cell
    : Math.min(Math.max(12 * cell, 78 - 4 * cell), rest - 244 * cell);
  const drop = { from: top + 177 * cell, to: rest - 60 * cell };
  return {
    rest,
    ground,
    pad,
    base,
    kingdom,
    balloon: {
      x: pad + 14 * cell - moment.leaving * 34 * cell + moment.arriving * 70 * cell,
      y: top - moment.leaving * (top + 200 * cell) - moment.arriving * 30 * cell,
    },
    crate: {
      x: pad + 14 * cell + moment.arriving * 70 * cell,
      y: Math.min(drop.to, mix(drop.from, drop.to, moment.lowered)) - moment.arriving * 30 * cell,
    },
    /** The name stands behind the hills, with their towers in front of it. */
    word: mix(
      base + 30 * cell,
      base - 72 * small - view.name,
      ease(clamp((moment.turn - 0.08) / 0.74)),
    ),
    bot: { x: pad - 39 * cell, y: rest - 29 * cell },
  };
}

/** Reads a scene's measurements from its styles. */
export function readEvening(stage: HTMLElement): EveningView {
  const style = getComputedStyle(stage);
  const read = (name: string, fallback: number) =>
    parseFloat(style.getPropertyValue(name)) || fallback;
  const frame = stage.querySelector<HTMLElement>(".eve-frame")!;
  return {
    width: stage.clientWidth,
    height: stage.clientHeight,
    cell: read("--c", 2),
    small: read("--k", 1),
    left: frame.offsetLeft,
    right: frame.offsetLeft + frame.offsetWidth,
    foot: read("--foot", 330),
    name: stage.querySelector(".eve-name")!.getBoundingClientRect().height,
    narrow: window.innerWidth < 1024,
  };
}
