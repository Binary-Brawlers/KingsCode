type Point = { x: number; y: number };

const random = (min: number, max: number) => min + Math.random() * (max - min);
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

// Join successive curves at points inside the viewport. The tangent at each
// turn belongs to both curves, so the bot can change direction without parking.
export function createFlightPath(width: number, height: number, radius: number, origin: Point) {
  const left = radius + 6;
  const right = width - left;
  const top = radius + 88;
  const bottom = height - radius - 10;
  const span = Math.min(right - left, bottom - top);
  const point = (inset: number) => ({
    x: left + random(inset, 1 - inset) * (right - left),
    y: top + random(inset, 1 - inset) * (bottom - top),
  });
  let from = origin;
  let end = point(0.3);
  let control = { x: from.x, y: end.y };

  return function nextFlight() {
    // Vary the stride and change heading anywhere, including in the middle
    // of the page. Text and controls are handled separately by the companion.
    const stride = random(0.24, 1.1) * span;
    const difference = (p: Point) => Math.abs(Math.hypot(p.x - end.x, p.y - end.y) - stride);
    let next = point(0);
    for (let i = 0; i < 16; i++) {
      const candidate = point(0);
      if (difference(candidate) < difference(next)) next = candidate;
    }

    const bend = random(0.13, 0.29);
    const reachX = Math.min(end.x - left, right - end.x);
    const reachY = Math.min(end.y - top, bottom - end.y);
    const dx = clamp((next.x - from.x) * bend, -reachX, reachX);
    const dy = clamp((next.y - from.y) * bend, -reachY, reachY);
    const approach = { x: end.x - dx, y: end.y - dy };
    const distance = Math.hypot(end.x - from.x, end.y - from.y);
    const duration = clamp(distance / random(0.13, 0.2), 1500, 4200);

    const frames = Array.from({ length: 33 }, (_, i) => {
      const t = i / 32;
      const s = 1 - t;
      const at = (axis: keyof Point) =>
        s ** 3 * from[axis] +
        3 * s * s * t * control[axis] +
        3 * s * t * t * approach[axis] +
        t ** 3 * end[axis];
      const heading =
        s * s * (control.x - from.x) + 2 * s * t * (approach.x - control.x) + t * t * dx;
      const tilt = clamp(heading / 16, -11, 11);
      return { x: at("x"), y: at("y"), tilt };
    });
    control = { x: end.x + dx, y: end.y + dy };
    from = end;
    end = next;
    return { frames, duration };
  };
}

// Section reactions can request a particular item. If it has already played,
// draw another one from the remaining catalog instead of repeating it.
export function createRotation(values: readonly string[]) {
  const catalog = values.filter((value) => value !== "Auto" && value !== "None");
  let remaining: string[] = [];
  let last: string | undefined;
  return (preferred?: string) => {
    if (!remaining.length) remaining = [...catalog];
    if (!remaining.length) return undefined;
    let index = preferred ? remaining.indexOf(preferred) : -1;
    if (index < 0) index = Math.floor(Math.random() * remaining.length);
    if (remaining.length > 1 && remaining[index] === last) index = (index + 1) % remaining.length;
    last = remaining.splice(index, 1)[0];
    return last;
  };
}
