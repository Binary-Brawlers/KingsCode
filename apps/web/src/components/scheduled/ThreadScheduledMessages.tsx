import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadId,
} from "@kingscode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { useEnvironmentScope } from "../../state/session";
import { InlineButton } from "../ui/button";
import { ScheduledMessageRow } from "./ScheduledMessageRow";
import { unsentMessagesForThread } from "./scheduledMessages.logic";
import { useScheduledMessages } from "./useScheduledMessages";

const VISIBLE_ROWS = 2;

/** This thread's messages that wait to be sent, above its composer. */
export function ThreadScheduledMessages({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const messages = unsentMessagesForThread(useScheduledMessages(environmentId), threadId);
  if (messages.length === 0) return null;
  return (
    <section
      aria-label={gt(
        "{count, plural, one {{count} scheduled message} other {{count} scheduled messages}}",
        { count: messages.length },
      )}
      className="mx-auto mb-2 w-full max-w-(--chat-content-max-width) divide-y divide-border/60 rounded-xl border border-border/60 bg-card"
    >
      {messages.slice(0, VISIBLE_ROWS).map((message) => (
        <ScheduledMessageRow
          key={message.id}
          environmentId={environmentId}
          message={message}
          canOperate={canOperate}
        />
      ))}
      {messages.length > VISIBLE_ROWS ? (
        <div className="px-3 py-2 text-xs">
          <InlineButton
            tone="muted"
            onClick={() => void navigate({ to: "/scheduled", search: { env: environmentId } })}
          >
            {gt("Show all {count} scheduled", { count: messages.length })}
          </InlineButton>
        </div>
      ) : null}
    </section>
  );
}
