import assert from "node:assert/strict";
import test from "node:test";
import { layoutAt, momentAt } from "./evening.ts";

const views = [
  {
    width: 1912,
    height: 994,
    cell: 3,
    small: 2,
    left: 124,
    right: 1788,
    foot: 304,
    name: 306,
    narrow: false,
  },
  {
    width: 1440,
    height: 900,
    cell: 2,
    small: 1.5,
    left: 94,
    right: 1346,
    foot: 304,
    name: 230,
    narrow: false,
  },
  {
    width: 1366,
    height: 680,
    cell: 2,
    small: 1,
    left: 89,
    right: 1277,
    foot: 280,
    name: 218,
    narrow: false,
  },
  {
    width: 390,
    height: 844,
    cell: 1.3333,
    small: 0.6667,
    left: 23,
    right: 367,
    foot: 420,
    name: 70,
    narrow: true,
  },
];

test("something always moves, and nothing jumps", () => {
  for (const delivery of [true, false]) {
    let last = momentAt(0, 0, delivery);
    for (let p = 0.005; p <= 1; p += 0.005) {
      const next = momentAt(p, 0, delivery);
      const moved = Object.keys(next).reduce(
        (sum, key) => sum + Math.abs(next[key] - last[key]),
        0,
      );
      assert.ok(moved > 0.004, `stands still at ${p}`);
      for (const key of Object.keys(next))
        assert.ok(Math.abs(next[key] - last[key]) < 0.06, `${key} jumps at ${p}`);
      last = next;
    }
  }
});

test("the crate lands on the platform before the balloon leaves", () => {
  assert.equal(momentAt(0.33, 0, true).lowered, 1);
  assert.equal(momentAt(0.37, 0, true).leaving, 0);
  for (const view of views) {
    const { crate, rest } = layoutAt(momentAt(0.35, 0, true), 1e6, view);
    assert.ok(Math.abs(crate.y + 55 * view.cell - (rest - 5 * view.cell)) < 0.01);
  }
});

test("the ground meets the footer, and the bot stays on screen", () => {
  for (const view of views) {
    const end = layoutAt(momentAt(1, 0, true), 0, view);
    assert.equal(end.ground, view.height - view.foot - 15 * view.cell);
    assert.ok(end.word >= 0, `the name is cut off at ${view.width}`);
    const y = end.bot.y + end.ground - end.rest;
    assert.ok(end.bot.x > 0 && end.bot.x < view.width && y > 0);
  }
});
