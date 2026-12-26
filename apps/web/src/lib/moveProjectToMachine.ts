import { requestKingsCodeEnvironment as request } from "@kingscode/client/daemonClient";
import type { EnvironmentId, ScopedProjectRef } from "@kingscode/contracts";

export interface Counts {
  files: number;
  bytes: number;
}

export interface ProjectScan {
  id: string;
  mode: number;
  total: Counts;
  /** Ignored build folders, left out unless the user picks them. */
  folders: Record<string, Counts>;
  /** Other large ignored folders, copied unless the user leaves them out. */
  optional?: Record<string, Counts>;
  /** How many batches may be on their way. An older machine leaves it out and takes one. */
  window?: number;
}

interface Batch {
  records: readonly unknown[];
  checksum: string;
  done: boolean;
}

/** What the target drops before the source sends the files that changed. */
interface Amendment {
  remove: readonly string[];
  total: Counts;
}

export function scanProject({ environmentId, projectId }: ScopedProjectRef) {
  return request<ProjectScan>(environmentId, "filesystem.transfer.scan", { projectId });
}

export function releaseScan(source: EnvironmentId, id: string) {
  // A disconnected socket also releases its transfer state on the daemon.
  return request(source, "filesystem.transfer.release", { id }).catch(() => {});
}

export function includedCounts(scan: ProjectScan, skip: string[]): Counts {
  const result = { ...scan.total };
  for (const path of skip) {
    const folder = scan.folders[path] ?? scan.optional?.[path];
    if (folder) {
      result.files -= folder.files;
      result.bytes -= folder.bytes;
    }
  }
  return result;
}

// Fewer batches wait on a slow connection, so chats and Cancel aren't stuck behind them.
const FAST_BATCH_MS = 1_500;
const SLOW_BATCH_MS = 3_000;

// Keep a bounded number of batches in flight: waiting for each one makes the distance between the
// machines, not the connection, decide the speed. Never put payloads in the query cache,
// telemetry or component state. Cancellation ends at the atomic publish step.
export async function moveProjectToMachine(input: {
  source: EnvironmentId;
  target: EnvironmentId;
  path: string;
  scan: ProjectScan;
  skip: string[];
  signal: AbortSignal;
  progress: (counts: Counts, total: Counts) => void;
  publishing: () => void;
}) {
  const { source, target, path, scan, skip, signal } = input;
  signal.throwIfAborted();
  let total = includedCounts(scan, skip);
  const { id, window: targetWindow = 1 } = await request<{ id: string; window?: number }>(
    target,
    "filesystem.transfer.begin",
    { path, total, mode: scan.mode },
  );
  const maxWindow = Math.min(scan.window ?? 1, targetWindow);
  let window = Math.min(2, maxWindow);
  // Batches asked for, and the ones the target has applied in order.
  let asked = 0;
  let applied = 0;
  let sourceDone = false;
  let settled = false;
  let shown: Counts = { files: 0, bytes: 0 };

  const copyBatch = async (options: object = {}) => {
    asked += 1;
    const startedAt = performance.now();
    const batch = await request<Batch | { end: true }>(source, "filesystem.transfer.read", {
      id: scan.id,
      ...options,
    });
    if ("end" in batch) {
      sourceDone = true;
      return;
    }
    sourceDone ||= batch.done;
    signal.throwIfAborted();
    const { next, ...counts } = await request<Counts & { next?: number }>(
      target,
      "filesystem.transfer.write",
      { id, batch },
    );
    // Another batch failed meanwhile, and the form already shows that.
    if (settled) return;
    applied = Math.max(applied, next ?? asked);
    // Replies can overtake each other.
    if (counts.files + counts.bytes >= shown.files + shown.bytes) {
      shown = counts;
      input.progress(counts, total);
    }
    const elapsed = performance.now() - startedAt;
    if (elapsed < FAST_BATCH_MS) window = Math.min(window + 1, maxWindow);
    else if (elapsed > SLOW_BATCH_MS) window = Math.max(window - 1, 1);
  };

  let committed = false;
  try {
    // The source has to know what to skip before any other read.
    await copyBatch({ skip, ...(maxWindow > 1 ? { resend: true } : {}) });
    while (true) {
      const active = new Set<Promise<void>>();
      while (!sourceDone || active.size > 0) {
        signal.throwIfAborted();
        // The target holds batches that arrive early, so never run further ahead than it allows.
        while (!sourceDone && active.size < window && asked - applied < maxWindow) {
          const copying: Promise<void> = copyBatch().finally(() => active.delete(copying));
          active.add(copying);
        }
        await Promise.race(active);
      }
      signal.throwIfAborted();
      const check = await request<{ checksum: string } | { changed: Amendment }>(
        source,
        "filesystem.transfer.check",
        { id: scan.id },
      );
      signal.throwIfAborted();
      if ("changed" in check) {
        total = check.changed.total;
        shown = await request<Counts>(target, "filesystem.transfer.amend", {
          id,
          changed: check.changed,
        });
        input.progress(shown, total);
        asked = applied;
        sourceDone = false;
        continue;
      }
      const { checksum } = check;
      input.publishing();
      const result = await request<{ root: string; checksum: string }>(
        target,
        "filesystem.transfer.commit",
        { id, checksum },
      );
      committed = true;
      return result;
    }
  } finally {
    settled = true;
    if (!committed) await request(target, "filesystem.transfer.cancel", { id }).catch(() => {});
  }
}

export function trashOriginal(source: EnvironmentId, id: string, checksum: string) {
  return request(source, "filesystem.transfer.trash", { id, checksum, confirmed: true });
}
