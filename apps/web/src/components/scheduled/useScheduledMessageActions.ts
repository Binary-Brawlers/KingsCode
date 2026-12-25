import {
  isUnknownUnionMember,
  type EnvironmentId,
  type ScheduledMessageSummary,
} from "@kingscode/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@kingscode/client-runtime/state/runtime";
import { msg } from "gt-react";
import { useState } from "react";

import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { scheduleErrorMessage, usageResetOptions } from "./scheduledMessages.logic";
import { requestSendLaterTrigger, type SendLaterMode } from "./sendLaterRequest";

const MODE_BY_TRIGGER: Readonly<Record<string, SendLaterMode>> = {
  usage_reset: "usage_reset",
  after_turn: "after_turn",
};

/** Send now, reschedule, cancel and delete for one message. Every change names the revision seen. */
export function useScheduledMessageActions(
  environmentId: EnvironmentId,
  message: ScheduledMessageSummary,
) {
  const [busy, setBusy] = useState(false);
  const quiet = { reportFailure: false } as const;
  const sendNowCommand = useAtomCommand(serverEnvironment.sendScheduledMessageNow, quiet);
  const cancelCommand = useAtomCommand(serverEnvironment.cancelScheduledMessage, quiet);
  const updateCommand = useAtomCommand(serverEnvironment.updateScheduledMessage, quiet);
  const deleteCommand = useAtomCommand(serverEnvironment.deleteScheduledMessage, quiet);
  const revision = { id: message.id, expectedRevision: message.revision };

  const run = async (
    title: string,
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    if (busy) return false;
    setBusy(true);
    const result = await command();
    setBusy(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title,
          description: scheduleErrorMessage(squashAtomCommandFailure(result), m),
        }),
      );
    }
    return false;
  };

  return {
    busy,
    sendNow: () =>
      run(m(msg("Could not send the message")), () =>
        sendNowCommand({ environmentId, input: revision }),
      ),
    cancel: () =>
      run(m(msg("Could not cancel the message")), () =>
        cancelCommand({ environmentId, input: revision }),
      ),
    remove: () =>
      run(m(msg("Could not remove the message")), () =>
        deleteCommand({ environmentId, input: { id: message.id } }),
      ),
    reschedule: async () => {
      const provider = appAtomRegistry
        .get(serverEnvironment.providersValueAtom(environmentId))
        ?.find((candidate) => candidate.instanceId === message.providerInstanceId);
      const waiting = isUnknownUnionMember(message.trigger) ? null : message.trigger;
      // The limit it already waits for, which the agent's usage windows may not include.
      const stopped =
        waiting?.type === "usage_reset" &&
        waiting.sourceThreadId !== null &&
        waiting.sourceTurnId !== null &&
        waiting.expectedAtMs > Date.now()
          ? {
              threadId: waiting.sourceThreadId,
              turnId: waiting.sourceTurnId,
              resetsAtMs: waiting.expectedAtMs,
            }
          : null;
      const trigger = await requestSendLaterTrigger({
        environmentId,
        rescheduling: true,
        mode: waiting === null ? "date" : (MODE_BY_TRIGGER[waiting.type] ?? "date"),
        destinationThreadId: isUnknownUnionMember(message.destination)
          ? null
          : message.destination.threadId,
        usageResets: usageResetOptions({
          nowMs: Date.now(),
          providerInstanceId: message.providerInstanceId,
          model: message.model ?? "",
          usageLimits: provider?.usageLimits,
          stopped,
        }),
        ...(message.dueAtMs !== null && message.dueAtMs > Date.now()
          ? { sendAtMs: message.dueAtMs }
          : {}),
      });
      if (trigger === null) return false;
      return run(m(msg("Could not reschedule the message")), () =>
        updateCommand({ environmentId, input: { ...revision, trigger } }),
      );
    },
  };
}
