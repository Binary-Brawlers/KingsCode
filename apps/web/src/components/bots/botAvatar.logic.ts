/** Bot status labels and deterministic accent colors for saved and new bots. */
import type { BotMood } from "@kingscode/client/botStatus";
import type { BotAvatar } from "@kingscode/protocol";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

export type { BotMood } from "@kingscode/client/botStatus";

/** Short-lived interactive reactions driven by hovering nearby controls (Run, Pause, Delete). */
export type BotAvatarReaction = "none" | "eager" | "sleepy" | "worried";

export const KINGSBOT = { style: "kingsbot", color: "#0ea5e9", seed: 0 } as const;

/** Moods shown in the avatar picker so users can preview every state live. */
export const BOT_PREVIEW_MOODS: ReadonlyArray<BotMood> = [
  "idle",
  "waking",
  "working",
  "backup",
  "needs-you",
  "celebrating",
  "quiet",
  "paused",
  "failing",
];

const MOOD_LABELS = {
  idle: msg("Idle"),
  waking: msg("Waking"),
  working: msg("Working"),
  backup: msg("Backup"),
  "needs-you": msg("Waiting"),
  celebrating: msg("Done"),
  quiet: msg("All clear"),
  paused: msg("Sleeping"),
  failing: msg("Stuck"),
} as const;

export function botMoodLabel(mood: BotMood, resolve: MessageResolver = m): string {
  return resolve(MOOD_LABELS[mood]);
}

/** Accent colors used for new bots and cards. */
export const BOT_AVATAR_COLORS: ReadonlyArray<string> = [
  "#6366f1",
  "#8b5cf6",
  "#ec4899",
  "#ef4444",
  "#f59e0b",
  "#22c55e",
  "#14b8a6",
  "#0ea5e9",
  "#64748b",
];

const FALLBACK_COLOR = "#6366f1";

/** Derive stable accents for missing avatars and preserve saved character settings. */
export function resolveBotAvatar(avatar: BotAvatar | null, key: string): BotAvatar {
  if (avatar !== null)
    return avatar.style === "kingsbot" ? avatar : { ...avatar, style: "kingsbot" };
  const hash = hashString(key);
  return {
    style: "kingsbot",
    color: BOT_AVATAR_COLORS[hash % BOT_AVATAR_COLORS.length] ?? FALLBACK_COLOR,
    seed: hash % 10_000,
  };
}

/** Deterministic negative animation phase offset so sibling bots breathe and blink out of sync. */
export function ambientPhaseOffsetSeconds(seed: number): number {
  const random = seededRandom(seed ^ 0x51f2);
  return -Math.round(random() * 60) / 10;
}

/** FNV-1a: a small, stable hash so the same key always draws the same avatar. */
export function hashString(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Mulberry32: a seeded generator, so an avatar's random details never change between renders. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

function parseHex(color: string): Rgb {
  const match = /^#([0-9a-f]{6})$/i.exec(color.trim());
  const hex = match?.[1] ?? FALLBACK_COLOR.slice(1);
  return {
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
  };
}

function toHex({ r, g, b }: Rgb): string {
  const part = (value: number) =>
    Math.round(Math.min(255, Math.max(0, value)))
      .toString(16)
      .padStart(2, "0");
  return `#${part(r)}${part(g)}${part(b)}`;
}

/** `color` moved `amount` (0–1) of the way toward `toward`. */
export function mixColor(color: string, toward: string, amount: number): string {
  const from = parseHex(color);
  const to = parseHex(toward);
  return toHex({
    r: from.r + (to.r - from.r) * amount,
    g: from.g + (to.g - from.g) * amount,
    b: from.b + (to.b - from.b) * amount,
  });
}
