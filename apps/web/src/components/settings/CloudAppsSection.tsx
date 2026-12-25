/**
 * Settings → Deployments, "Your apps": the signed-in account's KingsCode Cloud apps, what runs in
 * them, and which project folders deploy to them. Restarts and rollbacks may cost money, so they
 * only run at a price the user has seen and confirmed.
 */
import type {
  CloudApp,
  CloudAppAction,
  CloudAppActionQuote,
  CloudAppService,
  EnvironmentId,
  ProjectId,
} from "@kingscode/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kingscode/client-runtime/state/runtime";
import { isScratchProject } from "@kingscode/client-runtime/state/projects";
import { useGT, useMessages } from "gt-react";
import { type FormEvent, useEffect, useEffectEvent, useId, useRef, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { ensureLocalApi } from "../../localApi";
import { useProjects, useServerConfigs } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatFullTimestamp } from "../../timestampFormat";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import {
  appActionPriceText,
  formatRenewalDate,
  linkedAppForFolder,
  liveDeploymentId,
} from "./cloudSettings.logic";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** Returning to the window sooner than this after a read does not ask Cloud for the apps again. */
const APPS_FRESH_MS = 30_000;

/** A restart or rollback waiting for the user's answer; `quote` is `null` while Cloud prices it. */
interface PendingAction {
  readonly action: CloudAppAction;
  readonly appId: string;
  readonly title: string;
  readonly consequence: string;
  readonly startedMessage: string;
  readonly quote: CloudAppActionQuote | null;
}

type OpenDialog =
  | { readonly kind: "logs"; readonly serviceTag: string; readonly name: string }
  | { readonly kind: "deployments"; readonly app: CloudApp }
  | { readonly kind: "link"; readonly app: CloudApp };

export function CloudAppsSection({
  environmentId,
  canChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly canChange: boolean;
}) {
  const gt = useGT();
  const apps = useEnvironmentQuery(serverEnvironment.cloudApps({ environmentId, input: {} }));
  const quoteAction = useAtomCommand(serverEnvironment.cloudQuoteAppAction, {
    reportFailure: false,
  });
  const runAction = useAtomCommand(serverEnvironment.cloudRunAppAction, { reportFailure: false });
  const unlinkApp = useAtomCommand(serverEnvironment.cloudUnlinkApp, { reportFailure: false });
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [isUnlinking, setIsUnlinking] = useState(false);
  // Shown in the app's row until its next action: a toast could vanish before the user reads that
  // a paid operation may still be running.
  const [failure, setFailure] = useState<{
    readonly appId: string;
    readonly message: string;
  } | null>(null);
  // Counts price requests, so a price that arrives after its dialog closed is dropped.
  const latestQuote = useRef(0);

  const refreshOnReturn = useEffectEvent(() => {
    if (Date.now() - apps.dataUpdatedAt > APPS_FRESH_MS) apps.refresh();
  });
  useEffect(() => {
    const onFocus = () => refreshOnReturn();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const showFailure = (appId: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    setFailure({
      appId,
      message: error instanceof Error ? error.message : gt("An error occurred."),
    });
  };

  const closeAction = () => {
    latestQuote.current += 1;
    setPendingAction(null);
  };

  const askToRun = async (request: Omit<PendingAction, "quote">) => {
    latestQuote.current += 1;
    const quoteNumber = latestQuote.current;
    setDialog(null);
    setFailure(null);
    setPendingAction({ ...request, quote: null });
    const result = await quoteAction({ environmentId, input: { action: request.action } });
    if (quoteNumber !== latestQuote.current) return;
    if (result._tag === "Success") {
      setPendingAction({ ...request, quote: result.value });
    } else {
      closeAction();
      showFailure(request.appId, result);
    }
  };

  const runConfirmed = async ({ action, appId, startedMessage, quote }: PendingAction) => {
    if (quote === null || isRunning) return;
    setIsRunning(true);
    const result = await runAction({
      environmentId,
      input: { action, sessionId: quote.sessionId, maxChargeMicros: quote.priceMicros },
    });
    setIsRunning(false);
    // Closed after a failure too. It may still be running in Cloud, so trying again starts over
    // with a fresh price. The command itself refreshes the list, however it ended.
    closeAction();
    if (result._tag === "Success") toastManager.add({ type: "success", title: startedMessage });
    else showFailure(appId, result);
  };

  const unlink = async (appId: string, projectId: ProjectId, directory: string) => {
    setIsUnlinking(true);
    setFailure(null);
    const result = await unlinkApp({ environmentId, input: { projectId, directory, appId } });
    setIsUnlinking(false);
    if (result._tag !== "Success") showFailure(appId, result);
  };

  const askToRestart = (app: CloudApp, service: CloudAppService, name: string) =>
    void askToRun({
      action: { type: "restart", serviceTag: service.serviceTag },
      appId: app.appId,
      title: gt("Restart {name}?", { name }),
      consequence: gt("{name} may be unavailable for a moment while it restarts.", { name }),
      startedMessage: gt("{name} is restarting", { name }),
    });

  const askToRollBack = (app: CloudApp, deploymentId: string, deployedAt: string) =>
    void askToRun({
      action: { type: "rollback", deploymentId },
      appId: app.appId,
      title: gt("Roll back {name}?", { name: app.name }),
      consequence: gt("The live version of {name} is replaced with the one from {deployedAt}.", {
        name: app.name,
        deployedAt,
      }),
      startedMessage: gt("{name} is rolling back", { name: app.name }),
    });

  return (
    <SettingsSection id="cloud-apps" title={gt("Your apps")}>
      {apps.error !== null ? (
        <SettingsRow
          title={gt("Could not load your apps")}
          status={apps.error}
          control={
            <Button size="xs" variant="outline" disabled={apps.isPending} onClick={apps.refresh}>
              {gt("Try again")}
            </Button>
          }
        />
      ) : apps.data === null ? (
        <SettingsRow title={gt("Loading your apps…")} />
      ) : apps.data.length === 0 ? (
        <SettingsRow
          title={gt("No apps yet")}
          description={gt("Ask an agent to deploy a project, and it shows up here.")}
        />
      ) : null}
      {apps.data?.map((app) => (
        <AppRow
          key={app.appId}
          environmentId={environmentId}
          app={app}
          canChange={canChange}
          isUnlinking={isUnlinking}
          failure={failure?.appId === app.appId ? failure.message : null}
          onOpen={setDialog}
          onRestart={(service, name) => askToRestart(app, service, name)}
          onUnlink={(projectId, directory) => void unlink(app.appId, projectId, directory)}
        />
      ))}
      {apps.data !== null && apps.data.length > 0 ? (
        <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
          {gt("To delete an app, use Open dashboard above.")}
        </p>
      ) : null}
      <Dialog
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
      >
        <DialogPopup className={dialog?.kind === "logs" ? "max-w-3xl" : undefined}>
          {dialog?.kind === "logs" ? (
            <AppLogs
              environmentId={environmentId}
              serviceTag={dialog.serviceTag}
              name={dialog.name}
            />
          ) : dialog?.kind === "deployments" ? (
            <AppDeployments
              environmentId={environmentId}
              app={dialog.app}
              canChange={canChange}
              onRollBack={(deploymentId, deployedAt) =>
                askToRollBack(dialog.app, deploymentId, deployedAt)
              }
            />
          ) : dialog?.kind === "link" ? (
            <LinkApp
              environmentId={environmentId}
              app={dialog.app}
              apps={apps.data ?? []}
              canChange={canChange}
              // A save can end after its dialog closed; it must not close the one open now.
              onClose={() => setDialog((open) => (open === dialog ? null : open))}
            />
          ) : null}
        </DialogPopup>
      </Dialog>
      <ConfirmActionDialog
        pendingAction={pendingAction}
        isRunning={isRunning}
        canChange={canChange}
        onCancel={closeAction}
        onConfirm={(confirmed) => void runConfirmed(confirmed)}
      />
    </SettingsSection>
  );
}

function AppRow({
  environmentId,
  app,
  canChange,
  isUnlinking,
  failure,
  onOpen,
  onRestart,
  onUnlink,
}: {
  readonly environmentId: EnvironmentId;
  readonly app: CloudApp;
  readonly canChange: boolean;
  readonly isUnlinking: boolean;
  readonly failure: string | null;
  readonly onOpen: (dialog: OpenDialog) => void;
  readonly onRestart: (service: CloudAppService, name: string) => void;
  readonly onUnlink: (projectId: ProjectId, directory: string) => void;
}) {
  const gt = useGT();
  const projects = useProjects();
  const regions = useEnvironmentQuery(serverEnvironment.cloudRegions({ environmentId, input: {} }));

  /** Static sites are free, so their period end is left out: it would read as a bill. */
  const serviceDetails = (service: CloudAppService) =>
    [
      app.services.length > 1 ? service.name : null,
      service.isRunning ? gt("Running") : gt("Not running"),
      regions.data?.find((region) => region.code === service.region)?.name ?? service.region,
      app.isStatic || service.periodEnd === null
        ? null
        : gt("Renews {date}", { date: formatRenewalDate(service.periodEnd) }),
    ]
      .filter(Boolean)
      .join(" · ");

  const folderName = (projectId: ProjectId, directory: string) => {
    const project =
      projects.find(
        (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
      )?.title ?? projectId;
    return directory === "." ? project : `${project}/${directory}`;
  };

  return (
    <SettingsRow
      title={app.name}
      status={app.services.length === 0 ? gt("Not running") : null}
      control={
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="xs"
            variant="outline"
            aria-label={gt("Deployments of {name}", { name: app.name })}
            onClick={() => onOpen({ kind: "deployments", app })}
          >
            {gt("Deployments")}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={!canChange}
            aria-label={gt("Link to project: {name}", { name: app.name })}
            onClick={() => onOpen({ kind: "link", app })}
          >
            {gt("Link to project")}
          </Button>
        </div>
      }
    >
      <ul className="space-y-1 py-2 text-xs text-muted-foreground">
        {app.services.map((service) => {
          const { url } = service;
          const name = app.services.length > 1 ? `${app.name} ${service.name}` : app.name;
          return (
            <li
              key={service.serviceTag}
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1"
            >
              <span>{serviceDetails(service)}</span>
              <span className="flex flex-wrap items-center gap-1">
                {url !== null ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={gt("Open {name}", { name })}
                    onClick={() => void ensureLocalApi().shell.openExternal(url)}
                  >
                    {gt("Open")}
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={gt("Logs of {name}", { name })}
                  onClick={() => onOpen({ kind: "logs", serviceTag: service.serviceTag, name })}
                >
                  {gt("Logs")}
                </Button>
                {app.isStatic ? null : (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!canChange}
                    aria-label={gt("Restart {name}", { name })}
                    onClick={() => onRestart(service, name)}
                  >
                    {gt("Restart")}
                  </Button>
                )}
              </span>
            </li>
          );
        })}
        {app.linkedFolders.map(({ projectId, directory }) => {
          const folder = folderName(projectId, directory);
          return (
            <li
              key={`${projectId}:${directory}`}
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1"
            >
              <span className="wrap-anywhere">{gt("Linked to {folder}", { folder })}</span>
              <Button
                size="xs"
                variant="ghost"
                disabled={!canChange || isUnlinking}
                aria-label={gt("Unlink {name} from {folder}", { name: app.name, folder })}
                onClick={() => onUnlink(projectId, directory)}
              >
                {gt("Unlink")}
              </Button>
            </li>
          );
        })}
      </ul>
      {failure !== null ? (
        <p role="alert" className="pb-2 text-xs text-destructive">
          {failure}
        </p>
      ) : null}
    </SettingsRow>
  );
}

function ConfirmActionDialog({
  pendingAction,
  isRunning,
  canChange,
  onCancel,
  onConfirm,
}: {
  readonly pendingAction: PendingAction | null;
  readonly isRunning: boolean;
  readonly canChange: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: (confirmed: PendingAction) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog
      open={pendingAction !== null}
      onOpenChange={(open) => {
        if (!open && !isRunning) onCancel();
      }}
    >
      <AlertDialogPopup className="max-w-md" initialFocus={cancelRef}>
        {pendingAction ? (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>{pendingAction.title}</AlertDialogTitle>
              <AlertDialogDescription>{pendingAction.consequence}</AlertDialogDescription>
              <p role="status" className="text-sm">
                {pendingAction.quote === null
                  ? gt("Checking the price…")
                  : appActionPriceText(pendingAction.quote, m)}
                {pendingAction.quote?.description ? ` ${pendingAction.quote.description}` : null}
              </p>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <Button ref={cancelRef} variant="outline" disabled={isRunning} onClick={onCancel}>
                {gt("Cancel")}
              </Button>
              <Button
                disabled={!canChange || isRunning || pendingAction.quote === null}
                onClick={() => onConfirm(pendingAction)}
              >
                {pendingAction.action.type === "restart"
                  ? isRunning
                    ? gt("Restarting…")
                    : gt("Restart")
                  : isRunning
                    ? gt("Rolling back…")
                    : gt("Roll back")}
              </Button>
            </AlertDialogFooter>
          </>
        ) : null}
      </AlertDialogPopup>
    </AlertDialog>
  );
}

function AppLogs({
  environmentId,
  serviceTag,
  name,
}: {
  readonly environmentId: EnvironmentId;
  readonly serviceTag: string;
  readonly name: string;
}) {
  const gt = useGT();
  const logs = useEnvironmentQuery(
    serverEnvironment.cloudAppLogs({ environmentId, input: { serviceTag } }),
  );
  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt("Logs of {name}", { name })}</DialogTitle>
        <DialogDescription>{gt("The newest lines are at the bottom.")}</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {logs.error !== null ? (
          <p role="alert" className="text-sm text-destructive">
            {logs.error}
          </p>
        ) : null}
        {logs.data === null ? (
          logs.error === null ? (
            <p role="status" className="text-sm text-muted-foreground">
              {gt("Loading logs… This can take a few seconds.")}
            </p>
          ) : null
        ) : logs.data.text.trim() === "" ? (
          <p className="text-sm text-muted-foreground">
            {gt("No logs yet. Static sites often have none.")}
          </p>
        ) : (
          // A reversed column starts scrolled to its end, where the newest lines are.
          <div
            role="region"
            aria-label={gt("Logs of {name}", { name })}
            tabIndex={0}
            className="flex max-h-96 flex-col-reverse overflow-auto rounded-md border bg-muted/40"
          >
            <pre className="px-3 py-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere">
              {logs.data.text}
            </pre>
          </div>
        )}
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" disabled={logs.isPending} onClick={logs.refresh}>
          {logs.isPending ? gt("Refreshing…") : gt("Refresh")}
        </Button>
      </DialogFooter>
    </>
  );
}

function AppDeployments({
  environmentId,
  app,
  canChange,
  onRollBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly app: CloudApp;
  readonly canChange: boolean;
  readonly onRollBack: (deploymentId: string, deployedAt: string) => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const deployments = useEnvironmentQuery(
    serverEnvironment.cloudAppDeployments({ environmentId, input: { appId: app.appId } }),
  );
  const liveId = liveDeploymentId(deployments.data ?? []);
  const statusNames: Record<string, string> = {
    DEPLOYED: gt("Deployed"),
    DEPLOYING: gt("Deploying"),
    FAILED: gt("Failed"),
    CANCELLED: gt("Cancelled"),
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt("Deployments of {name}", { name: app.name })}</DialogTitle>
        <DialogDescription>
          {gt("Go back to an older version if something broke.")}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {deployments.error !== null ? (
          <div className="flex items-center justify-between gap-4">
            <p role="alert" className="text-sm text-destructive">
              {deployments.error}
            </p>
            <Button
              size="xs"
              variant="outline"
              disabled={deployments.isPending}
              onClick={deployments.refresh}
            >
              {gt("Try again")}
            </Button>
          </div>
        ) : deployments.data === null ? (
          <p role="status" className="text-sm text-muted-foreground">
            {gt("Loading deployments…")}
          </p>
        ) : deployments.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">{gt("No deployments yet.")}</p>
        ) : null}
        <ul className="divide-y divide-border/50">
          {deployments.data?.map((deployment) => {
            const deployedAt = formatFullTimestamp(deployment.startedAt, timestampFormat);
            return (
              <li
                key={deployment.id}
                className="flex min-h-10 flex-wrap items-center justify-between gap-2 py-1.5 text-sm"
              >
                <span>
                  {deployedAt}
                  <span className="text-muted-foreground">
                    {` · ${statusNames[deployment.status] ?? deployment.status}`}
                    {deployment.isRollback ? ` · ${gt("Rollback")}` : null}
                  </span>
                </span>
                {deployment.id === liveId ? (
                  <Badge variant="success">{gt("Live now")}</Badge>
                ) : deployment.status === "DEPLOYED" ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!canChange}
                    aria-label={gt("Roll back {name} to the version from {deployedAt}", {
                      name: app.name,
                      deployedAt,
                    })}
                    onClick={() => onRollBack(deployment.id, deployedAt)}
                  >
                    {gt("Roll back to this")}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      </DialogPanel>
    </>
  );
}

function LinkApp({
  environmentId,
  app,
  apps,
  canChange,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly app: CloudApp;
  readonly apps: ReadonlyArray<CloudApp>;
  readonly canChange: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const formId = useId();
  const scratchWorkspaceRoot = useServerConfigs().get(environmentId)?.scratchWorkspaceRoot;
  const projects = useProjects().filter(
    (project) =>
      project.environmentId === environmentId && !isScratchProject(project, scratchWorkspaceRoot),
  );
  const linkApp = useAtomCommand(serverEnvironment.cloudLinkApp, { reportFailure: false });
  const [projectId, setProjectId] = useState<ProjectId | null>(null);
  const [directory, setDirectory] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const linkedApp = projectId === null ? null : linkedAppForFolder(apps, projectId, directory);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (projectId === null || pending) return;
    setPending(true);
    setError(null);
    const result = await linkApp({
      environmentId,
      input: {
        projectId,
        directory: directory.trim() || ".",
        replacedAppId: linkedApp?.appId ?? null,
        appId: app.appId,
        appName: app.name,
      },
    });
    setPending(false);
    if (result._tag === "Success") {
      onClose();
    } else if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(cause instanceof Error ? cause.message : gt("An error occurred."));
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt("Link {name} to a project", { name: app.name })}</DialogTitle>
        <DialogDescription>
          {gt("The next deploy from this folder goes to {name}. Linking deploys nothing.", {
            name: app.name,
          })}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form id={formId} className="grid gap-3" onSubmit={(event) => void submit(event)}>
          <Select
            value={projectId}
            disabled={pending || projects.length === 0}
            onValueChange={(value) => setProjectId(value)}
          >
            <SelectTrigger aria-label={gt("Project")}>
              <SelectValue>
                {(value: ProjectId | null) =>
                  projects.find((project) => project.id === value)?.title ??
                  (projects.length === 0 ? gt("No projects yet") : gt("Choose a project"))
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {projects.map((project) => (
                <SelectItem key={project.id} value={project.id}>
                  {project.title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <div className="grid gap-1.5">
            <Label htmlFor={`${formId}-folder`}>{gt("Folder (optional)")}</Label>
            <Input
              id={`${formId}-folder`}
              placeholder={gt("The whole project, or a folder such as apps/web")}
              value={directory}
              disabled={pending}
              onChange={(event) => setDirectory(event.target.value)}
            />
          </div>
          {linkedApp !== null && linkedApp.appId !== app.appId ? (
            <p role="status" className="text-sm text-warning-foreground">
              {gt("This folder is linked to {current} now. Saving links it to {name} instead.", {
                current: linkedApp.name,
                name: app.name,
              })}
            </p>
          ) : null}
          {error !== null ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
        </form>
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" disabled={pending} onClick={onClose}>
          {gt("Cancel")}
        </Button>
        <Button type="submit" form={formId} disabled={!canChange || pending || projectId === null}>
          {pending ? gt("Saving…") : gt("Save link")}
        </Button>
      </DialogFooter>
    </>
  );
}
