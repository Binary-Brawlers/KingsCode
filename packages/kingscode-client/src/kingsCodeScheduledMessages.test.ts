import {
  EnvironmentAuthorizationError,
  ProjectId,
  ProviderInstanceId,
  ScheduledMessageClientRequestId,
  ScheduledMessageRpcError,
  UnknownUnionMember,
  WS_METHODS,
  type ScheduledMessageCreateInput,
} from "@kingscode/contracts";
import * as Effect from "effect/Effect";
import { expect, it } from "vite-plus/test";

import { DaemonRpcError } from "./daemonClient.ts";
import {
  invokeScheduledMessageRpc,
  type ScheduledMessageAdapter,
} from "./kingsCodeScheduledMessages.ts";

function setup(
  answer: (method: string, params: unknown) => unknown,
  payload: Awaited<ReturnType<ScheduledMessageAdapter["contextPayload"]>> = {},
) {
  const requests: Array<{ method: string; params: unknown }> = [];
  const adapter: ScheduledMessageAdapter = {
    client: {
      request: async <T>(method: string, params: unknown) => {
        requests.push({ method, params });
        return answer(method, params) as T;
      },
      subscribeTopic: () => () => {},
    },
    agentIdForInstanceId: (instanceId) => `agent-${instanceId}`,
    instanceIdForAgentId: (agentId) => agentId.replace("agent-", ""),
    toConfigValues: (options) =>
      (options ?? []).map(({ id, value }) => ({ configId: id, value: String(value) })),
    toDaemonAttachments: () => [],
    toChatAttachments: () => [],
    contextPayload: async () => payload,
    worktreeSubmodules: () => "recursive" as never,
  };
  const call = (method: string, params: unknown) =>
    Effect.runPromise(
      Effect.result(
        invokeScheduledMessageRpc(adapter, method, params) as Effect.Effect<unknown, Error>,
      ),
    );
  return { requests, call };
}

const submission = {
  version: 2,
  text: "Fix the tests",
  context: null,
  attachments: [],
  modelSelection: {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt",
    options: [{ id: "effort", value: "high" }],
  },
} satisfies ScheduledMessageCreateInput["submission"];

const create: ScheduledMessageCreateInput = {
  clientRequestId: ScheduledMessageClientRequestId.make("request"),
  projectId: ProjectId.make("project"),
  trigger: { type: "at", sendAtMs: 10, timeZone: "UTC" },
  destination: {
    type: "new_thread",
    title: null,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceMode: "worktree",
    branch: null,
    baseRef: "main",
    worktreePath: null,
    startFromOrigin: true,
  },
  submission,
};

/** What the daemon answers with: the request, saved. */
const saved = (_method: string, params: unknown) => ({
  message: { ...(params as object), id: "message", revision: 1, status: "pending" },
});

it("saves the agent, options and worktree settings an ordinary send would use, and reads them back", async () => {
  const { requests, call } = setup(saved);
  const result = await call(WS_METHODS.scheduledMessagesCreate, create);
  expect(requests[0]?.params).toMatchObject({
    destination: { baseRef: "main", worktreeSubmodules: "recursive" },
    submission: {
      version: 1,
      providerAgentId: "agent-codex",
      model: "gpt",
      configValues: [{ configId: "effort", value: "high" }],
      providerText: null,
      contextJson: null,
    },
  });
  expect(result).toMatchObject({
    _tag: "Success",
    success: { message: { id: "message", submission: { ...submission, version: 1 } } },
  });
});

it("uses the richer payload once the agent must see more than the text", async () => {
  const context = { providerText: "Fix the tests\n<context>" };
  const { requests, call } = setup(saved, context);
  const input = { ...create, clientRequestId: ScheduledMessageClientRequestId.make("context") };
  await call(WS_METHODS.scheduledMessagesCreate, input);
  // Asked again after a lost reply, once the referenced thread has moved on.
  context.providerText = "Fix the tests\n<newer context>";
  await call(WS_METHODS.scheduledMessagesCreate, input);
  expect(requests[0]?.params).toMatchObject({
    submission: { version: 2, text: "Fix the tests", providerText: "Fix the tests\n<context>" },
  });
  expect(requests[1]).toEqual(requests[0]);

  // Only the same message to the same daemon is a repeat.
  const changed = { ...input, submission: { ...submission, text: "Something else" } };
  await call(WS_METHODS.scheduledMessagesCreate, changed);
  expect(requests[2]?.params).toMatchObject({ submission: { text: "Something else" } });
  const other = setup(saved, { providerText: "Another machine's context" });
  await other.call(WS_METHODS.scheduledMessagesCreate, input);
  expect(other.requests[0]?.params).toMatchObject({
    submission: { providerText: "Another machine's context" },
  });
});

it("leaves the saved text alone when only the time changes", async () => {
  const { requests, call } = setup(() => ({}));
  const input = { id: "message", expectedRevision: 3, trigger: create.trigger };
  await call(WS_METHODS.scheduledMessagesUpdate, input);
  expect(requests[0]?.params).toEqual(input);
});

it("names summaries' agents the way the UI does, and marks what only a newer daemon knows", async () => {
  const { call } = setup(() => ({
    messages: [
      {
        id: "message",
        providerAgentId: "agent-codex",
        trigger: create.trigger,
        destination: { type: "future_place" },
      },
    ],
    nextCursor: null,
  }));
  expect(await call(WS_METHODS.scheduledMessagesList, { view: "history" })).toMatchObject({
    success: {
      messages: [
        {
          id: "message",
          providerInstanceId: "codex",
          trigger: create.trigger,
          destination: new UnknownUnionMember("type", "future_place"),
        },
      ],
      nextCursor: null,
    },
  });
});

it("keeps the daemon's error code, and calls a lost connection unconfirmed", async () => {
  const failWith = async (error: Error) => {
    const { call } = setup(() => {
      throw error;
    });
    const result = await call(WS_METHODS.scheduledMessagesSendNow, {
      id: "message",
      expectedRevision: 1,
    });
    return (result as { failure: unknown }).failure;
  };
  const claimed = await failWith(
    new DaemonRpcError({ code: "already_claimed", message: "Already sent" }),
  );
  expect(claimed).toBeInstanceOf(ScheduledMessageRpcError);
  expect(claimed).toMatchObject({ code: "already_claimed" });
  expect(await failWith(new Error("socket closed"))).toMatchObject({ code: "unavailable" });
  expect(await failWith(new DaemonRpcError({ code: "forbidden", message: "No" }))).toBeInstanceOf(
    EnvironmentAuthorizationError,
  );
});
