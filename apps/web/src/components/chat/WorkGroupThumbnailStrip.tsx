import type { AssetResource, EnvironmentId, ThreadId } from "@kingscode/contracts";
import {
  resolveViewedImageAsset,
  type WorkGroupMediaItem,
} from "@kingscode/client-runtime/work-log/presentation";
import { useGT } from "gt-react";
import { memo, type MouseEvent } from "react";

import { useAssetUrls } from "../../assets/assetUrls";

const MAX_VISIBLE_THUMBNAILS = 3;

interface ResolvedStripSlot {
  readonly item: WorkGroupMediaItem;
  readonly label: string;
  readonly pending: boolean;
  readonly resource: AssetResource | null;
  readonly srcFragment: string;
}

export const WorkGroupThumbnailStrip = memo(function WorkGroupThumbnailStrip({
  items,
  environmentId,
  threadId,
  workspaceRoot,
  onSelectItem,
}: {
  readonly items: ReadonlyArray<WorkGroupMediaItem>;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | undefined;
  readonly onSelectItem: (key: string) => void;
}) {
  const gt = useGT();
  const fallbackName = gt("image", { $context: "fallback name of an image without alt text" });
  const visible = items.slice(-MAX_VISIBLE_THUMBNAILS);
  const overflow = items.length - visible.length;

  const slots: ResolvedStripSlot[] = visible.map((item) => {
    if (item.kind === "tool-output-image") {
      return {
        item,
        label: item.name.trim() || fallbackName,
        pending: false,
        resource: item.resource,
        srcFragment: "",
      };
    }
    if (item.pending) {
      return {
        item,
        label: item.entryLabel || fallbackName,
        pending: true,
        resource: null,
        srcFragment: "",
      };
    }
    const asset = resolveViewedImageAsset(item.path, { threadId, workspaceRoot });
    return {
      item,
      label: asset?.alt.trim() || item.entryLabel || fallbackName,
      pending: false,
      resource: asset?.resource ?? null,
      srcFragment: asset?.srcFragment ?? "",
    };
  });

  const requestedResources: AssetResource[] = [];
  const resourceIndexBySlot: Array<number | null> = slots.map((slot) => {
    if (slot.pending || slot.resource === null) return null;
    const index = requestedResources.length;
    requestedResources.push(slot.resource);
    return index;
  });
  const urls = useAssetUrls(environmentId, requestedResources);

  const handleSelect = (event: MouseEvent<HTMLButtonElement>, key: string) => {
    event.preventDefault();
    event.stopPropagation();
    onSelectItem(key);
  };

  if (items.length === 0) return null;
  // Pending or unresolvable items are not in the gallery, so the button opens the first that is.
  const firstKey = (
    items.find(
      (item) =>
        item.kind === "tool-output-image" ||
        (!item.pending && resolveViewedImageAsset(item.path, { threadId, workspaceRoot }) !== null),
    ) ?? items[0]!
  ).key;

  return (
    <div
      className="flex shrink-0 items-center gap-1"
      data-work-group-thumbnails
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {overflow > 0 ? (
        <button
          type="button"
          className="cursor-pointer rounded px-1 text-xs font-medium tabular-nums text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={gt("Preview all {count} images", { count: items.length })}
          onClick={(event) => handleSelect(event, firstKey)}
        >
          +{overflow}
        </button>
      ) : null}
      {slots.map((slot, index) => {
        const resourceIndex = resourceIndexBySlot[index];
        const baseUrl =
          resourceIndex === null || resourceIndex === undefined ? null : urls[resourceIndex];
        const src = baseUrl ? baseUrl + slot.srcFragment : null;
        return (
          <button
            key={slot.item.key}
            type="button"
            disabled={slot.pending}
            className="relative h-5 w-6.5 shrink-0 cursor-zoom-in overflow-hidden rounded-[4px] border border-border/70 bg-muted/50 transition-transform hover:scale-105 hover:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:hover:scale-100"
            aria-label={
              slot.pending
                ? gt("Loading {name}", { name: slot.label })
                : gt("Preview {name}", { name: slot.label })
            }
            onClick={(event) => handleSelect(event, slot.item.key)}
          >
            {src ? (
              <img
                src={src}
                alt={slot.label}
                className="size-full object-cover"
                decoding="async"
                loading="lazy"
                draggable={false}
              />
            ) : (
              <span
                aria-hidden="true"
                className="block size-full animate-pulse bg-muted-foreground/20"
              />
            )}
          </button>
        );
      })}
    </div>
  );
});
