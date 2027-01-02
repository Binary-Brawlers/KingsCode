/**
 * Rive asks the graphics card for its drawing tools in a way that holds up the whole page, for up to
 * seconds the first time. Here its device prepares them in the background, and whatever is not ready
 * yet is left out of the picture. So nothing may be shown before `riveCanDraw` resolves.
 */

// The DOM types of this project do not know WebGPU. Only what is used here is described.
interface Pipeline {
  readonly label?: string;
}
interface PipelineRequest {
  readonly label?: string;
  readonly layout: unknown;
}
interface Pass {
  setPipeline(pipeline: Pipeline): void;
  draw(...values: unknown[]): void;
  drawIndexed(...values: unknown[]): void;
  drawIndirect(...values: unknown[]): void;
  drawIndexedIndirect(...values: unknown[]): void;
}
interface Encoder {
  beginRenderPass(pass: unknown): Pass;
}
export interface RiveDevice {
  createRenderPipeline(request: PipelineRequest): Pipeline;
  createRenderPipelineAsync(request: PipelineRequest): Promise<Pipeline>;
  createCommandEncoder(options?: unknown): Encoder;
  readonly queue: { onSubmittedWorkDone(): Promise<unknown> };
}

const DRAWS = ["draw", "drawIndexed", "drawIndirect", "drawIndexedIndirect"] as const;
/** Nothing waits longer than this. A late drawing tool then appears a moment after the rest. */
const PATIENCE_MS = 30_000;
/** The card keeps up when it answers this fast, a few times in a row. */
const QUICK_MS = 120;
const QUICK_ANSWERS = 3;
/** A card that is busy with other pictures never gets quick. The picture is complete by then anyway. */
const SETTLE_MS = 1_500;

/** How many knights or castles are being opened right now. */
let opening = 0;

/**
 * Call before a knight or the castle is opened, and what it returns once it can be drawn or is gone.
 * KingsBot does without: measured on the same laptop he would appear after 28 seconds and not 11.
 */
export function openInBackground(): () => void {
  opening++;
  let open = true;
  return () => {
    if (open) opening--;
    open = false;
  };
}

const preparing = new WeakMap<RiveDevice, Set<Promise<void>>>();
let current: RiveDevice | undefined;

export function prepareInBackground(device: RiveDevice) {
  current = device;
  if (preparing.has(device)) return;
  const pending = new Set<Promise<void>>();
  preparing.set(device, pending);
  let used = false;
  const standIns = new WeakMap<Pipeline, { ready?: Pipeline }>();
  const createNow = device.createRenderPipeline.bind(device);
  const createEncoder = device.createCommandEncoder.bind(device);

  device.createRenderPipeline = (request) => {
    // Its layout is read from the finished pipeline, so this kind cannot wait.
    if (opening === 0 || request.layout === "auto") return createNow(request);
    used = true;
    const standIn: Pipeline = { label: request.label ?? "" };
    const entry: { ready?: Pipeline } = {};
    standIns.set(standIn, entry);
    const job = device
      .createRenderPipelineAsync(request)
      .catch(() => createNow(request))
      .then(
        (pipeline) => {
          entry.ready = pipeline;
        },
        () => undefined,
      )
      .finally(() => pending.delete(job));
    pending.add(job);
    return standIn;
  };

  const leaveOutUnready = (pass: Pass) => {
    const setPipeline = pass.setPipeline.bind(pass);
    let skip = false;
    pass.setPipeline = (pipeline) => {
      const entry = standIns.get(pipeline);
      const real = entry ? entry.ready : pipeline;
      skip = real === undefined;
      if (real) setPipeline(real);
    };
    for (const name of DRAWS) {
      const draw = pass[name].bind(pass);
      pass[name] = (...values) => {
        if (!skip) draw(...values);
      };
    }
    return pass;
  };

  device.createCommandEncoder = (options) => {
    const encoder = createEncoder(options);
    if (!used) return encoder;
    const begin = encoder.beginRenderPass.bind(encoder);
    encoder.beginRenderPass = (pass) => leaveOutUnready(begin(pass));
    return encoder;
  };
}

/** Resolves once every drawing tool asked for so far is ready and the graphics card keeps up. */
export async function riveCanDraw(): Promise<void> {
  const device = current;
  const pending = device && preparing.get(device);
  if (!device || !pending) return;
  let end = performance.now() + PATIENCE_MS;
  let settling = false;
  for (let quick = 0; quick < QUICK_ANSWERS && performance.now() < end;) {
    if (pending.size > 0) {
      quick = 0;
      await Promise.race([Promise.allSettled(pending), pause(1_000)]);
      continue;
    }
    if (!settling) {
      settling = true;
      end = Math.min(end, performance.now() + SETTLE_MS);
    }
    const asked = performance.now();
    await Promise.race([device.queue.onSubmittedWorkDone().catch(() => undefined), pause(1_000)]);
    quick = performance.now() - asked < QUICK_MS ? quick + 1 : 0;
    await pause(30);
  }
}

function pause(ms: number) {
  return new Promise<void>((resolve) => window.setTimeout(resolve, ms));
}
