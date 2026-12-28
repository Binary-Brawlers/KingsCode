import { describe, expect, it } from "vite-plus/test";

import {
  applyBoardPatchToSpec,
  boardSpecToExcalidrawSkeletons,
  diffExcalidrawScenes,
  formatKingsCodeFileLink,
  formatKingsCodeThreadLink,
  parseExcalidrawScene,
  parseKingsCodeBoardLink,
  parseMermaidToBoardSpec,
  sanitizeExcalidrawLink,
  summarizeExcalidrawScene,
} from "./excalidraw.ts";
import { filePreviewKind, isWorkspaceExcalidrawPreviewPath } from "./filePreview.ts";
import { boardRenderFromToolItem } from "./toolOutput.ts";

describe("excalidraw shared utilities", () => {
  it("recognizes .excalidraw workspace and attachment files", () => {
    expect(isWorkspaceExcalidrawPreviewPath("docs/arch.excalidraw")).toBe(true);
    expect(isWorkspaceExcalidrawPreviewPath("docs/arch.excalidraw.json")).toBe(true);
    expect(isWorkspaceExcalidrawPreviewPath("docs/arch.json")).toBe(false);
    expect(filePreviewKind({ name: "docs/arch.excalidraw" })).toBe("excalidraw");
    expect(
      filePreviewKind({ name: "sketch", mimeType: "application/vnd.excalidraw+json" }),
    ).toBe("excalidraw");
  });

  it("validates and sanitizes kingscode:// and external links", () => {
    const fileLink = formatKingsCodeFileLink("src/auth/jwt.ts", 42);
    expect(fileLink).toBe("kingscode://file/src/auth/jwt.ts#L42");
    expect(parseKingsCodeBoardLink(fileLink)).toEqual({
      kind: "file",
      path: "src/auth/jwt.ts",
      line: 42,
    });
    expect(parseKingsCodeBoardLink("kingscode://file/../etc/passwd")).toBeNull();
    expect(parseKingsCodeBoardLink(formatKingsCodeThreadLink("thr_123"))).toEqual({
      kind: "thread",
      threadId: "thr_123",
    });
    expect(sanitizeExcalidrawLink("javascript:alert(1)")).toBeNull();
    expect(sanitizeExcalidrawLink("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeExcalidrawLink("https://kingscode.dev/docs")).toBe("https://kingscode.dev/docs");
    expect(sanitizeExcalidrawLink(fileLink)).toBe(fileLink);
  });

  it("strips embeddables and unsafe links during scene parsing", () => {
    const parsed = parseExcalidrawScene(
      JSON.stringify({
        type: "excalidraw",
        version: 2,
        elements: [
          {
            id: "box-1",
            type: "rectangle",
            x: 10,
            y: 20,
            width: 120,
            height: 60,
            link: "javascript:evil()",
          },
          {
            id: "embed-1",
            type: "embeddable",
            x: 0,
            y: 0,
            width: 200,
            height: 200,
          },
        ],
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.scene.elements).toHaveLength(1);
    expect(parsed.scene.elements[0]?.link).toBeNull();
  });

  it("summarizes and diffs scenes semantically", () => {
    const before = [
      { id: "a", type: "rectangle", x: 0, y: 0, width: 100, height: 60 },
      { id: "at", type: "text", x: 10, y: 10, text: "API", containerId: "a" },
      { id: "b", type: "rectangle", x: 200, y: 0, width: 100, height: 60 },
      { id: "bt", type: "text", x: 210, y: 10, text: "Redis", containerId: "b" },
      {
        id: "e1",
        type: "arrow",
        x: 100,
        y: 30,
        startBinding: { elementId: "a" },
        endBinding: { elementId: "b" },
      },
    ];
    const after = [
      { id: "a", type: "rectangle", x: 0, y: 0, width: 100, height: 60 },
      { id: "at", type: "text", x: 10, y: 10, text: "API Gateway", containerId: "a" },
      { id: "c", type: "rectangle", x: 200, y: 0, width: 100, height: 60 },
      { id: "ct", type: "text", x: 210, y: 10, text: "SQLite", containerId: "c" },
      { id: "n1", type: "text", x: 320, y: 10, text: "Use WAL mode" },
    ];
    const summary = summarizeExcalidrawScene(before, { title: "Auth" });
    expect(summary).toContain("API --> Redis");
    const diff = diffExcalidrawScenes(before, after);
    expect(diff.addedNodes).toEqual(["SQLite"]);
    expect(diff.removedNodes).toEqual(["Redis"]);
    expect(diff.renamedNodes).toEqual([{ before: "API", after: "API Gateway" }]);
    expect(diff.addedNotes).toEqual(["Use WAL mode"]);
    expect(diff.totalChanges).toBeGreaterThanOrEqual(4);
  });

  it("parses safe Mermaid flowcharts without DOM and converts to skeletons", () => {
    const spec = parseMermaidToBoardSpec(`
      flowchart LR
        subgraph backend[Backend]
          A[Client] -->|HTTP| B{API}
          B -.-> C((SQLite))
        end
    `);
    expect(spec).not.toBeNull();
    expect(spec?.layout).toBe("LR");
    expect(spec?.nodes).toHaveLength(3);
    expect(spec?.edges).toHaveLength(2);
    expect(spec?.groups).toEqual([{ id: "backend", label: "Backend" }]);

    const patched = applyBoardPatchToSpec(spec!, {
      addNodes: [{ id: "D", label: "Worker" }],
      addEdges: [{ from: "B", to: "D", label: "jobs" }],
    });
    expect(patched.nodes).toHaveLength(4);
    const skeletons = boardSpecToExcalidrawSkeletons(patched);
    expect(skeletons.length).toBeGreaterThanOrEqual(5);

    // Rejects dangerous Mermaid markup/directives
    expect(parseMermaidToBoardSpec("%%{init: {'theme': 'dark'}}%%\ngraph TD\nA-->B")).toBeNull();
    expect(parseMermaidToBoardSpec("graph TD\nA[<img src=x>]-->B")).toBeNull();
  });

  it("extracts board references from board_create/board_update tool outputs", () => {
    const ref = boardRenderFromToolItem({
      toolName: "mcp__kingscode__board_create",
      output: {
        board: {
          boardId: "brd_1",
          title: "System Architecture",
          revision: 1,
          elementCount: 12,
        },
      },
    });
    expect(ref).toEqual({
      boardId: "brd_1",
      title: "System Architecture",
      revision: 1,
      elementCount: 12,
    });
  });
});
