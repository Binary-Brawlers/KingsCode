// Synthetic data shaped like a heavy real account. The counts and sizes come from aggregate
// statistics of one developer's daemon database (814 threads, 492 of them subagents, about
// 200 events in a median 20-turn window and 700 at the 90th percentile). No real text is used.
import type {
  DurableEvent,
  Project,
  Thread,
  ThreadEventRecord,
  ThreadSubscribeResult,
  ThreadsSubscribeResult,
  Turn,
} from "@kingscode/protocol";

export const ENVIRONMENT_ID = "11111111-1111-4111-8111-111111111111";
export const MAIN_THREAD_ID = "thread-0";
/** Appears only in the newest message, so the harness can tell when it is on screen. */
export const LATEST_MESSAGE_MARKER = "LATEST-MESSAGE";
const START_MS = 1_790_000_000_000;

export interface WorkloadSize {
  readonly threads: number;
  readonly children: number;
  readonly projects: number;
  readonly turns: number;
  readonly toolCallsPerTurn: number;
}

export const HEAVY: WorkloadSize = {
  threads: 814,
  children: 492,
  projects: 25,
  turns: 20,
  toolCallsPerTurn: 12,
};

function words(count: number, seed: number) {
  const vocabulary = [
    "render",
    "thread",
    "daemon",
    "update",
    "layout",
    "cache",
    "session",
    "query",
  ];
  return Array.from(
    { length: count },
    (_, index) => vocabulary[(index * 7 + seed) % vocabulary.length],
  ).join(" ");
}

function markdown(seed: number) {
  return `${words(24, seed)}.\n\n- **${words(4, seed)}**: ${words(9, seed + 1)}\n- \`${words(2, seed)}\` ${words(8, seed + 2)}\n\n\`\`\`ts\nconst value${seed} = await load("${words(2, seed)}");\n\`\`\`\n`;
}

export function makeThread(index: number, size: WorkloadSize): Thread {
  const listed = size.threads - size.children;
  const isChild = index >= listed;
  const updatedAtMs = START_MS - index * 60_000;
  return {
    id: `thread-${index}`,
    projectId: `project-${index % size.projects}`,
    title: words(6, index),
    provider: "claude_code",
    providerAgentId: "claude-code",
    model: "claude-opus-5-6",
    configValues: null,
    providerSessionId: `session-${index}`,
    workspaceMode: "local",
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: "main",
    baseRef: null,
    worktreePath: null,
    status: index === 0 ? "running" : "idle",
    archived: false,
    lastSeq: 200,
    createdAtMs: updatedAtMs - 3_600_000,
    updatedAtMs,
    latestTurnId: `turn-${index}`,
    latestTurnStatus: index === 0 ? "running" : "completed",
    latestTurnStartedAtMs: updatedAtMs - 60_000,
    latestTurnFinishedAtMs: index === 0 ? null : updatedAtMs,
    pendingRequestKind: null,
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    sideChat: false,
    botId: null,
    organization: null,
    links: null,
    usageLimit: null,
    subagent: isChild
      ? {
          parentThreadId: `thread-${index % listed}`,
          taskId: `task-${index}`,
          parentTurnId: null,
          prompt: words(490, index),
          role: null,
          resultSummary: words(350, index),
        }
      : null,
  };
}

export function makeThreadList(size: WorkloadSize): ThreadsSubscribeResult {
  return {
    projects: Array.from({ length: size.projects }, (_, index): Project => ({
      id: `project-${index}`,
      name: `Project ${index}`,
      rootPath: `/work/project-${index}`,
      defaultBranch: "main",
      setupScript: null,
      trustClaudeSettings: false,
      createdAtMs: START_MS,
      updatedAtMs: START_MS,
      faviconPath: null,
      projectIcon: null,
      trackedFolders: [],
      envVars: {},
    })),
    threads: Array.from({ length: size.threads }, (_, index) => makeThread(index, size)),
    pendingApprovalsCount: 0,
  };
}

/** One thread's bounded replay, ending in a turn that is still running. */
export function makeThreadReplay(size: WorkloadSize, threadId = MAIN_THREAD_ID) {
  const events: ThreadEventRecord[] = [];
  const turns: Turn[] = [];
  let seq = 0;
  let atMs = START_MS - size.turns * 600_000;
  function push(turnId: string, event: DurableEvent) {
    atMs += 1_000;
    seq += 1;
    events.push({ threadId, seq, turnId, event, createdAtMs: atMs });
  }
  for (let turnIndex = 1; turnIndex <= size.turns; turnIndex += 1) {
    const turnId = `turn-${turnIndex}`;
    const ids = { thread_id: threadId, turn_id: turnId };
    const isLast = turnIndex === size.turns;
    const startedAtMs = atMs;
    push(turnId, {
      kind: "turn_started",
      ...ids,
      turn_index: turnIndex,
      started_at_ms: startedAtMs,
    });
    push(turnId, {
      kind: "user_message",
      ...ids,
      message_id: `user-${turnIndex}`,
      text: words(60, turnIndex),
      attachments: [],
      context_json: null,
    });
    for (let call = 0; call < size.toolCallsPerTurn; call += 1) {
      const callId = `call-${turnIndex}-${call}`;
      push(turnId, {
        kind: "tool_call_started",
        ...ids,
        call_id: callId,
        title: `Run ${words(6, call)}`,
        tool_kind: "execute",
        raw_input: { command: words(30, call), description: words(5, call) },
        parent_call_id: null,
      });
      push(turnId, {
        kind: "tool_call_finished",
        ...ids,
        call_id: callId,
        status: "completed",
        output: words(500, call),
        raw_output: null,
      });
      if (call % 3 === 2) {
        push(turnId, {
          kind: "message_completed",
          ...ids,
          message_id: `assistant-${turnIndex}-${call}`,
          content_index: 0,
          text: markdown(turnIndex * 31 + call),
        });
      }
    }
    push(turnId, {
      kind: "message_completed",
      ...ids,
      message_id: `final-${turnIndex}`,
      content_index: 0,
      text: `${markdown(turnIndex)}${isLast ? `\n${LATEST_MESSAGE_MARKER}` : ""}`,
    });
    if (!isLast) {
      push(turnId, {
        kind: "turn_completed",
        ...ids,
        stop_reason: "end_turn",
        finished_at_ms: atMs,
      });
    }
    turns.push({
      id: turnId,
      threadId,
      turnIndex,
      status: isLast ? "running" : "completed",
      headSha: null,
      preTurnCommitSha: null,
      preTurnIndexSha: null,
      preTurnRef: null,
      postTurnCommitSha: null,
      postTurnRef: null,
      inputTokens: 1_000,
      outputTokens: 500,
      contextUsedTokens: 20_000,
      contextWindowTokens: 200_000,
      costUsd: null,
      startedAtMs,
      finishedAtMs: isLast ? null : atMs,
      checkpointStatus: null,
      checkpointWarning: null,
      checkpointFiles: [],
    });
  }
  return {
    thread: { ...makeThread(0, size), id: threadId, lastSeq: seq },
    turns,
    events,
    inFlight: { messages: [], pendingApprovals: [] },
    lastReplayedSeq: seq,
    historyStartTurnIndex: null,
  } satisfies ThreadSubscribeResult;
}

/** Splits a long assistant reply into the small pieces an agent streams. */
export function makeReplyChunks(count: number) {
  const reply = Array.from({ length: 40 }, (_, index) => markdown(index + 500)).join("\n");
  const chunkLength = Math.ceil(reply.length / count);
  return Array.from({ length: count }, (_, index) =>
    reply.slice(index * chunkLength, (index + 1) * chunkLength),
  );
}
