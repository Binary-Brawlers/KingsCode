/**
 * Knights: helpers with one job each. The page opens on everybody and what they are doing; a
 * knight opens on its work, with its chat and its settings one tab away.
 */
import type { Bot } from "@kingscode/protocol";
import { ThreadId } from "@kingscode/contracts";
import { scopeThreadRef } from "@kingscode/client-runtime/environment";
import { deriveThreadStructureRuntime } from "@kingscode/client-runtime/state/thread-execution";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useQuietThreadProjection } from "../../state/entities";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { PlusIcon } from "@phosphor-icons/react";
import { useMemo, useState } from "react";

import { isKingsCodeDaemonActive } from "@kingscode/client/daemonBootstrap";
import { isElectron } from "~/env";
import { useBotDirectory } from "./BotDirectory";
import { cn } from "../../lib/utils";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { KnightFigure } from "../knights/KnightFigure";
import { knightLook } from "../knights/knightLook.logic";
import { useKnightLive } from "../knights/useKnightLive";
import { BotCompanionControls } from "./BotCompanionControls";
import { BotChatTab } from "./BotChatTab";
import type { BotAvatarReaction } from "./botAvatar.logic";
import { BotOverviewTab } from "./BotOverviewTab";
import { BotsHome } from "./BotsHome";
import type { KingsBotActivity } from "./kingsBot.logic";
import { knightWaits } from "./KnightAttention";
import { KnightEditor } from "./KnightEditor";
import { KnightMenu, TONES, useKnightAction, useKnightDesk } from "./KnightTeam";
import { NewBotDialog } from "./NewBotDialog";
import { useBotSummary } from "./useBotSummary";
import { setBotPaused } from "./useBots";

export type BotTab = "overview" | "chat" | "setup";

export interface BotsSearch {
  readonly bot?: string;
  readonly tab?: BotTab;
  readonly chat?: string;
  readonly item?: string;
  /** A Setup section to scroll to. */
  readonly section?: string;
}

export function BotsPage() {
  const search = useSearch({ from: "/_chat/bots" });
  const navigate = useNavigate();
  const gt = useGT();
  const { bots, loaded, error } = useBotDirectory();
  const daemonActive = isKingsCodeDaemonActive();
  const [newBot, setNewBot] = useState<{
    readonly templateId?: string;
    readonly mode?: "pick" | "skill";
  } | null>(null);
  const selected =
    search.bot === undefined ? null : (bots.find((bot) => bot.id === search.bot) ?? null);

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 flex-1 flex-col">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt("Knights breadcrumb")}>
            {selected === null ? (
              <WorkspaceBreadcrumbItem current>
                <h1 className="truncate">
                  <T>Knights</T>
                </h1>
              </WorkspaceBreadcrumbItem>
            ) : (
              <>
                <WorkspaceBreadcrumbItem>
                  <button
                    type="button"
                    className="truncate hover:text-foreground"
                    onClick={() => void navigate({ to: "/bots", search: {} })}
                  >
                    {gt("Knights")}
                  </button>
                </WorkspaceBreadcrumbItem>
                <WorkspaceBreadcrumbItem current>
                  <h1 className="truncate">{selected.name}</h1>
                </WorkspaceBreadcrumbItem>
              </>
            )}
          </WorkspaceBreadcrumb>
          <div className="min-w-0 flex-1" />
          {daemonActive && bots.length > 0 && (
            <BotCompanionControls key={selected?.id} selected={selected} />
          )}
          {selected === null && daemonActive && bots.length > 0 ? (
            <Button size="sm" variant="outline" onClick={() => setNewBot({})}>
              <PlusIcon className="size-3.5" />
              {gt("New knight")}
            </Button>
          ) : null}
        </WorkspacePageHeader>
        {!daemonActive ? (
          <p className="p-6 text-sm text-muted-foreground">
            {gt("Knights run in the KingsCode app.")}
          </p>
        ) : error !== null ? (
          <p role="alert" className="p-6 text-sm text-destructive">
            {error}
          </p>
        ) : !loaded ? (
          <p className="p-6 text-sm text-muted-foreground" role="status">
            {gt("Loading knights…")}
          </p>
        ) : selected === null ? (
          <BotsHome
            bots={bots}
            onNewBot={(options) =>
              setNewBot(
                typeof options === "string"
                  ? { templateId: options }
                  : options === undefined
                    ? {}
                    : options,
              )
            }
          />
        ) : (
          <BotDetail key={selected.id} bot={selected} bots={bots} />
        )}
      </div>
      <NewBotDialog
        open={newBot !== null}
        {...(newBot?.templateId === undefined ? {} : { initialTemplateId: newBot.templateId })}
        {...(newBot?.mode === undefined ? {} : { initialMode: newBot.mode })}
        onOpenChange={(open) => {
          if (!open) setNewBot(null);
        }}
      />
    </SidebarInset>
  );
}

/** One knight: who it is and what it does now, its work, its chat and its settings. */
function BotDetail({ bot, bots }: { readonly bot: Bot; readonly bots: ReadonlyArray<Bot> }) {
  const gt = useGT();
  const search = useSearch({ from: "/_chat/bots" });
  const navigate = useNavigate();
  const { offline } = useBotDirectory();
  const { summary } = useBotSummary(bot.id, bots);
  const desk = useKnightDesk(bot);
  const { act, busy, error } = useKnightAction();
  const [reaction, setReaction] = useState<BotAvatarReaction>("none");
  const tab: BotTab = search.tab ?? "overview";
  const environmentId = usePrimaryEnvironmentId();
  const chat = tab === "chat" ? (search.chat ?? bot.homeThreadId) : null;
  const projection = useQuietThreadProjection(
    chat && environmentId ? scopeThreadRef(environmentId, ThreadId.make(chat)) : null,
  )?.projection;
  const runtime = projection && deriveThreadStructureRuntime(projection);
  const speaking =
    runtime?.activeRunId &&
    projection?.turnItems.some(
      (item) =>
        item.runId === runtime.activeRunId && item.type === "assistant_message" && item.streaming,
    );
  const activity = offline
    ? "Offline"
    : bot.paused
      ? undefined
      : runtime?.status === "waiting"
        ? "Listening"
        : speaking
          ? "Speaking"
          : runtime?.activeRunId
            ? "Thinking"
            : undefined;
  const waits = knightWaits(summary);

  const select = (next: BotTab) => {
    setReaction("none");
    void navigate({ to: "/bots", search: { bot: bot.id, tab: next } });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* The edit screen has the knight, its name and its buttons itself. */}
      {tab === "setup" ? null : (
        <div className="mx-auto flex w-full max-w-3xl items-center gap-4 px-4 pt-4 sm:px-6">
          <AgentKnight bot={bot} activity={activity} reaction={reaction} />
          <div className="min-w-0 flex-1 space-y-1">
            <h2 className="truncate text-xl font-medium">{bot.name}</h2>
            <p className="line-clamp-2 text-sm text-muted-foreground">{bot.purpose}</p>
            <p className={cn("line-clamp-2 text-sm", TONES[desk.tone])}>
              {offline
                ? gt("Offline")
                : desk.about === null
                  ? desk.doing
                  : gt("{doing}: {about}", { doing: desk.doing, about: desk.about })}
            </p>
            {error === null ? null : (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
          </div>
          {bot.paused ? (
            <Button
              size="sm"
              disabled={busy || offline}
              onPointerEnter={() => setReaction("eager")}
              onPointerLeave={() => setReaction("none")}
              onClick={() => {
                setReaction("none");
                act(() => setBotPaused(bot.id, false));
              }}
            >
              {gt("Resume")}
            </Button>
          ) : null}
          <KnightMenu bot={bot} act={act} busy={busy} />
        </div>
      )}
      <div
        className={cn(
          "mx-auto w-full px-4 pt-3 pb-2 sm:px-6",
          tab === "setup" ? "max-w-5xl" : "max-w-3xl",
        )}
      >
        <ToggleGroup
          aria-label={gt("Knight sections")}
          variant="segmented"
          value={[tab]}
          onValueChange={(next) => {
            const chosen = next[0];
            if (chosen === "overview" || chosen === "chat" || chosen === "setup") select(chosen);
          }}
        >
          <Toggle value="overview">
            {gt("Work")}
            {waits && tab !== "overview" ? (
              <span className="size-2 rounded-full bg-warning">
                <span className="sr-only">{gt("Needs you")}</span>
              </span>
            ) : null}
          </Toggle>
          <Toggle value="chat">{gt("Chat")}</Toggle>
          <Toggle value="setup">{gt("Settings")}</Toggle>
        </ToggleGroup>
      </div>
      {tab === "overview" ? (
        <BotOverviewTab bot={bot} bots={bots} summary={summary} />
      ) : tab === "chat" ? (
        <BotChatTab bot={bot} />
      ) : (
        <KnightEditor
          bot={bot}
          bots={bots}
          summary={summary}
          section={search.section}
          reaction={reaction}
          onReaction={setReaction}
        />
      )}
    </div>
  );
}

/** The agent's knight, alive and doing what the agent is doing. */
function AgentKnight({
  bot,
  activity,
  reaction,
}: {
  readonly bot: Bot;
  /** What happens in the open chat, for when no run of its own is going. */
  readonly activity: KingsBotActivity | undefined;
  readonly reaction: BotAvatarReaction;
}) {
  const { state: run, writtenLength } = useKnightLive(bot);
  const state = useMemo(
    () => (activity && run.activity === "Idle" ? { ...run, activity } : run),
    [run, activity],
  );
  const { avatar, id, purpose } = bot;
  const look = useMemo(() => knightLook({ avatar, id, purpose }), [avatar, id, purpose]);
  return (
    <KnightFigure
      look={look}
      state={state}
      reaction={reaction}
      writtenLength={writtenLength}
      className="size-28"
    />
  );
}
