import { modelSelectionFromTask, taskModelSelection } from "../bots/botModel.logic";
import type { Bot } from "@kingscode/protocol";
import { creationName, recruitTeam, taskFiles, teamBrief, taskRoster } from "./knightTasks";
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

const researcher = makeBot(
  "b1",
  "UI/UX Researcher",
  "ui-ux-researcher",
  "User research & synthesis",
);
const designer = makeBot("b2", "UI Designer", "ui-designer", "Visual systems and specs");
const lead = makeBot(
  "b4",
  "Senior Product Designer",
  "senior-product-designer",
  "Critique and strategy",
);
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
    const result = extractSummonedBots("email me at hello@ui-designer.com or ask @paused-bot", [
      researcher,
      designer,
      paused,
    ]);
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

describe("chat assignments", () => {
  it("only recruits relevant available Knights within the selected project", () => {
    const directory = [lead, designer, paused, { ...researcher, projectIds: ["private"] }];
    expect(recruitTeam("review the visual design", [lead], directory, "public")).toEqual([lead]);
    expect(
      recruitTeam("recruit knights to design and research", [lead], directory, "public"),
    ).toEqual([lead, designer]);
  });
  it("maps the Claude picker to a daemon agent and preserves custom instances", () => {
    for (const id of ["claude-code", "private-claude"]) {
      const task = { agentId: id, instanceId: null, model: "opus", options: null };
      const selected = modelSelectionFromTask(task);
      expect(taskModelSelection(selected).agentId).toBe(id);
      if (id === "claude-code") expect(selected.instanceId).toBe("claudeAgent");
    }
  });
  it("prefers the actual Claude provider over a reseller listing that model", () => {
    const catalog = [
      { ...providers[0]!, instanceId: "other", displayName: "Other", driverKind: "other" },
      ...providers,
    ];
    const selected = extractPromptModelOverrides(
      "@ui-designer use Claude for this task",
      [designer],
      catalog,
    );
    expect(selected.get(designer.id)).toMatchObject({ instanceId: "claude-code", model: "" });
  });
  it("resolves name-based assignments after the roster and explicit per-Knight overrides", () => {
    const overrides = extractPromptModelOverrides(
      "@ui-designer @senior-product-designer review onboarding. UI Designer, use GPT-5. Senior Product Designer, use Claude Opus.",
      [designer, lead],
      providers,
    );
    expect(overrides.get(designer.id)?.instanceId).toBe("codex");
    expect(overrides.get(lead.id)?.instanceId).toBe("claude-code");
  });
  it("uses a team default without overriding an explicit tag", () => {
    const overrides = extractPromptModelOverrides(
      "@ui-designer[codex:gpt-5] @senior-product-designer everyone use Claude Opus",
      [designer, lead],
      providers,
    );
    expect(overrides.get(designer.id)?.instanceId).toBe("codex");
    expect(overrides.get(lead.id)?.instanceId).toBe("claude-code");
  });
  it("recognizes creation requests without consuming ordinary discussion", () => {
    expect(creationName('Create a Knight named "Atlas Green" with this folder')).toBe(
      "Atlas Green",
    );
    expect(creationName("I want to create a knight called Atlas")).toBe("Atlas");
    expect(creationName("Explain how to create a knight")).toBeNull();
  });
  it("keeps each role and its original assignment intact", () => {
    const raw = "@ui-designer draw it and @senior-product-designer review it";
    expect(teamBrief(raw, "draw it", designer, [designer])).toBe("draw it");
    const leadBrief = teamBrief(raw, "", lead, [lead, designer]);
    const memberBrief = teamBrief(raw, "", designer, [lead, designer]);
    expect(leadBrief).toContain(raw);
    expect(memberBrief).toContain("wake=false");
    expect(memberBrief).not.toEqual(leadBrief);
  });
  it("does not assign a model from the next handle", () => {
    const overrides = extractPromptModelOverrides(
      "@ui-designer work with @senior-product-designer[claude-code:claude-opus-4-5]",
      [designer, lead],
      providers,
    );
    expect(overrides.has(designer.id)).toBe(false);
    expect(overrides.has(lead.id)).toBe(true);
  });
  it("follows recruited specialists only from the originating run", () => {
    const task = { id: "one", members: [["a", "one"] as [string, string]] };
    const summaries = new Map([
      ["a", { runs: [{ id: "one", threadId: "thread" }] }],
    ]) as unknown as Parameters<typeof taskRoster>[1];
    const msgs = [
      { fromBotId: "a", fromThreadId: "other", toBotId: "c", toRunId: "three" },
      { fromBotId: "a", fromThreadId: "thread", toBotId: "b", toRunId: "two" },
    ] as unknown as Parameters<typeof taskRoster>[2];
    expect([...taskRoster(task, summaries, msgs)]).toEqual([
      ["a", "one"],
      ["b", "two"],
    ]);
  });
  it("keeps task reference files temporary and rejects missing or oversized files", async () => {
    await expect(taskFiles([null])).rejects.toThrow();
    await expect(taskFiles([new File(["x".repeat(64001)], "big.md")])).rejects.toThrow();
    expect(await taskFiles([new File(["notes"], "design.md")])).toContain("notes");
  });
});
