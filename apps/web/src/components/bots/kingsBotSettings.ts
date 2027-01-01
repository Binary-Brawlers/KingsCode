import { getPerformancePolicy, usePreferStillGraphics } from "../../lib/performancePolicy";
import * as Schema from "effect/Schema";
import { readLocalStorageValue, useLocalStorage } from "../../hooks/useLocalStorage";

export const BOT_SHAPES = ["ClassicPod", "ByteBox", "NekoCore", "OrbiHalo"] as const;
// The fallback sprite still has a retired Aegis column between ByteBox and NekoCore.
export const BOT_SPRITE_COLUMNS = { ClassicPod: 0, ByteBox: 1, NekoCore: 3, OrbiHalo: 4 } as const;

export function resolveBotShape(shape: string | undefined) {
  return BOT_SHAPES.find((name) => name === shape) ?? BOT_SHAPES[0];
}

export const BOT_FINISHES = [
  "SatinGraphite",
  "PearlWhite",
  "MidnightCobalt",
  "RoyalGold",
  "RetroCRT",
] as const;

const Motion = Schema.Literals(["system", "full", "gentle", "reduced"]);
const motionKey = "kingscode:bots:motion";

export function shouldPreloadKingsBot() {
  if (getPerformancePolicy().reduceMotion) return false;
  const motion = readLocalStorageValue(motionKey, "system", Motion);
  return motion === "system"
    ? !window.matchMedia("(prefers-reduced-motion: reduce)").matches
    : motion !== "reduced";
}

/** Motion follows this device, independently of the bot's shared profile. */
export function useKingsBotMotion() {
  return useLocalStorage(motionKey, "system", Motion);
}

/** Only the shortcuts above threads. The Bots button stays available in the sidebar. */
export function useShowSidebarBots() {
  return useLocalStorage("kingscode:bots:showSidebarBots", true, Schema.Boolean);
}

/** Respect temporary performance limits without changing the user's saved motion choice. */
export function useEffectiveBotMotion() {
  const [motion] = useKingsBotMotion();
  return usePreferStillGraphics() ? "reduced" : motion;
}
