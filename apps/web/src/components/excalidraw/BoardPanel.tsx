import { useAtomValue } from "@effect/atom-react";
import { resolveAssetUrl } from "@kingscode/client-runtime/state/assets";
import type {
  BoardDetail,
  BoardSummary,
  EnvironmentId,
  ProjectId,
  ScopedThreadRef,
} from "@kingscode/contracts";
import {
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
} from "@kingscode/contracts";
import {
  diffExcalidrawScenes,
  parseExcalidrawScene,
  parseKingsCodeBoardLink,
  summarizeExcalidrawScene,
  type ExcalidrawRawElement,
  type ExcalidrawSceneFile,
} from "@kingscode/shared/excalidraw";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import {
  WarningIcon,
  CheckIcon,
  CaretDownIcon,
  CopyIcon,
  DownloadSimpleIcon,
  ExportIcon,
  FolderPlusIcon,
  GitBranchIcon,
  ImageIcon,
  PaperclipIcon,
  PencilSimpleIcon,
  PlusIcon,
  ArrowCounterClockwiseIcon,
  FloppyDiskIcon,
  PaperPlaneTiltIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { COMPOSER_MENTION_DRAG_TYPE } from "~/components/chat/composerMentionDrag";
import { useMediaElementSrc } from "~/components/media/connectMedia";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { readLocalApi } from "~/localApi";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useRightPanelStore } from "~/rightPanelStore";
import { BoardLinkPopover, type BoardLinkThreadOption } from "./BoardLinkPopover";
import type { ExcalidrawSurfaceHandle, SurfaceViewport } from "./ExcalidrawSurface";
import { ExcalidrawSurfaceLazy } from "./ExcalidrawSurfaceLazy";
import type { SketchAttachHandler } from "./excalidrawSketchBus";
import { openKingsCodeBoardLink } from "./kingscodeBoardLinks";
import { useOpenDraft } from "./useOpenDraft";

export interface BoardStartThreadPayload {
  readonly title: string;
  readonly pngFile: File;
  readonly previewUrl: string;
  readonly summary: string;
  readonly referencedFiles: ReadonlyArray<string>;
  readonly boardId: string;
  readonly onThreadCreated?: (threadId: string) => void;
}

export interface BoardPanelProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadRef: ScopedThreadRef;
  readonly boardId: string | null;
  readonly cwd?: string | undefined;
  readonly projectThreads?: ReadonlyArray<BoardLinkThreadOption>;
  readonly onAttachToComposer?: SketchAttachHandler;
  readonly onStartThreadFromSelection?: (payload: BoardStartThreadPayload) => Promise<string | null> | void;
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function parseDroppedWorkspacePaths(raw: string): string[] {
  const results: string[] = [];
  for (const match of raw.matchAll(/@(?:"([^"]+)"|'([^']+)'|(\S+))/g)) {
    const path = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (path.length > 0) results.push(path);
  }
  return results;
}

const AUTOSAVE_DELAY_MS = 1_600;

type SaveResult =
  | { readonly kind: "saved"; readonly board: BoardSummary }
  | { readonly kind: "conflict" | "failed" };

export function BoardPanel({
  environmentId,
  projectId,
  threadRef,
  boardId: requestedBoardId,
  cwd,
  projectThreads,
  onAttachToComposer,
  onStartThreadFromSelection,
}: BoardPanelProps) {
  const gt = useGT();
  const openDraft = useOpenDraft();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);

  const listBoards = useAtomCommand(serverEnvironment.listBoards, { reportFailure: false });
  const getBoard = useAtomCommand(serverEnvironment.getBoard, { reportFailure: false });
  const createBoard = useAtomCommand(serverEnvironment.createBoard, { reportFailure: false });
  const updateBoard = useAtomCommand(serverEnvironment.updateBoard, { reportFailure: false });
  const setBoardPreview = useAtomCommand(serverEnvironment.setBoardPreview, { reportFailure: false });
  const revertBaseline = useAtomCommand(serverEnvironment.revertBoardToAgentBaseline, {
    reportFailure: false,
  });
  const deleteBoard = useAtomCommand(serverEnvironment.deleteBoard, { reportFailure: false });
  const getPreviewUrl = useAtomCommand(serverEnvironment.getBoardPreviewUrl, {
    reportFailure: false,
  });
  const exportBoardFile = useAtomCommand(serverEnvironment.exportBoardFile, {
    reportFailure: false,
  });

  // Live TopicEvent subscription (`boards.subscribe`) for real-time sync & reconnect invalidation.
  const liveEventResult = useAtomValue(serverEnvironment.boardsLive({ environmentId, input: {} }));
  const liveEvent = AsyncResult.isSuccess(liveEventResult) ? liveEventResult.value : null;

  const surfaceRef = useRef<ExcalidrawSurfaceHandle | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [boards, setBoards] = useState<ReadonlyArray<BoardSummary>>([]);
  const activeBoardId = requestedBoardId;
  const [detail, setDetail] = useState<BoardDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [conflictRevision, setConflictRevision] = useState<number | null>(null);
  const [selectedCount, setSelectedCount] = useState(0);
  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState("");
  const renamingRef = useRef(false);
  const [narrowPreviewOnly, setNarrowPreviewOnly] = useState(false);
  const [previewRawUrl, setPreviewRawUrl] = useState<string | null>(null);
  const [canvasKey, setCanvasKey] = useState(0);
  const [viewport, setViewport] = useState<SurfaceViewport | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [undrawable, setUndrawable] = useState(false);
  /** The user asked for the server's version, so anything drawn meanwhile would be lost. */
  const [replacing, setReplacing] = useState(false);
  const dirtyRef = useRef(false);
  /** Counts edits, so a save knows whether more were made while it ran. */
  const editCountRef = useRef(0);
  const conflictRef = useRef<number | null>(null);
  const savePromiseRef = useRef<Promise<SaveResult> | null>(null);
  /** The newest revision announced while a save was running. */
  const announcedRevisionRef = useRef(0);
  const deletedRef = useRef(false);
  const detailRef = useRef<BoardDetail | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const materializedRevRef = useRef<string | null>(null);
  /** The agent's diagram as drawn here, until the server has it. */
  const unsavedSpecSceneRef = useRef<ExcalidrawSceneFile | null>(null);

  const updateDetail = (next: BoardDetail | null) => {
    detailRef.current = next;
    setDetail(next);
  };
  const markDirty = (next: boolean) => {
    dirtyRef.current = next;
    if (next) {
      editCountRef.current += 1;
      // A preview image that arrives late must not take the place of a canvas in use.
      setNarrowPreviewOnly(false);
    }
    setDirty(next);
  };
  const markConflict = (revision: number | null) => {
    conflictRef.current = revision;
    setConflictRevision(revision);
  };
  const surfaceId = `board:${requestedBoardId ?? "new"}`;
  /** Shows another board in this tab. */
  const showBoard = (board: BoardSummary) =>
    useRightPanelStore.getState().openBoard(threadRef, {
      boardId: board.id,
      projectId: board.projectId,
      title: board.title,
      replaceSurfaceId: surfaceId,
    });

  const previewImgSrc = useMediaElementSrc(previewRawUrl);

  // A phone starts on the image; the canvas toolbar needs more room than that.
  useEffect(() => {
    const width = containerRef.current?.clientWidth ?? 0;
    if (width > 0 && width < 460 && window.matchMedia("(pointer: coarse)").matches) {
      setNarrowPreviewOnly(true);
    }
  }, []);

  const refreshBoardList = async (): Promise<ReadonlyArray<BoardSummary>> => {
    const res = await listBoards({
      environmentId,
      input: { projectId },
    });
    if (res._tag === "Success") {
      setBoards(res.value.boards);
      return res.value.boards;
    }
    return boards;
  };

  const refreshPreview = async (id: string) => {
    if (!httpBaseUrl) return;
    const res = await getPreviewUrl({ environmentId, input: { boardId: id } });
    if (res._tag !== "Success") return;
    const full = resolveAssetUrl(httpBaseUrl, res.value.relativeUrl);
    if (full) setPreviewRawUrl(full);
  };

  /** Shows the server's version. Drops local edits unless `keepEdits`, which reports a conflict. */
  const loadBoardDetail = async (id: string, keepEdits = false) => {
    const editCount = editCountRef.current;
    setLoading(true);
    if (!keepEdits) setReplacing(true);
    try {
      const res = await getBoard({
        environmentId,
        input: { boardId: id, includeBaseline: true },
      });
      setLoadFailed(res._tag !== "Success");
      if (res._tag !== "Success") return;
      const next = res.value.detail;
      const current = detailRef.current?.board;
      // Two loads can finish out of order.
      if (current?.id === id && next.board.revision < current.revision) return;
      if (keepEdits && editCountRef.current !== editCount) {
        // Drawn on while the newer version was loading.
        markConflict(next.board.revision);
        return;
      }
      const shown = detailRef.current;
      const redraw =
        shown === null || dirtyRef.current || shown.board.revision !== next.board.revision;
      updateDetail(next);
      markDirty(false);
      markConflict(null);
      if (redraw) {
        materializedRevRef.current = null;
        unsavedSpecSceneRef.current = null;
        setUndrawable(false);
        setSelectedCount(0);
        // An update from elsewhere must not move what the user is looking at.
        setViewport(surfaceRef.current?.getViewport() ?? null);
        setCanvasKey((k) => k + 1);
      }
      if (next.board.hasPreview) void refreshPreview(id);
    } finally {
      setLoading(false);
      if (!keepEdits) setReplacing(false);
    }
  };

  /** Reacts to a revision this panel did not make. */
  const handleRemoteRevision = (id: string, revision: number) => {
    if (revision <= (detailRef.current?.board.revision ?? 0)) return;
    if (savePromiseRef.current !== null) {
      // Probably this panel's own save; the save settles it.
      announcedRevisionRef.current = Math.max(announcedRevisionRef.current, revision);
    } else if (dirtyRef.current) {
      markConflict(revision);
    } else {
      void loadBoardDetail(id, true);
    }
  };

  /** Only the latest event is kept, so the list also stands in for the ones it replaced. */
  const syncFromBoardList = async () => {
    const list = await refreshBoardList();
    const shownId = detailRef.current?.board.id;
    const listed = list.find((board) => board.id === shownId);
    if (listed) handleRemoteRevision(listed.id, listed.revision);
  };

  // Initial load of project boards & active board.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const list = await refreshBoardList();
      if (cancelled) return;
      if (activeBoardId !== null) {
        await loadBoardDetail(activeBoardId);
      } else if (list[0]) {
        showBoard(list[0]);
      } else {
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [environmentId, projectId, activeBoardId]);

  // Live TopicEvent sync (created / updated / deleted / resync).
  useEffect(() => {
    if (!liveEvent) return;
    if (liveEvent.kind === "resync") {
      void refreshBoardList();
      if (activeBoardId === null || detailRef.current === null) return;
      void getBoard({ environmentId, input: { boardId: activeBoardId } }).then((res) => {
        if (res._tag === "Success") {
          handleRemoteRevision(activeBoardId, res.value.detail.board.revision);
        }
      });
      return;
    }
    if (liveEvent.kind === "deleted") {
      void syncFromBoardList();
      if (liveEvent.projectId !== projectId) return;
      if (liveEvent.boardId === activeBoardId) {
        deletedRef.current = true;
        updateDetail(null);
      }
      return;
    }
    if (liveEvent.kind === "preview_updated") {
      if (liveEvent.boardId === activeBoardId) {
        void refreshPreview(liveEvent.boardId);
        // Only the latest event is kept, so this one may have replaced the update it followed.
        handleRemoteRevision(liveEvent.boardId, liveEvent.previewRevision);
      } else {
        void syncFromBoardList();
      }
      return;
    }
    void syncFromBoardList();
    if (liveEvent.board.projectId !== projectId) return;
    if (liveEvent.board.id === activeBoardId) {
      const shown = detailRef.current;
      if (shown !== null && shown.board.revision === liveEvent.board.revision) {
        updateDetail({ ...shown, board: liveEvent.board });
      } else {
        handleRemoteRevision(liveEvent.board.id, liveEvent.board.revision);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveEvent]);

  const uploadPreviewSnapshot = async (boardId: string, revision: number) => {
    if (!canOperate) return;
    const surface = surfaceRef.current;
    if (!surface) return;
    try {
      const blob = await surface.exportPng({ maxWidthOrHeight: 1_280 });
      if (!blob) return;
      const pngBase64 = await blobToBase64(blob);
      await setBoardPreview({
        environmentId,
        input: { boardId, previewRevision: revision, pngBase64 },
      });
    } catch {
      // Preview caching is best-effort.
    }
  };

  const saveScene = async (options: {
    readonly drawsSpec?: boolean;
    readonly overwriteRevision?: number;
    /** Defaults to what the canvas shows now. */
    readonly scene?: ExcalidrawSceneFile;
  }): Promise<SaveResult> => {
    const current = detailRef.current;
    const sceneJson = options.scene ?? surfaceRef.current?.getSceneJson();
    if (!current || !sceneJson || !canOperate || deletedRef.current) return { kind: "failed" };
    const boardId = current.board.id;
    const editCount = editCountRef.current;
    setSaving(true);
    try {
      const res = await updateBoard({
        environmentId,
        input: {
          boardId,
          expectedRevision: options.overwriteRevision ?? current.board.revision,
          sceneJson,
          ...(options.drawsSpec ? { clearPendingSpec: true } : {}),
        },
      });
      if (res._tag === "Success") {
        const { board } = res.value;
        const shown = detailRef.current ?? current;
        updateDetail({
          ...shown,
          board,
          sceneJson,
          ...(options.drawsSpec
            ? { pendingSpecJson: null, pendingSpecRevision: 0, agentBaselineJson: sceneJson }
            : {}),
        });
        markConflict(null);
        if (options.drawsSpec || options.overwriteRevision !== undefined) {
          unsavedSpecSceneRef.current = null;
        }
        // The agent's drawing goes first and leaves the user's edits unsaved.
        if (!options.drawsSpec && editCountRef.current === editCount) markDirty(false);
        // The preview is taken from the canvas, so it has to still show what was saved.
        if (!dirtyRef.current) void uploadPreviewSnapshot(boardId, board.revision);
        return { kind: "saved", board };
      }
      const latest = await getBoard({ environmentId, input: { boardId } });
      const latestRevision =
        latest._tag === "Success" ? latest.value.detail.board.revision : current.board.revision;
      if (latestRevision > current.board.revision) {
        if (options.drawsSpec && !dirtyRef.current) {
          // Another client drew the same spec first.
          await loadBoardDetail(boardId);
        } else {
          markConflict(latestRevision);
        }
        return { kind: "conflict" };
      }
      toastManager.add({
        type: "error",
        title: gt("Could not save board"),
        description: gt("Your changes are still on the canvas. Try saving again."),
      });
      return { kind: "failed" };
    } finally {
      setSaving(false);
    }
  };

  /** Saves the canvas, one save at a time. */
  const persistCurrentScene = async (
    options: Parameters<typeof saveScene>[0] = {},
  ): Promise<SaveResult> => {
    while (savePromiseRef.current !== null) await savePromiseRef.current;
    const save = (async () => {
      const specScene = unsavedSpecSceneRef.current;
      if (specScene && !options.drawsSpec && options.overwriteRevision === undefined) {
        // Still marked undrawn on the server, it would be drawn over these edits on the next open.
        const drawn = await saveScene({ drawsSpec: true, scene: specScene });
        if (drawn.kind !== "saved") return drawn;
      }
      return saveScene(options);
    })();
    savePromiseRef.current = save;
    const result = await save;
    savePromiseRef.current = null;
    const announced = announcedRevisionRef.current;
    announcedRevisionRef.current = 0;
    const boardId = detailRef.current?.board.id;
    if (boardId !== undefined && conflictRef.current === null) {
      handleRemoteRevision(boardId, announced);
    }
    if (result.kind === "saved" && dirtyRef.current) scheduleAutoSave();
    return result;
  };

  const handleKeepMine = async () => {
    const current = detailRef.current;
    if (!current || conflictRef.current === null) return;
    const boardId = current.board.id;
    const failed = () =>
      toastManager.add({
        type: "error",
        title: gt("Could not save board"),
        description: gt("Your changes are still on the canvas. Try saving again."),
      });
    const latest = await getBoard({ environmentId, input: { boardId, includeBaseline: true } });
    if (latest._tag !== "Success") return void failed();
    const { detail: theirs } = latest.value;
    let overwriteRevision = theirs.board.revision;
    if (theirs.pendingSpecJson) {
      // Left in place, the agent's undrawn diagram would be drawn over these shapes on the next
      // open. Dropped by itself, since a scene saved along with it counts as the agent's drawing.
      const dropped = await updateBoard({
        environmentId,
        input: { boardId, expectedRevision: overwriteRevision, clearPendingSpec: true },
      });
      if (dropped._tag !== "Success") return void failed();
      overwriteRevision = dropped.value.board.revision;
    }
    const shown = detailRef.current;
    if (shown?.board.id !== boardId) return;
    updateDetail({
      ...shown,
      agentBaselineJson: theirs.agentBaselineJson,
      pendingSpecJson: null,
      pendingSpecRevision: 0,
    });
    await persistCurrentScene({ overwriteRevision });
  };

  // Auto-materialize agent pendingSpecJson (structured spec or Mermaid) on canvas ready.
  const maybeMaterializePendingSpec = (handle: ExcalidrawSurfaceHandle) => {
    const current = detailRef.current;
    if (!current || !current.pendingSpecJson) return;
    const key = `${current.board.id}:${current.pendingSpecRevision}`;
    if (materializedRevRef.current === key) return;
    materializedRevRef.current = key;
    const scene = handle.materializePendingSpec(current.pendingSpecJson);
    if (scene === null) {
      setUndrawable(true);
    } else if (canOperate) {
      unsavedSpecSceneRef.current = scene;
      // `surfaceRef` can still be empty here: the canvas reports ready while React attaches it.
      void persistCurrentScene({ drawsSpec: true, scene });
    }
  };

  const parsedInitialScene = useMemo(() => {
    if (!detail?.sceneJson) return null;
    const result = parseExcalidrawScene(JSON.stringify(detail.sceneJson));
    return result.ok ? result.scene : null;
  }, [detail?.board.id, canvasKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const parsedAgentBaseline = useMemo(() => {
    if (!detail?.agentBaselineJson) return null;
    const result = parseExcalidrawScene(JSON.stringify(detail.agentBaselineJson));
    return result.ok ? result.scene : null;
  }, [detail?.agentBaselineJson]);

  const currentSceneElements = useMemo(() => {
    if (!detail?.sceneJson) return [];
    const result = parseExcalidrawScene(JSON.stringify(detail.sceneJson));
    return result.ok ? result.scene.elements : [];
  }, [detail?.sceneJson]);

  const hasUnsentEdits =
    detail !== null &&
    detail.board.agentBaselineRevision > 0 &&
    detail.board.revision > detail.board.lastSharedRevision;

  // Follows the saved scene, which autosave keeps close behind the canvas.
  const agentDiff = useMemo(
    () =>
      parsedAgentBaseline && hasUnsentEdits
        ? diffExcalidrawScenes(parsedAgentBaseline.elements, currentSceneElements)
        : null,
    [parsedAgentBaseline, hasUnsentEdits, currentSceneElements],
  );

  const handleCreateNewBoard = async () => {
    if (!canOperate) return;
    const res = await createBoard({
      environmentId,
      input: {
        projectId,
        threadId: threadRef.threadId,
        title: gt("Untitled Board"),
        sourceKind: "scratchpad",
      },
    });
    if (res._tag === "Success") showBoard(res.value.board);
    else toastManager.add({ type: "error", title: gt("Could not create board") });
  };

  const stopRenaming = () => {
    renamingRef.current = false;
    setRenaming(false);
  };
  const handleRenameSubmit = async () => {
    // Removing the field blurs it, which would submit a second time, or after Escape.
    if (!renamingRef.current) return;
    stopRenaming();
    const current = detailRef.current;
    const nextTitle = renameText.trim();
    if (!current || !nextTitle || nextTitle === current.board.title || !canOperate) {
      return;
    }
    if (dirtyRef.current && (await persistCurrentScene()).kind !== "saved") return;
    while (savePromiseRef.current !== null) await savePromiseRef.current;
    const latest = detailRef.current;
    if (!latest) return;
    const res = await updateBoard({
      environmentId,
      input: {
        boardId: latest.board.id,
        expectedRevision: latest.board.revision,
        title: nextTitle,
      },
    });
    if (res._tag !== "Success") {
      toastManager.add({ type: "error", title: gt("Could not rename board") });
    } else {
      if (detailRef.current) updateDetail({ ...detailRef.current, board: res.value.board });
      useRightPanelStore
        .getState()
        .setBoardTitle(threadRef, `board:${current.board.id}`, res.value.board.title);
      void refreshBoardList();
    }
  };

  const handleSendEditsToAgent = async () => {
    const current = detailRef.current;
    const surface = surfaceRef.current;
    if (!current || !surface || !onAttachToComposer) return;
    // Edits made while a save runs belong to the next revision.
    while (dirtyRef.current && canOperate) {
      if ((await persistCurrentScene()).kind !== "saved") return;
    }
    const latestBoard = detailRef.current?.board ?? current.board;
    // Read before the export, so the text describes the same drawing as the image.
    const scene = surface.getSceneJson();
    const pngBlob = await surface.exportPng();
    if (!pngBlob) {
      toastManager.add({ type: "info", title: gt("Board is empty") });
      return;
    }
    const diff = parsedAgentBaseline
      ? diffExcalidrawScenes(parsedAgentBaseline.elements, scene.elements)
      : null;
    const fullSummary = summarizeExcalidrawScene(scene.elements, { title: latestBoard.title });
    const summaryText = diff
      ? `Updated board "${latestBoard.title}" (boardId: ${latestBoard.id}, rev ${latestBoard.revision}).\nChanges since your version:\n${diff.summary}\n\nCurrent diagram:\n${fullSummary}`
      : `Board "${latestBoard.title}" (boardId: ${latestBoard.id}, rev ${latestBoard.revision}).\n${fullSummary}`;
    const pngFile = new File([pngBlob], `board-${latestBoard.id}-r${latestBoard.revision}.png`, {
      type: "image/png",
    });
    onAttachToComposer(
      {
        pngFile,
        previewUrl: URL.createObjectURL(pngBlob),
        scene,
        summary: summaryText,
        title: latestBoard.title,
      },
      { boardId: latestBoard.id, sharedRevision: latestBoard.revision },
    );
  };

  const handleRevertToBaseline = async () => {
    const current = detailRef.current;
    if (!current || !canOperate) return;
    const confirmed = await readLocalApi()?.dialogs.confirm(
      gt("Go back to the agent's version? Your changes to this board will be lost."),
    );
    if (!confirmed) return;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    while (savePromiseRef.current !== null) await savePromiseRef.current;
    const latest = detailRef.current;
    if (!latest) return;
    const res = await revertBaseline({
      environmentId,
      input: { boardId: latest.board.id, expectedRevision: latest.board.revision },
    });
    if (res._tag !== "Success") {
      toastManager.add({ type: "error", title: gt("Could not go back to the agent's version") });
    } else {
      await loadBoardDetail(current.board.id);
      toastManager.add({
        type: "success",
        title: gt("Reverted board to agent's version"),
      });
    }
  };

  const handleExportToRepo = async () => {
    const current = detailRef.current;
    if (!current || !cwd || !canWriteFiles) return;
    if (dirtyRef.current && canOperate && (await persistCurrentScene()).kind !== "saved") return;
    const slug =
      current.board.title
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-|-$/g, "") || "board";
    const relativePath = `docs/${slug}.excalidraw`;
    const res = await exportBoardFile({
      environmentId,
      input: { boardId: current.board.id, cwd, relativePath },
    });
    if (res._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt("Saved to repository"),
        description: res.value.relativePath,
      });
      useRightPanelStore.getState().openFile(threadRef, res.value.relativePath);
    } else {
      toastManager.add({
        type: "error",
        title: gt("Could not save board to repository"),
      });
    }
  };

  const handleCopyPng = async () => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const blob = await surface.exportPng();
    if (!blob) return;
    if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      toastManager.add({ type: "success", title: gt("Copied board PNG to clipboard") });
    } else {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${detail?.board.title || "board"}.png`;
      a.click();
      URL.revokeObjectURL(url);
    }
  };

  const handleDownloadSvg = async () => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const svg = await surface.exportSvg({ embedScene: true });
    if (!svg) return;
    const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${detail?.board.title || "board"}.excalidraw.svg`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleAttachSelectionOrAll = async (selectedOnly: boolean) => {
    const current = detailRef.current;
    const surface = surfaceRef.current;
    if (!current || !surface || !onAttachToComposer) return;
    const elements: ReadonlyArray<ExcalidrawRawElement> = selectedOnly
      ? surface.getSelectedElements()
      : surface.getElements();
    if (elements.length === 0) return;
    const scene = surface.getSceneJson();
    const blob = await surface.exportPng({ selectedOnly });
    if (!blob) return;
    const summary = summarizeExcalidrawScene(elements, {
      title: selectedOnly ? `${current.board.title} (selection)` : current.board.title,
    });
    const pngFile = new File([blob], `${current.board.title || "board"}-selection.png`, {
      type: "image/png",
    });
    onAttachToComposer({
      pngFile,
      previewUrl: URL.createObjectURL(blob),
      scene,
      summary,
      title: current.board.title,
    });
  };

  const handleStartThreadFromSelection = async () => {
    const current = detailRef.current;
    const surface = surfaceRef.current;
    if (!current || !surface || !onStartThreadFromSelection) return;
    const selected = surface.getSelectedElements();
    if (selected.length === 0) return;
    const blob = await surface.exportPng({ selectedOnly: true });
    if (!blob) return;
    const summary = summarizeExcalidrawScene(selected, {
      title: `${current.board.title} (selection)`,
    });
    const referencedFiles: string[] = [];
    for (const el of selected) {
      const parsed = parseKingsCodeBoardLink(el.link);
      if (parsed?.kind === "file" && !referencedFiles.includes(parsed.path)) {
        referencedFiles.push(parsed.path);
      }
    }
    const pngFile = new File([blob], `${current.board.title || "board"}-task.png`, {
      type: "image/png",
    });
    const createdThreadId = await onStartThreadFromSelection({
      title: current.board.title,
      pngFile,
      previewUrl: URL.createObjectURL(blob),
      summary,
      referencedFiles,
      boardId: current.board.id,
    });
    if (typeof createdThreadId === "string" && createdThreadId.length > 0) {
      surface.appendThreadBadge(createdThreadId, current.board.title, true);
      markDirty(true);
      void persistCurrentScene();
    }
  };

  const handleDeleteCurrent = async () => {
    const current = detailRef.current;
    if (!current || !canOperate) return;
    const confirmed = await readLocalApi()?.dialogs.confirm(
      gt('Delete board "{title}"? This cannot be undone.', { title: current.board.title }),
    );
    if (!confirmed) return;
    deletedRef.current = true;
    const res = await deleteBoard({
      environmentId,
      input: { boardId: current.board.id },
    });
    if (res._tag === "Success" && res.value.deleted) {
      const remaining = await refreshBoardList();
      const next = remaining.find((b) => b.id !== current.board.id);
      if (next) showBoard(next);
      else useRightPanelStore.getState().closeSurface(threadRef, surfaceId);
      toastManager.add({ type: "success", title: gt("Board deleted") });
    } else {
      deletedRef.current = false;
      toastManager.add({ type: "error", title: gt("Could not delete board") });
    }
  };

  const scheduleAutoSave = () => {
    if (!canOperate) return;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      if (dirtyRef.current && conflictRef.current === null) void persistCurrentScene();
    }, AUTOSAVE_DELAY_MS);
  };

  const flushRef = useRef(() => {});
  useLayoutEffect(() => {
    flushRef.current = () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      const scene = surfaceRef.current?.getSceneJson();
      if (dirtyRef.current && conflictRef.current === null && scene) {
        void persistCurrentScene({ scene });
      }
    };
  });
  // A layout cleanup still sees the canvas, so closing the panel keeps the last strokes.
  useLayoutEffect(() => () => flushRef.current(), []);

  // The canvas and its actions, as opposed to the phone preview image.
  const canvasShown = detail !== null && !(narrowPreviewOnly && previewImgSrc);

  return (
    <div
      ref={containerRef}
      inert={replacing}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes(COMPOSER_MENTION_DRAG_TYPE)) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        }
      }}
      onDrop={(event) => {
        const raw = event.dataTransfer.getData(COMPOSER_MENTION_DRAG_TYPE);
        if (!raw || !surfaceRef.current || !canOperate) return;
        event.preventDefault();
        const paths = parseDroppedWorkspacePaths(raw);
        paths.forEach((path, index) => {
          surfaceRef.current?.appendLinkedFileNode(path, {
            clientX: event.clientX,
            clientY: event.clientY + index * 90,
          });
        });
        if (paths.length > 0) {
          markDirty(true);
          scheduleAutoSave();
        }
      }}
    >
      {/* Header / Board Switcher / Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border bg-card/60 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {renaming && detail ? (
            <Input
              size="sm"
              className="h-6 w-44 text-xs"
              autoFocus
              value={renameText}
              onChange={(e) => setRenameText(e.target.value)}
              onBlur={() => void handleRenameSubmit()}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleRenameSubmit();
                if (e.key === "Escape") stopRenaming();
              }}
            />
          ) : (
            <Menu>
              <MenuTrigger
                render={
                  <Button size="xs" variant="ghost" className="max-w-[200px] gap-1 font-medium" />
                }
              >
                <span className="truncate">{detail?.board.title ?? gt("Boards")}</span>
                <CaretDownIcon className="size-3 shrink-0 opacity-60" />
              </MenuTrigger>
              <MenuPopup align="start" className="w-64">
                {boards.map((board) => (
                  <MenuItem
                    key={board.id}
                    onClick={() => showBoard(board)}
                  >
                    <span className="min-w-0 flex-1 truncate">{board.title}</span>
                    {board.id === detail?.board.id ? (
                      <CheckIcon className="size-3.5 shrink-0 text-primary" />
                    ) : null}
                  </MenuItem>
                ))}
                {boards.length > 0 ? <MenuSeparator /> : null}
                {canOperate ? (
                  <MenuItem onClick={() => void handleCreateNewBoard()}>
                    <PlusIcon className="size-3.5" />
                    <T>New board</T>
                  </MenuItem>
                ) : null}
                {detail && canOperate ? (
                  <MenuItem
                    onClick={() => {
                      setRenameText(detail.board.title);
                      renamingRef.current = true;
                      setRenaming(true);
                    }}
                  >
                    <PencilSimpleIcon className="size-3.5" />
                    <T>Rename board</T>
                  </MenuItem>
                ) : null}
                {detail && cwd && canWriteFiles ? (
                  <MenuItem onClick={() => void handleExportToRepo()}>
                    <ExportIcon className="size-3.5" />
                    <T>Save to repo (.excalidraw)</T>
                  </MenuItem>
                ) : null}
                {canvasShown ? (
                  <>
                    <MenuItem onClick={() => void handleCopyPng()}>
                      <CopyIcon className="size-3.5" />
                      <T>Copy PNG (for PR/Issue)</T>
                    </MenuItem>
                    <MenuItem onClick={() => void handleDownloadSvg()}>
                      <DownloadSimpleIcon className="size-3.5" />
                      <T>Download .excalidraw.svg</T>
                    </MenuItem>
                  </>
                ) : null}
                {detail && canOperate ? (
                  <>
                    <MenuSeparator />
                    <MenuItem variant="destructive" onClick={() => void handleDeleteCurrent()}>
                      <TrashIcon className="size-3.5" />
                      <T>Delete board</T>
                    </MenuItem>
                  </>
                ) : null}
              </MenuPopup>
            </Menu>
          )}
          {detail ? (
            <span className="text-[11px] text-muted-foreground">
              v{detail.board.revision}
              {saving ? ` · ${gt("Saving…")}` : dirty ? ` · ${gt("Unsaved")}` : ""}
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-1">
          {canvasShown && canOperate ? (
            <>
              <Button
                size="xs"
                variant={dirty ? "default" : "ghost"}
                disabled={!dirty || saving}
                onClick={() => void persistCurrentScene()}
                title={gt("Save board")}
              >
                <FloppyDiskIcon className="size-3.5" />
              </Button>
              <BoardLinkPopover
                disabled={!canOperate}
                selectedCount={selectedCount}
                {...(projectThreads ? { threads: projectThreads } : {})}
                onApplyLink={(link) => {
                  const count = surfaceRef.current?.setSelectedElementsLink(link) ?? 0;
                  if (count > 0) {
                    markDirty(true);
                    scheduleAutoSave();
                  }
                }}
              />
            </>
          ) : null}
          {canvasShown && selectedCount > 0 && onStartThreadFromSelection ? (
            <Button
              size="xs"
              variant="secondary"
              onClick={() => void handleStartThreadFromSelection()}
              title={gt("Create a new thread pre-seeded with the selected elements")}
            >
              <GitBranchIcon className="size-3.5" />
              <span className="hidden sm:inline">
                <T>Thread from selection</T>
              </span>
            </Button>
          ) : null}
          {canvasShown && onAttachToComposer ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => void handleAttachSelectionOrAll(selectedCount > 0)}
              title={selectedCount > 0 ? gt("Attach selection to chat") : gt("Attach board to chat")}
            >
              <PaperclipIcon className="size-3.5" />
              <span className="hidden md:inline">
                {selectedCount > 0 ? <T>Attach selection</T> : <T>Attach</T>}
              </span>
            </Button>
          ) : null}
          {detail && !canvasShown ? (
            <Button size="xs" variant="secondary" onClick={() => setNarrowPreviewOnly(false)}>
              <PencilSimpleIcon className="size-3.5" />
              <T>Edit canvas</T>
            </Button>
          ) : null}
        </div>
      </div>

      {/* Conflict banner (preserves dirty local edits) */}
      {conflictRevision !== null ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs">
          <div className="flex items-center gap-1.5 text-amber-700 dark:text-amber-300">
            <WarningIcon className="size-3.5 shrink-0" />
            <T>
              Board was updated remotely (v<Var>{conflictRevision}</Var>). Your local edits are preserved.
            </T>
          </div>
          <div className="flex items-center gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => void handleKeepMine()}>
              <T>Keep mine</T>
            </Button>
            <Button
              size="xs"
              variant="secondary"
              onClick={() => {
                if (detail) void loadBoardDetail(detail.board.id);
              }}
            >
              <T>Load latest</T>
            </Button>
          </div>
        </div>
      ) : null}

      {undrawable ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-amber-700 text-xs dark:text-amber-300">
          <WarningIcon className="size-3.5 shrink-0" />
          <T>KingsCode can't draw this Mermaid diagram. Ask the agent to send it as a spec instead.</T>
        </div>
      ) : null}

      {/* Agent baseline diff & feedback loop bar */}
      {agentDiff !== null && agentDiff.totalChanges > 0 ? (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-primary/20 bg-primary/5 px-3 py-1.5 text-xs">
          <span className="text-foreground">
            {gt(
              "{count, plural, one {{count} change since agent's version} other {{count} changes since agent's version}}",
              { count: agentDiff.totalChanges },
            )}
          </span>
          <div className="flex items-center gap-1.5">
            {canOperate ? (
              <Button size="xs" variant="ghost" onClick={() => void handleRevertToBaseline()}>
                <ArrowCounterClockwiseIcon className="size-3" />
                <T>Revert</T>
              </Button>
            ) : null}
            {canvasShown && onAttachToComposer ? (
              <Button size="xs" onClick={() => void handleSendEditsToAgent()}>
                <PaperPlaneTiltIcon className="size-3" />
                <T>Send edits to agent</T>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Main Content */}
      {loading && !detail ? (
        <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
          <Spinner size="lg" />
        </div>
      ) : !detail ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <FolderPlusIcon className="size-8 text-muted-foreground/60" />
          <div className="space-y-1">
            <p className="font-medium text-sm">
              {loadFailed ? <T>Could not load this board</T> : <T>No board selected</T>}
            </p>
            <p className="max-w-xs text-muted-foreground text-xs">
              <T>
                Create a visual scratchpad for architecture diagrams, UI wireframes, or ask an agent
                to draw one for you.
              </T>
            </p>
          </div>
          {canOperate ? (
            <Button size="sm" onClick={() => void handleCreateNewBoard()}>
              <PlusIcon className="size-3.5" />
              <T>New board</T>
            </Button>
          ) : null}
        </div>
      ) : !canvasShown && previewImgSrc ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-auto p-4">
          <img
            src={previewImgSrc}
            alt={detail.board.title}
            className="max-h-full max-w-full rounded-md border border-border object-contain shadow-sm"
          />
          <Button size="sm" variant="secondary" onClick={() => setNarrowPreviewOnly(false)}>
            <ImageIcon className="size-3.5" />
            <T>Open interactive canvas</T>
          </Button>
        </div>
      ) : (
        <ExcalidrawSurfaceLazy
          key={`${detail.board.id}:${canvasKey}`}
          ref={surfaceRef}
          initialScene={parsedInitialScene}
          initialViewport={viewport}
          viewModeEnabled={!canOperate}
          onReady={(handle) => {
            maybeMaterializePendingSpec(handle);
          }}
          onSceneChange={() => {
            if (!canOperate) return;
            markDirty(true);
            scheduleAutoSave();
          }}
          onSelectionChange={(els) => setSelectedCount(els.length)}
          onOpenKingsCodeLink={(link) =>
            openKingsCodeBoardLink(link, {
              threadRef,
              projectId,
              onOpenDraft: openDraft,
            })
          }
        />
      )}
    </div>
  );
}
