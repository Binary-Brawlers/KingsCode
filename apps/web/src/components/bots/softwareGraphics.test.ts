import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { desktopDrawsInSoftware, drawsInSoftware, isSoftwareRenderer } from "./softwareGraphics";

afterEach(() => vi.unstubAllGlobals());

describe("software graphics", () => {
  it("trusts the desktop app without opening a graphics context", () => {
    const createElement = vi.fn();
    vi.stubGlobal("window", { __KINGSCODE_SOFTWARE_GRAPHICS__: true });
    vi.stubGlobal("document", { createElement });
    expect(desktopDrawsInSoftware()).toBe(true);
    expect(drawsInSoftware()).toBe(true);
    expect(createElement).not.toHaveBeenCalled();
  });

  it("leaves the desktop app's animations alone unless it reports software graphics", () => {
    vi.stubGlobal("window", {});
    expect(desktopDrawsInSoftware()).toBe(false);
  });

  it.each([
    "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)",
    "ANGLE (Mesa, llvmpipe (LLVM 15.0.7, 256 bits), OpenGL 4.5)",
    "softpipe",
  ])("recognizes %s", (renderer) => {
    expect(isSoftwareRenderer(renderer)).toBe(true);
  });

  it.each([
    "Apple GPU",
    "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)",
    "ANGLE (AMD, AMD Radeon RX 6600 (radeonsi, navi23, LLVM 17.0.6), OpenGL 4.6)",
  ])("keeps the animation on %s", (renderer) => {
    expect(isSoftwareRenderer(renderer)).toBe(false);
  });
});
