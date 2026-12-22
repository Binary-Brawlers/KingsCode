const MIN_PIXELS = 96;
const MAX_PIXELS = 1536;

/**
 * The square drawing buffer an avatar needs, or null to keep the current one. A slightly smaller
 * avatar keeps its larger buffer, because every resize clears the canvas. That only applies to a
 * buffer that is already square: a new canvas is 300x150, and keeping it squashes the bot.
 */
export function kingsBotCanvasSize(
  current: { readonly width: number; readonly height: number },
  cssWidth: number,
  pixelRatio: number,
): number | null {
  const pixels = Math.min(MAX_PIXELS, Math.max(MIN_PIXELS, Math.ceil(cssWidth * pixelRatio)));
  if (current.width === current.height && pixels <= current.width && pixels * 2 >= current.width)
    return null;
  return pixels;
}
