import type { ViewModelInstance } from "@rive-app/webgl2";
import { describe, expect, it } from "vite-plus/test";

import { type KnightLook, riveColor, WELCOME_LOOK } from "../knights/knightLook.logic";
import type { Castle, CastleKnight } from "./castle.logic";
import { CastleLink } from "./castleLink";

/** Records what is written, the way the Rive file would receive it. */
function fakeCastle(log: string[]): ViewModelInstance {
  const inputs = new Map<string, { value: number }>();
  const input = (name: string) => {
    const known = inputs.get(name);
    if (known) return known;
    let current = 0;
    const made = {
      get value() {
        return current;
      },
      set value(next: number) {
        current = next;
        log.push(`${name}=${next}`);
      },
    };
    inputs.set(name, made);
    return made;
  };
  return {
    number: input,
    color: input,
    trigger: (name: string) => ({ trigger: () => log.push(`${name}!`) }),
  } as unknown as ViewModelInstance;
}

const knight = (id: string, changes: Partial<CastleKnight> = {}): CastleKnight => ({
  id,
  name: id,
  look: WELCOME_LOOK,
  room: "Build",
  doing: "working",
  task: null,
  need: null,
  needKey: null,
  byItself: false,
  ...changes,
});
const castle = (knights: ReadonlyArray<CastleKnight>, changes: Partial<Castle> = {}): Castle => ({
  knights,
  leaderId: null,
  next: null,
  more: [],
  changesAt: null,
  ...changes,
});
const handover = (from: string, to: string, back = false) => ({
  id: `${from}-${to}`,
  from,
  to,
  back,
});

describe("CastleLink", () => {
  it("writes who is there, and the second time only what changed", () => {
    const log: string[] = [];
    const link = new CastleLink(fakeCastle(log));
    link.show(castle([knight("a"), knight("b", { doing: "permission" })], { leaderId: "b" }), 0);
    expect(log).toEqual(
      expect.arrayContaining(["who0=1", "who1=2", "job0=1", "doing1=6", "leader=1", "cast=2"]),
    );
    log.length = 0;
    link.show(castle([knight("a"), knight("b", { doing: "permission" })], { leaderId: "b" }), 1);
    expect(log).toEqual([]);
    link.show(castle([knight("a", { doing: "question" })]), 2);
    expect(log).toEqual(["doing0=2", "leader=-1", "cast=1"]);
  });

  it("uses the permission pose for knight create/resume requests in chat", () => {
    const log: string[] = [];
    const link = new CastleLink(fakeCastle(log));
    link.show(
      castle([
        knight("a", {
          doing: "chat",
          need: { kind: "chat", request: "create", threadId: "t" },
        }),
      ]),
      0,
    );
    expect(log).toContain("doing0=6");
    log.length = 0;
    link.show(
      castle([
        knight("a", {
          doing: "chat",
          need: { kind: "chat", threadId: "t" },
        }),
      ]),
      1,
    );
    expect(log).toEqual(["doing0=2"]);
  });

  it("gives a helmet's own colors to the right parts, and leaves the usual ones out", () => {
    const log: string[] = [];
    const look: KnightLook = {
      helmet: "Drake",
      colors: { cape: "#aa0000", drakeHorns: "#00aa00" },
    };
    new CastleLink(fakeCastle(log)).show(castle([knight("a", { look })]), 0);
    expect(log).toContain(`cape0=${riveColor("#aa0000")}`);
    expect(log).toContain(`hatB0=${riveColor("#00aa00")}`);
    expect(log.filter((line) => /^(chest|hatA|hatC)0=/.test(line))).toEqual([]);
  });

  it("keeps a finished knight until what it hands over has landed", () => {
    const log: string[] = [];
    const model = fakeCastle(log);
    const link = new CastleLink(model);
    link.show(castle([knight("a"), knight("b")]), 0);
    link.act([handover("a", "b", true)], 0);
    link.flush(100);
    // The castle has to read the new list first.
    expect(log).not.toContain("throw!");
    link.flush(500);
    expect(log.slice(-4)).toEqual(["back=1", "throwTo=1", "throw!", "look=1"]);
    link.show(castle([knight("b")]), 600);
    expect(link.cast.map(({ id, doing }) => `${id} ${doing}`)).toEqual(["a finished", "b working"]);
    expect(link.flush(700)).toBe(false);
    model.number("landed")!.value = 1;
    expect(link.flush(800)).toBe(true);
    expect(link.cast.map(({ id }) => id)).toEqual(["b"]);
  });

  it("throws each contributor’s file in turn", () => {
    const log: string[] = [];
    const model = fakeCastle(log);
    const link = new CastleLink(model);
    link.show(castle([knight("a"), knight("b"), knight("c")]), 0);
    link.act([handover("a", "c"), handover("b", "c")], 0);
    link.flush(500);
    expect(log.filter((entry) => entry === "throw!")).toHaveLength(1);
    model.number("landed")!.value = 1;
    link.flush(2500);
    expect(log.filter((entry) => entry === "throw!")).toHaveLength(2);
    expect(model.number("throwFrom")?.value).toBe(1);
    expect(model.number("throwTo")?.value).toBe(2);
  });

  it("waits for somebody who still has to walk in, but not for ever", () => {
    const log: string[] = [];
    const link = new CastleLink(fakeCastle(log));
    link.show(castle([knight("a")]), 0);
    link.act([handover("a", "b"), handover("gone", "a")], 0);
    link.flush(1_000);
    link.show(castle([knight("a"), knight("b")]), 2_000);
    link.flush(3_000);
    expect(log.filter((line) => line === "throw!")).toHaveLength(1);

    const alone = new CastleLink(fakeCastle(log));
    log.length = 0;
    alone.show(castle([knight("a")]), 0);
    alone.act([handover("a", "b")], 0);
    alone.show(castle([]), 1_000);
    expect(alone.cast).toHaveLength(1);
    alone.flush(16_000);
    expect(alone.cast).toHaveLength(0);
    expect(log).not.toContain("throw!");
  });

  it("looks at whoever needs you, also when the list changes", () => {
    const log: string[] = [];
    const model = fakeCastle(log);
    const link = new CastleLink(model);
    link.show(castle([knight("a"), knight("b"), knight("c")]), 0);
    link.focus("c");
    expect(model.number("look")!.value).toBe(2);
    link.show(castle([knight("b"), knight("c")]), 1);
    expect(model.number("look")!.value).toBe(1);
  });

  it("ignores what still arrives after the castle was taken down", () => {
    const log: string[] = [];
    const link = new CastleLink(fakeCastle(log));
    link.show(castle([knight("a")]), 0);
    log.length = 0;
    link.close();
    link.ring();
    link.focus("a");
    link.show(castle([]), 1);
    link.flush(2);
    expect(log).toEqual([]);
  });
});
