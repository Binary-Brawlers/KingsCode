export function ease(value: number) {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
}

export function mix(from: number, to: number, progress: number) {
  return from + (to - from) * progress;
}

// Limit both speed and acceleration. Small integration steps keep the
// response consistent across refresh rates and after missed frames.
export function flightAxis() {
  let position = 0;
  let velocity = 0;
  return (
    target: number,
    elapsed: number,
    speedLimit: number,
    instant: boolean,
    frameShift = 0,
  ) => {
    if (instant) {
      position = target;
      velocity = 0;
    } else {
      position += frameShift;
    }
    for (let ms = elapsed; ms > 0; ms -= 8) {
      const dt = Math.min(ms, 8) / 1000;
      const desired = speedLimit * Math.tanh((12 * (target - position)) / speedLimit);
      velocity += (desired - velocity) * (1 - Math.exp(-48 * dt));
      position += velocity * dt;
    }
    if (Math.abs(target - position) < 0.08 && Math.abs(velocity) < 2) {
      position = target;
      velocity = 0;
    }
    return position;
  };
}

// The middle stretch follows the moving stage exactly. Join it to the
// cruising height with cubic curves whose slopes match at both ends.
export function dockPath(center: number, height: number, cruiseY = height * 0.55) {
  const relative = center / height;
  const lower = 0.62;
  const upper = 0.38;
  const span = 0.49;
  const entering = relative > lower;
  const distance = Math.max(0, relative - lower, upper - relative);
  const t = Math.min(1, distance / span);
  const lock = 1 - ease(t);
  const contact = Math.max(upper, Math.min(lower, relative));
  const tangent = (entering ? span : -span) * t * (1 - t) ** 2;
  return {
    lock,
    y: (mix(cruiseY / height, contact, lock) + tangent) * height,
    approach: entering ? lock : 1,
    departure: ease((upper - relative) / 0.66),
  };
}

// Section reactions can request a particular item. If it has already played,
// draw another one from the remaining catalog instead of repeating it.
export function createRotation<T extends string>(values: readonly T[]) {
  const catalog = values.filter((value) => value !== "Auto" && value !== "None");
  let remaining: T[] = [];
  let last: T | undefined;
  return (preferred?: T) => {
    if (!remaining.length) remaining = [...catalog];
    if (!remaining.length) return undefined;
    let index = preferred ? remaining.indexOf(preferred) : -1;
    if (index < 0) index = Math.floor(Math.random() * remaining.length);
    if (remaining.length > 1 && remaining[index] === last) index = (index + 1) % remaining.length;
    last = remaining.splice(index, 1)[0];
    return last;
  };
}
