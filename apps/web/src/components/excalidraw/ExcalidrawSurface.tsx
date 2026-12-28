import "@excalidraw/excalidraw/index.css";

import {
  CaptureUpdateAction,
  convertToExcalidrawElements,
  Excalidraw,
  exportToBlob,
  exportToSvg,
  getSceneVersion,
  MainMenu,
  restoreElements,
  viewportCoordsToSceneCoords,
} from "@excalidraw/excalidraw";
import type {
  AppState,
  BinaryFileData,
  BinaryFiles,
  DataURL,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";
import type { ExcalidrawElement, FileId } from "@excalidraw/excalidraw/element/types";
import {
  boardSpecToExcalidrawSkeletons,
  formatKingsCodeFileLink,
  parseKingsCodeBoardLink,
  parseMermaidToBoardSpec,
  sanitizeExcalidrawLink,
  type BoardDiagramSpec,
  type ExcalidrawRawElement,
  type ExcalidrawSceneFile,
  type KingsCodeBoardLink,
} from "@kingscode/shared/excalidraw";
import { useEffect, useImperativeHandle, useRef, type Ref } from "react";

import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { ensureLocalExcalidrawAssetPath } from "./excalidrawAssetPath";

ensureLocalExcalidrawAssetPath();

export type SurfaceViewport = Pick<AppState, "scrollX" | "scrollY" | "zoom">;

export interface ExcalidrawSurfaceHandle {
  /** What part of the drawing is on screen, or null while there is none. */
  readonly getViewport: () => SurfaceViewport | null;
  readonly getSceneJson: () => ExcalidrawSceneFile;
  readonly getElements: () => ReadonlyArray<ExcalidrawRawElement>;
  readonly getSelectedElements: () => ReadonlyArray<ExcalidrawRawElement>;
  readonly exportPng: (options?: {
    readonly selectedOnly?: boolean;
    readonly maxWidthOrHeight?: number;
  }) => Promise<Blob | null>;
  readonly exportSvg: (options?: {
    readonly selectedOnly?: boolean;
    readonly embedScene?: boolean;
  }) => Promise<string | null>;
  readonly replaceScene: (scene: ExcalidrawSceneFile) => void;
  readonly materializePendingSpec: (pendingSpec: unknown) => ExcalidrawSceneFile | null;
  readonly setSelectedElementsLink: (link: string | null) => number;
  /** Adds a box linked to the file, centred on a point of the window. */
  readonly appendLinkedFileNode: (
    relativePath: string,
    at: { readonly clientX: number; readonly clientY: number },
  ) => void;
  readonly appendThreadBadge: (threadId: string, label: string, nearSelected?: boolean) => void;
  readonly loadBackgroundImage: (input: {
    readonly dataUrl: string;
    readonly mimeType: string;
    readonly width: number;
    readonly height: number;
  }) => void;
}

export interface ExcalidrawSurfaceProps {
  readonly ref?: Ref<ExcalidrawSurfaceHandle>;
  readonly initialScene?: ExcalidrawSceneFile | null;
  /** Where to open the scene; it is fitted to the canvas without one. */
  readonly initialViewport?: SurfaceViewport | null;
  readonly viewModeEnabled?: boolean;
  readonly zenModeEnabled?: boolean;
  readonly autoFocus?: boolean;
  readonly className?: string;
  /** The drawing itself changed; selecting, panning and zooming do not count. */
  readonly onSceneChange?: () => void;
  readonly onSelectionChange?: (selectedElements: ReadonlyArray<ExcalidrawRawElement>) => void;
  readonly onOpenKingsCodeLink?: ((link: KingsCodeBoardLink) => void) | undefined;
  /** The initial scene is on the canvas, so the handle can change it. */
  readonly onReady?: ((handle: ExcalidrawSurfaceHandle) => void) | undefined;
}

const MAX_EXCALIDRAW_EXPORT_DIM = 2_400;

/** Elements from agents and files have rough text boxes and bindings; measure and repair them. */
function normalizeElements(
  elements: ReadonlyArray<ExcalidrawRawElement>,
): ReturnType<typeof restoreElements> {
  return restoreElements(elements as unknown as ExcalidrawElement[], null, {
    // Only for text Excalidraw did not write itself; that has no `seed` yet.
    refreshDimensions: elements.some((el) => el.type === "text" && el.seed === undefined),
    repairBindings: true,
  });
}

/** Changes whenever the saved drawing would. */
function sceneSignature(elements: ReadonlyArray<ExcalidrawElement>, background: string): string {
  return `${getSceneVersion(elements)}:${elements.length}:${background}`;
}

/** An edited copy with a new version, which is how Excalidraw notices a change. */
function withChanges(element: ExcalidrawElement, changes: Partial<ExcalidrawElement>) {
  return {
    ...element,
    ...changes,
    version: element.version + 1,
    versionNonce: Math.floor(Math.random() * 2 ** 31),
    updated: Date.now(),
  } as ExcalidrawElement;
}

function toSupportedImageMime(
  mimeType: string,
): "image/png" | "image/jpeg" | "image/webp" | "image/gif" {
  const lower = mimeType.toLowerCase();
  if (lower === "image/jpeg" || lower === "image/jpg") return "image/jpeg";
  if (lower === "image/webp") return "image/webp";
  if (lower === "image/gif") return "image/gif";
  return "image/png";
}

/** What is selected, with the labels of selected shapes and the contents of selected frames. */
function selectedWithContents(api: ExcalidrawImperativeAPI) {
  const elements = api.getSceneElements();
  const selectedIds = api.getAppState().selectedElementIds ?? {};
  const included = new Set(
    elements
      .filter((el) => selectedIds[el.id] === true || (el.frameId && selectedIds[el.frameId]))
      .map((el) => el.id),
  );
  return elements.filter(
    (el) => included.has(el.id) || (el.type === "text" && el.containerId && included.has(el.containerId)),
  );
}

function buildSceneFile(api: ExcalidrawImperativeAPI): ExcalidrawSceneFile {
  const elements = api.getSceneElements() as unknown as ReadonlyArray<ExcalidrawRawElement>;
  const appState = api.getAppState();
  const files = api.getFiles() as unknown as Record<string, unknown>;
  return {
    type: "excalidraw",
    version: 2,
    source: "kingscode",
    elements: elements.filter((el) => el.isDeleted !== true),
    appState: {
      viewBackgroundColor: appState.viewBackgroundColor,
      gridSize: appState.gridSize,
    },
    files,
  };
}

export default function ExcalidrawSurface({
  ref,
  initialScene,
  initialViewport = null,
  viewModeEnabled = false,
  zenModeEnabled = false,
  autoFocus = false,
  className,
  onSceneChange,
  onSelectionChange,
  onOpenKingsCodeLink,
  onReady,
}: ExcalidrawSurfaceProps) {
  const { resolvedTheme } = useTheme();
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const lastSelectionSigRef = useRef("");
  const signatureRef = useRef<string | null>(null);

  const buildHandle = (): ExcalidrawSurfaceHandle => ({
    getViewport: () => {
      const api = apiRef.current;
      if (!api || api.getSceneElements().length === 0) return null;
      const { scrollX, scrollY, zoom } = api.getAppState();
      return { scrollX, scrollY, zoom };
    },
    getSceneJson: () => {
      const api = apiRef.current;
      if (!api) {
        return {
          type: "excalidraw",
          version: 2,
          source: "kingscode",
          elements: [],
          appState: {},
          files: {},
        };
      }
      return buildSceneFile(api);
    },
    getElements: () => {
      const api = apiRef.current;
      if (!api) return [];
      return (api.getSceneElements() as unknown as ReadonlyArray<ExcalidrawRawElement>).filter(
        (el) => el.isDeleted !== true,
      );
    },
    getSelectedElements: () => {
      const api = apiRef.current;
      if (!api) return [];
      return selectedWithContents(api) as unknown as ReadonlyArray<ExcalidrawRawElement>;
    },
    exportPng: async (options) => {
      const api = apiRef.current;
      if (!api) return null;
      const target = options?.selectedOnly ? selectedWithContents(api) : api.getSceneElements();
      if (target.length === 0) return null;
      const appState = api.getAppState();
      return exportToBlob({
        elements: target,
        appState: {
          ...appState,
          exportWithDarkMode: resolvedTheme === "dark",
          exportBackground: true,
        },
        files: api.getFiles(),
        mimeType: "image/png",
        maxWidthOrHeight: options?.maxWidthOrHeight ?? MAX_EXCALIDRAW_EXPORT_DIM,
      });
    },
    exportSvg: async (options) => {
      const api = apiRef.current;
      if (!api) return null;
      const target = options?.selectedOnly ? selectedWithContents(api) : api.getSceneElements();
      if (target.length === 0) return null;
      const appState = api.getAppState();
      const svg = await exportToSvg({
        elements: target,
        appState: {
          ...appState,
          exportWithDarkMode: resolvedTheme === "dark",
          exportBackground: true,
          exportEmbedScene: options?.embedScene !== false,
        },
        files: api.getFiles(),
      });
      return new XMLSerializer().serializeToString(svg);
    },
    replaceScene: (scene) => {
      const api = apiRef.current;
      if (!api) return;
      if (scene.files && Object.keys(scene.files).length > 0) {
        api.addFiles(Object.values(scene.files) as BinaryFileData[]);
      }
      api.updateScene({
        elements: scene.elements as unknown as ExcalidrawElement[],
        appState: {
          theme: resolvedTheme,
        },
      });
      requestAnimationFrame(() => {
        api.scrollToContent(undefined, { fitToContent: true });
      });
    },
    materializePendingSpec: (pendingSpec) => {
      const api = apiRef.current;
      if (!api || typeof pendingSpec !== "object" || pendingSpec === null) return null;
      const record = pendingSpec as Record<string, unknown>;
      let spec: BoardDiagramSpec | null = null;
      if (record.kind === "mermaid" && typeof record.source === "string") {
        spec = parseMermaidToBoardSpec(record.source);
      } else if (Array.isArray(record.nodes)) {
        spec = record as unknown as BoardDiagramSpec;
      }
      if (!spec || spec.nodes.length === 0) return null;
      const skeletons = boardSpecToExcalidrawSkeletons(spec);
      // Spec ids stay the element ids, so agents can patch the shapes they named.
      const converted = convertToExcalidrawElements(
        skeletons as unknown as Parameters<typeof convertToExcalidrawElements>[0],
        { regenerateIds: false },
      );
      // Excalidraw puts an arrow in a frame when either end is; the frame then cuts it off.
      const byId = new Map(converted.map((el) => [el.id, el]));
      const drawn = converted.map((el) => {
        const arrow = el.type === "text" && el.containerId ? byId.get(el.containerId) : el;
        if (arrow?.type !== "arrow") return el;
        const frames = [arrow.startBinding, arrow.endBinding].map(
          (binding) => byId.get(binding?.elementId ?? "")?.frameId ?? null,
        );
        return { ...el, frameId: frames[0] === frames[1] ? (frames[0] ?? null) : null };
      });
      api.updateScene({ elements: drawn });
      // The agent's own drawing, not an edit.
      signatureRef.current = sceneSignature(
        api.getSceneElementsIncludingDeleted(),
        api.getAppState().viewBackgroundColor,
      );
      requestAnimationFrame(() => {
        api.scrollToContent(converted, { fitToContent: true });
      });
      return buildSceneFile(api);
    },
    setSelectedElementsLink: (link) => {
      const api = apiRef.current;
      if (!api) return 0;
      const safeLink = link === null ? null : sanitizeExcalidrawLink(link);
      if (link !== null && safeLink === null) return 0;
      const selectedIds = api.getAppState().selectedElementIds ?? {};
      let updatedCount = 0;
      const nextElements = api.getSceneElements().map((el) => {
        if (!el.isDeleted && selectedIds[el.id] === true) {
          updatedCount += 1;
          return withChanges(el, { link: safeLink });
        }
        return el;
      });
      if (updatedCount > 0) {
        api.updateScene({ elements: nextElements, captureUpdate: CaptureUpdateAction.IMMEDIATELY });
      }
      return updatedCount;
    },
    appendLinkedFileNode: (relativePath, at) => {
      const api = apiRef.current;
      if (!api) return;
      const fileLink = formatKingsCodeFileLink(relativePath);
      if (!fileLink) return;
      const display = relativePath.split("/").at(-1) || relativePath;
      const existing = api.getSceneElements().filter((el) => !el.isDeleted);
      const center = viewportCoordsToSceneCoords(at, api.getAppState());
      const width = Math.max(190, Math.min(320, display.length * 9 + 44));
      const height = 74;
      const skeleton = {
        type: "rectangle",
        x: center.x - width / 2,
        y: center.y - height / 2,
        width,
        height,
        backgroundColor: "#e7f5ff",
        strokeColor: "#1971c2",
        fillStyle: "solid",
        roundness: { type: 3 },
        link: fileLink,
        label: { text: display, fontSize: 16 },
        customData: { linkedFile: relativePath },
      };
      const added = convertToExcalidrawElements([
        skeleton,
      ] as unknown as NonNullable<Parameters<typeof convertToExcalidrawElements>[0]>);
      api.updateScene({ elements: [...existing, ...added], captureUpdate: CaptureUpdateAction.IMMEDIATELY });
    },
    appendThreadBadge: (threadId, label, nearSelected = true) => {
      const api = apiRef.current;
      if (!api) return;
      const existing = api.getSceneElements().filter((el) => !el.isDeleted);
      const selectedIds = api.getAppState().selectedElementIds ?? {};
      const selected = nearSelected ? existing.filter((el) => selectedIds[el.id] === true) : [];
      let x = 100;
      let y = 60;
      if (selected.length > 0) {
        x = Math.min(...selected.map((el) => el.x));
        y = Math.min(...selected.map((el) => el.y)) - 54;
      }
      const badgeText = `Thread: ${label.slice(0, 48)}`;
      const added = convertToExcalidrawElements([
        {
          type: "rectangle",
          x,
          y,
          width: Math.max(180, Math.min(340, badgeText.length * 8.5 + 32)),
          height: 40,
          backgroundColor: "#d0bfff",
          strokeColor: "#6741d9",
          fillStyle: "solid",
          roundness: { type: 3 },
          link: `kingscode://thread/${encodeURIComponent(threadId)}`,
          label: { text: badgeText, fontSize: 14 },
          customData: { linkedThreadId: threadId },
        },
      ] as unknown as NonNullable<Parameters<typeof convertToExcalidrawElements>[0]>);
      api.updateScene({ elements: [...existing, ...added], captureUpdate: CaptureUpdateAction.IMMEDIATELY });
    },
    loadBackgroundImage: ({ dataUrl, mimeType, width, height }) => {
      const api = apiRef.current;
      if (!api) return;
      const fileId = `bg_${Date.now()}` as FileId;
      // One scale for both sides, so nothing is stretched.
      const scale = Math.min(1, 1_600 / Math.max(1, width, height));
      const safeWidth = Math.max(1, width * scale);
      const safeHeight = Math.max(1, height * scale);
      api.addFiles([
        {
          id: fileId,
          dataURL: dataUrl as DataURL,
          mimeType: toSupportedImageMime(mimeType),
          created: Date.now(),
        },
      ]);
      const imageEl = convertToExcalidrawElements([
        {
          type: "image",
          x: 40,
          y: 40,
          width: safeWidth,
          height: safeHeight,
          fileId,
          status: "saved",
          locked: true,
        },
      ] as unknown as NonNullable<Parameters<typeof convertToExcalidrawElements>[0]>);
      api.updateScene({ elements: imageEl });
      requestAnimationFrame(() => {
        api.scrollToContent(imageEl, { fitToContent: true });
      });
    },
  });

  useImperativeHandle(ref, buildHandle);

  useEffect(() => {
    const api = apiRef.current;
    if (!api) return;
    api.updateScene({ appState: { theme: resolvedTheme } });
  }, [resolvedTheme]);

  return (
    <div
      data-excalidraw-surface="true"
      className={cn("relative size-full min-h-0 flex-1 overflow-hidden", className)}
      onPointerDownCapture={(event) => {
        // Excalidraw cancels the press, so focus would stay in the composer and take its shortcuts.
        const root = event.currentTarget.querySelector<HTMLElement>(".excalidraw");
        if (root && !root.contains(document.activeElement)) root.focus({ preventScroll: true });
      }}
      onPaste={(event) => {
        // Keep clipboard paste events inside Excalidraw rather than bubbling to ChatComposer.
        event.stopPropagation();
      }}
    >
      <Excalidraw
        excalidrawAPI={(api) => {
          apiRef.current = api;
        }}
        initialData={
          initialScene
            ? {
                elements: normalizeElements(initialScene.elements),
                appState: {
                  ...(initialScene.appState as Partial<AppState> | undefined),
                  ...initialViewport,
                  theme: resolvedTheme,
                },
                files: (initialScene.files ?? {}) as BinaryFiles,
                scrollToContent: initialViewport === null,
              }
            : {
                appState: { theme: resolvedTheme },
              }
        }
        theme={resolvedTheme}
        viewModeEnabled={viewModeEnabled}
        zenModeEnabled={zenModeEnabled}
        autoFocus={autoFocus}
        validateEmbeddable={() => false}
        renderEmbeddable={() => null}
        UIOptions={{
          canvasActions: {
            export: false,
            loadScene: false,
            saveToActiveFile: false,
            saveAsImage: true,
            toggleTheme: false,
          },
        }}
        onLinkOpen={(element, event) => {
          const rawLink = element.link;
          if (!rawLink) return;
          const kcLink = parseKingsCodeBoardLink(rawLink);
          if (kcLink !== null) {
            event.preventDefault();
            onOpenKingsCodeLink?.(kcLink);
            return;
          }
          const safe = sanitizeExcalidrawLink(rawLink);
          if (safe === null) {
            event.preventDefault();
          }
        }}
        onChange={(elements, appState) => {
          // Excalidraw reports every state change, and none before the initial scene has loaded.
          const signature = sceneSignature(elements, appState.viewBackgroundColor);
          const previous = signatureRef.current;
          signatureRef.current = signature;
          if (previous === null) {
            if (initialViewport === null && elements.length > 0) {
              requestAnimationFrame(() =>
                apiRef.current?.scrollToContent(undefined, { fitToContent: true }),
              );
            }
            onReady?.(buildHandle());
          } else if (previous !== signature) onSceneChange?.();
          const rawElements = elements as unknown as ReadonlyArray<ExcalidrawRawElement>;
          if (onSelectionChange) {
            const selectedIds = appState.selectedElementIds ?? {};
            const keys = Object.keys(selectedIds)
              .filter((id) => selectedIds[id] === true)
              .sort();
            const sig = keys.join(",");
            if (sig !== lastSelectionSigRef.current) {
              lastSelectionSigRef.current = sig;
              const selected = rawElements.filter(
                (el) => el.isDeleted !== true && selectedIds[el.id] === true,
              );
              onSelectionChange(selected);
            }
          }
        }}
      >
        <MainMenu>
          <MainMenu.DefaultItems.Export />
          <MainMenu.DefaultItems.SaveAsImage />
          <MainMenu.DefaultItems.ClearCanvas />
          <MainMenu.DefaultItems.ChangeCanvasBackground />
        </MainMenu>
      </Excalidraw>
    </div>
  );
}
