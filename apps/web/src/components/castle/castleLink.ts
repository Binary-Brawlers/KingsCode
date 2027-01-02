/** Keeps the Rive castle in step with the work. Only what changed is written. */
import type { ViewModelInstance } from "@rive-app/webgl2";

import {
  ARMOUR_PARTS,
  HELMET_PARTS,
  KNIGHT_HELMETS,
  KNIGHT_PARTS,
  KNIGHT_ROOMS,
  type KnightLook,
  partColor,
  riveColor,
} from "../knights/knightLook.logic";
import { setColor, setNumber } from "../knights/knightModel";
import {
  type Castle,
  type CastleDoing,
  type CastleKnight,
  type Handover,
  MAX_CASTLE,
} from "./castle.logic";

const DOING = {
  working: 0,
  ready: 1,
  waiting: 1,
  arriving: 1,
  question: 2,
  chat: 2,
  failed: 3,
  finished: 4,
  correcting: 5,
  permission: 6,
} as const satisfies Record<CastleDoing, number>;

/** Up to four parts of a helmet can have a color of their own. */
const HAT_COLORS = ["hatA", "hatB", "hatC", "hatD"] as const;
/** The castle reads a new list a moment after it is written. A throw before that would go astray. */
const LIST_READ_MS = 400;
/** Whoever receives something may still have to walk in. */
const RECEIVER_MS = 15_000;
/** The castle counts every throw that is over. One it never counts must not hold up the rest. */
const THROW_MS = 25_000;

/** A room is built first. Until its knight stands in it, the castle does not know where he is. */
const ARRIVE_MS = 1_800;

export interface Place {
  /** In CSS pixels. `y` is where the feet stand, `top` is above the helmet. */
  readonly x: number;
  readonly y: number;
  readonly top: number;
}

export class CastleLink {
  readonly #castle: ViewModelInstance;
  readonly #numbers = new Map<string, number>();
  #wanted: Castle = { knights: [], leaderId: null, next: null, more: [], changesAt: null };
  #cast: ReadonlyArray<CastleKnight> = [];
  #changedAt = 0;
  readonly #cameAt = new Map<string, number>();
  #focusId: string | null = null;
  #throws: Array<{ readonly handover: Handover; readonly until: number }> = [];
  #flying: { readonly handover: Handover; readonly lands: number; readonly until: number } | null =
    null;
  #closed = false;

  constructor(castle: ViewModelInstance) {
    this.#castle = castle;
  }

  /** Call before the castle is taken down. What still arrives after that is ignored. */
  close() {
    this.#closed = true;
  }

  /** In the order the castle has them. Somebody whose file still has to fly is kept until it has. */
  get cast(): ReadonlyArray<CastleKnight> {
    return this.#cast;
  }

  show(castle: Castle, nowMs: number) {
    this.#wanted = castle;
    this.#settle(nowMs);
  }

  act(handovers: ReadonlyArray<Handover>, nowMs: number) {
    for (const handover of handovers) {
      // Somebody who has left already has nothing to throw with.
      if (!this.#cast.some(({ id }) => id === handover.from)) continue;
      this.#throws.push({ handover, until: nowMs + RECEIVER_MS });
    }
  }

  /** Slides the view to a knight. `null` leaves it where it is. */
  focus(id: string | null) {
    this.#focusId = id;
    this.#look();
  }

  ring() {
    if (!this.#closed) this.#castle.trigger("bell")?.trigger();
  }

  /** Call after each frame. Says whether somebody came or went. */
  flush(nowMs: number): boolean {
    if (this.#closed) return false;
    const landed = this.#castle.number("landed")?.value ?? 0;
    const before = this.#cast;
    if (this.#flying) {
      if (landed < this.#flying.lands && nowMs < this.#flying.until) return false;
      this.#flying = null;
      this.#settle(nowMs);
    }
    const [next] = this.#throws;
    if (next && nowMs - this.#changedAt > LIST_READ_MS) {
      const from = this.#indexOf(next.handover.from);
      const to = this.#indexOf(next.handover.to);
      if (from >= 0 && to >= 0) {
        this.#throws.shift();
        setNumber(this.#castle, "back", next.handover.back ? 1 : 0);
        setNumber(this.#castle, "throwFrom", from);
        setNumber(this.#castle, "throwTo", to);
        this.#castle.trigger("throw")?.trigger();
        this.#flying = { handover: next.handover, lands: landed + 1, until: nowMs + THROW_MS };
        this.#look();
      } else if (from < 0 || nowMs > next.until) {
        this.#throws.shift();
        this.#settle(nowMs);
      }
    }
    return before !== this.#cast;
  }

  /** Whether the knight stands in his room yet. */
  arrived(id: string, nowMs: number): boolean {
    return nowMs - (this.#cameAt.get(id) ?? nowMs) >= ARRIVE_MS;
  }

  place(index: number): Place {
    return {
      x: this.#castle.number(`x${index}`)?.value ?? -1,
      y: this.#castle.number(`y${index}`)?.value ?? 0,
      top: this.#castle.number(`top${index}`)?.value ?? 0,
    };
  }

  /** Where "Next: name" and the bell's sign go. Out of view it is far outside the picture. */
  sign(name: "next" | "bell"): { readonly x: number; readonly y: number } {
    return {
      x: this.#castle.number(`${name}X`)?.value ?? -999,
      y: this.#castle.number(`${name}Y`)?.value ?? -999,
    };
  }

  #indexOf(id: string) {
    return this.#cast.findIndex((knight) => knight.id === id);
  }

  #settle(nowMs: number) {
    if (this.#closed) return;
    const wanted = new Map(this.#wanted.knights.map((knight) => [knight.id, knight]));
    const throwing = new Set(
      [this.#flying, ...this.#throws].flatMap((one) =>
        one ? [one.handover.from, one.handover.to] : [],
      ),
    );
    const stay: CastleKnight[] = [];
    let room = MAX_CASTLE - wanted.size;
    for (const knight of this.#cast) {
      const now = wanted.get(knight.id);
      if (now) stay.push(now);
      else if (throwing.has(knight.id) && room-- > 0)
        stay.push({ ...knight, doing: "finished", need: null, needKey: null });
      wanted.delete(knight.id);
    }
    const cast = [...stay, ...wanted.values()];
    const same =
      cast.length === this.#cast.length &&
      cast.every(({ id }, index) => id === this.#cast[index]?.id);
    if (!same) this.#changedAt = nowMs;
    for (const { id } of this.#cast)
      if (!cast.some((now) => now.id === id)) this.#cameAt.delete(id);
    for (const { id } of cast) if (!this.#cameAt.has(id)) this.#cameAt.set(id, nowMs);
    this.#cast = cast;
    cast.forEach((knight, index) => this.#dress(knight, index));
    setNumber(this.#castle, "leader", this.#indexOf(this.#wanted.leaderId ?? ""));
    setNumber(this.#castle, "next", this.#wanted.next === null ? 0 : 1);
    setNumber(this.#castle, "cast", cast.length);
    this.#look();
  }

  #dress({ id, look, room, doing, need }: CastleKnight, index: number) {
    setNumber(this.#castle, `who${index}`, this.#number(id));
    setNumber(this.#castle, `helmet${index}`, KNIGHT_HELMETS.indexOf(look.helmet));
    setNumber(this.#castle, `job${index}`, KNIGHT_ROOMS.indexOf(room));
    const pose = need?.kind === "chat" && need.request ? DOING.permission : DOING[doing];
    setNumber(this.#castle, `doing${index}`, pose);
    for (const part of Object.keys(ARMOUR_PARTS)) this.#paint(`${part}${index}`, look, part);
    const hat = Object.keys(HELMET_PARTS[look.helmet]);
    HAT_COLORS.forEach((name, at) => this.#paint(`${name}${index}`, look, hat[at]));
  }

  /** A color with no opacity stands for the usual one. */
  #paint(input: string, look: KnightLook, part: string | undefined) {
    const color = part === undefined ? null : partColor(look, part);
    const own = part !== undefined && color !== KNIGHT_PARTS[part];
    setColor(this.#castle, input, own && color !== null ? riveColor(color) : 0);
  }

  /** Whoever needs you comes first. Otherwise the view goes along with a file. */
  #look() {
    if (this.#closed) return;
    const id = this.#focusId ?? this.#flying?.handover.to ?? null;
    setNumber(this.#castle, "look", id === null ? -1 : this.#indexOf(id));
  }

  #number(id: string) {
    const known = this.#numbers.get(id);
    if (known !== undefined) return known;
    const next = this.#numbers.size + 1;
    this.#numbers.set(id, next);
    return next;
  }
}
