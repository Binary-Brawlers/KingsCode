import { randomUUID } from "../../lib/utils";
// System speech and offline Pocket TTS share one playback queue across bots.
import { invoke } from "@tauri-apps/api/core";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useGT } from "gt-react";
import { toastManager } from "../ui/toast";

export interface BotVoice {
  readonly voice: SpeechSynthesisVoice | "pocket";
  readonly volume: number;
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

interface SpeechPart extends BotVoice {
  botId: string;
  text: string;
  cancel?: () => void;
  samples?: Promise<ArrayBuffer | null>;
  gain?: GainNode;
}

/** Keep at most one request ahead of playback. Stop invalidates both parts together. */
async function preparePocket(part: SpeechPart) {
  const requestId = randomUUID();
  part.cancel = () => {
    void invoke("pocket_stop", { requestId }).catch(() => {});
  };
  try {
    return await invoke<ArrayBuffer>("pocket_synthesize", { text: part.text, requestId });
  } catch {
    // Report failures when this part reaches the front, unless the user stopped it.
    return null;
  } finally {
    delete part.cancel;
  }
}

/** Speech is opt-in for this session, independent of whether a companion is open. */
export function useBotVoice() {
  const gt = useGT();
  const [settings, setSettings] = useState<ReadonlyMap<string, BotVoice>>(() => new Map());
  const currentSettings = useRef(settings);
  const [speaking, setSpeaking] = useState<string | null>(null);
  const [preparing, setPreparing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const queue = useRef<SpeechPart[]>([]);
  const audio = useRef<AudioContext | null>(null);

  const stop = useCallback(() => {
    const [active, next] = queue.current;
    // Invalidate callbacks before cancel, which can synchronously fire an error or end.
    queue.current = [];
    setBusy(false);
    setSpeaking(null);
    setPreparing(null);
    active?.cancel?.();
    next?.cancel?.();
  }, []);

  useEffect(() => {
    function resumeAudio() {
      const context = audio.current;
      if (context?.state === "suspended") void context.resume().catch(() => {});
    }
    window.addEventListener("click", resumeAudio, true);
    return () => {
      window.removeEventListener("click", resumeAudio, true);
      stop();
      void audio.current?.close().catch(() => {});
      audio.current = null;
    };
  }, [stop]);

  const speak = useCallback(
    (botId: string, reply: string) => {
      const config = currentSettings.current.get(botId);
      if (!config) return;
      const parts = spokenParts(reply, config.brief);
      if (!parts.length) return;
      const wasIdle = !queue.current.length;
      for (const text of parts) queue.current.push({ ...config, botId, text });
      if (!wasIdle) return;
      setBusy(true);

      async function playNext() {
        const part = queue.current[0];
        if (!part) {
          setBusy(false);
          return;
        }
        const isCurrent = () => queue.current[0] === part;
        const finish = (failed = false) => {
          if (!isCurrent()) return;
          queue.current.shift();
          setSpeaking(null);
          setPreparing(null);
          if (failed) {
            toastManager.add({
              type: "error",
              title:
                part.voice === "pocket"
                  ? gt("Couldn't play Pocket TTS. Check the offline voice or try a system voice.")
                  : gt("Couldn't play the knight's voice. Try another local voice."),
            });
          }
          void playNext();
        };

        try {
          if (part.voice !== "pocket") {
            const utterance = new SpeechSynthesisUtterance(part.text);
            utterance.voice = part.voice;
            utterance.lang = part.voice.lang;
            utterance.volume = currentSettings.current.get(part.botId)?.volume ?? part.volume;
            utterance.onstart = () => {
              if (isCurrent()) setSpeaking(part.botId);
            };
            utterance.onend = () => finish();
            utterance.onerror = () => finish(true);
            part.cancel = () => window.speechSynthesis.cancel();
            window.speechSynthesis.speak(utterance);
            return;
          }

          // React Compiler can't lower `??=` or `throw` inside try, so failures call finish directly.
          if (!audio.current) audio.current = new AudioContext();
          const context = audio.current;
          setPreparing(part.botId);
          const bytes = await (part.samples ?? preparePocket(part));
          if (!isCurrent()) return;
          if (!bytes) {
            finish(true);
            return;
          }
          if (context.state === "suspended") await context.resume();
          if (!isCurrent()) return;
          setPreparing(null);

          const samples = new DataView(bytes);
          if (!bytes.byteLength || bytes.byteLength % 4) {
            finish(true);
            return;
          }
          const buffer = context.createBuffer(1, bytes.byteLength / 4, 24000);
          const channel = buffer.getChannelData(0);
          for (let i = 0; i < channel.length; i++) {
            channel[i] = samples.getFloat32(i * 4, true);
          }
          const source = context.createBufferSource();
          source.buffer = buffer;
          const gain = context.createGain();
          part.gain = gain;
          gain.gain.value = currentSettings.current.get(part.botId)?.volume ?? part.volume;
          source.connect(gain);
          gain.connect(context.destination);
          source.onended = () => finish();
          source.start();
          part.cancel = () => source.stop();
          const next = queue.current[1];
          if (next?.voice === "pocket") next.samples = preparePocket(next);
          setSpeaking(part.botId);
        } catch {
          finish(true);
        }
      }
      void playNext();
    },
    [gt],
  );

  function configure(botId: string, value: BotVoice | Pick<BotVoice, "voice" | "brief"> | null) {
    const next = new Map(currentSettings.current);
    const previous = next.get(botId);
    if (previous && (previous.voice !== value?.voice || previous.brief !== value?.brief)) stop();
    if (value && (value.voice === "pocket" || value.voice.localService)) {
      const volume = "volume" in value && Number.isFinite(value.volume) ? value.volume : 1;
      const level = Math.min(1, Math.max(0, volume));
      next.set(botId, { ...value, volume: level });
      const active = queue.current[0];
      if (active?.botId === botId && active.gain) active.gain.gain.value = level;
      if (value.voice === "pocket") {
        // Use the enabling gesture before asynchronous native synthesis loses activation.
        try {
          if (!audio.current) audio.current = new AudioContext();
          const context = audio.current;
          if (context.state === "suspended") void context.resume().catch(() => {});
        } catch {
          toastManager.add({ type: "error", title: gt("Couldn't start audio for Pocket TTS.") });
          return;
        }
      }
    } else next.delete(botId);
    currentSettings.current = next;
    setSettings(next);
  }

  function preview(botId: string, text: string) {
    stop();
    speak(botId, text);
  }

  function disablePocket() {
    stop();
    const next = new Map(currentSettings.current);
    for (const [id, config] of next) {
      if (config.voice === "pocket") next.delete(id);
    }
    currentSettings.current = next;
    setSettings(next);
  }

  const configureStable = useStableCallback(configure);
  const previewStable = useStableCallback(preview);
  const disablePocketStable = useStableCallback(disablePocket);
  const speakStable = useStableCallback(speak);
  return useMemo(
    () => ({
      settings,
      configure: configureStable,
      speak: speakStable,
      speaking,
      busy,
      preparing,
      preview: previewStable,
      disablePocket: disablePocketStable,
      stop,
    }),
    [
      settings,
      configureStable,
      speakStable,
      speaking,
      busy,
      preparing,
      previewStable,
      disablePocketStable,
      stop,
    ],
  );
}
