import {
  isUnknownUnionMember,
  type EnvironmentId,
  scheduledMessageActions,
  type ScheduledMessageId,
  type ScheduledMessageSummary,
} from "@kingscode/contracts";
import { scopeThreadRef } from "@kingscode/client-runtime/environment";
import { formatSendLaterRemaining } from "@kingscode/client-runtime/send-later-time";
import { T, useGT } from "gt-react";
import { ArrowUpIcon, CalendarClockIcon, PencilIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useQuietThreadShell } from "../../state/entities";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { EditScheduledMessageDialog } from "./EditScheduledMessageDialog";
import {
  scheduledMessageOpenView,
  scheduledMessagePreview,
  scheduledMessageProblem,
  scheduledMessageStatusLabel,
  scheduledTriggerLabel,
} from "./scheduledMessages.logic";
import { useScheduledMessageActions } from "./useScheduledMessageActions";
import { useScheduleTimeFormat } from "./useScheduleTimeFormat";

/** One scheduled message: when, what, what went wrong, and what can still be done with it. */
export function ScheduledMessageRow({
  environmentId,
  message,
  canOperate,
  onRemoved,
  children,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly message: ScheduledMessageSummary;
  readonly canOperate: boolean;
  /** For lists that are not live, which would keep showing it. */
  readonly onRemoved?: ((id: ScheduledMessageId) => void) | undefined;
  /** Where it goes and who answers, for lists that are not already about one thread. */
  readonly children?: ReactNode;
  readonly className?: string;
}) {
  const gt = useGT();
  const nowMs = Date.parse(`${useNowMinute()}Z`);
  const format = useScheduleTimeFormat();
  const [editing, setEditing] = useState(false);
  const actions = useScheduledMessageActions(environmentId, message);
  const allowed = scheduledMessageActions(message);
  const { trigger } = message;
  const source = useQuietThreadShell(
    !isUnknownUnionMember(trigger) && trigger.type === "after_turn"
      ? scopeThreadRef(environmentId, trigger.sourceThreadId)
      : null,
  );
  const planned = scheduledTriggerLabel(message, {
    ...format,
    nowMs,
    sourceTitle: source?.title ?? null,
  });
  const sentAtMs = message.delivery?.startedAtMs ?? null;
  const problem = scheduledMessageProblem(message, format.resolve);
  const needsUser = scheduledMessageOpenView(message) === "attention";
  const Icon = needsUser ? TriangleAlertIcon : CalendarClockIcon;
  const disabled = !canOperate || actions.busy;
  const finished = !allowed.cancel;
  // Sent ones still under way belong to their thread, which has the controls for them.
  const removable = finished && !["dispatching", "queued", "running"].includes(message.status);
  return (
    <article
      className={cn("flex flex-col gap-1.5 px-3 py-2.5 text-sm", className)}
      aria-label={scheduledMessagePreview(message, format.resolve)}
    >
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <Icon
          aria-hidden
          className={cn("size-3.5 shrink-0", needsUser && "text-warning-foreground")}
        />
        <span className="shrink-0 font-medium text-foreground">
          {scheduledMessageStatusLabel(message, format.resolve)}
        </span>
        {/* A busy thread or Send now makes the two differ. */}
        {sentAtMs === null ? (
          <span className="min-w-0 truncate">{planned}</span>
        ) : (
          <>
            <span className="shrink-0">{format.time(sentAtMs, nowMs)}</span>
            <span className="min-w-0 truncate">{gt("Planned: {time}", { time: planned })}</span>
          </>
        )}
        {message.status === "pending" && message.dueAtMs !== null ? (
          <span className="shrink-0 tabular-nums">
            {formatSendLaterRemaining({
              sendAtMs: message.dueAtMs,
              nowMs,
              resolve: format.resolve,
            })}
          </span>
        ) : null}
      </div>
      <p className="line-clamp-2 wrap-anywhere text-foreground">
        {scheduledMessagePreview(message, format.resolve)}
      </p>
      {children}
      {problem !== null ? <p className="text-xs text-muted-foreground">{problem}</p> : null}
      {allowed.cancel || removable ? (
        <div className="-ms-2 flex flex-wrap items-center gap-0.5">
          {allowed.sendNow ? (
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={disabled}
              onClick={() => void actions.sendNow()}
            >
              <ArrowUpIcon />
              <T>Send now</T>
            </Button>
          ) : null}
          {allowed.reschedule ? (
            <>
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={disabled}
                onClick={() => setEditing(true)}
              >
                <PencilIcon />
                <T context="verb">Edit</T>
              </Button>
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={disabled}
                onClick={() => void actions.reschedule()}
              >
                <CalendarClockIcon />
                <T context="verb">Reschedule</T>
              </Button>
            </>
          ) : null}
          {allowed.cancel ? (
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={disabled}
              aria-label={gt("Cancel this scheduled message")}
              onClick={() => void actions.cancel()}
            >
              <XIcon />
              <T>Cancel</T>
            </Button>
          ) : null}
          {removable ? (
            <SharedTooltipTrigger
              render={
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={disabled}
                  onClick={() =>
                    void actions.remove().then((removed) => {
                      if (removed) onRemoved?.(message.id);
                    })
                  }
                />
              }
              label={gt("Removes it from this list. The conversation stays.")}
            >
              <XIcon />
              {needsUser ? <T context="verb">Dismiss</T> : <T context="verb">Remove</T>}
            </SharedTooltipTrigger>
          ) : null}
        </div>
      ) : null}
      {editing ? (
        <EditScheduledMessageDialog
          environmentId={environmentId}
          messageId={message.id}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </article>
  );
}
