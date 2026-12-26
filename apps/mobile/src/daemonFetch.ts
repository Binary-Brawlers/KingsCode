// Expo's fetch does not go through the global one, so Connect endpoints need an explicit wrapper.
import { connectFetch } from "@kingscode/client/connect";
import { Base64 } from "effect/encoding";
import { fetch } from "expo/fetch";

/** Fetches from a machine over its saved route, including KingsCode Connect endpoints. */
export const daemonFetch = connectFetch(fetch as unknown as typeof globalThis.fetch);

/** Inlines an asset for native image and web views, which cannot resolve Connect endpoints. */
export async function readDaemonAssetDataUrl(url: string, signal: AbortSignal): Promise<string> {
  const response = await daemonFetch(url, { signal, redirect: "error", credentials: "omit" });
  if (!response.ok) throw new Error(`The machine returned HTTP ${response.status}.`);
  const type = (response.headers.get("content-type") ?? "application/octet-stream").replace(
    /\s/g,
    "",
  );
  return `data:${type};base64,${Base64.encode(new Uint8Array(await response.arrayBuffer()))}`;
}
