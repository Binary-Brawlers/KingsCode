import type { EnvironmentConnectionPhase } from "@kingscode/client-runtime/connection";
import type { EnvironmentId } from "@kingscode/contracts";
import * as Schema from "effect/Schema";

export const RESOURCE_METER_MODE_KEY = "kingscode:sidebar:resource-meters";

export const ResourceMeterMode = Schema.Literals(["detailed", "compact", "hidden"]);
export type ResourceMeterMode = typeof ResourceMeterMode.Type;

/** The mode the toggle button switches to. A hidden block is restored to detailed. */
export function toggledResourceMeterMode(mode: ResourceMeterMode): ResourceMeterMode {
  return mode === "detailed" ? "compact" : "detailed";
}

/** The machine the user pinned the meters to; absent or null while they follow the open thread. */
export const RESOURCE_METER_MACHINE_KEY = "kingscode:sidebar:resource-meters:machine";

export const ResourceMeterMachine = Schema.NullOr(Schema.String);
export type ResourceMeterMachine = typeof ResourceMeterMachine.Type;

export interface MeterMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly phase: EnvironmentConnectionPhase;
}

/**
 * Picks the machine the meters describe: the pinned one, else the open thread's, else this one.
 * A pin or thread on a machine that is gone or turned off is skipped.
 */
export function resolveMeterMachine(input: {
  readonly machines: readonly MeterMachine[];
  readonly pinnedId: string | null;
  readonly threadEnvironmentId: EnvironmentId | null;
  readonly primaryId: EnvironmentId | null;
}): { readonly machine: MeterMachine; readonly pinned: boolean } | null {
  const find = (id: string | null) =>
    id === null ? undefined : input.machines.find((machine) => machine.environmentId === id);
  const pinned = find(input.pinnedId);
  if (pinned !== undefined) return { machine: pinned, pinned: true };
  const machine =
    find(input.threadEnvironmentId) ?? find(input.primaryId) ?? input.machines[0] ?? null;
  return machine === null ? null : { machine, pinned: false };
}
