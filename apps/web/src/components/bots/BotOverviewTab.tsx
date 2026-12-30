/**
 * A knight's work: what it waits for, a place to give it more, what it is on right now, and what
 * it finished. How it is set up to work stays folded away.
 */
import type { Bot, BotRun } from "@kingscode/protocol";
import { formatDuration } from "@kingscode/shared/orchestrationTiming";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, MessageSquareIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useNowSecond } from "../../hooks/useNowSecond";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { BotActivityTab } from "./BotActivityTab";
import { useBotDirectory } from "./BotDirectory";
import { BotItemsTab } from "./BotItemsTab";
import { useBotModelChoices } from "./BotModelPicker";
import { BotPipelineStrip } from "./BotPipelineStrip";
import { runSubjectLabel } from "./botActivity.logic";
import { activeBotRun, botMood, type BotSummary } from "./botStatus.logic";
import { GiveWork } from "./GiveWork";
import { KnightAttention, knightWaits } from "./KnightAttention";

/** How many runs are listed. */
const RECENT_RUNS = 5;

export function BotOverviewTab({
  bot,
  bots,
  summary,
}: {
  readonly bot: Bot;
  /** The `useBots` snapshot; its identity changes whenever the daemon pushes on the `bots` topic. */
  readonly bots: ReadonlyArray<Bot>;
  readonly summary: BotSummary;
}) {
  const gt = useGT();
  const { nowMs, offline } = useBotDirectory();
  const run = activeBotRun(summary);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-4 sm:px-6">
        <KnightAttention bots={[bot]} />
        {run === null || knightWaits(summary) ? null : <LiveRunCard bot={bot} run={run} />}
        {bot.paused ? null : (
          <GiveWork
            knights={[bot]}
            chosen={[bot.id]}
            offline={offline}
            showExamples={summary.runs.length === 0}
          />
        )}
        <section className="space-y-1">
          <h3 className="text-sm font-medium">{gt("Recent work")}</h3>
          <BotActivityTab bot={bot} bots={bots} embedded limit={RECENT_RUNS} />
        </section>
        <Folded title={gt("{bot}'s list", { bot: bot.name })} open={summary.items.length > 0}>
          <BotItemsTab bot={bot} bots={bots} embedded />
        </Folded>
        <Folded title={gt("How {bot} works", { bot: bot.name })}>
          <BotPipelineStrip bot={bot} summary={summary} mood={botMood(bot, summary, nowMs)} />
        </Folded>
      </div>
    </div>
  );
}

function Folded({
  title,
  open = false,
  children,
}: {
  readonly title: string;
  readonly open?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <details open={open} className="group/fold">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronDownIcon
          aria-hidden="true"
          className="size-4 -rotate-90 text-muted-foreground transition-transform group-open/fold:rotate-0"
        />
        {title}
      </summary>
      <div className="mt-2">{children}</div>
    </details>
  );
}

/** The run the bot is on right now, with a way into the chat it is writing to. */
function LiveRunCard({ bot, run }: { readonly bot: Bot; readonly run: BotRun }) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const nowMs = useNowSecond();
  const { namer } = useBotModelChoices();
  const startedMs = Date.parse(run.startedAt);
  const agent = run.agentId === null ? null : (namer.agentName(run.agentId) ?? run.agentId);
  const model =
    run.agentId === null || run.model === null
      ? null
      : (namer.modelName(run.agentId, run.model) ?? run.model);
  const threadId = run.threadId;
  return (
    <section className="space-y-2 rounded-2xl bg-primary/8 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span
          aria-hidden="true"
          className="size-2 shrink-0 rounded-full bg-primary motion-safe:visible-animate-pulse"
        />
        <h2 className="text-sm font-semibold">
          {run.status === "queued"
            ? gt("{bot} is getting ready…", { bot: bot.name })
            : gt("{bot} is working", { bot: bot.name })}
        </h2>
        {Number.isFinite(startedMs) ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            {formatDuration(Math.max(0, nowMs - startedMs))}
          </span>
        ) : null}
        <div className="min-w-0 flex-1" />
        <Button
          size="xs"
          disabled={threadId === null}
          onClick={() => {
            if (threadId === null) return;
            void navigate({ to: "/bots", search: { bot: bot.id, tab: "chat", chat: threadId } });
          }}
        >
          <MessageSquareIcon className="size-3.5" />
          {gt("Watch")}
        </Button>
      </div>
      <p className="truncate text-xs text-foreground">
        {run.subject === null ? gt("Asked by you") : runSubjectLabel(run.subject, messages)}
      </p>
      {agent !== null && run.usedBackup ? (
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Badge size="sm" variant="warning">
            {gt("Using backup")}
          </Badge>
          <span>{model === null ? agent : `${agent} · ${model}`}</span>
        </p>
      ) : null}
    </section>
  );
}
