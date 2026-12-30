import type { BotAvatar } from "@kingscode/protocol";
import type { Rive, ViewModelInstance } from "@rive-app/webgl2";
import { useEffect, useReducer, useRef, useState } from "react";

import poster from "../../assets/kingscode-bot.webp";
import { useKingsBotEvents, type KingsBotEvent } from "./kingsBotEvents";
import { bindKingsBotInputs, requestKingsBotGesture } from "./kingsBotInputs";
import { BOT_FINISHES, BOT_SPRITE_COLUMNS, resolveBotShape } from "./kingsBotSettings";
import type { BotAvatarReaction, BotMood } from "./botAvatar.logic";
import { type KingsBotActivity, kingsBotGesture, kingsBotPose } from "./kingsBot.logic";
import { kingsBotCanvasSize } from "./kingsBotCanvas.logic";
import type { KingsBotBackend } from "./kingsBotRuntime";

// React Compiler cannot lower a dynamic import inside the component.
const loadKingsBotRuntime = () => import("./kingsBotRuntime");

/** A cold start on a busy integrated GPU can take over half a minute. */
const LOAD_TIMEOUT_MS = 60_000;

// Keep large grids from exhausting the webview's WebGL contexts. Visible avatars
// beyond this budget retain the animated fallback until a canvas becomes free.
const visible = new Set<(active: boolean) => void>();
function allocateCanvases() {
  let index = 0;
  for (const activate of visible) activate(index++ < 8);
}

/** Only the avatar picker exposes controls for the local preview instance. */
export interface KingsBotPreview {
  readonly onModel: (model: ViewModelInstance | null) => void;
  readonly fetchActive: boolean;
}

interface Props {
  readonly botId: string | undefined;
  readonly avatar: BotAvatar;
  readonly preview: KingsBotPreview | undefined;
  readonly gentle: boolean;
  readonly dock: boolean;
  readonly mood: BotMood;
  readonly reaction: BotAvatarReaction;
  readonly activity: KingsBotActivity | undefined;
  readonly liveEvent?: KingsBotEvent | undefined;
  readonly welcome: boolean;
  readonly interactive: boolean;
  readonly animate: boolean;
  readonly gazeTarget?: { readonly x: number; readonly y: number } | null;
}

/** Reserve a live canvas only while visible. The fallback matches the saved appearance. */
export function KingsBotAvatar(props: Props) {
  const column = BOT_SPRITE_COLUMNS[resolveBotShape(props.avatar.botShape)];
  const row = Math.max(0, BOT_FINISHES.indexOf(props.avatar.finish ?? BOT_FINISHES[0]));
  const host = useRef<HTMLSpanElement>(null);
  const [active, setActive] = useState(false);
  const [failed, setFailed] = useState(false);
  // A canvas keeps its first graphics context, so switching renderer needs a new one.
  const [renderer, retryWithWebGl] = useReducer((count: number) => count + 1, 0);

  useEffect(() => {
    const element = host.current;
    if (!element || !props.animate || failed) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) visible.add(setActive);
      else {
        visible.delete(setActive);
        setActive(false);
      }
      allocateCanvases();
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      visible.delete(setActive);
      allocateCanvases();
    };
  }, [props.animate, failed]);

  return (
    <span
      ref={host}
      className="relative block size-full has-[canvas[data-ready=true]]:[&>span]:hidden"
    >
      <span className="bot-avatar-stage bot-avatar-breathe block size-full overflow-hidden">
        <img
          src={poster}
          alt=""
          draggable={false}
          className="size-[500%] max-w-none"
          style={{ transform: `translate(${-20 * column}%, ${-20 * row}%)` }}
        />
      </span>
      {props.animate && active && !failed && (
        <LiveKingsBot
          key={`${renderer}:${props.interactive}`}
          {...props}
          onFail={setFailed}
          onWebGpuFail={retryWithWebGl}
        />
      )}
    </span>
  );
}

function LiveKingsBot({
  mood,
  reaction,
  activity,
  liveEvent,
  welcome,
  interactive,
  botId,
  avatar,
  preview,
  gentle,
  dock,
  gazeTarget,
  onFail,
  onWebGpuFail,
}: Props & {
  readonly onFail: (failed: boolean) => void;
  readonly onWebGpuFail: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [model, setModel] = useState<ViewModelInstance | null>(null);
  const local = useKingsBotEvents(liveEvent === undefined ? botId : undefined);
  const live = liveEvent ?? local;
  const phase =
    activity === "Offline" ||
    mood === "paused" ||
    mood === "waking" ||
    (live?.activity === "Idle" && (activity || mood === "needs-you"))
      ? undefined
      : live;
  const cues = useRef(new Set<string>());
  const task = phase?.cueId.split(":")[0];
  const previous = useRef<BotMood | null>(null);

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    let disposed = false;
    let confirmed = false;
    let readyModel: ViewModelInstance | undefined;
    let player: Rive | undefined;
    let backend: KingsBotBackend | undefined;
    let rejectBackend: (() => void) | undefined;
    let deadline: number | undefined;
    let nextSample = 0;
    const sample = document.createElement("canvas");
    sample.width = sample.height = 16;
    const context = sample.getContext("2d", { willReadFrequently: true });
    function confirm() {
      if (!readyModel) return;
      window.clearTimeout(deadline);
      confirmed = true;
      setModel(readyModel);
      readyModel = undefined;
    }
    // Some graphics backends report ready while displaying a transparent stage. This must run
    // right after Rive draws: the browser clears the buffer once it has shown the frame.
    function verifyPixels() {
      if (disposed || confirmed || document.hidden || !element || !readyModel || !context) return;
      // Reading a WebGPU canvas back can stall integrated GPUs for seconds, and WebGPU reports
      // its failures before the artboard gets this far.
      if (backend === "webgpu") return confirm();
      if (performance.now() < nextSample) return;
      nextSample = performance.now() + 100;
      context.clearRect(0, 0, 16, 16);
      context.drawImage(element, 0, 0, 16, 16);
      const pixels = context.getImageData(0, 0, 16, 16).data;
      if (pixels.some((value, index) => index % 4 !== 3 && value > 32)) confirm();
    }
    const fail = () => {
      if (disposed) return;
      window.clearTimeout(deadline);
      if (backend !== "webgpu") return onFail(true);
      rejectBackend?.();
      onWebGpuFail();
    };
    function armDeadline() {
      window.clearTimeout(deadline);
      if (disposed || confirmed || document.hidden) return;
      deadline = window.setTimeout(() => {
        // Giving up while shaders compile would throw that work away. Keep the poster meanwhile.
        if (player?.pendingShaderBuilds) armDeadline();
        else fail();
      }, LOAD_TIMEOUT_MS);
    }
    const visibility = () => {
      const visible = player?.viewModelInstance?.boolean("visible");
      if (visible) visible.value = !document.hidden;
      if (document.hidden) {
        player?.stopRendering();
        window.clearTimeout(deadline);
      } else {
        player?.startRendering();
        armDeadline();
      }
    };
    element.addEventListener("webglcontextlost", fail);
    document.addEventListener("visibilitychange", visibility);
    armDeadline();
    const resize = () => {
      const pixels = kingsBotCanvasSize(element, element.clientWidth, devicePixelRatio);
      if (pixels === null) return;
      element.width = element.height = pixels;
      player?.resizeToCanvas();
      player?.drawFrame();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    window.addEventListener("resize", resize);

    async function start(target: HTMLCanvasElement) {
      const { loadKingsBot, rejectWebGpu } = await loadKingsBotRuntime();
      const { Rive, buffer, ...loaded } = await loadKingsBot();
      if (disposed) return;
      backend = loaded.backend;
      rejectBackend = rejectWebGpu;
      resize();
      player = new Rive({
        canvas: target,
        buffer,
        artboard: "AB_KingsBot_Master",
        stateMachine: "SM_KingsBot",
        enableGPUCanvas: true,
        useReplayWorker: false,
        autoBind: true,
        autoplay: true,
        enableSettling: false,
        enableRiveAssetCDN: false,
        shouldDisableGamepad: true,
        shouldDisableRiveListeners: !interactive,
        onLoadError: fail,
        onAdvance() {
          // Drawing follows in this same task, so a microtask sees the finished frame.
          if (readyModel) queueMicrotask(verifyPixels);
        },
        onLoad() {
          if (disposed) return;
          const vm = player?.viewModelInstance;
          const ready = vm?.boolean("runtimeReady");
          if (!vm || !ready) return fail();
          if (player) player.volume = 0;
          vm.boolean("active")!.value = true;
          vm.boolean("visible")!.value = !document.hidden;
          const bind = () => {
            if (disposed || !ready.value || confirmed || readyModel) return;
            readyModel = vm;
          };
          ready.on(bind);
          bind();
          if (document.hidden) player?.stopRendering();
        },
      });
    }
    void start(element).catch(fail);
    return () => {
      disposed = true;
      observer.disconnect();
      window.removeEventListener("resize", resize);
      window.clearTimeout(deadline);
      document.removeEventListener("visibilitychange", visibility);
      element.removeEventListener("webglcontextlost", fail);
      player?.cleanup();
    };
  }, [interactive, onFail, onWebGpuFail]);

  const onModel = preview?.onModel;
  useEffect(() => {
    if (!model) return;
    onModel?.(model);
    return () => onModel?.(null);
  }, [model, onModel]);

  const canvasHovered = useRef(false);

  useEffect(() => {
    if (!interactive || !model || !canvas.current) return;
    const element = canvas.current;
    const onEnter = () => {
      canvasHovered.current = true;
    };
    const onLeave = () => {
      canvasHovered.current = false;
    };
    element.addEventListener("pointerenter", onEnter);
    element.addEventListener("pointerleave", onLeave);
    element.addEventListener("pointercancel", onLeave);
    const cleanup = bindKingsBotInputs(element, model);
    return () => {
      element.removeEventListener("pointerenter", onEnter);
      element.removeEventListener("pointerleave", onLeave);
      element.removeEventListener("pointercancel", onLeave);
      canvasHovered.current = false;
      cleanup();
    };
  }, [interactive, model]);

  useEffect(() => {
    if (!model || canvasHovered.current) return;
    const px = model.number("pointerX");
    const py = model.number("pointerY");
    const inside = model.boolean("pointerInside");
    if (!px || !py || !inside) return;
    if (gazeTarget) {
      px.value = Math.max(-1, Math.min(1, gazeTarget.x));
      py.value = Math.max(-1, Math.min(1, gazeTarget.y));
      inside.value = true;
    } else if (gazeTarget === null) {
      px.value = 0;
      py.value = 0;
      inside.value = false;
    }
  }, [model, gazeTarget?.x, gazeTarget?.y, gazeTarget === null]);

  useEffect(() => {
    if (!model) return;
    model.enum("botShape")!.value = resolveBotShape(avatar.botShape);
    model.enum("finish")!.value = avatar.finish ?? BOT_FINISHES[0];
    model.boolean("gentleMotion")!.value = gentle;
    model.boolean("fetchActive")!.value = preview?.fetchActive ?? false;
    model.number("dockEdge")!.value = dock ? -1 : 0;
  }, [model, avatar.botShape, avatar.finish, gentle, preview?.fetchActive, dock]);

  useEffect(() => {
    if (!model) return;
    model.number("contextUsage")!.value = phase?.contextUsage ?? 0;
  }, [model, phase?.contextUsage]);

  useEffect(() => {
    if (!model) return;
    const rate = model.number("tokenRate")!;
    // A burst is a live signal only while text is arriving. Silence lets Rive detect stalls.
    rate.value = phase?.streamLength ? 1 : 0;
    if (!rate.value) return;
    const timer = window.setTimeout(() => {
      rate.value = 0;
    }, 300);
    return () => window.clearTimeout(timer);
  }, [model, phase?.streamLength, phase?.messageId]);

  useEffect(() => {
    cues.current.clear();
  }, [task]);

  useEffect(() => {
    if (!model) return;
    const pose = kingsBotPose(mood, reaction, activity);
    const motion = model.enum("activity");
    const next = phase?.activity ?? pose.activity;
    if (motion?.values.includes(next)) motion.value = next;
    else if (motion?.values.includes(pose.activity)) motion.value = pose.activity;
    const expression = model.enum("expressionOverride");
    const face = phase ? (phase.expression ?? "Auto") : pose.expression;
    if (expression?.values.includes(face)) expression.value = face;
    else if (expression?.values.includes("Auto")) expression.value = "Auto";
    const gesture = phase
      ? phase.gesture
      : activity
        ? null
        : kingsBotGesture(previous.current, mood, welcome);
    previous.current = mood;
    if (gesture && (!phase || !cues.current.has(phase.cueId))) {
      requestKingsBotGesture(model, gesture);
      if (phase) cues.current.add(phase.cueId);
    }
  }, [
    model,
    mood,
    reaction,
    activity,
    welcome,
    phase?.activity,
    phase?.expression,
    phase?.gesture,
    phase?.cueId,
  ]);

  return (
    <canvas
      ref={canvas}
      data-ready={model !== null}
      className="absolute inset-0 size-full opacity-0 data-[ready=true]:opacity-100"
    />
  );
}
