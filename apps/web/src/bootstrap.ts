import {
  installTauriDesktopBridge,
  isBotCompanionWindow,
  isBotPetWindow,
} from "./bridge/installTauriDesktopBridge";
import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";

handleChunkLoadErrors();

async function loadWorkspace() {
  // Fetch and parse the modules while discovering the daemon. Evaluating
  // them early would let the connection runtime read an incomplete bridge.
  // Only production builds publish the list.
  const modules = import.meta.env.PROD
    ? document.querySelector<HTMLMetaElement>('meta[name="kingscode-workspace-modules"]')
    : null;
  for (const file of modules?.content.split(" ") ?? []) {
    const link = document.createElement("link");
    link.rel = "modulepreload";
    link.crossOrigin = "";
    link.href = import.meta.env.BASE_URL + file;
    document.head.append(link);
  }
  await installTauriDesktopBridge();
  const desktopDisplayName = window.desktopBridge?.getAppBranding?.()?.displayName;
  if (desktopDisplayName) document.title = desktopDisplayName;
  return import("./main");
}

export const boot = (
  isBotCompanionWindow()
    ? import("./companionMain")
    : isBotPetWindow()
      ? import("./petMain")
      : loadWorkspace()
)
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!chunkLoadState.reloadScheduled) showBootError(error);
  });
