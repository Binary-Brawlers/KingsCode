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
  folders: Record<string, Counts>;
}

interface Batch {
  records: readonly unknown[];
  checksum: string;
  done: boolean;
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
    const folder = scan.folders[path];
    if (folder) {
      result.files -= folder.files;
      result.bytes -= folder.bytes;
    }
  }
  return result;
}

// Keep one bounded batch in flight. Never put payloads in the query cache,
// telemetry or component state. Cancellation ends at the atomic publish step.
export async function moveProjectToMachine(input: {
  source: EnvironmentId;
  target: EnvironmentId;
  path: string;
  scan: ProjectScan;
  skip: string[];
  signal: AbortSignal;
  progress: (counts: Counts) => void;
  publishing: () => void;
}) {
  const { source, target, path, scan, skip, signal } = input;
  signal.throwIfAborted();
  const { id } = await request<{ id: string }>(target, "filesystem.transfer.begin", {
    path,
    total: includedCounts(scan, skip),
    mode: scan.mode,
  });
  let committed = false;
  try {
    let first = true;
    while (true) {
      signal.throwIfAborted();
      const batch: Batch = await request<Batch>(source, "filesystem.transfer.read", {
        id: scan.id,
        ...(first ? { skip } : {}),
      });
      first = false;
      signal.throwIfAborted();
      const counts = await request<Counts>(target, "filesystem.transfer.write", { id, batch });
      input.progress(counts);
      signal.throwIfAborted();
      if (!batch.done) continue;
      const { checksum } = await request<{ checksum: string }>(
        source,
        "filesystem.transfer.check",
        { id: scan.id },
      );
      signal.throwIfAborted();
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
    if (!committed) await request(target, "filesystem.transfer.cancel", { id }).catch(() => {});
  }
}

export function trashOriginal(source: EnvironmentId, id: string, checksum: string) {
  return request(source, "filesystem.transfer.trash", { id, checksum, confirmed: true });
}
