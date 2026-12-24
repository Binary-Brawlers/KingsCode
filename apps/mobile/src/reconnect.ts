const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

export type ConnectionStatus =
  | "connecting"
  | "connected"
  | "waiting"
  | "offline"
  | "paused"
  | "auth rejected";

/** Connections can run only in the foreground and with a network. Unknown reachability is usable. */
export function getConnectionAvailability(isActive: boolean, isConnected: boolean | undefined) {
  if (!isActive) return "paused";
  if (isConnected === false) return "offline";
  return "ready";
}

/**
 * How long a backgrounded app keeps its connection. It stays below the daemon client's 15-second
 * silence limit, so a kept connection is still trusted when the app returns.
 */
export const BACKGROUND_GRACE_MS = 10_000;

/**
 * Reports changes to whether connections should run, from the app's lifecycle states. Leaving briefly keeps them:
 * iOS reports `inactive` for Control Center, the app switcher and system prompts, and a quick visit
 * to another app returns within the grace period.
 */
export function trackConnectionActivity(
  isInitiallyActive: boolean,
  onChange: (isActive: boolean) => void,
) {
  let isActive = isInitiallyActive;
  let backgroundedAtMs = 0;
  let pauseTimer: ReturnType<typeof setTimeout> | undefined;

  function pause() {
    pauseTimer = undefined;
    isActive = false;
    onChange(false);
  }

  function stop() {
    clearTimeout(pauseTimer);
    pauseTimer = undefined;
  }

  return {
    update(state: string) {
      if (state === "background") {
        if (!isActive || pauseTimer !== undefined) return;
        backgroundedAtMs = Date.now();
        pauseTimer = setTimeout(pause, BACKGROUND_GRACE_MS);
      } else if (state === "active") {
        // iOS suspends timers with the app, so an overdue pause can still be waiting here.
        const isOverdue =
          pauseTimer !== undefined && Date.now() - backgroundedAtMs >= BACKGROUND_GRACE_MS;
        stop();
        if (isOverdue) pause();
        if (isActive) return;
        isActive = true;
        onChange(true);
      }
    },
    stop,
  };
}

/** Retries transient failures with a capped exponential delay. An exhausted auth cycle requires repair. */
export function getRetryDelayMs(failedCycles: number, hasRetryableFailure: boolean): number | null {
  if (!hasRetryableFailure) return null;
  return Math.min(INITIAL_RETRY_MS * 2 ** failedCycles, MAX_RETRY_MS);
}

/** Gives other routes a chance after a live socket fails. Fresh cycles use the saved order. */
export function getRoutesAfterDisconnect(routes: readonly string[], failedRoute: string) {
  return [...routes.filter((route) => route !== failedRoute), failedRoute];
}
