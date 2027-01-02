/**
 * What knights wait for, with the answer right there: a permission, a question asked in a thread,
 * or a question on a knight's own list. Nothing is shown while nobody waits.
 */
import { scopeThreadRef } from "@kingscode/client-runtime/environment";
import { squashAtomCommandFailure } from "@kingscode/client-runtime/state/runtime";
import {
  derivePendingThreadRequests,
  type ThreadPendingApproval,
} from "@kingscode/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope, ThreadId } from "@kingscode/contracts";
import type { Bot, BotItem, BotRun } from "@kingscode/protocol";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { type ReactNode, useState } from "react";

import { useQuietThreadProjection } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { BotKnight } from "../knights/BotKnight";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { useBotDirectory } from "./BotDirectory";
import { validateItemAnswer } from "./botItems.logic";
import { activeBotRun, type BotSummary, EMPTY_BOT_SUMMARY, needsYouItems } from "./botStatus.logic";
import { answerBotItem } from "./useBots";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether a knight waits for you at all. */
export function knightWaits(summary: BotSummary): boolean {
  return (
    summary.awaitingApproval === true ||
    summary.awaitingAnswer === true ||
    needsYouItems(summary).length > 0
  );
}

export function KnightAttention({
  bots,
  castle = false,
}: {
  readonly bots: ReadonlyArray<Bot>;
  /** The castle is on the same page. It shows the questions on a knight's list with their answers,
   * but leaves out paused knights. */
  readonly castle?: boolean;
}) {
  const gt = useGT();
  const { summaries } = useBotDirectory();
  const waiting = bots.filter((bot) => {
    const summary = summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY;
    return castle && !bot.paused
      ? summary.awaitingApproval === true || summary.awaitingAnswer === true
      : knightWaits(summary);
  });
  if (waiting.length === 0) return null;
  return (
    <section aria-label={gt("Needs you")} className="space-y-2">
      {waiting.map((bot) => {
        const summary = summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY;
        const run = activeBotRun(summary);
        return (
          <div key={bot.id} className="space-y-2">
            {run !== null && (summary.awaitingApproval || summary.awaitingAnswer) ? (
              <ThreadRequests bot={bot} run={run} />
            ) : null}
            {(castle && !bot.paused ? [] : needsYouItems(summary)).map((item) => (
              <ItemQuestion key={`${item.id}:${item.question?.ask}`} bot={bot} item={item} />
            ))}
          </div>
        );
      })}
    </section>
  );
}

function Request({
  bot,
  title,
  children,
}: {
  readonly bot: Bot;
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <div role="group" aria-label={title} className="flex gap-3 rounded-2xl bg-warning/10 p-4">
      <BotKnight bot={bot} className="size-10" />
      <div className="min-w-0 flex-1 space-y-3">
        <p className="text-sm font-medium [overflow-wrap:anywhere]">{title}</p>
        {children}
      </div>
    </div>
  );
}

function useOpenChat(bot: Bot) {
  const navigate = useNavigate();
  return (threadId: string) =>
    void navigate({ to: "/bots", search: { bot: bot.id, tab: "chat", chat: threadId } });
}

/** The permissions and questions of the thread a knight works in. */
function ThreadRequests({ bot, run }: { readonly bot: Bot; readonly run: BotRun }) {
  const gt = useGT();
  const { environmentId } = useBotDirectory();
  const openChat = useOpenChat(bot);
  const threadId = run.threadId;
  const ref =
    environmentId && threadId ? scopeThreadRef(environmentId, ThreadId.make(threadId)) : null;
  const projection = useQuietThreadProjection(ref)?.projection ?? null;
  if (projection === null || threadId === null) return null;
  const { approvals, userInputs } = derivePendingThreadRequests(projection);
  const question = userInputs[0]?.questions[0];
  return (
    <>
      {approvals.map((approval) => (
        <Permission
          key={approval.requestId}
          bot={bot}
          threadId={threadId}
          approval={approval}
          onOpen={() => openChat(threadId)}
        />
      ))}
      {question === undefined ? null : (
        <Request
          bot={bot}
          title={gt("{bot} asks: {question}", { bot: bot.name, question: question.question })}
        >
          <Button size="sm" onClick={() => openChat(threadId)}>
            {gt("Answer")}
          </Button>
        </Request>
      )}
    </>
  );
}

function Permission({
  bot,
  threadId,
  approval,
  onOpen,
}: {
  readonly bot: Bot;
  readonly threadId: string;
  readonly approval: ThreadPendingApproval;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const { environmentId } = useBotDirectory();
  const permitted = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const respond = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // An agent may ask for a command under the general kind.
  const kind = /^(?:Bash|PowerShell): /.test(approval.detail ?? "")
    ? "command"
    : approval.requestKind;
  const title = {
    command: gt("{bot} needs permission to run a command", { bot: bot.name }),
    "file-change": gt("{bot} needs permission to change a file", { bot: bot.name }),
    "file-read": gt("{bot} needs permission to read a file", { bot: bot.name }),
  }[kind as string];

  const answer = async (decision: "accept" | "decline") => {
    if (!environmentId) return;
    setBusy(true);
    setError(null);
    const result = await respond({
      environmentId,
      input: { threadId: ThreadId.make(threadId), requestId: approval.requestId, decision },
    });
    if (result._tag === "Failure") setError(errorText(squashAtomCommandFailure(result)));
    setBusy(false);
  };

  // KingsCode's own cards and app choices have more answers than yes and no.
  const simple =
    approval.responseCapability === "live" &&
    !approval.pushHooks &&
    !approval.appName &&
    !!approval.detail;
  return (
    <Request bot={bot} title={title ?? gt("{bot} needs your permission", { bot: bot.name })}>
      {approval.detail ? (
        <pre className="max-h-32 overflow-auto rounded-lg bg-background/70 px-3 py-2 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
          {approval.detail.replace(/^(?:Bash|PowerShell): /, "")}
        </pre>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {simple ? (
          <>
            <Button size="sm" disabled={busy || !permitted} onClick={() => void answer("accept")}>
              {gt("Allow once")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !permitted}
              onClick={() => void answer("decline")}
            >
              {gt("Don't allow")}
            </Button>
          </>
        ) : null}
        <Button size="sm" variant={simple ? "ghost" : "default"} onClick={onOpen}>
          {gt("Open chat")}
        </Button>
      </div>
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </Request>
  );
}

/** A question on a knight's list, with its suggested answers and, unless only those count, a box. */
export function ItemQuestion({
  bot,
  item,
  onAnswered,
}: {
  readonly bot: Bot;
  readonly item: BotItem;
  /** Called once the answer is saved. */
  readonly onAnswered?: () => void;
}) {
  const gt = useGT();
  const openChat = useOpenChat(bot);
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const question = item.question;
  if (question === null) return null;
  const thread = item.links.find((link) => link.type === "thread");

  const send = async (value: string) => {
    const problem = validateItemAnswer(value);
    if (problem !== null) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const saved = await answerBotItem(item.id, value.trim());
      setAnswer("");
      // "I'll verify manually" asks the next question instead of closing this one.
      if (saved.question === null) onAnswered?.();
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  return (
    <Request bot={bot} title={question.ask}>
      <div className="flex flex-wrap gap-2">
        {question.options.map((option) => (
          <Button
            key={option}
            size="sm"
            variant={option === question.recommended ? "default" : "outline"}
            disabled={busy}
            onClick={() => void send(option)}
          >
            {option}
          </Button>
        ))}
        {thread === undefined ? null : (
          <Button size="sm" variant="ghost" onClick={() => openChat(thread.threadId)}>
            {gt("Open chat")}
          </Button>
        )}
      </div>
      {question.onlyOptions === true ? null : (
        <div className="flex items-end gap-2">
          <Textarea
            size="sm"
            rows={1}
            className="flex-1"
            aria-label={gt("Your answer")}
            placeholder={
              question.options.length > 0 ? gt("Or write your own answer") : gt("Your answer")
            }
            value={answer}
            onChange={(event) => setAnswer(event.target.value)}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={busy || answer.trim().length === 0}
            onClick={() => void send(answer)}
          >
            {gt("Send")}
          </Button>
        </div>
      )}
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </Request>
  );
}
