import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@kingscode/client-runtime/errors";
import type { EnvironmentThreadShell } from "@kingscode/client-runtime/state/models";
import { squashAtomCommandFailure } from "@kingscode/client-runtime/state/runtime";
import {
  threadGroupEditTargets,
  threadGroupName,
} from "@kingscode/client-runtime/state/thread-groups";
import type { ThreadGroup } from "@kingscode/contracts";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { TreeStructureIcon } from "@phosphor-icons/react";
import { lazy, Suspense, useState } from "react";
import { create } from "zustand";

import { useArchivedThreadSnapshots } from "../lib/archivedThreadsState";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentThreadGroupsEnabled, readThreadShells } from "../state/entities";
import { useEnvironments } from "../state/environments";
import { environmentThreadShells, threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { textDirection } from "../textDirection";
import { ThreadGroupIcon } from "./ProjectFavicon";
import { isArchivedMembersPending } from "./ThreadGroupDialog.logic";
import { Button } from "./ui/button";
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
import { toastManager } from "./ui/toast";

// The full Lucide set loads only when a group is edited.
const GroupIconEditor = lazy(() => import("./ThreadGroupIconEditor"));

type Thread = EnvironmentThreadShell;
type Request =
  | { kind: "add"; threads: readonly Thread[] }
  | { kind: "rename" | "dissolve"; threads: readonly Thread[]; group: ThreadGroup };

const useRequest = create<{ request: (Request & { key: string }) | null }>(() => ({
  request: null,
}));

export function openThreadGroupDialog(request: Request) {
  useRequest.setState({ request: { ...request, key: randomUUID() } });
}

export function ThreadGroupDialogHost() {
  const request = useRequest((s) => s.request);
  if (!request) return null;
  const close = () => {
    if (useRequest.getState().request === request) useRequest.setState({ request: null });
  };
  return <ThreadGroupDialog key={request.key} request={request} close={close} />;
}

/** The fields a group change needs, so archived rows outside the live shell can be edited. */
type GroupTarget = Pick<Thread, "environmentId" | "id" | "group">;
export type ThreadGroupChange<T extends GroupTarget = Thread> = {
  readonly thread: T;
  readonly group: ThreadGroup | null;
};

/** The changes that take each grouped thread out of its group. */
export function ungrouped(threads: readonly Thread[]): ThreadGroupChange[] {
  return threads.flatMap((thread) => (thread.group ? [{ thread, group: null }] : []));
}

/**
 * The groups a menu offers for `threads`, by name: each unsettled group that does not hold all
 * of them.
 * Null when a thread's machine has Thread groups off, so the menu has no group items.
 */
export function joinableGroups(threads: readonly Thread[]): ThreadGroup[] | null {
  if (!threads.every((thread) => readEnvironmentThreadGroupsEnabled(thread.environmentId))) {
    return null;
  }
  return appAtomRegistry
    .get(environmentThreadShells.listedThreadGroupsAtom)
    .filter((group) => threads.some((thread) => thread.group?.id !== group.id));
}

/**
 * Moves threads into or out of groups, each on its own environment. A thread that changed group
 * since the caller read it keeps its newer group. Returns the changes that failed.
 */
export function useSetThreadGroups() {
  const gt = useGT();
  const m = useMessages();
  const setGroup = useOrchestrationCommand(threadEnvironment.setGroup, { reportFailure: false });
  return async <T extends GroupTarget>(
    changes: readonly ThreadGroupChange<T>[],
  ): Promise<readonly ThreadGroupChange<T>[]> => {
    const results = await Promise.all(
      changes.map(({ thread, group }) =>
        setGroup({
          environmentId: thread.environmentId,
          input: { threadId: thread.id, group, expectedGroup: thread.group ?? null },
        }),
      ),
    );
    const failed = results.find((result) => result._tag === "Failure");
    if (failed) {
      toastManager.add({
        type: "error",
        title: gt("Some threads could not be updated"),
        description:
          thrownErrorMessage(squashAtomCommandFailure(failed), m) ??
          gt("Check the connection and try again."),
      });
    }
    return changes.filter((_, index) => results[index]?._tag === "Failure");
  };
}

const EMPTY_THREAD_GROUPS_ATOM = Atom.make<ReadonlyArray<ThreadGroup>>(Object.freeze([]));
const ZERO_MEMBER_COUNT_ATOM = Atom.make(0);

const visibleGroupMemberCountAtom = Atom.family((groupId: string) =>
  Atom.make(
    (get) =>
      get(environmentThreadShells.navigationThreadShellsAtom).filter(
        (thread) => thread.group?.id === groupId,
      ).length,
  ),
);

function ThreadGroupDialog({ request, close }: { request: Request; close: () => void }) {
  const gt = useGT();
  const groups = useAtomValue(
    request.kind === "add"
      ? environmentThreadShells.listedThreadGroupsAtom
      : EMPTY_THREAD_GROUPS_ATOM,
  );
  const memberCount = useAtomValue(
    request.kind === "rename"
      ? visibleGroupMemberCountAtom(request.group.id)
      : ZERO_MEMBER_COUNT_ATOM,
  );
  const [name, setName] = useState(request.kind === "rename" ? request.group.name : "");
  // The heading may miss the icon when a filter hides the member that holds it.
  const [icon, setIcon] = useState<ThreadGroup["icon"] | null>(() =>
    request.kind === "rename"
      ? (request.group.icon ??
        readThreadShells().find(
          (thread) => thread.group?.id === request.group.id && thread.group.icon,
        )?.group?.icon)
      : undefined,
  );
  const [busy, setBusy] = useState(false);
  // Rename and ungroup also cover archived members, which the live shell does not hold.
  const { environments } = useEnvironments();
  const archived = useArchivedThreadSnapshots(
    request.kind === "add" ? [] : environments.map((environment) => environment.environmentId),
  );
  // A group this dialog created, so retrying the threads that failed puts them in the same group.
  const [createdGroup, setCreatedGroup] = useState<ThreadGroup | null>(null);
  // After a partial failure, retry only the threads that did not move: the moved ones no longer
  // match their snapshot group, so resending them would fail the server's membership check.
  const [pendingThreads, setPendingThreads] = useState(
    request.kind === "add" ? request.threads : [],
  );
  const setGroups = useSetThreadGroups();
  const removing = request.kind === "dissolve";
  const groupName = threadGroupName(name);
  // Match only offered groups so typing a name cannot silently reopen a settled group.
  const namedGroup =
    request.kind === "add"
      ? groups.find((g) => g.name.toLowerCase() === groupName?.toLowerCase())
      : undefined;

  const apply = async (target: ThreadGroup | null) => {
    setBusy(true);
    // A rename or ungroup covers every member, including threads a filter or the archive hides.
    if (request.kind !== "add") {
      const archivedMembers = archived.snapshots.flatMap(({ environmentId, snapshot }) =>
        snapshot.threads.flatMap((thread) =>
          thread.group?.id === request.group.id
            ? [{ environmentId, id: thread.id, group: thread.group }]
            : [],
        ),
      );
      const targets = threadGroupEditTargets(
        [...readThreadShells(), ...archivedMembers],
        request.group.id,
      );
      const failed = await setGroups(targets.map((thread) => ({ thread, group: target })));
      if (failed.length === 0) close();
      else setBusy(false);
      return;
    }
    const failed = await setGroups(pendingThreads.map((thread) => ({ thread, group: target })));
    if (failed.length === 0) {
      close();
      return;
    }
    if (target && !groups.some((group) => group.id === target.id)) setCreatedGroup(target);
    setPendingThreads(failed.map((change) => change.thread));
    setBusy(false);
  };

  const title =
    request.kind === "rename"
      ? gt("Edit group")
      : removing
        ? gt("Ungroup threads")
        : gt("Add to group");
  const submit = () => {
    if (busy) return;
    if (removing) return void apply(null);
    if (groupName === null || icon === null) return;
    void apply(
      request.kind === "rename"
        ? { id: request.group.id, name: groupName, ...(icon ? { icon } : {}) }
        : (namedGroup ??
            (createdGroup?.name === groupName
              ? createdGroup
              : { id: randomUUID(), name: groupName })),
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className={request.kind === "rename" ? "sm:w-[34rem]" : "sm:max-w-md"}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <span className="flex items-center gap-2">
                <TreeStructureIcon className="size-4" />
                {title}
              </span>
            </DialogTitle>
            {removing ? (
              <DialogDescription>
                <T>Threads stay in their current lists.</T>
              </DialogDescription>
            ) : request.kind === "rename" ? (
              <DialogDescription>
                <T>Change the group's name, icon, and color.</T>
              </DialogDescription>
            ) : null}
          </DialogHeader>
          <DialogPanel>
            {request.kind === "rename" ? (
              <Suspense fallback={<div className="h-[34rem]" />}>
                <GroupIconEditor
                  name={name}
                  onNameChange={setName}
                  fallbackName={request.group.name}
                  icon={icon}
                  onIconChange={setIcon}
                  count={memberCount}
                />
              </Suspense>
            ) : removing ? null : (
              <Input
                aria-label={gt("Group name")}
                dir="auto"
                autoFocus
                placeholder={gt("Group name")}
                value={name}
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
              />
            )}
            {request.kind === "add" && groups.length > 0 ? (
              <div className="mt-3 flex flex-col">
                {groups
                  .filter(
                    (g) =>
                      request.threads.some((t) => t.group?.id !== g.id) &&
                      g.name.toLowerCase().includes((groupName ?? "").toLowerCase()),
                  )
                  .map((g) => (
                    <button
                      key={g.id}
                      type="button"
                      disabled={busy}
                      onClick={() => void apply(g)}
                      className="flex h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent"
                    >
                      <ThreadGroupIcon
                        icon={g.icon}
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                      <span className="truncate" dir={textDirection(g.name)}>
                        {g.name}
                      </span>
                    </button>
                  ))}
              </div>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            {request.kind !== "add" && archived.error !== null ? (
              <div
                role="alert"
                className="mr-auto flex items-center gap-2 text-sm text-destructive"
              >
                <span>{archived.error}</span>
                <Button type="button" size="sm" variant="outline" onClick={archived.refresh}>
                  <T>Retry</T>
                </Button>
              </div>
            ) : null}
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              disabled={
                busy ||
                // Wait for archived members so a rename or ungroup does not miss them.
                (request.kind !== "add" && isArchivedMembersPending(archived)) ||
                (!removing && (groupName === null || icon === null))
              }
            >
              {removing
                ? title
                : request.kind === "rename"
                  ? gt("Save")
                  : namedGroup
                    ? gt("Add to group")
                    : gt("Create group")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
