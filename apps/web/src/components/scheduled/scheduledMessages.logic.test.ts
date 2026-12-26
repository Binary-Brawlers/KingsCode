import {
  ProjectId,
  ProviderInstanceId,
  ScheduledMessageClientRequestId,
  ScheduledMessageId,
  ScheduledMessageRpcError,
  ThreadId,
  TurnId,
  type ComposerContextId,
  type ScheduledMessageSubmission,
  type ScheduledMessageSummary,
  type ServerProviderUsageLimits,
} from "@kingscode/contracts";
import { formatComposerContextReference } from "@kingscode/shared/composerContextReferences";
import { mFallback } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import { editableScheduledText, editedScheduledSubmission } from "./scheduledMessageEdit.logic";
import {
  compareScheduledMessages,
  groupByDay,
  isUnconfirmedScheduleError,
  appendHistoryPage,
  mergeHistoryPage,
  scheduledDayLabel,
  scheduledMessagePreview,
  scheduledMessageProblem,
  unsentMessagesForThread,
  usageResetOptions,
} from "./scheduledMessages.logic";
import { scheduledSearchFromUrl } from "./scheduledSearch";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-03-10T12:00:00Z");
const THREAD = ThreadId.make("thread");

function message(
  id: string,
  patch: Partial<ScheduledMessageSummary> = {},
): ScheduledMessageSummary {
  return {
    id: ScheduledMessageId.make(id),
    clientRequestId: ScheduledMessageClientRequestId.make(id),
    projectId: ProjectId.make("project"),
    revision: 1,
    destination: {
      type: "thread",
      threadId: THREAD,
      runtimeMode: "full-access",
      interactionMode: "default",
    },
    trigger: { type: "at", sendAtMs: NOW + HOUR, timeZone: "UTC" },
    status: "pending",
    dueAtMs: NOW + HOUR,
    error: null,
    delivery: null,
    createdAtMs: NOW,
    updatedAtMs: NOW,
    preview: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    model: "gpt",
    attachmentCount: 0,
    ...patch,
  };
}

/** A context chip named "notes", as the composer writes it. */
const chip = (contextId: string) =>
  formatComposerContextReference({
    kind: "file",
    contextId: contextId as ComposerContextId,
    label: "notes",
  });

const ids = (messages: ReadonlyArray<{ readonly id: string }>) => messages.map(({ id }) => id);

describe("scheduled message lists", () => {
  it("shows a thread only its own messages that were not sent", () => {
    const elsewhere = message("elsewhere", {
      destination: {
        type: "thread",
        threadId: ThreadId.make("other"),
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    });
    expect(
      ids(
        unsentMessagesForThread(
          [
            message("waiting"),
            message("missed", { status: "missed" }),
            message("sent", { status: "running" }),
            elsewhere,
          ],
          THREAD,
        ),
      ),
    ).toEqual(["waiting", "missed"]);
  });

  it("puts messages with no time yet after the ones that have one", () => {
    const messages = [
      message("no-time", { dueAtMs: null }),
      message("late", { dueAtMs: NOW + 2 * HOUR }),
      message("soon"),
    ];
    expect(ids(messages.sort(compareScheduledMessages))).toEqual(["soon", "late", "no-time"]);
  });

  it("groups by the local day, not the UTC one", () => {
    const environmentId = "environment" as never;
    // 23:30 and 00:30 in New York, both on 11 March in UTC.
    const entries = [
      Date.parse("2026-03-11T03:30:00Z"),
      Date.parse("2026-03-11T04:30:00Z"),
      null,
    ].map((dueAtMs, index) => ({ environmentId, message: message(String(index), { dueAtMs }) }));
    const timeZone = "America/New_York";
    const groups = groupByDay(entries, (entry) => entry.dueAtMs, timeZone);
    expect(
      groups.map(({ atMs }) =>
        scheduledDayLabel(atMs, { nowMs: NOW, timeZone, locale: "en-US", resolve: mFallback }),
      ),
    ).toEqual(["Today", "Tomorrow", "When ready"]);
  });

  it("keeps older history pages when the newest one is fetched again", () => {
    const loaded = { messages: [message("b"), message("a")], nextCursor: "older" };
    const merged = mergeHistoryPage(loaded, {
      messages: [message("c"), message("b")],
      nextCursor: "after-b",
    });
    expect(ids(merged.messages)).toEqual(["c", "b", "a"]);
    expect(merged.nextCursor).toBe("older");

    // So many finished meanwhile that some are in neither: page through them again.
    const apart = { messages: [message("z"), message("y")], nextCursor: "after-y" };
    expect(mergeHistoryPage({ ...loaded, nextCursor: null }, apart)).toEqual(apart);
  });

  it("adds an older history page only behind the pages it was asked for", () => {
    const loaded = { messages: [message("b")], nextCursor: "after-b" };
    const older = { messages: [message("b"), message("a")], nextCursor: null };
    const joined = appendHistoryPage(loaded, "after-b", older);
    expect(ids(joined.messages)).toEqual(["b", "a"]);
    expect(joined.nextCursor).toBeNull();

    // The loaded pages were replaced while it was on its way.
    const replaced = { messages: [message("z")], nextCursor: "after-z" };
    expect(appendHistoryPage(replaced, "after-b", older)).toBe(replaced);
  });

  it("previews chips by name and an attachment-only message by its count", () => {
    expect(
      scheduledMessagePreview(
        { preview: `See ${chip("one")}now (${chip("two")})`, attachmentCount: 1 },
        mFallback,
      ),
    ).toBe("See notes now (notes)");
    expect(scheduledMessagePreview({ preview: "", attachmentCount: 2 }, mFallback)).toBe(
      "2 attachments",
    );
  });

  it("explains a missed message, and passes on a problem it has no words for", () => {
    expect(scheduledMessageProblem({ status: "missed", error: null }, mFallback)).toContain("late");
    expect(
      scheduledMessageProblem(
        { status: "needs_review", error: { code: "from_the_future", message: "Raw reason" } },
        mFallback,
      ),
    ).toBe("Raw reason");
  });

  it("only calls a save unconfirmed when the daemon never answered", () => {
    const error = (code: string) => new ScheduledMessageRpcError({ code, message: "" });
    expect(isUnconfirmedScheduleError(error("unavailable"))).toBe(true);
    expect(isUnconfirmedScheduleError(error("revision_conflict"))).toBe(false);
  });

  it("drops a project from the address when its environment is missing", () => {
    expect(scheduledSearchFromUrl({ view: "nonsense", project: "p" })).toEqual({});
    expect(scheduledSearchFromUrl({ view: "history", env: "e", project: "p" })).toEqual({
      view: "history",
      env: "e",
      project: "p",
    });
  });
});

describe("usageResetOptions", () => {
  const usageLimits = {
    windows: [
      {
        id: "weekly",
        label: "Weekly",
        usedPercent: 40,
        resetsAt: new Date(NOW + HOUR).toISOString(),
      },
      {
        id: "session",
        label: "Session",
        usedPercent: 100,
        resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
      },
      { id: "old", label: "Old", usedPercent: 100, resetsAt: new Date(NOW - HOUR).toISOString() },
      {
        id: "other",
        label: "Other",
        usedPercent: 100,
        resetsAt: new Date(NOW + HOUR).toISOString(),
        modelIds: ["else"],
      },
    ],
  } as unknown as ServerProviderUsageLimits;
  const input = {
    nowMs: NOW,
    providerInstanceId: ProviderInstanceId.make("codex"),
    model: "gpt",
    usageLimits,
  };

  it("offers used-up windows first and skips past ones and other models'", () => {
    expect(usageResetOptions({ ...input, stopped: null }).map(({ key }) => key)).toEqual([
      "session",
      "weekly",
    ]);
  });

  it("leads with the limit that stopped the thread, tied to that turn", () => {
    const [first] = usageResetOptions({
      ...input,
      stopped: { threadId: THREAD, turnId: TurnId.make("turn"), resetsAtMs: NOW + 3 * HOUR },
    });
    expect(first?.trigger).toMatchObject({ limitId: null, sourceTurnId: "turn" });
  });
});

describe("editing a scheduled message", () => {
  const one = chip("one");
  const two = chip("two");
  const submission = {
    version: 2,
    text: `Read ${one} then ${two}`,
    context: {
      version: 1,
      records: [
        { kind: "file", contextId: "one", attachmentId: "file-one" },
        { kind: "terminal", contextId: "two" },
      ],
    },
    attachments: [{ type: "file", id: "file-one", name: "notes" }],
    modelSelection: { instanceId: "codex", model: "gpt" },
  } as unknown as ScheduledMessageSubmission;

  it("tells apart chips with the same name and puts them back untouched", () => {
    const { text, placeholders } = editableScheduledText(submission.text);
    expect(text).toBe("Read [notes] then [notes 2]");
    expect(
      editedScheduledSubmission(submission, {
        text,
        placeholders,
        attachments: submission.attachments,
      }),
    ).toEqual(submission);
  });

  it("drops the context of a deleted chip and of a removed attachment", () => {
    const { placeholders } = editableScheduledText(submission.text);
    const withoutChip = editedScheduledSubmission(submission, {
      text: "Read [notes]",
      placeholders,
      attachments: submission.attachments,
    });
    expect(withoutChip.context?.records.map((record) => record.contextId)).toEqual(["one"]);
    const withoutFile = editedScheduledSubmission(submission, {
      text: "Read [notes] then [notes 2]",
      placeholders,
      attachments: [],
    });
    expect(withoutFile.text).not.toContain(one);
    expect(withoutFile.context?.records.map((record) => record.contextId)).toEqual(["two"]);
  });
});
