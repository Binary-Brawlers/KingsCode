export const THREAD_SNAPSHOT_IDLE_TTL_MS = 60_000;

// The TTL bounds age, but a rapid sequence of visits could retain every
// projection opened in the last minute. Only unmounted slots share this cap.
// The live scope owns persistence independently of this in-memory copy.
export function createIdleThreadRetention<T>(maxIdle: () => number) {
  const idle = new Set<() => void>();
  function trim(limit = maxIdle()) {
    for (const evict of idle) {
      if (idle.size <= limit) break;
      evict();
    }
  }
  function createSlot() {
    let value: T | undefined;
    let evicted = false;
    const evict = () => {
      idle.delete(evict);
      evicted = true;
      value = undefined;
    };
    return {
      owner: undefined as object | undefined,
      get snapshot() {
        return value;
      },
      set snapshot(next: T | undefined) {
        // A final persistence write can complete after the slot was released.
        if (!evicted) value = next;
      },
      activate() {
        evicted = false;
        idle.delete(evict);
      },
      deactivate() {
        if (evicted) return;
        idle.add(evict);
        trim();
      },
      evict,
    };
  }
  return { createSlot, trim: () => trim(), clear: () => trim(0) };
}
