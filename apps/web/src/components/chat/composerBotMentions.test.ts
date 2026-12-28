import type { Bot } from "@kingscode/protocol";
import { describe, expect, it } from "vite-plus/test";
import { extractSummonedBots, matchComposerBotItems } from "./composerBotMentions";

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
const paused = makeBot("b3", "Paused Bot", "paused-bot", "Sleeping", true);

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
});
