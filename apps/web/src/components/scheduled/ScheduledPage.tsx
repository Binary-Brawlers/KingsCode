import { scopeProjectRef, scopeThreadRef } from "@kingscode/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  EnvironmentId,
  isUnknownUnionMember,
  type ScheduledMessageId,
  type ScheduledMessageSummary,
} from "@kingscode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { CalendarDotsIcon, PauseIcon, PlayIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";

import { isElectron } from "~/env";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useProject, useProjects, useQuietThreadShell } from "../../state/entities";
import type { EnvironmentPresentation } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { ScheduledHistory } from "./ScheduledHistory";
import { ScheduledMessageRow } from "./ScheduledMessageRow";
import {
  groupByDay,
  scheduledMessageKey,
  scheduledMessageOpenView,
  scheduledDayLabel,
  type ScheduledMessageEntry,
} from "./scheduledMessages.logic";
import type { ScheduledSearch } from "./scheduledSearch";
import {
  retryScheduledMessages,
  useAllScheduledMessages,
  useScheduledMessagesFailed,
} from "./useScheduledMessages";
import { useScheduleTimeFormat } from "./useScheduleTimeFormat";

const ALL = "all";

const isConnected = (environment: EnvironmentPresentation) =>
  environment.connection.phase === "connected";

/** Everything scheduled on every machine: what is coming, what needs the user, what was sent. */
export function ScheduledPage() {
  const search = useSearch({ from: "/_chat/scheduled" });
  const navigate = useNavigate();
  const gt = useGT();
  const { entries, environments, loading, failed } = useAllScheduledMessages();
  const projects = useProjects();
  const view = search.view ?? "upcoming";
  const shownEnvironments = environments.filter(
    (environment) => search.env === undefined || environment.environmentId === search.env,
  );
  const shownProjects = projects.filter((project) => project.environmentId === search.env);
  const shown = entries.filter(
    (entry) =>
      (search.env === undefined || entry.environmentId === search.env) &&
      (search.project === undefined || entry.message.projectId === search.project),
  );
  const inView = (candidate: "upcoming" | "attention") =>
    shown.filter((entry) => scheduledMessageOpenView(entry.message) === candidate);
  const attentionCount = inView("attention").length;
  const upcomingCount = inView("upcoming").length;
  const select = (next: ScheduledSearch) =>
    void navigate({ to: "/scheduled", search: next, replace: true });
  const { view: _view, ...filters } = search;
  const several = environments.length > 1;
  const onlyEnvironment = shownEnvironments.length === 1 ? shownEnvironments[0] : undefined;

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <WorkspaceBreadcrumb ariaLabel={gt("Scheduled breadcrumb")} className="flex-1">
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate">
              <T context="page listing scheduled messages">Scheduled</T>
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        {several ? (
          <FilterSelect
            label={gt("Environment", { $context: "a KingsCode server to pick" })}
            allLabel={gt("All environments")}
            value={search.env}
            options={environments.map((environment) => ({
              value: environment.environmentId,
              label: environment.label,
            }))}
            onChange={(env) =>
              select({
                ...(search.view === undefined ? {} : { view: search.view }),
                ...(env === undefined ? {} : { env }),
              })
            }
          />
        ) : null}
        {onlyEnvironment !== undefined && !several ? (
          <ProjectFilter
            environmentId={onlyEnvironment.environmentId}
            search={search}
            onSelect={select}
          />
        ) : shownProjects.length > 1 && search.env !== undefined ? (
          <ProjectFilter
            environmentId={EnvironmentId.make(search.env)}
            search={search}
            onSelect={select}
          />
        ) : null}
        {onlyEnvironment !== undefined ? <PauseButton environment={onlyEnvironment} /> : null}
      </WorkspacePageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4 sm:p-6">
          <ToggleGroup
            aria-label={gt("Scheduled messages to show")}
            variant="segmented"
            value={[view]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "attention" || value === "history") select({ ...filters, view: value });
              else if (value === "upcoming") select(filters);
            }}
          >
            <Toggle value="upcoming">
              <T>Upcoming</T>
              <Count value={upcomingCount} />
            </Toggle>
            <Toggle value="attention">
              <T>Needs attention</T>
              <Count value={attentionCount} />
            </Toggle>
            <Toggle value="history">
              <T>History</T>
            </Toggle>
          </ToggleGroup>
          {shownEnvironments.map((environment) => (
            <EnvironmentNotice key={environment.environmentId} environment={environment} />
          ))}
          {environments.length === 0 ? (
            <ScheduledEmpty
              title={gt("No environment can schedule messages")}
              description={gt("Connect an environment, or update KingsCode on it.")}
            />
          ) : view === "history" ? (
            shownEnvironments.map((environment) => (
              <ScheduledHistory
                // Another project's pages are another list.
                key={`${environment.environmentId}:${search.project ?? ""}`}
                environmentId={environment.environmentId}
                projectId={search.project ?? null}
                connected={isConnected(environment)}
              >
                {(messages, onRemoved) => (
                  <section className="flex flex-col gap-2">
                    {several ? <h2 className="text-sm font-medium">{environment.label}</h2> : null}
                    {messages.length === 0 ? (
                      <p className="text-sm text-muted-foreground">
                        <T>Nothing sent or cancelled yet. Entries are kept for 30 days.</T>
                      </p>
                    ) : (
                      <DayGroups
                        entries={messages.map((message) => ({
                          environmentId: environment.environmentId,
                          message,
                        }))}
                        timeOf={(message) => message.updatedAtMs}
                        environments={environments}
                        onRemoved={onRemoved}
                      />
                    )}
                  </section>
                )}
              </ScheduledHistory>
            ))
          ) : inView(view).length > 0 ? (
            <DayGroups
              entries={inView(view)}
              timeOf={(message) => message.dueAtMs}
              environments={environments}
            />
          ) : loading ? (
            <div className="p-4">
              <Spinner />
            </div>
          ) : failed ? null : view === "attention" ? (
            <ScheduledEmpty
              title={gt("Nothing needs your attention")}
              description={gt("Messages that were missed or could not be sent show here.")}
            />
          ) : (
            <ScheduledEmpty
              title={gt("Nothing scheduled")}
              description={gt(
                "Write a message, open the arrow beside Send, and pick when it goes out.",
              )}
            />
          )}
        </div>
      </div>
    </SidebarInset>
  );
}

function Count({ value }: { readonly value: number }) {
  return value === 0 ? null : <span className="text-muted-foreground tabular-nums">{value}</span>;
}

function ScheduledEmpty({
  title,
  description,
}: {
  readonly title: string;
  readonly description: string;
}) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <CalendarDotsIcon />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function FilterSelect({
  label,
  allLabel,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly allLabel: string;
  readonly value: string | undefined;
  readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly onChange: (value: string | undefined) => void;
}) {
  return (
    <Select
      value={value ?? ALL}
      onValueChange={(next) => {
        if (next !== null) onChange(next === ALL ? undefined : next);
      }}
    >
      <SelectTrigger size="sm" className="max-w-48" aria-label={label}>
        <SelectValue>
          {value === undefined
            ? allLabel
            : (options.find((option) => option.value === value)?.label ?? value)}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup>
        <SelectItem value={ALL}>{allLabel}</SelectItem>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function ProjectFilter({
  environmentId,
  search,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly search: ScheduledSearch;
  readonly onSelect: (next: ScheduledSearch) => void;
}) {
  const gt = useGT();
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  if (projects.length < 2 && search.project === undefined) return null;
  const { project: _project, ...rest } = search;
  return (
    <FilterSelect
      label={gt("Project")}
      allLabel={gt("All projects")}
      value={search.project}
      options={projects.map((project) => ({ value: project.id, label: project.title }))}
      onChange={(project) =>
        onSelect(project === undefined ? rest : { ...rest, env: environmentId, project })
      }
    />
  );
}

const useScheduledPause = (environmentId: EnvironmentId) => {
  const paused = useEnvironmentSettings(
    environmentId,
    (settings) => settings.scheduledMessagesPaused,
  );
  const update = useUpdateEnvironmentSettings(environmentId);
  const canChange = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  return {
    paused,
    canChange,
    setPaused: (scheduledMessagesPaused: boolean) => update({ scheduledMessagesPaused }),
  };
};

function PauseButton({ environment }: { readonly environment: EnvironmentPresentation }) {
  const { paused, canChange, setPaused } = useScheduledPause(environment.environmentId);
  // The notice below the header offers Resume.
  if (paused) return null;
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={!canChange || !isConnected(environment)}
      onClick={() => setPaused(true)}
    >
      <PauseIcon />
      <T context="verb, holds back scheduled messages">Pause</T>
    </Button>
  );
}

/** Why a machine's messages may not go out on time, or may be out of date here. */
function EnvironmentNotice({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const { paused, canChange, setPaused } = useScheduledPause(environment.environmentId);
  const connected = isConnected(environment);
  const failed = useScheduledMessagesFailed(environment.environmentId);
  if (connected && failed) {
    return (
      <div
        role="alert"
        className="flex items-center gap-3 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-sm"
      >
        <span className="min-w-0 flex-1 text-muted-foreground">
          {gt("Could not load the scheduled messages on {name}, so this may be out of date.", {
            name: environment.label,
          })}
        </span>
        <Button
          size="sm"
          variant="outline"
          onClick={() => retryScheduledMessages(environment.environmentId)}
        >
          <T>Try again</T>
        </Button>
      </div>
    );
  }
  if (connected && !paused) return null;
  return (
    <div
      role="status"
      className="flex items-center gap-3 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-sm"
    >
      <span className="min-w-0 flex-1 text-muted-foreground">
        {connected
          ? gt(
              "Scheduled messages are paused on {name}. Any more than an hour late when you resume are marked missed, not sent.",
              { name: environment.label },
            )
          : gt("{name} is not connected, so this may be out of date.", {
              name: environment.label,
            })}
      </span>
      {connected ? (
        <Button size="sm" variant="outline" disabled={!canChange} onClick={() => setPaused(false)}>
          <PlayIcon />
          <T context="verb, lets scheduled messages go out again">Resume</T>
        </Button>
      ) : null}
    </div>
  );
}

function DayGroups({
  entries,
  timeOf,
  environments,
  onRemoved,
}: {
  readonly entries: ReadonlyArray<ScheduledMessageEntry>;
  readonly timeOf: (message: ScheduledMessageSummary) => number | null;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly onRemoved?: (id: ScheduledMessageId) => void;
}) {
  const nowMs = Date.parse(`${useNowMinute()}Z`);
  const format = useScheduleTimeFormat();
  return groupByDay(entries, timeOf, format.timeZone).map((group) => (
    <section key={group.key} className="flex flex-col gap-2">
      <h3 className="text-xs font-medium text-muted-foreground">
        {scheduledDayLabel(group.atMs, { ...format, nowMs })}
      </h3>
      <div className="divide-y divide-border/60 rounded-xl border border-border/60 bg-card">
        {group.entries.map((entry) => (
          <ScheduledPageRow
            key={scheduledMessageKey(entry)}
            entry={entry}
            environment={environments.find(
              (candidate) => candidate.environmentId === entry.environmentId,
            )}
            showEnvironment={environments.length > 1}
            onRemoved={onRemoved}
          />
        ))}
      </div>
    </section>
  ));
}

function ScheduledPageRow({
  entry: { environmentId, message },
  environment,
  showEnvironment,
  onRemoved,
}: {
  readonly entry: ScheduledMessageEntry;
  readonly environment: EnvironmentPresentation | undefined;
  readonly showEnvironment: boolean;
  readonly onRemoved: ((id: ScheduledMessageId) => void) | undefined;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const project = useProject(scopeProjectRef(environmentId, message.projectId));
  const { destination } = message;
  const threadId = isUnknownUnionMember(destination) ? null : destination.threadId;
  const threadRef = threadId === null ? null : scopeThreadRef(environmentId, threadId);
  const thread = useQuietThreadShell(threadRef);
  const provider = useAtomValue(serverEnvironment.providersValueAtom(environmentId))?.find(
    (candidate) => candidate.instanceId === message.providerInstanceId,
  );
  const model =
    provider?.models.find((candidate) => candidate.slug === message.model)?.name ?? message.model;
  const plannedTitle =
    !isUnknownUnionMember(destination) && destination.type === "new_thread"
      ? destination.title
      : null;
  const details: ReadonlyArray<ReactNode> = [
    thread !== null && threadRef !== null ? (
      <Link
        key="thread"
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(threadRef)}
        className="truncate text-foreground underline-offset-2 hover:underline"
      >
        {thread.title}
      </Link>
    ) : (
      <span key="thread" className="truncate">
        {plannedTitle === null
          ? gt("Thread not available")
          : gt("New thread “{title}”", { title: plannedTitle })}
      </span>
    ),
    project === null ? null : (
      <span key="project" className="truncate">
        {project.title}
      </span>
    ),
    <span key="agent" className="truncate">
      {[provider?.displayName ?? message.providerInstanceId, model]
        .filter((part) => part !== null)
        .join(" · ")}
    </span>,
    showEnvironment && environment !== undefined ? (
      <span key="environment" className="truncate">
        {environment.label}
      </span>
    ) : null,
  ];
  return (
    <ScheduledMessageRow
      environmentId={environmentId}
      message={message}
      canOperate={canOperate && environment !== undefined && isConnected(environment)}
      onRemoved={onRemoved}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
        {details}
      </div>
    </ScheduledMessageRow>
  );
}
