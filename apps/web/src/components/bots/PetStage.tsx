// The desktop pet: one bot in a see-through, always-on-top window. Like the companion display it
// only shows what the main window broadcasts, and asks the main window to act for it.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { BotAvatar } from "./BotAvatar";
import {
  isPetSnapshot,
  PET_CHANNEL,
  type PetQuestion,
  type PetRequest,
  petSpeaks,
} from "./botPet.logic";
import type { CompanionBot } from "./companion";

/** How far the pointer moves before a press becomes a drag instead of a click. */
const DRAG_THRESHOLD_PX = 4;

export function PetStage() {
  const gt = useGT();
  const [bot, setBot] = useState<CompanionBot | null>(null);
  const [question, setQuestion] = useState<PetQuestion | null>(null);
  // The item answered from the pet, so its buttons stay off until the bot takes the answer.
  const [answered, setAnswered] = useState<string | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const press = useRef<{ x: number; y: number; dragged: boolean } | null>(null);

  useEffect(() => {
    const pets = new BroadcastChannel(PET_CHANNEL);
    channel.current = pets;
    pets.onmessage = (event: MessageEvent<unknown>) => {
      if (!isPetSnapshot(event.data)) return;
      setBot(event.data.bot);
      setQuestion(event.data.question);
    };
    // Either window may load first. The main window answers with the current snapshot.
    pets.postMessage({ type: "ready" } satisfies PetRequest);
    // The window opens hidden and is shown once the page has rendered and is see-through. Don't
    // wait for requestAnimationFrame: WebKit on macOS never fires it in a window that has not
    // been shown yet, so the pet would stay invisible.
    void getCurrentWindow()
      .show()
      .catch(() => undefined);
    return () => {
      channel.current = null;
      pets.close();
    };
  }, []);

  function send(request: PetRequest) {
    channel.current?.postMessage(request);
  }

  return (
    <main
      className="group relative flex h-dvh select-none flex-col items-center justify-end overflow-hidden pb-2 text-[#edf4ff]"
      onPointerDown={(event) => {
        if (event.button === 0)
          press.current = { x: event.clientX, y: event.clientY, dragged: false };
      }}
      onPointerMove={(event) => {
        const start = press.current;
        if (!start || start.dragged || event.buttons !== 1) return;
        if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < DRAG_THRESHOLD_PX)
          return;
        start.dragged = true;
        void getCurrentWindow()
          .startDragging()
          .catch(() => undefined);
      }}
      onClick={() => {
        const dragged = press.current?.dragged ?? false;
        press.current = null;
        if (!dragged && bot) send({ type: "open" });
      }}
      title={bot ? gt("Open {name} in KingsCode", { name: bot.name }) : undefined}
    >
      <button
        type="button"
        aria-label={gt("Hide desktop pet")}
        className="absolute top-1 right-1 grid size-6 place-items-center rounded-full bg-black/60 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          send({ type: "hide" });
        }}
      >
        <XIcon aria-hidden className="size-3.5" />
      </button>
      {bot ? (
        <>
          {question ? (
            <section
              aria-label={gt("{name} asks", { name: bot.name })}
              className="mb-1 max-w-[94%] rounded-2xl bg-[#10192a]/95 px-3 py-2 text-center text-xs leading-snug shadow-lg"
              // Answering is not a click on the pet, which would open KingsCode.
              onClick={(event) => event.stopPropagation()}
              onPointerDown={(event) => event.stopPropagation()}
            >
              <p className="line-clamp-3">
                <span className="font-semibold">{bot.name}</span> · {question.ask}
              </p>
              <div className="mt-1.5 flex flex-wrap justify-center gap-1">
                {question.options.map((option) => (
                  <button
                    key={option}
                    type="button"
                    disabled={answered === question.itemId}
                    className={
                      option === question.recommended
                        ? "max-w-full truncate rounded-full bg-[#7ee2ca] px-2 py-0.5 font-medium text-[#10192a] disabled:opacity-50"
                        : "max-w-full truncate rounded-full border border-[#aebfd4]/60 px-2 py-0.5 disabled:opacity-50"
                    }
                    onClick={() => {
                      setAnswered(question.itemId);
                      send({ type: "answer", itemId: question.itemId, answer: option });
                    }}
                  >
                    {option}
                  </button>
                ))}
              </div>
            </section>
          ) : (
            petSpeaks(bot) && (
              <p
                role="status"
                className="mb-1 line-clamp-2 max-w-[90%] rounded-2xl bg-[#10192a]/90 px-3 py-1.5 text-center text-xs leading-snug shadow-lg"
              >
                <span className="font-semibold">{bot.name}</span> · {bot.status}
              </p>
            )
          )}
          <div className="relative aspect-square w-[60%]">
            <div className="absolute inset-x-[22%] bottom-0 h-[6%] rounded-[100%] bg-black/30 blur-sm" />
            <BotAvatar
              avatar={bot.avatar}
              avatarKey={bot.id}
              className="absolute inset-0 size-full"
              mood={bot.mood}
              reaction="none"
              activity={bot.activity}
            />
          </div>
        </>
      ) : (
        <p role="status" className="rounded-full bg-[#10192a]/90 px-3 py-1 text-xs">
          {gt("Connecting to KingsCode…")}
        </p>
      )}
    </main>
  );
}
