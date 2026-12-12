import type { Bot, BotRun, ThreadsSubscribeResult } from "@kingscode/protocol";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { EMPTY_BOT_SUMMARY, type BotSummary } from "./botStatus.logic";
import { useBotReplies } from "./useBotReplies";

const subscription = vi.hoisted(() => ({
  chat: null as null | { onEvent: (seq: number, event: unknown) => void },
  callbacks: null as null | {
    onInitialSnapshot: (snapshot: ThreadsSubscribeResult) => void;
    onEvent: (seq: number, event: unknown) => void;
  },
}));

vi.mock("../../client/webDaemonClient", () => ({
  getKingsCodeDaemonClient: () => ({
    subscribeThread: (_id: string, callbacks: typeof subscription.chat) => {
      subscription.chat = callbacks;
      return () => {
        subscription.chat = null;
      };
    },
    subscribeGlobalThreads: (callbacks: typeof subscription.callbacks) => {
      subscription.callbacks = callbacks;
      return () => {
        subscription.callbacks = null;
      };
    },
  }),
}));

const bot = { id: "bot-1" } as Bot;
const startedAt = "2026-12-12T10:00:00.000Z";
const finishedAt = "2026-12-12T10:00:01.000Z";

function run(id: string, status: BotRun["status"], summary: string | null): BotRun {
  return {
    id,
    botId: bot.id,
    threadId: "chat-1",
    status,
    summary,
    startedAt,
    finishedAt,
  } as BotRun;
}

function Probe({
  summaries,
  onReply,
}: {
  summaries: ReadonlyMap<string, BotSummary>;
  onReply: (botId: string, text: string) => void;
}) {
  useBotReplies([bot], summaries, onReply);
  return null;
}

function summaries(...runs: BotRun[]): ReadonlyMap<string, BotSummary> {
  return new Map([[bot.id, { ...EMPTY_BOT_SUMMARY, runs }]]);
}

describe("useBotReplies", () => {
  it("skips existing runs, then announces only new completed summaries", async () => {
    const onReply = vi.fn();
    await using screen = await render(
      <Probe summaries={summaries(run("old", "done", "old reply"))} onReply={onReply} />,
      { router: false },
    );
    expect(onReply).not.toHaveBeenCalled();
    await screen.rerender(
      <Probe
        summaries={summaries(run("new", "running", null), run("old", "done", "old reply"))}
        onReply={onReply}
      />,
    );
    await screen.rerender(
      <Probe
        summaries={summaries(run("new", "done", "  new reply  "), run("old", "done", "old reply"))}
        onReply={onReply}
      />,
    );
    expect(onReply).toHaveBeenCalledExactlyOnceWith(bot.id, "new reply");
    await screen.rerender(
      <Probe
        summaries={summaries(
          run("quiet", "quiet", "quiet"),
          run("failed", "failed", "failed"),
          run("new", "done", "new reply"),
        )}
        onReply={onReply}
      />,
    );
    expect(onReply).toHaveBeenCalledTimes(1);
  });

  it("announces a new chat answer after turn completion and deduplicates its run", async () => {
    const onReply = vi.fn();
    await using screen = await render(<Probe summaries={summaries()} onReply={onReply} />, {
      router: false,
    });
    subscription.callbacks?.onInitialSnapshot({
      projects: [],
      threads: [{ id: "chat-1", botId: bot.id } as ThreadsSubscribeResult["threads"][number]],
      pendingApprovalsCount: 0,
    });
    subscription.chat?.onEvent(1, {
      kind: "message_completed",
      turn_id: "quiet",
      text: "Internal check\n[[kingscode:quiet]]",
    });
    subscription.chat?.onEvent(2, {
      kind: "turn_completed",
      turn_id: "quiet",
      finished_at_ms: Date.parse(finishedAt),
    });
    expect(onReply).not.toHaveBeenCalled();
    subscription.chat?.onEvent(3, {
      kind: "message_completed",
      thread_id: "chat-1",
      turn_id: "turn-1",
      text: "chat reply",
    });
    expect(onReply).not.toHaveBeenCalled();
    subscription.chat?.onEvent(4, {
      kind: "turn_completed",
      thread_id: "chat-1",
      turn_id: "turn-1",
      finished_at_ms: Date.parse(finishedAt),
    });
    expect(onReply).toHaveBeenCalledExactlyOnceWith(bot.id, "chat reply");
    await screen.rerender(
      <Probe summaries={summaries(run("run-1", "done", "run summary"))} onReply={onReply} />,
    );
    expect(onReply).toHaveBeenCalledTimes(1);
  });
});
