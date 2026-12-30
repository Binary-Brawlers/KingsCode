import type { EnvironmentThreadState } from "@kingscode/client-runtime/state/threads";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadTranscript,
  ThreadId,
} from "@kingscode/contracts";
import { splitsSurrogatePair } from "@kingscode/shared/assistantCitations";
import { sentMessageFromToolItem } from "@kingscode/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { msg } from "gt-react";

import { m, type MessageResolver } from "./i18n/messages";

const MAX_FILENAME_LENGTH = 80;

export interface ExportedThread {
  readonly title: string;
  readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
}

/** Keeps letters of any script, and drops what a file name cannot hold on some systems. */
export function threadMarkdownFilename(title: string): string {
  const name = title.replace(/[^\p{L}\p{M}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
  const end = splitsSurrogatePair(name, MAX_FILENAME_LENGTH)
    ? MAX_FILENAME_LENGTH - 1
    : MAX_FILENAME_LENGTH;
  return `${name.slice(0, end) || "thread"}.md`;
}

/** What the thread says as Markdown: messages and plans, without the work between them. */
export function threadMarkdown(thread: ExportedThread, resolve: MessageResolver = m): string {
  const sections = thread.items.flatMap((row) => {
    const { item } = row;
    // A message still in the queue is not part of the conversation yet.
    if (
      item.type === "user_message" &&
      item.inputIntent === "queued_turn" &&
      item.status === "pending"
    ) {
      return [];
    }
    const section = (author: string, text: string, files: ReadonlyArray<string> = []) => {
      const body = [
        text.trim(),
        files.length > 0 ? resolve(msg("Attachments: {names}", { names: files.join(", ") })) : "",
      ].filter((part) => part.length > 0);
      if (body.length === 0) return [];
      const at = DateTime.formatIso(item.startedAt ?? item.updatedAt);
      const time = `${at.slice(0, 10)} ${at.slice(11, 16)} UTC`;
      return [`## ${author} (${time})\n\n${body.join("\n\n")}`];
    };
    switch (item.type) {
      case "user_message":
        return section(
          item.senderThreadId !== undefined || item.linkedSender !== undefined
            ? resolve(msg("Another thread"))
            : resolve(msg("You")),
          item.text,
          item.attachments.map((file) => file.name),
        );
      case "assistant_message":
        return section(
          resolve(msg("Agent")),
          item.text,
          item.attachments?.map((file) => file.name),
        );
      case "proposed_plan":
        return section(resolve(msg("Plan")), item.markdown);
      case "dynamic_tool":
        return section(resolve(msg("Agent")), sentMessageFromToolItem(item) ?? "");
      default:
        return [];
    }
  });
  return `${[`# ${thread.title}`, ...sections].join("\n\n")}\n`;
}

export type LoadedThread = OrchestrationV2ThreadTranscript & { readonly hasMoreHistory: boolean };
export type ThreadRead = LoadedThread | "unavailable" | null;

/**
 * The thread as its machine has it now, or null while that is still loading. A thread opens with
 * the copy saved on this device, which can miss newer turns, so only a synchronized one counts.
 */
export function threadRead(threadId: ThreadId, state: EnvironmentThreadState): ThreadRead {
  if (state.status === "deleted") return "unavailable";
  if (state.status !== "live") return Option.isNone(state.error) ? null : "unavailable";
  if (Option.isNone(state.data) || state.history.loading) return null;
  const thread = state.data.value;
  return {
    threadId,
    title: thread.thread.title,
    updatedAt: thread.updatedAt,
    items: thread.visibleTurnItems,
    hasMoreHistory: state.history.hasMoreHistory,
  };
}

/**
 * Pages back until the whole thread is loaded. A thread opens with only its recent turns, so
 * without this the file would silently miss its start. `readThread` resolves once no page is
 * loading, and rejects when the thread cannot be read. A read that is no longer active ends early.
 */
export async function loadWholeThread<Thread extends { readonly hasMoreHistory: boolean }>(input: {
  readonly readThread: () => Promise<Thread>;
  readonly isActive?: (() => boolean) | undefined;
  readonly loadEarlier: () => Promise<"loaded" | "noop" | "busy" | "error">;
}): Promise<Thread> {
  for (;;) {
    const thread = await input.readThread();
    if (!thread.hasMoreHistory || input.isActive?.() === false) return thread;
    const result = await input.loadEarlier();
    // "noop" with history left means nothing more can be read, which would cut the file short.
    if (result === "noop" && (await input.readThread()).hasMoreHistory) {
      throw new Error(resolveHistoryError());
    }
    if (result === "error") throw new Error(resolveHistoryError());
  }
}

function resolveHistoryError(): string {
  return m(msg("The earlier part of this thread could not be loaded."));
}
