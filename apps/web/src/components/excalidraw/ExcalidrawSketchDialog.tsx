import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@kingscode/contracts";
import { summarizeExcalidrawScene, type ExcalidrawSceneFile } from "@kingscode/shared/excalidraw";
import { T, useGT } from "gt-react";
import { SquaresFourIcon, PaperclipIcon, PencilSimpleIcon, XIcon } from "@phosphor-icons/react";
import { useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Dialog, DialogPopup } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { toastManager } from "~/components/ui/toast";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  closeExcalidrawSketchDialog,
  sketchDialogAtom,
  type SketchAttachHandler,
  type SketchAttachResult,
} from "./excalidrawSketchBus";
import type { ExcalidrawSurfaceHandle } from "./ExcalidrawSurface";
import { ExcalidrawSurfaceLazy } from "./ExcalidrawSurfaceLazy";
import { openKingsCodeBoardLink } from "./kingscodeBoardLinks";
import { useOpenDraft } from "./useOpenDraft";

export function ExcalidrawSketchDialogHost(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | undefined;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly boardsSupported?: boolean;
  readonly onAttachToComposer: SketchAttachHandler;
}) {
  const request = useAtomValue(sketchDialogAtom);
  const gt = useGT();
  const openDraft = useOpenDraft();
  const surfaceRef = useRef<ExcalidrawSurfaceHandle | null>(null);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const createBoard = useAtomCommand(serverEnvironment.createBoard, { reportFailure: false });
  const lastKeyRef = useRef<number | null>(null);

  if (request !== null && lastKeyRef.current !== request.key) {
    lastKeyRef.current = request.key;
    const defaultTitle =
      request.title ??
      (request.mode === "annotate"
        ? request.backgroundImage?.name
          ? gt("Annotated {name}", { name: request.backgroundImage.name })
          : gt("Annotated screenshot")
        : gt("Sketch"));
    if (title !== defaultTitle) setTitle(defaultTitle);
  }

  if (request === null) return null;

  const effectiveTitle = title.trim() || gt("Sketch");

  const handleAttach = async () => {
    const surface = surfaceRef.current;
    if (!surface || busy) return;
    setBusy(true);
    try {
      const pngBlob = await surface.exportPng();
      if (!pngBlob) {
        toastManager.add({
          type: "info",
          title: gt("Canvas is empty"),
          description: gt("Draw something on the canvas before attaching."),
        });
        return;
      }
      const scene: ExcalidrawSceneFile = surface.getSceneJson();
      const summary = summarizeExcalidrawScene(scene.elements, { title: effectiveTitle });
      const safeName = `${effectiveTitle.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-|-$/g, "") || "sketch"}.png`;
      const pngFile = new File([pngBlob], safeName, { type: "image/png" });
      const previewUrl = URL.createObjectURL(pngBlob);
      const attachResult: SketchAttachResult = {
        pngFile,
        previewUrl,
        scene,
        summary,
        title: effectiveTitle,
        ...(request.editingAttachmentId ? { editingAttachmentId: request.editingAttachmentId } : {}),
      };
      const attached = (request.onAttach ?? props.onAttachToComposer)(attachResult);
      if (attached) closeExcalidrawSketchDialog(request.key);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("Could not export sketch"),
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveAsBoard = async () => {
    const surface = surfaceRef.current;
    if (!surface || !props.projectId || !props.threadRef || busy) return;
    setBusy(true);
    try {
      const scene = surface.getSceneJson();
      const res = await createBoard({
        environmentId: props.environmentId,
        input: {
          projectId: props.projectId,
          threadId: props.threadRef.threadId,
          title: effectiveTitle,
          sourceKind: "sketch",
          sceneJson: scene,
        },
      });
      if (res._tag === "Success") {
        useRightPanelStore.getState().openBoard(props.threadRef, {
          boardId: res.value.board.id,
          projectId: res.value.board.projectId,
          title: res.value.board.title,
        });
        closeExcalidrawSketchDialog(request.key);
      } else {
        toastManager.add({
          type: "error",
          title: gt("Could not save board"),
        });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(nextOpen, { reason }) => {
        // Escape finishes text or clears a selection in Excalidraw; neither it nor a stray
        // outside click may discard an unsaved sketch.
        if (nextOpen || busy || reason === "escape-key" || reason === "outside-press") return;
        closeExcalidrawSketchDialog();
      }}
    >
      <DialogPopup
        showCloseButton={false}
        // The canvas takes focus itself, so its single-key shortcuts never land in the title field.
        initialFocus={false}
        className="flex h-[86vh] w-[92vw] max-w-[1400px] flex-col gap-0 overflow-hidden p-0"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <PencilSimpleIcon className="size-4 shrink-0 text-muted-foreground" />
            <Input
              size="sm"
              className="max-w-xs"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={gt("Sketch title")}
            />
          </div>
          <div className="flex items-center gap-2">
            {props.boardsSupported && props.projectId && props.threadRef ? (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void handleSaveAsBoard()}>
                <SquaresFourIcon className="size-3.5" />
                <T>Save as Board</T>
              </Button>
            ) : null}
            <Button size="sm" disabled={busy} onClick={() => void handleAttach()}>
              <PaperclipIcon className="size-3.5" />
              {request.editingAttachmentId ? <T>Update sketch</T> : <T>Attach to prompt</T>}
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt("Close")}
              disabled={busy}
              onClick={() => closeExcalidrawSketchDialog()}
            >
              <XIcon className="size-4" />
            </Button>
          </div>
        </div>
        {/* What is being attached or saved must not change underneath it. */}
        <div className="relative flex min-h-0 flex-1 flex-col" inert={busy}>
          <ExcalidrawSurfaceLazy
            key={request.key}
            ref={surfaceRef}
            autoFocus
            initialScene={request.initialScene ?? null}
            onReady={(handle) => {
              if (request.backgroundImage && !request.initialScene) {
                handle.loadBackgroundImage(request.backgroundImage);
              }
            }}
            onOpenKingsCodeLink={
              props.threadRef
                ? (link) => {
                    if (props.threadRef) {
                      openKingsCodeBoardLink(link, {
                        threadRef: props.threadRef,
                        projectId: props.projectId,
                        onOpenDraft: (draftId) => {
                          closeExcalidrawSketchDialog(request.key);
                          openDraft(draftId);
                        },
                      });
                    }
                  }
                : undefined
            }
          />
        </div>
      </DialogPopup>
    </Dialog>
  );
}
