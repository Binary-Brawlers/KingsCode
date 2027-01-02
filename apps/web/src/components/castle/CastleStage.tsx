/** The castle: the knights at work, their names, and what they need from you. */
import type { Rive, ViewModelInstance } from "@rive-app/webgl2";
import { useGT, useMessages } from "gt-react";
import { CaretLeftIcon, CaretRightIcon } from "@phosphor-icons/react";
import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import buildIcon from "../../assets/castle/build.png";
import designIcon from "../../assets/castle/design.png";
import finishedIcon from "../../assets/castle/finished.png";
import leadIcon from "../../assets/castle/lead.png";
import needsIcon from "../../assets/castle/needs.png";
import readIcon from "../../assets/castle/read.png";
import reviewIcon from "../../assets/castle/review.png";
import stoppedIcon from "../../assets/castle/stopped.png";
import waitingIcon from "../../assets/castle/waiting.png";
import writeIcon from "../../assets/castle/write.png";
import { cn } from "../../lib/utils";
import {
  loadRiveRenderer,
  openInBackground,
  rejectWebGpu,
  riveCanDraw,
} from "../bots/kingsBotRuntime";
import { desktopDrawsInSoftware } from "../bots/softwareGraphics";
import type { KnightRoom } from "../knights/knightLook.logic";
import { loadKnightsFile, setNumber } from "../knights/knightModel";
import {
  attend,
  type Attention,
  type Castle,
  type CastleKnight,
  type Handover,
  NOBODY,
} from "./castle.logic";
import { castleStatus } from "./castle.labels";
import { nameStarts } from "./castleNames.logic";
import { CastleLink } from "./castleLink";
import { type CastleActions, CastleSheet } from "./CastleSheet";

/** The longer side of the picture in real pixels. More costs time that small graphics chips lack. */
const MAX_PIXELS = 1_600;
/** A press that moves further than this, in pixels, is a drag. */
const DRAG_PIXELS = 4;
/** Somebody this close to the edge counts as out of view. */
const EDGE_PIXELS = 20;
const SIGN_MS = 8_000;

const ROOM_ICONS: Readonly<Record<KnightRoom, string>> = {
  Design: designIcon,
  Build: buildIcon,
  Read: readIcon,
  Review: reviewIcon,
  Write: writeIcon,
  Test: reviewIcon,
  Other: buildIcon,
};

function iconOf(knight: CastleKnight, leads: boolean): string {
  if (knight.doing === "failed") return stoppedIcon;
  if (knight.need !== null) return needsIcon;
  if (knight.doing === "finished") return finishedIcon;
  if (knight.doing === "ready" || knight.doing === "waiting") return waitingIcon;
  return leads ? leadIcon : ROOM_ICONS[knight.room];
}

interface Size {
  readonly width: number;
  readonly height: number;
}
/** How much the plates say. In the smallest window there are none, only a mark for who needs you. */
type Scale = "small" | "middle" | "wide" | "large";

function scaleOf({ width, height }: Size): Scale {
  if (width < 500 || height < 290) return "small";
  if (width >= 1000 && height >= 620) return "large";
  return width >= 780 ? "wide" : "middle";
}

interface Edges {
  readonly left: ReadonlyArray<string>;
  readonly right: ReadonlyArray<string>;
}
const NO_EDGES: Edges = { left: [], right: [] };
const NO_CAST: ReadonlyArray<CastleKnight> = [];

export function CastleStage({
  castle,
  handovers,
  calm,
  actions,
  onDrag,
  empty = null,
  wordless = false,
  className,
}: {
  readonly castle: Castle;
  /** New things between two knights. Each array is acted out once. */
  readonly handovers: ReadonlyArray<Handover>;
  /** Reduced motion: nobody walks and nothing slides. */
  readonly calm: boolean;
  readonly actions: CastleActions;
  /** The picture is being dragged. */
  readonly onDrag?: () => void;
  /** Shown while nobody is at work. */
  readonly empty?: ReactNode;
  /** Only the picture: no names, signs or questions. */
  readonly wordless?: boolean;
  readonly className?: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const plates = useRef(new Map<string, HTMLElement>());
  const nextSign = useRef<HTMLDivElement>(null);
  const bellSign = useRef<HTMLDivElement>(null);
  const [link, setLink] = useState<CastleLink | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(() => desktopDrawsInSoftware());
  const [cast, setCast] = useState(NO_CAST);
  const [edges, setEdges] = useState(NO_EDGES);
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  const [sheetHeight, setSheetHeight] = useState(0);

  const scale = scaleOf(size);
  const writing = useRef(false);
  const attention = useRef<Attention>(NOBODY);
  /** Who the view is with: somebody who needs you, or whoever you chose to look at. */
  const [attended, setAttended] = useState<string | null>(null);
  const [looked, setLooked] = useState<string | null>(null);

  const model = useRef<ViewModelInstance | null>(null);
  const begin = useEffectEvent((started: CastleLink) => {
    const now = performance.now();
    started.show(castle, now);
    started.focus(looked ?? attended);
    setCast(started.cast);
  });
  const settings = useEffectEvent((castleModel: ViewModelInstance) => {
    setNumber(castleModel, "calm", calm ? 1 : 0);
    setNumber(castleModel, "inset", sheetHeight);
  });

  /** Pins the names to the knights, and finds out who is outside the picture. */
  const pin = useEffectEvent((from: CastleLink) => {
    const box = host.current;
    if (!box) return;
    const { clientWidth: width } = box;
    const now = performance.now();
    const places = from.cast.flatMap((knight, index) =>
      calm || from.arrived(knight.id, now) ? [{ knight, ...from.place(index) }] : [],
    );
    const left: string[] = [];
    const right: string[] = [];
    /** Names on one floor, from left to right. */
    const rows = new Map<number, Array<{ readonly plate: HTMLElement; readonly x: number }>>();
    for (const place of places) {
      const plate = plates.current.get(place.knight.id);
      const seen = place.x > EDGE_PIXELS && place.x < width - EDGE_PIXELS;
      if (!seen) (place.x < width / 2 ? left : right).push(place.knight.id);
      if (!plate) continue;
      plate.dataset.seen = String(seen);
      if (!seen) continue;
      const floor = Math.max(
        ...places.filter(({ y }) => Math.abs(y - place.y) < 14).map(({ y }) => y),
      );
      rows.set(floor, [...(rows.get(floor) ?? []), { plate, x: place.x }]);
    }
    for (const [floor, row] of rows) {
      const widths = row.map(({ plate }) => plate.offsetWidth);
      const starts = nameStarts(
        row.map(({ x }) => x),
        widths,
        width,
      );
      row.forEach(({ plate }, index) => {
        plate.style.transform = `translate(${Math.round(starts[index]!)}px, ${Math.round(floor + 3)}px)`;
      });
    }
    for (const [element, name] of [
      [nextSign.current, "next"],
      [bellSign.current, "bell"],
    ] as const) {
      if (!element) continue;
      const { x, y } = from.sign(name);
      const seen = x > EDGE_PIXELS && x < width - EDGE_PIXELS && y > 0;
      element.dataset.seen = String(seen);
      if (seen)
        element.style.transform = `translate(${Math.round(Math.max(4, Math.min(x - element.offsetWidth / 2, width - element.offsetWidth - 4)))}px, ${Math.round(y + 3)}px)`;
    }
    setEdges((before) =>
      before.left.join() === left.join() && before.right.join() === right.join()
        ? before
        : { left, right },
    );
  });

  const wanted = castle.knights.length > 0;
  // Once built it stays, so the next work does not wait for the graphics again.
  const [opened, setOpened] = useState(wanted);
  if (wanted && !opened) setOpened(true);

  useEffect(() => {
    const box = host.current;
    const element = canvas.current;
    if (!box || !element || failed || !opened) return;
    let disposed = false;
    let player: Rive | undefined;
    let started: CastleLink | undefined;
    let shown = false;
    let onScreen = true;
    let drawable: (() => void) | undefined;

    const resize = () => {
      const { clientWidth, clientHeight } = box;
      if (clientWidth === 0 || clientHeight === 0) return;
      const sharp = Math.min(
        window.devicePixelRatio,
        2,
        MAX_PIXELS / Math.max(clientWidth, clientHeight),
      );
      if (model.current) {
        setNumber(model.current, "density", Math.max(sharp, 1.25));
        player?.resizeDrawingSurfaceToCanvas(sharp);
      } else {
        element.width = Math.round(clientWidth * sharp);
        element.height = Math.round(clientHeight * sharp);
      }
    };
    const rest = () => {
      if (document.hidden || !onScreen) player?.stopRendering();
      else player?.startRendering();
    };

    async function start() {
      const [{ runtime, backend }, buffer] = await Promise.all([
        loadRiveRenderer(),
        loadKnightsFile(),
      ]);
      if (disposed || !element) return;
      const broken = () => {
        if (disposed) return;
        if (backend !== "webgpu") return setFailed(true);
        rejectWebGpu();
        setAttempt((count) => count + 1);
      };
      drawable = openInBackground();
      player = new runtime.Rive({
        canvas: element,
        buffer,
        artboard: "Team",
        stateMachine: "Team",
        layout: new runtime.Layout({ fit: runtime.Fit.Layout }),
        enableGPUCanvas: true,
        useReplayWorker: false,
        autoBind: true,
        autoplay: true,
        enableSettling: false,
        enableRiveAssetCDN: false,
        shouldDisableGamepad: true,
        shouldDisableRiveListeners: true,
        onLoadError: broken,
        onAdvance() {
          if (disposed || !started || !model.current) return;
          if (!shown) {
            if (!model.current.boolean("ready")?.value) return;
            shown = true;
            const ready = started;
            void riveCanDraw().then(() => {
              drawable?.();
              if (!disposed) setLink(ready);
            });
          }
          if (started.flush(performance.now())) setCast(started.cast);
          pin(started);
        },
        onLoad() {
          if (disposed) return;
          const loaded = player?.viewModelInstance;
          if (!loaded) return broken();
          if (player) player.volume = 0;
          model.current = loaded;
          settings(loaded);
          resize();
          started = new CastleLink(loaded);
          begin(started);
          rest();
        },
      });
    }

    const bounds = new ResizeObserver(resize);
    bounds.observe(box);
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
      drawable?.();
      bounds.disconnect();
      view.disconnect();
      document.removeEventListener("visibilitychange", rest);
      started?.close();
      model.current = null;
      player?.cleanup();
      setLink(null);
    };
  }, [attempt, failed, opened]);

  useLayoutEffect(() => {
    const box = host.current;
    if (!box) return;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = box;
      setSize((before) =>
        before.width === width && before.height === height ? before : { width, height },
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    measure();
    return () => observer.disconnect();
  }, [failed]);

  // Before the handovers, so whoever receives something is already on the list.
  useEffect(() => {
    if (!link) return;
    link.show(castle, performance.now());
    setCast(link.cast);
  }, [link, castle]);

  useEffect(() => {
    if (link && handovers.length > 0) link.act(handovers, performance.now());
  }, [link, handovers]);

  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- a new question is an event: the bell rings once and the view goes there
  useEffect(() => {
    const { attention: now, rings } = attend(attention.current, castle, writing.current);
    attention.current = now;
    if (rings && !writing.current) setLooked(null);
    setAttended(now.id);
    if (rings) link?.ring();
  }, [link, castle]);

  useEffect(() => {
    link?.focus(looked ?? attended);
  }, [link, looked, attended, cast]);

  useEffect(() => {
    if (model.current) settings(model.current);
  }, [link, calm, sheetHeight]);

  const choose = (knight: CastleKnight) => {
    setLooked(knight.id);
    if (knight.need === null) return;
    attention.current = { ...attention.current, id: knight.id };
    setAttended(knight.id);
  };

  const asked = castle.knights.find(({ id, need }) => id === attended && need !== null);
  const sheet = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = sheet.current?.querySelector<HTMLElement>("[data-castle-sheet]");
    if (!element) return setSheetHeight(0);
    const measure = () =>
      // Opened over the whole picture it leaves nothing to make room for.
      setSheetHeight(element.offsetHeight > size.height * 0.8 ? 44 : element.offsetHeight);
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, [asked?.needKey, scale, size.height]);

  const started = cast.find(({ byItself }) => byItself);
  const [signFor, setSignFor] = useState<string | null>(null);
  // oxlint-disable-next-line kingscode/no-unreasoned-state-sync -- the sign is up for a moment when work starts by itself
  useEffect(() => {
    if (!started) return setSignFor(null);
    setSignFor(started.id);
    const timer = window.setTimeout(() => setSignFor(null), SIGN_MS);
    return () => window.clearTimeout(timer);
  }, [started?.id]);

  // A drag may start on a name or cross one, so it is followed on the whole stage.
  const pressedAt = useRef<{ readonly x: number; readonly y: number } | null>(null);
  const followDrag = (event: ReactPointerEvent) => {
    const from = pressedAt.current;
    if (!from || !onDrag) return;
    if (Math.hypot(event.clientX - from.x, event.clientY - from.y) <= DRAG_PIXELS) return;
    pressedAt.current = null;
    onDrag();
  };

  const drag = onDrag && {
    onPointerDown: (event: ReactPointerEvent) => {
      if (event.button === 0) pressedAt.current = { x: event.clientX, y: event.clientY };
    },
    onPointerMove: followDrag,
    onPointerUp: () => {
      pressedAt.current = null;
    },
    onPointerLeave: () => {
      pressedAt.current = null;
    },
  };

  if (failed) {
    return (
      <div
        ref={host}
        className={cn("relative overflow-hidden bg-[#9fd0ff] text-[#18181b]", className)}
        {...drag}
      >
        {wanted ? (
          <ul className="grid gap-1.5 p-4 text-[15px]">
            {castle.knights.map((knight) => (
              <li key={knight.id} className="flex items-center gap-2">
                <PixelIcon src={iconOf(knight, knight.id === castle.leaderId)} />
                <button
                  type="button"
                  className="rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1d4fd7]"
                  onClick={() => (knight.need ? choose(knight) : actions.open(knight.id))}
                >
                  <span className="font-medium">{knight.name}</span>{" "}
                  {castleStatus(knight, knight.id === castle.leaderId, messages)}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          empty
        )}
        {asked?.need ? (
          <CastleSheet
            key={asked.needKey}
            knight={asked}
            need={asked.need}
            small={scale === "small"}
            actions={actions}
            onWriting={(now) => {
              writing.current = now;
            }}
          />
        ) : null}
      </div>
    );
  }

  const edge = (side: "left" | "right") => {
    const Arrow = side === "left" ? CaretLeftIcon : CaretRightIcon;
    const knights = edges[side].flatMap((id) => cast.find((knight) => knight.id === id) ?? []);
    if (knights.length === 0) return null;
    return (
      <div
        className={cn(
          "absolute z-[1] flex -translate-y-1/2 flex-col items-center gap-1 bg-white px-1.5 py-2 text-[#1d4fd7] shadow-[0_2px_0_#b9c3dc,0_7px_16px_#10204a38]",
          side === "left" ? "left-0 rounded-r-[10px]" : "right-0 rounded-l-[10px]",
        )}
        style={{ top: (size.height - sheetHeight) / 2 }}
      >
        <Arrow aria-hidden="true" weight="bold" className="size-4" />
        {knights
          .toSorted((a, b) => Number(b.need !== null) - Number(a.need !== null))
          .map((knight) => {
            const label = `${knight.name}, ${castleStatus(knight, knight.id === castle.leaderId, messages)}`;
            return (
              <button
                key={knight.id}
                type="button"
                aria-label={label}
                title={label}
                className={cn(
                  "rounded-md p-1 hover:bg-[#e6eaf5] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1d4fd7]",
                  knight.need !== null && "bg-[#ffe0a6] hover:bg-[#ffd58a]",
                )}
                onClick={() => choose(knight)}
              >
                <PixelIcon src={iconOf(knight, knight.id === castle.leaderId)} />
              </button>
            );
          })}
      </div>
    );
  };

  return (
    <div
      ref={host}
      data-ready={link !== null}
      className={cn("relative overflow-hidden bg-[#9fd0ff] select-none", className)}
      {...drag}
    >
      <canvas
        ref={canvas}
        aria-hidden="true"
        className={cn(
          "absolute inset-0 size-full transition-opacity duration-300 motion-reduce:transition-none",
          link === null && "opacity-0",
        )}
      />
      {wanted || cast.length > 0 ? null : empty}
      {/* The smallest window has no room for names. The castle itself shows who needs you. */}
      {link === null || wordless || scale === "small"
        ? null
        : cast.map((knight) => {
            const status = castleStatus(knight, knight.id === castle.leaderId, messages);
            return (
              <button
                key={knight.id}
                ref={(element) => {
                  if (element) plates.current.set(knight.id, element);
                  else plates.current.delete(knight.id);
                }}
                type="button"
                aria-label={`${knight.name}, ${status}`}
                title={status}
                className={cn(
                  "invisible absolute top-0 left-0 flex items-center bg-white text-left whitespace-nowrap text-[#18181b] shadow-[0_2px_0_#b9c3dc,0_7px_16px_#10204a38] data-[seen=true]:visible focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1d4fd7]",
                  scale === "large"
                    ? "gap-2.5 rounded-[11px] py-1.5 pr-4 pl-2.5"
                    : "h-[30px] gap-1.5 rounded-lg pr-2.5 pl-1.5",
                  knight.need !== null &&
                    "bg-[#ffe9c2] shadow-[0_2px_0_#e0a860,0_7px_16px_#10204a38]",
                )}
                onClick={() => (knight.need ? choose(knight) : actions.open(knight.id))}
              >
                <PixelIcon
                  src={iconOf(knight, knight.id === castle.leaderId)}
                  large={scale === "large"}
                />
                <span
                  className={cn(
                    "min-w-0",
                    scale === "wide" && "flex items-baseline gap-1.5",
                    scale === "large" && "grid",
                  )}
                >
                  <span
                    className={cn(
                      "max-w-32 truncate font-medium",
                      scale === "large" ? "text-[17px] leading-tight" : "text-[14.5px]",
                    )}
                  >
                    {knight.name}
                  </span>
                  {scale === "middle" ? null : (
                    <span
                      className={cn(
                        "truncate text-[#42424c]",
                        scale === "large" ? "max-w-56 text-[15px]" : "max-w-44 text-[14.5px]",
                      )}
                    >
                      {status}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
      {link !== null && !wordless && castle.next !== null && scale !== "small" ? (
        <Sign ref={nextSign}>{gt("Next: {name}", { name: castle.next })}</Sign>
      ) : null}
      {link !== null && signFor !== null && scale !== "small" ? (
        <Sign ref={bellSign}>{gt("Started by itself")}</Sign>
      ) : null}
      {link === null || wordless ? null : edge("left")}
      {link === null || wordless ? null : edge("right")}
      {castle.more.length > 0 && scale !== "small" ? (
        <p className="absolute top-2 left-2 max-w-[60%] truncate rounded-lg bg-white px-2.5 py-1 text-sm text-[#18181b] shadow-[0_2px_0_#b9c3dc]">
          {gt("Also working: {names}", { names: castle.more.join(", ") })}
        </p>
      ) : null}
      <div ref={sheet} className="contents">
        {asked?.need ? (
          <CastleSheet
            key={asked.needKey}
            knight={asked}
            need={asked.need}
            small={scale === "small"}
            actions={actions}
            onWriting={(now) => {
              writing.current = now;
            }}
          />
        ) : null}
      </div>
    </div>
  );
}

function PixelIcon({ src, large = false }: { readonly src: string; readonly large?: boolean }) {
  return (
    <img
      src={src}
      alt=""
      draggable={false}
      // Pixels stay square only when enlarged by whole or half steps.
      className={cn("shrink-0 [image-rendering:pixelated]", large ? "size-8" : "size-6")}
    />
  );
}

function Sign({
  ref,
  children,
}: {
  readonly ref: React.Ref<HTMLDivElement>;
  readonly children: string;
}) {
  return (
    <div
      ref={ref}
      title={children}
      className="invisible absolute top-0 left-0 max-w-[min(85%,22rem)] truncate rounded-lg bg-white px-2.5 py-1 text-sm whitespace-nowrap text-[#42424c] shadow-[0_2px_0_#b9c3dc,0_7px_16px_#10204a38] data-[seen=true]:visible"
    >
      {children}
    </div>
  );
}
