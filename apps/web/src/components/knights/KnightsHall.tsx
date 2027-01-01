/** The knights at work, kept in step with their runs, questions and messages. */
import type { Bot } from "@kingscode/protocol";
import { msg, useMessages } from "gt-react";
import { type ReactNode, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";

import { useBotDirectory } from "../bots/BotDirectory";
import { botStatusLine, EMPTY_BOT_SUMMARY } from "../bots/botStatus.logic";
import { useEffectiveBotMotion } from "../bots/kingsBotSettings";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import { KnightScene as SoloKnight } from "./KnightScene";
import { KnightsHallStage, type StageKnight } from "./KnightsHallStage";
import { knightLook } from "./knightLook.logic";
import { type KnightScene, newScenes } from "./knightScenes.logic";
import { assignSeats, EMPTY_SEATS, type KnightSeats } from "./knightSeats.logic";
import { type KnightLive, useKnightLive } from "./useKnightLive";

const NO_SCENES: ReadonlyArray<KnightScene> = [];
/** Kept while the hall is closed, so coming back to it does not act out the same message again. */
const ACTED_OUT = new Set<string>();

/** One team at work: two or more at the round table, or one knight in a scene of its own. */
export function KnightsHall({
  team,
  onOpen,
  fallback,
  className,
}: {
  readonly team: ReadonlyArray<string>;
  readonly onOpen: (botId: string) => void;
  readonly fallback?: ReactNode;
  readonly className?: string;
}) {
  return (
    <KnightsTable roster={team} only={team.length === 1 ? (team[0] ?? null) : null}>
      {(table, scenes) => {
        const alone = team.length === 1 ? table?.seats.find((seat) => seat !== null) : undefined;
        if (alone) {
          return (
            <button
              type="button"
              aria-label={`${alone.name}, ${alone.status}`}
              className={cn(
                "relative block overflow-hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                className,
              )}
              onClick={() => onOpen(alone.id)}
            >
              <SoloKnight look={alone.look} state={alone.state} className="size-full" />
              <span className="absolute bottom-3 left-3 max-w-[70%] truncate rounded-full bg-slate-950/80 px-3 py-1 text-xs font-medium text-amber-50">
                {alone.name}: {alone.status}
              </span>
            </button>
          );
        }
        return table && team.length > 1 ? (
          <KnightsHallStage
            {...table}
            scenes={scenes}
            onOpen={onOpen}
            {...(fallback === undefined ? {} : { fallback })}
            {...(className === undefined ? {} : { className })}
          />
        ) : (
          fallback
        );
      }}
    </KnightsTable>
  );
}

/** What the hall shows right now. Plain data, so it can also be sent to another window. */
export interface KnightsTableState {
  readonly seats: ReadonlyArray<StageKnight | null>;
  readonly night: boolean;
  readonly still: boolean;
}

/** Follows the agents and seats them. `children` draws the table, or `null` before it is known. */
export function KnightsTable({
  roster,
  runs,

  only = null,
  children,
}: {
  readonly roster?: readonly string[] | undefined;
  readonly runs?: ReadonlyMap<string, string> | undefined;
  /** Seats just this agent. */
  readonly only?: string | null;
  readonly children: (
    table: KnightsTableState | null,
    scenes: ReadonlyArray<KnightScene>,
  ) => ReactNode;
}) {
  const resolve = useMessages();
  const { bots: everyone, summaries, botMessages, loaded, nowMs } = useBotDirectory();
  const bots = useMemo(
    () =>
      everyone.filter(
        (bot) => (!roster || roster.includes(bot.id)) && (only === null || bot.id === only),
      ),
    [everyone, only, roster],
  );
  const localSeen = useRef(new Set<string>());
  const motion = useEffectiveBotMotion();
  const systemStill = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [live, setLive] = useState<ReadonlyMap<string, KnightLive>>(() => new Map());

  const previous = useRef<KnightSeats>(EMPTY_SEATS);
  const places = useMemo(() => {
    previous.current = assignSeats(
      previous.current,
      bots.flatMap(({ id }) => {
        const known = live.get(id);
        return known ? [{ id, activity: known.state.activity }] : [];
      }),
    );
    return previous.current;
  }, [bots, live]);

  const seats = useMemo(
    () =>
      places.map((id): StageKnight | null => {
        const bot = bots.find((candidate) => candidate.id === id);
        const known = id === null ? undefined : live.get(id);
        if (!bot || !known) return null;
        return {
          id: bot.id,
          name: bot.name,
          status:
            known.state.needsYou > 0
              ? resolve(msg("Needs your answer"))
              : runs
                ? known.state.activity
                : botStatusLine(bot, summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY, nowMs, resolve),
          look: knightLook(bot),
          ...known,
        };
      }),
    [places, bots, live, summaries, nowMs, resolve, runs],
  );

  const [scenes, setScenes] = useState(NO_SCENES);
  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- a message is an event: it is acted out once, when it arrives
  useEffect(() => {
    // One knight has nobody to act with, and must not use up a message the full table still shows.
    if (only !== null) return;
    const next = newScenes({
      messages: !runs
        ? botMessages
        : botMessages.filter((message) => {
            const id = runs.get(message.fromBotId);
            return (
              id &&
              runs.has(message.toBotId) &&
              ((message.fromThreadId &&
                summaries
                  .get(message.fromBotId)
                  ?.runs.some((r) => r.id === id && r.threadId === message.fromThreadId)) ||
                message.toRunId === runs.get(message.toBotId))
            );
          }),
      seen: runs ? localSeen.current : ACTED_OUT,
      activityOf: (id) => live.get(id)?.state.activity,
      nowMs: Date.now(),
    });
    if (next.length > 0) setScenes(next);
  }, [botMessages, only, runs, summaries]);

  const still = motion === "reduced" || (motion === "system" && systemStill);
  const hour = new Date(nowMs).getHours();
  const night = hour < 7 || hour >= 19;
  const table = useMemo(
    () => (loaded ? { seats, night, still } : null),
    [loaded, seats, night, still],
  );

  return (
    <>
      {bots.map((bot) => (
        <KnightFeed
          key={bot.id}
          runId={runs?.get(bot.id)}
          bot={bot}
          onChange={(next) =>
            setLive((current) => {
              if (next === null ? !current.has(bot.id) : current.get(bot.id) === next)
                return current;
              const updated = new Map(current);
              if (next) updated.set(bot.id, next);
              else updated.delete(bot.id);
              return updated;
            })
          }
        />
      ))}
      {children(table, scenes)}
    </>
  );
}

/** Reports what one agent's knight shows to the picture that holds them all. */
function KnightFeed({
  runId,
  bot,
  onChange,
}: {
  readonly runId: string | undefined;
  readonly bot: Bot;
  readonly onChange: (live: KnightLive | null) => void;
}) {
  const live = useKnightLive(bot, runId);
  const report = useEffectEvent(onChange);
  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- hands each agent's live state to the one picture that shows them all
  useEffect(() => {
    report(live);
  }, [live]);
  useEffect(() => () => report(null), []);
  return null;
}
