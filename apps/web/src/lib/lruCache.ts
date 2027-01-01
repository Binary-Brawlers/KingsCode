interface CacheEntry<T> {
  value: T;
  approximateSize: number;
}

export class LRUCache<T> {
  private cache = new Map<string, CacheEntry<T>>();
  private totalSize = 0;

  constructor(
    private maxEntries: number,
    private maxMemoryBytes: number,
  ) {}

  peek(key: string): T | null {
    return this.cache.get(key)?.value ?? null;
  }

  get(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) {
      return null;
    }

    this.promote(key, entry);
    return entry.value;
  }

  set(key: string, value: T, approximateSize: number): void {
    const existing = this.cache.get(key);
    if (existing) {
      this.totalSize -= existing.approximateSize;
      this.cache.delete(key);
    }

    // An oversized replacement invalidates its old value without displacing other keys.
    if (this.maxEntries < 1 || approximateSize > this.maxMemoryBytes) return;
    this.evictIfNeeded(approximateSize, 1);
    this.cache.set(key, { value, approximateSize });
    this.totalSize += approximateSize;
  }

  setLimits(bytes: number, entries = this.maxEntries): void {
    this.maxEntries = entries;
    this.maxMemoryBytes = bytes;
    this.evictIfNeeded(0, 0);
  }

  clear(): void {
    this.cache.clear();
    this.totalSize = 0;
  }

  private promote(key: string, entry: CacheEntry<T>): void {
    this.cache.delete(key);
    this.cache.set(key, entry);
  }

  private evictIfNeeded(incomingSize: number, incomingEntries: number): void {
    while (
      (this.cache.size + incomingEntries > this.maxEntries ||
        this.totalSize + incomingSize > this.maxMemoryBytes) &&
      this.cache.size > 0
    ) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }

      const oldestEntry = this.cache.get(oldestKey);
      if (oldestEntry) {
        this.totalSize -= oldestEntry.approximateSize;
      }
      this.cache.delete(oldestKey);
    }
  }
}
