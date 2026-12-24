import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ThreadGroup,
} from "@kingscode/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  adjacentGroupMembers,
  createListedThreadGroupsCache,
  groupDifferences,
  placePinnedGroups,
  threadGroupCollapsed,
  threadGroupEditTargets,
  threadGroupIcons,
  threadGroupName,
  threadGroupPullRequestCount,
  threadGroupRows,
  toggleThreadGroupCollapse,
} from "./threadGroups.ts";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const PROJ_A = ProjectId.make("proj-a");
const PROJ_B = ProjectId.make("proj-b");
const CODEX = ProviderInstanceId.make("codex");
const CLAUDE = ProviderInstanceId.make("claudeAgent");

function makeShell(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  return {
    id: ThreadId.make(id),
    environmentId: ENV_A,
    projectId: PROJ_A,
    title: `Thread ${id}`,
    providerInstanceId: CODEX,
    modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make(id),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    linkOrigin: null,
    delegatedFrom: null,
    workflowRun: null,
    latestRun: null,
    runtime: null,
    latestUserMessageAt: "2026-03-17T19:12:28.000Z",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    goal: null,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: "2026-03-17T19:12:28.000Z",
    updatedAt: "2026-03-17T19:12:28.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    lastVisitedAt: null,
    deletedAt: null,
    group: null,
    pullRequests: [],
    source: {} as EnvironmentThreadShell["source"],
    ...overrides,
  };
}

describe("threadGroups", () => {
  const groupA: ThreadGroup = {
    id: "grp-a",
    name: "Release",
    icon: { kind: "lucide", name: "rocket", color: "sky" },
  };
  const groupB: ThreadGroup = {
    id: "grp-b",
    name: "Bugfix",
    icon: { kind: "emoji", emoji: "🐛" },
  };

  it("groups adjacent members while preserving first-seen block order and optional groupsFirst", () => {
    const t1 = makeShell("t1");
    const t2 = makeShell("t2", { group: groupA });
    const kingscode = makeShell("kingscode", { group: groupB });
    const t4 = makeShell("t4", { group: groupA });
    const t5 = makeShell("t5");

    expect(adjacentGroupMembers([t1, t2, kingscode, t4, t5]).map((t) => t.id)).toEqual([
      "t1",
      "t2",
      "t4",
      "kingscode",
      "t5",
    ]);
    expect(adjacentGroupMembers([t1, t2, kingscode, t4, t5], true).map((t) => t.id)).toEqual([
      "t2",
      "t4",
      "kingscode",
      "t1",
      "t5",
    ]);
  });

  it("pulls active siblings of a pinned member into pinned without moving unrelated threads", () => {
    const pinned = [makeShell("p1", { group: groupA })];
    const active = [
      makeShell("a1"),
      makeShell("a2", { group: groupA }),
      makeShell("a3", { group: groupB }),
    ];

    placePinnedGroups(pinned, active);

    expect(pinned.map((t) => t.id)).toEqual(["p1", "a2"]);
    expect(active.map((t) => t.id)).toEqual(["a1", "a3"]);
  });

  it("computes sibling differences and multiline flag accurately", () => {
    const base = makeShell("m1", { group: groupA });
    expect(groupDifferences([base])).toEqual({
      environment: false,
      model: false,
      pullRequest: false,
      project: false,
      multiline: false,
    });

    const sameMeta = makeShell("m2", { group: groupA });
    expect(groupDifferences([base, sameMeta]).multiline).toBe(false);

    const diffModelAndProject = makeShell("m3", {
      group: groupA,
      projectId: PROJ_B,
      modelSelection: { instanceId: CLAUDE, model: "claude-opus-4-6" },
    });
    expect(groupDifferences([base, diffModelAndProject])).toEqual({
      environment: false,
      model: true,
      pullRequest: false,
      project: true,
      multiline: false,
    });

    const diffEnvAndModel = makeShell("m4", {
      group: groupA,
      environmentId: ENV_B,
      modelSelection: { instanceId: CLAUDE, model: "claude-opus-4-6" },
    });
    expect(groupDifferences([base, diffEnvAndModel])).toEqual({
      environment: true,
      model: true,
      pullRequest: false,
      project: true,
      multiline: true,
    });
  });

  it("counts distinct pull requests once across forks in a group", () => {
    const sharedPr = {
      projectId: PROJ_A,
      repository: "acme/repo",
      number: 42,
      url: "https://github.com/acme/repo/pull/42",
    };
    const secondPr = {
      ...sharedPr,
      number: 43,
      url: "https://github.com/acme/repo/pull/43",
    };

    const a = makeShell("a", { linkedPullRequest: sharedPr });
    const b = makeShell("b", { linkedPullRequest: sharedPr });
    const c = makeShell("c", { linkedPullRequest: secondPr });
    expect(threadGroupPullRequestCount([a, b, c])).toBe(2);
  });

  it("tracks collapse defaults per section and caps stored keys", () => {
    expect(threadGroupCollapsed("active", "grp-a", undefined)).toBe(false);
    expect(threadGroupCollapsed("pinned", "grp-a", undefined)).toBe(false);
    expect(threadGroupCollapsed("snoozed", "grp-a", undefined)).toBe(true);
    expect(threadGroupCollapsed("settled", "grp-a", undefined)).toBe(true);

    let toggled: string[] = [];
    toggled = toggleThreadGroupCollapse(toggled, "active", "grp-a");
    expect(threadGroupCollapsed("active", "grp-a", new Set(toggled))).toBe(true);
    // Pinned and Active share the bare group id.
    expect(threadGroupCollapsed("pinned", "grp-a", new Set(toggled))).toBe(true);
    // Snoozed uses a section-scoped key, so toggling active does not expand snoozed.
    expect(threadGroupCollapsed("snoozed", "grp-a", new Set(toggled))).toBe(true);

    toggled = toggleThreadGroupCollapse(toggled, "snoozed", "grp-a");
    expect(threadGroupCollapsed("snoozed", "grp-a", new Set(toggled))).toBe(false);
    expect(threadGroupCollapsed("settled", "grp-a", new Set(toggled))).toBe(true);

    toggled = toggleThreadGroupCollapse(toggled, "active", "grp-a");
    expect(threadGroupCollapsed("active", "grp-a", new Set(toggled))).toBe(false);
  });

  it("caches listedThreadGroups, excludes fully settled/archived groups, and prefers icon-bearing member", () => {
    const cache = createListedThreadGroupsCache();
    const settledOnly = makeShell("s1", {
      group: groupB,
      settledOverride: "settled",
    });
    const archived = makeShell("ar1", {
      group: { id: "grp-arch", name: "Archived" },
      archivedAt: "2026-03-17T19:12:28.000Z",
    });
    const memberNoIcon = makeShell("a1", {
      group: { id: groupA.id, name: groupA.name },
    });
    const memberWithIcon = makeShell("a2", { group: groupA });

    const autoSettledOnly = makeShell("as1", {
      group: { id: "grp-auto", name: "Auto settled" },
      settledAt: "2026-03-17T19:12:28.000Z",
    });
    const first = cache([settledOnly, autoSettledOnly, archived, memberNoIcon, memberWithIcon]);
    expect(first).toEqual([groupA]);
    // A group with one unsettled member stays joinable even if another member auto-settled.
    const autoSettledA = makeShell("as2", {
      group: groupA,
      settledAt: "2026-03-17T19:12:28.000Z",
    });
    expect(createListedThreadGroupsCache()([autoSettledA, memberNoIcon])).toEqual([groupA]);
    const second = cache([memberNoIcon, memberWithIcon]);
    expect(second).toBe(first);

    // Archived members are edited too; a thread listed both live and archived counts once.
    const archivedMember = makeShell("a3", {
      group: groupA,
      archivedAt: "2026-03-17T19:12:28.000Z",
    });
    expect(
      threadGroupEditTargets(
        [archived, memberNoIcon, memberWithIcon, archivedMember, { ...memberNoIcon }],
        groupA.id,
      ),
    ).toEqual([memberNoIcon, memberWithIcon, archivedMember]);
  });

  it("formats headings with + suffix when a group has unloaded members below the current page", () => {
    const m1 = makeShell("m1", { group: groupA });
    const m2 = makeShell("m2", { group: groupA });
    const icons = threadGroupIcons([m1, m2]);
    const rows = threadGroupRows([m1], icons, [m1, m2]);
    expect(rows.get(m1)?.heading).toBe("Release  ·  1+");
    expect(rows.get(m1)?.color).toBe("sky");
  });

  it("sanitizes typed group names and rejects whitespace-only input", () => {
    expect(threadGroupName("  \u0007My\tGroup  ")).toBe("My Group");
    expect(threadGroupName("   \n\t  ")).toBeNull();
    expect(threadGroupName("a".repeat(120))?.length).toBe(80);
  });
});
