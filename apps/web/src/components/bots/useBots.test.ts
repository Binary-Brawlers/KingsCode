import { beforeEach, expect, it, vi } from "vite-plus/test";

const request = vi.hoisted(() => vi.fn());
vi.mock("../../client/webDaemonClient", () => ({ getKingsCodeDaemonClient: () => ({ request }) }));

import { runBotNow } from "./useBots";

beforeEach(() => {
  request.mockReset();
  request.mockResolvedValue({});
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
