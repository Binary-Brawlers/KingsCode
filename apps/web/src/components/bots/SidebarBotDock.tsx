/** A live avatar in the sidebar, with a badge only while a bot is busy or needs attention. */
import { useGT, useMessages } from "gt-react";

import { useLocation, useNavigate } from "@tanstack/react-router";
import { useBotDirectory } from "./BotDirectory";
import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "../ui/sidebar";
import { BotAvatar } from "./BotAvatar";
import { useShowSidebarBots } from "./kingsBotSettings";
import { KINGSBOT } from "./botAvatar.logic";
import {
  activeBotRun,
  botDock,
  botMood,
  botStatusLine,
  EMPTY_BOT_SUMMARY,
} from "./botStatus.logic";

export function SidebarBotDock({ onOpenBots }: { readonly onOpenBots: (botId?: string) => void }) {
  const gt = useGT();
  const messages = useMessages();
  const { bots, summaries, offline, nowMs } = useBotDirectory();
  const { lead, busy } = botDock(bots, summaries, nowMs);
  const mood = lead?.mood ?? "idle";
  const status = (entry: NonNullable<typeof lead>) =>
    botStatusLine(entry.bot, entry.summary, nowMs, messages);
  const label = offline
    ? gt("Bots offline")
    : !lead
      ? gt("Bots")
      : busy.length > 1
        ? gt("Bots: {count} busy", { count: busy.length })
        : gt("Bots: {bot} — {status}", { bot: lead.bot.name, status: status(lead) });
  const tooltip =
    offline || busy.length < 2
      ? label
      : busy.map((entry) => `${entry.bot.name} — ${status(entry)}`).join("\n");
  const queued = lead && mood === "working" && activeBotRun(lead.summary)?.status === "queued";
  return (
    <SidebarMenuItem className="shrink-0">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            aria-label={label}
            onClick={() => onOpenBots(!offline && busy.length === 1 ? lead?.bot.id : undefined)}
            size="icon"
            className="size-12"
          >
            <span className="relative inline-flex">
              <BotAvatar
                dock
                avatar={lead ? lead.bot.avatar : KINGSBOT}
                avatarKey={lead?.bot.id ?? "kingsbot"}
                size="md"
                className="size-12"
                mood={mood}
                activity={offline ? "Offline" : queued ? "Thinking" : undefined}
              />
              {!offline && busy.length > 0 && (
                <span
                  aria-hidden="true"
                  className={cn(
                    "absolute top-1 right-1 flex items-center justify-center rounded-full text-[9px] leading-none font-semibold text-white ring-2 ring-sidebar",
                    busy.length > 1 ? "h-3 min-w-3 px-0.5" : "size-2",
                    mood === "needs-you" || mood === "failing"
                      ? "bg-warning"
                      : "bg-primary motion-safe:visible-animate-pulse",
                  )}
                >
                  {busy.length > 1 ? busy.length : null}
                </span>
              )}
            </span>
          </SidebarMenuButton>
        }
        label={tooltip}
        className="whitespace-pre-line"
      />
    </SidebarMenuItem>
  );
}

/** The Bots page keeps its own switcher above Back, in place of the single dock button. */
export function SidebarBotList() {
  const { bots, summaries, nowMs, offline } = useBotDirectory();
  const selected = useLocation({ select: (location) => location.search.bot });
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const gt = useGT();
  const messages = useMessages();
  if (bots.length === 0) return null;
  return (
    <section className="min-w-0 border-y border-sidebar-border py-2">
      <h2 className="mb-1 px-2 text-xs font-medium text-muted-foreground">{gt("Bots")}</h2>
      <SidebarMenu className="max-h-[28dvh] overflow-y-auto">
        {bots.map((bot) => {
          const summary = summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY;
          const mood = botMood(bot, summary, nowMs);
          return (
            <SidebarMenuItem key={bot.id}>
              <SidebarMenuButton
                className="h-16 gap-2 px-2 py-1"
                isActive={selected === bot.id}
                aria-current={selected === bot.id ? "page" : undefined}
                onClick={() => {
                  if (isMobile) setOpenMobile(false);
                  void navigate({ to: "/bots", search: { bot: bot.id } });
                }}
              >
                <BotAvatar
                  dock
                  avatar={bot.avatar}
                  avatarKey={bot.id}
                  size="lg"
                  mood={mood}
                  activity={
                    offline
                      ? "Offline"
                      : mood === "working" && activeBotRun(summary)?.status === "queued"
                        ? "Thinking"
                        : undefined
                  }
                />
                <span className="min-w-0 text-left">
                  <span className="block truncate text-sm text-foreground">{bot.name}</span>
                  <span
                    className={cn(
                      "block truncate text-xs text-muted-foreground",
                      mood === "needs-you" && "text-warning-foreground",
                      mood === "failing" && "text-destructive",
                    )}
                  >
                    {offline ? gt("Offline") : botStatusLine(bot, summary, nowMs, messages)}
                  </span>
                </span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          );
        })}
      </SidebarMenu>
    </section>
  );
}

/** Three shortcuts below search, with busy bots and the latest result taking priority. */
export function SidebarBotRow() {
  const [show] = useShowSidebarBots();
  return show ? <BotShortcuts /> : null;
}

function BotShortcuts() {
  const { bots, summaries, nowMs, offline } = useBotDirectory();
  const { lead, busy } = botDock(bots, summaries, nowMs);
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const gt = useGT();
  const messages = useMessages();
  if (!lead) return null;
  const priority = busy.length ? busy.map((entry) => entry.bot) : [lead.bot];
  const row = [...new Set([...priority, ...bots])].slice(0, 3);
  return (
    <ul aria-label={gt("Bots")} className="grid grid-flow-col auto-cols-fr gap-1">
      {row.map((bot) => {
        const summary = summaries.get(bot.id) ?? EMPTY_BOT_SUMMARY;
        const mood = botMood(bot, summary, nowMs);
        const status = offline ? gt("Offline") : botStatusLine(bot, summary, nowMs, messages);
        const label = gt("{bot} — {status}", { bot: bot.name, status });
        return (
          <li key={bot.id} className="min-w-0">
            <SharedTooltipTrigger
              label={label}
              render={
                <button
                  type="button"
                  aria-label={label}
                  className="flex w-full flex-col items-center gap-1 rounded-md p-1 hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => {
                    if (isMobile) setOpenMobile(false);
                    void navigate({ to: "/bots", search: { bot: bot.id } });
                  }}
                />
              }
            >
              <span className="relative aspect-square w-full max-w-[72px]">
                <BotAvatar
                  avatar={bot.avatar}
                  avatarKey={bot.id}
                  mood={mood}
                  dock
                  className="absolute inset-0 size-full"
                  activity={offline ? "Offline" : undefined}
                />
              </span>
              <span className="w-full truncate text-center text-xs">{bot.name}</span>
            </SharedTooltipTrigger>
          </li>
        );
      })}
    </ul>
  );
}
