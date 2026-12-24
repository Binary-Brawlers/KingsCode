import type { EnvironmentThreadShell, ThreadStructure } from "@kingscode/client-runtime/state/shell";
import type { OrchestrationV2ThreadShell } from "@kingscode/contracts";
import { resolveKingsCodeMcpToolId } from "@kingscode/shared/kingsCodeMcpToolPresentation";
import { SEND_TO_USER_TOOL_NAME, sentMessageFromToolItem } from "@kingscode/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import type { BotMood } from "./botAvatar.logic";
import type { KingsBotEvent } from "./kingsBotEvents";

export interface ThreadPetState {
  mood: BotMood;
  status: string;
  detail: string | null;
  event: KingsBotEvent | undefined;
  settleAtMs?: number;
  /** The run's streaming or latest reply. Callers read its live text with useAssistantMessageText. */
  textItemId: string | null;
}

// The entity store folds the wire shell's run and request fields into summaries.
type Shell = EnvironmentThreadShell | OrchestrationV2ThreadShell;
type Run = ThreadStructure["runs"][number];
type Item = ThreadStructure["turnItems"][number];
type Reply = Extract<Item, { type: "assistant_message" }>;

interface ThreadPetInput {
  shell: Shell | null;
  projection: ThreadStructure | null;
}

/** About three lines of the pet's card. */
const SNIPPET_LENGTH = 140;

/**
 * One readable line of markdown. Streaming text keeps its newest end (`tail`), so words the
 * agent is writing right now stay in view instead of the reply's frozen opening.
 */
export function formatThreadPetSnippet(
  raw: string | null | undefined,
  { tail = false, maxLength = SNIPPET_LENGTH }: { tail?: boolean; maxLength?: number } = {},
): string | null {
  if (!raw) return null;
  const text = raw
    .replace(/```[^\n]*/g, " ")
    .replace(/\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+)/gm, "")
    .replace(/\*\*|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  if (text.length <= maxLength) return text;
  if (!tail) return text.slice(0, maxLength - 1).trimEnd() + "…";
  let end = text.slice(text.length - (maxLength - 1));
  // Start on a whole word when one begins close by.
  const space = end.indexOf(" ");
  if (space > 0 && space < 24) end = end.slice(space + 1);
  return "…" + end;
}

function isExecuting(status: Run["status"]): boolean {
  return (
    status === "preparing" || status === "starting" || status === "running" || status === "waiting"
  );
}

function isActiveStatus(status: string | null | undefined): boolean {
  return (
    status === "preparing" ||
    status === "queued" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting"
  );
}

function isActiveItem(item: Item): boolean {
  return (
    item.status === "pending" ||
    item.status === "running" ||
    item.status === "waiting" ||
    ("streaming" in item && item.streaming === true)
  );
}

function isReply(item: Item): item is Reply {
  return item.type === "assistant_message";
}

/**
 * The run the pet follows: the one executing now, else the next queued one. A shell's
 * `activeRunId` can lag behind the projection, so it only wins while its run still executes.
 * A queued follow-up never hides the live run in front of it.
 */
function selectRun(projection: ThreadStructure | null, activeId: string | null | undefined) {
  const runs = projection?.runs;
  if (!runs?.length) return undefined;
  const claimed = activeId ? runs.find((run) => run.id === activeId) : undefined;
  if (claimed && isExecuting(claimed.status)) return claimed;
  const live =
    runs.findLast((run) => isExecuting(run.status)) ??
    runs.findLast((run) => run.status === "queued");
  if (live) return live;
  // The shell already knows a run the projection has not caught up with.
  if (activeId && !claimed) return undefined;
  return claimed ?? runs.at(-1);
}

function scopeRun({ shell, projection }: ThreadPetInput) {
  const entity = shell && "runtime" in shell ? shell : null;
  const wire = shell && "pendingRuntimeRequest" in shell ? shell : null;
  const activeId = entity?.runtime?.activeRunId ?? wire?.activeRunId;
  const turn = selectRun(projection, activeId);
  const runId = turn?.id ?? activeId ?? entity?.latestRun?.runId ?? shell?.id ?? "thread";
  const status =
    turn?.status ?? entity?.runtime?.status ?? entity?.latestRun?.status ?? wire?.status;
  // Every provider turn of the live attempt: a tool loop spans several, and a superseded
  // attempt's leftovers stay out.
  const attemptProviderIds = new Set<string>();
  let attemptUsage: ThreadStructure["providerTurns"][number]["tokenUsage"] | undefined;
  if (turn?.activeAttemptId) {
    for (const provider of projection?.providerTurns ?? []) {
      if (provider.runAttemptId !== turn.activeAttemptId) continue;
      attemptProviderIds.add(provider.id);
      if (provider.tokenUsage) attemptUsage = provider.tokenUsage;
    }
  }
  const runItems =
    projection?.turnItems.filter(
      (item) =>
        item.runId === runId &&
        (attemptProviderIds.size === 0 ||
          !item.providerTurnId ||
          attemptProviderIds.has(item.providerTurnId)),
    ) ?? [];
  const textItem =
    runItems.findLast((item): item is Reply => isReply(item) && item.streaming) ??
    runItems.findLast(isReply);
  return { entity, wire, turn, runId, status, attemptUsage, runItems, textItem };
}

/** The reply whose live text the pet shows, read with useAssistantMessageText. */
export function threadPetTextItemId(input: ThreadPetInput): string | null {
  return scopeRun(input).textItem?.id ?? null;
}

/** A short line for what a tool was asked to do. */
function summarizeToolInput(input: unknown): string | null {
  if (typeof input === "string") return input;
  if (typeof input !== "object" || input === null) return null;
  const fields = input as Readonly<Record<string, unknown>>;
  for (const key of [
    "command",
    "query",
    "url",
    "path",
    "file",
    "pattern",
    "prompt",
    "description",
    "text",
    "name",
    "action",
  ]) {
    const value = fields[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

interface Step {
  status: string;
  activity: string;
  expression: string;
  gesture: string | null;
  detail?: string | null | undefined;
  tail?: boolean;
  stream?: boolean;
}

export function deriveThreadKingsBotState({
  shell,
  projection,
  assistantText,
  streamLength,
  nowMs,
}: ThreadPetInput & {
  /** The live text of `textItemId`. */
  assistantText?: string | null;
  streamLength?: number;
  nowMs: number;
}): ThreadPetState {
  const { entity, wire, turn, runId, status, attemptUsage, runItems, textItem } = scopeRun({
    shell,
    projection,
  });
  const textItemId = textItem?.id ?? null;
  const usage =
    attemptUsage ?? projection?.providerTurns.findLast((p) => p.tokenUsage?.maxTokens)?.tokenUsage;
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
    tail = false,
  ): ThreadPetState {
    return {
      mood,
      status,
      detail: formatThreadPetSnippet(detail, { tail }),
      event: { activity, expression, gesture, cueId: runId + ":" + cue, contextUsage },
      textItemId,
    };
  }
  function textOf(reply: Reply): string | null {
    const live = reply.id === textItemId ? assistantText : null;
    return live || projection?.messages.find((m) => m.id === reply.messageId)?.text || null;
  }
  // A send_to_user call carries its message in the output, or in the input while it runs.
  function sentText(item: Item): string | undefined {
    if (item.type !== "dynamic_tool") return undefined;
    const sent = sentMessageFromToolItem(item);
    if (sent !== undefined || !isActiveItem(item)) return sent;
    if (resolveKingsCodeMcpToolId(item.toolName) !== SEND_TO_USER_TOOL_NAME) return undefined;
    const input = item.input;
    return typeof input === "object" &&
      input !== null &&
      "message" in input &&
      typeof input.message === "string"
      ? input.message
      : undefined;
  }
  function describe(item: Item): Step | null {
    switch (item.type) {
      case "assistant_message":
        return {
          status: "Writing reply…",
          activity: "Speaking",
          expression: "TokenStream",
          gesture: null,
          detail: textOf(item),
          tail: true,
          stream: true,
        };
      case "dynamic_tool": {
        const sent = sentText(item);
        if (sent !== undefined)
          return {
            status: "Message from KingsCode",
            activity: "Speaking",
            expression: "WaveformEyes",
            gesture: "PaperPlaneSend",
            detail: sent,
          };
        return {
          status: item.toolName ? "Using " + item.toolName : "Using tool",
          activity: "Coding",
          expression: "Determined",
          gesture: "ToolCallDispatch",
          detail: summarizeToolInput(item.input),
        };
      }
      case "command_execution":
        return {
          status: "Running command",
          activity: "Coding",
          expression: "TerminalPrompt",
          gesture: "ToolCallDispatch",
          detail: item.input,
        };
      case "file_change":
        return {
          status: "Editing files",
          activity: "Coding",
          expression: "CodeEyes",
          gesture: "DiffReview",
          detail: item.fileName,
        };
      case "file_search":
        return {
          status: "Searching files",
          activity: "Thinking",
          expression: "SignalSearch",
          gesture: "TelescopeSearch",
          detail: item.pattern,
        };
      case "web_search":
        return {
          status: "Searching the web",
          activity: "Thinking",
          expression: "SignalSearch",
          gesture: "TelescopeSearch",
          detail: item.patterns?.[0],
        };
      case "subagent":
        return {
          status: "Coordinating subagent",
          activity: "Listening",
          expression: "RadarPulse",
          gesture: "SubagentHandoff",
          detail: item.progress || item.prompt,
        };
      case "proposed_plan":
        return {
          status: "Drafting plan…",
          activity: "Thinking",
          expression: "IdeaBulb",
          gesture: null,
          detail: item.markdown,
          tail: true,
        };
      case "reasoning":
        return {
          status: "Thinking…",
          activity: "Thinking",
          expression: "IdeaBulb",
          gesture: "TaskAck",
        };
      default:
        return null;
    }
  }
  function live(item: Item, step: Step): ThreadPetState {
    const state = phase(
      "working",
      step.status,
      step.activity,
      step.expression,
      step.gesture,
      item.id,
      step.detail,
      step.tail,
    );
    if (!step.stream || !state.event) return state;
    const text = item.id === textItemId ? assistantText : null;
    return {
      ...state,
      event: { ...state.event, messageId: item.id, streamLength: text?.length ?? streamLength },
    };
  }
  function latestReplyText(): string | null {
    const reply = textItem ? textOf(textItem) : null;
    if (reply) return reply;
    for (let index = runItems.length - 1; index >= 0; index--) {
      const sent = sentText(runItems[index]!);
      if (sent) return sent;
    }
    const visible = wire?.latestVisibleMessage ?? entity?.source?.latestVisibleMessage;
    if (visible?.role === "assistant" && visible.text) return visible.text;
    return projection?.messages.findLast((m) => m.role === "assistant")?.text ?? null;
  }

  if (shell?.deletedAt) return phase("idle", "Thread deleted", "Idle", "Auto", null, "deleted");
  const items = runItems.filter(isActiveItem);
  const pending = (id: string) =>
    projection?.runtimeRequests.some((r) => r.id === id && r.status === "pending");
  const approval = items.findLast((i) => i.type === "approval_request" && pending(i.requestId));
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
  const input = items.findLast(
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

  if (isActiveStatus(status)) {
    const retry = items.findLast((i) => i.type === "error" && i.retry);
    if (retry?.type === "error")
      return phase(
        "working",
        "Retrying…",
        "Thinking",
        "Concerned",
        "RetryBackoff",
        retry.id + ":" + retry.retry?.attempt,
      );
    const compact = items.findLast((i) => i.type === "compaction");
    if (compact)
      return phase(
        "working",
        "Compacting context…",
        "Thinking",
        "MemoryGauge",
        "ContextCompact",
        compact.id,
      );
    // Newest first: a long-running monitor or subagent must not hide the work after it.
    let monitor: Item | undefined;
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index]!;
      if (item.type === "command_execution" && item.monitor === true) {
        monitor ??= item;
        continue;
      }
      const step = describe(item);
      if (step) return live(item, step);
    }
    const monitorStep = monitor && describe(monitor);
    if (monitor && monitorStep) return live(monitor, monitorStep);
    // Between steps, keep the latest action or words in view rather than going blank.
    let recent: Step | null = null;
    for (let index = runItems.length - 1; index >= 0 && !recent; index--) {
      const item = runItems[index]!;
      if (item.type !== "user_message") recent = describe(item);
    }
    const queued = status === "queued";
    return phase(
      "working",
      queued ? "Queued…" : "Working…",
      "Thinking",
      queued ? "Auto" : "IdeaBulb",
      "TaskAck",
      "ack",
      recent?.detail,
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
        ...phase(
          "celebrating",
          "Done",
          "Success",
          "Delighted",
          "Celebrate",
          "done",
          latestReplyText(),
        ),
        settleAtMs,
      };
    if (status === "interrupted" || status === "cancelled" || status === "rolled_back")
      return { ...phase("idle", "Stopped", "Idle", "Auto", "CancelSettle", "stopped"), settleAtMs };
  }
  return phase("idle", "Ready", "Idle", "Auto", null, "ready", latestReplyText());
}
