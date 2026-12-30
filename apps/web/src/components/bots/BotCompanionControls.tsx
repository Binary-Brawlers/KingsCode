// Open a display for this bot or the whole team, and opt in to local speech per bot.
import type { Bot } from "@kingscode/protocol";
import { invoke } from "@tauri-apps/api/core";
import { availableMonitors, type Monitor } from "@tauri-apps/api/window";
import { useGT } from "gt-react";
import { MonitorIcon, PawPrintIcon, SpeakerHighIcon, SquareIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";

import { isTauriRuntime } from "../../bridge/tauriNative";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { PocketVoicePack } from "./PocketVoicePack";
import { useBotDirectory } from "./BotDirectory";

function localVoices() {
  return window.speechSynthesis?.getVoices().filter((voice) => voice.localService) ?? [];
}

/** The Bots header opens a team display, or a solo display from a bot's detail page. */
export function BotCompanionControls({ selected }: { readonly selected: Bot | null }) {
  const gt = useGT();
  const {
    bots,
    voice,
    showCompanion,
    autoFloat,
    setAutoFloat,
    pinnedBotIds,
    togglePinAgent,
    zenMode,
    setZenMode,
  } = useBotDirectory();
  const [open, setOpen] = useState(false);
  const [monitors, setMonitors] = useState<Monitor[]>([]);
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [botId, setBotId] = useState(selected?.id);
  const bot = bots.find((candidate) => candidate.id === botId) ?? bots[0];
  const desktop = isTauriRuntime() && typeof BroadcastChannel !== "undefined";

  const monitorError = gt("Couldn't list displays. You can still open a window.");
  useEffect(() => {
    if (!open) return;
    let active = true;
    const refresh = () => setVoices(localVoices());
    refresh();
    window.speechSynthesis?.addEventListener("voiceschanged", refresh);
    if (desktop) {
      void availableMonitors()
        .then((list) => {
          if (active) setMonitors(list);
        })
        .catch(() => {
          if (active) setError(monitorError);
        });
    }
    return () => {
      active = false;
      window.speechSynthesis?.removeEventListener("voiceschanged", refresh);
    };
  }, [open, desktop, monitorError]);

  if (!bot || !voice || !showCompanion) return null;
  const config = voice.settings.get(bot.id);
  const label = desktop ? gt("Desktop and voice") : gt("Voice");

  async function display(monitorIndex: number | null) {
    setOpening(true);
    try {
      await invoke("open_bot_companion", { monitorIndex });
      showCompanion?.(selected?.id ?? null);
      setOpen(false);
    } catch (reason) {
      setError(String(reason));
    }
    setOpening(false);
  }

  return (
    <Popover
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        setError(null);
        setMonitors([]);
      }}
    >
      <PopoverTrigger render={<Button size="sm" variant="ghost" aria-label={label} />}>
        {desktop ? <MonitorIcon /> : <SpeakerHighIcon />}
        <span className="hidden sm:inline">{label}</span>
      </PopoverTrigger>
      <PopoverPopup width="lg" align="end">
        <div className="grid gap-3">
          {desktop && (
            <>
              <PopoverTitle className="truncate">
                {selected ? gt("Show {name}", { name: selected.name }) : gt("Show all knights")}
              </PopoverTitle>
              <div className="grid gap-1">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={opening}
                  onClick={() => void display(null)}
                >
                  {gt("Open in a window")}
                </Button>
                {monitors.map((monitor, index) => (
                  <Button
                    key={index}
                    size="sm"
                    variant="ghost"
                    className="justify-start"
                    disabled={opening}
                    onClick={() => void display(index)}
                  >
                    <MonitorIcon />
                    <span className="truncate">
                      {monitors.length > 1
                        ? gt("Full screen on display {number}", { number: index + 1 })
                        : gt("Full screen")}
                    </span>
                  </Button>
                ))}
                {error && (
                  <p role="alert" className="text-xs text-destructive">
                    {error}
                  </p>
                )}
              </div>
              {setAutoFloat && (
                <label className="flex items-center justify-between gap-3 rounded-lg px-2 py-1.5 text-xs">
                  <span>{gt("Show working knights on the desktop")}</span>
                  <Switch
                    checked={autoFloat}
                    onCheckedChange={(checked) => setAutoFloat(checked)}
                  />
                </label>
              )}
              {togglePinAgent && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="justify-start"
                  aria-pressed={pinnedBotIds.includes(bot.id)}
                  onClick={() => togglePinAgent(bot.id)}
                >
                  <PawPrintIcon />
                  <span className="truncate">
                    {pinnedBotIds.includes(bot.id)
                      ? gt("Take {name} off the desktop", { name: bot.name })
                      : gt("Keep {name} on the desktop", { name: bot.name })}
                  </span>
                </Button>
              )}
              {setZenMode && (pinnedBotIds.length > 0 || autoFloat) && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="justify-start"
                  aria-pressed={zenMode}
                  onClick={() => setZenMode(!zenMode)}
                >
                  <span className="truncate">
                    {zenMode
                      ? gt("Show knights on the desktop")
                      : gt("Hide knights on the desktop")}
                  </span>
                </Button>
              )}
              <hr />
            </>
          )}
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold">{gt("Spoken replies")}</h3>
            {voice.busy && (
              <Button size="xs" variant="ghost" onClick={voice.stop}>
                <SquareIcon />
                {gt("Stop playback")}
              </Button>
            )}
          </div>
          {!selected && bots.length > 1 && (
            <Select
              value={bot.id}
              onValueChange={(value) => {
                if (value) setBotId(value);
              }}
            >
              <SelectTrigger aria-label={gt("Knight")}>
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
          )}
          {desktop && <PocketVoicePack voice={voice} botId={bot.id} />}
          {config?.voice !== "pocket" && (voices.length > 0 || config) && (
            <Select
              value={config?.voice.voiceURI ?? ""}
              onValueChange={(value) => {
                const choice = voices.find((candidate) => candidate.voiceURI === value);
                voice.configure(
                  bot.id,
                  choice
                    ? { voice: choice, brief: config?.brief ?? true, volume: config?.volume ?? 1 }
                    : null,
                );
              }}
            >
              <SelectTrigger aria-label={gt("System voice")}>
                <SelectValue>{config?.voice.name ?? gt("System voice · Off")}</SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                <SelectItem value="">{gt("Off")}</SelectItem>
                {voices.map((choice) => (
                  <SelectItem key={choice.voiceURI} value={choice.voiceURI}>
                    {choice.name} · {choice.lang}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          )}
          {!desktop && !voices.length && (
            <p className="text-xs text-muted-foreground">
              {gt("No local voices available. Check your system speech settings.")}
            </p>
          )}
          {config && (
            <>
              <p className="text-xs text-muted-foreground">
                {gt("Reading new replies from {name} for this session.", { name: bot.name })}
              </p>
              <label className="flex items-center justify-between text-sm">
                {gt("First sentence only")}
                <Switch
                  checked={config.brief}
                  onCheckedChange={(brief) => voice.configure(bot.id, { ...config, brief })}
                />
              </label>
              <label className="flex items-center gap-3 text-sm">
                {gt("Volume")}
                <input
                  type="range"
                  min="0"
                  max="100"
                  aria-label={gt("Volume")}
                  className="min-w-0 flex-1 accent-primary"
                  value={Math.round(config.volume * 100)}
                  onChange={(event) =>
                    voice.configure(bot.id, {
                      ...config,
                      volume: event.currentTarget.valueAsNumber / 100,
                    })
                  }
                />
                <span className="w-10 text-right text-xs tabular-nums">
                  {Math.round(config.volume * 100)}%
                </span>
              </label>
              <Button
                size="sm"
                variant="outline"
                aria-label={gt("Preview voice")}
                disabled={voice.busy}
                onClick={() =>
                  voice.preview(
                    bot.id,
                    gt("Hi, I'm {name} and I'm ready to help.", { name: bot.name }),
                  )
                }
              >
                <SpeakerHighIcon />
                <span role="status">
                  {voice.preparing === bot.id
                    ? gt("Preparing voice…")
                    : voice.speaking === bot.id
                      ? gt("Speaking…")
                      : gt("Preview voice")}
                </span>
              </Button>
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
