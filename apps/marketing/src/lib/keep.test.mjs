import assert from "node:assert/strict";
import test from "node:test";
import {
  GATE,
  leavingAt,
  litAt,
  openAt,
  progressOf,
  rideAt,
  riderAt,
  sceneAt,
  stopAt,
  wordsAt,
} from "./keep.ts";

const screens = [
  { width: 1912, height: 994, cell: 3, right: 1788, narrow: false },
  { width: 1440, height: 900, cell: 2, right: 1346, narrow: false },
  { width: 1366, height: 680, cell: 2, right: 1277, narrow: false },
  { width: 390, height: 480, cell: 1.3333, right: 370, narrow: true },
  { width: 320, height: 270, cell: 1, right: 300, narrow: true },
];

test("something always moves: the front, the lift, or what leaves", () => {
  for (let p = 0.002; p <= 1; p += 0.002) {
    const moved =
      Math.abs(openAt(p) - openAt(p - 0.002)) +
      Math.abs(rideAt(p) - rideAt(p - 0.002)) +
      Math.abs(leavingAt(p) - leavingAt(p - 0.002));
    assert.ok(moved > 0.0003, `stands still at ${p}`);
    assert.ok(rideAt(p) - rideAt(p - 0.002) < 0.035, `jumps at ${p}`);
  }
});

test("each stop is reached, lit and described in turn", () => {
  for (let stop = 0; stop <= GATE; stop++) {
    const progress = progressOf(stop);
    assert.equal(stopAt(progress), stop);
    assert.ok(Math.abs(rideAt(progress) - stop) < 1e-9);
    assert.equal(wordsAt(progress, stop).shown, 1);
    if (stop < GATE) assert.equal(litAt(rideAt(progress), stop), 1);
    if (stop < GATE - 1) assert.equal(litAt(rideAt(progress), stop + 1), 0);
  }
  assert.equal(openAt(progressOf(0)), 1);
});

test("the bot stays on screen, only ever going down and then out", () => {
  for (const view of screens) {
    for (let ride = -1; ride <= GATE; ride += 0.05) {
      const { x, y } = riderAt(ride, view);
      const reach = view.cell * 24;
      assert.ok(x > reach && x < view.width - reach, `x ${x} at ${ride} on ${view.width}`);
      assert.ok(y > reach && y < view.height - reach, `y ${y} at ${ride} on ${view.width}`);
    }
  }
});

test("the ground never lifts off the bottom of the screen", () => {
  for (const view of screens)
    assert.ok(Math.abs(sceneAt(GATE, view).y + 586 * view.cell - view.height) < 1e-6);
});
