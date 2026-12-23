import assert from "node:assert/strict";
import test from "node:test";
import { graphicsReady, prepareInBackground } from "./background-shaders.ts";

function fakeDevice({ failing = false } = {}) {
  const log = [];
  const waiting = [];
  return {
    log,
    finish: () => waiting.splice(0).forEach((done) => done()),
    queue: { onSubmittedWorkDone: async () => {} },
    createShaderModule: () => ({}),
    createRenderPipeline: ({ name }) => (log.push(`blocking ${name}`), { name }),
    createRenderPipelineAsync: ({ name }) =>
      new Promise((resolve, reject) => {
        log.push(`background ${name}`);
        waiting.push(() => (failing ? reject(new Error("lost")) : resolve({ name })));
      }),
    createCommandEncoder: () => ({
      beginRenderPass: () => ({
        setPipeline: ({ name }) => log.push(`use ${name}`),
        draw: () => log.push("draw"),
        drawIndexed: () => log.push("drawIndexed"),
      }),
    }),
  };
}
const drawWith = (device, ...pipelines) => {
  const pass = device.createCommandEncoder().beginRenderPass({});
  for (const pipeline of pipelines) {
    pass.setPipeline(pipeline);
    pass.draw(3);
  }
};

test("large shaders are prepared in the background and left out until ready", async () => {
  const device = fakeDevice();
  prepareInBackground(device);
  prepareInBackground(device);
  const big = device.createShaderModule({ code: "x".repeat(90_000) });
  const small = device.createShaderModule({ code: "x" });
  const body = device.createRenderPipeline({ name: "body", vertex: { module: big } });
  const line = device.createRenderPipeline({ name: "line", vertex: { module: small } });
  drawWith(device, body, line);
  assert.deepEqual(device.log, ["background body", "blocking line", "use line", "draw"]);

  let ready = false;
  const waiting = graphicsReady(device, () => false).then(() => {
    ready = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(ready, false);
  device.finish();
  await waiting;
  device.log.length = 0;
  drawWith(device, body, line);
  assert.deepEqual(device.log, ["use body", "draw", "use line", "draw"]);
});

test("a shader that cannot be prepared in the background still arrives", async () => {
  const device = fakeDevice({ failing: true });
  prepareInBackground(device);
  const big = device.createShaderModule({ code: "x".repeat(90_000) });
  const body = device.createRenderPipeline({ name: "body", vertex: { module: big } });
  device.finish();
  await graphicsReady(device, () => false);
  drawWith(device, body);
  assert.deepEqual(device.log, ["background body", "blocking body", "use body", "draw"]);
});
