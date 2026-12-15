import { describe, expect, it } from "vite-plus/test";
import {
  ambientPhaseOffsetSeconds,
  hashString,
  mixColor,
  resolveBotAvatar,
} from "./botAvatar.logic";

describe("resolveBotAvatar", () => {
  it.each(["orb", "blob", "face", "dots", "terminal", "radar", "prism"] as const)(
    "uses KingsBot for saved %s avatars without changing their accents",
    (style) => {
      const avatar = { style, color: "#123456", seed: 4 };
      expect(resolveBotAvatar(avatar, "bot-1")).toEqual({ ...avatar, style: "kingsbot" });
      expect(avatar.style).toBe(style);
    },
  );

  it("keeps a bot's own avatar", () => {
    const avatar = {
      style: "kingsbot",
      botShape: "NekoCore",
      finish: "RoyalGold",
      color: "#123456",
      seed: 3,
    } as const;
    expect(resolveBotAvatar(avatar, "bot-1")).toBe(avatar);
  });

  it("gives a bot without one the same default every time", () => {
    const first = resolveBotAvatar(null, "bot-1");
    expect(first.style).toBe("kingsbot");
    expect(first.color).toMatch(/^#[0-9a-f]{6}$/);
    expect(resolveBotAvatar(null, "bot-1")).toEqual(first);
  });
});

it("keeps the timing offset stable and in range", () => {
  const seed = hashString("bot-1");
  const phase = ambientPhaseOffsetSeconds(seed);
  expect(phase).toBe(ambientPhaseOffsetSeconds(hashString("bot-1")));
  expect(phase).toBeGreaterThanOrEqual(-6);
  expect(phase).toBeLessThanOrEqual(0);
});

describe("colors", () => {
  it("mixes toward another color", () => {
    expect(mixColor("#000000", "#ffffff", 0.5)).toBe("#808080");
    expect(mixColor("#ff0000", "#000000", 0)).toBe("#ff0000");
  });

  it("falls back for a color it cannot read", () => {
    expect(mixColor("red", "#ffffff", 0)).toBe("#6366f1");
  });
});
