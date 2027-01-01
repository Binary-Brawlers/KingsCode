/** The work knights were asked for in a thread, read again whenever a knight starts or finishes. */
import type { ScopedThreadRef } from "@kingscode/contracts";
import { useEffect, useState } from "react";

import { useBotDirectory } from "../bots/BotDirectory";
import { listThreadBotWork } from "../bots/useBots";
import { groupKnightWork, type KnightWorkGroup } from "./knightWork.logic";

const NOTHING: ReadonlyArray<KnightWorkGroup> = [];

export function useThreadKnightWork(
  threadRef: ScopedThreadRef | null,
): ReadonlyArray<KnightWorkGroup> {
  const { bots, environmentId } = useBotDirectory();
  // Knights live on the app's own server, and so do the threads they are asked from.
  const threadId =
    threadRef !== null && threadRef.environmentId === environmentId ? threadRef.threadId : null;
  const [loaded, setLoaded] = useState<{
    readonly threadId: string;
    readonly groups: ReadonlyArray<KnightWorkGroup>;
  } | null>(null);

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- reads the thread's knight work from the daemon when the thread changes or the bots topic pushes
  useEffect(() => {
    if (threadId === null || bots.length === 0) return;
    let active = true;
    listThreadBotWork(threadId)
      .then(({ work }) => {
        if (active) setLoaded({ threadId, groups: groupKnightWork(work) });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [threadId, bots]);

  return loaded !== null && loaded.threadId === threadId && loaded.groups.length > 0
    ? loaded.groups
    : NOTHING;
}
