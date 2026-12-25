import { createFileRoute } from "@tanstack/react-router";

import { ScheduledPage } from "../components/scheduled/ScheduledPage";
import { scheduledSearchFromUrl } from "../components/scheduled/scheduledSearch";

export const Route = createFileRoute("/_chat/scheduled")({
  validateSearch: scheduledSearchFromUrl,
  component: ScheduledPage,
});
