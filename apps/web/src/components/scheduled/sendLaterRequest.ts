import type { EnvironmentId, ScheduledMessageTrigger, ThreadId } from "@kingscode/contracts";
import { create } from "zustand";

import type { UsageResetOption } from "./scheduledMessages.logic";

export type SendLaterMode = "delay" | "date" | "usage_reset" | "after_turn";

/** What the "when" dialog is asked: it only picks a trigger, the caller saves the message. */
export interface SendLaterRequest {
  readonly environmentId: EnvironmentId;
  readonly mode: SendLaterMode;
  readonly rescheduling?: boolean;
  /** The thread the message goes to, which cannot also be the one it waits for. */
  readonly destinationThreadId: ThreadId | null;
  readonly usageResets: ReadonlyArray<UsageResetOption>;
  /** The time to start from, such as the one `/schedule` was read as. */
  readonly sendAtMs?: number | undefined;
  /** Why the user is asked, when what they typed was not one exact time. */
  readonly notice?: string | undefined;
  readonly candidates?: ReadonlyArray<number> | undefined;
  /** The message as it would be sent, when it is not simply the composer's text. */
  readonly messagePreview?: string | undefined;
}

interface PendingRequest {
  readonly id: number;
  readonly request: SendLaterRequest;
  readonly resolve: (trigger: ScheduledMessageTrigger | null) => void;
}

let lastId = 0;

export const useSendLaterRequest = create<{ pending: PendingRequest | null }>(() => ({
  pending: null,
}));

/** Asks when a message should be sent. Null when the user backs out. */
export function requestSendLaterTrigger(
  request: SendLaterRequest,
): Promise<ScheduledMessageTrigger | null> {
  useSendLaterRequest.getState().pending?.resolve(null);
  lastId += 1;
  const id = lastId;
  return new Promise((resolve) =>
    useSendLaterRequest.setState({ pending: { id, request, resolve } }),
  );
}

export function answerSendLaterRequest(trigger: ScheduledMessageTrigger | null): void {
  const { pending } = useSendLaterRequest.getState();
  useSendLaterRequest.setState({ pending: null });
  pending?.resolve(trigger);
}
