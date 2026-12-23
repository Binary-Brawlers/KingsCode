import assert from "node:assert/strict";
import test from "node:test";
import { ADDED, CLOSING, demoAt, LENGTH, MOMENTS } from "./demo.ts";

test("it opens with three agents at work", () => {
  const start = demoAt(0);
  assert.deepEqual([start.claude, start.codex, start.opencode], ["working", "working", "working"]);
  assert.deepEqual([start.added, start.words, start.bench], [0, 0, "waiting"]);
});

test("it ends with everything written and only Codex waiting", () => {
  const end = demoAt(LENGTH);
  assert.deepEqual([end.claude, end.codex, end.opencode], ["done", "approval", "done"]);
  assert.deepEqual([end.added, end.words, end.bench], [ADDED, CLOSING.split(" ").length, "done"]);
  assert.deepEqual(demoAt(1000), end);
});

test("nothing is ever taken back", () => {
  let last = demoAt(0);
  for (let time = 0; time <= LENGTH; time += 0.05) {
    const now = demoAt(time);
    for (const key of ["clock", "added", "words"])
      assert.ok(now[key] >= last[key], `${key} at ${time}`);
    last = now;
  }
});

test("the reply is finished before Claude is", () => {
  const before = demoAt(9.39);
  assert.equal(before.claude, "working");
  assert.equal(before.words, CLOSING.split(" ").length);
});

test("the moments are the only times anything changes", () => {
  assert.ok(MOMENTS.every((time, i) => time > (MOMENTS[i - 1] ?? 0) && time < LENGTH));
  let last = JSON.stringify(demoAt(0));
  for (const time of MOMENTS) {
    assert.equal(JSON.stringify(demoAt(time - 0.001)), last, `before ${time}`);
    const now = JSON.stringify(demoAt(time));
    assert.notEqual(now, last, `at ${time}`);
    last = now;
  }
});
