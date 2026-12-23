import assert from "node:assert/strict";
import test from "node:test";
import { headerAfter, headerStart } from "./header.ts";

const go = (state, inScene, ...stops) =>
  stops.reduce((last, y) => headerAfter(last, y, inScene), state);

test("scrolling down always puts the header away", () => {
  assert.equal(headerStart(0).shown, true);
  assert.equal(go(headerStart(0), false, 20, 40).shown, true);
  assert.equal(go(headerStart(0), false, 40, 90).shown, false);
  const back = go(headerStart(5000), true, 4950, 4900);
  assert.equal(back.shown, true);
  assert.equal(go(back, true, 4910).shown, false);
});

test("a scene shows it soon; text only after a clear way back up", () => {
  assert.equal(go(headerStart(5000), true, 4990).shown, false);
  assert.equal(go(headerStart(5000), true, 4990, 4970).shown, true);
  assert.equal(go(headerStart(5000), false, 4900, 4800, 4700).shown, false);
  assert.equal(go(headerStart(5000), false, 4900, 4800, 4700, 4660).shown, true);
  // Turning around starts the count again.
  assert.equal(go(headerStart(5000), false, 4800, 4850, 4600).shown, false);
});

test("a wavering touch changes nothing", () => {
  const shown = go(headerStart(5000), true, 4900);
  assert.equal(go(shown, true, 4901).shown, true);
});
