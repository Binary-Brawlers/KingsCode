// Shared desktop voice files are managed separately from session-only speech preferences.
import { invoke } from "@tauri-apps/api/core";
import { useGT } from "gt-react";
import { AudioLinesIcon, DownloadIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import type { useBotVoice } from "./botVoice";

interface PackStatus {
  readonly installed: boolean;
  readonly totalBytes: number;
  readonly downloaded: number | null;
}

/** Only check local files when the settings are open. Installing always requires a click. */
export function PocketVoicePack({
  botId,
  voice,
}: {
  readonly botId: string;
  readonly voice: ReturnType<typeof useBotVoice>;
}) {
  const gt = useGT();
  const [pack, setPack] = useState<PackStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [revision, refresh] = useState(0);
  const config = voice.settings.get(botId);
  const enabled = config?.voice === "pocket";
  const downloading = pack?.downloaded != null;
  const size = pack ? Math.round(pack.totalBytes / 1_000_000) : 0;

  const unavailable = gt("Pocket TTS is unavailable in this build.");
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const next = await invoke<PackStatus>("pocket_status");
        if (!active) return;
        setPack(next);
        if (next.downloaded !== null) timer = setTimeout(() => void check(), 350);
      } catch {
        if (active) setError(unavailable);
      }
    }
    void check();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [revision, unavailable]);

  async function download() {
    if (!pack) return;
    setError(null);
    setPack({ ...pack, downloaded: 0 });
    const result = invoke<boolean>("pocket_install");
    refresh((value) => value + 1);
    try {
      await result;
    } catch (reason) {
      const message = String(reason);
      setError(
        /no space|disk full|os error 112/i.test(message)
          ? gt("Free up space on this device, then retry.")
          : /mismatch|unexpected download size/i.test(message)
            ? gt("The voice files failed verification. Please retry.")
            : gt("Download failed. Check your connection and retry."),
      );
    } finally {
      refresh((value) => value + 1);
    }
  }

  async function remove() {
    setRemoving(true);
    setError(null);
    voice.stop();
    try {
      await invoke("pocket_remove");
      voice.disablePocket();
    } catch {
      setError(gt("Couldn't remove the voice files. Try again."));
    } finally {
      setConfirmRemoval(false);
      setRemoving(false);
      refresh((value) => value + 1);
    }
  }

  if (!pack) {
    return error ? (
      <div
        role="alert"
        className="flex items-center justify-between gap-2 text-xs text-muted-foreground"
      >
        {error}
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            setError(null);
            refresh((value) => value + 1);
          }}
        >
          {gt("Retry")}
        </Button>
      </div>
    ) : (
      <p role="status" className="text-xs text-muted-foreground">
        {gt("Checking offline voice…")}
      </p>
    );
  }
  const percent = Math.floor(((pack.downloaded ?? 0) * 100) / pack.totalBytes);
  return (
    <div className="grid gap-2.5 rounded-xl border bg-muted/30 p-3">
      <div className="flex items-center gap-2.5">
        <AudioLinesIcon aria-hidden="true" className="size-5 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">{gt("Alba · English")}</p>
          <p className="text-xs text-muted-foreground">Pocket TTS · {size} MB</p>
        </div>
        {pack.installed && !confirmRemoval && (
          <>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={gt("Remove voice pack")}
              title={gt("Remove voice pack")}
              onClick={() => setConfirmRemoval(true)}
            >
              <Trash2Icon />
            </Button>
            <Switch
              aria-label={gt("Use Alba for spoken replies")}
              checked={enabled}
              onCheckedChange={(value) =>
                voice.configure(
                  botId,
                  value
                    ? { voice: "pocket", brief: config?.brief ?? true, volume: config?.volume ?? 1 }
                    : null,
                )
              }
            />
          </>
        )}
        {!pack.installed && !downloading && (
          <Button size="sm" onClick={() => void download()}>
            <DownloadIcon />
            {error ? gt("Retry") : gt("Download")}
          </Button>
        )}
      </div>
      {downloading ? (
        <div className="grid gap-1">
          <progress
            aria-label={gt("Voice download")}
            className="h-1.5 w-full overflow-hidden rounded-full accent-primary"
            value={pack.downloaded ?? 0}
            max={pack.totalBytes}
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs tabular-nums text-muted-foreground">
              {percent === 100
                ? gt("Verifying voice files…")
                : gt("Downloading · {percent}%", { percent })}
            </span>
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                void invoke("pocket_cancel_install")
                  .then(() => refresh((value) => value + 1))
                  .catch(() => setError(gt("Couldn't cancel. Try again.")))
              }
            >
              {gt("Cancel")}
            </Button>
          </div>
        </div>
      ) : confirmRemoval ? (
        <div role="group" aria-label={gt("Remove Alba")} className="grid gap-2">
          <p className="text-xs">
            {gt(
              "Remove Alba from this device? This turns off Alba for every bot and frees {size} MB.",
              { size },
            )}
          </p>
          <div className="flex justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={removing}
              onClick={() => setConfirmRemoval(false)}
            >
              {gt("Keep voice")}
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={removing}
              onClick={() => void remove()}
            >
              {removing ? gt("Removing…") : gt("Remove")}
            </Button>
          </div>
        </div>
      ) : (
        <p role="status" className="text-xs leading-relaxed text-muted-foreground">
          {pack.installed
            ? enabled
              ? gt("Replies stay on this device.")
              : gt("Ready offline. Turn on Alba for this bot.")
            : gt("Download once for all bots. Speech runs offline on your device.")}
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
