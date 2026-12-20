import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type { BotMood } from "./botAvatar.logic";
import type { KingsBotEvent } from "./kingsBotEvents";

interface ThreadPetState {
  mood: BotMood;
  status: string;
  detail: string | null;
  event: KingsBotEvent | undefined;
  settleAtMs?: number;
}

// The entity store folds the wire shell's run and request fields into summaries.
type Shell = EnvironmentThreadShell | OrchestrationV2ThreadShell;

export function deriveThreadKingsBotState({
  shell,
  projection,
  streamLength,
  nowMs,
}: {
  shell: Shell | null;
  projection: ThreadStructure | null;
  streamLength?: number;
  nowMs: number;
}): ThreadPetState {
  const entity = shell && "runtime" in shell ? shell : null;
  const wire = shell && "pendingRuntimeRequest" in shell ? shell : null;
  const activeId = entity?.runtime?.activeRunId ?? wire?.activeRunId;
  const turn = activeId
    ? projection?.runs.find((run) => run.id === activeId)
    : projection?.runs.at(-1);
  const runId = turn?.id ?? activeId ?? entity?.latestRun?.runId ?? shell?.id ?? "thread";
  const status =
    turn?.status ?? entity?.runtime?.status ?? entity?.latestRun?.status ?? wire?.status;
  const provider = turn?.activeAttemptId
    ? projection?.providerTurns.findLast((p) => p.runAttemptId === turn.activeAttemptId)
    : undefined;
  const usage =
    provider?.tokenUsage ??
    projection?.providerTurns.findLast((p) => p.tokenUsage?.maxTokens)?.tokenUsage;
  const contextUsage = usage?.maxTokens
    ? Math.max(0, Math.min(1, usage.usedTokens / usage.maxTokens))
    : 0;

  function phase(
    mood: BotMood,
    status: string,
    activity: string,
    expression: string,
    gesture: string | null,
    cue: string,
    detail?: string | null,
  ): ThreadPetState {
    const line = detail?.trim().replace(/\s+/g, " ");
    return {
      mood,
      status,
      detail: line ? (line.length > 100 ? line.slice(0, 99) + "…" : line) : null,
      event: { activity, expression, gesture, cueId: runId + ":" + cue, contextUsage },
    };
  }
  if (shell?.deletedAt) return phase("idle", "Thread deleted", "Idle", "Auto", null, "deleted");
  const items =
    projection?.turnItems.filter(
      (item) =>
        item.runId === runId &&
        (!provider || !item.providerTurnId || item.providerTurnId === provider.id) &&
        (item.status === "pending" || item.status === "running" || item.status === "waiting"),
    ) ?? [];
  const pending = (id: string) =>
    projection?.runtimeRequests.some((r) => r.id === id && r.status === "pending");
  const approval = items.find((i) => i.type === "approval_request" && pending(i.requestId));
  const request = wire?.pendingRuntimeRequest;
  if (
    approval?.type === "approval_request" ||
    (request && !["user_input", "auth_refresh", "dynamic_tool_call"].includes(request.kind)) ||
    entity?.hasPendingApprovals
  ) {
    return phase(
      "needs-you",
      "Approval needed",
      "Listening",
      "ShieldAsk",
      "PermissionCheck",
      "approval:" + (approval?.id ?? request?.id ?? "pending"),
      approval?.type === "approval_request"
        ? approval.prompt || approval.appName || approval.reason
        : null,
    );
  }
  const input = items.find(
    (i) =>
      (i.type === "user_input_request" && pending(i.requestId)) ||
      (i.type === "secret_request" && i.secretStatus === "pending") ||
      (i.type === "link_request" && i.linkStatus === "pending") ||
      (i.type === "feedback_request" && i.feedbackStatus === "pending"),
  );
  if (input || request || entity?.hasPendingUserInput)
    return phase(
      "needs-you",
      "Waiting for your input",
      "Listening",
      "Patient",
      "PermissionCheck",
      "input:" + (input?.id ?? request?.id ?? "pending"),
      input && "reason" in input ? input.reason : null,
    );

  if (
    status === "preparing" ||
    status === "queued" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting"
  ) {
    const retry = items.find((i) => i.type === "error" && i.retry);
    if (retry?.type === "error")
      return phase(
        "working",
        "Retrying…",
        "Thinking",
        "Concerned",
        "RetryBackoff",
        retry.id + ":" + retry.retry?.attempt,
      );
    const compact = items.find((i) => i.type === "compaction");
    if (compact)
      return phase(
        "working",
        "Compacting context…",
        "Thinking",
        "MemoryGauge",
        "ContextCompact",
        compact.id,
      );
    for (const item of items) {
      switch (item.type) {
        case "command_execution":
          return phase(
            "working",
            "Running command",
            "Coding",
            "TerminalPrompt",
            "ToolCallDispatch",
            item.id,
            item.input,
          );
        case "file_change":
          return phase(
            "working",
            "Editing files",
            "Coding",
            "CodeEyes",
            "DiffReview",
            item.id,
            item.fileName,
          );
        case "file_search":
          return phase(
            "working",
            "Searching files",
            "Thinking",
            "SignalSearch",
            "TelescopeSearch",
            item.id,
            item.pattern,
          );
        case "web_search":
          return phase(
            "working",
            "Searching the web",
            "Thinking",
            "SignalSearch",
            "TelescopeSearch",
            item.id,
            item.patterns?.[0],
          );
        case "dynamic_tool":
          return phase(
            "working",
            item.toolName ? "Using " + item.toolName : "Using tool",
            "Coding",
            "Determined",
            "ToolCallDispatch",
            item.id,
          );
        case "subagent":
          return phase(
            "working",
            "Coordinating subagent",
            "Listening",
            "RadarPulse",
            "SubagentHandoff",
            item.id,
            item.progress,
          );
      }
    }
    const reply = items.findLast((i) => i.type === "assistant_message" && i.streaming);
    if (reply)
      return {
        mood: "working",
        status: "Writing reply…",
        detail: null,
        event: {
          activity: "Speaking",
          expression: "TokenStream",
          gesture: null,
          cueId: runId + ":" + reply.id,
          messageId: reply.id,
          streamLength,
          contextUsage,
        },
      };
    const plan = items.find((i) => i.type === "proposed_plan" && i.streaming);
    if (plan) return phase("working", "Drafting plan…", "Thinking", "IdeaBulb", null, plan.id);
    const reasoning = items.find((i) => i.type === "reasoning" && i.streaming);
    if (reasoning)
      return phase("working", "Thinking…", "Thinking", "IdeaBulb", "TaskAck", reasoning.id);
    return phase(
      "working",
      status === "queued" ? "Queued…" : "Working…",
      "Thinking",
      status === "queued" ? "Auto" : "IdeaBulb",
      "TaskAck",
      "ack",
    );
  }
  if (status === "failed") {
    const error = projection?.turnItems.findLast(
      (item) => item.runId === runId && item.type === "error",
    );
    return phase(
      "failing",
      "Run failed",
      "Error",
      "Concerned",
      "SelfCorrect",
      "failed",
      (error?.type === "error" && error.failure.message) ||
        entity?.runtime?.lastError ||
        wire?.lastError,
    );
  }
  if (shell?.pendingBackgroundTasks?.length)
    return phase("working", "Background task running", "Thinking", "Auto", null, "background");
  const end = turn?.completedAt ?? wire?.latestRunCompletedAt;
  const settleAtMs =
    (end ? DateTime.toEpochMillis(end) : Date.parse(entity?.latestRun?.completedAt ?? "")) + 5000;
  if (nowMs < settleAtMs) {
    if (status === "completed")
      return {
        ...phase("celebrating", "Done", "Success", "Delighted", "Celebrate", "done"),
        settleAtMs,
      };
    if (status === "interrupted" || status === "cancelled" || status === "rolled_back")
      return { ...phase("idle", "Stopped", "Idle", "Auto", "CancelSettle", "stopped"), settleAtMs };
  }
  return phase("idle", "Ready", "Idle", "Auto", null, "ready");
}
