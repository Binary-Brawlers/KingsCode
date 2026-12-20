import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import { deriveThreadKingsBotState } from "./threadPet.logic";

function derive(items: object[], status = "running", nowMs = 1000) {
  const projection = {
    runs: [
      { id: "run", status, activeAttemptId: "attempt", completedAt: DateTime.makeUnsafe(1000) },
    ],
    providerTurns: [
      { id: "provider", runAttemptId: "attempt", tokenUsage: { usedTokens: 20, maxTokens: 80 } },
    ],
    runtimeRequests: [{ id: "req", status: "pending" }],
    turnItems: items.map((item) => ({ id: "item", runId: "run", status: "running", ...item })),
  } as unknown as ThreadStructure;
  return deriveThreadKingsBotState({ shell: null, projection, nowMs, streamLength: 42 });
}

it("prioritizes pending approval and ignores resolved requests and old work", () => {
  const approval = { type: "approval_request", requestId: "req", prompt: "Run tests?" };
  expect(derive([{ type: "command_execution" }, approval])).toMatchObject({
    status: "Approval needed",
    mood: "needs-you",
    detail: "Run tests?",
    event: {
      cueId: "run:approval:item",
      gesture: "PermissionCheck",
      expression: "ShieldAsk",
      activity: "Listening",
    },
  });
  expect(
    derive([
      { ...approval, requestId: "closed" },
      { type: "command_execution", runId: "old" },
      { type: "file_change", providerTurnId: "old" },
    ]).status,
  ).toBe("Working…");
});

it.each(["user_input_request", "secret_request", "link_request", "feedback_request"])(
  "waits for %s",
  (type) => {
    expect(
      derive([
        {
          type,
          requestId: "req",
          secretStatus: "pending",
          linkStatus: "pending",
          feedbackStatus: "pending",
        },
      ]),
    ).toMatchObject({
      status: "Waiting for your input",
      event: { expression: "Patient", cueId: "run:input:item" },
    });
  },
);

it.each([
  [
    { type: "command_execution", input: "pnpm test" },
    "Running command",
    "TerminalPrompt",
    "ToolCallDispatch",
    "pnpm test",
  ],
  [
    { type: "file_change", fileName: "main.ts" },
    "Editing files",
    "CodeEyes",
    "DiffReview",
    "main.ts",
  ],
  [
    { type: "file_search", pattern: "*.ts" },
    "Searching files",
    "SignalSearch",
    "TelescopeSearch",
    "*.ts",
  ],
  [
    { type: "web_search", patterns: ["docs"] },
    "Searching the web",
    "SignalSearch",
    "TelescopeSearch",
    "docs",
  ],
  [
    { type: "dynamic_tool", toolName: "fetch" },
    "Using fetch",
    "Determined",
    "ToolCallDispatch",
    null,
  ],
  [
    { type: "subagent", progress: "Checking" },
    "Coordinating subagent",
    "RadarPulse",
    "SubagentHandoff",
    "Checking",
  ],
  [{ type: "compaction" }, "Compacting context…", "MemoryGauge", "ContextCompact", null],
  [{ type: "error", retry: { attempt: 2 } }, "Retrying…", "Concerned", "RetryBackoff", null],
  [{ type: "proposed_plan", streaming: true }, "Drafting plan…", "IdeaBulb", null, null],
  [{ type: "reasoning", streaming: true }, "Thinking…", "IdeaBulb", "TaskAck", null],
] as const)("maps %o", (item, status, expression, gesture, detail) => {
  expect(derive([item])).toMatchObject({
    status,
    detail,
    event: { expression, gesture, contextUsage: 0.25 },
  });
});

it("keeps stream cues stable", () => {
  expect(derive([{ type: "assistant_message", streaming: true }])).toMatchObject({
    status: "Writing reply…",
    event: {
      activity: "Speaking",
      expression: "TokenStream",
      messageId: "item",
      streamLength: 42,
      gesture: null,
      cueId: "run:item",
    },
  });
});

it.each(["completed", "cancelled", "interrupted", "rolled_back"])("settles %s once", (status) => {
  expect(derive([], status, 5999)).toMatchObject({
    status: status === "completed" ? "Done" : "Stopped",
    settleAtMs: 6000,
    event: { gesture: status === "completed" ? "Celebrate" : "CancelSettle" },
  });
  expect(derive([], status, 6000)).toMatchObject({
    status: "Ready",
    mood: "idle",
    event: { gesture: null, expression: "Auto" },
  });
});

it("reports the last failure", () => {
  expect(
    derive([{ type: "error", failure: { message: "Failed to build" } }], "failed"),
  ).toMatchObject({
    status: "Run failed",
    detail: "Failed to build",
    event: { gesture: "SelfCorrect" },
  });
});

it("uses the quiet shell before detail arrives", () => {
  const fallback = (fields: object) =>
    deriveThreadKingsBotState({
      shell: { runtime: null, ...fields } as EnvironmentThreadShell,
      projection: null,
      nowMs: 1000,
    });
  expect(fallback({ hasPendingApprovals: true }).status).toBe("Approval needed");
  expect(fallback({ hasPendingUserInput: true }).status).toBe("Waiting for your input");
  expect(fallback({ runtime: { status: "queued", activeRunId: "next" } }).event?.cueId).toBe(
    "next:ack",
  );
  expect(fallback({ pendingBackgroundTasks: [{}] }).status).toBe("Background task running");
  expect(fallback({ runtime: { status: "failed", lastError: "Offline" } }).detail).toBe("Offline");
});

it("retains context usage after a completed turn clears activeAttemptId", () => {
  const projection = {
    runs: [
      {
        id: "run",
        status: "completed",
        activeAttemptId: null,
        completedAt: DateTime.makeUnsafe(1000),
      },
    ],
    providerTurns: [
      { id: "older", runAttemptId: "a1", tokenUsage: { usedTokens: 10, maxTokens: 100 } },
      { id: "latest", runAttemptId: "a2", tokenUsage: { usedTokens: 50, maxTokens: 100 } },
    ],
    runtimeRequests: [],
    turnItems: [],
  } as unknown as ThreadStructure;
  expect(
    deriveThreadKingsBotState({ shell: null, projection, nowMs: 10_000 }),
  ).toMatchObject({
    status: "Ready",
    mood: "idle",
    event: { contextUsage: 0.5 },
  });
});
