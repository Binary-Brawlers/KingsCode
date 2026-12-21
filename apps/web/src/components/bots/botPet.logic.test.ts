import type { BotItem } from "@kingscode/protocol";
import { describe, expect, it } from "vite-plus/test";

import {
  decodePetTarget,
  encodePetTarget,
  isOfferedAnswer,
  isPetRequest,
  isPetSnapshot,
  PET_MAX_OPTIONS,
  petQuestion,
  petSpeaks,
} from "./botPet.logic";

function item(id: string, question: BotItem["question"], status: BotItem["status"] = "needs_you") {
  return {
    id,
    botId: "bot-1",
    number: 1,
    title: "Dependency update",
    doneMeans: null,
    status,
    question,
    links: [],
    version: 1,
    createdAt: "2026-12-16T09:00:00.000Z",
    updatedAt: "2026-12-16T09:00:00.000Z",
  } satisfies BotItem;
}

const ship = { ask: "Merge the update?", options: ["Yes", "Not yet"], recommended: "Yes" };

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

  it("needs an item and an answer to accept an answer", () => {
    expect(isPetRequest({ type: "answer", itemId: "i1", answer: "Yes" })).toBe(true);
    expect(isPetRequest({ type: "answer", itemId: "i1" })).toBe(false);
    expect(isPetRequest({ type: "answer", answer: "Yes" })).toBe(false);
    expect(isPetRequest({ type: "answer", itemId: 1, answer: "Yes" })).toBe(false);
  });
});

describe("isPetSnapshot", () => {
  it("accepts only the main window's snapshot", () => {
    expect(isPetSnapshot({ type: "snapshot", bot: null, question: null })).toBe(true);
    expect(isPetSnapshot([{ id: "bot-1" }])).toBe(false);
    expect(isPetSnapshot({ type: "snapshot" })).toBe(false);
  });
});

describe("petQuestion", () => {
  it("offers the first waiting question that has a short list of answers", () => {
    expect(
      petQuestion([
        item("done", ship, "done"),
        item("open-ended", { ask: "What next?", options: [], recommended: null }),
        item("i1", ship),
      ]),
    ).toEqual({
      itemId: "i1",
      ask: "Merge the update?",
      options: ["Yes", "Not yet"],
      recommended: "Yes",
    });
  });

  it("leaves long lists and missing questions to the Bots page", () => {
    const many = Array.from({ length: PET_MAX_OPTIONS + 1 }, (_, index) => `Option ${index}`);
    expect(petQuestion([item("i1", { ask: "Pick one", options: many, recommended: null })])).toBe(
      null,
    );
    expect(petQuestion([item("i1", null)])).toBe(null);
    expect(petQuestion([])).toBe(null);
  });

  it("drops a recommendation that is not one of the options", () => {
    expect(petQuestion([item("i1", { ...ship, recommended: "Maybe" })])?.recommended).toBe(null);
  });
});

describe("isOfferedAnswer", () => {
  const question = petQuestion([item("i1", ship)]);

  it("sends only an offered answer to the question being shown", () => {
    expect(isOfferedAnswer(question, { itemId: "i1", answer: "Not yet" })).toBe(true);
    expect(isOfferedAnswer(question, { itemId: "i1", answer: "Delete everything" })).toBe(false);
    expect(isOfferedAnswer(question, { itemId: "i2", answer: "Yes" })).toBe(false);
    expect(isOfferedAnswer(null, { itemId: "i1", answer: "Yes" })).toBe(false);
  });
});

describe("petSpeaks", () => {
  it("speaks up when the bot talks, needs you, finished or is failing", () => {
    expect(petSpeaks({ mood: "working", activity: "Speaking" })).toBe(true);
    expect(petSpeaks({ mood: "needs-you", activity: undefined })).toBe(true);
    expect(petSpeaks({ mood: "celebrating", activity: undefined })).toBe(true);
    expect(petSpeaks({ mood: "failing", activity: undefined })).toBe(true);
  });

  it("stays quiet while the bot idles or simply works", () => {
    expect(petSpeaks({ mood: "idle", activity: undefined })).toBe(false);
    expect(petSpeaks({ mood: "working", activity: "Thinking" })).toBe(false);
    expect(petSpeaks({ mood: "paused", activity: "Offline" })).toBe(false);
  });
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
    question: null,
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
    question: null,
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
