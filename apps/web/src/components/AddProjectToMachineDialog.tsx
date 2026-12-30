import { m } from "../i18n/messages";
import { thrownErrorMessage } from "@kingscode/client-runtime/errors";
import { useParams } from "@tanstack/react-router";
import { scopeProjectRef } from "@kingscode/client-runtime/environment";
import {
  getAddProjectInitialQuery,
  getCloneDirectoryPath,
} from "@kingscode/client-runtime/operations/projects";
import { inferProjectTitleFromPath } from "@kingscode/client-runtime/state/projects";
import { MachineFolderPicker } from "./MachineFolderPicker";
import { MoveProjectForm } from "./MoveProjectForm";
import { useEnvironmentScope } from "../state/session";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type ProjectIgnoredFile,
  type ScopedProjectRef,
  resolveEnvironmentMachineKind,
} from "@kingscode/contracts";
import {
  type CloneProtocol,
  cloneUrlForProtocol,
  cloneUrlProtocol,
  withoutRemoteUrlCredentials,
} from "@kingscode/shared/cloneUrl";
import { ArrowRightIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { T, useGT, Var } from "gt-react";
import { create } from "zustand";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { useAddProjectTargets, type AddProjectTarget } from "../hooks/useAddProjectTargets";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useLogicalProjectEnvironments } from "../hooks/useLogicalProjectEnvironments";
import {
  COPIED_FILES_MAX_COUNT,
  COPYABLE_FILE_MAX_BYTES,
  addProjectToMachine,
  isDefaultCopiedFile,
} from "../lib/addProjectToMachine";
import { formatBytes } from "../lib/formatBytes";
import { seedDraftModelSelection } from "../lib/seedDraftModelSelection";
import { newProjectId } from "../lib/utils";
import { readProject, subscribeProject, useProject } from "../state/entities";
import { useEnvironments } from "../state/environments";
import { holdProjectCloneToasts, silenceProjectCloneToasts } from "../state/projectClones";
import { projectEnvironment } from "../state/projects";
import { useDebouncedValue } from "../state/queries";
import { useEnvironmentQuery } from "../state/query";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { MiddleTruncate } from "./ui/middle-truncate";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { Toggle, ToggleGroup } from "./ui/toggle-group";

interface AddProjectToMachineRequest {
  readonly projectRef: ScopedProjectRef;
  readonly targetEnvironmentId: EnvironmentId | null;
}

const useRequest = create<{ request: AddProjectToMachineRequest | null; session: number }>(() => ({
  request: null,
  session: 0,
}));

let endRequestWithProject: (() => void) | null = null;

/** Opens the dialog that copies a project onto another connected machine. */
export function openAddProjectToMachine(request: AddProjectToMachineRequest) {
  if (readProject(request.projectRef) === null) return;
  endRequestWithProject?.();
  // The request ends when its project goes away, so a project that comes back
  // later cannot reopen a dialog nobody asked for.
  endRequestWithProject = subscribeProject(request.projectRef, (project) => {
    if (project === null) close();
  });
  useRequest.setState((state) => ({ request, session: state.session + 1 }));
}

function close() {
  endRequestWithProject?.();
  endRequestWithProject = null;
  useRequest.setState({ request: null });
}

export function AddProjectToMachineDialogHost() {
  const request = useRequest((state) => state.request);
  const session = useRequest((state) => state.session);
  return request ? <AddProjectToMachineDialog key={session} request={request} /> : null;
}

function AddProjectToMachineDialog({ request }: { request: AddProjectToMachineRequest }) {
  const gt = useGT();
  const project = useProject(request.projectRef);
  const handleNewThread = useNewThreadHandler();
  const { draftId: routeDraftId } = useParams({ strict: false });
  const { environments } = useEnvironments();
  const targets = useAddProjectTargets(project, useLogicalProjectEnvironments(project, false));
  const [targetId, setTargetId] = useState(
    request.targetEnvironmentId ?? targets[0]?.environmentId ?? null,
  );
  const [busyTarget, setBusyTarget] = useState<AddProjectTarget | null>(null);
  const target =
    busyTarget ??
    (targetId ? targets.find((t) => t.environmentId === targetId) : targets[0]) ??
    null;
  const [choice, setChoice] = useState<"move" | "clone" | null>(null);
  const source = environments.find((env) => env.environmentId === request.projectRef.environmentId);
  // An environment on an older version reports the remote URL as configured, login included.
  const sourceUrl = withoutRemoteUrlCredentials(
    project?.repositoryIdentity?.origin?.remoteUrl ||
      project?.repositoryIdentity?.locator.remoteUrl ||
      "",
  );
  const [protocol, setProtocol] = useState<CloneProtocol | null>(() => cloneUrlProtocol(sourceUrl));
  const sshUrl = cloneUrlForProtocol(sourceUrl, "ssh");
  const httpsUrl = cloneUrlForProtocol(sourceUrl, "https");
  const remoteUrl =
    (protocol === "ssh" ? sshUrl : protocol === "https" ? httpsUrl : null) ?? sourceUrl;

  const targetEnvironment = environments.find((env) => env.environmentId === target?.environmentId);
  const mode = busyTarget || !sourceUrl ? "move" : choice;
  const capabilities = source?.serverConfig?.environment.capabilities;
  const canRead = useEnvironmentScope(request.projectRef.environmentId, AuthFilesystemReadScope);
  const canWrite = useEnvironmentScope(target?.environmentId ?? null, AuthFilesystemWriteScope);
  const canAdd = useEnvironmentScope(target?.environmentId ?? null, AuthOrchestrationOperateScope);
  const canClone = useEnvironmentScope(target?.environmentId ?? null, AuthSourceControlWriteScope);
  const targetSupportsMove =
    targetEnvironment?.serverConfig?.environment.capabilities?.projectTransfer === true;
  const outdated = [
    capabilities?.projectTransfer !== true ? source?.label : null,
    !targetSupportsMove ? target?.label : null,
  ].filter(Boolean);
  const blocked =
    !target || source?.connection.phase !== "connected"
      ? gt("The machine is disconnected. Reconnect to continue.")
      : mode === "move" && outdated.length > 0
        ? gt("Update KingsCode on {machines} to move a folder.", { machines: outdated.join(", ") })
        : !canAdd
          ? gt("This connection cannot add projects.")
          : mode === "move" && (!canRead || !canWrite)
            ? gt("Moving requires read access on the source and write access on the destination.")
            : mode === "clone" && !canClone
              ? gt("This connection cannot clone repositories.")
              : null;
  const canListFiles = mode === "clone" && capabilities?.ignoredFileListing === true;
  const canSearchFiles = canListFiles && capabilities?.ignoredFileSearch === true;
  const allIgnoredFiles = useEnvironmentQuery(
    project && canListFiles
      ? projectEnvironment.listIgnoredFiles({
          environmentId: project.environmentId,
          input: { cwd: project.workspaceRoot },
        })
      : null,
  );
  const [fileQuery, setFileQuery] = useState("");
  const sentFileQuery = useDebouncedValue(fileQuery.trim(), 120);
  const searching = canSearchFiles && sentFileQuery.length > 0;
  const searchedFiles = useEnvironmentQuery(
    project && searching
      ? projectEnvironment.listIgnoredFiles({
          environmentId: project.environmentId,
          input: { cwd: project.workspaceRoot, query: sentFileQuery },
        })
      : null,
  );
  const ignoredFiles = searching ? searchedFiles : allIgnoredFiles;
  const files = ignoredFiles.data?.files ?? [];
  // Keyed by path with the file kept, so picks made under one search survive the next.
  const [selected, setSelected] = useState<ReadonlyMap<string, ProjectIgnoredFile> | null>(null);
  const selectedFiles = selected ?? defaultSelection(allIgnoredFiles.data?.files ?? []);
  const copyable = files.filter((file) => file.byteLength <= COPYABLE_FILE_MAX_BYTES);
  const allCopyableSelected = copyable.every((file) => selectedFiles.has(file.path));
  const atSelectionLimit = selectedFiles.size >= COPIED_FILES_MAX_COUNT;
  const selectedBytes = [...selectedFiles.values()].reduce(
    (total, file) => total + file.byteLength,
    0,
  );

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The project or every target can vanish while the dialog is open. Submitting
  // before the file list loads would silently skip the default .env copies.
  const unavailable =
    project === null ||
    target === null ||
    (canListFiles && allIgnoredFiles.data === null && allIgnoredFiles.error === null);
  const toggleFile = (file: ProjectIgnoredFile, checked: boolean) => {
    const next = new Map(selectedFiles);
    if (!checked) next.delete(file.path);
    else if (!atSelectionLimit) next.set(file.path, file);
    setSelected(next);
  };
  const toggleShownFiles = () => {
    const next = new Map(selectedFiles);
    for (const file of copyable) {
      if (allCopyableSelected) next.delete(file.path);
      else if (next.size < COPIED_FILES_MAX_COUNT) next.set(file.path, file);
    }
    setSelected(next);
  };

  // Lands the user on the new machine right away; its composer shows the clone
  // and holds sends until it finishes. A draft open on the source project moves
  // over with whatever was typed in it.
  const openAddedProject = (targetRef: ScopedProjectRef) => {
    const drafts = useComposerDraftStore.getState();
    const draftId = routeDraftId as DraftId | undefined;
    const draft = draftId ? drafts.getDraftSession(draftId) : null;
    if (
      draftId &&
      draft &&
      !draft.promotedTo &&
      draft.environmentId === request.projectRef.environmentId &&
      draft.projectId === request.projectRef.projectId
    ) {
      drafts.setDraftThreadContext(draftId, {
        projectRef: targetRef,
        environmentSelection: "manual",
        loadBalancedEnvironmentId: null,
      });
      seedDraftModelSelection(draftId, targetRef);
      return;
    }
    void handleNewThread(targetRef);
  };

  const submit = async (destinationPath: string) => {
    if (!project || !target || submitting) return;
    if (destinationPath.trim().length === 0) {
      setError(gt("Choose a folder on the other machine."));
      return;
    }
    setSubmitting(true);
    setError(null);
    const requestedId = newProjectId();
    // The clone list can arrive before the start reply.
    const releaseToastHold = holdProjectCloneToasts(
      scopeProjectRef(target.environmentId, requestedId),
    );
    try {
      const projectId = await addProjectToMachine({
        source: { environmentId: project.environmentId, cwd: project.workspaceRoot },
        subdirectory: projectSubdirectory(
          project.repositoryIdentity?.rootPath,
          project.workspaceRoot,
        ),
        target: { environmentId: target.environmentId, label: target.label },
        projectId: requestedId,
        title: project.title,
        remoteUrl,
        destinationPath: destinationPath.trim(),
        files: [...selectedFiles.keys()],
      });
      if (useRequest.getState().request === request) {
        const targetRef = scopeProjectRef(target.environmentId, projectId);
        silenceProjectCloneToasts(targetRef);
        close();
        openAddedProject(targetRef);
      }
    } catch (cause) {
      setError(thrownErrorMessage(cause, m) ?? gt("Could not start the clone."));
      setSubmitting(false);
    }
    releaseToastHold();
  };

  const options = (
    <>
      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <span className="flex min-w-0 items-center gap-1.5 font-medium text-sm">
            <EnvironmentMachineIcon
              kind={resolveEnvironmentMachineKind(source?.serverConfig ?? null)}
              className="size-3.5 shrink-0"
            />
            <span className="truncate">{source?.label ?? gt("This machine")}</span>
          </span>
          <span className="flex min-w-0 font-mono text-muted-foreground text-xs">
            <MiddleTruncate value={project?.workspaceRoot ?? ""} />
          </span>
        </div>
        <div className="flex w-28 flex-col items-center gap-0.5 text-muted-foreground text-xs">
          <span className="flex w-full items-center">
            <span className="h-px flex-1 bg-border" />
            <ArrowRightIcon className="-ms-1 size-3.5" aria-hidden />
          </span>
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          {targets.length > 1 || (!target && targets.length > 0) ? (
            <Select
              value={target?.environmentId ?? null}
              onValueChange={(value) => {
                if (value) {
                  setTargetId(value);
                  setError(null);
                }
              }}
              items={targets.map((t) => ({ value: t.environmentId, label: t.label }))}
            >
              <SelectTrigger size="sm" aria-label={gt("Machine to add the project to")}>
                {target ? (
                  <EnvironmentMachineIcon kind={target.machine} className="size-3.5" />
                ) : null}
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {targets.map((t) => (
                  <SelectItem key={t.environmentId} value={t.environmentId}>
                    <span className="inline-flex items-center gap-1.5">
                      <EnvironmentMachineIcon kind={t.machine} className="size-3" />
                      {t.label}
                    </span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : (
            <span className="flex min-w-0 items-center gap-1.5 font-medium text-sm">
              {target ? (
                <EnvironmentMachineIcon kind={target.machine} className="size-3.5 shrink-0" />
              ) : null}
              <span className="truncate">{target?.label ?? gt("No machine available")}</span>
            </span>
          )}
        </div>
      </div>
      <div className="grid gap-2">
        <div className="flex flex-wrap gap-2">
          <Button
            className="flex-1 aria-pressed:border-primary/60 aria-pressed:bg-primary/10"
            variant={mode === "move" ? "secondary" : "outline"}
            type="button"
            aria-pressed={mode === "move"}
            onClick={() => {
              setChoice("move");
              setError(null);
            }}
          >
            <T>Move the whole folder</T>
          </Button>
          {sourceUrl && (
            <Button
              className="flex-1 aria-pressed:border-primary/60 aria-pressed:bg-primary/10"
              variant={mode === "clone" ? "secondary" : "outline"}
              type="button"
              aria-pressed={mode === "clone"}
              onClick={() => {
                setChoice("clone");
                setError(null);
              }}
            >
              <T>Clone from Git</T>
            </Button>
          )}
        </div>
        <p className="text-muted-foreground text-xs">
          {mode === null
            ? gt("Move keeps local changes and .env files. Clone starts from the Git remote.")
            : mode === "clone"
              ? gt("Clone from the remote and bring selected ignored files.")
              : gt(
                  "Keep local changes, Git history, branches, stashes and .env files. The original stays unless you choose to remove it.",
                )}
        </p>
        {!sourceUrl && (
          <p className="text-muted-foreground text-xs">
            <T>This project has no Git remote, so it can only be moved.</T>
          </p>
        )}
      </div>
      {blocked && (
        <p role="alert" className="text-destructive-foreground text-sm">
          {blocked}
        </p>
      )}
    </>
  );
  const picker = target && project && (
    <MachineFolderPicker
      key={target.environmentId + mode}
      environmentId={target.environmentId}
      label={target.label}
      base={getAddProjectInitialQuery(
        targetEnvironment?.serverConfig?.settings.addProjectBaseDirectory ||
          targetEnvironment?.serverConfig?.newProjectsRoot,
      )}
      name={
        mode === "move"
          ? inferProjectTitleFromPath(project.workspaceRoot)
          : getCloneDirectoryPath(
              sourceUrl,
              targetEnvironment?.serverConfig?.settings.ghqCloneLayout === true,
            )
      }
      windows={targetEnvironment?.serverConfig?.environment.platform.os === "windows"}
      canCreate={canWrite && targetSupportsMove}
    />
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busyTarget) close();
      }}
    >
      <DialogPopup className="sm:max-w-xl" showCloseButton={!busyTarget}>
        <DialogHeader>
          <DialogTitle>
            <T>Add to another machine</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              How would you like to bring over{" "}
              <Var>{project?.repositoryIdentity?.displayName ?? project?.title}</Var>?
            </T>
          </DialogDescription>
        </DialogHeader>
        {project && target && mode === "move" && (busyTarget || !blocked) ? (
          <MoveProjectForm
            key={target.environmentId}
            project={project}
            target={target}
            onBusy={(busy) => setBusyTarget(busy ? target : null)}
            onCancel={close}
            onFinish={(ref) => {
              if (useRequest.getState().request === request) {
                close();
                openAddedProject(ref);
              }
            }}
          >
            {options}
            {picker}
          </MoveProjectForm>
        ) : mode !== "clone" || blocked ? (
          <>
            <DialogPanel>{options}</DialogPanel>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={close}>
                <T>Cancel</T>
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form
            className="flex min-h-0 flex-col"
            onSubmit={(event) => {
              event.preventDefault();
              void submit(String(new FormData(event.currentTarget).get("destination") ?? ""));
            }}
          >
            <DialogPanel>
              {options}
              <div className="flex flex-col gap-1.5">
                <Label>
                  <T>Clone over</T>
                </Label>
                {sshUrl && httpsUrl ? (
                  <ToggleGroup
                    aria-label={gt("Clone protocol")}
                    value={protocol ? [protocol] : []}
                    onValueChange={(next) => {
                      const value = next[0];
                      if (value === "ssh" || value === "https") setProtocol(value);
                    }}
                  >
                    <Toggle value="ssh">SSH</Toggle>
                    <Toggle value="https">HTTPS</Toggle>
                  </ToggleGroup>
                ) : null}
                <span className="truncate font-mono text-muted-foreground text-xs">
                  {remoteUrl}
                </span>
              </div>

              {picker}
              {canListFiles ? (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center gap-2">
                    <Label className="flex-1">
                      <T>Copy ignored files</T>
                    </Label>
                    {copyable.length > 0 ? (
                      <>
                        <span className="text-muted-foreground text-xs">
                          {gt("{selected} of {total}", {
                            selected: selectedFiles.size,
                            total: allIgnoredFiles.data?.files.length ?? 0,
                          })}
                          {selectedBytes > 0 ? ` · ${formatBytes(selectedBytes)}` : ""}
                        </span>
                        <Button type="button" variant="ghost" size="xs" onClick={toggleShownFiles}>
                          {allCopyableSelected
                            ? gt("None", { $context: "select no files" })
                            : gt("All", { $context: "select all files" })}
                        </Button>
                      </>
                    ) : null}
                  </div>
                  {canSearchFiles && (allIgnoredFiles.data?.truncated || fileQuery.length > 0) ? (
                    // Native search inputs clear on Escape even during IME composition.
                    <Input
                      size="sm"
                      type="text"
                      role="searchbox"
                      enterKeyHint="search"
                      aria-label={gt("Search ignored files")}
                      placeholder={gt("Search ignored files")}
                      value={fileQuery}
                      maxLength={256}
                      onChange={(event) => setFileQuery(event.target.value)}
                      onKeyDown={(event) => {
                        // Enter would otherwise submit the clone.
                        if (event.key === "Enter") event.preventDefault();
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        if (event.key === "Escape" && (fileQuery || event.repeat)) {
                          event.preventDefault();
                          event.stopPropagation();
                          setFileQuery("");
                        }
                      }}
                      spellCheck={false}
                      autoComplete="off"
                    />
                  ) : null}
                  {ignoredFiles.error ? (
                    <p className="text-destructive-foreground text-xs">{ignoredFiles.error}</p>
                  ) : files.length === 0 ? (
                    <p className="text-muted-foreground text-xs">
                      {!ignoredFiles.isSuccess
                        ? gt("Finding ignored files…")
                        : searching
                          ? gt("No ignored files match.")
                          : gt("No ignored files to copy.")}
                    </p>
                  ) : (
                    <div className="max-h-52 overflow-y-auto rounded-md border">
                      {files.map((file) => (
                        <IgnoredFileRow
                          key={file.path}
                          file={file}
                          checked={selectedFiles.has(file.path)}
                          disabled={atSelectionLimit && !selectedFiles.has(file.path)}
                          onCheckedChange={(checked) => toggleFile(file, checked)}
                        />
                      ))}
                    </div>
                  )}
                  {ignoredFiles.data?.truncated ? (
                    <p className="text-muted-foreground text-xs">
                      {canSearchFiles
                        ? gt(
                            "{count, plural, one {Showing the first {count} files. Search to find the rest.} other {Showing the first {count} files. Search to find the rest.}}",
                            {
                              count: files.length,
                            },
                          )
                        : gt(
                            "{count, plural, one {Showing the first {count} files.} other {Showing the first {count} files.}}",
                            { count: files.length },
                          )}
                    </p>
                  ) : null}
                  <p className="text-muted-foreground text-xs">
                    <T>
                      Files are copied after the clone finishes. Folders git ignores whole, like
                      node_modules, are left out.
                    </T>
                  </p>
                </div>
              ) : null}

              {error ? <p className="text-destructive-foreground text-sm">{error}</p> : null}
            </DialogPanel>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={close}>
                <T>Cancel</T>
              </Button>
              <Button type="submit" disabled={unavailable || submitting}>
                {submitting
                  ? gt("Starting…")
                  : target
                    ? gt("Clone to {machine}", { machine: target.label })
                    : gt("Clone to machine")}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogPopup>
    </Dialog>
  );
}

/**
 * A project can be rooted below its repository's top folder. The clone lands
 * at the top, so copied files keep the same path below it.
 */
function projectSubdirectory(repositoryRoot: string | undefined, workspaceRoot: string) {
  if (!repositoryRoot) return "";
  const prefix = repositoryRoot.replace(/[\\/]+$/, "");
  const rest = workspaceRoot.slice(prefix.length);
  return workspaceRoot.startsWith(prefix) && /^[\\/]/.test(rest)
    ? rest.slice(1).replaceAll("\\", "/")
    : "";
}

function defaultSelection(
  files: readonly ProjectIgnoredFile[],
): ReadonlyMap<string, ProjectIgnoredFile> {
  return new Map(
    files
      .filter(
        (file) => file.byteLength <= COPYABLE_FILE_MAX_BYTES && isDefaultCopiedFile(file.path),
      )
      .map((file) => [file.path, file]),
  );
}

function IgnoredFileRow({
  file,
  checked,
  disabled,
  onCheckedChange,
}: {
  file: ProjectIgnoredFile;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const gt = useGT();
  const tooLarge = file.byteLength > COPYABLE_FILE_MAX_BYTES;
  return (
    <label className="flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-sm not-last:border-b has-disabled:cursor-not-allowed has-disabled:opacity-64">
      <Checkbox
        checked={checked}
        disabled={tooLarge || disabled}
        onCheckedChange={onCheckedChange}
      />
      <span className="min-w-0 flex-1 truncate font-mono text-xs">{file.path}</span>
      <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
        {tooLarge ? gt("Over 1 MB") : formatBytes(file.byteLength)}
      </span>
    </label>
  );
}
