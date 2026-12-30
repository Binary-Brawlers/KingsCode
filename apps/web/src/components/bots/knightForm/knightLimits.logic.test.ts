import type { BotTools } from "@kingscode/protocol";
import { describe, expect, it } from "vite-plus/test";

import {
  changedLimits,
  choosesNoProject,
  limitedProjects,
  limitedTools,
  limitsLine,
  newKnightLimits,
} from "./knightLimits.logic";

const say = (text: string, values?: Record<string, unknown>) =>
  text.replace(/\{(\w+)\}/g, (_, key: string) => String(values?.[key]));
const line = (...args: Parameters<typeof limitsLine>) => limitsLine(...args);
const NEW = newKnightLimits("approval-required");

describe("a knight's limits", () => {
  it("starts with every project, so it can be called from any of them", () => {
    expect(limitedProjects(NEW)).toEqual([]);
    expect(choosesNoProject(NEW)).toBe(false);
  });

  it("refuses 'only some' with none chosen, which would be saved as all of them", () => {
    const none = { ...NEW, scope: "some", projectIds: [] } as const;
    expect(choosesNoProject(none)).toBe(true);
    expect(limitedProjects({ ...none, projectIds: ["a"] })).toEqual(["a"]);
    // Going back to every project forgets the choice when it is saved.
    expect(limitedProjects({ ...NEW, projectIds: ["a"] })).toEqual([]);
  });

  it("changes only the tools it shows", () => {
    const tools = {
      github: { read: false, write: false },
      code: { workers: true },
      mcpServers: ["mine"],
      hostMcpServers: true,
      network: false,
    } as unknown as BotTools;
    expect(limitedTools(tools, { ...NEW, network: false, githubWrite: true })).toEqual({
      ...tools,
      github: { read: true, write: true },
    });
  });

  it("saves only the limits that changed", () => {
    const bot = { tools: { github: { read: true, write: false }, network: true } as BotTools };
    expect(changedLimits(bot, NEW, NEW)).toEqual({});
    expect(changedLimits(bot, NEW, { ...NEW, runtimeMode: "full-access" })).toEqual({
      runtimeMode: "full-access",
    });
    expect(Object.keys(changedLimits(bot, NEW, { ...NEW, network: false }))).toEqual(["tools"]);
    const some = { ...NEW, scope: "some", projectIds: ["a"] } as const;
    expect(changedLimits(bot, some, { ...some, scope: "all" })).toEqual({ projectIds: [] });
  });

  it("says what it may reach", () => {
    const resolve = say as unknown as Parameters<typeof limitsLine>[2];
    const text = line(NEW, null, resolve);
    expect(text.split(", ")).toHaveLength(4);
  });
});
