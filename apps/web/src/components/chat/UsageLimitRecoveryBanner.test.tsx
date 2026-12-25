import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
} from "@kingscode/contracts";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@kingscode/shared/usageLimits";
import type { TimestampFormat } from "@kingscode/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";

import { renderToStaticMarkup } from "react-dom/server";

import { resolveThreadFallbackOffer } from "../ChatView.logic";
import { type LimitFallbackNotice, usageLimitRecoveryBannerItem } from "./UsageLimitRecoveryBanner";

const stoppedAt = new Date(2026, 9, 20, 12, 0);

function bannerItem(resetAt: Date, timestampFormat: TimestampFormat = "24-hour") {
  return usageLimitRecoveryBannerItem({
    runId: RunId.make("run-1"),
    errorCode: null,
    resetAt: resetAt.toISOString(),
    stoppedAt: stoppedAt.toISOString(),
    settled: false,
    requestPending: false,
    snoozedUntil: null,
    recovery: null,
    timestampFormat,
    onChange: async () => {},
  });
}

// The banner formats with the host locale, and ICU varies the day-period casing
// (en-US "PM", en-GB "pm"), so derive the expected 12-hour text the same way.
const timeIn12Hour = (date: Date) =>
  new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(date);

describe("usageLimitRecoveryBannerItem", () => {
  const sameDayReset = new Date(2026, 9, 20, 17, 30);

  it.each([
    ["12-hour", `Resets ${timeIn12Hour(sameDayReset)}`],
    ["24-hour", "Resets 17:30"],
  ] as const)("formats a same-day reset with the %s setting", (timestampFormat, expected) => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime());
    expect(bannerItem(sameDayReset, timestampFormat).description).toBe(expected);
  });

  it("names the day when the reset is tomorrow", () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime());
    expect(bannerItem(new Date(2026, 9, 21, 17, 30)).description).toBe("Resets tomorrow at 17:30");
  });

  it("uses past-tense copy after the reset time has passed", () => {
    const resetAt = new Date(2026, 9, 20, 15, 0);
    {
      using _before = vi
        .spyOn(Date, "now")
        .mockReturnValue(new Date(2026, 9, 20, 14, 57).getTime());
      expect(bannerItem(resetAt).description).toBe("Resets 15:00");
    }
    {
      using _after = vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 9, 20, 15, 14).getTime());
      expect(bannerItem(resetAt).description).toBe("Reset 15:00");
    }
  });

  it("keeps Resumes copy until a later snooze wake time, then falls back to Reset", () => {
    const resetAt = new Date(2026, 9, 20, 15, 0);
    const snoozedUntil = new Date(2026, 9, 20, 16, 0);
    const runId = RunId.make("run-1");
    const makeScheduled = () =>
      usageLimitRecoveryBannerItem({
        runId,
        errorCode: null,
        resetAt: resetAt.toISOString(),
        stoppedAt: stoppedAt.toISOString(),
        settled: false,
        requestPending: false,
        snoozedUntil: snoozedUntil.toISOString(),
        recovery: {
          runId,
          resetAt: resetAt.toISOString(),
          autoResume: true,
        },
        timestampFormat: "24-hour",
        onChange: async () => {},
      });
    {
      using _between = vi
        .spyOn(Date, "now")
        .mockReturnValue(new Date(2026, 9, 20, 15, 14).getTime());
      expect(makeScheduled().description).toBe("Resumes 16:00");
    }
    {
      using _afterSnooze = vi
        .spyOn(Date, "now")
        .mockReturnValue(new Date(2026, 9, 20, 16, 5).getTime());
      expect(makeScheduled().description).toBe("Reset 15:00");
    }
  });
});

describe("the fallback model on a limited thread", () => {
  const item = (fallback: LimitFallbackNotice | null, errorCode: string | null = null) =>
    usageLimitRecoveryBannerItem({
      runId: RunId.make("run-1"),
      errorCode,
      resetAt: null,
      stoppedAt: stoppedAt.toISOString(),
      settled: false,
      requestPending: false,
      snoozedUntil: null,
      recovery: null,
      timestampFormat: "24-hour",
      fallback,
      onChange: async () => {},
    });
  const offered: LimitFallbackNotice = {
    refusal: null,
    modelName: "GPT-6",
    pending: false,
    disabled: false,
    onContinue: () => {},
  };
  const refused = (refusal: Exclude<LimitFallbackNotice["refusal"], null>) =>
    item({ refusal, onChooseFallback: () => {} });

  it("offers to continue, or to choose a model when none is set", () => {
    expect(renderToStaticMarkup(item(offered).actions)).toContain("Continue with GPT-6");
    expect(renderToStaticMarkup(refused("notSet").actions)).toContain("Choose a fallback model");
  });

  it.each([
    ["inUse", "Already on your fallback model"],
    ["otherAccount", "Your fallback model is on another account of the same provider"],
    ["signedOut", "Your fallback model is signed out"],
    ["atLimit", "Your fallback model is also at its limit"],
    ["unavailable", "Your fallback model is unavailable"],
  ] as const)("says why a fallback is refused as %s", (refusal, text) => {
    expect(refused(refusal).description).toBe(`Reset time unavailable; retry manually · ${text}`);
    expect(refused(refusal).actions).toBeNull();
  });

  it.each([CHATGPT_USAGE_LIMIT_CODE, CHATGPT_WORKSPACE_USAGE_LIMIT_CODE])(
    "adds nothing to the ChatGPT notice for %s",
    (errorCode) => {
      expect(item(offered, errorCode)).toEqual(item(null, errorCode));
    },
  );

  const provider = (instanceId: string, driver: string): ServerProvider => ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: stoppedAt.toISOString(),
    models: [],
    slashCommands: [],
    skills: [],
  });
  const fallbackSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" };
  const thread = {
    limitedSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus" },
    fallbackSelection,
    providers: [provider("claudeAgent", "claudeAgent"), provider("codex", "codex")],
    settings: DEFAULT_SERVER_SETTINGS,
    projectId: null,
    now: stoppedAt.getTime() + 60_000,
    errorCode: null,
    resetAt: new Date(stoppedAt.getTime() + 3_600_000).toISOString(),
    stoppedAt: stoppedAt.toISOString(),
    supportsProviderSwitchingViaHandoff: true,
  };

  it("is offered until the limit resets, except for ChatGPT's own limits", () => {
    expect(resolveThreadFallbackOffer(thread)).toMatchObject({
      refusal: null,
      selection: fallbackSelection,
    });
    expect(resolveThreadFallbackOffer({ ...thread, now: Date.parse(thread.resetAt) })).toBeNull();
    for (const errorCode of [CHATGPT_USAGE_LIMIT_CODE, CHATGPT_WORKSPACE_USAGE_LIMIT_CODE]) {
      expect(resolveThreadFallbackOffer({ ...thread, errorCode })).toBeNull();
    }
    const [limitedProvider, ...otherProviders] = thread.providers;
    const sharedChatGptPlan = {
      ...limitedProvider!,
      auth: { status: "authenticated" as const, subscriptionSharing: true },
    };
    expect(
      resolveThreadFallbackOffer({ ...thread, providers: [sharedChatGptPlan, ...otherProviders] }),
    ).toBeNull();
  });

  it("is unavailable when the chat cannot move to another provider", () => {
    expect(
      resolveThreadFallbackOffer({ ...thread, supportsProviderSwitchingViaHandoff: false }),
    ).toEqual({ refusal: "unavailable" });
  });
});
