export const BOARD_CREATE_TOOL_NAME = "board_create";
export const BOARD_UPDATE_TOOL_NAME = "board_update";
export const BOARD_READ_TOOL_NAME = "board_read";
export const BOARD_LIST_TOOL_NAME = "board_list";
export const BOARD_EXPORT_FILE_TOOL_NAME = "board_export_file";

export const BOARD_RENDER_TOOL_NAMES: ReadonlySet<string> = new Set([
  BOARD_CREATE_TOOL_NAME,
  BOARD_UPDATE_TOOL_NAME,
]);

export const BOARD_REF_MAX_TITLE_LENGTH = 200;

export interface BoardToolReference {
  readonly boardId: string;
  readonly title: string;
  readonly revision: number;
  readonly elementCount: number;
  readonly projectId?: string;
  readonly threadId?: string;
  readonly sourceKind?: "scratchpad" | "agent" | "sketch";
}

function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || [...trimmed].length > maxLength) return undefined;
  return trimmed;
}

export function readBoardToolReference(value: unknown): BoardToolReference | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const boardId = boundedString(record.boardId, 128);
  const title = boundedString(record.title, BOARD_REF_MAX_TITLE_LENGTH);
  const revision = record.revision;
  const elementCount = record.elementCount;
  if (
    boardId === undefined ||
    title === undefined ||
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    typeof elementCount !== "number" ||
    !Number.isSafeInteger(elementCount) ||
    elementCount < 0
  ) {
    return undefined;
  }
  const projectId = boundedString(record.projectId, 128);
  const threadId = boundedString(record.threadId, 128);
  const sourceKind =
    record.sourceKind === "scratchpad" ||
    record.sourceKind === "agent" ||
    record.sourceKind === "sketch"
      ? record.sourceKind
      : undefined;
  return {
    boardId,
    title,
    revision,
    elementCount,
    ...(projectId === undefined ? {} : { projectId }),
    ...(threadId === undefined ? {} : { threadId }),
    ...(sourceKind === undefined ? {} : { sourceKind }),
  };
}

export function boardToolReferencesEqual(
  left: BoardToolReference,
  right: BoardToolReference,
): boolean {
  return (
    left.boardId === right.boardId &&
    left.title === right.title &&
    left.revision === right.revision &&
    left.elementCount === right.elementCount &&
    left.projectId === right.projectId &&
    left.threadId === right.threadId &&
    left.sourceKind === right.sourceKind
  );
}
