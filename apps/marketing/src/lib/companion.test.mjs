import assert from "node:assert/strict";
import test from "node:test";
import { dockPath, createRotation, flightAxis } from "./companion.ts";

test("the guide locks to the demo and releases smoothly in both directions", () => {
  for (const height of [430, 844, 900]) {
    const sample = (fraction) => dockPath(fraction * height, height);
    assert.equal(sample(1.2).lock, 0);
    assert.equal(sample(-0.2).lock, 0);
    assert.equal(sample(0.5).lock, 1);
    for (const edge of [0.38, 0.62]) {
      const before = sample(edge - 0.001);
      const after = sample(edge + 0.001);
      const slope = (after.y - before.y) / (height * 0.002);
      assert.ok(Math.abs(slope - 1) < 0.01);
    }
    let previous = 1;
    for (let i = 120; i >= -30; i--) {
      const { approach, departure } = sample(i / 100);
      const x = (1 - 0.35 * approach) * (1 - departure);
      assert.ok(x <= previous);
      previous = x;
    }
  }
});

test("a section can suggest a reaction but never repeat one before the catalog is exhausted", () => {
  for (const [sentinel, count] of [
    ["Auto", 75],
    ["None", 89],
  ]) {
    const choices = Array.from({ length: count }, (_, i) => "choice-" + i);
    const draw = createRotation([sentinel, ...choices]);
    let previous;
    for (let round = 0; round < 3; round++) {
      const played = choices.map(() => draw(choices[0]));
      assert.notEqual(played[0], previous);
      if (!round) assert.equal(played[0], choices[0]);
      assert.deepEqual(new Set(played), new Set(choices));
      previous = played.at(-1);
    }
  }
  assert.equal(createRotation(["None"])(), undefined);
});

test("a docked guide follows the stage without waiting for the spring", () => {
  const y = flightAxis();
  assert.equal(y(480, 16, 1200, true), 480);
  assert.equal(y(454, 16, 1200, false, -26), 454);
  assert.equal(y(470, 16, 1200, false, 16), 470);
  const departure = y(370, 16, 1200, false);
  assert.ok(departure < 470 && departure > 450);
});

test("wheel jumps and reversals respect the speed limit at different refresh rates", () => {
  for (const dt of [8, 16, 32]) {
    const advance = flightAxis();
    let previous = advance(0, dt, 1200, true);
    for (const target of [1500, 0, 850]) {
      for (let time = 0; time < 2000; time += dt) {
        const current = advance(target, dt, 1200, false);
        assert.ok(Math.abs(current - previous) <= 1.2 * dt + 0.001);
        previous = current;
      }
      assert.equal(previous, target);
    }
  }
});
