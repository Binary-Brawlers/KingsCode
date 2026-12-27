import { describe, expect, it } from "vite-plus/test";

import type { OrchestrationV2TurnItem } from "@kingscode/contracts";

import {
  type WorkLogPresentationEntry,
  workEntriesGroupMedia,
} from "./presentation.js";

describe("workEntriesGroupMedia", () => {
  const read = (
    id: string,
    path: string,
    toolLifecycleStatus: NonNullable<WorkLogPresentationEntry["toolLifecycleStatus"]>,
  ): WorkLogPresentationEntry => ({
    id,
    createdAt: "2026-01-01T00:00:00.000Z",
    label: "Read",
    tone: "tool",
    itemType: "dynamic_tool",
    viewedImagePath: path,
    toolLifecycleStatus,
  });

  it("unifies tool-output-image blobs and viewedImagePath reads without duplicates", () => {
    const baseItem = {
      threadId: "thread-1" as never,
      runId: null,
      nodeId: "node-1" as never,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed" as const,
      title: "Read /repo/a.png",
      startedAt: "2026-01-01T00:00:00.000Z" as never,
      completedAt: "2026-01-01T00:00:00.000Z" as never,
      updatedAt: "2026-01-01T00:00:00.000Z" as never,
      type: "dynamic_tool" as const,
      toolName: "Read",
      input: { file_path: "/repo/a.png" },
    } satisfies Partial<OrchestrationV2TurnItem>;
    const blobRead: WorkLogPresentationEntry = {
      id: "call-1",
      createdAt: "2026-01-01T00:00:00.000Z",
      label: "Read /repo/a.png",
      tone: "tool",
      itemType: "dynamic_tool",
      viewedImagePath: "/repo/a.png",
      toolLifecycleStatus: "completed",
      structuredPayload: {
        ...baseItem,
        id: "call-1" as never,
        viewedImagePath: "/repo/a.png",
        output: [{ type: "image", mimeType: "image/png", label: "a.png", sourcePath: "/repo/a.png" }],
      } as OrchestrationV2TurnItem,
    };
    const secondVersionBlob: WorkLogPresentationEntry = {
      ...blobRead,
      id: "call-2",
      structuredPayload: {
        ...baseItem,
        id: "call-2" as never,
        output: [{ type: "image", mimeType: "image/png", label: "a.png", sourcePath: "/repo/a.png" }],
      } as OrchestrationV2TurnItem,
    };
    const media = workEntriesGroupMedia([blobRead, secondVersionBlob]);
    expect(media).toHaveLength(2);
    expect(media[0]).toMatchObject({
      kind: "tool-output-image",
      key: "blob:call-1:0",
      name: "a.png",
      mimeType: "image/png",
      sourcePath: "/repo/a.png",
    });
    expect(media[1]).toMatchObject({
      kind: "tool-output-image",
      key: "blob:call-2:0",
      name: "a.png",
    });
  });

  it("marks in-progress reads pending, omits failed reads, and keeps completed reads ready", () => {
    expect(
      workEntriesGroupMedia([
        read("done", "/repo/a.png", "completed"),
        read("running", "/repo/b.png", "inProgress"),
        read("missing", "/repo/c.png", "failed"),
        read("again", "/repo/a.png", "inProgress"),
      ]),
    ).toEqual([
      {
        kind: "viewed-image",
        key: "path:/repo/a.png",
        entryId: "done",
        entryLabel: "Read",
        path: "/repo/a.png",
        pending: false,
      },
      {
        kind: "viewed-image",
        key: "path:/repo/b.png",
        entryId: "running",
        entryLabel: "Read",
        path: "/repo/b.png",
        pending: true,
      },
    ]);
    expect(
      workEntriesGroupMedia([
        read("running", "/repo/b.png", "inProgress"),
        read("done", "/repo/b.png", "completed"),
      ]),
    ).toEqual([
      {
        kind: "viewed-image",
        key: "path:/repo/b.png",
        entryId: "running",
        entryLabel: "Read",
        path: "/repo/b.png",
        pending: false,
      },
    ]);
  });
});
