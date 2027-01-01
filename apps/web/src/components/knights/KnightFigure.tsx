/** One living knight, for an agent's own page and for its wardrobe. */
import type { Rive, ViewModelInstance } from "@rive-app/webgl2";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import type { BotAvatarReaction } from "../bots/botAvatar.logic";
import { bindKingsBotInputs, requestKingsBotGesture } from "../bots/kingsBotInputs";
import { loadRiveRenderer, rejectWebGpu } from "../bots/kingsBotRuntime";
import { useEffectiveBotMotion } from "../bots/kingsBotSettings";
import { desktopDrawsInSoftware } from "../bots/softwareGraphics";
import type { KnightLook } from "./knightLook.logic";
import { applyLook, applyState, loadKnightsFile, setChoice, setFlag, setNumber } from "./knightModel";
import { KnightPicture } from "./KnightPicture";
import type { KnightState } from "./knightState.logic";

const MAX_PIXELS = 1_000;
/** Text counts as arriving for this long after the last of it. */
const WRITING_MS = 300;

const FACES = {
  none: "Auto",
  eager: "Happy",
  sleepy: "Sleepy",
  worried: "Concerned",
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
  writtenLength = 0,
  gaze = null,
  interactive = true,
  className,
}: {
  readonly look: KnightLook;
  /** What it is doing. Without it the knight simply stands there. */
  readonly state?: KnightState;
  /** A face for something you are about to do, such as pausing it. */
  readonly reaction?: BotAvatarReaction;
  /** How much of its reply has arrived. Its mouth moves while this grows. */
  readonly writtenLength?: number;
  /** Where to look, from -1 to 1, while nobody points at it. */
  readonly gaze?: KnightGaze | null;
  /** Follows and answers the pointer. */
  readonly interactive?: boolean;
  readonly className?: string;
}) {
  const still = useKnightsStill();
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const alive = !still && !failed && !desktopDrawsInSoftware();
  return (
    <span aria-hidden="true" className={cn("relative block shrink-0", className)}>
      {alive && ready ? null : <KnightPicture look={look} className="size-full" />}
      {alive ? (
        <LivingKnight
          look={look}
          reaction={reaction}
          writtenLength={writtenLength}
          gaze={gaze}
          interactive={interactive}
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
  writtenLength,
  gaze,
  interactive,
  onReady,
  onFail,
}: {
  readonly look: KnightLook;
  readonly state?: KnightState;
  readonly reaction: BotAvatarReaction;
  readonly writtenLength: number;
  readonly gaze: KnightGaze | null;
  readonly interactive: boolean;
  readonly onReady: (ready: boolean) => void;
  readonly onFail: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [model, setModel] = useState<ViewModelInstance | null>(null);
  const [attempt, setAttempt] = useState(0);
  const dress = useEffectEvent((knight: ViewModelInstance) => {
    applyLook(knight, look);
    if (state) applyState(knight, state);
  });
  const report = useEffectEvent(onReady);
  const fail = useEffectEvent(onFail);

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    let disposed = false;
    let player: Rive | undefined;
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
      let frames = 0;
      player = new runtime.Rive({
        canvas: element,
        buffer,
        artboard: "AB_Knight",
        stateMachine: "SM_Knight",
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
          // The first frames of a new canvas can be empty: keep the still picture until then.
          if (frames < 3 && ++frames === 3) {
            const knight = player?.viewModelInstance;
            if (disposed || !knight) return;
            setModel(knight);
            report(true);
          }
        },
        onLoad() {
          const knight = player?.viewModelInstance;
          if (disposed) return;
          if (!knight) return broken();
          if (player) player.volume = 0;
          dress(knight);
          setFlag(knight, "active", true);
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
    if (model) setChoice(model, "expressionOverride", FACES[reaction]);
  }, [model, reaction]);

  const cue = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!model || !state) return;
    applyState(model, state);
    // What had already happened when the page opened is not played again.
    const before = cue.current;
    cue.current = state.cueId;
    if (before === undefined || state.cueId === null || state.cueId === before) return;
    if (state.gesture) requestKingsBotGesture(model, state.gesture);
  }, [model, state]);

  const written = useRef(writtenLength);
  useEffect(() => {
    const grew = writtenLength > written.current;
    written.current = writtenLength;
    if (!model || !grew) return;
    setNumber(model, "tokenRate", 1);
    const timer = window.setTimeout(() => stopWriting(model), WRITING_MS);
    return () => {
      window.clearTimeout(timer);
      stopWriting(model);
    };
  }, [model, writtenLength]);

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
    const unbind = bindKingsBotInputs(element, model);
    // Bound after the pointer inputs, so it has the last word when the pointer leaves.
    element.addEventListener("pointerleave", lookBack);
    return () => {
      element.removeEventListener("pointerleave", lookBack);
      unbind();
      // A drag takes the pointer away in the middle of a press.
      release(model);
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

// The canvas may already be taken down when these run, and its inputs with it.
function stopWriting(model: ViewModelInstance) {
  const rate = model.number("tokenRate");
  if (rate) rate.value = 0;
}

function release(model: ViewModelInstance) {
  const pressed = model.boolean("pressed");
  if (pressed) pressed.value = false;
}

function lookTowards(model: ViewModelInstance, gazing: boolean, x: number, y: number) {
  const across = model.number("pointerX");
  const down = model.number("pointerY");
  const inside = model.boolean("pointerInside");
  if (!across || !down || !inside) return;
  across.value = gazing ? x : 0;
  down.value = gazing ? y : 0;
  inside.value = gazing;
}
