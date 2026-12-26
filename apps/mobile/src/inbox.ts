import {
  isListedThreadLineage,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
  type ThreadGroup,
} from "@kingscode/contracts";

type ThreadActivity = Pick<
  OrchestrationV2ThreadShell,
  "status" | "activityRunStatus" | "pendingRuntimeRequest" | "lastErrorClass"
>;
type ThreadSummary = ThreadActivity &
  Pick<
    OrchestrationV2ThreadShell,
    "id" | "title" | "projectId" | "archivedAt" | "deletedAt" | "updatedAt" | "lineage"
  > &
  Partial<
    Pick<
      OrchestrationV2ThreadShell,
      | "delegatedFrom"
      | "group"
      | "latestUserMessageAt"
      | "latestRunStartedAt"
      | "latestRunCompletedAt"
    >
  >;
type ShellRows = {
  readonly projects: ReadonlyArray<
    Pick<OrchestrationV2ShellSnapshot["projects"][number], "id" | "title">
  >;
  readonly threads: readonly ThreadSummary[];
};

type InboxSection = "Needs Action" | "Active Now" | "Recent";

export interface ThreadRowData {
  readonly id: string;
  readonly title: string;
  readonly projectTitle: string;
  readonly environmentId: string;
  readonly environmentLabel: string;
  readonly updatedAtMs: number;
  readonly activity: ThreadActivity;
  /** Thread group membership, when the thread belongs to a sidebar group. */
  readonly group?: ThreadGroup | null;
  /** A subagent or delegated task shown under this thread is waiting on the user. */
  readonly childNeedsAction?: boolean;
}

const statusLabels = {
  idle: "Idle",
  queued: "Queued",
  preparing: "Preparing",
  starting: "Starting",
  running: "Running",
  waiting: "Waiting",
  completed: "Completed",
  interrupted: "Interrupted",
  failed: "Failed",
  cancelled: "Cancelled",
  rolled_back: "Rolled back",
} satisfies Record<OrchestrationV2ThreadShell["status"], string>;

/** Prefers the live activity status when the shell also reports an older run status. */
export function getThreadRunStatus(thread: Pick<ThreadActivity, "status" | "activityRunStatus">) {
  return thread.activityRunStatus ?? thread.status;
}

/** Uses the shell's pending request and run status to place a thread and label it. */
export function getThreadStatus(thread: ThreadActivity): { section: InboxSection; label: string } {
  const request = thread.pendingRuntimeRequest;
  // The KingsCode shell groups secret cards under user input.
  if (request?.kind === "user_input" || request?.kind === "mcp-elicitation" || request?.userOnly) {
    return { section: "Needs Action", label: "Input needed" };
  }
  if (request) return { section: "Needs Action", label: "Approval needed" };
  if (thread.lastErrorClass === "usage_limit")
    return { section: "Needs Action", label: "Usage limit" };

  const status = getThreadRunStatus(thread);
  const isActive = status === "running" || status === "starting" || status === "preparing";
  return { section: isActive ? "Active Now" : "Recent", label: statusLabels[status] };
}

/** Identifies threads that can appear in the Inbox and open from an alert. */
export function isLiveThread(thread: Pick<ThreadSummary, "archivedAt" | "deletedAt">): boolean {
  return thread.archivedAt === null && thread.deletedAt === null;
}

const NO_THREAD_KEYS: ReadonlySet<string> = new Set();

/** Identifies a thread across machines, since thread ids are only unique per machine. */
function scopedThreadKey(environmentId: string, threadId: string) {
  return JSON.stringify([environmentId, threadId]);
}

/** Collects every live thread on every connected machine, so delegated tasks can nest under them. */
export function collectLiveThreadKeys(
  machines: ReadonlyArray<{ readonly id: string; readonly shell?: Pick<ShellRows, "threads"> }>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const { id, shell } of machines) {
    for (const thread of shell?.threads ?? []) {
      if (isLiveThread(thread)) keys.add(scopedThreadKey(id, thread.id));
    }
  }
  return keys;
}

/**
 * Mirrors the desktop sidebar: subagents, side chats, bot and workflow-step threads, and tasks
 * delegated from a thread the app can show live under their parent instead of in thread lists.
 */
export function isListedThread(
  thread: Pick<ThreadSummary, "lineage" | "delegatedFrom">,
  liveThreadKeys: ReadonlySet<string>,
): boolean {
  if (!isListedThreadLineage(thread.lineage)) return false;
  const parent = thread.delegatedFrom;
  return !parent || !liveThreadKeys.has(scopedThreadKey(parent.environmentId, parent.threadId));
}

/** Groups the live children waiting on the user by the id of each thread they show under. */
function indexChildrenNeedingAction(threads: readonly ThreadSummary[]) {
  const childrenByParentId = new Map<string, ThreadSummary[]>();
  for (const child of threads) {
    if (!isLiveThread(child) || getThreadStatus(child).section !== "Needs Action") continue;
    // A completed agent can retain an unanswered async question or a usage-limit error.
    // As on desktop, only roll up requests from a live child run.
    if (!child.pendingRuntimeRequest || child.pendingRuntimeRequest.kind === "auth_refresh")
      continue;
    const live =
      child.activityRunStatus !== undefined
        ? child.activityRunStatus !== null
        : ["preparing", "starting", "running", "waiting"].includes(child.status);
    if (!live) continue;
    // A delegated child can name the same parent twice.
    const parentIds = new Set([child.lineage.parentThreadId, child.delegatedFrom?.threadId]);
    for (const parentId of parentIds) {
      if (!parentId || parentId === child.id) continue;
      const siblings = childrenByParentId.get(parentId);
      if (siblings) siblings.push(child);
      else childrenByParentId.set(parentId, [child]);
    }
  }
  return childrenByParentId;
}

/** Places a listed row, promoting it to Needs Action when a nested child is waiting on the user. */
export function getRowStatus(row: Pick<ThreadRowData, "activity" | "childNeedsAction">) {
  const status = getThreadStatus(row.activity);
  return row.childNeedsAction && status.section !== "Needs Action"
    ? { section: "Needs Action" as const, label: "Subagent needs you" }
    : status;
}

/** Counts Needs Action rows and collects the thread ids responsible for those rows. */
export function getNeedsActionBadge(
  shell?: Pick<ShellRows, "threads">,
  liveThreadKeys: ReadonlySet<string> = NO_THREAD_KEYS,
): { count: number; threadIds: ReadonlySet<string> } {
  const threadIds = new Set<string>();
  let count = 0;
  const threads = shell?.threads ?? [];
  const childrenNeedingAction = indexChildrenNeedingAction(threads);
  for (const thread of threads) {
    if (!isLiveThread(thread) || !isListedThread(thread, liveThreadKeys)) continue;
    const children = childrenNeedingAction.get(thread.id) ?? [];
    if (getThreadStatus(thread).section === "Needs Action" || children.length > 0) {
      count += 1;
      threadIds.add(thread.id);
      for (const child of children) threadIds.add(child.id);
    }
  }
  return { count, threadIds };
}

function compareNewest(left: ThreadRowData, right: ThreadRowData) {
  return right.updatedAtMs - left.updatedAtMs;
}

/** Builds the listed rows from one shell, optionally limited to a single project. */
export function listEnvironmentThreads(
  environment: { readonly id: string; readonly label: string },
  shell?: ShellRows,
  projectId?: string,
  liveThreadKeys: ReadonlySet<string> = NO_THREAD_KEYS,
): ThreadRowData[] {
  if (!shell) return [];
  const projectTitles = new Map(shell.projects.map((project) => [project.id, project.title]));
  const childrenNeedingAction = indexChildrenNeedingAction(shell.threads);
  return shell.threads
    .filter(
      (thread) =>
        isLiveThread(thread) &&
        isListedThread(thread, liveThreadKeys) &&
        (projectId === undefined || thread.projectId === projectId),
    )
    .map((thread) => ({
      id: thread.id,
      title: thread.title,
      projectTitle: projectTitles.get(thread.projectId) ?? "Unknown project",
      environmentId: environment.id,
      environmentLabel: environment.label,
      updatedAtMs: Math.max(
        thread.updatedAt.epochMilliseconds,
        thread.latestUserMessageAt?.epochMilliseconds ?? 0,
        thread.latestRunStartedAt?.epochMilliseconds ?? 0,
        thread.latestRunCompletedAt?.epochMilliseconds ?? 0,
      ),
      activity: thread,
      ...(thread.group ? { group: thread.group } : {}),
      childNeedsAction: childrenNeedingAction.has(thread.id),
    }))
    .sort(compareNewest);
}

export interface InboxGroup {
  readonly key: string;
  readonly title: string;
  readonly tone: "action" | "active" | "group" | "project" | "recent";
  readonly group?: ThreadGroup;
  readonly data: ThreadRowData[];
}

/** Keep live work visible and order all other conversations across projects and groups by time. */
export function recentInboxThreads(threads: readonly ThreadRowData[]): InboxGroup[] {
  const running: ThreadRowData[] = [];
  const recent: ThreadRowData[] = [];
  for (const thread of [...threads].sort(compareNewest)) {
    if (getThreadStatus(thread.activity).section === "Active Now") running.push(thread);
    else recent.push(thread);
  }
  const sections: InboxGroup[] = [];
  if (running.length)
    sections.push({ key: "active", title: "Running now", tone: "active", data: running });
  if (recent.length)
    sections.push({ key: "recent", title: "Recent chats", tone: "recent", data: recent });
  return sections;
}

/**
 * Puts threads waiting on the user and running threads first, then thread groups (spanning
 * projects and machines), then the rest grouped by project. Newest work comes first within each tier.
 */
export function groupInboxThreads(threads: readonly ThreadRowData[]): InboxGroup[] {
  const needsAction: ThreadRowData[] = [];
  const active: ThreadRowData[] = [];
  const threadGroups = new Map<string, InboxGroup>();
  const projects = new Map<string, InboxGroup>();
  const machineCount = new Set(threads.map(({ environmentId }) => environmentId)).size;
  for (const thread of [...threads].sort(compareNewest)) {
    const { section } = getRowStatus(thread);
    if (section === "Needs Action") needsAction.push(thread);
    else if (section === "Active Now") active.push(thread);
    else if (thread.group) {
      const key = `group:${thread.group.id}`;
      let group = threadGroups.get(key);
      if (!group) {
        group = {
          key,
          title: thread.group.name,
          tone: "group",
          group: thread.group,
          data: [],
        };
        threadGroups.set(key, group);
      } else if (!group.group?.icon && thread.group.icon) {
        group = { ...group, group: thread.group };
        threadGroups.set(key, group);
      }
      group.data.push(thread);
    } else {
      const key = JSON.stringify([thread.environmentId, thread.projectTitle]);
      let group = projects.get(key);
      if (!group) {
        group = {
          key,
          // Two machines can have a project with the same name.
          title:
            machineCount > 1
              ? `${thread.projectTitle} · ${thread.environmentLabel}`
              : thread.projectTitle,
          tone: "project",
          data: [],
        };
        projects.set(key, group);
      }
      group.data.push(thread);
    }
  }
  const urgent: InboxGroup[] = [
    { key: "needs-action", title: "Needs your action", tone: "action", data: needsAction },
    { key: "active", title: "Running now", tone: "active", data: active },
  ];
  return [
    ...urgent.filter(({ data }) => data.length > 0),
    ...threadGroups.values(),
    ...projects.values(),
  ];
}

/** Keeps grouped threads adjacent inside a project thread list, annotating each group's first row. */
export function clusterGroupedProjectThreads(
  threads: readonly ThreadRowData[],
): Array<ThreadRowData & { readonly groupHeading?: string }> {
  const groups = new Map<string, ThreadRowData[]>();
  for (const thread of threads) {
    if (!thread.group) continue;
    const members = groups.get(thread.group.id);
    if (members) members.push(thread);
    else groups.set(thread.group.id, [thread]);
  }
  if (groups.size === 0) return [...threads];
  const result: Array<ThreadRowData & { readonly groupHeading?: string }> = [];
  for (const thread of threads) {
    if (!thread.group) {
      result.push(thread);
      continue;
    }
    const members = groups.get(thread.group.id);
    if (!members) continue;
    groups.delete(thread.group.id);
    for (let index = 0; index < members.length; index += 1) {
      const member = members[index]!;
      result.push(
        index === 0
          ? { ...member, groupHeading: `${member.group!.name} · ${members.length}` }
          : member,
      );
    }
  }
  return result;
}
