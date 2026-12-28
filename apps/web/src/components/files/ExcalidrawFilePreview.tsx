import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@kingscode/contracts";
import {
  parseExcalidrawScene,
  summarizeExcalidrawScene,
  type ExcalidrawRawElement,
  type ExcalidrawSceneFile,
} from "@kingscode/shared/excalidraw";
import { T, useGT } from "gt-react";
import {
  DownloadIcon,
  ImageIcon,
  LayoutDashboardIcon,
  PaperclipIcon,
  SaveIcon,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import {
  readComposerDraftPrompt,
  useComposerDraftStore,
  type ComposerImageAttachment,
  type DraftId,
} from "~/composerDraftStore";
import { randomUUID } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useRightPanelStore } from "~/rightPanelStore";
import type { ExcalidrawSurfaceHandle } from "../excalidraw/ExcalidrawSurface";
import { ExcalidrawSurfaceLazy } from "../excalidraw/ExcalidrawSurfaceLazy";
import { openKingsCodeBoardLink } from "../excalidraw/kingscodeBoardLinks";
import { BoardLinkPopover } from "../excalidraw/BoardLinkPopover";
import { FileSurfaceFailure } from "./fileSurfaceChrome";

export function ExcalidrawFilePreview(props: {
  readonly text: string;
  readonly name: string;
  readonly truncated?: boolean;
  readonly readOnly?: boolean;
  readonly environmentId?: EnvironmentId;
  readonly projectId?: ProjectId | undefined;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly composerDraftTarget?: ScopedThreadRef | DraftId | undefined;
  readonly onSaveText?: ((nextText: string) => void) | undefined;
  readonly onAttachSketch?: (input: {
    readonly pngFile: File;
    readonly previewUrl: string;
    readonly scene: ExcalidrawSceneFile;
    readonly summary: string;
    readonly title: string;
  }) => void;
}) {
  const gt = useGT();
  const surfaceRef = useRef<ExcalidrawSurfaceHandle | null>(null);
  const [dirty, setDirty] = useState(false);
  const [selectedCount, setSelectedCount] = useState(0);
  const lastSavedSigRef = useRef<string | null>(null);
  const createBoard = useAtomCommand(serverEnvironment.createBoard, { reportFailure: false });

  // P0 guard: never allow editing a workspace file truncated at the 2 MiB read cap.
  if (props.truncated) {
    return (
      <FileSurfaceFailure
        message={gt(
          "This `.excalidraw` file exceeds the 2 MiB inline editor limit and was truncated during workspace read. Open it in an external editor to avoid data loss.",
        )}
      />
    );
  }

  const parsed = useMemo(() => parseExcalidrawScene(props.text), [props.text]);
  if (!parsed.ok) {
    return (
      <FileSurfaceFailure
        message={gt("Invalid Excalidraw file: {error}", { error: parsed.error })}
      />
    );
  }

  const canEdit = !props.readOnly && Boolean(props.onSaveText);

  const handleSave = () => {
    const surface = surfaceRef.current;
    if (!surface || !props.onSaveText) return;
    const scene = surface.getSceneJson();
    const serialized = `${JSON.stringify(scene, null, 2)}\n`;
    lastSavedSigRef.current = `${scene.elements.length}`;
    props.onSaveText(serialized);
    setDirty(false);
  };

  const handleExportPng = async () => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const blob = await surface.exportPng();
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${props.name.replace(/\.excalidraw(?:\.json)?$/i, "")}.png`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportSvg = async () => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const svg = await surface.exportSvg({ embedScene: true });
    if (!svg) return;
    const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${props.name.replace(/\.excalidraw(?:\.json)?$/i, "")}.excalidraw.svg`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleAttach = async () => {
    const surface = surfaceRef.current;
    if (!surface || (!props.onAttachSketch && !props.composerDraftTarget)) return;
    const selected = surface.getSelectedElements();
    const selectedOnly = selected.length > 0;
    const blob = await surface.exportPng({ selectedOnly });
    if (!blob) {
      toastManager.add({ type: "info", title: gt("Canvas is empty") });
      return;
    }
    const scene = surface.getSceneJson();
    const targetElements: ReadonlyArray<ExcalidrawRawElement> = selectedOnly
      ? selected
      : scene.elements;
    const summary = summarizeExcalidrawScene(targetElements, { title: props.name });
    const pngFile = new File(
      [blob],
      `${props.name.replace(/\.excalidraw(?:\.json)?$/i, "")}.png`,
      { type: "image/png" },
    );
    const previewUrl = URL.createObjectURL(blob);
    if (props.onAttachSketch) {
      props.onAttachSketch({ pngFile, previewUrl, scene, summary, title: props.name });
    } else if (props.composerDraftTarget) {
      const store = useComposerDraftStore.getState();
      const image: ComposerImageAttachment = {
        type: "image",
        id: randomUUID(),
        name: pngFile.name,
        mimeType: "image/png",
        sizeBytes: pngFile.size,
        previewUrl,
        file: pngFile,
      };
      store.addImages(props.composerDraftTarget, [image], { allowDuplicates: true });
      const existing = (readComposerDraftPrompt(props.composerDraftTarget) ?? "").trim();
      store.setPrompt(
        props.composerDraftTarget,
        existing.length > 0 ? `${existing}\n\n${summary}` : summary,
      );
      toastManager.add({ type: "success", title: gt("Attached diagram to composer") });
    }
  };

  const handleCopyAsBoard = async () => {
    const surface = surfaceRef.current;
    if (!surface || !props.environmentId || !props.projectId || !props.threadRef) return;
    const scene = surface.getSceneJson();
    const res = await createBoard({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        threadId: props.threadRef.threadId,
        title: props.name.replace(/\.excalidraw(?:\.json)?$/i, ""),
        sourceKind: "scratchpad",
        sceneJson: scene,
      },
    });
    if (res._tag === "Success") {
      useRightPanelStore.getState().openBoard(props.threadRef, {
        boardId: res.value.board.id,
        projectId: res.value.board.projectId,
        title: res.value.board.title,
      });
      toastManager.add({
        type: "success",
        title: gt("Copied to a KingsCode Board"),
      });
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border bg-card/60 px-2.5 py-1.5">
        <div className="flex items-center gap-1.5">
          {canEdit ? (
            <Button size="xs" variant={dirty ? "default" : "ghost"} disabled={!dirty} onClick={handleSave}>
              <SaveIcon className="size-3.5" />
              <T>Save</T>
            </Button>
          ) : null}
          {canEdit ? (
            <BoardLinkPopover
              disabled={!canEdit}
              selectedCount={selectedCount}
              onApplyLink={(link) => {
                const count = surfaceRef.current?.setSelectedElementsLink(link) ?? 0;
                if (count > 0) setDirty(true);
              }}
            />
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          {props.onAttachSketch || props.composerDraftTarget ? (
            <Button size="xs" variant="ghost" onClick={() => void handleAttach()}>
              <PaperclipIcon className="size-3.5" />
              {selectedCount > 0 ? <T>Attach selection</T> : <T>Attach to chat</T>}
            </Button>
          ) : null}
          {props.environmentId && props.projectId && props.threadRef ? (
            <Button size="xs" variant="ghost" onClick={() => void handleCopyAsBoard()}>
              <LayoutDashboardIcon className="size-3.5" />
              <T>Copy as Board</T>
            </Button>
          ) : null}
          <Button size="xs" variant="ghost" onClick={() => void handleExportPng()} title={gt("Download PNG")}>
            <ImageIcon className="size-3.5" />
            <span className="hidden md:inline">PNG</span>
          </Button>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => void handleExportSvg()}
            title={gt("Download editable .excalidraw.svg")}
          >
            <DownloadIcon className="size-3.5" />
            <span className="hidden md:inline">SVG</span>
          </Button>
        </div>
      </div>
      <ExcalidrawSurfaceLazy
        ref={surfaceRef}
        initialScene={parsed.scene}
        viewModeEnabled={!canEdit}
        onSceneChange={() => {
          if (canEdit) setDirty(true);
        }}
        onSelectionChange={(els) => setSelectedCount(els.length)}
        onOpenKingsCodeLink={
          props.threadRef
            ? (link) => {
                if (props.threadRef) {
                  openKingsCodeBoardLink(link, {
                    threadRef: props.threadRef,
                    projectId: props.projectId,
                  });
                }
              }
            : undefined
        }
      />
    </div>
  );
}
