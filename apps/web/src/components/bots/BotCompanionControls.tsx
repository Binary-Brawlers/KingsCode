// Open a display for this bot or the whole team, and opt in to local speech per bot.
import type { Bot } from "@kingscode/protocol";
import { invoke } from "@tauri-apps/api/core";
import { availableMonitors, type Monitor } from "@tauri-apps/api/window";
import { useGT } from "gt-react";
import { MonitorIcon, Volume2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import { isTauriRuntime } from "../../bridge/tauriNative";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { useBotDirectory } from "./BotDirectory";

function localVoices() {
  return window.speechSynthesis?.getVoices().filter((voice) => voice.localService) ?? [];
}

/** The Bots header opens a team display, or a solo display from a bot's detail page. */
export function BotCompanionControls({ selected }: { readonly selected: Bot | null }) {
  const gt = useGT();
  const { bots, voice, showCompanion } = useBotDirectory();
  const [open, setOpen] = useState(false);
  const [monitors, setMonitors] = useState<Monitor[]>([]);
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [botId, setBotId] = useState(selected?.id);
  const bot = bots.find((candidate) => candidate.id === botId) ?? bots[0];
  const desktop = isTauriRuntime() && typeof BroadcastChannel !== "undefined";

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
          if (active) setError(gt("Couldn't list displays. You can still open a window."));
        });
    }
    return () => {
      active = false;
      window.speechSynthesis?.removeEventListener("voiceschanged", refresh);
    };
  }, [open, desktop, gt]);

  if (!bot || !voice || !showCompanion) return null;
  const config = voice.settings.get(bot.id);
  const label = desktop ? gt("Companion") : gt("Voice");

  async function display(monitorIndex: number | null) {
    setOpening(true);
    try {
      await invoke("open_bot_companion", { monitorIndex });
      showCompanion?.(selected?.id ?? null);
      setOpen(false);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setOpening(false);
    }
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
        {desktop ? <MonitorIcon /> : <Volume2Icon />}
        <span className="hidden sm:inline">{label}</span>
      </PopoverTrigger>
      <PopoverPopup width="md" align="end">
        <div className="grid gap-3">
          {desktop && (
            <>
              <PopoverTitle className="truncate">
                {selected ? gt("Show {name}", { name: selected.name }) : gt("Show all bots")}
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
                      {gt("Fullscreen on display {number}", { number: index + 1 })} ·{" "}
                      {monitor.name ?? `${monitor.size.width}×${monitor.size.height}`}
                    </span>
                  </Button>
                ))}
                {error && (
                  <p role="alert" className="text-xs text-destructive">
                    {error}
                  </p>
                )}
              </div>
              <hr />
            </>
          )}
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold">{gt("Spoken replies")}</h3>
            {voice.settings.size > 0 && (
              <Button size="xs" variant="ghost" onClick={voice.stop}>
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
              <SelectTrigger aria-label={gt("Bot")}>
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
          <Select
            value={config?.voice.voiceURI ?? ""}
            onValueChange={(value) => {
              const choice = voices.find((candidate) => candidate.voiceURI === value);
              voice.configure(
                bot.id,
                choice ? { voice: choice, brief: config?.brief ?? true } : null,
              );
            }}
          >
            <SelectTrigger aria-label={gt("Local voice")} disabled={!voices.length && !config}>
              <SelectValue>{config?.voice.name ?? gt("Off")}</SelectValue>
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
          <p className="text-xs text-muted-foreground">
            {voices.length
              ? gt("A local voice reads new replies from {name} aloud for this session.", {
                  name: bot.name,
                })
              : gt("No local voices available. Check your system speech settings.")}
          </p>
          {config && (
            <>
              <label className="flex items-center justify-between text-sm">
                {gt("First sentence only")}
                <Switch
                  checked={config.brief}
                  onCheckedChange={(brief) => voice.configure(bot.id, { ...config, brief })}
                />
              </label>
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  voice.speak(
                    bot.id,
                    gt("Hi, I'm {name} and I'm ready to help.", { name: bot.name }),
                  )
                }
              >
                <Volume2Icon />
                {gt("Preview voice")}
              </Button>
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
