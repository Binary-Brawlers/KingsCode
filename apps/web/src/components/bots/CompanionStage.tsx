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
import type { KnightsTableState } from "../knights/KnightsHall";
import { KnightScene as SoloKnight } from "../knights/KnightScene";
import { KnightsHallStage } from "../knights/KnightsHallStage";
import type { KnightScene } from "../knights/knightScenes.logic";
import { Button } from "../ui/button";
import { COMPANION_CHANNEL, type CompanionRequest, type CompanionUpdate } from "./companion";

const NO_SCENES: ReadonlyArray<KnightScene> = [];

/** The hall, filling a window that is moved by dragging the picture. */
export function CompanionStage() {
  const gt = useGT();
  const channel = useRef<BroadcastChannel | null>(null);
  const [table, setTable] = useState<KnightsTableState | null>(null);
  const [scenes, setScenes] = useState(NO_SCENES);

  useEffect(() => {
    const opened = new BroadcastChannel(COMPANION_CHANNEL);
    channel.current = opened;
    const ready = () => opened.postMessage({ type: "ready" } satisfies CompanionRequest);
    opened.onmessage = ({ data }: MessageEvent<CompanionUpdate>) => {
      if (data.type === "table") setTable(data.table);
      else if (data.type === "scenes") setScenes(data.scenes);
      else ready();
    };
    ready();
    return () => {
      channel.current = null;
      opened.close();
    };
  }, []);

  const [director, setDirector] = useState(false);
  const [focus, setFocus] = useState("");
  const knights = table?.seats.filter((knight) => knight !== null) ?? [];
  return (
    <main className="group relative h-dvh overflow-hidden bg-[#10192a] text-[#edf4ff] select-none">
      {knights.length === 1 && knights[0] ? (
        <div
          className="size-full cursor-pointer"
          onPointerDown={() =>
            isTauriRuntime() &&
            void getCurrentWindow()
              .startDragging()
              .catch(() => undefined)
          }
          onDoubleClick={() =>
            channel.current?.postMessage({ type: "open", botId: knights[0]!.id })
          }
        >
          <SoloKnight look={knights[0].look} state={knights[0].state} className="size-full" />
        </div>
      ) : knights.length > 0 && table ? (
        <KnightsHallStage
          {...table}
          camera={focus ? "Speaker" : director ? "Auto" : "YourSeat"}
          focusId={focus}
          scenes={scenes}
          className="size-full"
          onOpen={(botId) =>
            channel.current?.postMessage({ type: "open", botId } satisfies CompanionRequest)
          }
          onDrag={() =>
            isTauriRuntime() &&
            void getCurrentWindow()
              .startDragging()
              .catch(() => undefined)
          }
          fallback={
            <Notice>
              {knights.map((knight) => `${knight.name}: ${knight.status}`).join("\n")}
            </Notice>
          }
        />
      ) : (
        <Notice>
          {table ? gt("No knight is working right now") : gt("Connecting to KingsCode…")}
        </Notice>
      )}
      {knights.length > 1 && (
        <div className="absolute bottom-2 left-2 flex gap-2 rounded-lg bg-black/70 p-1.5 text-xs opacity-0 group-hover:opacity-100 focus-within:opacity-100">
          <button
            type="button"
            onClick={() => {
              setFocus("");
              setDirector(!director);
            }}
          >
            {director ? gt("Director") : gt("Ambient")}
          </button>
          <select
            className="bg-slate-900"
            value={focus}
            onChange={(e) => setFocus(e.target.value)}
            aria-label={gt("Focus")}
          >
            <option value="">{gt("Everyone")}</option>
            {knights.map((k) => (
              <option key={k.id} value={k.id}>
                {k.name}
              </option>
            ))}
          </select>
        </div>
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
      className="absolute inset-0 grid place-items-center px-6 text-center text-sm whitespace-pre-line"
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
    <div className="absolute top-2 right-2 flex gap-0.5 rounded-lg bg-[#10192a]/80 p-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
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
