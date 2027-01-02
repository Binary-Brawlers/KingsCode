/** Feeds the knights' window from the app, whichever page the app is on. */
import { listen } from "@tauri-apps/api/event";
import { useEffect, useEffectEvent, useMemo, useRef } from "react";

import { isTauriRuntime } from "../../bridge/tauriNative";
import type { Handover } from "../castle/castle.logic";
import { useCastle } from "../castle/useCastle";
import { useCastleActions } from "../castle/useCastleActions";
import { taskRoster } from "../chat/knightTasks";
import { useKnightsStill } from "../knights/KnightFigure";
import { useBotDirectory } from "./BotDirectory";
import {
  COMPANION_CHANNEL,
  COMPANION_CLOSED_EVENT,
  type CompanionRequest,
  type CompanionUpdate,
} from "./companion";
import { showMainWindow } from "./PetVoice";

export function CompanionPublisher({
  botId,
  onClosed,
}: {
  /** The one knight to show, a team's work, or `null` for whoever works now. */
  readonly botId: string | null;
  readonly onClosed: () => void;
}) {
  const { summaries, botMessages } = useBotDirectory();
  const roster = botId?.startsWith("team:")
    ? Array.from(
        taskRoster(
          { id: botId, members: JSON.parse(botId.slice(5)) },
          summaries,
          botMessages,
        ).keys(),
      ).join(" ")
    : botId;
  const only = useMemo(() => (roster === null ? null : new Set(roster.split(" "))), [roster]);
  const { castle, handovers } = useCastle(only, "window");
  const actions = useCastleActions();
  const calm = useKnightsStill();
  const channel = useRef<BroadcastChannel | null>(null);
  const windowReady = useRef(false);
  /** Handovers from before the window was listening. */
  const waiting = useRef<Handover[]>([]);

  const send = (update: CompanionUpdate) => channel.current?.postMessage(update);
  const settle = (request: string, work: Promise<void>) =>
    void work.then(
      () => send({ type: "settled", request, error: null }),
      (cause: unknown) =>
        send({
          type: "settled",
          request,
          error: cause instanceof Error ? cause.message : String(cause),
        }),
    );
  const receive = useEffectEvent((request: CompanionRequest) => {
    switch (request.type) {
      case "open":
        actions.open(request.botId);
        showMainWindow();
        return;
      case "chat":
        actions.openChat(request.botId, request.threadId);
        showMainWindow();
        return;
      case "answer":
        return settle(request.request, actions.answer(request.itemId, request.answer));
      case "retry":
        return settle(request.request, actions.retry(request.assignmentId, request.stepId));
      case "ready":
        windowReady.current = true;
        if (castle) send({ type: "castle", castle, calm });
        if (waiting.current.length > 0) send({ type: "handovers", handovers: waiting.current });
        waiting.current = [];
    }
  });
  const closed = useEffectEvent(onClosed);

  useEffect(() => {
    const opened = new BroadcastChannel(COMPANION_CHANNEL);
    channel.current = opened;
    opened.onmessage = (event: MessageEvent<CompanionRequest>) => receive(event.data);
    opened.postMessage({ type: "hello" } satisfies CompanionUpdate);
    return () => {
      channel.current = null;
      windowReady.current = false;
      opened.close();
    };
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const listening = listen(COMPANION_CLOSED_EVENT, () => closed());
    return () => {
      void listening.then((stop) => stop()).catch(() => undefined);
    };
  }, []);

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- hands the castle to the other window
  useEffect(() => {
    if (castle) send({ type: "castle", castle, calm });
  }, [castle, calm]);

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- hands each new handover to the other window once
  useEffect(() => {
    if (handovers.length === 0) return;
    if (windowReady.current) send({ type: "handovers", handovers });
    else waiting.current.push(...handovers);
  }, [handovers]);
  return null;
}
