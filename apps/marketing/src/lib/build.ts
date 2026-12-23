// "One task, start to finish": a tower that is built as one task moves from
// plan to merge. `at` runs from 0 to 7; step 1 is 0 to 1, step 2 is 1 to 2…

export interface BuildStep {
  title: string;
  detail: string;
  /** Where the bot stands, in art squares from the middle of the scene. */
  spot: number;
}

export const steps: BuildStep[] = [
  {
    title: "Read the plan first.",
    detail:
      "Ask for a plan and the agent writes one before it touches any code. Nothing starts until you say so.",
    spot: -112,
  },
  {
    title: "Give it its own copy.",
    detail:
      "Each task can work in its own copy of the project, so your files stay as they are until you merge.",
    spot: -92,
  },
  {
    title: "Share out the work.",
    detail:
      "An agent can hand parts of the task to others, each in its own thread, and collect the results.",
    spot: -88,
  },
  {
    title: "Approve what it runs.",
    detail:
      "Read each command before it runs. Approve it once, decline it, or allow it for the whole project.",
    spot: -42,
  },
  {
    title: "See it working.",
    detail: "The agent opens your app in a real browser, clicks through it and checks the result.",
    spot: -14,
  },
  {
    title: "Undo any turn.",
    detail: "Go back to before any message. Keep the files as they are, or take them back too.",
    spot: -12,
  },
  {
    title: "Merge when you’re ready.",
    detail: "Read the diff, check the tests and merge the pull request without leaving the app.",
    spot: -10,
  },
];

/** With motion off, each step shows the moment that explains it best. */
export const STILLS = [0.6, 1.7, 2.82, 3.5, 4.8, 5.18, 6.58];

const clamp = (value: number) => Math.max(0, Math.min(1, value));
/** Eased progress of something that starts and ends at the given points. */
const span = (at: number, from: number, to: number) => {
  const t = clamp((at - from) / (to - from));
  return t * t * (3 - 2 * t);
};

/** One stone up and down for every third of a step. */
const wave = (at: number) => 0.5 - 0.5 * Math.cos(at * 5 * Math.PI);

export const stepAt = (at: number) => Math.max(0, Math.min(steps.length - 1, Math.floor(at)));

/**
 * How much of each piece can be seen or has been built, from 0 to 1. Each
 * piece starts before the last one ends, so the work never stops.
 */
export function sceneAt(at: number, approved: boolean) {
  const hauling = span(at, 2.1, 2.3) * (1 - span(at, 2.85, 3.05));
  const holding = span(at, 4.95, 5.2) * (1 - span(at, 5.95, 6.15));
  const lift = span(at, 5.12, 5.5) * (1 - span(at, 5.62, 6.0));
  const built = [
    span(at, 1.95, 2.5),
    span(at, 2.4, 3.1),
    // The third floor needs the stones waiting at the gate.
    approved ? span(at, 3.86, 4.45) : 0,
    span(at, 6.1, 6.62),
  ];
  return {
    /** The drawing goes up the page line by line, then the tower fills it. */
    drawn: span(at, -0.35, 0.9),
    drawing: 1 - span(at, 0.85, 1.25),
    ground: span(at, 1.0, 1.5),
    sign: span(at, 1.2, 1.6),
    stones: span(at, 1.4, 1.85) * (1 - span(at, 2.1, 2.6)),
    cranes: span(at, 1.7, 2.2) * (1 - span(at, 6.05, 6.4)),
    secondCrane: span(at, 1.85, 2.3) * (1 - span(at, 2.95, 3.35)),
    scaffold: span(at, 1.8, 2.35) * (1 - span(at, 6.15, 6.6)),
    scaffoldRight: span(at, 1.95, 2.4) * (1 - span(at, 3.0, 3.4)),
    /** Rope lengths, in art squares: stones go up and down, then a whole floor. */
    leftRope: 22 + 22 * hauling * wave(at) + 23 * holding - 24 * lift,
    rightRope: 12 + 24 * hauling * (1 - wave(at)),
    hauling,
    /** The cart rolls up to the gate while you read what it carries. */
    cartIn: span(at, 3.1, 3.8),
    gate: span(at, 3.05, 3.45) * (1 - span(at, 4.35, 4.75)),
    cart: approved ? 1 - span(at, 4.0, 4.4) : 1,
    built,
    /** Floors light up one after another, and go dark again the same way. */
    lit: [0, 1, 2].map(
      (n) =>
        span(at, 4.4 + n * 0.14, 4.62 + n * 0.14) * (1 - span(at, 5.0 + n * 0.05, 5.2 + n * 0.05)),
    ),
    lift,
    bridge: span(at, 6.45, 6.95),
  };
}

/** How clearly a step's words and screen show, and how far they have drifted. */
export function wordsAt(at: number, step: number) {
  let away = at - (step + 0.5);
  if ((step === 0 && away < 0) || (step === steps.length - 1 && away > 0)) away = 0;
  const t = clamp((0.5 - Math.abs(away)) / 0.16);
  return { shown: t * t * (3 - 2 * t), drift: Math.max(-1, Math.min(1, away * 2)) };
}

/** Each screen slides up over the one before it, like the next sheet on a pile. */
export const screenAt = (at: number, step: number) =>
  step === 0 ? 1 : span(at, step - 0.3, step + 0.22);

/** Where the bot hovers. It glides from one step's place to the next. */
export function botAt(at: number) {
  const edge = Math.max(1, Math.min(steps.length - 1, Math.round(at)));
  const t = span(at, edge - 0.34, edge + 0.34);
  return {
    spot: steps[edge - 1].spot + (steps[edge].spot - steps[edge - 1].spot) * t,
    resting: t < 0.05 || t > 0.95,
  };
}
