import type { ServerUpdateState } from "@kingscode/client-runtime/state/server";
import { WarningCircleIcon, DownloadSimpleIcon } from "@phosphor-icons/react";

// Static on purpose: the title says when an update is running, and spinners repaint every frame.
export function ComposerServerUpdateIcon({
  status,
}: {
  readonly status: ServerUpdateState["status"];
}) {
  if (status === "failed") {
    return <WarningCircleIcon aria-hidden className="text-error" />;
  }
  return <DownloadSimpleIcon aria-hidden />;
}
