/** Feeds the knights' window from the app, whichever page the app is on. */
import { useBotDirectory } from "./BotDirectory";
import { taskRoster } from "../chat/knightTasks";
import { useNavigate } from "@tanstack/react-router";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useEffectEvent, useMemo, useRef } from "react";

import { isTauriRuntime } from "../../bridge/tauriNative";
import { KnightsTable, type KnightsTableState } from "../knights/KnightsHall";
import type { KnightScene } from "../knights/knightScenes.logic";
import { knightTeams } from "../knights/knightTeams.logic";
import {
  COMPANION_CHANNEL,
  COMPANION_CLOSED_EVENT,
  type CompanionRequest,
  type CompanionUpdate,
} from "./companion";
import { showMainWindow } from "./PetVoice";

const NOBODY: ReadonlyArray<string> = [];

export function CompanionPublisher({
  botId,
  onClosed,
}: {
  /** The one knight to show, a team's work, or `null` for whoever works together now. */
  readonly botId: string | null;
  readonly onClosed: () => void;
}) {
  const { bots, summaries, botMessages } = useBotDirectory();
  const team = botId?.startsWith("team:")
    ? taskRoster({ id: botId, members: JSON.parse(botId.slice(5)) }, summaries, botMessages)
    : undefined;
  const teams = useMemo(() => knightTeams(bots, summaries), [bots, summaries]);
  const atWork = teams[0];
  // Knights sit together only while they work together, so a team that is done leaves the table.
  const teamAtWork = team && teams.some((ids) => ids.some((id) => team.has(id)));
  const roster = team ? (teamAtWork ? Array.from(team.keys()) : NOBODY) : (atWork ?? NOBODY);
  const alone = roster.length === 1 ? (roster[0] ?? null) : null;
  return (
    <KnightsTable
      only={team || botId === null ? alone : botId}
      roster={team || botId === null ? roster : undefined}
      runs={team}
    >
      {(table, scenes) => <Publish table={table} scenes={scenes} onClosed={onClosed} />}
    </KnightsTable>
  );
}

function Publish({
  table,
  scenes,
  onClosed,
}: {
  readonly table: KnightsTableState | null;
  readonly scenes: ReadonlyArray<KnightScene>;
  readonly onClosed: () => void;
}) {
  const navigate = useNavigate();
  const channel = useRef<BroadcastChannel | null>(null);
  const windowReady = useRef(false);
  /** Scenes from before the window was listening. */
  const waiting = useRef<KnightScene[]>([]);

  const send = (update: CompanionUpdate) => channel.current?.postMessage(update);
  const receive = useEffectEvent((request: CompanionRequest) => {
    if (request.type === "open") {
      void navigate({ to: "/bots", search: { bot: request.botId } });
      showMainWindow();
      return;
    }
    windowReady.current = true;
    if (table) send({ type: "table", table });
    if (waiting.current.length > 0) send({ type: "scenes", scenes: waiting.current });
    waiting.current = [];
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

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- hands the table to the other window
  useEffect(() => {
    if (table) send({ type: "table", table });
  }, [table]);

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- hands each new scene to the other window once
  useEffect(() => {
    if (scenes.length === 0) return;
    if (windowReady.current) send({ type: "scenes", scenes });
    else waiting.current.push(...scenes);
  }, [scenes]);
  return null;
}
