import { agentIdForInstanceId, instanceIdForAgentId } from "@kingscode/client/kingsCodeAdapter";
/** A model choice in the two shapes it has: the pickers' and the daemon's. */
import type {
  ModelSelection,
  ProviderInstanceId,
  ProviderOptionSelection,
} from "@kingscode/contracts";
import type { TaskModelSelection } from "@kingscode/protocol";
import { createModelSelection } from "@kingscode/shared/model";
/** The daemon's selection as the pickers' `ModelSelection`. */
export function modelSelectionFromTask(selection: TaskModelSelection): ModelSelection {
  const options = Array.isArray(selection.options)
    ? (selection.options.filter(
        (option): option is ProviderOptionSelection =>
          option !== null &&
          typeof option === "object" &&
          !Array.isArray(option) &&
          typeof option.id === "string" &&
          (typeof option.value === "string" || typeof option.value === "boolean"),
      ) as ReadonlyArray<ProviderOptionSelection>)
    : null;
  return createModelSelection(
    (selection.instanceId ?? instanceIdForAgentId(selection.agentId)) as ProviderInstanceId,
    selection.model ?? "",
    options,
  );
}

/** The pickers' selection as the daemon's: it keeps the agent under `agentId` too. */
export function taskModelSelection(selection: ModelSelection): TaskModelSelection {
  return {
    agentId: agentIdForInstanceId(selection.instanceId),
    instanceId: selection.instanceId,
    model: selection.model.length === 0 ? null : selection.model,
    options:
      selection.options === undefined || selection.options.length === 0
        ? null
        : selection.options.map((option) => ({ id: option.id, value: option.value })),
  };
}
