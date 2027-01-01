import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId, ThreadId } from "@kingscode/contracts";
import { RightPanelSurfaceContent } from "./RightPanelSurfaceContent";
import type { BoardPanelProps } from "../excalidraw/BoardPanel";

const { readThreads, board } = vi.hoisted(() => ({
  readThreads: vi.fn(),
  board: vi.fn((_props: BoardPanelProps) => null),
}));
vi.mock("../../state/entities", () => ({ useThreadShellsForProjectRefs: readThreads }));
vi.mock("../excalidraw/BoardPanel", () => ({ BoardPanel: board }));
vi.mock("./SideThreadPane", () => ({ default: () => null }));
vi.mock("./LinkedThreadPane", () => ({}));
vi.mock("../PersistentThreadTerminals", () => ({}));
vi.mock("../issue/IssueDetailPanel", () => ({}));
vi.mock("../pullRequest/PullRequestDetailPanel", () => ({}));
vi.mock("../pullRequest/ThreadPullRequestsPanel", () => ({}));
vi.mock("gt-react", async (original) => ({
  ...(await original<typeof import("gt-react")>()),
  useGT: () => (text: string) => "translated " + text,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function setup() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { HTMLIFrameElement: class {} });
  const root = createRoot(
    Object.assign(new EventTarget(), {
      nodeType: 11,
      ownerDocument: new EventTarget(),
    }) as DocumentFragment,
  );
  const environmentId = EnvironmentId.make("remote");
  const projectRef = { environmentId, projectId: ProjectId.make("chat-project") };
  const render = async (projectId: ProjectId | null) => {
    const props = {
      threadRef: { environmentId, threadId: ThreadId.make("host") },
      environmentId,
      surface: projectId ? { kind: "board", boardId: "new", id: "board:new", projectId } : null,
      board: { projectRef: { ...projectRef } },
      files: {},
    } as ComponentProps<typeof RightPanelSurfaceContent>;
    await act(async () => root.render(<RightPanelSurfaceContent {...props} />));
  };
  return { root, projectRef, render };
}

it("queries and lists threads for the board's own project when it differs from the chat", async () => {
  const { root, projectRef, render } = setup();
  const boardRef = { ...projectRef, projectId: ProjectId.make("board-project") };
  readThreads.mockReturnValue([
    { ...projectRef, id: "chat", title: "Chat" },
    { ...boardRef, environmentId: EnvironmentId.make("other"), id: "other", title: "Other" },
    { ...boardRef, id: "board", title: "Board" },
  ]);
  try {
    await render(boardRef.projectId);
    expect(readThreads.mock.lastCall?.[0]).toEqual([boardRef]);
    expect(board.mock.lastCall?.[0]).toMatchObject({
      ...boardRef,
      projectThreads: [{ id: "board", title: "Board" }],
    });
  } finally {
    act(() => root.unmount());
  }
});

it("subscribes only for the mounted board and retains the first twenty project link options through streaming", async () => {
  const { root, projectRef, render } = setup();
  const threads = Array.from({ length: 24 }, (_, i) => ({
    ...projectRef,
    id: String(i),
    title: i ? "Thread " + i : "",
    archivedAt: i === 1 ? "archived" : null,
  }));
  readThreads.mockReturnValue(threads);
  try {
    await render(null);
    expect(readThreads).not.toHaveBeenCalled();
    await render(projectRef.projectId);
    const refs = readThreads.mock.lastCall?.[0];
    expect(refs).toEqual([projectRef]);
    const options = board.mock.lastCall?.[0].projectThreads;
    expect(options).toHaveLength(20);
    expect(options?.[0]).toEqual({ id: "0", title: "translated Untitled thread" });
    expect(options?.[1]?.id).toBe("2");
    expect(options?.at(-1)?.id).toBe("20");
    readThreads.mockReturnValue(threads.map((entry) => ({ ...entry, updatedAt: "tick" })));
    await render(projectRef.projectId);
    expect(readThreads.mock.lastCall?.[0]).toBe(refs);
    expect(board.mock.lastCall?.[0].projectThreads).toBe(options);
    readThreads.mockReturnValue([{ ...threads[0], title: "Renamed" }, ...threads.slice(1)]);
    await render(projectRef.projectId);
    expect(board.mock.lastCall?.[0].projectThreads?.[0]?.title).toBe("Renamed");
  } finally {
    act(() => root.unmount());
  }
});
