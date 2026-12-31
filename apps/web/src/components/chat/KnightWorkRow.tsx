/** What you asked knights in this thread, what each is doing now, and its whole report. */
import type { BotThreadWork } from "@kingscode/protocol";
import { ThreadId } from "@kingscode/contracts";
import { useGT, useMessages } from "gt-react";
import { use, useState } from "react";

import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { cn } from "~/lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { useBotDirectory } from "../bots/BotDirectory";
import { botStatusLine, EMPTY_BOT_SUMMARY } from "../bots/botStatus.logic";
import { problemText } from "../bots/knightDesk.logic";
import { useWaitingThreads } from "../bots/useBotSummary";
import { BotKnight } from "../knights/BotKnight";
import { Button } from "../ui/button";
import { type TimelineRow, TimelineRowCtx } from "./timelineRowContext";

/** A longer report starts folded, so one knight does not push the rest of the thread away. */
const FOLD_CHARS = 1_400;

export function KnightWorkRow({
  row: { asked, entry },
}: {
  readonly row: Extract<TimelineRow, { kind: "knight-work" }>;
}) {
  return (
    <div data-testid={entry === undefined ? "knight-ask" : "knight-work"}>
      {asked === undefined ? null : (
        <div className="flex justify-end">
          <p className="max-w-[80%] rounded-2xl bg-message px-3 py-2 text-sm whitespace-pre-wrap text-message-foreground [overflow-wrap:anywhere]">
            {asked}
          </p>
        </div>
      )}
      {entry === undefined ? null : <KnightWork entry={entry} />}
    </div>
  );
}

function KnightWork({ entry: { run, report } }: { readonly entry: BotThreadWork }) {
  const gt = useGT();
  const messages = useMessages();
  const ctx = use(TimelineRowCtx);
  const { bots, summaries, nowMs } = useBotDirectory();
  const waiting = useWaitingThreads();
  const [open, setOpen] = useState(false);
  const bot = bots.find(({ id }) => id === run.botId);
  const askedBy = bots.find(({ id }) => id === run.summonedByBotId);
  const { threadId } = run;
  const working = run.status === "running" || run.status === "queued";
  const waits = working && threadId !== null ? waiting.get(threadId) : undefined;
  const text = report ?? run.summary ?? "";
  const folded = !open && text.length > FOLD_CHARS;

  const status = () => {
    if (waits === "approval") return gt("Needs your approval");
    if (waits === "answer") return gt("Needs your answer");
    if (working) {
      return bot === undefined
        ? gt("Working")
        : botStatusLine(
            bot,
            { ...(summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY), runs: [run] },
            nowMs,
            messages,
          );
    }
    if (run.status === "failed") {
      return run.error === null
        ? gt("It was stopped before it finished")
        : problemText(run.error, messages);
    }
    if (run.status === "cancelled") return gt("Cancelled");
    return run.status === "quiet" ? gt("Nothing to report") : null;
  };
  const line = status();

  return (
    <article className="px-1">
      <header className="flex min-w-0 items-center gap-2 text-sm">
        {bot === undefined ? null : <BotKnight bot={bot} className="size-8" />}
        <span className="truncate font-medium">{bot?.name ?? gt("A former knight")}</span>
        {askedBy === undefined ? null : (
          <span className="truncate text-muted-foreground">
            {gt("asked by {name}", { name: askedBy.name })}
          </span>
        )}
        {line === null ? null : (
          <span
            role="status"
            className={cn(
              "flex min-w-0 items-center gap-1.5 truncate text-muted-foreground",
              waits !== undefined && "text-warning-foreground",
              run.status === "failed" && "text-destructive",
            )}
          >
            {working ? (
              <span
                ref={observeVisibleAnimation}
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full bg-current",
                  waits === undefined && "motion-safe:visible-animate-pulse",
                )}
              />
            ) : null}
            <span className="truncate">{line}</span>
          </span>
        )}
        {threadId === null ? null : (
          <Button
            size="xs"
            variant={waits === undefined ? "ghost" : "outline"}
            className="ml-auto shrink-0"
            onClick={() => ctx.onOpenThread(ThreadId.make(threadId))}
          >
            {waits === undefined ? gt("Open chat") : gt("Review request")}
          </Button>
        )}
      </header>
      {text === "" ? null : (
        <div className="mt-1 pl-10">
          <div
            className={cn(
              folded &&
                "max-h-64 overflow-hidden [mask-image:linear-gradient(to_bottom,black_70%,transparent)]",
            )}
          >
            <ChatMarkdown
              text={text}
              cwd={ctx.markdownCwd}
              threadRef={ctx.threadRef ?? undefined}
              skills={ctx.skills}
              onImageExpand={ctx.onImageExpand}
            />
          </div>
          {text.length > FOLD_CHARS ? (
            <Button
              size="xs"
              variant="ghost"
              className="-ml-2"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
            >
              {open ? gt("Show less") : gt("Show the whole report")}
            </Button>
          ) : null}
        </div>
      )}
    </article>
  );
}
