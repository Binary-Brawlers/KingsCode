import type { ScheduledMessageListView } from "@kingscode/contracts";

export interface ScheduledSearch {
  /** Absent on Upcoming. */
  readonly view?: Exclude<ScheduledMessageListView, "upcoming">;
  readonly env?: string;
  readonly project?: string;
}

const idParam = (value: unknown) =>
  typeof value === "string" && value !== "" && value.length <= 200 ? value : undefined;

export function scheduledSearchFromUrl(raw: Record<string, unknown>): ScheduledSearch {
  const env = idParam(raw.env);
  // A project ID means nothing without the machine it is on.
  const project = env === undefined ? undefined : idParam(raw.project);
  return {
    ...(raw.view === "attention" || raw.view === "history" ? { view: raw.view } : {}),
    ...(env === undefined ? {} : { env }),
    ...(project === undefined ? {} : { project }),
  };
}
