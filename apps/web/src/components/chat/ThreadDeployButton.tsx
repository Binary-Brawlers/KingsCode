/**
 * The thread details' Deploy row. It drafts the request in the composer, so the agent builds,
 * deploys and fixes failures in the thread; signed out of KingsCode Cloud, it opens the settings
 * page that signs in.
 */
import type { EnvironmentId } from "@kingscode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { RocketIcon } from "lucide-react";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";

export function ThreadDeployButton({
  environmentId,
  composerTarget,
  onComposerFocusRequest,
}: {
  readonly environmentId: EnvironmentId;
  readonly composerTarget: ComposerThreadTarget;
  readonly onComposerFocusRequest: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const status = useEnvironmentQuery(serverEnvironment.cloudStatus({ environmentId, input: {} }));

  const draftDeployment = () => {
    const request = gt("Deploy this project to KingsCode Cloud and give me the public link.");
    const drafts = useComposerDraftStore.getState();
    const draft = drafts.getComposerDraft(composerTarget)?.prompt ?? "";
    if (!draft.includes(request)) {
      drafts.setPrompt(composerTarget, draft.trim() === "" ? request : `${draft}\n\n${request}`);
    }
    onComposerFocusRequest();
  };

  return (
    <ThreadDetailsControl
      disabled={status.data === null}
      onClick={() => {
        if (status.data?.signedIn) draftDeployment();
        else void navigate({ to: "/settings/deployments" });
      }}
    >
      <RocketIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
      <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>
        {status.data?.signedIn === false
          ? gt("Set up deployments")
          : gt("Deploy to KingsCode Cloud")}
      </span>
    </ThreadDetailsControl>
  );
}
