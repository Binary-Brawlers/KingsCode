// "Step away. It keeps working.": a train ride past the castle, with a phone
// on the table. The world slides by as the page scrolls; the phone stays put.
// Distances are in art squares, and heights are counted up from the bottom.

/** The station, answering from your seat, another computer, and asking from Claude. */
export const MOMENTS = 4;
const LAST = MOMENTS - 1;

const clamp = (value: number, from = 0, to = 1) => Math.max(from, Math.min(to, value));
const ease = (t: number) => t * t * (3 - 2 * t);
const mix = (from: number, to: number, t: number) => from + (to - from) * t;

const placeAt = (progress: number) => clamp(progress) * MOMENTS - 0.5;
export const progressOf = (moment: number) => (moment + 0.5) / MOMENTS;
export const momentAt = (progress: number) => clamp(Math.round(placeAt(progress)), 0, LAST);

/** How gently the train sets off: its speed at the start, and when it is up to speed. */
const CRAWL = 0.4;
const PULL = 0.3;
/** The distance under a speed that swells from CRAWL to 1 and then stays there. */
const rolled = (t: number) => {
  const u = Math.min(1, t / PULL);
  return CRAWL * t + (1 - CRAWL) * (PULL * (u ** 3 - u ** 4 / 2) + Math.max(0, t - PULL));
};

/**
 * How far the train has come (0 to 1). It pulls away as soon as you scroll,
 * then keeps one steady speed: it does not brake for the moments on the way.
 */
export const rideAt = (progress: number) => rolled(clamp(progress)) / rolled(1);

/** How near the ride is to one of its moments, so the bot can act it out. */
export const restingAt = (progress: number) => {
  const place = placeAt(progress);
  return Math.abs(place - momentAt(progress)) < 0.24;
};

/** How far the phone has read the code on the sign, before the train leaves. */
export const scanAt = (progress: number) => clamp((placeAt(progress) + 0.5) / 0.34);

/** Which phone screen shows: 0 the camera, then one for each moment; it fades in between. */
export function screenAt(progress: number) {
  const place = placeAt(progress);
  if (place < 0.2) return ease(clamp((place + 0.14) / 0.12));
  const from = clamp(Math.floor(place), 0, LAST - 1);
  return 1 + from + ease(clamp((place - from - 0.38) / 0.24));
}

/** Approve is pressed as you pass, and the work goes on. */
export const approvedAt = (progress: number) => placeAt(progress) > 1.16;

/** How clearly a moment's words show, and how far they have drifted (-1 to 1). */
export function wordsAt(progress: number, moment: number) {
  let away = placeAt(progress) - moment;
  if ((moment === 0 && away < 0) || (moment === LAST && away > 0)) away = 0;
  return { shown: ease(clamp((0.5 - Math.abs(away)) / 0.15)), drift: clamp(away * 2, -1, 1) };
}

export interface RideView {
  width: number;
  height: number;
  cell: number;
  /** The page's side margins, and the phone's left edge, on screen. */
  left: number;
  right: number;
  phone: number;
}

/**
 * Where the scenery has slid to, in pixels to the left. What is close passes
 * faster, but never faster than the page moves under your hand.
 */
export const passedAt = (ride: number, cell: number) => ({
  sky: ride * 24 * cell,
  hills: ride * 58 * cell,
  fields: ride * 300 * cell,
  bank: ride * 560 * cell,
});

/** The castles: left edge, foot and size in pixels. They stand on hills of their own. */
export function castlesAt(ride: number, view: RideView) {
  const { cell, phone, height } = view;
  const width = 146 * cell;
  return {
    // Yours grows smaller behind you, quickly at first and then more slowly.
    own: {
      x: phone - (164 + 96 * ride) * cell,
      y: height - (125 + 8 * ride) * cell,
      width: width / (1 + 1.35 * ride),
    },
    other: { x: phone + (92 - 300 * ride) * cell, y: height - 131 * cell, width: width * 0.62 },
  };
}

/** The middle of the bot: it sees you off, then takes its place outside the window. */
export function riderAt(progress: number, view: RideView) {
  const { cell, left, phone, height, width } = view;
  const joining = ease(clamp((progress - 0.06) / 0.32));
  const after = ease(clamp((progress - 0.39) / 0.61));
  // Small screens: in the open air beside the phone, below the words.
  if (width < 1024) {
    const slim = phone < 160;
    return {
      x: slim ? phone / 2 : phone - mix(34, 56, joining) * cell,
      y: mix(height - 82 * cell, height * mix(0.54, 0.51, after), joining),
    };
  }
  const wide = phone - left;
  const high = Math.min(height * mix(0.32, 0.29, after), height - mix(194, 202, after) * cell);
  return {
    x: mix(Math.min(left + 256 * cell, phone - 34 * cell), phone - Math.min(mix(48, 40, after) * cell, wide * 0.19), joining),
    y: mix(height - 82 * cell, high, joining),
  };
}

/** Reads the stage's measurements from its layout. */
export function readRide(stage: HTMLElement): RideView {
  const frame = stage.querySelector<HTMLElement>(".ride-frame")!;
  return {
    width: stage.clientWidth,
    height: stage.clientHeight,
    cell: parseFloat(getComputedStyle(stage).getPropertyValue("--c")) || 2,
    left: frame.offsetLeft,
    right: frame.offsetLeft + frame.offsetWidth,
    phone: stage.querySelector<HTMLElement>(".ride-phone")!.offsetLeft,
  };
}
