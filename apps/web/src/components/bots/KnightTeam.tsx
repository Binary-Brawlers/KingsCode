/** Your knights as colleagues: who each one is, what it does now, and the next thing to do. */
import type { Bot } from "@kingscode/protocol";
import { formatDuration } from "@kingscode/shared/orchestrationTiming";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  CalendarDotsIcon,
  CpuIcon,
  DotsThreeIcon,
  ChatCircleIcon,
  PauseIcon,
  PencilSimpleIcon,
  PlayIcon,
  PlusIcon,
  RepeatIcon,
} from "@phosphor-icons/react";
import { useState } from "react";

import { useNowSecond } from "../../hooks/useNowSecond";
import { cn } from "../../lib/utils";
import { formatRelativeTime } from "../../timestampFormat";
import { BotRoomPicture, RoomPicture } from "../knights/KnightRoomPicture";
import { useKnightLive } from "../knights/useKnightLive";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { useBotDirectory } from "./BotDirectory";
import type { BotsSearch } from "./BotsPage";
import { runSubjectLabel } from "./botActivity.logic";
import { activeBotRun, EMPTY_BOT_SUMMARY } from "./botStatus.logic";
import {
  knightDesk,
  type KnightDesk,
  type KnightTone,
  plainText,
  workingWith,
} from "./knightDesk.logic";
import { runBotNow, setBotPaused } from "./useBots";

export const TONES: Readonly<Record<KnightTone, string>> = {
  calm: "text-muted-foreground",
  busy: "text-primary",
  attention: "text-warning-foreground",
  trouble: "text-destructive",
};

/** One knight's desk, following its chat for as long as the caller is on screen. */
export function useKnightDesk(bot: Bot): KnightDesk {
  const messages = useMessages();
  const { bots, summaries, botMessages, nowMs } = useBotDirectory();
  const { state } = useKnightLive(bot);
  return knightDesk({
    bot,
    summary: summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY,
    activity: state.activity,
    companions: workingWith(bot, bots, summaries, botMessages),
    nowMs,
    resolve: messages,
  });
}

export function KnightTeam({
  bots,
  onGiveWork,
  onNew,
}: {
  readonly bots: ReadonlyArray<Bot>;
  readonly onGiveWork: (botId: string) => void;
  readonly onNew: () => void;
}) {
  const gt = useGT();
  return (
    <section className="@container">
      <h2 className="mb-4 text-lg font-medium">{gt("Your knights")}</h2>
      <ul className="grid gap-x-5 gap-y-8 @lg:grid-cols-2 @3xl:grid-cols-3">
        {bots.map((bot) => (
          <Colleague key={bot.id} bot={bot} onGiveWork={() => onGiveWork(bot.id)} />
        ))}
        <li>
          <button
            type="button"
            className="group block w-full rounded-2xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background"
            onClick={onNew}
          >
            <span className="relative block overflow-hidden rounded-2xl">
              <RoomPicture
                room="Other"
                resting
                className="transition-[filter] duration-300 group-hover:brightness-90 motion-reduce:transition-none"
              />
              <span className="absolute inset-0 grid place-items-center">
                <span className="grid size-12 place-items-center rounded-full bg-white text-[#0e1c39] shadow-lg">
                  <PlusIcon aria-hidden="true" weight="bold" className="size-5" />
                </span>
              </span>
            </span>
            <span className="mt-3 block text-base font-medium">{gt("New knight")}</span>
            <span className="block text-sm text-muted-foreground">
              {gt("This room is still free.")}
            </span>
          </button>
        </li>
      </ul>
    </section>
  );
}

function Colleague({ bot, onGiveWork }: { readonly bot: Bot; readonly onGiveWork: () => void }) {
  const navigate = useNavigate();
  const { offline } = useBotDirectory();
  const desk = useKnightDesk(bot);
  const { act, busy, error } = useKnightAction();
  const open = (search: Omit<BotsSearch, "bot"> = {}) =>
    void navigate({ to: "/bots", search: { bot: bot.id, ...search } });

  return (
    <li className="group relative">
      <div className="relative overflow-hidden rounded-2xl">
        <BotRoomPicture
          bot={bot}
          className="transition-transform duration-500 ease-out group-hover:scale-[1.03] motion-reduce:transition-none"
        />
      </div>
      <div className="mt-3 flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <button
            type="button"
            className="block max-w-full truncate rounded text-left text-base font-medium after:absolute after:inset-0 after:rounded-2xl focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-offset-4 focus-visible:after:ring-offset-background"
            onClick={() => open()}
          >
            {bot.name}
          </button>
          <p className="line-clamp-2 text-sm text-muted-foreground">{bot.purpose}</p>
          <Doing
            bot={bot}
            desk={desk}
            offline={offline}
            onOpenChat={(chat) => open({ tab: "chat", chat })}
          />
        </div>
        <div className="relative z-10 flex shrink-0 items-center gap-1">
          <NextStep
            bot={bot}
            desk={desk}
            disabled={busy || offline}
            onGiveWork={onGiveWork}
            onOpen={open}
            onResume={() => act(() => setBotPaused(bot.id, false))}
          />
          <KnightMenu bot={bot} act={act} busy={busy} />
        </div>
      </div>
      {error === null ? null : (
        <p role="alert" className="mt-1 text-xs text-destructive">
          {error}
        </p>
      )}
    </li>
  );
}

/** What it is doing and about what; for a knight at rest, the last thing it finished. */
function Doing({
  bot,
  desk,
  offline,
  onOpenChat,
}: {
  readonly bot: Bot;
  readonly desk: KnightDesk;
  readonly offline: boolean;
  readonly onOpenChat: (threadId: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { summaries } = useBotDirectory();
  if (offline) return <p className="text-sm text-muted-foreground">{gt("Offline")}</p>;
  const summary = summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY;
  const finished =
    desk.next === "give-work" ? summary.runs.find((run) => run.status === "done") : undefined;
  const finishedThread = finished?.threadId ?? null;
  if (desk.next === "give-work" && !finished && desk.about === null) return null;
  return (
    <div className="mt-1 min-w-0 text-sm">
      <p
        className={cn(
          "flex items-baseline gap-2",
          TONES[desk.tone],
          desk.next === "give-work" && "sr-only",
        )}
      >
        <span className="line-clamp-2">{desk.doing}</span>
        {desk.tone === "busy" && desk.run !== null ? <Elapsed since={desk.run.startedAt} /> : null}
      </p>
      {desk.about !== null ? (
        <p className="line-clamp-2 text-muted-foreground [overflow-wrap:anywhere]">{desk.about}</p>
      ) : finished ? (
        <p className="flex min-w-0 items-baseline gap-1.5 text-muted-foreground">
          <span
            className="truncate"
            title={finished.summary ? plainText(finished.summary) : undefined}
          >
            {gt("Finished: {task}", { task: runSubjectLabel(finished.subject, messages) })}
          </span>
          {finishedThread === null ? null : (
            <button
              type="button"
              className="relative z-10 shrink-0 rounded text-foreground underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={gt("Read what {bot} finished {when}", {
                bot: bot.name,
                when: formatRelativeTime(finished.finishedAt ?? finished.startedAt)?.label ?? "",
              })}
              onClick={() => onOpenChat(finishedThread)}
            >
              {gt("Read")}
            </button>
          )}
        </p>
      ) : null}
    </div>
  );
}

function Elapsed({ since }: { readonly since: string }) {
  const nowMs = useNowSecond();
  const startedMs = Date.parse(since);
  if (!Number.isFinite(startedMs)) return null;
  const seconds = Math.max(0, Math.floor((nowMs - startedMs) / 1000)) * 1000;
  return (
    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
      {formatDuration(seconds)}
    </span>
  );
}

function NextStep({
  bot,
  desk,
  disabled,
  onGiveWork,
  onOpen,
  onResume,
}: {
  readonly bot: Bot;
  readonly desk: KnightDesk;
  readonly disabled: boolean;
  readonly onGiveWork: () => void;
  readonly onOpen: (search?: Omit<BotsSearch, "bot">) => void;
  readonly onResume: () => void;
}) {
  const gt = useGT();
  const thread = desk.run?.threadId ?? null;
  const toChat = () => onOpen(thread === null ? { tab: "chat" } : { tab: "chat", chat: thread });
  const steps = {
    "give-work": {
      label: gt("Give work"),
      name: gt("Give {bot} work", { bot: bot.name }),
      run: onGiveWork,
    },
    "open-chat": {
      label: gt("Watch"),
      name: gt("Watch {bot} work", { bot: bot.name }),
      run: toChat,
    },
    // The question itself is above, with its buttons.
    answer: null,
    resume: { label: gt("Resume"), name: gt("Resume {bot}", { bot: bot.name }), run: onResume },
    "see-problem": {
      label: gt("See what happened"),
      name: gt("See what happened to {bot}", { bot: bot.name }),
      run: thread === null ? () => onOpen() : toChat,
    },
  }[desk.next];
  if (steps === null) return null;
  return (
    <Button
      size="sm"
      variant="outline"
      aria-label={steps.name}
      disabled={disabled}
      // The box above gives work too, so this one waits until you turn to the knight.
      className={cn(
        desk.next === "give-work" &&
          "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100",
      )}
      onClick={steps.run}
    >
      {steps.label}
    </Button>
  );
}

/** Runs one change at a time and keeps its error. */
export function useKnightAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    void work()
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  };
  return { act, busy, error };
}

/** Everything that is not needed at a glance. */
export function KnightMenu({
  bot,
  act,
  busy,
}: {
  readonly bot: Bot;
  readonly act: (work: () => Promise<unknown>) => void;
  readonly busy: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { summaries, offline } = useBotDirectory();
  const summary = summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY;
  const open = (search: Omit<BotsSearch, "bot">) =>
    void navigate({ to: "/bots", search: { bot: bot.id, ...search } });
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt("More for {bot}", { bot: bot.name })}
          />
        }
      >
        <DotsThreeIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={() => open({ tab: "chat" })}>
          <ChatCircleIcon />
          {gt("Talk")}
        </MenuItem>
        <MenuItem
          disabled={busy || offline || bot.paused || activeBotRun(summary) !== null}
          onClick={() => act(() => runBotNow(bot.id))}
        >
          <RepeatIcon />
          {gt("Do its usual job now")}
        </MenuItem>
        <MenuItem
          disabled={busy || offline}
          onClick={() => act(() => setBotPaused(bot.id, !bot.paused))}
        >
          {bot.paused ? <PlayIcon /> : <PauseIcon />}
          {bot.paused ? gt("Resume") : gt("Pause")}
        </MenuItem>
        <MenuSeparator />
        <MenuItem onClick={() => open({ tab: "setup", section: "schedule" })}>
          <CalendarDotsIcon />
          {gt("Schedule")}
        </MenuItem>
        <MenuItem onClick={() => open({ tab: "setup", section: "brain" })}>
          <CpuIcon />
          {gt("Model")}
        </MenuItem>
        <MenuItem onClick={() => open({ tab: "setup" })}>
          <PencilSimpleIcon />
          {gt("Edit knight")}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
