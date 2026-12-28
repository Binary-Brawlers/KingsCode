import type {
  EphemeralDelta,
  InFlightSnapshot,
  Thread as DaemonThread,
  ThreadEventRecord,
  ThreadSubscribeResult,
  Turn as DaemonTurn,
} from "@kingscode/protocol";
import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  WS_METHODS,
  type OrchestrationV2ThreadStreamItem,
} from "@kingscode/contracts";
import {
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "@kingscode/client-runtime/connection";
import { RpcSessionFactory } from "@kingscode/client-runtime/rpc";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { KingsCodeDaemonClient, ThreadSubscriptionCallbacks } from "./daemonClient.ts";
import {
  computeProjectionRebuildGapMs,
  createKingsCodeRpcSessionLayer,
  buildThreadProjection,
  createIncrementalThreadProjection,
} from "./kingsCodeAdapter.ts";
import { sameThreadStructure } from "../../client-runtime/src/state/threadDetail.ts";
import { testKingsCodePlatform } from "./kingsCodeAdapter.testkit.ts";
import { makeNativeSubagentThreadId } from "./kingsCodeSubagents.ts";

const TEST_ENVIRONMENT_ID = EnvironmentId.make("11111111-1111-4111-8111-111111111111");

function sampleThread(overrides: Partial<DaemonThread> = {}): DaemonThread {
  return {
    id: "thread-inc-1",
    projectId: "proj-1",
    title: "Incremental Thread",
    provider: "claude_code",
    providerAgentId: "claude-code",
    model: "claude-sonnet-4-6",
    workspaceMode: "worktree",
    runtimeMode: "full-access",
    interactionMode: "default",
    status: "running",
    providerSessionId: "sess-1",
    branch: "main",
    baseRef: null,
    worktreePath: "/repo",
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    lastSeq: 0,
    archived: false,
    createdAtMs: 1_000,
    updatedAtMs: 2_000,
    latestTurnId: null,
    latestTurnStatus: null,
    latestTurnStartedAtMs: null,
    latestTurnFinishedAtMs: null,
    sideChat: false,
    ...overrides,
  };
}

function sampleTurn(overrides: Partial<DaemonTurn> = {}): DaemonTurn {
  return {
    id: "turn-1",
    threadId: "thread-inc-1",
    turnIndex: 1,
    status: "running",
    headSha: null,
    preTurnCommitSha: "abc123",
    preTurnIndexSha: null,
    preTurnRef: "refs/kingscode/checkpoints/thread-inc-1/pre-1",
    postTurnCommitSha: null,
    postTurnRef: null,
    inputTokens: null,
    outputTokens: null,
    contextUsedTokens: null,
    contextWindowTokens: null,
    costUsd: null,
    startedAtMs: 1_100,
    finishedAtMs: null,
    checkpointStatus: null,
    checkpointWarning: null,
    checkpointFiles: [],
    ...overrides,
  };
}

function makeRichEventTimeline(): ThreadEventRecord[] {
  return [
    {
      threadId: "thread-inc-1",
      seq: 1,
      turnId: "turn-1",
      createdAtMs: 1_100,
      event: {
        kind: "user_message",
        thread_id: "thread-inc-1",
        turn_id: "turn-1",
        message_id: "msg-user-1",
        text: "Investigate performance",
        attachments: [],
      },
    },
    {
      threadId: "thread-inc-1",
      seq: 2,
      turnId: "turn-1",
      createdAtMs: 1_150,
      event: {
        kind: "thinking_completed",
        thread_id: "thread-inc-1",
        turn_id: "turn-1",
        message_id: "msg-think-1",
        content_index: 0,
        text: "Checking hot paths",
      },
    },
    {
      threadId: "thread-inc-1",
      seq: 3,
      turnId: "turn-1",
      createdAtMs: 1_200,
      event: {
        kind: "plan_updated",
        thread_id: "thread-inc-1",
        turn_id: "turn-1",
        entries: [
          { content: "Profile projection", status: "in_progress", priority: "high" },
          { content: "Add tests", status: "pending", priority: "medium" },
        ],
      },
    },
    {
      threadId: "thread-inc-1",
      seq: 4,
      turnId: "turn-1",
      createdAtMs: 1_250,
      event: {
        kind: "tool_call_started",
        thread_id: "thread-inc-1",
        turn_id: "turn-1",
        call_id: "call-cmd-1",
        title: "Run benchmark",
        tool_kind: "execute",
        raw_input: { command: "pnpm bench" },
      },
    },
    {
      threadId: "thread-inc-1",
      seq: 5,
      turnId: "turn-1",
      createdAtMs: 1_300,
      event: {
        kind: "permission_requested",
        thread_id: "thread-inc-1",
        rule_candidate: null,
        turn_id: "turn-1",
        approval_id: "appr-1",
        tool_name: "bash",
        summary: "Run pnpm bench?",
        payload: { command: "pnpm bench" },
      },
    },
    {
      threadId: "thread-inc-1",
      seq: 6,
      turnId: "turn-1",
      createdAtMs: 1_350,
      event: {
        kind: "permission_resolved",
        thread_id: "thread-inc-1",
        turn_id: "turn-1",
        approval_id: "appr-1",
        status: "approved",
        decision: "allow_once",
      },
    },
    {
      threadId: "thread-inc-1",
      seq: 7,
      turnId: "turn-1",
      createdAtMs: 1_400,
      event: {
        kind: "tool_call_updated",
        thread_id: "thread-inc-1",
        raw_output: null,
        title: null,
        turn_id: "turn-1",
        call_id: "call-cmd-1",
        status: "running",
        output: "line 1\n",
      },
    },
    {
      threadId: "thread-inc-1",
      seq: 8,
      turnId: "turn-1",
      createdAtMs: 1_450,
      event: {
        kind: "tool_call_finished",
        thread_id: "thread-inc-1",
        raw_output: null,
        turn_id: "turn-1",
        call_id: "call-cmd-1",
        status: "completed",
        output: "line 1\nline 2\n",
      },
    },
    {
      threadId: "thread-inc-1",
      seq: 9,
      turnId: "turn-1",
      createdAtMs: 1_500,
      event: {
        kind: "user_input_requested",
        thread_id: "thread-inc-1",
        turn_id: "turn-1",
        request_id: "req-1",
        message: "Proceed?",
        requested_schema: {
          type: "object",
          properties: { confirm: { type: "string", title: "Confirm" } },
        },
      },
    },
    {
      threadId: "thread-inc-1",
      seq: 10,
      turnId: "turn-1",
      createdAtMs: 1_550,
      event: {
        kind: "user_input_resolved",
        thread_id: "thread-inc-1",
        turn_id: "turn-1",
        request_id: "req-1",
        status: "answered",
        content: { confirm: "yes" },
      },
    },
    {
      threadId: "thread-inc-1",
      seq: 11,
      turnId: "turn-1",
      createdAtMs: 1_600,
      event: {
        kind: "tool_call_started",
        thread_id: "thread-inc-1",
        turn_id: "turn-1",
        call_id: "call-sub-1",
        title: "Task",
        tool_kind: "other",
        raw_input: {
          subagent_type: "Explore",
          description: "Explore files",
          prompt: "Inspect client folder",
        },
      },
    },
    {
      threadId: "thread-inc-1",
      seq: 12,
      turnId: "turn-1",
      createdAtMs: 1_650,
      event: {
        kind: "tool_call_started",
        thread_id: "thread-inc-1",
        turn_id: "turn-1",
        call_id: "call-sub-child-1",
        parent_call_id: "call-sub-1",
        title: "Read daemonClient.ts",
        tool_kind: "read",
        raw_input: { path: "packages/kingscode-client/src/daemonClient.ts" },
      },
    },
    {
      threadId: "thread-inc-1",
      seq: 13,
      turnId: "turn-1",
      createdAtMs: 1_700,
      event: {
        kind: "tool_call_finished",
        thread_id: "thread-inc-1",
        raw_output: null,
        turn_id: "turn-1",
        call_id: "call-sub-1",
        status: "completed",
        output: "Found hot path",
      },
    },
    {
      threadId: "thread-inc-1",
      seq: 14,
      turnId: "turn-1",
      createdAtMs: 1_750,
      event: {
        kind: "context_usage",
        thread_id: "thread-inc-1",
        turn_id: "turn-1",
        used: 12_000,
        size: 200_000,
        cost_usd: 0.05,
      },
    },
    {
      threadId: "thread-inc-1",
      seq: 15,
      turnId: "turn-1",
      createdAtMs: 1_800,
      event: {
        kind: "proposed_plan",
        thread_id: "thread-inc-1",
        turn_id: "turn-1",
        plan_id: "plan-1",
        markdown: "# Plan\n\n1. Optimize\n2. Verify",
      },
    },
    {
      threadId: "thread-inc-1",
      seq: 16,
      turnId: "turn-1",
      createdAtMs: 1_850,
      event: {
        kind: "message_completed",
        thread_id: "thread-inc-1",
        turn_id: "turn-1",
        message_id: "msg-asst-1",
        content_index: 0,
        text: "All done.",
      },
    },
    {
      threadId: "thread-inc-1",
      seq: 17,
      turnId: "turn-1",
      createdAtMs: 1_900,
      event: {
        kind: "turn_completed",
        thread_id: "thread-inc-1",
        stop_reason: "end_turn",
        turn_id: "turn-1",
        finished_at_ms: 1_900,
      },
    },
  ];
}

describe("IncrementalThreadProjection", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps secrets on the secret-card path when bounded replay omits their request event", () => {
    const thread = sampleThread();
    const turn = sampleTurn();
    const projection = buildThreadProjection({
      thread,
      turns: [turn],
      events: [],
      projectRootPath: "/repo",
      inFlight: {
        messages: [],
        pendingApprovals: [],
        pendingUserInputs: [
          {
            id: "secret",
            threadId: thread.id,
            turnId: turn.id,
            message: "Credential requested",
            requestedSchema: { "x-kingscode-secret": { label: "Credential" } },
            status: "pending",
            content: null,
            createdAtMs: 1_200,
            resolvedAtMs: null,
          },
        ],
      },
    });
    expect(projection.turnItems).toEqual([
      expect.objectContaining({
        id: "item-secret-secret",
        type: "secret_request",
        secretStatus: "pending",
      }),
    ]);
    expect(projection.runtimeRequests).toEqual([]);
  });

  it("offers questions the agent does not wait on as dismissible, message-answered cards", () => {
    const thread = sampleThread({ status: "idle" });
    const turn = sampleTurn({ status: "completed", finishedAtMs: 1_900 });
    const question = { type: "string", oneOf: [{ const: "Yes", title: "Yes" }] };
    const requestedSchema = {
      type: "object",
      properties: { question_0: question, question_0_custom: { type: "string" } },
      required: [],
      "x-kingscode-async-question": true,
    };
    const expected = expect.objectContaining({
      type: "user_input_request",
      status: "running",
      responseMode: "message",
      questions: [
        expect.objectContaining({
          id: "question_0",
          question: "Start now?",
          options: [{ label: "Yes", description: "Yes", value: "Yes" }],
        }),
      ],
    });
    const base = { thread, turns: [turn], projectRootPath: "/repo" };
    const live = buildThreadProjection({
      ...base,
      events: [
        {
          threadId: thread.id,
          seq: 1,
          turnId: turn.id,
          createdAtMs: 1_200,
          event: {
            kind: "user_input_requested",
            thread_id: thread.id,
            turn_id: turn.id,
            request_id: "ask",
            message: "Start now?",
            requested_schema: requestedSchema,
          },
        },
      ],
    });
    expect(live.turnItems).toEqual([expected]);
    const replayed = buildThreadProjection({
      ...base,
      events: [],
      inFlight: {
        messages: [],
        pendingApprovals: [],
        pendingUserInputs: [
          {
            id: "ask",
            threadId: thread.id,
            turnId: turn.id,
            message: "Start now?",
            requestedSchema,
            status: "pending",
            content: null,
            createdAtMs: 1_200,
            resolvedAtMs: null,
          },
        ],
      },
    });
    expect(replayed.turnItems).toEqual([expected]);
  });

  it("matches full buildThreadProjection identically after every in-order append without full rebuilds", () => {
    const thread = sampleThread();
    const turns = [sampleTurn()];
    const timeline = makeRichEventTimeline();
    const incremental = createIncrementalThreadProjection(true);

    // Seed with an empty initial snapshot so the fold context is established once.
    incremental.reset([]);
    const emptyInc = incremental.build({ thread, turns, projectRootPath: "/repo" });
    const emptyFull = buildThreadProjection({
      thread,
      turns,
      events: [],
      projectRootPath: "/repo",
    });
    expect(emptyInc).toEqual(emptyFull);
    expect(incremental.getStats()).toEqual({ fullRebuildCount: 1, incrementalFoldCount: 0 });

    for (let index = 0; index < timeline.length; index += 1) {
      const record = timeline[index]!;
      incremental.appendEvent(record);
      const currentTurns =
        record.event.kind === "turn_completed"
          ? [sampleTurn({ status: "completed", finishedAtMs: 1_900 })]
          : turns;
      const currentThread =
        record.event.kind === "turn_completed" ? sampleThread({ status: "idle" }) : thread;

      const incProjection = incremental.build({
        thread: currentThread,
        turns: currentTurns,
        projectRootPath: "/repo",
      });
      const fullProjection = buildThreadProjection({
        thread: currentThread,
        turns: currentTurns,
        events: timeline.slice(0, index + 1),
        projectRootPath: "/repo",
      });

      expect(incProjection).toEqual(fullProjection);
      expect(incremental.getLastAppliedSeq()).toBe(record.seq);
    }

    // Zero additional full rebuilds across all 17 in-order appends.
    expect(incremental.getStats()).toEqual({
      fullRebuildCount: 1,
      incrementalFoldCount: timeline.length,
    });
  });

  it("keeps durable state immutable across repeated streaming inFlight and liveDeltas builds", () => {
    const thread = sampleThread();
    const turns = [sampleTurn()];
    const incremental = createIncrementalThreadProjection(true);
    const seedEvents: ThreadEventRecord[] = [
      {
        threadId: thread.id,
        seq: 1,
        turnId: "turn-1",
        createdAtMs: 1_100,
        event: {
          kind: "tool_call_started",
          thread_id: thread.id,
          turn_id: "turn-1",
          call_id: "call-stream",
          title: "Stream command",
          tool_kind: "execute",
          raw_input: { command: "tail -f log" },
        },
      },
    ];
    incremental.reset(seedEvents);

    const inFlightWithApproval: InFlightSnapshot = {
      messages: [
        {
          turnId: "turn-1",
          messageId: "msg-live",
          kind: "text",
          contentIndex: 0,
          text: "Streaming ",
        },
      ],
      pendingApprovals: [
        {
          id: "ephemeral-appr",
          threadId: thread.id,
          turnId: "turn-1",
          toolName: "bash",
          summary: "Allow?",
          payload: {},
          status: "pending",
          createdAtMs: 1_200,
          resolvedAtMs: null,
          ruleCandidate: null,
        },
      ],
    };
    const deltas1: EphemeralDelta[] = [
      {
        kind: "text_delta",
        thread_id: thread.id,
        offset: 0,
        turn_id: "turn-1",
        message_id: "msg-live",
        content_index: 0,
        text: "chunk 1",
      },
      {
        kind: "tool_output_delta",
        thread_id: thread.id,
        content_index: 0,
        offset: 0,
        turn_id: "turn-1",
        call_id: "call-stream",
        chunk: "stdout-1\n",
      },
    ];
    const proj1 = incremental.build({
      thread,
      turns,
      inFlight: inFlightWithApproval,
      liveDeltas: deltas1,
      projectRootPath: "/repo",
    });
    expect(proj1).toEqual(
      buildThreadProjection({
        thread,
        turns,
        events: seedEvents,
        inFlight: inFlightWithApproval,
        liveDeltas: deltas1,
        projectRootPath: "/repo",
      }),
    );

    // Subsequent build with different deltas and cleared pending approvals must not retain stale
    // ephemeral tool output or ephemeral runtime requests from the earlier build.
    const deltas2: EphemeralDelta[] = [
      {
        kind: "tool_output_delta",
        thread_id: thread.id,
        content_index: 0,
        offset: 0,
        turn_id: "turn-1",
        call_id: "call-stream",
        chunk: "stdout-1\nstdout-2\n",
      },
    ];
    const emptyInFlight: InFlightSnapshot = { messages: [], pendingApprovals: [] };
    const proj2 = incremental.build({
      thread,
      turns,
      inFlight: emptyInFlight,
      liveDeltas: deltas2,
      projectRootPath: "/repo",
    });
    expect(proj2).toEqual(
      buildThreadProjection({
        thread,
        turns,
        events: seedEvents,
        inFlight: emptyInFlight,
        liveDeltas: deltas2,
        projectRootPath: "/repo",
      }),
    );
    expect(proj2.runtimeRequests).toHaveLength(0);
    expect(incremental.getStats().fullRebuildCount).toBe(1);
  });

  it("falls back to a full rebuild on out-of-order seq, history prepend, fold-context change, and reset", () => {
    const thread = sampleThread();
    const turns = [sampleTurn()];
    const timeline = makeRichEventTimeline();
    const incremental = createIncrementalThreadProjection(true);

    // Seed with seq 4..8, build once.
    const middleSlice = timeline.slice(3, 8);
    incremental.reset(middleSlice);
    expect(incremental.build({ thread, turns, projectRootPath: "/repo" })).toEqual(
      buildThreadProjection({ thread, turns, events: middleSlice, projectRootPath: "/repo" }),
    );
    expect(incremental.getStats().fullRebuildCount).toBe(1);

    // Out-of-order seq (seq 2 arrives after seq 8): triggers full rebuild and matches full fold.
    const outOfOrderEvent = timeline[1]!;
    incremental.appendEvent(outOfOrderEvent);
    const withOutOfOrder = [outOfOrderEvent, ...middleSlice];
    expect(incremental.build({ thread, turns, projectRootPath: "/repo" })).toEqual(
      buildThreadProjection({ thread, turns, events: withOutOfOrder, projectRootPath: "/repo" }),
    );
    expect(incremental.getStats().fullRebuildCount).toBe(2);

    // History prepend (seq 1 & 3): triggers full rebuild and matches full fold.
    const olderEvents = [timeline[0]!, timeline[2]!];
    incremental.prependHistoryEvents(olderEvents);
    const withHistory = [...olderEvents, ...withOutOfOrder];
    expect(incremental.build({ thread, turns, projectRootPath: "/repo" })).toEqual(
      buildThreadProjection({ thread, turns, events: withHistory, projectRootPath: "/repo" }),
    );
    expect(incremental.getStats().fullRebuildCount).toBe(3);

    // Fold-context change (providerSessionId updates): triggers full rebuild and matches full fold.
    const updatedSessionThread = sampleThread({ providerSessionId: "sess-rotated" });
    expect(
      incremental.build({ thread: updatedSessionThread, turns, projectRootPath: "/repo" }),
    ).toEqual(
      buildThreadProjection({
        thread: updatedSessionThread,
        turns,
        events: withHistory,
        projectRootPath: "/repo",
      }),
    );
    expect(incremental.getStats().fullRebuildCount).toBe(4);

    // Explicit reset replaces the log completely.
    const freshEvents = [timeline[0]!, timeline[15]!];
    incremental.reset(freshEvents);
    expect(incremental.build({ thread, turns, projectRootPath: "/repo" })).toEqual(
      buildThreadProjection({ thread, turns, events: freshEvents, projectRootPath: "/repo" }),
    );
    expect(incremental.getStats().fullRebuildCount).toBe(5);
  });

  it("never shows a request the daemon answers itself as waiting for the user", () => {
    const incremental = createIncrementalThreadProjection();
    const build = () =>
      incremental.build({
        thread: sampleThread(),
        turns: [sampleTurn({ id: "turn-1", turnIndex: 1 })],
        inFlight: { messages: [], pendingApprovals: [] },
        liveDeltas: [],
        projectRootPath: "/repo",
      });
    const requestPermission = (seq: number, approvalId: string, autoResolved?: boolean) =>
      incremental.appendEvent({
        threadId: "thread-inc-1",
        seq,
        turnId: "turn-1",
        createdAtMs: 2_000 + seq,
        event: {
          kind: "permission_requested",
          thread_id: "thread-inc-1",
          turn_id: "turn-1",
          approval_id: approvalId,
          tool_name: "Bash",
          summary: "Run tests",
          payload: {},
          rule_candidate: null,
          ...(autoResolved === undefined ? {} : { auto_resolved: autoResolved }),
        },
      });

    requestPermission(1, "auto", true);
    requestPermission(2, "manual");
    const requested = build();
    expect(requested.runtimeRequests.map(({ id, status }) => [id, status])).toEqual([
      ["auto", "resolved"],
      ["manual", "pending"],
    ]);
    expect(
      requested.turnItems
        .filter((item) => item.type === "approval_request")
        .map(({ requestId, status }) => [requestId, status]),
    ).toEqual([
      ["auto", "completed"],
      ["manual", "running"],
    ]);

    // A rule can also deny; the outcome still reaches the timeline.
    incremental.appendEvent({
      threadId: "thread-inc-1",
      seq: 3,
      turnId: "turn-1",
      createdAtMs: 2_003,
      event: {
        kind: "permission_resolved",
        thread_id: "thread-inc-1",
        turn_id: "turn-1",
        approval_id: "auto",
        status: "denied",
        decision: "deny",
      },
    });
    const denied = build();
    expect(denied.runtimeRequests[0]).toMatchObject({ status: "resolved", decision: "decline" });
    expect(denied.turnItems.find((item) => item.type === "approval_request")?.status).toBe(
      "cancelled",
    );
  });
});

describe("native subagent push subscription", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function createMockSessionDaemon(input: {
    readonly onSubscribeThread: (
      threadId: string,
      callbacks: ThreadSubscriptionCallbacks,
    ) => () => void;
    readonly onRequest?: (method: string, params: unknown) => unknown;
  }) {
    const mockClient = {
      ensureConnected: async () => undefined,
      request: async <T>(method: string, params?: unknown): Promise<T> => {
        if (input.onRequest) {
          const handled = input.onRequest(method, params);
          if (handled !== undefined) {
            return handled as T;
          }
        }
        if (method === "system.info") {
          return {
            version: "0.1.0",
            os: "macos",
            arch: "arm64",
            cwd: "/repo",
            hostname: "test",
            daemonPort: 43123,
            dataDir: "/tmp/kc",
          } as T;
        }
        if (method === "system.env_health") {
          return {
            git: {
              name: "git",
              command: "git",
              found: true,
              path: "/usr/bin/git",
              version: "2.45",
              meetsMinimum: true,
              error: null,
            },
            node: {
              name: "node",
              command: "node",
              found: true,
              path: "/usr/bin/node",
              version: "22.0",
              meetsMinimum: true,
              error: null,
            },
            acpAgents: [],
            configuredAgents: [],
          } as T;
        }
        if (method === "system.settings_get") {
          return { settings: { defaultAgentId: "claude-code", acpAgents: [] } } as T;
        }
        if (method === "system.ui_settings_get") {
          return { settings: {} } as T;
        }
        if (method === "system.keybindings_get") {
          return { rules: [] } as T;
        }
        throw new Error(`Unexpected mock RPC: ${method}`);
      },
      subscribeGlobalThreads: () => () => undefined,
      subscribeThread: (threadId: string, callbacks: ThreadSubscriptionCallbacks) =>
        input.onSubscribeThread(threadId, callbacks),
      subscribeTopic: () => () => undefined,
      onConnectionStateChange: () => () => undefined,
      dispose: () => undefined,
    } as unknown as KingsCodeDaemonClient;

    const prepared: PreparedConnection = {
      environmentId: TEST_ENVIRONMENT_ID,
      label: "KingsCode Local",
      httpBaseUrl: "http://127.0.0.1:43123",
      socketUrl: "ws://127.0.0.1:43123/ws",
      httpAuthorization: null,
      target: PrimaryConnectionTarget.make({
        environmentId: TEST_ENVIRONMENT_ID,
        label: "KingsCode Local",
        httpBaseUrl: "http://127.0.0.1:43123",
        wsBaseUrl: "ws://127.0.0.1:43123/ws",
      }),
    };

    return { mockClient, prepared };
  }

  it("streams Claude/Codex native subagent updates via parent push subscription without 2s polling", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const subscribedThreadIds: string[] = [];
    let parentCallbacks: ThreadSubscriptionCallbacks | null = null;
    let threadGetCalls = 0;

    const { mockClient, prepared } = createMockSessionDaemon({
      onSubscribeThread: (threadId, callbacks) => {
        subscribedThreadIds.push(threadId);
        parentCallbacks = callbacks;
        return () => undefined;
      },
      onRequest: (method) => {
        if (method === "thread.get") {
          threadGetCalls += 1;
        }
        return undefined;
      },
    });

    const parentThread = sampleThread({ id: "parent-1" });
    const parentTurn = sampleTurn({ threadId: "parent-1" });
    const nativeThreadId = makeNativeSubagentThreadId("parent-1", "call-agent-1");
    const received: OrchestrationV2ThreadStreamItem[] = [];

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const factory = yield* RpcSessionFactory;
          const session = yield* factory.connect(prepared);
          const stream = session.client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: nativeThreadId,
          });
          const fiber = yield* Stream.runForEach(stream, (item) =>
            Effect.sync(() => {
              received.push(item);
            }),
          ).pipe(Effect.forkScoped);

          // Flush Effect's scheduler and microtasks so the forked stream starts.
          yield* Effect.yieldNow;
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          expect(subscribedThreadIds).toEqual(["parent-1"]);
          expect(parentCallbacks).not.toBeNull();

          const initialSnapshot: ThreadSubscribeResult = {
            thread: parentThread,
            turns: [parentTurn],
            events: [
              {
                threadId: "parent-1",
                seq: 1,
                turnId: "turn-1",
                createdAtMs: 1_200,
                event: {
                  kind: "tool_call_started",
                  thread_id: parentThread.id,
                  turn_id: "turn-1",
                  call_id: "call-agent-1",
                  title: "Task",
                  tool_kind: "other",
                  raw_input: {
                    subagent_type: "Explore",
                    description: "Search repo",
                    prompt: "Find callers",
                  },
                },
              },
            ],
            inFlight: { messages: [], pendingApprovals: [] },
            lastReplayedSeq: 1,
          };
          parentCallbacks!.onInitialSnapshot(initialSnapshot);
          yield* Effect.yieldNow;
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));

          // Advance 10 seconds — previously a 2s interval would have polled 5 times via thread.get.
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10_000));
          expect(threadGetCalls).toBe(0);

          // Push a completion event on the parent thread: native child updates immediately.
          parentCallbacks!.onEvent(2, {
            kind: "tool_call_finished",
            thread_id: parentThread.id,
            raw_output: null,
            turn_id: "turn-1",
            call_id: "call-agent-1",
            status: "completed",
            output: "Found 3 callers",
          });
          yield* Effect.yieldNow;
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));

          yield* Fiber.interrupt(fiber);
        }),
      ).pipe(Effect.provide(createKingsCodeRpcSessionLayer(testKingsCodePlatform, mockClient))),
    );

    const snapshots = received.filter(
      (item): item is Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "snapshot" }> =>
        item.kind === "snapshot",
    );
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]!.projection.runs[0]?.status).toBe("running");
    expect(snapshots[1]!.projection.runs[0]?.status).toBe("completed");
    expect(received.some((item) => item.kind === "synchronized")).toBe(true);
    expect(threadGetCalls).toBe(0);
  });

  it("uses a slow (>= 15s) fallback poll only for external-transcript native subagents while running", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let parentCallbacks: ThreadSubscriptionCallbacks | null = null;
    let nativeWorkCalls = 0;

    const { mockClient, prepared } = createMockSessionDaemon({
      onSubscribeThread: (_threadId, callbacks) => {
        parentCallbacks = callbacks;
        return () => undefined;
      },
      onRequest: (method) => {
        if (method === "thread.native_child_work") {
          nativeWorkCalls += 1;
          return {
            children: [
              {
                conversationId: "conv-agy-1",
                role: "Researcher",
                prompt: "Check docs",
                model: "flash",
                steps: [],
                truncated: false,
              },
            ],
          };
        }
        return undefined;
      },
    });

    const parentThread = sampleThread({
      id: "parent-agy",
      providerAgentId: "antigravity-acp",
    });
    const parentTurn = sampleTurn({ threadId: "parent-agy" });
    const nativeThreadId = makeNativeSubagentThreadId("parent-agy", "call-agy-1");

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const factory = yield* RpcSessionFactory;
          const session = yield* factory.connect(prepared);
          const stream = session.client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: nativeThreadId,
          });
          const fiber = yield* Stream.runDrain(stream).pipe(Effect.forkScoped);

          yield* Effect.yieldNow;
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          parentCallbacks!.onInitialSnapshot({
            thread: parentThread,
            turns: [parentTurn],
            events: [
              {
                threadId: "parent-agy",
                seq: 1,
                turnId: "turn-1",
                createdAtMs: 1_200,
                event: {
                  kind: "tool_call_started",
                  thread_id: parentThread.id,
                  turn_id: "turn-1",
                  call_id: "call-agy-1",
                  title: "invoke_subagent",
                  tool_kind: "other",
                  raw_input: { Role: "Researcher", Prompt: "Check docs" },
                },
              },
              {
                threadId: "parent-agy",
                seq: 2,
                turnId: "turn-1",
                createdAtMs: 1_250,
                event: {
                  kind: "tool_call_updated",
                  thread_id: parentThread.id,
                  raw_output: null,
                  title: null,
                  turn_id: "turn-1",
                  call_id: "call-agy-1",
                  status: "running",
                  output: '{"conversationId":"conv-agy-1"}',
                },
              },
            ],
            inFlight: { messages: [], pendingApprovals: [] },
            lastReplayedSeq: 2,
          });
          yield* Effect.yieldNow;
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          expect(nativeWorkCalls).toBe(1);

          // At 10s (well past the old 2s interval), no fallback poll has fired yet.
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10_000));
          expect(nativeWorkCalls).toBe(1);

          // At 15s, exactly one slow fallback poll fires.
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5_000));
          expect(nativeWorkCalls).toBe(2);

          // Once completed via push, polling stops completely.
          parentCallbacks!.onEvent(3, {
            kind: "tool_call_finished",
            thread_id: parentThread.id,
            raw_output: null,
            turn_id: "turn-1",
            call_id: "call-agy-1",
            status: "completed",
            output: "Done",
          });
          yield* Effect.yieldNow;
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          const callsAfterCompletion = nativeWorkCalls;
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(60_000));
          expect(nativeWorkCalls).toBe(callsAfterCompletion);

          yield* Fiber.interrupt(fiber);
        }),
      ).pipe(Effect.provide(createKingsCodeRpcSessionLayer(testKingsCodePlatform, mockClient))),
    );
  });

  it("coalesces tool_output_delta, ignores non-tool deltas, and throttles direct parent push rebuilds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let parentCallbacks: ThreadSubscriptionCallbacks | null = null;

    const { mockClient, prepared } = createMockSessionDaemon({
      onSubscribeThread: (_threadId, callbacks) => {
        parentCallbacks = callbacks;
        return () => undefined;
      },
    });

    const parentThread = sampleThread({ id: "parent-throttle" });
    const parentTurn = sampleTurn({ threadId: "parent-throttle" });
    const nativeThreadId = makeNativeSubagentThreadId("parent-throttle", "call-agent-1");
    const received: OrchestrationV2ThreadStreamItem[] = [];

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const factory = yield* RpcSessionFactory;
          const session = yield* factory.connect(prepared);
          const stream = session.client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
            threadId: nativeThreadId,
          });
          const fiber = yield* Stream.runForEach(stream, (item) =>
            Effect.sync(() => {
              received.push(item);
            }),
          ).pipe(Effect.forkScoped);

          yield* Effect.yieldNow;
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          expect(parentCallbacks).not.toBeNull();

          parentCallbacks!.onInitialSnapshot({
            thread: parentThread,
            turns: [parentTurn],
            events: [
              {
                threadId: "parent-throttle",
                seq: 1,
                turnId: "turn-1",
                createdAtMs: 1_200,
                event: {
                  kind: "tool_call_started",
                  thread_id: parentThread.id,
                  turn_id: "turn-1",
                  call_id: "call-agent-1",
                  title: "Task",
                  tool_kind: "other",
                  raw_input: { subagent_type: "Explore", description: "Run tests", prompt: "Test" },
                },
              },
              {
                threadId: "parent-throttle",
                seq: 2,
                turnId: "turn-1",
                createdAtMs: 1_250,
                event: {
                  kind: "tool_call_started",
                  thread_id: parentThread.id,
                  turn_id: "turn-1",
                  call_id: "call-child-exec",
                  parent_call_id: "call-agent-1",
                  title: "Run tests",
                  tool_kind: "execute",
                  raw_input: { command: "pnpm test" },
                },
              },
            ],
            inFlight: { messages: [], pendingApprovals: [] },
            lastReplayedSeq: 2,
          });
          yield* Effect.yieldNow;
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          const snapshotCount = () => received.filter((item) => item.kind === "snapshot").length;
          expect(snapshotCount()).toBe(1);

          // Non-tool deltas alone must not trigger any rebuilds.
          parentCallbacks!.onDeltas([
            {
              kind: "text_delta",
              thread_id: parentThread.id,
              offset: 0,
              turn_id: "turn-1",
              message_id: "msg-parent",
              content_index: 0,
              text: "ignored parent text",
            },
          ]);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(250));
          expect(snapshotCount()).toBe(1);

          // Burst of tool_output_delta frames coalesces into a single throttled rebuild at 100ms.
          parentCallbacks!.onDeltas([
            {
              kind: "tool_output_delta",
              thread_id: parentThread.id,
              content_index: 0,
              offset: 0,
              turn_id: "turn-1",
              call_id: "call-child-exec",
              chunk: "line-1\n",
            },
          ]);
          parentCallbacks!.onDeltas([
            {
              kind: "tool_output_delta",
              thread_id: parentThread.id,
              content_index: 0,
              offset: 7,
              turn_id: "turn-1",
              call_id: "call-child-exec",
              chunk: "line-2\n",
            },
            {
              kind: "tool_output_delta",
              thread_id: parentThread.id,
              content_index: 0,
              offset: 14,
              turn_id: "turn-1",
              call_id: "call-child-exec",
              chunk: "line-3\n",
            },
          ]);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(99));
          expect(snapshotCount()).toBe(1);

          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
          yield* Effect.yieldNow;
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          expect(snapshotCount()).toBe(2);

          // Subsequent non-tool delta batch must NOT trigger a rebuild even though liveDeltas is non-empty.
          parentCallbacks!.onDeltas([
            {
              kind: "text_delta",
              thread_id: parentThread.id,
              offset: 0,
              turn_id: "turn-1",
              message_id: "msg-parent",
              content_index: 0,
              text: "more parent text",
            },
          ]);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(250));
          expect(snapshotCount()).toBe(2);

          // Pending tool delta timer is cancelled and flushed immediately when a durable event arrives.
          parentCallbacks!.onDeltas([
            {
              kind: "tool_output_delta",
              thread_id: parentThread.id,
              content_index: 0,
              offset: 21,
              turn_id: "turn-1",
              call_id: "call-child-exec",
              chunk: "line-4\n",
            },
          ]);
          parentCallbacks!.onEvent(3, {
            kind: "tool_call_finished",
            thread_id: parentThread.id,
            raw_output: null,
            turn_id: "turn-1",
            call_id: "call-child-exec",
            status: "completed",
            output: "line-1\nline-2\nline-3\nline-4\n",
          });
          yield* Effect.yieldNow;
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          expect(snapshotCount()).toBe(3);

          // Advancing past the throttle window does not emit a duplicate snapshot.
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(250));
          expect(snapshotCount()).toBe(3);

          yield* Fiber.interrupt(fiber);
        }),
      ).pipe(Effect.provide(createKingsCodeRpcSessionLayer(testKingsCodePlatform, mockClient))),
    );

    const snapshots = received.filter(
      (item): item is Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "snapshot" }> =>
        item.kind === "snapshot",
    );
    expect(snapshots).toHaveLength(3);
    const secondOutputItem = snapshots[1]!.projection.visibleTurnItems.find(
      (projected) =>
        projected.item.type === "command_execution" &&
        projected.item.id === "item-tool-call-child-exec",
    );
    expect(secondOutputItem?.item.type).toBe("command_execution");
    if (secondOutputItem?.item.type === "command_execution") {
      expect(secondOutputItem.item.output).toBe("line-1\nline-2\nline-3\n");
    }
  });
});

describe("IncrementalThreadProjection structural sharing", () => {
  it("reuses unchanged array and wrapper references across pure streaming text deltas", () => {
    const checkpointFiles = [{ path: "src/app.ts", kind: "modified", additions: 10, deletions: 2 }];
    const turns: DaemonTurn[] = [
      sampleTurn({
        id: "turn-1",
        turnIndex: 1,
        status: "running",
        checkpointFiles,
      }),
    ];
    const events: ThreadEventRecord[] = [
      {
        threadId: "thread-inc-1",
        seq: 1,
        turnId: "turn-1",
        createdAtMs: 1_100,
        event: {
          kind: "user_message",
          thread_id: "thread-inc-1",
          turn_id: "turn-1",
          message_id: "msg-user-1",
          text: "Stream some text",
          attachments: [],
        },
      },
      {
        threadId: "thread-inc-1",
        seq: 2,
        turnId: "turn-1",
        createdAtMs: 1_200,
        event: {
          kind: "plan_updated",
          thread_id: "thread-inc-1",
          turn_id: "turn-1",
          entries: [{ content: "Draft reply", status: "in_progress", priority: "high" }],
        },
      },
    ];
    const thread = sampleThread();
    const incremental = createIncrementalThreadProjection();
    incremental.reset(events);

    const inFlightBase: InFlightSnapshot = {
      messages: [
        {
          turnId: "turn-1",
          messageId: "msg-a1",
          kind: "text",
          contentIndex: 0,
          text: "Hello",
        },
      ],
      pendingApprovals: [],
    };
    const first = incremental.build({
      thread,
      turns,
      inFlight: inFlightBase,
      liveDeltas: [
        {
          kind: "text_delta",
          thread_id: "thread-inc-1",
          turn_id: "turn-1",
          message_id: "msg-a1",
          content_index: 0,
          offset: 5,
          text: " world",
        },
      ],
      projectRootPath: "/repo",
    });

    const second = incremental.build({
      thread,
      turns,
      inFlight: inFlightBase,
      liveDeltas: [
        {
          kind: "text_delta",
          thread_id: "thread-inc-1",
          turn_id: "turn-1",
          message_id: "msg-a1",
          content_index: 0,
          offset: 5,
          text: " world!",
        },
      ],
      projectRootPath: "/repo",
    });

    expect(second.runs).toBe(first.runs);
    expect(second.checkpoints).toBe(first.checkpoints);
    expect(second.checkpointScopes).toBe(first.checkpointScopes);
    expect(second.providerTurns).toBe(first.providerTurns);
    expect(second.providerThreads).toBe(first.providerThreads);
    expect(second.providerSessions).toBe(first.providerSessions);
    expect(second.plans).toBe(first.plans);
    expect(second.runtimeRequests).toBe(first.runtimeRequests);
    expect(second.subagents).toBe(first.subagents);
    expect(second.attempts).toBe(first.attempts);
    expect(second.nodes).toBe(first.nodes);
    expect(second.contextHandoffs).toBe(first.contextHandoffs);
    expect(second.contextTransfers).toBe(first.contextTransfers);
    expect(second.visibleTurnItems[0]).toBe(first.visibleTurnItems[0]);
    expect(second.visibleTurnItems[1]).toBe(first.visibleTurnItems[1]);
    expect(second.visibleTurnItems[2]).not.toBe(first.visibleTurnItems[2]);
    expect(sameThreadStructure(first, second)).toBe(true);

    // A new turn invalidates runs/checkpoints/providerTurns and updates references accurately.
    const nextTurns = [
      sampleTurn({
        id: "turn-1",
        turnIndex: 1,
        status: "completed",
        finishedAtMs: 2_500,
        postTurnCommitSha: "def456",
        checkpointFiles,
      }),
      sampleTurn({ id: "turn-2", turnIndex: 2, status: "running", startedAtMs: 2_600 }),
    ];
    const withNewTurn = incremental.build({
      thread,
      turns: nextTurns,
      inFlight: { messages: [], pendingApprovals: [] },
      liveDeltas: [],
      projectRootPath: "/repo",
    });
    expect(withNewTurn.runs).not.toBe(second.runs);
    expect(withNewTurn.checkpoints).not.toBe(second.checkpoints);
    expect(withNewTurn.providerTurns).not.toBe(second.providerTurns);
    // Unchanged turn 1 checkpoint files still reuse their cached mapped array.
    expect(withNewTurn.checkpoints[1]?.files).toBe(second.checkpoints[1]?.files);

    // Checkpoint update on turn 1 updates checkpoints accurately.
    const updatedCheckpointFiles = [
      { path: "src/app.ts", kind: "modified", additions: 12, deletions: 3 },
    ];
    const withUpdatedCheckpoint = incremental.build({
      thread,
      turns: [
        sampleTurn({
          id: "turn-1",
          turnIndex: 1,
          status: "completed",
          finishedAtMs: 2_500,
          postTurnCommitSha: "def456",
          checkpointFiles: updatedCheckpointFiles,
        }),
        nextTurns[1]!,
      ],
      inFlight: { messages: [], pendingApprovals: [] },
      liveDeltas: [],
      projectRootPath: "/repo",
    });
    expect(withUpdatedCheckpoint.checkpoints).not.toBe(withNewTurn.checkpoints);
    expect(withUpdatedCheckpoint.checkpoints[1]?.files).not.toBe(withNewTurn.checkpoints[1]?.files);
    expect(withUpdatedCheckpoint.checkpoints[1]?.files[0]?.additions).toBe(12);

    // Plan update invalidates plans.
    incremental.appendEvent({
      threadId: "thread-inc-1",
      seq: 3,
      turnId: "turn-1",
      createdAtMs: 2_700,
      event: {
        kind: "plan_updated",
        thread_id: "thread-inc-1",
        turn_id: "turn-1",
        entries: [{ content: "Draft reply", status: "completed", priority: "high" }],
      },
    });
    const withUpdatedPlan = incremental.build({
      thread,
      turns: [
        sampleTurn({
          id: "turn-1",
          turnIndex: 1,
          status: "completed",
          finishedAtMs: 2_500,
          postTurnCommitSha: "def456",
          checkpointFiles: updatedCheckpointFiles,
        }),
        nextTurns[1]!,
      ],
      inFlight: { messages: [], pendingApprovals: [] },
      liveDeltas: [],
      projectRootPath: "/repo",
    });
    expect(withUpdatedPlan.plans).not.toBe(withUpdatedCheckpoint.plans);
    expect(withUpdatedPlan.plans[0]?.status).toBe("completed");

    // Approval event invalidates runtimeRequests.
    incremental.appendEvent({
      threadId: "thread-inc-1",
      seq: 4,
      turnId: "turn-2",
      createdAtMs: 2_800,
      event: {
        kind: "permission_requested",
        thread_id: "thread-inc-1",
        turn_id: "turn-2",
        approval_id: "appr-share-1",
        tool_name: "bash",
        summary: "Run tests?",
        payload: { command: "pnpm test" },
        rule_candidate: null,
      },
    });
    const withApproval = incremental.build({
      thread,
      turns: [
        sampleTurn({
          id: "turn-1",
          turnIndex: 1,
          status: "completed",
          finishedAtMs: 2_500,
          postTurnCommitSha: "def456",
          checkpointFiles: updatedCheckpointFiles,
        }),
        nextTurns[1]!,
      ],
      inFlight: { messages: [], pendingApprovals: [] },
      liveDeltas: [],
      projectRootPath: "/repo",
    });
    expect(withApproval.runtimeRequests).not.toBe(withUpdatedPlan.runtimeRequests);
    expect(withApproval.runtimeRequests).toHaveLength(1);

    // Subagent child change updates subagents accurately.
    const childThread = sampleThread({
      id: "child-share-1",
      title: "Child Worker",
      subagent: {
        taskId: "task-share-1",
        parentThreadId: "thread-inc-1",
        parentTurnId: "turn-2",
        prompt: "Check logs",
      },
    });
    const withSubagent = incremental.build({
      thread,
      turns: [
        sampleTurn({
          id: "turn-1",
          turnIndex: 1,
          status: "completed",
          finishedAtMs: 2_500,
          postTurnCommitSha: "def456",
          checkpointFiles: updatedCheckpointFiles,
        }),
        nextTurns[1]!,
      ],
      inFlight: { messages: [], pendingApprovals: [] },
      liveDeltas: [],
      projectRootPath: "/repo",
      subagentChildren: [childThread],
    });
    expect(withSubagent.subagents).not.toBe(withApproval.subagents);
    expect(withSubagent.subagents).toHaveLength(1);
    expect(withSubagent.subagents[0]?.childThreadId).toBe("child-share-1");

    // Repeated build with identical subagent input reuses the subagents array reference.
    const withSameSubagent = incremental.build({
      thread,
      turns: [
        sampleTurn({
          id: "turn-1",
          turnIndex: 1,
          status: "completed",
          finishedAtMs: 2_500,
          postTurnCommitSha: "def456",
          checkpointFiles: updatedCheckpointFiles,
        }),
        nextTurns[1]!,
      ],
      inFlight: { messages: [], pendingApprovals: [] },
      liveDeltas: [],
      projectRootPath: "/repo",
      subagentChildren: [childThread],
    });
    expect(withSameSubagent.subagents).toBe(withSubagent.subagents);
  });
});

describe("projection rebuild throttling", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("scales rebuild gap with concurrent active streams and slows when document is hidden", () => {
    expect(computeProjectionRebuildGapMs(20, 1)).toBe(60);
    expect(computeProjectionRebuildGapMs(20, 2)).toBe(120);
    expect(computeProjectionRebuildGapMs(20, 4)).toBe(240);
    // Concurrency scaling caps at 4x.
    expect(computeProjectionRebuildGapMs(20, 10)).toBe(240);
    // Very long builds cap at 250ms per active stream.
    expect(computeProjectionRebuildGapMs(200, 1)).toBe(250);
    expect(computeProjectionRebuildGapMs(200, 4)).toBe(1000);

    const originalDocument = (globalThis as { document?: unknown }).document;
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { visibilityState: "hidden" },
    });
    try {
      expect(computeProjectionRebuildGapMs(10, 1)).toBe(250);
      expect(computeProjectionRebuildGapMs(100, 4)).toBe(1000);
    } finally {
      if (originalDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        Object.defineProperty(globalThis, "document", {
          configurable: true,
          value: originalDocument,
        });
      }
    }
  });

  it("coalesces bursts of peer thread deltas and flushes immediately on terminal events", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let nowMs = 1_000;
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => {
      const current = nowMs;
      // Simulate each projection build taking 20ms so adaptive gap is 60ms.
      nowMs += 10;
      return current;
    });

    const topics = new Map<string, (payload: unknown) => void>();
    const thread = sampleThread({ id: "peer-thread-1", status: "running" });
    const snapshot: ThreadSubscribeResult = {
      thread,
      turns: [sampleTurn({ id: "turn-1", threadId: thread.id, turnIndex: 1, status: "running" })],
      events: [
        {
          threadId: thread.id,
          seq: 1,
          turnId: "turn-1",
          createdAtMs: 1_000,
          event: {
            kind: "user_message",
            thread_id: thread.id,
            turn_id: "turn-1",
            message_id: "msg-u1",
            text: "Hi peer",
            attachments: [],
          },
        },
      ],
      inFlight: { messages: [], pendingApprovals: [] },
      lastReplayedSeq: 1,
      historyStartTurnIndex: null,
    };
    const mockClient = {
      ensureConnected: async () => undefined,
      request: vi.fn(async (method: string) => {
        if (method === "system.info") {
          return {
            version: "0.1.0",
            os: "macos",
            arch: "arm64",
            cwd: "/repo",
            hostname: "test",
            daemonPort: 4100,
            dataDir: "/tmp/kc",
          };
        }
        if (method === "system.env_health") {
          return {
            git: {
              name: "git",
              command: "git",
              found: true,
              path: "/usr/bin/git",
              version: "2.45",
              meetsMinimum: true,
              error: null,
            },
            node: {
              name: "node",
              command: "node",
              found: true,
              path: "/usr/bin/node",
              version: "22.0",
              meetsMinimum: true,
              error: null,
            },
            acpAgents: [],
            configuredAgents: [],
          };
        }
        if (method === "system.settings_get") {
          return { settings: { defaultAgentId: "claude-code", acpAgents: [] } };
        }
        if (method === "system.ui_settings_get") {
          return { settings: {} };
        }
        if (method === "system.keybindings_get") {
          return { rules: [] };
        }
        if (method === "peerLinks.subscribeThread") return { snapshot };
        if (method === "peerLinks.unsubscribeThread") return { unsubscribed: true };
        throw new Error(`Unexpected RPC: ${method}`);
      }),
      subscribeGlobalThreads: () => () => undefined,
      subscribeTopic: vi.fn((topic: string, listener: (payload: unknown) => void) => {
        if (!topic.startsWith("peer-thread:")) return () => undefined;
        topics.set(topic, listener);
        return () => topics.delete(topic);
      }),
      onConnectionStateChange: vi.fn((listener: (state: string) => void) => {
        listener("connected");
        return () => undefined;
      }),
      dispose: () => undefined,
    } as unknown as KingsCodeDaemonClient;

    const connection: PreparedConnection = {
      environmentId: TEST_ENVIRONMENT_ID,
      label: "KingsCode Peer Test",
      httpBaseUrl: "http://127.0.0.1:4100",
      socketUrl: "ws://127.0.0.1:4100/ws",
      httpAuthorization: null,
      target: new PrimaryConnectionTarget({
        environmentId: TEST_ENVIRONMENT_ID,
        label: "KingsCode Peer Test",
        httpBaseUrl: "http://127.0.0.1:4100",
        wsBaseUrl: "ws://127.0.0.1:4100/ws",
      }),
      descriptor: {
        environmentId: TEST_ENVIRONMENT_ID,
        label: "KingsCode Peer Test",
        platform: { os: "darwin", arch: "arm64", machine: "laptop" },
        serverVersion: "1.0.0",
        capabilities: { repositoryIdentity: true, kingsCodePeerLinkProtocol: 1 },
      },
    };

    const received: OrchestrationV2ThreadStreamItem[] = [];
    const snapshotCount = () => received.filter((item) => item.kind === "snapshot").length;

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { client } = yield* (yield* RpcSessionFactory).connect(connection);
          const fiber = yield* client[WS_METHODS.peerLinksSubscribeThread]({
            environmentId: TEST_ENVIRONMENT_ID,
            threadId: ThreadId.make(thread.id),
          }).pipe(
            Stream.runForEach((item) =>
              Effect.sync(() => {
                received.push(item);
              }),
            ),
            Effect.forkChild,
          );
          // Let the forked fiber subscribe and the opening RPC promise resolve.
          yield* Effect.yieldNow;
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          yield* Effect.yieldNow;
          expect(snapshotCount()).toBe(1);
          expect(received.some((item) => item.kind === "synchronized")).toBe(true);

          const push = [...topics.values()][0]!;
          push({
            kind: "delta",
            delta: {
              kind: "text_delta",
              thread_id: thread.id,
              turn_id: "turn-1",
              message_id: "msg-a1",
              content_index: 0,
              offset: 0,
              text: "Hel",
            },
          });
          push({
            kind: "delta",
            delta: {
              kind: "text_delta",
              thread_id: thread.id,
              turn_id: "turn-1",
              message_id: "msg-a1",
              content_index: 0,
              offset: 3,
              text: "lo",
            },
          });
          // Throttled: does not rebuild immediately on timer 0ms.
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5));
          yield* Effect.yieldNow;
          expect(snapshotCount()).toBe(1);

          // After adaptive gap elapses, coalesced deltas flush in one snapshot.
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(60));
          yield* Effect.yieldNow;
          expect(snapshotCount()).toBe(2);

          // Terminal durable event flushes immediately without waiting for the throttle window.
          push({
            kind: "durable",
            record: {
              threadId: thread.id,
              seq: 2,
              turnId: "turn-1",
              createdAtMs: 2_000,
              event: {
                kind: "turn_completed",
                thread_id: thread.id,
                turn_id: "turn-1",
                finished_at_ms: 2_000,
              },
            },
          });
          yield* Effect.yieldNow;
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          expect(snapshotCount()).toBe(3);

          yield* Fiber.interrupt(fiber);
        }),
      ).pipe(Effect.provide(createKingsCodeRpcSessionLayer(testKingsCodePlatform, mockClient))),
    );

    perfSpy.mockRestore();
  });
});
