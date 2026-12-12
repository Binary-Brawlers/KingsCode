"use client";

import type { Rive, ViewModelInstance } from "@rive-app/webgl2";
import { useEffect, useRef, useState, type PointerEvent } from "react";

// Names and poster coordinates follow apps/web/src/components/bots/kingsBotSettings.ts.
export const bots = [
  { shape: "ClassicPod", finish: "SatinGraphite", position: "0% 0%" },
  { shape: "NekoCore", finish: "PearlWhite", position: "75% 25%" },
  { shape: "OrbiHalo", finish: "MidnightCobalt", position: "100% 50%" },
];

const poses = {
  Greeting: ["Idle", "Happy", "Wave"],
  Reviewing: ["Coding", "CodeEyes", "DiffReview"],
  Curious: ["Listening", "Starry", "CrownTip"],
  Building: ["Coding", "TerminalPrompt", "ToolCallDispatch"],
  Handoff: ["Listening", "RadarPulse", "SubagentHandoff"],
  Thinking: ["Thinking", "IdeaBulb", "Ponder"],
  Shipping: ["Success", "Delighted", "ShipIt"],
  Wink: ["Idle", "SparkleWink", "Salute"],
  Daydream: ["Idle", "SideEye", "JuggleCrown"],
  Working: ["Coding", "Determined", "Nod"],
  "Needs you": ["Listening", "Curious", "PermissionCheck"],
  Done: ["Success", "Delighted", "Celebrate"],
  Sleeping: ["Sleep", "Auto", null],
} as const;

export type BotState = keyof typeof poses;

export function BotPoster({ index }: { index: number }) {
  return (
    <span
      aria-hidden="true"
      className="bot-poster"
      style={{ backgroundPosition: bots[index].position }}
    />
  );
}

// The companion and the demo need independent GPU canvases but use the same file.
let artboard: Promise<ArrayBuffer> | undefined;

function loadArtboard() {
  artboard ??= fetch("/kingsbot/kingscode-bot.riv")
    .then((response) => {
      if (!response.ok) throw new Error("Could not load KingsBot");
      return response.arrayBuffer();
    })
    .catch((error: unknown) => {
      artboard = undefined;
      throw error;
    });
  return artboard;
}

export function KingsBot({
  index,
  state,
  playing,
  visible,
}: {
  index: number;
  state: BotState;
  playing: boolean;
  visible: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [model, setModel] = useState<ViewModelInstance | null>(null);

  const player = useRef<Rive | null>(null);
  const lastPose = useRef<string | null>(null);

  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    let disposed = false;
    let frame = 0;
    let timeout: number | undefined;
    const fail = () => {
      if (!disposed) {
        window.clearTimeout(timeout);
        cancelAnimationFrame(frame);
        setModel(null);
        player.current?.stopRendering();
      }
    };
    function resize() {
      if (!target?.clientWidth) return;
      const size = Math.min(512, Math.ceil(devicePixelRatio * target.clientWidth));
      if (target.width === size && target.height === size) return;
      target.width = target.height = size;
      player.current?.resizeToCanvas();
    }
    const observer = new ResizeObserver(resize);
    async function load(element: HTMLCanvasElement) {
      const [{ Rive, RuntimeLoader }, buffer] = await Promise.all([
        import("@rive-app/webgl2"),
        loadArtboard(),
      ]);
      if (disposed) return;
      RuntimeLoader.setWasmUrl("/kingsbot/rive.wasm");
      RuntimeLoader.setWasmFallbackUrl("/kingsbot/rive_fallback.wasm");
      timeout = window.setTimeout(fail, 30000);
      player.current = new Rive({
        canvas: element,
        buffer,
        artboard: "AB_KingsBot_Master",
        stateMachine: "SM_KingsBot",
        autoBind: true,
        autoplay: true,
        enableGPUCanvas: true,
        useReplayWorker: false,
        enableSettling: false,
        enableRiveAssetCDN: false,
        shouldDisableGamepad: true,
        shouldDisableRiveListeners: true,
        onLoadError: fail,
        onLoad() {
          const instance = player.current;
          if (disposed || !instance) return;
          instance.volume = 0;
          resize();
          observer.observe(element);
          const vm = instance.viewModelInstance;
          const runtimeReady = vm?.boolean("runtimeReady");
          if (!vm || !runtimeReady) return fail();
          vm.boolean("active")!.value = true;
          vm.boolean("visible")!.value = true;
          // Wait for the artboard to signal readiness. A GPU readback here
          // can stall WebKit or read a surface after the browser has cleared it.
          const bind = () => {
            if (disposed || !runtimeReady.value) return;
            runtimeReady.off(bind);
            window.clearTimeout(timeout);
            setModel(vm);
          };
          runtimeReady.on(bind);
          bind();
        },
      });
    }
    frame = requestAnimationFrame(() => void load(target).catch(fail));
    target.addEventListener("webglcontextlost", fail);
    return () => {
      disposed = true;
      window.clearTimeout(timeout);
      cancelAnimationFrame(frame);
      observer.disconnect();
      target.removeEventListener("webglcontextlost", fail);
      player.current?.cleanup();
      player.current = null;
    };
  }, []);

  useEffect(() => {
    if (!model) return;
    const instance = player.current;
    model.boolean("visible")!.value = visible;
    if (!visible) {
      instance?.stopRendering();
      return;
    }

    const pose = index + state;
    const changed = pose !== lastPose.current;
    if (changed) {
      lastPose.current = pose;
      const [activity, expression, gesture] = poses[state];
      model.enum("botShape")!.value = bots[index].shape;
      model.enum("finish")!.value = bots[index].finish;
      model.enum("activity")!.value = activity;
      model.enum("expressionOverride")!.value = expression;
      // One-shot gestures hold the face until they finish. Leave them out
      // when a visitor is stepping through individual poses while paused.
      if (playing && gesture && model.enum("gesture")?.values.includes(gesture)) {
        model.enum("gesture")!.value = gesture;
        model.number("requestId")!.value += 1;
        model.trigger("gestureRequest")!.trigger();
      }
    }

    if (playing) instance?.startRendering();
    else if (changed) {
      // Let the rig transition into the requested pose and then hold it.
      instance?.startRendering();
      const timer = setTimeout(() => instance?.stopRendering(), 1200);
      return () => clearTimeout(timer);
    } else instance?.stopRendering();
  }, [model, playing, visible, index, state]);

  function follow(event: PointerEvent<HTMLCanvasElement>) {
    if (!model || !playing) return;
    const box = event.currentTarget.getBoundingClientRect();
    model.number("pointerX")!.value = ((event.clientX - box.left) * 2) / box.width - 1;
    model.number("pointerY")!.value = ((event.clientY - box.top) * 2) / box.height - 1;
    model.boolean("pointerInside")!.value = true;
  }

  return (
    <>
      {!model && <BotPoster index={index} />}
      <canvas
        ref={canvas}
        data-ready={!!model}
        aria-hidden="true"
        onPointerMove={follow}
        onPointerLeave={() => {
          if (model) model.boolean("pointerInside")!.value = false;
        }}
      />
    </>
  );
}
