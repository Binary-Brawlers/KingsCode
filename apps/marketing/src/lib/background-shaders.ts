// KingsBot's artboard draws its shading with a few very large shaders. Asked
// for in the usual way they are prepared while everything waits: the whole page
// stops for seconds on a first visit. WebGPU can also prepare them in the
// background, but the player has no option for it, so its device is taught to
// here. A shader that is still being prepared is left out of the drawing.

interface Pipeline {
  label?: string;
}
interface PipelineRequest {
  vertex: { module: object };
}
interface Pass {
  setPipeline(pipeline: Pipeline): void;
  draw(...values: number[]): void;
  drawIndexed(...values: number[]): void;
}
interface Encoder {
  beginRenderPass(descriptor: unknown): Pass;
}
export interface GraphicsDevice {
  queue: { onSubmittedWorkDone(): Promise<unknown> };
  createShaderModule(descriptor: { code?: string }): object;
  createRenderPipeline(descriptor: PipelineRequest): Pipeline;
  createRenderPipelineAsync(descriptor: PipelineRequest): Promise<Pipeline>;
  createCommandEncoder(descriptor?: unknown): Encoder;
}

/** The player's own shaders are small and quick; the artboard's are 88 KB and up. */
const LARGE = 50_000;

const prepared = new WeakMap<GraphicsDevice, Set<Promise<void>>>();

/** Makes a device prepare large shaders in the background. Call before the first drawing. */
export function prepareInBackground(device: GraphicsDevice) {
  if (prepared.has(device)) return;
  const pending = new Set<Promise<void>>();
  prepared.set(device, pending);
  const large = new WeakSet<object>();
  // What the player holds in place of a pipeline, and the pipeline once it is ready.
  const standIns = new WeakMap<Pipeline, { pipeline?: Pipeline }>();

  const createShaderModule = device.createShaderModule.bind(device);
  const createRenderPipeline = device.createRenderPipeline.bind(device);
  const createCommandEncoder = device.createCommandEncoder.bind(device);

  device.createShaderModule = (descriptor) => {
    const shader = createShaderModule(descriptor);
    if ((descriptor.code?.length ?? 0) > LARGE) large.add(shader);
    return shader;
  };
  device.createRenderPipeline = (descriptor) => {
    if (!large.has(descriptor.vertex.module)) return createRenderPipeline(descriptor);
    const standIn: Pipeline = {};
    const entry: { pipeline?: Pipeline } = {};
    standIns.set(standIn, entry);
    const work: Promise<void> = device
      .createRenderPipelineAsync(descriptor)
      .catch(() => createRenderPipeline(descriptor))
      .then((pipeline) => {
        entry.pipeline = pipeline;
        pending.delete(work);
      });
    pending.add(work);
    return standIn;
  };
  device.createCommandEncoder = (options) => {
    const encoder = createCommandEncoder(options);
    const beginRenderPass = encoder.beginRenderPass.bind(encoder);
    encoder.beginRenderPass = (descriptor) => {
      const pass = beginRenderPass(descriptor);
      const setPipeline = pass.setPipeline.bind(pass);
      const draw = pass.draw.bind(pass);
      const drawIndexed = pass.drawIndexed.bind(pass);
      let skip = false;
      pass.setPipeline = (pipeline) => {
        const entry = standIns.get(pipeline);
        const real = entry ? entry.pipeline : pipeline;
        skip = !real;
        if (real) setPipeline(real);
      };
      pass.draw = (...values) => {
        if (!skip) draw(...values);
      };
      pass.drawIndexed = (...values) => {
        if (!skip) drawIndexed(...values);
      };
      return pass;
    };
    return encoder;
  };
}

/**
 * Waits until every shader is ready and the graphics card has caught up with
 * the drawing. Showing a canvas sooner makes the browser wait for it before it
 * can paint anything else on the page.
 */
export async function graphicsReady(device: GraphicsDevice, stopped: () => boolean) {
  const limit = performance.now() + 30_000;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  // Drawing with a new shader can ask for the next one, so wait for a few prompt answers in a row.
  for (let prompt = 0; prompt < 3 && !stopped() && performance.now() < limit;) {
    const pending = prepared.get(device);
    if (pending?.size) {
      prompt = 0;
      await Promise.race([Promise.allSettled(pending), wait(1000)]);
      continue;
    }
    const asked = performance.now();
    await Promise.race([device.queue.onSubmittedWorkDone().catch(() => {}), wait(1000)]);
    prompt = performance.now() - asked < 120 ? prompt + 1 : 0;
    await wait(50);
  }
}
