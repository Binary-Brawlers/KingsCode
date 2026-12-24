// The desktop pet: one bot in a see-through, always-on-top window. The bot's face and gestures
// tell what KingsCode is doing. Everything else stays out of sight until the user hovers it.
// It only shows what the main window broadcasts, and asks the main window to act for it.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useGT } from "gt-react";
import {
  AppWindowIcon,
  ArrowUpIcon,
  CheckIcon,
  EyeOffIcon,
  KeyboardIcon,
  type LucideIcon,
  MessagesSquareIcon,
  MicIcon,
  MoveIcon,
  ShieldQuestionIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import { observeResize } from "../../lib/observeResize";
import { cn, randomUUID } from "../../lib/utils";
import { ApprovalText } from "../chat/ApprovalText";
import { VoiceWaveform } from "../chat/VoiceInputPill";
import { BotAvatar } from "./BotAvatar";
import {
  isPetSnapshot,
  isPetTranscript,
  isPetVoiceState,
  NO_VOICE,
  PET_CHANNEL,
  type PetApprovalAnswer,
  type PetRequest,
  type PetSnapshot,
  petLiveEvent,
} from "./botPet.logic";

/** How far the pointer moves on the backdrop before it drags the window. */
const DRAG_THRESHOLD_PX = 4;
/** How often the bot asks again while KingsCode waits for the user. */
const REMINDER_MS = 20_000;
// Only the Windows shell can tell when the pointer is back over a window that ignores it.
const CLICKS_FALL_THROUGH = navigator.userAgent.includes("Windows");

const CAPSULE =
  "pointer-events-auto flex items-center gap-0.5 rounded-[20px] bg-[#1b1c1f] p-1 text-white shadow-[0_2px_8px_rgb(0_0_0/0.35)]";

export function PetStage() {
  const gt = useGT();
  const [snapshot, setSnapshot] = useState<PetSnapshot | null>(null);
  const [voice, setVoice] = useState(NO_VOICE);
  const [panel, setPanel] = useState<"compose" | "menu" | "approval" | null>(null);
  // The request on show. A newer one must not take its place under the pointer.
  const [reviewing, setReviewing] = useState<string | null>(null);
  // The request already answered here, which the main window may report for a moment longer.
  const [answered, setAnswered] = useState<string | null>(null);
  // The request whose text has been scrolled through. Approve stays off until then.
  const [read, setRead] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [hovered, setHovered] = useState(false);
  const [reminder, setReminder] = useState(0);
  const [draft, setDraft] = useState("");
  const [destination, setDestination] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef<{
    id: string;
    publisherId: string | undefined;
    approval?: true;
  } | null>(null);
  const previousBot = useRef<string | null>(null);
  const voiceRecipient = useRef<string | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const press = useRef<{ x: number; y: number } | null>(null);

  const bot = snapshot?.bot;
  const watched = snapshot?.mode === "thread" ? snapshot.watchedThread : null;
  const thread = destination === snapshot?.thread?.key ? snapshot?.thread : null;
  const activeThread = watched ?? thread;
  const activeLive = (!watched && thread ? thread.live : snapshot?.live) ?? null;
  const mood = activeThread?.mood ?? bot?.mood;
  const stale = destination !== null && !thread;
  const available = watched ? watched.canSend : destination === null ? snapshot?.canSend : !!thread;
  const approval =
    watched?.approval && watched.approval.requestId !== answered ? watched.approval : null;
  const review =
    panel === "approval" && approval?.requestId === reviewing ? approval?.details : null;
  const recipient = activeThread?.title ?? bot?.name ?? "";
  const recipientKey = `${bot?.id}:${watched?.key ?? destination ?? ""}`;
  const talking = voice.phase !== "idle";
  const interrupted = gt("Delivery unknown. Check the destination before sending again.");
  const unavailable = gt("This bot is unavailable");

  function send(request: PetRequest) {
    channel.current?.postMessage(request);
  }

  function submit(text: string) {
    if (!bot || pending.current) return;
    if (!available) {
      // A voice note can finish after its destination went away. Keep the words.
      setPanel("compose");
      setProblem(stale ? null : unavailable);
      return;
    }
    const requestId = randomUUID();
    pending.current = { id: requestId, publisherId: snapshot?.publisherId };
    setBusy(true);
    setProblem(null);
    send({ type: "send", id: bot.id, threadKey: watched?.key ?? destination, text, requestId });
  }

  function answer(decision: PetApprovalAnswer["decision"]) {
    if (!bot || !review || !approval || pending.current) return;
    const requestId = randomUUID();
    pending.current = { id: requestId, publisherId: snapshot?.publisherId, approval: true };
    setBusy(true);
    setRefusal(null);
    send({ type: "approval", id: bot.id, approvalId: approval.requestId, decision, requestId });
  }

  const receive = useEffectEvent((data: unknown) => {
    if (isPetSnapshot(data)) {
      const identity =
        data.mode === "thread"
          ? "thread:" + data.watchedThread?.key
          : data.bot && "bot:" + data.bot.id;
      if (identity && previousBot.current && previousBot.current !== identity) {
        setDraft("");
        setDestination(null);
        setProblem(null);
        pending.current = null;
        setBusy(false);
      } else if (pending.current && pending.current.publisherId !== data.publisherId) {
        // A replacement main window cannot report the previous send's outcome. It does report
        // whether an approval still waits, so an answer that got lost can be given again.
        const { approval } = pending.current;
        pending.current = null;
        setBusy(false);
        if (approval) setPanel(null);
        else {
          setProblem(interrupted);
          setPanel("compose");
        }
      }
      if (identity) previousBot.current = identity;
      setSnapshot(data);
    } else if (isPetVoiceState(data)) {
      setVoice(data);
    } else if (isPetTranscript(data)) {
      // Join what was already typed, so neither replaces the other.
      const text = [draft.trim(), data.text].filter(Boolean).join(" ");
      setDraft(text);
      // The pet may have moved to another chat since the recording started. Leave the words for
      // the user to send, so they never reach a chat they were not meant for.
      if (voiceRecipient.current === recipientKey) submit(text);
      else setPanel("compose");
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
      const { approval } = pending.current;
      pending.current = null;
      setBusy(false);
      if (approval) {
        if (data.error === null) {
          setAnswered(reviewing);
          setPanel(null);
        } else setRefusal(String(data.error));
      } else if (data.error === null) {
        // The bot takes it from here. Its reaction is the receipt.
        setDraft("");
        setPanel(null);
      } else {
        setProblem(String(data.error));
        setPanel("compose");
      }
    }
  });

  useEffect(() => {
    const key = (window as Window & { __KINGS_PET__?: string }).__KINGS_PET__;
    const pets = new BroadcastChannel(key ?? PET_CHANNEL);
    channel.current = pets;
    pets.onmessage = (event: MessageEvent<unknown>) => receive(event.data);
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
  }, []);

  // With nothing but the bot in view, the empty part of the window must not catch clicks meant
  // for the app underneath.
  const open = panel === "approval" ? !!review : panel !== null;
  const resting = !hovered && !open && !talking;
  useEffect(() => {
    if (!CLICKS_FALL_THROUGH) return;
    const apply = () =>
      void getCurrentWindow()
        .setIgnoreCursorEvents(resting)
        .catch(() => undefined);
    // The shell wakes the window for a cursor that may be gone before it causes any pointer event.
    const left = () => {
      setHovered(false);
      apply();
    };
    apply();
    window.addEventListener("kingscode:cursor-left", left);
    return () => window.removeEventListener("kingscode:cursor-left", left);
  }, [resting]);

  useEffect(() => {
    if (panel === null) return;
    const close = () => setPanel(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    // Clicking another app puts the pet's controls away. The draft stays for next time.
    window.addEventListener("blur", close);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [panel]);

  const waiting = mood === "needs-you";
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => setReminder((count) => count + 1), REMINDER_MS);
    return () => window.clearInterval(timer);
  }, [waiting]);

  function startDragging() {
    press.current = null;
    void getCurrentWindow()
      .startDragging()
      .catch(() => undefined);
  }

  return (
    <main
      className="relative flex h-dvh cursor-grab select-none flex-col items-center overflow-hidden active:cursor-grabbing"
      aria-label={bot?.name}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => {
        press.current = null;
        setHovered(false);
        if (panel === "menu") setPanel(null);
      }}
      onPointerDown={(event) => {
        if (event.button === 0) press.current = { x: event.clientX, y: event.clientY };
      }}
      onPointerMove={(event) => {
        if (!hovered) setHovered(true);
        const start = press.current;
        if (!start || event.buttons !== 1) return;
        if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < DRAG_THRESHOLD_PX)
          return;
        startDragging();
      }}
      onPointerUp={() => {
        press.current = null;
      }}
      onPointerCancel={() => {
        press.current = null;
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        if (!talking) setPanel("menu");
      }}
    >
      <p role="status" className="sr-only">
        {bot
          ? [recipient, activeThread?.status ?? bot.status].join(" · ")
          : gt("Connecting to KingsCode…")}
      </p>
      {bot && mood && (
        <>
          {/* `PET_BODY` in bot_pet.rs is where this box sits in the window. */}
          <div
            className="relative size-36 shrink-0 cursor-default"
            onPointerDown={(event) => {
              // Rive owns presses on the character, including drags within the artboard.
              press.current = null;
              event.stopPropagation();
            }}
          >
            <div className="absolute inset-x-[22%] bottom-0 h-[6%] rounded-[100%] bg-black/30 blur-sm" />
            <BotAvatar
              avatar={bot.avatar}
              avatarKey="desktop-pet"
              className="absolute inset-0 size-full"
              mood={mood}
              interactive
              welcome
              badges={false}
              liveEvent={petLiveEvent(activeLive, {
                voice: voice.phase,
                reminder: waiting ? reminder : 0,
              })}
              activity={!watched && thread ? undefined : bot.activity}
            />
          </div>
          {/* Grows upwards over the bot's feet, so a long message never leaves the window. */}
          <div
            className="pointer-events-none absolute inset-x-1 bottom-1.5 flex cursor-default flex-col items-center"
            onPointerDown={(event) => event.stopPropagation()}
          >
            {talking ? (
              <div className={cn(CAPSULE, "w-full gap-1.5")}>
                <PetButton
                  label={voice.phase === "error" ? gt("Dismiss") : gt("Cancel voice note")}
                  icon={XIcon}
                  onClick={() => send({ type: "voice", action: "cancel" })}
                />
                <div role="status" className="flex min-w-0 flex-1 items-center text-xs">
                  {voice.phase === "recording" ? (
                    <span className="flex min-w-0 flex-1 [&_div_span]:bg-white">
                      <span className="sr-only">{gt("Recording")}</span>
                      <VoiceWaveform level={voice.level} />
                    </span>
                  ) : (
                    <span
                      className={
                        voice.phase === "error" ? "line-clamp-3 py-1 pr-2" : "text-white/70"
                      }
                    >
                      {voice.phase === "error"
                        ? (voice.error ?? gt("Voice input failed"))
                        : voice.phase === "starting"
                          ? gt("Starting…")
                          : gt("Transcribing…")}
                    </span>
                  )}
                </div>
                {voice.phase === "recording" && (
                  <PetButton
                    label={gt("Send voice note")}
                    icon={CheckIcon}
                    primary
                    onClick={() => send({ type: "voice", action: "stop" })}
                  />
                )}
              </div>
            ) : review ? (
              <section
                aria-label={gt("Approval needed")}
                className={cn(
                  CAPSULE,
                  "w-full flex-col items-stretch gap-1 [--foreground:#fff] [--ring:#fff] [--warning-foreground:#ffd479] [--warning-surface:#4d3b10]",
                )}
              >
                {refusal && (
                  <p
                    role="alert"
                    className="max-h-8 overflow-auto px-2 pt-1 text-[11px] leading-4 text-[#ff9b9b] [overflow-wrap:anywhere]"
                  >
                    {refusal}
                  </p>
                )}
                <ReadThrough key={approval?.requestId} onRead={() => setRead(reviewing)}>
                  <ApprovalText
                    text={review.text}
                    label={gt("Permission request")}
                    className="max-h-none shrink-0 text-[11px] leading-4"
                  />
                  {review.appName && <p className="text-white/70">{review.appName}</p>}
                  {review.reason && <p className="text-white/70">{review.reason}</p>}
                  {review.rawInput && (
                    <>
                      <p className="text-white/70">{gt("Raw input")}</p>
                      <ApprovalText
                        text={review.rawInput}
                        label={gt("Raw tool input")}
                        className="max-h-none shrink-0 text-[11px] leading-4"
                      />
                    </>
                  )}
                </ReadThrough>
                {read !== reviewing && (
                  <p className="px-2 text-[11px] leading-4 text-warning-foreground">
                    {gt("Scroll to read all of it.")}
                  </p>
                )}
                {/* Approve stays at the far end, so a double click on Review never lands on it. */}
                <div className="flex items-center gap-0.5">
                  <PetButton
                    label={gt("Open KingsCode")}
                    icon={AppWindowIcon}
                    onClick={() => send({ type: "open" })}
                  />
                  <span className="flex-1" />
                  <PetButton
                    label={gt("Decline", { $context: "verb, response to an approval request" })}
                    disabled={busy}
                    onClick={() => answer("decline")}
                  >
                    {gt("Decline", { $context: "verb, response to an approval request" })}
                  </PetButton>
                  <PetButton
                    label={gt("Approve", { $context: "verb, response to an approval request" })}
                    primary
                    disabled={busy || read !== reviewing}
                    onClick={() => answer("accept")}
                  >
                    {gt("Approve", { $context: "verb, response to an approval request" })}
                  </PetButton>
                </div>
              </section>
            ) : panel === "compose" ? (
              <form
                className={cn(CAPSULE, "w-full cursor-default flex-col items-stretch")}
                onSubmit={(event) => {
                  event.preventDefault();
                  if (draft.trim() && available) submit(draft.trim());
                }}
              >
                {(problem || stale) && (
                  <p
                    role="alert"
                    className="max-h-12 overflow-auto px-2 pt-1 text-[11px] leading-4 text-[#ff9b9b] [overflow-wrap:anywhere]"
                  >
                    {[problem, stale && gt("Chat changed. Choose a destination.")]
                      .filter(Boolean)
                      .join(" ")}
                  </p>
                )}
                <div className="flex items-end gap-1">
                  {!watched && (snapshot?.thread || stale) && (
                    <label className="relative grid size-8 shrink-0 place-items-center rounded-full text-white/70 focus-within:bg-white/15 hover:bg-white/10 hover:text-white">
                      <MessagesSquareIcon aria-hidden className="size-4" />
                      <select
                        aria-label={gt("Send to")}
                        className="absolute inset-0 cursor-pointer bg-[#1b1c1f] opacity-0"
                        disabled={busy}
                        value={destination ?? ""}
                        onChange={(event) => {
                          setDestination(event.target.value || null);
                          setProblem(null);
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
                    </label>
                  )}
                  <textarea
                    autoFocus
                    rows={1}
                    aria-label={gt("Message")}
                    placeholder={gt("Message {name}", { name: recipient })}
                    readOnly={busy}
                    className="field-sizing-content max-h-18 min-h-8 min-w-0 flex-1 cursor-text resize-none bg-transparent px-2 py-1.5 text-[13px] leading-5 outline-none placeholder:truncate placeholder:text-white/50"
                    value={draft}
                    onChange={(event) => {
                      setDraft(event.target.value);
                      setProblem(null);
                    }}
                    onKeyDown={(event) => {
                      if (
                        event.key === "Enter" &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        event.currentTarget.form?.requestSubmit();
                      }
                    }}
                  />
                  <PetButton
                    type="submit"
                    label={busy ? gt("Sending…") : gt("Send")}
                    icon={ArrowUpIcon}
                    primary
                    disabled={busy || !draft.trim() || !available}
                  />
                </div>
              </form>
            ) : panel === "menu" ? (
              <div className={CAPSULE}>
                <PetButton
                  label={gt("Hide bot")}
                  icon={EyeOffIcon}
                  onClick={() => {
                    setPanel(null);
                    send({ type: "hide" });
                  }}
                >
                  {gt("Hide bot")}
                </PetButton>
              </div>
            ) : (
              <div
                data-testid="pet-actions"
                className={cn(
                  CAPSULE,
                  "transition-[opacity,translate] duration-150 ease-out focus-within:translate-y-0 focus-within:opacity-100 motion-reduce:transition-none",
                  !hovered && "translate-y-1 opacity-0",
                )}
              >
                <span
                  title={gt("Drag to move")}
                  className="grid size-8 shrink-0 cursor-grab touch-none place-items-center rounded-full text-white/80 hover:bg-white/12 hover:text-white active:cursor-grabbing"
                  onPointerDown={(event) => {
                    if (event.button !== 0) return;
                    event.preventDefault();
                    startDragging();
                  }}
                >
                  <MoveIcon aria-hidden className="size-4" />
                </span>
                {approval && (
                  <PetButton
                    label={gt("Review request")}
                    icon={ShieldQuestionIcon}
                    primary
                    disabled={busy}
                    onClick={() => {
                      if (!approval.details) return send({ type: "open" });
                      setReviewing(approval.requestId);
                      setRead(null);
                      setRefusal(null);
                      setPanel("approval");
                    }}
                  >
                    {gt("Review")}
                  </PetButton>
                )}
                <PetButton
                  label={gt("Type a message")}
                  icon={KeyboardIcon}
                  onClick={() => setPanel("compose")}
                />
                <PetButton
                  label={gt("Send a voice note")}
                  icon={MicIcon}
                  disabled={busy || !available}
                  onClick={() => {
                    voiceRecipient.current = recipientKey;
                    send({ type: "voice", action: "start" });
                  }}
                />
                <PetButton
                  label={gt("Open KingsCode")}
                  icon={AppWindowIcon}
                  onClick={() => send({ type: "open" })}
                />
              </div>
            )}
          </div>
        </>
      )}
    </main>
  );
}

/** A scrolling box that tells when its last line has been in view. */
function ReadThrough({
  onRead,
  children,
}: {
  readonly onRead: () => void;
  readonly children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const check = useEffectEvent(() => {
    const element = box.current;
    if (element && element.scrollTop + element.clientHeight >= element.scrollHeight - 1) onRead();
  });
  useEffect(() => {
    if (box.current) return observeResize(box.current, () => check());
  }, []);
  return (
    <div
      ref={box}
      data-testid="pet-request"
      className="flex max-h-24 select-text flex-col gap-1 overflow-auto px-2 pt-1 text-[11px] leading-4 [overflow-wrap:anywhere] [scrollbar-width:thin]"
      onScroll={() => check()}
    >
      {children}
    </div>
  );
}

function PetButton({
  label,
  icon: Icon,
  primary = false,
  type = "button",
  disabled = false,
  onClick,
  children,
}: {
  readonly label: string;
  readonly icon?: LucideIcon;
  readonly primary?: boolean;
  readonly type?: "button" | "submit";
  readonly disabled?: boolean;
  readonly onClick?: () => void;
  /** Visible text. Without it the icon stands alone and the label becomes its tooltip. */
  readonly children?: ReactNode;
}) {
  return (
    <button
      type={type}
      aria-label={label}
      title={children ? undefined : label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex h-8 min-w-8 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-full text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-white/70 disabled:cursor-default disabled:opacity-40",
        primary
          ? "bg-white text-black enabled:hover:bg-white/85"
          : "text-white/80 enabled:hover:bg-white/12 enabled:hover:text-white",
        children && "px-3",
      )}
    >
      {Icon && <Icon aria-hidden className="size-4" />}
      {children}
    </button>
  );
}
