import { isKingsCodeDaemonActive } from "@kingscode/client/daemonBootstrap";
import { Link } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { BotKnight } from "../knights/BotKnight";
import { BotCompanionControls } from "../bots/BotCompanionControls";
import { useBotDirectory } from "../bots/BotDirectory";
import { BOT_SETUP_SECTIONS, BotSetupSections } from "../bots/BotSetupSections";
import { useKingsBotMotion, useShowSidebarBots } from "../bots/kingsBotSettings";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const MOTION_LABELS = {
  system: msg("System"),
  full: msg("Full"),
  gentle: msg("Gentle"),
  reduced: msg("Reduced"),
};

export function BotsSettingsPanel() {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const [showBots, setShowBots] = useShowSidebarBots();
  const [motion, setMotion] = useKingsBotMotion();
  const sidebar = setting("sidebar-bots");
  const animation = setting("bot-motion");

  return (
    <SettingsPageContainer showScope={false}>
      <SettingsSection title={gt("On this device")}>
        <SettingsRow
          {...sidebar}
          description={gt(
            "Show up to three knight shortcuts below search in the sidebar. The Knights button stays available.",
          )}
          control={
            <Switch aria-label={sidebar.title} checked={showBots} onCheckedChange={setShowBots} />
          }
        />
        <SettingsRow
          {...animation}
          description={gt(
            "Choose how knights and KingsBot move. System follows your device’s motion preference.",
          )}
          control={
            <Select
              value={motion}
              onValueChange={(value) => {
                if (value) setMotion(value);
              }}
            >
              <SelectTrigger aria-label={animation.title}>
                <SelectValue>{messages(MOTION_LABELS[motion])}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {Object.entries(MOTION_LABELS).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {messages(label)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>
      <IndividualBotSettings />
    </SettingsPageContainer>
  );
}

function IndividualBotSettings() {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const { bots, loaded, error, offline } = useBotDirectory();
  const [botId, setBotId] = useState<string | null>(null);
  const [section, setSection] =
    useState<(typeof BOT_SETUP_SECTIONS)[number]["id"]>("notifications");
  const bot = bots.find((candidate) => candidate.id === botId) ?? bots[0];
  const active = isKingsCodeDaemonActive();
  const status = !active
    ? gt("Knights run in the KingsCode app.")
    : (error ??
      (offline
        ? gt("Knights offline")
        : !loaded
          ? gt("Loading knights…")
          : !bot
            ? gt("Create a knight to configure its notifications, voice, and schedule.")
            : null));

  return (
    <>
      <SettingsSection
        {...setting("bot-settings")}
        headerAction={
          active && (
            <Button size="sm" variant="ghost" render={<Link to="/bots" search={{}} />}>
              {gt("Open Knights")}
            </Button>
          )
        }
      >
        {status !== null || !bot ? (
          <p
            className="px-3 py-3 text-sm text-muted-foreground sm:px-4"
            role={error ? "alert" : "status"}
          >
            {status}
          </p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 px-3 py-3 sm:px-4">
              <BotKnight bot={bot} className="size-12" />
              <Select value={bot.id} onValueChange={setBotId}>
                <SelectTrigger aria-label={gt("Knight")} className="min-w-0 flex-1 sm:max-w-64">
                  <SelectValue>{bot.name}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {bots.map((candidate) => (
                    <SelectItem key={candidate.id} value={candidate.id}>
                      {candidate.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <BotCompanionControls key={bot.id} selected={bot} />
            </div>
            <div
              role="group"
              aria-label={gt("Setup sections")}
              className="flex flex-wrap gap-1 px-3 py-2 sm:px-4"
            >
              {BOT_SETUP_SECTIONS.map(({ id, label }) => (
                <Button
                  key={id}
                  size="sm"
                  variant={section === id ? "secondary" : "ghost-muted"}
                  aria-pressed={section === id}
                  onClick={() => setSection(id)}
                >
                  {messages(label)}
                </Button>
              ))}
            </div>
          </>
        )}
      </SettingsSection>
      {bot && status === null && (
        <BotSetupSections key={bot.id} bot={bot} bots={bots} section={section} />
      )}
    </>
  );
}
