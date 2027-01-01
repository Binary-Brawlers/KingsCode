import type { BotSummarySnapshot } from "@kingscode/protocol";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const request = vi.hoisted(() => vi.fn());
vi.mock("../../client/webDaemonClient", () => ({ getKingsCodeDaemonClient: () => ({ request }) }));

import {
  runBotNow,
  createBotAssignment,
  steerBotAssignment,
  cancelBotAssignment,
  retryBotAssignmentStep,
  sameBotSummary,
  reconcileBotSummaries,
  readBotAssignmentArtifact,
  listBotSummaries,
} from "./useBots";

beforeEach(() => {
  request.mockReset();
  request.mockResolvedValue({});
});

it("creates, steers and cancels daemon assignments and unwraps each result", async () => {
  const assignment = { id: "a" };
  request.mockResolvedValue({ assignment });
  const input = {
    brief: "Review",
    mode: "ordered" as const,
    sourceScopeKey: "draft",
    leadBotId: "b",
    steps: [{ botId: "b", instructions: "Read" }],
  };
  expect(await createBotAssignment(input)).toBe(assignment);
  expect(request).toHaveBeenLastCalledWith("bots.assignments.create", input);
  const steer = { id: "a", botId: "b", message: "Check again" };
  expect(await steerBotAssignment(steer)).toBe(assignment);
  expect(request).toHaveBeenLastCalledWith("bots.assignments.steer", steer);
  const retry = { id: "a", stepId: "step" };
  expect(await retryBotAssignmentStep(retry)).toBe(assignment);
  expect(request).toHaveBeenLastCalledWith("bots.assignments.retryStep", retry);
  expect(await cancelBotAssignment({ id: "a" })).toBe(assignment);
  expect(request).toHaveBeenLastCalledWith("bots.assignments.cancel", { id: "a" });
});

it("requests an artifact within the assignment and preserves preview metadata", async () => {
  const result = { artifactId: "doc", textPreview: "report", truncated: true };
  request.mockResolvedValue(result);
  expect(await readBotAssignmentArtifact("a", "doc")).toBe(result);
  expect(request).toHaveBeenCalledWith("bots.assignments.readArtifact", {
    assignmentId: "a",
    artifactId: "doc",
  });
});

it("requests one summary batch with the default or chosen history limit", async () => {
  request.mockResolvedValue({ summaries: [] });
  expect(await listBotSummaries()).toEqual({ summaries: [] });
  expect(request).toHaveBeenLastCalledWith("bots.summaries.list", { runsLimit: 3 });
  await listBotSummaries(6);
  expect(request).toHaveBeenLastCalledWith("bots.summaries.list", { runsLimit: 6 });
});

it("runs a bot with nothing but its id", async () => {
  await runBotNow("bot-1");
  expect(request).toHaveBeenCalledWith("bots.runNow", { id: "bot-1" });
});

it("takes the prompt as a string", async () => {
  await runBotNow("bot-1", "Review it");
  expect(request).toHaveBeenCalledWith("bots.runNow", { id: "bot-1", prompt: "Review it" });
});

it("forwards every option it is given and leaves out the rest", async () => {
  const options = {
    prompt: "Review it",
    projectId: "project-1",
    sourceThreadId: "thread-1",
    subject: "Review",
    runsIn: "new_chat",
    modelOverride: { agentId: "codex", instanceId: "codex", model: "gpt-5", options: null },
  } as const;
  await runBotNow("bot-1", options);
  expect(request).toHaveBeenLastCalledWith("bots.runNow", { id: "bot-1", ...options });

  await runBotNow("bot-1", { prompt: "Review it", subject: undefined });
  const sent: unknown = request.mock.lastCall?.[1];
  expect(Object.keys(sent as object)).toEqual(["id", "prompt"]);
});

it("retains unchanged summaries and detects nested changes across a batch", () => {
  const a = {
    botId: "a",
    runs: [{ id: "r", status: "running", usedBackup: false, assignmentStepId: "s" }],
    items: [
      {
        id: "i",
        links: [{ type: "thread", threadId: "t" }],
        question: { ask: "Ready?", options: ["yes"] },
      },
    ],
    schedules: [{ task: { id: "task", title: "Daily", enabled: true } }],
    triggers: [{ automation: { id: "event", name: "Push", enabled: true } }],
  } as BotSummarySnapshot;
  const b = { botId: "b", runs: [], items: [], schedules: [], triggers: [] };
  const prev = reconcileBotSummaries(new Map(), [a, b]);
  expect(sameBotSummary(a, structuredClone(a))).toBe(true);
  expect(reconcileBotSummaries(prev, structuredClone([a, b]))).toBe(prev);
  for (const change of [
    { runs: [{ ...a.runs[0]!, assignmentStepId: "other" }] },
    { runs: [{ ...a.runs[0]!, usedBackup: true }] },
    { items: [{ ...a.items[0]!, links: [{ type: "thread" as const, threadId: "other" }] }] },
    { items: [{ ...a.items[0]!, question: { ...a.items[0]!.question!, options: ["no"] } }] },
    { schedules: [{ ...a.schedules[0]!, task: { ...a.schedules[0]!.task, title: "Weekly" } }] },
    {
      triggers: [
        { ...a.triggers[0]!, automation: { ...a.triggers[0]!.automation, enabled: false } },
      ],
    },
  ]) {
    const updated = { ...a, ...change };
    expect(sameBotSummary(a, updated)).toBe(false);
    const next = reconcileBotSummaries(prev, [updated, structuredClone(b)]);
    expect(next).not.toBe(prev);
    expect(next.get("a")).toBe(updated);
    expect(next.get("b")).toBe(b);
  }
  expect(reconcileBotSummaries(prev, [b]).has("a")).toBe(false);
  const empty = reconcileBotSummaries(prev, undefined);
  expect(empty.size).toBe(0);
  expect(reconcileBotSummaries(empty, [])).toBe(empty);
});
