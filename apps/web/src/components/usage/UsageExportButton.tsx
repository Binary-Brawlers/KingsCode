import { thrownErrorMessage } from "@kingscode/client-runtime/errors";
import type { MergedUsage } from "@kingscode/shared/usageMerge";
import { DownloadSimpleIcon } from "@phosphor-icons/react";
import { T, useGT, useMessages } from "gt-react";

import { saveTextFile } from "../../lib/saveTextFile";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { buildUsageCsv, usageCsvFilename, type UsageExportWindow } from "./usageExport";

export function UsageExportButton({
  rows,
  shownWindow,
  loading,
}: {
  readonly rows: MergedUsage["modelPeriods"];
  readonly shownWindow: UsageExportWindow;
  /** A file saved while a source is still loading would silently miss usage. */
  readonly loading: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const exportCsv = () => {
    void saveTextFile(
      usageCsvFilename(shownWindow),
      buildUsageCsv(rows, shownWindow, m),
      "text/csv;charset=utf-8",
    ).catch((error: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not export usage"),
          description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
        }),
      );
    });
  };
  return (
    <Button size="xs" variant="ghost" disabled={loading || rows.length === 0} onClick={exportCsv}>
      <DownloadSimpleIcon aria-hidden />
      <T>Export CSV</T>
    </Button>
  );
}
