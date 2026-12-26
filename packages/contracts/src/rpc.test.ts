import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AssetCreateUrlResult, AttachmentCreateUploadUrlResult } from "./assets.ts";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "./auth.ts";
import { isUnknownUnionMember, UnknownUnionMember } from "./baseSchemas.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";
import {
  ScheduledMessage,
  ScheduledMessageCreateDestination,
  ScheduledMessageDeliveryCause,
  ScheduledMessageDestination,
  ScheduledMessageErrorCode,
  ScheduledMessageListView,
  ScheduledMessageListResult,
  ScheduledMessageRpcError,
  ScheduledMessageRpcErrorCode,
  ScheduledMessageStatus,
  ScheduledMessageTrigger,
  scheduledMessageActions,
} from "./scheduledMessage.ts";

describe("WebSocket RPC contracts", () => {
  it("only accepts asset and upload URLs on their own server routes", () => {
    const decodeAsset = Schema.decodeUnknownExit(AssetCreateUrlResult);
    const decodeUpload = Schema.decodeUnknownExit(AttachmentCreateUploadUrlResult);
    const expiresAt = 10_000;

    expect(
      Exit.isSuccess(
        decodeAsset({ relativeUrl: "/api/assets/token.sig/my%20file.png", expiresAt }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeUpload({
          relativeUrl: "/api/attachments/upload/token.sig",
          expiresAt,
          attachmentId: "attachment",
        }),
      ),
    ).toBe(true);

    for (const relativeUrl of [
      "data:text/plain,hello",
      "file:///tmp/document",
      "https://other.example/document",
      "//other.example/document",
      "/api/assets/token/../../../other",
    ]) {
      expect(Exit.isFailure(decodeAsset({ relativeUrl, expiresAt }))).toBe(true);
      expect(
        Exit.isFailure(decodeUpload({ relativeUrl, expiresAt, attachmentId: "attachment" })),
      ).toBe(true);
    }
  });

  it("rejects server-internal commands sent to dispatchCommand", () => {
    const dispatchCommand = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatchCommand === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatchCommand.payloadSchema);

    expect(
      Exit.isFailure(
        decode({
          type: "checkpoint.rollback.fail",
          commandId: "forged-rollback-failure",
          threadId: "thread-1",
          requestId: "rollback-1",
          message: "Forged failure.",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "checkpoint.rollback",
          commandId: "rollback-1",
          threadId: "thread-1",
          scopeId: "scope-1",
          checkpointId: "checkpoint-1",
        }),
      ),
    ).toBe(true);
  });

  it("lets the server pick a new worktree's folder", () => {
    const createWorktree = WsRpcGroup.requests.get(WS_METHODS.vcsCreateWorktree);
    if (createWorktree === undefined) throw new Error("vcs.createWorktree is not registered");
    const decode = Schema.decodeUnknownExit(createWorktree.payloadSchema);
    const request = { cwd: "/repo", refName: "main", newRefName: "feature/x" };

    expect(Exit.isSuccess(decode({ ...request, path: null }))).toBe(true);
    expect(Exit.isFailure(decode({ ...request, path: "/repo/.git/hooks" }))).toBe(true);
  });

  it("registers every scheduledMessages method with its client permission", () => {
    for (const [method, scope] of [
      [WS_METHODS.scheduledMessagesGet, AuthOrchestrationReadScope],
      [WS_METHODS.scheduledMessagesList, AuthOrchestrationReadScope],
      [WS_METHODS.scheduledMessagesSubscribe, AuthOrchestrationReadScope],
      [WS_METHODS.scheduledMessagesCreate, AuthOrchestrationOperateScope],
      [WS_METHODS.scheduledMessagesUpdate, AuthOrchestrationOperateScope],
      [WS_METHODS.scheduledMessagesCancel, AuthOrchestrationOperateScope],
      [WS_METHODS.scheduledMessagesSendNow, AuthOrchestrationOperateScope],
      [WS_METHODS.scheduledMessagesDelete, AuthOrchestrationOperateScope],
    ] as const) {
      expect(WsRpcGroup.requests.get(method), method).toBeDefined();
      expect(clientRpcRequiredScopes(method, undefined)).toEqual([scope]);
    }
  });
});

describe("scheduled message contracts", () => {
  const roundTrip = <S extends Schema.Top>(schema: S, value: unknown): unknown => {
    const decode = Schema.decodeUnknownSync(schema as never) as unknown as (
      input: unknown,
    ) => unknown;
    const encode = Schema.encodeSync(schema as never) as unknown as (input: unknown) => unknown;
    return encode(decode(value));
  };

  const threadDestination = {
    type: "thread",
    threadId: "thread-1",
    runtimeMode: "full-access",
    interactionMode: "default",
  };
  const newThreadDestination = {
    type: "new_thread",
    threadId: "thread-2",
    title: "Follow up",
    runtimeMode: "auto",
    interactionMode: "plan",
    workspaceMode: "worktree",
    branch: "feature/send-later",
    baseRef: "main",
    worktreePath: "/repo/.worktrees/send-later",
    startFromOrigin: true,
  };
  const atTrigger = {
    type: "at",
    sendAtMs: 1_800_000_000_000,
    timeZone: "America/New_York",
  };
  const submission = {
    version: 1,
    text: "Fix the tests",
    context: null,
    attachments: [
      {
        type: "file",
        id: "att-1",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 12,
      },
    ],
    modelSelection: { instanceId: "claude", model: "sonnet" },
  };

  it.each([
    ["at", atTrigger],
    [
      "usage_reset",
      {
        type: "usage_reset",
        providerInstanceId: "claude",
        limitId: null,
        sourceThreadId: null,
        sourceTurnId: null,
        expectedAtMs: 1_800_000_000_000,
      },
    ],
    [
      "after_turn",
      {
        type: "after_turn",
        sourceThreadId: "thread-1",
        sourceTurnId: "turn-1",
      },
    ],
  ] as const)("round trips the %s trigger", (_type, trigger) => {
    expect(roundTrip(ScheduledMessageTrigger, trigger)).toEqual(trigger);
  });

  it.each([
    ["thread", threadDestination],
    ["new_thread", newThreadDestination],
  ] as const)("round trips the %s destination", (_type, destination) => {
    expect(roundTrip(ScheduledMessageDestination, destination)).toEqual(destination);
  });

  it("round trips create destinations, with and without a reserved thread id", () => {
    const newThread = { ...newThreadDestination };
    delete (newThread as { threadId?: string }).threadId;
    expect(roundTrip(ScheduledMessageCreateDestination, threadDestination)).toEqual(
      threadDestination,
    );
    expect(roundTrip(ScheduledMessageCreateDestination, newThread)).toEqual(newThread);
  });

  it("keeps known and unknown status, error code and delivery cause values", () => {
    for (const status of ["pending", "removed_from_queue", "future_status"]) {
      expect(roundTrip(ScheduledMessageStatus, status)).toBe(status);
    }
    for (const code of ["target_deleted", "internal", "future_error"]) {
      expect(roundTrip(ScheduledMessageErrorCode, code)).toBe(code);
    }
    for (const cause of ["trigger", "send_now", "future_cause"]) {
      expect(roundTrip(ScheduledMessageDeliveryCause, cause)).toBe(cause);
    }
    for (const view of ["upcoming", "attention", "history"]) {
      expect(roundTrip(ScheduledMessageListView, view)).toBe(view);
    }
    for (const code of ["revision_conflict", "future_rpc_error"]) {
      expect(roundTrip(ScheduledMessageRpcErrorCode, code)).toBe(code);
    }
  });

  it("keeps a newer daemon's unknown trigger as a visible, unknown union member", () => {
    const decoded = Schema.decodeUnknownSync(ScheduledMessageTrigger)({
      type: "future_trigger",
      expectedAtMs: 1_800_000_000_000,
    });
    expect(isUnknownUnionMember(decoded)).toBe(true);
    expect(decoded).toEqual(new UnknownUnionMember("type", "future_trigger"));
  });

  it("keeps an unknown RPC error code visible", () => {
    const decoded = Schema.decodeSync(ScheduledMessageRpcError)({
      _tag: "ScheduledMessageRpcError",
      code: "future_rpc_error",
      message: "New failure",
    });
    expect(decoded.code).toBe("future_rpc_error");
  });

  it("does not let one unknown item fail or disappear from the list, and only locks what it cannot act on", () => {
    const summary = {
      id: "message-1",
      clientRequestId: "request-1",
      projectId: "project-1",
      revision: 1,
      destination: threadDestination,
      trigger: atTrigger,
      status: "pending",
      dueAtMs: 1_800_000_000_000,
      error: null,
      delivery: null,
      createdAtMs: 1_799_999_000_000,
      updatedAtMs: 1_799_999_000_000,
      preview: "Fix the tests",
      providerInstanceId: "claude-code",
      model: "sonnet",
      attachmentCount: 1,
    };
    const decoded = Schema.decodeUnknownSync(ScheduledMessageListResult)({
      messages: [
        summary,
        {
          ...summary,
          id: "message-future-trigger",
          trigger: { type: "future_trigger" },
        },
        {
          ...summary,
          id: "message-future-status",
          status: "future_status",
        },
        {
          ...summary,
          id: "message-future-error",
          status: "needs_review",
          error: { code: "future_error", message: "New failure" },
        },
        { ...summary, id: "message-future-destination", destination: { type: "future_place" } },
        // 280 characters, each two UTF-16 units.
        { ...summary, id: "message-emoji", preview: "🚀".repeat(280) },
      ],
      nextCursor: null,
    });
    expect(decoded.messages).toHaveLength(6);
    expect(decoded.messages[1]?.trigger).toEqual(new UnknownUnionMember("type", "future_trigger"));
    expect(decoded.messages[2]?.status).toBe("future_status");
    expect(decoded.messages[3]?.error?.code).toBe("future_error");
    const all = { cancel: true, sendNow: true, reschedule: true, remove: false };
    expect(decoded.messages.map(scheduledMessageActions)).toEqual([
      all,
      all,
      { cancel: false, sendNow: false, reschedule: false, remove: false },
      all,
      { cancel: true, sendNow: false, reschedule: false, remove: false },
      all,
    ]);
  });

  it("round trips a full scheduled message with a delivery", () => {
    const message = {
      id: "message-1",
      clientRequestId: "request-1",
      projectId: "project-1",
      revision: 2,
      destination: threadDestination,
      trigger: atTrigger,
      submission,
      status: "completed",
      dueAtMs: 1_800_000_000_000,
      error: null,
      delivery: {
        id: "delivery-1",
        attempt: 1,
        cause: "trigger",
        dueAtMs: 1_800_000_000_000,
        claimedAtMs: 1_800_000_000_100,
        admittedAtMs: 1_800_000_000_200,
        startedAtMs: 1_800_000_000_300,
        finishedAtMs: 1_800_000_001_000,
        threadId: "thread-1",
        turnId: "turn-1",
        queuedMessageId: "queued-1",
        error: null,
      },
      createdAtMs: 1_799_999_000_000,
      updatedAtMs: 1_800_000_001_000,
    };
    expect(roundTrip(ScheduledMessage, message)).toEqual(message);
  });
});
