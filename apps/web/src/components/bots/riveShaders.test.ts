import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { openInBackground, prepareInBackground, riveCanDraw, type RiveDevice } from "./riveShaders";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function device(answerMs: number) {
  const drawn: string[] = [];
  let finish: (() => void) | undefined;
  const pass = {
    setPipeline: ({ label }: { label?: string }) => drawn.push(`set ${label}`),
    draw: () => drawn.push("draw"),
    drawIndexed: () => undefined,
    drawIndirect: () => undefined,
    drawIndexedIndirect: () => undefined,
  };
  const made: RiveDevice = {
    createRenderPipeline: () => ({ label: "now" }),
    createRenderPipelineAsync: () =>
      new Promise((resolve) => {
        finish = () => resolve({ label: "ready" });
      }),
    createCommandEncoder: () => ({ beginRenderPass: () => ({ ...pass }) }),
    queue: { onSubmittedWorkDone: () => new Promise((resolve) => setTimeout(resolve, answerMs)) },
  };
  return { made, drawn, finish: () => finish?.() };
}

it("leaves out what is not ready, and draws it once it is", async () => {
  const { made, drawn, finish } = device(1);
  prepareInBackground(made);
  const drawable = openInBackground();
  const pipeline = made.createRenderPipeline({ layout: {} });
  const draw = () => {
    const pass = made.createCommandEncoder().beginRenderPass({});
    pass.setPipeline(pipeline);
    pass.draw();
  };
  draw();
  expect(drawn).toEqual([]);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  draw();
  expect(drawn).toEqual(["set ready", "draw"]);
  // Everybody else gets theirs at once, as before.
  drawable();
  expect(made.createRenderPipeline({ layout: {} }).label).toBe("now");
});

it("waits for the tools, but never long for a card that stays busy", async () => {
  const { made, finish } = device(900);
  prepareInBackground(made);
  const drawable = openInBackground();
  made.createRenderPipeline({ layout: {} });
  let can = false;
  void riveCanDraw().then(() => {
    can = true;
  });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(can).toBe(false);
  finish();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(can).toBe(true);
  drawable();
});
