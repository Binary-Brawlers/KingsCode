import assert from "node:assert/strict";
import test from "node:test";
import {
  approvedAt,
  castlesAt,
  MOMENTS,
  momentAt,
  passedAt,
  progressOf,
  rideAt,
  riderAt,
  scanAt,
  screenAt,
  wordsAt,
} from "./ride.ts";

const views = [
  { width: 1912, height: 994, cell: 3, left: 124, right: 1788, phone: 1440 },
  { width: 1440, height: 900, cell: 2, left: 94, right: 1346, phone: 1041 },
  { width: 1366, height: 680, cell: 1.5, left: 89, right: 1277, phone: 1046 },
  { width: 1024, height: 768, cell: 1.5, left: 66, right: 958, phone: 700 },
];
const steps = (count, use) => {
  for (let i = 1; i <= count; i++) use((i - 1) / count, i / count);
};

test("the train pulls away gently and then keeps one steady speed", () => {
  assert.equal(rideAt(0), 0);
  assert.equal(rideAt(1), 1);
  let last = 0;
  steps(200, (from, to) => {
    const speed = (rideAt(to) - rideAt(from)) * 200;
    assert.ok(speed > 0.3, `almost stands still at ${from}`);
    if (last) assert.ok(speed - last > -1e-9 && speed - last < 0.05, `lurches at ${from}`);
    last = speed;
  });
  // Up to speed after the station, and no braking for the moments on the way.
  const cruise = rideAt(0.5) - rideAt(0.4);
  assert.ok(Math.abs(rideAt(0.95) - rideAt(0.85) - cruise) < 1e-9);
});

test("nothing outside passes faster than the page scrolls", () => {
  for (const { height, cell } of views) {
    const range = height * 1.98;
    steps(100, (from, to) => {
      const passed = passedAt(rideAt(to), cell).bank - passedAt(rideAt(from), cell).bank;
      assert.ok(passed <= (range / 100) * 1.02, `the bank races at ${from} on ${height}`);
    });
  }
});

test("each moment has its words and its phone screen", () => {
  assert.equal(screenAt(0), 0);
  assert.equal(scanAt(progressOf(0)), 1);
  for (let moment = 0; moment < MOMENTS; moment++) {
    const p = progressOf(moment);
    assert.equal(momentAt(p), moment);
    assert.equal(wordsAt(p, moment).shown, 1);
    assert.equal(screenAt(p), moment + 1);
  }
  assert.equal(approvedAt(progressOf(1)), false);
  assert.equal(approvedAt(progressOf(1.3)), true);
});

test("the castles always stand on the ground", () => {
  for (const view of views) {
    // The lowest the fields' edge gets, and how deep each hill reaches (62 squares at full size).
    const lowest = view.height - 121 * view.cell;
    steps(50, (_, to) => {
      for (const { y, width } of Object.values(castlesAt(rideAt(to), view))) {
        assert.ok(y + (62 * width) / 146 > lowest, `a castle floats at ${to} on ${view.width}`);
      }
    });
  }
});

test("the bot glides, and keeps clear of the phone and the castle", () => {
  for (const view of views) {
    let last = riderAt(0, view);
    steps(100, (_, to) => {
      const bot = riderAt(to, view);
      assert.ok(
        bot.x > view.left && bot.x + 25 * view.cell < view.phone,
        `bot at ${to} on ${view.width}`,
      );
      assert.ok(bot.y > 25 * view.cell && bot.y < view.height - 60 * view.cell);
      assert.ok(
        Math.hypot(bot.x - last.x, bot.y - last.y) < view.height * 0.035,
        `bot darts at ${to}`,
      );
      last = bot;
    });
    const { own } = castlesAt(rideAt(progressOf(1)), view);
    assert.ok(riderAt(progressOf(1), view).x - 20 * view.cell > own.x + own.width);
  }
});
