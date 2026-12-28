/**
 * Pure, zero-DOM Excalidraw scene utilities shared across web & client:
 * - Scene validation, size/geometry bounds, and link sanitization (`kingscode://` & `https://`)
 * - Deterministic semantic summary for agent prompts & board reads
 * - Semantic diff engine for "Send edits to agent"
 * - Zero-DOM Mermaid flowchart/sequence parser -> constrained BoardDiagramSpec
 * - BoardDiagramSpec -> Excalidraw skeleton conversion (layout + groups + notes + links)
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
  | {
      readonly ok: true;
      readonly scene: ExcalidrawSceneFile;
      /** Whether sanitizing dropped elements or links, so saving the scene would lose them. */
      readonly lossy: boolean;
    }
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
  let droppedLinks = 0;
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
    if (rawLink && safeLink === null) droppedLinks += 1;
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
    lossy: droppedLinks > 0 || sanitizedElements.length < obj.elements.length,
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
  // The length alone settles most files; only one near the limit needs encoding.
  if (
    text.length > EXCALIDRAW_MAX_SCENE_BYTES ||
    (text.length * 3 > EXCALIDRAW_MAX_SCENE_BYTES &&
      new TextEncoder().encode(text).byteLength > EXCALIDRAW_MAX_SCENE_BYTES)
  ) {
    return {
      ok: false,
      error: "Excalidraw file exceeds the 2 MiB inline size limit.",
    };
  }
  // A new, empty file is a blank canvas.
  if (text.trim().length === 0) return validateExcalidrawScene({ elements: [] });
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
      if (el.customData?.isNote === true) {
        standaloneTexts.push({ id: el.id, text: label, ...(safeLink ? { link: safeLink } : {}) });
        nodeLabelById.set(el.id, label);
        recordLink(label, safeLink);
        continue;
      }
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
  readonly relinkedNodes: ReadonlyArray<string>;
  readonly addedEdges: ReadonlyArray<string>;
  readonly removedEdges: ReadonlyArray<string>;
  readonly addedNotes: ReadonlyArray<string>;
  readonly removedNotes: ReadonlyArray<string>;
  readonly movedNodeCount: number;
  /** Freehand strokes and lines or arrows attached to nothing: only visible in the image. */
  readonly addedDrawingCount: number;
  readonly removedDrawingCount: number;
  readonly totalChanges: number;
  readonly summary: string;
}

/** Connections keyed by what they join, so two shapes with the same label stay apart. */
function describeEdges(edges: ReadonlyArray<SemanticBoardEdge>): Array<[string, string]> {
  return edges.map((edge) => [
    JSON.stringify([edge.fromId, edge.toId, edge.label ?? ""]),
    `${edge.fromLabel} -> ${edge.toLabel}${edge.label ? ` (${edge.label})` : ""}`,
  ]);
}

/** The texts of `items` with no partner in `other`. One of two equal arrows going away counts. */
function onlyIn(
  items: ReadonlyArray<readonly [string, string]>,
  other: ReadonlyArray<readonly [string, string]>,
): string[] {
  const unmatched = new Map<string, number>();
  for (const [key] of other) unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
  return items.flatMap(([key, text]) => {
    const count = unmatched.get(key) ?? 0;
    if (count === 0) return [text];
    unmatched.set(key, count - 1);
    return [];
  });
}

const LOOK_KEYS = [
  "type",
  "strokeColor",
  "backgroundColor",
  "fillStyle",
  "strokeWidth",
  "strokeStyle",
  "roughness",
  "opacity",
] as const;

/** Whether anything still on the board was recolored, restyled, resized or nudged. */
function looksChanged(
  before: ReadonlyArray<ExcalidrawRawElement>,
  after: ReadonlyArray<ExcalidrawRawElement>,
): boolean {
  const beforeById = new Map(before.map((el) => [el.id, el]));
  return after.some((el) => {
    const prev = beforeById.get(el.id);
    if (!prev || el.isDeleted === true || prev.isDeleted === true) return false;
    const now: Record<string, unknown> = { ...el };
    const then: Record<string, unknown> = { ...prev };
    // A style the earlier version never set is Excalidraw filling in its default.
    if (LOOK_KEYS.some((key) => then[key] !== undefined && then[key] !== now[key])) return true;
    if (Math.abs(Number(now.angle ?? 0) - Number(then.angle ?? 0)) >= 0.01) return true;
    // Excalidraw measures labels and routes attached arrows again by itself.
    if (el.type === "text" || el.startBinding || el.endBinding) return false;
    return (["x", "y", "width", "height"] as const).some(
      (key) => Math.abs(Number(now[key] ?? 0) - Number(then[key] ?? 0)) >= 2,
    );
  });
}

function looseDrawingIds(elements: ReadonlyArray<ExcalidrawRawElement>): Set<string> {
  return new Set(
    elements
      .filter(
        (el) =>
          el.isDeleted !== true &&
          (el.type === "freedraw" ||
            ((el.type === "line" || el.type === "arrow") &&
              !el.startBinding?.elementId &&
              !el.endBinding?.elementId)),
      )
      .map((el) => el.id),
  );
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
  const relinkedNodes: string[] = [];
  let movedNodeCount = 0;

  for (const [id, node] of afterNodesById) {
    const prev = beforeNodesById.get(id);
    if (!prev) {
      addedNodes.push(node.label);
    } else {
      if (prev.label !== node.label) {
        renamedNodes.push({ before: prev.label, after: node.label });
      }
      if ((prev.link ?? null) !== (node.link ?? null)) {
        relinkedNodes.push(node.link ? `${node.label} [${node.link}]` : `${node.label} (removed)`);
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

  const beforeEdges = describeEdges(before.edges);
  const afterEdges = describeEdges(after.edges);
  const addedEdges = onlyIn(afterEdges, beforeEdges);
  const removedEdges = onlyIn(beforeEdges, afterEdges);

  const beforeNotes = before.standaloneTexts.map((n) => [n.text, n.text] as const);
  const afterNotes = after.standaloneTexts.map((n) => [n.text, n.text] as const);
  const addedNotes = onlyIn(afterNotes, beforeNotes);
  const removedNotes = onlyIn(beforeNotes, afterNotes);

  const beforeDrawings = looseDrawingIds(beforeElements);
  const afterDrawings = looseDrawingIds(afterElements);
  const addedDrawingCount = [...afterDrawings].filter((id) => !beforeDrawings.has(id)).length;
  const removedDrawingCount = [...beforeDrawings].filter((id) => !afterDrawings.has(id)).length;

  const describedChanges =
    addedDrawingCount +
    removedDrawingCount +
    addedNodes.length +
    removedNodes.length +
    renamedNodes.length +
    relinkedNodes.length +
    addedEdges.length +
    removedEdges.length +
    addedNotes.length +
    removedNotes.length +
    (movedNodeCount > 0 ? 1 : 0);
  const totalChanges =
    describedChanges > 0 ? describedChanges : looksChanged(beforeElements, afterElements) ? 1 : 0;

  const lines: string[] = [];
  if (addedNodes.length > 0) lines.push(`Added shapes: ${addedNodes.join(", ")}`);
  if (removedNodes.length > 0) lines.push(`Removed shapes: ${removedNodes.join(", ")}`);
  if (renamedNodes.length > 0) {
    lines.push(
      `Renamed shapes: ${renamedNodes.map((r) => `"${r.before}" -> "${r.after}"`).join(", ")}`,
    );
  }
  if (relinkedNodes.length > 0) lines.push(`Changed links: ${relinkedNodes.join("; ")}`);
  if (addedEdges.length > 0) lines.push(`Added connections: ${addedEdges.join("; ")}`);
  if (removedEdges.length > 0) lines.push(`Removed connections: ${removedEdges.join("; ")}`);
  if (addedNotes.length > 0) lines.push(`Added notes: ${addedNotes.map((n) => `"${n}"`).join(", ")}`);
  if (removedNotes.length > 0) {
    lines.push(`Removed notes: ${removedNotes.map((n) => `"${n}"`).join(", ")}`);
  }
  if (movedNodeCount > 0) {
    lines.push(`Repositioned ${movedNodeCount} shape${movedNodeCount === 1 ? "" : "s"}.`);
  }

  if (addedDrawingCount > 0) {
    lines.push(`Added ${addedDrawingCount} freehand or loose line drawing(s); see the image.`);
  }
  if (removedDrawingCount > 0) {
    lines.push(`Removed ${removedDrawingCount} freehand or loose line drawing(s).`);
  }

  return {
    addedNodes,
    removedNodes,
    renamedNodes,
    relinkedNodes,
    addedEdges,
    removedEdges,
    addedNotes,
    removedNotes,
    movedNodeCount,
    addedDrawingCount,
    removedDrawingCount,
    totalChanges,
    summary: lines.length > 0 ? lines.join("\n") : "Minor visual/style edits.",
  };
}

const MAX_BOARD_NODES = 200;
const MAX_BOARD_EDGES = 400;
const MAX_BOARD_NOTES = 100;
/** Finding links scans the rest of the line at each one. */
const MAX_MERMAID_LINE_CHARS = 4_000;

/**
 * Zero-DOM Mermaid flowchart/graph & sequence diagram parser.
 * Rejects markup/config directives, and diagrams too large to draw whole, and converts safe Mermaid syntax into a `BoardDiagramSpec`.
 */
export function parseMermaidToBoardSpec(source: string): BoardDiagramSpec | null {
  const trimmed = source.trim().replace(/<br\s*\/?>/gi, " ");
  if (trimmed.length === 0 || trimmed.length > 64_000) return null;
  if (/%%\s*\{|<\/?[A-Za-z]|(?:https?|data|blob|file):/i.test(trimmed)) return null;

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.replace(/%%.*$/, "").trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;
  if (lines.some((line) => line.length > MAX_MERMAID_LINE_CHARS)) return null;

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
  if (nodes.size === 0 || nodes.size > MAX_BOARD_NODES) return null;
  if (edges.length > MAX_BOARD_EDGES || notes.length > MAX_BOARD_NOTES) return null;
  return { layout: "LR", nodes: [...nodes.values()], edges, notes };
}

function parseMermaidNodeToken(raw: string): { id: string; label?: string; shape?: BoardNodeShape } | null {
  const token = raw.trim().replace(/:::[A-Za-z0-9_-]+$/, "");
  if (!token) return null;
  const patterns: ReadonlyArray<{ regex: RegExp; shape: BoardNodeShape }> = [
    { regex: /^([A-Za-z0-9_-]+)\(\((.+)\)\)$/, shape: "ellipse" },
    { regex: /^([A-Za-z0-9_-]+)\(\[(.+)\]\)$/, shape: "ellipse" },
    { regex: /^([A-Za-z0-9_-]+)\[\((.+)\)\]$/, shape: "ellipse" },
    { regex: /^([A-Za-z0-9_-]+)\[\[(.+)\]\]$/, shape: "rectangle" },
    { regex: /^([A-Za-z0-9_-]+)\{\{(.+)\}\}$/, shape: "diamond" },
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

interface MermaidLink {
  readonly start: number;
  readonly end: number;
  readonly label: string;
  readonly dotted: boolean;
}

/** Finds the links of one statement, skipping text inside brackets or quotes. */
function findMermaidLinks(line: string): MermaidLink[] {
  const links: MermaidLink[] = [];
  let depth = 0;
  let quoted = false;
  let index = 0;
  while (index < line.length) {
    const char = line[index]!;
    if (char === '"') quoted = !quoted;
    else if (!quoted && "[({".includes(char)) depth += 1;
    else if (!quoted && "])}".includes(char)) depth = Math.max(0, depth - 1);
    else if (!quoted && depth === 0) {
      // `-->|label|`, `---`, `-.->`, `==>`, or `-- label -->`, `-. label .->`, `== label ==>`.
      const rest = line.slice(index);
      const match =
        /^(?:<|[ox](?=--))?(?:-{2,}[>xo-]|-\.+->?|={2,}[>=])(?:\s*\|([^|]*)\|)?/.exec(rest) ??
        /^<?(?:--|-\.|==)\s*(\S.*?)\s*(?:-{2,}[>xo-]|\.+->?|={2,}[>=])/.exec(rest);
      if (match && (index === 0 || !/[A-Za-z0-9_]/.test(char))) {
        links.push({
          start: index,
          end: index + match[0].length,
          label: (match[1] ?? "").trim().replace(/^["']|["']$/g, ""),
          dotted: /^<?-\./.test(match[0]),
        });
        index += match[0].length;
        continue;
      }
    }
    index += 1;
  }
  return links;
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

    const statement = line.replace(/;$/, "");
    const links = findMermaidLinks(statement);
    if (links.length > 0) {
      // `A --> B --> C` chains links, and `A & B --> C` links every pair.
      const sides = [...links, null].map((link, position) =>
        statement
          .slice(position === 0 ? 0 : links[position - 1]!.end, link?.start)
          .split(/\s+&\s+/)
          .map(parseMermaidNodeToken),
      );
      if (sides.some((side) => side.includes(null))) return null;
      const chain = sides as Array<Array<NonNullable<ReturnType<typeof parseMermaidNodeToken>>>>;
      for (const token of chain.flat()) registerNode(token);
      // Counted first: `A & B & … --> C & D & …` multiplies.
      const added = links.reduce(
        (sum, _, position) => sum + chain[position]!.length * chain[position + 1]!.length,
        0,
      );
      if (edges.length + added > MAX_BOARD_EDGES) return null;
      links.forEach((link, position) => {
        for (const from of chain[position]!) {
          for (const to of chain[position + 1]!) {
            edges.push({
              from: from.id,
              to: to.id,
              ...(link.label ? { label: link.label } : {}),
              style: link.dotted ? "dashed" : "solid",
            });
          }
        }
      });
      continue;
    }
    const standalone = parseMermaidNodeToken(line.replace(/;$/, ""));
    if (standalone) registerNode(standalone);
  }

  if (nodes.size === 0 || nodes.size > MAX_BOARD_NODES) return null;
  return {
    layout,
    nodes: [...nodes.values()],
    edges,
    ...(groups.length > 0 ? { groups } : {}),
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
interface ShapeBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

const ARROW_GAP = 6;

/** Where the line from the shape's centre to `target` leaves its outline, plus a small gap. */
function outlinePoint(
  box: ShapeBox,
  shape: BoardNodeSpec["shape"],
  target: ShapeBox,
): readonly [number, number] {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const dx = target.x + target.w / 2 - cx;
  const dy = target.y + target.h / 2 - cy;
  const length = Math.hypot(dx, dy);
  if (length < 1) return [cx, cy];
  const rx = Math.abs(dx) / (box.w / 2);
  const ry = Math.abs(dy) / (box.h / 2);
  const reach =
    shape === "ellipse" ? Math.hypot(rx, ry) : shape === "diamond" ? rx + ry : Math.max(rx, ry);
  const t = Math.min(1, 1 / reach + ARROW_GAP / length);
  return [cx + dx * t, cy + dy * t];
}

export function boardSpecToExcalidrawSkeletons(
  spec: BoardDiagramSpec,
): ReadonlyArray<Record<string, unknown>> {
  const layout = spec.layout ?? "TB";
  const nodes = spec.nodes.slice(0, MAX_BOARD_NODES);
  const edges = (spec.edges ?? []).slice(0, MAX_BOARD_EDGES);
  const notes = (spec.notes ?? []).slice(0, MAX_BOARD_NOTES);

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

  const nodeWidth = (node: BoardNodeSpec) =>
    Math.max(NODE_W, Math.min(320, node.label.length * 9 + 48));
  const maxWidth = Math.max(NODE_W, ...nodes.map(nodeWidth));

  const positions = new Map<string, { x: number; y: number; w: number; h: number }>();

  if (layout === "grid") {
    const cols = Math.max(1, Math.ceil(Math.sqrt(nodes.length)));
    nodes.forEach((node, index) => {
      const col = index % cols;
      const row = Math.floor(index / cols);
      const w = nodeWidth(node);
      positions.set(node.id, {
        x: 80 + col * (maxWidth + GAP_X + 40),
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
        const w = nodeWidth(node);
        const h = node.shape === "diamond" ? 104 : NODE_H;
        const x =
          layout === "LR"
            ? 80 + r * (maxWidth + GAP_X + 70)
            : 80 + idx * (maxWidth + GAP_X + 40);
        const y =
          layout === "LR"
            ? 80 + idx * (NODE_H + GAP_Y)
            : 80 + r * (NODE_H + GAP_Y + 24);
        positions.set(node.id, { x, y, w, h });
      });
    }
  }

  const skeletons: Array<Record<string, unknown>> = [];
  const usedIds = new Set(nodeIds);
  /** Element ids share one namespace, so a repeated or missing id gets a free one. */
  const elementId = (requested: string | undefined, prefix: string): string => {
    let id = requested ?? `${prefix}_0`;
    for (let n = 1; usedIds.has(id); n += 1) id = `${prefix}_${n}`;
    usedIds.add(id);
    return id;
  };

  // Frame ids are made up here, so they give way to the ids the spec asks for.
  const requestedIds = new Set([...edges, ...notes].map((item) => item.id));
  const frameId = (groupId: string): string => {
    let id = `frame_${groupId}`;
    for (let n = 1; requestedIds.has(id); n += 1) id = `frame_${groupId}_${n}`;
    return elementId(id, "frame");
  };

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
      id: frameId(group.id),
      type: "frame",
      name: group.label,
      x: minX - 32,
      y: minY - 40,
      width: maxX - minX + 64,
      height: maxY - minY + 72,
      children: members.map((member) => member.id),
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
      customData: { specNodeId: node.id },
    });
  }

  // Bound arrows
  const shapeById = new Map(nodes.map((node) => [node.id, node.shape]));
  edges.forEach((edge) => {
    const fromPos = positions.get(edge.from);
    const toPos = positions.get(edge.to);
    if (!fromPos || !toPos) return;
    const [startX, startY] =
      edge.from === edge.to
        ? [fromPos.x + fromPos.w, fromPos.y + fromPos.h * 0.3]
        : outlinePoint(fromPos, shapeById.get(edge.from), toPos);
    const [endX, endY] = outlinePoint(toPos, shapeById.get(edge.to), fromPos);
    const loop = fromPos.h * 0.4;
    // Always given: Excalidraw replaces a width or height of 0 with 100.
    const points =
      edge.from === edge.to
        ? [
            [0, 0],
            [48, 0],
            [48, loop],
            [0, loop],
          ]
        : [
            [0, 0],
            [endX - startX, endY - startY],
          ];
    skeletons.push({
      id: elementId(edge.id, "edge"),
      type: "arrow",
      x: startX,
      y: startY,
      points,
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
    const x = anchor ? anchor.x + anchor.w + 28 : 80 + idx * 250;
    const y = anchor ? anchor.y - 12 : -60;
    const { bg, stroke } = resolveNodeColors(note.color ?? "yellow");
    skeletons.push({
      id: elementId(note.id, "note"),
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
      customData: { isNote: true },
    });
  });

  return skeletons;
}
