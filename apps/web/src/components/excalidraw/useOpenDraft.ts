import { useNavigate } from "@tanstack/react-router";

import type { DraftId } from "~/composerDraftStore";
import { buildDraftThreadRouteParams } from "~/threadRoutes";

/** Opens a thread that has not been sent yet, for shape links that point at one. */
export function useOpenDraft(): (draftId: DraftId) => void {
  const navigate = useNavigate();
  return (draftId) =>
    void navigate({ to: "/draft/$draftId", params: buildDraftThreadRouteParams(draftId) });
}
