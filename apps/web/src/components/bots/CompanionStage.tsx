// The knights' window. No daemon connection, routing, notifications or speech playback here.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useGT } from "gt-react";
import {
  ArrowsOutSimpleIcon,
  ArrowsInSimpleIcon,
  PushPinIcon,
  PushPinSlashIcon,
  XIcon,
} from "@phosphor-icons/react";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import * as Schema from "effect/Schema";

import { isTauriRuntime } from "../../bridge/tauriNative";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { randomUUID } from "../../lib/utils";
import type { Castle, Handover } from "../castle/castle.logic";
import type { CastleActions } from "../castle/CastleSheet";
import { CastleStage } from "../castle/CastleStage";
import { Button } from "../ui/button";
import { COMPANION_CHANNEL, type CompanionRequest, type CompanionUpdate } from "./companion";

const NONE: ReadonlyArray<Handover> = [];
/** The app answers within this time, or it is not there any more. */
const ANSWER_MS = 20_000;

/** The castle, filling a window that is moved by dragging the picture. */
export function CompanionStage() {
  const gt = useGT();
  const channel = useRef<BroadcastChannel | null>(null);
  const [shown, setShown] = useState<{ readonly castle: Castle; readonly calm: boolean } | null>(
    null,
  );
  const [handovers, setHandovers] = useState(NONE);
  /** What the app was asked to do and has not answered yet. */
  const asked = useRef(new Map<string, (error: string | null) => void>());

  useEffect(() => {
    const opened = new BroadcastChannel(COMPANION_CHANNEL);
    channel.current = opened;
    const ready = () => opened.postMessage({ type: "ready" } satisfies CompanionRequest);
    opened.onmessage = ({ data }: MessageEvent<CompanionUpdate>) => {
      if (data.type === "castle") setShown({ castle: data.castle, calm: data.calm });
      else if (data.type === "handovers") setHandovers(data.handovers);
      else if (data.type === "settled") asked.current.get(data.request)?.(data.error);
      else ready();
    };
    ready();
    return () => {
      channel.current = null;
      opened.close();
    };
  }, []);

  const [actions] = useState((): CastleActions => {
    const send = (request: CompanionRequest) => channel.current?.postMessage(request);
    const ask = (make: (request: string) => CompanionRequest) =>
      new Promise<void>((resolve, reject) => {
        const request = randomUUID();
        const settle = (error: string | null) => {
          window.clearTimeout(timer);
          asked.current.delete(request);
          if (error === null) resolve();
          else reject(new Error(error));
        };
        const timer = window.setTimeout(
          () => settle(gt("KingsCode did not answer. Is it still open?")),
          ANSWER_MS,
        );
        asked.current.set(request, settle);
        send(make(request));
      });
    return {
      open: (botId) => send({ type: "open", botId }),
      openChat: (botId, threadId) => send({ type: "chat", botId, threadId }),
      answer: (itemId, answer) => ask((request) => ({ type: "answer", request, itemId, answer })),
      retry: (assignmentId, stepId) =>
        ask((request) => ({ type: "retry", request, assignmentId, stepId })),
    };
  });

  return (
    <main className="group relative h-dvh overflow-hidden bg-[#9fd0ff] text-[#18181b] select-none">
      {shown === null ? (
        <Notice>{gt("Connecting to KingsCode…")}</Notice>
      ) : (
        <CastleStage
          castle={shown.castle}
          calm={shown.calm}
          handovers={handovers}
          actions={actions}
          className="size-full"
          empty={<Notice>{gt("No knight is working right now")}</Notice>}
          onDrag={() =>
            isTauriRuntime() &&
            void getCurrentWindow()
              .startDragging()
              .catch(() => undefined)
          }
        />
      )}
      {isTauriRuntime() ? <WindowControls /> : null}
    </main>
  );
}

function Notice({ children }: { readonly children: ReactNode }) {
  return (
    <p
      role="status"
      data-tauri-drag-region
      className="absolute inset-0 grid place-items-center px-6 text-center text-[15px]"
    >
      {children}
    </p>
  );
}

/** Shown while the pointer is over the window, or the keyboard is on them. */
function WindowControls() {
  const gt = useGT();
  const [onTop, setOnTop] = useLocalStorage("kingscode:knights:onTop", false, Schema.Boolean);
  const [filled, setFilled] = useState(false);

  useEffect(() => {
    void getCurrentWindow()
      .setAlwaysOnTop(onTop)
      .catch(() => undefined);
  }, [onTop]);

  const fill = useEffectEvent((next: boolean) => {
    void getCurrentWindow()
      .setFullscreen(next)
      .catch(() => undefined);
  });
  useEffect(() => {
    const check = () =>
      void getCurrentWindow()
        .isFullscreen()
        .then(setFilled)
        .catch(() => undefined);
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") fill(false);
    };
    check();
    window.addEventListener("resize", check);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("resize", check);
      window.removeEventListener("keydown", escape);
    };
  }, []);

  return (
    <div className="absolute top-2 right-2 z-10 flex gap-0.5 rounded-lg bg-[#10192a]/80 p-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
      <Control
        label={onTop ? gt("Stop keeping on top") : gt("Keep on top")}
        onClick={() => setOnTop(!onTop)}
      >
        {onTop ? <PushPinSlashIcon /> : <PushPinIcon />}
      </Control>
      <Control
        label={filled ? gt("Leave full screen") : gt("Full screen")}
        onClick={() => fill(!filled)}
      >
        {filled ? <ArrowsInSimpleIcon /> : <ArrowsOutSimpleIcon />}
      </Control>
      <Control
        label={gt("Close")}
        onClick={() =>
          void getCurrentWindow()
            .close()
            .catch(() => undefined)
        }
      >
        <XIcon />
      </Control>
    </div>
  );
}

function Control({
  label,
  onClick,
  children,
}: {
  readonly label: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Button
      size="icon-xs"
      variant="ghost"
      className="text-[#edf4ff] hover:bg-white/15 hover:text-white"
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}
