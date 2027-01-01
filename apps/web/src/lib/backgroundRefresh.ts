import { subscribeDocumentReturn } from "./documentActivity";
import { getPerformancePolicy, subscribePerformancePolicy } from "./performancePolicy";

// Only optional reads use this queue. Commands, connection recovery, pending
// approvals and user-initiated refreshes never wait behind it.
interface Job {
  readonly run: (reason: "return" | "interval") => void;
  readonly intervalMs: number | null;
  readonly onReturn: boolean;
  lastRun: number;
  wakeAt: number | null;
}

const jobs = new Set<Job>();
const RETURN_DELAY_MS = 200;
const INPUT_QUIET_MS = 180;
const MAX_DEFERRAL_MS = 1500;
const SPACING_MS = 40;
let quietAt = 0;
let nextSlot = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let stopWatching: (() => void) | undefined;

// No timer cancellation or queue scans in the hot input path.
function noteInput() {
  quietAt = Date.now() + INPUT_QUIET_MS;
}

function schedule() {
  clearTimeout(timer);
  timer = undefined;
  if (document.visibilityState !== "visible") return;

  const multiplier = getPerformancePolicy().refreshMultiplier;
  let first: Job | undefined;
  let due = Infinity;
  for (const job of jobs) {
    const next = job.wakeAt ?? job.lastRun + (job.intervalMs ?? Infinity) * multiplier;
    if (next < due) {
      due = next;
      first = job;
    }
  }
  if (!first) return;
  const job = first;
  const runAt = () => Math.max(due, nextSlot, Math.min(quietAt, due + MAX_DEFERRAL_MS));
  timer = setTimeout(
    () => {
      const now = Date.now();
      if (document.visibilityState !== "visible") return;
      if (now < runAt()) return schedule();
      const reason = job.wakeAt === null ? "interval" : "return";
      job.wakeAt = null;
      job.lastRun = now;
      nextSlot = now + SPACING_MS * multiplier;
      // Schedule before calling out: a callback may remove itself or throw.
      schedule();
      job.run(reason);
    },
    Math.max(0, runAt() - Date.now()),
  );
}

function watch() {
  const onReturn = () => {
    const now = Date.now();
    for (const job of jobs) {
      if (job.onReturn) job.wakeAt ??= now + RETURN_DELAY_MS;
    }
    schedule();
  };
  const stopReturn = subscribeDocumentReturn(onReturn);
  const stopPolicy = subscribePerformancePolicy(schedule);
  const onHidden = () => {
    if (document.visibilityState === "visible") return;
    for (const job of jobs) job.wakeAt = null;
    schedule();
  };
  document.addEventListener("visibilitychange", onHidden);
  const inputs = ["keydown", "wheel", "scroll", "input"] as const;
  for (const type of inputs) {
    document.addEventListener(type, noteInput, { capture: true, passive: true });
  }
  return () => {
    stopReturn();
    stopPolicy();
    document.removeEventListener("visibilitychange", onHidden);
    for (const type of inputs) document.removeEventListener(type, noteInput, true);
    quietAt = nextSlot = 0;
  };
}

/** One timer for the page, with a gap between checkouts on foreground return.
 * A null interval subscribes to return events alone. */
export function subscribeBackgroundRefresh(
  run: Job["run"],
  intervalMs: number | null,
  options: {
    readonly onReturn?: boolean;
    readonly subscribeResume?: (resume: () => void) => () => void;
  } = {},
): () => void {
  if (typeof document === "undefined") return () => {};
  const job: Job = {
    run,
    intervalMs,
    onReturn: options.onReturn ?? true,
    lastRun: Date.now(),
    wakeAt: null,
  };
  jobs.add(job);
  stopWatching ??= watch();
  const stopResume = options.subscribeResume?.(() => {
    job.wakeAt ??= Date.now() + RETURN_DELAY_MS;
    schedule();
  });
  // Mounting a list of checkout listeners adds no deadlines until a wake.
  if (intervalMs !== null) schedule();
  return () => {
    if (!jobs.delete(job)) return;
    stopResume?.();
    if (!jobs.size) {
      stopWatching?.();
      stopWatching = undefined;
    }
    if (intervalMs !== null || job.wakeAt !== null) schedule();
  };
}
