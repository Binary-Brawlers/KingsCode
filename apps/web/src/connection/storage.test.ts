import {
  ConnectionTransientError,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadDetailSnapshot,
} from "@t3tools/contracts";
import {
  ConnectionCatalogDocument,
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  Persistence,
  StoredOrchestrationThreadSnapshot,
} from "@t3tools/client-runtime/platform";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { afterEach, vi } from "vite-plus/test";

import * as ConnectionStorage from "./storage";

const emptyCatalog = {
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [],
} as const;
const decodeCatalog = Schema.decodeUnknownSync(Schema.fromJsonString(ConnectionCatalogDocument));
const encodeCatalog = Schema.encodeSync(Schema.fromJsonString(ConnectionCatalogDocument));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ConnectionStorage.makeCatalogStore", () => {
  it.effect("quarantines malformed catalogs and starts from an empty document", () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const quarantined: string[] = [];
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed("{not-json"),
        write: (raw) => Effect.sync(() => writes.push(raw)),
        quarantine: (raw) => Effect.sync(() => quarantined.push(raw)),
      });

      expect(yield* store.read).toEqual(emptyCatalog);
      expect(quarantined).toEqual(["{not-json"]);
      expect(writes).toHaveLength(1);
      expect(decodeCatalog(writes[0]!)).toEqual(emptyCatalog);
    }),
  );

  it.effect("does not hide catalog read failures", () =>
    Effect.gen(function* () {
      const failure = new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "permission denied",
      });
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.fail(failure),
        write: () => Effect.void,
      });

      expect(yield* Effect.flip(store.read)).toBe(failure);
    }),
  );
});

const fixedHandle = (database: IDBDatabase) => ({
  get: Effect.succeed(database),
  invalidate: () => Effect.void,
});

describe("ConnectionStorage.makeCatalogBackend", () => {
  it.effect("fails IndexedDB writes whose commit aborts", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const transaction = Object.assign(new EventTarget(), {
        error: null as DOMException | null,
        objectStore: () => ({
          put: () => {
            // A failed commit aborts the transaction without an "error" event.
            queueMicrotask(() => {
              transaction.error = new DOMException("Quota exceeded", "QuotaExceededError");
              transaction.dispatchEvent(new Event("abort"));
            });
          },
        }),
      });
      const backend = ConnectionStorage.makeCatalogBackend(
        fixedHandle({ transaction: () => transaction } as unknown as IDBDatabase),
      );

      const error = yield* backend.write("{}").pipe(Effect.flip);

      expect(error.message).toContain("QuotaExceededError");
    }),
  );
});

describe("IndexedDB connection recovery", () => {
  it.effect("reopens after a forced close and finalizes the current connection", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const makeDatabase = () =>
        Object.assign(new EventTarget(), {
          close: vi.fn(),
          transaction: () => ({
            objectStore: () => ({
              get: () => {
                const request = Object.assign(new EventTarget(), {
                  result: undefined,
                  error: null,
                });
                queueMicrotask(() => request.dispatchEvent(new Event("success")));
                return request;
              },
            }),
          }),
        }) as unknown as IDBDatabase;
      const first = makeDatabase();
      const second = makeDatabase();
      const databases = [first, second];
      let openCount = 0;
      const open = vi.fn(() => {
        const request = Object.assign(new EventTarget(), {
          result: databases[openCount++],
          error: null,
        });
        queueMicrotask(() => request.dispatchEvent(new Event("success")));
        return request;
      });
      vi.stubGlobal("indexedDB", { open });

      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const environmentId = EnvironmentId.make("env");
        const threadId = ThreadId.make("thread");
        expect(Option.isNone(yield* cache.loadThread(environmentId, threadId))).toBe(true);
        expect(open).toHaveBeenCalledTimes(1);

        first.dispatchEvent(new Event("close"));
        const recovered = yield* Effect.all(
          [cache.loadThread(environmentId, threadId), cache.loadThread(environmentId, threadId)],
          { concurrency: 2 },
        );
        expect(recovered.every(Option.isNone)).toBe(true);
        expect(open).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(ConnectionStorage.layer));

      expect(first.close).not.toHaveBeenCalled();
      expect(second.close).toHaveBeenCalledOnce();
    }),
  );
});

describe("IndexedDB connection closed without a close event", () => {
  it.effect("reopens and retries the failing operation once", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const closing = Object.assign(new EventTarget(), {
        close: vi.fn(),
        transaction: () => {
          // Chromium force-closed this connection; this tab never saw "close".
          throw new DOMException("The database connection is closing.", "InvalidStateError");
        },
      }) as unknown as IDBDatabase;
      const fresh = Object.assign(new EventTarget(), {
        close: vi.fn(),
        transaction: () => ({
          objectStore: () => ({
            get: () => {
              const request = Object.assign(new EventTarget(), { result: undefined, error: null });
              queueMicrotask(() => request.dispatchEvent(new Event("success")));
              return request;
            },
          }),
        }),
      }) as unknown as IDBDatabase;
      const databases = [closing, fresh];
      let openCount = 0;
      const open = vi.fn(() => {
        const request = Object.assign(new EventTarget(), {
          result: databases[openCount++],
          error: null,
        });
        queueMicrotask(() => request.dispatchEvent(new Event("success")));
        return request;
      });
      vi.stubGlobal("indexedDB", { open });

      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const loaded = yield* cache.loadThread(EnvironmentId.make("env"), ThreadId.make("thread"));
        expect(Option.isNone(loaded)).toBe(true);
        expect(open).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(ConnectionStorage.layer));
    }),
  );
});

const encodeStoredThreadSnapshot = Schema.encodeSync(
  Schema.fromJsonString(StoredOrchestrationThreadSnapshot),
);
const sampleTimestamp = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");

function makeThreadSnapshot(
  threadId: ThreadId,
  title = "Thread",
): OrchestrationV2ThreadDetailSnapshot {
  const projectId = ProjectId.make("project-v2");
  const providerInstanceId = ProviderInstanceId.make("codex");
  return {
    snapshotSequence: 1,
    historyCursor: null,
    hasMoreHistory: false,
    projection: {
      thread: {
        id: threadId,
        projectId,
        title,
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: sampleTimestamp,
        updatedAt: sampleTimestamp,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      runs: [],
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      messages: [],
      plans: [],
      turnItems: [],
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: [],
      updatedAt: sampleTimestamp,
    },
  };
}

function compareIdbKeys(left: IDBValidKey, right: IDBValidKey): number {
  const rank = (key: IDBValidKey) => (typeof key === "number" ? 0 : typeof key === "string" ? 1 : 2);
  const leftRank = rank(left);
  const rightRank = rank(right);
  if (leftRank !== rightRank) return leftRank - rightRank;
  if (typeof left === "number" && typeof right === "number") return left - right;
  if (typeof left === "string" && typeof right === "string") {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  const leftArray = left as ReadonlyArray<IDBValidKey>;
  const rightArray = right as ReadonlyArray<IDBValidKey>;
  const shared = Math.min(leftArray.length, rightArray.length);
  for (let index = 0; index < shared; index += 1) {
    const diff = compareIdbKeys(leftArray[index]!, rightArray[index]!);
    if (diff !== 0) return diff;
  }
  return leftArray.length - rightArray.length;
}

function extractCompoundKey(value: unknown, keyPath: ReadonlyArray<string>): IDBValidKey | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const parts: IDBValidKey[] = [];
  for (const field of keyPath) {
    const part = record[field];
    if (typeof part !== "string" && typeof part !== "number") return null;
    parts.push(part);
  }
  return parts;
}

interface FakeKeyRange {
  readonly lower: IDBValidKey;
  readonly upper: IDBValidKey;
}

function inFakeRange(key: IDBValidKey, range: FakeKeyRange): boolean {
  return compareIdbKeys(key, range.lower) >= 0 && compareIdbKeys(key, range.upper) <= 0;
}

interface FakeStoreState {
  readonly rows: Map<IDBValidKey, unknown>;
  readonly indexes: Map<string, ReadonlyArray<string>>;
}

function installFakeIndexedDb(options?: {
  readonly initialVersion?: number;
  readonly seed?: (stores: Map<string, FakeStoreState>) => void;
}) {
  const stores = new Map<string, FakeStoreState>();
  options?.seed?.(stores);
  let version = options?.initialVersion ?? 0;

  vi.stubGlobal("window", {});
  vi.stubGlobal("IDBKeyRange", {
    bound: (lower: IDBValidKey, upper: IDBValidKey): FakeKeyRange => ({ lower, upper }),
  });

  const makeStoreNames = () => ({
    contains: (name: string) => stores.has(name),
  });

  const makeObjectStore = (
    name: string,
    schedule: (work: () => void) => void,
    inUpgrade: boolean,
  ): IDBObjectStore => {
    const state = stores.get(name)!;
    const makeRequest = <T>(result: T) =>
      Object.assign(new EventTarget(), { result, error: null as DOMException | null });
    return {
      indexNames: { contains: (indexName: string) => state.indexes.has(indexName) },
      createIndex: (indexName: string, keyPath: string | ReadonlyArray<string>) => {
        if (!inUpgrade) {
          throw new Error("createIndex outside upgradeneeded");
        }
        state.indexes.set(indexName, Array.isArray(keyPath) ? keyPath : [keyPath]);
        return {} as IDBIndex;
      },
      get: (key: IDBValidKey) => {
        const request = makeRequest<unknown>(undefined);
        schedule(() => {
          request.result = state.rows.get(key);
          request.dispatchEvent(new Event("success"));
        });
        return request as unknown as IDBRequest;
      },
      put: (value: unknown, key: IDBValidKey) => {
        const request = makeRequest<IDBValidKey>(key);
        schedule(() => {
          state.rows.set(key, value);
          request.dispatchEvent(new Event("success"));
        });
        return request as unknown as IDBRequest;
      },
      delete: (key: IDBValidKey) => {
        const request = makeRequest<undefined>(undefined);
        schedule(() => {
          state.rows.delete(key);
          request.dispatchEvent(new Event("success"));
        });
        return request as unknown as IDBRequest;
      },
      openCursor: (range: FakeKeyRange) => {
        const request = makeRequest<IDBCursorWithValue | null>(null);
        schedule(() => {
          const keys = [...state.rows.keys()]
            .filter((key) => inFakeRange(key, range))
            .sort(compareIdbKeys);
          let position = 0;
          const step = () => {
            if (position >= keys.length) {
              request.result = null;
              request.dispatchEvent(new Event("success"));
              return;
            }
            const key = keys[position++]!;
            request.result = {
              key,
              primaryKey: key,
              value: state.rows.get(key),
              delete: () => {
                state.rows.delete(key);
              },
              continue: () => {
                schedule(step);
              },
            } as unknown as IDBCursorWithValue;
            request.dispatchEvent(new Event("success"));
          };
          step();
        });
        return request as unknown as IDBRequest;
      },
      index: (indexName: string) => {
        const keyPath = state.indexes.get(indexName);
        if (!keyPath) {
          throw new Error(`Missing index ${indexName}`);
        }
        return {
          openKeyCursor: (range: FakeKeyRange, direction?: IDBCursorDirection) => {
            const request = makeRequest<IDBCursor | null>(null);
            schedule(() => {
              const entries = [...state.rows.entries()]
                .map(([primaryKey, value]) => ({
                  primaryKey,
                  key: extractCompoundKey(value, keyPath),
                }))
                .filter(
                  (entry): entry is { primaryKey: IDBValidKey; key: IDBValidKey } =>
                    entry.key !== null && inFakeRange(entry.key, range),
                )
                .sort((left, right) => {
                  const diff = compareIdbKeys(left.key, right.key);
                  const ordered = diff !== 0 ? diff : compareIdbKeys(left.primaryKey, right.primaryKey);
                  return direction === "prev" ? -ordered : ordered;
                });
              let position = 0;
              const step = () => {
                if (position >= entries.length) {
                  request.result = null;
                  request.dispatchEvent(new Event("success"));
                  return;
                }
                const entry = entries[position++]!;
                request.result = {
                  key: entry.key,
                  primaryKey: entry.primaryKey,
                  continue: () => {
                    schedule(step);
                  },
                } as unknown as IDBCursor;
                request.dispatchEvent(new Event("success"));
              };
              step();
            });
            return request as unknown as IDBRequest;
          },
        } as unknown as IDBIndex;
      },
    } as unknown as IDBObjectStore;
  };

  const makeDatabase = () =>
    Object.assign(new EventTarget(), {
      close: vi.fn(),
      get objectStoreNames() {
        return makeStoreNames();
      },
      createObjectStore: (name: string) => {
        stores.set(name, { rows: new Map(), indexes: new Map() });
        return makeObjectStore(name, () => {}, true);
      },
      transaction: (storeName: string, mode: IDBTransactionMode) => {
        const transaction = Object.assign(new EventTarget(), {
          error: null as DOMException | null,
          objectStore: (name: string) => makeObjectStore(name, schedule, false),
        });
        let pending = 0;
        let completed = false;
        const queue: Array<() => void> = [];
        let flushing = false;
        const drain = () => {
          if (flushing) return;
          flushing = true;
          while (queue.length > 0) {
            const work = queue.shift()!;
            pending -= 1;
            work();
          }
          flushing = false;
          if (pending === 0 && !completed && mode === "readwrite") {
            completed = true;
            transaction.dispatchEvent(new Event("complete"));
          }
        };
        const schedule = (work: () => void) => {
          pending += 1;
          queue.push(work);
          queueMicrotask(drain);
        };
        // Ensure a transaction that enqueues no requests still completes cleanly.
        void storeName;
        if (mode === "readwrite") {
          queueMicrotask(() => {
            if (pending === 0 && !completed) {
              completed = true;
              transaction.dispatchEvent(new Event("complete"));
            }
          });
        }
        return transaction as unknown as IDBTransaction;
      },
    }) as unknown as IDBDatabase;

  const open = vi.fn((_name: string, nextVersion?: number) => {
    const database = makeDatabase();
    const request = Object.assign(new EventTarget(), {
      result: database,
      error: null as DOMException | null,
      transaction: {
        objectStore: (name: string) => makeObjectStore(name, () => {}, true),
      } as unknown as IDBTransaction,
    });
    queueMicrotask(() => {
      if (nextVersion !== undefined && nextVersion > version) {
        version = nextVersion;
        request.dispatchEvent(new Event("upgradeneeded"));
      }
      request.dispatchEvent(new Event("success"));
    });
    return request as unknown as IDBOpenDBRequest;
  });

  vi.stubGlobal("indexedDB", { open });
  return { stores, open };
}

describe("IndexedDB thread cache LRU eviction", () => {
  it.effect(
    "evicts oldest threads beyond 64 rows per environment while keeping other environments",
    () => {
      const { stores } = installFakeIndexedDb();
      return Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const envA = EnvironmentId.make("env-a");
        const envB = EnvironmentId.make("env-b");
        const envBThread = ThreadId.make("other-env-thread");

        yield* cache.saveThread(envB, makeThreadSnapshot(envBThread));
        for (let index = 0; index < 70; index += 1) {
          yield* TestClock.adjust("1 millis");
          yield* cache.saveThread(envA, makeThreadSnapshot(ThreadId.make(`thread-${index}`)));
        }

        const threadRows = stores.get("thread")!.rows;
        const envAKeys = [...threadRows.keys()].filter(
          (key) => typeof key === "string" && key.startsWith("env-a:"),
        );
        expect(envAKeys).toHaveLength(64);
        expect(Option.isNone(yield* cache.loadThread(envA, ThreadId.make("thread-0")))).toBe(true);
        expect(Option.isNone(yield* cache.loadThread(envA, ThreadId.make("thread-5")))).toBe(true);
        expect(Option.isSome(yield* cache.loadThread(envA, ThreadId.make("thread-6")))).toBe(true);
        expect(Option.isSome(yield* cache.loadThread(envA, ThreadId.make("thread-69")))).toBe(true);
        expect(Option.isSome(yield* cache.loadThread(envB, envBThread))).toBe(true);
      }).pipe(Effect.provide(ConnectionStorage.layer));
    },
  );

  it.effect("refreshes recency on stale loadThread so loaded threads survive eviction", () => {
    installFakeIndexedDb();
    return Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const env = EnvironmentId.make("env-lru");

      for (let index = 0; index < 64; index += 1) {
        yield* TestClock.adjust("1 millis");
        yield* cache.saveThread(env, makeThreadSnapshot(ThreadId.make(`thread-${index}`)));
      }

      // Advance past THREAD_TOUCH_INTERVAL_MS so loading thread-0 refreshes its LRU timestamp.
      yield* TestClock.adjust("60 seconds");
      const loaded = yield* cache.loadThread(env, ThreadId.make("thread-0"));
      expect(Option.isSome(loaded)).toBe(true);
      if (Option.isSome(loaded)) {
        expect(DateTime.toEpochMillis(loaded.value.projection.thread.createdAt)).toBe(
          DateTime.toEpochMillis(sampleTimestamp),
        );
      }

      yield* TestClock.adjust("1 millis");
      yield* cache.saveThread(env, makeThreadSnapshot(ThreadId.make("thread-64")));

      expect(Option.isSome(yield* cache.loadThread(env, ThreadId.make("thread-0")))).toBe(true);
      expect(Option.isNone(yield* cache.loadThread(env, ThreadId.make("thread-1")))).toBe(true);
      expect(Option.isSome(yield* cache.loadThread(env, ThreadId.make("thread-64")))).toBe(true);
    }).pipe(Effect.provide(ConnectionStorage.layer));
  });

  it.effect("evicts oldest threads when an environment exceeds 32 MiB", () => {
    const { stores } = installFakeIndexedDb();
    return Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const env = EnvironmentId.make("env-bytes");
      const largeTitle = "x".repeat(3_500_000);

      for (let index = 0; index < 10; index += 1) {
        yield* TestClock.adjust("1 millis");
        yield* cache.saveThread(
          env,
          makeThreadSnapshot(ThreadId.make(`large-${index}`), largeTitle),
        );
      }

      const encoder = new TextEncoder();
      const totalBytes = [...stores.get("thread")!.rows.values()].reduce<number>(
        (sum, value) =>
          sum +
          encoder.encode(
            typeof value === "string"
              ? value
              : ((value as { payload: string }).payload ?? ""),
          ).length,
        0,
      );
      expect(totalBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
      expect(Option.isNone(yield* cache.loadThread(env, ThreadId.make("large-0")))).toBe(true);
      expect(Option.isSome(yield* cache.loadThread(env, ThreadId.make("large-9")))).toBe(true);
    }).pipe(Effect.provide(ConnectionStorage.layer));
  });

  it.effect("upgrades legacy string entries without failing and migrates them on load", () => {
    const env = EnvironmentId.make("env-legacy");
    const threadId = ThreadId.make("legacy-thread");
    const snapshot = makeThreadSnapshot(threadId, "Legacy");
    const legacyJson = encodeStoredThreadSnapshot({
      schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
      environmentId: env,
      threadId,
      snapshot,
    });
    const { stores } = installFakeIndexedDb({
      initialVersion: 5,
      seed: (initialStores) => {
        for (const name of ["catalog", "shell", "thread", "server-config", "vcs-refs"]) {
          initialStores.set(name, { rows: new Map(), indexes: new Map() });
        }
        initialStores.set("query", {
          rows: new Map(),
          indexes: new Map([["environment-updated", ["environmentId", "updatedAt", "bytes"]]]),
        });
        initialStores.get("thread")!.rows.set(`${env}:${threadId}`, legacyJson);
      },
    });
    return Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const loaded = yield* cache.loadThread(env, threadId);
      expect(Option.isSome(loaded)).toBe(true);
      if (Option.isSome(loaded)) {
        expect(loaded.value.projection.thread.id).toBe(threadId);
        expect(loaded.value.projection.thread.title).toBe("Legacy");
        expect(DateTime.toEpochMillis(loaded.value.projection.thread.createdAt)).toBe(
          DateTime.toEpochMillis(sampleTimestamp),
        );
      }

      const migrated = stores.get("thread")!.rows.get(`${env}:${threadId}`) as {
        environmentId: string;
        payload: string;
        updatedAt: number;
        bytes: number;
      };
      expect(migrated.environmentId).toBe(env);
      expect(migrated.payload).toBe(legacyJson);
      expect(migrated.bytes).toBe(new TextEncoder().encode(legacyJson).length);
      expect(stores.get("thread")!.indexes.has("environment-updated")).toBe(true);
    }).pipe(Effect.provide(ConnectionStorage.layer));
  });

  it.effect("removes individual threads and clears only the target environment", () => {
    const { stores } = installFakeIndexedDb();
    return Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const envA = EnvironmentId.make("env-clear-a");
      const envB = EnvironmentId.make("env-clear-b");
      const thread1 = ThreadId.make("thread-1");
      const thread2 = ThreadId.make("thread-2");
      const otherThread = ThreadId.make("thread-other");

      yield* cache.saveThread(envA, makeThreadSnapshot(thread1));
      yield* cache.saveThread(envA, makeThreadSnapshot(thread2));
      yield* cache.saveThread(envB, makeThreadSnapshot(otherThread));

      yield* cache.removeThread(envA, thread1);
      expect(Option.isNone(yield* cache.loadThread(envA, thread1))).toBe(true);
      expect(Option.isSome(yield* cache.loadThread(envA, thread2))).toBe(true);
      expect(Option.isSome(yield* cache.loadThread(envB, otherThread))).toBe(true);

      yield* cache.clear(envA);
      expect(Option.isNone(yield* cache.loadThread(envA, thread2))).toBe(true);
      expect(Option.isSome(yield* cache.loadThread(envB, otherThread))).toBe(true);
      expect([...stores.get("thread")!.rows.keys()]).toEqual([`${envB}:${otherThread}`]);
    }).pipe(Effect.provide(ConnectionStorage.layer));
  });
});

describe("browser GitHub routing permissions", () => {
  it.effect("revokes across runtimes before storage events and resists stale catalog writes", () =>
    Effect.gen(function* () {
      const values = new Map<string, string>();
      const localStorage: Storage = {
        get length() {
          return values.size;
        },
        key: (index) => [...values.keys()][index] ?? null,
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
          values.set(key, value);
        },
        removeItem: (key) => {
          values.delete(key);
        },
        clear: () => {
          values.clear();
        },
      };
      const firstBrowser = Object.assign(new EventTarget(), { localStorage });
      const secondBrowser = Object.assign(new EventTarget(), { localStorage });
      const first = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser);
      const second = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(secondBrowser);
      const entry = {
        target: new PrimaryConnectionTarget({
          environmentId: EnvironmentId.make("first"),
          label: "First",
          httpBaseUrl: "http://localhost:3000",
          wsBaseUrl: "ws://localhost:3000",
        }),
        profile: Option.none(),
        enabled: true,
      };
      const other = {
        ...entry,
        target: new PrimaryConnectionTarget({
          ...entry.target,
          environmentId: EnvironmentId.make("second"),
        }),
      };
      expect(yield* first.get(entry)).toBe("off");
      yield* first.set(entry, "read-write");
      expect(yield* second.get(entry)).toBe("read-write");
      const oldPermissions = Option.getOrThrow(yield* Stream.runHead(first.changes));
      const staleCatalog = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed(
          encodeCatalog({ ...emptyCatalog, githubRoutingPermissions: oldPermissions }),
        ),
        write: () => Effect.void,
      });
      yield* staleCatalog.read;
      const listening = yield* Deferred.make<void>();
      const revoked = yield* Deferred.make<void>();
      yield* second.changes.pipe(
        Stream.runForEach((permissions) =>
          Deferred.succeed(permissions.length > 0 ? listening : revoked, undefined),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(listening);

      yield* first.set(entry, "off");
      expect(yield* second.get(entry)).toBe("off");
      secondBrowser.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
      yield* Deferred.await(revoked);
      yield* second.set(other, "read");
      yield* staleCatalog.update((document) => ({ ...document, accountId: "updated" }));
      expect(yield* second.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      expect(
        yield* ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser).get(entry),
      ).toBe("off");

      yield* first.set(entry, "read-write");
      yield* second.forget(entry.target.environmentId);
      expect(yield* first.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      vi.spyOn(localStorage, "setItem").mockImplementation(() => {
        throw new Error("Storage unavailable");
      });
      expect(yield* first.set(entry, "read-write").pipe(Effect.flip)).toBeInstanceOf(
        ConnectionTransientError,
      );
      expect(yield* second.get(entry)).toBe("off");
    }),
  );
});
