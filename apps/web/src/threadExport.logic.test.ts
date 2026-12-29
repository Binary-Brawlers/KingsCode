import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@kingscode/client-runtime/state/threads";
import { ThreadId, type OrchestrationV2ProjectedTurnItem } from "@kingscode/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  loadWholeThread,
  threadMarkdown,
  threadMarkdownFilename,
  threadRead,
} from "./threadExport.logic";

const at = DateTime.makeUnsafe("2026-12-28T10:32:00.000Z");
const row = (item: Record<string, unknown>) =>
  ({
    item: { startedAt: at, updatedAt: at, status: "completed", attachments: [], ...item },
  }) as unknown as OrchestrationV2ProjectedTurnItem;

describe("threadMarkdown", () => {
  it("writes messages and plans in order and leaves out work and queued messages", () => {
    const markdown = threadMarkdown({
      title: "Fix login",
      items: [
        row({ type: "user_message", text: "Fix it\n", attachments: [{ name: "error.png" }] }),
        row({ type: "command_execution", input: "pnpm test" }),
        row({ type: "assistant_message", text: "Done." }),
        row({ type: "proposed_plan", markdown: "1. Ship" }),
        row({ type: "user_message", text: "From a peer", senderThreadId: "other" }),
        row({
          type: "user_message",
          text: "Later",
          inputIntent: "queued_turn",
          status: "pending",
        }),
      ],
    });
    expect(markdown).toBe(
      [
        "# Fix login",
        "## You (2026-12-28 10:32 UTC)",
        "Fix it",
        "Attachments: error.png",
        "## Agent (2026-12-28 10:32 UTC)",
        "Done.",
        "## Plan (2026-12-28 10:32 UTC)",
        "1. Ship",
        "## Another thread (2026-12-28 10:32 UTC)",
        "From a peer\n",
      ].join("\n\n"),
    );
  });

  it("names the file after the title in any script", () => {
    expect(threadMarkdownFilename("Fix: login/logout?")).toBe("Fix-login-logout.md");
    expect(threadMarkdownFilename("ログインを直す")).toBe("ログインを直す.md");
    expect(threadMarkdownFilename("???")).toBe("thread.md");
  });
});

describe("threadRead", () => {
  const threadId = ThreadId.make("thread-1");
  const state = (status: EnvironmentThreadState["status"], error?: string) =>
    ({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      status,
      error: Option.fromUndefinedOr(error),
      data: Option.some({ thread: { title: "T" }, updatedAt: at, visibleTurnItems: [] }),
    }) as unknown as EnvironmentThreadState;

  it("waits for the machine's own copy instead of using the one saved here", () => {
    expect(threadRead(threadId, state("cached"))).toBeNull();
    expect(threadRead(threadId, state("synchronizing"))).toBeNull();
    expect(threadRead(threadId, state("live"))).toMatchObject({ threadId, title: "T" });
  });

  it("gives up on a thread that is deleted or cannot synchronize", () => {
    expect(threadRead(threadId, state("deleted"))).toBe("unavailable");
    expect(threadRead(threadId, state("cached", "offline"))).toBe("unavailable");
  });
});

describe("loadWholeThread", () => {
  const pages = (count: number) => {
    let left = count;
    return {
      readThread: async () => ({
        title: "T",
        items: Array.from({ length: count - left + 1 }, () => row({ type: "reasoning" })),
        hasMoreHistory: left > 0,
      }),
      loadEarlier: async () => {
        left -= 1;
        return "loaded" as const;
      },
    };
  };

  it("loads every earlier page first", async () => {
    expect((await loadWholeThread(pages(3))).items).toHaveLength(4);
  });

  it("stops paging once the result is no longer wanted", async () => {
    let checks = 0;
    const loaded = await loadWholeThread({ ...pages(3), isActive: () => ++checks < 2 });
    expect(loaded.hasMoreHistory).toBe(true);
    expect(checks).toBe(2);
  });

  it.each(["error", "noop"] as const)(
    "fails on %s instead of cutting the file short",
    async (r) => {
      const loadEarlier = async () => r;
      await expect(loadWholeThread({ ...pages(3), loadEarlier })).rejects.toThrow("earlier part");
    },
  );
});
