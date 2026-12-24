import type { ScopedProjectRef } from "@kingscode/contracts";
import { resolveProjectSettings } from "@kingscode/shared/projectSettings";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { readProject } from "../state/entities";
import { readEnvironment } from "../state/environments";
import { hasExplicitComposerModelSelection } from "./chatThreadActions";

/** Gives a draft that moved project or machine the model a new thread there would start with. */
export function seedDraftModelSelection(draftId: DraftId, projectRef: ScopedProjectRef): void {
  const store = useComposerDraftStore.getState();
  if (hasExplicitComposerModelSelection(store.getComposerDraft(draftId))) return;
  store.applyStickyState(draftId);
  const project = readProject(projectRef);
  const settings = readEnvironment(projectRef.environmentId)?.serverConfig?.settings;
  const defaultSelection = settings
    ? resolveProjectSettings(settings, projectRef.projectId, project ?? undefined).settings
        .defaultModelSelection
    : (project?.defaultModelSelection ?? null);
  if (defaultSelection) {
    store.setModelSelection(draftId, defaultSelection, { replaceOptions: true });
  }
}
