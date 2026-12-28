import assert from "node:assert/strict";
import test from "node:test";
import { builderAt, clockAt, edgeAt, RESULTS, SPAN, workAt } from "./isles.ts";

test("the clock never stands still or runs back while the bridges are built", () => {
  let last = -1;
  for (let i = 0; i <= 50; i++) { const now = clockAt(0, 0.5 - i / 100); assert.ok(now >= last); last = now; }
  for (let i = 1; i <= 80; i++) { const now = clockAt(i / 100, 0); assert.ok(now > last, `stands still at ${i}`); last = now; }
  assert.equal(clockAt(0, 1), 0);
});

test("all three start together, and each stops at its own time", () => {
  const early = RESULTS.map((_, i) => workAt(60, i));
  assert.deepEqual(new Set(early.map(({ time }) => time)), new Set(["1m 00s"]));
  const end = RESULTS.map((_, i) => workAt(clockAt(0.8, 0), i));
  assert.deepEqual(end.map(({ time }) => time), ["4m 12s", "6m 40s", "2m 58s"]);
  assert.deepEqual(end.map(({ cost }) => cost), ["$0.84", "$0.71", "$0.22"]);
  for (const { share } of end) assert.equal(share, 1);
  // The quickest is finished while the slowest is still at it.
  const middle = RESULTS.map((_, i) => workAt(200, i).share);
  assert.ok(middle[2] === 1 && middle[1] <= 0.5);
});

test("a bridge grows without gaps until it reaches the far bank", () => {
  let last = 0;
  for (let i = 0; i < 100; i++) { const now = edgeAt(i / 100); assert.ok(now >= last && now - last <= 9); last = now; }
  assert.ok(last < SPAN);
  assert.equal(edgeAt(1), SPAN);
});

test("the bot waits by the headline, then hovers over the bridge you keep", () => {
  const view = { cell: 3, rest: { x: 1375, y: 171 }, gaps: [402, 960, 1518], ground: 470 };
  assert.deepEqual(builderAt(view, undefined, 150), view.rest);
  const over = builderAt(view, 1, 150);
  assert.equal(over.x, 960);
  assert.ok(over.y + 75 < view.ground);
});
