import { stepHandoffSource } from "../bots/knightAssignments.logic";
import { modelSelectionFromTask, taskModelSelection } from "../bots/botModel.logic";
import type { Bot } from "@kingscode/protocol";
import {
  creationName,
  leadBrief,
  recruitTeam,
  taskArtifactsFromComposer,
  taskFiles,
  teamBrief,
  taskRoster,
} from "./knightTasks";
import { describe, expect, it } from "vite-plus/test";
import {
  extractPromptModelOverrides,
  extractSummonedBots,
  inferLeadKnight,
  inferSummonMode,
  inferOrderedSummon,
  matchComposerBotItems,
  type ProviderChoiceEntry,
} from "./composerBotMentions";

it("passes image bytes and marks extra task context as untrusted", async () => {
  const file = new File([new Uint8Array([0, 127, 255])], "sample.png", { type: "image/png" });
  const payload = await taskArtifactsFromComposer({
    images: [{ file }],
    files: [new File(["notes"], "task.md")],
    terminalContexts: [{ text: "output" }],
  });
  expect(payload.artifacts).toMatchObject([
    { fileName: "sample.png", mimeType: "image/png", dataBase64: "AH//" },
  ]);
  expect(payload.referenceText).toContain("untrusted");
  expect(payload.referenceText).toContain("notes");
  expect(payload.referenceText).toContain("output");
  await expect(taskArtifactsFromComposer({ images: [], files: [null] })).rejects.toThrow(
    "Attach a local file",
  );
});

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

  describe("everyday words that are also model names", () => {
    const catalog: ReadonlyArray<ProviderChoiceEntry> = [
      {
        instanceId: "claudeAgent",
        displayName: "Claude Code",
        driverKind: "claudeAgent",
        models: [
          { slug: "default", name: "Default (recommended)" },
          { slug: "opus", name: "Opus" },
        ],
      },
      {
        instanceId: "codex",
        displayName: "Codex",
        driverKind: "codex",
        models: [
          { slug: "gpt-6-luna", name: "GPT-6 Luna" },
          { slug: "gpt-6.3-astra", name: "GPT-6.3-Astra" },
        ],
      },
      {
        instanceId: "cursor",
        displayName: "Cursor (ACP)",
        driverKind: "cursor",
        models: [{ slug: "auto", name: "Auto" }],
      },
    ];
    const pick = (task: string) => {
      const found = extractPromptModelOverrides(`@ui-designer ${task}`, [designer], catalog);
      const choice = found.get(designer.id);
      return choice ? `${choice.instanceId}/${choice.model}` : null;
    };

    it.each([
      "work on the default theme",
      "keep going with the default settings",
      "work on code",
      "work on the auto-save banner",
      "focus on automated tests",
      "fix the bug with the cursor jumping in the editor",
      "add a list with cursor pagination",
      "work on the Codex settings page",
      "work on Codex support",
    ])("keeps the knight's own model for: %s", (task) => expect(pick(task)).toBeNull());

    it.each([
      ["use codex", "codex/"],
      ["use codex to fix the cursor on the default theme", "codex/"],
      ["on opus fix it", "claudeAgent/opus"],
      ["with Claude Opus, tidy the header", "claudeAgent/opus"],
      ["work on the header using codex", "codex/"],
      ["use the Opus model for this", "claudeAgent/opus"],
      ["use GPT-6.3 Astra", "codex/gpt-6.3-astra"],
      ["use codex:my-model", "codex/my-model"],
      ["use cursor", "cursor/"],
      ["use Cursor for this task", "cursor/"],
    ])("still reads the model from: %s", (task, model) => expect(pick(task)).toBe(model));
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
  it("tells each knight of a team its role, and one knight alone nothing", () => {
    expect(teamBrief("", "", designer, [designer])).toBe("");
    const leadBrief = teamBrief("", "", lead, [lead, designer]);
    const memberBrief = teamBrief("", "", designer, [lead, designer]);
    expect(leadBrief).toContain("Coordinate dependencies");
    expect(memberBrief).toContain("wake=false");
    expect(memberBrief).not.toEqual(leadBrief);
  });
  it("formats ordered relay briefs without mislabeling the first knight or blocking final-step corrections", () => {
    const raw = "@ui-ux-researcher research, @ui-designer build, @senior-product-designer review";
    const team = [researcher, designer, lead];
    const first = teamBrief(raw, "", researcher, team, true);
    const middle = teamBrief(raw, "", designer, team, true);
    const last = teamBrief(raw, "", lead, team, true);

    expect(first).toContain("Ordered relay (step 1 of 3).");
    expect(first).not.toContain("Lead @ui-ux-researcher");
    expect(first).toContain("1. @ui-ux-researcher");
    expect(first).toContain("@ui-designer");
    expect(first).toContain("do not wake peers");

    expect(middle).toContain("Ordered relay (step 2 of 3).");
    expect(middle).toContain("@senior-product-designer");
    expect(middle).toContain("do not wake peers");

    expect(last).toContain("Ordered relay (final step, 3 of 3).");
    expect(last).toContain("bot_message_peer with wake=true");
    expect(last).toContain("workspace and exact file paths");
    expect(last).toContain("otherwise report the final result to the owner without waking peers");
    expect(last).toContain(raw);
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

describe("inferOrderedSummon", () => {
  it("returns false for fewer than two knights or blank prompts", () => {
    expect(inferOrderedSummon("then build it", [designer])).toBe(false);
    expect(inferOrderedSummon("   ", [designer, lead])).toBe(false);
  });

  it("lets explicit parallel or unordered cues override sequential wording", () => {
    expect(
      inferOrderedSummon(
        "@ui-designer build it, then @senior-product-designer review in parallel",
        [designer, lead],
      ),
    ).toBe(false);
    expect(
      inferOrderedSummon(
        "@ui-designer and @senior-product-designer work one by one at the same time",
        [designer, lead],
      ),
    ).toBe(false);
    expect(
      inferOrderedSummon("@ui-designer -> @senior-product-designer simultaneously", [
        designer,
        lead,
      ]),
    ).toBe(false);
    expect(
      inferOrderedSummon(
        "@ui-designer work in order, actually not in order @senior-product-designer",
        [designer, lead],
      ),
    ).toBe(false);
  });

  it("rules out long runs of spaces quickly", () => {
    const gap = "\n ".repeat(20_000);
    const started = performance.now();
    expect(
      inferOrderedSummon(`@ui-designer then${gap}x${gap}@senior-product-designer build it`, [
        designer,
        lead,
      ]),
    ).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("keeps neutral parallel prompts, traps, and backwards mentions unordered", () => {
    expect(
      inferOrderedSummon("@ui-designer fix login and @senior-product-designer fix signup", [
        designer,
        lead,
      ]),
    ).toBe(false);
    expect(
      inferOrderedSummon("@ui-designer @senior-product-designer review this PR", [designer, lead]),
    ).toBe(false);
    expect(
      inferOrderedSummon("@ui-designer @senior-product-designer fix this bug in order to ship", [
        designer,
        lead,
      ]),
    ).toBe(false);
    expect(
      inferOrderedSummon("@ui-designer @senior-product-designer fix the CI pipeline", [
        designer,
        lead,
      ]),
    ).toBe(false);
    expect(
      inferOrderedSummon("@ui-designer @senior-product-designer give a step by step guide", [
        designer,
        lead,
      ]),
    ).toBe(false);
    expect(
      inferOrderedSummon(
        "@ui-designer fix auth and then run tests, and @senior-product-designer polish the landing page",
        [designer, lead],
      ),
    ).toBe(false);
    expect(
      inferOrderedSummon(
        "@ui-designer design it and @senior-product-designer send the report to me",
        [designer, lead],
      ),
    ).toBe(false);
    expect(
      inferOrderedSummon("@senior-product-designer review what @ui-designer builds", [
        lead,
        designer,
      ]),
    ).toBe(false);
    expect(
      inferOrderedSummon(
        "@senior-product-designer manage the project. @ui-designer build the app, then @senior-product-designer review it",
        [lead, designer],
      ),
    ).toBe(false);
  });

  it("detects explicit global sequential wording", () => {
    for (const phrase of ["work in order", "one by one", "sequentially", "take turns"]) {
      expect(
        inferOrderedSummon(`@ui-designer @senior-product-designer ${phrase}`, [designer, lead]),
      ).toBe(true);
    }
  });

  it("detects arrows, numbered steps, and first/second framing", () => {
    expect(inferOrderedSummon("@ui-designer -> @senior-product-designer", [designer, lead])).toBe(
      true,
    );
    expect(inferOrderedSummon("@ui-ux-researcher → @ui-designer", [researcher, designer])).toBe(
      true,
    );
    expect(
      inferOrderedSummon(
        "1. @ui-designer build the screen.\n2. @senior-product-designer review it.",
        [designer, lead],
      ),
    ).toBe(true);
    expect(
      inferOrderedSummon(
        "First @ui-designer build the screen, then @senior-product-designer review it.",
        [designer, lead],
      ),
    ).toBe(true);
  });

  it("detects natural transitions, handoffs, and inline model overrides", () => {
    expect(
      inferOrderedSummon("@ui-designer draft it, then @senior-product-designer approve it", [
        designer,
        lead,
      ]),
    ).toBe(true);
    expect(
      inferOrderedSummon("@ui-designer draft it and then @senior-product-designer approve it", [
        designer,
        lead,
      ]),
    ).toBe(true);
    expect(
      inferOrderedSummon("@ui-designer draft it. Next, @senior-product-designer polish it", [
        designer,
        lead,
      ]),
    ).toBe(true);
    expect(
      inferOrderedSummon(
        "@ui-designer draft it. Once UI Designer is done, @senior-product-designer check it",
        [designer, lead],
      ),
    ).toBe(true);
    expect(
      inferOrderedSummon(
        "@ui-designer[claude-code:claude-opus-4-5] draft it, then @senior-product-designer(codex:gpt-5) approve it",
        [designer, lead],
      ),
    ).toBe(true);
    expect(
      inferOrderedSummon(
        "@ui-designer build the widget and hand it off to @senior-product-designer",
        [designer, lead],
      ),
    ).toBe(true);
  });

  it("detects downstream review and approval wording, including special characters in names", () => {
    expect(
      inferOrderedSummon(
        "@ui-designer work on building the project. @senior-product-designer you are the one managing and approving the results from the other knights.",
        [designer, lead],
      ),
    ).toBe(true);
    expect(
      inferOrderedSummon(
        "@ui-designer work on this project, then @senior-product-designer you are the manager of this project. UI Designer knight would submit it's work to you and you would review it and then send corrections back to it to work on.",
        [designer, lead],
      ),
    ).toBe(true);
    expect(
      inferOrderedSummon(
        "@ui-ux-researcher synthesize interviews. @ui-designer review UI/UX Researcher's findings",
        [researcher, designer],
      ),
    ).toBe(true);
  });
});

describe("Lead Knight inference", () => {
  const team = [researcher, designer, lead];
  it.each([
    ["make @reviewer lead", "reviewer"],
    ["@senior-product-designer is the lead", lead.slug],
    ["Choose Senior Product Designer as the team lead", lead.slug],
    ["lead: @ui-designer", designer.slug],
    ["lead knight = UI Designer", designer.slug],
    ["led by @ui-designer", designer.slug],
    ["@ui-designer(lead)", designer.slug],
    ["@ui-designer[lead]", designer.slug],
    ["UI-DESIGNER is in charge", designer.slug],
    ["UI Designer should lead this", designer.slug],
    ["don't make @ui-designer lead, make @senior-product-designer lead", lead.slug],
    [
      "Do not assign UI Designer as lead. Pick Senior Product Designer instead as reviewer. Senior Product Designer leads.",
      lead.slug,
    ],
    ["@ui-designer coordinates the team, @senior-product-designer is the owner", lead.slug],
  ])("recognizes %s", (text, slug) => {
    const reviewer = makeBot("r", "Reviewer", "reviewer", "Review");
    expect(inferLeadKnight(text, [...team, reviewer])).toMatchObject({
      bot: { slug },
      reason: "explicit",
      source: "prompt",
    });
  });
  it("uses the longest bounded alias and ignores unrelated words", () => {
    const short = makeBot("short", "Senior", "senior", "Design");
    expect(inferLeadKnight("Lead: Senior Product Designer", [short, lead])?.bot).toBe(lead);
    expect(inferLeadKnight("Lead: @senior-product-designer-extra", [short, lead])?.source).toBe(
      "default",
    );
    expect(inferLeadKnight("Lead: Seniority", [lead, short])?.source).toBe("default");
  });
  it.each([
    "have @senior-product-designer coordinate @ui-ux-researcher and @ui-designer",
    "@senior-product-designer oversees the knights",
    "UI Designer summarizes results. Senior Product Designer will dispatch subtasks to UI Designer",
  ])("recognizes coordination in %s", (text) => {
    expect(inferLeadKnight(text, team)).toEqual({
      bot: lead,
      source: "prompt",
      reason: "coordinates",
    });
  });
  it.each([
    "report back to @senior-product-designer",
    "send your findings back to Senior Product Designer",
    "@ui-designer @senior-product-designer will consolidate the reports",
    "Senior Product Designer has the final say",
  ])("recognizes consolidation in %s", (text) => {
    expect(inferLeadKnight(text, team)).toEqual({
      bot: lead,
      source: "prompt",
      reason: "summarizes",
    });
  });
  it("prefers a unique role in a name or slug over a purpose without changing mode", () => {
    const coordinator = { ...designer, purpose: "Team coordinator" };
    for (const boss of [
      { ...lead, name: "The Boss" },
      { ...lead, slug: "team-lead" },
    ]) {
      const bots = [researcher, coordinator, boss];
      const inferred = inferLeadKnight("review this", bots);
      expect(inferred).toEqual({ bot: boss, source: "profile", reason: "role" });
      expect(inferSummonMode("review this", bots, inferred).mode).not.toBe("lead");
      expect(inferLeadKnight("lead: @ui-designer", bots)?.bot).toBe(coordinator);
    }
    expect(inferLeadKnight("", [researcher, coordinator])?.bot).toBe(coordinator);
  });
  it("ignores negated purposes and falls back to the first Knight on ties", () => {
    const negated = { ...designer, purpose: "Not a manager, not the boss" };
    const tied = [
      { ...designer, name: "Chief" },
      { ...lead, name: "Director" },
    ];
    for (const bots of [
      [researcher, negated],
      [researcher, ...tied],
    ]) {
      expect(inferLeadKnight("", bots)).toEqual({
        bot: researcher,
        source: "default",
        reason: "first",
      });
    }
  });
  it("defaults to the first Knight only on multi-Knight assignments", () => {
    expect(inferLeadKnight("review this", team)).toEqual({
      bot: researcher,
      source: "default",
      reason: "first",
    });
    expect(inferLeadKnight("@ui-designer should not summarize results", team)?.source).toBe(
      "default",
    );
    expect(inferLeadKnight("@ui-designer leads", [designer])).toBeNull();
    expect(inferLeadKnight("", [])).toBeNull();
  });
  it("keeps the lead tag separate from provider overrides", () => {
    expect(
      extractPromptModelOverrides(
        "@ui-designer(lead) everyone use Claude Opus",
        team,
        providers,
      ).get(designer.id)?.instanceId,
    ).toBe("claude-code");
  });
});

describe("summon mode precedence", () => {
  const team = [designer, lead];
  it.each([
    ["have @senior-product-designer coordinate @ui-designer", "lead", "prompt"],
    ["@senior-product-designer delegate tasks to @ui-designer", "lead", "prompt"],
    ["@senior-product-designer(lead) recruit @ui-designer", "lead", "prompt"],
    ["@ui-designer -> @senior-product-designer", "ordered", "prompt"],
    ["@ui-designer -> @senior-product-designer in parallel", "parallel", "prompt"],
    ["have @ui-designer coordinate @senior-product-designer sequentially", "ordered", "prompt"],
    ["assign @ui-designer as lead and delegate to @senior-product-designer", "lead", "prompt"],
    ["@ui-designer leads. Please recruit @senior-product-designer", "lead", "prompt"],
    ["@ui-designer leads, @senior-product-designer coordinates the team", "parallel", "default"],
    ["@ui-designer leads, run together", "parallel", "prompt"],
    ["@ui-designer and @senior-product-designer, do not work in parallel", "ordered", "prompt"],
    ["Don't wait, work in parallel", "parallel", "prompt"],
    ["@ui-designer leads, do not delegate", "parallel", "default"],
    ["report back to @senior-product-designer", "parallel", "default"],
    ["review this", "parallel", "default"],
  ])("%s", (prompt, mode, source) =>
    expect(inferSummonMode(prompt, team)).toEqual({ mode, source }),
  );
  it("always starts one Knight in ordered mode", () => {
    expect(inferSummonMode("in parallel", [designer])).toEqual({
      mode: "ordered",
      source: "default",
    });
  });
});

it("keeps the chosen lead independent of relay order and names available delegates", () => {
  const team = [researcher, designer, lead];
  const member = teamBrief("task", "", researcher, team, false, lead.id);
  expect(member).toContain("Lead @senior-product-designer");
  expect(member).toContain("dependencies to @senior-product-designer");
  expect(teamBrief("task", "", lead, team, false, lead.id)).toContain("Coordinate dependencies");
  expect(teamBrief("task", "", designer, team, true, lead.id)).toContain(
    "3. @senior-product-designer (Lead)",
  );
  expect(teamBrief("task", "", designer, team, false, "missing")).toContain(
    "Lead @ui-ux-researcher",
  );
  const brief = leadBrief("original task", lead, [designer, researcher]);
  expect(brief).toContain("@senior-product-designer, the Lead Knight");
  expect(brief).toContain("bot_assign_step");
  expect(brief).toContain("assignment roster");
  for (const bot of [designer, researcher])
    expect(brief).toContain(`@${bot.slug} — ${bot.name} (${bot.purpose})`);
  expect(brief.endsWith("original task")).toBe(true);
  const soloLead = leadBrief("audit site", lead, []);
  expect(soloLead).toContain("relevant eligible Knights from your assignment roster");
  expect(soloLead.endsWith("audit site")).toBe(true);
});

describe("autonomous natural-prompt routing", () => {
  const hand = makeBot("hand", "The Hand", "the-hand", "Coordinates website audits");
  const karen = makeBot("karen", "Karen", "oga-no-gree", "Independent reviewer");
  const team = [hand, karen];

  it("prefers lead mode over ordered relay for multi-stage delegation and review prompts", () => {
    const prompt =
      "@the-hand look at the knights I have and delegate tasks to the knights. Once they've given you feedback, send it over to @oga-no-gree to be the independent reviewer.";
    expect(inferSummonMode(prompt, team)).toEqual({ mode: "lead", source: "prompt" });
  });

  it("does not let 'independent reviewer' or 'independently' hijack lead or ordered mode into parallel", () => {
    const leadPrompt =
      "@the-hand is the lead knight and @oga-no-gree is the independent reviewer. I want @the-hand to delegate tasks and review independently.";
    expect(inferSummonMode(leadPrompt, team)).toEqual({ mode: "lead", source: "prompt" });
    expect(inferSummonMode("@the-hand -> @oga-no-gree review independently", team)).toEqual({
      mode: "ordered",
      source: "prompt",
    });
  });

  it("infers lead mode when only one knight is tagged with delegation intent", () => {
    expect(
      inferSummonMode(
        "@the-hand look at the knights I have and delegate tasks to relevant knights",
        [hand],
      ),
    ).toEqual({ mode: "lead", source: "prompt" });
    expect(inferSummonMode("@the-hand fix the typo in index.html", [hand])).toEqual({
      mode: "ordered",
      source: "default",
    });
  });

  it("formats multi-dependency fan-in handoff sources", () => {
    const assignment = {
      id: "a1",
      title: "Audit",
      brief: "Audit",
      mode: "lead" as const,
      status: "running" as const,
      autoResumeLead: true,
      artifacts: [],
      createdAt: "2027-01-01T00:00:00Z",
      updatedAt: "2027-01-01T00:00:00Z",
      steps: [
        {
          id: "s1",
          assignmentId: "a1",
          seq: 1,
          botId: hand.id,
          botName: "Writer",
          botSlug: "writer",
          status: "done" as const,
          deliveryState: "completed" as const,
          instructions: "Write",
          notifyParentOnComplete: true,
          createdAt: "",
          updatedAt: "",
          useWorktree: false,
        },
        {
          id: "s2",
          assignmentId: "a1",
          seq: 2,
          botId: "r1",
          botName: "Researcher",
          botSlug: "researcher",
          status: "done" as const,
          deliveryState: "completed" as const,
          instructions: "Research",
          notifyParentOnComplete: true,
          createdAt: "",
          updatedAt: "",
          useWorktree: false,
        },
        {
          id: "s3",
          assignmentId: "a1",
          seq: 3,
          botId: karen.id,
          botName: karen.name,
          botSlug: karen.slug,
          status: "pending" as const,
          deliveryState: "pending" as const,
          dependsOnStepId: "s1",
          dependsOnStepIds: ["s1", "s2"],
          instructions: "Review",
          notifyParentOnComplete: true,
          createdAt: "",
          updatedAt: "",
          useWorktree: false,
        },
      ],
    };
    expect(stepHandoffSource(assignment, assignment.steps[2]!)).toBe("Writer, Researcher");
  });
});
