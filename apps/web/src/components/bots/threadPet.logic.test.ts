import type { EnvironmentThreadShell, ThreadStructure } from "@kingscode/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  deriveThreadKingsBotState,
  formatThreadPetSnippet,
  threadPetTextItemId,
} from "./threadPet.logic";

function structure(items: object[], status = "running", extra: object = {}) {
  return {
    runs: [
      { id: "run", status, activeAttemptId: "attempt", completedAt: DateTime.makeUnsafe(1000) },
    ],
    providerTurns: [
      { id: "provider", runAttemptId: "attempt", tokenUsage: { usedTokens: 20, maxTokens: 80 } },
    ],
    runtimeRequests: [{ id: "req", status: "pending" }],
    messages: [],
    turnItems: items.map((item) => ({ id: "item", runId: "run", status: "running", ...item })),
    ...extra,
  } as unknown as ThreadStructure;
}

function derive(items: object[], status = "running", nowMs = 1000) {
  const projection = structure(items, status);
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
    { type: "dynamic_tool", toolName: "fetch", input: { url: "https://example.com" } },
    "Using fetch",
    "Determined",
    "ToolCallDispatch",
    "https://example.com",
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
    textItemId: "item",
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

describe("live reply text", () => {
  const streaming = { id: "reply", type: "assistant_message", streaming: true, messageId: "m1" };

  it("shows the words KingsCode is streaming and their length", () => {
    const projection = structure([streaming]);
    expect(threadPetTextItemId({ shell: null, projection })).toBe("reply");
    expect(
      deriveThreadKingsBotState({
        shell: null,
        projection,
        assistantText: "Looking at **the** `build` now",
        nowMs: 1000,
      }),
    ).toMatchObject({
      status: "Writing reply…",
      detail: "Looking at the build now",
      textItemId: "reply",
      event: {
        activity: "Speaking",
        expression: "TokenStream",
        gesture: null,
        cueId: "run:reply",
        messageId: "reply",
        streamLength: 30,
      },
    });
  });

  it("follows the newest end of a long, growing reply", () => {
    const projection = structure([streaming]);
    const opening = "First I checked the configuration files. ".repeat(4);
    const first = deriveThreadKingsBotState({
      shell: null,
      projection,
      assistantText: opening + "Now the tests pass",
      nowMs: 1000,
    });
    const next = deriveThreadKingsBotState({
      shell: null,
      projection,
      assistantText: opening + "Now the tests pass and the build is green",
      nowMs: 1000,
    });
    expect(first.detail?.startsWith("…")).toBe(true);
    expect(first.detail?.endsWith("Now the tests pass")).toBe(true);
    expect(next.detail?.endsWith("and the build is green")).toBe(true);
    expect(next.detail!.length).toBeLessThanOrEqual(140);
  });

  it("shows a streaming plan's newest lines", () => {
    expect(
      derive([{ type: "proposed_plan", streaming: true, markdown: "# Plan\n- Fix the pet" }]),
    ).toMatchObject({ status: "Drafting plan…", detail: "Plan Fix the pet" });
  });
});

describe("formatThreadPetSnippet", () => {
  it("drops markdown and code fences into one line", () => {
    expect(
      formatThreadPetSnippet("## Done\n```ts\nconst a = 1;\n```\n> see [docs](http://x)"),
    ).toBe("Done const a = 1; see docs");
    expect(formatThreadPetSnippet("   \n ")).toBeNull();
    expect(formatThreadPetSnippet(null)).toBeNull();
  });

  it("keeps the opening of finished text and the end of streaming text", () => {
    const text = Array.from({ length: 40 }, (_, i) => "word" + i).join(" ");
    const head = formatThreadPetSnippet(text, { maxLength: 30 })!;
    const tail = formatThreadPetSnippet(text, { maxLength: 30, tail: true })!;
    expect(head.startsWith("word0 word1")).toBe(true);
    expect(head.endsWith("…")).toBe(true);
    expect(tail.startsWith("…")).toBe(true);
    expect(tail.endsWith("word39")).toBe(true);
    expect(tail.length).toBeLessThanOrEqual(30);
  });
});

it("lets the newest active item win over older running work", () => {
  expect(
    derive([
      { id: "monitor", type: "command_execution", input: "watch logs", monitor: true },
      { id: "sub", type: "subagent", progress: "Reviewing" },
      { id: "cmd", type: "command_execution", input: "pnpm lint" },
      { id: "edit", type: "file_change", fileName: "app.ts" },
    ]),
  ).toMatchObject({ status: "Editing files", detail: "app.ts", event: { cueId: "run:edit" } });
  // A monitor started after other work still yields to it.
  expect(
    derive([
      { id: "search", type: "web_search", patterns: ["tauri"] },
      { id: "monitor", type: "command_execution", input: "watch logs", monitor: true },
    ]),
  ).toMatchObject({ status: "Searching the web", detail: "tauri" });
  // Alone, the monitor still shows.
  expect(
    derive([{ id: "monitor", type: "command_execution", input: "watch logs", monitor: true }]),
  ).toMatchObject({ status: "Running command", detail: "watch logs" });
  // Streaming words after a running command take over.
  expect(
    derive([
      { id: "cmd", type: "command_execution", input: "pnpm test" },
      { id: "reply", type: "assistant_message", streaming: true, status: "completed" },
    ]),
  ).toMatchObject({ status: "Writing reply…", event: { cueId: "run:reply" } });
});

it("keeps every provider turn of the live attempt and drops failed attempts", () => {
  const projection = structure(
    [
      { id: "old", type: "command_execution", input: "old attempt", providerTurnId: "p0" },
      { id: "first", type: "command_execution", input: "step one", providerTurnId: "p1" },
      { id: "second", type: "file_change", fileName: "b.ts", providerTurnId: "p2" },
    ],
    "running",
    {
      providerTurns: [
        { id: "p0", runAttemptId: "failed-attempt" },
        { id: "p1", runAttemptId: "attempt" },
        { id: "p2", runAttemptId: "attempt", tokenUsage: { usedTokens: 40, maxTokens: 80 } },
      ],
    },
  );
  expect(deriveThreadKingsBotState({ shell: null, projection, nowMs: 1000 })).toMatchObject({
    status: "Editing files",
    detail: "b.ts",
    event: { contextUsage: 0.5 },
  });
  const onlyOld = structure(
    [{ id: "old", type: "command_execution", input: "old attempt", providerTurnId: "p0" }],
    "running",
    {
      providerTurns: [
        { id: "p0", runAttemptId: "failed-attempt" },
        { id: "p1", runAttemptId: "attempt" },
      ],
    },
  );
  expect(
    deriveThreadKingsBotState({ shell: null, projection: onlyOld, nowMs: 1000 }),
  ).toMatchObject({ status: "Working…", detail: null });
});

it("shows what send_to_user sent", () => {
  const sending = {
    type: "dynamic_tool",
    toolName: "send_to_user",
    input: { message: "Tests are green" },
  };
  expect(derive([sending])).toMatchObject({
    status: "Message from KingsCode",
    detail: "Tests are green",
    event: {
      activity: "Speaking",
      expression: "WaveformEyes",
      gesture: "PaperPlaneSend",
      cueId: "run:item",
    },
  });
  expect(
    derive([
      { ...sending, status: "completed", input: {}, output: { sentMessage: "Shipped it" } },
      { id: "cmd", type: "command_execution", input: "git status", status: "completed" },
    ]),
  ).toMatchObject({ status: "Working…", detail: "git status" });
  expect(
    derive([{ ...sending, status: "completed", input: {}, output: { sentMessage: "Shipped it" } }]),
  ).toMatchObject({ status: "Working…", detail: "Shipped it", event: { activity: "Thinking" } });
});

it("keeps the latest action or words in view between steps", () => {
  expect(
    derive([{ id: "cmd", type: "command_execution", input: "pnpm build", status: "completed" }]),
  ).toMatchObject({
    status: "Working…",
    detail: "pnpm build",
    event: { activity: "Thinking", cueId: "run:ack" },
  });
  const projection = structure(
    [
      {
        id: "reply",
        type: "assistant_message",
        streaming: false,
        messageId: "m1",
        status: "completed",
      },
    ],
    "running",
    { messages: [{ id: "m1", role: "assistant", text: "Let me check the logs." }] },
  );
  expect(deriveThreadKingsBotState({ shell: null, projection, nowMs: 1000 })).toMatchObject({
    status: "Working…",
    detail: "Let me check the logs.",
    textItemId: "reply",
  });
});

it("keeps the final reply after the run completes and settles", () => {
  const reply = {
    id: "reply",
    type: "assistant_message",
    streaming: false,
    messageId: "m1",
    status: "completed",
  };
  const projection = structure([reply], "completed");
  const done = deriveThreadKingsBotState({
    shell: null,
    projection,
    assistantText: "All 12 tests pass.",
    nowMs: 2000,
  });
  expect(done).toMatchObject({
    status: "Done",
    detail: "All 12 tests pass.",
    textItemId: "reply",
    event: { gesture: "Celebrate" },
  });
  expect(
    deriveThreadKingsBotState({
      shell: null,
      projection,
      assistantText: "All 12 tests pass.",
      nowMs: 10_000,
    }),
  ).toMatchObject({ status: "Ready", detail: "All 12 tests pass." });
  // Without live text, fall back to the stored message, then to the latest visible one.
  const stored = structure([reply], "completed", {
    messages: [{ id: "m1", role: "assistant", text: "Stored reply" }],
  });
  expect(deriveThreadKingsBotState({ shell: null, projection: stored, nowMs: 10_000 }).detail).toBe(
    "Stored reply",
  );
  const wire = {
    id: "thread",
    pendingRuntimeRequest: null,
    latestVisibleMessage: { role: "assistant", text: "Visible reply" },
  } as unknown as EnvironmentThreadShell;
  expect(
    deriveThreadKingsBotState({
      shell: wire,
      projection: structure([], "completed"),
      nowMs: 10_000,
    }).detail,
  ).toBe("Visible reply");
});

it("follows a consecutive or queued send straight to the newest live run", () => {
  const runs = (first: string, second: string) =>
    structure(
      [
        { id: "a", runId: "run", type: "command_execution", input: "first task" },
        ...(second === "queued"
          ? []
          : [{ id: "b", runId: "next", type: "file_change", fileName: "second.ts" }]),
      ],
      "running",
      {
        runs: [
          { id: "run", status: first, activeAttemptId: "attempt", completedAt: null },
          { id: "next", status: second, activeAttemptId: "attempt2", completedAt: null },
        ],
        providerTurns: [],
      },
    );
  // The shell still names the finished run; the projection already runs the next one.
  const stale = { runtime: { activeRunId: "run", status: "completed" } } as EnvironmentThreadShell;
  expect(
    deriveThreadKingsBotState({ shell: stale, projection: runs("completed", "running"), nowMs: 0 }),
  ).toMatchObject({ status: "Editing files", detail: "second.ts", event: { cueId: "next:b" } });
  // A message queued behind a live run does not hide that run's work.
  expect(
    deriveThreadKingsBotState({ shell: null, projection: runs("running", "queued"), nowMs: 0 }),
  ).toMatchObject({ status: "Running command", event: { cueId: "run:a" } });
  expect(
    deriveThreadKingsBotState({ shell: null, projection: runs("completed", "queued"), nowMs: 0 }),
  ).toMatchObject({ status: "Queued…", event: { cueId: "next:ack" } });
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
    messages: [],
    turnItems: [],
  } as unknown as ThreadStructure;
  expect(deriveThreadKingsBotState({ shell: null, projection, nowMs: 10_000 })).toMatchObject({
    status: "Ready",
    mood: "idle",
    event: { contextUsage: 0.5 },
  });
});
