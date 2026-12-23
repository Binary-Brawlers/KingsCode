import assert from "node:assert/strict";
import test from "node:test";
import { botAt, sceneAt, stepAt, steps, STILLS } from "./build.ts";

test("the tower is built from the ground up and finished at the merge", () => {
  assert.deepEqual(sceneAt(0.5, false).built, [0, 0, 0, 0]);
  assert.deepEqual(sceneAt(3.2, false).built, [1, 1, 0, 0]);
  assert.deepEqual(sceneAt(5, true).built, [1, 1, 1, 0]);
  const done = sceneAt(7, true);
  assert.deepEqual([...done.built, done.bridge], [1, 1, 1, 1, 1]);
  assert.deepEqual([done.cranes, done.scaffold, done.lift], [0, 0, 0]);
});

test("the third floor waits until the stones are approved", () => {
  assert.equal(sceneAt(3.99, false).built[2], 0);
  assert.ok(sceneAt(3.99, true).built[2] > 0);
});

test("undo lifts the top floor and puts it back", () => {
  assert.equal(sceneAt(5, true).lift, 0);
  assert.equal(sceneAt(5.56, true).lift, 1);
  assert.equal(sceneAt(6, true).lift, 0);
});

test("something is being built for as long as you scroll", () => {
  let still = 0;
  let total = 0;
  for (let at = 0; at < 7; at += 0.01) {
    total++;
    const approved = at >= 3.4;
    if (JSON.stringify(sceneAt(at, approved)) === JSON.stringify(sceneAt(at + 0.01, approved)))
      still++;
  }
  assert.ok(
    still / total < 0.06,
    `nothing moves for ${Math.round((still / total) * 100)}% of the way`,
  );
});

test("scrolling never makes a piece jump", () => {
  const flat = (at) =>
    Object.entries(sceneAt(at, true)).flatMap(([key, value]) =>
      /Rope/.test(key) ? [] : [value].flat(),
    );
  let last = flat(0);
  for (let at = 0; at <= 7; at += 0.005) {
    const now = flat(at);
    now.forEach((value, i) =>
      assert.ok(Math.abs(value - last[i]) < 0.08, `piece ${i} jumps at ${at}`),
    );
    last = now;
  }
});

test("the bot only ever glides one way, without doubling back", () => {
  let last = -Infinity;
  for (let at = 0; at <= 7; at += 0.01) {
    assert.ok(botAt(at).spot >= last);
    last = botAt(at).spot;
  }
});

test("every step has a still, and the bot rests in the middle of it", () => {
  assert.equal(STILLS.length, steps.length);
  steps.forEach(({ spot }, i) => {
    assert.equal(stepAt(STILLS[i]), i);
    assert.equal(botAt(i + 0.5).spot, spot);
    assert.ok(botAt(i + 0.5).resting);
  });
});
