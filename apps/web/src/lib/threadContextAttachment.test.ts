import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2ProjectedTurnItem,
} from "@kingscode/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { threadContextAttachment } from "./threadContextAttachment";

it("writes a header, then one JSON line for each item in the thread", async () => {
  const updatedAt = DateTime.makeUnsafe("2026-12-29T09:00:00.000Z");
  const row = (text: string) =>
    ({ item: { type: "user_message", text, updatedAt } }) as OrchestrationV2ProjectedTurnItem;
  const file = threadContextAttachment(EnvironmentId.make("laptop"), {
    threadId: ThreadId.make("thread-1"),
    title: "Fix: login",
    updatedAt,
    items: [row("First\nmessage"), row("Second")],
  });

  expect(file.name).toMatch(/^Fix_ login-.+\.jsonl$/);
  const lines = (await file.text()).trimEnd().split("\n");
  expect(lines.map((line) => JSON.parse(line))).toMatchObject([
    { title: "Fix: login", environmentId: "laptop", threadId: "thread-1" },
    { item: { text: "First\nmessage", updatedAt: "2026-12-29T09:00:00.000Z" } },
    { item: { text: "Second" } },
  ]);
});
