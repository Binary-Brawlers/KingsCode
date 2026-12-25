/**
 * Scheduled messages ("Send Later"): the KingsCode adapter's half.
 *
 * The UI describes a message the way its composer does (a model selection, chat attachments,
 * structured context); the daemon stores what a send carries. What the daemon would be sent is
 * worked out when the message is saved, so a scheduled message says what it said then.
 */
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  authScopeRequiredResponse,
  EnvironmentAuthorizationError,
  isUnknownUnionMember,
  OrchestrationMessageContext,
  ScheduledMessageRpcError,
  WS_METHODS,
  type ChatAttachment,
  type ProjectId,
  type ProviderOptionSelection,
  type ScheduledMessage,
  type ScheduledMessageCreateInput,
  type ScheduledMessageSubmission,
  type ScheduledMessageSummary,
  type ScheduledMessageUpdateInput,
} from "@kingscode/contracts";
import type {
  AgentConfigValue,
  AttachmentRef,
  ScheduledMessage as DaemonScheduledMessage,
  ScheduledMessageSubmission as DaemonSubmission,
  ScheduledMessageSummary as DaemonSummary,
  WorktreeSubmodulesMode,
} from "@kingscode/protocol";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

import { DaemonRpcError } from "./daemonClient.ts";
import { daemonTopicStream, type AutomationDaemonClient } from "./kingsCodeAutomation.ts";

/** What the mapping needs from the rest of the adapter. */
export interface ScheduledMessageAdapter {
  readonly client: AutomationDaemonClient;
  readonly agentIdForInstanceId: (instanceId: string) => string;
  readonly instanceIdForAgentId: (agentId: string) => string;
  readonly toConfigValues: (
    options: ReadonlyArray<ProviderOptionSelection> | undefined,
  ) => Array<AgentConfigValue>;
  readonly toDaemonAttachments: (
    attachments: ReadonlyArray<ChatAttachment>,
  ) => Array<AttachmentRef>;
  readonly toChatAttachments: (
    attachments: ReadonlyArray<AttachmentRef>,
  ) => ReadonlyArray<ChatAttachment>;
  /** The agent-facing text and stored context of a message, as an ordinary send makes them. */
  readonly contextPayload: (
    text: string,
    context: OrchestrationMessageContext | undefined,
    agentId: string,
  ) => Promise<{ readonly providerText?: string; readonly contextJson?: unknown }>;
  readonly worktreeSubmodules: (projectId: ProjectId) => WorktreeSubmodulesMode;
}

export const SCHEDULED_MESSAGE_RPC_METHODS: ReadonlySet<string> = new Set([
  WS_METHODS.scheduledMessagesCreate,
  WS_METHODS.scheduledMessagesGet,
  WS_METHODS.scheduledMessagesList,
  WS_METHODS.scheduledMessagesSubscribe,
  WS_METHODS.scheduledMessagesUpdate,
  WS_METHODS.scheduledMessagesCancel,
  WS_METHODS.scheduledMessagesSendNow,
  WS_METHODS.scheduledMessagesDelete,
]);

const READ_METHODS: ReadonlySet<string> = new Set([
  WS_METHODS.scheduledMessagesGet,
  WS_METHODS.scheduledMessagesList,
  WS_METHODS.scheduledMessagesSubscribe,
]);

export const handlesScheduledMessages = (method: string): boolean =>
  SCHEDULED_MESSAGE_RPC_METHODS.has(method);

const decodeContext = Schema.decodeUnknownOption(OrchestrationMessageContext);

async function toDaemonSubmission(
  adapter: ScheduledMessageAdapter,
  submission: ScheduledMessageSubmission,
): Promise<DaemonSubmission> {
  const agentId = adapter.agentIdForInstanceId(submission.modelSelection.instanceId);
  const attachments = adapter.toDaemonAttachments(submission.attachments);
  const { providerText = null, contextJson = null } = await adapter.contextPayload(
    submission.text,
    submission.context ?? undefined,
    agentId,
  );
  return {
    // Version 1 is text only, which every daemon with scheduled messages takes.
    version: attachments.length > 0 || providerText !== null || contextJson !== null ? 2 : 1,
    text: submission.text,
    providerText,
    contextJson,
    attachments,
    providerAgentId: agentId,
    model: submission.modelSelection.model || null,
    configValues: adapter.toConfigValues(submission.modelSelection.options),
  };
}

/** Maps a full daemon message onto the UI's contract. */
export function mapDaemonScheduledMessage(
  adapter: Pick<ScheduledMessageAdapter, "instanceIdForAgentId" | "toChatAttachments">,
  message: DaemonScheduledMessage,
): ScheduledMessage {
  const { submission } = message;
  const context =
    submission.contextJson === null || submission.contextJson === undefined
      ? null
      : Option.getOrNull(decodeContext(submission.contextJson));
  return {
    ...message,
    submission: {
      version: submission.version,
      text: submission.text,
      context,
      attachments: adapter.toChatAttachments(submission.attachments),
      modelSelection: {
        instanceId: adapter.instanceIdForAgentId(submission.providerAgentId),
        model: submission.model ?? "",
        options: submission.configValues.map(({ configId, value }) => ({ id: configId, value })),
      },
    },
  } as unknown as ScheduledMessage;
}

type SummaryPage = { readonly messages: ReadonlyArray<DaemonSummary> };

function mapSummaries(
  adapter: Pick<ScheduledMessageAdapter, "instanceIdForAgentId">,
  page: SummaryPage,
) {
  return {
    ...page,
    messages: page.messages.map(
      ({ providerAgentId, ...summary }) =>
        ({
          ...summary,
          providerInstanceId: adapter.instanceIdForAgentId(providerAgentId),
        }) as unknown as ScheduledMessageSummary,
    ),
  };
}

async function toDaemonParams(
  adapter: ScheduledMessageAdapter,
  method: string,
  payload: unknown,
): Promise<unknown> {
  if (method === WS_METHODS.scheduledMessagesCreate) {
    const input = payload as ScheduledMessageCreateInput;
    return {
      ...input,
      destination:
        !isUnknownUnionMember(input.destination) &&
        input.destination.type === "new_thread" &&
        input.destination.workspaceMode === "worktree"
          ? {
              ...input.destination,
              worktreeSubmodules: adapter.worktreeSubmodules(input.projectId),
            }
          : input.destination,
      submission: await toDaemonSubmission(adapter, input.submission),
    };
  }
  if (method === WS_METHODS.scheduledMessagesUpdate) {
    const { submission, ...input } = payload as ScheduledMessageUpdateInput;
    return submission === undefined
      ? input
      : { ...input, submission: await toDaemonSubmission(adapter, submission) };
  }
  return payload;
}

/** The daemon's error as the one these methods declare, so callers can act on its code. */
function toRpcError(
  method: string,
  error: unknown,
): ScheduledMessageRpcError | EnvironmentAuthorizationError {
  if (error instanceof DaemonRpcError && error.code === "forbidden") {
    return new EnvironmentAuthorizationError({
      ...authScopeRequiredResponse(
        READ_METHODS.has(method) ? AuthOrchestrationReadScope : AuthOrchestrationOperateScope,
      ),
      message: "This session lacks the permission to manage scheduled messages.",
    });
  }
  return new ScheduledMessageRpcError({
    code: error instanceof DaemonRpcError ? error.code : "unavailable",
    message: error instanceof Error ? error.message : String(error),
  });
}

/** Answers one `scheduledMessages.*` call. */
export function invokeScheduledMessageRpc(
  adapter: ScheduledMessageAdapter,
  method: string,
  payload: unknown,
): Stream.Stream<unknown, Error> | Effect.Effect<unknown, Error> {
  if (method === WS_METHODS.scheduledMessagesSubscribe) {
    return daemonTopicStream<unknown>({
      client: adapter.client,
      topic: "scheduledMessages",
      method,
      params: {},
      mapSnapshot: (raw) => mapSummaries(adapter, raw as SummaryPage),
      mapUpdate: (raw) => mapSummaries(adapter, raw as SummaryPage),
      fullSnapshotUpdates: true,
    });
  }
  return Effect.tryPromise({
    try: async () => {
      const result = await adapter.client.request<{
        message?: unknown;
        messages?: ReadonlyArray<DaemonSummary>;
      }>(method, await toDaemonParams(adapter, method, payload));
      if (result.messages !== undefined) return mapSummaries(adapter, result as SummaryPage);
      return result.message === undefined
        ? result
        : {
            message: mapDaemonScheduledMessage(adapter, result.message as DaemonScheduledMessage),
          };
    },
    catch: (cause) => toRpcError(method, cause),
  });
}
