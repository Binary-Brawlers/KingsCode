import {
  KINGSCODE_PROJECT_FILE_NAME,
  type EnvironmentId,
  type KingsCodeProjectFile,
  type KingsCodeProjectFileScript,
} from "@kingscode/contracts";
import { parseKingsCodeProjectFile } from "@kingscode/shared/kingsCodeProjectFile";

import { useProjectFileQuery } from "~/components/files/projectFilesQueryState";

const NO_SCRIPTS: ReadonlyArray<KingsCodeProjectFileScript> = [];

export interface KingsCodeProjectFileState {
  status: "loading" | "missing" | "invalid" | "valid";
  file: KingsCodeProjectFile | null;
  scripts: ReadonlyArray<KingsCodeProjectFileScript>;
  refresh: () => void;
}

export function useKingsCodeProjectFileState(
  environmentId: EnvironmentId,
  cwd: string | null,
): KingsCodeProjectFileState {
  const query = useProjectFileQuery(environmentId, cwd ?? "", KINGSCODE_PROJECT_FILE_NAME, cwd !== null);
  const contents = query.data && !query.data.truncated ? query.data.contents : null;
  const isPending = query.isPending;
  const refresh = query.refresh;
  if (contents === null) {
    return {
      status: isPending ? "loading" : "missing",
      file: null,
      scripts: NO_SCRIPTS,
      refresh,
    } as const;
  }
  const file = parseKingsCodeProjectFile(contents);
  if (file === null) {
    return { status: "invalid", file: null, scripts: NO_SCRIPTS, refresh } as const;
  }
  return { status: "valid", file, scripts: file.scripts ?? NO_SCRIPTS, refresh } as const;
}
