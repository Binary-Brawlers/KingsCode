import { scopeThreadRef } from "@kingscode/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@kingscode/contracts";
import { useMemo } from "react";

function toThreadRef(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): ScopedThreadRef | null {
  return environmentId !== null && threadId !== null
    ? scopeThreadRef(environmentId, threadId)
    : null;
}

/** Key by ids: streaming shell identity changes must not retrigger effects. */
export function useActiveThreadRef(
  thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId } | null | undefined,
): ScopedThreadRef | null {
  const environmentId = thread?.environmentId ?? null;
  const threadId = thread?.id ?? null;
  return useMemo(() => toThreadRef(environmentId, threadId), [environmentId, threadId]);
}
