/**
 * Still pictures of dressed knights, for lists and for reduced motion. One hidden knight puts on
 * each look in turn and is photographed. The pictures are kept, so a look is drawn only once.
 */
import type { Rive, ViewModelInstance } from "@rive-app/webgl2";

import { loadRiveRenderer, rejectWebGpu } from "../bots/kingsBotRuntime";
import { desktopDrawsInSoftware } from "../bots/softwareGraphics";
import type { KnightLook } from "./knightLook.logic";
import { applyLook, KNIGHTS_FILE, loadKnightsFile, setChoice } from "./knightModel";

export type KnightFraming = "Body" | "Bust";

const PIXELS = 256;
/** Long enough for the cloth to come to rest in its new shape. */
const SETTLE_MS = 700;
/** The knight blinks. Of a few pictures, the one with its eyes open is kept. */
const TAKES = 3;
const BETWEEN_TAKES_MS = 160;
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
  return JSON.stringify([
    framing,
    ...Object.entries(look).toSorted(([a], [b]) => (a < b ? -1 : 1)),
  ]);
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
    const next = orders.entries().next().value;
    if (!next) break;
    const [key, order] = next;
    // A hidden window draws nothing.
    await visible();
    try {
      let picture = await readPicture(store, key);
      if (!picture) {
        studio ??= await openStudio();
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

async function openStudio(retry = true): Promise<Studio> {
  const [{ runtime, backend }, buffer] = await Promise.all([loadRiveRenderer(), loadKnightsFile()]);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = PIXELS;
  // The player draws only what is on the page and in view, so the hidden knight stands in a corner, one pixel large.
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.cssText =
    "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0.01;pointer-events:none";
  document.body.append(canvas);
  try {
    return await new Promise<Studio>((resolve, reject) => {
      let opened: Studio | undefined;
      const player = new runtime.Rive({
        canvas,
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
          model.number("resolution")!.value = PIXELS * 1.5;
          model.boolean("reducedMotion")!.value = true;
          opened = { player, model, canvas, afterFrame: null };
          resolve(opened);
        },
      });
    });
  } catch (error) {
    canvas.remove();
    if (!retry || backend !== "webgpu") throw error;
    rejectWebGpu();
    return openStudio(false);
  }
}

async function photograph(from: Studio, { look, framing }: Order): Promise<Blob> {
  applyLook(from.model, look);
  setChoice(from.model, "view", framing);
  await pause(SETTLE_MS);
  let best: { readonly eyes: number; readonly canvas: HTMLCanvasElement } | null = null;
  for (let take = 0; take < TAKES; take++) {
    if (take > 0) await pause(BETWEEN_TAKES_MS);
    const canvas = await nextFrame(from);
    const eyes = brightness(canvas);
    if (!best || eyes > best.eyes) best = { eyes, canvas };
  }
  if (!best || best.eyes === 0) throw new Error("The picture is empty");
  const { canvas } = best;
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
      copy.width = copy.height = PIXELS;
      copy.getContext("2d")!.drawImage(from.canvas, 0, 0);
      resolve(copy);
    };
  });
}

/** How much of the visor shines: more with open eyes than with closed ones. */
function brightness(canvas: HTMLCanvasElement): number {
  const { data } = canvas
    .getContext("2d")!
    .getImageData(PIXELS * 0.3, PIXELS * 0.2, PIXELS * 0.4, PIXELS * 0.5);
  let lit = 0;
  for (let index = 0; index < data.length; index += 4) {
    if (data[index]! > 245 && data[index + 1]! > 235 && data[index + 2]! > 190) lit++;
  }
  return lit + (data.some((value, index) => index % 4 === 3 && value > 0) ? 1 : 0);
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
