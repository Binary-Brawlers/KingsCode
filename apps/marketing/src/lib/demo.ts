// The app window under the headline plays for ten real seconds, then rests.
// It starts in the middle of the work: three agents are already busy.

export const LENGTH = 10;

/** The last words of Claude's reply, written out one by one. */
export const CLOSING = "Each keystroke now takes 12 ms, even in your largest notebook.";
const WORDS = CLOSING.split(" ").length;

/** Lines Claude adds while you watch; the first change is already there. */
export const ADDED = 6;

const STARTED_AT = 32;
const EDIT = { from: 0.8, every: 0.42 };
const BENCH = { from: 4.2, to: 6.4 };
const WRITING = { from: 7, every: 0.18 };
const SHIPPED = 2.6;
const ASKS = 5;
const DONE = 9.4;

export interface Demo {
  /** Seconds Claude has been working. */
  clock: number;
  /** How many of the new lines have been written. */
  added: number;
  bench: "waiting" | "running" | "done";
  /** How many words of the closing sentence are there. */
  words: number;
  claude: "working" | "done";
  codex: "working" | "approval";
  opencode: "working" | "done";
}

const count = (time: number, { from, every }: { from: number; every: number }, most: number) =>
  Math.max(0, Math.min(most, Math.floor((time - from) / every + 1e-6) + 1));

export function demoAt(time: number): Demo {
  return {
    clock: STARTED_AT + Math.floor(Math.max(0, Math.min(DONE, time)) + 1e-6),
    added: count(time, EDIT, ADDED),
    bench: time < BENCH.from ? "waiting" : time < BENCH.to ? "running" : "done",
    words: count(time, WRITING, WORDS),
    claude: time < DONE ? "working" : "done",
    codex: time < ASKS ? "working" : "approval",
    opencode: time < SHIPPED ? "working" : "done",
  };
}

/** Every moment at which something in the window changes, in order. */
export const MOMENTS: readonly number[] = [
  ...new Set([
    ...Array.from({ length: Math.floor(DONE) }, (_, i) => i + 1),
    ...Array.from({ length: ADDED }, (_, i) => EDIT.from + i * EDIT.every),
    ...Array.from({ length: WORDS }, (_, i) => WRITING.from + i * WRITING.every),
    BENCH.from,
    BENCH.to,
    SHIPPED,
    ASKS,
    DONE,
  ]),
].sort((a, b) => a - b);
