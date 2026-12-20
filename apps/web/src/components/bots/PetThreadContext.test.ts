import { expect, it } from "vite-plus/test";
import { updatePetThreads, type PetThreadTarget } from "./PetThreadContext";

it("restores the updated main chat when a side pane closes", () => {
  const main: PetThreadTarget = {
    thread: { key: "main", title: "Main", mood: "idle", status: "Ready" },
    send: async () => {},
  };
  const side = { thread: { ...main.thread, key: "side" }, send: async () => {} };
  const both = updatePetThreads(updatePetThreads([], main), side);
  const changed = { ...main, thread: { ...main.thread, status: "Working" } };
  const updated = updatePetThreads(both, changed);
  expect(updated.at(-1)).toBe(side);
  expect(updatePetThreads(updated, { send: side.send, thread: null })).toEqual([changed]);
  expect(updatePetThreads(updated, { send: main.send, thread: null })).toEqual([side]);
});
