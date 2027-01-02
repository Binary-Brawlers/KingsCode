import { describe, expect, it } from "vite-plus/test";
import {
  IssueDetail,
  PullRequestActivity,
  PullRequestCheck,
  PullRequestListEntry,
  PullRequestSummary,
  WS_METHODS,
} from "@kingscode/contracts";
import * as Schema from "effect/Schema";

import {
  checksStateOf,
  classifyGhFailure,
  createKingsCodePullRequests,
  mapGhChecks,
  mapGhPullRequestListEntry,
  mapGhPullRequestState,
  mapGhPullRequestSummary,
  pullRequestSearchQualifiers,
  threadLinkShellFields,
} from "./kingsCodePullRequests.ts";

const context = {
  projectId: "project-1",
  projectTitle: "KingsCode",
  workspaceRoot: "/repo",
  host: "github.com",
  repository: "acme/kingscode",
};

// A `gh pr view --json …` / `gh pr list --json …` row as gh prints it.
const ghPullRequest = {
  number: 42,
  title: "Add pull request pages",
  url: "https://github.com/acme/kingscode/pull/42",
  author: { login: "octocat", name: "Octo Cat" },
  headRefName: "feature/prs",
  baseRefName: "main",
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  additions: 120,
  deletions: 8,
  createdAt: "2026-11-20T10:00:00Z",
  updatedAt: "2026-11-21T10:00:00Z",
  reviewDecision: "REVIEW_REQUIRED",
  reviewRequests: [{ login: "reviewer" }],
  labels: [{ name: "feature", color: "0e8a16" }],
  statusCheckRollup: [
    { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
    { __typename: "StatusContext", context: "ci/lint", state: "PENDING" },
  ],
  body: "Adds the pages.",
};

describe("gh pull request mapping", () => {
  it("maps a gh row to a list entry the contract decodes", () => {
    const entry = mapGhPullRequestListEntry(ghPullRequest, context, "reviewer");
    expect(entry).not.toBeNull();
    const decoded = Schema.decodeSync(PullRequestListEntry)(
      Schema.encodeSync(PullRequestListEntry)(entry!),
    );
    expect(decoded).toMatchObject({
      number: 42,
      repository: "acme/kingscode",
      headBranch: "feature/prs",
      state: "open",
      mergeability: "mergeable",
      reviewDecision: "review-required",
      checksState: "pending",
      viewerReviewRequested: true,
    });
  });

  it("maps gh pr view output to a summary the contract decodes", () => {
    const summary = mapGhPullRequestSummary(ghPullRequest, context);
    expect(summary).not.toBeNull();
    expect(() =>
      Schema.decodeSync(PullRequestSummary)(Schema.encodeSync(PullRequestSummary)(summary!)),
    ).not.toThrow();
  });

  it("skips rows missing what the contract requires", () => {
    expect(mapGhPullRequestListEntry({ ...ghPullRequest, number: 0 }, context, null)).toBeNull();
    expect(mapGhPullRequestListEntry({ ...ghPullRequest, url: "" }, context, null)).toBeNull();
    expect(mapGhPullRequestListEntry("not a row", context, null)).toBeNull();
  });

  it("maps states and checks", () => {
    expect(mapGhPullRequestState("MERGED")).toBe("merged");
    expect(mapGhPullRequestState("closed")).toBe("closed");
    expect(mapGhPullRequestState(undefined)).toBe("open");
    const checks = mapGhChecks([
      { name: "test", status: "COMPLETED", conclusion: "FAILURE" },
      { context: "deploy", state: "SUCCESS", targetUrl: "https://ci.example/1" },
      { name: "" },
    ]);
    expect(checks).toHaveLength(2);
    for (const check of checks) {
      expect(() => Schema.decodeSync(PullRequestCheck)(check)).not.toThrow();
    }
    expect(checksStateOf(checks)).toBe("failing");
    expect(checksStateOf([])).toBeUndefined();
  });
});

describe("gh failures and search", () => {
  it("tells signed-out and missing pull requests apart from other failures", () => {
    expect(classifyGhFailure("To get started with GitHub CLI, please run: gh auth login")).toBe(
      "unauthenticated",
    );
    expect(classifyGhFailure("GraphQL: Could not resolve to a PullRequest with the number")).toBe(
      "not-found",
    );
    expect(classifyGhFailure("HTTP 502: Bad gateway")).toBe("failed");
  });

  it("builds search qualifiers for filters gh has no flag for", () => {
    expect(
      pullRequestSearchQualifiers({
        state: "open",
        involvement: "reviewing",
        filters: { draft: "hide", review: "approved", checks: "failing", labels: [["bug", 'a"b']] },
        query: "sort:updated-desc",
      }),
    ).toEqual([
      "review-requested:@me",
      "draft:false",
      "review:approved",
      "status:failure",
      'label:"bug","ab"',
      "sort:updated-desc",
    ]);
  });
});

describe("threadLinkShellFields", () => {
  it("returns empty fields when links is null or omitted", () => {
    expect(threadLinkShellFields({ links: null })).toEqual({});
    expect(threadLinkShellFields({})).toEqual({});
  });
});

describe("reactions", () => {
  const ref = { projectId: "project-1", repository: "acme/kingscode", number: 42 };
  const issueRef = {
    projectId: "project-1",
    tracker: "github",
    scope: "acme/kingscode",
    key: "7",
  };
  const group = (content: string, viewerHasReacted: boolean, ...logins: string[]) => ({
    content,
    viewerHasReacted,
    reactors: { totalCount: logins.length, nodes: logins.map((login) => ({ login })) },
  });
  const comment = (id: string) => ({
    id,
    author: { login: "octocat" },
    body: id,
    createdAt: "2026-11-20T10:00:00Z",
  });

  /** Runs the module against `answer`, which stands in for GitHub; `calls` keeps each command. */
  const withGh = (answer: (command: string) => unknown) => {
    const calls: string[] = [];
    const { invoke } = createKingsCodePullRequests({
      request: async <T>(_method: string, params: unknown) => {
        const command = (params as { readonly args: string[] }).args.join(" ");
        calls.push(command);
        const stdout = JSON.stringify(answer(command) ?? {});
        return { success: true, stdout, stderr: "" } as T;
      },
      projects: () => [{ id: "project-1", name: "KingsCode", rootPath: "/repo" }] as never,
      repositoryIdentity: () =>
        ({
          provider: "github",
          displayName: "acme/kingscode",
          canonicalKey: "github.com/acme/kingscode",
        }) as never,
      settleOnMerge: () => false,
      settleThread: async () => undefined,
    });
    return { invoke, calls };
  };

  it("reads who reacted to a pull request and to every page of its comments", async () => {
    const page = (id: string, groups: unknown[], next: string | null) => ({
      pageInfo: { hasNextPage: next !== null, endCursor: next ?? `end-${id}` },
      nodes: [{ id, reactionGroups: groups }],
    });
    const { invoke } = withGh((command) => {
      if (command.startsWith("pr view")) {
        return {
          comments: [comment("C1"), comment("C2")],
          reviews: [{ ...comment("R1"), submittedAt: "2026-11-20T11:00:00Z", state: "APPROVED" }],
        };
      }
      if (command.includes("reviewThreads")) {
        const reactionGroups = [
          { content: "EYES", viewerHasReacted: true, reactors: { totalCount: 2 } },
        ];
        const comments = { totalCount: 1, nodes: [{ ...comment("T1"), reactionGroups }] };
        const thread = { id: "RT1", path: "a.ts", line: 1, comments };
        return { data: { repository: { pullRequest: { reviewThreads: { nodes: [thread] } } } } };
      }
      const second = command.includes("comments=page-2");
      return {
        data: {
          viewer: { login: "me" },
          repository: {
            pullRequest: {
              reactionGroups: [group("ROCKET", true, "me", "ana"), group("LAUGH", false)],
              comments: second
                ? page("C2", [group("HEART", false, "ana")], null)
                : page("C1", [group("THUMBS_UP", true, "me")], "page-2"),
              reviews: page("R1", [group("HOORAY", false, "ben")], null),
            },
          },
        },
      };
    });

    const activity = Schema.decodeUnknownSync(PullRequestActivity)(
      await invoke(WS_METHODS.pullRequestsActivity, ref),
    );

    expect(activity.reactions).toEqual([
      { content: "rocket", count: 2, actors: ["ana"], viewerHasReacted: true },
    ]);
    expect(
      Object.fromEntries(activity.comments.map(({ id, reactions }) => [id, reactions])),
    ).toEqual({
      C1: [{ content: "thumbs-up", count: 1, actors: [], viewerHasReacted: true }],
      C2: [{ content: "heart", count: 1, actors: ["ana"], viewerHasReacted: false }],
      R1: [{ content: "hooray", count: 1, actors: ["ben"], viewerHasReacted: false }],
    });
    expect(activity.reviewThreads[0]?.comments[0]?.reactions).toEqual([
      { content: "eyes", count: 2, actors: [], viewerHasReacted: true },
    ]);
  });

  it("still shows an issue whose reactions cannot be read", async () => {
    const { invoke } = withGh((command) => {
      if (command.startsWith("issue view")) {
        const url = "https://github.com/acme/kingscode/issues/7";
        return { ...comment("I7"), number: 7, title: "Crash", url, comments: [comment("C1")] };
      }
      return command.startsWith("api graphql") ? { errors: [{ message: "Try again" }] } : {};
    });

    const detail = Schema.decodeUnknownSync(IssueDetail)(
      await invoke(WS_METHODS.issuesDetail, issueRef),
    );

    expect(detail.comments).toHaveLength(1);
    expect(detail.reactions).toBeUndefined();
  });

  it("adds and removes reactions on comments, pull requests and issues", async () => {
    const { invoke, calls } = withGh((command) => (command.includes(" view ") ? { id: "ID" } : {}));
    const change = { content: "heart", reacted: true };

    await invoke(WS_METHODS.pullRequestsSetReaction, { ...ref, ...change, subjectId: "C1" });
    await invoke(WS_METHODS.pullRequestsSetReaction, { ...ref, ...change, reacted: false });
    await invoke(WS_METHODS.issuesReact, { ...issueRef, ...change });

    const writes = calls.filter((command) => command.startsWith("api graphql"));
    expect(writes).toHaveLength(3);
    expect(writes[0]).toMatch(/addReaction.* -f id=C1 -f content=HEART$/);
    expect(writes[1]).toMatch(/removeReaction.* -f id=ID -f content=HEART$/);
    expect(writes[2]).toMatch(/addReaction.* -f id=ID -f content=HEART$/);
  });
});
