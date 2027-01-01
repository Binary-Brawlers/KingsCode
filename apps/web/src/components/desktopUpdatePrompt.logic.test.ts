import type { DesktopUpdateState } from "@kingscode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  activeDesktopUpdateSnoozeDeadlineMs,
  DESKTOP_UPDATE_PROMPT_SNOOZE_MS,
  dismissDesktopUpdatePromptVersion,
  EMPTY_DESKTOP_UPDATE_PROMPT_PREFERENCE,
  formatDesktopVersionLabel,
  resolveDesktopUpdatePromptView,
  snoozeDesktopUpdatePrompt,
} from "./desktopUpdatePrompt.logic";

const NOW = 1_750_000_000_000;

function makeState(overrides: Partial<DesktopUpdateState> = {}): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    channel: "stable",
    currentVersion: "0.4.8",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "0.4.9",
    downloadedVersion: null,
    releaseNotes: [
      {
        version: "0.4.9",
        items: ["**Faster startup.** Launches more quickly."],
        totalItems: 1,
        releasedAt: "2026-06-01T12:00:00Z",
      },
    ],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: "2026-06-01T12:05:00Z",
    message: null,
    errorContext: null,
    canRetry: false,
    ...overrides,
  };
}

describe("resolveDesktopUpdatePromptView", () => {
  it("opens for any available desktop update with version and release timestamp", () => {
    const view = resolveDesktopUpdatePromptView({
      state: makeState(),
      preference: EMPTY_DESKTOP_UPDATE_PROMPT_PREFERENCE,
      engagedVersion: null,
      backgroundedVersion: null,
      suppressed: false,
      nowMs: NOW,
    });

    expect(view).toEqual({
      version: "0.4.9",
      currentVersion: "0.4.8",
      phase: "available",
      downloadPercent: null,
      errorMessage: null,
      releasedAt: "2026-06-01T12:00:00Z",
    });
  });

  it("stays closed when suppressed, disabled, idle, checking, or up-to-date", () => {
    for (const status of ["disabled", "idle", "checking", "up-to-date"] as const) {
      expect(
        resolveDesktopUpdatePromptView({
          state: makeState({ status }),
          preference: EMPTY_DESKTOP_UPDATE_PROMPT_PREFERENCE,
          engagedVersion: null,
          backgroundedVersion: null,
          suppressed: false,
          nowMs: NOW,
        }),
      ).toBeNull();
    }

    expect(
      resolveDesktopUpdatePromptView({
        state: makeState(),
        preference: EMPTY_DESKTOP_UPDATE_PROMPT_PREFERENCE,
        engagedVersion: null,
        backgroundedVersion: null,
        suppressed: true,
        nowMs: NOW,
      }),
    ).toBeNull();
  });

  it("snoozes a version for 24 hours and resurfaces once snooze expires or a newer version arrives", () => {
    const snoozed = snoozeDesktopUpdatePrompt(EMPTY_DESKTOP_UPDATE_PROMPT_PREFERENCE, "0.4.9", NOW);

    expect(activeDesktopUpdateSnoozeDeadlineMs(makeState(), snoozed)).toBe(
      NOW + DESKTOP_UPDATE_PROMPT_SNOOZE_MS,
    );
    expect(
      resolveDesktopUpdatePromptView({
        state: makeState(),
        preference: snoozed,
        engagedVersion: null,
        backgroundedVersion: null,
        suppressed: false,
        nowMs: NOW + DESKTOP_UPDATE_PROMPT_SNOOZE_MS - 1,
      }),
    ).toBeNull();

    expect(
      resolveDesktopUpdatePromptView({
        state: makeState(),
        preference: snoozed,
        engagedVersion: null,
        backgroundedVersion: null,
        suppressed: false,
        nowMs: NOW + DESKTOP_UPDATE_PROMPT_SNOOZE_MS,
      })?.phase,
    ).toBe("available");

    expect(
      resolveDesktopUpdatePromptView({
        state: makeState({ availableVersion: "0.5.0" }),
        preference: snoozed,
        engagedVersion: null,
        backgroundedVersion: null,
        suppressed: false,
        nowMs: NOW + 1_000,
      })?.version,
    ).toBe("0.5.0");
  });

  it("keeps a skipped version hidden until a newer release ships", () => {
    const skipped = dismissDesktopUpdatePromptVersion("0.4.9");

    expect(
      resolveDesktopUpdatePromptView({
        state: makeState(),
        preference: skipped,
        engagedVersion: null,
        backgroundedVersion: null,
        suppressed: false,
        nowMs: NOW + DESKTOP_UPDATE_PROMPT_SNOOZE_MS * 10,
      }),
    ).toBeNull();

    expect(
      resolveDesktopUpdatePromptView({
        state: makeState({ status: "downloaded", downloadedVersion: "0.4.9" }),
        preference: skipped,
        engagedVersion: null,
        backgroundedVersion: null,
        suppressed: false,
        nowMs: NOW,
      }),
    ).toBeNull();

    expect(
      resolveDesktopUpdatePromptView({
        state: makeState({ availableVersion: "0.4.10" }),
        preference: skipped,
        engagedVersion: null,
        backgroundedVersion: null,
        suppressed: false,
        nowMs: NOW,
      })?.version,
    ).toBe("0.4.10");
  });

  it("tracks download progress only when engaged inside the modal and hides once backgrounded", () => {
    const downloading = makeState({ status: "downloading", downloadPercent: 42.9 });

    expect(
      resolveDesktopUpdatePromptView({
        state: downloading,
        preference: EMPTY_DESKTOP_UPDATE_PROMPT_PREFERENCE,
        engagedVersion: null,
        backgroundedVersion: null,
        suppressed: false,
        nowMs: NOW,
      }),
    ).toBeNull();

    expect(
      resolveDesktopUpdatePromptView({
        state: downloading,
        preference: EMPTY_DESKTOP_UPDATE_PROMPT_PREFERENCE,
        engagedVersion: "0.4.9",
        backgroundedVersion: null,
        suppressed: false,
        nowMs: NOW,
      }),
    ).toMatchObject({
      phase: "downloading",
      downloadPercent: 42,
    });

    // Backgrounding hides both downloading and downloaded for that version.
    expect(
      resolveDesktopUpdatePromptView({
        state: makeState({ status: "downloaded", downloadedVersion: "0.4.9" }),
        preference: EMPTY_DESKTOP_UPDATE_PROMPT_PREFERENCE,
        engagedVersion: null,
        backgroundedVersion: "0.4.9",
        suppressed: false,
        nowMs: NOW,
      }),
    ).toBeNull();
  });

  it("surfaces download and install errors only when engaged in the modal", () => {
    const downloadError = makeState({
      status: "error",
      errorContext: "download",
      message: "Network dropped",
    });
    expect(
      resolveDesktopUpdatePromptView({
        state: downloadError,
        preference: EMPTY_DESKTOP_UPDATE_PROMPT_PREFERENCE,
        engagedVersion: null,
        backgroundedVersion: null,
        suppressed: false,
        nowMs: NOW,
      }),
    ).toBeNull();

    expect(
      resolveDesktopUpdatePromptView({
        state: downloadError,
        preference: EMPTY_DESKTOP_UPDATE_PROMPT_PREFERENCE,
        engagedVersion: "0.4.9",
        backgroundedVersion: null,
        suppressed: false,
        nowMs: NOW,
      }),
    ).toMatchObject({
      phase: "download-error",
      errorMessage: "Network dropped",
    });

    const installError = makeState({
      status: "error",
      downloadedVersion: "0.4.9",
      errorContext: "install",
      message: "Restart blocked",
    });
    expect(
      resolveDesktopUpdatePromptView({
        state: installError,
        preference: EMPTY_DESKTOP_UPDATE_PROMPT_PREFERENCE,
        engagedVersion: "0.4.9",
        backgroundedVersion: null,
        suppressed: false,
        nowMs: NOW,
      }),
    ).toMatchObject({
      phase: "install-error",
      errorMessage: "Restart blocked",
    });
  });

  it("formats version labels with a single v prefix", () => {
    expect(formatDesktopVersionLabel("0.4.9")).toBe("v0.4.9");
    expect(formatDesktopVersionLabel("v0.4.9")).toBe("v0.4.9");
    expect(formatDesktopVersionLabel("")).toBe("");
  });
});
