/**
 * Pure, zero-DOM Excalidraw scene utilities shared across web & client:
 * - Scene validation, size/geometry bounds, and link sanitization (`kingscode://` & `https://`)
 * - Deterministic semantic summary for agent prompts & board reads
 * - Semantic diff engine for "Send edits to agent"
 * - Zero-DOM Mermaid flowchart/sequence parser -> constrained BoardDiagramSpec
 * - BoardDiagramSpec -> Excalidraw skeleton conversion (layout + groups + notes + links)
 * - Semantic patch application (`addNodes`, `updateNodes`, `removeIds`, `addEdges`, `addNotes`, `rename`)
 */

export const EXCALIDRAW_MAX_SCENE_BYTES = 2 * 1024 * 1024;
export const EXCALIDRAW_MAX_ELEMENTS = 5_000;
export const EXCALIDRAW_MAX_COORD = 1_000_000;
export const EXCALIDRAW_MAX_DIMENSION = 100_000;
export const EXCALIDRAW_SUMMARY_MAX_CHARS = 8_000;

export type BoardLayoutDirection = "TB" | "LR" | "grid";
export type BoardNodeShape = "rectangle" | "ellipse" | "diamond";
export type BoardEdgeStyle = "solid" | "dashed" | "dotted";

export interface BoardNodeSpec {
  readonly id: string;
  readonly label: string;
  readonly shape?: BoardNodeShape;
  readonly group?: string;
  readonly color?: string;
  readonly link?: string;
}

export interface BoardEdgeSpec {
  readonly id?: string;
  readonly from: string;
  readonly to: string;
  readonly label?: string;
  readonly style?: BoardEdgeStyle;
}

export interface BoardNoteSpec {
  readonly id?: string;
  readonly text: string;
  readonly near?: string;
  readonly color?: string;
}

export interface BoardGroupSpec {
  readonly id: string;
  readonly label: string;
}

export interface BoardDiagramSpec {
  readonly layout?: BoardLayoutDirection;
  readonly nodes: ReadonlyArray<BoardNodeSpec>;
  readonly edges?: ReadonlyArray<BoardEdgeSpec>;
  readonly notes?: ReadonlyArray<BoardNoteSpec>;
  readonly groups?: ReadonlyArray<BoardGroupSpec>;
}

export interface BoardPatchSpec {
  readonly rename?: string;
  readonly addNodes?: ReadonlyArray<BoardNodeSpec>;
  readonly updateNodes?: ReadonlyArray<{
    readonly id: string;
    readonly label?: string;
    readonly shape?: BoardNodeShape;
    readonly group?: string | null;
    readonly color?: string;
    readonly link?: string | null;
  }>;
  readonly removeIds?: ReadonlyArray<string>;
  readonly addEdges?: ReadonlyArray<BoardEdgeSpec>;
  readonly addNotes?: ReadonlyArray<BoardNoteSpec>;
}

export interface ExcalidrawRawElement {
  readonly id: string;
  readonly type: string;
  readonly x: number;
  readonly y: number;
  readonly width?: number;
  readonly height?: number;
  readonly text?: string;
  readonly originalText?: string;
  readonly name?: string | null;
  readonly link?: string | null;
  readonly isDeleted?: boolean;
  readonly containerId?: string | null;
  readonly frameId?: string | null;
  readonly groupIds?: ReadonlyArray<string>;
  readonly startBinding?: { readonly elementId?: string } | null;
  readonly endBinding?: { readonly elementId?: string } | null;
  readonly backgroundColor?: string;
  readonly strokeColor?: string;
  readonly strokeStyle?: string;
  readonly customData?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

export interface ExcalidrawSceneFile {
  readonly type?: string;
  readonly version?: number;
  readonly source?: string;
  readonly elements: ReadonlyArray<ExcalidrawRawElement>;
  readonly appState?: Record<string, unknown>;
  readonly files?: Record<string, unknown>;
}

export type KingsCodeBoardLink =
  | { readonly kind: "file"; readonly path: string; readonly line?: number }
  | { readonly kind: "thread"; readonly threadId: string }
  | {
      readonly kind: "issue";
      readonly tracker: string;
      readonly scope: string;
      readonly key: string;
    }
  | {
      readonly kind: "pr";
      readonly repository: string;
      readonly number: number;
    };

export function formatKingsCodeFileLink(relativePath: string, line?: number): string {
  const normalized = normalizeRelativeWorkspacePath(relativePath);
  if (normalized === null) return "";
  const encoded = normalized
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return line !== undefined && Number.isInteger(line) && line > 0
    ? `kingscode://file/${encoded}#L${line}`
    : `kingscode://file/${encoded}`;
}

export function formatKingsCodeThreadLink(threadId: string): string {
  const clean = threadId.trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(clean)) return "";
  return `kingscode://thread/${encodeURIComponent(clean)}`;
}

export function formatKingsCodeIssueLink(tracker: string, scope: string, key: string): string {
  return `kingscode://issue/${encodeURIComponent(tracker)}/${encodeURIComponent(scope)}/${encodeURIComponent(key)}`;
}

export function formatKingsCodePrLink(repository: string, number: number): string {
  return `kingscode://pr/${encodeURIComponent(repository)}/${number}`;
}

/**
 * Validates and normalizes a workspace-relative path. Rejects absolute paths, null bytes,
 * control characters, and `..` traversal segments.
 */
export function normalizeRelativeWorkspacePath(input: string): string | null {
  const trimmed = input.trim().replaceAll("\\", "/");
  if (
    trimmed.length === 0 ||
    trimmed.length > 1_024 ||
    trimmed.startsWith("/") ||
    /^[A-Za-z]:/.test(trimmed) ||
    /[\0\r\n]/.test(trimmed)
  ) {
    return null;
  }
  const segments: string[] = [];
  for (const part of trimmed.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") return null;
    segments.push(part);
  }
  return segments.length === 0 ? null : segments.join("/");
}

export function parseKingsCodeBoardLink(raw: string | null | undefined): KingsCodeBoardLink | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith("kingscode://")) return null;
  // Reject dot-segment traversal before URL normalization can collapse `..`.
  const withoutScheme = trimmed.slice("kingscode://".length);
  const pathPart = withoutScheme.split(/[?#]/, 1)[0] ?? "";
  if (/(?:^|[/\\])\.\.(?:[/\\]|$)/i.test(pathPart) || /%2e%2e/i.test(pathPart)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "kingscode:") return null;
  const host = parsed.hostname.toLowerCase();
  const rawPath = parsed.pathname.replace(/^\/+/, "");
  if (host === "file") {
    let decoded: string;
    try {
      decoded = rawPath
        .split("/")
        .map((segment) => decodeURIComponent(segment))
        .join("/");
    } catch {
      return null;
    }
    const normalized = normalizeRelativeWorkspacePath(decoded);
    if (normalized === null) return null;
    const hashMatch = /^#L(\d+)$/i.exec(parsed.hash);
    const line = hashMatch ? Number(hashMatch[1]) : undefined;
    return line !== undefined && Number.isSafeInteger(line) && line > 0
      ? { kind: "file", path: normalized, line }
      : { kind: "file", path: normalized };
  }
  if (host === "thread") {
    let threadId: string;
    try {
      threadId = decodeURIComponent(rawPath);
    } catch {
      return null;
    }
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(threadId)) return null;
    return { kind: "thread", threadId };
  }
  if (host === "issue") {
    const parts = rawPath.split("/");
    if (parts.length !== 3) return null;
    try {
      const tracker = decodeURIComponent(parts[0]!).trim();
      const scope = decodeURIComponent(parts[1]!).trim();
      const key = decodeURIComponent(parts[2]!).trim();
      if (!tracker || !scope || !key || tracker.length > 64 || scope.length > 256 || key.length > 64) {
        return null;
      }
      return { kind: "issue", tracker, scope, key };
    } catch {
      return null;
    }
  }
  if (host === "pr") {
    const parts = rawPath.split("/");
    if (parts.length !== 2) return null;
    try {
      const repository = decodeURIComponent(parts[0]!).trim();
      const number = Number(parts[1]);
      if (!repository || repository.length > 256 || !Number.isSafeInteger(number) || number <= 0) {
        return null;
      }
      return { kind: "pr", repository, number };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Only allows validated `kingscode://` internal links or `http://` / `https://` web URLs.
 * Rejects `javascript:`, `data:`, `file:`, `vbscript:`, etc.
 */
export function sanitizeExcalidrawLink(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2_048) return null;
  if (trimmed.toLowerCase().startsWith("kingscode://")) {
    return parseKingsCodeBoardLink(trimmed) !== null ? trimmed : null;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol === "https:" || url.protocol === "http:") {
      return url.toString();
    }
  } catch {
    return null;
  }
  return null;
}

function isFiniteBounded(value: unknown, limit: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= limit;
}

export type ParseSceneResult =
  | { readonly ok: true; readonly scene: ExcalidrawSceneFile }
  | { readonly ok: false; readonly error: string };

export function validateExcalidrawScene(value: unknown): ParseSceneResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "Excalidraw scene must be a JSON object." };
  }
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.elements)) {
    return { ok: false, error: "Excalidraw scene is missing an `elements` array." };
  }
  if (obj.elements.length > EXCALIDRAW_MAX_ELEMENTS) {
    return {
      ok: false,
      error: `Excalidraw scene exceeds the maximum of ${EXCALIDRAW_MAX_ELEMENTS} elements.`,
    };
  }
  const sanitizedElements: ExcalidrawRawElement[] = [];
  for (const item of obj.elements) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const el = item as Record<string, unknown>;
    if (typeof el.id !== "string" || el.id.length === 0 || el.id.length > 128) continue;
    if (typeof el.type !== "string" || el.type.length === 0 || el.type.length > 64) continue;
    // Strip embeddables/iframes for security.
    if (el.type === "embeddable" || el.type === "iframe") continue;
    if (!isFiniteBounded(el.x, EXCALIDRAW_MAX_COORD) || !isFiniteBounded(el.y, EXCALIDRAW_MAX_COORD)) {
      continue;
    }
    if (el.width !== undefined && !isFiniteBounded(el.width, EXCALIDRAW_MAX_DIMENSION)) continue;
    if (el.height !== undefined && !isFiniteBounded(el.height, EXCALIDRAW_MAX_DIMENSION)) continue;
    const rawLink = typeof el.link === "string" ? el.link : null;
    const safeLink = rawLink !== null ? sanitizeExcalidrawLink(rawLink) : null;
    sanitizedElements.push({
      ...(el as ExcalidrawRawElement),
      ...(rawLink !== null ? { link: safeLink } : {}),
    });
  }
  const appState =
    typeof obj.appState === "object" && obj.appState !== null && !Array.isArray(obj.appState)
      ? (obj.appState as Record<string, unknown>)
      : {};
  const files =
    typeof obj.files === "object" && obj.files !== null && !Array.isArray(obj.files)
      ? (obj.files as Record<string, unknown>)
      : {};
  return {
    ok: true,
    scene: {
      type: typeof obj.type === "string" ? obj.type : "excalidraw",
      version: typeof obj.version === "number" ? obj.version : 2,
      source: typeof obj.source === "string" ? obj.source : "kingscode",
      elements: sanitizedElements,
      appState,
      files,
    },
  };
}

export function parseExcalidrawScene(text: string): ParseSceneResult {
  if (text.length > EXCALIDRAW_MAX_SCENE_BYTES) {
    return {
      ok: false,
      error: "Excalidraw file exceeds the 2 MiB inline size limit.",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid Excalidraw JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return validateExcalidrawScene(parsed);
}

export interface SemanticBoardNode {
  readonly id: string;
  readonly type: string;
  readonly label: string;
  readonly x: number;
  readonly y: number;
  readonly frameId?: string;
  readonly link?: string;
}

export interface SemanticBoardEdge {
  readonly id: string;
  readonly fromId: string | null;
  readonly toId: string | null;
  readonly fromLabel: string;
  readonly toLabel: string;
  readonly label?: string;
}

export interface SemanticBoardGraph {
  readonly frames: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly nodes: ReadonlyArray<SemanticBoardNode>;
  readonly edges: ReadonlyArray<SemanticBoardEdge>;
  readonly standaloneTexts: ReadonlyArray<{ readonly id: string; readonly text: string; readonly link?: string }>;
  readonly links: ReadonlyArray<{ readonly label: string; readonly url: string }>;
  readonly elementCount: number;
}

function cleanLabel(text: string | null | undefined): string {
  if (typeof text !== "string") return "";
  return text.replace(/\s+/g, " ").trim().slice(0, 200);
}

export function extractSemanticBoardGraph(
  elements: ReadonlyArray<ExcalidrawRawElement>,
): SemanticBoardGraph {
  const active = elements.filter((el) => el.isDeleted !== true);
  const boundTextByContainer = new Map<string, string[]>();
  for (const el of active) {
    if (el.type === "text" && typeof el.containerId === "string" && el.containerId.length > 0) {
      const label = cleanLabel(el.text ?? el.originalText);
      if (label.length > 0) {
        const list = boundTextByContainer.get(el.containerId) ?? [];
        list.push(label);
        boundTextByContainer.set(el.containerId, list);
      }
    }
  }

  const frames: Array<{ id: string; name: string }> = [];
  const nodes: SemanticBoardNode[] = [];
  const nodeLabelById = new Map<string, string>();
  const standaloneTexts: Array<{ id: string; text: string; link?: string }> = [];
  const links: Array<{ label: string; url: string }> = [];
  const seenLinks = new Set<string>();

  const recordLink = (label: string, rawLink: string | null | undefined) => {
    const safe = sanitizeExcalidrawLink(rawLink);
    if (!safe) return;
    const key = `${label}::${safe}`;
    if (seenLinks.has(key)) return;
    seenLinks.add(key);
    links.push({ label: label || safe, url: safe });
  };

  for (const el of active) {
    if (el.type === "frame" || el.type === "magicframe") {
      const name = cleanLabel(el.name) || el.id;
      frames.push({ id: el.id, name });
      nodeLabelById.set(el.id, name);
      recordLink(name, el.link);
      continue;
    }
    if (el.type === "rectangle" || el.type === "ellipse" || el.type === "diamond" || el.type === "image") {
      const bound = boundTextByContainer.get(el.id)?.join(" / ") ?? "";
      const customLabel =
        typeof el.customData?.label === "string" ? cleanLabel(el.customData.label) : "";
      const label = bound || customLabel || (el.type === "image" ? "[image]" : `[${el.type}]`);
      const safeLink = sanitizeExcalidrawLink(el.link);
      nodes.push({
        id: el.id,
        type: el.type,
        label,
        x: Math.round(el.x),
        y: Math.round(el.y),
        ...(typeof el.frameId === "string" && el.frameId ? { frameId: el.frameId } : {}),
        ...(safeLink ? { link: safeLink } : {}),
      });
      nodeLabelById.set(el.id, label);
      recordLink(label, safeLink);
      continue;
    }
    if (el.type === "text" && !el.containerId) {
      const text = cleanLabel(el.text ?? el.originalText);
      if (text.length > 0) {
        const safeLink = sanitizeExcalidrawLink(el.link);
        standaloneTexts.push({
          id: el.id,
          text,
          ...(safeLink ? { link: safeLink } : {}),
        });
        nodeLabelById.set(el.id, text);
        recordLink(text, safeLink);
      }
    }
  }

  const edges: SemanticBoardEdge[] = [];
  for (const el of active) {
    if (el.type !== "arrow" && el.type !== "line") continue;
    const fromId =
      typeof el.startBinding?.elementId === "string" && el.startBinding.elementId.length > 0
        ? el.startBinding.elementId
        : null;
    const toId =
      typeof el.endBinding?.elementId === "string" && el.endBinding.elementId.length > 0
        ? el.endBinding.elementId
        : null;
    const label = boundTextByContainer.get(el.id)?.join(" / ") ?? "";
    if (fromId === null && toId === null && label.length === 0) continue;
    edges.push({
      id: el.id,
      fromId,
      toId,
      fromLabel: fromId ? (nodeLabelById.get(fromId) ?? fromId) : "(unattached)",
      toLabel: toId ? (nodeLabelById.get(toId) ?? toId) : "(unattached)",
      ...(label.length > 0 ? { label } : {}),
    });
  }

  return {
    frames,
    nodes,
    edges,
    standaloneTexts,
    links,
    elementCount: active.length,
  };
}

export function summarizeExcalidrawScene(
  elements: ReadonlyArray<ExcalidrawRawElement>,
  options?: { readonly title?: string; readonly maxChars?: number },
): string {
  const maxChars = options?.maxChars ?? EXCALIDRAW_SUMMARY_MAX_CHARS;
  const graph = extractSemanticBoardGraph(elements);
  const lines: string[] = [];
  if (options?.title) {
    lines.push(`Diagram: ${options.title} (${graph.elementCount} elements)`);
  } else {
    lines.push(`Diagram (${graph.elementCount} elements)`);
  }
  if (graph.frames.length > 0) {
    lines.push(`Groups/Frames: ${graph.frames.map((frame) => frame.name).join(", ")}`);
  }
  if (graph.nodes.length > 0) {
    lines.push("Shapes:");
    for (const node of graph.nodes.slice(0, 80)) {
      const linkSuffix = node.link ? ` [${node.link}]` : "";
      lines.push(`- ${node.label} (${node.type})${linkSuffix}`);
    }
    if (graph.nodes.length > 80) {
      lines.push(`- … and ${graph.nodes.length - 80} more shapes`);
    }
  }
  if (graph.edges.length > 0) {
    lines.push("Connections:");
    for (const edge of graph.edges.slice(0, 80)) {
      const edgeLabel = edge.label ? ` --(${edge.label})--> ` : " --> ";
      lines.push(`- ${edge.fromLabel}${edgeLabel}${edge.toLabel}`);
    }
    if (graph.edges.length > 80) {
      lines.push(`- … and ${graph.edges.length - 80} more connections`);
    }
  }
  if (graph.standaloneTexts.length > 0) {
    lines.push("Notes / Labels:");
    for (const note of graph.standaloneTexts.slice(0, 60)) {
      const linkSuffix = note.link ? ` [${note.link}]` : "";
      lines.push(`- ${note.text}${linkSuffix}`);
    }
  }
  if (graph.links.length > 0) {
    const fileLinks = graph.links
      .map((entry) => ({ ...entry, parsed: parseKingsCodeBoardLink(entry.url) }))
      .filter((entry) => entry.parsed !== null);
    if (fileLinks.length > 0) {
      lines.push("Linked KingsCode targets:");
      for (const link of fileLinks.slice(0, 40)) {
        lines.push(`- ${link.label}: ${link.url}`);
      }
    }
  }
  const text = lines.join("\n");
  return text.length > maxChars ? `${text.slice(0, maxChars - 16)}\n… truncated …` : text;
}

export interface ExcalidrawSceneDiff {
  readonly addedNodes: ReadonlyArray<string>;
  readonly removedNodes: ReadonlyArray<string>;
  readonly renamedNodes: ReadonlyArray<{ readonly before: string; readonly after: string }>;
  readonly addedEdges: ReadonlyArray<string>;
  readonly removedEdges: ReadonlyArray<string>;
  readonly addedNotes: ReadonlyArray<string>;
  readonly removedNotes: ReadonlyArray<string>;
  readonly movedNodeCount: number;
  readonly totalChanges: number;
  readonly summary: string;
}

function edgeSignature(edge: SemanticBoardEdge): string {
  const label = edge.label ? ` (${edge.label})` : "";
  return `${edge.fromLabel} -> ${edge.toLabel}${label}`;
}

export function diffExcalidrawScenes(
  beforeElements: ReadonlyArray<ExcalidrawRawElement>,
  afterElements: ReadonlyArray<ExcalidrawRawElement>,
): ExcalidrawSceneDiff {
  const before = extractSemanticBoardGraph(beforeElements);
  const after = extractSemanticBoardGraph(afterElements);

  const beforeNodesById = new Map(before.nodes.map((node) => [node.id, node]));
  const afterNodesById = new Map(after.nodes.map((node) => [node.id, node]));

  const addedNodes: string[] = [];
  const removedNodes: string[] = [];
  const renamedNodes: Array<{ before: string; after: string }> = [];
  let movedNodeCount = 0;

  for (const [id, node] of afterNodesById) {
    const prev = beforeNodesById.get(id);
    if (!prev) {
      addedNodes.push(node.label);
    } else {
      if (prev.label !== node.label) {
        renamedNodes.push({ before: prev.label, after: node.label });
      }
      if (Math.hypot(prev.x - node.x, prev.y - node.y) >= 24) {
        movedNodeCount += 1;
      }
    }
  }
  for (const [id, prev] of beforeNodesById) {
    if (!afterNodesById.has(id)) {
      removedNodes.push(prev.label);
    }
  }

  const beforeEdgeSet = new Set(before.edges.map(edgeSignature));
  const afterEdgeSet = new Set(after.edges.map(edgeSignature));
  const addedEdges = [...afterEdgeSet].filter((sig) => !beforeEdgeSet.has(sig));
  const removedEdges = [...beforeEdgeSet].filter((sig) => !afterEdgeSet.has(sig));

  const beforeNoteSet = new Set(before.standaloneTexts.map((n) => n.text));
  const afterNoteSet = new Set(after.standaloneTexts.map((n) => n.text));
  const addedNotes = [...afterNoteSet].filter((text) => !beforeNoteSet.has(text));
  const removedNotes = [...beforeNoteSet].filter((text) => !afterNoteSet.has(text));

  const totalChanges =
    addedNodes.length +
    removedNodes.length +
    renamedNodes.length +
    addedEdges.length +
    removedEdges.length +
    addedNotes.length +
    removedNotes.length +
    (movedNodeCount > 0 ? 1 : 0);

  const lines: string[] = [];
  if (addedNodes.length > 0) lines.push(`Added shapes: ${addedNodes.join(", ")}`);
  if (removedNodes.length > 0) lines.push(`Removed shapes: ${removedNodes.join(", ")}`);
  if (renamedNodes.length > 0) {
    lines.push(
      `Renamed shapes: ${renamedNodes.map((r) => `"${r.before}" -> "${r.after}"`).join(", ")}`,
    );
  }
  if (addedEdges.length > 0) lines.push(`Added connections: ${addedEdges.join("; ")}`);
  if (removedEdges.length > 0) lines.push(`Removed connections: ${removedEdges.join("; ")}`);
  if (addedNotes.length > 0) lines.push(`Added notes: ${addedNotes.map((n) => `"${n}"`).join(", ")}`);
  if (removedNotes.length > 0) {
    lines.push(`Removed notes: ${removedNotes.map((n) => `"${n}"`).join(", ")}`);
  }
  if (movedNodeCount > 0) {
    lines.push(`Repositioned ${movedNodeCount} shape${movedNodeCount === 1 ? "" : "s"}.`);
  }

  return {
    addedNodes,
    removedNodes,
    renamedNodes,
    addedEdges,
    removedEdges,
    addedNotes,
    removedNotes,
    movedNodeCount,
    totalChanges,
    summary: lines.length > 0 ? lines.join("\n") : "Minor visual/style edits.",
  };
}

/**
 * Zero-DOM Mermaid flowchart/graph & sequence diagram parser.
 * Rejects markup/config directives and converts safe Mermaid syntax into a `BoardDiagramSpec`.
 */
export function parseMermaidToBoardSpec(source: string): BoardDiagramSpec | null {
  const trimmed = source.trim();
  if (trimmed.length === 0 || trimmed.length > 64_000) return null;
  if (/%%\s*\{|<\/?[A-Za-z]|(?:https?|data|blob|file):/i.test(trimmed)) return null;

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.replace(/%%.*$/, "").trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;

  const first = lines[0]!;
  if (/^sequenceDiagram\b/i.test(first)) {
    return parseMermaidSequence(lines.slice(1));
  }
  const graphHeader = /^(?:flowchart|graph)\s+(TD|TB|BT|LR|RL)\b/i.exec(first);
  const layout: BoardLayoutDirection =
    graphHeader && (graphHeader[1]!.toUpperCase() === "LR" || graphHeader[1]!.toUpperCase() === "RL")
      ? "LR"
      : "TB";
  const bodyLines = graphHeader ? lines.slice(1) : lines;
  return parseMermaidFlowchart(bodyLines, layout);
}

function parseMermaidSequence(lines: ReadonlyArray<string>): BoardDiagramSpec | null {
  const nodes = new Map<string, BoardNodeSpec>();
  const edges: BoardEdgeSpec[] = [];
  const notes: BoardNoteSpec[] = [];

  const ensureActor = (id: string, label?: string) => {
    if (!nodes.has(id)) {
      nodes.set(id, { id, label: label ?? id, shape: "rectangle" });
    }
  };

  for (const line of lines) {
    const partMatch = /^(?:participant|actor)\s+([A-Za-z0-9_-]+)(?:\s+as\s+(.+))?$/i.exec(line);
    if (partMatch) {
      ensureActor(partMatch[1]!, partMatch[2]?.trim());
      continue;
    }
    const msgMatch = /^([A-Za-z0-9_-]+)\s*(-->>|->>|-->|->)\s*([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(
      line,
    );
    if (msgMatch) {
      const from = msgMatch[1]!;
      const arrow = msgMatch[2]!;
      const to = msgMatch[3]!;
      const label = msgMatch[4]!.trim();
      ensureActor(from);
      ensureActor(to);
      edges.push({
        from,
        to,
        label,
        style: arrow.startsWith("--") ? "dashed" : "solid",
      });
      continue;
    }
    const noteMatch = /^Note\s+(?:over|right of|left of)\s+([A-Za-z0-9_-]+)\s*:\s*(.+)$/i.exec(
      line,
    );
    if (noteMatch) {
      notes.push({ text: noteMatch[2]!.trim(), near: noteMatch[1]! });
    }
  }
  if (nodes.size === 0) return null;
  return { layout: "LR", nodes: [...nodes.values()], edges, notes };
}

function parseMermaidNodeToken(raw: string): { id: string; label?: string; shape?: BoardNodeShape } | null {
  const token = raw.trim();
  if (!token) return null;
  const patterns: ReadonlyArray<{ regex: RegExp; shape: BoardNodeShape }> = [
    { regex: /^([A-Za-z0-9_-]+)\(\((.+)\)\)$/, shape: "ellipse" },
    { regex: /^([A-Za-z0-9_-]+)\{(.+)\}$/, shape: "diamond" },
    { regex: /^([A-Za-z0-9_-]+)\[(.+)\]$/, shape: "rectangle" },
    { regex: /^([A-Za-z0-9_-]+)\((.+)\)$/, shape: "rectangle" },
  ];
  for (const { regex, shape } of patterns) {
    const match = regex.exec(token);
    if (match) {
      const id = match[1]!;
      const label = match[2]!.trim().replace(/^["']|["']$/g, "");
      return { id, label, shape };
    }
  }
  if (/^[A-Za-z0-9_-]+$/.test(token)) {
    return { id: token };
  }
  return null;
}

function parseMermaidFlowchart(
  lines: ReadonlyArray<string>,
  layout: BoardLayoutDirection,
): BoardDiagramSpec | null {
  const nodes = new Map<string, BoardNodeSpec>();
  const edges: BoardEdgeSpec[] = [];
  const groups: BoardGroupSpec[] = [];
  const groupStack: string[] = [];

  const registerNode = (token: { id: string; label?: string; shape?: BoardNodeShape }) => {
    const existing = nodes.get(token.id);
    const currentGroup = groupStack.at(-1);
    if (!existing) {
      nodes.set(token.id, {
        id: token.id,
        label: token.label ?? token.id,
        shape: token.shape ?? "rectangle",
        ...(currentGroup ? { group: currentGroup } : {}),
      });
    } else if (token.label !== undefined) {
      nodes.set(token.id, {
        ...existing,
        label: token.label,
        shape: token.shape ?? existing.shape ?? "rectangle",
        ...(currentGroup && !existing.group ? { group: currentGroup } : {}),
      });
    }
  };

  for (const line of lines) {
    const subMatch = /^subgraph\s+([A-Za-z0-9_-]+)(?:\s*\[(.+)\])?$/i.exec(line);
    if (subMatch) {
      const id = subMatch[1]!;
      const label = (subMatch[2] ?? id).trim().replace(/^["']|["']$/g, "");
      groups.push({ id, label });
      groupStack.push(id);
      continue;
    }
    if (/^end$/i.test(line)) {
      groupStack.pop();
      continue;
    }
    if (/^(?:style|classDef|class|click|linkStyle)\b/i.test(line)) continue;

    // Edge formats: A -->|label| B, A -- label --> B, A -.-> B, A ==> B
    const edgeMatch =
      /^(.+?)\s*(?:(-->|-\.->|==>|--)\s*(?:\|([^|]+)\|)?|(--)\s+([^-\n]+?)\s*(-->))\s*(.+)$/.exec(
        line,
      );
    if (edgeMatch) {
      const left = parseMermaidNodeToken(edgeMatch[1]!);
      const right = parseMermaidNodeToken(edgeMatch[7]!);
      if (left && right) {
        registerNode(left);
        registerNode(right);
        const rawArrow = edgeMatch[2] ?? edgeMatch[6] ?? "-->";
        const label = (edgeMatch[3] ?? edgeMatch[5] ?? "").trim();
        edges.push({
          from: left.id,
          to: right.id,
          ...(label ? { label } : {}),
          style: rawArrow.includes(".") ? "dashed" : "solid",
        });
        continue;
      }
    }
    const standalone = parseMermaidNodeToken(line.replace(/;$/, ""));
    if (standalone) registerNode(standalone);
  }

  if (nodes.size === 0) return null;
  return {
    layout,
    nodes: [...nodes.values()],
    edges,
    ...(groups.length > 0 ? { groups } : {}),
  };
}

export function applyBoardPatchToSpec(
  spec: BoardDiagramSpec,
  patch: BoardPatchSpec,
): BoardDiagramSpec {
  const removeSet = new Set(patch.removeIds ?? []);
  const nodesMap = new Map<string, BoardNodeSpec>();
  for (const node of spec.nodes) {
    if (!removeSet.has(node.id)) {
      nodesMap.set(node.id, node);
    }
  }
  for (const update of patch.updateNodes ?? []) {
    const existing = nodesMap.get(update.id);
    if (!existing) continue;
    const nextGroup = update.group === null ? undefined : (update.group ?? existing.group);
    const nextLink = update.link === null ? undefined : (update.link ?? existing.link);
    const nextShape = update.shape ?? existing.shape;
    const nextColor = update.color ?? existing.color;
    nodesMap.set(update.id, {
      id: existing.id,
      label: update.label ?? existing.label,
      ...(nextShape !== undefined ? { shape: nextShape } : {}),
      ...(nextColor !== undefined ? { color: nextColor } : {}),
      ...(nextGroup !== undefined ? { group: nextGroup } : {}),
      ...(nextLink !== undefined ? { link: nextLink } : {}),
    });
  }
  for (const added of patch.addNodes ?? []) {
    if (!removeSet.has(added.id)) {
      nodesMap.set(added.id, added);
    }
  }

  const keptEdges = (spec.edges ?? []).filter(
    (edge) =>
      (!edge.id || !removeSet.has(edge.id)) &&
      !removeSet.has(edge.from) &&
      !removeSet.has(edge.to) &&
      nodesMap.has(edge.from) &&
      nodesMap.has(edge.to),
  );
  const nextEdges = [
    ...keptEdges,
    ...(patch.addEdges ?? []).filter((edge) => nodesMap.has(edge.from) && nodesMap.has(edge.to)),
  ];

  const keptNotes = (spec.notes ?? []).filter(
    (note) => (!note.id || !removeSet.has(note.id)) && (!note.near || !removeSet.has(note.near)),
  );
  const nextNotes = [...keptNotes, ...(patch.addNotes ?? [])];

  return {
    ...(spec.layout ? { layout: spec.layout } : {}),
    nodes: [...nodesMap.values()],
    edges: nextEdges,
    notes: nextNotes,
    ...(spec.groups ? { groups: spec.groups.filter((g) => !removeSet.has(g.id)) } : {}),
  };
}

const COLOR_FILL_PALETTE: Readonly<Record<string, { bg: string; stroke: string }>> = {
  blue: { bg: "#a5d8ff", stroke: "#1971c2" },
  green: { bg: "#b2f2bb", stroke: "#2f9e44" },
  yellow: { bg: "#ffec99", stroke: "#f08c00" },
  orange: { bg: "#ffd8a8", stroke: "#e8590c" },
  red: { bg: "#ffc9c9", stroke: "#e03131" },
  purple: { bg: "#d0bfff", stroke: "#6741d9" },
  gray: { bg: "#e9ecef", stroke: "#495057" },
};

function resolveNodeColors(color?: string): { bg: string; stroke: string } {
  if (!color) return COLOR_FILL_PALETTE.blue!;
  const named = COLOR_FILL_PALETTE[color.toLowerCase()];
  if (named) return named;
  if (/^#[0-9a-f]{3,8}$/i.test(color)) return { bg: color, stroke: "#1e1e1e" };
  return COLOR_FILL_PALETTE.blue!;
}

/**
 * Converts a `BoardDiagramSpec` into Excalidraw element skeletons compatible with
 * `@excalidraw/excalidraw`'s `convertToExcalidrawElements(...)`.
 * Performs clean deterministic topological layering (`TB` / `LR` / `grid`) so shapes never overlap.
 */
export function boardSpecToExcalidrawSkeletons(
  spec: BoardDiagramSpec,
): ReadonlyArray<Record<string, unknown>> {
  const layout = spec.layout ?? "TB";
  const nodes = spec.nodes.slice(0, 200);
  const edges = (spec.edges ?? []).slice(0, 400);
  const notes = (spec.notes ?? []).slice(0, 100);

  const nodeIds = new Set(nodes.map((n) => n.id));
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const node of nodes) {
    inDegree.set(node.id, 0);
    outgoing.set(node.id, []);
  }
  for (const edge of edges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to) || edge.from === edge.to) continue;
    outgoing.get(edge.from)!.push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  // Assign topological ranks (with cycle-safe BFS)
  const rank = new Map<string, number>();
  const queue: string[] = [];
  for (const node of nodes) {
    if ((inDegree.get(node.id) ?? 0) === 0) {
      rank.set(node.id, 0);
      queue.push(node.id);
    }
  }
  let head = 0;
  while (head < queue.length) {
    const id = queue[head++]!;
    const currentRank = rank.get(id) ?? 0;
    for (const next of outgoing.get(id) ?? []) {
      const candidate = currentRank + 1;
      if (candidate > (rank.get(next) ?? -1) && candidate <= nodes.length) {
        rank.set(next, candidate);
      }
      const remaining = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, remaining);
      if (remaining === 0) queue.push(next);
    }
  }
  for (const node of nodes) {
    if (!rank.has(node.id)) rank.set(node.id, 0);
  }

  const NODE_W = 200;
  const NODE_H = 84;
  const GAP_X = 72;
  const GAP_Y = 76;

  const positions = new Map<string, { x: number; y: number; w: number; h: number }>();

  if (layout === "grid") {
    const cols = Math.max(1, Math.ceil(Math.sqrt(nodes.length)));
    nodes.forEach((node, index) => {
      const col = index % cols;
      const row = Math.floor(index / cols);
      const w = Math.max(NODE_W, Math.min(320, node.label.length * 9 + 48));
      positions.set(node.id, {
        x: 80 + col * (NODE_W + GAP_X + 40),
        y: 80 + row * (NODE_H + GAP_Y),
        w,
        h: NODE_H,
      });
    });
  } else {
    const layers = new Map<number, BoardNodeSpec[]>();
    for (const node of nodes) {
      const r = rank.get(node.id) ?? 0;
      const list = layers.get(r) ?? [];
      list.push(node);
      layers.set(r, list);
    }
    const sortedRanks = [...layers.keys()].sort((a, b) => a - b);
    for (const r of sortedRanks) {
      const layerNodes = layers.get(r)!;
      layerNodes.forEach((node, idx) => {
        const w = Math.max(NODE_W, Math.min(320, node.label.length * 9 + 48));
        const h = node.shape === "diamond" ? 104 : NODE_H;
        const x =
          layout === "LR"
            ? 80 + r * (NODE_W + GAP_X + 70)
            : 80 + idx * (NODE_W + GAP_X + 40);
        const y =
          layout === "LR"
            ? 80 + idx * (NODE_H + GAP_Y)
            : 80 + r * (NODE_H + GAP_Y + 24);
        positions.set(node.id, { x, y, w, h });
      });
    }
  }

  const skeletons: Array<Record<string, unknown>> = [];

  // Group frames (computed from bounding box of member nodes)
  for (const group of spec.groups ?? []) {
    const members = nodes.filter((n) => n.group === group.id);
    if (members.length === 0) continue;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const member of members) {
      const pos = positions.get(member.id);
      if (!pos) continue;
      minX = Math.min(minX, pos.x);
      minY = Math.min(minY, pos.y);
      maxX = Math.max(maxX, pos.x + pos.w);
      maxY = Math.max(maxY, pos.y + pos.h);
    }
    if (!Number.isFinite(minX)) continue;
    skeletons.push({
      id: `frame_${group.id}`,
      type: "frame",
      name: group.label,
      x: minX - 32,
      y: minY - 40,
      width: maxX - minX + 64,
      height: maxY - minY + 72,
    });
  }

  // Shape nodes
  for (const node of nodes) {
    const pos = positions.get(node.id);
    if (!pos) continue;
    const { bg, stroke } = resolveNodeColors(node.color);
    const safeLink = sanitizeExcalidrawLink(node.link);
    skeletons.push({
      id: node.id,
      type: node.shape ?? "rectangle",
      x: pos.x,
      y: pos.y,
      width: pos.w,
      height: pos.h,
      backgroundColor: bg,
      strokeColor: stroke,
      fillStyle: "solid",
      roughness: 1,
      roundness: node.shape === "ellipse" ? null : { type: 3 },
      label: { text: node.label, fontSize: 18 },
      ...(safeLink ? { link: safeLink } : {}),
      ...(node.group ? { frameId: `frame_${node.group}` } : {}),
      customData: { specNodeId: node.id, label: node.label },
    });
  }

  // Bound arrows
  edges.forEach((edge, idx) => {
    const fromPos = positions.get(edge.from);
    const toPos = positions.get(edge.to);
    if (!fromPos || !toPos) return;
    const startX = fromPos.x + fromPos.w / 2;
    const startY = fromPos.y + fromPos.h / 2;
    const endX = toPos.x + toPos.w / 2;
    const endY = toPos.y + toPos.h / 2;
    skeletons.push({
      id: edge.id ?? `edge_${idx}_${edge.from}_${edge.to}`,
      type: "arrow",
      x: startX,
      y: startY,
      width: endX - startX,
      height: endY - startY,
      strokeStyle: edge.style ?? "solid",
      strokeColor: "#495057",
      start: { id: edge.from },
      end: { id: edge.to },
      ...(edge.label ? { label: { text: edge.label, fontSize: 15 } } : {}),
    });
  });

  // Sticky notes
  notes.forEach((note, idx) => {
    const anchor = note.near ? positions.get(note.near) : undefined;
    const x = anchor ? anchor.x + anchor.w + 28 : 80 + idx * 220;
    const y = anchor ? anchor.y - 12 : 40;
    const { bg, stroke } = resolveNodeColors(note.color ?? "yellow");
    skeletons.push({
      id: note.id ?? `note_${idx}`,
      type: "rectangle",
      x,
      y,
      width: 210,
      height: 92,
      backgroundColor: bg,
      strokeColor: stroke,
      fillStyle: "solid",
      strokeStyle: "dashed",
      label: { text: note.text, fontSize: 15 },
      customData: { isNote: true, near: note.near },
    });
  });

  return skeletons;
}
