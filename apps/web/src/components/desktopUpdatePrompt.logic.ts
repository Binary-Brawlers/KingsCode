import type { DesktopUpdateState } from "@kingscode/contracts";
import * as Schema from "effect/Schema";

import { getDesktopUpdateDownloadedVersion } from "./desktopUpdate.logic";

export const DESKTOP_UPDATE_PROMPT_STORAGE_KEY = "kingscode:desktop-update-prompt:v1";
export const DESKTOP_UPDATE_PROMPT_SNOOZE_MS = 24 * 60 * 60 * 1000;

export const DesktopUpdatePromptPreferenceSchema = Schema.Struct({
  dismissedVersion: Schema.NullOr(Schema.String),
  snoozedVersion: Schema.NullOr(Schema.String),
  snoozedUntilMs: Schema.NullOr(Schema.Number),
});
export type DesktopUpdatePromptPreference = typeof DesktopUpdatePromptPreferenceSchema.Type;

export const EMPTY_DESKTOP_UPDATE_PROMPT_PREFERENCE: DesktopUpdatePromptPreference = {
  dismissedVersion: null,
  snoozedVersion: null,
  snoozedUntilMs: null,
};

export type DesktopUpdatePromptPhase =
  | "available"
  | "downloading"
  | "downloaded"
  | "download-error"
  | "install-error";

export interface DesktopUpdatePromptView {
  readonly version: string;
  readonly currentVersion: string;
  readonly phase: DesktopUpdatePromptPhase;
  readonly downloadPercent: number | null;
  readonly errorMessage: string | null;
  readonly releasedAt: string | null;
}

export function isDesktopUpdateVersionSuppressed(
  version: string,
  preference: DesktopUpdatePromptPreference,
  nowMs: number,
): boolean {
  if (preference.dismissedVersion === version) {
    return true;
  }
  return (
    preference.snoozedVersion === version &&
    preference.snoozedUntilMs !== null &&
    nowMs < preference.snoozedUntilMs
  );
}

export function snoozeDesktopUpdatePrompt(
  preference: DesktopUpdatePromptPreference,
  version: string,
  nowMs: number,
): DesktopUpdatePromptPreference {
  return {
    dismissedVersion: preference.dismissedVersion === version ? null : preference.dismissedVersion,
    snoozedVersion: version,
    snoozedUntilMs: nowMs + DESKTOP_UPDATE_PROMPT_SNOOZE_MS,
  };
}

export function dismissDesktopUpdatePromptVersion(version: string): DesktopUpdatePromptPreference {
  return {
    dismissedVersion: version,
    snoozedVersion: null,
    snoozedUntilMs: null,
  };
}

/** Returns the active snooze deadline only when it applies to the currently offered update. */
export function activeDesktopUpdateSnoozeDeadlineMs(
  state: DesktopUpdateState | null,
  preference: DesktopUpdatePromptPreference,
): number | null {
  if (state === null || preference.snoozedUntilMs === null || preference.snoozedVersion === null) {
    return null;
  }
  const version = getDesktopUpdateDownloadedVersion(state)?.trim() ?? "";
  if (version === "" || version !== preference.snoozedVersion) {
    return null;
  }
  if (preference.dismissedVersion === version) {
    return null;
  }
  return preference.snoozedUntilMs;
}

export function normalizeDesktopUpdateDownloadProgress(percent: number | null): number | null {
  if (percent === null || !Number.isFinite(percent)) return null;
  return Math.min(100, Math.max(0, Math.floor(percent)));
}

export function formatDesktopVersionLabel(version: string): string {
  const trimmed = version.trim();
  if (trimmed === "") return trimmed;
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

export function resolveDesktopUpdatePromptView({
  state,
  preference,
  engagedVersion,
  backgroundedVersion,
  suppressed,
  nowMs,
  inlineError = null,
}: {
  readonly state: DesktopUpdateState | null;
  readonly preference: DesktopUpdatePromptPreference;
  readonly engagedVersion: string | null;
  readonly backgroundedVersion: string | null;
  readonly suppressed: boolean;
  readonly nowMs: number;
  readonly inlineError?: string | null;
}): DesktopUpdatePromptView | null {
  if (suppressed || state === null || !state.enabled) {
    return null;
  }
  if (
    state.status === "disabled" ||
    state.status === "idle" ||
    state.status === "checking" ||
    state.status === "up-to-date"
  ) {
    return null;
  }

  const version = getDesktopUpdateDownloadedVersion(state)?.trim() ?? "";
  if (version === "") {
    return null;
  }

  const isBackgrounded = backgroundedVersion === version;
  const isEngaged = engagedVersion === version && !isBackgrounded;
  const releasedAt =
    state.releaseNotes.find((releaseNote) => releaseNote.version === version)?.releasedAt ?? null;
  const base = {
    version,
    currentVersion: state.currentVersion,
    downloadPercent: normalizeDesktopUpdateDownloadProgress(state.downloadPercent),
    releasedAt,
  };

  if (state.status === "downloading") {
    if (!isEngaged) return null;
    return {
      ...base,
      phase: "downloading",
      errorMessage: null,
    };
  }

  if (state.status === "downloaded") {
    if (isBackgrounded) return null;
    if (state.errorContext === "install") {
      if (!isEngaged) return null;
      return {
        ...base,
        phase: "install-error",
        errorMessage: inlineError ?? state.message,
      };
    }
    if (!isEngaged && isDesktopUpdateVersionSuppressed(version, preference, nowMs)) {
      return null;
    }
    return {
      ...base,
      phase: "downloaded",
      errorMessage: inlineError,
    };
  }

  if (state.status === "available") {
    if (isBackgrounded) return null;
    if (state.errorContext === "download") {
      if (!isEngaged) return null;
      return {
        ...base,
        phase: "download-error",
        errorMessage: inlineError ?? state.message,
      };
    }
    if (!isEngaged && isDesktopUpdateVersionSuppressed(version, preference, nowMs)) {
      return null;
    }
    return {
      ...base,
      phase: "available",
      errorMessage: inlineError,
    };
  }

  if (state.status === "error") {
    if (!isEngaged) return null;
    if (
      state.downloadedVersion &&
      (state.errorContext === null || state.errorContext === "install")
    ) {
      return {
        ...base,
        phase: "install-error",
        errorMessage: inlineError ?? state.message,
      };
    }
    if (state.errorContext === "download" && state.availableVersion) {
      return {
        ...base,
        phase: "download-error",
        errorMessage: inlineError ?? state.message,
      };
    }
  }

  return null;
}
