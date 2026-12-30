/** The "Limits" row: what a knight may see and do, and what it thinks with. */
import type { ModelSelection, RuntimeMode } from "@kingscode/contracts";
import type { Bot, BotFallback, BotTools, BotUpdateInput } from "@kingscode/protocol";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import { modelSelectionFromTask, taskModelSelection } from "../botModel.logic";

export interface KnightLimits {
  readonly runtimeMode: RuntimeMode;
  /** `some` with no projects is not allowed: it would be saved as every project. */
  readonly scope: "all" | "some";
  readonly projectIds: ReadonlyArray<string>;
  readonly network: boolean;
  readonly githubRead: boolean;
  readonly githubWrite: boolean;
  /** `null` is the default assistant. */
  readonly model: ModelSelection | null;
  readonly backups: ReadonlyArray<ModelSelection>;
  readonly waitForReset: boolean;
}

/** The most backup models a bot may keep; the daemon refuses more. */
export const MAX_BACKUPS = 3;

/** What the daemon gives every new bot (`BotTools::default`), so the screen shows what is really on. */
export function newKnightLimits(runtimeMode: RuntimeMode): KnightLimits {
  return {
    runtimeMode,
    scope: "all",
    projectIds: [],
    network: true,
    githubRead: true,
    githubWrite: false,
    model: null,
    backups: [],
    waitForReset: true,
  };
}

export function knightLimits(bot: Bot): KnightLimits {
  return {
    runtimeMode: bot.runtimeMode,
    scope: bot.projectIds.length === 0 ? "all" : "some",
    projectIds: bot.projectIds,
    network: bot.tools.network,
    githubRead: bot.tools.github.read || bot.tools.github.write,
    githubWrite: bot.tools.github.write,
    model: modelSelectionFromTask(bot.modelSelection),
    backups: bot.fallback.models.map(modelSelectionFromTask),
    waitForReset: bot.fallback.waitForReset,
  };
}

export function sameLimits(a: KnightLimits, b: KnightLimits): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function choosesNoProject(limits: KnightLimits): boolean {
  return limits.scope === "some" && limits.projectIds.length === 0;
}

export function limitedProjects(limits: KnightLimits): string[] {
  return limits.scope === "all" ? [] : [...limits.projectIds];
}

/** The bot's tools with the row's choices in them, leaving everything else as it was. */
export function limitedTools(tools: BotTools, limits: KnightLimits): BotTools {
  return {
    ...tools,
    network: limits.network,
    github: {
      ...tools.github,
      read: limits.githubRead || limits.githubWrite,
      write: limits.githubWrite,
    },
  };
}

export function limitedFallback(limits: KnightLimits): BotFallback {
  return {
    models: limits.backups.map(taskModelSelection),
    waitForReset: limits.waitForReset,
  };
}

/** Only what differs, so saving one limit does not write back the others as they were. */
export function changedLimits(
  bot: Pick<Bot, "tools">,
  before: KnightLimits,
  after: KnightLimits,
): Pick<
  BotUpdateInput,
  "runtimeMode" | "projectIds" | "tools" | "fallback" | "modelSelection"
> {
  const differs = (...parts: ReadonlyArray<keyof KnightLimits>) =>
    parts.some((part) => JSON.stringify(before[part]) !== JSON.stringify(after[part]));
  return {
    ...(differs("runtimeMode") ? { runtimeMode: after.runtimeMode } : {}),
    ...(differs("scope", "projectIds") ? { projectIds: limitedProjects(after) } : {}),
    ...(differs("network", "githubRead", "githubWrite")
      ? { tools: limitedTools(bot.tools, after) }
      : {}),
    ...(differs("backups", "waitForReset") ? { fallback: limitedFallback(after) } : {}),
    ...(differs("model") && after.model !== null
      ? { modelSelection: taskModelSelection(after.model) }
      : {}),
  };
}

export const FREEDOM_LABELS: Readonly<Record<RuntimeMode, string>> = {
  "approval-required": msg("Ask me first"),
  "auto-accept-edits": msg("Edit files alone"),
  auto: msg("Do routine work alone"),
  "full-access": msg("Do everything alone"),
};

const FREEDOM_LINES: Readonly<Record<RuntimeMode, string>> = {
  "approval-required": msg("asks before changing anything"),
  "auto-accept-edits": msg("edits files alone, asks for the rest"),
  auto: msg("does routine work alone, asks for the rest"),
  "full-access": msg("does everything alone"),
};

export function limitsLine(
  limits: KnightLimits,
  /** `null` while the projects are being read. */
  projects: ReadonlyArray<{ readonly id: string; readonly name: string }> | null,
  resolve: MessageResolver,
): string {
  const names = limits.projectIds.flatMap(
    (id) => projects?.find((project) => project.id === id)?.name ?? [],
  );
  const places =
    limits.scope === "all"
      ? resolve(msg("Sees every workspace"))
      : limits.projectIds.length === 0
        ? resolve(msg("Sees no workspace yet"))
        : names.length === limits.projectIds.length && names.length <= 3
          ? resolve(msg("Sees only {names}", { names: names.join(", ") }))
          : resolve(msg("Sees only the workspaces you chose"));
  const reach = [
    ...(limits.network ? [resolve(msg("uses the web"))] : []),
    ...(limits.githubWrite
      ? [resolve(msg("writes on GitHub"))]
      : limits.githubRead
        ? [resolve(msg("reads GitHub"))]
        : []),
  ];
  return [places, ...reach, resolve(FREEDOM_LINES[limits.runtimeMode])].join(", ");
}
