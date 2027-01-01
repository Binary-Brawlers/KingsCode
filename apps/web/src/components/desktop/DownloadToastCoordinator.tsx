import { listen } from "@tauri-apps/api/event";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent } from "react";

import { isTauriRuntime } from "../../bridge/tauriNative";
import { toastManager } from "../ui/toast";

interface FinishedDownload {
  readonly fileName: string;
  readonly saved: boolean;
}

/** Says where a file went on Linux, whose webview shows nothing. Sent by `downloads.rs`. */
export function DownloadToastCoordinator() {
  const gt = useGT();
  const show = useEffectEvent(({ fileName, saved }: FinishedDownload) => {
    toastManager.add(
      saved
        ? { type: "success", title: gt("Saved {name} to Downloads", { name: fileName }) }
        : { type: "error", title: gt("Could not save {name}", { name: fileName }) },
    );
  });
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const listening = listen<FinishedDownload>("kingscode://download-finished", ({ payload }) =>
      show(payload),
    );
    return () => {
      void listening.then((stop) => stop()).catch(() => undefined);
    };
  }, []);
  return null;
}
