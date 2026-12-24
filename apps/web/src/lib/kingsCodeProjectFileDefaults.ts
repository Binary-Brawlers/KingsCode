import {
  KINGSCODE_PROJECT_FILE_NAME,
  type EnvironmentId,
  type ProjectReadFileResult,
  type KingsCodeProjectFile,
} from "@kingscode/contracts";
import { parseKingsCodeProjectFile } from "@kingscode/shared/kingsCodeProjectFile";
import { executeAtomQuery } from "@kingscode/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";

import {
  getProjectFileQueryAtom,
  resolveProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";

function toKingsCodeProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  result: ProjectReadFileResult | null,
): KingsCodeProjectFile | null {
  const data = resolveProjectFileQueryData(
    environmentId,
    workspaceRoot,
    KINGSCODE_PROJECT_FILE_NAME,
    result,
  );
  if (data === null || data.exists === false || data.truncated) return null;
  return parseKingsCodeProjectFile(data.contents);
}

export async function readKingsCodeProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<KingsCodeProjectFile | null> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    getProjectFileQueryAtom(environmentId, workspaceRoot, KINGSCODE_PROJECT_FILE_NAME),
    { reportDefect: false, reportFailure: false, signal },
  );
  return toKingsCodeProjectFile(
    environmentId,
    workspaceRoot,
    result._tag === "Success" ? result.value : null,
  );
}

/** The project's kingscode.json from an earlier read, or `undefined` when none has loaded yet. */
export function peekKingsCodeProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): KingsCodeProjectFile | null | undefined {
  const result = appAtomRegistry.get(
    getProjectFileQueryAtom(environmentId, workspaceRoot, KINGSCODE_PROJECT_FILE_NAME),
  );
  return AsyncResult.isSuccess(result)
    ? toKingsCodeProjectFile(environmentId, workspaceRoot, result.value)
    : undefined;
}
