import {
  installTauriDesktopBridge,
  isBotCompanionWindow,
  isBotPetWindow,
} from "./bridge/installTauriDesktopBridge";
import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";

handleChunkLoadErrors();

// Install the Tauri bridge and daemon bootstrap before `main` initializes the connection runtime.
export const boot = (
  isBotCompanionWindow() || new URLSearchParams(window.location.search).get("knightWindow") === "1"
    ? import("./companionMain")
    : isBotPetWindow()
      ? import("./petMain")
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
