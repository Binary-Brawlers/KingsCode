import * as Schema from "effect/Schema";

export const BoardSourceKind = Schema.Literals(["scratchpad", "agent", "sketch"]);
export type BoardSourceKind = typeof BoardSourceKind.Type;

export const BoardUpdatedBy = Schema.Literals(["user", "agent"]);
export type BoardUpdatedBy = typeof BoardUpdatedBy.Type;

export const BoardSummary = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  title: Schema.String,
  sourceKind: BoardSourceKind,
  revision: Schema.Number,
  agentBaselineRevision: Schema.Number,
  lastSharedRevision: Schema.Number,
  previewRevision: Schema.Number,
  hasPreview: Schema.Boolean,
  hasPendingSpec: Schema.Boolean,
  archived: Schema.Boolean,
  createdAtMs: Schema.Number,
  updatedAtMs: Schema.Number,
});
export type BoardSummary = typeof BoardSummary.Type;

export const BoardDetail = Schema.Struct({
  board: BoardSummary,
  sceneJson: Schema.Unknown,
  agentBaselineJson: Schema.NullOr(Schema.Unknown),
  pendingSpecJson: Schema.NullOr(Schema.Unknown),
  pendingSpecRevision: Schema.Number,
});
export type BoardDetail = typeof BoardDetail.Type;

export const BoardListInput = Schema.Struct({
  projectId: Schema.String,
  threadId: Schema.optionalKey(Schema.String),
  includeArchived: Schema.optionalKey(Schema.Boolean),
});
export type BoardListInput = typeof BoardListInput.Type;

export const BoardListResult = Schema.Struct({
  boards: Schema.Array(BoardSummary),
});
export type BoardListResult = typeof BoardListResult.Type;

export const BoardGetInput = Schema.Struct({
  boardId: Schema.String,
  includeBaseline: Schema.optionalKey(Schema.Boolean),
});
export type BoardGetInput = typeof BoardGetInput.Type;

export const BoardGetResult = Schema.Struct({
  detail: BoardDetail,
});
export type BoardGetResult = typeof BoardGetResult.Type;

export const BoardCreateInput = Schema.Struct({
  projectId: Schema.String,
  threadId: Schema.optionalKey(Schema.String),
  title: Schema.String,
  sourceKind: Schema.optionalKey(BoardSourceKind),
  sceneJson: Schema.optionalKey(Schema.Unknown),
});
export type BoardCreateInput = typeof BoardCreateInput.Type;

export const BoardMutationResult = Schema.Struct({
  board: BoardSummary,
});
export type BoardMutationResult = typeof BoardMutationResult.Type;

export const BoardUpdateInput = Schema.Struct({
  boardId: Schema.String,
  expectedRevision: Schema.Number,
  title: Schema.optionalKey(Schema.String),
  sceneJson: Schema.optionalKey(Schema.Unknown),
  clearPendingSpec: Schema.optionalKey(Schema.Boolean),
  archived: Schema.optionalKey(Schema.Boolean),
});
export type BoardUpdateInput = typeof BoardUpdateInput.Type;

export const BoardSetPreviewInput = Schema.Struct({
  boardId: Schema.String,
  previewRevision: Schema.Number,
  pngBase64: Schema.String,
});
export type BoardSetPreviewInput = typeof BoardSetPreviewInput.Type;

export const BoardAckSharedInput = Schema.Struct({
  boardId: Schema.String,
  sharedRevision: Schema.Number,
});
export type BoardAckSharedInput = typeof BoardAckSharedInput.Type;

export const BoardRevertAgentBaselineInput = Schema.Struct({
  boardId: Schema.String,
  expectedRevision: Schema.Number,
});
export type BoardRevertAgentBaselineInput = typeof BoardRevertAgentBaselineInput.Type;

export const BoardDeleteInput = Schema.Struct({
  boardId: Schema.String,
});
export type BoardDeleteInput = typeof BoardDeleteInput.Type;

export const BoardDeleteResult = Schema.Struct({
  deleted: Schema.Boolean,
});
export type BoardDeleteResult = typeof BoardDeleteResult.Type;

export const BoardPreviewUrlInput = Schema.Struct({
  boardId: Schema.String,
});
export type BoardPreviewUrlInput = typeof BoardPreviewUrlInput.Type;

export const BoardPreviewUrlResult = Schema.Struct({
  relativeUrl: Schema.String,
  expiresAtMs: Schema.Number,
  previewRevision: Schema.Number,
});
export type BoardPreviewUrlResult = typeof BoardPreviewUrlResult.Type;

export const BoardExportFileInput = Schema.Struct({
  boardId: Schema.String,
  cwd: Schema.String,
  relativePath: Schema.String,
});
export type BoardExportFileInput = typeof BoardExportFileInput.Type;

export const BoardExportFileResult = Schema.Struct({
  relativePath: Schema.String,
  byteLength: Schema.Number,
});
export type BoardExportFileResult = typeof BoardExportFileResult.Type;

export const BoardSubscribeInput = Schema.Struct({});
export type BoardSubscribeInput = typeof BoardSubscribeInput.Type;

export const BoardTopicEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("created"),
    board: BoardSummary,
    updatedBy: BoardUpdatedBy,
  }),
  Schema.Struct({
    kind: Schema.Literal("updated"),
    board: BoardSummary,
    updatedBy: BoardUpdatedBy,
  }),
  Schema.Struct({
    kind: Schema.Literal("preview_updated"),
    boardId: Schema.String,
    projectId: Schema.String,
    threadId: Schema.NullOr(Schema.String),
    previewRevision: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("deleted"),
    boardId: Schema.String,
    projectId: Schema.String,
    threadId: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("resync"),
  }),
]);
export type BoardTopicEvent = typeof BoardTopicEvent.Type;

export class BoardRpcError extends Schema.TaggedError<BoardRpcError>()("BoardRpcError", {
  code: Schema.String,
  message: Schema.String,
}) {}
