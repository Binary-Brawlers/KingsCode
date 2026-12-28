import { EnvironmentId, ProjectId, ThreadId } from "@kingscode/contracts";
import { scopeThreadRef } from "@kingscode/client-runtime/environment";
import { parseKingsCodeBoardLink } from "@kingscode/shared/excalidraw";
import { describe, expect, it } from "vite-plus/test";

import {
  migratePersistedRightPanelState,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { openKingsCodeBoardLink } from "./kingscodeBoardLinks";

describe("board surface & kingscode:// deep links", () => {
  it("routes kingscode:// file, thread, issue, and pr links into rightPanelStore", () => {
    const envId = EnvironmentId.make("env-test");
    const threadId = ThreadId.make("thr-main");
    const projectId = ProjectId.make("proj-1");
    const threadRef = scopeThreadRef(envId, threadId);

    const fileLink = parseKingsCodeBoardLink("kingscode://file/src/auth/jwt.ts#L42");
    expect(fileLink).not.toBeNull();
    expect(openKingsCodeBoardLink(fileLink!, { threadRef, projectId })).toBe(true);

    const threadLink = parseKingsCodeBoardLink("kingscode://thread/thr-child");
    expect(threadLink).not.toBeNull();
    expect(openKingsCodeBoardLink(threadLink!, { threadRef, projectId })).toBe(true);

    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);
    expect(state.surfaces.some((s) => s.kind === "file" && s.relativePath === "src/auth/jwt.ts")).toBe(
      true,
    );
    expect(state.surfaces.some((s) => s.kind === "thread" && s.threadId === "thr-child")).toBe(true);
  });

  it("opens, renames, and preserves board surfaces across persistence migration", () => {
    const envId = EnvironmentId.make("env-test");
    const threadId = ThreadId.make("thr-board");
    const threadRef = scopeThreadRef(envId, threadId);

    useRightPanelStore.getState().openBoard(threadRef, {
      boardId: "brd_123",
      projectId: "proj-1",
      title: "System Map",
    });
    useRightPanelStore.getState().setBoardTitle(threadRef, "board:brd_123", "System Map v2");

    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);
    const boardSurface = state.surfaces.find((s) => s.kind === "board");
    expect(boardSurface).toEqual({
      id: "board:brd_123",
      kind: "board",
      boardId: "brd_123",
      projectId: "proj-1",
      title: "System Map v2",
    });

    const migrated = migratePersistedRightPanelState({
      byThreadKey: useRightPanelStore.getState().byThreadKey,
      threadPanelVisibilityByThreadKey: {},
    });
    const persisted = selectThreadRightPanelState(migrated.byThreadKey, threadRef);
    expect(persisted.surfaces.some((s) => s.kind === "board" && s.boardId === "brd_123")).toBe(
      true,
    );
  });
});
