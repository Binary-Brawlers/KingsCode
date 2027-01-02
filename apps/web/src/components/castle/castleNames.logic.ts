/** Where the names on one floor start, so each is under its knight and none covers another. */

const EDGE = 8;
const GAP = 6;

export function nameStarts(
  centers: ReadonlyArray<number>,
  widths: ReadonlyArray<number>,
  width: number,
): ReadonlyArray<number> {
  const order = centers.map((_, index) => index).toSorted((a, b) => centers[a]! - centers[b]!);
  const starts = centers.map((center, index) => center - widths[index]! / 2);
  // Two names that touch give way by half each. A few rounds settle a whole row.
  for (let round = 0; round < 6; round++) {
    for (let at = 1; at < order.length; at++) {
      const before = order[at - 1]!;
      const after = order[at]!;
      const over = starts[before]! + widths[before]! + GAP - starts[after]!;
      if (over <= 0) continue;
      starts[before]! -= over / 2;
      starts[after]! += over / 2;
    }
    for (const index of order) {
      starts[index] = Math.max(EDGE, Math.min(starts[index]!, width - widths[index]! - EDGE));
    }
  }
  return starts;
}
