import { resolveAssetUrl } from "@kingscode/client-runtime/state/assets";
import type { EnvironmentId, ScopedThreadRef } from "@kingscode/contracts";
import type { BoardToolReference } from "@kingscode/shared/boardRef";
import { T, Var } from "gt-react";
import { ArrowSquareOutIcon, SquaresFourIcon } from "@phosphor-icons/react";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useState } from "react";

import { useMediaElementSrc } from "~/components/media/connectMedia";
import { Button } from "~/components/ui/button";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useRightPanelStore } from "~/rightPanelStore";

export function BoardRenderCard(props: {
  readonly environmentId: EnvironmentId;
  readonly board: BoardToolReference;
  readonly threadRef: ScopedThreadRef | undefined;
}) {
  const { environmentId, board, threadRef } = props;
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const getPreviewUrl = useAtomCommand(serverEnvironment.getBoardPreviewUrl, {
    reportFailure: false,
  });
  const liveResult = useAtomValue(serverEnvironment.boardsLive({ environmentId, input: {} }));
  const liveEvent = AsyncResult.isSuccess(liveResult) ? liveResult.value : null;
  // Drawing the board uploads its preview, which can be long after this card appeared.
  const newPreview =
    liveEvent?.kind === "preview_updated" && liveEvent.boardId === board.boardId
      ? liveEvent.previewRevision
      : null;
  const [preview, setPreview] = useState<{ url: string; revision: number } | null>(null);
  const previewSrc = useMediaElementSrc(preview?.url ?? null);

  useEffect(() => {
    if (!httpBaseUrl) return;
    if (newPreview === null && preview !== null) return;
    let cancelled = false;
    void getPreviewUrl({ environmentId, input: { boardId: board.boardId } }).then((res) => {
      if (cancelled || res._tag !== "Success") return;
      const full = resolveAssetUrl(httpBaseUrl, res.value.relativeUrl);
      if (full) setPreview({ url: full, revision: res.value.previewRevision });
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [environmentId, board.boardId, board.revision, httpBaseUrl, newPreview]);

  const handleOpenBoard = () => {
    if (!threadRef) return;
    useRightPanelStore.getState().openBoard(threadRef, {
      boardId: board.boardId,
      projectId: board.projectId ?? "",
      title: board.title,
    });
  };

  return (
    <div className="my-2 overflow-hidden rounded-xl border border-border bg-card shadow-xs">
      <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <SquaresFourIcon className="size-4 shrink-0 text-primary" />
          <div className="min-w-0">
            <p className="truncate font-medium text-foreground text-xs">{board.title}</p>
            <p className="text-[11px] text-muted-foreground">
              {/* A Mermaid board has no elements until it is first opened. */}
              {board.elementCount === 0 ? (
                <T>
                  Board · v<Var>{board.revision}</Var>
                </T>
              ) : (
                <T>
                  Board · v<Var>{board.revision}</Var> · <Var>{board.elementCount}</Var> elements
                </T>
              )}
            </p>
          </div>
        </div>
        {threadRef ? (
          <Button size="xs" variant="secondary" onClick={handleOpenBoard}>
            <ArrowSquareOutIcon className="size-3" />
            <T>Open Board</T>
          </Button>
        ) : null}
      </div>
      {previewSrc ? (
        <button
          type="button"
          className="block w-full bg-background/60 p-2 text-left transition-colors hover:bg-accent/20"
          onClick={handleOpenBoard}
        >
          <img
            src={previewSrc}
            alt={board.title}
            className="mx-auto max-h-64 w-auto rounded object-contain"
          />
          {preview !== null && preview.revision !== board.revision ? (
            <span className="mt-1 block text-center text-[11px] text-muted-foreground">
              <T>
                Shows v<Var>{preview.revision}</Var>
              </T>
            </span>
          ) : null}
        </button>
      ) : null}
    </div>
  );
}
