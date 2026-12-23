// Holds the offline cache table in memory and counts the bytes written to it.
type Row = Record<string, any>;
const rows = new Map<string, Row>();

export const databaseWork = { writes: 0, bytesWritten: 0 };

const keyOf = (environmentId: string, threadId: string) => `${environmentId}\n${threadId}`;
const present = (row: Row) => ({
  environmentId: row.environmentId,
  threadId: row.threadId,
  version: row.version,
  payload: row.payload,
  updatedAtMs: row.updatedAtMs,
  openedAtMs: row.openedAtMs,
});

/** Runs exactly the statements `offlineCache.ts` issues. */
export async function openSimulatedDatabase() {
  return {
    execAsync: async () => {},
    closeAsync: async () => {},
    async runAsync(sql: string, ...values: any[]) {
      const statement = sql.trim();
      if (statement.startsWith("INSERT")) {
        const [environmentId, threadId, version, updatedAtMs, openedAtMs, payload] = values;
        databaseWork.writes += 1;
        databaseWork.bytesWritten += payload.length;
        rows.set(keyOf(environmentId, threadId), {
          environmentId,
          threadId,
          version,
          updatedAtMs,
          openedAtMs,
          payload,
        });
      } else if (statement.startsWith("DELETE") && values.length === 2) {
        rows.delete(keyOf(values[0], values[1]));
      }
    },
    async getAllAsync(sql: string) {
      const wantsShells = sql.includes("thread_id = ?");
      return [...rows.values()].filter((row) => (row.threadId === "") === wantsShells).map(present);
    },
    async getFirstAsync(_sql: string, environmentId: string, threadId: string) {
      const row = rows.get(keyOf(environmentId, threadId));
      return row ? present(row) : null;
    },
    withTransactionAsync: async (task: () => Promise<void>) => task(),
  };
}
