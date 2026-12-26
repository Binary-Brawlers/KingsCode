import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kingscode/client-runtime/state/runtime";
import {
  ProjectId,
  type EnvironmentId,
  type ScheduledMessageId,
  type ScheduledMessageSummary,
} from "@kingscode/contracts";
import { T, useMessages } from "gt-react";
import { useEffect, useState, type ReactNode } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import {
  appendHistoryPage,
  mergeHistoryPage,
  scheduleErrorMessage,
} from "./scheduledMessages.logic";
import { useScheduledMessages } from "./useScheduledMessages";

const PAGE_SIZE = 50;

interface History {
  readonly messages: ReadonlyArray<ScheduledMessageSummary>;
  readonly nextCursor: string | null;
}

/** One machine's finished messages, newest first, loaded a page at a time. */
export function ScheduledHistory({
  environmentId,
  projectId,
  connected,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: string | null;
  readonly connected: boolean;
  readonly children: (
    messages: ReadonlyArray<ScheduledMessageSummary>,
    onRemoved: (id: ScheduledMessageId) => void,
  ) => ReactNode;
}) {
  const m = useMessages();
  const list = useAtomCommand(serverEnvironment.listScheduledMessages, { reportFailure: false });
  const [history, setHistory] = useState<History | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // A message that finishes leaves the open list, or stays there as failed; both show up here.
  const openStates = useScheduledMessages(environmentId)
    .map((message) => `${message.id}:${message.status}`)
    .join(",");

  const load = async (cursor: string | null) => {
    const result = await list({
      environmentId,
      input: {
        view: "history",
        limit: PAGE_SIZE,
        ...(projectId === null ? {} : { projectId: ProjectId.make(projectId) }),
        ...(cursor === null ? {} : { cursor }),
      },
    });
    if (result._tag === "Success") return { page: result.value };
    if (isAtomCommandInterrupted(result)) return null;
    return { error: scheduleErrorMessage(squashAtomCommandFailure(result), m) };
  };

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- fetches the newest page on open, on reconnect, and whenever a message finishes; history is not streamed
  useEffect(() => {
    if (!connected) return;
    let stale = false;
    void load(null).then((loaded) => {
      if (stale || loaded === null) return;
      if (loaded.page === undefined) {
        setError(loaded.error);
        return;
      }
      const { page } = loaded;
      setError(null);
      setHistory((current) => (current === null ? page : mergeHistoryPage(current, page)));
    });
    return () => {
      stale = true;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- load is rebuilt each render from the values listed here
  }, [environmentId, projectId, connected, openStates, attempt]);

  if (history === null) {
    if (error === null) {
      return connected ? (
        <div className="p-4">
          <Spinner />
        </div>
      ) : null;
    }
    return (
      <div role="alert" className="flex items-center gap-3 p-4 text-sm text-destructive-foreground">
        <span className="min-w-0 flex-1">{error}</span>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setError(null);
            setAttempt((current) => current + 1);
          }}
        >
          <T>Try again</T>
        </Button>
      </div>
    );
  }
  const { nextCursor } = history;
  return (
    <>
      {children(history.messages, (id) =>
        setHistory((current) =>
          current === null
            ? null
            : { ...current, messages: current.messages.filter((message) => message.id !== id) },
        ),
      )}
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive-foreground">
          {error}
        </p>
      )}
      {nextCursor === null ? null : (
        <Button
          size="sm"
          variant="outline"
          className="self-center"
          disabled={!connected || loadingMore}
          onClick={() => {
            setLoadingMore(true);
            setError(null);
            void load(nextCursor).then((loaded) => {
              setLoadingMore(false);
              if (loaded === null) return;
              if (loaded.page === undefined) {
                setError(loaded.error);
                return;
              }
              const { page } = loaded;
              setHistory((current) =>
                current === null ? null : appendHistoryPage(current, nextCursor, page),
              );
            });
          }}
        >
          <T>Show older</T>
        </Button>
      )}
    </>
  );
}
