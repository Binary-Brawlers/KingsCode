"use client";

import type { Rive as GLPlayer } from "@rive-app/webgl2";
import { graphicsReady, prepareInBackground, type GraphicsDevice } from "@/lib/background-shaders";
import type { Rive as GPUPlayer } from "@rive-app/webgpu";
import { botAsset } from "@/lib/bot-assets";
import { createRotation } from "@/lib/companion";
import { useEffect, useLayoutEffect, useImperativeHandle, useRef, useState, type Ref } from "react";

type Player = GLPlayer | GPUPlayer;
type ViewModelInstance = NonNullable<Player["viewModelInstance"]>;

// The site shows one bot, KingsBot itself. Names follow
// apps/web/src/components/bots/kingsBotSettings.ts.
const LOOK = { shape: "ClassicPod", finish: "SatinGraphite" };

// Each interaction has an activity, face and gesture.
export const reactions = {
  Approve: ["Success", "CheckStamp", "StampApproved"],
  Decline: ["Listening", "Concerned", "Headshake"],
  Reset: ["Idle", "Countdown", "UndoRewind"],
  Permission: ["Listening", "Curious", "PermissionCheck"],
  Secure: ["Idle", "SecurityLock", "CrownShield"],
  Private: ["Listening", "SecurityLock", "ConspiratorialShhh"],
  Inspect: ["Thinking", "Magnify", "Detective"],
  Branch: ["Coding", "SplitMind", "DiffReview"],
  Preview: ["Listening", "WebGlobe", "TadaReveal"],
  Shell: ["Coding", "TerminalPrompt", "ToolCallDispatch"],
  Resume: ["Success", "Determined", "Wake"],
  Wait: ["Thinking", "Hourglass", "WaitHoldOn"],
  Relay: ["Listening", "RadarPulse", "SubagentHandoff"],
  Send: ["Speaking", "WaveformEyes", "PaperPlaneSend"],
  Copied: ["Success", "CheckStamp", "ClipboardToss"],
  Platform: ["Thinking", "GearTurn", "LevitateCube"],
  Search: ["Thinking", "SignalSearch", "TelescopeSearch"],
  Storage: ["Thinking", "MemoryGauge", "ContextCompact"],
  Idea: ["Thinking", "IdeaBulb", "LightbulbEureka"],
  Night: ["Idle", "Starry", "DreamBubble"],
  Day: ["Idle", "SunglassesDrop", "MorningStretch"],
  Next: ["Listening", "Curious", "PointRight"],
  Previous: ["Listening", "Curious", "PointLeft"],
  Download: ["Success", "ConfettiPop", "ShipIt"],
  HighFive: ["Success", "HeartEyes", "InteractiveHighFive"],
  TakeABow: ["Idle", "Happy", "Bow"],
  Surprise: ["Listening", "Curious", "DoubleTake"],
  Encore: ["Success", "Determined", "Drumroll"],
  TaDa: ["Success", "Starry", "TadaReveal"],
  MindBlown: ["Thinking", "IdeaBulb", "MindBlown"],
  MicDrop: ["Success", "SunglassesDrop", "MicDrop"],
  Spar: ["Idle", "Determined", "BoxingShadow"],
  Salute: ["Listening", "SparkleWink", "Salute"],
  Party: ["Success", "ConfettiPop", "Celebrate"],
  Goof: ["Idle", "CodeEyes", "CaughtGoofingOff"],
  Shrug: ["Idle", "Curious", "Shrug"],
  Sneeze: ["Idle", "Countdown", "Sneeze"],
  Applause: ["Success", "Starry", "Applaud"],
  Reveal: ["Idle", "Starry", "MagicTrickCrown"],
} as const;

export type Reaction = keyof typeof reactions;

const poses = {
  Greeting: ["Idle", "Happy", "Wave"],
  Goodbye: ["Idle", "Happy", "Wave"],
  Reviewing: ["Coding", "CodeEyes", "DiffReview"],
  Curious: ["Listening", "Starry", "CrownTip"],
  Building: ["Coding", "TerminalPrompt", "ToolCallDispatch"],
  Handoff: ["Listening", "RadarPulse", "SubagentHandoff"],
  Thinking: ["Thinking", "IdeaBulb", "Ponder"],
  Shipping: ["Success", "Happy", "ShipIt"],
  Ready: ["Idle", "Happy", "MorningStretch"],
} as const;

// What the bot does for each job on the street, and at the building site. These hold their pose instead of
// falling back to the idle routine.
const acts = {
  Travelling: ["Idle", "Focused", null],
  Guarding: ["Idle", "SecurityLock", "CrownShield"],
  Hushing: ["Listening", "SecurityLock", "ConspiratorialShhh"],
  Reading: ["Speaking", "ReadingGlasses", "ReadingScroll"],
  Sipping: ["Idle", "Happy", "CoffeeBreak"],
  Searching: ["Thinking", "Magnify", "Detective"],
  "Bug found": ["Error", "Auto", "BugFound"],
  Stamping: ["Success", "CheckStamp", "StampApproved"],
  Presenting: ["Success", "Starry", "TadaReveal"],
  Sweeping: ["Coding", "Determined", "SweepItAway"],
  Asking: ["Listening", "Curious", "PermissionCheck"],
  Waiting: ["Listening", "Focused", "WaitHoldOn"],
  Saluting: ["Success", "Happy", "Salute"],
  Tidied: ["Success", "Happy", "Nod"],
  Sleeping: ["Sleep", "Auto", null],
  Dreaming: ["Sleep", "BubbleSleep", "DreamBubble"],
  // At the building site (lib/build.ts).
  Nodding: ["Listening", "Happy", "Nod"],
  Showing: ["Idle", "Happy", "PointRight"],
  Conducting: ["Coding", "Happy", "TinyConductor"],
  Directing: ["Listening", "RadarPulse", "PointRight"],
  Declining: ["Listening", "Concerned", "Headshake"],
  Rewinding: ["Idle", "Countdown", "UndoRewind"],
  Celebrating: ["Success", "Happy", "Celebrate"],
  // Beside the lantern (lib/ridge.ts).
  Relaying: ["Listening", "Happy", "SubagentHandoff"],
} as const;

export type BotAct = keyof typeof acts;
export type BotState = keyof typeof poses | BotAct;

async function loadRenderer(webglOnly: boolean) {
  // Both backends animate the same Rive artboard. WebGPU avoids the long
  // WebGL shader compilation on some integrated graphics drivers.
  const { gpu } = navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } };
  if (!webglOnly && gpu) {
    const [adapter, webgpu] = await Promise.all([
      gpu.requestAdapter().catch(() => null),
      import("@rive-app/webgpu").catch(() => null),
    ]);
    if (adapter && webgpu) {
      const { Rive, RuntimeLoader } = webgpu;
      RuntimeLoader.setWasmThreadsUrl(null);
      RuntimeLoader.setWasmUrl(botAsset("rive-webgpu.wasm"));
      const warmup = RuntimeLoader.awaitInstance().then((runtime) => {
        const { preinitializedWebGPUDevice: device } = runtime as { preinitializedWebGPUDevice?: GraphicsDevice };
        if (device) prepareInBackground(device);
        return device;
      });
      return { Rive, backend: "webgpu", warmup };
    }
  }
  const probe = document.createElement("canvas").getContext("webgl2");
  if (!probe) throw new Error("No compatible graphics renderer for KingsBot");
  probe.getExtension("WEBGL_lose_context")?.loseContext();
  const { Rive, RuntimeLoader } = await import("@rive-app/webgl2");
  RuntimeLoader.setWasmUrl(botAsset("rive.wasm"));
  RuntimeLoader.setWasmFallbackUrl(botAsset("rive_fallback.wasm"));
  return { Rive, backend: "webgl2", warmup: RuntimeLoader.awaitInstance().then(() => undefined) };
}

let artboard: Promise<ArrayBuffer> | undefined;

async function fetchArtboard() {
  const packed = typeof DecompressionStream !== "undefined";
  const response = await fetch(botAsset(packed ? "kingscode-bot.riv.gz" : "kingscode-bot.riv"));
  if (!response.ok) throw new Error("Could not load KingsBot");
  const buffer = await response.arrayBuffer();
  // Some servers unpack .gz files in transit, so check for the gzip signature.
  const [first, second] = new Uint8Array(buffer, 0, 2);
  if (first !== 0x1f || second !== 0x8b) return buffer;
  const unpacked = new Blob([buffer]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(unpacked).arrayBuffer();
}

function loadArtboard() {
  artboard ??= fetchArtboard()
    .catch((error: unknown) => {
      artboard = undefined;
      throw error;
    });
  return artboard;
}

// Reserve navigation, task feedback and entrances for explicit events.
// These idle gestures read clearly even at the smaller travelling size.
const idleGestures = [
  "CrownTip", "JuggleCrown", "CoffeeBreak", "MorningStretch", "CrownYoYo",
  "ReadingScroll", "TinyConductor", "LevitateCube", "CrownSlipCatch",
  "SighAndPolishCrown", "TelescopeSearch", "PowerSip", "Vibe", "Ponder",
  "MagicTrickCrown", "FogAndWipe", "DJJam", "DreamBubble",
  "LightbulbEureka", "GlassKnock", "Laugh", "Detective", "CrownAsUmbrella",
];

function companionCatalog(model: ViewModelInstance) {
  const available = model.enum("gesture")!.values;
  const gestures = idleGestures.filter((name) => available.includes(name));
  return {
    face: createRotation(model.enum("expressionOverride")!.values),
    gesture: createRotation(gestures),
  };
}

export type BotRenderStatus = "loading" | "ready" | "unavailable";

export type Gaze = (x: number, y: number, inside: boolean) => void;

export function KingsBot({
  gaze,
  reaction,
  companion = false,
  hovered = false,
  onStatus,
  state,
  playing,
  visible,
}: {
  gaze?: Ref<Gaze>;
  reaction?: { name: Reaction; id: number } | null;
  companion?: boolean;
  hovered?: boolean;
  onStatus?: (status: BotRenderStatus) => void;
  state: BotState;
  playing: boolean;
  visible: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [painted, setPainted] = useState(false);
  const greeting = state === "Greeting" && playing && visible;
  const [model, setModel] = useState<ViewModelInstance | null>(null);
  const [instanceKey, setInstanceKey] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);

  const player = useRef<Player | null>(null);
  const afterAdvance = useRef<(() => void) | null>(null);
  const localPointer = useRef(false);
  const retries = useRef(0);
  const gpuFailures = useRef(0);
  const introduced = useRef(false);
  const entrance = useRef<{ guide: HTMLElement; elapsed: number } | null>(null);
  const catalog = useRef<ReturnType<typeof companionCatalog> | null>(null);
  const lastPose = useRef<string | null>(null);
  const wasVisible = useRef(visible);
  const playingRef = useRef(playing);
  const visibleRef = useRef(visible);
  const settleTimer = useRef<number | undefined>(undefined);
  playingRef.current = playing;
  visibleRef.current = visible;

  function schedulePausedRedraw(delayMs: number) {
    window.clearTimeout(settleTimer.current);
    player.current?.startRendering();
    settleTimer.current = window.setTimeout(() => {
      if (!playingRef.current || !visibleRef.current) {
        player.current?.stopRendering();
      }
    }, delayMs);
  }

  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    let disposed = false;
    setPainted(false);
    let checked = false;
    let nextProbe = 0;
    let settling = false;
    let device: GraphicsDevice | undefined;
    function confirmFrame() {
      checked = true;
      retries.current = 0;
      gpuFailures.current = 0;
      window.clearTimeout(timeout);
      // The server-rendered peek can start before React or Rive. Let it
      // finish once, then hand off directly to the rig's live Wave.
      const intro = companion && !introduced.current
        ? document.querySelector(".hero-peek")?.getAnimations()[0]
        : null;
      if (!intro) return setPainted(true);
      introduced.current = true;
      const reveal = () => {
        if (!disposed && !failed) setPainted(true);
      };
      void intro.finished.then(reveal, reveal);
    }
    // Some GPU drivers initialize the state machine but leave the canvas
    // transparent. Sample after drawing, before the compositor clears it.
    const probe = document.createElement("canvas");
    probe.width = probe.height = 12;
    function checkFrame() {
      if (checked || disposed || failed || !ready || !target || document.hidden) return;
      // WebGPU reports load failures before it advances the artboard. A canvas
      // readback here stalls the GPU queue for seconds on some integrated GPUs.
      // Ask the queue instead, from the first rendered tick once the rig is ready.
      if (target.dataset.renderer === "webgpu") {
        if (!device) return confirmFrame();
        if (settling) return;
        settling = true;
        void graphicsReady(device, () => disposed || failed).then(() => {
          settling = false;
          if (!disposed && !failed && !checked) confirmFrame();
        });
        return;
      }
      if (performance.now() < nextProbe) return;
      // A pending shader may belong to a later pose. Trust the actual frame.
      nextProbe = performance.now() + (player.current?.pendingShaderBuilds ? 750 : 100);
      const context = probe.getContext("2d", { willReadFrequently: true });
      if (!context) return;
      context.clearRect(0, 0, 12, 12);
      context.drawImage(target, 0, 0, 12, 12);
      const pixels = context.getImageData(0, 0, 12, 12).data;
      if (pixels.some((value, i) => i % 4 === 3 && value > 128)) {
        confirmFrame();
      }
    }
    let timeout: number | undefined;
    let ready = false;
    let failed = false;
    const armTimeout = () => {
      window.clearTimeout(timeout);
      if (!disposed && !failed && !checked && !document.hidden) {
        timeout = window.setTimeout(() => {
          // Some WebGL drivers take minutes on a cold shader cache. Restarting
          // the player while compilation is pending discards that work.
          if (!visibleRef.current || player.current?.pendingShaderBuilds) armTimeout();
          else fail();
        }, 60000);
      }
    };
    const fail = (backend = target.dataset.renderer) => {
      if (!disposed && !failed) {
        failed = true;
        // A failed artboard fetch says nothing about the graphics backend.
        if (backend === "webgpu") gpuFailures.current++;
        window.clearTimeout(timeout);
        window.clearTimeout(settleTimer.current);
        entrance.current?.guide.style.removeProperty("--peek-time");
        delete target.dataset.intro;
        entrance.current = null;
        setPainted(false);
        setModel(null);
        setLoadFailed(true);
        player.current?.stopRendering();
      }
    };
    const onContextLost = (event: Event) => {
      event.preventDefault();
      fail();
    };
    const onContextRestored = () => {
      if (disposed) return;
      setLoadFailed(false);
      setInstanceKey((key) => key + 1);
    };
    const onVisibilityChange = () => {
      if (document.hidden) window.clearTimeout(timeout);
      else if (!failed) {
        // Recheck the drawing surface after backgrounding without hiding
        // the already visible frame or restarting the entrance.
        checked = false;
        nextProbe = 0;
        armTimeout();
      }
    };
    function resize() {
      if (failed || !target?.clientWidth) return;
      // The guide scales up to the size of the demo without changing its
      // CSS layout width. Keep a stable retina buffer throughout the flight.
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const size = companion
        ? Math.min(512, Math.ceil(320 * dpr))
        : Math.min(512, Math.max(64, Math.ceil(dpr * target.clientWidth)));
      if (target.width === size && target.height === size) return;
      target.width = target.height = size;
      player.current?.resizeToCanvas();
      // Resizing clears the WebGL framebuffer; redraw once if rendering is paused.
      if (ready && visibleRef.current && !playingRef.current) {
        schedulePausedRedraw(300);
      }
    }
    const observer = new ResizeObserver(resize);
    async function load(element: HTMLCanvasElement) {
      armTimeout();
      // Start the WASM runtime while the artboard is still downloading.
      const [{ Rive, backend }, buffer] = await Promise.all([
        loadRenderer(gpuFailures.current >= 2).then(async (renderer) => {
          try {
            device = await renderer.warmup;
          } catch (error) {
            fail(renderer.backend);
            throw error;
          }
          return renderer;
        }),
        loadArtboard(),
      ]);
      if (disposed || failed) return;
      element.dataset.renderer = backend;
      resize();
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
        // Feed the rig's pointer inputs below so short taps survive until advance.
        shouldDisableRiveListeners: true,
        onLoadError: () => fail(),
        onAdvance({ data }) {
          if (disposed || failed) return;
          if (afterAdvance.current && typeof data === "number" && data > 0) {
            const release = afterAdvance.current;
            afterAdvance.current = null;
            queueMicrotask(release);
          }
          // PeekFromBottom ducks for its first half second and jumps at 1.7s.
          // Follow the rig's 50ms step limit so a slow frame cannot lift the
          // clipped artboard off the viewport edge before the body clears it.
          const intro = entrance.current;
          if (intro && typeof data === "number") {
            intro.elapsed += Math.min(data, 0.05);
            intro.guide.style.setProperty("--peek-time", -intro.elapsed + "s");
            if (intro.elapsed >= 2.7) {
              delete element.dataset.intro;
              intro.guide.style.removeProperty("--peek-time");
              entrance.current = null;
            }
          }
          if (ready && !checked && !failed) queueMicrotask(checkFrame);
        },
        onLoad() {
          const instance = player.current;
          if (disposed || failed || !instance) return;
          instance.volume = 0;
          resize();
          observer.observe(element);
          const vm = instance.viewModelInstance;
          const runtimeReady = vm?.boolean("runtimeReady");
          if (!vm || !runtimeReady) return fail();
          vm.boolean("active")!.value = true;
          vm.boolean("visible")!.value = true;
          vm.trigger("interactionEvent")?.on(() => {
            element.dataset.interaction = vm.enum("lastInteraction")!.value;
          });
          // Wait for the artboard to signal readiness. A GPU readback here
          // can stall WebKit or read a surface after the browser has cleared it.
          const bind = () => {
            if (disposed || failed || !runtimeReady.value) return;
            ready = true;
            runtimeReady.off(bind);
            setModel(vm);
          };
          runtimeReady.on(bind);
          bind();
        },
      });
    }
    void load(target).catch(() => fail());
    target.addEventListener("webglcontextlost", onContextLost);
    target.addEventListener("webglcontextrestored", onContextRestored);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      disposed = true;
      entrance.current?.guide.style.removeProperty("--peek-time");
      entrance.current = null;
      window.clearTimeout(timeout);
      window.clearTimeout(settleTimer.current);
      observer.disconnect();
      target.removeEventListener("webglcontextlost", onContextLost);
      target.removeEventListener("webglcontextrestored", onContextRestored);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      player.current?.cleanup();
      player.current = null;
    };
  }, [companion, instanceKey]);

  useEffect(() => {
    if (!loadFailed) return;
    if (!visible) {
      retries.current = 0;
      gpuFailures.current = 0;
      return;
    }
    const delays = [500, 1500, 4000];
    const retry = () => {
      retries.current++;
      setLoadFailed(false);
      setInstanceKey((key) => key + 1);
    };
    const recover = () => {
      retries.current = 0;
      gpuFailures.current = 0;
      retry();
    };
    const delay = delays[retries.current];
    const timer = delay !== undefined && navigator.onLine
      ? window.setTimeout(retry, delay)
      : undefined;
    window.addEventListener("online", recover);
    window.addEventListener("pageshow", recover);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("online", recover);
      window.removeEventListener("pageshow", recover);
    };
  }, [loadFailed, visible]);

  const showCanvas = !!model && painted;
  useEffect(() => {
    onStatus?.(showCanvas ? "ready" : loadFailed ? "unavailable" : "loading");
  }, [loadFailed, onStatus, showCanvas]);

  useLayoutEffect(() => {
    catalog.current = model && companion ? companionCatalog(model) : null;
    lastPose.current = null;
  }, [model, companion]);

  useLayoutEffect(() => {
    // Greeting remains active through the first part of the hero. A small
    // scroll while loading should not skip the entrance.
    if (companion && (showCanvas || !greeting || reaction)) {
      document.documentElement.removeAttribute("data-bot-peek");
    }
    const first = companion && !introduced.current && visible && showCanvas;
    const enter = first && greeting && !reaction &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (first) introduced.current = true;
    if (enter) {
      const element = canvas.current!;
      const guide = element.closest<HTMLElement>(".bot-companion")!;
      element.dataset.intro = "rive";
      entrance.current = { guide, elapsed: 0 };
    }
    if (!model || !showCanvas) return;
    const instance = player.current;
    const becameVisible = visible && !wasVisible.current;
    wasVisible.current = visible;
    model.boolean("visible")!.value = visible;
    if (!visible) {
      window.clearTimeout(settleTimer.current);
      instance?.stopRendering();
      return;
    }

    const rotation = state in acts ? null : catalog.current;
    const face = model.enum("expressionOverride")!;
    const activity = model.enum("activity")!;
    const gesture = model.enum("gesture")!;
    const request = model.number("requestId")!;
    const trigger = model.trigger("gestureRequest")!;
    const element = canvas.current!;

    function showFace(name: string) {
      face.value = name;
      element.dataset.expression = name;
    }
    function playGesture(name: string | undefined) {
      if (!name || !gesture.values.includes(name)) return;
      gesture.value = name;
      request.value += 1;
      trigger.trigger();
      element.dataset.gesture = name;
    }

    // Include the state so a change during a reaction updates the canvas
    // immediately instead of after it expires.
    const pose = reaction ? `click:${reaction.id}:${state}` : state;
    const restoring = !reaction && lastPose.current?.startsWith("click:");
    const changed = pose !== lastPose.current;
    if (changed) {
      lastPose.current = pose;
      const [mode, expression, action] = reaction ? reactions[reaction.name] : { ...poses, ...acts }[state];
      model.enum("botShape")!.value = LOOK.shape;
      model.enum("finish")!.value = LOOK.finish;
      activity.value = mode;
      showFace(expression);
      if (playing && action && (!restoring || state === "Goodbye")) {
        const peek = enter && gesture.values.includes("PeekFromBottom");
        playGesture(peek ? "PeekFromBottom" : action);
      }
    }

    if (!playing) {
      if (!changed && !becameVisible) {
        instance?.stopRendering();
        return;
      }
      // Let a paused bot render its newly selected pose or freshly restored frame.
      schedulePausedRedraw(changed ? 1200 : 300);
      return () => window.clearTimeout(settleTimer.current);
    }

    window.clearTimeout(settleTimer.current);
    instance?.startRendering();
    if (!rotation || reaction) return;

    // Alternate a short expression with a full gesture. Let each clip
    // finish before handing the face back to the idle sequence.
    const completed = model.number("completedId")!;
    const cancelled = model.number("cancelledId")!;
    let timer: number;
    let gestureNext = false;
    let deadline = performance.now() + 4500;
    const rotate = () => {
      // Startup compilation can pause Rive while wall time keeps running.
      // Let the actual entrance finish before requesting the hello wave.
      if (entrance.current && element.dataset.gesture === "PeekFromBottom") {
        timer = window.setTimeout(rotate, 100);
        return;
      }
      if (
        request.value !== completed.value &&
        request.value !== cancelled.value &&
        performance.now() < deadline
      ) {
        timer = window.setTimeout(rotate, 200);
        return;
      }
      activity.value = "Idle";
      if (element.dataset.gesture === "PeekFromBottom" && state === "Greeting") {
        playGesture("Wave");
        deadline = performance.now() + 4500;
      } else if (gestureNext) {
        playGesture(rotation.gesture());
        gestureNext = false;
        deadline = performance.now() + 4500;
      } else {
        showFace(rotation.face() ?? "Auto");
        gestureNext = true;
      }
      timer = window.setTimeout(rotate, gestureNext ? 1400 : 2200);
    };
    timer = window.setTimeout(rotate, 2200);
    return () => window.clearTimeout(timer);
  }, [model, playing, visible, state, companion, greeting, painted, reaction, showCanvas]);

  // Hover is a brief facial overlay. It must not restart the current pose,
  // replay a greeting on pointer exit, or reset the idle gesture timer.
  useLayoutEffect(() => {
    if (!hovered || !model || !painted || !playing || !visible || reaction) return;
    const face = model.enum("expressionOverride")!;
    const element = canvas.current!;
    face.value = "SparkleWink";
    const restore = () => {
      if (face.value === "SparkleWink") face.value = element.dataset.expression ?? "Auto";
    };
    const timer = window.setTimeout(restore, 750);
    return () => {
      window.clearTimeout(timer);
      restore();
    };
  }, [hovered, model, painted, playing, visible, reaction]);

  useLayoutEffect(() => {
    const element = canvas.current;
    if (!element || !model || !showCanvas || !playing || !visible) return;
    const x = model.number("pointerX")!;
    const y = model.number("pointerY")!;
    const inside = model.boolean("pointerInside")!;
    const pressed = model.boolean("pressed")!;
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    let pointer: number | undefined;
    let advanced = false;
    let released = false;

    function clear() {
      released = false;
      pointer = undefined;
      afterAdvance.current = null;
      localPointer.current = false;
      inside.value = pressed.value = false;
      x.value = y.value = 0;
    }
    function move(event: PointerEvent) {
      if (!event.isPrimary || released) return;
      const box = element!.getBoundingClientRect();
      if (!box.width || !box.height) return;
      x.value = Math.max(-1, Math.min(1, 2 * (event.clientX - box.left) / box.width - 1));
      y.value = Math.max(-1, Math.min(1, 2 * (event.clientY - box.top) / box.height - 1));
      inside.value = localPointer.current = true;
    }
    function finish() {
      released = false;
      pressed.value = false;
      pointer = undefined;
      if (!element!.matches(":hover")) clear();
    }
    element.addEventListener("pointermove", move, options);
    element.addEventListener("pointerdown", (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      pointer = event.pointerId;
      element.setPointerCapture(pointer);
      advanced = released = false;
      move(event);
      pressed.value = true;
      // The Luau interaction code samples pressed on an animation tick.
      afterAdvance.current = () => {
        if (listeners.signal.aborted) return;
        advanced = true;
        if (released) finish();
      };
    }, options);
    element.addEventListener("pointerup", (event) => {
      if (event.pointerId !== pointer) return;
      if (advanced) finish();
      else released = true;
    }, options);
    element.addEventListener("pointerleave", () => {
      if (pointer === undefined) clear();
    }, options);
    element.addEventListener("pointercancel", clear, options);
    window.addEventListener("blur", clear, options);
    return () => {
      listeners.abort();
      clear();
    };
  }, [model, showCanvas, playing, visible]);

  useImperativeHandle(gaze, () => {
    const horizontal = model?.number("pointerX");
    const vertical = model?.number("pointerY");
    const tracking = model?.boolean("pointerInside");
    let wasInside = false;
    let lastX = 0;
    let lastY = 0;
    return (x, y, inside) => {
      if (!horizontal || !vertical || !tracking) return;
      // While over the canvas, Rive owns the pointer. Page-wide gaze is
      // smoothed and would move a crown tap down onto the visor.
      if (localPointer.current) {
        wasInside = false;
        return;
      }
      if (inside && (!wasInside || Math.hypot(x - lastX, y - lastY) >= 0.003)) {
        horizontal.value = x;
        vertical.value = y;
        lastX = x;
        lastY = y;
      }
      if (inside !== wasInside) tracking.value = inside;
      wasInside = inside;
    };
  }, [model]);

  return (
    <canvas
      key={instanceKey}
      ref={canvas}
      data-ready={showCanvas}
      aria-hidden="true"
    />
  );
}
