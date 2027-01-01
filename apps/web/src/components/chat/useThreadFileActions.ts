import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@kingscode/contracts";
import { useGT, useMessages } from "gt-react";

import { useRemoteOpenResolution } from "../../remoteOpen";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { shellEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { openInFileManagerLabel } from "../preview/fileExplorerLabel";
import { canUseMarkdownFileShellActions } from "./MarkdownFileLink.logic";

export function useThreadFileActions(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const messages = useMessages();
  const canOperateHost = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const remoteOpen = useRemoteOpenResolution(environmentId);
  const canUseShellActions =
    canOperateHost &&
    canUseMarkdownFileShellActions(environmentId, remoteOpen.state.mode, remoteOpen.isResolved);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const fileManager = useAtomValue(serverEnvironment.configValueAtom(environmentId), (config) =>
    config?.shellRevealInFileManager === true && config.availableEditors.includes("file-manager")
      ? (config.shellRevealInFileManagerKind ?? config.environment.platform.os)
      : undefined,
  );
  const reveal =
    canUseShellActions && environmentId !== null && fileManager !== undefined
      ? {
          label: openInFileManagerLabel(fileManager, messages),
          run: async (path: string) => {
            // The menu or workspace lookup may have outlived the original grant.
            if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
              throw new Error(gt("This connection cannot reveal files on this environment."));
            }
            return openInEditor({
              environmentId,
              input: { cwd: path, editor: "file-manager", reveal: true },
            });
          },
        }
      : undefined;
  return { canOperateHost, canUseShellActions, openInEditor, reveal };
}
