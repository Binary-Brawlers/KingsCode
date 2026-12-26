import botUrl from "../../assets/kingscode-bot.riv?url";
import { drawsInSoftware } from "./softwareGraphics";

type Runtime = Pick<typeof import("@rive-app/webgl2"), "Rive" | "RuntimeLoader">;
export type KingsBotBackend = "webgpu" | "webgl2";

let webGpuFailed = false;

/** Later avatars go straight to WebGL once WebGPU has failed in this window. */
export function rejectWebGpu() {
  webGpuFailed = true;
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

export async function loadKingsBot() {
  const [webGpu, buffer] = await Promise.all([loadWebGpu(), loadArtboard()]);
  const { Rive } = webGpu ?? (await loadWebGl());
  const backend: KingsBotBackend = webGpu ? "webgpu" : "webgl2";
  return { Rive, buffer, backend };
}
