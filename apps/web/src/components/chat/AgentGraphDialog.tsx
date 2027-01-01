/**
 * The agent graph: every subagent in a thread's tree, from its top agent down, shown as an
 * indented tree or as connected cards. Each agent shows its live status, task, outcome and the
 * background work it left running; clicking one opens its thread.
 */
import { useAtomValue } from "@effect/atom-react";
import {
  countAgentGraph,
  deriveAgentGraph,
  resolveAgentGraphRootThreadId,
  type AgentGraphNode,
} from "@kingscode/client-runtime/state/agent-graph";
import { threadKey } from "@kingscode/client-runtime/state/entities";
import { scopeThreadRef } from "@kingscode/client-runtime/environment";
import type { SideThreadOpenIntent } from "@kingscode/client-runtime/side-thread";
import {
  formatSubagentDisplayTitle,
  subagentCardDetail,
} from "@kingscode/client-runtime/state/subagent-display";
import type {
  EnvironmentId,
  OrchestrationV2PendingBackgroundTask,
  ScopedThreadRef,
  ServerProvider,
  ThreadId,
} from "@kingscode/contracts";
import { deriveSubagentElapsedMs } from "@kingscode/shared/orchestrationTiming";
import { useNavigate } from "@tanstack/react-router";
import { RobotIcon, TreeStructureIcon, ShareNetworkIcon, TerminalIcon } from "@phosphor-icons/react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState, type ButtonHTMLAttributes, type ReactNode } from "react";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { openSideThread, resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { cn } from "../../lib/utils";
import { deriveProviderInstanceEntries, type ProviderInstanceEntry } from "../../providerInstances";
import { useHiddenThreadKeys, useQuietThreadProjection } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { useLinkedThreadOpener } from "../../state/linkedThreadView";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { AgentElapsed } from "./AgentElapsed";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";

type AgentGraphLayout = "tree" | "cards";

const VISIBLE_BACKGROUND_TASKS = 3;

/** Handlers that open one agent's thread; null when the agent has nothing here to open. */
type OpenAgentHandlers = Pick<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "onClick" | "onMouseDown" | "onAuxClick" | "onKeyDown" | "onContextMenu"
> | null;

interface AgentGraphContext {
  readonly environmentId: EnvironmentId;
  readonly currentThreadId: ThreadId;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly isHidden: (threadId: ThreadId) => boolean;
  /** Handlers that open a local agent's thread, or null for the agent this view belongs to. */
  readonly openHandlers: (node: AgentGraphNode) => OpenAgentHandlers;
}

/** The graph for the thread at `environmentId`/`threadId`; content mounts only while open. */
export function AgentGraphDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-5xl" bottomStickOnMobile={false}>
        {props.open ? (
          <AgentGraphContent
            environmentId={props.environmentId}
            threadId={props.threadId}
            onClose={() => props.onOpenChange(false)}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function AgentGraphContent(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const [layout, setLayout] = useState<AgentGraphLayout>("tree");
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  // Every shell in the environment, so subagents of subagents are found without
  // subscribing to each child thread; the dialog only reads this while it is open.
  const environmentThreads = useAtomValue(
    environmentThreadShells.environmentThreadsAtom(props.environmentId),
  );
  const archived = useArchivedThreadSnapshots([props.environmentId]);
  const archivedShells =
    archived.snapshots.find((entry) => entry.environmentId === props.environmentId)?.snapshot
      .threads ?? [];
  const hiddenKeys = useHiddenThreadKeys();
  const providers = useEnvironmentProviders().get(props.environmentId);
  const currentProjection = useQuietThreadProjection(ref)?.projection ?? null;
  const shells = [...environmentThreads, ...archivedShells];
  const rootThreadId = resolveAgentGraphRootThreadId(props.threadId, [
    ...(currentProjection ? [currentProjection.thread] : []),
    ...shells,
  ]);
  const rootProjection =
    useQuietThreadProjection(
      rootThreadId === props.threadId ? null : scopeThreadRef(props.environmentId, rootThreadId),
    )?.projection ?? null;
  const graph = deriveAgentGraph({
    rootThreadId,
    threads: shells,
    projections: [currentProjection, rootProjection],
  });
  const { agents, active } = countAgentGraph(graph);

  const navigateToThread = (threadRef: ScopedThreadRef) =>
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });

  const context: AgentGraphContext = {
    environmentId: props.environmentId,
    currentThreadId: props.threadId,
    providers,
    providerEntries: deriveProviderInstanceEntries(providers ?? []),
    isHidden: (threadId) =>
      hiddenKeys.has(threadKey({ environmentId: props.environmentId, threadId })),
    openHandlers: (node) => {
      const threadId = node.threadId;
      if (threadId === null || threadId === props.threadId) return null;
      const threadRef = scopeThreadRef(props.environmentId, threadId);
      // The top agent is a chat of its own; its subagents open beside this chat or in its place.
      if (node.depth === 0) {
        return {
          onClick: () => {
            navigateToThread(resolveThreadOpenRoute(threadRef, node.thread));
            props.onClose();
          },
        };
      }
      return trigger((intent: SideThreadOpenIntent) => {
        openSideThread({ threadRef, panelRef: ref, intent, navigate: navigateToThread });
        props.onClose();
      });
    },
  };

  return (
    <>
      <DialogHeader>
        <div className="flex items-start justify-between gap-3 pe-8">
          <div className="min-w-0">
            <DialogTitle>{gt("Agent graph")}</DialogTitle>
            <DialogDescription>
              {active > 0
                ? gt(
                    "{agents, plural, one {{agents} agent} other {{agents} agents}} · {active} working",
                    { agents, active },
                  )
                : gt("{agents, plural, one {{agents} agent} other {{agents} agents}}", { agents })}
            </DialogDescription>
          </div>
          <ToggleGroup
            aria-label={gt("Graph layout")}
            value={[layout]}
            onValueChange={(value) => {
              const next = value[0];
              if (next === "tree" || next === "cards") setLayout(next);
            }}
          >
            <ToggleGroupItem value="tree" aria-label={gt("Tree")}>
              <TreeStructureIcon aria-hidden className="size-3.5" />
              <span className="max-sm:sr-only">{gt("Tree")}</span>
            </ToggleGroupItem>
            <ToggleGroupItem value="cards" aria-label={gt("Cards")}>
              <ShareNetworkIcon aria-hidden className="size-3.5" />
              <span className="max-sm:sr-only">{gt("Cards")}</span>
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
      </DialogHeader>
      <DialogPanel className="max-h-[min(42rem,75dvh)]">
        {layout === "tree" ? (
          <ul aria-label={gt("Agents")} className="m-0 list-none p-0">
            <AgentTreeItem node={graph} parentThreadId={null} context={context} />
          </ul>
        ) : (
          <div className="overflow-x-auto pb-2">
            <AgentCardBranch node={graph} parentThreadId={null} context={context} />
          </div>
        )}
      </DialogPanel>
    </>
  );
}

const visibleChildren = (node: AgentGraphNode, context: AgentGraphContext) =>
  node.children.filter((child) => child.threadId === null || !context.isHidden(child.threadId));

function agentTitle(node: AgentGraphNode, fallback: string): string {
  const title = node.title ?? fallback;
  return node.depth === 0 ? title : formatSubagentDisplayTitle(title);
}

/** Opens an agent: its thread here, its read-only view on a linked environment, or nothing. */
function AgentOpenButton(props: {
  readonly node: AgentGraphNode;
  readonly parentThreadId: ThreadId | null;
  readonly context: AgentGraphContext;
  readonly title: string;
  readonly className: string;
  readonly children: ReactNode;
}) {
  if (props.node.remoteChild !== null && props.parentThreadId !== null) {
    return <RemoteAgentOpenButton {...props} parentThreadId={props.parentThreadId} />;
  }
  const handlers = props.context.openHandlers(props.node);
  if (handlers === null) {
    return <div className={props.className}>{props.children}</div>;
  }
  return (
    <button type="button" className={cn(props.className, "cursor-pointer")} {...handlers}>
      {props.children}
    </button>
  );
}

function RemoteAgentOpenButton(props: {
  readonly node: AgentGraphNode;
  readonly parentThreadId: ThreadId;
  readonly context: AgentGraphContext;
  readonly title: string;
  readonly className: string;
  readonly children: ReactNode;
}) {
  const trigger = useSideThreadTrigger();
  // The delegating thread lives in this graph's environment and holds the link to the task.
  const parentRef = scopeThreadRef(props.context.environmentId, props.parentThreadId);
  const opener = useLinkedThreadOpener(parentRef, props.node.remoteChild ?? undefined, props.title);
  if (!opener) return <div className={props.className}>{props.children}</div>;
  return (
    <button
      type="button"
      className={cn(props.className, "cursor-pointer")}
      {...trigger(opener.open, { panel: opener.mode === "linked" })}
    >
      {props.children}
    </button>
  );
}

/** Icon, title and live status or elapsed time: the line every layout starts an agent with. */
function AgentHeadline(props: {
  readonly node: AgentGraphNode;
  readonly context: AgentGraphContext;
  readonly title: string;
}) {
  const m = useMessages();
  const { node, context } = props;
  const provider = context.providers?.find(
    (entry) =>
      entry.instanceId === (node.subagent?.providerInstanceId ?? node.thread?.providerInstanceId),
  );
  const failed = node.status === "failed" || node.status === "error";
  const showElapsed =
    node.timing !== null && !failed && deriveSubagentElapsedMs(node.timing, 0) !== null;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <ThreadRelationshipIcon
        driver={node.depth === 0 ? undefined : (node.subagent?.driver ?? provider?.driver)}
        provider={provider}
        providerEntries={context.providerEntries}
        fallbackIcon={RobotIcon}
        status={node.status}
      />
      <span className="min-w-0 flex-1 truncate text-start text-sm font-medium text-foreground/90">
        {props.title}
      </span>
      {node.threadId === context.currentThreadId ? (
        <span className="shrink-0 rounded-sm bg-accent px-1 text-2xs font-medium text-accent-foreground">
          <T>This chat</T>
        </span>
      ) : null}
      {node.remoteChild ? (
        <span className="max-w-24 shrink-0 truncate text-2xs text-muted-foreground">
          <T>
            on <Var>{node.remoteChild.label}</Var>
          </T>
        </span>
      ) : null}
      <span
        className={cn(
          "shrink-0 text-2xs tabular-nums",
          failed ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {showElapsed && node.timing ? (
          <AgentElapsed agent={node.timing} compact />
        ) : (
          threadRelationshipStatusLabel(node.status, m)
        )}
      </span>
    </span>
  );
}

/** The task, the outcome or error, and running background work, each kept to a short preview. */
function AgentDetails(props: { readonly node: AgentGraphNode; readonly lines: 1 | 2 }) {
  const { node } = props;
  const clamp = props.lines === 1 ? "line-clamp-1" : "line-clamp-2";
  const prompt = subagentCardDetail(node.prompt);
  const outcome = subagentCardDetail(node.outcome);
  const error = subagentCardDetail(node.error);
  if (!prompt && !outcome && !error && node.backgroundTasks.length === 0) return null;
  return (
    <span className="flex min-w-0 flex-col gap-1 ps-6 text-start text-xs">
      {prompt ? <span className={cn(clamp, "text-muted-foreground")}>{prompt}</span> : null}
      {error ? (
        <span className={cn(clamp, "text-destructive")}>{error}</span>
      ) : outcome ? (
        <span className={cn(clamp, "text-foreground/75")}>{outcome}</span>
      ) : null}
      {node.backgroundTasks.length > 0 ? (
        <BackgroundTaskChips tasks={node.backgroundTasks} />
      ) : null}
    </span>
  );
}

function BackgroundTaskChips(props: {
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
}) {
  const gt = useGT();
  const shown = props.tasks.slice(0, VISIBLE_BACKGROUND_TASKS);
  const hiddenCount = props.tasks.length - shown.length;
  return (
    <span className="flex min-w-0 flex-wrap gap-1" aria-label={gt("Background work")}>
      {shown.map((task) => (
        <span
          key={task.taskId}
          title={task.command ?? task.description ?? task.taskId}
          className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
        >
          <TerminalIcon aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{task.description ?? task.command ?? task.taskId}</span>
        </span>
      ))}
      {hiddenCount > 0 ? (
        <span className="rounded-md bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
          <T>
            +<Var>{hiddenCount}</Var> more
          </T>
        </span>
      ) : null}
    </span>
  );
}

function AgentTreeItem(props: {
  readonly node: AgentGraphNode;
  readonly parentThreadId: ThreadId | null;
  readonly context: AgentGraphContext;
}) {
  const gt = useGT();
  const { node, context } = props;
  const children = visibleChildren(node, context);
  const title = agentTitle(node, gt("Subagent"));
  return (
    <li>
      <AgentOpenButton
        node={node}
        parentThreadId={props.parentThreadId}
        context={context}
        title={title}
        className={cn(
          "flex w-full min-w-0 flex-col gap-1 rounded-lg px-2 py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/70",
          "hover:bg-black/[0.045] dark:hover:bg-white/[0.06]",
          node.threadId === context.currentThreadId && "bg-accent/40",
        )}
      >
        <AgentHeadline node={node} context={context} title={title} />
        <AgentDetails node={node} lines={1} />
      </AgentOpenButton>
      {children.length > 0 ? (
        <ul className="m-0 ms-4 list-none border-s border-border/70 p-0 ps-2">
          {children.map((child) => (
            <AgentTreeItem
              key={child.key}
              node={child}
              parentThreadId={node.threadId}
              context={context}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function AgentCardBranch(props: {
  readonly node: AgentGraphNode;
  readonly parentThreadId: ThreadId | null;
  readonly context: AgentGraphContext;
}) {
  const gt = useGT();
  const { node, context } = props;
  const children = visibleChildren(node, context);
  const title = agentTitle(node, gt("Subagent"));
  return (
    <div className="flex items-start">
      <AgentOpenButton
        node={node}
        parentThreadId={props.parentThreadId}
        context={context}
        title={title}
        className={cn(
          "flex w-72 shrink-0 flex-col gap-1.5 rounded-xl border bg-card px-3 py-2.5 text-start shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/70",
          "hover:border-ring/40",
          node.threadId === context.currentThreadId && "border-ring/60",
        )}
      >
        <AgentHeadline node={node} context={context} title={title} />
        <AgentDetails node={node} lines={2} />
      </AgentOpenButton>
      {children.length > 0 ? (
        <div className="flex items-start">
          <span aria-hidden className="mt-5 h-px w-5 shrink-0 bg-border" />
          <div className="flex flex-col gap-3">
            {children.map((child) => (
              <div
                key={child.key}
                className={cn(
                  "relative ps-5",
                  // Connectors meet each card 1.25rem down, the middle of its headline. The
                  // vertical spine spans the gap-3 between siblings, from the first child's
                  // connector to the last one's.
                  "before:absolute before:start-0 before:w-px before:bg-border",
                  "before:-top-1.5 before:-bottom-1.5 first:before:top-5 last:before:bottom-auto last:before:h-6.5 only:before:hidden",
                  "after:absolute after:start-0 after:top-5 after:h-px after:w-5 after:bg-border",
                )}
              >
                <AgentCardBranch node={child} parentThreadId={node.threadId} context={context} />
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
