import type { OrchestrationV2ProjectedTurnItem } from "@kingscode/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  loadWholeThread,
  threadMarkdown,
  threadMarkdownFilename,
  type ThreadExportSnapshot,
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

describe("loadWholeThread", () => {
  const pages = (count: number) => {
    let left = count;
    return {
      readThread: async (): Promise<ThreadExportSnapshot> => ({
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

  it.each(["error", "noop"] as const)(
    "fails on %s instead of cutting the file short",
    async (r) => {
      const loadEarlier = async () => r;
      await expect(loadWholeThread({ ...pages(3), loadEarlier })).rejects.toThrow("earlier part");
    },
  );
});
