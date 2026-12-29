import type { Bot } from "@kingscode/protocol";
import { describe, expect, it } from "vite-plus/test";
import {
  extractPromptModelOverrides,
  extractSummonedBots,
  matchComposerBotItems,
  type ProviderChoiceEntry,
} from "./composerBotMentions";

function makeBot(id: string, name: string, slug: string, purpose: string, paused = false): Bot {
  return {
    id,
    slug,
    name,
    purpose,
    avatar: null,
    templateId: null,
    projectIds: [],
    modelSelection: { agentId: "claude-code", instanceId: null, model: null, options: null },
    fallback: { models: [], waitForReset: true },
    runtimeMode: "auto",
    tools: {
      github: { read: true, write: false },
      code: { workers: false },
      mcpServers: [],
      hostMcpServers: false,
      network: true,
    },
    notifications: {
      taskComplete: true,
      needsYou: true,
      couldNotFinish: true,
      native: true,
      sound: true,
      tone: "chime",
    },
    limits: {
      maxConcurrentRuns: 2,
      maxRunsPerHour: 20,
      maxRuntimeSeconds: 1800,
      maxWorkersPerRun: 4,
      stopAfterConsecutiveFailures: 3,
    },
    homeThreadId: null,
    homePath: `/tmp/${slug}`,
    firstRun: false,
    paused,
    disabledReason: null,
    consecutiveFailures: 0,
    sidebarOrder: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

const researcher = makeBot("b1", "UI/UX Researcher", "ui-ux-researcher", "User research & synthesis");
const designer = makeBot("b2", "UI Designer", "ui-designer", "Visual systems and specs");
const lead = makeBot("b4", "Senior Product Designer", "senior-product-designer", "Critique and strategy");
const paused = makeBot("b3", "Paused Bot", "paused-bot", "Sleeping", true);

const providers: ReadonlyArray<ProviderChoiceEntry> = [
  {
    instanceId: "claude-code",
    displayName: "Claude",
    driverKind: "claudeAgent",
    models: [
      { slug: "claude-opus-4-5", name: "Claude Opus 4.5", shortName: "Opus 4.5" },
      { slug: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", shortName: "Sonnet 4.5" },
    ],
  },
  {
    instanceId: "codex",
    displayName: "Codex",
    driverKind: "codex",
    models: [{ slug: "gpt-5", name: "GPT-5", shortName: "GPT-5" }],
  },
  {
    instanceId: "gemini-cli",
    displayName: "Gemini",
    driverKind: "acp",
    models: [{ slug: "gemini-2.5-pro", name: "Gemini 2.5 Pro", shortName: "Gemini Pro" }],
  },
];

describe("matchComposerBotItems", () => {
  it("excludes paused agents and ranks prefix matches first", () => {
    const items = matchComposerBotItems([designer, researcher, paused], "ui");
    expect(items.map((item) => item.bot.slug)).toEqual(["ui-designer", "ui-ux-researcher"]);

    const all = matchComposerBotItems([designer, researcher, paused], "");
    expect(all.map((item) => item.bot.id)).not.toContain("b3");
  });

  it("matches by purpose", () => {
    const items = matchComposerBotItems([designer, researcher], "synthesis");
    expect(items.map((item) => item.bot.slug)).toEqual(["ui-ux-researcher"]);
  });
});

describe("extractSummonedBots", () => {
  it("extracts multiple unique agents and cleans the prompt", () => {
    const result = extractSummonedBots(
      "@ui-ux-researcher @ui-designer please map the onboarding flow and @ui-ux-researcher double-check drop-off.",
      [researcher, designer, paused],
    );
    expect(result.summoned.map((bot) => bot.slug)).toEqual(["ui-ux-researcher", "ui-designer"]);
    expect(result.cleanedPrompt).toBe("please map the onboarding flow and double-check drop-off.");
  });

  it("ignores unknown handles, emails, and paused agents", () => {
    const result = extractSummonedBots(
      "email me at hello@ui-designer.com or ask @paused-bot",
      [researcher, designer, paused],
    );
    expect(result.summoned).toEqual([]);
  });

  it("leaves file names that start like a handle alone", () => {
    const prompt = "@ui-designer.ts fix this";
    expect(extractSummonedBots(prompt, [designer])).toEqual({
      summoned: [],
      cleanedPrompt: prompt,
    });
    expect(extractSummonedBots("fix this, @ui-designer.", [designer]).summoned).toEqual([designer]);
  });

  it("keeps line breaks and indentation in the task", () => {
    const task = "review this:\n\n```py\ndef f():\n    return  1\n```\n\nand explain";
    expect(extractSummonedBots(`@ui-designer ${task}`, [designer]).cleanedPrompt).toBe(task);
    expect(extractSummonedBots(`@ui-designer\n${task}`, [designer]).cleanedPrompt).toBe(task);
    expect(extractSummonedBots(`${task} @ui-designer`, [designer]).cleanedPrompt).toBe(task);
    expect(extractSummonedBots("ask @ui-designer, please\n  now", [designer]).cleanedPrompt).toBe(
      "ask, please\n  now",
    );
  });

  it("strips inline provider/model tags when extracting summoned bots", () => {
    const result = extractSummonedBots(
      "@senior-product-designer[claude-code:claude-opus-4-5] and @ui-designer(codex:gpt-5) review onboarding",
      [lead, designer, researcher],
    );
    expect(result.summoned.map((bot) => bot.slug)).toEqual([
      "senior-product-designer",
      "ui-designer",
    ]);
    expect(result.cleanedPrompt).toBe("and review onboarding");
  });
});

describe("extractPromptModelOverrides", () => {
  it("parses inline tags with explicit provider:model syntax", () => {
    const prompt =
      "@senior-product-designer[claude-code:claude-opus-4-5] @ui-designer(codex:gpt-5) design checkout";
    const { summoned } = extractSummonedBots(prompt, [lead, designer, researcher]);
    const overrides = extractPromptModelOverrides(prompt, summoned, providers);
    expect(overrides.get("b4")).toMatchObject({
      instanceId: "claude-code",
      model: "claude-opus-4-5",
    });
    expect(overrides.get("b2")).toMatchObject({
      instanceId: "codex",
      model: "gpt-5",
    });
  });

  it("parses natural-language multi-specialist model assignments", () => {
    const prompt =
      "@senior-product-designer using Claude Opus, @ui-designer working with GPT-5, and @ui-ux-researcher on Gemini — design onboarding";
    const { summoned } = extractSummonedBots(prompt, [lead, designer, researcher]);
    const overrides = extractPromptModelOverrides(prompt, summoned, providers);
    expect(overrides.get("b4")).toMatchObject({
      instanceId: "claude-code",
      model: "claude-opus-4-5",
    });
    expect(overrides.get("b2")).toMatchObject({
      instanceId: "codex",
      model: "gpt-5",
    });
    expect(overrides.get("b1")).toMatchObject({
      instanceId: "gemini-cli",
      model: "gemini-2.5-pro",
    });
  });

  it("returns no overrides when no model or provider is mentioned", () => {
    const prompt = "@ui-designer please polish the empty state card";
    const { summoned } = extractSummonedBots(prompt, [designer]);
    const overrides = extractPromptModelOverrides(prompt, summoned, providers);
    expect(overrides.size).toBe(0);
  });
});
