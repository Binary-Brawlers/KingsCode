import botUrl from "../../assets/kingscode-bot.riv?url";
import { prepareInBackground, type RiveDevice } from "./riveShaders";
import { drawsInSoftware } from "./softwareGraphics";

export { openInBackground, riveCanDraw } from "./riveShaders";

type Runtime = Pick<typeof import("@rive-app/webgl2"), "Fit" | "Layout" | "Rive" | "RuntimeLoader">;
export type KingsBotBackend = "webgpu" | "webgl2";

let webGpuFailed = false;
let renderer: Promise<{ readonly runtime: Runtime; readonly backend: KingsBotBackend }> | undefined;

/** Later avatars go straight to WebGL once WebGPU has failed in this window. */
export function rejectWebGpu() {
  webGpuFailed = true;
  renderer = undefined;
}

/**
 * Direct3D's shader compiler needs minutes for KingsBot's WebGL shaders on common integrated
 * GPUs, and Rive draws nothing until they finish. WebGPU skips that compiler. Other platforms
 * compile the WebGL shaders quickly, so they keep the renderer they already use.
 */
async function loadWebGpu(): Promise<Runtime | null> {
  if (webGpuFailed || !navigator.userAgent.includes("Windows")) return null;
  const { gpu } = navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } };
  try {
    if (!gpu || !(await gpu.requestAdapter())) return null;
    const [runtime, wasm] = await Promise.all([
      import("@rive-app/webgpu"),
      import("@rive-app/webgpu/rive.wasm?url"),
    ]);
    runtime.RuntimeLoader.setWasmThreadsUrl(null);
    runtime.RuntimeLoader.setWasmUrl(wasm.default);
    // Both packages publish the same API; only their private fields make the types differ.
    return runtime as unknown as Runtime;
  } catch {
    rejectWebGpu();
    return null;
  }
}

async function loadWebGl(): Promise<Runtime> {
  // The avatar keeps its still picture when this fails.
  if (drawsInSoftware()) throw new Error("KingsBot needs a graphics card");
  const [runtime, wasm, fallback] = await Promise.all([
    import("@rive-app/webgl2"),
    import("@rive-app/webgl2/rive.wasm?url"),
    import("@rive-app/webgl2/rive_fallback.wasm?url"),
  ]);
  runtime.RuntimeLoader.setWasmUrl(wasm.default);
  runtime.RuntimeLoader.setWasmFallbackUrl(fallback.default);
  return runtime;
}

// GPU Canvas needs a separate session per canvas. Share the bytes across instances.
let bytes: Promise<ArrayBuffer> | undefined;

function loadArtboard() {
  bytes ??= fetch(botUrl)
    .then(async (response) => {
      if (!response.ok) throw new Error("Could not load KingsBot");
      return response.arrayBuffer();
    })
    .catch((error: unknown) => {
      bytes = undefined;
      throw error;
    });
  return bytes;
}

async function loadRenderer() {
  const gpu = await loadWebGpu();
  const runtime = gpu ?? (await loadWebGl());
  // Start compiling WASM while the artboard is still in flight.
  try {
    // Only the WebGPU player has a device, and the types do not tell.
    const player = (await runtime.RuntimeLoader.awaitInstance()) as unknown as {
      readonly preinitializedWebGPUDevice?: unknown;
    };
    if (gpu && player.preinitializedWebGPUDevice)
      prepareInBackground(player.preinitializedWebGPUDevice as RiveDevice);
  } catch (error) {
    if (!gpu) throw error;
    rejectWebGpu();
    return { runtime: await loadWebGl(), backend: "webgl2" } as const;
  }
  return { runtime, backend: gpu ? "webgpu" : "webgl2" } as const;
}

/** The Rive player alone. KingsBot and the knights share it. */
export function loadRiveRenderer() {
  renderer ??= loadRenderer().catch((error: unknown) => {
    renderer = undefined;
    throw error;
  });
  return renderer;
}

export async function loadKingsBot() {
  const [{ runtime, backend }, buffer] = await Promise.all([loadRiveRenderer(), loadArtboard()]);
  return { Rive: runtime.Rive, buffer, backend };
}
