import { expect, it } from "vite-plus/test";

import { nameStarts } from "./castleNames.logic";

it("puts each name under its knight", () => {
  expect(nameStarts([100, 400], [80, 60], 560)).toEqual([60, 370]);
});

it("moves names apart that would cover each other, whatever their order", () => {
  for (const centers of [
    [200, 260, 320],
    [320, 200, 260],
  ]) {
    const starts = nameStarts(centers, [120, 120, 120], 800);
    const sorted = starts.toSorted((a, b) => a - b);
    expect(sorted[1]! - sorted[0]!).toBeGreaterThanOrEqual(125);
    expect(sorted[2]! - sorted[1]!).toBeGreaterThanOrEqual(125);
  }
});

it("keeps every name inside the picture", () => {
  const [first, last] = nameStarts([10, 550], [100, 100], 560);
  expect(first).toBe(8);
  expect(last).toBe(452);
});
