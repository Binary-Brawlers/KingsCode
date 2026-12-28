import type { ScopedThreadRef } from "@kingscode/contracts";
import {
  resolveViewedImageAsset,
  type WorkGroupMediaItem,
} from "@kingscode/client-runtime/work-log/presentation";
import type { SentMediaReference } from "@kingscode/shared/toolOutput";

import { assetMediaActionsSource } from "./ChatMarkdownMedia";
import type { ExpandedImageItem } from "./ExpandedImagePreview";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

export interface ThreadMediaGalleryEntry {
  readonly key: string;
  readonly item: ExpandedImageItem;
}

export function sentMediaGalleryKey(rowId: string, attachmentId: string): string {
  return `sent:${rowId}:${attachmentId}`;
}

export function workGroupMediaGalleryItems(
  media: ReadonlyArray<WorkGroupMediaItem>,
  options: {
    readonly threadRef: ScopedThreadRef;
    readonly workspaceRoot: string | undefined;
    readonly fallbackName: string;
  },
): ThreadMediaGalleryEntry[] {
  const entries: ThreadMediaGalleryEntry[] = [];
  for (const mediaItem of media) {
    if (mediaItem.kind === "tool-output-image") {
      const name = mediaItem.name.trim() || options.fallbackName;
      const stepLabel = mediaItem.entryLabel.trim();
      entries.push({
        key: mediaItem.key,
        item: {
          src: null,
          name,
          mimeType: mediaItem.mimeType,
          ...(stepLabel && stepLabel !== name ? { stepLabel } : {}),
          actionsSource: assetMediaActionsSource({
            environmentId: options.threadRef.environmentId,
            resource: mediaItem.resource,
            kind: "image",
            name,
            src: null,
            workspaceRoot: options.workspaceRoot,
          }),
        },
      });
      continue;
    }
    if (mediaItem.pending) continue;
    const asset = resolveViewedImageAsset(mediaItem.path, {
      threadId: options.threadRef.threadId,
      workspaceRoot: options.workspaceRoot,
    });
    if (!asset) continue;
    const name = asset.alt.trim() || options.fallbackName;
    const stepLabel = mediaItem.entryLabel.trim();
    entries.push({
      key: mediaItem.key,
      item: {
        src: null,
        name,
        ...(stepLabel && stepLabel !== name ? { stepLabel } : {}),
        ...(asset.srcFragment ? { srcFragment: asset.srcFragment } : {}),
        actionsSource: assetMediaActionsSource({
          environmentId: options.threadRef.environmentId,
          resource: asset.resource,
          kind: "image",
          name,
          src: null,
          workspaceRoot: options.workspaceRoot,
        }),
      },
    });
  }
  return entries;
}

function sentMediaGalleryItems(
  rowId: string,
  media: ReadonlyArray<SentMediaReference>,
  options: {
    readonly threadRef: ScopedThreadRef;
    readonly workspaceRoot: string | undefined;
  },
): ThreadMediaGalleryEntry[] {
  return media.map((mediaItem) => {
    const resource = {
      _tag: "attachment" as const,
      attachmentId: mediaItem.attachmentId,
      fileName: mediaItem.name,
      mimeType: mediaItem.mimeType,
      disposition: "inline" as const,
    };
    return {
      key: sentMediaGalleryKey(rowId, mediaItem.attachmentId),
      item: {
        src: null,
        name: mediaItem.name,
        mimeType: mediaItem.mimeType,
        ...(mediaItem.kind === "video" ? { type: "video" as const, autoPlay: true } : {}),
        ...(mediaItem.caption ? { caption: mediaItem.caption } : {}),
        actionsSource: assetMediaActionsSource({
          environmentId: options.threadRef.environmentId,
          resource,
          kind: mediaItem.kind,
          name: mediaItem.name,
          src: null,
          workspaceRoot: options.workspaceRoot,
        }),
      },
    };
  });
}

/**
 * Collects all non-pending work visuals and `send_to_user` media across the thread in
 * chronological order. Skips `isExpandedToolGroup: true` rows so expanding a group never
 * duplicates images already owned by its header row.
 */
export function buildThreadMediaGallery(
  rows: ReadonlyArray<MessagesTimelineRow>,
  options: {
    readonly threadRef: ScopedThreadRef;
    readonly workspaceRoot: string | undefined;
    readonly fallbackName: string;
  },
): ThreadMediaGalleryEntry[] {
  const entries: ThreadMediaGalleryEntry[] = [];
  const seenKeys = new Set<string>();
  const pushAll = (items: ReadonlyArray<ThreadMediaGalleryEntry>) => {
    for (const entry of items) {
      if (seenKeys.has(entry.key)) continue;
      seenKeys.add(entry.key);
      entries.push(entry);
    }
  };
  for (const row of rows) {
    if (
      row.kind === "work-toggle" ||
      row.kind === "work-live" ||
      row.kind === "thinking" ||
      (row.kind === "work" && !row.isExpandedToolGroup)
    ) {
      if (row.media && row.media.length > 0) {
        pushAll(workGroupMediaGalleryItems(row.media, options));
      }
      continue;
    }
    if (row.kind === "sent-message" && row.media && row.media.length > 0) {
      pushAll(sentMediaGalleryItems(row.id, row.media, options));
    }
  }
  return entries;
}
