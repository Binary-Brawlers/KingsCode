import { scopeThreadRef } from "@kingscode/client-runtime/environment";
import type { AtomCommandResult } from "@kingscode/client-runtime/state/runtime";
import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@kingscode/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { m } from "../../i18n/messages";
import { continueOnFallback } from "./UsageLimitFallbackDialog";

type Result = AtomCommandResult<unknown, unknown>;
type Step = "cancel" | "switch" | "settings" | "start" | "restore";

const runId = RunId.make("run-limited");
const threadId = ThreadId.make("thread-1");
const resetAt = "2026-10-20T17:30:00.000Z";
const selection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-6.1-sol",
  options: [{ id: "effort", value: "medium" }],
};
const succeeded: Result = AsyncResult.success(undefined);
const failed: Result = AsyncResult.failure(Cause.fail(new Error("Daemon said no.")));

/** Records every command in order; the named step fails. */
function setup(failingStep: Step | null = null) {
  const steps: Step[] = [];
  const settle = async (step: Step) => {
    steps.push(step);
    return step === failingStep ? failed : succeeded;
  };
  const updateThreadMetadata = vi.fn<
    Parameters<typeof continueOnFallback>[0]["updateThreadMetadata"]
  >(({ input }) =>
    settle(
      input.limitRecovery ? (input.limitRecovery.autoResume ? "restore" : "cancel") : "switch",
    ),
  );
  const setThreadError = vi.fn();
  const onContinued = vi.fn();
  const setPending = vi.fn();
  const input: Parameters<typeof continueOnFallback>[0] = {
    sendInFlight: { current: false },
    setPending,
    threadRef: scopeThreadRef(EnvironmentId.make("environment-1"), threadId),
    runId,
    scheduledResetAt: resetAt,
    selection,
    modelName: "Sol",
    runtimeMode: "full-access",
    checkoutBranch: null,
    messages: m,
    updateThreadMetadata,
    persistThreadSettingsForNextTurn: async () =>
      (await settle("settings")) as AtomCommandResult<void, unknown>,
    startThreadTurn: () => settle("start"),
    setThreadError,
    onContinued,
  };
  return { input, steps, updateThreadMetadata, setThreadError, onContinued, setPending };
}

describe("continueOnFallback", () => {
  it("cancels auto-resume, moves the thread with its queue, then only starts the continuation", async () => {
    const { input, steps, updateThreadMetadata, setThreadError, onContinued } = setup();
    await continueOnFallback(input);
    // Nothing after the start: starting the queue would interrupt the continuation.
    expect(steps).toEqual(["cancel", "switch", "settings", "start"]);
    expect(updateThreadMetadata).toHaveBeenLastCalledWith({
      environmentId: "environment-1",
      input: { threadId, modelSelection: selection, moveQueuedMessages: true },
    });
    expect(onContinued).toHaveBeenCalledOnce();
    expect(setThreadError.mock.calls).toEqual([[threadId, null]]);
    expect(input.sendInFlight.current).toBe(false);
  });

  it("leaves auto-resume alone when the thread is not set to resume", async () => {
    const { input, steps } = setup();
    await continueOnFallback({ ...input, scheduledResetAt: null });
    expect(steps).toEqual(["switch", "settings", "start"]);
  });

  it.each([
    [
      "cancel",
      ["cancel", "restore"],
      "Could not cancel auto-resume, so the model was not changed. Daemon said no.",
    ],
    ["switch", ["cancel", "switch", "restore"], "Could not switch to Sol. Daemon said no."],
    [
      "start",
      ["cancel", "switch", "settings", "start"],
      "Switched to Sol, but the chat could not continue. Send a message to try again. Daemon said no.",
    ],
  ] as const)("reports a failed %s and does not go on", async (step, expectedSteps, error) => {
    const { input, steps, setThreadError, onContinued, setPending } = setup(step);
    await continueOnFallback(input);
    expect(steps).toEqual(expectedSteps);
    expect(setThreadError).toHaveBeenLastCalledWith(threadId, error);
    expect(onContinued).not.toHaveBeenCalled();
    expect(input.sendInFlight.current).toBe(false);
    expect(setPending.mock.calls).toEqual([[true], [false]]);
  });

  it("sends nothing for a second click while the first is running", async () => {
    const { input, steps, setPending } = setup();
    await Promise.all([continueOnFallback(input), continueOnFallback(input)]);
    expect(steps).toEqual(["cancel", "switch", "settings", "start"]);
    expect(setPending.mock.calls).toEqual([[true], [false]]);
  });
});
