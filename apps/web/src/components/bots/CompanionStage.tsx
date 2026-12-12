// Standalone display. No daemon connection, routing, notifications or speech playback here.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useState } from "react";
import { useGT } from "gt-react";
import { AudioLinesIcon } from "lucide-react";

import { COMPANION_CHANNEL, type CompanionBot } from "./companion";
import { BotAvatar } from "./BotAvatar";

/** Show one bot or the team, updating on the main window's snapshots. */
export function CompanionStage() {
  const gt = useGT();
  const [bots, setBots] = useState<readonly CompanionBot[] | null>(null);

  const [error, setError] = useState(false);

  useEffect(() => {
    const channel = new BroadcastChannel(COMPANION_CHANNEL);
    channel.onmessage = (event: MessageEvent<readonly CompanionBot[]>) => {
      if (Array.isArray(event.data)) setBots(event.data);
    };
    channel.postMessage("ready");
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        void getCurrentWindow()
          .setFullscreen(false)
          .catch(() => setError(true));
      }
    }
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("keydown", escape);
      channel.close();
    };
  }, []);

  const count = bots?.length ?? 0;
  const columns = Math.min(4, Math.ceil(Math.sqrt(count * 1.4)), count);
  return (
    <main className="h-dvh overflow-auto bg-[radial-gradient(ellipse_at_center,#233555,#10192a_80%)] text-[#edf4ff]">
      {error && (
        <p role="alert" className="text-center">
          {gt("Use the window controls to exit fullscreen.")}
        </p>
      )}
      {!bots?.length ? (
        <p role="status" className="grid h-full place-items-center">
          {bots ? gt("No bots to display") : gt("Connecting to KingsCode…")}
        </p>
      ) : (
        <div
          className="grid min-h-full auto-rows-fr place-content-center gap-4 p-[4vmin]"
          style={{
            gridTemplateColumns: `repeat(auto-fit,minmax(min(100%,max(13rem,calc((100% - ${columns - 1}rem) / ${columns}))),1fr))`,
          }}
        >
          {bots.map((bot) => (
            <section
              key={bot.id}
              className="flex min-w-0 flex-col items-center justify-center text-center [container-type:inline-size]"
            >
              <div
                className="relative aspect-square w-[min(90cqw,62dvh)]"
                style={
                  count > 1
                    ? { maxWidth: `max(8rem,calc(88dvh / ${Math.ceil(count / columns)} - 5rem))` }
                    : undefined
                }
              >
                <div className="absolute inset-x-[20%] bottom-0 h-[5%] rounded-[100%] bg-black/40 blur-md" />
                <BotAvatar
                  avatar={bot.avatar}
                  avatarKey={bot.id}
                  className="absolute inset-0 size-full"
                  mood={bot.mood}
                  reaction="none"
                  activity={bot.activity}
                  welcome
                />
              </div>
              <h2 className="mt-3 max-w-full truncate text-[clamp(1.1rem,5cqw,2.5rem)] font-semibold tracking-tight">
                {bot.name}
              </h2>
              <p className="flex max-w-full items-center gap-2 text-[clamp(0.9rem,3cqw,1.35rem)] text-[#aebfd4]">
                {bot.activity === "Speaking" && (
                  <AudioLinesIcon aria-hidden className="size-5 text-[#7ee2ca]" />
                )}
                <span className="truncate">{bot.status}</span>
              </p>
            </section>
          ))}
        </div>
      )}
    </main>
  );
}
