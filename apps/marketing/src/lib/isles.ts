// "Compare models on the same task": three copies of one island, and in each a
// different bridge over the same gap. They are built as the page scrolls.
// Distances are in art squares.

/** What each model has to show for it: seconds, dollars, lines added and removed. */
export const RESULTS = [
  { seconds: 252, cost: 0.84, added: 62, removed: 18 },
  { seconds: 400, cost: 0.71, added: 118, removed: 46 },
  { seconds: 178, cost: 0.22, added: 24, removed: 9 },
] as const;

/** The clock runs a little past the slowest of them. */
const LONGEST = 412;
/** Work starts as the islands come into view, and is done well before they leave. */
const EARLY = 0.12;
const DONE = 0.8;

const clamp = (value: number, from = 0, to = 1) => Math.max(from, Math.min(to, value));

/** Seconds since all three were sent the task. `arriving` is 1 a screen away and 0 in place. */
export function clockAt(progress: number, arriving: number) {
  const start = EARLY * (1 - clamp(arriving / 0.5));
  return LONGEST * (start + (1 - EARLY) * clamp(progress / DONE));
}

export interface Work {
  /** How much of the bridge stands, 0 to 1. */
  share: number;
  time: string;
  cost: string;
  added: number;
  removed: number;
}

export function workAt(clock: number, model: number): Work {
  const { seconds, cost, added, removed } = RESULTS[model];
  const share = clamp(clock / seconds);
  const spent = Math.floor(share * seconds + 1e-6);
  return {
    share,
    time: `${Math.floor(spent / 60)}m ${String(spent % 60).padStart(2, "0")}s`,
    cost: `$${(cost * share).toFixed(2)}`,
    added: Math.round(added * share),
    removed: Math.round(removed * share),
  };
}

/** The bridge art is this wide; it grows from the near bank to the far one, a whole square at a time. */
export const SPAN = 100;
export const edgeAt = (share: number) => (share >= 1 ? SPAN : Math.round(8 + (SPAN - 16) * share));

export interface IslesView {
  cell: number;
  /** Where the bot waits, beside the headline. */
  rest: { x: number; y: number };
  /** The middle of each gap, and the height of the ground, on screen. */
  gaps: readonly number[];
  ground: number;
}

/** How far above the ground each bridge reaches, with room for the bot: a roof, a low wall, two posts. */
const CLEAR = [40, 27, 34];

/** The middle of the bot: beside the headline, or over the bridge you kept. */
export function builderAt(view: IslesView, kept: number | undefined, bot: number) {
  if (kept === undefined) return view.rest;
  return { x: view.gaps[kept], y: view.ground - CLEAR[kept] * view.cell - bot / 2 };
}

/** Reads the stage's measurements from its layout. */
export function readIsles(stage: HTMLElement): IslesView {
  const box = stage.getBoundingClientRect();
  const cell = parseFloat(getComputedStyle(stage).getPropertyValue("--c")) || 2;
  const bot = parseFloat(getComputedStyle(stage).getPropertyValue("--bot")) || 150;
  const title = document.createRange();
  title.selectNodeContents(stage.querySelector("h2")!);
  const words = title.getBoundingClientRect();
  const isles = [...stage.querySelectorAll<HTMLElement>(".isle")].map((isle) => isle.offsetLeft + (isle.offsetParent as HTMLElement).getBoundingClientRect().left - box.left);
  const row = stage.querySelector<HTMLElement>(".isles-row")!.getBoundingClientRect();
  return {
    cell,
    rest: { x: Math.min(words.right - box.left + bot * 0.62, box.width - bot * 0.6), y: words.top - box.top + words.height * 0.55 },
    gaps: isles.map((left) => left + 86 * cell),
    ground: row.top - box.top + 84 * cell,
  };
}
