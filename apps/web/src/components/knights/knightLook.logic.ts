/** How a knight is dressed. A knight nobody has dressed yet wears the usual armour. */
import type { AegisHelmet, AegisLook, AegisRoom, Bot, BotAvatar } from "@kingscode/protocol";

export type KnightLook = AegisLook;
export type KnightHelmet = AegisHelmet;
export type KnightRoom = AegisRoom;

/** In the order the knights' file numbers them. */
export const KNIGHT_HELMETS = [
  "Classic",
  "Valkyrie",
  "Eclipse",
  "Ronin",
  "Glacier",
  "Drake",
  "Orbit",
  "Regent",
  "Comet",
] as const satisfies readonly KnightHelmet[];

/** In the order the knights' file numbers them. */
export const KNIGHT_ROOMS = [
  "Design",
  "Build",
  "Read",
  "Review",
  "Write",
  "Test",
  "Other",
] as const satisfies readonly KnightRoom[];

const SILVER = "#ebe9ef";

/** The parts every knight wears, each with its usual color. */
export const ARMOUR_PARTS = {
  chest: SILVER,
  back: SILVER,
  shoulders: SILVER,
  gloves: SILVER,
  boots: SILVER,
  suit: "#0e1c39",
  cape: "#0042f0",
} as const;

/** The parts of each helmet, in the order the castle takes them, each with its usual color. */
export const HELMET_PARTS: Readonly<Record<KnightHelmet, Readonly<Record<string, string>>>> = {
  Classic: { classicShell: SILVER, classicPlume: "#003ee8" },
  Valkyrie: { valkyrieShell: SILVER, valkyrieGold: "#f0c476" },
  Eclipse: { eclipseShell: "#393d55", eclipseRing: "#8e24ff" },
  Ronin: { roninShell: "#2a3b77", roninGold: "#e8b86c", roninGuards: SILVER },
  Glacier: { glacierShell: SILVER, glacierIce: "#6fc2fa" },
  Drake: { drakeShell: "#9a2d48", drakeHorns: "#e7d8cb", drakeGuards: SILVER },
  Orbit: { orbitShell: SILVER, orbitAccent: "#003ad8" },
  Regent: {
    regentShell: "#2d396a",
    regentCrown: "#eec074",
    regentDiamond: "#1c4eec",
    regentGuards: SILVER,
  },
  Comet: { cometShell: "#eeeffa", cometBlades: "#fb8622" },
};

/** Every part a color can be chosen for. */
export const KNIGHT_PARTS: Readonly<Record<string, string>> = Object.assign(
  {},
  ARMOUR_PARTS,
  ...Object.values(HELMET_PARTS),
);

/** The knight that stands for all of them, before anybody has one. */
export const WELCOME_LOOK: KnightLook = { helmet: "Classic", colors: {} };

const HEX = /^#[0-9a-f]{6}$/i;

/** What a part looks like now: the chosen color, or its usual one. */
export function partColor(look: KnightLook, part: string): string {
  const chosen = look.colors[part];
  return chosen !== undefined && HEX.test(chosen)
    ? chosen.toLowerCase()
    : (KNIGHT_PARTS[part] ?? SILVER);
}

/** Only changed colors are kept, so choosing the usual one again forgets the change. */
export function withPartColor(look: KnightLook, part: string, color: string): KnightLook {
  const { [part]: _, ...others } = look.colors;
  const next = color.toLowerCase();
  return { ...look, colors: next === KNIGHT_PARTS[part] ? others : { ...others, [part]: next } };
}

export function knightLook(bot: Pick<Bot, "avatar">): KnightLook {
  return bot.avatar?.aegis ?? WELCOME_LOOK;
}

/** The look of a knight that is still being made. */
export function draftKnightLook(avatar: BotAvatar): KnightLook {
  return avatar.aegis ?? WELCOME_LOOK;
}

/** The changed colors of the parts this knight wears, always in the same order. */
export function wornColors(look: KnightLook): Readonly<Record<string, string>> {
  const worn = [...Object.keys(ARMOUR_PARTS), ...Object.keys(HELMET_PARTS[look.helmet])];
  return Object.fromEntries(
    worn.flatMap((part) => {
      const color = partColor(look, part);
      return color === KNIGHT_PARTS[part] ? [] : [[part, color]];
    }),
  );
}

/** One text for everything that was chosen, whatever the order. */
function choices(look: KnightLook): string {
  const colors = Object.keys(KNIGHT_PARTS).map((part) => partColor(look, part));
  return [look.helmet, look.room ?? "", ...colors].join(" ");
}

export function sameKnightLook(a: KnightLook, b: KnightLook): boolean {
  return choices(a) === choices(b);
}

/** `#rrggbb` as the whole number Rive's colors use. */
export function riveColor(hex: string): number {
  return 0xff000000 | Number.parseInt(hex.slice(1), 16) | 0;
}

const JOBS: ReadonlyArray<readonly [RegExp, KnightRoom]> = [
  [/\b(review|audit|pull requests?|critique)/i, "Review"],
  [/\b(test|qa\b|quality|verif)/i, "Test"],
  [/\b(design|ui\b|ux\b|brand|illustrat|logo)/i, "Design"],
  [/\b(research|read|search|find|investigat|analy[sz])/i, "Read"],
  [/\b(writ|docs?\b|document|notes?\b|summar|recap|copy\b|blog)/i, "Write"],
  [/\b(build|fix|cod(e|ing)|ship|deploy|refactor|develop|engineer|implement)/i, "Build"],
];

/** The room for a few words about a job, or nothing when they name none. */
export function roomOfJob(text: string): KnightRoom | null {
  const found = JOBS.flatMap(([job, room]) => {
    const at = text.search(job);
    return at < 0 ? [] : [{ at, room }];
  });
  return found.toSorted((a, b) => a.at - b.at)[0]?.room ?? null;
}

/**
 * The room a knight works in: the one its owner chose, or the one for its job. Its name is read
 * first, as "Test writer" says more about the knight than a long purpose does.
 */
export function knightRoom(bot: Pick<Bot, "avatar" | "name" | "purpose">): KnightRoom {
  return bot.avatar?.aegis?.room ?? roomOfJob(bot.name) ?? roomOfJob(bot.purpose) ?? "Other";
}
