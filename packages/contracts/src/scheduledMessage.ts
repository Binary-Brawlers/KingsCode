import * as Schema from "effect/Schema";

import {
  ForwardCompatibleUnion,
  GitRefName,
  isUnknownUnionMember,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnId,
} from "./baseSchemas.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const ScheduledMessageId = TrimmedNonEmptyString.pipe(Schema.brand("ScheduledMessageId"));
export type ScheduledMessageId = typeof ScheduledMessageId.Type;

export const ScheduledMessageClientRequestId = TrimmedNonEmptyString.pipe(
  Schema.brand("ScheduledMessageClientRequestId"),
);
export type ScheduledMessageClientRequestId = typeof ScheduledMessageClientRequestId.Type;

export const ScheduledMessageDeliveryId = TrimmedNonEmptyString.pipe(
  Schema.brand("ScheduledMessageDeliveryId"),
);
export type ScheduledMessageDeliveryId = typeof ScheduledMessageDeliveryId.Type;

export const ScheduledMessageWorkspaceMode = Schema.Literals(["local", "worktree"]);
export type ScheduledMessageWorkspaceMode = typeof ScheduledMessageWorkspaceMode.Type;

export const ScheduledMessageTrigger = ForwardCompatibleUnion(
  [
    Schema.Struct({
      type: Schema.Literal("at"),
      sendAtMs: Schema.Number,
      /** IANA zone, for display only. */
      timeZone: TrimmedNonEmptyString,
    }),
    Schema.Struct({
      type: Schema.Literal("usage_reset"),
      providerInstanceId: ProviderInstanceId,
      limitId: Schema.NullOr(TrimmedNonEmptyString),
      sourceThreadId: Schema.NullOr(ThreadId),
      sourceTurnId: Schema.NullOr(TurnId),
      expectedAtMs: Schema.Number,
    }),
    Schema.Struct({
      type: Schema.Literal("after_turn"),
      sourceThreadId: ThreadId,
      sourceTurnId: TurnId,
    }),
  ],
  "type",
);
export type ScheduledMessageTrigger = typeof ScheduledMessageTrigger.Type;

const ScheduledMessageThreadDestinationFields = {
  type: Schema.Literal("thread"),
  threadId: ThreadId,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
} as const;

const ScheduledMessageNewThreadDestinationInputFields = {
  type: Schema.Literal("new_thread"),
  title: Schema.NullOr(TrimmedNonEmptyString),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  workspaceMode: ScheduledMessageWorkspaceMode,
  branch: Schema.NullOr(GitRefName),
  baseRef: Schema.NullOr(GitRefName),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  startFromOrigin: Schema.NullOr(Schema.Boolean),
} as const;

const ScheduledMessageNewThreadDestinationFields = {
  ...ScheduledMessageNewThreadDestinationInputFields,
  /** Reserved by the daemon at save, never by the client. */
  threadId: ThreadId,
} as const;

export const ScheduledMessageDestination = ForwardCompatibleUnion(
  [
    Schema.Struct(ScheduledMessageThreadDestinationFields),
    Schema.Struct(ScheduledMessageNewThreadDestinationFields),
  ],
  "type",
);
export type ScheduledMessageDestination = typeof ScheduledMessageDestination.Type;

export const ScheduledMessageCreateDestination = ForwardCompatibleUnion(
  [
    Schema.Struct(ScheduledMessageThreadDestinationFields),
    Schema.Struct(ScheduledMessageNewThreadDestinationInputFields),
  ],
  "type",
);
export type ScheduledMessageCreateDestination = typeof ScheduledMessageCreateDestination.Type;

export const KnownScheduledMessageStatus = Schema.Literals([
  "pending",
  "missed",
  "needs_review",
  "dispatching",
  "queued",
  "running",
  "completed",
  "agent_failed",
  "interrupted",
  "cancelled",
  "removed_from_queue",
]);
export type KnownScheduledMessageStatus = typeof KnownScheduledMessageStatus.Type;

export const ScheduledMessageStatus = Schema.Union([KnownScheduledMessageStatus, Schema.String]);
export type ScheduledMessageStatus = typeof ScheduledMessageStatus.Type;

export const KnownScheduledMessageErrorCode = Schema.Literals([
  "target_deleted",
  "target_archived",
  "project_unavailable",
  "permission_changed",
  "access_revoked",
  "agent_unavailable",
  "workspace_unavailable",
  "attachment_unavailable",
  "source_failed",
  "source_unavailable",
  "usage_still_limited",
  "internal",
]);
export type KnownScheduledMessageErrorCode = typeof KnownScheduledMessageErrorCode.Type;

export const ScheduledMessageErrorCode = Schema.Union([
  KnownScheduledMessageErrorCode,
  Schema.String,
]);
export type ScheduledMessageErrorCode = typeof ScheduledMessageErrorCode.Type;

export const ScheduledMessageError = Schema.Struct({
  code: ScheduledMessageErrorCode,
  message: Schema.String,
});
export type ScheduledMessageError = typeof ScheduledMessageError.Type;

export const KnownScheduledMessageDeliveryCause = Schema.Literals(["trigger", "send_now"]);
export type KnownScheduledMessageDeliveryCause = typeof KnownScheduledMessageDeliveryCause.Type;

export const ScheduledMessageDeliveryCause = Schema.Union([
  KnownScheduledMessageDeliveryCause,
  Schema.String,
]);
export type ScheduledMessageDeliveryCause = typeof ScheduledMessageDeliveryCause.Type;

export const ScheduledMessageDelivery = Schema.Struct({
  id: ScheduledMessageDeliveryId,
  attempt: NonNegativeInt,
  cause: ScheduledMessageDeliveryCause,
  dueAtMs: Schema.NullOr(Schema.Number),
  claimedAtMs: Schema.Number,
  admittedAtMs: Schema.NullOr(Schema.Number),
  startedAtMs: Schema.NullOr(Schema.Number),
  finishedAtMs: Schema.NullOr(Schema.Number),
  threadId: Schema.NullOr(ThreadId),
  turnId: Schema.NullOr(TurnId),
  queuedMessageId: Schema.NullOr(TrimmedNonEmptyString),
  error: Schema.NullOr(ScheduledMessageError),
});
export type ScheduledMessageDelivery = typeof ScheduledMessageDelivery.Type;

/** What a scheduled message says and which agent it goes to, as the composer had it. */
export const ScheduledMessageSubmission = Schema.Struct({
  /** The daemon's payload version. Read-only: a save picks the lowest one that fits. */
  version: PositiveInt,
  text: Schema.String,
  context: Schema.NullOr(OrchestrationMessageContext),
  attachments: Schema.Array(ChatAttachment),
  modelSelection: ModelSelection,
});
export type ScheduledMessageSubmission = typeof ScheduledMessageSubmission.Type;

const scheduledMessageBaseFields = {
  id: ScheduledMessageId,
  clientRequestId: ScheduledMessageClientRequestId,
  projectId: ProjectId,
  revision: NonNegativeInt,
  destination: ScheduledMessageDestination,
  trigger: ScheduledMessageTrigger,
  status: ScheduledMessageStatus,
  dueAtMs: Schema.NullOr(Schema.Number),
  error: Schema.NullOr(ScheduledMessageError),
  delivery: Schema.NullOr(ScheduledMessageDelivery),
  createdAtMs: Schema.Number,
  updatedAtMs: Schema.Number,
} as const;

export const ScheduledMessage = Schema.Struct({
  ...scheduledMessageBaseFields,
  submission: ScheduledMessageSubmission,
});
export type ScheduledMessage = typeof ScheduledMessage.Type;

/** List and stream items carry a preview instead of the full submission. */
export const ScheduledMessageSummary = Schema.Struct({
  ...scheduledMessageBaseFields,
  /** The start of the text; the daemon bounds it. */
  preview: Schema.String,
  providerInstanceId: ProviderInstanceId,
  model: Schema.NullOr(TrimmedNonEmptyString),
  attachmentCount: NonNegativeInt,
});
export type ScheduledMessageSummary = typeof ScheduledMessageSummary.Type;

const UNSENT_STATUSES: ReadonlySet<string> = new Set(["pending", "missed", "needs_review"]);

/** Sent ones still under way belong to their thread, which has the controls for them. */
const FINISHED_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "agent_failed",
  "interrupted",
  "cancelled",
  "removed_from_queue",
]);

/** The payload versions this client can show in full and save again. */
const EDITABLE_PAYLOAD_VERSIONS: ReadonlySet<number> = new Set([1, 2]);

/**
 * What the user can do with a message. A newer daemon's unknown status allows nothing and an
 * unknown destination only cancelling; anything else unknown (a trigger, an error code) is
 * something to show, not a reason to lock the message.
 */
export function scheduledMessageActions(
  message: Pick<ScheduledMessage, "status" | "destination">,
): {
  readonly cancel: boolean;
  readonly sendNow: boolean;
  readonly reschedule: boolean;
  /** Take it off the list; the conversation stays. */
  readonly remove: boolean;
} {
  const cancel = UNSENT_STATUSES.has(message.status);
  const known = cancel && !isUnknownUnionMember(message.destination);
  return {
    cancel,
    sendNow: known,
    reschedule: known,
    remove: FINISHED_STATUSES.has(message.status),
  };
}

/** Whether the text of a message that can be rescheduled can be edited here too. */
export const isScheduledSubmissionEditable = (
  submission: Pick<ScheduledMessageSubmission, "version">,
): boolean => EDITABLE_PAYLOAD_VERSIONS.has(submission.version);

export const ScheduledMessageListView = Schema.Literals(["upcoming", "attention", "history"]);
export type ScheduledMessageListView = typeof ScheduledMessageListView.Type;

export const ScheduledMessageCreateInput = Schema.Struct({
  clientRequestId: ScheduledMessageClientRequestId,
  projectId: ProjectId,
  destination: ScheduledMessageCreateDestination,
  trigger: ScheduledMessageTrigger,
  submission: ScheduledMessageSubmission,
});
export type ScheduledMessageCreateInput = typeof ScheduledMessageCreateInput.Type;

export const ScheduledMessageCreateResult = Schema.Struct({
  message: ScheduledMessage,
});
export type ScheduledMessageCreateResult = typeof ScheduledMessageCreateResult.Type;

export const ScheduledMessageGetInput = Schema.Struct({
  id: ScheduledMessageId,
});
export type ScheduledMessageGetInput = typeof ScheduledMessageGetInput.Type;

export const ScheduledMessageGetResult = Schema.Struct({
  message: ScheduledMessage,
});
export type ScheduledMessageGetResult = typeof ScheduledMessageGetResult.Type;

export const ScheduledMessageListInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  threadId: Schema.optional(ThreadId),
  view: ScheduledMessageListView,
  limit: Schema.optional(PositiveInt),
  cursor: Schema.optional(TrimmedNonEmptyString),
});
export type ScheduledMessageListInput = typeof ScheduledMessageListInput.Type;

export const ScheduledMessageListResult = Schema.Struct({
  messages: Schema.Array(ScheduledMessageSummary),
  nextCursor: Schema.NullOr(TrimmedNonEmptyString),
});
export type ScheduledMessageListResult = typeof ScheduledMessageListResult.Type;

export const ScheduledMessageSubscribeInput = Schema.Struct({});
export type ScheduledMessageSubscribeInput = typeof ScheduledMessageSubscribeInput.Type;

export const ScheduledMessageSubscribeResult = Schema.Struct({
  messages: Schema.Array(ScheduledMessageSummary),
});
export type ScheduledMessageSubscribeResult = typeof ScheduledMessageSubscribeResult.Type;

export const ScheduledMessageUpdateInput = Schema.Struct({
  id: ScheduledMessageId,
  expectedRevision: NonNegativeInt,
  trigger: Schema.optional(ScheduledMessageTrigger),
  submission: Schema.optional(ScheduledMessageSubmission),
});
export type ScheduledMessageUpdateInput = typeof ScheduledMessageUpdateInput.Type;

export const ScheduledMessageCancelInput = Schema.Struct({
  id: ScheduledMessageId,
  expectedRevision: NonNegativeInt,
});
export type ScheduledMessageCancelInput = typeof ScheduledMessageCancelInput.Type;

export const ScheduledMessageSendNowInput = Schema.Struct({
  id: ScheduledMessageId,
  expectedRevision: NonNegativeInt,
});
export type ScheduledMessageSendNowInput = typeof ScheduledMessageSendNowInput.Type;

export const ScheduledMessageDeleteInput = Schema.Struct({
  id: ScheduledMessageId,
});
export type ScheduledMessageDeleteInput = typeof ScheduledMessageDeleteInput.Type;

export const ScheduledMessageMutationResult = Schema.Struct({
  message: ScheduledMessage,
});
export type ScheduledMessageMutationResult = typeof ScheduledMessageMutationResult.Type;

export const ScheduledMessageDeleteResult = Schema.Struct({
  id: ScheduledMessageId,
});
export type ScheduledMessageDeleteResult = typeof ScheduledMessageDeleteResult.Type;

export const KnownScheduledMessageRpcErrorCode = Schema.Literals([
  "invalid_params",
  "not_found",
  "revision_conflict",
  "already_claimed",
  "request_id_reused",
  "unsupported_trigger",
  "unsupported_payload",
]);
export type KnownScheduledMessageRpcErrorCode = typeof KnownScheduledMessageRpcErrorCode.Type;

export const ScheduledMessageRpcErrorCode = Schema.Union([
  KnownScheduledMessageRpcErrorCode,
  Schema.String,
]);
export type ScheduledMessageRpcErrorCode = typeof ScheduledMessageRpcErrorCode.Type;

export class ScheduledMessageRpcError extends Schema.TaggedError<ScheduledMessageRpcError>()(
  "ScheduledMessageRpcError",
  {
    code: ScheduledMessageRpcErrorCode,
    message: Schema.String,
  },
) {}
