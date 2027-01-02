/** What one knight needs from you, along the bottom of the castle, with the answer right there. */
import { useGT, useMessages } from "gt-react";
import { ArrowUpIcon, XIcon } from "@phosphor-icons/react";
import { type FormEvent, type ReactNode, useEffect, useEffectEvent, useState } from "react";

import needsIcon from "../../assets/castle/needs.png";
import stoppedIcon from "../../assets/castle/stopped.png";
import { cn } from "../../lib/utils";
import { problemText } from "../bots/knightDesk.logic";
import type { CastleKnight, CastleNeed } from "./castle.logic";

export interface CastleActions {
  /** Opens the knight's own page. */
  readonly open: (botId: string) => void;
  readonly openChat: (botId: string, threadId: string | null) => void;
  /** These resolve when it is saved, and reject with the reason when it is not. */
  readonly answer: (itemId: string, answer: string) => Promise<void>;
  readonly retry: (assignmentId: string, stepId: string) => Promise<void>;
}

const BUTTON =
  "h-9 shrink-0 rounded-lg px-3.5 text-[15px] font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1d4fd7] focus-visible:ring-offset-2 disabled:opacity-55";
const MAIN = "bg-[#1d4fd7] text-white hover:bg-[#1843b8]";
const OTHER = "bg-[#e6eaf5] text-[#18181b] hover:bg-[#d8deee]";

export function CastleSheet({
  knight,
  need,
  small,
  actions,
  onWriting,
}: {
  readonly knight: CastleKnight;
  readonly need: CastleNeed;
  /** Too little room for the question itself: it opens over the whole picture. */
  readonly small: boolean;
  readonly actions: CastleActions;
  /** True while there are words in the box that are not sent yet. */
  readonly onWriting: (writing: boolean) => void;
}) {
  const gt = useGT();
  const [opened, setOpened] = useState(false);
  const title =
    need.kind === "failed"
      ? gt("{name} could not finish", { name: knight.name })
      : gt("{name} needs you", { name: knight.name });
  if (small && !opened) {
    return (
      <Sheet label={title} className="flex h-11 items-center gap-2 pr-1.5 pl-2.5">
        <Icon need={need} />
        <span className="min-w-0 truncate text-[15px] font-medium">{title}</span>
        <button
          type="button"
          className={cn(BUTTON, MAIN, "ml-auto h-8 px-3 text-sm")}
          onClick={() => setOpened(true)}
        >
          {need.kind === "question"
            ? gt("Answer", { $context: "verb, answers a knight's question" })
            : gt("Open", { $context: "verb, shows what a knight needs" })}
        </button>
      </Sheet>
    );
  }
  return (
    <Sheet
      label={title}
      className={cn(
        "flex flex-col gap-2.5 px-3 pt-2.5 pb-3",
        small ? "top-0 gap-1.5 overflow-y-auto pt-2 pb-2" : "max-h-[62%]",
      )}
    >
      <div className={cn("flex min-h-0 items-start gap-2.5", small && "min-h-10 flex-1")}>
        <Icon need={need} />
        <p className="min-h-0 max-h-full flex-1 overflow-y-auto text-[15px] leading-snug [overflow-wrap:anywhere]">
          <span className="font-medium text-[#8a3f0c]">{title}</span>{" "}
          <span className={cn(need.kind === "question" && "font-medium")}>
            <NeedText need={need} />
          </span>
        </p>
        {small ? (
          <button
            type="button"
            aria-label={gt("Close")}
            className="rounded p-0.5 text-[#5a5e6e] hover:text-[#18181b] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1d4fd7]"
            onClick={() => setOpened(false)}
          >
            <XIcon className="size-4" />
          </button>
        ) : null}
      </div>
      <Answers knight={knight} need={need} small={small} actions={actions} onWriting={onWriting} />
    </Sheet>
  );
}

function Sheet({
  label,
  className,
  children,
}: {
  readonly label: string;
  readonly className: string;
  readonly children: ReactNode;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      data-castle-sheet=""
      className={cn(
        "absolute inset-x-0 bottom-0 cursor-auto bg-white text-[#18181b] shadow-[0_-8px_24px_#10204a2e]",
        className,
      )}
      // The window is moved by dragging the picture, not by its words and buttons.
      onPointerDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>
  );
}

function Icon({ need }: { readonly need: CastleNeed }) {
  return (
    <img
      src={need.kind === "failed" ? stoppedIcon : needsIcon}
      alt=""
      draggable={false}
      className="size-6 shrink-0 [image-rendering:pixelated]"
    />
  );
}

function NeedText({ need }: { readonly need: CastleNeed }) {
  const gt = useGT();
  const messages = useMessages();
  switch (need.kind) {
    case "question":
      return need.ask;
    case "chat":
      if (need.request === "create") return gt("May I create a new knight?");
      if (need.request === "resume") return gt("May I resume a paused knight?");
      return gt("A question is waiting in the chat.");
    case "permission":
      return gt("Your permission is needed. Open the chat to see what for.");
    case "failed":
      return need.error ? problemText(need.error, messages) : gt("Something went wrong.");
  }
}

function Answers({
  knight,
  need,
  small,
  actions,
  onWriting,
}: {
  readonly knight: CastleKnight;
  readonly need: CastleNeed;
  readonly small: boolean;
  readonly actions: CastleActions;
  readonly onWriting: (writing: boolean) => void;
}) {
  const gt = useGT();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const writing = text.trim().length > 0;
  const report = useEffectEvent(onWriting);
  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- tells the castle not to move the view while words are waiting here
  useEffect(() => {
    report(writing);
  }, [writing]);
  useEffect(() => () => report(false), []);

  const act = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
      setText("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    setBusy(false);
  };
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (need.kind === "question" && writing)
      void act(() => actions.answer(need.itemId, text.trim()));
  };
  const chat = (main: boolean) => (
    <button
      type="button"
      className={cn(BUTTON, main ? MAIN : OTHER)}
      onClick={() => actions.openChat(knight.id, need.threadId)}
    >
      {gt("Open chat")}
    </button>
  );

  return (
    <>
      <div className={cn("flex shrink-0 flex-wrap", small ? "gap-1.5" : "gap-2")}>
        {need.kind === "question" ? (
          <>
            {need.options.map((option, index) => (
              <button
                key={option}
                type="button"
                disabled={busy}
                className={cn(
                  BUTTON,
                  "max-w-full truncate",
                  small && "h-8 flex-auto px-1.5 text-sm",
                  option === (need.recommended ?? need.options[0]) ? MAIN : OTHER,
                )}
                title={option}
                data-option={index}
                onClick={() => void act(() => actions.answer(need.itemId, option))}
              >
                {option}
              </button>
            ))}
            {need.onlyOptions ? null : (
              <form
                className="flex h-9 min-w-44 flex-1 items-center gap-1.5 rounded-lg bg-white pr-1 pl-3 ring-[1.5px] ring-[#c3cade] ring-inset focus-within:ring-2 focus-within:ring-[#1d4fd7]"
                onSubmit={send}
              >
                <input
                  value={text}
                  aria-label={gt("Your answer")}
                  placeholder={
                    need.options.length > 0 ? gt("Or write your own answer") : gt("Your answer")
                  }
                  className="min-w-0 flex-1 bg-transparent text-[15px] outline-none select-text placeholder:text-[#5a5e6e]"
                  onChange={(event) => setText(event.target.value)}
                />
                <button
                  type="submit"
                  aria-label={gt("Send")}
                  disabled={busy || !writing}
                  className="grid size-7 shrink-0 place-items-center rounded-md bg-[#1d4fd7] text-white disabled:bg-[#e6eaf5] disabled:text-[#5a5e6e]"
                >
                  <ArrowUpIcon className="size-4" weight="bold" />
                </button>
              </form>
            )}
          </>
        ) : need.kind === "failed" ? (
          <>
            {need.retry === null ? null : (
              <button
                type="button"
                disabled={busy}
                className={cn(BUTTON, MAIN)}
                onClick={() => {
                  const { assignmentId, stepId } = need.retry!;
                  void act(() => actions.retry(assignmentId, stepId));
                }}
              >
                {gt("Try again")}
              </button>
            )}
            {chat(need.retry === null)}
          </>
        ) : (
          chat(true)
        )}
      </div>
      {error === null ? null : (
        <p role="alert" className="text-sm text-[#b3261e]">
          {error}
        </p>
      )}
    </>
  );
}
