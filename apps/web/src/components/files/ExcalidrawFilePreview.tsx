import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
} from "@kingscode/contracts";
import {
  parseExcalidrawScene,
  summarizeExcalidrawScene,
  type ExcalidrawRawElement,
  type ExcalidrawSceneFile,
} from "@kingscode/shared/excalidraw";
import { T, useGT } from "gt-react";
import {
  DownloadSimpleIcon,
  ImageIcon,
  SquaresFourIcon,
  PaperclipIcon,
} from "@phosphor-icons/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import {
  readComposerDraftPrompt,
  useComposerDraftStore,
  type ComposerImageAttachment,
  type DraftId,
} from "~/composerDraftStore";
import { randomUUID } from "~/lib/utils";
import { useEnvironment } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useRightPanelStore } from "~/rightPanelStore";
import type { ExcalidrawSurfaceHandle } from "../excalidraw/ExcalidrawSurface";
import { ExcalidrawSurfaceLazy } from "../excalidraw/ExcalidrawSurfaceLazy";
import { openKingsCodeBoardLink } from "../excalidraw/kingscodeBoardLinks";
import { useOpenDraft } from "../excalidraw/useOpenDraft";
import { BoardLinkPopover } from "../excalidraw/BoardLinkPopover";
import { type FilePendingListener, useFileSaveSession } from "./fileSaveSessions";
import { FileSurfaceFailure } from "./fileSurfaceChrome";

const AUTOSAVE_DELAY_MS = 600;

/** Keeps the file's save session open while its canvas is, or edits would be dropped. */
export function EditableExcalidrawFile({
  cwd,
  relativePath,
  onPendingChange,
  ...props
}: Parameters<typeof ExcalidrawFilePreview>[0] & {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
  readonly onPendingChange: FilePendingListener;
}) {
  useFileSaveSession({ environmentId: props.environmentId, cwd, relativePath }, onPendingChange);
  return <ExcalidrawFilePreview {...props} />;
}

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
  const openDraft = useOpenDraft();
  const surfaceRef = useRef<ExcalidrawSurfaceHandle | null>(null);
  const baseName = (props.name.split("/").at(-1) ?? props.name).replace(
    /\.excalidraw(?:\.json)?$/i,
    "",
  );
  const [selectedCount, setSelectedCount] = useState(0);
  const boardsSupported =
    useEnvironment(props.environmentId ?? null)?.serverConfig?.environment.capabilities.boards ===
    true;
  const createBoard = useAtomCommand(serverEnvironment.createBoard, { reportFailure: false });

  // The canvas keeps its own state, so it remounts only for text it did not write itself.
  const [canvas, setCanvas] = useState({ key: 0, text: props.text });
  const lastTextRef = useRef(props.text);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (props.text === lastTextRef.current || saveTimerRef.current !== null) return;
    lastTextRef.current = props.text;
    setCanvas((current) => ({ key: current.key + 1, text: props.text }));
  }, [props.text]);

  const parsed = parseExcalidrawScene(canvas.text);
  const canEdit =
    !props.readOnly && props.onSaveText !== undefined && parsed.ok && !parsed.lossy;

  const saveNow = () => {
    if (saveTimerRef.current === null) return;
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    const surface = surfaceRef.current;
    if (!surface) return;
    const text = `${JSON.stringify(surface.getSceneJson(), null, 2)}\n`;
    lastTextRef.current = text;
    props.onSaveText?.(text);
  };
  const scheduleSave = () => {
    if (saveTimerRef.current !== null) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(saveNow, AUTOSAVE_DELAY_MS);
  };
  const saveNowRef = useRef(saveNow);
  useLayoutEffect(() => {
    saveNowRef.current = saveNow;
  });
  // A layout cleanup still sees the canvas, so closing the tab keeps the last strokes.
  useLayoutEffect(() => () => saveNowRef.current(), []);

  // A truncated read is not the whole file; saving it would cut the rest off.
  if (props.truncated) {
    return (
      <FileSurfaceFailure
        message={gt(
          "This drawing is larger than 2 MB, so KingsCode can't open it on the canvas. Open it in another editor.",
        )}
      />
    );
  }
  if (!parsed.ok) {
    return (
      <FileSurfaceFailure
        message={gt("Invalid Excalidraw file: {error}", { error: parsed.error })}
      />
    );
  }

  const handleExportPng = async () => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const blob = await surface.exportPng();
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${baseName}.png`;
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
    a.download = `${baseName}.excalidraw.svg`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleAttach = async () => {
    const surface = surfaceRef.current;
    if (!surface || (!props.onAttachSketch && !props.composerDraftTarget)) return;
    const selected = surface.getSelectedElements();
    const selectedOnly = selected.length > 0;
    // Read before the export, so the text describes the same drawing as the image.
    const scene = surface.getSceneJson();
    const blob = await surface.exportPng({ selectedOnly });
    if (!blob) {
      toastManager.add({ type: "info", title: gt("Canvas is empty") });
      return;
    }
    const targetElements: ReadonlyArray<ExcalidrawRawElement> = selectedOnly
      ? selected
      : scene.elements;
    const summary = summarizeExcalidrawScene(targetElements, { title: props.name });
    const pngFile = new File(
      [blob],
      `${baseName}.png`,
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
      const accepted = store.addImages(props.composerDraftTarget, [image], {
        allowDuplicates: true,
      });
      if (accepted.length === 0) {
        toastManager.add({
          type: "error",
          title: gt("Could not attach diagram"),
          description: gt("You can attach up to {count} files per message.", {
            count: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
          }),
        });
        return;
      }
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
        title: baseName,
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
    } else {
      toastManager.add({ type: "error", title: gt("Could not copy to a board") });
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border bg-card/60 px-2.5 py-1.5">
        <div className="flex items-center gap-1.5">
          {canEdit ? (
            <BoardLinkPopover
              disabled={!canEdit}
              selectedCount={selectedCount}
              onApplyLink={(link) => {
                surfaceRef.current?.setSelectedElementsLink(link);
              }}
            />
          ) : null}
          {parsed.lossy && !props.readOnly ? (
            <span className="text-muted-foreground text-xs">
              <T>Read-only: this file has web embeds or links KingsCode can't keep.</T>
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          {props.onAttachSketch || props.composerDraftTarget ? (
            <Button size="xs" variant="ghost" onClick={() => void handleAttach()}>
              <PaperclipIcon className="size-3.5" />
              {selectedCount > 0 ? <T>Attach selection</T> : <T>Attach to chat</T>}
            </Button>
          ) : null}
          {boardsSupported && props.projectId && props.threadRef ? (
            <Button size="xs" variant="ghost" onClick={() => void handleCopyAsBoard()}>
              <SquaresFourIcon className="size-3.5" />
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
            <DownloadSimpleIcon className="size-3.5" />
            <span className="hidden md:inline">SVG</span>
          </Button>
        </div>
      </div>
      <ExcalidrawSurfaceLazy
        key={canvas.key}
        ref={surfaceRef}
        initialScene={parsed.scene}
        viewModeEnabled={!canEdit}
        onSceneChange={() => {
          if (canEdit) scheduleSave();
        }}
        onSelectionChange={(els) => setSelectedCount(els.length)}
        onOpenKingsCodeLink={
          props.threadRef
            ? (link) => {
                if (props.threadRef) {
                  openKingsCodeBoardLink(link, {
                    threadRef: props.threadRef,
                    projectId: props.projectId,
                    onOpenDraft: openDraft,
                  });
                }
              }
            : undefined
        }
      />
    </div>
  );
}
