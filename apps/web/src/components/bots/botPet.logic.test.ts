import type { ThreadPendingApproval } from "@kingscode/client-runtime/state/thread-requests";
import { RuntimeRequestId } from "@kingscode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  decodePetTarget,
  encodePetTarget,
  isPetRequest,
  isPetSnapshot,
  isPetTranscript,
  isPetVoiceState,
  petApproval,
  petLiveEvent,
} from "./botPet.logic";

describe("isPetRequest", () => {
  it("accepts tasks and chat sends only with a complete destination and message", () => {
    const send = { type: "send", id: "bot", requestId: "1", text: "Hello" };
    expect(isPetRequest({ ...send, threadKey: null })).toBe(true);
    expect(isPetRequest({ ...send, threadKey: "chat" })).toBe(true);
    expect(isPetRequest(send)).toBe(false);
    expect(isPetRequest({ ...send, threadKey: 42 })).toBe(false);
    expect(isPetRequest({ ...send, threadKey: null, text: "  " })).toBe(false);
    expect(isPetRequest({ ...send, threadKey: null, requestId: undefined })).toBe(false);
  });

  it("accepts only the requests the main window handles", () => {
    expect(isPetRequest({ type: "ready" })).toBe(true);
    expect(isPetRequest({ type: "open" })).toBe(true);
    expect(isPetRequest({ type: "hide" })).toBe(true);
    expect(isPetRequest({ type: "quit" })).toBe(false);
    expect(isPetRequest("ready")).toBe(false);
    expect(isPetRequest(null)).toBe(false);
    expect(isPetRequest([{ type: "open" }])).toBe(false);
  });

  it("accepts only a one-time yes or no to a named approval", () => {
    const answer = { type: "approval", id: "bot", requestId: "1", approvalId: "ask-1" };
    expect(isPetRequest({ ...answer, decision: "accept" })).toBe(true);
    expect(isPetRequest({ ...answer, decision: "decline" })).toBe(true);
    expect(isPetRequest({ ...answer, decision: "acceptAlways" })).toBe(false);
    expect(isPetRequest({ ...answer, approvalId: undefined, decision: "accept" })).toBe(false);
  });

  it("accepts only known voice note actions", () => {
    expect(isPetRequest({ type: "voice", action: "start" })).toBe(true);
    expect(isPetRequest({ type: "voice", action: "stop" })).toBe(true);
    expect(isPetRequest({ type: "voice", action: "cancel" })).toBe(true);
    expect(isPetRequest({ type: "voice", action: "listen" })).toBe(false);
    expect(isPetRequest({ type: "voice" })).toBe(false);
  });
});

describe("petApproval", () => {
  const pending: ThreadPendingApproval = {
    requestId: RuntimeRequestId.make("ask-1"),
    requestKind: "permission",
    createdAt: "2026-12-24T10:00:00.000Z",
    detail: "Run pnpm test",
    rawInput: '{ "command": "pnpm test" }',
    options: [
      { decision: "decline", label: "Decline" },
      { decision: "acceptAlways", label: "Always allow" },
      { decision: "accept", label: "Approve" },
    ],
    responseCapability: "live",
  };

  it("shows everything a short request asks for", () => {
    expect(petApproval([])).toBeNull();
    expect(petApproval([pending])).toEqual({
      requestId: "ask-1",
      details: {
        text: "Run pnpm test",
        rawInput: '{ "command": "pnpm test" }',
        appName: null,
        reason: null,
      },
    });
    expect(petApproval([{ ...pending, rawInput: "Run pnpm test" }])?.details?.rawInput).toBeNull();
  });

  it("takes the oldest request first", () => {
    const older = {
      ...pending,
      requestId: RuntimeRequestId.make("ask-0"),
      createdAt: "2026-12-24T09:00:00.000Z",
    };
    expect(petApproval([pending, older])?.requestId).toBe("ask-0");
  });

  it.each<[string, Partial<ThreadPendingApproval>]>([
    ["is too long to read in the pet", { rawInput: "x".repeat(600) }],
    ["does not say what it wants", { detail: "" }],
    ["can no longer be answered", { responseCapability: "not_resumable" }],
    ["names push hooks", { pushHooks: { branch: "main", files: ["pre-push"], commands: [] } }],
    ["needs its own explanation", { fullAccessOverride: "provider_check" }],
    [
      "warns about approving",
      {
        options: [
          { decision: "decline", label: "Decline" },
          { decision: "accept", label: "Approve", warning: "This leaves the project" },
        ],
      },
    ],
    ["has no plain yes", { options: [{ decision: "decline", label: "Decline" }] }],
  ])("leaves a request to KingsCode when it %s", (_, change) => {
    expect(petApproval([{ ...pending, ...change }])).toEqual({ requestId: "ask-1", details: null });
  });
});

describe("isPetSnapshot", () => {
  it("accepts only the main window's snapshot", () => {
    expect(isPetSnapshot({ type: "snapshot", bot: null })).toBe(true);
    expect(isPetSnapshot([{ id: "bot-1" }])).toBe(false);
    expect(isPetSnapshot({ type: "snapshot" })).toBe(false);
  });
});

describe("petLiveEvent", () => {
  const calm = { voice: "idle", idle: false, greeting: null, reminder: 0 } as const;
  const working = { activity: "Coding", gesture: "DiffReview", cueId: "run-1:edit" };
  const ready = { activity: "Idle", gesture: null, cueId: "run-1:ready" };

  it("acts out what KingsCode is doing", () => {
    expect(petLiveEvent(working, calm)).toEqual(working);
    expect(petLiveEvent(null, calm)).toBeUndefined();
  });

  it("greets a hover only while there is nothing to report", () => {
    expect(petLiveEvent(ready, { ...calm, greeting: 1 })).toMatchObject({ gesture: "Wave" });
    expect(petLiveEvent(null, { ...calm, idle: true, greeting: 1 })?.gesture).toBe("Wave");
    expect(petLiveEvent(working, { ...calm, idle: true, greeting: 1 })).toEqual(working);
    expect(petLiveEvent(null, { ...calm, greeting: 1 })).toBeUndefined();
  });

  it("listens to a voice note over anything else", () => {
    expect(petLiveEvent(working, { ...calm, voice: "recording", greeting: 1 })).toMatchObject({
      activity: "Listening",
      gesture: null,
    });
    expect(petLiveEvent(null, { ...calm, voice: "transcribing" })?.activity).toBe("Thinking");
  });

  it("repeats the gesture for each reminder and keeps every cue on its run", () => {
    const first = petLiveEvent(working, { ...calm, reminder: 1 })!;
    const second = petLiveEvent(working, { ...calm, reminder: 2 })!;
    expect(first.gesture).toBe("DiffReview");
    expect(new Set([working.cueId, first.cueId, second.cueId]).size).toBe(3);
    const greeted = petLiveEvent(ready, { ...calm, greeting: 1 })!;
    const voice = petLiveEvent(working, { ...calm, voice: "recording" })!;
    for (const event of [first, second, greeted, voice])
      expect(event.cueId.split(":")[0]).toBe("run-1");
  });
});

it("validates voice notes from the main window", () => {
  const voice = { type: "voice", phase: "recording", level: 0.4, error: null };
  expect(isPetVoiceState(voice)).toBe(true);
  expect(isPetVoiceState({ ...voice, phase: "singing" })).toBe(false);
  // The pet's own request on the same channel is not a state.
  expect(isPetVoiceState({ type: "voice", action: "start" })).toBe(false);
  expect(isPetTranscript({ type: "transcript", text: "Run the tests" })).toBe(true);
  expect(isPetTranscript({ type: "transcript", text: "" })).toBe(false);
});

it("decodes legacy and scoped pet settings", () => {
  expect(decodePetTarget(null)).toBeNull();
  expect(decodePetTarget("atlas")).toEqual({ kind: "bot", botId: "atlas" });
  const target = { kind: "thread", environmentId: "env", threadId: "thread", botId: null };
  expect(encodePetTarget(decodePetTarget(target))).toEqual(target);
  expect(decodePetTarget({ ...target, threadId: 42 })).toBeNull();
});
it("validates watched destinations and live cues", () => {
  const data = {
    type: "snapshot",
    mode: "thread",
    bot: null,
    watchedThread: {
      key: "env/thread",
      environmentId: "env",
      threadId: "thread",
      title: "Title",
      mood: "working",
      status: "Working…",
      detail: null,
      canSend: false,
    },
    live: { activity: "Thinking", gesture: null, cueId: "run:ack" },
  };
  expect(isPetSnapshot(data)).toBe(true);
  expect(isPetSnapshot({ ...data, watchedThread: null })).toBe(false);
  expect(isPetSnapshot({ ...data, live: {} })).toBe(false);
  expect(isPetSnapshot({ ...data, watchedThread: { ...data.watchedThread, canSend: 1 } })).toBe(
    false,
  );
});

it("validates optional detail and live cues on bot-mode threads", () => {
  const base = {
    type: "snapshot",
    mode: "bot",
    bot: null,
    thread: { key: "env/chat", title: "Chat", status: "Ready", mood: "idle" },
  };
  expect(isPetSnapshot(base)).toBe(true);
  expect(
    isPetSnapshot({
      ...base,
      thread: {
        ...base.thread,
        status: "Writing reply…",
        mood: "working",
        detail: "Streaming text",
        live: { activity: "Speaking", gesture: null, cueId: "run:reply", streamLength: 14 },
      },
    }),
  ).toBe(true);
  expect(isPetSnapshot({ ...base, thread: { ...base.thread, detail: 42 } })).toBe(false);
  expect(isPetSnapshot({ ...base, thread: { ...base.thread, live: {} } })).toBe(false);
});
