// The Bots street: one Friday, five jobs, then the night.
// The street is drawn on a grid; every `x` here counts art squares from its middle.

export interface Moment {
  /** Minutes after midnight. */
  time: number;
  name: string;
  update: string;
  /** Which workshop is awake, and the piece of art that lights it. */
  shop: string | null;
  /** The middle of the workshop, for screens too narrow to show the whole street. */
  focus: number;
  /** Where the bot stands. */
  spot: number;
}

// Names and scheduled times follow the app's ready-made bots. CI watch reacts
// to failing checks, so its time is an example, like the updates themselves.
export const moments: Moment[] = [
  {
    time: 480,
    name: "Security check",
    update: "Read last night’s merges. Nothing risky, so it stays quiet.",
    shop: "guard",
    focus: -258,
    spot: -254,
  },
  {
    time: 540,
    name: "Daily standup notes",
    update: "Search is merged. Invoices need one more test. The API key is still waiting on you.",
    shop: "post",
    focus: -160,
    spot: -118,
  },
  {
    time: 702,
    name: "CI watch",
    update:
      "One check failed on “Export invoices”. A date test breaks after midnight UTC, so it’s real, not flaky.",
    shop: "signal",
    focus: -64,
    spot: -36,
  },
  {
    time: 900,
    name: "Release notes",
    update:
      "This week’s notes are drafted from eleven merged pull requests. They’re yours to review.",
    shop: "printer",
    focus: 98,
    spot: 145,
  },
  {
    time: 960,
    name: "Workspace cleanup",
    update:
      "Cleared two merged branches. A third, spike/new-editor, has work you never committed. Keep it?",
    shop: "barn",
    focus: 206,
    spot: 204,
  },
  { time: 1290, name: "Night", update: "", shop: null, focus: 160, spot: 214 },
];

export const NIGHT = moments.length - 1;

/** Half the width that holds every workshop. */
const HALF = 322;

/**
 * Where the day is for a scroll position from 0 to 1. Whole numbers are the
 * moments themselves. Time never stands still: it slows down around each job,
 * long enough to read it, and flows on towards the next.
 */
export function dayAt(progress: number) {
  const place = Math.max(0, Math.min(1, progress)) * moments.length - 0.5;
  const day = Math.max(0, Math.min(NIGHT, place));
  const from = Math.min(NIGHT - 1, Math.floor(day));
  const t = day - from;
  return from + t * 0.22 + t * t * (3 - 2 * t) * 0.78;
}

/** How clearly a moment's words show, and how far they have drifted (-1 to 1). */
export function wordsAt(progress: number, moment: number) {
  const place = Math.max(0, Math.min(1, progress)) * moments.length - 0.5;
  let away = place - moment;
  // The first and last stay put at the ends of the street.
  if ((moment === 0 && away < 0) || (moment === NIGHT && away > 0)) away = 0;
  const t = Math.max(0, Math.min(1, (0.5 - Math.abs(away)) / 0.17));
  return { shown: t * t * (3 - 2 * t), drift: Math.max(-1, Math.min(1, away * 2)) };
}

/** The sun's way across the sky, and the moon's: across 0 to 1, height 0 to 1. */
export function skyAt(progress: number) {
  const day = Math.max(0, Math.min(1, progress / 0.8));
  const night = Math.max(0, Math.min(1, (progress - 0.76) / 0.24));
  return {
    sun: { across: day, height: Math.sin(Math.PI * (0.12 + 0.88 * day)) },
    moon: { across: night, height: Math.sin(Math.PI * 0.5 * night) },
  };
}

/** Reads a value that belongs to each moment, part way between two of them. */
export function between(day: number, value: (moment: number) => number) {
  const from = Math.min(NIGHT - 1, Math.floor(day));
  return value(from) + (value(from + 1) - value(from)) * (day - from);
}

/** How far the street slides so a workshop stays in view on a narrow screen. */
export function streetShift(day: number, width: number, cell: number) {
  const spare = Math.max(0, HALF - width / (2 * cell));
  return -between(day, (moment) => {
    const { focus, spot } = moments[moment];
    return Math.max(-spare, Math.min(spare, (focus + spot) / 2));
  });
}

export function clock(minutes: number) {
  const whole = Math.floor(minutes);
  const hour = Math.floor(whole / 60);
  return {
    time: `${hour % 12 || 12}:${String(whole % 60).padStart(2, "0")}`,
    half: hour < 12 ? "AM" : "PM",
  };
}

/** The clock's hands as grid squares, relative to its middle. */
export function clockHands(minutes: number) {
  const hands = [
    { length: 7, turn: (minutes % 720) / 720, size: 2 },
    { length: 11, turn: (minutes % 60) / 60, size: 1 },
  ];
  const seen = new Set<string>();
  let path = "";
  for (const { length, turn, size } of hands) {
    for (let r = 0; r < length; r += 0.5) {
      const x = Math.round(r * Math.sin(2 * Math.PI * turn));
      const y = Math.round(-r * Math.cos(2 * Math.PI * turn));
      const key = `${x},${y},${size}`;
      if (seen.has(key)) continue;
      seen.add(key);
      path += `M${x} ${y}h${size}v${size}h-${size}z`;
    }
  }
  return path;
}
