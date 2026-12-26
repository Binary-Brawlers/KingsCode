import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ScheduledMessageSummary } from "@kingscode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironment, useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import {
  compareScheduledMessages,
  scheduledMessageOpenView,
  type ScheduledMessageEntry,
} from "./scheduledMessages.logic";

const NO_MESSAGES: ReadonlyArray<ScheduledMessageSummary> = [];
const NO_MESSAGES_ATOM = Atom.make(NO_MESSAGES);

const liveAtom = (environmentId: EnvironmentId) =>
  serverEnvironment.scheduledMessagesLive({ environmentId, input: {} });

/** An environment's messages that are not finished, soonest first; null until they are in. */
const openMessagesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const live = AsyncResult.getOrElse(get(liveAtom(environmentId)), () => null);
    return live === null ? null : [...live.messages].sort(compareScheduledMessages);
  }).pipe(Atom.withLabel(`web-scheduled-messages:${environmentId}`)),
);

const openMessagesListAtom = environmentAtomList("web-scheduled-messages-list", openMessagesAtom);

/** The list stopped updating for a reason other than the connection. */
const liveFailedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const live = get(liveAtom(environmentId));
    return AsyncResult.isFailure(live) && !live.waiting;
  }).pipe(Atom.withLabel(`web-scheduled-messages-failed:${environmentId}`)),
);

const liveFailedListAtom = environmentAtomList("web-scheduled-messages-failures", liveFailedAtom);

export const useScheduledMessagesFailed = (environmentId: EnvironmentId) =>
  useAtomValue(liveFailedAtom(environmentId));

export const retryScheduledMessages = (environmentId: EnvironmentId) =>
  appAtomRegistry.refresh(liveAtom(environmentId));

/** What the environment can schedule, or null when it cannot and Send Later stays hidden. */
export function useScheduledMessageCapability(environmentId: EnvironmentId | null) {
  return (
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.scheduledMessages ?? null
  );
}

export function useScheduledMessages(
  environmentId: EnvironmentId | null,
): ReadonlyArray<ScheduledMessageSummary> {
  const capability = useScheduledMessageCapability(environmentId);
  const messages = useAtomValue<ReadonlyArray<ScheduledMessageSummary> | null>(
    environmentId === null || capability === null
      ? NO_MESSAGES_ATOM
      : openMessagesAtom(environmentId),
  );
  return messages ?? NO_MESSAGES;
}

export const readScheduledMessages = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(openMessagesAtom(environmentId)) ?? NO_MESSAGES;

/** Every machine's open messages, soonest first, and the machines whose list is not in yet. */
export function useAllScheduledMessages() {
  const { environments } = useEnvironments();
  // A machine that is away keeps its last known list, so its messages stay visible.
  const scheduling = environments.filter(
    (environment) =>
      (environment.serverConfig?.environment.capabilities.scheduledMessages ?? null) !== null,
  );
  const key = environmentIdsKey(scheduling.map((environment) => environment.environmentId));
  const lists = useAtomValue(openMessagesListAtom(key));
  const failures = useAtomValue(liveFailedListAtom(key));
  const entries: ScheduledMessageEntry[] = scheduling
    .flatMap(({ environmentId }, index) =>
      (lists[index] ?? NO_MESSAGES).map((message) => ({ environmentId, message })),
    )
    .sort((left, right) => compareScheduledMessages(left.message, right.message));
  return {
    entries,
    environments: scheduling,
    loading: scheduling.some(
      (environment, index) =>
        environment.connection.phase === "connected" &&
        (lists[index] ?? null) === null &&
        failures[index] !== true,
    ),
    /** Some list could not be read, so nothing here is not the same as nothing scheduled. */
    failed: failures.includes(true),
  };
}

/** How many messages wait to be sent and how many wait for the user, across every machine. */
export function useScheduledMessageCounts() {
  const { entries } = useAllScheduledMessages();
  const attention = entries.filter(
    ({ message }) => scheduledMessageOpenView(message) === "attention",
  ).length;
  return {
    attention,
    // Sent ones still running are in the open list too, but nothing is left to wait for.
    upcoming: entries.filter(({ message }) => message.status === "pending").length,
  };
}

export const useAnyScheduledMessageCapability = () =>
  useAllScheduledMessages().environments.length > 0;
