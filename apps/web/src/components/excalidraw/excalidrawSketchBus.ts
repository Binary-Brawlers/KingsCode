import { createContext } from "react";
import { Atom } from "effect/reactivity";
import type { ExcalidrawSceneFile } from "@kingscode/shared/excalidraw";
import { readMediaPng } from "~/components/media/mediaContent";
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
  /** Takes the sketch instead of the main composer; false keeps the sketch open. */
  readonly onAttach?: SketchAttachHandler;
}

export interface SketchAttachResult {
  readonly pngFile: File;
  readonly previewUrl: string;
  readonly scene: ExcalidrawSceneFile;
  readonly summary: string;
  readonly title: string;
  readonly editingAttachmentId?: string;
}

/** The board revision a sketch shows, marked as shared once its message is sent. */
export interface SketchBoardRevision {
  readonly boardId: string;
  readonly sharedRevision: number;
}

/** Returns whether the composer had room for the image. */
export type SketchAttachHandler = (
  result: SketchAttachResult,
  board?: SketchBoardRevision,
) => boolean;

/** The composer of the chat around a component; a side chat has its own. */
export const SketchAttachContext = createContext<SketchAttachHandler | null>(null);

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

/** Closes the dialog, or with a key only while that request is still the one open. */
export function closeExcalidrawSketchDialog(key?: number): void {
  if (key !== undefined && appAtomRegistry.get(sketchDialogAtom)?.key !== key) return;
  appAtomRegistry.set(sketchDialogAtom, null);
}

// Keeps editable scene JSON for unsent/recent composer sketch attachments by attachmentId
// so clicking a sketch chip can re-open it for tweaks ("Edit sketch & follow up").
const MAX_CACHED_SKETCHES = 40;
interface RememberedSketch {
  readonly scene: ExcalidrawSceneFile;
  readonly title: string;
  /** The text this sketch added to the prompt, replaced when the sketch is edited. */
  readonly summary: string;
  readonly board?: SketchBoardRevision | undefined;
}

const sketchSceneCache = new Map<string, RememberedSketch>();

export function rememberSketch(attachmentId: string, sketch: RememberedSketch): void {
  sketchSceneCache.delete(attachmentId);
  sketchSceneCache.set(attachmentId, sketch);
  if (sketchSceneCache.size > MAX_CACHED_SKETCHES) {
    const oldest = sketchSceneCache.keys().next().value;
    if (oldest !== undefined) sketchSceneCache.delete(oldest);
  }
}

export function readRememberedSketch(attachmentId: string): RememberedSketch | null {
  return sketchSceneCache.get(attachmentId) ?? null;
}

/** Reads an image into the data URL and pixel size Excalidraw needs to annotate it. */
export async function loadImageForExcalidrawAnnotation(
  src: string,
  name: string,
): Promise<SketchBackgroundImage> {
  const blob = await readMediaPng(src);
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error("Could not read image"));
    reader.readAsDataURL(blob);
  });
  const bitmap = await createImageBitmap(blob);
  const { width, height } = bitmap;
  bitmap.close();
  return { name, dataUrl, mimeType: "image/png", width, height };
}

/**
 * Puts a sketch's summary in the prompt, over the one it replaces when that is still there.
 * Lines are compared without the blank lines between them, which the composer adds and
 * removes as it rewrites the prompt as Markdown.
 */
export function placeSketchSummary(prompt: string, summary: string, replaced?: string): string {
  const lines = (replaced ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // Whole lines only: text typed onto the end of the summary makes it the user's own.
  const previous =
    lines.length > 0
      ? new RegExp(`(^|\\n)${lines.join("\\s*\\n\\s*")}(?=[^\\S\\n]*(?:\\n|$))`)
      : null;
  if (previous?.test(prompt)) {
    return prompt.replace(previous, (_match, lead: string) => lead + summary).trim();
  }
  return [prompt.trim(), summary].filter((part) => part.length > 0).join("\n\n");
}
