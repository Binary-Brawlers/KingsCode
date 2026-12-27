import { EnvironmentId, ThreadId, TurnItemId } from "@kingscode/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import { buildThreadMediaGallery, sentMediaGalleryKey } from "./threadMediaGallery";

const ENV_ID = EnvironmentId.make("env-1");
const THREAD_ID = ThreadId.make("thread-1");

describe("buildThreadMediaGallery", () => {
  it("collects work visuals and sent_to_user media in order without double-counting expanded groups", () => {
    const blobMedia = [
      {
        kind: "tool-output-image" as const,
        key: "blob:item-1:0",
        resource: {
          _tag: "tool-output-image" as const,
          threadId: THREAD_ID,
          itemId: TurnItemId.make("item-1"),
          index: 0,
        },
        name: "muse_01.jpg",
        mimeType: "image/jpeg",
        entryId: "item-1",
        entryLabel: "Read muse_01.jpg",
      },
    ];
    const pendingRead = {
      kind: "viewed-image" as const,
      key: "path:/repo/pending.png",
      path: "/repo/pending.png",
      pending: true,
      entryId: "item-2",
      entryLabel: "Read pending.png",
    };
    const finishedRead = {
      kind: "viewed-image" as const,
      key: "path:/repo/final.png",
      path: "/repo/final.png",
      pending: false,
      entryId: "item-3",
      entryLabel: "Read final.png",
    };
    const rows = [
      {
        kind: "work-toggle",
        id: "work-toggle:1",
        createdAt: "2026-01-01T00:00:00Z",
        groupId: "g1",
        hiddenCount: 2,
        expanded: true,
        summary: "Read 2 files",
        summaryKind: "read",
        hasFailure: false,
        media: [...blobMedia, pendingRead],
      },
      {
        // Expanded details row must be skipped so its group's images are never duplicated.
        kind: "work",
        id: "g1:details",
        createdAt: "2026-01-01T00:00:00Z",
        groupedEntries: [],
        isExpandedToolGroup: true,
        media: blobMedia,
      },
      {
        kind: "sent-message",
        id: "sent-1",
        createdAt: "2026-01-01T00:00:05Z",
        text: "Progress clip",
        media: [
          {
            attachmentId: "blob-vid",
            kind: "video",
            mimeType: "video/mp4",
            name: "promo.mp4",
            caption: "Draft 1",
          },
        ],
      },
      {
        kind: "work",
        id: "single-1",
        createdAt: "2026-01-01T00:00:10Z",
        groupedEntries: [],
        isExpandedToolGroup: false,
        media: [finishedRead],
      },
    ] satisfies MessagesTimelineRow[];

    const gallery = buildThreadMediaGallery(rows, {
      threadRef: { environmentId: ENV_ID, threadId: THREAD_ID },
      workspaceRoot: "/repo",
      fallbackName: "image",
    });

    expect(gallery.map((entry) => entry.key)).toEqual([
      "blob:item-1:0",
      sentMediaGalleryKey("sent-1", "blob-vid"),
      "path:/repo/final.png",
    ]);
    expect(gallery[0]?.item).toMatchObject({
      src: null,
      name: "muse_01.jpg",
      stepLabel: "Read muse_01.jpg",
      mimeType: "image/jpeg",
    });
    expect(gallery[1]?.item).toMatchObject({
      src: null,
      name: "promo.mp4",
      caption: "Draft 1",
      type: "video",
    });
    expect(gallery[2]?.item).toMatchObject({
      src: null,
      name: "final.png",
    });
  });
});
