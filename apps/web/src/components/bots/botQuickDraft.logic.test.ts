import { describe, expect, it } from "vite-plus/test";

import { BOT_AVATAR_COLORS } from "./botAvatar.logic";
import {
  appendInstructionRule,
  draftBotFromPrompt,
  inferScheduleFromPrompt,
  QUICK_RULE_CHIPS,
  sharpenInstructions,
} from "./botQuickDraft.logic";

describe("draftBotFromPrompt", () => {
  it("returns null for an empty or blank sentence", () => {
    expect(draftBotFromPrompt("")).toBeNull();
    expect(draftBotFromPrompt("   \n ")).toBeNull();
  });

  it("drafts a watcher for security and deploy jobs", () => {
    const security = draftBotFromPrompt("Watch main for risky auth changes");
    expect(security?.name).toBe("Security sentinel");
    expect(security?.avatar.style).toBe("kingsbot");
    expect(draftBotFromPrompt("Tell me when the staging deploy fails")?.name).toBe(
      "Deploy watcher",
    );
    expect(draftBotFromPrompt("Monitor uptime for the API")?.avatar.style).toBe("kingsbot");
  });

  it("drafts a bot for git and code chores, even when it also summarizes", () => {
    const branches = draftBotFromPrompt("Clean stale git branches on Fridays");
    expect(branches?.name).toBe("Branch janitor");
    expect(branches?.avatar.style).toBe("kingsbot");
    const prs = draftBotFromPrompt("Summarize yesterday's PRs every morning");
    expect(prs?.name).toBe("PR helper");
    expect(prs?.avatar.style).toBe("kingsbot");
  });

  it("drafts a writer for specs, plans and docs", () => {
    expect(draftBotFromPrompt("Draft a spec for each new issue")?.avatar.style).toBe("kingsbot");
    expect(draftBotFromPrompt("Keep the architecture notes current")?.name).toBe("Architect");
    expect(draftBotFromPrompt("Write a weekly brief for the team")?.name).toBe("Briefer");
  });

  it("drafts approachable helpers for everyday prompts", () => {
    expect(draftBotFromPrompt("Help me prep meeting agendas every Monday")?.avatar.style).toBe(
      "kingsbot",
    );
    expect(draftBotFromPrompt("Research AI news trends each week")?.avatar.style).toBe("kingsbot");
    expect(
      draftBotFromPrompt("Remind me to follow up on open tasks on Fridays")?.avatar.style,
    ).toBe("kingsbot");
  });

  it("names a general bot after the sentence's first words", () => {
    const draft = draftBotFromPrompt("Remind me to stretch every hour");
    expect(draft?.avatar.style).toBe("kingsbot");
    expect(draft?.name).toBe("Remind me");
  });

  it("strips lead-ins and writes the purpose as a sentence", () => {
    const draft = draftBotFromPrompt("  make me a bot that   checks   the changelog ");
    expect(draft?.purpose).toBe("Checks the changelog.");
    expect(draftBotFromPrompt("Ship the release notes!")?.purpose).toBe("Ship the release notes!");
  });

  it("is deterministic and uses palette colors with a bounded seed", () => {
    const first = draftBotFromPrompt("Clean stale git branches on Fridays");
    const second = draftBotFromPrompt("clean  stale git branches on fridays");
    expect(first?.avatar).toEqual(second?.avatar);
    expect(BOT_AVATAR_COLORS).toContain(first?.avatar.color);
    expect(first?.avatar.seed).toBeGreaterThanOrEqual(0);
    expect(first?.avatar.seed).toBeLessThan(10_000);
  });

  it("writes a structured SOUL.md", () => {
    const soul = draftBotFromPrompt("Clean stale git branches on Fridays")?.soul ?? "";
    expect(soul).toContain("# Branch janitor");
    for (const heading of ["## Purpose", "## How I work", "## Rules", "## Style"]) {
      expect(soul).toContain(heading);
    }
    expect(soul).toContain("Clean stale git branches on Fridays.");
    expect(soul).toContain("Never push, force-push");
  });

  it("extracts natural schedules from timing phrases", () => {
    const weekday = inferScheduleFromPrompt(
      "Send me a short morning summary every weekday at 8:30am",
    );
    expect(weekday?.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "08:30",
      weekdays: [1, 2, 3, 4, 5],
    });
    expect(weekday?.label).toBe("Weekdays at 8:30 AM");

    const friday = inferScheduleFromPrompt("Remind me to follow up on open tasks every Friday");
    expect(friday?.schedule).toEqual({
      type: "fixed_time",
      timeOfDay: "16:00",
      weekdays: [5],
    });
    expect(friday?.label).toBe("Fridays at 4:00 PM");

    const hourly = inferScheduleFromPrompt("Remind me to stretch every hour");
    expect(hourly?.schedule).toEqual({ type: "interval", everyMs: 3_600_000 });

    expect(inferScheduleFromPrompt("Keep my notes organized")).toBeNull();
  });
});

describe("sharpenInstructions & appendInstructionRule", () => {
  it("detects UX researcher role and generates structured instructions when soul is empty", () => {
    const soul = sharpenInstructions({
      name: "Interview synth",
      purpose: "Synthesize UX interviews and flag friction points",
      existingSoul: "",
    });
    expect(soul).toContain("# Interview synth");
    expect(soul).toContain("## Purpose\nSynthesize UX interviews and flag friction points.");
    expect(soul).toContain("Share sources when citing facts or quotes.");
  });

  it("fills only empty sections while preserving user notes and custom headings", () => {
    const existing = "# Custom Agent\n\n## Rules\n- Always double check.\n\n## References\nInternal wiki.";
    const sharpened = sharpenInstructions({
      name: "Custom Agent",
      purpose: "Keep docs tidy",
      existingSoul: existing,
    });
    expect(sharpened).toContain("- Always double check.");
    expect(sharpened).toContain("## References\nInternal wiki.");
    expect(sharpened).toContain("## Purpose\n\nKeep docs tidy.");
    expect(sharpened).toContain("## How I work");
    expect(sharpened).toContain("## Style");
  });

  it("appends quick rule chips under Rules and avoids duplicates case-insensitively", () => {
    const rule = QUICK_RULE_CHIPS[0]!;
    const once = appendInstructionRule("# Helper\n\n## Rules\n- Existing rule.", rule);
    expect(once).toContain("- Existing rule.\n- " + rule);
    const twice = appendInstructionRule(once, rule.toUpperCase());
    expect(twice).toBe(once);
  });

  it("creates a Rules section if missing when appending a rule", () => {
    const updated = appendInstructionRule("", "Keep updates brief.");
    expect(updated).toContain("## Rules\n\n- Keep updates brief.");
  });
});
