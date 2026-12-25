import { scopeProjectRef } from "@kingscode/client-runtime/environment";
import { thrownErrorMessage } from "@kingscode/client-runtime/errors";
import { squashAtomCommandFailure } from "@kingscode/client-runtime/state/runtime";
import {
  threadRuntimeIsActive,
  type EnvironmentProject,
} from "@kingscode/client-runtime/state/shell";
import { AuthFilesystemWriteScope, type ScopedProjectRef } from "@kingscode/contracts";
import { msg, T, useGT } from "gt-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { AddProjectTarget } from "../hooks/useAddProjectTargets";
import { m } from "../i18n/messages";
import { formatBytes } from "../lib/formatBytes";
import {
  includedCounts,
  moveProjectToMachine,
  releaseScan,
  scanProject,
  trashOriginal,
  type Counts,
  type ProjectScan,
} from "../lib/moveProjectToMachine";
import { newProjectId } from "../lib/utils";
import { readLocalApi } from "../localApi";
import { useThreadShells } from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { DialogFooter, DialogPanel } from "./ui/dialog";
import { stackedThreadToast, toastManager } from "./ui/toast";

export function MoveProjectForm({
  project,
  target,
  onBusy,
  onCancel,
  onFinish,
  children,
}: {
  project: EnvironmentProject;
  target: AddProjectTarget;
  onBusy: (busy: boolean) => void;
  onCancel: () => void;
  onFinish: (ref: ScopedProjectRef) => void;
  children: ReactNode;
}) {
  const gt = useGT();
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const [scan, setScan] = useState<ProjectScan | null>(null);
  const [generation, rescan] = useState(0);
  const [include, setInclude] = useState<string[]>([]);
  const [remove, setRemove] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<Counts | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const { environmentId: source, id: projectId } = project;
  const canTrash = useEnvironmentScope(source, AuthFilesystemWriteScope);
  const running = useThreadShells().some(
    (thread) =>
      thread.environmentId === source &&
      thread.projectId === projectId &&
      threadRuntimeIsActive(thread.runtime),
  );

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- a scan owns a connection-local source snapshot until the dialog closes or the user rescans
  useEffect(() => {
    let disposed = false;
    let id: string | undefined;
    void scanProject({ environmentId: source, projectId }).then(
      (result) => {
        id = result.id;
        if (disposed) void releaseScan(source, id);
        else setScan(result);
      },
      (cause) => {
        if (!disposed)
          setError(thrownErrorMessage(cause, m) ?? m(msg("Could not scan this project.")));
      },
    );
    return () => {
      disposed = true;
      controller.current?.abort();
      if (id) void releaseScan(source, id);
    };
  }, [source, projectId, generation]);

  const skip = Object.keys(scan?.folders ?? {}).filter((path) => !include.includes(path));
  const total = scan && includedCounts(scan, skip);

  async function submit(path: string) {
    if (!scan || controller.current || !path) return;
    const abort = new AbortController();
    controller.current = abort;
    setProgress({ files: 0, bytes: 0 });
    onBusy(true);
    setError(null);
    let published: string | null = null;
    try {
      const result = await moveProjectToMachine({
        source,
        target: target.environmentId,
        scan,
        skip,
        path,
        signal: abort.signal,
        progress: setProgress,
        publishing: () => setPublishing(true),
      });
      published = result.root;
      const id = newProjectId();
      const created = await createProject({
        environmentId: target.environmentId,
        input: {
          projectId: id,
          title: project.title,
          workspaceRoot: result.root,
          createWorkspaceRootIfMissing: false,
          defaultModelSelection: null,
        },
      });
      if (created._tag === "Failure") throw squashAtomCommandFailure(created);
      if (remove && canTrash && !abort.signal.aborted) {
        try {
          const confirmed = await readLocalApi()?.dialogs.confirm(
            gt(
              "The copy at {destination} was verified. Move {source} to Trash, including any skipped folders?",
              { destination: result.root, source: project.workspaceRoot },
            ),
            { variant: "destructive" },
          );
          if (confirmed && !abort.signal.aborted)
            await trashOriginal(source, scan.id, result.checksum);
        } catch (cause) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt("Could not remove the original"),
              description: thrownErrorMessage(cause, m) ?? gt("The new project is ready."),
            }),
          );
        }
      }
      onFinish(scopeProjectRef(target.environmentId, created.value.id));
    } catch (cause) {
      if (abort.signal.aborted) {
        onCancel();
        return;
      }
      setProgress(null);
      setPublishing(false);
      setScan(null);
      onBusy(false);
      controller.current = null;
      setError(
        published
          ? gt("Copied to {path}, but could not open the project. The original was kept.", {
              path: published,
            })
          : (thrownErrorMessage(cause, m) ?? gt("Could not move the folder.")),
      );
    }
  }

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(String(new FormData(event.currentTarget).get("destination") ?? "").trim());
      }}
    >
      <DialogPanel>
        {progress && total ? (
          <div role="status" className="grid gap-2 text-sm">
            {publishing
              ? gt("Opening project…")
              : cancelled
                ? gt("Cancelling…")
                : progress.files === total.files && progress.bytes === total.bytes
                  ? gt("Verifying copy…")
                  : gt("Copying to {machine}…", { machine: target.label })}
            <progress
              className="w-full"
              aria-label={gt("Transfer progress")}
              value={progress.bytes + progress.files}
              max={Math.max(1, total.bytes + total.files)}
            />
            {gt("{done} of {files} files · {bytesDone} of {bytes}", {
              done: progress.files,
              files: total.files,
              bytesDone: formatBytes(progress.bytes),
              bytes: formatBytes(total.bytes),
            })}
          </div>
        ) : (
          <>
            {children}
            {running && (
              <p role="alert" className="text-sm">
                <T>
                  An agent is running in this project. Stop it first to avoid changes during the
                  copy.
                </T>
              </p>
            )}
            {error ? (
              <div role="alert" className="grid gap-2 text-destructive-foreground text-sm">
                {error}
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setError(null);
                    rescan(generation + 1);
                  }}
                >
                  <T>Scan again</T>
                </Button>
              </div>
            ) : scan && total ? (
              <div className="grid gap-2 text-sm">
                <strong>
                  {gt("{count, plural, one {# file} other {# files}} · {size}", {
                    count: total.files,
                    size: formatBytes(total.bytes),
                  })}
                </strong>
                {Object.keys(scan.folders).length > 0 ? (
                  <>
                    <p className="text-muted-foreground text-xs">
                      <T>Ignored build folders are skipped unless checked.</T>
                    </p>
                    <div className="max-h-28 overflow-auto rounded-md border">
                      {Object.entries(scan.folders).map(([path, counts]) => (
                        <label className="flex items-center gap-2 p-2 text-xs" key={path}>
                          <Checkbox
                            checked={include.includes(path)}
                            onCheckedChange={(checked) =>
                              setInclude(
                                checked
                                  ? [...include, path]
                                  : include.filter((item) => item !== path),
                              )
                            }
                          />
                          <span className="flex-1 truncate font-mono">{path}</span>
                          {formatBytes(counts.bytes)}
                        </label>
                      ))}
                    </div>
                  </>
                ) : (
                  <span className="text-muted-foreground text-xs">
                    <T>No folders will be skipped.</T>
                  </span>
                )}
                <label className="flex items-center gap-2">
                  <Checkbox
                    disabled={!canTrash}
                    checked={remove && canTrash}
                    onCheckedChange={setRemove}
                  />
                  <T>Remove the original from this machine when finished</T>
                </label>
                {!canTrash && (
                  <p className="text-muted-foreground text-xs">
                    <T>Removing the original requires permission to write files on this machine.</T>
                  </p>
                )}
              </div>
            ) : (
              <p role="status">
                <T>Scanning project…</T>
              </p>
            )}
          </>
        )}
      </DialogPanel>
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          disabled={publishing || cancelled}
          onClick={() => {
            if (controller.current) {
              setCancelled(true);
              controller.current.abort();
            } else onCancel();
          }}
        >
          <T>Cancel</T>
        </Button>
        {!progress && (
          <Button type="submit" disabled={!scan}>
            {gt("Move to {machine}", { machine: target.label })}
          </Button>
        )}
      </DialogFooter>
    </form>
  );
}
