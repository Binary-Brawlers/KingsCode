/**
 * The bots home: every bot as a living card with its avatar, what it does and what it is doing
 * right now, the questions bots are waiting on, what runs next, and, before there are any bots,
 * a short explanation of what a bot is with a few starters to begin from.
 */
import type { ModelSelection } from "@kingscode/contracts";
import type { Bot, BotItem, BotRun, BotTemplate } from "@kingscode/protocol";
import { formatDuration } from "@kingscode/shared/orchestrationTiming";
import { useNavigate } from "@tanstack/react-router";
import { invoke } from "@tauri-apps/api/core";
import { useGT, useMessages } from "gt-react";
import {
  BellRingIcon,
  BriefcaseIcon,
  CalendarClockIcon,
  ChevronDownIcon,
  PauseIcon,
  PictureInPicture2Icon,
  PlayIcon,
  PlusIcon,
  SparklesIcon,
} from "lucide-react";
import { type CSSProperties, type ReactNode, useEffect, useState } from "react";

import { useBotDirectory } from "./BotDirectory";
import { isTauriRuntime } from "../../bridge/tauriNative";
import { useNowSecond } from "../../hooks/useNowSecond";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { BotKnight } from "../knights/BotKnight";
import { KnightFigure } from "../knights/KnightFigure";
import { KnightsHall } from "../knights/KnightsHall";
import { KnightPicture } from "../knights/KnightPicture";
import { knightLookFor, WELCOME_LOOK } from "../knights/knightLook.logic";
import { desktopDrawsInSoftware } from "./softwareGraphics";
import { taskModelSelection } from "./botModel.logic";
import { BotPipelineStrip } from "./BotPipelineStrip";
import { BotQuickModelButton } from "./BotQuickModelButton";
import { runSubjectLabel } from "./botActivity.logic";
import { resolveBotAvatar } from "./botAvatar.logic";
import {
  activeBotRun,
  activeSchedules,
  botMood,
  botStatusLine,
  type BotSummary,
  EMPTY_BOT_SUMMARY,
  hasActiveTriggers,
  needsYouItems,
  wakeDescriptions,
} from "./botStatus.logic";
import { groupBotTemplates, templateCategoryLabel } from "./botTemplates.logic";
import { nextRunLabel } from "./botTriggers.logic";
import { listBotTemplates, runBotNow, setBotPaused } from "./useBots";

/** How many starters the empty home offers before "See all". */
const FEATURED_TEMPLATES = 4;

/** How many upcoming runs the "Coming up" strip shows. */
const COMING_UP_LIMIT = 4;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Everybody at the table, or a way back to them while they have a window of their own. */
function Hall({ onOpen }: { readonly onOpen: (botId: string) => void }) {
  const gt = useGT();
  const { companion, showCompanion } = useBotDirectory();
  const [error, setError] = useState<string | null>(null);

  async function openWindow() {
    setError(null);
    try {
      await invoke("open_bot_companion", { monitorIndex: null });
      showCompanion?.(null);
    } catch (reason) {
      setError(errorText(reason));
    }
  }

  // Drawing the hall twice would only cost time.
  if (companion === null) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-muted px-4 py-3">
        <p className="text-sm">{gt("The knights are in their own window.")}</p>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" onClick={() => void openWindow()}>
            {gt("Show window")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              void invoke("close_bot_companion").catch(() => undefined);
              showCompanion?.(undefined);
            }}
          >
            {gt("Bring them back")}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="relative">
      <KnightsHall
        className="h-[clamp(15rem,44vh,27rem)] w-full rounded-2xl bg-muted"
        onOpen={onOpen}
      />
      {isTauriRuntime() && showCompanion ? (
        <Button
          size="sm"
          variant="secondary"
          className="absolute top-3 right-3"
          onClick={() => void openWindow()}
        >
          <PictureInPicture2Icon />
          {gt("Open in a window")}
        </Button>
      ) : null}
      {error === null ? null : (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

export type NewBotOptions =
  | string
  | { readonly templateId?: string; readonly mode?: "pick" | "skill" }
  | undefined;

export function BotsHome({
  bots,
  onNewBot,
}: {
  readonly bots: ReadonlyArray<Bot>;
  /** Opens the New agent dialog, optionally at a template or directly in Skill import mode. */
  readonly onNewBot: (options?: NewBotOptions) => void;
}) {
  const { summaries, botMessages, nowMs, offline } = useBotDirectory();
  const navigate = useNavigate();
  if (bots.length === 0) return <BotsIntro onNewBot={onNewBot} />;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl space-y-6 px-4 py-6 sm:px-6">
        {desktopDrawsInSoftware() ? null : (
          <Hall onOpen={(botId) => void navigate({ to: "/bots", search: { bot: botId } })} />
        )}
        <QuickSummonBar bots={bots} offline={offline} />
        <NeedsYouStrip bots={bots} summaries={summaries} />
        <ComingUpStrip bots={bots} summaries={summaries} nowMs={nowMs} />
        {botMessages.length > 0 && <LiveHuddlesStrip messages={botMessages} />}
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {bots.map((bot) => (
            <li key={bot.id}>
              <BotCard
                bot={bot}
                summary={summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY}
                nowMs={nowMs}
                offline={offline}
              />
            </li>
          ))}
          <li>
            <NewBotCard onClick={() => onNewBot()} />
          </li>
        </ul>
      </div>
    </div>
  );
}

function QuickSummonBar({
  bots,
  offline,
}: {
  readonly bots: ReadonlyArray<Bot>;
  readonly offline: boolean;
}) {
  const gt = useGT();
  const active = bots.filter((bot) => !bot.paused);
  const [selectedId, setSelectedId] = useState(() => active[0]?.id ?? "");
  const [modelOverride, setModelOverride] = useState<ModelSelection | null>(null);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const target = active.find((bot) => bot.id === selectedId) ?? active[0];
  if (!target) return null;

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const task = prompt.trim();
    if (!task || busy || offline) return;
    setBusy(true);
    setError(null);
    try {
      await runBotNow(target.id, {
        prompt: task,
        subject: task.slice(0, 72),
        ...(modelOverride ? { modelOverride: taskModelSelection(modelOverride) } : {}),
      });
      setPrompt("");
      setModelOverride(null);
    } catch (cause) {
      setError(errorText(cause));
    }
    setBusy(false);
  };

  return (
    <form
      onSubmit={(event) => void submit(event)}
      className="flex flex-col gap-2 rounded-2xl border bg-card/80 p-2.5 sm:flex-row sm:items-center"
    >
      <select
        aria-label={gt("Choose a knight to summon")}
        value={target.id}
        onChange={(event) => {
          setSelectedId(event.target.value);
          setModelOverride(null);
        }}
        className="h-9 rounded-xl border bg-background px-2.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {active.map((bot) => (
          <option key={bot.id} value={bot.id}>
            {bot.name}
          </option>
        ))}
      </select>
      <input
        type="text"
        value={prompt}
        disabled={busy || offline}
        onChange={(event) => setPrompt(event.target.value)}
        placeholder={gt("Summon {name} for a task…", { name: target.name })}
        className="h-9 min-w-0 flex-1 rounded-xl bg-transparent px-3 text-sm outline-none placeholder:text-muted-foreground"
      />
      <BotQuickModelButton
        bot={target}
        mode="override"
        size="sm"
        disabled={busy || offline}
        override={modelOverride}
        overrideSource={modelOverride ? "manual" : null}
        onOverrideChange={setModelOverride}
      />
      <Button size="sm" type="submit" disabled={busy || offline || !prompt.trim()}>
        <PlayIcon className="size-3.5" />
        {busy ? gt("Summoning…") : gt("Summon")}
      </Button>
      {error && (
        <p role="alert" className="px-2 text-xs text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}

function LiveHuddlesStrip({
  messages,
}: {
  readonly messages: ReturnType<typeof useBotDirectory>["botMessages"];
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? messages : messages.slice(0, 3);
  return (
    <section className="rounded-2xl border bg-card/60 p-3.5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {gt("Round table")}
        </h2>
        {messages.length > 3 && (
          <button
            type="button"
            className="text-xs text-muted-foreground hover:text-foreground"
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? gt("Show less") : gt("Show all ({count})", { count: messages.length })}
          </button>
        )}
      </div>
      <ul className="max-h-96 space-y-1.5 overflow-y-auto">
        {shown.map((msg) => (
          <li
            key={msg.id}
            className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-xl bg-muted/40 px-3 py-1.5 text-xs"
          >
            <span className="font-medium text-foreground">
              {msg.fromBotName} → {msg.toBotName}
            </span>
            <span className="rounded-full bg-background px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {msg.kind.replace("_", " ")}
            </span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {msg.subject || msg.body}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function BotCard({
  offline,
  bot,
  summary,
  nowMs,
}: {
  readonly offline: boolean;
  readonly bot: Bot;
  readonly summary: BotSummary;
  readonly nowMs: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const mood = botMood(bot, summary, nowMs);
  const run = activeBotRun(summary);
  const working = mood === "working" || mood === "backup";
  const wakes = wakeDescriptions(summary, messages);
  const unscheduled = !bot.paused && !hasActiveTriggers(summary);
  const cardStyle = working
    ? ({ "--bot-card-color": resolveBotAvatar(bot.avatar, bot.id).color } as CSSProperties)
    : undefined;

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setActionError(null);
    try {
      await work();
    } catch (cause) {
      setActionError(errorText(cause));
    }
    setBusy(false);
  };

  return (
    <div
      style={cardStyle}
      className={cn(
        "group relative h-full rounded-2xl border bg-card transition-colors hover:border-foreground/20",
        working && "bot-card-working",
        mood === "needs-you" && "border-warning/50",
      )}
    >
      <button
        type="button"
        className="flex h-full w-full flex-col gap-3 rounded-2xl p-4 text-left transition-colors hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => void navigate({ to: "/bots", search: { bot: bot.id } })}
      >
        <div className="flex items-center gap-3 pr-16">
          <BotKnight bot={bot} mood={mood} className="size-16" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold text-foreground">{bot.name}</p>
            <p
              className={cn(
                "truncate text-xs",
                mood === "needs-you"
                  ? "text-warning-foreground"
                  : mood === "failing"
                    ? "text-destructive"
                    : "text-muted-foreground",
              )}
            >
              {offline ? gt("Offline") : botStatusLine(bot, summary, nowMs, messages)}
            </p>
          </div>
        </div>
        {run === null ? null : <ActiveRunPill run={run} />}
        {bot.purpose.length === 0 ? null : (
          <p className="line-clamp-2 text-xs text-muted-foreground">{bot.purpose}</p>
        )}
        {actionError === null ? null : (
          <p role="alert" className="line-clamp-2 text-xs text-destructive">
            {actionError}
          </p>
        )}
        <div className="mt-auto flex flex-wrap gap-1.5 pb-8">
          {unscheduled ? (
            <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs text-muted-foreground">
              {gt("Runs when you ask")}
            </span>
          ) : (
            wakes.slice(0, 2).map((wake, index) => (
              <span
                key={index}
                className="inline-flex max-w-full items-center gap-1 truncate rounded-full bg-muted px-2.5 py-0.5 text-xs text-muted-foreground"
              >
                <CalendarClockIcon aria-hidden="true" className="size-3 shrink-0" />
                <span className="truncate">{wake}</span>
              </span>
            ))
          )}
        </div>
      </button>
      {/* Siblings of the card's button, not children, so they stay valid separate controls. */}
      <div className="pointer-events-none absolute right-4 bottom-3.5 flex justify-end">
        <div className="pointer-events-auto">
          <BotQuickModelButton bot={bot} mode="default" size="xs" />
        </div>
      </div>
      <div className="absolute top-3 right-3 flex gap-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100">
        <QuickAction
          label={gt("Run {bot} now", { bot: bot.name })}
          disabled={bot.paused || busy || run !== null}
          onClick={() =>
            void act(async () => {
              await runBotNow(bot.id);
            })
          }
        >
          <PlayIcon />
        </QuickAction>
        <QuickAction
          label={
            bot.paused
              ? gt("Resume {bot}", { bot: bot.name })
              : gt("Pause {bot}", { bot: bot.name })
          }
          disabled={busy}
          onClick={() => void act(() => setBotPaused(bot.id, !bot.paused))}
        >
          {bot.paused ? <PlayIcon /> : <PauseIcon />}
        </QuickAction>
      </div>
    </div>
  );
}

/** A small icon button on a bot card. */
function QuickAction({
  label,
  disabled,
  onClick,
  children,
}: {
  readonly label: string;
  readonly disabled: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Button
      size="icon-sm"
      variant="outline"
      aria-label={label}
      title={label}
      disabled={disabled}
      className="bg-card"
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
    >
      {children}
    </Button>
  );
}

/** The run a card's bot is on right now: what woke it and how long it has been going. */
function ActiveRunPill({ run }: { readonly run: BotRun }) {
  const gt = useGT();
  const messages = useMessages();
  const nowMs = useNowSecond();
  const startedMs = Date.parse(run.startedAt);
  const label =
    run.status === "queued"
      ? gt("Getting ready…")
      : run.subject === null
        ? gt("Working…")
        : runSubjectLabel(run.subject, messages);
  return (
    <p className="flex min-w-0 items-center gap-2 rounded-xl bg-muted/60 px-2.5 py-1.5 text-xs text-muted-foreground">
      <span
        aria-hidden="true"
        className="size-1.5 shrink-0 rounded-full bg-primary motion-safe:visible-animate-pulse"
      />
      <span className="min-w-0 flex-1 truncate text-foreground">{label}</span>
      {Number.isFinite(startedMs) ? (
        <span className="shrink-0 tabular-nums">
          {formatDuration(Math.max(0, nowMs - startedMs))}
        </span>
      ) : null}
    </p>
  );
}

function NewBotCard({ onClick }: { readonly onClick: () => void }) {
  const gt = useGT();
  return (
    <button
      type="button"
      className="flex h-full min-h-36 w-full flex-col items-center justify-center gap-2 rounded-2xl border border-dashed p-4 text-sm text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={onClick}
    >
      <PlusIcon aria-hidden="true" className="size-5" />
      {gt("New knight")}
    </button>
  );
}

/** The questions bots are waiting on, across every bot, so they are answered first. */
function NeedsYouStrip({
  bots,
  summaries,
}: {
  readonly bots: ReadonlyArray<Bot>;
  readonly summaries: ReadonlyMap<string, BotSummary>;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const waiting: Array<{ readonly bot: Bot; readonly item: BotItem }> = [];
  for (const bot of bots) {
    for (const item of needsYouItems(summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY)) {
      waiting.push({ bot, item });
    }
  }
  if (waiting.length === 0) return null;
  return (
    <section className="space-y-2 rounded-2xl border border-warning/40 bg-warning/5 p-4">
      <h2 className="flex items-center gap-2 text-sm font-semibold">
        <BellRingIcon aria-hidden="true" className="size-4 text-warning-foreground" />
        {gt("Waiting on you")}
      </h2>
      <ul className="space-y-1">
        {waiting.map(({ bot, item }) => (
          <li key={item.id}>
            <button
              type="button"
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors hover:bg-warning/10"
              onClick={() =>
                void navigate({
                  to: "/bots",
                  search: { bot: bot.id, tab: "overview", item: item.id },
                })
              }
            >
              <BotKnight bot={bot} className="size-6" />
              <span className="shrink-0 font-medium">{bot.name}</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                {item.question?.ask ?? item.title}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Each unpaused bot's next scheduled run, soonest first, so you know what is about to happen. */
function ComingUpStrip({
  bots,
  summaries,
  nowMs,
}: {
  readonly bots: ReadonlyArray<Bot>;
  readonly summaries: ReadonlyMap<string, BotSummary>;
  readonly nowMs: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const upcoming = bots
    .flatMap((bot) => {
      if (bot.paused) return [];
      // One chip per bot, so a bot that wakes every few minutes can't fill the strip.
      const next = activeSchedules(summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY).find(
        (schedule) => schedule.task.nextRunAt !== undefined,
      );
      const nextRunAt = next?.task.nextRunAt;
      if (nextRunAt === undefined) return [];
      const atMs = Date.parse(nextRunAt);
      return Number.isFinite(atMs) ? [{ bot, nextRunAt, atMs }] : [];
    })
    .toSorted((a, b) => a.atMs - b.atMs)
    .slice(0, COMING_UP_LIMIT);
  if (upcoming.length === 0) return null;
  return (
    <section className="flex flex-wrap items-center gap-2">
      <h2 className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
        <CalendarClockIcon aria-hidden="true" className="size-3.5" />
        {gt("Coming up")}
      </h2>
      <ul className="flex min-w-0 flex-1 flex-wrap gap-2">
        {upcoming.map(({ bot, nextRunAt }) => (
          <li key={bot.id}>
            <button
              type="button"
              className="flex items-center gap-1.5 rounded-full border bg-card py-1 pr-2.5 pl-1 text-xs transition-colors hover:border-foreground/20 hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => void navigate({ to: "/bots", search: { bot: bot.id } })}
            >
              <BotKnight bot={bot} className="size-6" />
              <span className="max-w-32 truncate font-medium">{bot.name}</span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {nextRunLabel(nextRunAt, nowMs, messages)}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What an agent is, for someone who has never made one, with optional KingsCode defaults. */
function BotsIntro({ onNewBot }: { readonly onNewBot: (options?: NewBotOptions) => void }) {
  const gt = useGT();
  const [templates, setTemplates] = useState<ReadonlyArray<BotTemplate>>([]);
  const [showDefaults, setShowDefaults] = useState(false);

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- reads the starter gallery once for the empty home
  useEffect(() => {
    let active = true;
    listBotTemplates()
      .then((result) => {
        if (active) setTemplates(result);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  // Show everyday-friendly starters first (Personal & Planning before Coding & Releases).
  const featured = groupBotTemplates(templates)
    .flatMap((group) => group.templates)
    .slice(0, FEATURED_TEMPLATES);

  // In the same order as the visual walkthrough: when it wakes, what it does, how it updates you.
  const points = [
    {
      icon: CalendarClockIcon,
      title: gt("It works on its own"),
      body: gt("Pick a simple schedule, or ask it to step in whenever something changes."),
    },
    {
      icon: BriefcaseIcon,
      title: gt("Give it one job"),
      body: gt("Describe what you need in plain words. It keeps notes and gets smarter over time."),
    },
    {
      icon: BellRingIcon,
      title: gt("It checks in with you"),
      body: gt(
        "Stays quiet when everything's fine, and pings you when it's done or has a question.",
      ),
    },
  ];

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-3xl flex-col items-center gap-8 px-4 py-10 text-center sm:px-6">
        <div className="flex items-end gap-3" aria-hidden="true">
          <KnightFigure look={WELCOME_LOOK} className="size-40" />
        </div>
        <div className="space-y-2">
          <h2 className="text-2xl font-semibold tracking-tight">{gt("Meet your knights")}</h2>
          <p className="mx-auto max-w-md text-sm text-muted-foreground">
            {gt(
              "Create knights for the work you do, turn any SKILL.md into one, and give them files, images, links and folders.",
            )}
          </p>
        </div>
        <div className="w-full space-y-3 text-left">
          <BotPipelineStrip mode="demo" />
          <ul className="grid w-full gap-3 sm:grid-cols-3">
            {points.map((point) => (
              <li key={point.title} className="space-y-1.5 rounded-2xl border bg-card p-4">
                <point.icon aria-hidden="true" className="size-5 text-primary" />
                <p className="text-sm font-medium">{point.title}</p>
                <p className="text-xs text-muted-foreground">{point.body}</p>
              </li>
            ))}
          </ul>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-3">
          <Button size="lg" onClick={() => onNewBot()}>
            <PlusIcon className="size-4" />
            {gt("Create your first knight")}
          </Button>
          <Button size="lg" variant="outline" onClick={() => onNewBot({ mode: "skill" })}>
            <SparklesIcon className="size-4" />
            {gt("Convert from a Skill")}
          </Button>
        </div>
        {featured.length === 0 ? null : (
          <div className="w-full space-y-3 text-left">
            <button
              type="button"
              aria-expanded={showDefaults}
              className="flex w-full items-center justify-between rounded-xl border border-dashed border-border/80 px-3.5 py-2.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
              onClick={() => setShowDefaults((open) => !open)}
            >
              <span>{gt("Browse ready-made knights (optional)")}</span>
              <ChevronDownIcon
                className={cn("size-4 transition-transform", showDefaults && "rotate-180")}
              />
            </button>
            {showDefaults && (
              <div className="space-y-3">
                <p className="text-xs text-muted-foreground">
                  {gt(
                    "Ready-made by KingsCode. Pick one to start from, or create your own. You can change their look, skills and knowledge at any time.",
                  )}
                </p>
                <ul className="grid gap-2 sm:grid-cols-2">
                  {featured.map((template) => (
                    <li key={template.id}>
                      <StarterCard template={template} onPick={() => onNewBot(template.id)} />
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** One starter: its knight, its category and when it wakes. */
function StarterCard({
  template,
  onPick,
}: {
  readonly template: BotTemplate;
  readonly onPick: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <button
      type="button"
      className="flex h-full w-full items-start gap-3 rounded-xl border p-3 text-left transition-colors hover:border-foreground/20 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onClick={onPick}
    >
      <KnightPicture
        look={knightLookFor(template.id, template.summary, template.avatar.color)}
        className="size-14"
      />
      <span className="min-w-0 flex-1 space-y-1">
        <span className="flex items-center gap-2">
          <span className="min-w-0 truncate text-sm font-medium">{template.name}</span>
          {(template.skillNames?.length ?? 0) > 0 && (
            <Badge size="sm" variant="secondary" className="shrink-0">
              {gt("{count} playbooks", { count: template.skillNames?.length ?? 0 })}
            </Badge>
          )}
          <span className="shrink-0 rounded-full bg-muted px-1.5 py-px text-2xs text-muted-foreground">
            {templateCategoryLabel(template.category, messages)}
          </span>
        </span>
        <span className="line-clamp-2 block text-xs text-muted-foreground">{template.summary}</span>
        <span className="inline-flex items-center gap-1 rounded-full bg-muted/70 px-2 py-0.5 text-2xs text-muted-foreground">
          <CalendarClockIcon aria-hidden="true" className="size-3" />
          {template.wakesOn}
        </span>
      </span>
    </button>
  );
}
