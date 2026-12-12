// Only device voices can receive reply text. The browser serializes queued utterances.
import { useCallback, useEffect, useRef, useState } from "react";
import { useGT } from "gt-react";
import { toastManager } from "../ui/toast";

export interface BotVoice {
  readonly voice: SpeechSynthesisVoice;
  readonly brief: boolean;
}

/** Leave technical blocks in chat and bound each utterance for system speech engines. */
export function spokenParts(reply: string, brief: boolean): string[] {
  const prose = reply
    .replace(/^[ \t]*(`{3,}|~{3,})[\s\S]*?(?:^[ \t]*\1[ \t]*$|(?![\s\S]))/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+|[`*_#>|]/g, " ")
    .replace(/^\s*[-+]\s+/gm, "")
    .replace(/\s+([.,!?])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  const parts: string[] = [];
  let remaining = prose;
  while (remaining) {
    const sample = remaining.slice(0, 240);
    const stop = sample.search(/[.!?](?:\s|$)/);
    const space = sample.lastIndexOf(" ");
    const end = stop >= 0 ? stop + 1 : remaining.length > 240 && space > 0 ? space : sample.length;
    parts.push(remaining.slice(0, end));
    if (brief) break;
    remaining = remaining.slice(end).trimStart();
  }
  return parts;
}

/** Speech is opt-in for this session, independent of whether a companion is open. */
export function useBotVoice() {
  const gt = useGT();
  const [settings, setSettings] = useState<ReadonlyMap<string, BotVoice>>(() => new Map());
  const [speaking, setSpeaking] = useState<string | null>(null);
  const pending = useRef(new Set<SpeechSynthesisUtterance>());
  const stop = useCallback(() => {
    if (!pending.current.size) return;
    pending.current.clear();
    window.speechSynthesis.cancel();
    setSpeaking(null);
  }, []);
  useEffect(() => stop, [stop]);

  const speak = useCallback(
    (botId: string, text: string) => {
      const config = settings.get(botId);
      if (!config?.voice.localService) return;
      const fail = () => {
        stop();
        toastManager.add({
          type: "error",
          title: gt("Couldn't play the bot's voice. Try another local voice."),
        });
      };
      try {
        for (const part of spokenParts(text, config.brief)) {
          const utterance = new SpeechSynthesisUtterance(part);
          utterance.voice = config.voice;
          utterance.lang = config.voice.lang;
          utterance.onstart = () => {
            if (pending.current.has(utterance)) setSpeaking(botId);
          };
          utterance.onend = () => {
            if (pending.current.delete(utterance)) setSpeaking(null);
          };
          utterance.onerror = () => {
            if (pending.current.has(utterance)) fail();
          };
          pending.current.add(utterance);
          window.speechSynthesis.speak(utterance);
        }
      } catch {
        fail();
      }
    },
    [gt, settings],
  );

  function configure(botId: string, value: BotVoice | null) {
    stop();
    const next = new Map(settings);
    if (value?.voice.localService) next.set(botId, value);
    else next.delete(botId);
    setSettings(next);
  }
  return { settings, configure, speak, speaking, stop };
}
