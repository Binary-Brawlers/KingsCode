// Supplies the preview bridge with the native listener and the Connect transport.
import { requireOptionalNativeModule } from "expo";
import { CryptoDigestAlgorithm, CryptoEncoding, digestStringAsync, randomUUID } from "expo-crypto";

import { daemonFetch } from "./daemonFetch.ts";
import type { PreviewProxy, PreviewTunnel } from "./devServerPreview.ts";
import { openPreviewBridge, type PreviewServer } from "./previewBridge.ts";

/** Makes a relayed preview reachable to the native web view, which cannot use Connect itself. */
export async function openConnectPreview(target: PreviewProxy): Promise<PreviewTunnel> {
  const server = requireOptionalNativeModule<PreviewServer>("PreviewServer");
  if (!server)
    throw new Error("This build of the app cannot open previews over KingsCode Connect.");
  return openPreviewBridge({
    server,
    target,
    fetch: daemonFetch,
    openSocket: (url, protocols) => new WebSocket(url, protocols),
    sha1Base64: (text) =>
      digestStringAsync(CryptoDigestAlgorithm.SHA1, text, { encoding: CryptoEncoding.BASE64 }),
    secret: randomUUID(),
  });
}
