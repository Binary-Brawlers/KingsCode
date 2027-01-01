import { requestKingsCodeEnvironment } from "@kingscode/client/daemonClient";
import {
  getCloneDestinationPath,
  getCloneDestinationForPickedFolder,
} from "@kingscode/client-runtime/operations/projects";
import {
  getBrowseParentPath,
  inferProjectTitleFromPath,
} from "@kingscode/client-runtime/state/projects";
import type { EnvironmentId } from "@kingscode/contracts";
import { resolvePastedPath } from "@kingscode/shared/path";
import { T, useGT } from "gt-react";
import { ArrowUpIcon, FolderIcon, FolderPlusIcon } from "@phosphor-icons/react";
import { useId, useRef, useState } from "react";
import { filesystemEnvironment, useFilesystemReadAccess } from "../state/filesystem";
import { useEnvironmentQuery } from "../state/query";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

function breadcrumbs(path: string) {
  const result: string[] = [];
  let current: string | null = path;
  while (current && !result.includes(current)) {
    result.unshift(current);
    current = getBrowseParentPath(current);
  }
  return result;
}

export function MachineFolderPicker(props: {
  environmentId: EnvironmentId;
  label: string;
  base: string;
  name: string;
  canCreate: boolean;
  windows: boolean;
}) {
  const gt = useGT();
  const id = useId();
  const heading = useRef<HTMLDivElement>(null);
  const [folder, setFolder] = useState(props.base);
  const [override, setOverride] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [name, setName] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const access = useFilesystemReadAccess(props.environmentId);
  const requested = useEnvironmentQuery(
    access.canReadFiles
      ? filesystemEnvironment.browse({
          environmentId: props.environmentId,
          input: { partialPath: folder },
        })
      : null,
  );
  // The configured projects directory may not have been created yet.
  const fallback = folder === props.base && folder !== "~/" && !!requested.error;
  const home = useEnvironmentQuery(
    fallback && access.canReadFiles
      ? filesystemEnvironment.browse({
          environmentId: props.environmentId,
          input: { partialPath: "~/" },
        })
      : null,
  );
  const browse = fallback ? home : requested;
  const current = browse.data?.parentPath ?? (fallback ? "~/" : folder);
  const up = getBrowseParentPath(current);
  const entries =
    browse.data?.entries.filter(
      (entry) => hidden || (!entry.hidden && !entry.name.startsWith(".")),
    ) ?? [];
  const destination =
    override ??
    (folder === props.base
      ? getCloneDestinationPath(current, props.name)
      : getCloneDestinationForPickedFolder({
          pickedPath: current,
          cloneDirectoryName: props.name,
          caseSensitive: !props.windows,
        }));
  function open(path: string) {
    setFolder(path);
    setOverride(null);
    setError(null);
    setName(null);
    heading.current?.focus();
  }
  async function create() {
    if (!name?.trim() || creating) return;
    const trimmed = name.trim();
    if (trimmed === "." || trimmed === ".." || /[\\/:]/.test(trimmed)) {
      setError(gt("Enter a single folder name."));
      return;
    }
    setCreating(true);
    const path = getCloneDestinationPath(current, trimmed);
    try {
      await requestKingsCodeEnvironment(props.environmentId, "filesystem.mkdir", { path });
      browse.refresh();
      open(path);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt("Could not create the folder."));
    } finally {
      setCreating(false);
    }
  }
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label htmlFor={id}>{gt("Folder on {machine}", { machine: props.label })}</Label>
        <label className="ms-auto flex items-center gap-1.5 text-xs">
          <Checkbox checked={hidden} onCheckedChange={setHidden} />
          <T>Show hidden</T>
        </label>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={!props.canCreate || !browse.data || creating}
          onClick={() => {
            setName(name === null ? "" : null);
            setError(null);
          }}
        >
          <FolderPlusIcon aria-hidden />
          <T>New folder</T>
        </Button>
      </div>
      {fallback && (
        <p role="status" className="text-muted-foreground text-xs">
          <T>Could not open the default projects folder. Showing home instead.</T>
        </p>
      )}
      <div className="rounded-md border">
        <div
          ref={heading}
          tabIndex={-1}
          className="flex items-center overflow-x-auto border-b bg-muted/30 p-1"
          aria-label={current}
        >
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt("Go up one folder")}
            disabled={!up}
            onClick={() => up && open(up)}
          >
            <ArrowUpIcon aria-hidden />
          </Button>
          <nav className="flex" aria-label={gt("Folder path")}>
            {breadcrumbs(current).map((path, i) => (
              <Button
                type="button"
                variant="ghost"
                size="compact"
                key={path}
                aria-current={path === current ? "location" : undefined}
                onClick={() => open(path)}
              >
                {i > 0 && (
                  <span aria-hidden className="text-muted-foreground">
                    ›
                  </span>
                )}
                {inferProjectTitleFromPath(path) || path}
              </Button>
            ))}
          </nav>
        </div>
        {name !== null && (
          <div className="flex gap-2 border-b p-2">
            <Input
              autoFocus
              size="sm"
              aria-label={gt("New folder name")}
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void create();
                }
              }}
            />
            <Button
              type="button"
              size="sm"
              onClick={() => void create()}
              disabled={creating || !name.trim()}
            >
              <T>Create</T>
            </Button>
          </div>
        )}
        {error && (
          <p className="p-2 text-destructive-foreground text-xs" role="alert">
            {error}
          </p>
        )}
        <div className="max-h-36 overflow-auto p-1" key={current}>
          <div role="status" className="px-2 text-muted-foreground text-xs">
            {access.isPending || browse.isPending
              ? gt("Loading folders…")
              : !access.canReadFiles
                ? (access.error ?? gt("This connection cannot browse host folders."))
                : (browse.error ??
                  (entries.length === 0 ? (
                    gt("No folders here.")
                  ) : (
                    <span className="sr-only">
                      {gt("{count} folders in {path}", { count: entries.length, path: current })}
                    </span>
                  )))}
          </div>
          {entries.map((entry) => (
            <Button
              key={entry.fullPath}
              type="button"
              variant="ghost"
              size="sm"
              className="w-full justify-start gap-2"
              onClick={() => open(entry.fullPath)}
            >
              <FolderIcon aria-hidden />
              <span className="truncate">{entry.name}</span>
            </Button>
          ))}
        </div>
      </div>
      <Input
        id={id}
        name="destination"
        value={destination}
        required
        onChange={(e) => setOverride(resolvePastedPath(destination, e.target.value))}
        spellCheck={false}
        autoComplete="off"
      />
    </div>
  );
}
