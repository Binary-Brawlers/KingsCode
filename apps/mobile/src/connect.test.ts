import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConnectLink, ConnectMachine } from "@kingscode/client/connect";

import {
  createConnectController,
  isConnectOrigin,
  reconcileConnect,
  type ConnectDependencies,
} from "./connect.ts";
import {
  deserializeEnvironments,
  serializeEnvironments,
  type SavedEnvironment,
} from "./savedEnvironments.ts";

const link: ConnectLink = {
  origin: "https://connect.example.com",
  account: "account",
  token: "secret-token",
  key: "secret-key",
};
const origin = "https://abc.kc.invalid";
const machine: ConnectMachine = {
  environmentId: "studio",
  label: "Studio",
  kind: "desktop",
  online: true,
  route: "relay",
  httpBaseUrl: origin,
  bearer: "secret-bearer",
};
const owned: SavedEnvironment = { id: "studio", label: "Studio", routes: [origin], connect: true };
const manual: SavedEnvironment = {
  id: "studio",
  label: "My pairing",
  routes: ["https://machine.example.com"],
};
const offline: ConnectMachine = {
  environmentId: "studio",
  label: "Studio",
  kind: "desktop",
  online: false,
  route: "offline",
};

function setup(overrides: Partial<ConnectDependencies> = {}) {
  const calls: string[] = [];
  const controller = createConnectController({
    parse: (text) => {
      if (text !== "link") throw new Error(`Invalid: ${text}`);
      return link;
    },
    loadLink: async () => null,
    storeLink: async (value) => void calls.push(value ? "store" : "delete"),
    sync: async () => {
      calls.push("sync");
      return [machine];
    },
    clear: () => void calls.push("clear"),
    apply: async (machines) => void calls.push(`apply ${machines.length}`),
    ...overrides,
  });
  return { calls, controller };
}

test("persists Connect ownership only when it is set", () => {
  assert.deepEqual(deserializeEnvironments(serializeEnvironments([owned])), [owned]);
  assert.deepEqual(deserializeEnvironments(serializeEnvironments([manual])), [manual]);
  assert.equal(isConnectOrigin(new URL(origin)), true);
  assert.equal(isConnectOrigin(new URL("https://kc.invalid.example.com")), false);
});

test("adds a Connect machine only with both an endpoint and a bearer", () => {
  assert.deepEqual(reconcileConnect([], [machine, machine], new Map()), {
    saves: [{ environment: owned, credential: "secret-bearer" }],
    removed: [],
  });
  for (const partial of [
    offline,
    { ...offline, httpBaseUrl: origin },
    { ...offline, bearer: "secret-bearer" },
  ]) {
    assert.deepEqual(reconcileConnect([], [partial], new Map()), { saves: [], removed: [] });
  }
});

test("updates changed machines, keeps offline ones, and removes unlisted ones", () => {
  const credentials = new Map([["studio", "secret-bearer"]]);
  const unchanged = { saves: [], removed: [] };
  assert.deepEqual(reconcileConnect([owned], [machine], credentials), unchanged);
  assert.deepEqual(reconcileConnect([owned], [offline], credentials), unchanged);
  assert.deepEqual(reconcileConnect([owned], [{ ...machine, bearer: "next" }], credentials), {
    saves: [{ environment: owned, credential: "next" }],
    removed: [],
  });
  assert.deepEqual(reconcileConnect([owned], [], credentials), { saves: [], removed: [owned] });
});

test("never changes or removes a computer paired directly", () => {
  const unchanged = { saves: [], removed: [] };
  assert.deepEqual(reconcileConnect([manual], [machine], new Map()), unchanged);
  assert.deepEqual(reconcileConnect([manual], [], new Map()), unchanged);
});

test("stores a pasted link or paired link after it syncs and publishes no secrets", async () => {
  const { calls, controller } = setup();
  await controller.connect(" link \n");
  assert.deepEqual(calls, ["sync", "store", "apply 1"]);
  assert.equal(controller.getState().status, "linked");
  assert.equal(JSON.stringify(controller.getState()).includes("secret"), false);

  const paired = setup();
  await paired.controller.connect(link);
  assert.deepEqual(paired.calls, ["sync", "store", "apply 1"]);
  assert.equal(paired.controller.getState().status, "linked");
});

test("rejects bad links and failed first syncs without storing or quoting them", async () => {
  const invalid = setup();
  await assert.rejects(invalid.controller.connect("secret-paste"), (error: Error) => {
    assert.equal(error.message.includes("secret-paste"), false);
    return true;
  });
  assert.deepEqual(invalid.calls, []);

  const unreachable = setup({
    sync: async () => {
      throw new Error("secret-token");
    },
  });
  await assert.rejects(unreachable.controller.connect("link"), /Could not reach/);
  assert.deepEqual(unreachable.calls, ["clear"]);
});

test("does not overlap syncs and keeps machines when a sync fails", async () => {
  let started = 0;
  const waiting: ((machines: ConnectMachine[]) => void)[] = [];
  let fails = false;
  const { calls, controller } = setup({
    loadLink: async () => link,
    sync: () => {
      started += 1;
      if (fails) return Promise.reject(new Error("secret-token"));
      return new Promise((resolve) => {
        waiting.push(resolve);
      });
    },
  });
  const first = controller.sync();
  const second = controller.sync();
  while (waiting.length === 0) await Promise.resolve();
  waiting[0]?.([machine]);
  await Promise.all([first, second]);
  assert.equal(started, 1);
  assert.deepEqual(calls, ["apply 1"]);

  fails = true;
  await controller.sync();
  assert.deepEqual(calls, ["apply 1"]);
  assert.equal(controller.getState().machines.length, 1);
  assert.equal(controller.getState().error, "Could not reach KingsCode Connect.");
});

test("disconnect waits for a running sync, then removes its machines and endpoints", async () => {
  const { calls, controller } = setup({ loadLink: async () => link });
  const syncing = controller.sync();
  await controller.disconnect();
  await syncing;
  assert.deepEqual(calls, ["sync", "apply 1", "delete", "apply 0", "clear"]);
  assert.deepEqual(controller.getState().machines, []);
  await controller.sync();
  assert.equal(calls.filter((call) => call === "sync").length, 1);
});
