import type { BotRun } from "@kingscode/protocol";
import { expect, it, vi } from "vite-plus/test";

it("restores an ordered assignment after restarting without storing the brief", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  try {
    const { recordTask } = await import("./knightTasks");
    recordTask("chat", [{ id: "run", botId: "knight", subject: "private" } as BotRun], true);
    expect(storage.get("knight.tasks.chat")).not.toContain("private");
    vi.resetModules();
    const { readTasks } = await import("./knightTasks");
    expect(readTasks("chat")).toEqual([{ id: "run", members: [["knight", "run"]], ordered: true }]);
    expect(readTasks("other")).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});
