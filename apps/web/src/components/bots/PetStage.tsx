// The desktop pet: one bot in a see-through, always-on-top window. Like the companion display it
// only shows what the main window broadcasts, and asks the main window to act for it.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useGT } from "gt-react";
import { MessageCircleIcon, XIcon } from "lucide-react";
import { randomUUID } from "../../lib/utils";
import { useEffect, useRef, useState } from "react";

import { BotAvatar } from "./BotAvatar";
import {
  isPetSnapshot,
  PET_CHANNEL,
  type PetRequest,
  type PetSnapshot,
  petSpeaks,
} from "./botPet.logic";

/** How far the pointer moves before a press becomes a drag instead of a click. */
const DRAG_THRESHOLD_PX = 4;

export function PetStage() {
  const gt = useGT();
  const [snapshot, setSnapshot] = useState<PetSnapshot | null>(null);
  const bot = snapshot?.bot;
  const watched = snapshot?.mode === "thread" ? snapshot.watchedThread : null;
  const question = snapshot?.question;
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState("");
  const [destination, setDestination] = useState<string | null>(null);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef<{ id: string; publisherId: string | undefined } | null>(null);
  const previousBot = useRef<string | null>(null);
  const thread = destination === snapshot?.thread?.key ? snapshot?.thread : null;
  const activeThread = watched ?? thread;
  const activeLive = watched
    ? (snapshot?.live ?? null)
    : thread
      ? (thread.live ?? null)
      : (snapshot?.live ?? null);
  const usage = activeLive?.contextUsage ?? 0;
  const activeDetail = activeThread ? activeThread.detail : snapshot?.detail;
  const stale = destination !== null && !thread;
  const available = watched ? watched.canSend : destination === null ? snapshot?.canSend : !!thread;
  const interrupted = gt("Delivery unknown. Check the destination before sending again.");
  const sent = gt("Sent to KingsCode");
  // The item answered from the pet, so its buttons stay off until the bot takes the answer.
  const [answered, setAnswered] = useState<string | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const press = useRef<{ x: number; y: number; dragged: boolean } | null>(null);

  useEffect(() => {
    const key = (window as Window & { __KINGS_PET__?: string }).__KINGS_PET__;
    const pets = new BroadcastChannel(key ?? PET_CHANNEL);
    channel.current = pets;
    pets.onmessage = (event: MessageEvent<unknown>) => {
      const data = event.data;
      if (isPetSnapshot(data)) {
        const identity =
          data.mode === "thread"
            ? "thread:" + data.watchedThread?.key
            : data.bot && "bot:" + data.bot.id;
        if (identity && previousBot.current && previousBot.current !== identity) {
          setDraft("");
          setDestination(null);
          setFeedback("");
          pending.current = null;
          setBusy(false);
        } else if (pending.current && pending.current.publisherId !== data.publisherId) {
          // A replacement main window cannot report the previous send's outcome.
          pending.current = null;
          setBusy(false);
          setFeedback(interrupted);
        }
        if (identity) previousBot.current = identity;
        setSnapshot(data);
      } else if (
        data &&
        typeof data === "object" &&
        "type" in data &&
        data.type === "result" &&
        pending.current &&
        "requestId" in data &&
        data.requestId === pending.current.id &&
        "error" in data
      ) {
        pending.current = null;
        setBusy(false);
        if (data.error === null) setDraft("");
        setFeedback(data.error === null ? sent : String(data.error));
      }
    };
    // Either window may load first. The main window answers with the current snapshot.
    pets.postMessage({ type: "ready" } satisfies PetRequest);
    // The window opens hidden and is shown once the page has rendered and is see-through. Don't
    // wait for requestAnimationFrame: WebKit on macOS never fires it in a window that has not
    // been shown yet, so the pet would stay invisible.
    const currentWindow = getCurrentWindow();
    void currentWindow
      .show()
      .then(() => currentWindow.setAlwaysOnTop?.(true))
      .catch(() => undefined);
    return () => {
      channel.current = null;
      pets.close();
    };
  }, [sent, interrupted]);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded]);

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
      title={bot ? gt("Open {name} in KingsCode", { name: watched?.title ?? bot.name }) : undefined}
    >
      {bot && (
        <button
          type="button"
          aria-label={gt("Message bot")}
          aria-expanded={expanded}
          className="absolute top-1 left-1 z-10 grid size-7 place-items-center rounded-full bg-black/70 hover:bg-slate-700"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            setExpanded(!expanded);
          }}
        >
          <MessageCircleIcon size={16} />
        </button>
      )}
      <button
        type="button"
        aria-label={gt("Hide desktop pet")}
        className="absolute top-1 right-1 z-10 grid size-6 place-items-center rounded-full bg-black/60 opacity-50 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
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
          {expanded ? (
            <form
              className="mb-1 flex w-[96%] flex-col gap-1 rounded-2xl bg-[#10192a]/95 px-2.5 py-2 text-xs"
              title={bot.name}
              onClick={(event) => event.stopPropagation()}
              onPointerDown={(event) => event.stopPropagation()}
              onSubmit={(event) => {
                event.preventDefault();
                if (!available || !draft.trim() || pending.current) return;
                const requestId = randomUUID();
                pending.current = { id: requestId, publisherId: snapshot?.publisherId };
                setBusy(true);
                setFeedback("");
                send({
                  type: "send",
                  id: bot.id,
                  threadKey: watched?.key ?? destination,
                  text: draft.trim(),
                  requestId,
                });
              }}
            >
              {watched ? (
                <p className="truncate font-medium">
                  {gt("Send to {title}", { title: watched.title })}
                </p>
              ) : (
                <select
                  aria-label={gt("Send to")}
                  className="truncate rounded-lg bg-slate-800 p-1.5"
                  disabled={busy}
                  value={destination ?? ""}
                  onChange={(event) => {
                    setDestination(event.target.value || null);
                    setFeedback("");
                  }}
                >
                  <option value="">{gt("New task for {name}", { name: bot.name })}</option>
                  {stale && (
                    <option disabled value={destination ?? ""}>
                      {gt("Choose a destination")}
                    </option>
                  )}
                  {snapshot?.thread && (
                    <option value={snapshot.thread.key}>
                      {gt("Chat · {title}", { title: snapshot.thread.title })}
                    </option>
                  )}
                </select>
              )}
              <p
                role="status"
                className="max-h-10 overflow-auto text-slate-300 [overflow-wrap:anywhere]"
              >
                {stale
                  ? [feedback, gt("Chat changed. Choose a destination.")]
                      .filter(Boolean)
                      .join(" · ")
                  : [feedback, activeThread?.status ?? bot.status].filter(Boolean).join(" · ")}
              </p>
              {!stale && activeDetail && (
                <p
                  data-testid="pet-composer-detail"
                  className="max-h-14 overflow-auto rounded-lg bg-white/5 px-2 py-1 text-[11px] leading-4 text-slate-200 [overflow-wrap:anywhere]"
                >
                  {activeDetail}
                </p>
              )}
              <textarea
                autoFocus
                rows={2}
                aria-label={gt("Message")}
                placeholder={gt("Write a message")}
                readOnly={busy}
                className="resize-none rounded-lg bg-white/10 p-2"
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                  setFeedback("");
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }}
              />
              <button
                className="rounded-full bg-[#7ee2ca] py-1 font-medium text-[#10192a] disabled:opacity-40"
                disabled={busy || !draft.trim() || !available}
              >
                {busy ? gt("Sending…") : gt("Send")}
              </button>
            </form>
          ) : activeThread ? (
            <section
              role="status"
              className="mb-1 w-[94%] cursor-grab overflow-hidden rounded-2xl border border-white/15 bg-[#0e1727]/95 px-3 py-2.5 text-xs leading-4 shadow-lg backdrop-blur-xl active:cursor-grabbing"
            >
              <div className="flex items-center gap-2 text-slate-300">
                <span
                  aria-hidden
                  className={
                    "size-1.5 shrink-0 rounded-full " +
                    (activeThread.mood === "working"
                      ? "bg-emerald-400 motion-safe:animate-pulse"
                      : activeThread.mood === "needs-you"
                        ? "bg-amber-400 motion-safe:animate-pulse"
                        : activeThread.mood === "failing"
                          ? "bg-rose-400"
                          : activeThread.mood === "celebrating"
                            ? "bg-teal-200"
                            : "bg-slate-500")
                  }
                />
                <span className="truncate" title={watched?.projectName ?? undefined}>
                  {activeThread.title}
                </span>
              </div>
              <p className="mt-1 truncate font-semibold text-white">{activeThread.status}</p>
              {activeThread.detail && (
                <p className="mt-0.5 line-clamp-3 break-words text-[11px] leading-4 text-slate-300">
                  {activeThread.detail}
                </p>
              )}
              {usage > 0 && (
                <div
                  role="progressbar"
                  aria-label={gt("Context usage")}
                  aria-valuenow={Math.round(usage * 100)}
                  className="mt-2 h-0.5 overflow-hidden rounded-full bg-white/10"
                >
                  <div
                    className="h-full rounded-full bg-teal-300 transition-[width]"
                    style={{ width: usage * 100 + "%" }}
                  />
                </div>
              )}
            </section>
          ) : question ? (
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
          <div
            className={
              expanded ? "relative size-16 shrink-0" : "relative aspect-square w-[60%] shrink-0"
            }
          >
            <div className="absolute inset-x-[22%] bottom-0 h-[6%] rounded-[100%] bg-black/30 blur-sm" />
            <BotAvatar
              avatar={bot.avatar}
              avatarKey="desktop-pet"
              className="absolute inset-0 size-full"
              mood={activeThread?.mood ?? bot.mood}
              interactive
              welcome
              liveEvent={activeLive ?? undefined}
              reaction="none"
              activity={watched ? bot.activity : thread ? undefined : bot.activity}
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
