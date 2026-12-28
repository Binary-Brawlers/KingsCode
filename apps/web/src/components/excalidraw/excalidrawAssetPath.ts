declare global {
  interface Window {
    EXCALIDRAW_ASSET_PATH?: string | string[];
  }
}

/**
 * Configures Excalidraw to load bundled fonts strictly from the local app origin.
 * Root-absolute, so it holds on nested routes such as `/draft/<id>`.
 * Must run before `@excalidraw/excalidraw` initializes its FontFace registry.
 */
export function ensureLocalExcalidrawAssetPath(): void {
  if (typeof window === "undefined") return;
  try {
    window.EXCALIDRAW_ASSET_PATH = new URL("/assets/excalidraw/", window.location.href).toString();
  } catch {
    window.EXCALIDRAW_ASSET_PATH = "/assets/excalidraw/";
  }
}
