/** The knights' hall: one live picture for everybody at the table, with their names pinned to it. */
import type { Rive, ViewModelInstance } from "@rive-app/webgl2";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { loadRiveRenderer, rejectWebGpu } from "../bots/kingsBotRuntime";
import { KnightHallLink, type SeatedKnight } from "./knightHallLink";
import { loadKnightsFile } from "./knightModel";
import type { KnightScene } from "./knightScenes.logic";
import { KNIGHT_SEATS } from "./knightSeats.logic";

export interface StageKnight extends SeatedKnight {
  readonly name: string;
  /** What it is doing, in a few words, for the name's label. */
  readonly status: string;
  /** How much of its reply has arrived. */
  readonly writtenLength: number;
}

/** The longer side of the picture in real pixels. More costs time that small graphics chips lack. */
const MAX_PIXELS = 1_600;
/** Text counts as arriving for this long after the last of it. */
const WRITING_MS = 300;
/** A press that moves further than this, in pixels, is a drag. */
const DRAG_PIXELS = 4;
/** How long the hall sees a click as pressed, so that no frame can miss it. */
const CLICK_MS = 80;

export function KnightsHallStage({
  camera = "YourSeat",
  focusId,
  seats,
  scenes,
  night = false,
  still = false,
  onOpen,
  onDrag,
  fallback = null,
  className,
}: {
  readonly camera?: "YourSeat" | "Auto" | "Speaker";
  readonly focusId?: string | undefined;
  /** One entry for each place at the table. */
  readonly seats: ReadonlyArray<StageKnight | null>;
  /** New things between two knights. Each array is acted out once. */
  readonly scenes: ReadonlyArray<KnightScene>;
  readonly night?: boolean;
  /** Reduced motion: knights change places at once and the camera does not travel. */
  readonly still?: boolean;
  readonly onOpen: (botId: string) => void;
  /** The picture is being dragged. Pressing a knight then only counts once it is let go. */
  readonly onDrag?: () => void;
  /** Shown until the hall is ready, and in its place where it cannot be drawn. */
  readonly fallback?: ReactNode;
  readonly className?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const names = useRef<Array<HTMLButtonElement | null>>([]);
  const [hall, setHall] = useState<ViewModelInstance | null>(null);
  const [link, setLink] = useState<KnightHallLink | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);

  const seatsNow = useEffectEvent(() => seats);
  const settings = useEffectEvent((model: ViewModelInstance) => {
    const focus = seats.findIndex((seat) => seat?.id === focusId);
    model.enum("shot")!.value = camera === "Speaker" && focus < 0 ? "YourSeat" : camera;
    model.number("speaker")!.value = camera === "Speaker" ? focus + 1 : 0;
    model.boolean("night")!.value = night;
    model.boolean("reducedMotion")!.value = still;
  });
  const open = useEffectEvent(onOpen);

  useEffect(() => {
    const box = host.current;
    const element = canvas.current;
    if (!box || !element) return;
    let disposed = false;
    let player: Rive | undefined;
    let joined: KnightHallLink | undefined;
    let onScreen = true;

    const resize = () => {
      const { clientWidth, clientHeight } = box;
      if (clientWidth === 0 || clientHeight === 0) return;
      const scale = Math.min(
        window.devicePixelRatio,
        MAX_PIXELS / Math.max(clientWidth, clientHeight),
      );
      const resolution = player?.viewModelInstance?.number("resolution");
      if (resolution) resolution.value = Math.round(Math.max(clientWidth, clientHeight) * scale);
      if (joined) {
        // Resizes the scene as well as the canvas, so the hall frames itself anew.
        player?.resizeDrawingSurfaceToCanvas(scale);
      } else {
        element.width = Math.round(clientWidth * scale);
        element.height = Math.round(clientHeight * scale);
      }
    };
    const rest = () => {
      if (document.hidden || !onScreen) player?.stopRendering();
      else player?.startRendering();
    };
    const pinNames = () => {
      if (!joined) return;
      for (let index = 0; index < KNIGHT_SEATS; index++) {
        const label = names.current[index];
        if (!label) continue;
        const { x, y, size, seen } = joined.place(index);
        label.dataset.seen = String(seen);
        label.style.transform =
          `translate(${(x * box.clientWidth).toFixed(1)}px, ` +
          `${((y + size * 1.32) * box.clientHeight).toFixed(1)}px) translateX(-50%)`;
      }
    };

    async function start() {
      const [{ runtime, backend }, buffer] = await Promise.all([
        loadRiveRenderer(),
        loadKnightsFile(),
      ]);
      if (disposed || !element) return;
      const fail = () => {
        if (disposed) return;
        if (backend !== "webgpu") return setFailed(true);
        rejectWebGpu();
        setAttempt((count) => count + 1);
      };
      player = new runtime.Rive({
        canvas: element,
        buffer,
        artboard: "AB_Hall",
        stateMachine: "SM_Hall",
        layout: new runtime.Layout({ fit: runtime.Fit.Layout }),
        enableGPUCanvas: true,
        useReplayWorker: false,
        autoBind: true,
        autoplay: true,
        enableSettling: false,
        enableRiveAssetCDN: false,
        shouldDisableGamepad: true,
        shouldDisableRiveListeners: true,
        onLoadError: fail,
        onAdvance() {
          joined?.flush(performance.now());
          pinNames();
        },
        onLoad() {
          if (disposed) return;
          const model = player?.viewModelInstance;
          if (!model) return fail();
          if (player) player.volume = 0;
          // Everybody is seated before the first picture, so nobody walks in only because the app opened.
          joined = new KnightHallLink(model);
          joined.update(seatsNow());
          settings(model);
          resize();
          setLink(joined);
          const picked = model.number("picked")!;
          model.trigger("pick")!.on(() => {
            const id = joined?.seated(picked.value);
            if (id) open(id);
          });
          const ready = model.boolean("runtimeReady")!;
          const show = () => {
            if (!disposed && ready.value) setHall(model);
          };
          ready.on(show);
          show();
          rest();
        },
      });
    }

    const size = new ResizeObserver(resize);
    size.observe(box);
    const view = new IntersectionObserver(([entry]) => {
      onScreen = entry?.isIntersecting ?? true;
      rest();
    });
    view.observe(box);
    document.addEventListener("visibilitychange", rest);
    resize();
    start().catch(() => {
      if (!disposed) setFailed(true);
    });
    return () => {
      disposed = true;
      size.disconnect();
      view.disconnect();
      document.removeEventListener("visibilitychange", rest);
      joined?.close();
      player?.cleanup();
      setHall(null);
      setLink(null);
    };
  }, [attempt]);

  useEffect(() => {
    link?.update(seats);
  }, [link, seats]);

  useEffect(() => {
    if (link && scenes.length > 0) link.act(scenes);
  }, [link, scenes]);

  useEffect(() => {
    if (!hall) return;
    settings(hall);
  }, [hall, night, still, camera, focusId, seats]);

  const point = (event: React.PointerEvent, pressed?: boolean) => {
    if (!hall || !host.current) return;
    const box = host.current.getBoundingClientRect();
    hall.number("pointerX")!.value = ((event.clientX - box.left) / box.width) * 2 - 1;
    hall.number("pointerY")!.value = ((event.clientY - box.top) / box.height) * 2 - 1;
    hall.boolean("pointerInside")!.value = true;
    if (pressed !== undefined) hall.boolean("pressed")!.value = pressed;
  };
  const leave = () => {
    if (!hall) return;
    hall.boolean("pointerInside")!.value = false;
    hall.boolean("pressed")!.value = false;
  };

  // A drag may start on a name or cross one, so it is followed on the whole stage.
  const pressedAt = useRef<{ readonly x: number; readonly y: number } | null>(null);
  const followDrag = (event: React.PointerEvent) => {
    const from = pressedAt.current;
    if (!from || !onDrag) return;
    if (Math.hypot(event.clientX - from.x, event.clientY - from.y) <= DRAG_PIXELS) return;
    pressedAt.current = null;
    leave();
    onDrag();
  };
  const letGo = (event: React.PointerEvent) => {
    const clicked = pressedAt.current !== null && event.target === canvas.current;
    pressedAt.current = null;
    if (!clicked) return;
    point(event, true);
    window.setTimeout(() => {
      // The hall may have been taken down since, and its inputs with it.
      const pressed = hall?.boolean("pressed");
      if (pressed) pressed.value = false;
    }, CLICK_MS);
  };

  return (
    <div
      ref={host}
      className={cn("relative overflow-hidden", className)}
      data-ready={hall !== null}
      {...(onDrag && {
        onPointerDown: (event: React.PointerEvent) => {
          if (event.button === 0) pressedAt.current = { x: event.clientX, y: event.clientY };
        },
        onPointerMove: followDrag,
        onPointerUp: letGo,
        onPointerLeave: () => {
          pressedAt.current = null;
        },
      })}
    >
      {hall === null ? fallback : null}
      {failed ? null : (
        <canvas
          ref={canvas}
          aria-hidden="true"
          className={cn("absolute inset-0 size-full", hall === null && "opacity-0")}
          onPointerMove={(event) => point(event)}
          onPointerDown={onDrag ? undefined : (event) => point(event, true)}
          onPointerUp={onDrag ? undefined : (event) => point(event, false)}
          onPointerLeave={leave}
          onPointerCancel={leave}
        />
      )}
      {hall === null
        ? null
        : seats.map((knight, index) =>
            knight === null ? null : (
              <button
                key={knight.id}
                ref={(element) => {
                  names.current[index] = element;
                }}
                type="button"
                className="absolute top-0 left-0 max-w-40 truncate rounded-full border border-amber-100/30 bg-slate-950/80 shadow-sm px-2 py-0.5 text-[11px] font-medium text-amber-50 opacity-0 transition-opacity focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[seen=true]:opacity-100"
                title={knight.status}
                aria-label={`${knight.name}, ${knight.status}`}
                onClick={() => onOpen(knight.id)}
              >
                {knight.state.needsYou > 0 || knight.state.activity === "AskPermission"
                  ? "⚑ "
                  : knight.state.activity === "Error"
                    ? "! "
                    : knight.state.worksFor
                      ? "↗ "
                      : ""}
                {knight.name}
              </button>
            ),
          )}
      {link === null
        ? null
        : seats.map((knight) =>
            knight === null ? null : (
              <Writing key={knight.id} id={knight.id} link={link} length={knight.writtenLength} />
            ),
          )}
    </div>
  );
}

/** Moves the knight's mouth while its reply is arriving. */
function Writing({
  id,
  link,
  length,
}: {
  readonly id: string;
  readonly link: KnightHallLink;
  readonly length: number;
}) {
  const before = useRef(length);
  useEffect(() => {
    const grew = length > before.current;
    before.current = length;
    if (!grew) return;
    link.setWriting(id, true);
    const timer = window.setTimeout(() => link.setWriting(id, false), WRITING_MS);
    return () => {
      window.clearTimeout(timer);
      link.setWriting(id, false);
    };
  }, [id, link, length]);
  return null;
}
