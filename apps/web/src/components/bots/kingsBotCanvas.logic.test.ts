import { describe, expect, it } from "vite-plus/test";

import { kingsBotCanvasSize } from "./kingsBotCanvas.logic";

const square = (size: number) => ({ width: size, height: size });

describe("kingsBotCanvasSize", () => {
  it.each([1, 1.25, 1.5, 1.75, 2])(
    "replaces a new canvas's 300x150 buffer at %s display scaling",
    (scale) => {
      expect(kingsBotCanvasSize({ width: 300, height: 150 }, 144, scale)).toBe(144 * scale);
    },
  );

  it("keeps a square buffer that is up to twice the size needed", () => {
    expect(kingsBotCanvasSize(square(144), 144, 1)).toBeNull();
    expect(kingsBotCanvasSize(square(144), 100, 1)).toBeNull();
    expect(kingsBotCanvasSize(square(288), 144, 1)).toBeNull();
    expect(kingsBotCanvasSize(square(300), 144, 1)).toBe(144);
  });

  it("grows for a larger avatar and stays within its limits", () => {
    expect(kingsBotCanvasSize(square(144), 144, 1.5)).toBe(216);
    expect(kingsBotCanvasSize({ width: 300, height: 150 }, 0, 1)).toBe(96);
    expect(kingsBotCanvasSize(square(144), 4000, 2)).toBe(1536);
  });
});
