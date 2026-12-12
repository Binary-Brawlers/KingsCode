import { getCurrentWebview } from "@tauri-apps/api/webview";
import { isTauriRuntime } from "./bridge/tauriNative";
import { installTauriDesktopBridge } from "./bridge/installTauriDesktopBridge";
import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";

handleChunkLoadErrors();

// Install the Tauri bridge and daemon bootstrap before `main` initializes the connection runtime.
const companion = isTauriRuntime() && getCurrentWebview().label === "bot-companion";
export const boot = (
  companion
    ? import("./companionMain")
    : installTauriDesktopBridge().then(() => {
        const desktopDisplayName = window.desktopBridge?.getAppBranding?.()?.displayName;
        if (desktopDisplayName) {
          document.title = desktopDisplayName;
        }
        return import("./main");
      })
)
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!chunkLoadState.reloadScheduled) showBootError(error);
  });
