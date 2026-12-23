import assert from "node:assert/strict";
import test from "node:test";
import {
  companionAt,
  journeyAt,
  lanternAt,
  litAt,
  nameAt,
  ridgeAt,
  TOWERS,
  towers,
  turnAt,
  wordsAt,
} from "./ridge.ts";

const view = { width: 1912, height: 994, cell: 3, focus: 0.434, floor: 36 };

test("the journey never stands still or jumps, and reaches every tower", () => {
  let last = journeyAt(0);
  for (let p = 0.001; p <= 1; p += 0.001) {
    const at = journeyAt(p);
    assert.ok(at - last > 0.0005, `stands still at ${p}`);
    assert.ok(at - last < 0.012, `jumps at ${p}`);
    last = at;
  }
  for (let i = 0; i < TOWERS; i++) assert.ok(Math.abs(journeyAt((i + 0.5) / TOWERS) - i) < 1e-9);
});

test("the headline always shows a name, and rests on it at each tower", () => {
  for (let i = 0; i < TOWERS; i++) assert.ok(Math.abs(nameAt((i + 0.5) / TOWERS) - i) < 1e-9);
  assert.ok(Math.abs(nameAt(1 / TOWERS) - 0.5) < 1e-9);
});

test("the view keeps the lantern and its tower in place while the ridge moves", () => {
  towers.forEach(({ x }, i) => {
    const ridge = ridgeAt(i, view);
    assert.ok(Math.abs(ridge.x + x * view.cell - view.width * view.focus) < 1e-6);
    assert.equal(lanternAt(i).x, x);
  });
});

test("the bot stays beside the lantern, on the screen, the whole way", () => {
  for (const screen of [
    view,
    { ...view, width: 1024, height: 768, cell: 2 },
    { ...view, width: 1440, height: 900, cell: 2 },
  ]) {
    for (let at = 0; at <= 4; at += 0.05) {
      const bot = companionAt(at, screen, 112);
      assert.ok(bot.x > 56 && bot.x < screen.width - 56, `x ${bot.x} at ${at}`);
      assert.ok(bot.y > 56 && bot.y < screen.height - 56, `y ${bot.y} at ${at}`);
    }
  }
});

test("a tower wakes when the conversation arrives, with one set of words at a time", () => {
  assert.equal(litAt(0.8, 1), 0);
  assert.equal(litAt(1.02, 1), 1);
  assert.equal(turnAt(0, 0), 1);
  assert.equal(turnAt(0.5, 1), 0);
  assert.equal(turnAt(1, 1), 1);
  assert.equal(wordsAt(0.3, 1).shown, 1);
  assert.equal(wordsAt(0.2, 0).shown, 0);
  assert.equal(wordsAt(0, 0).shown, 1);
  assert.equal(wordsAt(1, 4).shown, 1);
});
