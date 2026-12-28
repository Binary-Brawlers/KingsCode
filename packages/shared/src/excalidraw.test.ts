import { describe, expect, it } from "vite-plus/test";

import { readBoardToolReference } from "./boardRef.ts";
import {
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

    const skeletons = boardSpecToExcalidrawSkeletons(spec!);
    expect(skeletons).toHaveLength(6);
    // Excalidraw throws on a frame without children.
    expect(skeletons.find((el) => el.type === "frame")?.children).toEqual(["A", "B", "C"]);

    // Rejects dangerous Mermaid markup/directives
    expect(parseMermaidToBoardSpec("%%{init: {'theme': 'dark'}}%%\ngraph TD\nA-->B")).toBeNull();
    expect(parseMermaidToBoardSpec("graph TD\nA[<img src=x>]-->B")).toBeNull();
  });

  it("reads the Mermaid link forms agents write", () => {
    const edges = (body: string) =>
      parseMermaidToBoardSpec(`graph TD\n${body}`)?.edges?.map((edge) =>
        [edge.from, edge.label ?? "", edge.to, edge.style].join("|"),
      );
    expect(edges("A --> B --> C")).toEqual(["A||B|solid", "B||C|solid"]);
    expect(edges("A & B --> C;")).toEqual(["A||C|solid", "B||C|solid"]);
    expect(edges("A -- sends --> B")).toEqual(["A|sends|B|solid"]);
    expect(edges("A -. maybe .-> B")).toEqual(["A|maybe|B|dashed"]);
    expect(edges("A[Say --> hi] ==>|go| B[(DB)]")).toEqual(["A|go|B|solid"]);
    expect(edges("A --- B")).toEqual(["A||B|solid"]);
    expect(edges("my-app-->web-ui")).toEqual(["my-app||web-ui|solid"]);
    expect(parseMermaidToBoardSpec("graph TD\nA[Line<br/>two]")?.nodes[0]?.label).toBe("Line two");
    // A link it cannot read fails the diagram instead of dropping the link.
    expect(parseMermaidToBoardSpec("graph TD\nA --> B[unclosed")).toBeNull();
  });

  it("opens empty files as a blank canvas and reports scenes it cannot keep whole", () => {
    expect(parseExcalidrawScene("  \n")).toMatchObject({ ok: true, lossy: false });
    const box = { id: "a", type: "rectangle", x: 0, y: 0 };
    const lossy = (element: object) => {
      const parsed = parseExcalidrawScene(JSON.stringify({ elements: [box, element] }));
      return parsed.ok && parsed.lossy;
    };
    expect(lossy({ ...box, id: "b" })).toBe(false);
    expect(lossy({ ...box, id: "b", type: "embeddable" })).toBe(true);
    expect(lossy({ ...box, id: "b", link: "mailto:a@example.com" })).toBe(true);
  });

  it("notices an arrow moved between shapes with the same label", () => {
    const shape = (id: string, x: number) => [
      { id, type: "rectangle", x, y: 0, width: 100, height: 60 },
      { id: `${id}_t`, type: "text", x, y: 0, text: "Worker", containerId: id },
    ];
    const scene = (target: string) => [
      ...shape("a", 0),
      ...shape("b", 200),
      { id: "api", type: "ellipse", x: 0, y: 200, width: 100, height: 60 },
      {
        id: "arrow",
        type: "arrow",
        x: 0,
        y: 0,
        startBinding: { elementId: "api" },
        endBinding: { elementId: target },
      },
    ];
    expect(diffExcalidrawScenes(scene("a"), scene("a")).totalChanges).toBe(0);
    const diff = diffExcalidrawScenes(scene("a"), scene("b"));
    expect(diff.addedEdges).toHaveLength(1);
    expect(diff.removedEdges).toHaveLength(1);
  });

  it("counts restyling, link edits and one of two equal arrows going away", () => {
    const box = { id: "a", type: "rectangle", x: 0, y: 0, width: 100, height: 60 };
    const other = { ...box, id: "b", x: 300 };
    const arrow = (id: string) => ({
      id,
      type: "arrow",
      x: 0,
      y: 0,
      startBinding: { elementId: "a" },
      endBinding: { elementId: "b" },
    });
    const changes = (after: object[], before: object[] = [box, other, arrow("e1"), arrow("e2")]) =>
      diffExcalidrawScenes(before as never, after as never);
    const arrows = [arrow("e1"), arrow("e2")];
    // Excalidraw fills in defaults and rounds sizes when it opens a scene.
    expect(changes([{ ...box, opacity: 100, width: 100.4 }, other, ...arrows]).totalChanges).toBe(0);
    const recolored = changes(
      [{ ...box, backgroundColor: "#fff" }],
      [{ ...box, backgroundColor: "#000" }],
    );
    expect(recolored).toMatchObject({ totalChanges: 1, summary: "Minor visual/style edits." });
    expect(changes([{ ...box, angle: 1 }], [{ ...box, angle: 0 }]).totalChanges).toBe(1);
    const line = { id: "l", type: "line", x: 0, y: 0, width: 50, height: 0 };
    expect(changes([{ ...line, x: 100 }], [line]).totalChanges).toBe(1);
    expect(changes([box, other, arrow("e1")]).removedEdges).toHaveLength(1);
    const linked = (path: string) => [{ ...box, link: `kingscode://file/${path}` }];
    expect(changes(linked("src/b.ts"), linked("src/a.ts"))).toMatchObject({
      totalChanges: 1,
      relinkedNodes: ["[rectangle] [kingscode://file/src/b.ts]"],
    });
  });

  it("refuses Mermaid diagrams it cannot draw whole", () => {
    const nodes = (count: number) =>
      `graph TD\n${Array.from({ length: count }, (_, n) => `N${n}`).join("\n")}`;
    expect(parseMermaidToBoardSpec(nodes(200))?.nodes).toHaveLength(200);
    expect(parseMermaidToBoardSpec(nodes(201))).toBeNull();
    const many = Array.from({ length: 30 }, () => "A").join(" & ");
    expect(parseMermaidToBoardSpec(`graph TD\n${many} --> ${many}`)).toBeNull();
  });

  it("measures the scene limit in bytes", () => {
    const scene = (text: string) =>
      JSON.stringify({ elements: [{ id: "t", type: "text", x: 0, y: 0, text }] });
    expect(parseExcalidrawScene(scene("a".repeat(750_000))).ok).toBe(true);
    expect(parseExcalidrawScene(scene("界".repeat(750_000))).ok).toBe(false);
  });

  it("keeps an id the spec asked for over a generated frame id", () => {
    const skeletons = boardSpecToExcalidrawSkeletons({
      nodes: [
        { id: "a", label: "A", group: "g" },
        { id: "b", label: "B" },
      ],
      edges: [{ id: "frame_g", from: "a", to: "b" }],
      groups: [{ id: "g", label: "G" }],
    });
    expect(skeletons.find((el) => el.type === "arrow")?.id).toBe("frame_g");
    expect(new Set(skeletons.map((el) => el.id)).size).toBe(skeletons.length);
  });

  it("never gives two drawn elements the same id", () => {
    const ids = boardSpecToExcalidrawSkeletons({
      nodes: [
        { id: "edge_0", label: "A" },
        { id: "note_0", label: "B" },
      ],
      edges: [
        { from: "edge_0", to: "note_0" },
        { id: "edge_0", from: "note_0", to: "edge_0" },
      ],
      notes: [{ text: "N" }],
    }).map((el) => el.id);
    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
  });

  it("draws arrows from outline to outline, also straight down", () => {
    const skeletons = boardSpecToExcalidrawSkeletons({
      nodes: [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
      ],
      edges: [{ from: "a", to: "b" }],
    });
    const byId = (id: string) => skeletons.find((el) => el.id === id) as Record<string, number>;
    const arrow = skeletons.find((el) => el.type === "arrow")!;
    const [, [dx, dy]] = arrow.points as [number, number][] as [
      [number, number],
      [number, number],
    ];
    const [a, b] = [byId("a"), byId("b")];
    expect(dx).toBe(0);
    expect(arrow.y).toBeGreaterThanOrEqual(a.y! + a.height!);
    expect((arrow.y as number) + dy).toBeLessThanOrEqual(b.y!);
  });

  it("measures titles in characters, like the server", () => {
    const board = { boardId: "brd_1", title: "😀".repeat(200), revision: 1, elementCount: 0 };
    expect(readBoardToolReference(board)?.title).toBe(board.title);
    expect(readBoardToolReference({ ...board, title: "😀".repeat(201) })).toBeUndefined();
  });

  it("counts freehand strokes as changes", () => {
    const diff = diffExcalidrawScenes([], [{ id: "pen", type: "freedraw", x: 0, y: 0 }]);
    expect(diff.totalChanges).toBe(1);
    expect(diff.summary).toContain("see the image");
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
