import {
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type ServerProvider,
  type ServerProviderModel,
} from "@kingscode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type DiscordPresenceAgent,
  resolveDiscordPresenceAgent,
  summarizeDiscordPresence,
} from "./discordPresence";

function agent(
  provider: string | null,
  model: string | null = null,
  needsInput = false,
): DiscordPresenceAgent {
  return { provider, model, needsInput };
}

describe("summarizeDiscordPresence", () => {
  it.each([
    [[], null],
    [[agent("Claude", "Opus 5.6")], { details: "Working with Claude", state: "Opus 5.6" }],
    [[agent(null)], { details: "Working with an agent", state: null }],
    [
      [agent("Codex", "GPT-5.4"), agent("Claude", "Opus 5.6"), agent("Claude", "Opus 5.6")],
      { details: "2 Claude agents, 1 Codex", state: "GPT-5.4, Opus 5.6" },
    ],
    [[agent("Claude"), agent(null)], { details: "1 Claude agent, 1 other", state: null }],
    [[agent(null), agent(null)], { details: "2 agents", state: null }],
    [
      [agent("Claude", "A"), agent("Claude", "B"), agent("Claude", "C"), agent("Claude", "D")],
      { details: "4 Claude agents", state: "A, B, C +1 more" },
    ],
    [
      [agent("Claude", "Opus 5.6", true), agent("Claude", "Opus 5.6", true)],
      { details: "Waiting for input", state: "2 Claude agents" },
    ],
    [
      [agent("Claude", "Opus 5.6", true), agent("Codex", "GPT-5.4")],
      { details: "1 Claude agent, 1 Codex", state: "Opus 5.6, GPT-5.4" },
    ],
  ])("summarizes %j", (agents, expected) => {
    expect(summarizeDiscordPresence(agents)).toEqual(expected);
  });
});

describe("resolveDiscordPresenceAgent", () => {
  const instanceId = ProviderInstanceId.make("claude-acme-corp");
  const model = (slug: string, name: string, isCustom: boolean): ServerProviderModel => ({
    slug,
    name,
    isCustom,
    capabilities: null,
  });
  const provider = (driver: string): Pick<ServerProvider, "driver" | "instanceId" | "models"> => ({
    driver: ProviderDriverKind.make(driver),
    instanceId,
    models: [
      { ...model("claude-opus-5-6", "Claude Opus 5.6", false), shortName: "Opus 5.6" },
      model("acme-secret-model", "Acme Secret", true),
    ],
  });
  const threadId = ThreadId.make("thread");
  type Thread = Parameters<typeof resolveDiscordPresenceAgent>[0];
  const thread = (overrides: Partial<OrchestrationV2ThreadShell> = {}): Thread => ({
    archivedAt: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    modelSelection: { instanceId, model: "claude-opus-5-6" },
    pendingRuntimeRequest: null,
    providerInstanceId: instanceId,
    status: "running",
    ...overrides,
  });

  it("names the provider and model, not the account", () => {
    expect(resolveDiscordPresenceAgent(thread(), [provider("claudeAgent")])).toEqual(
      agent("Claude", "Opus 5.6"),
    );
  });

  it("leaves out custom models, unknown models and registry agents", () => {
    const custom = thread({ modelSelection: { instanceId, model: "acme-secret-model" } });
    const unknown = thread({ modelSelection: { instanceId, model: "acme-unlisted" } });
    expect(resolveDiscordPresenceAgent(custom, [provider("claudeAgent")])).toEqual(agent("Claude"));
    expect(resolveDiscordPresenceAgent(unknown, [provider("claudeAgent")])).toEqual(
      agent("Claude"),
    );
    expect(resolveDiscordPresenceAgent(thread(), [provider("acpRegistry")])).toEqual(agent(null));
    expect(resolveDiscordPresenceAgent(thread(), [])).toEqual(agent(null));
  });

  it("ignores stopped threads and subagents", () => {
    const subagent = thread({
      lineage: {
        rootThreadId: threadId,
        parentThreadId: threadId,
        relationshipToParent: "subagent",
      },
    });
    expect(resolveDiscordPresenceAgent(thread({ status: "idle" }), [])).toBeNull();
    expect(resolveDiscordPresenceAgent(subagent, [])).toBeNull();
  });
});
