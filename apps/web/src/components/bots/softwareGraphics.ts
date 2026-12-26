/** Set by the desktop app on Linux (`graphics.rs`), where WebKit hides the renderer's name. */
interface DesktopGraphics {
  readonly __KINGSCODE_SOFTWARE_GRAPHICS__?: boolean;
}

let detected: boolean | undefined;

/** Whether the desktop app found no graphics card. Even small animations are costly there. */
export function desktopDrawsInSoftware(): boolean {
  return (window as DesktopGraphics).__KINGSCODE_SOFTWARE_GRAPHICS__ === true;
}

/**
 * Whether WebGL runs on the CPU for lack of a graphics card. Compiling KingsBot's shaders there
 * can block the whole page for minutes, and drawing them keeps several cores busy.
 */
export function drawsInSoftware(): boolean {
  if (desktopDrawsInSoftware()) return true;
  detected ??= detectSoftwareRenderer();
  return detected;
}

function detectSoftwareRenderer(): boolean {
  const gl = document.createElement("canvas").getContext("webgl2");
  if (!gl) return true;
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const renderer = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  return isSoftwareRenderer(renderer);
}

export function isSoftwareRenderer(renderer: string): boolean {
  return /swiftshader|llvmpipe|softpipe|software/i.test(renderer);
}
