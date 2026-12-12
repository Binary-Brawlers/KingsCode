import assert from "node:assert/strict";
import test from "node:test";
import { createFlightPath, createRotation } from "./companion.ts";

test("the companion moves into the middle and keeps turning away from the margins", (t) => {
  // Keep the sampled route reproducible without making the page follow a fixed path.
  let seed = 217;
  t.mock.method(Math, "random", () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  });

  for (const [width, height, radius] of [
    [1440, 900, 60],
    [390, 844, 34],
  ]) {
    const next = createFlightPath(width, height, radius, {
      x: width - radius - 10,
      y: height - radius - 40,
    });
    let last;
    const quadrants = new Set();
    let middle = 0;
    for (let leg = 0; leg < 40; leg++) {
      const { frames } = next();
      if (last) {
        assert.equal(frames[0].x, last.x);
        assert.equal(frames[0].y, last.y);
        assert.ok(Math.abs(frames[0].tilt - last.tilt) < 1e-8);
      }
      for (const { x, y } of frames) {
        assert.ok(x >= radius && x <= width - radius && y >= radius + 80 && y <= height - radius);
      }
      last = frames.at(-1);
      quadrants.add([last.x > width / 2, last.y > height / 2].join());
      if (last.x > width * 0.2 && last.x < width * 0.8) middle++;
    }
    assert.equal(quadrants.size, 4);
    assert.ok(middle >= 16);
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
