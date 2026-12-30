import { memo, useEffect, useRef, useState, type ReactNode, type KeyboardEvent } from "react";
import { flushSync } from "react-dom";
import { useGT } from "gt-react";
import {
  CaretLeftIcon,
  CaretRightIcon,
  ImageIcon,
  PlayIcon,
  TextAlignLeftIcon,
  XIcon,
} from "@phosphor-icons/react";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { observeIntersection } from "~/lib/observeIntersection";
import { cn } from "~/lib/utils";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import type { ExpandedImageItem, ExpandedImagePreview } from "./ExpandedImagePreview";
import { resolveExternalWebLinkHost } from "./externalLinkContextMenu";
import { useAssetUrlRefresh, useAssetUrlState } from "../../assets/assetUrls";
import { AttachmentImage } from "../media/AttachmentImage";
import { OpenMediaLink } from "../media/OpenMediaLink";
import { MediaActions, type MediaActionSource } from "../media/MediaActions";
import { MediaVideoPlayer } from "../media/MediaVideoPlayer";
import { isContextMenuOpen } from "../../contextMenuFallback";
import {
  SnapShotAccessibilityData,
  SnapShotCopyButton,
  SnapShotContentsButton,
  snapShotAccessibilityDetails,
} from "./SnapShotAttachmentDetails";
import { ZoomableImage, type ZoomableImageHandle } from "./ZoomableImage";
import { composerFloatingLayerProps } from "./composerEventScope";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { expandedImageKey } from "./ExpandedImagePreview";
import { registerThreadOverlay } from "./threadOverlayRetention";
import { mediaReferenceFileName } from "@kingscode/client-runtime/media-reference";
import { mediaMimeType, mediaMimeTypeFromExtension } from "@kingscode/shared/mediaPreview";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface ExpandedImageDialogProps {
  preview: ExpandedImagePreview;
  onClose: () => void;
}

const EXPANDED_MEDIA_STATE_CLASS_NAME =
  "flex aspect-auto h-48 min-h-0 w-[min(var(--media-width),32rem)] flex-col items-center justify-center gap-3 rounded-lg border border-border/70 bg-black p-6 text-center text-sm text-white shadow-2xl";

function ExpandedMediaFailure({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className={EXPANDED_MEDIA_STATE_CLASS_NAME}>
      {children}
    </div>
  );
}

function itemMimeType(item: ExpandedImageItem): string | undefined {
  if (item.mimeType) return item.mimeType;
  const reference = item.actionsSource?.reference;
  const fileName = reference && mediaReferenceFileName(reference);
  if (fileName) {
    return mediaMimeTypeFromExtension(fileName.slice(fileName.lastIndexOf("."))) ?? undefined;
  }
  return mediaMimeType(item.src ?? "") ?? undefined;
}

function ExpandedVideo({ item }: { readonly item: ExpandedImageItem }) {
  const asset = item.actionsSource?.asset;
  const assetUrl = useAssetUrlState(asset?.environmentId ?? null, asset?.resource ?? null);
  const refreshAssetUrl = useAssetUrlRefresh(asset?.environmentId ?? null, asset?.resource ?? null);
  const src = asset
    ? assetUrl._tag === "Success"
      ? assetUrl.url + (item.srcFragment ?? "")
      : null
    : item.src;
  return (
    <MediaVideoPlayer
      src={src}
      label={item.name}
      sourceFailed={assetUrl._tag === "Failure"}
      originalUrl={item.originalUrl}
      preload="metadata"
      autoPlay={item.autoPlay ?? true}
      className="block max-h-[var(--media-height)] max-w-[var(--media-width)] text-center"
      videoClassName="aspect-auto max-h-[var(--media-height)] w-auto max-w-[var(--media-width)] rounded-lg border border-border/70 shadow-2xl"
      stateClassName={EXPANDED_MEDIA_STATE_CLASS_NAME}
      onRetry={asset ? refreshAssetUrl : undefined}
    />
  );
}

function ExpandedAssetImage({
  item,
  index,
  failedImageSrc,
  onError,
  zoomableImageRef,
  openOriginalLink,
}: {
  readonly item: ExpandedImageItem;
  readonly index: number;
  readonly failedImageSrc: string | null;
  readonly onError: (src: string) => void;
  readonly zoomableImageRef: React.RefObject<ZoomableImageHandle | null>;
  readonly openOriginalLink: ReactNode;
}) {
  const gt = useGT();
  const asset = item.actionsSource?.asset;
  const assetUrl = useAssetUrlState(
    item.src === null ? (asset?.environmentId ?? null) : null,
    item.src === null ? (asset?.resource ?? null) : null,
  );
  const src =
    item.src !== null
      ? item.src
      : assetUrl._tag === "Success"
        ? assetUrl.url + (item.srcFragment ?? "")
        : null;
  const loading = item.src === null && asset !== undefined && assetUrl._tag === "Loading";
  if (loading) {
    return (
      <div
        role="status"
        aria-label={gt("Loading image")}
        className={EXPANDED_MEDIA_STATE_CLASS_NAME}
      >
        <Spinner className="size-5 text-white/80" />
      </div>
    );
  }
  if (src === null || failedImageSrc === src) {
    return (
      <ExpandedMediaFailure>
        <p>
          {openOriginalLink
            ? gt("This image could not be loaded.")
            : gt("Image unavailable. The file may have been moved or deleted.")}
        </p>
        {openOriginalLink}
      </ExpandedMediaFailure>
    );
  }
  return (
    <ZoomableImage
      ref={zoomableImageRef}
      key={`${index}:${src}`}
      src={src}
      name={item.name}
      mimeType={itemMimeType(item)}
      onError={() => onError(src)}
    />
  );
}

const ExpandedFilmstripTile = memo(function ExpandedFilmstripTile({
  item,
  position,
  total,
  active,
  onSelect,
}: {
  readonly item: ExpandedImageItem;
  readonly position: number;
  readonly total: number;
  readonly active: boolean;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [seen, setSeen] = useState(typeof IntersectionObserver === "undefined");
  const asset = item.actionsSource?.asset;
  // Each URL is a request, so a long gallery only asks for tiles that were scrolled to.
  const needsAssetUrl = seen && item.src === null && item.type !== "video";
  const assetUrl = useAssetUrlState(
    needsAssetUrl ? (asset?.environmentId ?? null) : null,
    needsAssetUrl ? (asset?.resource ?? null) : null,
  );
  const src =
    item.src !== null
      ? item.src
      : item.type !== "video" && assetUrl._tag === "Success"
        ? assetUrl.url + (item.srcFragment ?? "")
        : null;

  useEffect(() => {
    if (active) {
      buttonRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [active]);

  const attachButton = (button: HTMLButtonElement | null) => {
    buttonRef.current = button;
    if (button === null || seen) return undefined;
    return observeIntersection(button, (entry) => {
      if (entry.isIntersecting) setSeen(true);
    });
  };

  return (
    <button
      ref={attachButton}
      type="button"
      aria-label={gt("{name} ({index} of {total})", {
        name: item.name,
        index: position + 1,
        total,
      })}
      aria-current={active ? "true" : undefined}
      onClick={onSelect}
      className={cn(
        "relative h-10 w-12 shrink-0 cursor-pointer overflow-hidden rounded border bg-white/10 transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white",
        active
          ? "opacity-100 ring-2 ring-white border-white/80"
          : "border-white/20 opacity-60 hover:opacity-90",
      )}
    >
      {item.type === "video" ? (
        <span className="flex size-full items-center justify-center text-white/80">
          <PlayIcon weight="fill" className="size-4" aria-hidden="true" />
        </span>
      ) : src ? (
        <AttachmentImage
          name={item.name}
          mimeType={itemMimeType(item)}
          src={src}
          alt=""
          className="size-full object-cover"
          decoding="async"
          loading="lazy"
          draggable={false}
        />
      ) : (
        <span aria-hidden="true" className="block size-full animate-pulse bg-white/10" />
      )}
    </button>
  );
});

export const ExpandedImageDialog = memo(function ExpandedImageDialog({
  preview,
  onClose,
}: ExpandedImageDialogProps) {
  const gt = useGT();
  const [imageOffset, setImageOffset] = useState(0);
  const [failedImageSrc, setFailedImageSrc] = useState<string | null>(null);
  const [accessibilityDetailsSrc, setAccessibilityDetailsSrc] = useState<string | null>(null);
  const zoomableImageRef = useRef<ZoomableImageHandle>(null);
  const [returnFocus] = useState(() => {
    const target = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return { target, focusVisible: target?.matches(":focus-visible") ?? false };
  });
  // The host unmounts the dialog outright, so Base UI never runs finalFocus. Without
  // this, focus stays on the removed dialog, and the composer that owned the opener
  // reads that as a blur and rests. Preserve mouse focus when Escape closes it.
  const close = () => {
    flushSync(onClose);
    const { target, focusVisible } = returnFocus;
    if (target?.isConnected) target.focus({ preventScroll: true, focusVisible });
  };
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const imageCount = preview.images.length;
  const index =
    imageCount > 0 ? (((preview.index + imageOffset) % imageCount) + imageCount) % imageCount : 0;
  const item = preview.images[index];
  const source: MediaActionSource = item?.actionsSource ?? {
    kind: item?.type === "video" ? "video" : "image",
    name: item?.name ?? gt("Media"),
    src: item?.src ?? null,
  };
  const openFile = source.onOpenFile;
  const actionsSource: MediaActionSource = openFile
    ? {
        ...source,
        onOpenFile: () => {
          openFile();
          close();
        },
      }
    : source;

  const navigateImage = (direction: -1 | 1) => {
    setImageOffset((current) => current + direction);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || isContextMenuOpen() || event.target instanceof HTMLVideoElement)
      return;
    if (zoomableImageRef.current?.pan(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (preview.images.length <= 1) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      navigateImage(-1);
      return;
    }
    if (event.key !== "ArrowRight") return;
    event.preventDefault();
    event.stopPropagation();
    navigateImage(1);
  };

  if (!item) return null;
  const isVideo = item.type === "video";
  const openOriginalLink =
    item.originalUrl && resolveExternalWebLinkHost(item.originalUrl) !== null ? (
      <OpenMediaLink originalUrl={item.originalUrl} />
    ) : null;
  const accessibilityDetails = item.source ? snapShotAccessibilityDetails(item.source) : undefined;
  const showingAccessibilityDetails =
    Boolean(accessibilityDetails) && accessibilityDetailsSrc === item.src;
  const contentsLabel = showingAccessibilityDetails
    ? gt("Show screenshot")
    : accessibilityDetails?.format === "json"
      ? gt("Show accessibility JSON")
      : gt("Show extracted text");

  return (
    <Dialog
      open
      onOpenChange={(open, eventDetails) => {
        if (open) return;
        // Escape belongs to an open context menu first.
        if (eventDetails.reason === "escape-key" && isContextMenuOpen()) {
          eventDetails.cancel();
          return;
        }
        close();
      }}
    >
      <DialogPopup
        {...composerFloatingLayerProps}
        variant="media"
        mediaControlsPlacement="inside"
        showCloseButton={false}
        bottomStickOnMobile={false}
        className="row-start-1 h-full max-h-[92vh] w-[92vw] max-w-[92vw] items-center justify-center overflow-visible [--media-width:92vw] [--media-height:min(calc((100vh-var(--native-titlebar-height,0px))*0.86),calc(100vh-var(--native-titlebar-height,0px)-160px))] sm:[--media-width:calc(92vw-96px)]"
        onKeyDown={onKeyDown}
        initialFocus={closeButtonRef}
        finalFocus={() => returnFocus.target}
        onClick={(event) => {
          if (event.target === event.currentTarget) close();
        }}
      >
        <DialogTitle className="sr-only">
          {isVideo ? gt("Expanded video preview") : gt("Expanded image preview")}
        </DialogTitle>
        <Button
          type="button"
          ref={closeButtonRef}
          size="icon"
          variant="media-close"
          className="absolute end-0 top-0 z-20 max-[8rem]:end-auto max-[8rem]:left-1/2 max-[8rem]:-translate-x-1/2"
          onClick={close}
          aria-label={isVideo ? gt("Close video preview") : gt("Close image preview")}
        >
          <XIcon aria-hidden="true" />
        </Button>
        {preview.images.length > 1 && (
          <Button
            type="button"
            size="icon"
            variant="media-navigation"
            className="left-0 top-auto bottom-0 translate-y-0 sm:top-1/2 sm:bottom-auto sm:-translate-y-1/2"
            aria-label={gt("Previous media")}
            onClick={() => navigateImage(-1)}
          >
            <CaretLeftIcon className="size-5" />
          </Button>
        )}
        <MediaActions source={{ ...actionsSource, onAnnotate: close }} showTooltip={false}>
          <div className="relative isolate z-10 flex max-h-full max-w-[var(--media-width)] flex-col items-center">
            {item.type === "video" ? (
              <ExpandedVideo key={index} item={item} />
            ) : showingAccessibilityDetails ? (
              accessibilityDetails ? (
                <SnapShotAccessibilityData
                  details={accessibilityDetails}
                  className="h-[min(var(--media-height),40rem)] w-[min(var(--media-width),42rem)] transition-opacity duration-140 ease-out starting:opacity-0 rounded-lg border border-border/70 bg-background p-4 text-xs leading-5 shadow-2xl motion-reduce:transition-none"
                />
              ) : null
            ) : (
              <ExpandedAssetImage
                item={item}
                index={index}
                failedImageSrc={failedImageSrc}
                onError={setFailedImageSrc}
                zoomableImageRef={zoomableImageRef}
                openOriginalLink={openOriginalLink}
              />
            )}
            <div className="mt-2 flex max-w-[var(--media-width)] flex-wrap items-center justify-center gap-1.5 text-xs text-white/80 max-sm:px-10">
              <span
                className="truncate font-medium text-white/95"
                aria-live="polite"
                aria-atomic="true"
              >
                {item.name}
              </span>
              {item.caption ? (
                <span className="truncate text-white/70">· {item.caption}</span>
              ) : item.stepLabel ? (
                <span className="truncate text-white/60">· {item.stepLabel}</span>
              ) : null}
              {preview.images.length > 1 ? (
                <span className="shrink-0 tabular-nums text-white/70">
                  {gt("{index} of {total}", { index: index + 1, total: preview.images.length })}
                </span>
              ) : null}
              {accessibilityDetails && item.source ? (
                <SharedTooltipTrigger
                  render={
                    <Button
                      aria-label={contentsLabel}
                      aria-pressed={showingAccessibilityDetails}
                      onClick={() =>
                        setAccessibilityDetailsSrc(showingAccessibilityDetails ? null : item.src)
                      }
                      size="icon-micro"
                      variant="overlay"
                    />
                  }
                  label={contentsLabel}
                >
                  {showingAccessibilityDetails ? (
                    <ImageIcon className="size-3" aria-hidden="true" />
                  ) : (
                    <TextAlignLeftIcon className="size-3" aria-hidden="true" />
                  )}
                </SharedTooltipTrigger>
              ) : item.source ? (
                <SnapShotContentsButton source={item.source} side="top" />
              ) : null}
              {item.onCopySnapshot && (
                <div className="-my-1.5">
                  <SnapShotCopyButton onCopy={item.onCopySnapshot} />
                </div>
              )}
            </div>
            {preview.images.length > 1 ? (
              <div
                className="mt-1.5 flex max-w-[var(--media-width)] items-center gap-1.5 overflow-x-auto px-1 py-1"
                role="navigation"
                aria-label={gt("Media thumbnails")}
                data-expanded-image-filmstrip
              >
                {preview.images.map((entry, position) => (
                  <ExpandedFilmstripTile
                    key={`${position}:${entry.name}:${entry.src ?? JSON.stringify(entry.actionsSource?.asset?.resource ?? "")}`}
                    item={entry}
                    position={position}
                    total={preview.images.length}
                    active={position === index}
                    onSelect={() => setImageOffset(position - preview.index)}
                  />
                ))}
              </div>
            ) : null}
          </div>
        </MediaActions>
        {preview.images.length > 1 && (
          <Button
            type="button"
            size="icon"
            variant="media-navigation"
            className="right-0 top-auto bottom-0 translate-y-0 sm:top-1/2 sm:bottom-auto sm:-translate-y-1/2"
            aria-label={gt("Next media")}
            onClick={() => navigateImage(1)}
          >
            <CaretRightIcon className="size-5" />
          </Button>
        )}
      </DialogPopup>
    </Dialog>
  );
});

// Keep preview state outside ChatView to isolate dialog renders.
type ExpandedImagePreviewState = {
  readonly threadKey: string;
  readonly preview: ExpandedImagePreview;
} | null;

const expandedImagePreviewAtom = Atom.make<ExpandedImagePreviewState>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("chat:expanded-image-preview"),
);

function ownedSrc(state: ExpandedImagePreviewState): string | null {
  const item = state?.preview.images[state.preview.index];
  return item?.ownsSrc === true ? item.src : null;
}

// The preview owns a blob URL made for it, so whatever replaces it releases that URL.
function setExpandedImagePreview(next: ExpandedImagePreviewState): void {
  const previous = ownedSrc(appAtomRegistry.get(expandedImagePreviewAtom));
  appAtomRegistry.set(expandedImagePreviewAtom, next);
  if (previous !== null && previous !== ownedSrc(next)) URL.revokeObjectURL(previous);
}

export function openExpandedImagePreview(threadKey: string, preview: ExpandedImagePreview): void {
  setExpandedImagePreview({ threadKey, preview });
}

function closeExpandedImagePreview(): void {
  setExpandedImagePreview(null);
}

// Leaving the thread's route (or the chat view) drops its preview.
registerThreadOverlay((threadKey) => {
  const current = appAtomRegistry.get(expandedImagePreviewAtom);
  if (current !== null && current.threadKey !== threadKey) closeExpandedImagePreview();
});

export function ExpandedImageDialogHost({ threadKey }: { readonly threadKey: string }) {
  const state = useAtomValue(expandedImagePreviewAtom);
  const preview = state?.threadKey === threadKey ? state.preview : null;
  if (preview === null) return null;
  return (
    <ExpandedImageDialog
      key={expandedImageKey(preview)}
      preview={preview}
      onClose={closeExpandedImagePreview}
    />
  );
}
