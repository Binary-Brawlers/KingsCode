import { canCreateProjectInEnvironment } from "@kingscode/client-runtime/operations/projects";
import type { EnvironmentProject } from "@kingscode/client-runtime/state/shell";
import {
  AuthFilesystemWriteScope,
  AuthSourceControlWriteScope,
  resolveEnvironmentMachineKind,
} from "@kingscode/contracts";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import { useEnvironments } from "../state/environments";
import { useEnvironmentsWithScope } from "../state/session";

export type AddProjectTarget = Pick<EnvironmentOption, "environmentId" | "label" | "machine">;

/** Other connected machines that can receive a folder or clone this repository. */
export function useAddProjectTargets(
  project: EnvironmentProject | null,
  projectEnvironments: readonly Pick<EnvironmentOption, "environmentId">[] | undefined,
): readonly AddProjectTarget[] {
  const { environments } = useEnvironments();
  const canClone = useEnvironmentsWithScope(environments, AuthSourceControlWriteScope);
  const canWrite = useEnvironmentsWithScope(environments, AuthFilesystemWriteScope);
  if (!project) return [];
  const remote =
    project.repositoryIdentity?.origin?.remoteUrl || project.repositoryIdentity?.locator.remoteUrl;
  const hasProject = new Set([
    project.environmentId,
    ...(projectEnvironments ?? []).map((env) => env.environmentId),
  ]);
  return environments
    .filter(
      (environment) =>
        !hasProject.has(environment.environmentId) &&
        (canWrite.has(environment.environmentId) ||
          (remote && canClone.has(environment.environmentId))) &&
        canCreateProjectInEnvironment(environment.connection.phase) &&
        environment.serverConfig !== null,
    )
    .map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      machine: resolveEnvironmentMachineKind(environment.serverConfig),
    }))
    .toSorted((a, b) => a.label.localeCompare(b.label));
}
