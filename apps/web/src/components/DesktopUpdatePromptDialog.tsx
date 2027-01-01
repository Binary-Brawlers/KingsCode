import { useAtomValue } from "@effect/atom-react";
import { managedUpdatesDenial } from "@kingscode/client-runtime/contract-labels";
import {
  ArrowClockwiseIcon,
  DownloadSimpleIcon,
  WarningCircleIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useRef, useState } from "react";

import { useNowAfter } from "~/hooks/useDeadline";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useOnboardingModalState } from "~/onboarding/onboardingModalStore";
import { useDesktopUpdateState } from "~/state/desktopUpdate";
import { useEnvironments } from "~/state/environments";
import { usePrimaryManagedPolicy } from "~/state/managedPolicy";
import {
  activeDesktopUpdateSnoozeDeadlineMs,
  DESKTOP_UPDATE_PROMPT_STORAGE_KEY,
  DesktopUpdatePromptPreferenceSchema,
  dismissDesktopUpdatePromptVersion,
  EMPTY_DESKTOP_UPDATE_PROMPT_PREFERENCE,
  formatDesktopVersionLabel,
  resolveDesktopUpdatePromptView,
  snoozeDesktopUpdatePrompt,
} from "./desktopUpdatePrompt.logic";
import { downloadLocalUpdate, installLocalUpdate } from "./sidebar/SidebarUpdatePill";
import {
  DesktopUpdateReleaseNotesList,
  formatDesktopReleaseAge,
} from "./sidebar/SidebarUpdateReleaseNotes";
import { runningThreadCountAtom } from "./sidebar/UpdateEverythingDialog";
import { useUpdateEverythingRun } from "./sidebar/updateEverythingRun";
import { isHostedByThisApp } from "./sidebar/useUpdateEverything";
import { Alert, AlertDescription } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { stackedThreadToast, toastManager } from "./ui/toast";

function LocalRestartRunningThreadsAlert() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const hostedConnected = environments.filter(
    (environment) => isHostedByThisApp(environment) && environment.connection.phase === "connected",
  );
  const stoppedIds = hostedConnected
    .filter(
      (environment) => environment.serverConfig?.settings.continueThreadsAfterServerUpdate !== true,
    )
    .map((environment) => environment.environmentId)
    .join("\n");
  const continuingIds = hostedConnected
    .filter(
      (environment) => environment.serverConfig?.settings.continueThreadsAfterServerUpdate === true,
    )
    .map((environment) => environment.environmentId)
    .join("\n");
  const stopped = useAtomValue(runningThreadCountAtom(stoppedIds));
  const continuing = useAtomValue(runningThreadCountAtom(continuingIds));
  const running = stopped + continuing;

  if (running === 0) return null;

  const message =
    stopped === 0
      ? gt(
          "{count, plural, one {{count} running thread will be interrupted and can resume after the restart.} other {{count} running threads will be interrupted and can resume after the restart.}}",
          { count: running },
        )
      : continuing === 0
        ? gt(
            "{count, plural, one {{count} running thread will be interrupted.} other {{count} running threads will be interrupted.}}",
            { count: running },
          )
        : `${gt(
            "{count, plural, one {{count} running thread will be interrupted.} other {{count} running threads will be interrupted.}}",
            { count: running },
          )} ${gt(
            "{count, plural, one {{count} can resume after the restart.} other {{count} can resume after the restart.}}",
            { count: continuing },
          )}`;

  return (
    <Alert variant="warning">
      <WarningIcon />
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}

export function DesktopUpdatePromptDialog({
  suppressed = false,
}: {
  readonly suppressed?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const state = useDesktopUpdateState();
  const onboardingOpen = useOnboardingModalState().open;
  const updateRun = useUpdateEverythingRun();
  const updatesDenial = managedUpdatesDenial(usePrimaryManagedPolicy(), messages);
  const [preference, setPreference] = useLocalStorage(
    DESKTOP_UPDATE_PROMPT_STORAGE_KEY,
    EMPTY_DESKTOP_UPDATE_PROMPT_PREFERENCE,
    DesktopUpdatePromptPreferenceSchema,
  );
  const [engagedVersion, setEngagedVersion] = useState<string | null>(null);
  const [backgroundedVersion, setBackgroundedVersion] = useState<string | null>(null);
  const [inlineError, setInlineError] = useState<{
    readonly version: string;
    readonly message: string;
  } | null>(null);
  const [isActionPending, setIsActionPending] = useState(false);
  const backgroundedVersionRef = useRef<string | null>(null);
  const safeCloseButtonRef = useRef<HTMLButtonElement>(null);

  const snoozeDeadlineMs = activeDesktopUpdateSnoozeDeadlineMs(state, preference);
  const nowMs = useNowAfter(snoozeDeadlineMs);

  const offeredVersion = state ? (state.downloadedVersion ?? state.availableVersion) : null;
  const scopedInlineError =
    inlineError !== null && inlineError.version === offeredVersion ? inlineError.message : null;

  const view = resolveDesktopUpdatePromptView({
    state,
    preference,
    engagedVersion,
    backgroundedVersion,
    suppressed: suppressed || onboardingOpen || updatesDenial !== undefined || updateRun !== null,
    nowMs,
    inlineError: scopedInlineError,
  });

  if (!view || !state) {
    return null;
  }

  const version = view.version;
  const currentVersionLabel = formatDesktopVersionLabel(view.currentVersion);
  const nextVersionLabel = formatDesktopVersionLabel(version);
  const showVersionTransition =
    currentVersionLabel !== "" && currentVersionLabel !== nextVersionLabel;
  const releaseAge = view.releasedAt ? formatDesktopReleaseAge(view.releasedAt, messages) : null;

  const handleLater = () => {
    setEngagedVersion(null);
    setInlineError(null);
    setPreference((current) => snoozeDesktopUpdatePrompt(current, version, Date.now()));
  };

  const handleSkipVersion = () => {
    setEngagedVersion(null);
    setInlineError(null);
    setPreference(dismissDesktopUpdatePromptVersion(version));
  };

  const handleContinueInBackground = () => {
    backgroundedVersionRef.current = version;
    setBackgroundedVersion(version);
    setEngagedVersion(null);
    setInlineError(null);
  };

  const handleDownload = async () => {
    const bridge = window.desktopBridge;
    if (!bridge || isActionPending) return;
    backgroundedVersionRef.current = null;
    setBackgroundedVersion(null);
    setEngagedVersion(version);
    setInlineError(null);
    setIsActionPending(true);
    try {
      await downloadLocalUpdate(bridge, {
        notifyDownloaded: () => backgroundedVersionRef.current === version,
        reportError: (title, description) => {
          if (backgroundedVersionRef.current === version) {
            toastManager.add(stackedThreadToast({ type: "error", title, description }));
            return;
          }
          setInlineError({ version, message: description });
        },
      });
    } finally {
      setIsActionPending(false);
    }
  };

  const handleInstall = async () => {
    const bridge = window.desktopBridge;
    if (!bridge || isActionPending) return;
    setEngagedVersion(version);
    setInlineError(null);
    setIsActionPending(true);
    try {
      await installLocalUpdate(
        bridge,
        (_title, description) => {
          setInlineError({ version, message: description });
        },
        version,
      );
    } finally {
      setIsActionPending(false);
    }
  };

  const isDownloading = view.phase === "downloading";
  const isReadyToInstall = view.phase === "downloaded" || view.phase === "install-error";
  const isError = view.phase === "download-error" || view.phase === "install-error";

  const title =
    view.phase === "downloading"
      ? gt("Downloading update")
      : view.phase === "downloaded"
        ? gt("Update ready to install")
        : view.phase === "download-error"
          ? gt("Update download failed")
          : view.phase === "install-error"
            ? gt("Update install failed")
            : gt("Update available");

  const HeaderIcon = isError
    ? WarningCircleIcon
    : isReadyToInstall
      ? ArrowClockwiseIcon
      : DownloadSimpleIcon;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (open) return;
        if (isActionPending && isReadyToInstall) return;
        if (isDownloading) {
          handleContinueInBackground();
        } else {
          handleLater();
        }
      }}
    >
      {/* Keep initial focus off the primary Update/Restart action so an automatic popup never captures an in-flight Enter keypress. */}
      <DialogPopup className="sm:max-w-lg" initialFocus={safeCloseButtonRef}>
        <DialogHeader>
          <div className="flex items-start gap-3 pr-8">
            <div
              className={
                isError
                  ? "mt-0.5 grid size-9 shrink-0 place-items-center rounded-xl bg-error-surface text-error"
                  : "mt-0.5 grid size-9 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary"
              }
            >
              <HeaderIcon aria-hidden className="size-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <DialogTitle>{title}</DialogTitle>
                {state.channel === "beta" ? (
                  <Badge size="sm" variant="secondary">
                    <T>Beta</T>
                  </Badge>
                ) : null}
              </div>
              <DialogDescription className="mt-0.5">
                {showVersionTransition ? (
                  <>
                    KingsCode <span className="font-mono text-xs">{currentVersionLabel}</span> →{" "}
                    <span className="font-mono text-xs font-medium text-foreground">
                      {nextVersionLabel}
                    </span>
                  </>
                ) : (
                  <>
                    KingsCode{" "}
                    <span className="font-mono text-xs font-medium text-foreground">
                      {nextVersionLabel}
                    </span>
                  </>
                )}
                {releaseAge ? ` · ${releaseAge}` : null}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <DialogPanel className="space-y-4">
          {isDownloading ? (
            <div className="space-y-2 rounded-xl border bg-muted/40 p-3.5">
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="font-medium text-foreground">
                  <T>
                    Downloading KingsCode <Var>{nextVersionLabel}</Var>…
                  </T>
                </span>
                {view.downloadPercent !== null ? (
                  <span className="text-muted-foreground tabular-nums">
                    {view.downloadPercent}%
                  </span>
                ) : null}
              </div>
              <div
                aria-label={gt("Update download progress")}
                aria-valuemax={100}
                aria-valuemin={0}
                aria-valuenow={view.downloadPercent ?? undefined}
                className="h-2 w-full overflow-hidden rounded-full bg-muted"
                role="progressbar"
              >
                <div
                  className={
                    view.downloadPercent === null
                      ? "h-full w-1/3 animate-pulse rounded-full bg-primary"
                      : "h-full rounded-full bg-primary transition-[width] duration-300 ease-out motion-reduce:transition-none"
                  }
                  style={
                    view.downloadPercent === null
                      ? undefined
                      : { width: `${view.downloadPercent}%` }
                  }
                />
              </div>
            </div>
          ) : null}

          {view.errorMessage ? (
            <Alert variant="error">
              <WarningCircleIcon />
              <AlertDescription>{view.errorMessage}</AlertDescription>
            </Alert>
          ) : null}

          {isReadyToInstall ? <LocalRestartRunningThreadsAlert /> : null}

          <DesktopUpdateReleaseNotesList
            fallbackVersion={version}
            shell={window.desktopBridge}
            state={state}
            textSize="sm"
          />
        </DialogPanel>

        <DialogFooter>
          {isDownloading ? (
            <>
              <Button
                ref={safeCloseButtonRef}
                variant="outline"
                onClick={handleContinueInBackground}
              >
                <T>Continue in background</T>
              </Button>
              <Button disabled>
                {view.downloadPercent !== null
                  ? gt("Downloading ({percent}%)…", { percent: view.downloadPercent })
                  : gt("Downloading…")}
              </Button>
            </>
          ) : isReadyToInstall ? (
            <>
              <Button
                className="text-muted-foreground sm:mr-auto"
                disabled={isActionPending}
                size="sm"
                variant="ghost"
                onClick={handleSkipVersion}
              >
                <T>Skip this version</T>
              </Button>
              <Button
                disabled={isActionPending}
                ref={safeCloseButtonRef}
                variant="outline"
                onClick={handleLater}
              >
                <T>Later</T>
              </Button>
              <Button disabled={isActionPending} onClick={() => void handleInstall()}>
                {isActionPending ? (
                  <T>Restarting…</T>
                ) : view.phase === "install-error" ? (
                  <T>Retry restart</T>
                ) : (
                  <T>Restart to update</T>
                )}
              </Button>
            </>
          ) : (
            <>
              <Button
                className="text-muted-foreground sm:mr-auto"
                disabled={isActionPending}
                size="sm"
                variant="ghost"
                onClick={handleSkipVersion}
              >
                <T>Skip this version</T>
              </Button>
              <Button
                disabled={isActionPending}
                ref={safeCloseButtonRef}
                variant="outline"
                onClick={handleLater}
              >
                <T>Later</T>
              </Button>
              <Button disabled={isActionPending} onClick={() => void handleDownload()}>
                {view.phase === "download-error" ? (
                  <T>Retry download</T>
                ) : (
                  gt("Update", { $context: "verb, confirms the update" })
                )}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
