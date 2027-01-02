/**
 * Still pictures of dressed knights, for lists and for reduced motion. One hidden knight puts on
 * each look in turn and is photographed. The pictures are kept, so a look is drawn only once.
 */
import type { Rive, ViewModelInstance } from "@rive-app/webgl2";

import {
  loadRiveRenderer,
  openInBackground,
  rejectWebGpu,
  riveCanDraw,
} from "../bots/kingsBotRuntime";
import { desktopDrawsInSoftware } from "../bots/softwareGraphics";
import { type KnightHelmet, type KnightLook, wornColors } from "./knightLook.logic";
import {
  applyLook,
  KNIGHTS_FILE,
  loadKnightsFile,
  setChoice,
  setFlag,
  setNumber,
} from "./knightModel";

export type KnightFraming = "Body" | "Bust" | "Stage";

/** Long enough for the cape to come to rest in its new shape. */
const SETTLE_MS = 300;
interface View {
  readonly pixels: number;
  /** How close he is, and which height of him is in the middle. */
  readonly zoom: number;
  readonly center: number;
  /** In degrees: how far he is turned, and from how far above he is seen. */
  readonly angle: number;
  readonly height: number;
}
/** On the stage he stands on a painted floor, so he is seen from as high as that floor is. */
export const KNIGHT_VIEWS = {
  Body: { pixels: 256, zoom: 1.16, center: 0.665, angle: 29, height: 3 },
  Bust: { pixels: 256, zoom: 2.05, center: 0.93, angle: 29, height: 3 },
  Stage: { pixels: 640, zoom: 1, center: 0.635, angle: -12, height: 16 },
} as const satisfies Record<KnightFraming, View>;
/** The hidden knight goes when nobody has asked for a picture for this long. */
const IDLE_MS = 4_000;
/** After this many looks that could not be drawn, no more are tried until KingsCode starts again. */
const MAX_FAILURES = 3;
const STORE = "kingscode-knight-pictures";

interface Order {
  readonly look: KnightLook;
  readonly framing: KnightFraming;
}

interface Studio {
  readonly player: Rive;
  readonly model: ViewModelInstance;
  readonly canvas: HTMLCanvasElement;
  readonly helmet: KnightHelmet;
  /** Runs once, right after the next frame is drawn. */
  afterFrame: (() => void) | null;
}

const pictures = new Map<string, string>();
const orders = new Map<string, Order>();
const listeners = new Set<() => void>();
let working = false;
let failures = 0;
let studio: Studio | null = null;
let closing: number | undefined;

export function knightPictureKey(look: KnightLook, framing: KnightFraming): string {
  return `${framing} ${look.helmet} ${JSON.stringify(wornColors(look))}`;
}

export function subscribeKnightPictures(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function knightPicture(key: string): string | undefined {
  return pictures.get(key);
}

/** Asks for a picture. Listeners hear when it is there; without graphics it never comes. */
export function orderKnightPicture(key: string, order: Order) {
  if (pictures.has(key) || orders.has(key) || desktopDrawsInSoftware()) return;
  if (failures >= MAX_FAILURES) return;
  orders.set(key, order);
  if (!working) void work();
}

async function work() {
  working = true;
  window.clearTimeout(closing);
  const store = await openStore();
  for (;;) {
    // Looks with the helmet that is on already come first: changing it takes the longest.
    const waiting = [...orders];
    const next = waiting.find(([, { look }]) => look.helmet === studio?.helmet) ?? waiting[0];
    if (!next) break;
    const [key, order] = next;
    // A hidden window draws nothing.
    await visible();
    try {
      let picture = await readPicture(store, key);
      if (!picture) {
        // The knight says when he is complete only once, for the helmet he starts with. With
        // another one he would keep the old helmet on for an unknown time, also in the picture.
        if (studio?.helmet !== order.look.helmet) closeStudio();
        studio ??= await openStudio(order.look.helmet);
        picture = await photograph(studio, order);
        await store?.put(address(key), new Response(picture)).catch(() => undefined);
      }
      pictures.set(key, URL.createObjectURL(picture));
      for (const listener of listeners) listener();
    } catch {
      closeStudio();
      // The window may have been hidden half-way: that is worth another try.
      if (document.hidden) continue;
      failures++;
    }
    orders.delete(key);
    // Something is wrong with the graphics. The stand-in pictures stay.
    if (failures >= MAX_FAILURES) orders.clear();
  }
  working = false;
  closing = window.setTimeout(closeStudio, IDLE_MS);
}

function closeStudio() {
  studio?.player.cleanup();
  studio?.canvas.remove();
  studio = null;
}

async function openStore(): Promise<Cache | null> {
  try {
    const store = await caches.open(STORE);
    // Pictures of an older file are of no use.
    for (const request of await store.keys()) {
      if (new URL(request.url).searchParams.get("file") !== KNIGHTS_FILE)
        await store.delete(request);
    }
    return store;
  } catch {
    return null;
  }
}

function address(key: string) {
  const query = new URLSearchParams({ file: KNIGHTS_FILE, key });
  return `/knight-picture?${query.toString()}`;
}

async function readPicture(store: Cache | null, key: string): Promise<Blob | null> {
  const kept = await store?.match(address(key)).catch(() => undefined);
  return kept ? kept.blob() : null;
}

async function openStudio(helmet: KnightHelmet, retry = true): Promise<Studio> {
  const [{ runtime, backend }, buffer] = await Promise.all([loadRiveRenderer(), loadKnightsFile()]);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = KNIGHT_VIEWS.Body.pixels;
  // The player draws only what is on the page and in view, so the hidden knight stands in a corner, one pixel large.
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.cssText =
    "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0.01;pointer-events:none";
  document.body.append(canvas);
  const drawable = openInBackground();
  try {
    return await new Promise<Studio>((resolve, reject) => {
      let opened: Studio | undefined;
      const player = new runtime.Rive({
        canvas,
        buffer,
        artboard: "Knight",
        stateMachine: "Aegis",
        enableGPUCanvas: true,
        useReplayWorker: false,
        autoBind: true,
        // Not before he has his helmet.
        autoplay: false,
        enableSettling: false,
        enableRiveAssetCDN: false,
        shouldDisableGamepad: true,
        shouldDisableRiveListeners: true,
        onLoadError: () => reject(new Error("Could not draw a knight")),
        onAdvance() {
          const { afterFrame } = opened ?? {};
          if (!opened || !afterFrame) return;
          opened.afterFrame = null;
          // Drawing follows in this same task, so a microtask sees the finished frame.
          queueMicrotask(afterFrame);
        },
        onLoad() {
          const model = player.viewModelInstance;
          if (!model) return reject(new Error("The knights' file has no knight"));
          player.volume = 0;
          // Calm and standing: he does not blink, and his cape hangs still.
          setChoice(model, "helmet", helmet);
          setFlag(model, "calm", true);
          setChoice(model, "activity", "Idle");
          opened = { player, model, canvas, helmet, afterFrame: null };
          const ready = model.boolean("ready");
          const open = () => {
            if (ready?.value && opened) void riveCanDraw().then(() => opened && resolve(opened));
          };
          ready?.on(open);
          player.play("Aegis");
        },
      });
    });
  } catch (error) {
    canvas.remove();
    if (!retry || backend !== "webgpu") throw error;
    rejectWebGpu();
    return openStudio(helmet, false);
  } finally {
    drawable();
  }
}

async function photograph(from: Studio, { look, framing }: Order): Promise<Blob> {
  const { pixels, zoom, center, angle, height } = KNIGHT_VIEWS[framing];
  applyLook(from.model, look);
  if (from.canvas.width !== pixels) {
    from.canvas.width = from.canvas.height = pixels;
    from.player.resizeToCanvas();
  }
  setNumber(from.model, "resolution", pixels * 1.5);
  setNumber(from.model, "viewZoom", zoom);
  setNumber(from.model, "viewCenter", center);
  setNumber(from.model, "viewAngle", angle);
  setNumber(from.model, "viewHeight", height);
  await pause(SETTLE_MS);
  const canvas = await nextFrame(from);
  if (empty(canvas)) throw new Error("The picture is empty");
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Could not keep the picture"))),
      "image/webp",
      0.9,
    );
  });
}

function nextFrame(from: Studio): Promise<HTMLCanvasElement> {
  return new Promise((resolve, reject) => {
    const late = window.setTimeout(() => reject(new Error("The knight was not drawn")), 10_000);
    from.afterFrame = () => {
      window.clearTimeout(late);
      const copy = document.createElement("canvas");
      copy.width = copy.height = from.canvas.width;
      copy.getContext("2d")!.drawImage(from.canvas, 0, 0);
      resolve(copy);
    };
  });
}

function empty(canvas: HTMLCanvasElement): boolean {
  const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
  return !data.some((value, index) => index % 4 === 3 && value > 0);
}

function visible() {
  return new Promise<void>((resolve) => {
    if (!document.hidden) return resolve();
    const look = () => {
      if (document.hidden) return;
      document.removeEventListener("visibilitychange", look);
      resolve();
    };
    document.addEventListener("visibilitychange", look);
  });
}

function pause(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}
