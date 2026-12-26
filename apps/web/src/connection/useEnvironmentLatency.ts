import { getEnvironmentLatency, subscribeEnvironmentLatency } from "@kingscode/client/daemonClient";
import type { EnvironmentId } from "@kingscode/contracts";
import { useCallback, useSyncExternalStore } from "react";

export function useEnvironmentLatency(environmentId: EnvironmentId): number | null {
  return useSyncExternalStore(
    useCallback(
      (notify: () => void) => subscribeEnvironmentLatency(environmentId, notify),
      [environmentId],
    ),
    () => getEnvironmentLatency(environmentId),
    () => null,
  );
}
