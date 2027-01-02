/** One living knight, for an agent's own page and for its wardrobe. */
import type { Rive, ViewModelInstance } from "@rive-app/webgl2";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import type { BotAvatarReaction } from "../bots/botAvatar.logic";
import {
  loadRiveRenderer,
  openInBackground,
  rejectWebGpu,
  riveCanDraw,
} from "../bots/kingsBotRuntime";
import { useEffectiveBotMotion } from "../bots/kingsBotSettings";
import { desktopDrawsInSoftware } from "../bots/softwareGraphics";
import type { KnightLook, KnightRoom } from "./knightLook.logic";
import { applyLook, applyState, loadKnightsFile, setChoice, setNumber } from "./knightModel";
import { KnightPicture } from "./KnightPicture";
import { KNIGHT_VIEWS } from "./knightPictures";
import type { KnightState } from "./knightState.logic";

const MAX_PIXELS = 1_000;
/** Enough to keep his cape alive without blowing it aside. */
const STAGE_WIND = 0.1;
const WAITING = { activity: "NeedsYou" } as const;

const FACES = {
  none: "Auto",
  eager: "Happy",
  sleepy: "Asleep",
  worried: "Sad",
} as const satisfies Record<BotAvatarReaction, string>;

export interface KnightGaze {
  readonly x: number;
  readonly y: number;
}

/** Reduced motion follows KingsCode's own setting, or the system's when none is chosen. */
export function useKnightsStill(): boolean {
  const motion = useEffectiveBotMotion();
  const system = useMediaQuery("(prefers-reduced-motion: reduce)");
  return motion === "reduced" || (motion === "system" && system);
}

export function KnightFigure({
  look,
  state,
  reaction = "none",
  room = "Other",
  gaze = null,
  interactive = true,
  onStage = false,
  className,
}: {
  readonly look: KnightLook;
  /** What it is doing. Without it the knight simply stands there. */
  readonly state?: KnightState;
  /** A face for something you are about to do, such as pausing it. */
  readonly reaction?: BotAvatarReaction;
  /** Its kind of work, which decides the tools it uses. */
  readonly room?: KnightRoom;
  /** Where to look, from -1 to 1, while nobody points at it. */
  readonly gaze?: KnightGaze | null;
  /** Follows and answers the pointer. */
  readonly interactive?: boolean;
  /** Stands on a painted floor, turned a little to your right, with hardly any wind. */
  readonly onStage?: boolean;
  readonly className?: string;
}) {
  const still = useKnightsStill();
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const alive = !still && !failed && !desktopDrawsInSoftware();
  return (
    <span aria-hidden="true" className={cn("relative block shrink-0", className)}>
      {alive && ready ? null : (
        <KnightPicture look={look} framing={onStage ? "Stage" : "Body"} className="size-full" />
      )}
      {alive ? (
        <LivingKnight
          look={look}
          reaction={reaction}
          room={room}
          gaze={gaze}
          interactive={interactive}
          onStage={onStage}
          onReady={setReady}
          onFail={() => setFailed(true)}
          {...(state === undefined ? {} : { state })}
        />
      ) : null}
    </span>
  );
}

function LivingKnight({
  look,
  state,
  reaction,
  room,
  gaze,
  interactive,
  onStage,
  onReady,
  onFail,
}: {
  readonly look: KnightLook;
  readonly state?: KnightState;
  readonly reaction: BotAvatarReaction;
  readonly room: KnightRoom;
  readonly gaze: KnightGaze | null;
  readonly interactive: boolean;
  readonly onStage: boolean;
  readonly onReady: (ready: boolean) => void;
  readonly onFail: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [model, setModel] = useState<ViewModelInstance | null>(null);
  const [attempt, setAttempt] = useState(0);
  const dress = useEffectEvent((knight: ViewModelInstance) => {
    applyLook(knight, look);
    if (onStage) {
      const { zoom, center, angle, height } = KNIGHT_VIEWS.Stage;
      setNumber(knight, "viewZoom", zoom);
      setNumber(knight, "viewCenter", center);
      setNumber(knight, "viewAngle", angle);
      setNumber(knight, "viewHeight", height);
      setNumber(knight, "wind", STAGE_WIND);
      setNumber(knight, "plumeWind", STAGE_WIND);
    }
    if (state) applyState(knight, state, room);
    else setChoice(knight, "activity", "Idle");
  });
  const report = useEffectEvent(onReady);
  const fail = useEffectEvent(onFail);

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    let disposed = false;
    let player: Rive | undefined;
    let drawable: (() => void) | undefined;
    const resize = () => {
      const pixels = Math.min(
        MAX_PIXELS,
        Math.round(Math.min(element.clientWidth, element.clientHeight) * window.devicePixelRatio),
      );
      if (pixels === 0) return;
      element.width = element.height = pixels;
      const resolution = player?.viewModelInstance?.number("resolution");
      if (resolution) resolution.value = Math.max(pixels, 256);
      player?.resizeToCanvas();
    };
    const rest = () => {
      if (document.hidden) player?.stopRendering();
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
        if (backend !== "webgpu") return fail();
        rejectWebGpu();
        setAttempt((count) => count + 1);
      };
      let drawn = false;
      drawable = openInBackground();
      player = new runtime.Rive({
        canvas: element,
        buffer,
        artboard: "Knight",
        stateMachine: "Aegis",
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
          if (drawn || !player?.viewModelInstance?.boolean("ready")?.value) return;
          drawn = true;
          // The still picture stays until the whole knight can be drawn.
          void riveCanDraw().then(() => {
            drawable?.();
            const knight = player?.viewModelInstance;
            if (disposed || !knight) return;
            setModel(knight);
            report(true);
          });
        },
        onLoad() {
          const knight = player?.viewModelInstance;
          if (disposed) return;
          if (!knight) return broken();
          if (player) player.volume = 0;
          dress(knight);
          resize();
          rest();
        },
      });
    }
    const size = new ResizeObserver(resize);
    size.observe(element);
    document.addEventListener("visibilitychange", rest);
    resize();
    start().catch(() => {
      if (!disposed) fail();
    });
    return () => {
      disposed = true;
      drawable?.();
      size.disconnect();
      document.removeEventListener("visibilitychange", rest);
      player?.cleanup();
      setModel(null);
      report(false);
    };
  }, [attempt]);

  useEffect(() => {
    if (model) applyLook(model, look);
  }, [model, look]);

  useEffect(() => {
    if (model) setChoice(model, "mood", FACES[reaction]);
  }, [model, reaction]);

  useEffect(() => {
    if (model && state) applyState(model, state, room);
  }, [model, state, room]);

  // Asked again for your answer: it makes the same movement once more.
  const reminder = state?.gesture === "Wave" ? state.cueId : null;
  useEffect(() => {
    if (!model || reminder === null) return;
    const { activity } = WAITING;
    setChoice(model, "activity", "None");
    const timer = window.setTimeout(() => setChoice(model, "activity", activity), 60);
    return () => window.clearTimeout(timer);
  }, [model, reminder]);

  const gazeX = gaze?.x ?? 0;
  const gazeY = gaze?.y ?? 0;
  const gazing = gaze !== null;
  useEffect(() => {
    if (!model) return;
    lookTowards(model, gazing, gazeX, gazeY);
  }, [model, gazing, gazeX, gazeY]);

  const lookBack = useEffectEvent(() => {
    if (model) lookTowards(model, gazing, gazeX, gazeY);
  });
  useEffect(() => {
    const element = canvas.current;
    if (!model || !element || !interactive) return;
    const follow = (event: PointerEvent) => {
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) return;
      lookTowards(
        model,
        true,
        ((event.clientX - box.left) / box.width) * 2 - 1,
        ((event.clientY - box.top) / box.height) * 2 - 1,
      );
    };
    element.addEventListener("pointermove", follow);
    element.addEventListener("pointerleave", lookBack);
    return () => {
      element.removeEventListener("pointermove", follow);
      element.removeEventListener("pointerleave", lookBack);
      lookBack();
    };
  }, [model, interactive]);

  return (
    <canvas
      ref={canvas}
      data-ready={model !== null}
      className="absolute inset-0 size-full opacity-0 data-[ready=true]:opacity-100"
    />
  );
}

function lookTowards(model: ViewModelInstance, gazing: boolean, x: number, y: number) {
  setNumber(model, "gazeX", gazing ? Math.max(-1, Math.min(1, x)) : 0);
  setNumber(model, "gazeY", gazing ? Math.max(-1, Math.min(1, y)) : 0);
}
