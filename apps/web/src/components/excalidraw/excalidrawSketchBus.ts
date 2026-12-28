import { Atom } from "effect/reactivity";
import type { ExcalidrawSceneFile } from "@kingscode/shared/excalidraw";
import { appAtomRegistry } from "~/rpc/atomRegistry";

export interface SketchBackgroundImage {
  readonly name: string;
  readonly dataUrl: string;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
}

export interface SketchDialogRequest {
  readonly key: number;
  readonly mode: "sketch" | "annotate";
  readonly title?: string;
  readonly initialScene?: ExcalidrawSceneFile | null;
  readonly backgroundImage?: SketchBackgroundImage | null;
  readonly editingAttachmentId?: string;
  readonly onAttach?: (result: SketchAttachResult) => void;
}

export interface SketchAttachResult {
  readonly pngFile: File;
  readonly previewUrl: string;
  readonly scene: ExcalidrawSceneFile;
  readonly summary: string;
  readonly title: string;
  readonly editingAttachmentId?: string;
}

export const sketchDialogAtom = Atom.make<SketchDialogRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("excalidraw:sketch-dialog"),
);

export function openExcalidrawSketchDialog(
  request: Omit<SketchDialogRequest, "key">,
): void {
  appAtomRegistry.set(sketchDialogAtom, {
    ...request,
    key: Date.now(),
  });
}

export function closeExcalidrawSketchDialog(): void {
  appAtomRegistry.set(sketchDialogAtom, null);
}

// Keeps editable scene JSON for unsent/recent composer sketch attachments by attachmentId
// so clicking a sketch chip can re-open it for tweaks ("Edit sketch & follow up").
const MAX_CACHED_SKETCHES = 40;
const sketchSceneCache = new Map<string, ExcalidrawSceneFile>();

export function rememberSketchScene(attachmentId: string, scene: ExcalidrawSceneFile): void {
  sketchSceneCache.delete(attachmentId);
  sketchSceneCache.set(attachmentId, scene);
  if (sketchSceneCache.size > MAX_CACHED_SKETCHES) {
    const oldest = sketchSceneCache.keys().next().value;
    if (oldest !== undefined) sketchSceneCache.delete(oldest);
  }
}

export function readRememberedSketchScene(attachmentId: string): ExcalidrawSceneFile | null {
  return sketchSceneCache.get(attachmentId) ?? null;
}

/** Loads an image URL or Blob into a data URL + intrinsic pixel dimensions for Excalidraw annotation. */
export async function loadImageForExcalidrawAnnotation(
  source: string | Blob,
  name: string,
): Promise<SketchBackgroundImage> {
  const blob =
    typeof source === "string"
      ? await fetch(source).then((response) => {
          if (!response.ok) throw new Error(`Image request failed (${response.status})`);
          return response.blob();
        })
      : source;
  const mimeType = blob.type || "image/png";
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Could not read image data URL"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Could not read image"));
    reader.readAsDataURL(blob);
  });
  const dimensions = await new Promise<{ width: number; height: number }>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth || 800, height: img.naturalHeight || 600 });
    img.onerror = () => reject(new Error("Could not decode image dimensions"));
    img.src = dataUrl;
  });
  return {
    name,
    dataUrl,
    mimeType,
    width: dimensions.width,
    height: dimensions.height,
  };
}
