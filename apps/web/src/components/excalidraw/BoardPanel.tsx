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
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  DownloadIcon,
  FileOutputIcon,
  FolderPlusIcon,
  GitBranchPlusIcon,
  ImageIcon,
  PaperclipIcon,
  PencilIcon,
  PlusIcon,
  RotateCcwIcon,
  SaveIcon,
  SendIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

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
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useRightPanelStore } from "~/rightPanelStore";
import { BoardLinkPopover, type BoardLinkThreadOption } from "./BoardLinkPopover";
import type { ExcalidrawSurfaceHandle } from "./ExcalidrawSurface";
import { ExcalidrawSurfaceLazy } from "./ExcalidrawSurfaceLazy";
import type { SketchAttachResult } from "./excalidrawSketchBus";
import { openKingsCodeBoardLink } from "./kingscodeBoardLinks";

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
  readonly onAttachToComposer?: (
    result: SketchAttachResult,
    meta?: { readonly boardId: string; readonly sharedRevision: number; readonly isDiff?: boolean },
  ) => void;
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
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);

  const listBoards = useAtomCommand(serverEnvironment.listBoards, { reportFailure: false });
  const getBoard = useAtomCommand(serverEnvironment.getBoard, { reportFailure: false });
  const createBoard = useAtomCommand(serverEnvironment.createBoard, { reportFailure: false });
  const updateBoard = useAtomCommand(serverEnvironment.updateBoard, { reportFailure: false });
  const setBoardPreview = useAtomCommand(serverEnvironment.setBoardPreview, { reportFailure: false });
  const ackBoardShared = useAtomCommand(serverEnvironment.ackBoardShared, { reportFailure: false });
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
  const [activeBoardId, setActiveBoardId] = useState<string | null>(requestedBoardId);
  const [detail, setDetail] = useState<BoardDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [conflictRevision, setConflictRevision] = useState<number | null>(null);
  const [selectedCount, setSelectedCount] = useState(0);
  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState("");
  const [narrowPreviewOnly, setNarrowPreviewOnly] = useState(false);
  const [previewRawUrl, setPreviewRawUrl] = useState<string | null>(null);
  const [canvasKey, setCanvasKey] = useState(0);
  const dirtyRef = useRef(false);
  const detailRef = useRef<BoardDetail | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const materializedRevRef = useRef<string | null>(null);
  const mountedBoardRef = useRef<string | null>(null);

  dirtyRef.current = dirty;
  detailRef.current = detail;

  const previewImgSrc = useMediaElementSrc(previewRawUrl);

  // Narrow/mobile viewport preview-first mode detection.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let initialized = false;
    const ro = new ResizeObserver(([entry]) => {
      if (!entry) return;
      if (!initialized) {
        initialized = true;
        if (entry.contentRect.width > 0 && entry.contentRect.width < 460) {
          setNarrowPreviewOnly(true);
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (requestedBoardId && requestedBoardId !== activeBoardId) {
      setActiveBoardId(requestedBoardId);
    }
  }, [requestedBoardId, activeBoardId]);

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

  const loadBoardDetail = async (id: string, forceReplace = false) => {
    setLoading(true);
    try {
      const res = await getBoard({
        environmentId,
        input: { boardId: id, includeBaseline: true },
      });
      if (res._tag === "Success") {
        setDetail(res.value.detail);
        setDirty(false);
        setConflictRevision(null);
        mountedBoardRef.current = id;
        if (forceReplace) {
          setCanvasKey((k) => k + 1);
        }
        if (res.value.detail.board.hasPreview && httpBaseUrl) {
          const urlRes = await getPreviewUrl({ environmentId, input: { boardId: id } });
          if (urlRes._tag === "Success") {
            const full = resolveAssetUrl(httpBaseUrl, urlRes.value.relativeUrl);
            if (full) setPreviewRawUrl(full);
          }
        } else {
          setPreviewRawUrl(null);
        }
      }
    } finally {
      setLoading(false);
    }
  };

  // Initial load of project boards & active board.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const list = await refreshBoardList();
      if (cancelled) return;
      const targetId = activeBoardId ?? list[0]?.id ?? null;
      if (targetId) {
        if (targetId !== activeBoardId) setActiveBoardId(targetId);
        await loadBoardDetail(targetId, true);
      } else {
        setDetail(null);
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
      if (activeBoardId && !dirtyRef.current) {
        void loadBoardDetail(activeBoardId, true);
      }
      return;
    }
    if (liveEvent.kind === "deleted") {
      if (liveEvent.projectId !== projectId) return;
      void refreshBoardList();
      if (liveEvent.boardId === activeBoardId) {
        setDetail(null);
        setActiveBoardId(null);
      }
      return;
    }
    if (liveEvent.kind === "preview_updated") {
      if (liveEvent.boardId === activeBoardId && httpBaseUrl) {
        void getPreviewUrl({ environmentId, input: { boardId: liveEvent.boardId } }).then((res) => {
          if (res._tag === "Success") {
            const full = resolveAssetUrl(httpBaseUrl, res.value.relativeUrl);
            if (full) setPreviewRawUrl(full);
          }
        });
      }
      return;
    }
    if (liveEvent.board.projectId !== projectId) return;
    void refreshBoardList();
    if (liveEvent.board.id === activeBoardId) {
      const currentRev = detailRef.current?.board.revision ?? 0;
      if (liveEvent.board.revision > currentRev) {
        if (dirtyRef.current) {
          // Preserve local edits and surface a conflict choice.
          setConflictRevision(liveEvent.board.revision);
        } else {
          void loadBoardDetail(liveEvent.board.id, true);
        }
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

  const persistCurrentScene = async (options?: {
    readonly clearPendingSpec?: boolean;
    readonly sceneOverride?: ExcalidrawSceneFile;
  }) => {
    const current = detailRef.current;
    const surface = surfaceRef.current;
    if (!current || !surface || !canOperate) return null;
    setSaving(true);
    try {
      const sceneJson = options?.sceneOverride ?? surface.getSceneJson();
      const res = await updateBoard({
        environmentId,
        input: {
          boardId: current.board.id,
          expectedRevision: current.board.revision,
          sceneJson,
          ...(options?.clearPendingSpec ? { clearPendingSpec: true } : {}),
        },
      });
      if (res._tag === "Success") {
        const updatedBoard = res.value.board;
        setDetail((prev) =>
          prev
            ? {
                ...prev,
                board: updatedBoard,
                sceneJson,
                ...(options?.clearPendingSpec ? { pendingSpecJson: null, pendingSpecRevision: 0 } : {}),
              }
            : prev,
        );
        setDirty(false);
        setConflictRevision(null);
        void uploadPreviewSnapshot(updatedBoard.id, updatedBoard.revision);
        return updatedBoard;
      }
      // Conflict or error: reload metadata so user can resolve without losing work.
      setConflictRevision(current.board.revision + 1);
      toastManager.add({
        type: "error",
        title: gt("Could not save board"),
        description: gt("The board was modified elsewhere. Load latest or save again."),
      });
      return null;
    } finally {
      setSaving(false);
    }
  };

  // Auto-materialize agent pendingSpecJson (structured spec or Mermaid) on canvas ready.
  const maybeMaterializePendingSpec = (handle: ExcalidrawSurfaceHandle) => {
    const current = detailRef.current;
    if (!current || !current.pendingSpecJson) return;
    const key = `${current.board.id}:${current.pendingSpecRevision}`;
    if (materializedRevRef.current === key) return;
    materializedRevRef.current = key;
    const materialized = handle.materializePendingSpec(current.pendingSpecJson);
    if (materialized && canOperate) {
      void persistCurrentScene({ clearPendingSpec: true, sceneOverride: materialized });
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
    (dirty ||
      (detail.board.agentBaselineRevision > 0 &&
        detail.board.revision > detail.board.lastSharedRevision));

  const agentDiff = useMemo(() => {
    if (!parsedAgentBaseline || !hasUnsentEdits) return null;
    const liveElements = surfaceRef.current?.getElements() ?? currentSceneElements;
    return diffExcalidrawScenes(parsedAgentBaseline.elements, liveElements);
  }, [parsedAgentBaseline, hasUnsentEdits, currentSceneElements, dirty]);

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
    if (res._tag === "Success") {
      const board = res.value.board;
      setActiveBoardId(board.id);
      useRightPanelStore.getState().openBoard(threadRef, {
        boardId: board.id,
        projectId: board.projectId,
        title: board.title,
      });
      await refreshBoardList();
      await loadBoardDetail(board.id, true);
    }
  };

  const handleRenameSubmit = async () => {
    const current = detailRef.current;
    const nextTitle = renameText.trim();
    setRenaming(false);
    if (!current || !nextTitle || nextTitle === current.board.title || !canOperate) return;
    const res = await updateBoard({
      environmentId,
      input: {
        boardId: current.board.id,
        expectedRevision: current.board.revision,
        title: nextTitle,
      },
    });
    if (res._tag === "Success") {
      setDetail((prev) => (prev ? { ...prev, board: res.value.board } : prev));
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
    let latestBoard = current.board;
    if (dirtyRef.current && canOperate) {
      const saved = await persistCurrentScene();
      if (saved) latestBoard = saved;
    }
    const pngBlob = await surface.exportPng();
    if (!pngBlob) {
      toastManager.add({ type: "info", title: gt("Board is empty") });
      return;
    }
    const scene = surface.getSceneJson();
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
      {
        boardId: latestBoard.id,
        sharedRevision: latestBoard.revision,
        isDiff: Boolean(diff),
      },
    );
    if (canOperate) {
      const ackRes = await ackBoardShared({
        environmentId,
        input: { boardId: latestBoard.id, sharedRevision: latestBoard.revision },
      });
      if (ackRes._tag === "Success") {
        setDetail((prev) => (prev ? { ...prev, board: ackRes.value.board } : prev));
      }
    }
  };

  const handleRevertToBaseline = async () => {
    const current = detailRef.current;
    if (!current || !canOperate) return;
    const res = await revertBaseline({
      environmentId,
      input: { boardId: current.board.id, expectedRevision: current.board.revision },
    });
    if (res._tag === "Success") {
      await loadBoardDetail(current.board.id, true);
      toastManager.add({
        type: "success",
        title: gt("Reverted board to agent's version"),
      });
    }
  };

  const handleExportToRepo = async () => {
    const current = detailRef.current;
    if (!current || !cwd || !canWriteFiles) return;
    if (dirtyRef.current && canOperate) {
      await persistCurrentScene();
    }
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
    const blob = await surface.exportPng({ selectedOnly });
    if (!blob) return;
    const scene = surface.getSceneJson();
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
      setDirty(true);
      void persistCurrentScene();
    }
  };

  const handleDeleteCurrent = async () => {
    const current = detailRef.current;
    if (!current || !canOperate) return;
    const res = await deleteBoard({
      environmentId,
      input: { boardId: current.board.id },
    });
    if (res._tag === "Success" && res.value.deleted) {
      const remaining = await refreshBoardList();
      const next = remaining.find((b) => b.id !== current.board.id) ?? null;
      setActiveBoardId(next?.id ?? null);
      if (!next) setDetail(null);
      toastManager.add({ type: "success", title: gt("Board deleted") });
    }
  };

  const scheduleAutoSave = () => {
    if (!canOperate) return;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      if (dirtyRef.current && conflictRevision === null) {
        void persistCurrentScene();
      }
    }, 1_600);
  };

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, []);

  return (
    <div
      ref={containerRef}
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
        for (const p of paths) {
          surfaceRef.current.appendLinkedFileNode(p);
        }
        if (paths.length > 0) {
          setDirty(true);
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
                if (e.key === "Escape") setRenaming(false);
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
                <ChevronDownIcon className="size-3 shrink-0 opacity-60" />
              </MenuTrigger>
              <MenuPopup align="start" className="w-64">
                {boards.map((board) => (
                  <MenuItem
                    key={board.id}
                    onClick={() => {
                      setActiveBoardId(board.id);
                      useRightPanelStore.getState().openBoard(threadRef, {
                        boardId: board.id,
                        projectId: board.projectId,
                        title: board.title,
                      });
                    }}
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
                      setRenaming(true);
                    }}
                  >
                    <PencilIcon className="size-3.5" />
                    <T>Rename board</T>
                  </MenuItem>
                ) : null}
                {detail && cwd && canWriteFiles ? (
                  <MenuItem onClick={() => void handleExportToRepo()}>
                    <FileOutputIcon className="size-3.5" />
                    <T>Save to repo (.excalidraw)</T>
                  </MenuItem>
                ) : null}
                {detail ? (
                  <>
                    <MenuItem onClick={() => void handleCopyPng()}>
                      <CopyIcon className="size-3.5" />
                      <T>Copy PNG (for PR/Issue)</T>
                    </MenuItem>
                    <MenuItem onClick={() => void handleDownloadSvg()}>
                      <DownloadIcon className="size-3.5" />
                      <T>Download .excalidraw.svg</T>
                    </MenuItem>
                  </>
                ) : null}
                {detail && canOperate ? (
                  <>
                    <MenuSeparator />
                    <MenuItem variant="destructive" onClick={() => void handleDeleteCurrent()}>
                      <Trash2Icon className="size-3.5" />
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
          {detail && canOperate ? (
            <>
              <Button
                size="xs"
                variant={dirty ? "default" : "ghost"}
                disabled={!dirty || saving}
                onClick={() => void persistCurrentScene()}
                title={gt("Save board")}
              >
                <SaveIcon className="size-3.5" />
              </Button>
              <BoardLinkPopover
                disabled={!canOperate}
                selectedCount={selectedCount}
                {...(projectThreads ? { threads: projectThreads } : {})}
                onApplyLink={(link) => {
                  const count = surfaceRef.current?.setSelectedElementsLink(link) ?? 0;
                  if (count > 0) {
                    setDirty(true);
                    scheduleAutoSave();
                  }
                }}
              />
            </>
          ) : null}
          {detail && selectedCount > 0 && onStartThreadFromSelection ? (
            <Button
              size="xs"
              variant="secondary"
              onClick={() => void handleStartThreadFromSelection()}
              title={gt("Create a new thread pre-seeded with the selected elements")}
            >
              <GitBranchPlusIcon className="size-3.5" />
              <span className="hidden sm:inline">
                <T>Thread from selection</T>
              </span>
            </Button>
          ) : null}
          {detail && onAttachToComposer ? (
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
          {detail && narrowPreviewOnly ? (
            <Button size="xs" variant="secondary" onClick={() => setNarrowPreviewOnly(false)}>
              <PencilIcon className="size-3.5" />
              <T>Edit canvas</T>
            </Button>
          ) : null}
        </div>
      </div>

      {/* Conflict banner (preserves dirty local edits) */}
      {conflictRevision !== null ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs">
          <div className="flex items-center gap-1.5 text-amber-700 dark:text-amber-300">
            <AlertTriangleIcon className="size-3.5 shrink-0" />
            <T>
              Board was updated remotely (v<Var>{conflictRevision}</Var>). Your local edits are preserved.
            </T>
          </div>
          <div className="flex items-center gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => setConflictRevision(null)}>
              <T>Keep mine</T>
            </Button>
            <Button
              size="xs"
              variant="secondary"
              onClick={() => {
                if (detail) void loadBoardDetail(detail.board.id, true);
              }}
            >
              <T>Load latest</T>
            </Button>
          </div>
        </div>
      ) : null}

      {/* Agent baseline diff & feedback loop bar */}
      {detail && hasUnsentEdits && detail.board.agentBaselineRevision > 0 ? (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-primary/20 bg-primary/5 px-3 py-1.5 text-xs">
          <span className="text-foreground">
            {agentDiff && agentDiff.totalChanges > 0 ? (
              <T>
                <Var>{agentDiff.totalChanges}</Var> changes since agent&apos;s version
              </T>
            ) : (
              <T>Edits made since agent&apos;s version</T>
            )}
          </span>
          <div className="flex items-center gap-1.5">
            {canOperate ? (
              <Button size="xs" variant="ghost" onClick={() => void handleRevertToBaseline()}>
                <RotateCcwIcon className="size-3" />
                <T>Revert</T>
              </Button>
            ) : null}
            {onAttachToComposer ? (
              <Button size="xs" onClick={() => void handleSendEditsToAgent()}>
                <SendIcon className="size-3" />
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
              <T>No board selected</T>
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
      ) : narrowPreviewOnly && previewImgSrc ? (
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
          viewModeEnabled={!canOperate}
          onReady={(handle) => {
            maybeMaterializePendingSpec(handle);
          }}
          onSceneChange={() => {
            if (!canOperate) return;
            setDirty(true);
            scheduleAutoSave();
          }}
          onSelectionChange={(els) => setSelectedCount(els.length)}
          onOpenKingsCodeLink={(link) =>
            openKingsCodeBoardLink(link, {
              threadRef,
              projectId,
            })
          }
        />
      )}
    </div>
  );
}
