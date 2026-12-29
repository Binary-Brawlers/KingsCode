import assert from "node:assert/strict";
import test from "node:test";
import { deckhandAt, driftAt, goldAt, MOMENTS, momentAt, NAME, placeAt, pointerAt, progressOf, screenAt, STILLS, wordsAt } from "./harbour.ts";

test("each moment has its words, and its flag is gold by then", () => {
  for (let moment = 0; moment < MOMENTS; moment++) {
    const p = progressOf(moment);
    assert.equal(momentAt(p), moment);
    assert.equal(momentAt(STILLS[moment]), moment);
    assert.equal(wordsAt(p, moment).shown, 1);
    assert.equal(goldAt(p, moment), 1);
    if (moment < MOMENTS - 1) assert.equal(goldAt(p, moment + 1), 0);
  }
});

test("the agent looks, then clicks, then types, and stops when you press Stop", () => {
  assert.deepEqual(screenAt(progressOf(0)), { dialog: 0, typed: 0, step: "", stopped: false });
  const typing = screenAt(progressOf(1));
  assert.ok(typing.dialog === 1 && typing.typed > 0 && typing.typed < NAME.length && typing.step === "Typing text");
  assert.equal(screenAt(STILLS[1]).typed, NAME.length);
  assert.equal(screenAt(progressOf(2)).stopped, false);
  assert.equal(screenAt(1).stopped, true);
});

test("the pointer never jumps", () => {
  const spot = (p) => { const { from, to, along } = pointerAt(p); return from + (to - from) * along; };
  let last = spot(0);
  assert.equal(last, 0);
  for (let i = 1; i <= 400; i++) { const now = spot(i / 400); assert.ok(now >= last - 1e-9 && now - last < 0.08, `jumps at ${placeAt(i / 400)}`); last = now; }
  assert.equal(last, 4);
});

test("the ships keep moving, never faster than the page, and the bot stays level", () => {
  const view = { cell: 3, width: 1912, sail: { right: 1434, middle: 375 } };
  const range = 940 * 1.98;
  for (let i = 1; i <= 100; i++) {
    const now = driftAt(i / 100), before = driftAt((i - 1) / 100);
    for (const part of ["sky", "boat", "ship", "sea"]) {
      const step = Math.abs(now[part] - before[part]) * view.cell;
      assert.ok(step > 0 && step < range / 100, `${part} at ${i}`);
    }
    const bot = deckhandAt(i / 100, view, 150);
    assert.equal(bot.y, view.sail.middle);
    assert.ok(bot.x > view.sail.right && bot.x + 60 < view.width);
  }
});
