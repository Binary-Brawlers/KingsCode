import "@excalidraw/excalidraw/index.css";

import {
  convertToExcalidrawElements,
  Excalidraw,
  exportToBlob,
  exportToSvg,
  MainMenu,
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

export interface ExcalidrawSurfaceHandle {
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
  readonly appendLinkedFileNode: (relativePath: string, label?: string) => void;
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
  readonly viewModeEnabled?: boolean;
  readonly zenModeEnabled?: boolean;
  readonly autoFocus?: boolean;
  readonly className?: string;
  readonly onSceneChange?: (
    elements: ReadonlyArray<ExcalidrawRawElement>,
    appState: Record<string, unknown>,
    files: Record<string, unknown>,
  ) => void;
  readonly onSelectionChange?: (selectedElements: ReadonlyArray<ExcalidrawRawElement>) => void;
  readonly onOpenKingsCodeLink?: ((link: KingsCodeBoardLink) => void) | undefined;
  readonly onReady?: ((handle: ExcalidrawSurfaceHandle) => void) | undefined;
}

const MAX_EXCALIDRAW_EXPORT_DIM = 2_400;

function toSupportedImageMime(
  mimeType: string,
): "image/png" | "image/jpeg" | "image/webp" | "image/gif" {
  const lower = mimeType.toLowerCase();
  if (lower === "image/jpeg" || lower === "image/jpg") return "image/jpeg";
  if (lower === "image/webp") return "image/webp";
  if (lower === "image/gif") return "image/gif";
  return "image/png";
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
  const readySignaledRef = useRef(false);

  const buildHandle = (): ExcalidrawSurfaceHandle => ({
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
      const selectedIds = api.getAppState().selectedElementIds ?? {};
      return (api.getSceneElements() as unknown as ReadonlyArray<ExcalidrawRawElement>).filter(
        (el) => el.isDeleted !== true && selectedIds[el.id] === true,
      );
    },
    exportPng: async (options) => {
      const api = apiRef.current;
      if (!api) return null;
      const all = api.getSceneElements().filter((el) => !el.isDeleted);
      const selectedIds = api.getAppState().selectedElementIds ?? {};
      const target = options?.selectedOnly
        ? all.filter((el) => selectedIds[el.id] === true)
        : all;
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
      const all = api.getSceneElements().filter((el) => !el.isDeleted);
      const selectedIds = api.getAppState().selectedElementIds ?? {};
      const target = options?.selectedOnly
        ? all.filter((el) => selectedIds[el.id] === true)
        : all;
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
      const converted = convertToExcalidrawElements(
        skeletons as unknown as Parameters<typeof convertToExcalidrawElements>[0],
      );
      api.updateScene({
        elements: converted,
      });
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
          return { ...el, link: safeLink };
        }
        return el;
      });
      if (updatedCount > 0) {
        api.updateScene({ elements: nextElements });
      }
      return updatedCount;
    },
    appendLinkedFileNode: (relativePath, label) => {
      const api = apiRef.current;
      if (!api) return;
      const fileLink = formatKingsCodeFileLink(relativePath);
      if (!fileLink) return;
      const display = label || relativePath.split("/").at(-1) || relativePath;
      const existing = api.getSceneElements().filter((el) => !el.isDeleted);
      const offset = existing.length * 16;
      const skeleton = {
        type: "rectangle",
        x: 120 + (offset % 240),
        y: 120 + (offset % 180),
        width: Math.max(190, Math.min(320, display.length * 9 + 44)),
        height: 74,
        backgroundColor: "#e7f5ff",
        strokeColor: "#1971c2",
        fillStyle: "solid",
        roundness: { type: 3 },
        link: fileLink,
        label: { text: display, fontSize: 16 },
        customData: { linkedFile: relativePath, label: display },
      };
      const added = convertToExcalidrawElements([
        skeleton,
      ] as unknown as NonNullable<Parameters<typeof convertToExcalidrawElements>[0]>);
      api.updateScene({ elements: [...existing, ...added] });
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
      api.updateScene({ elements: [...existing, ...added] });
    },
    loadBackgroundImage: ({ dataUrl, mimeType, width, height }) => {
      const api = apiRef.current;
      if (!api) return;
      const fileId = `bg_${Date.now()}` as FileId;
      const safeWidth = Math.max(100, Math.min(1_600, width));
      const scale = safeWidth / Math.max(1, width);
      const safeHeight = Math.max(80, Math.round(height * scale));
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
      onPaste={(event) => {
        // Keep clipboard paste events inside Excalidraw rather than bubbling to ChatComposer.
        event.stopPropagation();
      }}
    >
      <Excalidraw
        excalidrawAPI={(api) => {
          apiRef.current = api;
          if (!readySignaledRef.current) {
            readySignaledRef.current = true;
            onReady?.(buildHandle());
          }
        }}
        initialData={
          initialScene
            ? {
                elements: initialScene.elements as unknown as ExcalidrawElement[],
                appState: {
                  ...(initialScene.appState as Partial<AppState> | undefined),
                  theme: resolvedTheme,
                },
                files: (initialScene.files ?? {}) as BinaryFiles,
                scrollToContent: true,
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
        onChange={(elements, appState, files) => {
          const rawElements = elements as unknown as ReadonlyArray<ExcalidrawRawElement>;
          onSceneChange?.(
            rawElements,
            appState as unknown as Record<string, unknown>,
            files as unknown as Record<string, unknown>,
          );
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
