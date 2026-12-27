import { resolveModelShortName } from "@kingscode/client-runtime/provider-clients";
import {
  isListedThreadLineage,
  PROVIDER_DISPLAY_NAMES,
  type OrchestrationV2ThreadShell,
  type ServerProvider,
} from "@kingscode/contracts";
import { resolveSelectableModel } from "@kingscode/shared/model";
import { Atom } from "effect/reactivity";

import { serverEnvironment } from "./server";
import { liveShellEnvironmentIdsAtom } from "./shell";
import { environmentThreadShells, isRunning } from "./threads";

const MAX_MODELS = 3;

export interface DiscordPresenceAgent {
  /** Null for agents without a public product name, such as ACP registry agents. */
  readonly provider: string | null;
  readonly model: string | null;
  readonly needsInput: boolean;
}

export interface DiscordPresenceSummary {
  readonly details: string;
  readonly state: string | null;
}

type PresenceThread = Pick<
  OrchestrationV2ThreadShell,
  | "archivedAt"
  | "lineage"
  | "modelSelection"
  | "pendingRuntimeRequest"
  | "providerInstanceId"
  | "status"
>;
type PresenceProvider = Pick<ServerProvider, "driver" | "instanceId" | "models">;

/**
 * The agent working in a thread, or null when none is. The names go on a public profile, so names
 * the user chose for accounts and custom models are left out.
 */
export function resolveDiscordPresenceAgent(
  thread: PresenceThread,
  providers: ReadonlyArray<PresenceProvider>,
): DiscordPresenceAgent | null {
  if (thread.archivedAt !== null || !isListedThreadLineage(thread.lineage)) return null;
  if (!isRunning(thread.status) && thread.status !== "waiting") return null;

  const request = thread.pendingRuntimeRequest;
  const needsInput = request !== null && request.blocking !== false;
  const provider = providers.find((entry) => entry.instanceId === thread.providerInstanceId);
  if (provider === undefined || provider.driver === "acpRegistry") {
    return { provider: null, model: null, needsInput };
  }
  const slug = resolveSelectableModel(
    provider.driver,
    thread.modelSelection.model,
    provider.models,
  );
  const model = provider.models.find((entry) => entry.slug === slug);
  return {
    provider: PROVIDER_DISPLAY_NAMES[provider.driver] ?? null,
    model:
      model === undefined || model.isCustom
        ? null
        : (resolveModelShortName(model, provider.driver) ?? model.name),
    needsInput,
  };
}

function countAgents(agents: ReadonlyArray<DiscordPresenceAgent>): string {
  const counts = new Map<string | null, number>();
  for (const { provider } of agents) counts.set(provider, (counts.get(provider) ?? 0) + 1);
  const unnamed = counts.get(null) ?? 0;
  counts.delete(null);

  const parts = [...counts]
    .toSorted(([nameA, a], [nameB, b]) => b - a || (nameA ?? "").localeCompare(nameB ?? ""))
    .map(([name, count], index) =>
      index === 0 ? `${count} ${name} ${count === 1 ? "agent" : "agents"}` : `${count} ${name}`,
    );
  if (parts.length === 0) return `${unnamed} ${unnamed === 1 ? "agent" : "agents"}`;
  if (unnamed > 0) parts.push(`${unnamed} other`);
  return parts.join(", ");
}

/** English on purpose: the readers are the user's Discord contacts, not the user. */
export function summarizeDiscordPresence(
  agents: ReadonlyArray<DiscordPresenceAgent>,
): DiscordPresenceSummary | null {
  const [first] = agents;
  if (first === undefined) return null;
  if (agents.every((agent) => agent.needsInput)) {
    return { details: "Waiting for input", state: countAgents(agents) };
  }

  const models = [...new Set(agents.flatMap(({ model }) => (model === null ? [] : [model])))];
  const hidden = models.length - MAX_MODELS;
  const shown = models.slice(0, MAX_MODELS).join(", ");
  return {
    details:
      agents.length === 1 ? `Working with ${first.provider ?? "an agent"}` : countAgents(agents),
    state: models.length === 0 ? null : hidden > 0 ? `${shown} +${hidden} more` : shown,
  };
}

let previousSummary: DiscordPresenceSummary | null = null;

/** What the running agents on every connected machine add up to, or null when none is running. */
export const discordPresenceSummaryAtom = Atom.make((get): DiscordPresenceSummary | null => {
  const agents: DiscordPresenceAgent[] = [];
  // A machine that dropped off keeps its last known threads, which may have stopped since.
  for (const environmentId of get(liveShellEnvironmentIdsAtom)) {
    const providers = get(serverEnvironment.configValueAtom(environmentId))?.providers ?? [];
    for (const thread of get(environmentThreadShells.environmentThreadsAtom(environmentId))) {
      const agent = resolveDiscordPresenceAgent(thread, providers);
      if (agent !== null) agents.push(agent);
    }
  }
  const summary = summarizeDiscordPresence(agents);
  // Threads change on every message; the same text must not count as a change.
  if (summary?.details !== previousSummary?.details || summary?.state !== previousSummary?.state) {
    previousSummary = summary;
  }
  return previousSummary;
}).pipe(Atom.withLabel("web-discord-presence-summary"));
