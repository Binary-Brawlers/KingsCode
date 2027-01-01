/**
 * The Knights page: who is at work, what they wait for, a place to give work, and each knight with
 * what it is doing. Before there are any knights, what one is and how to get one.
 */
import type { Bot, BotTemplate } from "@kingscode/protocol";
import { useNavigate } from "@tanstack/react-router";
import { invoke } from "@tauri-apps/api/core";
import { useGT } from "gt-react";
import { CaretDownIcon, PictureInPictureIcon, PlusIcon } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";

import { useBotDirectory } from "./BotDirectory";
import { isTauriRuntime } from "../../bridge/tauriNative";
import { Button } from "../ui/button";
import { KnightFigure } from "../knights/KnightFigure";
import { KnightsHall } from "../knights/KnightsHall";
import { knightTeams } from "../knights/knightTeams.logic";
import { KnightPicture } from "../knights/KnightPicture";
import { knightLookFor, WELCOME_LOOK } from "../knights/knightLook.logic";
import { desktopDrawsInSoftware } from "./softwareGraphics";
import { EMPTY_BOT_SUMMARY } from "./botStatus.logic";
import { groupBotTemplates } from "./botTemplates.logic";
import { GiveWork } from "./GiveWork";
import { KnightAttention } from "./KnightAttention";
import { KnightAssignmentsPanel } from "./KnightAssignmentsPanel";
import { KnightTeam } from "./KnightTeam";
import { listBotTemplates } from "./useBots";

/** How many starters the empty home offers. */
const FEATURED_TEMPLATES = 4;

/** How many messages between knights are listed before "Show all". */
const RECENT_MESSAGES = 5;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The knights at work, or a way back to them while they have a window of their own. The round
 * table is for knights that work together; without any work there is nothing to show.
 */
function Hall({ onOpen }: { readonly onOpen: (botId: string) => void }) {
  const gt = useGT();
  const { bots, summaries, companion, showCompanion } = useBotDirectory();
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const teams = useMemo(() => knightTeams(bots, summaries), [bots, summaries]);
  const team = teams.find((ids) => chosen !== null && ids.includes(chosen)) ?? teams[0];
  const nameOf = (id: string) => bots.find((bot) => bot.id === id)?.name ?? "";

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
  if (team === undefined) return null;
  return (
    <div className="relative">
      {teams.length > 1 ? (
        <div className="mb-2 flex flex-wrap gap-1" role="group" aria-label={gt("Work going on")}>
          {teams.map((ids) => (
            <Button
              key={ids.join()}
              size="sm"
              variant={ids === team ? "secondary" : "ghost"}
              aria-pressed={ids === team}
              onClick={() => setChosen(ids[0] ?? null)}
            >
              {ids.map(nameOf).join(", ")}
            </Button>
          ))}
        </div>
      ) : null}
      <KnightsHall
        key={team.length > 1 ? "table" : team[0]}
        team={team}
        className="h-[clamp(13rem,34vh,24rem)] w-full rounded-2xl bg-muted"
        onOpen={onOpen}
      />
      {isTauriRuntime() && showCompanion ? (
        <Button
          size="sm"
          className="absolute right-3 bottom-3 border-transparent bg-black/75 text-white shadow-none hover:bg-black/90 dark:bg-black/75 dark:hover:bg-black/90"
          onClick={() => void openWindow()}
        >
          <PictureInPictureIcon />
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
  /** Opens the New knight dialog, optionally at a template or directly in Skill import mode. */
  readonly onNewBot: (options?: NewBotOptions) => void;
}) {
  const { summaries, offline } = useBotDirectory();
  const navigate = useNavigate();
  const taskBox = useRef<HTMLTextAreaElement>(null);
  const [picked, setPicked] = useState<ReadonlyArray<string> | null>(null);
  if (bots.length === 0) return <BotsIntro onNewBot={onNewBot} />;
  const available = bots.filter((bot) => !bot.paused);
  const chosen = (picked ?? available.slice(0, 1).map((bot) => bot.id)).filter((id) =>
    available.some((bot) => bot.id === id),
  );
  const open = (botId: string) => void navigate({ to: "/bots", search: { bot: botId } });
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl space-y-5 px-4 py-5 sm:px-6">
        {desktopDrawsInSoftware() ? null : <Hall onOpen={open} />}
        <KnightAttention bots={bots} />
        {available.length === 0 ? null : (
          <GiveWork
            knights={available}
            chosen={chosen}
            onChoose={setPicked}
            offline={offline}
            showExamples={chosen.every(
              (id) => (summaries.get(id) ?? EMPTY_BOT_SUMMARY).runs.length === 0,
            )}
            textRef={taskBox}
          />
        )}
        <KnightAssignmentsPanel />
        <KnightTeam
          bots={bots}
          onGiveWork={(botId) => {
            setPicked([botId]);
            taskBox.current?.focus();
            taskBox.current?.scrollIntoView({ block: "center" });
          }}
        />
        <TableTalk />
      </div>
    </div>
  );
}

/** What knights told each other, for whoever wants to follow along. */
function TableTalk() {
  const gt = useGT();
  const { botMessages: messages } = useBotDirectory();
  const [all, setAll] = useState(false);
  if (messages.length === 0) return null;
  return (
    <details className="group/talk px-3 text-sm">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <CaretDownIcon
          aria-hidden="true"
          className="size-4 -rotate-90 transition-transform group-open/talk:rotate-0"
        />
        {gt("What knights told each other")}
      </summary>
      <ul className="mt-2 space-y-2 pl-5.5">
        {(all ? messages : messages.slice(0, RECENT_MESSAGES)).map((message) => (
          <li key={message.id}>
            <p>{gt("{from} to {to}", { from: message.fromBotName, to: message.toBotName })}</p>
            <p className="line-clamp-2 text-muted-foreground [overflow-wrap:anywhere]">
              {message.subject || message.body}
            </p>
          </li>
        ))}
      </ul>
      {messages.length > RECENT_MESSAGES ? (
        <Button size="sm" variant="ghost" className="mt-1 ml-3" onClick={() => setAll(!all)}>
          {all ? gt("Show less") : gt("Show all")}
        </Button>
      ) : null}
    </details>
  );
}

/** What a knight is, for someone who has never had one, and the shortest ways to get one. */
function BotsIntro({ onNewBot }: { readonly onNewBot: (options?: NewBotOptions) => void }) {
  const gt = useGT();
  const [templates, setTemplates] = useState<ReadonlyArray<BotTemplate>>([]);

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

  const featured = groupBotTemplates(templates)
    .flatMap((group) => group.templates)
    .slice(0, FEATURED_TEMPLATES);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex min-h-full w-full max-w-2xl flex-col items-center justify-center gap-6 px-4 py-10 text-center sm:px-6">
        <KnightFigure look={WELCOME_LOOK} className="size-52" />
        <div className="space-y-2">
          <h2 className="text-2xl font-medium tracking-tight text-balance">
            {gt("Get a knight to help you")}
          </h2>
          <p className="mx-auto max-w-md text-sm text-pretty text-muted-foreground">
            {gt(
              "A knight does one kind of work for you, such as reviewing pages or writing docs. Give it a task and it keeps going when you leave. It asks when it needs you.",
            )}
          </p>
        </div>
        <Button size="lg" onClick={() => onNewBot()}>
          <PlusIcon className="size-4" />
          {gt("Create a knight")}
        </Button>
        {featured.length === 0 ? null : (
          <div className="mt-4 w-full space-y-2 text-left">
            <h3 className="px-3 text-sm text-muted-foreground">
              {gt("Or start with one of these")}
            </h3>
            <ul className="grid gap-1 sm:grid-cols-2">
              {featured.map((template) => (
                <li key={template.id}>
                  <button
                    type="button"
                    className="flex h-full w-full items-center gap-3 rounded-2xl p-3 text-left transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => onNewBot(template.id)}
                  >
                    <KnightPicture
                      look={knightLookFor(template.id, template.summary, template.avatar.color)}
                      className="size-14"
                    />
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium">{template.name}</span>
                      <span className="line-clamp-2 block text-xs text-muted-foreground">
                        {template.summary}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        <button
          type="button"
          className="rounded text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => onNewBot({ mode: "skill" })}
        >
          {gt("Create one from a skill file")}
        </button>
      </div>
    </div>
  );
}
