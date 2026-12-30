import { scopeThreadRef } from "@kingscode/client-runtime/environment";
import type { EnvironmentThreadShell } from "@kingscode/client-runtime/state/models";
import { deriveWorkspaceMutationId } from "@kingscode/client-runtime/state/threads";
import { resolveProviderInstanceDisplayName } from "@kingscode/client-runtime/state/provider-instance-display";
import { AuthOrchestrationOperateScope } from "@kingscode/contracts";
import { formatDuration } from "@kingscode/shared/orchestrationTimingCopy";
import { formatUsd } from "@kingscode/shared/usageFormat";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, ColumnsIcon } from "@phosphor-icons/react";
import { type ReactNode, useState } from "react";

import { isElectron } from "~/env";
import { useNowSecond } from "../../hooks/useNowSecond";
import { useThreadActions } from "../../hooks/useThreadActions";
import {
  comparedThreadIsBusy,
  comparedThreads,
  threadRunTotals,
  threadsToArchive,
} from "../../lib/threadComparison";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import {
  readThreadShells,
  useThreadCheckpointSummaries,
  useThreadError,
  useThreadProjection,
  useThreadShells,
  useThreadStatus,
  useThreadVisibleTurnItems,
} from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { useFilesystemReadAccess } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { reviewEnvironment } from "../../state/review";
import { revisionedQuery } from "../../state/revisionedQuery";
import { useEnvironmentScope } from "../../state/session";
import { buildThreadRouteParams } from "../../threadRoutes";
import ChatMarkdown from "../ChatMarkdown";
import { DiffStatLabel } from "../chat/DiffStatLabel";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { resolveThreadStatusPill } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

const refOf = (thread: EnvironmentThreadShell) => scopeThreadRef(thread.environmentId, thread.id);

/** A small cost must not read as free. */
const formatCost = (usd: number) =>
  usd > 0 && usd < 0.01 ? `<${formatUsd(0.01)}` : formatUsd(usd);

/** The threads one task was sent to several models in, side by side. */
export function ComparePage() {
  const { groupId } = useParams({ from: "/_chat/compare/$groupId" });
  const gt = useGT();
  const navigate = useNavigate();
  const { archiveThread } = useThreadActions();
  const [keeping, setKeeping] = useState(false);
  // Threads of one send can share a creation time.
  const threads = comparedThreads(useThreadShells(), groupId).toSorted(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );

  const keep = async (kept: EnvironmentThreadShell, label: string) => {
    const others = threads.filter((thread) => thread.id !== kept.id);
    setKeeping(true);
    try {
      const confirmed = await readLocalApi()?.dialogs.confirm(
        gt(
          "Keep {model} and archive {count, plural, one {the other thread} other {the other {count} threads}}?\nArchiving deletes nothing, and you can restore the threads.\n\n{titles}",
          {
            model: label,
            count: others.length,
            // Threads can be moved into the group, so name what goes.
            titles: others.map((thread) => `• ${thread.title}`).join("\n"),
          },
        ),
      );
      if (!confirmed) return;
      const targets = threadsToArchive({
        kept,
        confirmed: others,
        current: comparedThreads(readThreadShells(), groupId),
      });
      if (targets === null) {
        toastManager.add({
          type: "error",
          title: gt("Nothing was archived"),
          description: gt("The threads changed while you were deciding. Check them and try again."),
        });
        return;
      }
      const results = await Promise.all(targets.map((thread) => archiveThread(refOf(thread))));
      const failed = results.filter((result) => result._tag === "Failure").length;
      if (failed > 0) {
        toastManager.add({
          type: "error",
          title: gt(
            "{count, plural, one {{count} thread could not be archived} other {{count} threads could not be archived}}",
            { count: failed },
          ),
          description: gt("Stop any that are still working, then try again."),
        });
        return;
      }
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(refOf(kept)),
      });
    } finally {
      setKeeping(false);
    }
  };

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <WorkspaceBreadcrumb ariaLabel={gt("Compare breadcrumb")} className="flex-1">
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate" dir="auto">
              {threads[0]?.group?.name ?? gt("Compare results")}
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
      </WorkspacePageHeader>
      {threads.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ColumnsIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>Nothing to compare</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Send one task to several models, and their results show here side by side.</T>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto p-4 sm:p-6">
          {threads.length > 1 && threads.some(comparedThreadIsBusy) ? (
            <p className="mb-4 text-sm text-muted-foreground">
              <T>You can keep one once the others have finished.</T>
            </p>
          ) : null}
          <ul className="grid grid-flow-row gap-4 md:auto-cols-[minmax(20rem,1fr)] md:grid-flow-col">
            {threads.map((thread) => (
              <ComparedThread
                key={`${thread.environmentId}:${thread.id}`}
                thread={thread}
                keepBlocked={
                  keeping ||
                  threads.length < 2 ||
                  threads.some((other) => other.id !== thread.id && comparedThreadIsBusy(other))
                }
                onKeep={(label) => void keep(thread, label)}
              />
            ))}
          </ul>
        </div>
      )}
    </SidebarInset>
  );
}

function ComparedThread(props: {
  readonly thread: EnvironmentThreadShell;
  readonly keepBlocked: boolean;
  readonly onKeep: (modelLabel: string) => void;
}) {
  const { thread } = props;
  const gt = useGT();
  const messages = useMessages();
  const ref = refOf(thread);
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const instanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const provider = useEnvironmentProviders()
    .get(thread.environmentId)
    ?.find((entry) => entry.instanceId === instanceId);
  const model = provider?.models.find((entry) => entry.slug === thread.modelSelection.model);
  const modelLabel = model
    ? getTriggerDisplayModelName(model, provider?.driver)
    : thread.modelSelection.model;
  const pill = resolveThreadStatusPill({ thread });
  const latestStatus = thread.latestRun?.status;
  const status = pill
    ? messages(pill.label)
    : latestStatus === "failed"
      ? gt("Failed", { $context: "thread status" })
      : latestStatus === "interrupted" || latestStatus === "cancelled"
        ? gt("Stopped", { $context: "thread status" })
        : latestStatus === "completed"
          ? gt("Done", { $context: "thread status" })
          : gt("Not started", { $context: "thread status" });
  return (
    <li className="flex min-w-0 flex-col gap-4 rounded-xl border border-border/60 bg-card p-4">
      <div className="flex min-w-0 items-center gap-2">
        {provider ? (
          <ProviderInstanceIcon
            driverKind={provider.driver}
            displayName={resolveProviderInstanceDisplayName(provider)}
            acpRegistryIconUrl={provider.iconUrl}
            iconClassName="size-4 shrink-0"
          />
        ) : null}
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium">{modelLabel}</h2>
        <span className={cn("shrink-0 text-xs", pill?.colorClass ?? "text-muted-foreground")}>
          {status}
        </span>
      </div>
      {thread.title !== thread.group?.name ? (
        <p className="-mt-2 truncate text-xs text-muted-foreground" dir="auto" title={thread.title}>
          {thread.title}
        </p>
      ) : null}
      <ComparedResult thread={thread} />
      <div className="mt-auto flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={!canOperate || props.keepBlocked}
          onClick={() => props.onKeep(modelLabel)}
        >
          <CheckIcon />
          <T>Keep this one</T>
        </Button>
        <Button
          size="sm"
          variant="outline"
          render={<Link to="/$environmentId/$threadId" params={buildThreadRouteParams(ref)} />}
        >
          <T>Open thread</T>
        </Button>
      </div>
    </li>
  );
}

function ComparedResult({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const gt = useGT();
  const messages = useMessages();
  const ref = refOf(thread);
  const projection = useThreadProjection(ref)?.projection ?? null;
  const error = useThreadError(ref);
  const loading = useThreadStatus(ref) !== "deleted" && projection === null;
  const nowMs = useNowSecond();
  const totals = threadRunTotals(projection?.runs ?? [], nowMs);
  const { canReadFiles } = useFilesystemReadAccess(thread.environmentId, messages);
  const workspaceMutationId = deriveWorkspaceMutationId(
    useThreadVisibleTurnItems(ref),
    useThreadCheckpointSummaries(ref).at(-1)?.completedAt ?? null,
  );
  const changes = useEnvironmentQuery(
    canReadFiles && thread.worktreePath !== null && totals.startCommitSha !== null
      ? revisionedQuery(
          reviewEnvironment.diffPreview({
            environmentId: thread.environmentId,
            input: {
              cwd: thread.worktreePath,
              mergeBase: totals.startCommitSha,
              metadataOnly: true,
              sourceKind: "branch-range",
            },
          }),
          workspaceMutationId,
        )
      : null,
    messages,
  );
  const files = changes.data?.sources.find((source) => source.kind === "branch-range")?.files;
  const reply = projection?.messages.findLast(
    (message) => message.role === "assistant" && message.text.trim() !== "",
  );
  const unknown = <span className="text-muted-foreground">{gt("Not available")}</span>;

  if (error !== null && projection === null) {
    return <p className="text-sm text-destructive">{error}</p>;
  }
  if (loading) {
    return (
      <p className="text-sm text-muted-foreground">
        <T>Loading…</T>
      </p>
    );
  }
  return (
    <>
      <dl className="grid grid-cols-3 gap-2 text-sm">
        <Fact label={gt("Time")}>
          {totals.workedMs === null ? unknown : formatDuration(totals.workedMs, messages)}
        </Fact>
        <Fact label={gt("Cost")}>
          {totals.costUsd === null ? unknown : formatCost(totals.costUsd)}
        </Fact>
        <Fact label={gt("Changes")}>
          {files ? (
            <DiffStatLabel
              layout="inline"
              additions={files.reduce((sum, file) => sum + file.additions, 0)}
              deletions={files.reduce((sum, file) => sum + file.deletions, 0)}
            />
          ) : (
            unknown
          )}
        </Fact>
      </dl>
      <section className="flex min-w-0 flex-col gap-1.5">
        <h3 className="text-xs font-medium text-muted-foreground">
          <T>Files changed</T>
        </h3>
        {files === undefined ? (
          <p className="text-sm text-muted-foreground">
            {changes.error ?? (changes.isPending ? gt("Loading…") : gt("Not available"))}
          </p>
        ) : files.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            <T>No files changed</T>
          </p>
        ) : (
          <ul className="max-h-48 overflow-y-auto text-xs">
            {files.map((file) => (
              <li key={file.path} className="flex items-center gap-2 py-0.5">
                <span className="min-w-0 flex-1 truncate font-mono" title={file.path}>
                  {file.path}
                </span>
                <DiffStatLabel
                  layout="inline"
                  additions={file.additions}
                  deletions={file.deletions}
                />
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="flex min-w-0 flex-col gap-1.5">
        <h3 className="text-xs font-medium text-muted-foreground">
          <T>Last reply</T>
        </h3>
        {reply ? (
          <div className="max-h-96 overflow-y-auto text-sm">
            <ChatMarkdown
              text={reply.text}
              cwd={thread.worktreePath ?? undefined}
              threadRef={ref}
              environmentId={thread.environmentId}
              isStreaming={reply.streaming}
            />
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            <T>No reply yet</T>
          </p>
        )}
      </section>
    </>
  );
}

function Fact(props: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{props.label}</dt>
      <dd className="truncate tabular-nums">{props.children}</dd>
    </div>
  );
}
