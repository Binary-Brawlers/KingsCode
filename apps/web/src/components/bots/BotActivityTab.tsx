/**
 * One bot's runs: each row shows what woke it, how it went, and how long it took, with a way back
 * to the chat it wrote to.
 */
import { ThreadId } from "@kingscode/contracts";
import type { Bot, BotRun, BotRunStatus } from "@kingscode/protocol";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { formatRelativeTime } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { runDurationText, runSubjectLabel } from "./botActivity.logic";
import { useBotModelChoices } from "./BotModelPicker";
import { modelSelectionLabel } from "./botStatus.logic";
import { plainText, problemText } from "./knightDesk.logic";
import { useWaitingThreads } from "./useBotSummary";
import { listBotRuns } from "./useBots";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The run's outcome as a colored badge; a running one pulses to show it is still going. */
function RunStatusBadge({ status }: { readonly status: BotRunStatus }) {
  const gt = useGT();
  switch (status) {
    case "queued":
      return (
        <Badge size="sm" variant="secondary">
          {gt("Getting ready")}
        </Badge>
      );
    case "running":
      return (
        <Badge size="sm" variant="secondary">
          <span
            ref={observeVisibleAnimation}
            aria-hidden="true"
            className="size-1.5 motion-safe:visible-animate-pulse rounded-full bg-current"
          />
          {gt("Working")}
        </Badge>
      );
    case "done":
      return (
        <Badge size="sm" variant="success">
          {gt("Done")}
        </Badge>
      );
    case "quiet":
      return (
        <Badge size="sm" variant="secondary">
          {gt("Nothing to report")}
        </Badge>
      );
    case "failed":
      return (
        <Badge size="sm" variant="error">
          {gt("Failed")}
        </Badge>
      );
    case "cancelled":
      return (
        <Badge size="sm" variant="secondary">
          {gt("Cancelled")}
        </Badge>
      );
  }
}

export function BotActivityTab({
  bot,
  bots,
  embedded = false,
  limit,
}: {
  readonly bot: Bot;
  /** The `useBots` snapshot; its identity changes whenever the daemon pushes on the `bots` topic. */
  readonly bots: ReadonlyArray<Bot>;
  /** Drawn inside another page's scroll area, without its own. */
  readonly embedded?: boolean;
  /** At most this many runs. */
  readonly limit?: number;
}) {
  const waiting = useWaitingThreads();
  const { namer } = useBotModelChoices();
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const environmentId = usePrimaryEnvironmentId();
  const search = useSearch({ from: "/_chat/bots" });
  const [runs, setRuns] = useState<ReadonlyArray<BotRun> | null>(null);
  const [error, setError] = useState<string | null>(null);

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- reads the bot's runs from the daemon when the bot changes or the bots topic pushes
  useEffect(() => {
    let active = true;
    setError(null);
    listBotRuns(bot.id, limit)
      .then((result) => {
        if (active) setRuns(result.runs);
      })
      .catch((cause: unknown) => {
        if (active) setError(errorText(cause));
      });
    return () => {
      active = false;
    };
  }, [bot.id, bots, limit]);

  const openChat = ({ projectId }: BotRun, threadId: string) => {
    // Project work is a thread of its project; only the knight's own chats open here.
    if (projectId && environmentId !== null) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: ThreadId.make(threadId) },
      });
      return;
    }
    void navigate({ to: "/bots", search: { ...search, bot: bot.id, tab: "chat", chat: threadId } });
  };

  const pad = embedded ? "py-1" : "p-3";
  if (runs === null) {
    return error === null ? (
      <p className={`${pad} text-xs text-muted-foreground`} role="status">
        {gt("Loading…")}
      </p>
    ) : (
      <p role="alert" className={`${pad} text-xs text-destructive`}>
        {error}
      </p>
    );
  }

  if (runs.length === 0) {
    return (
      <p className={`${pad} text-xs text-muted-foreground`}>
        {gt("Nothing yet. Give {bot} a task and it shows up here.", { bot: bot.name })}
      </p>
    );
  }

  return (
    <div className={embedded ? undefined : "min-h-0 flex-1 overflow-y-auto"}>
      {error === null ? null : (
        <p role="alert" className="px-3 pt-3 text-xs text-destructive sm:px-4">
          {error}
        </p>
      )}
      <ul className="divide-y divide-border/50">
        {runs.map((run) => {
          const duration = runDurationText(run.startedAt, run.finishedAt);
          const threadId = run.threadId;
          const waits =
            run.status === "running" && threadId !== null ? waiting.get(threadId) : undefined;
          return (
            <li key={run.id} className={embedded ? "py-2.5" : "px-3 py-3 sm:px-4"}>
              <div className="flex flex-wrap items-center gap-2">
                {waits !== undefined ? (
                  <Badge size="sm" variant="warning">
                    {waits === "approval"
                      ? gt("Waiting for your approval")
                      : gt("Needs your answer")}
                  </Badge>
                ) : (
                  <RunStatusBadge status={run.status} />
                )}
                <span className="text-xs text-muted-foreground">
                  {runSubjectLabel(run.subject, messages)}
                </span>
                <span className="text-xs text-muted-foreground">
                  {formatRelativeTime(run.startedAt)?.label ?? ""}
                </span>
                {duration === null ? null : (
                  <span className="text-xs text-muted-foreground">{duration}</span>
                )}
                {run.usedBackup && run.agentId !== null ? (
                  <Badge size="sm" variant="outline">
                    {gt("On backup: {model}", {
                      model: modelSelectionLabel(
                        {
                          agentId: run.agentId,
                          instanceId: run.agentId,
                          model: run.model,
                          options: null,
                        },
                        namer,
                      ),
                    })}
                  </Badge>
                ) : null}
                {threadId === null ? null : (
                  <Button
                    size="xs"
                    variant="link"
                    className="ml-auto"
                    onClick={() => openChat(run, threadId)}
                  >
                    {waits !== undefined ? gt("Review request") : gt("Open chat")}
                  </Button>
                )}
              </div>
              {run.status === "failed" ? (
                <p className="mt-1 line-clamp-2 text-xs text-destructive [overflow-wrap:anywhere]">
                  {run.error !== null
                    ? problemText(run.error, messages)
                    : (run.summary ?? gt("It was stopped before it finished"))}
                </p>
              ) : run.summary === null ? null : (
                <p className="mt-1 line-clamp-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {plainText(run.summary)}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
