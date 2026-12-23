import assert from "node:assert/strict";
import test from "node:test";
import {
  between,
  clock,
  clockHands,
  dayAt,
  moments,
  NIGHT,
  streetShift,
  wordsAt,
} from "./street.ts";

test("the day flows on without ever standing still or jumping", () => {
  assert.equal(dayAt(-1), 0);
  assert.equal(dayAt(2), NIGHT);
  moments.forEach((_, i) => assert.ok(Math.abs(dayAt((i + 0.5) / moments.length) - i) < 1e-9));
  const first = 0.5 / moments.length;
  let last = dayAt(first);
  for (let p = first + 0.001; p <= 1 - first; p += 0.001) {
    const day = dayAt(p);
    assert.ok(day - last > 0.0005, `stands still at ${p}`);
    assert.ok(day - last < 0.012, `jumps at ${p}`);
    last = day;
  }
});

test("one job's words fade as the next one's arrive", () => {
  moments.forEach((_, i) => {
    assert.equal(wordsAt((i + 0.5) / moments.length, i).shown, 1);
    assert.equal(wordsAt((i + 0.5) / moments.length, (i + 1) % moments.length).shown, 0);
  });
  assert.equal(wordsAt(0, 0).shown, 1);
  assert.equal(wordsAt(1, NIGHT).shown, 1);
});

test("values that belong to moments blend between them", () => {
  assert.equal(
    between(0.5, (i) => moments[i].time),
    510,
  );
});

test("times follow the ready-made bots in the app", () => {
  assert.deepEqual(
    moments.slice(0, NIGHT).map(({ time }) => Object.values(clock(time)).join(" ")),
    ["8:00 AM", "9:00 AM", "11:42 AM", "3:00 PM", "4:00 PM"],
  );
  assert.equal(clock(720).time + clock(720).half, "12:00PM");
});

test("a narrow screen keeps the bot and its workshop in view", () => {
  for (const [width, cell] of [
    [320, 2],
    [390, 2],
    [768, 2],
    [1024, 2],
  ]) {
    moments.forEach(({ spot }, i) => {
      const at = width / 2 + (spot + streetShift(i, width, cell)) * cell;
      assert.ok(at > 60 && at < width - 60, `${width}px, moment ${i}: bot at ${at}`);
    });
  }
  assert.equal(streetShift(0, 1912, 3) <= 4, true);
});

test("the clock's hands point at the time", () => {
  assert.match(clockHands(540), /M-6 0h2/);
  assert.match(clockHands(540), /M0 -10h1/);
});

test("the bot moves down the street one way, without doubling back", () => {
  moments.slice(1).forEach(({ spot }, i) => assert.ok(spot > moments[i].spot));
});
