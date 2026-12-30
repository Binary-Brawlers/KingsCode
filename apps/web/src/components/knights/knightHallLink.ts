/** Keeps the Rive hall in step with the app. Only what changed is written, in the order the hall expects. */
import type { ViewModelInstance } from "@rive-app/webgl2";

import { requestKingsBotGesture } from "../bots/kingsBotInputs";
import type { KnightLook } from "./knightLook.logic";
import { applyLook, applyState, setChoice, setFlag, setNumber } from "./knightModel";
import type { KnightScene } from "./knightScenes.logic";
import { KNIGHT_SEATS } from "./knightSeats.logic";
import type { KnightState } from "./knightState.logic";

export interface SeatedKnight {
  readonly id: string;
  readonly look: KnightLook;
  readonly state: KnightState;
}

export interface SeatPlace {
  /** 0 to 1 across and down the picture. */
  readonly x: number;
  readonly y: number;
  /** The radius of the helmet, as a part of the picture's height. */
  readonly size: number;
  readonly seen: boolean;
}

/** The hall confirms every scene. One it never confirms must not hold up the rest. */
const CONFIRM_MS = 2_000;

export class KnightHallLink {
  readonly #hall: ViewModelInstance;
  readonly #seats: ReadonlyArray<ViewModelInstance>;
  readonly #numbers = new Map<string, number>();
  readonly #cues = new Map<string, string | null>();
  readonly #sitting: Array<string | null> = Array.from({ length: KNIGHT_SEATS }, () => null);
  #closed = false;
  #scenes: KnightScene[] = [];
  #expected: { readonly received: number; readonly until: number } | null = null;

  constructor(hall: ViewModelInstance) {
    this.#hall = hall;
    this.#seats = Array.from({ length: KNIGHT_SEATS }, (_, index) => {
      const seat = hall.viewModel(`seat${index + 1}`);
      if (!seat) throw new Error("The knights' file has no seat " + (index + 1));
      return seat;
    });
    // Each seat says for itself whether somebody is in it.
    hall.number("count")!.value = 0;
  }

  /** Call before the hall is taken down. What still arrives after that is ignored: its inputs are gone. */
  close() {
    this.#closed = true;
  }

  update(knights: ReadonlyArray<SeatedKnight | null>) {
    if (this.#closed) return;
    knights.forEach((knight, index) => {
      const seat = this.#seats[index];
      if (!seat) return;
      if (!knight) {
        // The look stays as it was: this knight is still walking out.
        this.#sitting[index] = null;
        setFlag(seat, "present", false);
        return;
      }
      const { look, state } = knight;
      setNumber(seat, "who", state.identity ?? this.#number(knight.id));
      applyLook(seat, look);
      applyState(seat, state);
      const master = state.worksFor
        ? knights.findIndex((other) => other?.id === state.worksFor) + 1
        : 0;
      setNumber(seat, "worksFor", master === index + 1 ? 0 : master);
      setFlag(seat, "present", true);
      this.#gesture(seat, index, knight);
    });
  }

  /** Text is arriving for the knight in this seat, or has just stopped. */
  setWriting(id: string, writing: boolean) {
    if (this.#closed) return;
    const seat = this.#seats[this.#sitting.indexOf(id)];
    if (seat) setNumber(seat, "tokenRate", writing ? 1 : 0);
  }

  act(scenes: ReadonlyArray<KnightScene>) {
    for (const scene of scenes) {
      if (scene.interaction === "Message" || scene.interaction.startsWith("Status")) {
        this.#scenes = this.#scenes.filter(
          (s) => s.from !== scene.from || s.to !== scene.to || s.interaction !== scene.interaction,
        );
      }
      if (scene.interaction === "StatusStuck") this.#scenes.unshift(scene);
      else this.#scenes.push(scene);
    }
    this.#scenes = this.#scenes.slice(0, 12);
  }

  /** Call after each frame: hands over the next scene once the hall has taken the one before it. */
  flush(nowMs: number) {
    if (this.#closed) return;
    const received = this.#hall.number("received")!.value;
    if (this.#expected && received < this.#expected.received && nowMs < this.#expected.until)
      return;
    this.#expected = null;
    for (;;) {
      const scene = this.#scenes.shift();
      if (!scene) return;
      const from = this.#sitting.indexOf(scene.from) + 1;
      const to = this.#sitting.indexOf(scene.to) + 1;
      if (from === 0 || to === 0) continue;
      setNumber(this.#hall, "from", from);
      setNumber(this.#hall, "to", to);
      setChoice(this.#hall, "interaction", scene.interaction);
      this.#hall.trigger("interact")!.trigger();
      this.#expected = { received: received + 1, until: nowMs + CONFIRM_MS };
      return;
    }
  }

  place(index: number): SeatPlace {
    const seat = this.#seats[index]!;
    return {
      x: seat.number("screenX")!.value,
      y: seat.number("screenY")!.value,
      size: seat.number("screenSize")!.value,
      seen: seat.boolean("screenSeen")!.value,
    };
  }

  /** The agent in the seat the hall reports, counted from 1. */
  seated(position: number): string | null {
    return this.#sitting[position - 1] ?? null;
  }

  #number(id: string) {
    const known = this.#numbers.get(id);
    if (known !== undefined) return known;
    const next = this.#numbers.size + 1;
    this.#numbers.set(id, next);
    return next;
  }

  /** What had already happened when a knight sat down is not played again. */
  #gesture(seat: ViewModelInstance, index: number, { id, state }: SeatedKnight) {
    const arrived = this.#sitting[index] !== id;
    this.#sitting[index] = id;
    const last = this.#cues.get(id);
    this.#cues.set(id, state.cueId);
    if (arrived || state.cueId === null || state.cueId === last || !state.gesture) return;
    requestKingsBotGesture(seat, state.gesture);
  }
}
