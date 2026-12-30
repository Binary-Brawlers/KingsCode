/**
 * The thread details' Deploy rows. They draft the request in the composer, so the agent builds,
 * deploys and fixes failures in the thread. A project linked to KingsCode Cloud apps gets one row
 * per linked folder to update that app; signed out, the row opens the settings page that signs in.
 */
import type { EnvironmentId, ProjectId, ThreadId } from "@kingscode/contracts";
import { scopeThreadRef } from "@kingscode/client-runtime/environment";
import { isThreadWorking } from "@kingscode/client-runtime/state/thread-inbox";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ArrowSquareOutIcon, RocketLaunchIcon } from "@phosphor-icons/react";
import { useEffect, useEffectEvent, useRef } from "react";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { isAppRunning, linkedDeployTargets } from "../settings/cloudSettings.logic";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./threadDetailsPanelStyles";

export function ThreadDeployButton({
  environmentId,
  projectId,
  threadId,
  chatFolder,
  composerTarget,
  onComposerFocusRequest,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  /** A scratch chat's own folder in the project it shares, `null` before it has one. */
  readonly chatFolder?: string | null | undefined;
  readonly composerTarget: ComposerThreadTarget;
  readonly onComposerFocusRequest: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const status = useEnvironmentQuery(serverEnvironment.cloudStatus({ environmentId, input: {} }));
  const isSignedIn = status.data?.signedIn === true;
  const apps = useEnvironmentQuery(
    isSignedIn ? serverEnvironment.cloudApps({ environmentId, input: {} }) : null,
  );
  const shell = useQuietThreadShell(scopeThreadRef(environmentId, threadId));
  const isWorking = shell !== null && isThreadWorking(shell);

  // The agent's deploy links the app on the server, which tells no client. Opening the panel reads
  // the apps again by itself; this covers a panel that stays open during the run.
  const refreshApps = useEffectEvent(() => apps.refresh());
  const wasWorking = useRef(isWorking);
  useEffect(() => {
    if (wasWorking.current && !isWorking) refreshApps();
    wasWorking.current = isWorking;
  }, [isWorking]);

  const draftRequest = (request: string) => {
    const drafts = useComposerDraftStore.getState();
    const draft = drafts.getComposerDraft(composerTarget)?.prompt ?? "";
    if (!draft.includes(request)) {
      drafts.setPrompt(composerTarget, draft.trim() === "" ? request : `${draft}\n\n${request}`);
    }
    onComposerFocusRequest();
  };

  const targets =
    isSignedIn && apps.error === null && chatFolder !== null
      ? linkedDeployTargets(apps.data ?? [], projectId, chatFolder)
      : [];
  if (targets.length > 0) {
    return targets.map(({ app, directory, url }) => {
      const name = directory === "." ? app.name : `${app.name} (${directory})`;
      return (
        <div key={`${app.appId}:${directory}`} className={THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS}>
          <ThreadDetailsControl
            part="primary"
            onClick={() =>
              draftRequest(
                directory === "."
                  ? gt(
                      "Deploy the latest changes to my existing KingsCode Cloud app “{app}” and give me the public link.",
                      { app: app.name },
                    )
                  : gt(
                      "Deploy the latest changes in the “{directory}” folder to my existing KingsCode Cloud app “{app}” and give me the public link.",
                      { app: app.name, directory },
                    ),
              )
            }
          >
            <RocketLaunchIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
            <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "shrink-0")}>
              {app.isStatic ? gt("Update site") : gt("Update app")}
            </span>{" "}
            <span className="min-w-0 truncate text-xs text-muted-foreground">{name}</span>{" "}
            <span className="ms-auto shrink-0 text-xs text-muted-foreground">
              {isAppRunning(app) ? gt("Running") : gt("Not running")}
            </span>
          </ThreadDetailsControl>
          {url !== null ? (
            <>
              <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
              <ThreadDetailsControl
                part="secondary"
                aria-label={gt("Open {name}", { name })}
                onClick={() => void ensureLocalApi().shell.openExternal(url)}
              >
                <ArrowSquareOutIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
              </ThreadDetailsControl>
            </>
          ) : null}
        </div>
      );
    });
  }

  return (
    <ThreadDetailsControl
      disabled={status.data === null}
      onClick={() => {
        if (isSignedIn) {
          draftRequest(gt("Deploy this project to KingsCode Cloud and give me the public link."));
        } else void navigate({ to: "/settings/deployments" });
      }}
    >
      <RocketLaunchIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
      <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>
        {status.data?.signedIn === false
          ? gt("Set up deployments")
          : gt("Deploy to KingsCode Cloud")}
      </span>
    </ThreadDetailsControl>
  );
}
