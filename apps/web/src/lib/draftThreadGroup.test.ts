import { EnvironmentId, type ThreadGroup } from "@kingscode/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const entities = vi.hoisted(() => ({
  groupsEnabled: true,
  threadGroups: [] as Array<ThreadGroup | undefined>,
}));

vi.mock("../state/entities", () => ({
  readEnvironmentThreadGroupsEnabled: () => entities.groupsEnabled,
  readThreadShells: () => entities.threadGroups.map((group) => ({ group })),
}));

import { draftSendGroup } from "./draftThreadGroup";

const environmentId = EnvironmentId.make("secondary");
const draftGroup: ThreadGroup = { id: "alpha", name: "Alpha" };
const icon = { kind: "emoji" as const, emoji: "🚀" };

beforeEach(() => {
  entities.groupsEnabled = true;
  entities.threadGroups = [];
});

describe("draftSendGroup", () => {
  it("returns undefined when the draft has no group", () => {
    expect(draftSendGroup(undefined, environmentId)).toBeUndefined();
  });

  it("returns undefined when Thread groups is off on the target machine", () => {
    entities.groupsEnabled = false;
    entities.threadGroups = [draftGroup];
    expect(draftSendGroup(draftGroup, environmentId)).toBeUndefined();
  });

  it("uses the current name of a live member when the group was renamed", () => {
    entities.threadGroups = [{ id: "alpha", name: "Renamed" }];
    expect(draftSendGroup(draftGroup, environmentId)).toEqual({ id: "alpha", name: "Renamed" });
  });

  it("prefers a live member copy that carries an icon", () => {
    const withIcon: ThreadGroup = { id: "alpha", name: "Alpha", icon };
    entities.threadGroups = [{ id: "alpha", name: "Plain" }, withIcon];
    expect(draftSendGroup(draftGroup, environmentId)).toBe(withIcon);
  });

  it("falls back to the stored draft group when no live member exists", () => {
    entities.threadGroups = [{ id: "other", name: "Other" }, undefined];
    expect(draftSendGroup(draftGroup, environmentId)).toBe(draftGroup);
  });
});
