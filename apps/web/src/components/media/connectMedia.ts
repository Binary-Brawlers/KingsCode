/**
 * Media from KingsCode Connect machines. Their `https://<hash>.kc.invalid` origins exist only in
 * this window's intercepted `fetch`, so an element, frame or worker cannot load them by URL.
 */
import { useSyncExternalStore } from "react";

import { PreviewError } from "../files/previewFailure";

/** The whole file is held as a Blob, since a synthetic origin cannot stream into an element. */
const CONNECT_MEDIA_MAX_BYTES = 256 * 1024 * 1024;
/** Lets a remounted or swapped element reuse the bytes it just showed. */
const READY_IDLE_MS = 30_000;
const LOADING_IDLE_MS = 1_000;
/** Makes an element report its own `error` event, so callers keep their normal failure handling. */
const FAILED_SRC = "data:,";

export function isConnectUrl(
  src: string | null | undefined,
): src is string & { readonly __connectUrl: unique symbol } {
  if (!src || !/^https:/i.test(src)) return false;
  try {
    return new URL(src).hostname.endsWith(".kc.invalid");
  } catch {
    return false;
  }
}

/** Connect's own addresses mean nothing to people, so they show as the service's name. */
export function connectAddressLabel(url: string): string {
  return isConnectUrl(url) ? "KingsCode Connect" : url;
}

/** Only media types survive: a Blob URL has the app's origin, so it must never name a web page. */
export function connectMediaType(contentType: string | null): string {
  const type = (contentType ?? "").split(";", 1)[0]!.trim().toLowerCase();
  return /^(?:image|audio|video)\/[\w.+-]+$/.test(type) ? type : "application/octet-stream";
}

export async function readConnectBlob(
  src: string,
  signal: AbortSignal,
  maxBytes = CONNECT_MEDIA_MAX_BYTES,
): Promise<Blob> {
  const response = await fetch(src.split("#", 1)[0]!, {
    signal,
    credentials: "omit",
    redirect: "error",
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new PreviewError({ code: "file-load-failed" });
  }
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body.cancel();
    throw new PreviewError({ code: "document-too-large" });
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) throw new PreviewError({ code: "document-too-large" });
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return new Blob(chunks, { type: connectMediaType(response.headers.get("content-type")) });
}

interface ConnectMediaEntry {
  readonly controller: AbortController;
  readonly listeners: Set<() => void>;
  /** Null while the bytes load. */
  src: string | null;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

const entries = new Map<string, ConnectMediaEntry>();

function dropEntry(url: string, entry: ConnectMediaEntry): void {
  clearTimeout(entry.idleTimer);
  if (entries.get(url) === entry) entries.delete(url);
  entry.controller.abort();
  if (entry.src?.startsWith("blob:")) URL.revokeObjectURL(entry.src);
}

function startEntry(url: string): ConnectMediaEntry {
  const entry: ConnectMediaEntry = {
    controller: new AbortController(),
    listeners: new Set(),
    src: null,
    idleTimer: undefined,
  };
  entries.set(url, entry);
  const settle = (src: string) => {
    entry.src = src;
    for (const listener of entry.listeners) listener();
  };
  void readConnectBlob(url, entry.controller.signal).then(
    (blob) => {
      if (!entry.controller.signal.aborted) settle(URL.createObjectURL(blob));
    },
    () => {
      if (entry.controller.signal.aborted) return;
      // A failure lasts only while an element shows it, so a retry fetches again.
      settle(FAILED_SRC);
      if (entry.listeners.size === 0) dropEntry(url, entry);
    },
  );
  return entry;
}

/** Loads a Connect URL once for everything showing it. The Blob URL is revoked soon after release. */
export function retainConnectMedia(src: string, onChange: () => void): () => void {
  const url = src.split("#", 1)[0]!;
  const entry = entries.get(url) ?? startEntry(url);
  // Each retain gets its own listener, so a caller that passes the same function twice is counted twice.
  const listener = () => onChange();
  clearTimeout(entry.idleTimer);
  entry.listeners.add(listener);
  return () => {
    if (!entry.listeners.delete(listener) || entry.listeners.size > 0) return;
    // A failure is dropped a tick later: a component that resubscribes in the same commit must
    // still find it, or every render would fetch again.
    const idleMs =
      entry.src === null ? LOADING_IDLE_MS : entry.src === FAILED_SRC ? 0 : READY_IDLE_MS;
    entry.idleTimer = setTimeout(() => dropEntry(url, entry), idleMs);
  };
}

/** The `src` an element can load for a retained Connect URL, or null while its bytes load. */
export function readConnectMediaSrc(src: string): string | null {
  const [url, fragment] = src.split("#", 2) as [string, string | undefined];
  const loaded = entries.get(url)?.src ?? null;
  // Media fragments such as `#t=10` work on Blob URLs too.
  return loaded?.startsWith("blob:") && fragment ? `${loaded}#${fragment}` : loaded;
}

const noSubscription = () => () => undefined;

/**
 * The `src` to give a native media element. Ordinary URLs pass through; a Connect URL is undefined
 * until its bytes arrive. Pass null to hold off loading.
 */
export function useMediaElementSrc(src: string | null | undefined): string | undefined {
  const connectUrl = isConnectUrl(src) ? src : null;
  const loaded = useSyncExternalStore(
    connectUrl === null
      ? noSubscription
      : (onChange: () => void) => retainConnectMedia(connectUrl, onChange),
    () => (connectUrl === null ? null : readConnectMediaSrc(connectUrl)),
  );
  return connectUrl === null ? (src ?? undefined) : (loaded ?? undefined);
}
